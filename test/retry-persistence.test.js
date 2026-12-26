import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { UsageLedger } from '../lib/ledger.js'
import { totalTokens } from '../lib/tally.js'

const NOW = new Date(2026, 10, 12, 12).getTime()
const ID = 'session-aaa'
const usage = (input, cached, output) => ({ input, cached, cacheWrite: 0, output, reasoning: 0, calls: 1 })
const header = { type: 'session', version: 4, id: ID, createdAt: NOW, cwd: '/p' }
const call = (seq, input, cached, output) => ({
  type: 'assistant/message', seq, time: NOW,
  data: { turn: 1, step: 1, usage: { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: output }, message: { source: { provider: 'p', model: 'm1' } } },
})
const retry = (seq) => ({ type: 'llm/retry-started', seq, time: NOW, data: { turn: 1, step: 1 } })

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'usage-retry-'))
  const dir = join(home, 'sessions', 'proj', ID)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  const cache = join(home, 'cache', 'dsh-go-token-usage', 'index.json')
  const writeLog = (events) => writeFileSync(file, zstdCompressSync(Buffer.from(events.map((item) => JSON.stringify(item)).join('\n') + '\n')))
  writeLog([header, call(1, 10, 100, 5)])
  const make = () => new UsageLedger({ home, now: () => NOW })
  const readCache = () => JSON.parse(readFileSync(cache, 'utf8'))
  return { home, file, cache, writeLog, make, readCache }
}
const tokens = (ledger) => totalTokens(ledger.allTime())
const live = (ledger, seq, value) => ledger.noteLive(ID, seq, NOW, value, 'm1', 1, 'p', 1)

async function seedRetry(f) {
  const ledger = f.make()
  await ledger.refresh()
  assert.equal(tokens(ledger), 115)
  ledger.noteRetryStarted(ID, 1, 1, 2)
  ledger.dispose()
}

