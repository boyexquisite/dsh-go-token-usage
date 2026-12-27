// Shared by incremental scans and independent recounts of DSH session logs.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import {
  addTotals,
  bucketsEqual,
  dayKey,
  emptyTotals,
  isDayKey,
  isPlainObject,
  modelKey,
  promptTokens,
  sanitizeBucket,
  sanitizeCoverage,
  settlementOf,
  totalTokens,
  usableTime,
} from '../tally.js'
import { currentTzOffset, NO_TZ, safeOpenPath, sourceRoot, splitLines, streamTextLines } from './common.js'

/** `session.v<generation>.jsonl[.zstd]` — the only names a session directory contributes. */
export const LOG_NAME = /^session\.v(\d+)\.jsonl(\.zstd)?$/
/**
 * How old a session directory's mtime must be before its entry list is reused.
 * Creating or removing a name moves the directory's mtime, but on filesystems with
 * coarse (1 s, or 2 s on FAT) timestamps a name created in the same tick leaves it
 * untouched — so a freshly touched directory is always re-read instead.
 */
export const DIR_MTIME_TRUST_MS = 2000
/** One cached name list per session directory; plenty for a phone, bounded anyway. */
export const DIR_NAMES_MAX = 4096
/** Frames larger than this are decoded as a stream so memory stays bounded. */
const STREAM_FRAME_BYTES = 1 << 20
/** Older generations beyond this are ignored; the engine keeps at most a handful. */
export const MAX_GENERATIONS = 16

/** Normalize a session id for matching: `session-<uuid>` and `<uuid>` are the same chat. */
export function normalizeSessionId(id) {
  const text = typeof id === 'string' ? id.trim() : ''
  return text.startsWith('session-') ? text.slice('session-'.length) : text
}

/** One settlement slot, as a plain string key ("turn/step"). */
export const slotKey = (turn, step) => `${Number.isSafeInteger(turn) ? turn : ''}/${step}`

// Replayed parent settlements are already accounted for by the seed cut,
// including the interval before the first call of the new session.
export const settledThrough = rec => Math.max(
  Number.isSafeInteger(rec?.lastSeq) ? rec.lastSeq : -1,
  Number.isSafeInteger(rec?.inheritedCut) ? rec.inheritedCut : -1,
)

/** "Most complete generation wins" — the one rule shared by the live scan and by
 * Verify's recount: a newer header-only/partial generation must never replace a
 * complete older one, and a tie on log position falls back to the generation
 * number the engine serves, then to the newest file. Verify comparing against a
 * different winner than the scan is exactly how a fake token diff is reported. */
export const byCompleteness = (a, b) =>
  settledThrough(b.record) - settledThrough(a.record)
  || b.candidate.version - a.candidate.version
  || Number(a.record.missing === true) - Number(b.record.missing === true)
  || b.candidate.mtimeMs - a.candidate.mtimeMs
  || (a.candidate.file < b.candidate.file ? -1 : a.candidate.file > b.candidate.file ? 1 : 0)

/** Which of two copies of one session is more complete? <0 means `a` wins.
 * `#dedupeSessions()` (what the panel counts) and Verify's `recount()` (what the logs
 * say) must answer this the same way: the copies describe the same calls, so picking
 * different winners reports a fake token diff. Order: log position, then the generation
 * the engine serves, then a copy whose log still exists, then the bigger file, then the
 * name — so the choice stays deterministic when everything else ties. */
export const compareCopies = (a, b) => {
  const progress = settledThrough(b.record) - settledThrough(a.record)
  if (progress) return progress
  if ((a.record.version ?? 0) !== (b.record.version ?? 0)) return (b.record.version ?? 0) - (a.record.version ?? 0)
  const aMissing = a.record.missing === true ? 1 : 0
  const bMissing = b.record.missing === true ? 1 : 0
  if (aMissing !== bMissing) return aMissing - bMissing
  if ((a.record.size ?? 0) !== (b.record.size ?? 0)) return (b.record.size ?? 0) - (a.record.size ?? 0)
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0
}

