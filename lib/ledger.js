// DSH live + durable records use index.json. Opt-in clients have a separate
// external-config.json and external-index.json under the same cache directory.
import fs from 'node:fs'
import { setImmediate as yieldToHost } from 'node:timers/promises'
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
  sanitizeBucket,
  SOURCE_IDS,
  splitModelKey,
  sumDays,
  totalTokens,
  usableTime,
} from './tally.js'
import { isPseudoFsPath, processAlive, resolveHome } from './exec.js'
import {
  compareExternalCopies,
  dayKeyWithOffset,
  discoverJsonlFiles,
  foldExternalEvents,
  foldNormalizedEvents,
  fileIdOf,
  preferUsageSnapshot,
  currentTimeZone,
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
  settledThrough,
  slotKey,
} from './sources/dsh.js'
import {
  CLAUDE_PARSER_VERSION, checkClaudeInputs, claudeFragments, mergeClaudeSnapshots, missingClaudeInput,
  claudeNeedsRelink, claudeResolver, indexClaudeKeys, parseClaudeLog, relinkClaude,
  resolveClaudeDir, restoreClaudeFragments,
} from './sources/claude.js'
import { CODEX_MAX_LOG_BYTES, CODEX_PARSER_VERSION, parseCodexLog, resolveCodexDir } from './sources/codex.js'
import { ANTIGRAVITY_PARSER_VERSION, discoverAntigravityDbs, hasBuiltinSqlite, parseAntigravityDb, pendingDatabaseRead, resolveAntigravityDir } from './sources/antigravity.js'

import { externalCacheBody, readingChecksum, readSavedEvents, saveReadings } from './sources/readings.js'

export { normalizeSessionId }

// v11 gives every retry slot a monotonic opened/consumed position. Older writers
// see the newer version and leave it alone instead of resurrecting stale markers.
const INDEX_VERSION = 11
const EXTERNAL_INDEX_VERSION = 1
const EXTERNAL_CONFIG_VERSION = 1
// A syntactically valid but incomplete index must not displace a usable backup.
// Future versions are always kept read-only, regardless of their shape.
function validIndex(data, external) {
  if (!isPlainObject(data) || !Number.isInteger(data.v)) return false
  if (external) {
    return data.v > EXTERNAL_INDEX_VERSION || (data.v === EXTERNAL_INDEX_VERSION
      && EXTERNAL_SOURCE_IDS.some(id => isPlainObject(data[id]?.files)))
  }
  return data.v > INDEX_VERSION || (data.v >= 6 && isPlainObject(data.files))
}

// Per-log checksums let a damaged count be recovered without rolling the
// entire cache back. File timestamps and other replaceable metadata stay out.
const recordChecksum = rec => createHash('sha256').update(JSON.stringify([
  rec.id, rec.fileKey, rec.days, rec.models, rec.turns, rec.totals, rec.cacheDays, rec.cacheTurns,
  rec.cachePrompt, rec.cachePromptTurns, rec.lastSlot, rec.lastSeq, rec.inheritedCut,
  rec.eventCount, rec.rawEventCount, rec.rawTokens, rec.responseIds, rec.skippedResponseIds,
  ...(rec.excludedReads ? [rec.excludedReads] : []),
  ...(rec.excludedReadsTurns ? [rec.excludedReadsTurns] : []),
  ...(rec.claudeKeys ? [rec.claudeKeys] : []),
  ...(rec.fragments || rec.fragmentBase || rec.joined ? [rec.fragments, rec.fragmentBase, rec.joined] : []),
])).digest('base64url')

function stampRecords(files) {
  for (const rec of Object.values(files)) {
    rec.checksum = recordChecksum(rec)
    if (rec.responseReadings) rec.readingChecksum = readingChecksum(rec)
    else delete rec.readingChecksum
  }
  return files
}

function usableRecord(rec, source) {
  if (!isPlainObject(rec) || !isPlainObject(rec.days)) return false
  if (rec.checksum !== undefined) {
    if (rec.checksum !== recordChecksum(rec)) return false
    if (adapters[source] && rec.responseReadings && rec.readingChecksum !== readingChecksum(rec)) {
      delete rec.responseReadings
      delete rec.readingChecksum
      if (rec.parserVersion === adapters[source].version) rec.parserVersion--
    }
    return true
  }
  // Old indexes have no checksum. Sanitize metadata before save-time merges.
  if (source === 'dsh') return restoreRecord(rec) !== undefined
  const clean = restoreExternalRecord(source, rec)
  if (!clean) return false
  Object.assign(rec, clean)
  return true
}

const SAVE_DEBOUNCE_MS = 4000
const SAVE_LOCK_WAIT_MS = 1500
const SAVE_LOCK_RETRY_MS = 25
const SAVE_LOCK_DISPOSE_WAIT_MS = 250
const SAVE_LOCK_STALE_MS = 60_000
const SAVE_LOCK_ANCIENT_MS = 30 * 60_000

