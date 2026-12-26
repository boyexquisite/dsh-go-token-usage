// Antigravity CLI conversation database source adapter.
//
// Reads `<ANTIGRAVITY_APP_DATA_DIR>/conversations/*.db` (default
// `~/.gemini/antigravity-cli/conversations`) strictly read-only, compatible with
// WAL mode and an actively running Antigravity client:
// - Uses Node's built-in `node:sqlite` (zero external dependencies); degrades
//   gracefully if the host Node build lacks `node:sqlite`.
// - Parses `gen_metadata` (`SELECT idx, data FROM gen_metadata ORDER BY idx`)
//   Protobuf payloads (`data -> field 1 -> field 4 ModelUsageStats`).
// - `cache_read_tokens` (field 5) and `cache_write_tokens` (field 4) are disjoint
//   from uncached `input_tokens` (field 2).
// - `thinking_output_tokens` (field 9) and `response_output_tokens` (field 10)
//   are already included inside `output_tokens` (field 3) and never double-counted.
// - Parent message fields 11 & 12 are response Duration protos (verified against
//   real DBs), not wall-clock timestamps; per-call wall-clock timestamps come from
//   `steps.metadata` matched by `ModelUsageStats.response_id` (field 7), falling
//   back to `trajectory_metadata_blob` and file mtime.
// - Never reads OAuth tokens, brain transcripts, or message text.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { isPseudoFsPath } from '../exec.js'
import { normalizeUsageEvent, usableTime } from '../tally.js'
import { emptyExternalRecord, foldNormalizedEvents, resolveSourceDir, safeOpenPath } from './common.js'

const DEFAULT_MAX_DB_BYTES = 256 * 1024 * 1024
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const MIN_TS_SEC = 1_577_836_800 // 2020-01-01T00:00:00Z
const MAX_TS_SEC = 4_102_444_800 // 2100-01-01T00:00:00Z
const MAX_PROTO_FIELDS = 100_000

/**
 * Known Antigravity model enum -> canonical display name mapping (verified on host
 * databases). Unknown future enums automatically fall back to protobuf field 21 /
 * field 19 from the record itself, then `model-<enum>`.
 */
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
export async function discoverAntigravityDbs(rootDir) {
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
  let entries
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true })
  } catch {
    return { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  }
  const files = []
  const unavailable = []
  for (const entry of entries) {
    if (!entry.name.endsWith('.db')) continue
    const file = path.join(rootDir, entry.name)
    let st
    try {
      st = await fsp.stat(file)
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
      const walSt = await fsp.stat(`${file}-wal`)
      if (walSt.isFile()) {
        walSize = walSt.size
        walMtimeMs = walSt.mtimeMs
        walCtimeMs = walSt.ctimeMs > 0 ? walSt.ctimeMs : 0
      }
    } catch {
      // No WAL file is normal for checkpointed/idle DBs.
    }
    files.push({
      file,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs > 0 ? st.ctimeMs : 0,
      walSize,
      walMtimeMs,
      walCtimeMs,
    })
  }
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return { files, rootMissing: false, rootError: false, unavailable }
}

// ── minimal bounded Protobuf wire-format decoder ────────────────────────────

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
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) {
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

const firstVarint = (fields, num) => {
  const list = fields.get(num)
  if (!list || list.length === 0 || list[0].wire !== 0) return undefined
  const v = /** @type {bigint} */ (list[0].value)
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) return -1
  return Number(v)
}

const firstBytes = (fields, num) => {
  const list = fields.get(num)
  if (!list || list.length === 0 || list[0].wire !== 2) return undefined
  return /** @type {Uint8Array} */ (list[0].value)
}

const firstString = (fields, num) => {
  const bytes = firstBytes(fields, num)
  if (bytes === undefined || bytes.length === 0) return ''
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
  const sec = firstVarint(fields, 1)
  if (sec === undefined || sec < MIN_TS_SEC || sec > MAX_TS_SEC) return 0
  const nanos = firstVarint(fields, 2) ?? 0
  if (nanos < 0 || nanos >= 1_000_000_000) return 0
  const ms = sec * 1000 + Math.floor(nanos / 1_000_000)
  return usableTime(ms) ? ms : 0
}