export const emptyRecord = () => ({
  id: '',
  origin: '',
  createdAt: 0,
  days: {},
  models: {},
  turns: {},
  /** Settlements that reported cache counters, per day / per turn (null = unknown). */
  cacheDays: {},
  cacheTurns: {},
  /** Prompt tokens of just those settlements: the honest hit-rate denominator. */
  cachePrompt: {},
  cachePromptTurns: {},
  excludedReads: {},
  excludedReadsTurns: {},
  isSeeded: false,
  inheritedCut: -1,
  cacheSeen: false,
  coverageStamp: undefined,
  /** Generation number of the log file this record was read from (higher = newer). */
  version: 0,
  lastSeq: -1,
  lastTime: 0,
  // A live replacement must subtract the previous turn+step settlement.
  lastSlot: null,
  tzOffset: NO_TZ,
  tzName: '',
  totals: emptyTotals(),
})

/** One settlement slot, as booked: what a later settlement of the same turn+step replaces. */
export const emptySlot = () => ({
  turn: undefined,
  step: undefined,
  seq: -1,
  time: 0,
  day: '',
  totals: emptyTotals(),
  model: '',
  provider: '',
  cacheCounters: false,
  counted: false,
})

/** A cached/log-derived slot is trusted only when every field has the right shape. */
export const sanitizeSlot = (slot) => {
  if (!isPlainObject(slot)) return null
  const totals = sanitizeBucket(slot.totals)
  if (totals === undefined) return null
  const clean = emptySlot()
  clean.turn = Number.isSafeInteger(slot.turn) && slot.turn >= 0 ? slot.turn : undefined
  clean.step = Number.isSafeInteger(slot.step) && slot.step >= 0 ? slot.step : undefined
  clean.seq = Number.isSafeInteger(slot.seq) ? slot.seq : -1
  clean.time = usableTime(slot.time) ? slot.time : 0
  clean.day = isDayKey(slot.day) ? slot.day : ''
  clean.totals = totals
  clean.model = typeof slot.model === 'string' ? slot.model : ''
  clean.provider = typeof slot.provider === 'string' ? slot.provider : ''
  clean.cacheCounters = slot.cacheCounters === true
  clean.counted = slot.counted === true
  return clean
}

// Older caches only tracked how many calls reported reads. For a fully
// covered day or turn the input total is already its exact denominator.
// Keep null for mixed buckets so the scan tries to recover them from logs.
function restorePrompts(raw, counts, buckets) {
  const saved = sanitizeCoverage(raw, { allowZero: true })
  if (saved !== null || !isPlainObject(counts)) return saved
  const result = {}
  for (const [key, bucket] of Object.entries(buckets)) {
    const count = counts[key] ?? 0
    if (!count) {
      if (bucket.cached > 0) return null
      continue
    }
    if (count !== bucket.calls) return null
    result[key] = promptTokens(bucket)
  }
  return result
}

/**
 * Restore one cached DSH record. Shared by #load and by the save-time merge, so a
 * record another instance wrote is held to exactly the same rules as one we read
 * ourselves. Returns undefined for a record whose shape cannot be trusted.
 */
