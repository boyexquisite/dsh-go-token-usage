// DSH live + durable records use index.json. Opt-in clients have a separate
// external-config.json and external-index.json under the same cache directory.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  addTotals,
  dayKey,
  emptyTotals,
  eventToTotals,
  EXTERNAL_SOURCE_IDS,
  isDayKey,
  isPlainObject,
  isSourceId,
  isExternalSource,
  lastDays,
  modelKey,
  promptTokens,
  SOURCE_IDS,
  splitModelKey,
  sumDays,
  totalTokens,
  usableTime,
} from './tally.js'
import { isPseudoFsPath, resolveHome } from './exec.js'
import {
  compareExternalCopies,
  dayKeyWithOffset,
  discoverJsonlFiles,
  foldNormalizedEvents,
  currentTzOffset,
  isUnder,
  NO_TZ,
  probeDirectory,
  restoreExternalRecord,
} from './sources/common.js'
import {
  byCompleteness,
  compareCopies,
  discoverDshSessionFiles,
  LOG_NAME,
  normalizeSessionId,
  parseDshSessionLog,
  restorePending,
  restoreRecord,
  settlementTimeOf,
  slotKey,
} from './sources/dsh.js'
import { parseClaudeLog, resolveClaudeDir } from './sources/claude.js'
import { CODEX_PARSER_VERSION, parseCodexLog, resolveCodexDir } from './sources/codex.js'
import { discoverAntigravityDbs, hasBuiltinSqlite, parseAntigravityDb, resolveAntigravityDir } from './sources/antigravity.js'

export { normalizeSessionId }

// v11 gives every retry slot a monotonic opened/consumed position. Older writers
// see the newer version and leave it alone instead of resurrecting stale markers.
const INDEX_VERSION = 11
const EXTERNAL_INDEX_VERSION = 1
const EXTERNAL_CONFIG_VERSION = 1
const SAVE_DEBOUNCE_MS = 4000
const SAVE_LOCK_WAIT_MS = 1500
const SAVE_LOCK_RETRY_MS = 25
const SAVE_LOCK_DISPOSE_WAIT_MS = 250
const SAVE_LOCK_STALE_MS = 60_000
const SAVE_LOCK_ANCIENT_MS = 30 * 60_000

/**
 * Composite lock file identity (`dev:ino:birthtimeNs`): protects against inode reuse
 * when a stale lock is reclaimed and another process recreates the same filename.
 */
const lockIdOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeNs}`

const totalCalls = (days) => {
  let calls = 0
  for (const bucket of days.values()) calls += bucket.calls
  return calls
}

const sumCacheCalls = (cacheDays) => {
  let calls = 0
  for (const count of cacheDays.values()) calls += count
  return calls
}

const emptyAgg = () => ({
  days: new Map(),
  modelsByDay: new Map(),
  cacheDays: new Map(),
  cachePromptDays: new Map(),
  cacheUnknownDays: new Map(),
  excludedReadsDays: new Map(),
  allCalls: 0,
  allCacheCalls: 0,
  allCacheUnknown: 0,
})

const clearAgg = (agg) => {
  agg.days.clear()
  agg.modelsByDay.clear()
  agg.cacheDays.clear()
  agg.cachePromptDays.clear()
  agg.cacheUnknownDays.clear()
  agg.excludedReadsDays.clear()
  agg.allCalls = 0
  agg.allCacheCalls = 0
  agg.allCacheUnknown = 0
}

const liveTotals = (usage) => {
  if (!isPlainObject(usage)) return undefined
  const totals = emptyTotals()
  for (const key of Object.keys(totals)) {
    const value = usage[key]
    if (!Number.isSafeInteger(value) || value < 0) return undefined
    totals[key] = value
  }
  return totals.calls >= 1 ? totals : undefined
}

const procStartTick = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const tick = Number.parseInt(fields[19], 10)
    return Number.isInteger(tick) ? tick : undefined
  } catch {
    return undefined
  }
}

const PROCESS_START_TICK = procStartTick(process.pid) ?? 0

const processAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const readLockOwner = (lockFile) => {
  try {
    const text = fs.readFileSync(lockFile, 'utf8')
    const [pid, start] = text.trim().split(/\s+/)
    const value = Number.parseInt(pid, 10)
    if (!Number.isInteger(value) || value <= 0) return undefined
    const tick = Number.parseInt(start, 10)
    return { pid: value, tick: Number.isInteger(tick) ? tick : 0 }
  } catch {
    return undefined
  }
}

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* wait */ }
  }
}

// v11 also exists in builds that treated a cache write as a cache read report.
// Validate the coverage independently so old or inconsistent entries rescan once.
const coverageStamp = rec => 'read-v1:' + createHash('sha256')
  .update(JSON.stringify([rec.cacheDays, rec.cachePrompt, rec.cacheTurns, rec.cachePromptTurns]))
  .digest('base64url')

function preferDshRecord(file, rec, raw) {
  const sameId = normalizeSessionId(raw.id) === normalizeSessionId(rec.id)
  const rawSeq = Number.isInteger(raw.lastSeq) ? raw.lastSeq : -1
  if (sameId && rec.lastSeq !== rawSeq) return rec.lastSeq > rawSeq
  if (!sameId || !sameExternalStamp('dsh', raw, rec) || !!raw.missing !== !!rec.missing) {
    // A filename can be reused. Sequence numbers from distinct sessions
    // have no ordering, and a stale writer can exit after a rewrite.
    try {
      const st = fs.lstatSync(file, { throwIfNoEntry: false })
      if (st?.isFile()) {
        const local = sameExternalStamp('dsh', rec, st)
        const saved = sameExternalStamp('dsh', raw, st)
        if (local !== saved) return local
        if (local && !!raw.missing !== !!rec.missing) return !rec.missing
      } else if (!st && !!raw.missing !== !!rec.missing) return !!rec.missing
    } catch { /* a temporarily unavailable file keeps its last known revision */ }
    if (rec.ctimeMs > 0 && raw.ctimeMs > 0 && rec.ctimeMs !== raw.ctimeMs) return rec.ctimeMs > raw.ctimeMs
    if (rec.mtimeMs !== raw.mtimeMs) return rec.mtimeMs > raw.mtimeMs
  }
  if (!sameId) return true
  if (rec.coverageStamp && rec.coverageStamp !== raw.coverageStamp) {
    return raw.coverageStamp !== coverageStamp(raw)
  }
  return !raw.coverageStamp || !!rec.coverageStamp
}

const mergeRecords = (mine, disk) => {
  const other = isPlainObject(disk) && isPlainObject(disk.files) ? disk.files : {}
  const out = Object.create(null)
  for (const [file, raw] of Object.entries(other)) {
    if (restoreRecord(raw) !== undefined) out[file] = raw
  }
  for (const [file, rec] of Object.entries(mine ?? {})) {
    const raw = out[file]
    if (raw === undefined) {
      out[file] = rec
      continue
    }
    if (preferDshRecord(file, rec, raw)) out[file] = rec
  }
  return out
}

// Response ownership can change without a file stamp changing (another file
// was added or removed). Compare with the ownership we actually read or saved.
const ownershipStamp = (rec) => createHash('sha256').update(JSON.stringify([
  rec.missing === true, rec.responseIds ?? [], rec.skippedResponseIds ?? [],
])).digest('hex')

const sameExternalStamp = (source, a, b) => a?.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
  && (source !== 'antigravity' || (a.walSize === b.walSize && a.walMtimeMs === b.walMtimeMs))

const externalSize = (source, file) => file.size + (source === 'antigravity' ? Math.max(0, file.walSize ?? 0) : 0)

// Restores can move mtime backwards. Resolve conflicting clocks against the
// current file, including the SQLite WAL, without re-reading the log contents.
function currentExternalStamp(source, file) {
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile()) return
    if (source !== 'antigravity') return st
    const wal = fs.lstatSync(file + '-wal', { throwIfNoEntry: false })
    return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
      walSize: wal?.size ?? -1, walMtimeMs: wal?.mtimeMs ?? 0 }
  } catch {
    return undefined
  }
}

const mergeExternalRecords = (source, mine, diskFiles, ownership) => {
  const other = isPlainObject(diskFiles) ? diskFiles : {}
  const out = Object.create(null)
  for (const [file, raw] of Object.entries(other)) {
    if (restoreExternalRecord(source, raw) !== undefined) out[file] = raw
  }
  for (const [file, rec] of Object.entries(mine ?? {})) {
    const raw = out[file]
    if (raw === undefined) {
      out[file] = rec
      continue
    }
    const rawMtime = Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : 0
    const myMtime = Number.isFinite(rec.mtimeMs) ? rec.mtimeMs : 0
    const rawWalMtime = source === 'antigravity' && Number.isFinite(raw.walMtimeMs) ? raw.walMtimeMs : 0
    const myWalMtime = source === 'antigravity' && Number.isFinite(rec.walMtimeMs) ? rec.walMtimeMs : 0
    const rawFreshness = Math.max(rawMtime, rawWalMtime)
    const myFreshness = Math.max(myMtime, myWalMtime)
    const rawCtime = Number.isFinite(raw.ctimeMs) ? raw.ctimeMs : -1
    const myCtime = Number.isFinite(rec.ctimeMs) ? rec.ctimeMs : -1
    const sameFile = sameExternalStamp(source, raw, rec)
    const clockOrder = Math.sign(myFreshness - rawFreshness)
    if (!sameFile && (!clockOrder || clockOrder !== Math.sign(myCtime - rawCtime))) {
      const current = currentExternalStamp(source, file)
      if (current && sameExternalStamp(source, rec, current)) {
        out[file] = rec
        continue
      }
      if (current && sameExternalStamp(source, raw, current)) continue
    }
    if (rawFreshness !== myFreshness) {
      if (myFreshness > rawFreshness) out[file] = rec
      continue
    }
    if (rawCtime !== myCtime) {
      if (myCtime > rawCtime) out[file] = rec
      continue
    }
    if (sameFile) {
      const version = (rec.parserVersion ?? 0) - (raw.parserVersion ?? 0)
      if (version < 0) continue
      if (version === 0) {
        const current = ownershipStamp(raw)
        if (ownership.get(file) !== current && ownershipStamp(rec) !== current) continue
      }
    } else if ((raw.eventCount ?? 0) > (rec.eventCount ?? 0)) continue
    out[file] = rec
  }
  return out
}

// A delayed first save may add a path another process never saw, or one
// it already retired after a move. Keep unique history, but bill shared IDs once.
function reconcileAddedFiles(source, files, mine, diskFiles) {
  const added = Object.keys(mine).filter(file => !diskFiles[file] && files[file] === mine[file])
  if (!added.length) return
  const diskIds = new Set()
  const retained = []
  for (const [file, rec] of Object.entries(files)) {
    if (mine[file] === rec || !Array.isArray(rec.responseIds)) continue
    for (const id of rec.responseIds) diskIds.add(id)
    retained.push(file)
  }
  if (!diskIds.size) return
  const shared = new Set()
  for (const file of added) {
    const rec = mine[file]
    const overlap = rec.responseIds.filter(id => diskIds.has(id))
    if (rec.eventCount && overlap.length === rec.eventCount) delete files[file]
    else for (const id of overlap) shared.add(id)
  }
  if (!shared.size) return

  // For a partial handoff the local scan may have the exact complementary
  // buckets for an unchanged file. Never estimate a per-response token cost.
  for (const file of retained) {
    const local = mine[file]
    const disk = files[file]
    if (!local || !sameExternalStamp(source, disk, local) || local.parserVersion !== disk.parserVersion) continue
    const rest = disk.responseIds.filter(id => !shared.has(id))
    const removed = disk.responseIds.length - rest.length
    if (!removed || local.eventCount !== disk.eventCount - removed || rest.length !== local.responseIds.length) continue
    const localIds = new Set(local.responseIds)
    if (rest.every(id => localIds.has(id))) files[file] = local
  }
}

// Older v11 readers use slots for the latest pending attempt.
function slotsForPending(pending, retries) {
  const slots = Object.create(null)
  for (const [id, list] of Object.entries(pending)) {
    const last = list.at(-1)
    if (!last) continue
    const key = slotKey(last.turn, last.step)
    const closed = (retries.closed[id] ?? []).includes(key)
    slots[id] = { turn: last.turn ?? null, step: last.step ?? null, seq: closed ? null : last.seq, closed }
  }
  return slots
}

// Keep earlier boundaries only while settlements can still arrive out of order.
// The v11 pair on disk stays readable by clients that only know the last retry.
function mergeMarker(previous, opened, consumed, earlier, cutoff) {
  const latest = Math.max(previous?.[0] ?? -0.5, opened)
  const boundaries = new Set([...(previous?.[2] ?? []), previous?.[0], opened, ...earlier])
  const history = [...boundaries].filter(n => Number.isFinite(n) && n >= 0 && n > cutoff && n < latest)
  history.sort((a, b) => b - a)
  return [latest, Math.max(previous?.[1] ?? -1, consumed), history]
}

const mergeRetryMarks = (disk, mine = new Map(), settledSeq = new Map()) => {
  const all = new Map()
  const put = (id, key, opened, consumed, earlier = []) => {
    if (typeof id !== 'string' || id === '' || typeof key !== 'string' || key === '') return
    if (!Number.isFinite(opened) || !Number.isFinite(consumed) || opened < -0.5 || consumed < -1) return
    let slots = all.get(id)
    if (slots === undefined) all.set(id, (slots = new Map()))
    const cutoff = settledSeq.get(id) ?? -1
    slots.set(key, mergeMarker(slots.get(key), opened, consumed, Array.isArray(earlier) ? earlier : [], cutoff))
  }
  if (isPlainObject(disk?.retryMarks)) {
    for (const [id, slots] of Object.entries(disk.retryMarks)) {
      if (!isPlainObject(slots)) continue
      for (const [key, value] of Object.entries(slots)) {
        if (Array.isArray(value) && value.length === 2) {
          put(id, key, value[0], value[1], disk.retryHistory?.[id]?.[key])
        }
      }
    }
  } else if (isPlainObject(disk?.closedSlots)) {
    for (const [id, keys] of Object.entries(disk.closedSlots)) {
      if (Array.isArray(keys)) for (const key of keys) put(id, key, -0.5, -1)
    }
  }
  for (const [id, slots] of mine) {
    for (const [key, value] of slots) put(id, key, value[0], value[1], value[2])
  }
  const marks = Object.create(null)
  const history = Object.create(null)
  const closed = Object.create(null)
  for (const [id, slots] of all) {
    const entries = Object.create(null)
    const active = []
    for (const [key, value] of slots) {
      entries[key] = value.slice(0, 2)
      if (value[2].length) {
        history[id] ??= Object.create(null)
        history[id][key] = value[2]
      }
      if (value[0] > value[1]) active.push(key)
    }
    marks[id] = entries
    if (active.length > 0) closed[id] = active
  }
  return { all, marks, history, closed }
}

// A retry separates attempts only until the first settlement of that retry
// reaches the log. Later settlements of the same attempt replace it.
const replacesSlot = (entry, slot) => slot?.step !== undefined
  && entry.turn === slot.turn && entry.step === slot.step && entry.seq > slot.seq
  && (entry.retryOpened !== undefined ? entry.retryOpened < slot.seq : entry.independent !== true)

function replacesLoggedSlot(entries, slot, cutoff) {
  if (slot?.counted !== true || slot.step === undefined) return false
  // A late notification for an older turn does not supersede the active turn.
  // Advancing to a new step or turn ends the replacement window, even at zero.
  const first = entries.find(entry => entry.seq > cutoff && !(entry.turn < slot.turn))
  return first !== undefined && replacesSlot(first, slot)
}

// Keep the superseded samples until the log catches up. A delayed retry
// notification can split one apparent settlement into two billed attempts.
function foldPending(entries, markFor) {
  const ordered = entries.sort((a, b) => a.seq - b.seq)
  const pending = []
  const superseded = []
  const legacy = new Map()
  for (const sample of ordered) {
    let entry = sample
    const key = slotKey(entry.turn, entry.step)
    const marker = entry.step === undefined ? undefined : markFor(key)
    let opened = marker?.[0]
    if (opened >= entry.seq) opened = marker[2]?.find(n => n < entry.seq)
    if (opened < 0) {
      if (!legacy.has(key)) legacy.set(key, (marker[1] >= 0 ? marker[1] : entry.seq) - 0.5)
      opened = legacy.get(key)
    }
    if (opened !== undefined && opened < entry.seq && opened > (entry.retryOpened ?? -1)) {
      entry = { ...entry, independent: true, retryOpened: opened }
    }
    const prev = pending.at(-1)
    if (replacesSlot(entry, prev)) {
      superseded.push(pending.pop())
      if (prev.independent && !entry.independent) {
        entry = { ...entry, independent: true, retryOpened: prev.retryOpened }
      }
    }
    pending.push(entry)
  }
  return { pending, superseded }
}

function mergePending(mine, disk, settledSeq, retries) {
  const pending = Object.create(null)
  const superseded = Object.create(null)
  const other = isPlainObject(disk?.pending) ? disk.pending : {}
  const history = isPlainObject(disk?.superseded) ? disk.superseded : {}
  for (const id of new Set([...Object.keys(other), ...Object.keys(mine)])) {
    const bySeq = new Map()
    const cutoff = settledSeq.get(id) ?? -1
    for (const list of [history[id], other[id], mine[id]]) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const entry = list === mine[id] ? item : restorePending(item)
        if (!entry || entry.seq <= cutoff) continue
        const old = bySeq.get(entry.seq)
        if (old?.independent && !entry.independent) continue
        bySeq.set(entry.seq, entry)
      }
    }
    const result = foldPending([...bySeq.values()], key => retries.all.get(id)?.get(key))
    if (result.pending.length) pending[id] = result.pending
    if (result.superseded.length) superseded[id] = result.superseded
  }
  return { pending, superseded }
}

// A legacy bucket with full coverage has a recoverable denominator. For
// mixed buckets keep only pairs of known reads and their matching input.
function reportedInput(bucket, count, prompt) {
  if (!Number.isSafeInteger(count) || count < 0 || count > bucket.calls) return null
  const total = promptTokens(bucket)
  if (count === bucket.calls) return total
  if (count === 0) return bucket.cached === 0 ? 0 : null
  if (!Number.isSafeInteger(prompt) || prompt < bucket.cached || prompt > total) return null
  return prompt
}

function emptyCoverage() {
  return { withCounters: 0, prompt: 0, unknown: 0, excludedReads: 0 }
}

function recordCoverage(coverage, id, rec) {
  const result = coverage.get(id) ?? emptyCoverage()
  for (const [day, bucket] of Object.entries(rec.days)) {
    const count = rec.cacheDays?.[day] ?? 0
    const prompt = rec.cacheDays ? reportedInput(bucket, count, rec.cachePrompt?.[day]) : null
    if (prompt === null) {
      result.unknown += bucket.calls
      result.excludedReads += bucket.cached
    } else {
      result.withCounters += count
      result.prompt += prompt
    }
  }
  coverage.set(id, result)
}

function adjustCoverage(coverage, entry, sign) {
  if (entry.cacheCounters !== true) return
  coverage.withCounters += sign
  coverage.prompt += sign * promptTokens(entry.totals)
}

function detailsDiffer(shown, expected, coverage, expectedCoverage, pending = undefined) {
  for (const key of ['input', 'cached', 'cacheWrite', 'output', 'reasoning']) {
    if ((shown[key] ?? 0) !== (expected[key] ?? 0) + (pending?.[key] ?? 0)) return true
  }
  return expectedCoverage !== undefined && Object.keys(expectedCoverage).some(
    key => (coverage?.[key] ?? 0) !== expectedCoverage[key],
  )
}

function responseIdOf(source, ev) {
  const id = ev.eventId
  if (typeof id !== 'string') return ''
  if (source === 'claude') return id.startsWith('line:') ? '' : id
  const prefix = 'antigravity:rid:'
  return id.startsWith(prefix) ? id.slice(prefix.length) : ''
}

// A copy can contain the first streamed snapshot of one response and the
// final snapshot of another. Rank each response independently of file order.
function preferredResponses(source, samples) {
  const winners = new Map()
  for (const [file, events] of samples) {
    for (const event of events) {
      const id = responseIdOf(source, event)
      if (!id || !event.total) continue
      const rank = [event.total, Number(event.cacheCounters), event.timestamp, event.cacheRead,
        event.cacheWrite, event.output, event.reasoning, event.model]
      const prev = winners.get(id)
      const diff = prev ? rank.findIndex((n, i) => n !== prev.rank[i]) : -1
      if (!prev || (diff >= 0 && rank[diff] > prev.rank[diff])) winners.set(id, { file, rank })
    }
  }
  return winners
}

function filterResponses(source, result, skip, fallbackTime) {
  const events = result.events.filter(event => !skip.has(responseIdOf(source, event)))
  const rec = result.record
  const responseIds = rec.responseIds.filter(id => !skip.has(id))
  const skippedResponseIds = rec.responseIds.filter(id => skip.has(id))
  const record = { ...rec, responseIds, skippedResponseIds }
  foldNormalizedEvents(record, events, fallbackTime)
  return { record, events }
}

const adapters = {
  codex: { resolve: resolveCodexDir, discover: discoverJsonlFiles, parse: parseCodexLog },
  antigravity: { resolve: resolveAntigravityDir, discover: discoverAntigravityDbs, parse: parseAntigravityDb },
  claude: { resolve: resolveClaudeDir, discover: discoverJsonlFiles, parse: parseClaudeLog },
}

function emptyExternalRuntimeState(source, dir) {
  return {
    source,
    dir,
    records: new Map(),
    ignored: new Map(),
    failed: new Map(),
    unavailable: [],
    scannedAt: 0,
    parsedFiles: 0,
    logFiles: 0,
    discoveredFiles: 0,
    rootMissing: false,
    rootError: false,
    scanErrors: 0,
    emptyLogs: 0,
    oversizedLogs: 0,
    errorCode: '',
    cacheDamaged: false,
    cacheDropped: 0,
    needsDedupe: true,
    ownership: new Map(),
  }
}

export class UsageLedger {
  /**
   * @param {{
   *   home?: string, now?: () => number, maxLogBytes?: number, maxLineBytes?: number,
   *   maxDecodedBytes?: number, maxLines?: number, maxCacheBytes?: number, maxDbBytes?: number,
   *   saveDebounceMs?: number, dirCache?: boolean,
   *   externalSources?: boolean | 'all' | 'none' | {
   *     codex?: boolean | { enabled?: boolean, dir?: string, home?: string },
   *     claude?: boolean | { enabled?: boolean, dir?: string, home?: string },
   *     antigravity?: boolean | { enabled?: boolean, dir?: string, home?: string },
   *   },
   *   codexDir?: string, codexHome?: string,
   *   claudeDir?: string, claudeHome?: string,
   *   antigravityDir?: string, antigravityHome?: string,
   *   env?: Record<string, string | undefined>,
   * }} [options]
   */
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now())
    this.env = options.env ?? process.env
    this.home = resolveHome(options.home)
    this.dir = path.join(this.home, 'cache', 'dsh-go-token-usage')
    this.file = path.join(this.dir, 'index.json')
    this.externalCacheFile = path.join(this.dir, 'external-index.json')
    this.externalConfigFile = path.join(this.dir, 'external-config.json')

    // ── DSH source state ───────────────────────────────────────────────────
    /** @type {Map<string, any>} */
    this.records = new Map()
    /** @type {Map<string, Array<{ seq: number, time: number, totals: any, model: string, provider?: string, turn?: number, step?: number, cacheCounters?: boolean, void?: boolean, independent?: boolean, retryOpened?: number }>>} */
    this.pending = new Map()
    /** @type {Map<string, any[]>} */
    this.superseded = new Map()
    /** @type {Map<string, Set<string>>} */
    this.closedSlots = new Map()
    /** @type {Map<string, Map<string, [number, number, number[]]>>} */
    this.retryMarks = new Map()

    // ── Combined ("all") aggregates — kept on top-level properties for full
    // compatibility with existing tests and incremental warm-scan sentinels ──
    /** @type {Map<string, any>} */
    this.days = new Map()
    /** @type {Map<string, any>} DSH per-session totals (always DSH-only semantics) */
    this.sessions = new Map()
    /** @type {Map<string, Map<string, number>>} */
    this.modelsByDay = new Map()
    /** @type {Map<string, Map<number, any>>} DSH per-session turns (always DSH-only) */
    this.sessionTurns = new Map()
    this.cacheDays = new Map()
    this.cacheSessions = new Map()
    this.cacheTurns = new Map()
    this.cachePromptDays = new Map()
    this.cachePromptSessions = new Map()
    this.cachePromptTurns = new Map()
    this.cacheUnknownDays = new Map()
    this.excludedReadsDays = new Map()
    this.cacheUnknownSessions = new Map()
    this.excludedReadsSessions = new Map()
    this.cacheUnknownTurns = new Map()
    this.excludedReadsTurns = new Map()
    this.allCalls = 0
    this.allCacheCalls = 0
    this.allCacheUnknown = 0

    this.sourceAggs = new Map(SOURCE_IDS.map((id) => [id, emptyAgg()]))

    /** @type {Map<string, any>} */
    this.contribLive = new Map()
    /** @type {Map<string, any>} */
    this.recById = new Map()
    this.scanErrors = 0
    this.emptyLogs = 0
    this.oversizedLogs = 0
    this.cacheDamaged = false
    this.cacheNewer = false
    this.cacheLocked = false
    this.cacheDenied = false
    this.externalCacheNewer = false
    this.savePromise = undefined
    this.maxLogBytes = Number.isFinite(options.maxLogBytes) ? options.maxLogBytes : 128 * 1024 * 1024
    this.maxLineBytes = Number.isFinite(options.maxLineBytes) ? options.maxLineBytes : 32 * 1024 * 1024
    this.maxDecodedBytes = Number.isFinite(options.maxDecodedBytes)
      ? options.maxDecodedBytes : 256 * 1024 * 1024
    this.maxLines = Number.isFinite(options.maxLines) ? options.maxLines : 2_000_000
    this.maxCacheBytes = Number.isFinite(options.maxCacheBytes) ? options.maxCacheBytes : 64 * 1024 * 1024
    this.maxDbBytes = Number.isFinite(options.maxDbBytes) ? options.maxDbBytes : 256 * 1024 * 1024
    this.saveDebounceMs = Number.isFinite(options.saveDebounceMs) && options.saveDebounceMs >= 0
      ? options.saveDebounceMs : SAVE_DEBOUNCE_MS
    this.ignored = new Map()
    this.dirNames = new Map()
    this.dirCacheEnabled = options.dirCache !== false
    this.failed = new Map()
    this.unavailable = []
    this.cacheDropped = 0
    this.loaded = false
    this.scanning = undefined
    this.listeners = new Set()
    this.saveTimer = undefined
    this.scannedAt = 0
    this.parsedFiles = 0
    this.errors = 0
    this.disposed = false
    this.logFiles = 0
    this.rootMissing = false
    /** @type {string | {zh: string, en: string}} */
    this.verifyNote = ''
    /** @type {Record<string, {zh: string, en: string}>} */
    this.verifyNotes = {}

    // ── External sources configuration & state ─────────────────────────────
    this.externalConsent = null
    this.externalSettings = Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) =>
      [id, { enabled: false, dir: '', customDir: '' }]))
    this.#initExternalSettings(options)
    this.external = new Map(EXTERNAL_SOURCE_IDS.map((id) =>
      [id, emptyExternalRuntimeState(id, this.externalSettings[id].dir)]))
    this.externalDirty = false
    this.externalCacheDenied = false

    this.#load()
    if (this.hasEnabledExternalSources()) {
      this.#loadExternalCache()
      this.#rebuild()
    }
  }

  // ── external source configuration ─────────────────────────────────────────

  #initExternalSettings(options) {
    const opt = options.externalSources
    const disabled = opt === false || opt === 'none'
    const saved = disabled ? null : this.#readExternalConfig()
    const explicit = isPlainObject(opt) || EXTERNAL_SOURCE_IDS.some((id) => options[id + 'Dir'] || options[id + 'Home'])
    const raw = String(this.env.DSH_TOKEN_USAGE_SOURCES ?? '').trim().toLowerCase()
    const names = new Set(raw.split(/[\s,]+/))
    if (names.has('agy')) names.add('antigravity')
    for (const id of EXTERNAL_SOURCE_IDS) {
      const cfg = this.externalSettings[id]
      const entry = isPlainObject(opt) ? opt[id] : undefined
      const rawDir = entry?.dir ?? options[id + 'Dir']
      const dir = typeof rawDir === 'string' ? rawDir.trim() : ''
      const home = entry?.home ?? options[id + 'Home']
      const savedDir = saved?.sources?.[id]?.dir
      cfg.customDir = dir || (!home && typeof savedDir === 'string' ? savedDir.trim() : '')
      cfg.dir = adapters[id].resolve({ dir: cfg.customDir, home, env: this.env })
      if (disabled) continue
      if (opt === true || opt === 'all') cfg.enabled = true
      else if (explicit) cfg.enabled = typeof entry === 'boolean' ? entry
        : isPlainObject(entry) ? entry.enabled !== false : Boolean(dir || home)
      else if (saved) cfg.enabled = saved.consent === 'granted' && saved.sources?.[id]?.enabled === true
      else cfg.enabled = ['all', 'true', '1'].includes(raw) || names.has('all') || names.has(id)
    }
    // An older consent file covers only the clients explicitly listed there.
    this.externalConsent = this.hasEnabledExternalSources() ? 'granted'
      : disabled || explicit || (saved && saved.consent !== null) || raw ? 'declined' : null
  }

  hasEnabledExternalSources() {
    return EXTERNAL_SOURCE_IDS.some((id) => this.externalSettings[id].enabled)
  }

  externalConfig() {
    const sources = Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) => {
      const { dir, enabled } = this.externalSettings[id]
      const { exists, readable } = probeDirectory(dir)
      return [id, { enabled, dir, detected: exists, readable }]
    }))
    return {
      consent: this.externalConsent,
      anyEnabled: this.hasEnabledExternalSources(),
      anyDetected: EXTERNAL_SOURCE_IDS.some((id) => sources[id].detected),
      sources,
    }
  }

  /** @param {Record<string, any>} patch */
  setExternalSources(patch = {}) {
    if (this.disposed) return false
    const hadAny = this.hasEnabledExternalSources()
    const resetSources = []
    for (const id of EXTERNAL_SOURCE_IDS) {
      const value = patch[id]
      const cfg = this.externalSettings[id]
      if (typeof value === 'boolean') cfg.enabled = value
      else if (isPlainObject(value)) {
        if (typeof value.enabled === 'boolean') cfg.enabled = value.enabled
        if (typeof value.dir === 'string') {
          cfg.customDir = value.dir.trim()
          const dir = adapters[id].resolve({ dir: cfg.customDir, env: this.env })
          if (cfg.dir !== dir) {
            cfg.dir = dir
            this.external.set(id, emptyExternalRuntimeState(id, dir))
            resetSources.push(id)
          }
        }
      }
    }
    if (patch.consent !== undefined) {
      this.externalConsent = patch.consent
    } else if (this.hasEnabledExternalSources()) {
      this.externalConsent = 'granted'
    } else {
      this.externalConsent = 'declined'
    }
    if (!hadAny && this.hasEnabledExternalSources()) {
      this.#loadExternalCache()
    } else if (resetSources.length > 0 && this.hasEnabledExternalSources()) {
      this.#loadExternalCache(resetSources)
    }
    this.#writeExternalConfig()
    this.#rebuild()
    this.#emit()
    return true
  }

  // ── public queries (all support optional `source = 'all'`) ────────────────

  /** Today's key in the host's local calendar. */
  today() {
    return dayKey(this.now())
  }

  /** Called by the feed: remember it wants updates; returns an unsubscribe. */
  listen(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Resolve the aggregate store for a source filter. */
  #aggOf(source = 'all') {
    if (source === 'all' || !isSourceId(source)) {
      return {
        days: this.days,
        modelsByDay: this.modelsByDay,
        cacheDays: this.cacheDays,
        cachePromptDays: this.cachePromptDays,
        cacheUnknownDays: this.cacheUnknownDays,
        excludedReadsDays: this.excludedReadsDays,
        allCalls: this.allCalls,
        allCacheCalls: this.allCacheCalls,
        allCacheUnknown: this.allCacheUnknown,
      }
    }
    return this.sourceAggs.get(/** @type {import('./tally.js').SourceId} */ (source)) ?? emptyAgg()
  }

  /** Totals of the `n` local days ending with today. */
  window(n, source = 'all') {
    const agg = this.#aggOf(source)
    return sumDays(agg.days, lastDays(this.today(), n))
  }

  /** Totals of every day the ledger knows for `source`. */
  allTime(source = 'all') {
    const agg = this.#aggOf(source)
    const out = emptyTotals()
    for (const t of agg.days.values()) addTotals(out, t)
    return out
  }

  /** Per-turn totals of one DSH chat (always DSH semantics). */
  sessionTurnsOf(id) {
    if (typeof id !== 'string' || id === '') return new Map()
    return this.sessionTurns.get(normalizeSessionId(id)) ?? new Map()
  }

  /** Totals of one DSH chat, or undefined when the ledger has never seen it (always DSH semantics). */
  session(id) {
    if (typeof id !== 'string' || id === '') return undefined
    return this.sessions.get(normalizeSessionId(id))
  }

  /** How many of the `n` days ending today actually have model calls. */
  coveredDays(n, source = 'all') {
    const agg = this.#aggOf(source)
    let covered = 0
    for (const date of lastDays(this.today(), n)) {
      const bucket = agg.days.get(date)
      if (bucket !== undefined && totalTokens(bucket) > 0) covered += 1
    }
    return covered
  }

  /** Tokens per day for the `n` days ending today, oldest first. */
  dailyValues(n, source = 'all') {
    const agg = this.#aggOf(source)
    const today = this.today()
    return lastDays(today, n).map((date) => totalTokens(agg.days.get(date) ?? emptyTotals()))
  }

  /** Calls counted provisionally (DSH live) but not yet seen in session files. */
  pendingCount() {
    let count = 0
    for (const list of this.pending.values()) for (const entry of list) if (entry.void !== true) count += 1
    return count
  }

  /** Detailed per-client status, explicitly separating not-detected, error, empty, zero, and ok. */
  clientStates() {
    const dshTotals = this.allTime('dsh')
    const dshToday = this.window(1, 'dsh')
    const dshTokens = totalTokens(dshTotals)
    let dshStatus = 'ok'
    if (this.scannedAt === 0 && dshTotals.calls === 0) {
      dshStatus = 'empty'
    } else if (this.rootMissing && dshTotals.calls === 0) {
      dshStatus = 'error'
    } else if (this.scanErrors > 0 && dshTotals.calls === 0) {
      dshStatus = 'error'
    } else if (dshTotals.calls === 0) {
      dshStatus = this.logFiles > 0 ? 'zero' : 'empty'
    } else if (dshTokens === 0) {
      dshStatus = 'zero'
    }

    const dsh = {
      id: 'dsh',
      enabled: true,
      installed: !this.rootMissing,
      dir: path.join(this.home, 'sessions'),
      status: dshStatus,
      scanned: this.scannedAt > 0,
      totals: dshTotals,
      todayTotals: dshToday,
      logFiles: this.logFiles,
      lostFiles: this.#dshLostInfo().lostFiles,
      scanErrors: this.scanErrors,
      unavailableDirs: this.unavailable.length,
      emptyLogs: this.emptyLogs,
      oversizedLogs: this.oversizedLogs,
      errorCode: this.rootMissing ? 'root-missing' : '',
    }

    /** @type {Record<string, any>} */
    const out = { dsh }
    for (const id of EXTERNAL_SOURCE_IDS) {
      const cfg = this.externalSettings[id]
      const rt = this.external.get(id)
      const totals = this.allTime(id)
      const todayTotals = this.window(1, id)
      const tokens = totalTokens(totals)
      const lost = this.#externalLostInfo(id)
      const probe = probeDirectory(cfg.dir)
      const hasHistory = totals.calls > 0 || lost.lostFiles > 0 || (rt?.records.size ?? 0) > 0
      const installed = rt && rt.scannedAt > 0 ? (!rt.rootMissing) : probe.exists

      let status
      if (!cfg.enabled) {
        status = 'disabled'
      } else if (rt?.errorCode === 'NO_SQLITE') {
        status = 'error'
      } else if (rt && rt.scannedAt > 0) {
        if (rt.rootMissing && !hasHistory) {
          status = 'not-detected'
        } else if ((rt.rootError || rt.scanErrors > 0) && totals.calls === 0) {
          status = 'error'
        } else if (totals.calls === 0) {
          status = rt.logFiles > 0 ? 'zero' : 'empty'
        } else if (tokens === 0) {
          status = 'zero'
        } else {
          status = 'ok'
        }
      } else if (!probe.exists && !hasHistory) {
        status = 'not-detected'
      } else if (probe.exists && !probe.readable && !hasHistory) {
        status = 'error'
      } else if (tokens > 0) {
        status = 'ok'
      } else {
        status = 'empty'
      }

      out[id] = {
        id,
        enabled: cfg.enabled,
        installed,
        dir: cfg.dir,
        status,
        scanned: (rt?.scannedAt ?? 0) > 0,
        totals,
        todayTotals,
        logFiles: rt?.logFiles ?? 0,
        discoveredFiles: rt?.discoveredFiles ?? 0,
        lostFiles: lost.lostFiles,
        scanErrors: rt?.scanErrors ?? 0,
        unavailableDirs: rt?.unavailable.length ?? 0,
        emptyLogs: rt?.emptyLogs ?? 0,
        oversizedLogs: rt?.oversizedLogs ?? 0,
        errorCode: rt?.errorCode ?? (rt?.rootError ? 'dir-unreadable' : ''),
      }
    }
    return out
  }

  /**
   * Filter options that should be exposed in the panel's client selector.
   * Uninstalled external clients without cached history or errors are hidden.
   */
  availableSources() {
    if (!this.hasEnabledExternalSources()) return ['dsh']
    const states = this.clientStates()
    const visible = ['dsh']
    for (const id of EXTERNAL_SOURCE_IDS) {
      const st = states[id]
      if (!st?.enabled || st.status === 'not-detected') continue
      visible.push(id)
    }
    if (visible.length <= 1) return ['dsh']
    return ['all', ...visible]
  }

  /**
   * Per-client share of tokens (all-time when `windowDays == null`, else last `windowDays` days).
   * @param {number | null} [windowDays]
   */
  clientShares(windowDays = null) {
    const states = this.clientStates()
    const entries = []
    let grandTotal = 0
    for (const id of SOURCE_IDS) {
      const st = states[id]
      if (!st || (id !== 'dsh' && (!st.enabled || st.status === 'not-detected'))) continue
      const bucket = windowDays === null ? st.totals : this.window(windowDays, id)
      const tokens = totalTokens(bucket)
      grandTotal += tokens
      entries.push({
        id,
        tokens,
        calls: bucket.calls,
        status: st.status,
        errorCode: st.errorCode,
        scanErrors: st.scanErrors,
        unavailableDirs: st.unavailableDirs,
        installed: st.installed,
        enabled: st.enabled,
        share: 0,
      })
    }
    for (const entry of entries) {
      entry.share = grandTotal > 0 ? entry.tokens / grandTotal : 0
    }
    return entries
  }

  #dshLostInfo() {
    const lostTotals = emptyTotals()
    let lostFiles = 0
    for (const rec of this.#ownedRecords()) {
      if (rec.missing !== true) continue
      lostFiles += 1
      addTotals(lostTotals, rec.totals)
    }
    return { lostFiles, lostTotals }
  }

  #externalLostInfo(source) {
    const lostTotals = emptyTotals()
    let lostFiles = 0
    for (const rec of this.#ownedExternalRecords(source)) {
      if (rec.missing !== true) continue
      lostFiles += 1
      addTotals(lostTotals, rec.totals)
    }
    return { lostFiles, lostTotals }
  }

  /**
   * What the last scan saw on disk for `source` (defaults to `'all'`, preserving exact
   * DSH field shape when external sources are disabled).
   */
  sourceState(source = 'all') {
    if (source === 'dsh' || (source === 'all' && !this.hasEnabledExternalSources())) {
      const { lostFiles, lostTotals } = this.#dshLostInfo()
      return {
        scanned: this.scannedAt > 0,
        logFiles: this.logFiles,
        rootMissing: this.rootMissing,
        unavailableDirs: this.unavailable.length,
        lostFiles,
        lostTotals,
        errors: this.errors,
        scanErrors: this.scanErrors,
        emptyLogs: this.emptyLogs,
        oversizedLogs: this.oversizedLogs,
        cacheDamaged: this.cacheDamaged,
        cacheDenied: this.cacheDenied,
        cacheLocked: this.cacheLocked,
        cacheNewer: this.cacheNewer,
        cacheDropped: this.cacheDropped,
        pending: this.pendingCount(),
      }
    }
    if (isExternalSource(source)) {
      const rt = this.external.get(source)
      const { lostFiles, lostTotals } = this.#externalLostInfo(source)
      return {
        scanned: (rt?.scannedAt ?? 0) > 0,
        logFiles: rt?.logFiles ?? 0,
        discoveredFiles: rt?.discoveredFiles ?? 0,
        rootMissing: rt?.rootMissing ?? true,
        rootError: rt?.rootError ?? false,
        unavailableDirs: rt?.unavailable.length ?? 0,
        lostFiles,
        lostTotals,
        errors: rt?.scanErrors ?? 0,
        scanErrors: rt?.scanErrors ?? 0,
        emptyLogs: rt?.emptyLogs ?? 0,
        oversizedLogs: rt?.oversizedLogs ?? 0,
        errorCode: rt?.errorCode ?? '',
        cacheDamaged: rt?.cacheDamaged ?? false,
        cacheDenied: this.cacheDenied || this.externalCacheDenied,
        cacheLocked: this.cacheLocked,
        cacheNewer: this.externalCacheNewer,
        cacheDropped: rt?.cacheDropped ?? 0,
        pending: 0,
      }
    }
    // Combined multi-source state ('all' with external sources enabled).
    const dsh = this.sourceState('dsh')
    const lostTotals = emptyTotals()
    addTotals(lostTotals, dsh.lostTotals)
    let logFiles = dsh.logFiles
    let unavailableDirs = dsh.unavailableDirs
    let lostFiles = dsh.lostFiles
    let errors = dsh.errors
    let scanErrors = dsh.scanErrors
    let emptyLogs = dsh.emptyLogs
    let oversizedLogs = dsh.oversizedLogs
    let cacheDamaged = dsh.cacheDamaged
    let cacheDropped = dsh.cacheDropped
    let anyRootPresent = !dsh.rootMissing
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[id].enabled) continue
      const st = this.sourceState(id)
      if (!st.rootMissing) anyRootPresent = true
      logFiles += st.logFiles
      unavailableDirs += st.unavailableDirs
      lostFiles += st.lostFiles
      addTotals(lostTotals, st.lostTotals)
      errors += st.errors
      scanErrors += st.scanErrors
      emptyLogs += st.emptyLogs
      oversizedLogs += st.oversizedLogs
      cacheDamaged = cacheDamaged || st.cacheDamaged
      cacheDropped += st.cacheDropped
    }
    return {
      scanned: this.scannedAt > 0,
      logFiles,
      rootMissing: !anyRootPresent,
      unavailableDirs,
      lostFiles,
      lostTotals,
      errors,
      scanErrors,
      emptyLogs,
      oversizedLogs,
      cacheDamaged,
      cacheDenied: this.cacheDenied || this.externalCacheDenied,
      cacheLocked: this.cacheLocked,
      cacheNewer: this.cacheNewer || this.externalCacheNewer,
      cacheDropped,
      pending: this.pendingCount(),
    }
  }

  /**
   * Re-read raw files from scratch for Verify.
   */
  async recount(source = 'all') {
    const empty = () => ({
      source,
      totals: emptyTotals(),
      days: new Map(),
      sessions: new Map(),
      seqs: new Map(),
      files: 0,
      unavailable: [],
      bySource: {},
    })
    if (this.disposed) return empty()
    if (source === 'dsh' || (source === 'all' && !this.hasEnabledExternalSources())) {
      const dsh = await this.#recountDsh()
      return { ...dsh, source: source === 'dsh' ? 'dsh' : 'all' }
    }
    if (isExternalSource(source)) {
      if (!this.externalSettings[source].enabled) return empty()
      const ext = await this.#recountExternal(source)
      return { ...ext, source }
    }
    // Multi-source 'all': recount DSH + every enabled external source.
    const dsh = await this.#recountDsh()
    const totals = emptyTotals()
    addTotals(totals, dsh.totals)
    const days = new Map()
    for (const [day, bucket] of dsh.days) {
      days.set(day, { ...bucket })
    }
    const unavailable = [...dsh.unavailable]
    let files = dsh.files
    /** @type {Record<string, any>} */
    const bySource = { dsh }
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[id].enabled) continue
      const ext = await this.#recountExternal(id)
      bySource[id] = ext
      addTotals(totals, ext.totals)
      files += ext.files
      for (const item of ext.unavailable) unavailable.push(item)
      for (const [day, bucket] of ext.days) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
      }
    }
    return {
      source: 'all',
      totals,
      days,
      sessions: dsh.sessions,
      seqs: dsh.seqs,
      files,
      unavailable,
      bySource,
    }
  }

  async #recountDsh() {
    const empty = () => ({
      totals: emptyTotals(),
      days: new Map(),
      sessions: new Map(),
      seqs: new Map(),
      files: 0,
      unavailable: [],
    })
    const { sessions, unavailable, rootMissing } = await discoverDshSessionFiles({
      home: this.home,
      dirNames: this.dirNames,
      dirCacheEnabled: this.dirCacheEnabled,
      now: this.now,
    })
    if (rootMissing) unavailable.push(path.join(this.home, 'sessions'))
    if (this.disposed) return empty()
    const parsed = new Map()
    let filesRead = 0
    for (const { candidates } of sessions) {
      const usable = []
      for (const candidate of candidates) {
        if (candidate.size === 0 || candidate.size > this.maxLogBytes) {
          unavailable.push(candidate.file)
          continue
        }
        try {
          const rec = await parseDshSessionLog(candidate.file, this.#dshParseOpts())
          if (rec.partial) unavailable.push(candidate.file)
          usable.push({ candidate, record: rec })
        } catch {
          unavailable.push(candidate.file)
        }
      }
      if (usable.length === 0) continue
      usable.sort(byCompleteness)
      const rec = usable[0].record
      filesRead += 1
      rec.version = usable[0].candidate.version
      rec.size = usable[0].candidate.size
      const id = normalizeSessionId(rec.id)
      const key = id === '' ? `file:${usable[0].candidate.file}` : `id:${id}`
      const copy = { file: usable[0].candidate.file, record: rec }
      const known = parsed.get(key)
      if (known === undefined || compareCopies(copy, known) < 0) parsed.set(key, copy)
    }
    const totals = emptyTotals()
    const days = new Map()
    const bySession = new Map()
    const seqs = new Map()
    const lastSlots = new Map()
    const coverage = new Map()
    for (const { record: rec } of parsed.values()) {
      const id = normalizeSessionId(rec.id)
      for (const [day, bucket] of Object.entries(rec.days)) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
        addTotals(totals, bucket)
      }
      if (id !== '') {
        const sessionTotals = bySession.get(id) ?? emptyTotals()
        addTotals(sessionTotals, rec.totals)
        bySession.set(id, sessionTotals)
        seqs.set(id, rec.lastSeq)
        lastSlots.set(id, rec.lastSlot)
        recordCoverage(coverage, id, rec)
      }
    }
    return { totals, days, sessions: bySession, seqs, lastSlots, coverage, files: filesRead, unavailable }
  }

  #parseExternal(source, file, rootDir, fallbackTime, skipResponseIds = undefined) {
    return adapters[source].parse(file, {
      rootDir, fallbackTime, skipResponseIds,
      maxLogBytes: this.maxLogBytes,
      maxLineBytes: this.maxLineBytes,
      maxLines: this.maxLines,
      maxDbBytes: this.maxDbBytes,
    })
  }

  async #recountExternal(source) {
    const dir = this.externalSettings[source].dir
    const found = await adapters[source].discover(dir)
    const unavailableSet = new Set(found.unavailable)
    if (found.rootError) unavailableSet.add(dir)
    const parsed = new Map()
    let filesRead = 0
    const sizeLimit = source === 'antigravity' ? this.maxDbBytes : this.maxLogBytes
    const keepEvents = source !== 'codex'
      && [...(this.external.get(source)?.records.values() ?? [])].some((r) => r.missing === true && r.alias !== true)
    // Phase 1: parse each file independently and select the best copy per session id
    // (same order as #scanExternalSource) before cross-file response deduplication.
    for (const candidate of found.files) {
      if (candidate.size === 0 || externalSize(source, candidate) > sizeLimit) {
        unavailableSet.add(candidate.file)
        continue
      }
      try {
        const result = await this.#parseExternal(source, candidate.file, dir, candidate.mtimeMs)
        const rec = result.record
        rec.size = candidate.size
        if (rec.partial) unavailableSet.add(candidate.file)
        filesRead += 1
        const key = rec.id !== '' ? `id:${rec.id}` : `file:${candidate.file}`
        const copy = { file: candidate.file, candidate, record: rec, events: source === 'codex' ? [] : result.events }
        const known = parsed.get(key)
        if (known === undefined || compareExternalCopies(copy, known) < 0) parsed.set(key, copy)
      } catch {
        unavailableSet.add(candidate.file)
      }
    }
    const winners = [...parsed.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    if (source !== 'codex') {
      const preferred = preferredResponses(source, winners.map(item => [item.file, item.events]))
      for (const entry of winners) {
        const skip = new Set(entry.record.responseIds.filter(id => preferred.get(id)?.file !== entry.file))
        if (skip.size) Object.assign(entry, filterResponses(source, entry, skip, entry.candidate.mtimeMs))
        if (!keepEvents) entry.events = []
      }
    }
    const totals = emptyTotals()
    const days = new Map()
    const sessions = new Map()
    const responseTotals = new Map()
    const coverage = new Map()
    for (const { file, record: rec, events } of winners) {
      for (const [day, bucket] of Object.entries(rec.days)) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
        addTotals(totals, bucket)
      }
      const key = rec.id || file
      const s = sessions.get(key) ?? emptyTotals()
      addTotals(s, rec.totals)
      sessions.set(key, s)
      recordCoverage(coverage, key, rec)
      if (source !== 'codex' && Array.isArray(events) && events.length > 0) {
        let byRid = responseTotals.get(key)
        for (const ev of events) {
          if (ev.total <= 0) continue
          const rid = responseIdOf(source, ev)
          if (rid === '') continue
          if (byRid === undefined) responseTotals.set(key, (byRid = new Map()))
          const target = byRid.get(rid) ?? { totals: emptyTotals(), coverage: emptyCoverage() }
          const totals = eventToTotals(ev)
          addTotals(target.totals, totals)
          adjustCoverage(target.coverage, { cacheCounters: ev.cacheCounters, totals }, 1)
          byRid.set(rid, target)
        }
      }
    }
    return {
      totals,
      days,
      sessions,
      responseTotals,
      coverage,
      seqs: new Map(),
      files: filesRead,
      unavailable: [...unavailableSet],
      rootMissing: found.rootMissing,
    }
  }

  /** Whether every recorded call carried cache counters. */
  cacheKnown() {
    return this.allCacheKnown()
  }

  allCacheCoverage(source = 'all') {
    const agg = this.#aggOf(source)
    let prompt = 0
    for (const value of agg.cachePromptDays.values()) prompt += value
    let excludedReads = 0
    for (const value of agg.excludedReadsDays.values()) excludedReads += value
    return { excludedReads, calls: agg.allCalls, withCounters: agg.allCacheCalls, unknown: agg.allCacheUnknown, prompt }
  }

  windowCacheCoverage(n, source = 'all') {
    const agg = this.#aggOf(source)
    let calls = 0
    let withCounters = 0
    let unknown = 0
    let excludedReads = 0
    let prompt = 0
    for (const day of lastDays(this.today(), n)) {
      calls += agg.days.get(day)?.calls ?? 0
      withCounters += agg.cacheDays.get(day) ?? 0
      excludedReads += agg.excludedReadsDays.get(day) ?? 0
      unknown += agg.cacheUnknownDays.get(day) ?? 0
      prompt += agg.cachePromptDays.get(day) ?? 0
    }
    return { calls, withCounters, unknown, prompt, excludedReads }
  }

  sessionCacheCoverage(id) {
    const normalized = normalizeSessionId(id)
    return {
      calls: this.sessions.get(normalized)?.calls ?? 0,
      withCounters: this.cacheSessions.get(normalized) ?? 0,
      excludedReads: this.excludedReadsSessions.get(normalized) ?? 0,
      unknown: this.cacheUnknownSessions.get(normalized) ?? 0,
      prompt: this.cachePromptSessions.get(normalized) ?? 0,
    }
  }

  turnCacheCoverage(id, turn) {
    const normalized = normalizeSessionId(id)
    return {
      calls: this.sessionTurns.get(normalized)?.get(turn)?.calls ?? 0,
      withCounters: this.cacheTurns.get(normalized)?.get(turn) ?? 0,
      excludedReads: this.excludedReadsTurns.get(normalized)?.get(turn) ?? 0,
      unknown: this.cacheUnknownTurns.get(normalized)?.get(turn) ?? 0,
      prompt: this.cachePromptTurns.get(normalized)?.get(turn) ?? 0,
    }
  }

  allCacheKnown(source = 'all') {
    const { calls, withCounters, unknown } = this.allCacheCoverage(source)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  windowCacheKnown(n, source = 'all') {
    const { calls, withCounters, unknown } = this.windowCacheCoverage(n, source)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  sessionCacheKnown(id) {
    const { calls, withCounters, unknown } = this.sessionCacheCoverage(id)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  /**
   * Compare the ledger against a fresh recount per session (supports single source or multi-source).
   */
  compareRecount(recount, source = recount?.source ?? 'all') {
    if (source === 'dsh' || (source === 'all' && !recount?.bySource)) {
      return this.#compareDshRecount(recount)
    }
    if (isExternalSource(source)) {
      return this.#compareExternalRecount(source, recount)
    }
    // Multi-source 'all' comparison: sum per-source comparisons.
    const dshComp = this.#compareDshRecount(recount.bySource.dsh)
    const shownTotals = emptyTotals()
    const recountTotals = emptyTotals()
    const pendingTotals = emptyTotals()
    addTotals(shownTotals, dshComp.shownTotals)
    addTotals(recountTotals, dshComp.recountTotals)
    addTotals(pendingTotals, dshComp.pendingTotals)
    let lostTokens = dshComp.lostTokens
    let lostCalls = dshComp.lostCalls
    let lostFiles = dshComp.lostFiles
    let unexplainedTokens = dshComp.unexplainedTokens
    let unexplainedCalls = dshComp.unexplainedCalls
    let detailMismatches = dshComp.detailMismatches
    let skippedDirs = dshComp.skippedDirs
    const lagging = dshComp.lagging
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!recount.bySource?.[id]) continue
      const extComp = this.#compareExternalRecount(id, recount.bySource[id])
      addTotals(shownTotals, extComp.shownTotals)
      addTotals(recountTotals, extComp.recountTotals)
      lostTokens += extComp.lostTokens
      lostCalls += extComp.lostCalls
      lostFiles += extComp.lostFiles
      unexplainedTokens += extComp.unexplainedTokens
      unexplainedCalls += extComp.unexplainedCalls
      detailMismatches += extComp.detailMismatches
      skippedDirs += extComp.skippedDirs
    }
    return {
      shownTotals,
      recountTotals,
      pendingTotals,
      lostTokens,
      lostCalls,
      lostFiles,
      unexplainedTokens,
      unexplainedCalls,
      detailMismatches,
      skippedDirs,
      shorterFiles: dshComp.shorterFiles,
      lagging,
    }
  }

  #compareExternalRecount(source, recount) {
    const rt = this.external.get(source)
    const unavailable = [...new Set([...(rt?.unavailable ?? []), ...(recount?.unavailable ?? [])])]
    const skipped = new Set()
    if (unavailable.length > 0 && rt) {
      for (const [file, rec] of rt.records) {
        if (rec.alias === true) continue
        if (isUnder(file, unavailable)) skipped.add(rec.id || file)
      }
    }
    const shown = new Map()
    const missing = new Set()
    const missingOwners = new Map()
    const coverage = new Map()
    const ownedEntries = this.#ownedExternalEntries(source)
    for (const [file, rec] of ownedEntries) {
      const key = rec.id || file
      if (skipped.has(key)) continue
      const target = shown.get(key) ?? emptyTotals()
      addTotals(target, rec.totals)
      shown.set(key, target)
      recordCoverage(coverage, key, rec)
      if (rec.missing === true) {
        missing.add(key)
        for (const rid of rec.responseIds ?? []) {
          if (!missingOwners.has(rid)) missingOwners.set(rid, key)
        }
      }
    }
    // Attribute shared responses that live logs skipped in favor of a missing
    // cached owner back to that owner during comparison so Verify distinguishes
    // truly lost responses from surviving duplicates.
    const adjustedRecount = new Map()
    const adjustedCoverage = new Map(recount?.coverage)
    for (const [key, bucket] of recount?.sessions ?? []) adjustedRecount.set(key, { ...bucket })
    if (missingOwners.size > 0 && recount?.responseTotals instanceof Map) {
      const transferred = new Set()
      for (const [file, rec] of ownedEntries) {
        if (rec.missing === true) continue
        const key = rec.id || file
        if (skipped.has(key)) continue
        const byRid = recount.responseTotals.get(key)
        if (!byRid) continue
        for (const rid of rec.skippedResponseIds ?? []) {
          if (transferred.has(rid)) continue
          const ownerKey = missingOwners.get(rid)
          if (ownerKey === undefined || ownerKey === key || skipped.has(ownerKey)) continue
          const response = byRid.get(rid)
          if (!response) continue
          const fromBucket = adjustedRecount.get(key)
          if (!fromBucket) continue
          for (const field of Object.keys(fromBucket)) {
            fromBucket[field] = Math.max(0, fromBucket[field] - (response.totals[field] ?? 0))
          }
          const toBucket = adjustedRecount.get(ownerKey) ?? adjustedRecount.set(ownerKey, emptyTotals()).get(ownerKey)
          addTotals(toBucket, response.totals)
          const remainder = { ...adjustedCoverage.get(key) }
          for (const field of Object.keys(remainder)) remainder[field] -= response.coverage[field]
          adjustedCoverage.set(key, remainder)
          transferred.add(rid)
        }
      }
    }
    const ids = new Set([...shown.keys(), ...adjustedRecount.keys()])
    const shownTotals = emptyTotals()
    const recountTotals = emptyTotals()
    let lostTokens = 0
    let lostCalls = 0
    let lostFiles = 0
    let unexplainedTokens = 0
    let unexplainedCalls = 0
    let detailMismatches = 0
    for (const key of ids) {
      if (skipped.has(key)) continue
      const shownFor = shown.get(key) ?? emptyTotals()
      const recountFor = adjustedRecount.get(key) ?? emptyTotals()
      addTotals(shownTotals, shownFor)
      addTotals(recountTotals, recountFor)
      const shownTokens = totalTokens(shownFor)
      const recountTokens = totalTokens(recountFor)
      if (missing.has(key)) {
        lostFiles += 1
        lostTokens += Math.max(0, shownTokens - recountTokens)
        lostCalls += Math.max(0, shownFor.calls - recountFor.calls)
        unexplainedTokens += Math.max(0, recountTokens - shownTokens)
        unexplainedCalls += Math.max(0, recountFor.calls - shownFor.calls)
      } else {
        unexplainedTokens += Math.abs(shownTokens - recountTokens)
        unexplainedCalls += Math.abs(shownFor.calls - recountFor.calls)
        if (shownTokens === recountTokens && shownFor.calls === recountFor.calls
          && detailsDiffer(shownFor, recountFor, coverage.get(key), adjustedCoverage.get(key))) detailMismatches += 1
      }
    }
    return {
      shownTotals,
      recountTotals,
      pendingTotals: emptyTotals(),
      lostTokens,
      lostCalls,
      lostFiles,
      unexplainedTokens,
      unexplainedCalls,
      detailMismatches,
      skippedDirs: new Set(unavailable).size,
      shorterFiles: 0,
      lagging: 0,
    }
  }

  #compareDshRecount(recount) {
    const unavailable = [...new Set([...(this.unavailable ?? []), ...(recount?.unavailable ?? [])])]
    const skipped = new Set()
    if (unavailable.length > 0) {
      for (const [file, rec] of this.records) {
        if (rec.alias === true) continue
        const id = normalizeSessionId(rec.id)
        if (id !== '' && isUnder(file, unavailable)) skipped.add(id)
      }
    }
    const pending = new Map()
    const pendingOutOfLog = new Map()
    const pendingSeq = new Map()
    const coverage = new Map(recount.coverage)
    const seqs = recount?.seqs instanceof Map ? recount.seqs : undefined
    for (const [id, list] of this.pending) {
      if (skipped.has(id)) continue
      const target = pending.get(id) ?? emptyTotals()
      const outside = pendingOutOfLog.get(id) ?? emptyTotals()
      const cutoff = seqs?.get(id) ?? -1
      const rec = this.recById.get(id)
      const slot = recount.lastSlots?.has(id) ? recount.lastSlots.get(id)
        : cutoff === rec?.lastSeq ? rec.lastSlot : undefined
      const expectedCoverage = { ...(coverage.get(id) ?? emptyCoverage()) }
      for (const entry of list) {
        if (Number.isInteger(entry.seq) && entry.seq > (pendingSeq.get(id) ?? -1)) pendingSeq.set(id, entry.seq)
        if (entry.void !== true) addTotals(target, entry.totals)
        const isOutside = !Number.isInteger(entry.seq) || entry.seq > cutoff
        if (isOutside && entry.void !== true) {
          addTotals(outside, entry.totals)
          adjustCoverage(expectedCoverage, entry, 1)
        }
      }
      if (replacesLoggedSlot(list, slot, cutoff)) {
        adjustCoverage(expectedCoverage, slot, -1)
        for (const key of Object.keys(outside)) outside[key] -= slot.totals[key] ?? 0
      }
      pending.set(id, target)
      pendingOutOfLog.set(id, outside)
      if (recount.coverage) coverage.set(id, expectedCoverage)
    }
    const shown = new Map()
    const missing = new Set()
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id === '' || skipped.has(id)) continue
      const target = shown.get(id) ?? emptyTotals()
      addTotals(target, rec.totals)
      shown.set(id, target)
      if (rec.missing === true) missing.add(id)
    }
    for (const [id] of pending) {
      const target = shown.get(id) ?? emptyTotals()
      const live = this.#liveContribution(id, false)
      addTotals(target, live.session ?? emptyTotals())
      shown.set(id, target)
    }
    const ids = new Set([...shown.keys(), ...recount.sessions.keys()])
    const shownTotals = emptyTotals()
    const recountTotals = emptyTotals()
    const pendingTotals = emptyTotals()
    const ledgerSeq = this.#fileSeq()
    const recountSeqs = recount?.seqs instanceof Map ? recount.seqs : undefined
    let lostTokens = 0
    let lostCalls = 0
    let lostFiles = 0
    let unexplainedTokens = 0
    let unexplainedCalls = 0
    let detailMismatches = 0
    let lagging = 0
    let shorterFiles = 0
    for (const id of ids) {
      if (skipped.has(id)) continue
      const recountSeq = recountSeqs?.get(id)
      if (Number.isInteger(recountSeq) && recountSeq > (ledgerSeq.get(id) ?? -1)
        && recountSeq > (pendingSeq.get(id) ?? -1)) {
        lagging += 1
        continue
      }
      const shownFor = shown.get(id) ?? emptyTotals()
      const recountFor = recount.sessions.get(id) ?? emptyTotals()
      const pendingFor = pending.get(id) ?? emptyTotals()
      const pendingOutsideFor = pendingOutOfLog.get(id) ?? emptyTotals()
      addTotals(shownTotals, shownFor)
      addTotals(recountTotals, recountFor)
      addTotals(pendingTotals, pendingFor)
      const shownTokens = totalTokens(shownFor)
      const recountTokens = totalTokens(recountFor)
      const pendingTokens = totalTokens(pendingOutsideFor)
      // The on-disk log may have lost its tail. Keep the difference visible
      // even when we can explain why the ledger has a higher sequence.
      if (!missing.has(id) && Number.isInteger(recountSeq) && recountSeq < ledgerSeq.get(id)
          && shownFor.calls > recountFor.calls + pendingOutsideFor.calls) shorterFiles += 1
      if (missing.has(id)) {
        lostFiles += 1
        lostTokens += Math.max(0, shownTokens - recountTokens - pendingTokens)
        lostCalls += Math.max(0, shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
        unexplainedTokens += Math.max(0, recountTokens + pendingTokens - shownTokens)
        unexplainedCalls += Math.max(0, recountFor.calls + pendingOutsideFor.calls - shownFor.calls)
      } else {
        unexplainedTokens += Math.abs(shownTokens - recountTokens - pendingTokens)
        unexplainedCalls += Math.abs(shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
        if (shownTokens === recountTokens + pendingTokens && shownFor.calls === recountFor.calls + pendingOutsideFor.calls
          && detailsDiffer(shownFor, recountFor, this.sessionCacheCoverage(id), coverage.get(id), pendingOutsideFor)) {
          detailMismatches += 1
        }
      }
    }
    return {
      shownTotals,
      recountTotals,
      pendingTotals,
      lostTokens,
      lostCalls,
      lostFiles,
      unexplainedTokens,
      unexplainedCalls,
      detailMismatches,
      skippedDirs: new Set(unavailable).size,
      shorterFiles,
      lagging,
    }
  }

  /** Today's token totals by provider + model, biggest first: [[provider, model, tokens]]. */
  todayModels(limit = 6, source = 'all') {
    const agg = this.#aggOf(source)
    const byModel = agg.modelsByDay.get(this.today())
    if (byModel === undefined) return []
    return [...byModel.entries()]
      .filter(([, tokens]) => Number.isFinite(tokens) && tokens > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key, tokens]) => [...splitModelKey(key), tokens])
  }

  /** How many chats the ledger knows and the newest event time. */
  meta(source = 'all') {
    let chats = 0
    let files = 0
    let newest = 0
    let errors = 0
    if (source === 'all' || source === 'dsh') {
      for (const rec of this.#ownedRecords()) {
        files += 1
        if (rec.origin !== 'subagent') chats += 1
        if (rec.lastTime > newest) newest = rec.lastTime
      }
      for (const list of this.pending.values()) {
        for (const entry of list) if (entry.time > newest) newest = entry.time
      }
      errors += this.errors
    }
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (source !== 'all' && source !== id) continue
      if (!this.externalSettings[id].enabled) continue
      const rt = this.external.get(id)
      for (const rec of this.#ownedExternalRecords(id)) {
        files += 1
        chats += 1
        if (rec.lastTime > newest) newest = rec.lastTime
      }
      errors += rt?.scanErrors ?? 0
    }
    return { chats, files, newest, errors, scannedAt: this.scannedAt }
  }

  /** Live DSH model call before the session log catches up. */
  noteLive(sessionId, seq, time, usage, model = '', turn = undefined, provider = '', step = undefined, cacheCounters = usage?.cached > 0) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (id === '') return
    const totals = liveTotals(usage)
    if (totals === undefined) return
    if (!Number.isInteger(seq) || seq < 0) return
    if (seq <= (this.recById.get(id)?.lastSeq ?? -1)) return
    const list = this.#unflushed(id)
    if (list.some(entry => entry.seq === seq)) return
    const entry = {
      seq, time: usableTime(time) ? time : this.now(), totals,
      model: typeof model === 'string' ? model : '',
      provider: typeof provider === 'string' ? provider : '',
      turn: Number.isInteger(turn) && turn >= 0 ? turn : undefined,
      step: Number.isInteger(step) && step >= 0 ? step : undefined,
      cacheCounters: cacheCounters === true,
      ...(totalTokens(totals) === 0 ? { void: true } : {}),
    }
    list.push(entry)
    this.#updatePending(id, list)
  }

  #unflushed(id) {
    return [...(this.pending.get(id) ?? []), ...(this.superseded.get(id) ?? [])]
  }

  #updatePending(id, list) {
    const marks = this.retryMarks.get(id)
    const closed = this.closedSlots.get(id)
    const result = foldPending(list, key => marks?.get(key))
    if (closed && marks) {
      for (const entry of list) {
        const key = slotKey(entry.turn, entry.step)
        const mark = marks.get(key)
        if (!closed.has(key) || !mark || entry.seq <= mark[0]) continue
        marks.set(key, [mark[0], entry.seq, mark[2]])
        closed.delete(key)
      }
      if (closed.size === 0) this.closedSlots.delete(id)
    }
    if (result.pending.length) this.pending.set(id, result.pending)
    if (result.superseded.length) this.superseded.set(id, result.superseded)
    else this.superseded.delete(id)
    this.#refreshLive(id)
    this.#scheduleSave()
    this.#emit()
  }

  noteRetryStarted(sessionId, turn, step, retrySeq = undefined) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (id === '' || !Number.isInteger(step) || step < 0) return
    turn = Number.isInteger(turn) && turn >= 0 ? turn : undefined
    const key = slotKey(turn, step)
    const cutoff = this.recById.get(id)?.lastSeq ?? -1
    const marks = this.retryMarks.get(id) ?? new Map()
    const previous = marks.get(key) ?? [-0.5, -1]
    const known = Math.max(cutoff, previous[1], this.pending.get(id)?.at(-1)?.seq ?? -1)
    const opened = Number.isSafeInteger(retrySeq) && retrySeq >= 0 ? retrySeq : known + 0.5
    if (opened <= cutoff || opened === previous[0]) return
    const list = this.#unflushed(id)
    if (previous[2]?.includes(opened)) return
    marks.set(key, mergeMarker(previous, opened, previous[1], [], cutoff))
    this.retryMarks.set(id, marks)
    if (opened > previous[0]) {
      const closed = this.closedSlots.get(id) ?? new Set()
      closed.add(key)
      this.closedSlots.set(id, closed)
    }
    this.#updatePending(id, list)
  }

  /** Re-read changed logs across DSH and any enabled external sources. */
  async refresh() {
    if (this.disposed) return undefined
    if (this.scanning !== undefined) return this.scanning
    this.scanning = this.#scan().finally(() => {
      this.scanning = undefined
    })
    return this.scanning
  }

  /** Flush once and stop writing/emitting. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    try {
      if (!this.cacheDenied && this.#cacheInsideHome() && this.#ensureCacheDir() && this.#cacheInsideHome()) {
        if (!this.cacheNewer) this.#saveSync()
        if (this.externalDirty && this.hasEnabledExternalSources() && !this.externalCacheNewer) this.#saveExternalSync()
      }
    } catch {
      // 缓存写不进去不影响读数
    }
  }

  // ── scanning ──────────────────────────────────────────────────────────────

  #dshParseOpts() {
    return {
      home: this.home,
      maxLogBytes: this.maxLogBytes,
      maxLineBytes: this.maxLineBytes,
      maxDecodedBytes: this.maxDecodedBytes,
      maxLines: this.maxLines,
      now: this.now,
    }
  }

  async #scan() {
    const firstScan = this.scannedAt === 0
    const dshResult = await this.#scanDsh()
    if (this.disposed) return

    let externalChanged = false
    let externalDirty = false
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[id].enabled) continue
      try {
        const res = await this.#scanExternalSource(id)
        if (this.disposed) return
        if (res.changed) externalChanged = true
        if (res.dirty) externalDirty = true
      } catch {
        // Isolation: an unexpected failure in one external source never breaks DSH or sibling sources.
        const rt = this.external.get(id)
        if (rt) {
          rt.scanErrors = Math.max(1, rt.scanErrors)
          rt.scannedAt = Date.now()
        }
      }
    }
    if (this.disposed) return

    this.scannedAt = Date.now()
    this.loaded = true
    const aggregatesDirty = dshResult.aggregatesDirty || externalDirty
    if (aggregatesDirty || firstScan) this.#rebuild()
    if (dshResult.changed || dshResult.parsed > 0 || firstScan || externalChanged || externalDirty || this.externalDirty) {
      if (externalChanged || externalDirty || (firstScan && this.hasEnabledExternalSources())) this.externalDirty = true
      this.#scheduleSave()
    }
    this.#emit()
  }

  async #scanDsh() {
    const { sessions, rootMissing, unavailable } = await discoverDshSessionFiles({
      home: this.home,
      dirNames: this.dirNames,
      dirCacheEnabled: this.dirCacheEnabled,
      now: this.now,
    })
    if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
    this.unavailable = rootMissing ? [] : [...new Set(unavailable)].sort()
    const seen = new Set()
    const unresolved = new Set()
    const failedNow = new Set()
    const tz = currentTzOffset()
    let parsed = 0
    let usableSessions = 0
    let changed = false
    let aggregatesDirty = false
    this.emptyLogs = 0
    this.oversizedLogs = 0
    for (const { candidates } of sessions) {
      let usable = false
      for (const candidate of candidates) {
        const { file, size, mtimeMs, ctimeMs, version } = candidate
        const known = this.records.get(file)
        const unchanged = known !== undefined
          && known.coverageStamp !== undefined
          && known.missing !== true
          && known.mtimeMs === mtimeMs
          && known.size === size
          && (known.ctimeMs === ctimeMs || known.ctimeMs <= 0 || ctimeMs <= 0)
          && known.tzOffset === tz
          && isPlainObject(known.cacheDays)
          && isPlainObject(known.cacheTurns)
          && isPlainObject(known.cachePrompt)
          && isPlainObject(known.cachePromptTurns)
        if (unchanged) {
          if (known.partial) failedNow.add(file)
          seen.add(file)
          usable = true
          continue
        }
        const ignored = this.ignored.get(file)
        if (ignored !== undefined && ignored.size === size && ignored.mtimeMs === mtimeMs && ignored.ctimeMs === ctimeMs) {
          if (ignored.kind === 'oversized') this.oversizedLogs += 1
          else if (ignored.kind === 'empty') this.emptyLogs += 1
          continue
        }
        const failed = this.failed.get(file)
        if (failed !== undefined && failed.size === size && failed.mtimeMs === mtimeMs && failed.ctimeMs === ctimeMs) {
          failedNow.add(file)
          continue
        }
        if (size === 0) {
          this.emptyLogs += 1
          this.ignored.set(file, { size, mtimeMs, ctimeMs, kind: 'empty' })
          continue
        }
        if (size > this.maxLogBytes) {
          this.oversizedLogs += 1
          this.ignored.set(file, { size, mtimeMs, ctimeMs, kind: 'oversized' })
          continue
        }
        try {
          const rec = await parseDshSessionLog(file, this.#dshParseOpts())
          if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
          rec.mtimeMs = mtimeMs
          rec.size = size
          rec.ctimeMs = ctimeMs
          rec.version = version
          this.failed.delete(file)
          if (rec.partial) failedNow.add(file)
          const previous = this.records.get(file)
          const sameSession = previous !== undefined && normalizeSessionId(previous.id) === normalizeSessionId(rec.id)
          if (sameSession && rec.partial && !previous.partial && rec.totals.calls < previous.totals.calls) {
            seen.add(file)
            usable = true
            this.failed.set(file, { size, mtimeMs, ctimeMs })
            continue
          }
          if (sameSession && rec.lastSeq < previous.lastSeq) {
            const metaChanged = previous.mtimeMs !== mtimeMs
              || previous.size !== size
              || previous.ctimeMs !== ctimeMs
              || previous.tzOffset !== tz
              || previous.missing === true
              || previous.coverageStamp === undefined
              || !isPlainObject(previous.cacheDays)
              || !isPlainObject(previous.cacheTurns)
              || !isPlainObject(previous.cachePrompt)
              || !isPlainObject(previous.cachePromptTurns)
            previous.mtimeMs = mtimeMs
            previous.size = size
            previous.ctimeMs = ctimeMs
            previous.tzOffset = tz
            // A shorter file cannot restore old mixed denominators. Avoid
            // retrying the same incomplete migration on every polling tick.
            previous.cacheDays ??= {}
            previous.cacheTurns ??= {}
            previous.cachePrompt ??= {}
            previous.cachePromptTurns ??= {}
            previous.coverageStamp = coverageStamp(previous)
            delete previous.missing
            if (metaChanged) changed = true
            this.ignored.delete(file)
            seen.add(file)
            usable = true
            continue
          }
          delete rec.missing
          delete rec.alias
          rec.coverageStamp = coverageStamp(rec)
          this.records.set(file, rec)
          this.ignored.delete(file)
          changed = true
          aggregatesDirty = true
          parsed += 1
          seen.add(file)
          usable = true
        } catch {
          this.failed.set(file, { size, mtimeMs, ctimeMs })
          failedNow.add(file)
        }
      }
      if (!usable) {
        for (const candidate of candidates) if (this.records.has(candidate.file)) unresolved.add(candidate.file)
        continue
      }
      usableSessions += 1
    }
    if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
    const present = new Set()
    for (const { candidates } of sessions) for (const candidate of candidates) present.add(candidate.file)
    for (const file of [...this.ignored.keys()]) if (!present.has(file)) this.ignored.delete(file)
    for (const file of [...this.failed.keys()]) if (!present.has(file)) this.failed.delete(file)
    if (!rootMissing) {
      for (const [file, rec] of this.records) {
        if (seen.has(file) || rec.missing === true) continue
        if (unresolved.has(file)) continue
        if (isUnder(file, this.unavailable)) continue
        rec.missing = true
        changed = true
        aggregatesDirty = true
      }
    }
    this.errors = failedNow.size
    this.scanErrors = failedNow.size
    if (this.#dedupeSessions()) {
      changed = true
      aggregatesDirty = true
    }
    this.logFiles = usableSessions
    this.rootMissing = rootMissing
    this.parsedFiles = parsed
    return { changed, parsed, aggregatesDirty }
  }

  async #scanExternalSource(source) {
    const rt = this.external.get(source)
    const dir = this.externalSettings[source].dir
    rt.dir = dir
    rt.errorCode = ''

    if (source === 'antigravity' && probeDirectory(dir).exists && !(await hasBuiltinSqlite())) {
      rt.errorCode = 'NO_SQLITE'
      rt.rootMissing = false
      rt.rootError = true
      rt.scanErrors = 1
      rt.scannedAt = Date.now()
      return { changed: false, dirty: false }
    }

    const found = await adapters[source].discover(dir)
    if (this.disposed) return { changed: false, dirty: false }

    rt.rootMissing = found.rootMissing
    rt.rootError = found.rootError
    rt.unavailable = found.rootMissing ? [] : [...new Set(found.unavailable)].sort()
    rt.discoveredFiles = found.files.length
    rt.emptyLogs = 0
    rt.oversizedLogs = 0

    const seen = new Set()
    const failedNow = new Set()
    const tz = currentTzOffset()
    const sizeLimit = source === 'antigravity' ? this.maxDbBytes : this.maxLogBytes
    let parsed = 0
    let usableFiles = 0
    let changed = false
    let dirty = false

    const stampMatches = (known, candidate) => {
      if (known === undefined || known.missing === true) return false
      if (known.size !== candidate.size || known.mtimeMs !== candidate.mtimeMs) return false
      if (known.ctimeMs > 0 && candidate.ctimeMs > 0 && known.ctimeMs !== candidate.ctimeMs) return false
      if (known.tzOffset !== tz) return false
      if (source === 'codex' && known.parserVersion < CODEX_PARSER_VERSION) return false
      if (source === 'antigravity') {
        // Only compare WAL size + mtime: SQLite WAL readers themselves can bump
        // the WAL inode's ctime on open without any data being written.
        if (known.walSize !== candidate.walSize || known.walMtimeMs !== candidate.walMtimeMs) return false
      }
      return true
    }

    const failStampMatches = (entry, candidate) =>
      entry !== undefined
      && entry.size === candidate.size
      && entry.mtimeMs === candidate.mtimeMs
      && entry.ctimeMs === candidate.ctimeMs
      && (source !== 'antigravity' || (entry.walSize === candidate.walSize && entry.walMtimeMs === candidate.walMtimeMs))

    for (const candidate of found.files) {
      const { file, size, mtimeMs, ctimeMs } = candidate
      const walSize = candidate.walSize ?? -1
      const walMtimeMs = candidate.walMtimeMs ?? 0
      const walCtimeMs = candidate.walCtimeMs ?? -1

      const known = rt.records.get(file)
      if (size === 0 || externalSize(source, candidate) > sizeLimit) {
        const kind = size === 0 ? 'empty' : 'oversized'
        if (kind === 'oversized') rt.oversizedLogs += 1
        else rt.emptyLogs += 1
        if (!rt.ignored.has(file)) rt.needsDedupe = true
        rt.ignored.set(file, { kind })
        rt.failed.delete(file)
        if (known !== undefined) seen.add(file)
        continue
      }
      if (rt.ignored.delete(file)) rt.needsDedupe = true
      if (stampMatches(known, candidate)) {
        rt.failed.delete(file)
        if (known.partial) failedNow.add(file)
        seen.add(file)
        usableFiles += 1
        continue
      }
      const failed = rt.failed.get(file)
      if (failStampMatches(failed, candidate)) {
        failedNow.add(file)
        if (known !== undefined) seen.add(file)
        continue
      }
      try {
        const result = await this.#parseExternal(source, file, dir, mtimeMs)
        if (this.disposed) return { changed: false, dirty: false }
        const rec = result.record
        rec.mtimeMs = mtimeMs
        rec.size = size
        rec.ctimeMs = ctimeMs
        rec.walMtimeMs = walMtimeMs
        rec.walSize = walSize
        rec.walCtimeMs = walCtimeMs
        rec.missing = false
        delete rec.alias
        rt.failed.delete(file)
        rt.ignored.delete(file)
        if (rec.partial) failedNow.add(file)
        rt.records.set(file, rec)
        seen.add(file)
        usableFiles += 1
        parsed += 1
        changed = true
        dirty = true
      } catch (error) {
        if (error?.code === 'NO_SQLITE') rt.errorCode = 'NO_SQLITE'
        rt.needsDedupe = true
        rt.failed.set(file, { size, mtimeMs, ctimeMs, walSize, walMtimeMs })
        failedNow.add(file)
        if (known !== undefined) seen.add(file)
      }
    }

    if (this.disposed) return { changed: false, dirty: false }
    const present = new Set(found.files.map((c) => c.file))
    for (const file of [...rt.ignored.keys()]) if (!present.has(file)) rt.ignored.delete(file)
    for (const file of [...rt.failed.keys()]) if (!present.has(file)) rt.failed.delete(file)

    if (!found.rootMissing && !found.rootError) {
      for (const [file, rec] of rt.records) {
        if (seen.has(file) || rec.missing === true) continue
        if (isUnder(file, rt.unavailable)) continue
        rec.missing = true
        changed = true
        dirty = true
      }
    }

    if (parsed > 0 || changed || rt.needsDedupe) {
      if (this.#dedupeExternalSessions(source)) {
        dirty = true
        if (source === 'claude') changed = true
      }
      if (source !== 'codex') {
        const res = await this.#dedupeResponses(source, rt, dir, failedNow)
        if (res.modified) {
          changed = true
          dirty = true
        }
        rt.needsDedupe = res.hadFailure
      } else {
        rt.needsDedupe = false
      }
    }

    rt.logFiles = usableFiles
    rt.parsedFiles = parsed
    rt.scanErrors = failedNow.size + (found.rootError ? 1 : 0)
    rt.scannedAt = Date.now()
    return { changed, dirty }
  }

  async #dedupeResponses(source, rt, dir, failedNow = null) {
    // For Claude, a missing cached record whose responses are all covered by live
    // logs' responseIds or skippedResponseIds may be handed off to those live logs.
    // Never mark the missing record as alias until the live logs actually re-parse
    // and own every response ID, otherwise a failed re-read would lose history.
    // Cached owners that cannot be re-read must reserve their IDs first.
    const retained = (file, rec) => rec.missing === true || rt.ignored.has(file) || rt.failed.has(file)
      || rt.rootMissing || rt.rootError || isUnder(file, rt.unavailable)
    const handoffCandidates = new Set()
    if (source === 'claude') {
      const livePotential = new Set()
      for (const [file, rec] of rt.records) {
        if (retained(file, rec) || rec.alias) continue
        for (const id of rec.responseIds) livePotential.add(id)
        for (const id of rec.skippedResponseIds ?? []) livePotential.add(id)
      }
      for (const [file, rec] of rt.records) {
        if (!rec.missing || rec.alias || !rec.eventCount || rec.responseIds.length !== rec.eventCount) continue
        if (rec.responseIds.every((id) => livePotential.has(id))) handoffCandidates.add(file)
      }
    }

    const owned = [...rt.records.entries()]
      .filter(([file, rec]) => rec.alias !== true && !handoffCandidates.has(file))
      .sort((a, b) => Number(retained(b[0], b[1])) - Number(retained(a[0], a[1])) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    const seen = new Set()
    const liveOwned = new Set()
    let modified = false
    let hadFailure = false

    // Only reopen live files that compete for a response. Retained history
    // keeps ownership until a complete handoff to readable logs is possible.
    const first = new Map()
    const shared = new Set()
    for (const [file, rec] of owned) {
      if (retained(file, rec)) continue
      for (const id of [...rec.responseIds, ...(rec.skippedResponseIds ?? [])]) {
        if (first.has(id)) {
          shared.add(first.get(id))
          shared.add(file)
        } else first.set(id, file)
      }
    }
    const samples = new Map()
    for (const file of shared) {
      try {
        const rec = rt.records.get(file)
        const result = await this.#parseExternal(source, file, dir, rec.mtimeMs)
        samples.set(file, result)
      } catch {
        // Reserve cached ownership before any competing file can claim it.
        for (const rid of rt.records.get(file).responseIds) seen.add(rid)
        failedNow?.add(file)
        hadFailure = true
      }
    }
    const preferred = preferredResponses(source, [...samples].map(([file, result]) => [file, result.events]))

    const reparseWithSeen = async (file, rec, skipSet) => {
      try {
        const result = samples.has(file)
          ? filterResponses(source, samples.get(file), skipSet, rec.mtimeMs)
          : await this.#parseExternal(source, file, dir, rec.mtimeMs, skipSet)
        const updated = result.record
        updated.mtimeMs = rec.mtimeMs
        updated.size = rec.size
        updated.ctimeMs = rec.ctimeMs
        updated.walMtimeMs = rec.walMtimeMs
        updated.walSize = rec.walSize
        updated.walCtimeMs = rec.walCtimeMs
        updated.missing = false
        rt.records.set(file, updated)
        if (failedNow) {
          if (updated.partial) failedNow.add(file)
          else failedNow.delete(file)
        }
        modified = true
        return updated
      } catch {
        hadFailure = true
        if (failedNow) failedNow.add(file)
        return rec
      }
    }

    for (const [file, rec] of owned) {
      if (retained(file, rec) || (shared.has(file) && !samples.has(file))) {
        for (const rid of rec.responseIds) seen.add(rid)
        continue
      }
      const skip = new Set()
      for (const rid of [...rec.responseIds, ...(rec.skippedResponseIds ?? [])]) {
        if (seen.has(rid) || (preferred.has(rid) && preferred.get(rid).file !== file)) skip.add(rid)
      }
      const overlaps = rec.skippedResponseIds?.some(rid => !skip.has(rid)) || rec.responseIds.some(rid => skip.has(rid))
      const owner = overlaps ? await reparseWithSeen(file, rec, skip) : rec
      for (const rid of owner.responseIds) {
        seen.add(rid)
        liveOwned.add(rid)
      }
    }

    if (handoffCandidates.size > 0) {
      const keptMissing = []
      for (const file of handoffCandidates) {
        const rec = rt.records.get(file)
        if (!rec || rec.alias) continue
        if (rec.responseIds.every((id) => liveOwned.has(id))) {
          rec.alias = true
          modified = true
        } else {
          keptMissing.push([file, rec])
        }
      }
      if (keptMissing.length > 0) {
        // One or more live files failed to re-read, so the missing record stays
        // owned. Re-dedupe any live files that would now overlap with any owned
        // missing record (both kept candidates and earlier missing owners).
        const fallbackSeen = new Set()
        for (const [, rec] of keptMissing) {
          for (const rid of rec.responseIds) fallbackSeen.add(rid)
        }
        for (const [file, rec] of owned) {
          if (retained(file, rec) && !rec.alias) {
            for (const rid of rec.responseIds) fallbackSeen.add(rid)
          }
        }
        for (const [file, oldRec] of owned) {
          const rec = rt.records.get(file) ?? oldRec
          if (retained(file, rec) || rec.alias) continue
          const overlaps = rec.responseIds.some((rid) => fallbackSeen.has(rid))
          if (overlaps) {
            const updated = await reparseWithSeen(file, rec, fallbackSeen)
            for (const rid of updated.responseIds) fallbackSeen.add(rid)
          } else {
            for (const rid of rec.responseIds) fallbackSeen.add(rid)
          }
        }
      }
    }
    return { modified, hadFailure }
  }

  // ── aggregates ────────────────────────────────────────────────────────────

  #fileSeq() {
    const out = new Map()
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id === '') continue
      const known = out.get(id) ?? -1
      if (rec.lastSeq > known) out.set(id, rec.lastSeq)
    }
    return out
  }

  #ownedRecords() {
    const out = []
    for (const rec of this.records.values()) if (rec.alias !== true) out.push(rec)
    return out
  }

  #ownedExternalEntries(source) {
    const rt = this.external.get(source)
    if (!rt) return []
    const out = []
    for (const [file, rec] of rt.records) if (rec.alias !== true) out.push([file, rec])
    return out
  }

  #ownedExternalRecords(source) {
    const rt = this.external.get(source)
    if (!rt) return []
    const out = []
    for (const rec of rt.records.values()) if (rec.alias !== true) out.push(rec)
    return out
  }

  #dedupeSessions() {
    // Match recount: one log generation per directory, then one copy per ID.
    // Old generations can have different or missing session IDs.
    const byDir = new Map()
    for (const [file, record] of this.records) {
      const match = LOG_NAME.exec(path.basename(file))
      const key = match ? path.dirname(file) : file
      const candidate = { file, version: match ? Number(match[1]) : record.version, mtimeMs: record.mtimeMs }
      const copy = { file, candidate, record }
      const previous = byDir.get(key)
      if (!previous || byCompleteness(copy, previous) < 0) byDir.set(key, copy)
    }
    const byId = new Map()
    for (const copy of byDir.values()) {
      const id = normalizeSessionId(copy.record.id)
      const key = id === '' ? 'file:' + copy.file : 'id:' + id
      const previous = byId.get(key)
      if (!previous || compareCopies(copy, previous) < 0) byId.set(key, copy)
    }
    const winners = new Set([...byId.values()].map(copy => copy.record))
    let moved = false
    for (const rec of this.records.values()) {
      const alias = !winners.has(rec)
      if ((rec.alias === true) === alias) continue
      if (alias) rec.alias = true
      else delete rec.alias
      moved = true
    }
    return moved
  }

  #dedupeExternalSessions(source) {
    const rt = this.external.get(source)
    if (!rt) return false
    const previousAliases = new Set()
    const byId = new Map()
    for (const [file, rec] of rt.records) {
      if (rec.alias) previousAliases.add(rec)
      const id = typeof rec.id === 'string' ? rec.id.trim() : ''
      if (id === '') continue
      let list = byId.get(id)
      if (list === undefined) byId.set(id, (list = []))
      list.push({ file, record: rec })
    }
    for (const list of byId.values()) {
      if (list.length > 1) list.sort(compareExternalCopies)
      delete list[0].record.alias
      for (const alias of list.slice(1)) alias.record.alias = true
    }
    // A moved Claude file gets a new path-based ID. Ignore its cached
    // predecessor immediately only when every billed response is already directly
    // owned in live logs' responseIds (never relying on skippedResponseIds until
    // #dedupeResponses has actually re-read the live file).
    if (source === 'claude') {
      const live = new Set()
      for (const [file, rec] of rt.records) {
        if (rec.missing || rec.alias || rt.ignored.has(file) || rt.failed.has(file)) continue
        for (const id of rec.responseIds) live.add(id)
      }
      for (const rec of rt.records.values()) {
        if (!rec.missing || rec.alias || !rec.eventCount || rec.responseIds.length !== rec.eventCount) continue
        if (rec.responseIds.every((id) => live.has(id))) rec.alias = true
      }
    }
    for (const rec of rt.records.values()) {
      if (previousAliases.has(rec) !== (rec.alias === true)) return true
    }
    return false
  }

  #emptyContribution(id) {
    return {
      id,
      days: new Map(),
      models: new Map(),
      turns: new Map(),
      session: null,
      cacheDays: new Map(),
      cachePromptDays: new Map(),
      cacheTurns: new Map(),
      cachePromptTurns: new Map(),
      cacheSession: 0,
      cachePromptSession: 0,
      unknownSession: 0,
      excludedReadsSession: 0,
      unknownDays: new Map(),
      excludedReadsDays: new Map(),
      unknownTurns: new Map(),
      excludedReadsTurns: new Map(),
      cacheCalls: 0,
    }
  }

  /** Apply a contribution's day/model/cache counters onto one aggregate bucket (`agg`). */
  #applyDayContribution(agg, c, sign) {
    const bump = (map, key, amount) => {
      if (amount === 0 || !Number.isFinite(amount)) return
      const next = (map.get(key) ?? 0) + sign * amount
      if (next > 0) map.set(key, next)
      else map.delete(key)
    }
    const totalsInto = (target, bucket) => {
      for (const key of Object.keys(target)) target[key] += sign * (bucket[key] ?? 0)
    }
    const bucketIsEmpty = (bucket) => Object.keys(bucket).every((key) => bucket[key] === 0)
    for (const [day, bucket] of c.days) {
      let target = agg.days.get(day)
      if (target === undefined) {
        if (sign < 0) continue
        agg.days.set(day, (target = emptyTotals()))
      }
      totalsInto(target, bucket)
      if (sign < 0 && bucketIsEmpty(target)) agg.days.delete(day)
    }
    for (const [day, byModel] of c.models) {
      let target = agg.modelsByDay.get(day)
      if (target === undefined) {
        if (sign < 0) continue
        agg.modelsByDay.set(day, (target = new Map()))
      }
      for (const [key, tokens] of byModel) bump(target, key, tokens)
      if (sign < 0 && target.size === 0) agg.modelsByDay.delete(day)
    }
    for (const [day, n] of c.cacheDays) bump(agg.cacheDays, day, n)
    for (const [day, n] of c.cachePromptDays) bump(agg.cachePromptDays, day, n)
    for (const [day, n] of c.excludedReadsDays) bump(agg.excludedReadsDays, day, n)
    for (const [day, n] of c.unknownDays) bump(agg.cacheUnknownDays, day, n)
    agg.allCacheUnknown += sign * c.unknownSession
    if (agg.allCacheUnknown < 0) agg.allCacheUnknown = 0
    agg.allCacheCalls += sign * c.cacheCalls
    if (agg.allCacheCalls < 0) agg.allCacheCalls = 0
  }

  /** Apply a DSH contribution to the top-level ("all"), DSH-specific, and session/turn maps. */
  #applyContribution(c, sign) {
    const bump = (map, key, amount) => {
      if (amount === 0 || !Number.isFinite(amount)) return
      const next = (map.get(key) ?? 0) + sign * amount
      if (next > 0) map.set(key, next)
      else map.delete(key)
    }
    const totalsInto = (target, bucket) => {
      for (const key of Object.keys(target)) target[key] += sign * (bucket[key] ?? 0)
    }

    this.#applyDayContribution(this, c, sign)
    const dshAgg = this.sourceAggs.get('dsh')
    if (dshAgg) this.#applyDayContribution(dshAgg, c, sign)

    const id = c.id
    if (id !== '') {
      if (c.session !== null) {
        let target = this.sessions.get(id)
        if (target === undefined) {
          if (sign > 0) this.sessions.set(id, (target = emptyTotals()))
        }
        if (target !== undefined) {
          totalsInto(target, c.session)
          const hasLiveCalls = (this.pending.get(id) ?? []).some((entry) => entry.void !== true)
          if (sign < 0 && Object.keys(target).every((key) => target[key] === 0)
            && !this.recById.has(id) && !hasLiveCalls) {
            this.sessions.delete(id)
          }
        }
      }
      if (c.turns.size > 0) {
        let turns = this.sessionTurns.get(id)
        if (turns === undefined) {
          if (sign > 0) this.sessionTurns.set(id, (turns = new Map()))
        }
        if (turns !== undefined) {
          for (const [turn, bucket] of c.turns) {
            let target = turns.get(turn)
            if (target === undefined) {
              if (sign < 0) continue
              turns.set(turn, (target = emptyTotals()))
            }
            totalsInto(target, bucket)
            if (sign < 0 && Object.keys(target).every((key) => target[key] === 0)) {
              const own = this.recById.get(id)?.turns?.[turn]
              if (own === undefined) turns.delete(turn)
            }
          }
          if (sign < 0 && turns.size === 0) this.sessionTurns.delete(id)
        }
      }
      bump(this.cacheSessions, id, c.cacheSession)
      bump(this.cachePromptSessions, id, c.cachePromptSession)
      bump(this.excludedReadsSessions, id, c.excludedReadsSession)
      bump(this.cacheUnknownSessions, id, c.unknownSession)
      this.#applyNestedCounters(this.cacheTurns, id, c.cacheTurns, sign, bump)
      this.#applyNestedCounters(this.cachePromptTurns, id, c.cachePromptTurns, sign, bump)
      this.#applyNestedCounters(this.excludedReadsTurns, id, c.excludedReadsTurns, sign, bump)
      this.#applyNestedCounters(this.cacheUnknownTurns, id, c.unknownTurns, sign, bump)
    }
  }

  #applyNestedCounters(outer, id, contribution, sign, bump) {
    if (contribution.size === 0) return
    let inner = outer.get(id)
    if (inner === undefined) {
      if (sign < 0) return
      outer.set(id, (inner = new Map()))
    }
    for (const [turn, n] of contribution) bump(inner, turn, n)
    if (sign < 0 && inner.size === 0) outer.delete(id)
  }

  #recordContribution(rec, id) {
    const c = this.#emptyContribution(id)
    for (const day in rec.days) {
      c.days.set(day, { ...rec.days[day] })
    }
    for (const day in rec.models) {
      const models = rec.models[day]
      const byModel = new Map()
      for (const model in models) {
        const tokens = models[model]
        if (Number.isFinite(tokens) && tokens !== 0) byModel.set(model, tokens)
      }
      if (byModel.size > 0) c.models.set(day, byModel)
    }
    if (id !== '') {
      c.session = { ...rec.totals }
      for (const turn in rec.turns ?? {}) {
        c.turns.set(Number(turn), { ...(rec.turns ?? {})[turn] })
      }
    }
    for (const [day, bucket] of c.days) {
      const count = rec.cacheDays?.[day] ?? 0
      const prompt = rec.cacheDays ? reportedInput(bucket, count, rec.cachePrompt?.[day]) : null
      if (prompt === null) {
        c.unknownDays.set(day, bucket.calls)
        c.unknownSession += bucket.calls
        c.excludedReadsDays.set(day, bucket.cached)
        c.excludedReadsSession += bucket.cached
        continue
      }
      if (count) c.cacheDays.set(day, count)
      if (prompt) c.cachePromptDays.set(day, prompt)
      c.cacheCalls += count
      c.cachePromptSession += prompt
    }
    if (id === '') return c
    c.cacheSession = c.cacheCalls
    for (const [turn, bucket] of c.turns) {
      const count = rec.cacheTurns?.[turn] ?? 0
      const prompt = rec.cacheTurns ? reportedInput(bucket, count, rec.cachePromptTurns?.[turn]) : null
      if (prompt === null) {
        c.unknownTurns.set(turn, bucket.calls)
        c.excludedReadsTurns.set(turn, bucket.cached)
        continue
      }
      if (count) c.cacheTurns.set(turn, count)
      if (prompt) c.cachePromptTurns.set(turn, prompt)
    }
    return c
  }

  #liveContribution(id, mutate = true) {
    const c = this.#emptyContribution(id)
    const rec = this.recById.get(id)
    const offset = rec !== undefined && Number.isInteger(rec.lastSeq) ? rec.lastSeq : -1
    const list = this.pending.get(id)
    const kept = []
    if (list !== undefined) {
      for (const entry of list) {
        if (!Number.isInteger(entry.seq) || entry.seq < 0) continue
        if (entry.seq <= offset) continue
        kept.push(entry)
        if (entry.void === true) continue
        const day = dayKey(entry.time)
        const bucket = c.days.get(day) ?? c.days.set(day, emptyTotals()).get(day)
        addTotals(bucket, entry.totals)
        if (c.session === null) c.session = emptyTotals()
        addTotals(c.session, entry.totals)
        if (entry.model !== '') {
          let byModel = c.models.get(day)
          if (byModel === undefined) c.models.set(day, (byModel = new Map()))
          const key = modelKey(entry.provider, entry.model)
          byModel.set(key, (byModel.get(key) ?? 0) + totalTokens(entry.totals))
        }
        if (Number.isInteger(entry.turn)) {
          const turnBucket = c.turns.get(entry.turn) ?? c.turns.set(entry.turn, emptyTotals()).get(entry.turn)
          addTotals(turnBucket, entry.totals)
        }
        if (entry.cacheCounters === true) {
          const prompt = promptTokens(entry.totals)
          c.cacheDays.set(day, (c.cacheDays.get(day) ?? 0) + 1)
          c.cachePromptDays.set(day, (c.cachePromptDays.get(day) ?? 0) + prompt)
          c.cacheCalls += 1
          if (id !== '') {
            c.cacheSession += 1
            c.cachePromptSession += prompt
            if (Number.isInteger(entry.turn)) {
              c.cacheTurns.set(entry.turn, (c.cacheTurns.get(entry.turn) ?? 0) + 1)
              if (prompt > 0) {
                c.cachePromptTurns.set(entry.turn, (c.cachePromptTurns.get(entry.turn) ?? 0) + prompt)
              }
            }
          }
        }
      }
    }
    if (mutate) {
      const older = this.superseded.get(id)?.filter(entry => entry.seq > offset)
      if (older?.length && kept.length) this.superseded.set(id, older)
      else this.superseded.delete(id)
      if (kept.length === 0) this.pending.delete(id)
      else this.pending.set(id, kept)
    }
    if (rec !== undefined && id !== '') this.#unbookContribution(c, rec, kept)
    return c
  }

  #unbookContribution(c, rec, kept) {
    const slot = rec.lastSlot
    if (!replacesLoggedSlot(kept, slot, rec.lastSeq)) return
    const time = usableTime(slot.time) ? slot.time : settlementTimeOf(slot, rec, this.now)
    const day = isDayKey(slot.day)
      ? slot.day
      : (rec.tzOffset !== NO_TZ ? dayKeyWithOffset(time, rec.tzOffset) : dayKey(time))
    let bucket = c.days.get(day)
    if (bucket === undefined) c.days.set(day, (bucket = emptyTotals()))
    for (const key of Object.keys(bucket)) bucket[key] -= slot.totals[key] ?? 0
    if (slot.model !== '') {
      const byModel = c.models.get(day) ?? c.models.set(day, new Map()).get(day)
      const key = modelKey(slot.provider, slot.model)
      byModel.set(key, (byModel.get(key) ?? 0) - totalTokens(slot.totals))
    }
    if (c.session === null) c.session = emptyTotals()
    for (const key of Object.keys(c.session)) c.session[key] -= slot.totals[key] ?? 0
    if (Number.isInteger(slot.turn) && slot.turn >= 0) {
      const turnBucket = c.turns.get(slot.turn) ?? c.turns.set(slot.turn, emptyTotals()).get(slot.turn)
      for (const key of Object.keys(turnBucket)) turnBucket[key] -= slot.totals[key] ?? 0
    }
    const dec = (map, key, amount) => map.set(key, (map.get(key) ?? 0) - amount)
    const dayBucket = rec.days?.[day]
    const dayExcluded = dayBucket !== undefined
      && (!rec.cacheDays || reportedInput(dayBucket, rec.cacheDays[day] ?? 0, rec.cachePrompt?.[day]) === null)
    if (dayExcluded) {
      dec(c.unknownDays, day, 1)
      c.unknownSession -= 1
      if (slot.totals.cached > 0) {
        dec(c.excludedReadsDays, day, slot.totals.cached)
        c.excludedReadsSession -= slot.totals.cached
      }
    } else if (slot.cacheCounters === true) {
      const prompt = promptTokens(slot.totals)
      dec(c.cacheDays, day, 1)
      dec(c.cachePromptDays, day, prompt)
      c.cacheCalls -= 1
      c.cacheSession -= 1
      c.cachePromptSession -= prompt
    }
    if (!Number.isInteger(slot.turn) || slot.turn < 0) return
    const turnBucket = rec.turns?.[slot.turn]
    const turnExcluded = turnBucket !== undefined
      && (!rec.cacheTurns || reportedInput(turnBucket, rec.cacheTurns[slot.turn] ?? 0, rec.cachePromptTurns?.[slot.turn]) === null)
    if (turnExcluded) {
      dec(c.unknownTurns, slot.turn, 1)
      if (slot.totals.cached > 0) dec(c.excludedReadsTurns, slot.turn, slot.totals.cached)
    } else if (slot.cacheCounters === true) {
      const prompt = promptTokens(slot.totals)
      dec(c.cacheTurns, slot.turn, 1)
      dec(c.cachePromptTurns, slot.turn, prompt)
    }
  }

  /** Full rebuild across DSH + enabled external sources. */
  #rebuild() {
    this.days.clear()
    this.sessions.clear()
    this.modelsByDay.clear()
    this.sessionTurns.clear()
    this.cacheDays.clear()
    this.cacheSessions.clear()
    this.cacheTurns.clear()
    this.cachePromptDays.clear()
    this.cachePromptSessions.clear()
    this.cachePromptTurns.clear()
    this.cacheUnknownDays.clear()
    this.excludedReadsDays.clear()
    this.cacheUnknownSessions.clear()
    this.excludedReadsSessions.clear()
    this.cacheUnknownTurns.clear()
    this.excludedReadsTurns.clear()
    this.allCalls = 0
    this.allCacheCalls = 0
    this.allCacheUnknown = 0
    this.recById.clear()
    this.contribLive.clear()
    for (const agg of this.sourceAggs.values()) clearAgg(agg)

    // 1. DSH historical records + live pending settlements
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id !== '') {
        this.recById.set(id, rec)
      }
      this.#applyContribution(this.#recordContribution(rec, id), 1)
    }
    for (const id of [...this.pending.keys()]) {
      const c = this.#liveContribution(id)
      this.contribLive.set(id, c)
      this.#applyContribution(c, 1)
    }

    // 2. Enabled external sources
    for (const source of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[source].enabled) continue
      const sourceAgg = this.sourceAggs.get(source)
      for (const rec of this.#ownedExternalRecords(source)) {
        const c = this.#recordContribution(rec, '')
        this.#applyDayContribution(sourceAgg, c, 1)
        this.#applyDayContribution(this, c, 1)
      }
      sourceAgg.allCalls = totalCalls(sourceAgg.days)
      sourceAgg.allCacheCalls = sumCacheCalls(sourceAgg.cacheDays)
    }

    const dshAgg = this.sourceAggs.get('dsh')
    if (dshAgg) {
      dshAgg.allCalls = totalCalls(dshAgg.days)
      dshAgg.allCacheCalls = sumCacheCalls(dshAgg.cacheDays)
    }
    this.allCalls = totalCalls(this.days)
    this.allCacheCalls = sumCacheCalls(this.cacheDays)
  }

  #refreshLive(id) {
    const old = this.contribLive.get(id)
    if (old !== undefined) this.#applyContribution(old, -1)
    const next = this.#liveContribution(id)
    this.contribLive.set(id, next)
    this.#applyContribution(next, 1)
    const dshAgg = this.sourceAggs.get('dsh')
    if (dshAgg) {
      dshAgg.allCalls = totalCalls(dshAgg.days)
      dshAgg.allCacheCalls = sumCacheCalls(dshAgg.cacheDays)
    }
    this.allCalls = totalCalls(this.days)
    this.allCacheCalls = sumCacheCalls(this.cacheDays)
  }

  /** Test hook: force the full rebuild so incremental results can be compared. */
  rebuildAggregates() {
    this.#rebuild()
  }

  #emit() {
    if (this.disposed) return
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // 一个订阅者出错不影响其他订阅者
      }
    }
  }

  // ── persistence ───────────────────────────────────────────────────────────

  #readCacheFile(file) {
    let link
    try {
      link = fs.lstatSync(file)
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return { raw: undefined }
    }
    if (!link.isFile()) return { raw: undefined }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)
    let fd
    try {
      fd = fs.openSync(file, flags)
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return { raw: undefined }
    }
    try {
      const st = fs.fstatSync(fd)
      // ino-ok: 这里只读 —— 只判「打开的还是 stat 看到的那一个」，最坏是读到同名新文件的内容，不写不删。
      if (!st.isFile() || st.size > this.maxCacheBytes || st.dev !== link.dev || st.ino !== link.ino) return { raw: undefined }
      if (st.nlink <= 1) {
        try { fs.fchmodSync(fd, 0o600) } catch { /* best effort */ }
      }
      const buffer = Buffer.alloc(st.size)
      let offset = 0
      while (offset < buffer.length) {
        const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      return { raw: buffer.subarray(0, offset).toString('utf8') }
    } finally {
      try { fs.closeSync(fd) } catch { /* closing is best effort */ }
    }
  }

  #readJsonWithBackup(primaryFile) {
    let damaged = false
    let denied = false
    for (const file of [primaryFile, `${primaryFile}.bak`]) {
      const result = this.#readCacheFile(file)
      if (result.unreadable === true) {
        denied = true
        continue
      }
      if (result.raw === undefined) {
        if (fs.existsSync(file)) damaged = true
        continue
      }
      try {
        return { data: JSON.parse(result.raw), damaged: damaged || file.endsWith('.bak'), denied: false }
      } catch {
        damaged = true
      }
    }
    return { data: undefined, damaged, denied }
  }

  #readExternalConfig() {
    try {
      if (!this.#cacheInsideHome()) return null
      const result = this.#readCacheFile(this.externalConfigFile)
      if (typeof result.raw !== 'string') return null
      const data = JSON.parse(result.raw)
      if (!isPlainObject(data) || data.v !== EXTERNAL_CONFIG_VERSION) return null
      const consent = data.consent === 'granted' || data.consent === 'declined' ? data.consent : null
      return { consent, sources: isPlainObject(data.sources) ? data.sources : {} }
    } catch {
      return null
    }
  }

  #writeExternalConfig() {
    try {
      if (this.cacheDenied || !this.#cacheInsideHome() || !this.#ensureCacheDir() || !this.#cacheInsideHome()) return false
      const payload = JSON.stringify({
        v: EXTERNAL_CONFIG_VERSION,
        consent: this.externalConsent,
        sources: Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) => {
          const { enabled, customDir } = this.externalSettings[id]
          return [id, { enabled, dir: customDir }]
        })),
      })
      const tmp = `${this.externalConfigFile}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`
      let created = false
      try {
        const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600)
        created = true
        try {
          fs.writeSync(fd, payload)
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        fs.renameSync(tmp, this.externalConfigFile)
      } catch (error) {
        if (created) try { fs.unlinkSync(tmp) } catch { /* ignore */ }
        throw error
      }
      return true
    } catch {
      return false
    }
  }

  #loadExternalCache(sources = EXTERNAL_SOURCE_IDS) {
    try {
      if (!this.#cacheInsideHome()) return
      const { data, damaged, denied } = this.#readJsonWithBackup(this.externalCacheFile)
      if (denied) {
        this.externalCacheDenied = true
        return
      }
      this.externalCacheDenied = false
      if (!isPlainObject(data)) {
        if (damaged) {
          for (const id of sources) {
            const rt = this.external.get(id)
            if (rt) rt.cacheDamaged = true
          }
        }
        return
      }
      if (Number.isInteger(data.v) && data.v > EXTERNAL_INDEX_VERSION) {
        this.externalCacheNewer = true
        return
      }
      if (data.v !== EXTERNAL_INDEX_VERSION) return
      for (const source of sources) {
        const rt = this.external.get(source)
        if (!rt) continue
        rt.cacheDamaged = damaged
        rt.cacheDropped = 0
        const bucket = data[source]
        if (!isPlainObject(bucket) || !isPlainObject(bucket.files)) continue
        for (const [file, raw] of Object.entries(bucket.files)) {
          if (rt.records.has(file) || !isUnder(file, [rt.dir])) continue
          const restored = restoreExternalRecord(source, raw)
          if (restored === undefined) {
            rt.cacheDropped += 1
            continue
          }
          rt.records.set(file, restored)
          rt.ownership.set(file, ownershipStamp(raw))
        }
        rt.needsDedupe = true
        if (this.#dedupeExternalSessions(source)) this.externalDirty = true
      }
    } catch {
      // Corrupt external cache: rescan on refresh().
    }
  }

  #load() {
    try {
      if (!this.#cacheInsideHome()) {
        this.cacheDamaged = true
        return
      }
      const { data, damaged, denied } = this.#readJsonWithBackup(this.file)
      this.cacheDamaged = damaged
      this.cacheDenied = denied
      this.cacheDropped = 0
      try {
        const fd = fs.openSync(this.dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
        try { if (fs.fstatSync(fd).isDirectory()) fs.fchmodSync(fd, 0o700) } finally { fs.closeSync(fd) }
      } catch { /* best effort */ }
      if (!isPlainObject(data)) return
      if (Number.isInteger(data.v) && data.v > INDEX_VERSION) {
        this.cacheNewer = true
        return
      }
      if (![INDEX_VERSION, 10, 9, 8, 7, 6].includes(data?.v)) return
      if (!isPlainObject(data.files)) return
      for (const [file, rec] of Object.entries(data.files)) {
        const restored = restoreRecord(rec)
        if (restored === undefined) {
          this.cacheDropped += 1
          continue
        }
        restored.tzOffset = data.v >= 10 && Number.isFinite(rec.tzOffset) ? rec.tzOffset : NO_TZ
        if (rec.coverageStamp === coverageStamp(restored)) restored.coverageStamp = rec.coverageStamp
        this.records.set(file, restored)
      }
      const retries = mergeRetryMarks(data)
      if (data.v >= 7 && isPlainObject(data.pending)) {
        const restored = mergePending({}, data, new Map(), retries)
        for (const [id, list] of Object.entries(restored.pending)) this.pending.set(id, list)
        for (const [id, list] of Object.entries(restored.superseded)) this.superseded.set(id, list)
      }
      this.retryMarks = retries.all
      for (const [id, keys] of Object.entries(retries.closed)) this.closedSlots.set(id, new Set(keys))
      this.loaded = true
      this.#dedupeSessions()
      this.#rebuild()
    } catch {
      // 没有缓存或缓存坏了：当作第一次运行，等 refresh() 扫盘。
    }
  }

  #cacheInsideHome() {
    if (isPseudoFsPath(this.home) || isPseudoFsPath(this.dir)) return false
    let homeReal
    try {
      homeReal = fs.realpathSync(this.home)
    } catch {
      return false
    }
    const inside = (real) => real === homeReal || real.startsWith(homeReal + path.sep)
    let probe = path.resolve(this.dir)
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        return inside(fs.realpathSync(probe))
      } catch {
        const parent = path.dirname(probe)
        if (parent === probe) return false
        probe = parent
      }
    }
    return false
  }

  #scheduleSave() {
    if (this.disposed) return
    if (this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      this.#save()
    }, this.saveDebounceMs)
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref()
  }

  #ensureCacheDir() {
    if (isPseudoFsPath(this.dir) || isPseudoFsPath(this.home)) return false
    const targets = [path.join(this.home, 'cache'), this.dir]
    const isRealDir = (target) => {
      try {
        return fs.lstatSync(target).isDirectory()
      } catch {
        return false
      }
    }
    for (const target of targets) {
      let st
      try {
        st = fs.statSync(target)
      } catch {
        st = undefined
      }
      if (st !== undefined) {
        if (!st.isDirectory()) return false
        if (!this.#cacheInsideHome()) return false
        continue
      }
      try {
        fs.mkdirSync(target, { mode: 0o700 })
      } catch (error) {
        if (error?.code !== 'EEXIST') return false
      }
      if (!isRealDir(target)) return false
      if (!this.#cacheInsideHome()) return false
    }
    return true
  }

  #save() {
    try {
      if (this.cacheDenied) return
      if (!this.#cacheInsideHome()) return
      if (!this.#ensureCacheDir()) return
      if (!this.#cacheInsideHome()) return
      if (this.savePromise !== undefined) {
        this.#scheduleSave()
        return
      }
      this.savePromise = this.#saveAsync().catch(() => {}).finally(() => {
        this.savePromise = undefined
      })
    } catch {
      // 缓存写不进去不影响读数
    }
  }

  async #saveAsync() {
    let ok = true
    if (!this.cacheNewer) {
      ok = await this.#saveFileAsync(this.file, (lock) => this.#writeCache(lock))
    }
    if (this.externalDirty && this.hasEnabledExternalSources() && !this.externalCacheNewer && !this.disposed) {
      const extOk = await this.#saveFileAsync(this.externalCacheFile, (lock) => this.#writeExternalCache(lock))
      if (extOk) this.externalDirty = false
      ok = ok && extOk
    }
    return ok
  }

  async #saveFileAsync(targetFile, writer) {
    const deadline = Date.now() + SAVE_LOCK_WAIT_MS
    for (;;) {
      if (this.disposed) return false
      const lock = this.#acquireLock(targetFile)
      if (lock.ok) {
        try {
          return writer(lock)
        } finally {
          this.#releaseLock(lock)
        }
      }
      if (lock.ok !== true && lock.reason === 'blocked') {
        this.cacheLocked = true
        return false
      }
      if (Date.now() >= deadline) {
        this.#scheduleSave()
        return false
      }
      await new Promise((resolve) => { setTimeout(resolve, SAVE_LOCK_RETRY_MS).unref?.() })
    }
  }

  #saveSync() {
    return this.#saveFileSync(this.file, (lock) => this.#writeCache(lock))
  }

  #saveExternalSync() {
    const ok = this.#saveFileSync(this.externalCacheFile, (lock) => this.#writeExternalCache(lock))
    if (ok) this.externalDirty = false
    return ok
  }

  #saveFileSync(targetFile, writer) {
    const deadline = Date.now() + SAVE_LOCK_DISPOSE_WAIT_MS
    for (;;) {
      const lock = this.#acquireLock(targetFile)
      if (lock.ok) {
        try {
          return writer(lock)
        } finally {
          this.#releaseLock(lock)
        }
      }
      if (lock.ok !== true && lock.reason === 'blocked') {
        this.cacheLocked = true
        return false
      }
      if (Date.now() >= deadline) return false
      sleepSync(SAVE_LOCK_RETRY_MS)
    }
  }

  #acquireLock(targetFile = this.file) {
    const file = `${targetFile}.lock`
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let fd
      try {
        fd = fs.openSync(file, flags, 0o600)
      } catch (error) {
        if (error?.code !== 'EEXIST') return { ok: false, reason: 'blocked' }
        const seen = this.#lockState(file, uid)
        if (seen.state === 'foreign') return { ok: false, reason: 'blocked' }
        if (seen.state !== 'stale') return { ok: false, reason: 'busy' }
        try {
          const again = fs.lstatSync(file, { bigint: true })
          if (lockIdOf(again) !== seen.id) return { ok: false, reason: 'busy' }
          fs.unlinkSync(file)
        } catch {
          return { ok: false, reason: 'busy' }
        }
        continue
      }
      let id
      try {
        id = lockIdOf(fs.fstatSync(fd, { bigint: true }))
        fs.writeSync(fd, `${process.pid} ${PROCESS_START_TICK}\n`)
      } catch {
        // The lock still exists even if the note could not be written.
      } finally {
        try { fs.closeSync(fd) } catch { /* ignore */ }
      }
      return { ok: true, file, id }
    }
    return { ok: false, reason: 'busy' }
  }

  #lockState(file, uid) {
    let st
    try {
      st = fs.lstatSync(file, { bigint: true })
    } catch (error) {
      return { state: error?.code === 'ENOENT' ? 'missing' : 'foreign' }
    }
    if (!st.isFile() || (uid !== undefined && Number(st.uid) !== uid)) return { state: 'foreign' }
    const age = Date.now() - Number(st.mtimeMs)
    const owner = readLockOwner(file)
    if (owner !== undefined) {
      if (owner.pid !== process.pid) {
        if (!processAlive(owner.pid)) return { state: 'stale', id: lockIdOf(st) }
        if (owner.tick > 0) {
          const live = procStartTick(owner.pid)
          if (live !== undefined && live !== owner.tick) return { state: 'stale', id: lockIdOf(st) }
        }
      }
      if (age > SAVE_LOCK_ANCIENT_MS) return { state: 'stale', id: lockIdOf(st) }
      return { state: 'busy', id: lockIdOf(st) }
    }
    if (age > SAVE_LOCK_STALE_MS) return { state: 'stale', id: lockIdOf(st) }
    return { state: 'busy', id: lockIdOf(st) }
  }

  #releaseLock(lock) {
    try {
      const st = fs.lstatSync(lock.file, { bigint: true })
      if (lockIdOf(st) !== lock.id) return false
      fs.unlinkSync(lock.file)
      return true
    } catch {
      return false
    }
  }

  #touchLock(lock) {
    const now = new Date()
    try { fs.utimesSync(lock.file, now, now) } catch { /* ignore */ }
  }

  #atomicReplace(targetFile, currentRaw, body, lock) {
    const tmp = `${targetFile}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`
    let created = false
    try {
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600)
      created = true
      try {
        fs.writeSync(fd, body)
        this.#touchLock(lock)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      try {
        if (typeof currentRaw === 'string') {
          JSON.parse(currentRaw)
          fs.renameSync(targetFile, `${targetFile}.bak`)
        }
      } catch {
        // unreadable/corrupt main file: leave existing .bak alone
      }
      this.#touchLock(lock)
      fs.renameSync(tmp, targetFile)
    } catch (error) {
      if (created) try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      throw error
    }
  }

  #writeCache(lock) {
    const current = this.#readCacheFile(this.file)
    if (current.unreadable === true) {
      this.cacheDenied = true
      return false
    }
    let disk
    if (typeof current.raw === 'string') {
      try { disk = JSON.parse(current.raw) } catch { disk = undefined }
    }
    if (isPlainObject(disk) && Number.isInteger(disk.v) && disk.v > INDEX_VERSION) {
      this.cacheNewer = true
      return false
    }
    if (!isPlainObject(disk)) {
      const bak = this.#readCacheFile(`${this.file}.bak`)
      if (typeof bak.raw === 'string') {
        try {
          const older = JSON.parse(bak.raw)
          if (isPlainObject(older) && Number.isInteger(older.v) && older.v > INDEX_VERSION) {
            this.cacheNewer = true
            return false
          }
        } catch { /* ignore */ }
      }
    }
    const files = Object.create(null)
    for (const [file, rec] of this.records) if (rec.alias !== true) files[file] = rec
    const pending = Object.create(null)
    for (const id of this.pending.keys()) pending[id] = this.#unflushed(id)
    this.#touchLock(lock)
    const mergedFiles = mergeRecords(files, disk)
    const settledSeq = new Map()
    for (const raw of Object.values(mergedFiles)) {
      if (!isPlainObject(raw)) continue
      const id = normalizeSessionId(typeof raw.id === 'string' ? raw.id : '')
      if (id === '') continue
      const seq = Number.isInteger(raw.lastSeq) ? raw.lastSeq : -1
      if (seq > (settledSeq.get(id) ?? -1)) settledSeq.set(id, seq)
    }
    const retries = mergeRetryMarks(disk, this.retryMarks, settledSeq)
    const { pending: mergedPending, superseded } = mergePending(pending, disk, settledSeq, retries)
    const body = JSON.stringify({
      v: INDEX_VERSION,
      files: mergedFiles,
      pending: mergedPending,
      superseded,
      slots: slotsForPending(mergedPending, retries),
      closedSlots: retries.closed,
      retryMarks: retries.marks,
      retryHistory: retries.history,
    })
    this.#atomicReplace(this.file, current.raw, body, lock)
    this.cacheDamaged = false
    this.cacheLocked = false
    this.cacheDropped = 0
    return true
  }

  #writeExternalCache(lock) {
    const current = this.#readCacheFile(this.externalCacheFile)
    this.externalCacheDenied = current.unreadable === true
    if (this.externalCacheDenied) {
      return false
    }
    let disk
    if (typeof current.raw === 'string') {
      try { disk = JSON.parse(current.raw) } catch { disk = undefined }
    }
    if (isPlainObject(disk) && Number.isInteger(disk.v) && disk.v > EXTERNAL_INDEX_VERSION) {
      this.externalCacheNewer = true
      return false
    }
    if (!isPlainObject(disk)) {
      const bak = this.#readCacheFile(`${this.externalCacheFile}.bak`)
      if (typeof bak.raw === 'string') {
        try {
          const older = JSON.parse(bak.raw)
          if (isPlainObject(older) && Number.isInteger(older.v) && older.v > EXTERNAL_INDEX_VERSION) {
            this.externalCacheNewer = true
            return false
          }
        } catch { /* ignore */ }
      }
    }
    const payload = { v: EXTERNAL_INDEX_VERSION }
    for (const source of EXTERNAL_SOURCE_IDS) {
      const rt = this.external.get(source)
      const mine = Object.create(null)
      if (rt) {
        for (const [file, rec] of rt.records) if (rec.alias !== true) mine[file] = rec
      }
      const diskFiles = isPlainObject(disk?.[source]) ? disk[source].files : undefined
      const files = mergeExternalRecords(source, mine, diskFiles, rt.ownership)
      if (rt) {
        // Do not resurrect superseded missing duplicates during a concurrent cache merge.
        // Keep any newer version written by another instance.
        for (const [file, rec] of rt.records) {
          if (!rec.alias || !rec.missing) continue
          const old = files[file]
          if (old && sameExternalStamp(source, old, rec)
            && rt.ownership.get(file) === ownershipStamp(old)) delete files[file]
        }
      }
      if (source !== 'codex' && diskFiles) reconcileAddedFiles(source, files, mine, diskFiles)
      payload[source] = { files }
    }
    this.#atomicReplace(this.externalCacheFile, current.raw, JSON.stringify(payload), lock)
    this.cacheLocked = false
    for (const source of EXTERNAL_SOURCE_IDS) {
      const rt = this.external.get(source)
      if (rt) {
        rt.cacheDamaged = false
        rt.cacheDropped = 0
        for (const [file, rec] of rt.records) {
          if (payload[source].files[file] === rec) rt.ownership.set(file, ownershipStamp(rec))
          if (rec.alias && rec.missing && !payload[source].files[file]) {
            rt.records.delete(file)
            rt.ownership.delete(file)
          }
        }
      }
    }
    return true
  }
}
