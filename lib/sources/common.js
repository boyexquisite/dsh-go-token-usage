// Shared helpers for all usage source adapters (DSH, Codex CLI, Antigravity CLI):
// path resolution, symlink-safe regular file reads, streaming line splitting,
// and unified record folding/restoration for external sources.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isPseudoFsPath } from '../exec.js'
import {
  addTotals,
  dayKey,
  emptyTotals,
  eventToTotals,
  isDayKey,
  isPlainObject,
  modelKey,
  promptTokens,
  sanitizeBucket,
  sanitizeCoverage,
  totalTokens,
  usableTime,
} from '../tally.js'

/** A cached record from a different timezone must be re-read into the right days. */
export const NO_TZ = -9999
export const currentTzOffset = () => -new Date().getTimezoneOffset()

/** Whether `target` is one of `dirs` or lives under one of them. */
export const isUnder = (target, dirs) => {
  for (const dir of dirs) if (target === dir || target.startsWith(dir + path.sep)) return true
  return false
}

/** Safely resolve the user home directory without throwing on Android/minimal uids. */
export function resolveUserHome() {
  const pick = (value) => {
    const text = String(value ?? '').trim()
    if (text === '' || text === '/' || text === '\\') return ''
    if (isPseudoFsPath(text)) return ''
    return text
  }
  for (const name of ['HOME', 'USERPROFILE']) {
    const value = pick(process.env[name])
    if (value !== '') return value
  }
  try {
    const home = pick(os.homedir())
    if (home !== '') return home
  } catch {
    // SystemError on Android app uids
  }
  return ''
}

/** Clean a configured directory path, returning '' if empty or pointing at pseudo-fs. */
export function cleanDirPath(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '' || text === '/' || text === '\\') return ''
  if (isPseudoFsPath(text)) return ''
  return path.resolve(text)
}

/**
 * Resolve a source's data directory from explicit options, environment variables,
 * or the default location under the user's home directory.
 * @param {{
 *   explicitDir?: string,
 *   explicitHome?: string,
 *   envDir?: string,
 *   envHome?: string,
 *   homeSubdir: string,
 *   defaultParts: string[],
 *   env?: Record<string, string | undefined>,
 * }} spec
 */
export function resolveSourceDir(spec) {
  const env = spec.env ?? process.env
  const direct = cleanDirPath(spec.explicitDir)
  if (direct !== '') return direct
  const homeOverride = cleanDirPath(spec.explicitHome)
  if (homeOverride !== '') return path.join(homeOverride, spec.homeSubdir)
  if (spec.envDir) {
    const fromEnvDir = cleanDirPath(env[spec.envDir])
    if (fromEnvDir !== '') return fromEnvDir
  }
  if (spec.envHome) {
    const fromEnvHome = cleanDirPath(env[spec.envHome])
    if (fromEnvHome !== '') return path.join(fromEnvHome, spec.homeSubdir)
  }
  const userHome = resolveUserHome()
  if (userHome === '') return ''
  return path.join(userHome, ...spec.defaultParts)
}

/**
 * Resolve a log/database path safely for opening with O_NOFOLLOW.
 * Symlinks whose target remains inside `rootDir` are followed once; symlinks
 * escaping `rootDir` (or pseudo-fs targets) are refused so hostile links never
 * read arbitrary files on rooted hosts.
 */
export function safeOpenPath(file, rootDir) {
  if (isPseudoFsPath(file)) throw new Error('refusing pseudo-fs path')
  let link
  try {
    link = fs.lstatSync(file)
  } catch {
    return file
  }
  if (!link.isSymbolicLink()) return file
  let real
  let rootReal
  try {
    real = fs.realpathSync(file)
    rootReal = fs.realpathSync(rootDir)
  } catch {
    return file // broken link: let open fail cleanly
  }
  if (isPseudoFsPath(real)) throw new Error('symlink target in pseudo-fs')
  const rel = path.relative(rootReal, real)
  const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  if (!inside) throw new Error('symlink escapes source root')
  return real
}