export const restoreRecord = (rec) => {
  if (!isPlainObject(rec)) return undefined
  if (rec.days !== undefined && !isPlainObject(rec.days)) return undefined
  const days = {}
  for (const [day, bucket] of Object.entries(isPlainObject(rec.days) ? rec.days : {})) {
    const clean = isDayKey(day) ? sanitizeBucket(bucket) : undefined
    if (clean === undefined) return undefined
    days[day] = clean
  }
  const models = {}
  for (const [day, byModel] of Object.entries(isPlainObject(rec.models) ? rec.models : {})) {
    if (!isPlainObject(byModel)) continue
    const clean = {}
    for (const [key, value] of Object.entries(byModel)) if (Number.isSafeInteger(value) && value > 0) clean[key] = value
    if (Object.keys(clean).length > 0) models[day] = clean
  }
  const turns = {}
  for (const [turn, bucket] of Object.entries(isPlainObject(rec.turns) ? rec.turns : {})) {
    const clean = sanitizeBucket(bucket)
    if (clean !== undefined) turns[turn] = clean
  }
  const restored = {
    ...emptyRecord(),
    id: typeof rec.id === 'string' ? rec.id : '',
    origin: typeof rec.origin === 'string' ? rec.origin : '',
    createdAt: usableTime(rec.createdAt) ? rec.createdAt : 0,
    days,
    models,
    turns,
    cacheDays: sanitizeCoverage(rec.cacheDays),
    cacheTurns: sanitizeCoverage(rec.cacheTurns),
    excludedReads: sanitizeCoverage(rec.excludedReads) ?? {},
    excludedReadsTurns: sanitizeCoverage(rec.excludedReadsTurns) ?? {},
    cachePrompt: restorePrompts(rec.cachePrompt, rec.cacheDays, days),
    cachePromptTurns: restorePrompts(rec.cachePromptTurns, rec.cacheTurns, turns),
    isSeeded: rec.isSeeded === true,
    partial: rec.partial === true,
    inheritedCut: Number.isSafeInteger(rec.inheritedCut) ? rec.inheritedCut : -1,
    cacheSeen: rec.cacheSeen === true,
    version: Number.isSafeInteger(rec.version) ? rec.version : 0,
    lastSeq: Number.isSafeInteger(rec.lastSeq) ? rec.lastSeq : -1,
    lastTime: usableTime(rec.lastTime) ? rec.lastTime : 0,
    lastSlot: sanitizeSlot(rec.lastSlot),
    mtimeMs: Number.isFinite(rec.mtimeMs) ? rec.mtimeMs : 0,
    size: Number.isFinite(rec.size) ? rec.size : 0,
    ctimeMs: Number.isFinite(rec.ctimeMs) ? rec.ctimeMs : -1,
    // A cache from an older layout cannot be trusted for day boundaries: NO_TZ makes
    // the next scan re-read any log that is still on disk.
    tzOffset: Number.isFinite(rec.tzOffset) ? rec.tzOffset : NO_TZ,
    tzName: typeof rec.tzName === 'string' ? rec.tzName : '',
    // Aliases are a scan-time detail and are never restored from disk.
    missing: rec.missing === true,
  }
  restored.totals = emptyTotals()
  for (const bucket of Object.values(days)) addTotals(restored.totals, bucket)
  if (!sanitizeBucket(restored.totals)) return undefined
  return restored
}

/** Restore one saved live call (pending), or undefined when it cannot be trusted. */
export const restorePending = (entry) => {
  if (entry === null || typeof entry !== 'object') return undefined
  if (!Number.isSafeInteger(entry.seq) || entry.seq < 0 || !usableTime(entry.time)) return undefined
  const totals = sanitizeBucket(entry.totals)
  if (totals === undefined) return undefined
  // A void entry owns a settlement slot that bills nothing; every other entry is a call.
  const isVoid = entry.void === true && totalTokens(totals) === 0
  if (totals.calls < 1 && !isVoid) return undefined
  return {
    seq: entry.seq,
    time: entry.time,
    totals,
    model: typeof entry.model === 'string' ? entry.model : '',
    provider: typeof entry.provider === 'string' ? entry.provider : '',
    turn: Number.isSafeInteger(entry.turn) ? entry.turn : undefined,
    step: Number.isSafeInteger(entry.step) ? entry.step : undefined,
    cacheCounters: entry.cacheCounters === true,
    ...(isVoid ? { void: true } : {}),
    ...(entry.independent === true ? { independent: true } : {}),
    ...(Number.isFinite(entry.retryOpened) && entry.retryOpened >= -0.5 && entry.retryOpened < entry.seq
      ? { retryOpened: entry.retryOpened } : {}),
  }
}

export class ZstdTruncatedError extends Error {}

const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_SKIPPABLE_MASK = 0xfffffff0
const ZSTD_SKIPPABLE_MAGIC = 0x184d2a50

