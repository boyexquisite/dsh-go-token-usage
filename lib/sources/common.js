// Shared helpers for all usage source adapters:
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

/** Local calendar day for `ms` in a fixed UTC offset (minutes, e.g. +480 for UTC+8). */
export function dayKeyWithOffset(ms, tzOffsetMinutes) {
  if (!Number.isFinite(tzOffsetMinutes) || tzOffsetMinutes === NO_TZ) return dayKey(ms)
  const shifted = new Date(ms + tzOffsetMinutes * 60_000)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Whether `target` is one of `dirs` or lives under one of them. */
export const isUnder = (target, dirs) => {
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir === '') continue
    if (target === dir || target.startsWith(dir + path.sep)) return true
  }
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

const MAX_SCAN_DEPTH = 8

function insideRoot(root, file) {
  const rel = path.relative(root, file)
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Recursively discover `.jsonl` session logs under `rootDir` using `stat`
 * (proot/FUSE safe) with symlink-loop protection.
 */
export async function discoverJsonlFiles(rootDir) {
  if (typeof rootDir !== 'string' || rootDir === '' || isPseudoFsPath(rootDir)) {
    return { files: [], rootMissing: true, rootError: false, unavailable: [] }
  }
  let rootStat
  try {
    rootStat = await fsp.stat(rootDir)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { files: [], rootMissing: true, rootError: false, unavailable: [] }
    }
    return { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  }
  if (!rootStat.isDirectory()) {
    return { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  }
  const files = []
  const unavailable = []
  let rootReal
  try {
    rootReal = await fsp.realpath(rootDir)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { files: [], rootMissing: true, rootError: false, unavailable: [] }
    }
    return { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  }
  const visitedDirs = new Set()

  const walk = async (dir, depth) => {
    if (depth > MAX_SCAN_DEPTH) return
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
    if (isPseudoFsPath(real) || visitedDirs.has(real)) return
    visitedDirs.add(real)
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      unavailable.push(dir)
      return
    }
    for (const entry of entries) {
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
        files.push({
          file: full,
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs > 0 ? st.ctimeMs : 0,
        })
      }
    }
  }

  await walk(rootDir, 0)
  // If root itself could not be read at all (EACCES during readdir), flag rootError.
  const rootError = unavailable.includes(rootDir) && files.length === 0
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return { files, rootMissing: false, rootError, unavailable }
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
      if (insideRoot(fs.realpathSync(root), real)) {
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
 * Turn byte chunks into UTF-8 lines with bounded memory and line count.
 * @param {AsyncIterable<Buffer>} chunks
 * @param {{ maxLineBytes?: number, maxLines?: number, onOversizedLine?: () => void }} [options]
 */
export async function* splitLines(chunks, { maxLineBytes = 32 * 1024 * 1024, maxLines = 2_000_000, onOversizedLine = undefined } = {}) {
  // Join fragments once per line. Re-copying the whole prefix on every
  // decompressor chunk makes long tool responses quadratic.
  let parts = []
  let length = 0
  let lineCount = 0
  for await (const chunk of chunks) {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start)
      const end = newline < 0 ? chunk.length : newline
      length += end - start
      if (newline < 0) {
        if (length <= maxLineBytes) parts.push(chunk.subarray(start))
        else parts = []
        break
      }
      if (++lineCount > maxLines) throw new Error('too many log lines')
      if (length <= maxLineBytes) {
        if (parts.length === 0) yield chunk.toString('utf8', start, end)
        else {
          parts.push(chunk.subarray(start, end))
          yield Buffer.concat(parts, length).toString('utf8')
        }
      } else {
        onOversizedLine?.()
      }
      parts = []
      length = 0
      start = newline + 1
    }
  }
  if (length > maxLineBytes) {
    onOversizedLine?.()
  } else if (length > 0) {
    if (++lineCount > maxLines) throw new Error('too many log lines')
    yield Buffer.concat(parts, length).toString('utf8')
  }
}

/**
 * Stream an uncompressed UTF-8 file line by line with FIFO/symlink/size guards.
 * @param {string} file
 * @param {{ rootDir: string | string[], maxLogBytes: number, maxLineBytes?: number, maxLines?: number, onOversizedLine?: () => void }} options
 */
export async function* streamTextLines(file, { rootDir, maxLogBytes, maxLineBytes, maxLines, onOversizedLine = undefined }) {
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
      yield* splitLines(stream, { maxLineBytes, maxLines, onOversizedLine })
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
    /** Response IDs for cross-file duplicate detection. */
    responseIds: [],
    skippedResponseIds: [],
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
      rec.cachePrompt[day] = (rec.cachePrompt[day] ?? 0) + promptTokens(totals)
    }
    if (time > rec.lastTime) rec.lastTime = time
    rec.eventCount += 1
  }
  const foldedTokens = totalTokens(rec.totals)
  if (!Number.isInteger(rec.rawEventCount) || rec.rawEventCount < rec.eventCount) rec.rawEventCount = rec.eventCount
  if (!Number.isFinite(rec.rawTokens) || rec.rawTokens < foldedTokens) rec.rawTokens = foldedTokens
  rec.tzOffset = currentTzOffset()
  return rec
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
    for (const [key, value] of Object.entries(byModel)) if (Number.isFinite(value) && value > 0) clean[key] = value
    if (Object.keys(clean).length > 0) models[day] = clean
  }
  const responseIds = Array.isArray(raw.responseIds)
    ? raw.responseIds.filter((item) => typeof item === 'string' && item !== '' && item.length <= 256)
    : []
  const restored = {
    ...emptyExternalRecord(source),
    id: typeof raw.id === 'string' ? raw.id : '',
    parserVersion: Number.isInteger(raw.parserVersion) ? raw.parserVersion : 0,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    days,
    models,
    cacheDays: sanitizeCoverage(raw.cacheDays) ?? {},
    cachePrompt: sanitizeCoverage(raw.cachePrompt, { allowZero: true }) ?? {},
    lastTime: Number.isFinite(raw.lastTime) && raw.lastTime >= 0 ? raw.lastTime : 0,
    eventCount: Number.isInteger(raw.eventCount) && raw.eventCount >= 0 ? raw.eventCount : 0,
    rawEventCount: Number.isInteger(raw.rawEventCount) && raw.rawEventCount >= 0 ? raw.rawEventCount : 0,
    rawTokens: Number.isFinite(raw.rawTokens) && raw.rawTokens >= 0 ? raw.rawTokens : 0,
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
    skippedResponseIds: Array.isArray(raw.skippedResponseIds)
      ? raw.skippedResponseIds.filter((id) => typeof id === 'string' && id !== '' && id.length <= 256)
      : [],
  }
  restored.totals = emptyTotals()
  for (const bucket of Object.values(days)) addTotals(restored.totals, bucket)
  const minRawEvents = restored.eventCount + restored.skippedResponseIds.length
  if (restored.rawEventCount < minRawEvents) restored.rawEventCount = minRawEvents
  const minRawTokens = totalTokens(restored.totals)
  if (restored.rawTokens < minRawTokens) restored.rawTokens = minRawTokens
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
