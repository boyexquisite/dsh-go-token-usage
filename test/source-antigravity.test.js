// Unit tests for the Antigravity CLI SQLite + Protobuf source adapter (synthetic fixtures).
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
import { UsageLedger } from '../lib/ledger.js'
import { cacheHitRate, dayKey, totalTokens } from '../lib/tally.js'
import { restoreExternalRecord } from '../lib/sources/common.js'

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

test('protobuf rejects invalid wire fields, respects the last valid singular value', () => {
  assert.throws(() => parseProtobuf(Buffer.from([8, ...Array(9).fill(128), 2])), /varint too long/)
  assert.throws(() => parseProtobuf(Buffer.concat([encodeVarint(1n << 32n), Buffer.from([1])])), /field number/)
  assert.equal(parseModelUsageStats(Buffer.concat([fieldVarint(2, 1), fieldVarint(2, 9)])).input, 9)
  for (const field of [2, 3, 4, 5, 9, 10]) {
    const wrong = Buffer.concat([fieldVarint(1, 1535), fieldBytes(field, 'not a count')])
    assert.equal(parseModelUsageStats(wrong).rejected, true)
  }
})

const sqliteTest = (title, run) => test(title, { skip: !SQLITE_OK && 'no node:sqlite' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'usage-db-'))
  const file = join(root, '会话 #50%.db')
  const mus = { input: 675, output: 5, responseId: 'long'.repeat(75) }
  const writer = await createSyntheticDb(file, {
    cascadeId: 'conversation', createdAtMs: DAY1, walMode: true, entries: [{ mus, stepTimeMs: DAY1 }],
  })
  t.after(() => {
    try { writer.close() } catch {}
    rmSync(root, { recursive: true, force: true })
  })
  await run(t, { file, root, mus, writer })
})

sqliteTest('one WAL snapshot covers steps and generation data during an active write', async (t, { file, writer }) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { prepare } = DatabaseSync.prototype
  const next = { input: 80, responseId: 'second' }
  const gen = writer.prepare('INSERT INTO gen_metadata(idx, data) VALUES (1, ?)')
  const step = writer.prepare('INSERT INTO steps(idx, metadata) VALUES (1, ?)')
  let inserted = false
  t.mock.method(DatabaseSync.prototype, 'prepare', function(sql, ...args) {
    if (sql.includes('FROM gen_metadata') && !inserted) {
      inserted = true
      writer.exec('BEGIN')
      step.run(encodeStepMetadata({ timestampMs: DAY2, mus: next }))
      gen.run(encodeGenMetadataBlob({ mus: next }))
      writer.exec('COMMIT')
    }
    return prepare.call(this, sql, ...args)
  })
  assert.equal(totalTokens((await parseAntigravityDb(file)).record.totals), 680)
  assert.ok(inserted)
  const { record } = await parseAntigravityDb(file)
  assert.equal(totalTokens(record.days[dayKey(DAY1)]), 680)
  assert.equal(totalTokens(record.days[dayKey(DAY2)]), 80)
})

sqliteTest('a closed WAL database stays sidecar-free and IDs survive a cache round trip', async (t, { file, writer, root, mus }) => {
  writer.close()
  const before = readdirSync(root)
  assert.equal(before.length, 1)
  const { record } = await parseAntigravityDb(file)
  assert.deepEqual(readdirSync(root), before)
  const restored = restoreExternalRecord('antigravity', { ...record, responseIds: [mus.responseId] })
  assert.equal(restored.responseIds.length, 1)
  assert.ok(restored.responseIds[0].length <= 256)
  assert.deepEqual(restored.responseIds, record.responseIds)
  const second = await parseAntigravityDb(file, { skipResponseIds: new Set(restored.responseIds) })
  assert.equal(second.record.totals.calls, 0)
  assert.deepEqual(second.record.skippedResponseIds, record.responseIds)
})

sqliteTest('multiple names for one live DB track the same WAL and one file', async (t, { file, root }) => {
  symlinkSync(file, join(root, 'alias.db'))
  const found = await discoverAntigravityDbs(root)
  assert.equal(found.files.length, 1)
  assert.equal(found.files[0].file, file)
  assert.ok(found.files[0].walSize > 0)
})

sqliteTest('a late completion timestamp takes priority over an earlier step created_at', async (t, { file, writer, mus }) => {
  const start = Buffer.concat([fieldBytes(1, encodeTimestamp(DAY1)), fieldBytes(9, encodeModelUsageStats(mus))])
  writer.prepare('UPDATE steps SET metadata = ? WHERE idx = 0').run(start)
  writer.prepare('INSERT INTO steps(idx, metadata) VALUES (1, ?)').run(encodeStepMetadata({ timestampMs: DAY2, mus }))
  const { record } = await parseAntigravityDb(file)
  assert.equal(totalTokens(record.days[dayKey(DAY2)]), 680)
  assert.equal(record.days[dayKey(DAY1)], undefined)
})

for (const table of ['steps', 'gen_metadata']) {
  sqliteTest('cancelling a large ' + table + ' read releases the database', async (t, { file, writer }) => {
    const col = table === 'steps' ? 'metadata' : 'data'
    writer.exec('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2048) ' +
      'INSERT INTO ' + table + '(idx,' + col + ') SELECT i, zeroblob(0) FROM n')
    const controller = new AbortController()
    const request = parseAntigravityDb(file, { signal: controller.signal })
    setImmediate(() => controller.abort())
    await assert.rejects(request, { name: 'AbortError' })
    const checkpoint = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    assert.equal(checkpoint.busy, 0)
    assert.equal(totalTokens((await parseAntigravityDb(file)).record.totals), 680)
  })
}