/** Validate frame boundaries, including incomplete writes and skippable frames. */
export function* zstdFrames(buffer) {
  let at = 0
  while (at < buffer.length) {
    if (buffer.length - at < 4) {
      const tail = buffer.subarray(at)
      const standard = [0x28, 0xb5, 0x2f, 0xfd]
      const skippable = [0x50, 0x2a, 0x4d, 0x18]
      const validPrefix = tail.every((byte, i) => byte === standard[i])
        || tail.every((byte, i) => i === 0 ? (byte & 0xf0) === 0x50 : byte === skippable[i])
      if (!validPrefix) throw new Error('zstd: bad frame magic')
      throw new ZstdTruncatedError('zstd: truncated frame magic')
    }
    const magic = buffer.readUInt32LE(at)
    if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
      if (buffer.length - at < 8) throw new ZstdTruncatedError('zstd: truncated skippable frame')
      const size = buffer.readUInt32LE(at + 4)
      at += 8 + size
      if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated skippable frame body')
      continue
    }
    if (magic !== ZSTD_MAGIC) throw new Error('zstd: bad frame magic')
    const start = at
    at += 4
    if (at >= buffer.length) throw new ZstdTruncatedError('zstd: truncated frame header')
    const descriptor = buffer[at]
    at += 1
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const fcsFlag = descriptor >> 6
    const dictFlag = descriptor & 0x03
    if (!singleSegment) at += 1 // window descriptor
    at += [0, 1, 2, 4][dictFlag] // dictionary id
    at += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag] // frame content size
    if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated frame header')
    for (;;) {
      if (buffer.length - at < 3) throw new ZstdTruncatedError('zstd: truncated block header')
      const header = buffer[at] | (buffer[at + 1] << 8) | (buffer[at + 2] << 16)
      at += 3
      const last = (header & 1) !== 0
      const blockType = (header >> 1) & 0x03
      const blockSize = (header >> 3) & 0x1fffff
      if (blockType === 3) throw new Error('zstd: reserved block type')
      at += blockType === 1 ? 1 : blockSize // RLE blocks carry one byte
      if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated block')
      if (last) break
    }
    if (checksum) at += 4
    if (at > buffer.length) throw new ZstdTruncatedError('zstd: truncated frame checksum')
    yield buffer.subarray(start, at)
  }
}

// Some Node builds silently stop at the first frame. Test the decoder itself.
let multiFrame
function acceptsJoinedFrames() {
  if (multiFrame === undefined) {
    try {
      const one = zlib.zstdCompressSync('x')
      multiFrame = zlib.zstdDecompressSync(Buffer.concat([one, one])).toString() === 'xx'
    } catch { multiFrame = false }
  }
  return multiFrame
}

function* completeFrames(buffer, onPartial) {
  let hasPrefix = false
  try {
    for (const frame of zstdFrames(buffer)) {
      hasPrefix = true
      yield frame
    }
  } catch (error) {
    if (!hasPrefix || !(error instanceof ZstdTruncatedError)) throw error
    onPartial()
  }
}

// Batch adjacent small frames without copying the compressed bytes.
function* decodeGroups(buffer, frames) {
  let start = 0, end = 0
  for (const frame of frames) {
    const at = frame.byteOffset - buffer.byteOffset
    if (end > start && (end !== at || at + frame.length - start > 128 * 1024)) {
      yield buffer.subarray(start, end)
      start = end
    }
    if (start === end) start = at
    end = at + frame.length
  }
  if (end > start) yield buffer.subarray(start, end)
}

// Node 22 stops at the first frame in each write. Feed distinct frames to one
// decoder so a long session does not allocate a native context for every event.
async function* decodeStream(frames, limit, signal) {
  const input = Readable.from(frames)
  const decoder = zlib.createZstdDecompress({ chunkSize: 64 * 1024 })
  input.on('error', error => decoder.destroy(error))
  input.pipe(decoder)
  let bytes = 0
  try {
    for await (const chunk of decoder) {
      signal?.throwIfAborted()
      bytes += chunk.length
      if (bytes > limit) throw new Error('decoded log is too large')
      yield chunk
    }
  } finally {
    input.destroy()
    decoder.destroy()
  }
  return bytes
}

