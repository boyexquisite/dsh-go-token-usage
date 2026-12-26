import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, closeSync, constants as fsConstants, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isExternalSource, percent, totalTokens } from './tally.js'
import { clientLabel, clientStatusLabel, displayCompact, hitRateText, resolveFilterSource, sanitizeLabel, sourceLabel, words } from './view.js'
import { isPseudoFsPath, isTrustedExecutable, resolveExecutable } from './exec.js'

const PKG_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(PKG_DIR, 'scripts', 'render.py')
const ASSETS_DIR = join(PKG_DIR, 'assets')
const KEEP_IMAGES = 3
const execFileAsync = promisify(execFile)

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' })

function execFileWithSignal(bin, args, options, signal) {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let child
    let aborted = false
    const onAbort = () => {
      aborted = true
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }
    const done = (error, stdout, stderr) => {
      signal?.removeEventListener('abort', onAbort)
      if (aborted) reject(abortError())
      else if (error) reject(error)
      else resolve({ stdout, stderr })
    }
    try {
      child = execFile(bin, args, options, done)
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      }
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    }
  })
}

const COLORS = { all: '#3D6FD6', session: '#258051', today: '#CA6328', week: '#167F84', month: '#8554BB' }
const CLIENT_COLORS = { dsh: '#3D6FD6', codex: '#258051', antigravity: '#8554BB', claude: '#B04C2C' }

const IMAGE_MODEL_MAX = 28
const IMAGE_SOURCE_MAX = 18
const STALE_TEMP_MS = 60 * 60 * 1000
const TEMP_BASE_PREFIX = 'dsh-usage-'
const RUN_PREFIX = 'run-'

export function safeEnsureDir(dir) {
  if (typeof dir !== 'string' || dir === '') return false
  let target
  try {
    target = resolve(dir)
  } catch {
    return false
  }
  if (isPseudoFsPath(target)) return false
  const missing = []
  let cursor = target
  while (true) {
    let stat
    try {
      stat = statSync(cursor)
    } catch {
      stat = undefined
    }
    if (stat !== undefined) {
      if (!stat.isDirectory()) return false
      break
    }
    missing.push(cursor)
    const parent = dirname(cursor)
    if (parent === cursor || missing.length > 32) return false
    cursor = parent
  }
  for (const segment of missing.reverse()) {
    try {
      mkdirSync(segment)
    } catch (error) {
      if (error?.code !== 'EEXIST') return false
    }
    try {
      if (!statSync(segment).isDirectory()) return false
    } catch {
      return false
    }
  }
  return true
}

const selfUid = () => process.getuid?.()
const tempBaseName = () => `${TEMP_BASE_PREFIX}${selfUid() ?? 'u'}`

function openTempBase(root) {
  const uid = selfUid()
  const target = join(root, tempBaseName())
  let st
  try {
    st = lstatSync(target)
  } catch (error) {
    if (error?.code !== 'ENOENT') return undefined
    try {
      mkdirSync(target, { mode: 0o700 })
      st = lstatSync(target)
    } catch {
      return undefined
    }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return undefined
  if (uid !== undefined && st.uid !== uid) return undefined
  if (uid !== undefined && (st.mode & 0o077) !== 0) {
    try {
      chmodSync(target, 0o700)
      st = lstatSync(target)
    } catch {
      return undefined
    }
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid) return undefined
  }
  return target
}

function cleanStaleTempDirs(base, now = Date.now()) {
  const uid = selfUid()
  let names
  try {
    names = readdirSync(base)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(RUN_PREFIX)) continue
    const target = join(base, name)
    let st
    try {
      st = lstatSync(target)
    } catch {
      continue
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue
    if (uid !== undefined && st.uid !== uid) continue
    if (now - st.mtimeMs <= STALE_TEMP_MS) continue
    try {
      rmSync(target, { recursive: true, force: true })
    } catch {
      // best effort
    }
  }
}