test('a consumed retry stays consumed across restart and same-slot replacement', async () => {
  const f = fixture()
  try {
    await seedRetry(f)
    const second = f.make()
    live(second, 3, usage(20, 0, 8))
    assert.equal(tokens(second), 143)
    second.dispose()
    const cached = f.readCache()
    assert.equal(cached.v, 11)
    assert.equal(cached.closedSlots.aaa, undefined)
    assert.deepEqual(cached.retryMarks.aaa['1/1'], [2, 3])
    const third = f.make()
    third.noteRetryStarted(ID, 1, 1, 2) // replay of the already-consumed event
    live(third, 4, usage(30, 0, 30))
    assert.equal(tokens(third), 175)
    assert.equal(third.allTime().calls, 2)
    f.writeLog([header, call(1, 10, 100, 5), retry(2), call(3, 20, 0, 8), call(4, 30, 0, 30)])
    await third.refresh()
    assert.equal(tokens(third), 175)
    assert.equal(third.allTime().calls, 2)
    third.dispose()
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

test('a stale instance cannot resurrect a consumed retry', async () => {
  const f = fixture()
  try {
    await seedRetry(f)
    const consumer = f.make()
    const stale = f.make()
    live(consumer, 3, usage(20, 0, 8))
    consumer.dispose()
    stale.dispose() // loaded the old marker, but must not reopen it
    const cached = f.readCache()
    assert.equal(cached.closedSlots.aaa, undefined)
    assert.deepEqual(cached.retryMarks.aaa['1/1'], [2, 3])
    const again = f.make()
    live(again, 4, usage(30, 0, 30))
    assert.equal(tokens(again), 175)
    assert.equal(again.allTime().calls, 2)
    again.dispose()
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

test('a stale consumption never removes a newer retry for the same slot', async () => {
  const f = fixture()
  try {
    await seedRetry(f)
    const oldConsumer = f.make()
    const newerRetry = f.make()
    newerRetry.noteRetryStarted(ID, 1, 1, 5)
    newerRetry.dispose()
    live(oldConsumer, 3, usage(20, 0, 8))
    oldConsumer.dispose()
    const cached = f.readCache()
    assert.deepEqual(cached.closedSlots.aaa, ['1/1'])
    assert.deepEqual(cached.retryMarks.aaa['1/1'], [5, 3])
    const restarted = f.make()
    live(restarted, 6, usage(30, 0, 30))
    assert.equal(tokens(restarted), 203)
    assert.equal(restarted.allTime().calls, 3)
    restarted.dispose()
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

test('a stale writer does not replace the newest live slot with an older one', async () => {
  const f = fixture()
  try {
    const first = f.make()
    await first.refresh()
    live(first, 2, usage(20, 0, 8))
    first.dispose()
    const consumer = f.make()
    const stale = f.make()
    consumer.noteRetryStarted(ID, 1, 1, 3)
    live(consumer, 4, usage(30, 0, 30))
    assert.equal(tokens(consumer), 88)
    consumer.dispose()
    stale.dispose()
    const restarted = f.make()
    live(restarted, 5, usage(50, 0, 50))
    assert.equal(tokens(restarted), 128)
    assert.equal(restarted.allTime().calls, 2)
    restarted.dispose()
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

test('different slots from concurrent instances are merged without loss', async () => {
  const f = fixture()
  try {
    const first = f.make()
    const second = f.make()
    first.noteRetryStarted(ID, 1, 1, 2)
    second.noteRetryStarted(ID, 1, 2, 4)
    first.dispose()
    second.dispose()
    const cached = f.readCache()
    assert.deepEqual(new Set(cached.closedSlots.aaa), new Set(['1/1', '1/2']))
    assert.deepEqual(cached.retryMarks.aaa['1/1'], [2, -1])
    assert.deepEqual(cached.retryMarks.aaa['1/2'], [4, -1])
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

test('v10 retry markers migrate as open and persist their consumption', async () => {
  const f = fixture()
  try {
    await seedRetry(f)
    const v10 = f.readCache()
    v10.v = 10
    delete v10.retryMarks
    writeFileSync(f.cache, JSON.stringify(v10))
    const migrated = f.make()
    assert.equal(migrated.closedSlots.get('aaa')?.has('1/1'), true)
    live(migrated, 3, usage(20, 0, 8))
    assert.equal(tokens(migrated), 143)
    migrated.dispose()
    assert.equal(f.readCache().closedSlots.aaa, undefined)
    const restarted = f.make()
    live(restarted, 4, usage(30, 0, 30))
    assert.equal(tokens(restarted), 175)
    restarted.dispose()
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

for (const voided of [false, true]) {
  test(`re-settling a persisted retry keeps only the replacement (void=${voided})`, async (t) => {
    const f = fixture()
    t.after(() => rmSync(f.home, { recursive: true, force: true }))
    await seedRetry(f)
    const a = f.make()
    live(a, 3, usage(20, 0, 8))
    a.dispose()
    const b = f.make()
    live(b, 4, voided ? usage(0, 0, 0) : usage(40, 0, 10))
    b.dispose()
    assert.deepEqual(f.readCache().pending.aaa.map(e => e.seq), [4])
    const c = f.make()
    t.after(() => c.dispose())
    assert.equal(tokens(c), voided ? 115 : 165)
    assert.equal(c.allTime().calls, voided ? 1 : 2)

    // Only the intermediate settlement has reached the raw log.
    f.writeLog([header, call(1, 10, 100, 5), retry(2), call(3, 20, 0, 8)])
    const cmp = c.compareRecount(await c.recount('dsh'), 'dsh')
    assert.equal(cmp.unexplainedTokens, 0)
    assert.equal(cmp.unexplainedCalls, 0)
    await c.refresh()
    assert.equal(tokens(c), voided ? 115 : 165)
    assert.equal(c.allTime().calls, voided ? 1 : 2)
  })
}

test('two pending retries keep their own last settlements through a stale save', async (t) => {
  const f = fixture()
  t.after(() => rmSync(f.home, { recursive: true, force: true }))
  await seedRetry(f)
  const a = f.make()
  live(a, 3, usage(100, 0, 10))
  a.dispose()
  const stale = f.make()
  const b = f.make()
  live(b, 4, usage(200, 0, 20))
  b.noteRetryStarted(ID, 1, 1, 5)
  live(b, 6, usage(10, 0, 5))
  b.dispose()
  stale.dispose()
  assert.deepEqual(f.readCache().pending.aaa.map(e => e.seq), [4, 6])
  const c = f.make()
  t.after(() => c.dispose())
  assert.equal(tokens(c), 115 + 220 + 15)
})

test('recount uses the intermediate disk settlement even without a retry', async (t) => {
  const f = fixture()
  t.after(() => rmSync(f.home, { recursive: true, force: true }))
  const l = f.make()
  t.after(() => l.dispose())
  await l.refresh()
  live(l, 2, usage(25, 0, 5))
  live(l, 3, usage(30, 0, 10))
  f.writeLog([header, call(1, 10, 100, 5), call(2, 25, 0, 5)])
  const cmp = l.compareRecount(await l.recount('dsh'), 'dsh')
  assert.equal(cmp.unexplainedTokens, 0)
  assert.equal(cmp.unexplainedCalls, 0)
  assert.equal(tokens(l), 40)
})
