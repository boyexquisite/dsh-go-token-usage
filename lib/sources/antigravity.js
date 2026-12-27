// gen_metadata embeds ModelUsageStats in fields 1 → 4. Uncached input (2),
// cache write (4) and read (5) are disjoint. Output (3) includes fields 9/10.
// Parent fields 11/12 are durations. Resolve wall time from the step sharing
// response_id (7), then the conversation metadata or file modification time.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { normalizeUsageEvent, usableTime } from '../tally.js'
import {
  boundedResponseId, emptyExternalRecord, fileIdOf, foldExternalEvents,
  preferUsageSnapshot, resolveSourceDir, safeOpenPath, sourceRoot,
} from './common.js'

export const ANTIGRAVITY_PARSER_VERSION = 2
const DEFAULT_MAX_DB_BYTES = 256 * 1024 * 1024
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const MIN_TS_SEC = 1_577_836_800 // 2020-01-01T00:00:00Z
const MAX_TS_SEC = 4_102_444_800 // 2100-01-01T00:00:00Z
const MAX_PROTO_FIELDS = 100_000

// Normalize labels that changed between Antigravity releases.
export const ANTIGRAVITY_MODEL_ENUMS = Object.freeze({
  1525: 'Gemini Hydrogen (High)',
  1526: 'Gemini Hydrogen (Medium)',
  1527: 'Gemini Hydrogen (Low)',
  1533: 'Gemini Neon (Medium)',
  1535: 'Gemini Neon (XHigh)',
})

/** Cached dynamic import of `node:sqlite` so hosts without it degrade cleanly. */
let sqliteModulePromise

async function loadSqlite() {
  if (sqliteModulePromise === undefined) {
    sqliteModulePromise = import('node:sqlite')
      .then((mod) => (typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null))
      .catch(() => null)
  }
  return sqliteModulePromise
}

/**
 * Resolve the Antigravity conversations directory.
 * Precedence: explicit `dir` → `home/conversations` → `DSH_TOKEN_USAGE_ANTIGRAVITY_DIR` →
 * `ANTIGRAVITY_APP_DATA_DIR/conversations` → `~/.gemini/antigravity-cli/conversations`.
 * @param {{ dir?: string, home?: string, env?: Record<string, string | undefined> }} [options]
 */
export function resolveAntigravityDir(options = {}) {
  return resolveSourceDir({
    explicitDir: options.dir,
    explicitHome: options.home,
    envDir: 'DSH_TOKEN_USAGE_ANTIGRAVITY_DIR',
    envHome: 'ANTIGRAVITY_APP_DATA_DIR',
    homeSubdir: 'conversations',
    defaultParts: ['.gemini', 'antigravity-cli', 'conversations'],
    env: options.env,
  })
}

/**
 * Discover `.db` conversation files under `rootDir`, capturing both the main `.db`
 * and optional `-wal` companion stat stamps so incremental scans notice live WAL
 * writes before SQLite checkpoints them back into the main file.
 */