async function* decodeZstdFrames(buffer, { maxDecodedBytes, onPartial, signal = undefined }) {
  const frames = completeFrames(buffer, onPartial)
  if (!acceptsJoinedFrames()) {
    yield* decodeStream(frames, maxDecodedBytes, signal)
    return
  }
  let nextYield = performance.now() + 12
  let total = 0
  for (const frame of decodeGroups(buffer, frames)) {
    if (performance.now() >= nextYield) {
      await yieldToHost()
      nextYield = performance.now() + 12
    }
    signal?.throwIfAborted()
    let out
    if (frame.length <= STREAM_FRAME_BYTES) {
      const remaining = maxDecodedBytes - total
      const maxOutputLength = Math.max(1, Math.min(remaining, 8 << 20))
      try {
        out = zlib.zstdDecompressSync(frame, { maxOutputLength })
      } catch (error) {
        if (error?.code !== 'ERR_BUFFER_TOO_LARGE' || maxOutputLength >= remaining) throw error
      }
    }
    if (out !== undefined) {
      total += out.length
      if (total > maxDecodedBytes) throw new Error('decoded log is too large')
      yield out
    } else {
      total += yield* decodeStream([frame], maxDecodedBytes - total, signal)
    }
  }
}

async function readRegularFile(file, home, limit, emptyMessage) {
  const flags = fs.constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : ((fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)))
  let target
  try {
    target = safeOpenPath(file, home)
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
    if (st.size > limit) throw new Error('log is too large')
    if (st.size === 0) throw new Error(emptyMessage)
    const buffer = Buffer.alloc(st.size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) throw new Error('log truncated during read')
      offset += bytesRead
    }
    return buffer
  } finally {
    await handle.close().catch(() => {})
  }
}

async function* dshLogLines(file, opts, onPartial) {
  // Allow both $DSH_HOME and a symlinked $DSH_HOME/sessions root while still
  // refusing symlinks that escape outside either boundary.
  const roots = [opts.home, path.join(opts.home, 'sessions')]
  if (!file.endsWith('.zstd')) {
    yield* streamTextLines(file, { ...opts, rootDir: roots, onOversizedLine: onPartial })
    return
  }
  opts.signal?.throwIfAborted()
  const buffer = await readRegularFile(file, roots, opts.maxLogBytes, 'zstd: empty log')
  opts.signal?.throwIfAborted()
  if (buffer.length === 0) throw new Error('zstd: empty log')
  yield* splitLines(decodeZstdFrames(buffer, { maxDecodedBytes: opts.maxDecodedBytes, onPartial, signal: opts.signal }), { ...opts, onOversizedLine: onPartial })
}

/** A settlement's day-stable time: the event's own, else the session start, else now. */
export function settlementTimeOf(settlement, rec, now) {
  if (usableTime(settlement.time)) return settlement.time
  if (usableTime(rec.createdAt)) return rec.createdAt
  return now()
}

/** Add one settlement's buckets (sign 1) or take them back (sign -1). */
function applySettlement(rec, settlement, sign, now) {
  const time = usableTime(settlement.time) ? settlement.time : settlementTimeOf(settlement, rec, now)
  const day = isDayKey(settlement.day) ? settlement.day : dayKey(time)
  const bucket = rec.days[day] ?? (rec.days[day] = emptyTotals())
  for (const key of Object.keys(bucket)) {
    const delta = sign * settlement.totals[key]
    bucket[key] += delta
    rec.totals[key] += delta
  }
  if (settlement.model !== '') {
    const byModel = rec.models[day] ?? (rec.models[day] = {})
    const key = modelKey(settlement.provider, settlement.model)
    byModel[key] = (byModel[key] ?? 0) + sign * totalTokens(settlement.totals)
  }
  if (settlement.turn !== undefined && settlement.turn >= 0) {
    const turnBucket = rec.turns[settlement.turn] ?? (rec.turns[settlement.turn] = emptyTotals())
    for (const key of Object.keys(turnBucket)) turnBucket[key] += sign * (settlement.totals[key] ?? 0)
  }
  if (!settlement.cacheCounters && settlement.totals.cached > 0) {
    const adjust = (map, key) => {
      const amount = (map[key] ?? 0) + sign * settlement.totals.cached
      if (amount > 0) map[key] = amount
      else delete map[key]
    }
    adjust(rec.excludedReads, day)
    if (settlement.turn != null) adjust(rec.excludedReadsTurns, settlement.turn)
  }
  if (settlement.cacheCounters === true) {
    rec.cacheDays[day] = (rec.cacheDays[day] ?? 0) + sign
    rec.cachePrompt = isPlainObject(rec.cachePrompt) ? rec.cachePrompt : {}
    rec.cachePrompt[day] = (rec.cachePrompt[day] ?? 0) + sign * promptTokens(settlement.totals)
    if (rec.cacheDays[day] <= 0) {
      delete rec.cacheDays[day]
      delete rec.cachePrompt[day]
    } else if (rec.cachePrompt[day] < 0) {
      rec.cachePrompt[day] = 0
    }
    if (settlement.turn !== undefined && settlement.turn >= 0) {
      rec.cacheTurns[settlement.turn] = (rec.cacheTurns[settlement.turn] ?? 0) + sign
      rec.cachePromptTurns = isPlainObject(rec.cachePromptTurns) ? rec.cachePromptTurns : {}
      rec.cachePromptTurns[settlement.turn] = (rec.cachePromptTurns[settlement.turn] ?? 0) + sign * promptTokens(settlement.totals)
      if (rec.cacheTurns[settlement.turn] <= 0) {
        delete rec.cacheTurns[settlement.turn]
        delete rec.cachePromptTurns[settlement.turn]
      } else if (rec.cachePromptTurns[settlement.turn] < 0) {
        rec.cachePromptTurns[settlement.turn] = 0
      }
    }
  }
}

