// Unit tests for the Antigravity CLI SQLite + Protobuf source adapter (synthetic fixtures).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  discoverAntigravityDbs,
  hasBuiltinSqlite,
  parseAntigravityDb,
  parseModelUsageStats,
  parseProtobuf,
  resolveAntigravityDir,
  resolveAntigravityModelName,
} from '../lib/sources/antigravity.js'
import { cacheHitRate, dayKey, totalTokens } from '../lib/tally.js'

const SQLITE_OK = await hasBuiltinSqlite()
const DAY1 = new Date(2026, 11, 19, 23, 50, 0).getTime()
const DAY2 = new Date(2026, 11, 20, 0, 10, 0).getTime()

// ── minimal Protobuf encoder for synthetic test payloads ────────────────────

function encodeVarint(val) {
  let n = BigInt(val)
  const bytes = []
  do {
    let b = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) b |= 0x80
    bytes.push(b)
  } while (n > 0n)
  return Buffer.from(bytes)
}

function fieldVarint(num, val) {
  return Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)])
}

function fieldBytes(num, buf) {
  const data = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf
  return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(data.length), data])
}

function encodeTimestamp(ms) {
  const sec = Math.floor(ms / 1000)
  const nanos = (ms % 1000) * 1_000_000
  return Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nanos)])
}

function encodeDuration(sec, nanos = 123_000_000) {
  return Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nanos)])
}

function encodeModelUsageStats({ modelEnum, input = 0, output = 0, cacheWrite = 0, cacheRead = 0, responseId = '', thinking = 0, responseOut = 0 }) {
  const parts = []
  if (modelEnum) parts.push(fieldVarint(1, modelEnum))
  if (input) parts.push(fieldVarint(2, input))
  if (output) parts.push(fieldVarint(3, output))
  if (cacheWrite) parts.push(fieldVarint(4, cacheWrite))
  if (cacheRead) parts.push(fieldVarint(5, cacheRead))
  if (responseId) parts.push(fieldBytes(7, responseId))
  if (thinking) parts.push(fieldVarint(9, thinking))
  if (responseOut) parts.push(fieldVarint(10, responseOut))
  return Buffer.concat(parts)
}

function encodeGenMetadataBlob({ modelEnum, modelId = '', displayLabel = '', mus, durationSec = 4 }) {
  const f1Parts = []
  if (modelEnum) f1Parts.push(fieldVarint(3, modelEnum))
  f1Parts.push(fieldBytes(4, encodeModelUsageStats(mus)))
  // Fields 11 and 12 are Duration protos (not wall-clock timestamps), matching real DBs
  f1Parts.push(fieldBytes(11, encodeDuration(durationSec)))
  f1Parts.push(fieldBytes(12, encodeDuration(durationSec + 1)))
  if (modelId) f1Parts.push(fieldBytes(19, modelId))
  if (displayLabel) f1Parts.push(fieldBytes(21, displayLabel))
  return fieldBytes(1, Buffer.concat(f1Parts))
}

function encodeStepMetadata({ timestampMs, mus }) {
  const parts = [fieldBytes(8, encodeTimestamp(timestampMs))]
  if (mus) parts.push(fieldBytes(9, encodeModelUsageStats(mus)))
  return Buffer.concat(parts)
}