export async function discoverAntigravityDbs(rootDir, signal = undefined) {
  const { real, failure } = await sourceRoot(rootDir)
  if (failure) return failure
  let entries
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true })
  } catch {
    return { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  }
  const unique = new Map()
  const unavailable = []
  for (const entry of entries) {
    if (signal?.aborted) break
    if (!entry.name.endsWith('.db')) continue
    let file = path.join(rootDir, entry.name)
    let target = file
    let st
    try {
      if (entry.isSymbolicLink()) {
        target = safeOpenPath(file, rootDir)
        if (target.endsWith('.db')) file = path.join(rootDir, path.relative(real, target))
      }
      st = await fsp.stat(target)
    } catch {
      unavailable.push(file)
      continue
    }
    if (!st.isFile()) {
      unavailable.push(file)
      continue
    }
    // Check companion WAL file so active conversations trigger incremental rescans.
    let walSize = -1
    let walMtimeMs = 0
    let walCtimeMs = -1
    try {
      const walSt = await fsp.lstat(`${target}-wal`)
      if (!walSt.isFile()) {
        unavailable.push(file)
        continue
      }
      walSize = walSt.size
      walMtimeMs = walSt.mtimeMs
      walCtimeMs = walSt.ctimeMs > 0 ? walSt.ctimeMs : 0
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        unavailable.push(file)
        continue
      }
    }
    const fileKey = fileIdOf(st)
    const key = st.nlink > 1 && fileKey ? fileKey : file
    const prior = unique.get(key)
    if (prior && (prior.walSize > walSize || (prior.walSize === walSize && prior.file <= file))) continue
    unique.set(key, {
      file,
      fileKey,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs > 0 ? st.ctimeMs : 0,
      walSize,
      walMtimeMs,
      walCtimeMs,
    })
  }
  const files = [...unique.values()]
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return { files, rootMissing: false, rootError: false, unavailable }
}


/**
 * Decode a single Protobuf varint using BigInt to avoid 32-bit JS bitshift overflow.
 * Returns `{ value: bigint, next: number }`.
 */
function readVarint(buf, offset) {
  let result = 0n
  let shift = 0n
  let pos = offset
  for (let i = 0; i < 10; i += 1) {
    if (pos >= buf.length) throw new Error('protobuf: truncated varint')
    const byte = buf[pos]
    pos += 1
    if (i === 9 && byte > 1) throw new Error('protobuf: varint too long')
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: result, next: pos }
    shift += 7n
  }
  throw new Error('protobuf: varint too long')
}

/**
 * Parse a Protobuf binary message into `Map<fieldNumber, Array<{ wire: number, value: bigint | Uint8Array }>>`.
 * Validates every offset and wire type strictly so corrupt blobs fail cleanly.
 * @param {Uint8Array} buf
 */
export function parseProtobuf(buf) {
  /** @type {Map<number, Array<{ wire: number, value: bigint | Uint8Array }>>} */
  const fields = new Map()
  let pos = 0
  let count = 0
  while (pos < buf.length) {
    count += 1
    if (count > MAX_PROTO_FIELDS) throw new Error('protobuf: too many fields')
    const tag = readVarint(buf, pos)
    pos = tag.next
    const wire = Number(tag.value & 7n)
    const fieldNumber = Number(tag.value >> 3n)
    if (fieldNumber <= 0 || fieldNumber > 0x1fffffff) {
      throw new Error('protobuf: invalid field number')
    }
    /** @type {bigint | Uint8Array} */
    let value
    if (wire === 0) {
      const v = readVarint(buf, pos)
      pos = v.next
      value = v.value
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error('protobuf: truncated 64-bit field')
      value = buf.subarray(pos, pos + 8)
      pos += 8
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      pos = len.next
      const n = Number(len.value)
      if (!Number.isSafeInteger(n) || n < 0 || pos + n > buf.length) {
        throw new Error('protobuf: truncated length-delimited field')
      }
      value = buf.subarray(pos, pos + n)
      pos += n
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error('protobuf: truncated 32-bit field')
      value = buf.subarray(pos, pos + 4)
      pos += 4
    } else {
      throw new Error(`protobuf: unsupported wire type ${wire}`)
    }
    let list = fields.get(fieldNumber)
    if (list === undefined) fields.set(fieldNumber, (list = []))
    list.push({ wire, value })
  }
  return fields
}

// Singular protobuf fields use the last occurrence. Reject an unexpected
// counter wire type instead of silently interpreting it as a reported zero.
const scalar = (fields, num) => {
  const item = fields.get(num)?.at(-1)
  if (!item) return undefined
  if (item.wire !== 0 || item.value > BigInt(Number.MAX_SAFE_INTEGER)) return -1
  return Number(item.value)
}