export function pickTempDir(ledger) {
  const candidates = [tmpdir(), process.env.TMPDIR, process.env.TMP, process.env.TEMP]
  if (typeof ledger?.home === 'string' && ledger.home !== '') {
    candidates.push(join(ledger.home, 'cache', 'dsh-go-token-usage', 'tmp'))
  }
  const seen = new Set()
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    let root
    try {
      root = resolve(candidate)
    } catch {
      continue
    }
    if (seen.has(root)) continue
    seen.add(root)
    if (!safeEnsureDir(root)) continue
    const base = openTempBase(root)
    if (base === undefined) continue
    cleanStaleTempDirs(base)
    try {
      return mkdtempSync(join(base, RUN_PREFIX))
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

let pythonState
let pythonFailedAt = 0
let pythonBin
let rendererPromise

function pythonCandidates() {
  const candidates = []
  const override = String(process.env.DSH_TOKEN_USAGE_PYTHON ?? '').trim()
  if (override !== '') candidates.push(override)
  for (const fixed of ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3', '/system/bin/python3']) {
    candidates.push(fixed)
  }
  for (const name of ['python3', 'python']) {
    const resolved = resolveExecutable(name)
    if (resolved !== undefined) candidates.push(resolved)
  }
  return [...new Set(candidates)].filter((bin) => isTrustedExecutable(bin))
}

export function canRender() {
  if (pythonState === true) {
    if (typeof pythonBin === 'string' && isTrustedExecutable(pythonBin)) return true
    pythonState = undefined
    pythonBin = undefined
  }
  if (pythonFailedAt !== 0 && Date.now() - pythonFailedAt < 60_000) return false
  for (const bin of pythonCandidates()) {
    try {
      execFileSync(bin, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL' })
      pythonBin = bin
      pythonState = true
      return true
    } catch {
      // try the next name
    }
  }
  pythonState = false
  pythonFailedAt = Date.now()
  return false
}

export function ensureRenderer() {
  if (pythonState === true && typeof pythonBin === 'string' && isTrustedExecutable(pythonBin)) return Promise.resolve(pythonBin)
  if (pythonState === true) {
    pythonState = undefined
    pythonBin = undefined
  }
  if (rendererPromise === undefined) {
    rendererPromise = probeAsync().finally(() => {
      rendererPromise = undefined
    })
  }
  return rendererPromise
}

async function probeAsync() {
  for (const bin of pythonCandidates()) {
    try {
      await execFileAsync(bin, ['-c', 'import PIL'], { timeout: 3000, killSignal: 'SIGKILL' })
      pythonBin = bin
      pythonState = true
      return bin
    } catch {
      // try the next name
    }
  }
  pythonState = false
  pythonFailedAt = Date.now()
  throw new Error('missing-python')
}

const clock = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const stamp = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Whether a single external filter has no valid data (error/empty/not-detected/disabled). */
function isBlankExternal(ledger, effective) {
  if (!isExternalSource(effective) || typeof ledger.clientStates !== 'function') return false
  const st = ledger.clientStates()?.[effective]
  return st !== undefined
    && (st.status === 'error' || st.status === 'empty' || st.status === 'not-detected' || st.status === 'disabled')
}

/** The JSON the Python renderer draws (supports client filtering & share section). */
export function cardData({ ledger, scope, locale, now = Date.now(), source = 'all' }) {
  const w = words(locale)
  const en = words('en-US')
  const effective = resolveFilterSource(ledger, source)
  const blankExternal = isBlankExternal(ledger, effective)
  const multiActive = typeof ledger.hasEnabledExternalSources === 'function'
    && ledger.hasEnabledExternalSources()
    && (ledger.availableSources?.().length ?? 1) > 1
  const includeSession = typeof scope?.sessionId === 'string' && scope.sessionId !== ''
    && (!multiActive || effective === 'all' || effective === 'dsh')
  const sessionId = includeSession ? scope.sessionId : null
  const session = sessionId === null ? undefined : ledger.session(sessionId)
  const sessionCoverage = sessionId !== null ? ledger.sessionCacheCoverage(sessionId) : undefined

  const today = blankExternal ? undefined : ledger.window(1, effective)
  const week = blankExternal ? undefined : ledger.window(7, effective)
  const month = blankExternal ? undefined : ledger.window(30, effective)
  const all = blankExternal ? undefined : ledger.allTime(effective)
  const weekCovered = blankExternal ? 0 : ledger.coveredDays(7, effective)
  const monthCovered = blankExternal ? 0 : ledger.coveredDays(30, effective)
  const todayCoverage = blankExternal ? undefined : ledger.windowCacheCoverage(1, effective)
  const weekCoverage = blankExternal ? undefined : ledger.windowCacheCoverage(7, effective)
  const monthCoverage = blankExternal ? undefined : ledger.windowCacheCoverage(30, effective)
  const allCoverage = blankExternal ? undefined : ledger.allCacheCoverage(effective)
  const average = (totals, covered) =>
    (totals === undefined || totals.calls === 0 ? '—' : displayCompact(Math.round(totalTokens(totals) / Math.max(1, covered))))
  const row = (wordsFor, label, totals, color, extra, coverage) => ({
    label,
    value: totals === undefined ? '—' : displayCompact(totalTokens(totals)),
    unit: wordsFor.tokens,
    meta: `${wordsFor.hit} ${hitRateText(totals, coverage, localeFor(wordsFor))}`,
    extra,
    color,
  })
  const ioExtra = (wordsFor, totals) => (totals === undefined
    ? ''
    : `${wordsFor.inputTotal} ${displayCompact(totals.input + totals.cached + totals.cacheWrite)} · ${wordsFor.output} ${displayCompact(totals.output)}`)
  const windowExtra = (wordsFor, totals, covered) => (totals === undefined
    ? ''
    : `${wordsFor.daily} ${average(totals, covered)} · ${wordsFor.days} ${covered}`)
  const buildRows = (wordsFor) => {
    const rows = [
      row(wordsFor, wordsFor.all, all, COLORS.all, ioExtra(wordsFor, all), allCoverage),
    ]
    if (sessionId !== null) {
      rows.push(row(wordsFor, wordsFor.session, session, COLORS.session, ioExtra(wordsFor, session), sessionCoverage))
    }
    rows.push(
      row(wordsFor, wordsFor.today, today, COLORS.today, ioExtra(wordsFor, today), todayCoverage),
      row(wordsFor, wordsFor.week, week, COLORS.week, windowExtra(wordsFor, week, weekCovered), weekCoverage),
      row(wordsFor, wordsFor.month, month, COLORS.month, windowExtra(wordsFor, month, monthCovered), monthCoverage),
    )
    return rows
  }
  const localeFor = (wordsFor) => (wordsFor === en ? 'en-US' : locale ?? 'zh-CN')
  const buildModels = (wordsFor) => (blankExternal
    ? []
    : ledger.todayModels(6, effective).map(([provider, model, tokens]) => ({
        name: sanitizeLabel(model, IMAGE_MODEL_MAX),
        source: sanitizeLabel(sourceLabel(provider, localeFor(wordsFor)), IMAGE_SOURCE_MAX),
        value: displayCompact(tokens),
      })))

  const shares = multiActive && effective === 'all' && typeof ledger.clientShares === 'function'
    ? ledger.clientShares(null)
    : []
  const buildClients = (wordsFor) => {
    const loc = localeFor(wordsFor)
    return shares.map((item) => {
      const noNum = item.status === 'error' || item.status === 'empty' || item.status === 'not-detected'
      return {
        name: sanitizeLabel(clientLabel(item.id, loc), 20),
        status: sanitizeLabel(clientStatusLabel(item, loc), 16),
        percent: noNum ? '—' : percent(item.share),
        ratio: noNum ? 0 : item.share,
        value: noNum ? '—' : displayCompact(item.tokens),
        color: CLIENT_COLORS[item.id] ?? '#3D6FD6',
      }
    })
  }

  const titleFor = (wordsFor) => {
    if (!multiActive || effective === 'all') return wordsFor.title
    return `${wordsFor.title} · ${clientLabel(effective, localeFor(wordsFor))}`
  }
  const footerFor = (wordsFor) => (multiActive ? wordsFor.imageFooterMulti : wordsFor.imageFooter)

  const rows = buildRows(w)
  const models = buildModels(w)
  const clients = buildClients(w)
  const data = {
    title: titleFor(w),
    subtitle: clock(now),
    rows,
    clientsTitle: clients.length > 0 ? w.clientShare : '',
    clients,
    modelsTitle: w.models,
    models,
    modelCol: w.modelCol,
    sourceCol: w.sourceCol,
    tokensCol: w.tokensCol,
    footer: footerFor(w),
  }
  if (w !== en) {
    const enRows = buildRows(en)
    const enModels = buildModels(en)
    const enClients = buildClients(en)
    data.fallback = {
      title: titleFor(en),
      clientsTitle: enClients.length > 0 ? en.clientShare : '',
      clients: enClients.map((item) => ({ name: item.name, status: item.status })),
      modelsTitle: en.models,
      modelCol: en.modelCol,
      sourceCol: en.sourceCol,
      tokensCol: en.tokensCol,
      footer: footerFor(en),
      rows: enRows.map((item) => ({ label: item.label, meta: item.meta, extra: item.extra })),
      models: enModels.map((item) => ({ source: item.source })),
    }
  }
  return data
}

function assertAssetsInsidePackage() {
  const pkg = realpathSync(PKG_DIR)
  let assets
  try {
    assets = realpathSync(ASSETS_DIR)
  } catch {
    return
  }
  if (assets !== pkg && !assets.startsWith(pkg + sep)) throw new Error('assets-dir-outside-package')
}

function prune(current, protectedNames = [], keep = KEEP_IMAGES) {
  try {
    const entries = readdirSync(ASSETS_DIR)
      .filter((name) => /^usage-\d{8}-\d{6}(-[a-z0-9]+)?\.png$/.test(name))
      .map((name) => ({ name, mtime: statSync(join(ASSETS_DIR, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    const keepNames = new Set(entries.slice(0, keep).map((entry) => entry.name))
    if (current !== undefined) keepNames.add(current)
    for (const name of protectedNames) keepNames.add(name)
    for (const entry of entries) if (!keepNames.has(entry.name)) rmSync(join(ASSETS_DIR, entry.name), { force: true })
  } catch {
    // best effort
  }
}

/**
 * Render one card and return bridge asset URL, aspect ratio and caption.
 * @param {{ ledger: any, scope?: any, locale?: string, now?: number, outDir?: string, protectedFiles?: string[], signal?: AbortSignal, source?: string }} options
 */
export async function renderUsageImage({ ledger, scope, locale, now = Date.now(), outDir = ASSETS_DIR, protectedFiles = [], signal, source = 'all' }) {
  if (signal?.aborted) throw abortError()
  let bin
  try {
    bin = await ensureRenderer()
  } catch {
    throw new Error('missing-python')
  }
  if (!isTrustedExecutable(bin)) {
    pythonState = undefined
    pythonBin = undefined
    throw new Error('missing-python')
  }
  if (signal?.aborted) throw abortError()
  const effective = resolveFilterSource(ledger, source)
  const data = cardData({ ledger, scope, locale, now, source: effective })
  if (outDir === ASSETS_DIR) assertAssetsInsidePackage()
  if (!safeEnsureDir(outDir)) throw new Error('assets-dir-unwritable')
  const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  const base = `usage-${stamp(now)}-${suffix}`
  const file = join(outDir, `${base}.png`)
  const tempDir = pickTempDir(ledger)
  if (tempDir === undefined) throw new Error('no-temp-dir')
  const input = join(tempDir, 'card.json')
  writeFileSync(input, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 })
  let size = { width: 1080, height: 1500 }
  let claimed = false
  try {
    let fd
    try {
      fd = openSync(file, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600)
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error('output-collision')
      throw error
    }
    claimed = true
    closeSync(fd)
    const { stdout } = await execFileWithSignal(bin, [SCRIPT, input, file], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1 << 20,
      killSignal: 'SIGKILL',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    }, signal)
    try { chmodSync(file, 0o600) } catch { /* best effort */ }
    if (stdout) size = JSON.parse(stdout)
  } catch (error) {
    if (claimed) rmSync(file, { force: true })
    throw error
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  if (outDir === ASSETS_DIR) {
    const protectedNames = []
    for (const item of protectedFiles) {
      const name = basename(String(item))
      if (name !== '' && name !== `${base}.png`) protectedNames.push(name)
    }
    prune(basename(file), protectedNames)
  }
  const blankExternal = isBlankExternal(ledger, effective)
  const today = blankExternal ? undefined : ledger.window(1, effective)
  const todayCoverage = blankExternal ? undefined : ledger.windowCacheCoverage(1, effective)
  const tokens = today === undefined ? '—' : displayCompact(totalTokens(today))
  const hit = hitRateText(today, todayCoverage, locale)
  const w = words(locale)
  return {
    src: `asset:${basename(file)}`,
    aspect: Math.round((size.width / size.height) * 1000) / 1000,
    caption: `${w.today} ${tokens} tokens · ${w.hit} ${hit}`,
    tokens,
    hit,
    todayTotals: today === undefined ? undefined : { ...today },
    todayCoverage: todayCoverage === undefined ? undefined : { ...todayCoverage },
    file,
  }
}