// A privileged process can read another user’s cache. Keep ownership explicit.
const foreignOwner = stat => {
  const uid = process.geteuid?.() ?? process.getuid?.()
  return uid !== undefined && Number(stat.uid) !== uid
}
const lockIdOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeNs}`

const cacheStamp = st => st && [lockIdOf(st), st.ctimeNs, st.mtimeNs, st.size, st.uid].join(':')

// Hard linking, renaming or removing a prior backup can each change ctime.
function sameIndexFile(before, after) {
  return after?.isFile() && lockIdOf(before) === lockIdOf(after) && before.mtimeNs === after.mtimeNs
    && before.size === after.size && before.uid === after.uid && before.mode === after.mode
}

// Create exclusively. A failed open must never clean up somebody else's file.
function writePrivateFile(file, body) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
  const fd = fs.openSync(file, flags, 0o600)
  try {
    try {
      fs.writeFileSync(fd, body)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch (error) {
    try { fs.unlinkSync(file) } catch { /* best effort */ }
    throw error
  }
}

function syncParent(file) {
  let fd
  try {
    fd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
    fs.fsyncSync(fd)
  } catch { /* Some hosts cannot fsync directories. */ }
  finally { if (fd !== undefined) try { fs.closeSync(fd) } catch { /* best effort */ } }
}

const CONFIG_LIMIT = 64 * 1024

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

const TRANSIENT_READ_ERRORS = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EMFILE', 'ENFILE', 'ESTALE', 'ETIMEDOUT'])

function failedRead(error, stamp) {
  if (pendingDatabaseRead(error)) return {}
  if (TRANSIENT_READ_ERRORS.has(error?.code ?? error?.cause?.code)) {
    return { ...stamp, retryAt: performance.now() + 5_000 }
  }
  return stamp
}

const failureMatches = (entry, { size, mtimeMs, ctimeMs }) => entry !== undefined
  && entry.size === size && entry.mtimeMs === mtimeMs && entry.ctimeMs === ctimeMs
  && (entry.retryAt === undefined || entry.retryAt > performance.now())

const scanStatus = state => JSON.stringify([state.rootMissing, state.rootError, state.scanErrors,
  state.emptyLogs, state.oversizedLogs, state.unavailable, state.errorCode, state.cacheOverlap])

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
// The v3 fold also closes finished attempts. Invalidate pre-v3 counts once,
// retaining older records until the source log can actually be reread.
const coverageStamp = rec => 'read-v3:' + createHash('sha256')
  .update(JSON.stringify([rec.cacheDays, rec.cachePrompt, rec.cacheTurns, rec.cachePromptTurns, rec.excludedReads, rec.excludedReadsTurns]))
  .digest('base64url')

function preferDshRecord(file, rec, raw, zone) {
  const sameId = normalizeSessionId(raw.id) === normalizeSessionId(rec.id)
  const progress = settledThrough(rec) - settledThrough(raw)
  if (sameId && progress) return progress > 0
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
  if (rec.coverageStamp && rec.tzName !== raw.tzName && rec.tzName === zone) return true
  if (rec.coverageStamp && rec.coverageStamp !== raw.coverageStamp) {
    return raw.coverageStamp !== coverageStamp(raw)
  }
  return !raw.coverageStamp || !!rec.coverageStamp
}

const mergeRecords = (mine, disk) => {
  const zone = currentTimeZone()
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
    if (preferDshRecord(file, rec, raw, zone)) out[file] = rec
  }
  return out
}

// Response ownership can change without a file stamp changing (another file
// was added or removed). Compare with the ownership we actually read or saved.
const ownershipStamp = (rec) => createHash('sha256').update(JSON.stringify([
  rec.missing === true, rec.responseIds ?? [], rec.skippedResponseIds ?? [], rec.fragments, rec.fragmentBase, rec.joined, rec.claudeKeys,
])).digest('hex')

const savedRevision = rec => [
  rec.size, rec.mtimeMs, rec.ctimeMs, rec.walSize, rec.walMtimeMs, rec.parserVersion, rec.fileKey, ownershipStamp(rec),
].join(':')

// Only reuse a complete response assignment. A splice from another writer,
// a changed root or a recovered file must go through discovery and dedup again.
function assignmentStamp(source, dir, files) {
  const hash = createHash('sha256').update(JSON.stringify([source, dir, adapters[source].version]))
  for (const [file, rec] of Object.entries(files)) {
    if (!isUnder(file, [dir])) continue
    hash.update(JSON.stringify([file, rec?.checksum, rec?.missing, rec?.partial, rec?.parserVersion,
      rec?.size, rec?.mtimeMs, rec?.ctimeMs, rec?.walSize, rec?.walMtimeMs]))
  }
  return hash.digest('base64url')
}

const compatibleIdentity = (a, b) => !a?.fileKey || !b?.fileKey || a.fileKey === b.fileKey
const sameExternalStamp = (source, a, b) => compatibleIdentity(a, b) && a?.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
  && (source !== 'antigravity' || (a.walSize === b.walSize && a.walMtimeMs === b.walMtimeMs))

const externalSize = (source, file) => file.size + (source === 'antigravity' ? Math.max(0, file.walSize ?? 0) : 0)

// Restores can move mtime backwards. Resolve conflicting clocks against the
// current file, including the SQLite WAL, without re-reading the log contents.
function currentExternalStamp(source, file) {
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile()) return
    if (source !== 'antigravity') return { ...st, fileKey: fileIdOf(st) }
    const wal = fs.lstatSync(file + '-wal', { throwIfNoEntry: false })
    return { fileKey: fileIdOf(st), size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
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
      if (version === 0 && rec.missing && raw.missing && (rec.responseReadings || raw.responseReadings)
        && JSON.stringify(rec.responseIds) === JSON.stringify(raw.responseIds)) {
        const change = totalTokens(rec.totals) - totalTokens(raw.totals)
        if (change > 0 || (!change && rec.joined && !raw.joined)) out[file] = rec
        if (change || rec.joined !== raw.joined) continue
      }
      if (version === 0) {
        if (ownership.get(file) !== savedRevision(raw) && ownershipStamp(rec) !== ownershipStamp(raw)) continue
      }
    } else if ((raw.eventCount ?? 0) > (rec.eventCount ?? 0)) continue
    out[file] = rec
  }
  return out
}

// On equal totals, check which assignment still describes the source files.
// Limit this synchronous check to the owners that differ between the two.
function betterLocations(source, entries, next, prior) {
  let difference = 0
  for (const [file] of entries) {
    const a = next[file], b = prior[file]
    if (a === b || (a && b && !!a.missing === !!b.missing && a.eventCount === b.eventCount)) continue
    const current = currentExternalStamp(source, file)
    const matches = rec => rec && (rec.missing ? !current : current && sameExternalStamp(source, rec, current))
    if (matches(a)) difference += a.eventCount
    if (matches(b)) difference -= b.eventCount
  }
  return difference > 0
}

// A merge by file time can splice two different response assignments. If
// both writers touched the same response, use one complete assignment and
// keep any disjoint files from the other. Never prorate aggregate token counts.
function reconcileExternalOwners(source, files, mine, disk, dir, unsaved) {
  const entries = Object.entries(files).filter(([file]) => isUnder(file, [dir]))
  if (entries.every(([file, rec]) => mine[file] === rec)) return files
  const needed = new Set()
  const duplicated = new Set()
  for (const [, rec] of entries) {
    for (const id of rec.responseIds ?? []) {
      if (needed.has(id)) duplicated.add(id)
      needed.add(id)
    }
  }
  const billed = needed.size
  for (const [, rec] of entries) for (const id of rec.skippedResponseIds ?? []) needed.add(id)
  if (!duplicated.size && billed === needed.size) return files

  if (source === 'antigravity' && duplicated.size && billed === needed.size) {
    const resolved = reconcileDatabases(entries, files, duplicated)
    if (resolved) return resolved
  }

  let best
  let mostTokens = -1, mostReports = 0
  for (const snapshot of [disk, mine]) {
    const assigned = new Set()
    const next = Object.assign(Object.create(null), files)
    const others = []
    let complete = true
    for (const [file, rec] of entries) {
      const choice = snapshot[file]
      if (!choice || !sameExternalStamp(source, rec, choice) || rec.parserVersion !== choice.parserVersion) {
        others.push([file, rec])
        continue
      }
      next[file] = choice
      for (const id of choice.responseIds ?? []) {
        if (assigned.has(id)) complete = false
        assigned.add(id)
      }
    }
    if (!complete) continue
    for (const [file, rec] of others) {
      const ids = rec.responseIds ?? []
      const overlaps = ids.filter(id => assigned.has(id)).length
      if (overlaps === 0) {
        for (const id of ids) assigned.add(id)
      } else if (overlaps === rec.eventCount) {
        delete next[file]
      } else {
        const events = unsaved.get(ids) ?? validatedReadings(rec)
        if (!events) {
          complete = false
          break
        }
        const record = assignResponses(rec, assigned)
        const remaining = events.filter(event => !assigned.has(responseIdOf(source, event)))
        foldNormalizedEvents(record, remaining, rec.mtimeMs)
        saveReadings(record, remaining)
        next[file] = record
        for (const id of record.responseIds) assigned.add(id)
      }
    }
    if (!complete || assigned.size !== needed.size || ![...needed].every(id => assigned.has(id))) continue
    // The copies may have been read by different hosts. Prefer the fuller
    // response snapshots even when the earlier host saved its index first.
    let tokens = 0, reports = 0
    for (const [file] of entries) {
      const rec = next[file]
      if (!rec) continue
      tokens += totalTokens(rec.totals)
      for (const count of Object.values(rec.cacheDays ?? {})) reports += count
    }
    if (tokens < mostTokens || (tokens === mostTokens && reports < mostReports)) continue
    if (tokens === mostTokens && reports === mostReports && !betterLocations(source, entries, next, best)) continue
    mostTokens = tokens
    mostReports = reports
    best = next
  }
  if (source === 'claude' && best && duplicated.size) joinConcurrentClaude(entries, best, duplicated)
  return best ?? files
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
const replacesSlot = (entry, slot) => slot?.step !== undefined && !slot.closesSlot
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
        const chosen = old?.independent && !entry.independent ? old : entry
        // An older writer may have seen the same attempt without the finish flag.
        bySeq.set(entry.seq, (old?.closesSlot || entry.closesSlot) && !chosen.closesSlot
          ? { ...chosen, closesSlot: true } : chosen)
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
function reportedInput(bucket, count, prompt, excluded = 0) {
  if (!Number.isSafeInteger(count) || count < 0 || count > bucket.calls) return null
  if (!Number.isSafeInteger(excluded) || excluded < 0 || excluded > bucket.cached) return null
  const total = promptTokens(bucket) - excluded
  if (count === bucket.calls) return excluded ? null : total
  const reads = bucket.cached - excluded
  if (count === 0) return reads === 0 ? 0 : null
  if (!Number.isSafeInteger(prompt) || prompt < reads || prompt > total) return null
  return prompt
}

// Older indexes grouped the same calls by day and by turn. A single
// missing denominator is determined by the other complete partition.
function recoverGroupedInput(rec) {
  if (rec.partial || !rec.cacheDays || !rec.cacheTurns
    || (rec.cachePrompt === null) === (rec.cachePromptTurns === null)
    || Object.keys(rec.excludedReads).length || Object.keys(rec.excludedReadsTurns).length) return
  const summarize = (buckets, counts, prompts) => {
    const totals = emptyTotals()
    const values = {}
    let reported = 0, input = 0, missing
    for (const [key, bucket] of Object.entries(buckets)) {
      const count = counts[key] ?? 0
      const value = reportedInput(bucket, count, prompts?.[key])
      if (value === null) {
        if (prompts || !count || count >= bucket.calls || missing !== undefined) return
        missing = key
      } else if (count) {
        values[key] = value
        input += value
      }
      reported += count
      addTotals(totals, bucket)
    }
    return { totals, reported, input, values, missing }
  }
  const days = summarize(rec.days, rec.cacheDays, rec.cachePrompt)
  const turns = summarize(rec.turns, rec.cacheTurns, rec.cachePromptTurns)
  if (!days || !turns || days.reported !== turns.reported
    || Object.keys(days.totals).some(k => days.totals[k] !== turns.totals[k])) return
  const daily = rec.cachePrompt === null
  const part = daily ? days : turns
  const key = part.missing
  if (key === undefined) return
  const input = (daily ? turns : days).input - part.input
  const bucket = (daily ? rec.days : rec.turns)[key]
  if (reportedInput(bucket, (daily ? rec.cacheDays : rec.cacheTurns)[key], input) === null) return
  rec[daily ? 'cachePrompt' : 'cachePromptTurns'] = { ...part.values, [key]: input }
}

// Classify an older log as retained history only when its day, model and
// turn breakdowns fit inside the cached snapshot. A rewrite can also regress
// the sequence number, so position alone cannot explain a difference.
function containsShorterLog(saved, log) {
  if (!saved || saved.partial || log.partial || settledThrough(saved) <= settledThrough(log)
    || saved.totals.calls <= log.totals.calls || totalTokens(saved.totals) <= totalTokens(log.totals)) return false
  for (const field of ['days', 'turns', 'models']) {
    for (const [key, current] of Object.entries(log[field])) {
      const prior = saved[field][key]
      for (const [name, amount] of Object.entries(current)) {
        if (amount > (prior?.[name] ?? 0)) return false
        if (field !== 'models' && prior?.calls === current.calls && prior[name] !== amount) return false
      }
    }
  }
  return true
}

// In old mixed buckets we can recover the reported input from an unchanged
// prefix plus one missing call if that call demonstrably read from cache.
function recoverReportedInputs(saved, log) {
  if (!containsShorterLog(saved, log)) return false
  let changed = false
  for (const [group, counts, prompts, excluded] of [
    ['days', 'cacheDays', 'cachePrompt', 'excludedReads'], ['turns', 'cacheTurns', 'cachePromptTurns', 'excludedReadsTurns'],
  ]) {
    for (const [key, prefix] of Object.entries(log[group])) {
      const bucket = saved[group][key]
      const count = saved[counts]?.[key]
      if (saved[excluded]?.[key] || log[excluded]?.[key]) continue
      if (!bucket || !count || reportedInput(bucket, count, saved[prompts]?.[key]) !== null) continue
      const extra = bucket.calls - prefix.calls
      if (extra > 1 || count !== (log[counts][key] ?? 0) + extra) continue
      if (extra === 1 && bucket.cached <= prefix.cached) continue
      const reported = (log[prompts][key] ?? 0) + (promptTokens(bucket) - promptTokens(prefix))
      if (reportedInput(bucket, count, reported) === null) continue
      saved[prompts] ??= {}
      saved[prompts][key] = reported
      changed = true
    }
  }
  return changed
}

function emptyCoverage() {
  return { withCounters: 0, prompt: 0, unknown: 0, excludedReads: 0 }
}

function recordCoverage(coverage, id, rec) {
  const result = coverage.get(id) ?? emptyCoverage()
  for (const [day, bucket] of Object.entries(rec.days)) {
    const count = rec.cacheDays?.[day] ?? 0
    const prompt = rec.cacheDays ? reportedInput(bucket, count, rec.cachePrompt?.[day], rec.excludedReads?.[day]) : null
    if (prompt === null) {
      result.unknown += bucket.calls
      result.excludedReads += bucket.cached
    } else {
      result.excludedReads += rec.excludedReads?.[day] ?? 0
      result.withCounters += count
      result.prompt += prompt
    }
  }
  coverage.set(id, result)
}

function adjustCoverage(coverage, entry, sign) {
  if (entry.cacheCounters !== true) {
    coverage.excludedReads += sign * entry.totals.cached
    return
  }
  coverage.withCounters += sign
  coverage.prompt += sign * promptTokens(entry.totals)
}

// Per-session totals can agree even when usage moved to another day,
// model or turn. Keep just a fingerprint during a full recount.
function usageBreakdown(rec) {
  const hash = createHash('sha256')
  const append = (buckets, counts, prompts, models, excluded) => {
    for (const key of Object.keys(buckets).sort()) {
      const b = buckets[key]
      if (!b.calls && !totalTokens(b)) continue
      const count = counts?.[key] ?? 0
      const byModel = models?.[key] ?? {}
      const modelTotals = Object.keys(byModel).sort().filter(name => byModel[name] > 0)
        .map(name => [name, byModel[name]])
      hash.update(JSON.stringify([key, b.input, b.cached, b.cacheWrite, b.output, b.reasoning, b.calls,
        count, reportedInput(b, count, prompts?.[key], excluded?.[key]), excluded?.[key] ?? 0, modelTotals]))
    }
  }
  append(rec.days, rec.cacheDays, rec.cachePrompt, rec.models, rec.excludedReads)
  hash.update('|')
  append(rec.turns ?? {}, rec.cacheTurns, rec.cachePromptTurns, undefined, rec.excludedReadsTurns)
  return hash.digest('base64url')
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

// A single cascade can have a different final reading for each response
// across two databases. Only split copies when every charge is identifiable.
function selectExternalCopies(source, list) {
  if (list.length < 2) return list
  if (source === 'antigravity' && list.every(({ record: r }) => r.rawEventCount > 0
    && r.rawEventCount === r.responseIds.length + r.skippedResponseIds.length)) return list
  return [list.sort(compareExternalCopies)[0]]
}

const externalComparisonKey = (source, rec, file) => source === 'antigravity' ? file : rec.id || file

function sharedResponseFiles(entries) {
  const first = new Map()
  const shared = new Set()
  for (const [file, rec] of entries) {
    for (const ids of [rec.responseIds, rec.skippedResponseIds, rec.fragments?.map(part => part[0])]) {
      for (const id of ids ?? []) {
        const owner = first.get(id)
        if (owner && owner !== file) {
          shared.add(owner)
          shared.add(file)
        } else first.set(id, file)
      }
    }
  }
  return shared
}

// A copy can contain the first streamed snapshot of one response and the
// final snapshot of another. Rank each response independently of file order.
async function preferredResponses(source, samples, signal) {
  const winners = new Map()
  let processed = 0
  for (const [file, { events }] of samples) {
    for (const event of events) {
      if (++processed % 2048 === 0) {
        await yieldToHost()
        signal.throwIfAborted()
      }
      const id = responseIdOf(source, event)
      if (!id || !event.total) continue
      const prev = winners.get(id)
      const owner = !prev || preferUsageSnapshot(event, prev.raw) ? { file, raw: event } : prev
      const combined = prev && source === 'claude' ? mergeClaudeSnapshots(prev.event, event, owner.raw) : owner.raw
      winners.set(id, { file: owner.file, raw: owner.raw, event: combined })
    }
  }
  if (source === 'claude') {
    for (const [, { record }] of samples) {
      for (const part of record.fragments ?? []) {
        if (++processed % 2048 === 0) {
          await yieldToHost()
          signal.throwIfAborted()
        }
        const winner = winners.get(part[0])
        if (winner) winner.event = restoreClaudeFragments(winner.event, [part])
      }
    }
  }
  return winners
}

// A matching response ID can refer to an early block or just its final
// output. Verify all billed fields before retiring the only complete copy.
function coversResponses(rec, preferred) {
  if (rec.responseReadings) {
    const prior = validatedReadings(rec)
    if (prior) return prior.every(event => {
      const next = preferred.get(responseIdOf(rec.source, event))?.event
      if (rec.source === 'antigravity') return next && next.total >= event.total
      return next && (!event.cacheCounters || next.cacheCounters) && next.input >= event.input
        && next.output >= event.output && next.cacheRead >= event.cacheRead && next.cacheWrite >= event.cacheWrite
    })
  }
  const combined = emptyTotals()
  let reported = 0
  for (const id of rec.responseIds) {
    const event = preferred.get(id)?.event
    if (!event) return false
    addTotals(combined, eventToTotals(event))
    if (event.cacheCounters) reported++
  }
  return ['input', 'cached', 'cacheWrite', 'output'].every(field => combined[field] >= rec.totals[field])
    && reported >= Object.values(rec.cacheDays).reduce((sum, n) => sum + n, 0)
}

const addsClaudeUsage = (next, prior) => next.total > prior.total
  || (next.total === prior.total && next.cacheCounters && !prior.cacheCounters)

function validatedReadings(rec) {
  const events = readSavedEvents(rec)
  if (!events) return
  const folded = foldNormalizedEvents({ ...rec }, events, rec.mtimeMs)
  if (usageBreakdown(folded) === usageBreakdown(rec)) return events
}

// Separate hosts can each see a different database before their first save.
// Assign each response independently when every competing row can be verified.
function reconcileDatabases(entries, files, duplicates) {
  const copies = []
  const winner = new Map()
  for (const [file, rec] of entries) {
    if (!rec.responseIds?.some(id => duplicates.has(id))) continue
    const events = validatedReadings(rec)
    if (!events) return
    let missing = rec.missing
    try { missing ||= !fs.lstatSync(file, { throwIfNoEntry: false }) } catch { return }
    copies.push({ file, rec, events, missing })
    for (const [i, id] of rec.responseIds.entries()) {
      if (!duplicates.has(id)) continue
      const prior = winner.get(id)
      const event = events[i]
      const sameAmount = prior && prior.event.total === event.total
      const prefer = sameAmount && !!missing !== !!prior.missing
        ? !missing : !prior || preferUsageSnapshot(event, prior.event)
      if (prefer) winner.set(id, { file, event, missing })
    }
  }
  const out = Object.assign(Object.create(null), files)
  for (const { file, rec, events, missing } of copies) {
    const skip = new Set(rec.responseIds.filter(id => winner.has(id) && winner.get(id).file !== file))
    if (!skip.size) {
      if (missing && !rec.missing) out[file] = { ...rec, missing }
      continue
    }
    if (missing && skip.size === rec.eventCount) {
      delete out[file]
      continue
    }
    const next = assignResponses(rec, skip)
    next.missing = missing
    const kept = events.filter((_, i) => !skip.has(rec.responseIds[i]))
    foldNormalizedEvents(next, kept, rec.mtimeMs)
    saveReadings(next, kept)
    out[file] = next
  }
  return out
}

// A shutdown may be the first time two hosts' partial responses meet.
// Keep the contributing fields even if both files disappear before a poll.
function joinConcurrentClaude(entries, files, duplicates) {
  const owners = new Map()
  const changed = new Map()
  for (const [file] of entries) {
    const rec = files[file]
    if (!rec?.responseIds?.some(id => duplicates.has(id))) continue
    const events = validatedReadings(rec)
    if (!events) continue
    for (const [i, event] of events.entries()) {
      if (duplicates.has(event.eventId)) owners.set(event.eventId, { file, events, i })
    }
  }
  for (const [file, rec] of entries) {
    if (!rec.responseIds?.some(id => owners.has(id) && owners.get(id).file !== file)) continue
    const contributions = []
    for (const other of validatedReadings(rec) ?? []) {
      const owner = owners.get(other.eventId)
      if (!owner || owner.file === file) continue
      const raw = owner.events[owner.i]
      const event = mergeClaudeSnapshots(raw, other, raw)
      if (!addsClaudeUsage(event, raw)) continue
      const parts = claudeFragments(other, { raw, event })
      if (!parts.length) continue
      contributions.push(...parts)
      owner.events[owner.i] = event
      changed.set(owner.file, owner.events)
    }
    if (contributions.length) {
      const contributor = files[file] ?? foldNormalizedEvents(assignResponses(rec, duplicates), [], rec.mtimeMs)
      files[file] = { ...contributor, fragments: [...(contributor.fragments ?? []), ...contributions] }
    }
  }
  for (const [file, events] of changed) {
    const rec = files[file]
    const updated = foldNormalizedEvents({ ...rec, joined: true }, events, rec.mtimeMs)
    if (updated.eventCount !== rec.eventCount) continue
    updated.fragmentBase = usageBreakdown(rec) + ':' + usageBreakdown(updated)
    saveReadings(updated, events)
    files[file] = updated
  }
}

// Transfer only the covered calls. If the older file reappears later it
// must not erase a stronger reading that belongs to another database.
async function splitRetainedDatabase(rec, preferred, seen, signal) {
  const released = new Set()
  const events = validatedReadings(rec)
  if (!events) return
  const kept = events.filter((event, index) => {
    const id = rec.responseIds[index]
    const live = preferred.get(id)?.event
    if (!live || seen.has(id) || live.total < event.total) return true
    released.add(id)
    return false
  })
  if (!released.size || !kept.length) return
  const record = assignResponses(rec, released)
  await foldExternalEvents(record, kept, rec.mtimeMs, signal)
  return { record, events: kept }
}

// A response can finish in a new log after its input block disappeared.
// Rebuild the missing owner's totals only if its saved rows still explain
// every bucket. Never infer an individual bill from a file-level sum.
async function supplementClaude(rec, preferred, zeroes, signal) {
  const events = readSavedEvents(rec)
  if (!events) return
  const updated = { ...rec, joined: true }
  await foldExternalEvents(updated, events, rec.mtimeMs, signal)
  if (usageBreakdown(updated) !== usageBreakdown(rec)) return
  let changed = false
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    const other = preferred.get(responseIdOf(rec.source, event))?.event
    let next = other ? mergeClaudeSnapshots(event, other, event) : event
    const hints = zeroes.get(event.eventId)
    if (hints) next = restoreClaudeFragments(next, hints)
    if (addsClaudeUsage(next, event)) {
      events[i] = next
      changed = true
    }
    if (other && (rec.joined || events[i] !== event)) preferred.get(event.eventId).retained = events[i]
  }
  if (!changed) return
  await foldExternalEvents(updated, events, rec.mtimeMs, signal)
  if (updated.eventCount !== rec.eventCount) return
  return { record: updated, events }
}

const identityOnly = rec => rec.missing && rec.claudeKeys?.length && !rec.eventCount && !rec.fragments?.length

function assignResponses(rec, skip) {
  const responseIds = [], skippedResponseIds = [...(rec.skippedResponseIds ?? [])]
  for (const id of rec.responseIds) (skip.has(id) ? skippedResponseIds : responseIds).push(id)
  const record = { ...rec, responseIds, skippedResponseIds }
  delete record.responseReadings
  if (responseIds.length !== rec.responseIds.length) indexClaudeKeys(record, rec)
  return record
}

async function filterResponses(source, result, skip, fallbackTime, preferred, signal, retainedParts) {
  const record = assignResponses(result.record, skip)
  const events = []
  const fragments = [...(record.fragments ?? [])]
  if (missingClaudeInput(result.record)) record.partial = false
  const recovered = new Map()
  let processed = 0
  for (const event of result.events) {
    if (++processed % 2048 === 0) {
      await yieldToHost()
      signal.throwIfAborted()
    }
    const id = responseIdOf(source, event)
    const winner = preferred.get(id)
    if (skip.has(id)) {
      if (source === 'claude' && winner) fragments.push(...claudeFragments(event, winner))
      continue
    }
    const chosen = winner?.event ?? event
    if (source === 'claude' && chosen !== event) record.joined = true
    if (retainedParts?.has(id)) recovered.set(chosen, restoreClaudeFragments(chosen, retainedParts.get(id)))
    events.push(chosen)
  }
  if (fragments.length) record.fragments = fragments
  if (recovered.size) {
    await foldExternalEvents(record, events, fallbackTime, signal)
    record.fragmentBase = usageBreakdown(record)
    for (let i = 0; i < events.length; i++) events[i] = recovered.get(events[i]) ?? events[i]
  }
  await foldExternalEvents(record, events, fallbackTime, signal)
  if (source === 'claude') checkClaudeInputs(record, events)
  if (recovered.size) record.fragmentBase += ':' + usageBreakdown(record)
  return { record, events }
}

const adapters = {
  codex: { version: CODEX_PARSER_VERSION, resolve: resolveCodexDir, discover: discoverJsonlFiles, parse: parseCodexLog },
  antigravity: { version: ANTIGRAVITY_PARSER_VERSION, resolve: resolveAntigravityDir, discover: discoverAntigravityDbs, parse: parseAntigravityDb },
  claude: { version: CLAUDE_PARSER_VERSION, resolve: resolveClaudeDir, discover: discoverJsonlFiles, parse: parseClaudeLog },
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
    cacheOverlap: false,
    cacheDropped: 0,
    needsDedupe: true,
    restoredSnapshot: false,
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
    this.home = resolveHome(options.home, this.env)
    this.dir = path.join(this.home, 'cache', 'dsh-go-token-usage')
    this.file = path.join(this.dir, 'index.json')
    this.externalCacheFile = path.join(this.dir, 'external-index.json')
    this.externalConfigFile = path.join(this.dir, 'external-config.json')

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

    // Each backend owns its session IDs. Only day totals span enabled clients.
    this.aggregateZone = currentTimeZone()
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
    this.externalCacheLocked = false
    this.cacheDenied = false
    this.cacheDirDenied = false
    this.cacheIssue = ''
    this.configIssue = ''
    this.configStamp = undefined
    this.checkedBackups = new Map()
    this.externalCacheIssue = ''
    this.externalCacheNewer = false
    this.savePromise = undefined
    this.maxLogBytes = Number.isFinite(options.maxLogBytes) ? options.maxLogBytes : 128 * 1024 * 1024
    this.maxCodexBytes = Number.isFinite(options.maxLogBytes) ? options.maxLogBytes : CODEX_MAX_LOG_BYTES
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
    this.initializing = new Set()
    this.dshController = new AbortController()
    this.refreshAgain = false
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
    this.verificationRevisions = new Map()

    this.externalConsent = null
    this.sourceController = new AbortController()
    this.externalSettings = Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) =>
      [id, { enabled: false, dir: '', customDir: '' }]))
    this.#initExternalSettings(options)
    this.external = new Map(EXTERNAL_SOURCE_IDS.map((id) =>
      [id, emptyExternalRuntimeState(id, this.externalSettings[id].dir)]))
    this.externalDirty = false
    // Keep complete events in memory until ownership has been reconciled.
    this.unsavedResponses = new WeakMap()
    this.externalCacheDenied = false

    this.#load()
    if (this.hasEnabledExternalSources()) {
      this.#loadExternalCache()
      this.#rebuild()
    }
  }

  // External source configuration

  #initExternalSettings(options) {
    const opt = options.externalSources
    const disabled = opt === false || opt === 'none'
    const saved = disabled ? null : this.#readExternalConfig()
    const explicit = isPlainObject(opt) || EXTERNAL_SOURCE_IDS.some((id) => options[id + 'Dir'] || options[id + 'Home'])
    this.sharedConfig = !disabled && !explicit && opt !== true && opt !== 'all'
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
      : disabled || explicit || (saved ? saved.consent !== null : raw) ? 'declined' : null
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
    if (this.disposed || !isPlainObject(patch) || ![undefined, null, 'declined', 'granted'].includes(patch.consent)) return false
    let lock
    let saved = false, changed = false
    const previousIssue = this.configIssue
    try {
      if (this.#cacheInsideHome() && this.#ensureCacheDir() && this.#cacheInsideHome()) {
        // Hold this separate lock across the read/merge/write. A stalled
        // process must not block the host while the user toggles a client.
        for (let i = 0; i < 6; i++) {
          lock = this.#acquireLock(this.externalConfigFile)
          if (lock.ok || lock.reason !== 'busy') break
          sleepSync(4)
        }
      }
      const current = this.#updatedChoices()
      if (current) {
        for (const id of EXTERNAL_SOURCE_IDS) {
          const value = patch[id]
          if (typeof value === 'boolean') current[id].enabled = value
          else if (isPlainObject(value)) {
            if (typeof value.enabled === 'boolean') current[id].enabled = value.enabled
            if (typeof value.dir === 'string') current[id].dir = value.dir
          }
        }
        patch = { ...current, consent: patch.consent }
      }
      changed = this.#applyChoices(patch)
      if (lock?.ok) saved = this.#writeExternalConfig(lock)
    } finally {
      if (lock?.ok) this.#releaseLock(lock)
    }
    if (changed) this.#emit('settings')
    else if (previousIssue !== this.configIssue) this.#emit('storage')
    return saved
  }

  #updatedChoices() {
    const previousStamp = this.configStamp, previousIssue = this.configIssue
    const data = this.#readExternalConfig()
    if (!this.sharedConfig || (this.configStamp === previousStamp && this.configIssue === previousIssue)) return null
    const enabled = data?.consent === 'granted'
    const entries = EXTERNAL_SOURCE_IDS.map(id => [id, {
      enabled: enabled && data.sources[id]?.enabled === true,
      dir: data?.sources[id]?.dir ?? '',
    }])
    return { ...Object.fromEntries(entries), consent: data?.consent ?? null }
  }

  /** Recheck the saved choices before exposing usage from another client. */
  syncExternalSettings() {
    if (this.disposed || !this.sharedConfig) return false
    const previousIssue = this.configIssue
    const changes = this.#updatedChoices()
    if (!changes) return false
    const changed = this.#applyChoices(changes)
    if (changed) this.#emit('settings')
    else if (previousIssue !== this.configIssue) this.#emit('storage')
    return changed
  }

  #applyChoices(patch) {
    const revoked = patch.consent === null || patch.consent === 'declined'
    const changes = []
    let enabled = false, leaving = false
    for (const id of EXTERNAL_SOURCE_IDS) {
      const value = patch[id]
      const current = this.externalSettings[id]
      const next = { ...current }
      if (typeof value === 'boolean') next.enabled = value
      else if (isPlainObject(value)) {
        if (typeof value.enabled === 'boolean') next.enabled = value.enabled
        if (typeof value.dir === 'string') {
          next.customDir = value.dir.trim()
          next.dir = adapters[id].resolve({ dir: next.customDir, env: this.env })
        }
      }
      if (revoked) next.enabled = false
      enabled ||= next.enabled
      if (next.enabled === current.enabled && next.dir === current.dir && next.customDir === current.customDir) continue
      if (current.enabled && (!next.enabled || next.dir !== current.dir)) leaving = true
      changes.push({ id, current, next })
    }
    const consent = patch.consent === undefined ? (enabled ? 'granted' : 'declined') : patch.consent
    if (!changes.length && consent === this.externalConsent) return false
    this.sourceController.abort()
    // Keep the last completed scan if the user switches before the debounce fires.
    if (leaving && this.externalDirty && !this.externalCacheDenied && !this.externalCacheNewer
      && this.#cacheInsideHome() && this.#ensureCacheDir() && this.#cacheInsideHome()) {
      try { this.#saveExternalSync() } catch { this.externalCacheIssue = 'io' }
    }
    this.sourceController = new AbortController()
    const resetSources = []
    for (const { id, current, next } of changes) {
      if (next.dir !== current.dir) this.external.set(id, emptyExternalRuntimeState(id, next.dir))
      if (!next.enabled) this.initializing.delete(id)
      else if (!current.enabled || next.dir !== current.dir) {
        this.initializing.add(id)
        resetSources.push(id)
      }
      Object.assign(current, next)
    }
    this.externalConsent = consent
    if (resetSources.length) this.#loadExternalCache(resetSources)
    this.verifyNotes = {}
    this.verificationRevisions = new Map()
    this.verifyNote = ''
    this.#rebuild()
    return true
  }

  // Public queries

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
  window(n, source = 'all', today = this.today()) {
    const agg = this.#aggOf(source)
    return sumDays(agg.days, lastDays(today, n))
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

  /** @type {Map<string, Map<string, {totals: ReturnType<typeof emptyTotals>, coverage: ReturnType<typeof emptyCoverage> & {calls: number}}>>} */
  #externalSessions = new Map()

  /** Per-chat totals and cache coverage, isolated from DSH and other clients. */
  externalSession(source, id) {
    if (!isExternalSource(source) || !this.externalSettings[source].enabled) return undefined
    return this.#externalSessions.get(source)?.get(id)
  }

  /** How many of the `n` days ending today actually have model calls. */
  coveredDays(n, source = 'all', today = this.today()) {
    const agg = this.#aggOf(source)
    let covered = 0
    for (const date of lastDays(today, n)) {
      const bucket = agg.days.get(date)
      if (bucket !== undefined && totalTokens(bucket) > 0) covered += 1
    }
    return covered
  }

  /** Tokens per day for the `n` days ending today, oldest first. */
  dailyValues(n, source = 'all', today = this.today()) {
    const agg = this.#aggOf(source)
    return lastDays(today, n).map((date) => totalTokens(agg.days.get(date) ?? emptyTotals()))
  }

  /** Calls counted provisionally (DSH live) but not yet seen in session files. */
  pendingCount() {
    let count = 0
    for (const list of this.pending.values()) for (const entry of list) if (entry.void !== true) count += 1
    return count
  }

  awaitingScan(source = 'all') {
    return source === 'all' ? this.initializing.size > 0 : this.initializing.has(source)
  }

  /** Detailed per-client status, explicitly separating not-detected, error, empty, zero, and ok. */
  clientStates(today = this.today()) {
    const dshTotals = this.allTime('dsh')
    const dshToday = this.window(1, 'dsh', today)
    const dshTokens = totalTokens(dshTotals)
    let dshStatus = 'ok'
    if (this.scannedAt === 0 && dshTotals.calls === 0) {
      dshStatus = 'empty'
    } else if (this.rootMissing) {
      dshStatus = dshTotals.calls > 0 ? 'cached' : 'error'
    } else if ((this.scanErrors || this.unavailable.length || this.oversizedLogs) && dshTotals.calls === 0) {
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
      scanning: this.awaitingScan('dsh'),
      scanned: this.scannedAt > 0,
      totals: dshTotals,
      todayTotals: dshToday,
      logFiles: this.logFiles,
      lostFiles: this.#fileSummary('dsh').lostFiles,
      pending: this.pendingCount(),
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
      const todayTotals = this.window(1, id, today)
      const tokens = totalTokens(totals)
      const lost = this.#fileSummary(id)
      const probe = rt?.scannedAt > 0 && cfg.enabled ? null : probeDirectory(cfg.dir)
      const hasHistory = totals.calls > 0 || lost.lostFiles > 0 || (rt?.records.size ?? 0) > 0
      const installed = probe?.exists ?? !rt?.rootMissing

      let status
      if (!cfg.enabled) {
        status = 'disabled'
      } else if (rt?.errorCode === 'NO_SQLITE') {
        status = hasHistory ? 'cached' : 'error'
      } else if (rt && rt.scannedAt > 0) {
        if (rt.rootMissing) {
          status = hasHistory ? 'cached' : 'not-detected'
        } else if (rt.rootError) {
          status = hasHistory ? 'cached' : 'error'
        } else if ((rt.scanErrors || rt.unavailable.length) && totals.calls === 0) {
          status = 'error'
        } else if (totals.calls === 0) {
          status = rt.logFiles > 0 ? 'zero' : 'empty'
        } else if (tokens === 0) {
          status = 'zero'
        } else {
          status = 'ok'
        }
      } else if (!probe?.exists && !hasHistory) {
        status = 'not-detected'
      } else if (probe?.exists && !probe.readable && !hasHistory) {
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
        scanning: this.awaitingScan(id),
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
        errorCode: rt?.errorCode || (rt?.rootError ? 'dir-unreadable' : ''),
        cacheOverlap: rt?.cacheOverlap ?? false,
      }
    }
    return out
  }

  /**
   * Filter options that should be exposed in the panel's client selector.
   * Uninstalled external clients without cached history or errors are hidden.
   */
  availableSources(states = undefined) {
    if (!this.hasEnabledExternalSources()) return ['dsh']
    states ??= this.clientStates()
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
  clientShares(windowDays = null, states = this.clientStates()) {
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
        oversizedLogs: st.oversizedLogs,
        lostFiles: st.lostFiles,
        logFiles: st.logFiles,
        pending: st.pending,
        cacheOverlap: st.cacheOverlap,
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

  // Discovery replaces the record map as a unit. Reuse its metadata across
  // the panel, status and copy views, without caching any live settlements.
  #fileSummaries = new WeakMap()

  #fileSummary(source) {
    const records = source === 'dsh' ? this.records : this.external.get(source).records
    let summary = this.#fileSummaries.get(records)
    if (!summary) {
      const conversations = source === 'antigravity' ? new Set() : null
      summary = { files: 0, chats: 0, newest: 0, lostFiles: 0, lostTotals: emptyTotals() }
      for (const rec of records.values()) {
        if (rec.alias || identityOnly(rec)) continue
        summary.files++
        if (!conversations?.has(rec.id) && (source !== 'dsh' || rec.origin !== 'subagent')) summary.chats++
        conversations?.add(rec.id)
        if (rec.lastTime > summary.newest) summary.newest = rec.lastTime
        if (rec.missing) {
          summary.lostFiles++
          addTotals(summary.lostTotals, rec.totals)
        }
      }
      this.#fileSummaries.set(records, summary)
    }
    return summary
  }

  /**
   * What the last scan saw on disk for `source` (defaults to `'all'`, preserving exact
   * DSH field shape when external sources are disabled).
   */
  sourceState(source = 'all') {
    if (source === 'dsh' || (source === 'all' && !this.hasEnabledExternalSources())) {
      const { lostFiles, lostTotals } = this.#fileSummary('dsh')
      return {
        scanned: this.scannedAt > 0,
        logFiles: this.logFiles,
        rootMissing: this.rootMissing,
        unavailableDirs: this.unavailable.length,
        lostFiles,
        lostTotals: { ...lostTotals },
        errors: this.errors,
        scanErrors: this.scanErrors,
        emptyLogs: this.emptyLogs,
        oversizedLogs: this.oversizedLogs,
        cacheDamaged: this.cacheDamaged,
        configIssue: this.configIssue,
        cacheDenied: this.cacheDirDenied || this.cacheDenied,
        cacheIssue: this.cacheIssue,
        cacheLocked: this.cacheLocked,
        cacheNewer: this.cacheNewer,
        cacheDropped: this.cacheDropped,
        pending: this.pendingCount(),
      }
    }
    if (isExternalSource(source)) {
      const rt = this.external.get(source)
      const { lostFiles, lostTotals } = this.#fileSummary(source)
      return {
        scanned: (rt?.scannedAt ?? 0) > 0,
        logFiles: rt?.logFiles ?? 0,
        discoveredFiles: rt?.discoveredFiles ?? 0,
        rootMissing: rt?.rootMissing ?? true,
        rootError: rt?.rootError ?? false,
        unavailableDirs: rt?.unavailable.length ?? 0,
        lostFiles,
        lostTotals: { ...lostTotals },
        errors: rt?.scanErrors ?? 0,
        scanErrors: rt?.scanErrors ?? 0,
        emptyLogs: rt?.emptyLogs ?? 0,
        oversizedLogs: rt?.oversizedLogs ?? 0,
        errorCode: rt?.errorCode ?? '',
        cacheDamaged: rt?.cacheDamaged ?? false,
        configIssue: this.configIssue,
        cacheDenied: this.cacheDirDenied || this.externalCacheDenied,
        cacheIssue: this.externalCacheIssue,
        cacheOverlap: rt?.cacheOverlap ?? false,
        cacheLocked: this.externalCacheLocked,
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
    let cacheOverlap = false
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
      cacheOverlap ||= st.cacheOverlap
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
      cacheOverlap,
      configIssue: this.configIssue,
      cacheDenied: dsh.cacheDenied || this.externalCacheDenied,
      cacheIssue: this.cacheIssue || this.externalCacheIssue,
      cacheLocked: this.cacheLocked || this.externalCacheLocked,
      cacheNewer: this.cacheNewer || this.externalCacheNewer,
      cacheDropped,
      pending: this.pendingCount(),
    }
  }

  /**
   * Re-read raw files from scratch for Verify.
   */
  async recount(source = 'all', cancel = undefined) {
    const signal = cancel ? AbortSignal.any([cancel, this.sourceController.signal]) : this.sourceController.signal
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
    if (this.disposed || signal.aborted) return empty()
    if (source === 'dsh' || (source === 'all' && !this.hasEnabledExternalSources())) {
      const dsh = await this.#recountDsh(signal)
      if (signal.aborted) return empty()
      return { ...dsh, source: source === 'dsh' ? 'dsh' : 'all' }
    }
    if (isExternalSource(source)) {
      if (!this.externalSettings[source].enabled) return empty()
      const ext = await this.#recountExternal(source, signal)
      if (signal.aborted) return empty()
      return { ...ext, source }
    }
    // Multi-source 'all': recount DSH + every enabled external source.
    const dsh = await this.#recountDsh(signal)
    if (signal.aborted) return empty()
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
      const ext = await this.#recountExternal(id, signal)
      if (signal.aborted) return empty()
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

  async #recountDsh(signal) {
    const empty = () => ({
      totals: emptyTotals(),
      days: new Map(),
      sessions: new Map(),
      seqs: new Map(),
      files: 0,
      unavailable: [],
    })
    const { sessions, unavailable, rootMissing } = await discoverDshSessionFiles({
      signal, home: this.home,
      dirNames: new Map(),
      dirCacheEnabled: false,
      now: this.now,
    })
    if (rootMissing) unavailable.push(path.join(this.home, 'sessions'))
    if (this.disposed || signal.aborted) return empty()
    const parsed = new Map()
    let filesRead = 0
    for (const { candidates } of sessions) {
      const usable = []
      for (const candidate of candidates) {
        if (signal.aborted) return empty()
        if (candidate.size === 0 || candidate.size > this.maxLogBytes) {
          unavailable.push(candidate.file)
          continue
        }
        try {
          const rec = await parseDshSessionLog(candidate.file, { ...this.#dshParseOpts(), signal })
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
    const retained = new Map()
    const breakdowns = new Map()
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
        seqs.set(id, settledThrough(rec))
        lastSlots.set(id, rec.lastSlot)
        const saved = this.recById.get(id)
        if (containsShorterLog(saved, rec)) retained.set(id, saved)
        recordCoverage(coverage, id, rec)
        breakdowns.set(id, usageBreakdown(rec))
      }
    }
    return { totals, days, sessions: bySession, seqs, lastSlots, coverage, breakdowns, retained, files: filesRead, unavailable }
  }

  #externalLimit(source) {
    if (source === 'antigravity') return this.maxDbBytes
    return source === 'codex' ? this.maxCodexBytes : this.maxLogBytes
  }

  async #parseExternal(source, file, rootDir, fallbackTime, signal, options = {}) {
    if (source === 'antigravity') await yieldToHost()
    signal.throwIfAborted()
    return adapters[source].parse(file, {
      rootDir, fallbackTime, ...options, signal,
      maxLogBytes: this.#externalLimit(source),
      maxLineBytes: this.maxLineBytes,
      maxLines: this.maxLines,
      maxDbBytes: this.maxDbBytes,
    })
  }

  async #recountExternal(source, signal) {
    const dir = this.externalSettings[source].dir
    const found = await adapters[source].discover(dir, signal)
    const unavailableSet = new Set(found.unavailable)
    if (found.rootError || (found.rootMissing && this.external.get(source)?.records.size)) unavailableSet.add(dir)
    const parsed = new Map()
    let filesRead = 0
    const sizeLimit = this.#externalLimit(source)
    const missingIds = new Set()
    const owners = this.#ownedExternalEntries(source)
    const shared = source === 'codex' ? new Set() : sharedResponseFiles(owners.filter(([, rec]) => !rec.missing))
    for (const [, rec] of owners) {
      if (rec.missing) for (const id of rec.responseIds) missingIds.add(id)
    }
    // Phase 1: parse each file independently and select the best copy per session id
    // (same order as #scanExternalSource) before cross-file response deduplication.
    for (const candidate of found.files) {
      if (signal.aborted) break
      if (candidate.size === 0 || externalSize(source, candidate) > sizeLimit) {
        unavailableSet.add(candidate.file)
        continue
      }
      try {
        const result = await this.#parseExternal(source, candidate.file, dir, candidate.mtimeMs, signal)
        const rec = result.record
        rec.size = candidate.size
        if (rec.partial && !missingClaudeInput(rec)) unavailableSet.add(candidate.file)
        filesRead += 1
        const key = rec.id !== '' ? `id:${rec.id}` : `file:${candidate.file}`
        const events = shared.has(candidate.file) ? result.events
          : missingIds.size ? result.events.filter(ev => missingIds.has(responseIdOf(source, ev))) : []
        const copy = { file: candidate.file, candidate, record: rec, events }
        if (!parsed.has(key)) parsed.set(key, [])
        parsed.get(key).push(copy)
      } catch {
        unavailableSet.add(candidate.file)
      }
    }
    const winners = [...parsed.values()].flatMap(list => selectExternalCopies(source, list))
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    if (source !== 'codex') {
      let resolve
      if (source === 'claude' && winners.some(({ record }) => record.claudeKeys?.some(key => !key[0]))) {
        const missing = [...this.external.get(source).records.values()].filter(rec => rec.missing)
        resolve = claudeResolver([...winners.map(entry => entry.record), ...missing])
        for (const entry of winners) {
          if (!claudeNeedsRelink(entry.record, resolve)) continue
          try {
            const { file, candidate } = entry
            const mapped = entry.events.length === entry.record.eventCount ? relinkClaude(entry, resolve) : undefined
            const result = mapped ?? await this.#parseExternal(source, file, dir, candidate.mtimeMs, signal, { claudeResolve: resolve })
            Object.assign(entry, result)
            shared.add(file)
          } catch {
            signal.throwIfAborted()
            unavailableSet.add(entry.file)
          }
        }
      }
      // A raw recount must also detect overlaps absent from the index. Only
      // reopen unexpected competitors, keeping ordinary files folded in memory.
      const competing = sharedResponseFiles(winners.map(item => [item.file, item.record]))
      for (const entry of winners) {
        if (signal.aborted) break
        if (!competing.has(entry.file) || shared.has(entry.file)) continue
        try {
          const result = await this.#parseExternal(source, entry.file, dir, entry.candidate.mtimeMs, signal, { claudeResolve: resolve })
          if (ownershipStamp(entry.record) !== ownershipStamp(result.record)
            || usageBreakdown(entry.record) !== usageBreakdown(result.record) || (result.record.partial && !missingClaudeInput(result.record))) {
            unavailableSet.add(entry.file)
          }
          entry.events = result.events
        } catch {
          unavailableSet.add(entry.file)
        }
      }
      const preferred = await preferredResponses(source, winners.filter(entry => competing.has(entry.file))
        .map(item => [item.file, item]), signal)
      for (const entry of winners) {
        if (!competing.has(entry.file)) continue
        const skip = new Set(entry.record.responseIds.filter(id => preferred.has(id) && preferred.get(id).file !== entry.file))
        if (skip.size || source === 'claude') {
          Object.assign(entry, await filterResponses(source, entry, skip, entry.candidate.mtimeMs, preferred, signal))
        }
      }
    }
    const totals = emptyTotals()
    const days = new Map()
    const sessions = new Map()
    const responseTotals = new Map()
    const breakdowns = new Map()
    const coverage = new Map()
    for (const { file, record: rec, events } of winners) {
      if (rec.partial) unavailableSet.add(file)
      for (const [day, bucket] of Object.entries(rec.days)) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
        addTotals(totals, bucket)
      }
      const key = externalComparisonKey(source, rec, file)
      const s = sessions.get(key) ?? emptyTotals()
      addTotals(s, rec.totals)
      sessions.set(key, s)
      recordCoverage(coverage, key, rec)
      breakdowns.set(key, usageBreakdown(rec))
      if (missingIds.size && events.length > 0) {
        let byRid = responseTotals.get(key)
        for (const ev of events) {
          if (ev.total <= 0) continue
          const rid = responseIdOf(source, ev)
          if (!missingIds.has(rid)) continue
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
      breakdowns,
      seqs: new Map(),
      files: filesRead,
      unavailable: [...unavailableSet],
      rootMissing: found.rootMissing,
    }
  }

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

  windowCacheCoverage(n, source = 'all', today = this.today()) {
    const agg = this.#aggOf(source)
    let calls = 0
    let withCounters = 0
    let unknown = 0
    let excludedReads = 0
    let prompt = 0
    for (const day of lastDays(today, n)) {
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
      retainedCalls: dshComp.retainedCalls,
      retainedTokens: dshComp.retainedTokens,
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
        if (isUnder(file, unavailable)) skipped.add(externalComparisonKey(source, rec, file))
      }
    }
    const shown = new Map()
    const missing = new Set()
    const missingOwners = new Map()
    const retainedFragments = new Set()
    const breakdowns = new Map(recount?.breakdowns)
    const coverage = new Map()
    const ownedEntries = this.#ownedExternalEntries(source)
    for (const [file, rec] of ownedEntries) {
      const key = externalComparisonKey(source, rec, file)
      if (skipped.has(key)) continue
      const target = shown.get(key) ?? emptyTotals()
      addTotals(target, rec.totals)
      shown.set(key, target)
      recordCoverage(coverage, key, rec)
      const fingerprint = usageBreakdown(rec)
      if (rec.fragmentBase && rec.fragmentBase === breakdowns.get(key) + ':' + fingerprint) retainedFragments.add(key)
      if (breakdowns.get(key) === fingerprint) breakdowns.delete(key)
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
        const key = externalComparisonKey(source, rec, file)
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
          breakdowns.delete(key)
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
      if (missing.has(key) || retainedFragments.has(key)) {
        if (missing.has(key)) lostFiles += 1
        lostTokens += Math.max(0, shownTokens - recountTokens)
        lostCalls += Math.max(0, shownFor.calls - recountFor.calls)
        unexplainedTokens += Math.max(0, recountTokens - shownTokens)
        unexplainedCalls += Math.max(0, recountFor.calls - shownFor.calls)
      } else {
        unexplainedTokens += Math.abs(shownTokens - recountTokens)
        unexplainedCalls += Math.abs(shownFor.calls - recountFor.calls)
        if (shownTokens === recountTokens && shownFor.calls === recountFor.calls
          && (breakdowns.has(key) || detailsDiffer(shownFor, recountFor, coverage.get(key), adjustedCoverage.get(key)))) {
          detailMismatches += 1
        }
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
        : rec && cutoff === settledThrough(rec) ? rec.lastSlot : undefined
      const expectedCoverage = { ...(coverage.get(id) ?? emptyCoverage()) }
      for (const entry of list) {
        if (Number.isSafeInteger(entry.seq) && entry.seq > (pendingSeq.get(id) ?? -1)) pendingSeq.set(id, entry.seq)
        if (entry.void !== true) addTotals(target, entry.totals)
        const isOutside = !Number.isSafeInteger(entry.seq) || entry.seq > cutoff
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
    let retainedCalls = 0
    let retainedTokens = 0
    for (const id of ids) {
      if (skipped.has(id)) continue
      const recountSeq = recountSeqs?.get(id)
      if (Number.isSafeInteger(recountSeq) && recountSeq > (ledgerSeq.get(id) ?? -1)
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
      if (!missing.has(id) && Number.isSafeInteger(recountSeq) && recountSeq < ledgerSeq.get(id)
        && shownFor.calls > recountFor.calls + pendingOutsideFor.calls) {
        shorterFiles += 1
        if (!pending.has(id) && recount.retained?.has(id) && recount.retained.get(id) === this.recById.get(id)) {
          retainedCalls += shownFor.calls - recountFor.calls
          retainedTokens += shownTokens - recountTokens
          continue
        }
      }
      if (missing.has(id)) {
        lostFiles += 1
        lostTokens += Math.max(0, shownTokens - recountTokens - pendingTokens)
        lostCalls += Math.max(0, shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
        unexplainedTokens += Math.max(0, recountTokens + pendingTokens - shownTokens)
        unexplainedCalls += Math.max(0, recountFor.calls + pendingOutsideFor.calls - shownFor.calls)
      } else {
        unexplainedTokens += Math.abs(shownTokens - recountTokens - pendingTokens)
        unexplainedCalls += Math.abs(shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
        if (shownTokens === recountTokens + pendingTokens && shownFor.calls === recountFor.calls + pendingOutsideFor.calls) {
          const rec = this.recById.get(id)
          // Only compare durable breakdowns at the same log position. Totals and
          // coverage above also account for live entries not yet flushed.
          const shifted = rec && recountSeq === settledThrough(rec) && recount.breakdowns?.has(id)
            && recount.breakdowns.get(id) !== usageBreakdown(rec)
          if (shifted || detailsDiffer(shownFor, recountFor, this.sessionCacheCoverage(id), coverage.get(id), pendingOutsideFor)) {
            detailMismatches += 1
          }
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
      retainedCalls,
      retainedTokens,
      lagging,
    }
  }

  /** Keep client identity even when a DSH provider is named after another client. */
  todayModels(limit = 6, source = 'all', withClient = false, today = this.today()) {
    const rows = []
    for (const client of isSourceId(source) ? [source] : SOURCE_IDS) {
      const models = this.#aggOf(client).modelsByDay.get(today)
      if (!models) continue
      for (const [key, tokens] of models) {
        if (Number.isFinite(tokens) && tokens > 0) rows.push({ key, tokens, client })
      }
    }
    return rows.sort((a, b) => b.tokens - a.tokens).slice(0, limit).map(({ key, tokens, client }) => {
      const item = [...splitModelKey(key), tokens]
      return withClient ? [...item, client] : item
    })
  }

  meta(source = 'all') {
    let chats = 0
    let files = 0
    let newest = 0
    let errors = 0
    for (const id of SOURCE_IDS) {
      if (source !== 'all' && source !== id) continue
      if (id !== 'dsh' && !this.externalSettings[id].enabled) continue
      const stats = this.#fileSummary(id)
      files += stats.files
      chats += stats.chats
      newest = Math.max(newest, stats.newest)
      errors += id === 'dsh' ? this.errors : this.external.get(id).scanErrors
    }
    if (source === 'all' || source === 'dsh') {
      for (const list of this.pending.values()) {
        for (const entry of list) if (entry.time > newest) newest = entry.time
      }
    }
    return { chats, files, newest, errors, scannedAt: this.scannedAt }
  }

  /** Live DSH model call before the session log catches up. */
  noteLive(sessionId, seq, time, usage, model = '', turn = undefined, provider = '', step = undefined, cacheCounters = usage?.cached > 0, closesSlot = false) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (id === '') return
    const totals = sanitizeBucket(usage)
    if (!totals || totals.calls < 1) return
    if (!Number.isSafeInteger(seq) || seq < 0) return
    if (seq <= settledThrough(this.recById.get(id))) return
    const list = this.#unflushed(id)
    if (list.some(entry => entry.seq === seq)) return
    const entry = {
      seq, time: usableTime(time) ? time : this.now(), totals,
      model: typeof model === 'string' ? model : '',
      provider: typeof provider === 'string' ? provider : '',
      turn: Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined,
      step: Number.isSafeInteger(step) && step >= 0 ? step : undefined,
      cacheCounters: cacheCounters === true,
      ...(totalTokens(totals) === 0 ? { void: true } : {}),
      ...(closesSlot === true ? { closesSlot: true } : {}),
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
    this.#invalidateVerification('dsh')
    this.#scheduleSave()
    this.#emit()
  }

  noteRetryStarted(sessionId, turn, step, retrySeq = undefined) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (id === '' || !Number.isSafeInteger(step) || step < 0) return
    turn = Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined
    const key = slotKey(turn, step)
    const cutoff = settledThrough(this.recById.get(id))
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

  async refresh({ retryFailed = false } = {}) {
    if (this.disposed) return undefined
    if (this.scanning !== undefined) {
      this.syncExternalSettings()
      if (retryFailed) this.refreshAgain = true
      return this.scanning
    }
    this.scanning = this.#runScans(retryFailed)
    return this.scanning
  }

  async #runScans(retryFailed) {
    try {
      do {
        this.refreshAgain = false
        if (retryFailed) {
          this.dirNames.clear()
          this.failed.clear()
          for (const rt of this.external.values()) {
            if (rt.failed.size) rt.needsDedupe = true
            rt.failed.clear()
          }
        }
        await this.#scan(retryFailed)
        // A panel can enable another client while the final scan notification runs.
        retryFailed = this.refreshAgain
      } while (!this.disposed && (retryFailed || this.awaitingScan()))
    } finally {
      this.scanning = undefined
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.listeners.clear()
    this.dshController.abort()
    this.sourceController.abort()
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    try {
      if (this.#cacheInsideHome() && this.#ensureCacheDir() && this.#cacheInsideHome()) {
        if (!this.cacheDenied && !this.cacheNewer) this.#saveSync()
        if (this.externalDirty && this.hasEnabledExternalSources() && !this.externalCacheDenied && !this.externalCacheNewer) this.#saveExternalSync()
      }
    } catch {
      // 缓存写不进去不影响读数
    }
  }

  // Scanning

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

  verificationRevision(source) {
    return this.verificationRevisions.get(source) ?? 0
  }

  setVerification(source, note) {
    if (this.disposed) return
    this.verifyNotes[source] = note
    if (source === 'all' || (source === 'dsh' && !this.hasEnabledExternalSources())) this.verifyNote = note
    this.#emit('verification')
  }

  #invalidateVerification(source) {
    for (const id of [source, 'all']) {
      this.verificationRevisions.set(id, this.verificationRevision(id) + 1)
      delete this.verifyNotes[id]
    }
    this.verifyNote = ''
  }

  async #scan(retryFailed) {
    const recovery = retryFailed && this.#retryStorage()
    const firstScan = this.scannedAt === 0
    if (firstScan) {
      this.initializing.add('dsh')
      for (const id of EXTERNAL_SOURCE_IDS) if (this.externalSettings[id].enabled) this.initializing.add(id)
    }
    const beforeDsh = scanStatus(this)
    const dshResult = await this.#scanDsh(retryFailed)
    if (this.disposed) return
    if (dshResult.changed || beforeDsh !== scanStatus(this)) this.#invalidateVerification('dsh')
    if (dshResult.aggregatesDirty || firstScan || this.aggregateZone !== currentTimeZone()) this.#rebuild()

    this.syncExternalSettings()
    let externalChanged = false
    let externalDirty = false
    // Refresh callers share a promise. If a switch interrupts discovery, restart
    // just the external pass so that promise includes the newly enabled sources.
    for (;;) {
      const { signal } = this.sourceController
      for (const id of EXTERNAL_SOURCE_IDS) {
        if (signal.aborted) break
        if (!this.externalSettings[id].enabled) continue
        const rt = this.external.get(id)
        const before = scanStatus(rt)
        try {
          const res = await this.#scanExternalSource(id, signal, retryFailed)
          if (res.changed || before !== scanStatus(rt)) this.#invalidateVerification(id)
          if (res.changed) externalChanged = true
          if (res.dirty) externalDirty = true
        } catch {
          if (signal.aborted) break
          this.#invalidateVerification(id)
          rt.scanErrors = Math.max(1, rt.scanErrors)
          rt.scannedAt = Date.now()
        }
      }
      if (this.disposed) return
      if (this.hasEnabledExternalSources()) this.syncExternalSettings()
      if (!signal.aborted) break
      externalDirty = true
    }

    this.scannedAt = Date.now()
    this.initializing.clear()
    this.loaded = true
    if (externalDirty) this.#rebuild()
    const retryCache = recovery || (retryFailed && (this.cacheLocked || this.externalCacheLocked))
    const unsaved = this.externalDirty && !this.externalCacheDenied && !this.externalCacheNewer && this.hasEnabledExternalSources()
    if (retryCache || dshResult.changed || dshResult.parsed > 0 || firstScan || externalChanged || externalDirty || unsaved) {
      const initialize = firstScan && EXTERNAL_SOURCE_IDS.some(id =>
        this.externalSettings[id].enabled && !this.external.get(id).restoredSnapshot)
      if (externalChanged || externalDirty || initialize) this.externalDirty = true
      this.#scheduleSave()
    }
    this.#emit('scan')
  }

  async #scanDsh(retryFailed) {
    const signal = this.dshController.signal
    const { sessions, rootMissing, unavailable } = await discoverDshSessionFiles({
      signal, home: this.home,
      dirNames: this.dirNames,
      dirCacheEnabled: this.dirCacheEnabled,
      now: this.now,
    })
    if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
    // Live events, shutdown and source switches must see one complete DSH scan.
    // Unchanged records are shared. Copy before modifying a retained snapshot.
    const stage = {
      records: new Map(this.records), ignored: new Map(this.ignored), failed: new Map(this.failed),
      emptyLogs: 0, oversizedLogs: 0, unavailable: rootMissing ? [] : [...new Set(unavailable)].sort(),
    }
    const seen = new Set()
    const unresolved = new Set()
    const failedNow = new Set()
    const tz = currentTzOffset()
    const zone = currentTimeZone()
    let parsed = 0
    let usableSessions = 0
    let changed = false
    let aggregatesDirty = false
    for (const { candidates } of sessions) {
      let usable = false
      for (const candidate of candidates) {
        if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
        const { file, size, mtimeMs, ctimeMs, version } = candidate
        const known = stage.records.get(file)
        const unchanged = known !== undefined
          && !(known.partial && retryFailed)
          && known.coverageStamp !== undefined
          && known.missing !== true
          && known.mtimeMs === mtimeMs
          && known.size === size
          && (known.ctimeMs === ctimeMs || known.ctimeMs <= 0 || ctimeMs <= 0)
          && known.tzOffset === tz && known.tzName === zone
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
        const ignored = stage.ignored.get(file)
        if (ignored !== undefined && ignored.size === size && ignored.mtimeMs === mtimeMs && ignored.ctimeMs === ctimeMs) {
          if (ignored.kind === 'oversized') stage.oversizedLogs += 1
          else if (ignored.kind === 'empty') stage.emptyLogs += 1
          continue
        }
        const failed = stage.failed.get(file)
        if (failureMatches(failed, candidate)) {
          failedNow.add(file)
          continue
        }
        if (size === 0) {
          stage.emptyLogs += 1
          stage.ignored.set(file, { size, mtimeMs, ctimeMs, kind: 'empty' })
          continue
        }
        if (size > this.maxLogBytes) {
          stage.oversizedLogs += 1
          stage.ignored.set(file, { size, mtimeMs, ctimeMs, kind: 'oversized' })
          continue
        }
        try {
          const rec = await parseDshSessionLog(file, { ...this.#dshParseOpts(), signal })
          if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
          rec.tzName = zone
          rec.mtimeMs = mtimeMs
          rec.size = size
          rec.ctimeMs = ctimeMs
          rec.version = version
          stage.failed.delete(file)
          if (rec.partial) failedNow.add(file)
          const sameSession = known !== undefined && normalizeSessionId(known.id) === normalizeSessionId(rec.id)
          // An earlier scan can already have a torn tail. Preserve its
          // settlements unless a later sequence provides a correction.
          if (sameSession && rec.partial && (!known.partial || settledThrough(rec) <= settledThrough(known))
            && (rec.totals.calls < known.totals.calls || totalTokens(rec.totals) < totalTokens(known.totals))) {
            seen.add(file)
            usable = true
            stage.failed.set(file, { size, mtimeMs, ctimeMs })
            continue
          }
          if (sameSession && settledThrough(rec) < settledThrough(known)) {
            const previous = {
              ...known, cachePrompt: { ...known.cachePrompt }, cachePromptTurns: { ...known.cachePromptTurns },
            }
            stage.records.set(file, previous)
            if (recoverReportedInputs(previous, rec)) {
              aggregatesDirty = true
              changed = true
            }
            const metaChanged = previous.mtimeMs !== mtimeMs
              || previous.size !== size
              || previous.ctimeMs !== ctimeMs
              || previous.tzOffset !== tz || previous.tzName !== zone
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
            previous.tzName = zone
            // A shorter file cannot restore old mixed denominators. Avoid
            // retrying the same incomplete migration on every polling tick.
            previous.cacheDays ??= {}
            previous.cacheTurns ??= {}
            previous.cachePrompt ??= {}
            previous.cachePromptTurns ??= {}
            previous.coverageStamp = coverageStamp(previous)
            delete previous.missing
            if (metaChanged) {
              changed = true
              aggregatesDirty = true
            }
            stage.ignored.delete(file)
            seen.add(file)
            usable = true
            continue
          }
          delete rec.missing
          delete rec.alias
          rec.coverageStamp = coverageStamp(rec)
          stage.records.set(file, rec)
          stage.ignored.delete(file)
          changed = true
          aggregatesDirty = true
          parsed += 1
          seen.add(file)
          usable = true
        } catch (error) {
          stage.failed.set(file, failedRead(error, { size, mtimeMs, ctimeMs }))
          failedNow.add(file)
        }
      }
      if (!usable) {
        for (const candidate of candidates) if (stage.records.has(candidate.file)) unresolved.add(candidate.file)
        continue
      }
      usableSessions += 1
    }
    if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
    const present = new Set()
    for (const { candidates } of sessions) for (const candidate of candidates) present.add(candidate.file)
    for (const file of [...stage.ignored.keys()]) if (!present.has(file)) stage.ignored.delete(file)
    for (const file of [...stage.failed.keys()]) if (!present.has(file)) stage.failed.delete(file)
    if (!rootMissing) {
      for (const [file, rec] of stage.records) {
        if (seen.has(file) || rec.missing === true) continue
        if (unresolved.has(file)) continue
        if (isUnder(file, stage.unavailable)) continue
        stage.records.set(file, { ...rec, missing: true })
        changed = true
        aggregatesDirty = true
      }
    }
    Object.assign(this, stage)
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

  async #scanExternalSource(source, signal, retryFailed) {
    const active = this.external.get(source)
    const dir = this.externalSettings[source].dir
    // During discovery and deduplication the previous snapshot stays coherent
    // for live updates, pending saves, and settings changes.
    const rt = {
      ...active, dir, errorCode: '',
      records: new Map(Array.from(active.records, ([file, rec]) => [file, { ...rec }])),
      ignored: new Map(active.ignored),
      failed: new Map(active.failed),
    }

    if (source === 'antigravity' && probeDirectory(dir).exists && !(await hasBuiltinSqlite())) {
      rt.errorCode = 'NO_SQLITE'
      rt.rootMissing = false
      rt.rootError = true
      rt.scanErrors = 1
      rt.scannedAt = Date.now()
      signal.throwIfAborted()
      Object.assign(active, rt)
      return { changed: false, dirty: false }
    }

    const found = await adapters[source].discover(dir, signal)
    signal.throwIfAborted()

    rt.rootMissing = found.rootMissing
    rt.rootError = found.rootError
    rt.unavailable = found.rootMissing ? [] : [...new Set(found.unavailable)].sort()
    if (rt.rootMissing !== active.rootMissing || rt.rootError !== active.rootError
      || JSON.stringify(rt.unavailable) !== JSON.stringify(active.unavailable)) rt.needsDedupe = true
    rt.discoveredFiles = found.files.length
    rt.emptyLogs = 0
    rt.oversizedLogs = 0

    const fresh = new Map()
    const seen = new Set()
    const failedNow = new Set()
    const tz = currentTzOffset()
    const zone = currentTimeZone()
    const sizeLimit = this.#externalLimit(source)
    let parsed = 0
    let usableFiles = 0
    let changed = false
    let dirty = false

    const stampMatches = (known, candidate) => {
      if (known === undefined || known.missing === true || (known.partial && retryFailed)) return false
      if (!compatibleIdentity(known, candidate) || known.size !== candidate.size || known.mtimeMs !== candidate.mtimeMs) return false
      if (known.ctimeMs > 0 && candidate.ctimeMs > 0 && known.ctimeMs !== candidate.ctimeMs) return false
      if (known.tzOffset !== tz || known.tzName !== zone) return false
      if (known.parserVersion < adapters[source].version) return false
      if (source === 'antigravity') {
        // Only compare WAL size + mtime: SQLite WAL readers themselves can bump
        // the WAL inode's ctime on open without any data being written.
        if (known.walSize !== candidate.walSize || known.walMtimeMs !== candidate.walMtimeMs) return false
      }
      return true
    }

    const failStampMatches = (entry, candidate) =>
      failureMatches(entry, candidate)
      && (source !== 'antigravity' || (entry.walSize === candidate.walSize && entry.walMtimeMs === candidate.walMtimeMs))

    for (const candidate of found.files) {
      signal.throwIfAborted()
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
        const result = await this.#parseExternal(source, file, dir, mtimeMs, signal)
        signal.throwIfAborted()
        const rec = result.record
        rec.tzName = zone
        rec.fileKey = candidate.fileKey
        rec.mtimeMs = mtimeMs
        rec.size = size
        rec.ctimeMs = ctimeMs
        const anonymous = (source === 'codex' && rec.id.startsWith('anonymous:'))
          || (source === 'antigravity' && rec.id === path.basename(file, '.db') && known?.fileKey && known.fileKey === rec.fileKey)
        const revisedPrefix = 'correctedPrefix' in result && result.correctedPrefix && known
          && rec.parserVersion > known.parserVersion && sameExternalStamp(source, known, candidate)
        if (rec.partial && known && !revisedPrefix && (known.id === rec.id || anonymous)
          && (rec.rawEventCount < known.rawEventCount || rec.rawTokens < known.rawTokens)) {
          // A second interrupted rewrite can lose even more calls.
          rt.failed.set(file, { size, mtimeMs, ctimeMs, walSize, walMtimeMs })
          rt.needsDedupe = true
          failedNow.add(file)
          seen.add(file)
          continue
        }
        rec.walMtimeMs = walMtimeMs
        rec.walSize = walSize
        rec.walCtimeMs = walCtimeMs
        rec.missing = false
        delete rec.alias
        rt.failed.delete(file)
        rt.ignored.delete(file)
        if (rec.partial) failedNow.add(file)
        this.#retainForMerge(result)
        if (rec.responseIds.length || rec.fragments?.length) fresh.set(file, result)
        rt.records.set(file, rec)
        seen.add(file)
        usableFiles += 1
        parsed += 1
        changed = true
        dirty = true
      } catch (error) {
        signal.throwIfAborted()
        if (error?.code === 'NO_SQLITE') rt.errorCode = 'NO_SQLITE'
        rt.needsDedupe = true
        rt.failed.set(file, failedRead(error, { size, mtimeMs, ctimeMs, walSize, walMtimeMs }))
        failedNow.add(file)
        if (known !== undefined) seen.add(file)
      }
    }

    signal.throwIfAborted()
    const present = new Set(found.files.map((c) => c.file))
    for (const file of [...rt.ignored.keys()]) if (!present.has(file)) rt.ignored.delete(file)
    for (const file of [...rt.failed.keys()]) if (!present.has(file)) rt.failed.delete(file)

    if (!found.rootMissing && !found.rootError) {
      for (const [file, rec] of rt.records) {
        if (seen.has(file) || isUnder(file, rt.unavailable)) continue
        const owner = found.ownerOf?.(file)
        const primary = owner && rt.records.get(owner)
        if (owner && owner !== file && primary && !primary.partial && !primary.missing
          && !rt.failed.has(owner) && !rt.ignored.has(owner) && !rec.linkAlias) {
          rec.linkAlias = true
          rec.alias = true
        } else if (rec.missing) continue
        rec.missing = true
        changed = true
        dirty = true
      }
    }

    if (parsed > 0 || changed || rt.needsDedupe) {
      if (this.#dedupeExternalSessions(source, rt)) {
        dirty = true
        if (source === 'claude') changed = true
      }
      if (source !== 'codex') {
        const res = await this.#dedupeResponses(source, rt, dir, signal, failedNow, fresh)
        if (res.modified) {
          changed = true
          dirty = true
        }
        rt.needsDedupe = res.hadFailure
      } else {
        rt.needsDedupe = false
      }
    }

    this.#checkRetainedResponses(rt)
    rt.logFiles = usableFiles
    rt.parsedFiles = parsed
    rt.scanErrors = failedNow.size + (found.rootError ? 1 : 0)
    rt.scannedAt = Date.now()
    signal.throwIfAborted()
    // Two first-time readers can finish a scan before either saves it. Recognize
    // that first assignment if a peer writes it after we observed a handoff.
    if (dirty) {
      for (const [file, rec] of active.records) {
        if (!rt.ownership.has(file)) rt.ownership.set(file, savedRevision(rec))
      }
      for (const [file, { record }] of fresh) {
        if (!rt.ownership.has(file)) rt.ownership.set(file, savedRevision(record))
      }
    }
    Object.assign(active, rt)
    return { changed, dirty }
  }

  #retainForMerge({ record, events }) {
    if (record.source !== 'codex') saveReadings(record, events)
    if (record.responseIds.length && record.eventCount > 1) {
      this.unsavedResponses.set(record.responseIds, events)
    }
  }

  async #dedupeResponses(source, rt, dir, signal, failedNow, fresh) {
    // Reserve unreadable owners first. Retire a missing owner only
    // after the live copies are re-read and cover every billed response.
    const retained = (file, rec) => rec.missing === true || rt.ignored.has(file) || rt.failed.has(file)
      || rt.rootMissing || rt.rootError || isUnder(file, rt.unavailable)
    let modified = false
    let hadFailure = false
    let resolve
    const adopt = (file, rec, result) => {
      const updated = result.record
      updated.tzName = rec.tzName
      updated.fileKey = rec.fileKey
      updated.mtimeMs = rec.mtimeMs
      updated.size = rec.size
      updated.ctimeMs = rec.ctimeMs
      updated.walMtimeMs = rec.walMtimeMs
      updated.walSize = rec.walSize
      updated.walCtimeMs = rec.walCtimeMs
      updated.missing = false
      this.#retainForMerge(result)
      rt.records.set(file, updated)
      if (failedNow) {
        if (updated.partial) failedNow.add(file)
        else failedNow.delete(file)
      }
      modified = true
      return updated
    }
    if (source === 'claude' && [...rt.records.values()].some(rec => rec.claudeKeys?.some(key => !key[0]))) {
      resolve = claudeResolver([...rt.records.values()])
      for (const [file, rec] of rt.records) {
        if (!claudeNeedsRelink(rec, resolve)) continue
        if (retained(file, rec)) {
          const updated = relinkClaude({ record: rec }, resolve)
          if (updated) {
            rt.records.set(file, updated.record)
            modified = true
          }
          continue
        }
        try {
          const mapped = fresh.has(file) ? relinkClaude(fresh.get(file), resolve) : undefined
          const result = mapped ?? await this.#parseExternal(source, file, dir, rec.mtimeMs, signal, { claudeResolve: resolve })
          signal.throwIfAborted()
          adopt(file, rec, result)
          fresh.set(file, result)
        } catch {
          signal.throwIfAborted()
          failedNow.add(file)
          hadFailure = true
        }
      }
    }
    const handoffCandidates = new Set()
    const recheck = new Set()
    const retainedParts = new Map()
    const incompleteOwners = new Set()
    const zeroes = new Map()
    if (source === 'claude' || [...rt.records.values()].some(rec => rec.missing && !rec.alias && rec.eventCount)) {
      const livePotential = new Set()
      for (const [file, rec] of rt.records) {
        if (rec.alias) continue
        for (const part of rec.fragments ?? []) {
          if (part[3] !== 0) continue
          if (!zeroes.has(part[0])) zeroes.set(part[0], [])
          zeroes.get(part[0]).push(part)
        }
        if (retained(file, rec)) continue
        for (const id of rec.responseIds) livePotential.add(id)
        for (const id of rec.skippedResponseIds ?? []) livePotential.add(id)
      }
      for (const [file, rec] of rt.records) {
        if (!retained(file, rec) || rec.alias) continue
        for (const part of rec.fragments ?? []) {
          const id = part[0]
          if (!livePotential.has(id)) continue
          if (!retainedParts.has(id)) retainedParts.set(id, [])
          retainedParts.get(id).push(part)
          recheck.add(id)
        }
        if (!rec.missing || !rec.eventCount || rec.responseIds.length !== rec.eventCount) continue
        if (rec.responseReadings && rec.responseIds.some(id => livePotential.has(id) || zeroes.has(id))) {
          incompleteOwners.add(file)
          for (const id of rec.responseIds) if (livePotential.has(id)) recheck.add(id)
        }
        if (rec.responseIds.every(id => livePotential.has(id))) {
          handoffCandidates.add(file)
          for (const id of rec.responseIds) recheck.add(id)
        }
      }
    }

    const owned = [...rt.records.entries()]
      .filter(([file, rec]) => rec.alias !== true && !handoffCandidates.has(file))
      .sort((a, b) => Number(retained(b[0], b[1])) - Number(retained(a[0], a[1])) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    const seen = new Set()
    const liveOwned = new Set()

    // Only reopen live files that compete for a response. Retained history
    // keeps ownership until a complete handoff to readable logs is possible.
    const liveFiles = owned.filter(([file, rec]) => !retained(file, rec))
    const shared = sharedResponseFiles(liveFiles)
    for (const [file, rec] of liveFiles) {
      if (rec.joined || rec.fragmentBase || (recheck.size && (rec.responseIds.some(id => recheck.has(id))
        || rec.skippedResponseIds.some(id => recheck.has(id))))) shared.add(file)
    }
    const samples = new Map()
    // Tie-break equal snapshots in the same path order as a fresh recount.
    for (const file of [...shared].sort()) {
      try {
        const rec = rt.records.get(file)
        const result = fresh.get(file) ?? await this.#parseExternal(source, file, dir, rec.mtimeMs, signal, { claudeResolve: resolve })
        samples.set(file, result)
      } catch {
        signal.throwIfAborted()
        // Reserve cached ownership before any competing file can claim it.
        for (const rid of rt.records.get(file).responseIds) seen.add(rid)
        failedNow?.add(file)
        hadFailure = true
      }
    }
    const preferred = await preferredResponses(source, samples, signal)

    if (source === 'antigravity') {
      for (const file of incompleteOwners) {
        const result = await splitRetainedDatabase(rt.records.get(file), preferred, seen, signal)
        if (!result) continue
        this.#retainForMerge(result)
        rt.records.set(file, result.record)
        modified = true
      }
      incompleteOwners.clear()
    }

    for (const file of handoffCandidates) {
      const rec = rt.records.get(file)
      if (coversResponses(rec, preferred)) continue
      handoffCandidates.delete(file)
      for (const id of rec.responseIds) seen.add(id)
    }

    for (const file of incompleteOwners) {
      if (handoffCandidates.has(file)) continue
      const result = await supplementClaude(rt.records.get(file), preferred, zeroes, signal)
      if (result) {
        this.#retainForMerge(result)
        rt.records.set(file, result.record)
        modified = true
      }
    }

    const reparseWithSeen = async (file, rec, skipSet) => {
      try {
        const result = samples.has(file)
          ? await filterResponses(source, samples.get(file), skipSet, rec.mtimeMs, preferred, signal, retainedParts)
          : await this.#parseExternal(source, file, dir, rec.mtimeMs, signal, { skipResponseIds: skipSet, claudeResolve: resolve })
        signal.throwIfAborted()
        const updated = adopt(file, rec, result)
        return updated
      } catch {
        signal.throwIfAborted()
        hadFailure = true
        if (failedNow) failedNow.add(file)
        return rec
      }
    }

    for (const [file, original] of owned) {
      const rec = rt.records.get(file) ?? original
      if (retained(file, rec) || (shared.has(file) && !samples.has(file))) {
        for (const rid of rec.responseIds) seen.add(rid)
        continue
      }
      const skip = new Set()
      for (const rid of [...rec.responseIds, ...(rec.skippedResponseIds ?? [])]) {
        if (seen.has(rid) || (preferred.has(rid) && preferred.get(rid).file !== file)) skip.add(rid)
      }
      const overlaps = rec.skippedResponseIds?.some(rid => !skip.has(rid)) || rec.responseIds.some(rid => skip.has(rid))
      const merge = source === 'claude' && samples.has(file)
      const owner = overlaps || merge ? await reparseWithSeen(file, rec, skip) : rec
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
          // The retired log may be the only link between a request-only
          // copy and a UUID-only copy. Keep the links, not the old charge.
          if (rec.claudeKeys?.length) {
            const history = assignResponses(rec, liveOwned)
            foldNormalizedEvents(history, [], rec.mtimeMs)
            delete history.fragmentBase
            delete history.joined
            rt.records.set(file, history)
          } else rec.alias = true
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
    if (source === 'antigravity') for (const rec of rt.records.values()) {
      if (rec.missing && !rec.alias && !rec.eventCount && rec.skippedResponseIds.length
        && rec.skippedResponseIds.every(id => seen.has(id))) {
        rec.alias = true
        modified = true
      }
    }
    return { modified, hadFailure }
  }

  // Aggregates

  #fileSeq() {
    const out = new Map()
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id === '') continue
      const known = out.get(id) ?? -1
      const seq = settledThrough(rec)
      if (seq > known) out.set(id, seq)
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
    for (const [file, rec] of rt.records) if (rec.alias !== true && !identityOnly(rec)) out.push([file, rec])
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

  #dedupeExternalSessions(source, rt = this.external.get(source)) {
    if (!rt) return false
    const previousAliases = new Set()
    const byId = new Map()
    for (const [file, rec] of rt.records) {
      if (rec.alias) previousAliases.add(rec)
      // After all responses move, their new owners retain the history even
      // if those files later disappear too. Reappearing paths are parsed anew.
      if (rec.alias && rec.missing && (source !== 'codex' || rec.linkAlias)) continue
      const id = typeof rec.id === 'string' ? rec.id.trim() : ''
      if (id === '') continue
      let list = byId.get(id)
      if (list === undefined) byId.set(id, (list = []))
      list.push({ file, record: rec })
    }
    for (const list of byId.values()) {
      const selected = selectExternalCopies(source, list)
      for (const { record } of selected) delete record.alias
      for (let i = selected.length; i < list.length; i++) list[i].record.alias = true
    }
    // Responses without an ID cannot rely on the response index. A rename
    // preserves physical identity, even if the path-based session ID changes.
    const liveFiles = new Map()
    for (const [file, rec] of rt.records) {
      if (rec.fileKey && !rec.missing && !rec.alias && !rec.partial && !rt.ignored.has(file) && !rt.failed.has(file)) {
        liveFiles.set(rec.fileKey, rec)
      }
    }
    for (const rec of rt.records.values()) {
      if (!rec.missing || rec.alias || !rec.fileKey) continue
      const live = liveFiles.get(rec.fileKey)
      if (live && live.rawEventCount >= rec.rawEventCount && live.rawTokens >= rec.rawTokens) rec.alias = true
    }
    for (const rec of rt.records.values()) {
      if (previousAliases.has(rec) !== (rec.alias === true)) return true
    }
    return false
  }

  #checkRetainedResponses(rt) {
    rt.cacheOverlap = false
    const seen = new Set()
    for (const [file, rec] of rt.records) {
      if (rec.alias || !(rec.missing || rt.failed.has(file) || rt.ignored.has(file))) continue
      for (const id of rec.responseIds) {
        if (seen.has(id)) {
          rt.cacheOverlap = true
          return
        }
        seen.add(id)
      }
    }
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
      const prompt = rec.cacheDays ? reportedInput(bucket, count, rec.cachePrompt?.[day], rec.excludedReads?.[day]) : null
      if (prompt === null) {
        c.unknownDays.set(day, bucket.calls)
        c.unknownSession += bucket.calls
        c.excludedReadsDays.set(day, bucket.cached)
        c.excludedReadsSession += bucket.cached
        continue
      }
      const excluded = rec.excludedReads?.[day] ?? 0
      if (excluded) {
        c.excludedReadsDays.set(day, excluded)
        c.excludedReadsSession += excluded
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
      const prompt = rec.cacheTurns ? reportedInput(bucket, count, rec.cachePromptTurns?.[turn], rec.excludedReadsTurns?.[turn]) : null
      if (prompt === null) {
        c.unknownTurns.set(turn, bucket.calls)
        c.excludedReadsTurns.set(turn, bucket.cached)
        continue
      }
      if (rec.excludedReadsTurns?.[turn]) c.excludedReadsTurns.set(turn, rec.excludedReadsTurns[turn])
      if (count) c.cacheTurns.set(turn, count)
      if (prompt) c.cachePromptTurns.set(turn, prompt)
    }
    return c
  }

  #liveContribution(id, mutate = true) {
    const c = this.#emptyContribution(id)
    const rec = this.recById.get(id)
    const offset = settledThrough(rec)
    const list = this.pending.get(id)
    const kept = []
    if (list !== undefined) {
      for (const entry of list) {
        if (!Number.isSafeInteger(entry.seq) || entry.seq < 0) continue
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
        if (Number.isSafeInteger(entry.turn)) {
          const turnBucket = c.turns.get(entry.turn) ?? c.turns.set(entry.turn, emptyTotals()).get(entry.turn)
          addTotals(turnBucket, entry.totals)
        }
        if (!entry.cacheCounters && entry.totals.cached > 0) {
          const reads = entry.totals.cached
          c.excludedReadsDays.set(day, (c.excludedReadsDays.get(day) ?? 0) + reads)
          c.excludedReadsSession += reads
          if (Number.isSafeInteger(entry.turn)) c.excludedReadsTurns.set(entry.turn, (c.excludedReadsTurns.get(entry.turn) ?? 0) + reads)
        }
        if (entry.cacheCounters === true) {
          const prompt = promptTokens(entry.totals)
          c.cacheDays.set(day, (c.cacheDays.get(day) ?? 0) + 1)
          c.cachePromptDays.set(day, (c.cachePromptDays.get(day) ?? 0) + prompt)
          c.cacheCalls += 1
          if (id !== '') {
            c.cacheSession += 1
            c.cachePromptSession += prompt
            if (Number.isSafeInteger(entry.turn)) {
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
    if (!replacesLoggedSlot(kept, slot, settledThrough(rec))) return
    const time = usableTime(slot.time) ? slot.time : settlementTimeOf(slot, rec, this.now)
    let day = isDayKey(slot.day) ? slot.day : dayKeyWithOffset(time, rec.tzOffset)
    // Older slots lack their original day. A single matching bucket is
    // unambiguous even if the host moved to another time zone.
    if (!rec.days[day]) {
      const matches = Object.keys(rec.days).filter(key =>
        Object.entries(slot.totals).every(([name, amount]) => rec.days[key][name] >= amount))
      if (matches.length === 1) day = matches[0]
    }
    let bucket = c.days.get(day)
    if (bucket === undefined) c.days.set(day, (bucket = emptyTotals()))
    for (const key of Object.keys(bucket)) bucket[key] -= slot.totals[key] ?? 0
    if (slot.model !== '' && rec.models?.[day]?.[modelKey(slot.provider, slot.model)] >= totalTokens(slot.totals)) {
      const byModel = c.models.get(day) ?? c.models.set(day, new Map()).get(day)
      const key = modelKey(slot.provider, slot.model)
      byModel.set(key, (byModel.get(key) ?? 0) - totalTokens(slot.totals))
    }
    if (c.session === null) c.session = emptyTotals()
    for (const key of Object.keys(c.session)) c.session[key] -= slot.totals[key] ?? 0
    if (Number.isSafeInteger(slot.turn) && slot.turn >= 0 && rec.turns?.[slot.turn]) {
      const turnBucket = c.turns.get(slot.turn) ?? c.turns.set(slot.turn, emptyTotals()).get(slot.turn)
      for (const key of Object.keys(turnBucket)) turnBucket[key] -= slot.totals[key] ?? 0
    }
    const dec = (map, key, amount) => map.set(key, (map.get(key) ?? 0) - amount)
    const dayBucket = rec.days?.[day]
    const dayExcluded = dayBucket !== undefined
      && (!rec.cacheDays || reportedInput(dayBucket, rec.cacheDays[day] ?? 0, rec.cachePrompt?.[day], rec.excludedReads?.[day]) === null)
    if (dayExcluded) {
      dec(c.unknownDays, day, 1)
      c.unknownSession -= 1
    }
    if (dayExcluded || !slot.cacheCounters) {
      if (slot.totals.cached > 0) {
        dec(c.excludedReadsDays, day, slot.totals.cached)
        c.excludedReadsSession -= slot.totals.cached
      }
    } else {
      const prompt = promptTokens(slot.totals)
      dec(c.cacheDays, day, 1)
      dec(c.cachePromptDays, day, prompt)
      c.cacheCalls -= 1
      c.cacheSession -= 1
      c.cachePromptSession -= prompt
    }
    if (!Number.isSafeInteger(slot.turn) || slot.turn < 0 || !rec.turns?.[slot.turn]) return
    const turnBucket = rec.turns[slot.turn]
    const turnExcluded = turnBucket !== undefined
      && (!rec.cacheTurns || reportedInput(turnBucket, rec.cacheTurns[slot.turn] ?? 0, rec.cachePromptTurns?.[slot.turn], rec.excludedReadsTurns?.[slot.turn]) === null)
    if (turnExcluded) dec(c.unknownTurns, slot.turn, 1)
    if (turnExcluded || !slot.cacheCounters) {
      if (slot.totals.cached > 0) dec(c.excludedReadsTurns, slot.turn, slot.totals.cached)
    } else {
      const prompt = promptTokens(slot.totals)
      dec(c.cacheTurns, slot.turn, 1)
      dec(c.cachePromptTurns, slot.turn, prompt)
    }
  }

  #rebuild() {
    this.#fileSummaries = new WeakMap()
    this.aggregateZone = currentTimeZone()
    this.days.clear()
    this.sessions.clear()
    this.#externalSessions.clear()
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

    for (const source of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[source].enabled) continue
      const sourceAgg = this.sourceAggs.get(source)
      const sessions = source === 'codex' || source === 'antigravity' ? new Map() : null
      if (sessions) this.#externalSessions.set(source, sessions)
      for (const rec of this.#ownedExternalRecords(source)) {
        const c = this.#recordContribution(rec, '')
        this.#applyDayContribution(sourceAgg, c, 1)
        this.#applyDayContribution(this, c, 1)
        // Antigravity may split one cascade across several deduplicated databases.
        if (!sessions || !rec.id) continue
        const chat = sessions.get(rec.id) ?? { totals: emptyTotals(), coverage: { ...emptyCoverage(), calls: 0 } }
        addTotals(chat.totals, rec.totals)
        chat.coverage.calls += rec.totals.calls
        chat.coverage.withCounters += c.cacheCalls
        chat.coverage.prompt += c.cachePromptSession
        chat.coverage.unknown += c.unknownSession
        chat.coverage.excludedReads += c.excludedReadsSession
        sessions.set(rec.id, chat)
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

  #emit(reason = 'live') {
    if (this.disposed) return
    // A settings change publishes the new aggregate to every subscriber.
    if (reason === 'live' && this.listeners.size && this.hasEnabledExternalSources() && this.syncExternalSettings()) return
    const batch = new Map()
    for (const fn of [...this.listeners]) {
      try {
        fn(reason, batch)
      } catch {
        // 一个订阅者出错不影响其他订阅者
      }
    }
  }

  // Persistence

  #readCacheFile(file, maxBytes = this.maxCacheBytes) {
    let fd
    try {
      const link = fs.lstatSync(file)
      if (!link.isFile()) return { issue: 'io', damaged: true }
      if (foreignOwner(link)) return { unreadable: true }
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)
      fd = fs.openSync(file, flags)
      const st = fs.fstatSync(fd)
      // ino-ok: Compare the opened object with the path before reading.
      if (!st.isFile() || st.dev !== link.dev || st.ino !== link.ino) return { issue: 'io' }
      if (foreignOwner(st)) return { unreadable: true }
      if (st.size > maxBytes) return { issue: 'oversized' }
      if (st.nlink <= 1 && (st.mode & 0o7777) !== 0o600) {
        try { fs.fchmodSync(fd, 0o600) } catch { /* best effort */ }
      }
      const before = fs.fstatSync(fd, { bigint: true })
      if (Number(before.size) !== st.size || foreignOwner(before)) return { issue: 'io' }
      const stamp = cacheStamp(before)
      const buffer = Buffer.alloc(st.size)
      let offset = 0
      while (offset < buffer.length) {
        const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) return { issue: 'io' }
        offset += bytesRead
      }
      if (stamp !== cacheStamp(fs.fstatSync(fd, { bigint: true }))) return { issue: 'io' }
      return { raw: buffer.toString('utf8'), stamp }
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return error?.code === 'ENOENT' && fd === undefined ? {} : { issue: 'io' }
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd) } catch { /* best effort */ }
    }
  }

  #readJsonWithBackup(primaryFile) {
    const external = primaryFile === this.externalCacheFile
    let damaged = false, denied = false, issue = ''
    let partial, stamp
    for (const file of [primaryFile, `${primaryFile}.bak`]) {
      const primary = file === primaryFile
      const result = this.#readCacheFile(file)
      if (primary) stamp = result.stamp
      if (result.unreadable) denied = true
      if (result.issue) issue ||= result.issue
      if (result.damaged) damaged = true
      if (result.raw === undefined) continue
      let data
      try { data = JSON.parse(result.raw) } catch { /* check the backup */ }
      if (!validIndex(data, external)) {
        damaged = true
        continue
      }
      if (data.v > (external ? EXTERNAL_INDEX_VERSION : INDEX_VERSION)) {
        return { data, damaged, denied, issue, stamp }
      }
      const broken = []
      for (const id of external ? EXTERNAL_SOURCE_IDS : ['dsh']) {
        const files = (external ? data[id] : data)?.files
        if (external && id in data && !isPlainObject(files)) {
          broken.push([id])
          continue
        }
        if (!files) continue
        for (const [file, rec] of Object.entries(files)) {
          if (usableRecord(rec, id)) continue
          broken.push([id, file, rec?.id])
          files[file] = null
        }
      }
      if (broken.length) damaged = true
      if (partial) {
        for (const [id, file, oldId] of partial.broken) {
          if (file === undefined) {
            if (isPlainObject(data[id]?.files)) partial.data[id] = data[id]
            continue
          }
          const candidates = (external ? data[id] : data)?.files
          const backup = candidates && Object.hasOwn(candidates, file) ? candidates[file] : null
          if (!backup || (typeof oldId === 'string' && oldId && oldId !== backup.id)) continue
          const target = external ? partial.data[id] : partial.data
          target.files[file] = backup
        }
        break
      }
      if (primary && broken.length) {
        partial = { data, broken }
        continue
      }
      return { data, damaged: damaged || !primary, denied, issue, primaryBody: primary ? result.raw : undefined, stamp }
    }
    return { data: partial?.data, damaged, denied, issue, stamp }
  }

  #readExternalConfig() {
    this.configPayload = undefined
    // Only an absent choice permits an environment default. A config we
    // cannot read may contain an explicit refusal.
    const unavailable = issue => {
      this.configIssue = issue
      return { consent: 'declined', sources: {} }
    }
    try {
      if (!this.#cacheInsideHome()) return unavailable(this.cacheDirDenied ? 'owner' : 'io')
      const result = this.#readCacheFile(this.externalConfigFile, Math.min(this.maxCacheBytes, CONFIG_LIMIT))
      this.configStamp = result.stamp
      this.configIssue = ''
      if (result.unreadable) return unavailable('owner')
      if (result.issue) return unavailable(result.issue)
      if (result.raw === undefined) return null
      const data = JSON.parse(result.raw)
      if (!isPlainObject(data) || data.v !== EXTERNAL_CONFIG_VERSION) {
        return unavailable(data?.v > EXTERNAL_CONFIG_VERSION ? 'newer' : 'damaged')
      }
      if (![null, 'declined', 'granted'].includes(data.consent) || !isPlainObject(data.sources)) return unavailable('damaged')
      for (const id of EXTERNAL_SOURCE_IDS) {
        const entry = data.sources[id]
        if (entry === undefined) continue
        if (!isPlainObject(entry) || typeof entry.enabled !== 'boolean'
          || (entry.dir !== undefined && typeof entry.dir !== 'string')) return unavailable('damaged')
      }
      this.configPayload = result.raw
      return data
    } catch {
      return unavailable('damaged')
    }
  }

  #writeExternalConfig(lock) {
    try {
      if (this.configIssue && this.configIssue !== 'damaged') return false
      const payload = JSON.stringify({
        v: EXTERNAL_CONFIG_VERSION,
        consent: this.externalConsent,
        sources: Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) => {
          const { enabled, customDir } = this.externalSettings[id]
          return [id, { enabled, dir: customDir }]
        })),
      })
      if (payload === this.configPayload) return this.#fileStamp(this.externalConfigFile) === this.configStamp
      if (Buffer.byteLength(payload) > Math.min(this.maxCacheBytes, CONFIG_LIMIT)) return false
      const tmp = `${this.externalConfigFile}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`
      let created = false
      try {
        writePrivateFile(tmp, payload)
        created = true
        if (!this.#cacheInsideHome() || !this.#touchLock(lock) || this.#fileStamp(this.externalConfigFile) !== this.configStamp) {
          throw new Error('client settings changed during save')
        }
        fs.renameSync(tmp, this.externalConfigFile)
        created = false
        syncParent(this.externalConfigFile)
        this.configPayload = payload
        this.configIssue = ''
        this.configStamp = this.#fileStamp(this.externalConfigFile)
      } catch (error) {
        if (created) try { fs.unlinkSync(tmp) } catch { /* ignore */ }
        throw error
      }
      return true
    } catch {
      return false
    }
  }

  #loadExternalCache(sources = EXTERNAL_SOURCE_IDS.filter(id => this.externalSettings[id].enabled)) {
    try {
      if (!this.#cacheInsideHome()) return
      const { data, damaged, denied, issue } = this.#readJsonWithBackup(this.externalCacheFile)
      this.externalCacheDenied = denied
      this.externalCacheNewer = false
      this.externalCacheIssue = issue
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
        const empty = rt.records.size === 0
        for (const [file, raw] of Object.entries(bucket.files)) {
          if (!isUnder(file, [rt.dir])) continue
          const restored = restoreExternalRecord(source, raw)
          if (restored === undefined) {
            rt.cacheDropped += 1
            continue
          }
          // Re-enabling a client may find a newer snapshot from another host.
          const local = rt.records.get(file)
          if (local && mergeExternalRecords(source, { [file]: local }, { [file]: raw }, rt.ownership)[file] === local) continue
          rt.records.set(file, restored)
          rt.ownership.set(file, savedRevision(restored))
        }
        const moved = this.#dedupeExternalSessions(source)
        if (moved) this.externalDirty = true
        this.#checkRetainedResponses(rt)
        rt.restoredSnapshot = empty && !moved && !damaged && !rt.cacheDropped && !rt.cacheOverlap
          && typeof bucket.assignment === 'string' && bucket.assignment === assignmentStamp(source, rt.dir, bucket.files)
        rt.needsDedupe = !rt.restoredSnapshot
      }
    } catch {
      // Corrupt external cache: rescan on refresh().
    }
  }

  // An explicit refresh can retry a repaired directory or index. Merge
  // history with events received while storage was inaccessible.
  #retryStorage() {
    const local = this.cacheDirDenied || this.cacheDenied || this.cacheNewer || this.cacheIssue
    const external = this.hasEnabledExternalSources()
      && (this.cacheDirDenied || this.externalCacheDenied || this.externalCacheNewer || this.externalCacheIssue)
    if ((!local && !external) || !this.#cacheInsideHome()) return false
    this.cacheDirDenied = false
    if (local) {
      this.#load(true)
      this.#invalidateVerification('dsh')
    }
    if (external) {
      this.syncExternalSettings()
      if (!this.hasEnabledExternalSources()) return true
      this.#loadExternalCache()
      this.externalDirty = true
      for (const id of EXTERNAL_SOURCE_IDS) if (this.externalSettings[id].enabled) this.#invalidateVerification(id)
      this.#rebuild()
    }
    return true
  }

  #load(recover = false) {
    try {
      if (!this.#cacheInsideHome()) {
        this.cacheDamaged = true
        return
      }
      const { data, damaged, denied, issue } = this.#readJsonWithBackup(this.file)
      this.cacheIssue = issue
      this.cacheDamaged = damaged
      this.cacheDenied = denied
      this.cacheNewer = false
      this.cacheDropped = 0
      try {
        const fd = fs.openSync(this.dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
        try {
          const st = fs.fstatSync(fd)
          if (st.isDirectory() && !foreignOwner(st) && (st.mode & 0o7777) !== 0o700) fs.fchmodSync(fd, 0o700)
        } finally { fs.closeSync(fd) }
      } catch { /* best effort */ }
      if (!isPlainObject(data)) return
      if (Number.isInteger(data.v) && data.v > INDEX_VERSION) {
        this.cacheNewer = true
        return
      }
      if (![INDEX_VERSION, 10, 9, 8, 7, 6].includes(data?.v)) return
      if (!isPlainObject(data.files)) return
      const merged = recover ? this.#mergedCache(data) : null
      for (const [file, rec] of Object.entries(merged?.files ?? data.files)) {
        if (rec === this.records.get(file)) continue
        const restored = restoreRecord(rec)
        if (restored === undefined) {
          this.cacheDropped += 1
          continue
        }
        restored.tzOffset = data.v >= 10 && Number.isFinite(rec.tzOffset) ? rec.tzOffset : NO_TZ
        recoverGroupedInput(restored)
        if (rec.coverageStamp === coverageStamp(restored)) restored.coverageStamp = rec.coverageStamp
        this.records.set(file, restored)
      }
      const retries = merged?.retries ?? mergeRetryMarks(data)
      if (merged || (data.v >= 7 && isPlainObject(data.pending))) {
        const restored = merged ?? mergePending({}, data, new Map(), retries)
        this.pending.clear()
        this.superseded.clear()
        for (const [id, list] of Object.entries(restored.pending)) this.pending.set(id, list)
        for (const [id, list] of Object.entries(restored.superseded)) this.superseded.set(id, list)
      }
      this.retryMarks = retries.all
      this.closedSlots.clear()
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
      for (const dir of [homeReal, path.dirname(this.dir), this.dir]) {
        const stat = fs.statSync(dir, { throwIfNoEntry: false })
        if (stat && foreignOwner(stat)) {
          this.cacheDirDenied = true
          return false
        }
      }
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') this.cacheDirDenied = true
      return false
    }
    if (homeReal === path.parse(homeReal).root || isPseudoFsPath(homeReal)) return false
    let probe = path.resolve(this.dir)
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        const real = fs.realpathSync(probe)
        if (depth === 0 && (real === homeReal || real === fs.realpathSync(path.dirname(probe)))) return false
        return real === homeReal || real.startsWith(homeReal + path.sep)
      } catch (error) {
        if (error?.code !== 'ENOENT') return false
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

  #cacheStatus() {
    return [this.cacheIssue, this.externalCacheIssue, this.cacheLocked, this.externalCacheLocked,
      this.cacheDirDenied, this.cacheDenied, this.externalCacheDenied, this.cacheNewer, this.externalCacheNewer,
      this.cacheDamaged, this.cacheDropped].join('|')
  }

  #save() {
    if (this.savePromise !== undefined) {
      this.#scheduleSave()
      return
    }
    const before = this.#cacheStatus()
    this.savePromise = this.#saveAsync().catch(() => {
      this.cacheIssue = 'io'
    }).finally(() => {
      this.savePromise = undefined
      if (before !== this.#cacheStatus()) this.#emit('storage')
    })
  }

  async #saveAsync() {
    if (!this.#cacheInsideHome() || !this.#ensureCacheDir() || !this.#cacheInsideHome()) {
      if (!this.cacheDirDenied) this.cacheIssue = 'io'
      return false
    }
    let ok = true
    if (!this.cacheDenied && !this.cacheNewer) {
      ok = await this.#saveFileAsync(this.file, (lock) => this.#writeCache(lock))
    }
    if (this.externalDirty && this.hasEnabledExternalSources() && !this.externalCacheDenied && !this.externalCacheNewer && !this.disposed) {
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
        this[targetFile === this.file ? 'cacheLocked' : 'externalCacheLocked'] = true
        return false
      }
      if (Date.now() >= deadline) {
        this[targetFile === this.file ? 'cacheLocked' : 'externalCacheLocked'] = true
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
        this[targetFile === this.file ? 'cacheLocked' : 'externalCacheLocked'] = true
        return false
      }
      if (Date.now() >= deadline) {
        this[targetFile === this.file ? 'cacheLocked' : 'externalCacheLocked'] = true
        return false
      }
      sleepSync(SAVE_LOCK_RETRY_MS)
    }
  }

  #acquireLock(targetFile = this.file) {
    const file = `${targetFile}.lock`
    const uid = process.geteuid?.() ?? process.getuid?.()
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
      if (foreignOwner(st) || lockIdOf(st) !== lock.id) return false
      fs.unlinkSync(lock.file)
      return true
    } catch {
      return false
    }
  }

  #touchLock(lock) {
    try {
      const st = fs.lstatSync(lock.file, { bigint: true })
      if (!st.isFile() || foreignOwner(st) || lockIdOf(st) !== lock.id) return false
      const now = new Date()
      try { fs.lutimesSync(lock.file, now, now) } catch { /* optional on Android */ }
      return true
    } catch {
      return false
    }
  }

  #fileStamp(file) {
    return cacheStamp(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }))
  }

  // A healthy primary bypasses the backup on load. A later save must still
  // protect a backup written by a different user or a newer plugin.
  #canRotateBackup(target, backup) {
    const stamp = this.#fileStamp(backup)
    if (!stamp || stamp === this.checkedBackups.get(backup)) return true
    const prior = this.#readCacheFile(backup)
    const external = target === this.externalCacheFile
    if (prior.unreadable) {
      this[external ? 'externalCacheDenied' : 'cacheDenied'] = true
      return false
    }
    if (prior.issue) {
      this[external ? 'externalCacheIssue' : 'cacheIssue'] = prior.issue
      return false
    }
    let data
    try { data = JSON.parse(prior.raw) } catch { /* replace a damaged backup */ }
    const version = data?.v
    if (Number.isInteger(version) && version > (external ? EXTERNAL_INDEX_VERSION : INDEX_VERSION)) {
      this[external ? 'externalCacheNewer' : 'cacheNewer'] = true
      return false
    }
    if (validIndex(data, external)) this.checkedBackups.set(backup, prior.stamp)
    return true
  }

  // Leave the primary visible until the final rename. A private hard link
  // avoids copying a potentially large index on every save.
  #stageBackup(target, staged, before) {
    if (before.nlink === 1n && (before.mode & 0o7777n) === 0o600n) {
      try {
        fs.linkSync(target, staged)
        return true
      } catch (error) {
        if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'EINVAL'].includes(error?.code)) throw error
      }
    }
    const current = this.#readCacheFile(target)
    if (current.raw === undefined || current.stamp !== cacheStamp(before)) throw new Error('cache changed')
    writePrivateFile(staged, current.raw)
    return false
  }

  #atomicReplace(targetFile, primaryBody, body, lock, stamp) {
    const field = targetFile === this.file ? 'cacheIssue' : 'externalCacheIssue'
    if (Buffer.byteLength(body) > this.maxCacheBytes) {
      this[field] = 'oversized'
      return false
    }
    const tmp = `${targetFile}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`
    const staged = tmp + '.bak.tmp'
    let created = false, stagedBackup = false, candidate
    const conflict = () => {
      this[targetFile === this.file ? 'cacheLocked' : 'externalCacheLocked'] = true
      return false
    }
    try {
      const backup = targetFile + '.bak'
      // An idle restart should not rotate away the previous distinct snapshot.
      if (primaryBody === body) {
        if (!this.#canRotateBackup(targetFile, backup)) return false
        const checked = this.checkedBackups.get(backup)
        if (checked && this.#fileStamp(backup) === checked) {
          const current = fs.lstatSync(targetFile, { bigint: true, throwIfNoEntry: false })
          if (cacheStamp(current) !== stamp || !this.#touchLock(lock)) return conflict()
          if (current.nlink === 1n) return true
        }
      }
      writePrivateFile(tmp, body)
      created = true
      if (!this.#cacheInsideHome() || !this.#touchLock(lock)) return conflict()
      if (primaryBody !== undefined) {
        const before = fs.lstatSync(targetFile, { bigint: true, throwIfNoEntry: false })
        if (!before || cacheStamp(before) !== stamp) return conflict()
        const linked = this.#stageBackup(targetFile, staged, before)
        stagedBackup = true
        candidate = fs.lstatSync(staged, { bigint: true })
        if (linked) {
          if (!sameIndexFile(before, candidate)) return conflict()
          stamp = cacheStamp(candidate)
        }
        if (!this.#canRotateBackup(targetFile, backup)) return false
        if (!this.#cacheInsideHome() || !this.#touchLock(lock) || this.#fileStamp(targetFile) !== stamp) return conflict()
        fs.renameSync(staged, backup)
        stagedBackup = false
        const current = fs.lstatSync(targetFile, { bigint: true, throwIfNoEntry: false })
        if (!sameIndexFile(before, current) || !this.#touchLock(lock)) return conflict()
      } else if (this.#fileStamp(targetFile) !== stamp) return conflict()
      fs.renameSync(tmp, targetFile)
      created = false
      syncParent(targetFile)
      if (candidate) {
        this.checkedBackups.delete(backup)
        try {
          const saved = fs.lstatSync(backup, { bigint: true })
          if (sameIndexFile(candidate, saved)) this.checkedBackups.set(backup, cacheStamp(saved))
        } catch { /* Recheck the backup at the next save. */ }
      }
      return true
    } catch {
      this[field] = 'io'
      return false
    } finally {
      if (created) try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      if (stagedBackup) try { fs.unlinkSync(staged) } catch { /* ignore */ }
    }
  }

  #mergedCache(disk) {
    const files = Object.create(null)
    for (const [file, rec] of this.records) if (rec.alias !== true) files[file] = rec
    const pending = Object.create(null)
    for (const id of this.pending.keys()) pending[id] = this.#unflushed(id)
    const mergedFiles = mergeRecords(files, disk)
    const settledSeq = new Map()
    for (const raw of Object.values(mergedFiles)) {
      if (!isPlainObject(raw)) continue
      const id = normalizeSessionId(typeof raw.id === 'string' ? raw.id : '')
      if (id === '') continue
      const seq = settledThrough(raw)
      if (seq > (settledSeq.get(id) ?? -1)) settledSeq.set(id, seq)
    }
    const retries = mergeRetryMarks(disk, this.retryMarks, settledSeq)
    const { pending: mergedPending, superseded } = mergePending(pending, disk, settledSeq, retries)
    return { files: mergedFiles, pending: mergedPending, superseded, retries }
  }

  #writeCache(lock) {
    const { data: disk, denied, primaryBody, issue, stamp } = this.#readJsonWithBackup(this.file)
    this.cacheIssue = issue
    if (issue) return false
    if (denied) {
      this.cacheDenied = true
      return false
    }
    if (disk?.v > INDEX_VERSION) {
      this.cacheNewer = true
      return false
    }
    const { files: mergedFiles, pending: mergedPending, superseded, retries } = this.#mergedCache(disk)
    const body = JSON.stringify({
      v: INDEX_VERSION,
      files: stampRecords(mergedFiles),
      pending: mergedPending,
      superseded,
      slots: slotsForPending(mergedPending, retries),
      closedSlots: retries.closed,
      retryMarks: retries.marks,
      retryHistory: retries.history,
    })
    if (!this.#atomicReplace(this.file, primaryBody, body, lock, stamp)) return false
    this.cacheDamaged = false
    this.cacheLocked = false
    this.cacheDropped = 0
    return true
  }

  #writeExternalCache(lock) {
    const { data: disk, denied, primaryBody, issue, stamp } = this.#readJsonWithBackup(this.externalCacheFile)
    this.externalCacheIssue = issue
    if (issue) return false
    this.externalCacheDenied = denied
    if (denied) return false
    if (disk?.v > EXTERNAL_INDEX_VERSION) {
      this.externalCacheNewer = true
      return false
    }
    const payload = { v: EXTERNAL_INDEX_VERSION }
    for (const source of EXTERNAL_SOURCE_IDS) {
      const rt = this.external.get(source)
      const diskFiles = isPlainObject(disk?.[source]) ? disk[source].files : undefined
      if (!this.externalSettings[source].enabled) {
        payload[source] = { files: isPlainObject(diskFiles) ? diskFiles : {} }
        continue
      }
      const mine = Object.create(null)
      for (const [file, rec] of rt.records) if (rec.alias !== true) mine[file] = rec
      const files = mergeExternalRecords(source, mine, diskFiles, rt.ownership)
      if (rt) {
        // Do not resurrect superseded duplicates during a concurrent cache merge.
        // Keep any newer version written by another instance.
        for (const [file, rec] of rt.records) {
          if (!rec.alias) continue
          const old = files[file]
          if (old && rt.ownership.get(file) === savedRevision(old)) delete files[file]
        }
      }
      const reconciled = source !== 'codex' && isPlainObject(diskFiles)
        ? reconcileExternalOwners(source, files, mine, diskFiles, rt.dir, this.unsavedResponses) : files
      payload[source] = { files: stampRecords(reconciled) }
      if (rt.scannedAt && !rt.needsDedupe && !rt.scanErrors && !rt.cacheOverlap && !rt.rootMissing
        && !rt.unavailable.length && !rt.ignored.size && !rt.failed.size
        && Object.keys(mine).every(file => reconciled[file] === mine[file])
        && Object.keys(reconciled).every(file => mine[file] || !isUnder(file, [rt.dir]))) {
        payload[source].assignment = assignmentStamp(source, rt.dir, reconciled)
      }
    }
    const body = externalCacheBody(payload, this.maxCacheBytes, this.externalSettings)
    if (!this.#atomicReplace(this.externalCacheFile, primaryBody, body, lock, stamp)) return false
    this.externalCacheLocked = false
    for (const source of EXTERNAL_SOURCE_IDS) {
      const rt = this.external.get(source)
      if (rt && this.externalSettings[source].enabled) {
        rt.cacheDamaged = false
        rt.cacheDropped = 0
        for (const [file, rec] of rt.records) {
          this.unsavedResponses.delete(rec.responseIds)
          if (payload[source].files[file] === rec) rt.ownership.set(file, savedRevision(rec))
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