const bytesField = (fields, num) => {
  const item = fields.get(num)?.at(-1)
  if (item?.wire !== 2) return undefined
  return /** @type {Uint8Array} */ (item.value)
}

const stringField = (fields, num) => {
  const bytes = bytesField(fields, num)
  if (!bytes?.length) return ''
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8').trim()
}

/** Decode a `google.protobuf.Timestamp` message `{ 1: seconds, 2: nanos }` to epoch ms. */
function parseProtoTimestamp(buf) {
  if (!(buf instanceof Uint8Array) || buf.length < 2 || buf.length > 32) return 0
  let fields
  try {
    fields = parseProtobuf(buf)
  } catch {
    return 0
  }
  const sec = scalar(fields, 1)
  if (sec === undefined || sec < MIN_TS_SEC || sec > MAX_TS_SEC) return 0
  const nanos = scalar(fields, 2) ?? 0
  if (nanos < 0 || nanos >= 1_000_000_000) return 0
  const ms = sec * 1000 + Math.floor(nanos / 1_000_000)
  return usableTime(ms) ? ms : 0
}

// Unknown enums fall back to the embedded display label (21) or model ID (19).
export function resolveAntigravityModelName(enumId, displayLabel, modelId) {
  const known = Number.isInteger(enumId) && Object.hasOwn(ANTIGRAVITY_MODEL_ENUMS, enumId)
    ? ANTIGRAVITY_MODEL_ENUMS[enumId]
    : ''
  const cleanLabel = typeof displayLabel === 'string' ? displayLabel.trim() : ''
  const cleanId = typeof modelId === 'string' ? modelId.trim() : ''
  if (known !== '') return known
  if (cleanLabel !== '') return cleanLabel
  if (cleanId !== '') return cleanId
  if (Number.isInteger(enumId) && enumId > 0) return `model-${enumId}`
  return 'unknown'
}

/** Parse one `ModelUsageStats` protobuf message (field 4 of gen_metadata.field1). */
export function parseModelUsageStats(buf) {
  const fields = parseProtobuf(buf)
  const modelEnum = scalar(fields, 1) ?? 0
  const input = scalar(fields, 2) ?? 0
  const outputRaw = scalar(fields, 3) ?? 0
  const cacheWrite = scalar(fields, 4) ?? 0
  const cacheRead = scalar(fields, 5) ?? 0
  const responseId = stringField(fields, 7)
  const thinking = scalar(fields, 9) ?? 0
  const responseOut = scalar(fields, 10) ?? 0

  if ((fields.has(7) && fields.get(7).at(-1).wire !== 2)
    || [modelEnum, input, outputRaw, cacheWrite, cacheRead, thinking, responseOut].some((n) => n < 0)) {
    return { rejected: true }
  }
  const output = outputRaw > 0 ? outputRaw : (thinking + responseOut)
  return {
    rejected: false,
    modelEnum,
    input,
    output,
    cacheWrite,
    cacheRead,
    thinking,
    responseOut,
    responseId,
  }
}

/** Verify regular file, companion WAL/SHM safety, bounded size, and SQLite header magic before opening. */
function verifySqliteFile(file, rootDir, maxDbBytes) {
  const target = safeOpenPath(file, rootDir)
  const flags = fs.constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : ((fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)))
  const fd = fs.openSync(target, flags)
  let before
  let walMode = false
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw new Error('antigravity: db is not a regular file')
    if (st.size === 0) throw new Error('antigravity: empty db')
    if (st.size > maxDbBytes) throw new Error('antigravity: db too large')
    const header = Buffer.alloc(20)
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0)
    if (bytesRead < header.length || !header.subarray(0, 16).equals(SQLITE_MAGIC)) {
      throw new Error('antigravity: not a SQLite database')
    }
    before = st
    walMode = header[18] === 2 && header[19] === 2
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
  let walBytes = 0
  let hasShm = false
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const companion = `${target}${suffix}`
    let cst
    try {
      cst = fs.lstatSync(companion)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw error
    }
    if (cst.isSymbolicLink() || !cst.isFile()) {
      throw new Error(`antigravity: unsafe sqlite ${suffix} companion`)
    }
    if (suffix === '-wal') walBytes = cst.size
    if (suffix === '-shm') hasShm = true
  }
  if (before.size + walBytes > maxDbBytes) throw new Error('antigravity: db+wal too large')
  // Opening a detached WAL normally creates a shared index in the source
  // directory. Wait for its owner instead of writing there or ignoring data.
  if (walMode && walBytes && !hasShm) {
    throw Object.assign(new Error('antigravity: incomplete WAL pair'), { code: 'WAL_PENDING' })
  }
  return { target, before, idleWal: walMode && !walBytes }
}