/**
 * Resolve a readable, consistent model name from Antigravity's protobuf fields.
 * Prefers the canonical enum map when the embedded display label is just a minor
 * historical variant (e.g. "Gemini 4 Neon (Medium)" vs "Gemini Neon (Medium)"),
 * while letting unknown future model enums automatically display their embedded
 * label (`field 21`) or model id (`field 19`).
 */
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
  const modelEnum = firstVarint(fields, 1) ?? 0
  const input = firstVarint(fields, 2) ?? 0
  const outputRaw = firstVarint(fields, 3) ?? 0
  const cacheWrite = firstVarint(fields, 4) ?? 0
  const cacheRead = firstVarint(fields, 5) ?? 0
  const responseId = firstString(fields, 7)
  const thinking = firstVarint(fields, 9) ?? 0
  const responseOut = firstVarint(fields, 10) ?? 0

  if ([modelEnum, input, outputRaw, cacheWrite, cacheRead, thinking, responseOut].some((n) => n < 0)) {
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
  let dbSize = 0
  let mtimeMs = 0
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw new Error('antigravity: db is not a regular file')
    if (st.size === 0) throw new Error('antigravity: empty db')
    if (st.size > maxDbBytes) throw new Error('antigravity: db too large')
    const header = Buffer.alloc(16)
    const bytesRead = fs.readSync(fd, header, 0, 16, 0)
    if (bytesRead < 16 || !header.equals(SQLITE_MAGIC)) {
      throw new Error('antigravity: not a SQLite database')
    }
    dbSize = st.size
    mtimeMs = st.mtimeMs
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
  // Guard SQLite WAL/SHM companions before DatabaseSync opens them synchronously:
  // reject symlinks, FIFOs/special files, and combined db+wal sizes above maxDbBytes.
  for (const suffix of ['-wal', '-shm']) {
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
    if (suffix === '-wal' && dbSize + cst.size > maxDbBytes) {
      throw new Error('antigravity: db+wal too large')
    }
  }
  return { target, mtimeMs }
}

/** Open an Antigravity SQLite DB strictly read-only, compatible with WAL mode. */
function openReadOnlyDb(DatabaseSync, target) {
  try {
    return new DatabaseSync(target, { readOnly: true, timeout: 500 })
  } catch (error) {
    // On read-only filesystems without a live WAL, SQLite may fail to create a
    // `-shm` index; retry with immutable=1 ONLY when no non-empty WAL exists.
    let hasLiveWal = false
    try {
      const walSt = fs.lstatSync(`${target}-wal`)
      hasLiveWal = !walSt.isSymbolicLink() && walSt.isFile() && walSt.size > 0
    } catch {
      hasLiveWal = false
    }
    if (hasLiveWal) throw error
    const uri = `file:${encodeURI(target).replaceAll('#', '%23').replaceAll('?', '%3F')}?mode=ro&immutable=1`
    return new DatabaseSync(uri, { readOnly: true })
  }
}

/**
 * Parse one Antigravity `.db` conversation database strictly read-only.
 * @param {string} file
 * @param {{
 *   rootDir?: string,
 *   maxDbBytes?: number,
 *   fallbackTime?: number,
 *   skipResponseIds?: Set<string>,
 * }} [options]
 */