/**
 * Apply one settlement to a DSH record with the engine's replacement rule.
 */
function foldSettlement(rec, last, settlement, now) {
  if (settlement.rejected === true) {
    rec.partial = true
    return last
  }
  const time = settlementTimeOf(settlement, rec, now)
  const day = dayKey(time)
  const entry = { ...settlement, time, day, counted: false }
  const sameSlot = last !== null && entry.step !== undefined
    && last.turn === entry.turn && last.step === entry.step
  const previous = sameSlot && last.counted ? last.totals : undefined
  const next = totalTokens(rec.totals) - (previous ? totalTokens(previous) : 0) + totalTokens(entry.totals)
  if (!Number.isSafeInteger(next)
    || !Number.isSafeInteger(rec.totals.reasoning - (previous?.reasoning ?? 0) + entry.totals.reasoning)) {
    rec.partial = true
    return last
  }
  if (sameSlot) {
    const sameBuckets = bucketsEqual(last.totals, entry.totals)
    const sameBooking = (last.day || dayKey(last.time)) === day
      && last.model === entry.model
      && last.provider === entry.provider
      && last.cacheCounters === entry.cacheCounters
      && last.totals.reasoning === entry.totals.reasoning
    if (sameBuckets && sameBooking) {
      if (entry.seq > rec.lastSeq) rec.lastSeq = entry.seq
      if (time > rec.lastTime) rec.lastTime = time
      last.seq = entry.seq
      rec.lastSlot = last
      return last
    }
    if (last.counted === true) applySettlement(rec, last, -1, now)
  }
  if (totalTokens(entry.totals) > 0) {
    entry.counted = true
    applySettlement(rec, entry, 1, now)
    if (entry.cacheCounters) rec.cacheSeen = true
  }
  if (entry.seq > rec.lastSeq) rec.lastSeq = entry.seq
  if (time > rec.lastTime) rec.lastTime = time
  rec.lastSlot = entry
  return entry
}

const usageEvents = new Set(['assistant/message', 'assistant/attempt', 'llm/retry-started', 'session/end-seed'])

/**
 * Parse one DSH session log file into a folded record.
 * @param {string} file
 * @param {{ home: string, maxLogBytes: number, maxLineBytes: number, maxDecodedBytes: number, maxLines: number, signal?: AbortSignal, now: () => number }} opts
 */