// An immutable connection sees only the checkpoint. A writer may have
// opened a new WAL without touching the database itself during the read.
function unchangedCheckpoint(target, before) {
  const after = fs.lstatSync(target)
  const wal = fs.lstatSync(target + '-wal', { throwIfNoEntry: false })
  return (!wal || (wal.isFile() && wal.size === 0))
    && after.isFile() && after.size === before.size && after.mtimeMs === before.mtimeMs
    && after.ctimeMs === before.ctimeMs && fileIdOf(before) === fileIdOf(after)
}

export function pendingDatabaseRead(error) {
  // SQLite extended error codes retain SQLITE_BUSY or SQLITE_LOCKED in the low byte.
  return error?.code === 'WAL_PENDING' || (error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255))
}

/**
 * Parse one Antigravity `.db` conversation database strictly read-only.
 * @param {string} file
 * @param {{
 *   rootDir?: string,
 *   maxDbBytes?: number,
 *   signal?: AbortSignal,
 *   fallbackTime?: number,
 *   skipResponseIds?: Set<string>,
 * }} [options]
 */
export async function parseAntigravityDb(file, options = {}) {
  const DatabaseSync = await loadSqlite()
  options.signal?.throwIfAborted()
  if (DatabaseSync === null) {
    throw Object.assign(new Error('antigravity: node:sqlite unavailable'), { code: 'NO_SQLITE' })
  }
  const rootDir = options.rootDir ?? path.dirname(file)
  const maxDbBytes = options.maxDbBytes ?? DEFAULT_MAX_DB_BYTES
  const { target, before, idleWal } = verifySqliteFile(file, rootDir, maxDbBytes)
  const fallbackTime = usableTime(options.fallbackTime) ? options.fallbackTime : before.mtimeMs
  const skipResponseIds = options.skipResponseIds

  const rec = emptyExternalRecord('antigravity')
  rec.parserVersion = ANTIGRAVITY_PARSER_VERSION
  /** @type {import('../tally.js').NormalizedUsageEvent[]} */
  const events = []
  const responsePositions = new Map()
  let sessionId = path.basename(file, '.db')
  let conversationTime = 0
  const location = idleWal ? pathToFileURL(target).href + '?mode=ro&immutable=1' : target
  // DatabaseSync blocks the host while waiting. Retry lock contention on the next scan.
  const db = new DatabaseSync(location, { readOnly: true })
  let nextYield = performance.now() + 12
  let rows = 0
  const pauseDue = () => (++rows % 1024 === 0 || performance.now() >= nextYield)
  const pause = async () => {
    await yieldToHost()
    options.signal?.throwIfAborted()
    nextYield = performance.now() + 12
  }

  try {
    // The timestamp lookup and token counts must use the same WAL snapshot.
    db.exec('BEGIN')
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    const tables = new Set(tableRows.map((r) => String(r.name)))
    if (!tables.has('gen_metadata')) throw new Error('antigravity: missing usage table')

    // 1. Conversation / session ID from trajectory_meta (fallback to filename).
    if (tables.has('trajectory_meta')) {
      try {
        const names = new Set(db.prepare('PRAGMA table_info(trajectory_meta)').all().map(col => col.name))
        const ids = ['cascade_id', 'trajectory_id'].filter(name => names.has(name))
        const meta = ids.length ? db.prepare('SELECT ' + ids.join(', ') + ' FROM trajectory_meta LIMIT 1').get() : null
        const cid = typeof meta?.cascade_id === 'string' && meta.cascade_id.trim() !== ''
          ? meta.cascade_id.trim()
          : (typeof meta?.trajectory_id === 'string' ? meta.trajectory_id.trim() : '')
        if (cid !== '') sessionId = cid
      } catch (error) {
        if (pendingDatabaseRead(error)) throw error
        // Optional metadata table: filename fallback is sufficient.
      }
    }

    // 2. Conversation-level fallback timestamp from trajectory_metadata_blob.
    if (tables.has('trajectory_metadata_blob')) {
      try {
        const rows = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 4').all()
        for (const row of rows) {
          if (!(row?.data instanceof Uint8Array)) continue
          let parsed
          try { parsed = parseProtobuf(row.data) } catch { continue }
          for (const fieldNum of [2, 1, 3]) {
            const bytes = bytesField(parsed, fieldNum)
            if (bytes === undefined) continue
            const ts = parseProtoTimestamp(bytes)
            if (ts > 0) {
              conversationTime = ts
              break
            }
          }
          if (conversationTime > 0) break
        }
      } catch (error) {
        if (pendingDatabaseRead(error)) throw error
        // Optional timestamp fallback.
      }
    }

    // 3. Per-call wall-clock timestamps from steps.metadata matched via response_id (mus.7).
    /** @type {Map<string, { ts: number, priority: number }>} */
    const ridToTime = new Map()
    if (tables.has('steps')) {
      try {
        const stepStmt = db.prepare('SELECT metadata FROM steps ORDER BY idx')
        const stepIter = typeof stepStmt.iterate === 'function' ? stepStmt.iterate() : stepStmt.all()
        for (const row of stepIter) {
          if (pauseDue()) await pause()
          const meta = row?.metadata
          if (!(meta instanceof Uint8Array) || meta.length === 0) continue
          let mf
          try {
            mf = parseProtobuf(meta)
          } catch {
            continue
          }
          const musBytes = bytesField(mf, 9)
          if (musBytes === undefined) continue
          let musFields
          try {
            musFields = parseProtobuf(musBytes)
          } catch {
            continue
          }
          const rid = boundedResponseId(stringField(musFields, 7))
          if (rid === '') continue
          // A later step may supply completed_at for a previously open call.
          const priority = ridToTime.get(rid)?.priority ?? 0
          for (const fieldNum of [8, 7, 6, 1]) {
            if (fieldNum <= priority) break
            const tsBytes = bytesField(mf, fieldNum)
            if (tsBytes === undefined) continue
            const ts = parseProtoTimestamp(tsBytes)
            if (ts > 0) {
              ridToTime.set(rid, { ts, priority: fieldNum })
              break
            }
          }
        }
      } catch (error) {
        if (pendingDatabaseRead(error)) throw error
        options.signal?.throwIfAborted()
        // Optional timestamps may be absent on older databases.
      }
    }

    // 4. Primary usage data: gen_metadata (`data -> field 1 -> field 4 ModelUsageStats`).
    const genStmt = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx')
    const genIter = typeof genStmt.iterate === 'function' ? genStmt.iterate() : genStmt.all()
    let lastValidTime = conversationTime || fallbackTime
    for (const row of genIter) {
      if (pauseDue()) await pause()
      const idx = Number(row?.idx)
      const data = row?.data
      if (!(data instanceof Uint8Array) || data.length === 0) {
        rec.partial = true
        continue
      }
      let top
      try {
        top = parseProtobuf(data)
      } catch {
        rec.partial = true
        continue
      }
      const entries = top.get(1)
      if (!entries || entries.length === 0) continue
      let subIndex = 0
      for (const entry of entries) {
        if (entries.length > 1 && pauseDue()) await pause()
        if (entry.wire !== 2) { rec.partial = true; continue }
        let f1
        try {
          f1 = parseProtobuf(/** @type {Uint8Array} */ (entry.value))
        } catch {
          rec.partial = true
          continue
        }
        const f1ModelEnum = scalar(f1, 3) ?? 0
        const modelId = stringField(f1, 19)
        const displayLabel = stringField(f1, 21)
        const statsEntries = f1.get(4)
        if (!statsEntries || statsEntries.length === 0) continue
        for (const statEntry of statsEntries) {
          if (statsEntries.length > 1 && pauseDue()) await pause()
          if (statEntry.wire !== 2) { rec.partial = true; continue }
          let mus
          try {
            mus = parseModelUsageStats(/** @type {Uint8Array} */ (statEntry.value))
          } catch {
            rec.partial = true
            continue
          }
          if (mus.rejected) {
            rec.partial = true
            continue
          }
          // Skip zero-usage entries (aborted/empty model invocations).
          if (mus.input === 0 && mus.output === 0 && mus.cacheRead === 0 && mus.cacheWrite === 0) {
            continue
          }
          const rid = boundedResponseId(mus.responseId)
          const matchedTime = rid !== '' ? (ridToTime.get(rid)?.ts ?? 0) : 0
          const timestamp = matchedTime > 0 ? matchedTime : lastValidTime
          if (matchedTime > 0) lastValidTime = matchedTime
          const model = resolveAntigravityModelName(mus.modelEnum || f1ModelEnum, displayLabel, modelId)
          const eventId = rid !== ''
            ? `antigravity:rid:${rid}`
            : `antigravity:row:${sessionId}:${Number.isInteger(idx) ? idx : 0}:${subIndex}`
          subIndex += 1
          const normalized = normalizeUsageEvent({
            source: 'antigravity',
            sessionId,
            eventId,
            timestamp,
            model,
            provider: 'antigravity',
            input: mus.input,
            output: mus.output,
            cacheRead: mus.cacheRead,
            cacheWrite: mus.cacheWrite,
            reasoning: mus.thinking,
            // Protobuf3 omits zero scalar fields, so cache_read_tokens being absent on
            // the first turn means 0 cache hits, not "cache counters unsupported".
            cacheCounters: true,
          })
          if (normalized === undefined) continue
          if ('rejected' in normalized) {
            rec.partial = true
            continue
          }
          if (rid !== '') {
            const position = responsePositions.get(rid)
            if (position !== undefined) {
              if (preferUsageSnapshot(normalized, events[position])) events[position] = normalized
              continue
            }
            responsePositions.set(rid, events.length)
          }
          events.push(normalized)
        }
      }
    }
  } finally {
    db.close()
    if (idleWal && !options.signal?.aborted && !unchangedCheckpoint(target, before)) {
      throw Object.assign(new Error('antigravity: database changed during scan'), { code: 'WAL_PENDING' })
    }
  }

  rec.id = sessionId
  rec.provider = 'antigravity'
  rec.rawEventCount = events.length
  rec.rawTokens = events.reduce((n, ev) => n + ev.total, 0)
  const skipped = new Set()
  for (const [id, position] of responsePositions) {
    if (skipResponseIds?.has(id)) {
      rec.skippedResponseIds.push(id)
      skipped.add(position)
    } else rec.responseIds.push(id)
  }
  const owned = skipped.size ? events.filter((_, i) => !skipped.has(i)) : events
  await foldExternalEvents(rec, owned, conversationTime || fallbackTime, options.signal)
  return { record: rec, events: owned }
}

/** Check whether the current Node runtime supports built-in `node:sqlite`. */
export async function hasBuiltinSqlite() {
  return (await loadSqlite()) !== null
}
