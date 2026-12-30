import { setImmediate as yieldToHost } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { cleanDirPath, isPseudoFsPath, resolveUserHome } from '../exec.js'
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

// Equal offsets today can hide different calendar days during daylight saving.
export function currentTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' }
  catch { return process.env.TZ || '' }
}

// Codex and Claude use ISO timestamps or numeric epochs. Ten digits denote
// Unix seconds for contemporary logs, including fractional-second exports.
export function parseTimestamp(value) {
  let ms = value
  if (typeof value === 'string') {
    const text = value.trim()
    ms = /^[+-]?\d+(?:\.\d+)?$/.test(text) ? Number(text) : Date.parse(text)
  }
  if (typeof ms !== 'number') return 0
  if (ms >= 1e9 && ms < 1e10) ms = Math.round(ms * 1000)
  return usableTime(ms) ? ms : 0
}

/** Local calendar day for `ms` in a fixed UTC offset (minutes, e.g. +480 for UTC+8). */
export function dayKeyWithOffset(ms, tzOffsetMinutes) {
  if (!Number.isFinite(tzOffsetMinutes) || tzOffsetMinutes === NO_TZ) return dayKey(ms)
  const shifted = new Date(ms + tzOffsetMinutes * 60_000)
  const y = shifted.getUTCFullYear()
  if (!(y >= 0 && y <= 9999)) return dayKey(ms)
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${String(y).padStart(4, '0')}-${m}-${d}`
}

/** Whether `target` is one of `dirs` or lives under one of them. */
export const isUnder = (target, dirs) => {
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir === '') continue
    if (target === dir || target.startsWith(dir + path.sep)) return true
  }
  return false
}

export { cleanDirPath, resolveUserHome }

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
  // A rejected explicit location must never enable an unrelated default.
  for (const [value, home] of [
    [spec.explicitDir, false], [spec.explicitHome, true],
    [spec.envDir && env[spec.envDir], false], [spec.envHome && env[spec.envHome], true],
  ]) {
    if (typeof value !== 'string' || !value.trim()) continue
    const dir = cleanDirPath(value)
    return dir && home ? path.join(dir, spec.homeSubdir) : dir
  }
  const userHome = resolveUserHome(env)
  if (userHome === '') return ''
  return path.join(userHome, ...spec.defaultParts)
}

const MAX_SCAN_DEPTH = 32

function insideRoot(root, file) {
  const rel = path.relative(root, file)
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

// Run before listing a configured directory, including symlinks to a root.
export async function sourceRoot(rootDir) {
  const missing = { files: [], rootMissing: true, rootError: false, unavailable: [] }
  const error = { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  if (!cleanDirPath(rootDir)) return { failure: missing }
  try {
    const real = await fsp.realpath(rootDir)
    if (!cleanDirPath(real)) return { failure: error }
    if (!(await fsp.stat(real)).isDirectory()) return { failure: missing }
    return { real }
  } catch (err) {
    return { failure: err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? missing : error }
  }
}

// Never trust a recycled inode without the device and creation time.
export const fileIdOf = (st) =>
  st.ino > 0 && st.birthtimeMs > 0 ? [st.dev, st.ino, st.birthtimeMs].join(':') : ''

// Preserve the link-to-owner mapping during a scan. Older indexes can
// contain every name of one file, including paths through linked directories.
export function sourceFiles(root, suffix) {
  const unique = new Map()
  const links = new Map()
  const dirs = new Map()
  const linkDir = (dir, target) => {
    if (dir !== target) dirs.set(dir, target)
  }
  const add = (name, target, st, wal = undefined) => {
    const fileKey = fileIdOf(st)
    const key = st.nlink > 1 && fileKey ? fileKey : target
    if (key !== name) links.set(name, key)
    const file = target.endsWith(suffix) ? target : name
    const prior = unique.get(key)
    const delta = (wal?.walSize ?? 0) - (prior?.walSize ?? 0)
    if (prior && (delta < 0 || (!delta && prior.file <= file))) return
    unique.set(key, {
      file, fileKey, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs > 0 ? st.ctimeMs : 0, ...wal,
    })
  }
  const ownerOf = file => {
    let name = file
    if (dirs.size && isUnder(file, [root])) {
      name = root
      for (const part of path.relative(root, file).split(path.sep)) {
        name = path.join(name, part)
        name = dirs.get(name) ?? name
      }
    }
    return unique.get(links.get(name) ?? name)?.file
  }
  const list = () => [...unique.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return { add, linkDir, list, ownerOf }
}

/** Discover JSONL files once per physical log, even through in-tree links. */
export async function discoverJsonlFiles(rootDir, signal = undefined) {
  const { real: rootReal, failure } = await sourceRoot(rootDir)
  if (failure) return failure
  const index = sourceFiles(rootDir, '.jsonl')
  const unavailable = []
  const visitedDirs = new Set()

  const walk = async (dir, depth) => {
    if (signal?.aborted) return
    let real
    try {
      real = await fsp.realpath(dir)
    } catch {
      unavailable.push(dir)
      return
    }
    if (!insideRoot(rootReal, real)) {
      unavailable.push(dir)
      return
    }
    const canonical = path.join(rootDir, path.relative(rootReal, real))
    index.linkDir(dir, canonical)
    if (visitedDirs.has(real)) return
    dir = canonical
    if (isPseudoFsPath(real) || depth > MAX_SCAN_DEPTH) {
      unavailable.push(dir)
      return
    }
    visitedDirs.add(real)
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      unavailable.push(dir)
      return
    }
    for (const entry of entries) {
      if (signal?.aborted) return
      const full = path.join(dir, entry.name)
      let st
      try {
        st = await fsp.stat(full)
      } catch {
        unavailable.push(full)
        continue
      }
      if (st.isDirectory()) {
        await walk(full, depth + 1)
      } else if (st.isFile() && entry.name.endsWith('.jsonl')) {
        let target = full
        if (entry.isSymbolicLink()) {
          const realFile = await fsp.realpath(full).catch(() => '')
          if (!realFile || !insideRoot(rootReal, realFile) || isPseudoFsPath(realFile)) {
            unavailable.push(full)
            continue
          }
          target = path.join(rootDir, path.relative(rootReal, realFile))
        }
        index.add(full, target, st)
      }
    }
  }

  await walk(rootDir, 0)
  // If root itself could not be read at all (EACCES during readdir), flag rootError.
  const files = index.list()
  const rootError = unavailable.includes(rootDir) && files.length === 0
  return { files, ownerOf: index.ownerOf, rootMissing: false, rootError, unavailable }
}

// Check the entire path: a regular file can be inside a symlinked directory.
export function safeOpenPath(file, rootDir) {
  if (isPseudoFsPath(file)) throw new Error('refusing pseudo-fs path')
  const real = fs.realpathSync(file)
  if (isPseudoFsPath(real)) throw new Error('symlink target in pseudo-fs')
  const roots = Array.isArray(rootDir) ? rootDir : [rootDir]
  let allowed = false
  for (const root of roots) {
    if (typeof root !== 'string' || root === '') continue
    try {
      const base = fs.realpathSync(root)
      if (cleanDirPath(base) && insideRoot(base, real)) {
        allowed = true
        break
      }
    } catch {
      // Try remaining allowed roots.
    }
  }
  if (!allowed) throw new Error('symlink escapes source root')
  return real
}

/**
 * @typedef {{
 *   maxLineBytes?: number, maxOversizedBytes?: number, maxLines?: number, signal?: AbortSignal,
 *   onOversizedLine?: () => void, skipLine?: (line: Buffer) => boolean,
 * }} LineOptions
 */

/**
 * Turn byte chunks into UTF-8 lines with bounded memory and line count.
 * @param {AsyncIterable<Buffer>} chunks
 * @param {LineOptions} [options]
 */
export async function* splitLines(chunks, options = {}) {
  const { maxLineBytes = 32 * 1024 * 1024, maxOversizedBytes = Infinity, maxLines = 2_000_000,
    onOversizedLine, skipLine, signal } = options
  // Keep skipped rows in the line numbering used for fallback event IDs.
  const decode = bytes => skipLine?.(bytes) ? '' : bytes.toString('utf8')
  // Join fragments once per line to avoid quadratic copying of tool responses.
  let parts = []
  let length = 0
  let oversizedBytes = 0
  let lineCount = 0
  for await (const chunk of chunks) {
    let start = 0
    while (start < chunk.length) {
      signal?.throwIfAborted()
      const newline = chunk.indexOf(0x0a, start)
      const end = newline < 0 ? chunk.length : newline
      length += end - start
      // Bound time spent discarding malformed rows, even if the file is a
      // giant sparse extent with no newline. Normal rows don't use this budget.
      if (length > maxLineBytes && oversizedBytes + length > maxOversizedBytes) {
        throw new Error('too many bytes in oversized log lines')
      }
      if (newline < 0) {
        if (length <= maxLineBytes) parts.push(chunk.subarray(start))
        else parts = []
        break
      }
      if (++lineCount > maxLines) throw new Error('too many log lines')
      if (length <= maxLineBytes) {
        if (parts.length === 0) {
          yield skipLine ? decode(chunk.subarray(start, end)) : chunk.toString('utf8', start, end)
        } else {
          parts.push(chunk.subarray(start, end))
          yield decode(Buffer.concat(parts, length))
        }
      } else {
        oversizedBytes += length
        onOversizedLine?.()
      }
      parts = []
      length = 0
      start = newline + 1
    }
  }
  signal?.throwIfAborted()
  if (length > maxLineBytes) {
    onOversizedLine?.()
  } else if (length > 0) {
    if (++lineCount > maxLines) throw new Error('too many log lines')
    yield decode(Buffer.concat(parts, length))
  }
}

export async function openLogFile(file, rootDir) {
  const flags = fs.constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : ((fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)))
  try {
    return await fsp.open(safeOpenPath(file, rootDir), flags)
  } catch (cause) {
    throw new Error(`cannot open log: ${cause?.code ?? cause?.message ?? cause}`, { cause })
  }
}

/**
 * Stream an uncompressed UTF-8 file line by line with FIFO/symlink/size guards.
 * @param {string} file
 * @param {LineOptions & { rootDir: string | string[], maxLogBytes: number, highWaterMark?: number }} options
 */
export async function* streamTextLines(file, options) {
  const { rootDir, maxLogBytes, highWaterMark, signal } = options
  signal?.throwIfAborted()
  const handle = await openLogFile(file, rootDir)
  try {
    const st = await handle.stat()
    if (!st.isFile()) throw new Error('log is not a regular file')
    if (!Number.isSafeInteger(st.size) || st.size > maxLogBytes) throw new Error('log is too large')
    if (st.size === 0) throw new Error('empty log')
    signal?.throwIfAborted()
    // Snapshot size up front so concurrent appends cannot make this unbounded.
    const stream = handle.createReadStream({ start: 0, end: st.size - 1, highWaterMark, autoClose: false, signal })
    try {
      yield* splitLines(stream, options)
      if (stream.bytesRead !== st.size) throw new Error('log truncated during read')
    } finally {
      stream.destroy()
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Empty cached record for an external source.
 * Uses the exact same day/model/cache bucket conventions as DSH records.
 * @param {import('../tally.js').ExternalSourceId} source
 */
export function emptyExternalRecord(source) {
  return {
    source,
    id: '',
    provider: '',
    parserVersion: 0,
    days: {},
    models: {},
    cacheDays: {},
    cachePrompt: {},
    excludedReads: {},
    totals: emptyTotals(),
    lastTime: 0,
    eventCount: 0,
    /** Pre-dedupe completeness for stable copy ranking across cross-file response dedupe. */
    rawEventCount: 0,
    rawTokens: 0,
    partial: false,
    missing: false,
    mtimeMs: 0,
    size: 0,
    ctimeMs: -1,
    walMtimeMs: 0,
    walSize: -1,
    walCtimeMs: -1,
    tzOffset: NO_TZ,
    tzName: '',
    /** Response IDs for cross-file duplicate detection. */
    responseIds: [],
    skippedResponseIds: [],
  }
}

// Resolve competing snapshots of one response before summing file totals.
export function preferUsageSnapshot(candidate, previous) {
  for (const field of ['total', 'cacheCounters', 'timestamp', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'model']) {
    if (candidate[field] !== previous[field]) return candidate[field] > previous[field]
  }
  return false
}

/**
 * Fold normalized usage events into an external source record.
 * Events with zero billed tokens are skipped; timestamps fall back to `fallbackTime`.
 */
function startFold(rec) {
  rec.days = {}
  rec.models = {}
  rec.cacheDays = {}
  rec.cachePrompt = {}
  rec.excludedReads = {}
  rec.totals = emptyTotals()
  rec.lastTime = 0
  rec.eventCount = 0
}

function foldRange(rec, events, fallback, from, to) {
  for (let index = from; index < to; index++) {
    const ev = events[index]
    if (ev.total <= 0) continue
    if (!Number.isSafeInteger(totalTokens(rec.totals) + ev.total)) {
      rec.partial = true
      continue
    }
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
      rec.cachePrompt[day] = (rec.cachePrompt[day] ?? 0) + promptTokens(totals)
    } else if (totals.cached) {
      rec.excludedReads[day] = (rec.excludedReads[day] ?? 0) + totals.cached
    }
    if (time > rec.lastTime) rec.lastTime = time
    rec.eventCount += 1
  }
}

// A joined response can bill more than this file contains. Comparing
// those imported counters to the next raw scan would look like truncation.
const joinedCounters = rec => rec.source === 'claude' && (rec.joined || rec.fragmentBase)

function finishFold(rec) {
  const foldedTokens = totalTokens(rec.totals)
  if (!Number.isInteger(rec.rawEventCount) || rec.rawEventCount < rec.eventCount) rec.rawEventCount = rec.eventCount
  if (!Number.isSafeInteger(rec.rawTokens) || (!joinedCounters(rec) && rec.rawTokens < foldedTokens)) {
    rec.rawTokens = foldedTokens
  }
  rec.tzOffset = currentTzOffset()
  return rec
}

// Cache reconciliation during shutdown must finish synchronously.
export function foldNormalizedEvents(rec, events, fallbackTime) {
  startFold(rec)
  foldRange(rec, events, usableTime(fallbackTime) ? fallbackTime : Date.now(), 0, events.length)
  return finishFold(rec)
}

// A large file can contain tens of thousands of responses. Let the UI handle
// cancellations between batches while building the new, unpublished record.
export async function foldExternalEvents(rec, events, fallbackTime, signal) {
  const fallback = usableTime(fallbackTime) ? fallbackTime : Date.now()
  startFold(rec)
  for (let i = 0; i < events.length; i += 2048) {
    if (i) await yieldToHost()
    signal?.throwIfAborted()
    foldRange(rec, events, fallback, i, Math.min(i + 2048, events.length))
  }
  return finishFold(rec)
}

// Oversized response IDs must still match after a cache round trip or a log move.
export function boundedResponseId(id) {
  return id.length <= 256 ? id : 'long:' + createHash('sha256').update(id).digest('hex')
}

function restoreResponseIds(ids) {
  return Array.isArray(ids)
    ? ids.filter(id => typeof id === 'string' && id !== '').map(boundedResponseId)
    : []
}

/**
 * Restore one cached external source record, validating every counter and day key.
 * Returns undefined for corrupt or malformed entries.
 * @param {import('../tally.js').ExternalSourceId} source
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
    for (const [key, value] of Object.entries(byModel)) if (Number.isSafeInteger(value) && value > 0) clean[key] = value
    if (Object.keys(clean).length > 0) models[day] = clean
  }
  /** @type {ReturnType<typeof emptyExternalRecord> & {
   *   fileKey: string, responseReadings?: number[][], claudeKeys?: [number | string, ...string[]][], joined?: boolean, fragmentBase?: string, fragments?: [string, string, number, number][]
   * }} */
  const restored = {
    ...emptyExternalRecord(source),
    id: typeof raw.id === 'string' ? raw.id : '',
    fileKey: typeof raw.fileKey === 'string' && raw.fileKey.length <= 96 ? raw.fileKey : '',
    parserVersion: Number.isSafeInteger(raw.parserVersion) ? raw.parserVersion : 0,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    days,
    models,
    cacheDays: sanitizeCoverage(raw.cacheDays) ?? {},
    excludedReads: sanitizeCoverage(raw.excludedReads) ?? {},
    cachePrompt: sanitizeCoverage(raw.cachePrompt, { allowZero: true }) ?? {},
    lastTime: usableTime(raw.lastTime) ? raw.lastTime : 0,
    eventCount: Number.isSafeInteger(raw.eventCount) && raw.eventCount >= 0 ? raw.eventCount : 0,
    rawEventCount: Number.isSafeInteger(raw.rawEventCount) && raw.rawEventCount >= 0 ? raw.rawEventCount : 0,
    rawTokens: Number.isSafeInteger(raw.rawTokens) && raw.rawTokens >= 0 ? raw.rawTokens : 0,
    partial: raw.partial === true,
    missing: raw.missing === true,
    mtimeMs: Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : 0,
    size: Number.isFinite(raw.size) ? raw.size : 0,
    ctimeMs: Number.isFinite(raw.ctimeMs) ? raw.ctimeMs : -1,
    walMtimeMs: Number.isFinite(raw.walMtimeMs) ? raw.walMtimeMs : 0,
    walSize: Number.isFinite(raw.walSize) ? raw.walSize : -1,
    walCtimeMs: Number.isFinite(raw.walCtimeMs) ? raw.walCtimeMs : -1,
    tzOffset: Number.isFinite(raw.tzOffset) ? raw.tzOffset : NO_TZ,
    tzName: typeof raw.tzName === 'string' ? raw.tzName : '',
    responseIds: restoreResponseIds(raw.responseIds),
    skippedResponseIds: restoreResponseIds(raw.skippedResponseIds),
  }
  if (source !== 'codex' && raw.checksum && raw.readingChecksum && Array.isArray(raw.responseReadings)
    && raw.responseReadings.length === restored.eventCount
    && raw.responseReadings.every(row => Array.isArray(row) && row.length >= 6 && row.length <= 16
      && row.every(n => n === null || (Number.isFinite(n) && n >= 0)))) {
    restored.responseReadings = raw.responseReadings
  }
  if (source === 'claude') {
    if (raw.claudeKeys !== undefined) {
      const digest = id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)
      const secondary = id => typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/.test(id)
      if (!Array.isArray(raw.claudeKeys) || !raw.claudeKeys.every(keys => {
        if (!Array.isArray(keys) || (keys[1] !== '' && !secondary(keys[1])) || (!keys[1] && !keys[2])) return false
        const slot = keys[0]
        if (slot) {
          const id = typeof slot !== 'number' ? slot : slot > 0
            ? restored.responseIds[slot - 1] : restored.skippedResponseIds[-slot - 1]
          return digest(id) && keys.every((value, i) => i < 2 || secondary(value))
        }
        return keys.length === 4 && keys[0] === '' && (keys[2] === '' || secondary(keys[2]))
          && (keys[3] === '' || digest(keys[3]))
      })) return undefined
      restored.claudeKeys = raw.claudeKeys
    }
    if (raw.joined === true) restored.joined = true
    if (typeof raw.fragmentBase === 'string' && /^[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{43}$/.test(raw.fragmentBase)) restored.fragmentBase = raw.fragmentBase
    if (Array.isArray(raw.fragments)) {
      const skipped = new Set(restored.skippedResponseIds)
      // Zero-only fields can refer to an unbilled response. Keep them
      // out of the list of charges another file must own.
      const parts = raw.fragments.filter(part => Array.isArray(part) && part.length === 4
        && (skipped.has(part[0]) || (part[3] === 0 && (part[1] === 'input' || part[1] === 'cacheRead')
          && typeof part[0] === 'string' && /^[0-9a-f]{64}$/.test(part[0])))
        && ['input', 'output', 'cacheRead', 'cacheWrite'].includes(part[1]) && usableTime(part[2])
        && Number.isSafeInteger(part[3]) && part[3] >= 0)
      if (parts.length) restored.fragments = parts
    }
  }
  restored.totals = emptyTotals()
  for (const bucket of Object.values(days)) addTotals(restored.totals, bucket)
  if (!sanitizeBucket(restored.totals)) return undefined
  const minRawEvents = restored.eventCount + restored.skippedResponseIds.length
  if (restored.rawEventCount < minRawEvents) restored.rawEventCount = minRawEvents
  const minRawTokens = totalTokens(restored.totals)
  if (!joinedCounters(restored) && restored.rawTokens < minRawTokens) restored.rawTokens = minRawTokens
  return restored
}

/**
 * Deterministic winner when two files hold copies of the same external session id.
 * Ranks by pre-dedupe completeness so cross-file response deduplication never
 * demotes a surviving live copy below a stale/missing duplicate.
 * Order: raw events → raw tokens → still on disk → bigger file → file path.
 */
export function compareExternalCopies(a, b) {
  const aEvents = Math.max(a.record.rawEventCount ?? 0, (a.record.eventCount ?? 0) + (a.record.skippedResponseIds?.length ?? 0))
  const bEvents = Math.max(b.record.rawEventCount ?? 0, (b.record.eventCount ?? 0) + (b.record.skippedResponseIds?.length ?? 0))
  if (aEvents !== bEvents) return bEvents - aEvents
  const aTokens = Math.max(a.record.rawTokens ?? 0, totalTokens(a.record.totals))
  const bTokens = Math.max(b.record.rawTokens ?? 0, totalTokens(b.record.totals))
  if (aTokens !== bTokens) return bTokens - aTokens
  const aMissing = a.record.missing === true ? 1 : 0
  const bMissing = b.record.missing === true ? 1 : 0
  if (aMissing !== bMissing) return aMissing - bMissing
  if ((a.record.size ?? 0) !== (b.record.size ?? 0)) return (b.record.size ?? 0) - (a.record.size ?? 0)
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0
}

/** Check directory presence and access without reading logs. */
export function probeDirectory(dir) {
  if (!cleanDirPath(dir)) {
    return { exists: false, readable: false }
  }
  try {
    const st = fs.statSync(dir)
    if (!st.isDirectory()) return { exists: true, readable: false }
    if (!cleanDirPath(fs.realpathSync.native(dir))) return { exists: true, readable: false }
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK)
    return { exists: true, readable: true }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { exists: false, readable: false }
    }
    return { exists: true, readable: false }
  }
}