/** Turn byte chunks into UTF-8 lines with bounded memory and line count. */
export async function* splitLines(chunks, { maxLineBytes = 32 * 1024 * 1024, maxLines = 2_000_000 } = {}) {
  let carry = null
  let discarding = false
  let lineCount = 0
  for await (const decoded of chunks) {
    const chunk = carry === null ? decoded : Buffer.concat([carry, decoded])
    carry = null
    let start = 0
    for (;;) {
      const newline = chunk.indexOf(0x0a, start)
      if (newline === -1) break
      if (!discarding) {
        lineCount += 1
        if (lineCount > maxLines) throw new Error('too many log lines')
        yield chunk.toString('utf8', start, newline)
      }
      discarding = false
      start = newline + 1
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start)
      if (rest.length > maxLineBytes) {
        // A single line that big is not a usage record; dropping it keeps a
        // crafted log from exhausting memory.
        discarding = true
      } else {
        carry = rest
      }
    }
  }
  if (carry !== null && !discarding) yield carry.toString('utf8')
}

/** Stream an uncompressed UTF-8 file line by line with FIFO/symlink/size guards. */
export async function* streamTextLines(file, { rootDir, maxLogBytes, maxLineBytes, maxLines }) {
  const flags = fs.constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : ((fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)))
  let target
  try {
    target = safeOpenPath(file, rootDir)
  } catch (error) {
    throw new Error(`cannot open log: ${error?.message ?? error}`)
  }
  let handle
  try {
    handle = await fsp.open(target, flags)
  } catch (error) {
    throw new Error(`cannot open log: ${error?.code ?? error?.message ?? error}`)
  }
  try {
    const st = await handle.stat()
    if (!st.isFile()) throw new Error('log is not a regular file')
    if (st.size > maxLogBytes) throw new Error('log is too large')
    if (st.size === 0) throw new Error('empty log')
    // Snapshot size up front so concurrent appends cannot make this unbounded.
    const stream = handle.createReadStream({ start: 0, end: st.size - 1, autoClose: false })
    try {
      yield* splitLines(stream, { maxLineBytes, maxLines })
    } finally {
      stream.destroy()
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Empty cached record for an external source (Codex / Antigravity).
 * Uses the exact same day/model/cache bucket conventions as DSH records.
 * @param {'codex' | 'antigravity'} source
 */
export function emptyExternalRecord(source) {
  return {
    source,
    id: '',
    provider: '',
    days: {},
    models: {},
    cacheDays: {},
    cachePrompt: {},
    totals: emptyTotals(),
    lastTime: 0,
    eventCount: 0,
    partial: false,
    missing: false,
    mtimeMs: 0,
    size: 0,
    ctimeMs: -1,
    walMtimeMs: 0,
    walSize: -1,
    walCtimeMs: -1,
    tzOffset: NO_TZ,
    /** Optional response IDs (Antigravity) for cross-DB duplicate detection. */
    responseIds: [],
  }
}

/**
 * Fold normalized usage events into an external source record.
 * Events with zero billed tokens are skipped; timestamps fall back to `fallbackTime`.
 */
export function foldNormalizedEvents(rec, events, fallbackTime) {
  rec.days = {}
  rec.models = {}
  rec.cacheDays = {}
  rec.cachePrompt = {}
  rec.totals = emptyTotals()
  rec.lastTime = 0
  rec.eventCount = 0
  const fallback = usableTime(fallbackTime) ? fallbackTime : Date.now()
  for (const ev of events) {
    if (ev.total <= 0) continue
    const time = usableTime(ev.timestamp) ? ev.timestamp : fallback
    const day = dayKey(time)
    const totals = eventToTotals(ev)
    const bucket = rec.days[day] ?? (rec.days[day] = emptyTotals())
    addTotals(bucket, totals)
    addTotals(rec.totals, totals)
    if (ev.model !== '') {
      const byModel = rec.models[day] ?? (rec.models[day] = {})
      const providerKey = ev.provider !== '' && ev.provider !== ev.source ? `${ev.source}:${ev.provider}` : ev.source
      const key = modelKey(providerKey, ev.model)
      byModel[key] = (byModel[key] ?? 0) + ev.total
    }
    if (ev.cacheCounters === true) {
      rec.cacheDays[day] = (rec.cacheDays[day] ?? 0) + 1
      const prompt = promptTokens(totals)
      if (prompt > 0) rec.cachePrompt[day] = (rec.cachePrompt[day] ?? 0) + prompt
    }
    if (time > rec.lastTime) rec.lastTime = time
    rec.eventCount += 1
  }
  rec.tzOffset = currentTzOffset()
  return rec
}

/**
 * Restore one cached external source record, validating every counter and day key.
 * Returns undefined for corrupt or malformed entries.
 * @param {'codex' | 'antigravity'} source
 * @param {any} raw
 */
export function restoreExternalRecord(source, raw) {
  if (!isPlainObject(raw)) return undefined
  if (raw.days !== undefined && !isPlainObject(raw.days)) return undefined
  const days = {}
  for (const [day, bucket] of Object.entries(isPlainObject(raw.days) ? raw.days : {})) {
    const clean = isDayKey(day) ? sanitizeBucket(bucket) : undefined
    if (clean === undefined) return undefined
    days[day] = clean
  }
  const models = {}
  for (const [day, byModel] of Object.entries(isPlainObject(raw.models) ? raw.models : {})) {
    if (!isPlainObject(byModel)) continue
    const clean = {}
    for (const [key, value] of Object.entries(byModel)) if (Number.isFinite(value) && value > 0) clean[key] = value
    if (Object.keys(clean).length > 0) models[day] = clean
  }
  const responseIds = Array.isArray(raw.responseIds)
    ? raw.responseIds.filter((item) => typeof item === 'string' && item !== '' && item.length <= 256)
    : []
  const restored = {
    ...emptyExternalRecord(source),
    id: typeof raw.id === 'string' ? raw.id : '',
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    days,
    models,
    cacheDays: sanitizeCoverage(raw.cacheDays) ?? {},
    cachePrompt: sanitizeCoverage(raw.cachePrompt) ?? {},
    lastTime: Number.isFinite(raw.lastTime) && raw.lastTime >= 0 ? raw.lastTime : 0,
    eventCount: Number.isInteger(raw.eventCount) && raw.eventCount >= 0 ? raw.eventCount : 0,
    partial: raw.partial === true,
    missing: raw.missing === true,
    mtimeMs: Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : 0,
    size: Number.isFinite(raw.size) ? raw.size : 0,
    ctimeMs: Number.isFinite(raw.ctimeMs) ? raw.ctimeMs : -1,
    walMtimeMs: Number.isFinite(raw.walMtimeMs) ? raw.walMtimeMs : 0,
    walSize: Number.isFinite(raw.walSize) ? raw.walSize : -1,
    walCtimeMs: Number.isFinite(raw.walCtimeMs) ? raw.walCtimeMs : -1,
    tzOffset: Number.isFinite(raw.tzOffset) ? raw.tzOffset : NO_TZ,
    responseIds,
  }
  restored.totals = emptyTotals()
  for (const bucket of Object.values(days)) addTotals(restored.totals, bucket)
  return restored
}

/**
 * Deterministic winner when two files hold copies of the same external session id.
 * Order: more events → more total tokens → still on disk → bigger file → file path.
 */
export function compareExternalCopies(a, b) {
  if ((a.record.eventCount ?? 0) !== (b.record.eventCount ?? 0)) {
    return (b.record.eventCount ?? 0) - (a.record.eventCount ?? 0)
  }
  const aTokens = totalTokens(a.record.totals)
  const bTokens = totalTokens(b.record.totals)
  if (aTokens !== bTokens) return bTokens - aTokens
  const aMissing = a.record.missing === true ? 1 : 0
  const bMissing = b.record.missing === true ? 1 : 0
  if (aMissing !== bMissing) return aMissing - bMissing
  if ((a.record.size ?? 0) !== (b.record.size ?? 0)) return (b.record.size ?? 0) - (a.record.size ?? 0)
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0
}

/**
 * Lightweight presence check for an external source directory (never reads file
 * contents or credentials — only checks whether the directory exists and has
 * at least one matching candidate entry, or is accessible).
 */
export function probeDirectory(dir) {
  if (typeof dir !== 'string' || dir === '' || isPseudoFsPath(dir)) {
    return { exists: false, readable: false }
  }
  try {
    const st = fs.statSync(dir)
    if (!st.isDirectory()) return { exists: true, readable: false }
    fs.accessSync(dir, fs.constants.R_OK)
    return { exists: true, readable: true }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { exists: false, readable: false }
    }
    return { exists: true, readable: false }
  }
}