export async function parseDshSessionLog(file, opts) {
  const rec = emptyRecord()
  let seeded = false
  let headerSettled = false
  let cutSettled = false
  let last = null
  const buffered = []
  const itemOf = (event) => {
    if (event?.type === 'llm/retry-started') {
      const { turn, step } = event.data ?? {}
      return { retry: true, turn: Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined, step }
    }
    const settlement = settlementOf(event)
    return settlement === undefined ? undefined : { settlement }
  }
  const applyItem = (item) => {
    if (item.retry === true) {
      if (last !== null && Number.isSafeInteger(item.step) && last.turn === item.turn && last.step === item.step) {
        last = null
        rec.lastSlot = null
      }
      return
    }
    last = foldSettlement(rec, last, item.settlement, opts.now)
  }
  for await (let line of dshLogLines(file, opts, () => { rec.partial = true })) {
    if (line === '') continue
    if (line.charCodeAt(0) === 0xfeff && !headerSettled) line = line.slice(1)
    if (!line.trimStart().startsWith('{') || !line.trimEnd().endsWith('}')) {
      if (line.trim() !== '') rec.partial = true
      continue
    }
    // DSH normally writes the type first. Escaped or reordered keys fall
    // through to the JSON parser without scanning large tool outputs for usage.
    if (headerSettled) {
      const type = /^\s*\{\s*"type"\s*:\s*"([^"\\]+)"/.exec(line)?.[1]
      if (type && !usageEvents.has(type)) continue
    }
    let event
    try {
      event = JSON.parse(line)
    } catch {
      rec.partial = true
      continue
    }
    if (!headerSettled) {
      headerSettled = true
      if (event.type === 'session') {
        rec.id = typeof event.id === 'string' ? event.id : ''
        rec.origin = typeof event.origin === 'string' ? event.origin : ''
        rec.createdAt = usableTime(event.createdAt) ? event.createdAt : 0
        rec.isSeeded = event.isSeeded === true
        seeded = rec.isSeeded
        continue
      }
    }
    if (event.type === 'session/end-seed') {
      if (event.data?.inherited === true) {
        if (!seeded || cutSettled) {
          // A missing header meant we already folded the inherited prefix.
          const { id, origin, createdAt, partial } = rec
          Object.assign(rec, emptyRecord(), { id, origin, createdAt, partial })
          last = null
        }
        rec.isSeeded = true
        rec.inheritedCut = Number.isSafeInteger(event.seq) ? event.seq : -1
      } else if (seeded && !cutSettled) {
        for (const item of buffered) applyItem(item)
      }
      cutSettled = true
      buffered.length = 0
      continue
    }
    const item = itemOf(event)
    if (item === undefined) continue
    if (seeded && !cutSettled) buffered.push(item)
    else applyItem(item)
  }
  if (seeded && !cutSettled) {
    rec.tornSeeded = buffered.length > 0
    buffered.length = 0
  }
  rec.tzOffset = currentTzOffset()
  if (rec.id === '') rec.id = path.basename(path.dirname(file))
  return rec
}