export async function parseAntigravityDb(file, options = {}) {
  const DatabaseSync = await loadSqlite()
  if (DatabaseSync === null) {
    throw Object.assign(new Error('antigravity: node:sqlite unavailable'), { code: 'NO_SQLITE' })
  }
  const rootDir = options.rootDir ?? path.dirname(file)
  const maxDbBytes = options.maxDbBytes ?? DEFAULT_MAX_DB_BYTES
  const { target, mtimeMs } = verifySqliteFile(file, rootDir, maxDbBytes)
  const fallbackTime = usableTime(options.fallbackTime) ? options.fallbackTime : mtimeMs
  const skipResponseIds = options.skipResponseIds

  const rec = emptyExternalRecord('antigravity')
  /** @type {import('../tally.js').NormalizedUsageEvent[]} */
  const events = []
  const seenResponseIds = new Set()
  const skippedResponseIds = new Set()
  const db = openReadOnlyDb(DatabaseSync, target)

  try {
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    const tables = new Set(tableRows.map((r) => String(r.name)))
    if (!tables.has('gen_metadata')) {
      rec.id = path.basename(file, '.db')
      rec.provider = 'antigravity'
      foldNormalizedEvents(rec, [], fallbackTime)
      return { record: rec, events: [] }
    }

    // 1. Conversation / session ID from trajectory_meta (fallback to filename).
    let sessionId = path.basename(file, '.db')
    if (tables.has('trajectory_meta')) {
      try {
        const meta = db.prepare('SELECT cascade_id, trajectory_id FROM trajectory_meta LIMIT 1').get()
        const cid = typeof meta?.cascade_id === 'string' && meta.cascade_id.trim() !== ''
          ? meta.cascade_id.trim()
          : (typeof meta?.trajectory_id === 'string' ? meta.trajectory_id.trim() : '')
        if (cid !== '') sessionId = cid
      } catch {
        // Optional metadata table: filename fallback is sufficient.
      }
    }

    // 2. Conversation-level fallback timestamp from trajectory_metadata_blob.
    let conversationTime = 0
    if (tables.has('trajectory_metadata_blob')) {
      try {
        const rows = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 4').all()
        for (const row of rows) {
          if (!(row?.data instanceof Uint8Array)) continue
          const parsed = parseProtobuf(row.data)
          for (const fieldNum of [2, 1, 3]) {
            const bytes = firstBytes(parsed, fieldNum)
            if (bytes === undefined) continue
            const ts = parseProtoTimestamp(bytes)
            if (ts > 0) {
              conversationTime = ts
              break
            }
          }
          if (conversationTime > 0) break
        }
      } catch {
        // Optional timestamp fallback.
      }
    }

    // 3. Per-call wall-clock timestamps from steps.metadata matched via response_id (mus.7).
    /** @type {Map<string, number>} */
    const ridToTime = new Map()
    if (tables.has('steps')) {
      try {
        const stepStmt = db.prepare('SELECT metadata FROM steps ORDER BY idx')
        const stepIter = typeof stepStmt.iterate === 'function' ? stepStmt.iterate() : stepStmt.all()
        for (const row of stepIter) {
          const meta = row?.metadata
          if (!(meta instanceof Uint8Array) || meta.length === 0) continue
          let mf
          try {
            mf = parseProtobuf(meta)
          } catch {
            continue
          }
          const musBytes = firstBytes(mf, 9)
          if (musBytes === undefined) continue
          let musFields
          try {
            musFields = parseProtobuf(musBytes)
          } catch {
            continue
          }
          const rid = firstString(musFields, 7)
          if (rid === '' || ridToTime.has(rid)) continue
          // Prefer completed_at (8), then 7, 6, created_at (1).
          for (const fieldNum of [8, 7, 6, 1]) {
            const tsBytes = firstBytes(mf, fieldNum)
            if (tsBytes === undefined) continue
            const ts = parseProtoTimestamp(tsBytes)
            if (ts > 0) {
              ridToTime.set(rid, ts)
              break
            }
          }
        }
      } catch {
        // Non-fatal: fall back to conversationTime / file mtime.
      }
    }

    // 4. Primary usage data: gen_metadata (`data -> field 1 -> field 4 ModelUsageStats`).
    const genStmt = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx')
    const genIter = typeof genStmt.iterate === 'function' ? genStmt.iterate() : genStmt.all()
    let lastValidTime = conversationTime || fallbackTime
    let rawEventCount = 0
    let rawTokens = 0
    for (const row of genIter) {
      const idx = Number(row?.idx)
      const data = row?.data
      if (!(data instanceof Uint8Array) || data.length === 0) continue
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
        if (entry.wire !== 2) continue
        let f1
        try {
          f1 = parseProtobuf(/** @type {Uint8Array} */ (entry.value))
        } catch {
          rec.partial = true
          continue
        }
        const f1ModelEnum = firstVarint(f1, 3) ?? 0
        const modelId = firstString(f1, 19)
        const displayLabel = firstString(f1, 21)
        const statsEntries = f1.get(4)
        if (!statsEntries || statsEntries.length === 0) continue
        for (const statEntry of statsEntries) {
          if (statEntry.wire !== 2) continue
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
          if (mus.responseId !== '' && (seenResponseIds.has(mus.responseId) || skippedResponseIds.has(mus.responseId))) {
            continue
          }
          const matchedTime = mus.responseId !== '' ? (ridToTime.get(mus.responseId) ?? 0) : 0
          const timestamp = matchedTime > 0 ? matchedTime : lastValidTime
          if (matchedTime > 0) lastValidTime = matchedTime
          const model = resolveAntigravityModelName(mus.modelEnum || f1ModelEnum, displayLabel, modelId)
          const eventId = mus.responseId !== ''
            ? `antigravity:rid:${mus.responseId}`
            : `antigravity:${sessionId}:${Number.isInteger(idx) ? idx : 0}:${subIndex}`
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
          if (normalized.total > 0) {
            rawEventCount += 1
            rawTokens += normalized.total
          }
          if (mus.responseId !== '' && skipResponseIds?.has(mus.responseId)) {
            skippedResponseIds.add(mus.responseId)
            continue
          }
          if (mus.responseId !== '') seenResponseIds.add(mus.responseId)
          events.push(normalized)
        }
      }
    }

    rec.id = sessionId
    rec.provider = 'antigravity'
    rec.rawEventCount = rawEventCount
    rec.rawTokens = rawTokens
    rec.responseIds = [...seenResponseIds]
    rec.skippedResponseIds = [...skippedResponseIds]
    foldNormalizedEvents(rec, events, conversationTime || fallbackTime)
    return { record: rec, events }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

/** Check whether the current Node runtime supports built-in `node:sqlite`. */
export async function hasBuiltinSqlite() {
  return (await loadSqlite()) !== null
}