async function createSyntheticDb(file, { cascadeId, createdAtMs, entries, walMode = false }) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file)
  if (walMode) db.exec('PRAGMA journal_mode = WAL;')
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
  `)
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(`traj-${cascadeId}`, cascadeId)
  if (createdAtMs) {
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', fieldBytes(2, encodeTimestamp(createdAtMs)))
  }
  const insGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
  const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)')
  entries.forEach((item, idx) => {
    const blob = item.rawBlob ?? encodeGenMetadataBlob(item)
    insGen.run(idx, blob, blob.length)
    if (item.stepTimeMs && item.mus) {
      insStep.run(idx * 2, encodeStepMetadata({ timestampMs: item.stepTimeMs, mus: item.mus }))
    }
  })
  return db
}

test('antigravity protobuf: parses ModelUsageStats and model enum names cleanly', () => {
  const musBuf = encodeModelUsageStats({
    modelEnum: 1535,
    input: 3672,
    output: 700,
    cacheWrite: 100,
    cacheRead: 17167,
    responseId: 'resp-abc',
    thinking: 201,
    responseOut: 499,
  })
  const parsed = parseModelUsageStats(musBuf)
  assert.equal(parsed.rejected, false)
  assert.equal(parsed.modelEnum, 1535)
  assert.equal(parsed.input, 3672)
  assert.equal(parsed.output, 700)
  assert.equal(parsed.cacheWrite, 100)
  assert.equal(parsed.cacheRead, 17167)
  assert.equal(parsed.thinking, 201)
  assert.equal(parsed.responseOut, 499)
  assert.equal(parsed.responseId, 'resp-abc')

  // Historical variant "Gemini 4 Neon (Medium)" normalizes to canonical enum name
  assert.equal(resolveAntigravityModelName(1533, 'Gemini 4 Neon (Medium)', 'gemini-4-neon'), 'Gemini Neon (Medium)')
  // Unknown future enum falls back to embedded display label -> modelId -> model-<enum>
  assert.equal(resolveAntigravityModelName(1999, 'Gemini Future (Ultra)', 'gemini-future'), 'Gemini Future (Ultra)')
  assert.equal(resolveAntigravityModelName(1999, '', 'gemini-future'), 'gemini-future')
  assert.equal(resolveAntigravityModelName(1999, '', ''), 'model-1999')

  // Truncated protobuf throws cleanly
  assert.throws(() => parseProtobuf(Buffer.from([0x0a, 0x20, 0x01, 0x02])), /truncated/)
})

test('antigravity db: cache disjoint from input, thinking inside output, cross-day via steps, dedup', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-src-'))
  try {
    const file = join(root, 'conv-001.db')
    const db = await createSyntheticDb(file, {
      cascadeId: 'conv-001',
      createdAtMs: DAY1,
      entries: [
        // Day 1 call: input=1000 (uncached), cacheRead=4000, cacheWrite=200, output=300 (thinking=120 + response=180)
        {
          modelEnum: 1535,
          modelId: 'gemini-4-neon',
          displayLabel: 'Gemini Neon (XHigh)',
          mus: { modelEnum: 1535, input: 1000, output: 300, cacheWrite: 200, cacheRead: 4000, responseId: 'rid-1', thinking: 120, responseOut: 180 },
          stepTimeMs: DAY1,
        },
        // Duplicate responseId inside the same DB: must be skipped
        {
          modelEnum: 1535,
          modelId: 'gemini-4-neon',
          displayLabel: 'Gemini Neon (XHigh)',
          mus: { modelEnum: 1535, input: 1000, output: 300, cacheWrite: 200, cacheRead: 4000, responseId: 'rid-1', thinking: 120, responseOut: 180 },
          stepTimeMs: DAY1 + 1000,
        },
        // Zero-usage aborted call: must be skipped
        {
          modelEnum: 1526,
          displayLabel: 'Gemini Hydrogen (Medium)',
          mus: { modelEnum: 1526 },
        },
        // Day 2 call: input=500, cacheRead=5500, output=200 (thinking=50 + response=150)
        {
          modelEnum: 1525,
          modelId: 'gemini-4-hydrogen',
          displayLabel: 'Gemini 4 Hydrogen (High)',
          mus: { modelEnum: 1525, input: 500, output: 200, cacheRead: 5500, responseId: 'rid-2', thinking: 50, responseOut: 150 },
          stepTimeMs: DAY2,
        },
      ],
    })
    db.close()

    const { record, events } = await parseAntigravityDb(file, { rootDir: root })
    assert.equal(record.id, 'conv-001')
    assert.equal(events.length, 2)
    assert.equal(record.totals.input, 1500, 'uncached input stays disjoint from cacheRead')
    assert.equal(record.totals.cached, 9500)
    assert.equal(record.totals.cacheWrite, 200)
    assert.equal(record.totals.output, 500, 'thinking must not be added twice to output')
    assert.equal(record.totals.reasoning, 170)
    assert.equal(record.totals.calls, 2)
    // Total = uncached(1500) + cached(9500) + cacheWrite(200) + output(500) = 11700
    assert.equal(totalTokens(record.totals), 11700)
    assert.equal(Math.round(cacheHitRate(record.totals) * 100), Math.round((9500 / 11200) * 100))

    // Cross-day bucket verification (Duration fields 11/12 must NOT distort dates)
    assert.equal(totalTokens(record.days[dayKey(DAY1)]), 5500)
    assert.equal(totalTokens(record.days[dayKey(DAY2)]), 6200)
    assert.equal(record.models[dayKey(DAY1)]['antigravity\u0000Gemini Neon (XHigh)'], 5500)
    assert.equal(record.models[dayKey(DAY2)]['antigravity\u0000Gemini Hydrogen (High)'], 6200)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('antigravity db: strictly read-only WAL compatibility with an active writer', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-wal-'))
  let writer
  try {
    const file = join(root, 'live-wal.db')
    writer = await createSyntheticDb(file, {
      cascadeId: 'live-wal',
      createdAtMs: DAY1,
      walMode: true,
      entries: [
        {
          modelEnum: 1535,
          displayLabel: 'Gemini Neon (XHigh)',
          mus: { modelEnum: 1535, input: 400, output: 100, cacheRead: 1600, responseId: 'wal-1', thinking: 40, responseOut: 60 },
          stepTimeMs: DAY1,
        },
      ],
    })
    // Keep writer open (simulating a running Antigravity CLI client with uncheckpointed WAL)
    assert.equal(existsSync(`${file}-wal`), true)

    const first = await parseAntigravityDb(file, { rootDir: root })
    assert.equal(totalTokens(first.record.totals), 2100)

    // Writer inserts a second generation into WAL without closing
    const blob2 = encodeGenMetadataBlob({
      modelEnum: 1535,
      displayLabel: 'Gemini Neon (XHigh)',
      mus: { modelEnum: 1535, input: 100, output: 50, cacheRead: 2000, responseId: 'wal-2', thinking: 20, responseOut: 30 },
    })
    writer.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)').run(blob2, blob2.length)
    writer.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (2, 15, 3, ?)').run(
      encodeStepMetadata({
        timestampMs: DAY1 + 5000,
        mus: { modelEnum: 1535, input: 100, output: 50, cacheRead: 2000, responseId: 'wal-2', thinking: 20, responseOut: 30 },
      }),
    )

    const found = await discoverAntigravityDbs(root)
    assert.equal(found.files.length, 1)
    assert.ok(found.files[0].walSize > 0, 'discovery must capture live WAL stamp')

    const second = await parseAntigravityDb(file, { rootDir: root })
    assert.equal(totalTokens(second.record.totals), 4250, 'read-only reader sees live WAL rows without blocking writer')
    assert.equal(second.record.totals.calls, 2)
  } finally {
    try { writer?.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('antigravity db: corrupt blobs, non-SQLite files, missing dir, and env resolution', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-err-'))
  try {
    // 1. Corrupt row inside valid DB -> partial=true, healthy rows kept
    const partialDb = join(root, 'partial.db')
    const db = await createSyntheticDb(partialDb, {
      cascadeId: 'partial',
      createdAtMs: DAY1,
      entries: [
        { rawBlob: Buffer.from([0x0a, 0xff, 0xff, 0xff]) }, // truncated blob
        {
          modelEnum: 1533,
          displayLabel: 'Gemini Neon (Medium)',
          mus: { modelEnum: 1533, input: 250, output: 50, cacheRead: 700, responseId: 'good-1', thinking: 10, responseOut: 40 },
          stepTimeMs: DAY1,
        },
      ],
    })
    db.close()
    const parsed = await parseAntigravityDb(partialDb, { rootDir: root })
    assert.equal(parsed.record.partial, true)
    assert.equal(totalTokens(parsed.record.totals), 1000)

    // 2. Non-SQLite file rejected cleanly before opening
    const fake = join(root, 'fake.db')
    writeFileSync(fake, 'not a sqlite file at all')
    await assert.rejects(() => parseAntigravityDb(fake, { rootDir: root }), /not a SQLite/)

    // 3. Missing dir
    const missing = await discoverAntigravityDbs(join(root, 'missing-dir'))
    assert.equal(missing.rootMissing, true)
    assert.deepEqual(missing.files, [])

    // 4. Env var resolution
    assert.equal(
      resolveAntigravityDir({ env: { ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy-home' } }),
      '/tmp/agy-home/conversations',
    )
    assert.equal(
      resolveAntigravityDir({ env: { ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy-home', DSH_TOKEN_USAGE_ANTIGRAVITY_DIR: '/tmp/agy-convs' } }),
      '/tmp/agy-convs',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