/** Composite directory identity for the session-name cache (`dev:ino:birthtime`). */
const dirIdOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeMs}`

function cachedNames(dirNames, dirCacheEnabled, now, dir, dirStat) {
  if (!dirCacheEnabled) return undefined
  const entry = dirNames.get(dir)
  if (entry === undefined) return undefined
  const ctimeMs = dirStat.ctimeMs > 0 ? dirStat.ctimeMs : 0
  if (entry.id !== dirIdOf(dirStat)) return undefined
  if (entry.mtimeMs !== dirStat.mtimeMs || entry.ctimeMs !== ctimeMs) return undefined
  if (now() - dirStat.mtimeMs < DIR_MTIME_TRUST_MS) return undefined
  dirNames.delete(dir)
  dirNames.set(dir, entry)
  return entry.names
}

function rememberNames(dirNames, dirCacheEnabled, dir, dirStat, names) {
  if (!dirCacheEnabled) return
  dirNames.delete(dir)
  dirNames.set(dir, {
    id: dirIdOf(dirStat),
    mtimeMs: dirStat.mtimeMs,
    ctimeMs: dirStat.ctimeMs > 0 ? dirStat.ctimeMs : 0,
    names,
  })
  while (dirNames.size > DIR_NAMES_MAX) {
    const oldest = dirNames.keys().next()
    if (oldest.done === true) break
    dirNames.delete(oldest.value)
  }
}

async function readLogNames(dir) {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const names = []
  for (const entry of entries) if (LOG_NAME.test(entry.name)) names.push(entry.name)
  return names
}

async function statLogs(dir, names, signal) {
  const candidates = []
  const failed = []
  for (const name of names) {
    if (signal?.aborted) break
    const match = LOG_NAME.exec(name)
    if (match === null) continue
    const version = Number(match[1])
    if (!Number.isSafeInteger(version)) continue
    const file = path.join(dir, name)
    let st
    try {
      st = await fsp.stat(file)
    } catch {
      failed.push(file)
      continue
    }
    if (!st.isFile()) {
      failed.push(file)
      continue
    }
    candidates.push({ file, version, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs > 0 ? st.ctimeMs : 0 })
  }
  return { candidates, failed }
}

/**
 * Discover DSH session log candidates under `$DSH_HOME/sessions`, one entry per
 * session, newest generation first.
 */
export async function discoverDshSessionFiles({ home, dirNames, dirCacheEnabled, now, signal = undefined }) {
  const root = path.join(home, 'sessions')
  const sessions = []
  const { failure } = await sourceRoot(root)
  if (failure) return { sessions, rootMissing: failure.rootMissing, unavailable: failure.unavailable }
  const roots = [home, root]
  let projects
  try {
    projects = await fsp.readdir(root, { withFileTypes: true })
  } catch (error) {
    const missing = error?.code === 'ENOENT'
    return { sessions, rootMissing: missing, unavailable: missing ? [] : [root] }
  }
  const unavailable = []
  const seenDirs = new Set()
  for (const project of projects) {
    if (signal?.aborted) break
    const projectDir = path.join(root, project.name)
    let projectStat
    try {
      if (project.isSymbolicLink()) safeOpenPath(projectDir, roots)
      projectStat = await fsp.stat(projectDir)
    } catch {
      unavailable.push(projectDir)
      continue
    }
    if (!projectStat.isDirectory()) {
      unavailable.push(projectDir)
      continue
    }
    let sessionDirs
    try {
      sessionDirs = await fsp.readdir(projectDir, { withFileTypes: true })
    } catch {
      unavailable.push(projectDir)
      continue
    }
    for (const session of sessionDirs) {
      if (signal?.aborted) break
      const dir = path.join(projectDir, session.name)
      let dirStat
      try {
        if (session.isSymbolicLink()) safeOpenPath(dir, roots)
        dirStat = await fsp.stat(dir)
      } catch {
        dirNames.delete(dir)
        unavailable.push(dir)
        continue
      }
      if (!dirStat.isDirectory()) {
        dirNames.delete(dir)
        unavailable.push(dir)
        continue
      }
      let names = cachedNames(dirNames, dirCacheEnabled, now, dir, dirStat)
      let fromCache = names !== undefined
      if (names === undefined) {
        names = await readLogNames(dir)
        if (names === undefined) {
          dirNames.delete(dir)
          unavailable.push(dir)
          continue
        }
      }
      let read = await statLogs(dir, names, signal)
      let partialDirFailure = false
      if (read.failed.length > 0) {
        dirNames.delete(dir)
        if (!fromCache) {
          for (const file of read.failed) unavailable.push(file)
          partialDirFailure = true
        } else {
          fromCache = false
          const fresh = await readLogNames(dir)
          if (fresh === undefined) {
            unavailable.push(dir)
            continue
          }
          names = fresh
          read = await statLogs(dir, names, signal)
          if (read.failed.length > 0) {
            for (const file of read.failed) unavailable.push(file)
            partialDirFailure = true
          }
        }
      }
      if (!partialDirFailure) {
        rememberNames(dirNames, dirCacheEnabled, dir, dirStat, names)
        seenDirs.add(dir)
      }
      const { candidates } = read
      if (candidates.length === 0) continue
      candidates.sort((a, b) => b.version - a.version || b.mtimeMs - a.mtimeMs)
      sessions.push({ candidates: candidates.slice(0, MAX_GENERATIONS) })
    }
  }
  for (const dir of [...dirNames.keys()]) if (!seenDirs.has(dir)) dirNames.delete(dir)
  return { sessions, rootMissing: false, unavailable }
}