function databaseLedger(t, root, dir = root) {
  const home = join(root, 'home')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  const ledger = new UsageLedger({ home, externalSources: { antigravity: { dir } } })
  t.after(() => ledger.dispose())
  return ledger
}

sqliteTest('a detached WAL retains the last good snapshot and retries on SHM arrival', async (t, { file, writer, root }) => {
  const dir = join(root, 'snapshot')
  mkdirSync(dir)
  const copy = join(dir, 'backup.db')
  writer.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  copyFileSync(file, copy)
  const ledger = databaseLedger(t, root, dir)
  await ledger.refresh()
  assert.equal(totalTokens(ledger.allTime()), 680)
  writer.prepare('INSERT INTO gen_metadata(idx, data) VALUES (1, ?)').run(
    encodeGenMetadataBlob({ mus: { responseId: 'next', input: 20 } }))
  copyFileSync(file + '-wal', copy + '-wal')
  await ledger.refresh()
  assert.equal(ledger.sourceState('antigravity').scanErrors, 1)
  assert.equal(totalTokens(ledger.allTime()), 680)
  assert.deepEqual((await ledger.recount('antigravity')).unavailable, [copy])
  assert.equal(existsSync(copy + '-shm'), false)
  copyFileSync(file + '-shm', copy + '-shm')
  await ledger.refresh()
  assert.equal(ledger.sourceState('antigravity').scanErrors, 0)
  assert.equal(totalTokens(ledger.allTime()), 700)
  ledger.dispose()
})

sqliteTest('empty WAL or lone shared index does not cause read-only scans to create the other file', async (t, { file, writer, root }) => {
  writer.close()
  for (const suffix of ['-wal', '-shm']) {
    writeFileSync(file + suffix, Buffer.alloc(0))
    const before = readdirSync(root)
    const { record } = await parseAntigravityDb(file)
    assert.equal(totalTokens(record.totals), 680)
    assert.deepEqual(readdirSync(root), before)
    rmSync(file + suffix)
  }
})

sqliteTest('a new WAL during an immutable scan invalidates the old checkpoint', async (t, { file, writer }) => {
  const { DatabaseSync } = await import('node:sqlite')
  writer.close()
  const { prepare } = DatabaseSync.prototype
  let inserted = false
  t.mock.method(DatabaseSync.prototype, 'prepare', function(sql, ...args) {
    if (!inserted && sql.includes('FROM gen_metadata')) {
      inserted = true
      writeFileSync(file + '-wal', Buffer.alloc(32))
    }
    return prepare.call(this, sql, ...args)
  })
  await assert.rejects(parseAntigravityDb(file), { code: 'WAL_PENDING' })
  assert.ok(inserted)
})

sqliteTest('null, empty, invalid and missing usage data cannot overwrite a good conversation', async (t, { file, writer, root, mus }) => {
  const ledger = databaseLedger(t, root)
  await ledger.refresh()
  for (const change of [
    'UPDATE gen_metadata SET data=NULL',
    'UPDATE gen_metadata SET data=zeroblob(0)',
    "UPDATE gen_metadata SET data='invalid'",
    "DROP TABLE trajectory_meta; UPDATE gen_metadata SET data=x'0a01ff'",
    'DROP TABLE gen_metadata',
  ]) {
    writer.exec(change)
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), 680, change)
    assert.equal(ledger.sourceState('antigravity').scanErrors, 1, change)
    assert.deepEqual((await ledger.recount('antigravity')).unavailable, [file])
  }
  writer.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
  writer.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(encodeGenMetadataBlob({ mus: { ...mus, output: 25 } }))
  await ledger.refresh()
  assert.equal(ledger.sourceState('antigravity').scanErrors, 0)
  assert.equal(totalTokens(ledger.allTime()), 700)
  ledger.dispose()
})

sqliteTest('alternate metadata columns and a bad leading timestamp blob keep the correct day', async (t, { file, writer }) => {
  writer.exec("DROP TABLE steps; DROP TABLE trajectory_meta; CREATE TABLE trajectory_meta (trajectory_id TEXT); " +
    "INSERT INTO trajectory_meta VALUES('fallback'); DELETE FROM trajectory_metadata_blob; " +
    "INSERT INTO trajectory_metadata_blob VALUES ('bad', x'ff')")
  writer.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('ok', fieldBytes(2, encodeTimestamp(DAY2)))
  const { record } = await parseAntigravityDb(file, { fallbackTime: DAY1 })
  assert.equal(record.id, 'fallback')
  assert.equal(totalTokens(record.days[dayKey(DAY2)]), 680)
  writer.exec('ALTER TABLE trajectory_meta RENAME COLUMN trajectory_id TO cascade_id')
  assert.equal((await parseAntigravityDb(file)).record.id, 'fallback')
})

sqliteTest('a short exclusive lock preserves prior usage and recovers without a file change', async (t, { writer, root }) => {
  writer.exec('PRAGMA journal_mode=DELETE')
  const ledger = databaseLedger(t, root)
  await ledger.refresh()
  assert.equal(totalTokens(ledger.allTime()), 680)
  writer.prepare('INSERT INTO gen_metadata(idx, data) VALUES (1, ?)').run(
    encodeGenMetadataBlob({ mus: { responseId: 'second', input: 22 } }))
  writer.exec('BEGIN EXCLUSIVE')
  try {
    await ledger.refresh()
    assert.equal(ledger.sourceState('antigravity').scanErrors, 1)
    assert.equal(totalTokens(ledger.allTime()), 680)
  } finally {
    writer.exec('ROLLBACK')
  }
  await ledger.refresh()
  assert.equal(ledger.sourceState('antigravity').scanErrors, 0)
  assert.equal(totalTokens(ledger.allTime()), 702)
  await ledger.refresh()
  assert.equal(ledger.external.get('antigravity').parsedFiles, 0)
})
