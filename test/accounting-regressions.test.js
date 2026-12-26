import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { makeAntigravityDb } from './antigravity-fixture.js'
import { UsageLedger } from '../lib/ledger.js'
import { settlementOf, totalTokens } from '../lib/tally.js'
import { usageData, verifyLine } from '../lib/view.js'
import { parseCodexLog } from '../lib/sources/codex.js'

const now = new Date(2026, 11, 26, 11, 23).getTime()
const id = 'session-one'
const write = (file, rows) => fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
const counts = (ledger, source = 'dsh') => {
  const totals = ledger.allTime(source)
  return [totalTokens(totals), totals.calls]
}
const message = (seq, inputTokens, step = 1, cacheReadTokens = 0) => ({
  type: 'assistant/message', seq, time: now + seq,
  data: { turn: 1, step, usage: { inputTokens, cacheReadTokens, cacheWriteTokens: 0, outputTokens: 0 } },
})
const retry = seq => ({ type: 'llm/retry-started', seq, time: now + seq, data: { turn: 1, step: 1 } })
function live(ledger, event) {
  if (event.type === 'llm/retry-started') return ledger.noteRetryStarted(id, 1, 1, event.seq)
  const v = settlementOf(event)
  ledger.noteLive(id, v.seq, v.time, v.totals, v.model, v.turn, v.provider, v.step, v.cacheCounters)
}

function fixture(t, source) {
  const home = fs.mkdtempSync(join(tmpdir(), 'usage-consistency-'))
  fs.mkdirSync(join(home, 'sessions'))
  const dir = source ? join(home, source) : join(home, 'sessions', 'proj', id)
  fs.mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl')
  const cache = join(home, 'cache', 'dsh-go-token-usage', 'index.json')
  const log = (rows, session = id) => write(file, [{ type: 'session', version: 4, id: session, createdAt: now }, ...rows])
  const instances = []
  t.after(() => {
    for (const ledger of instances) ledger.dispose()
    fs.rmSync(home, { recursive: true, force: true })
  })
  const create = () => {
    const externalSources = source ? { [source]: { enabled: true, dir } } : false
    const ledger = new UsageLedger({ home, now: () => now, externalSources })
    instances.push(ledger)
    return ledger
  }
  return { dir, file, cache, log, create }
}

test('v11 write-only counters are migrated once without losing billed tokens', async t => {
  const f = fixture(t)
  const writeOnly = message(2, 100, 2)
  delete writeOnly.data.usage.cacheReadTokens
  f.log([message(1, 90, 1, 10), writeOnly])
  const seed = f.create()
  await seed.refresh()
  seed.dispose()
  const data = JSON.parse(fs.readFileSync(f.cache))
  const record = data.files[f.file]
  delete record.coverageStamp
  const [day] = Object.keys(record.days)
  record.cacheDays[day] = record.cacheTurns[1] = 2
  record.cachePrompt[day] = record.cachePromptTurns[1] = 200
  record.lastSlot.cacheCounters = true
  fs.writeFileSync(f.cache, JSON.stringify(data))
  for (const parsed of [1, 0]) {
    const ledger = f.create()
    await ledger.refresh()
    assert.equal(ledger.parsedFiles, parsed)
    assert.deepEqual(counts(ledger), [200, 2])
    assert.equal(ledger.allCacheCoverage('dsh').withCounters, 1)
    assert.equal(ledger.turnCacheCoverage(id, 1).prompt, 100)
    assert.equal(usageData(ledger, {}, 'zh-CN', 'dsh').all.hit, '10%')
    ledger.dispose()
  }
})

for (const coverageOnly of [false, true]) {
  test('Verify checks equal totals with different ' + (coverageOnly ? 'cache coverage' : 'read counts'), async t => {
    const f = fixture(t)
    const row = message(1, 10, 1, coverageOnly ? 0 : 90)
    f.log([row])
    const ledger = f.create()
    await ledger.refresh()
    if (coverageOnly) delete row.data.usage.cacheReadTokens
    f.log([coverageOnly ? row : message(1, 90, 1, 10)])
    const recount = await ledger.recount('dsh')
    const diff = ledger.compareRecount(recount, 'dsh')
    assert.equal(diff.unexplainedTokens, 0)
    assert.equal(diff.unexplainedCalls, 0)
    assert.equal(diff.detailMismatches, 1)
    assert.match(verifyLine(ledger, recount, 'zh-CN', 'dsh'), /不一致/)
    assert.match(verifyLine(ledger, recount, 'en-US', 'dsh'), /mismatch/)
  })
}

const first = message(1, 100)
const marker = retry(2)
const second = message(3, 60)
const final = message(4, 80)
const barrier = message(2, 0, 2)
for (const [name, arrivals, expected] of [
  ['late retry', [first, second, marker, final], [180, 2]],
  ['late zero settlement on another step', [first, second, barrier], [160, 2]],
  ['two retries before their settlements', [first, marker, retry(5), second, final, message(6, 20)], [200, 3]],
]) {
  for (const onDisk of [false, true]) {
    test(name + ' with first call ' + (onDisk ? 'logged' : 'live'), async t => {
      const f = fixture(t)
      f.log(onDisk ? [first] : [])
      const a = f.create()
      await a.refresh()
      for (const event of arrivals.slice(onDisk ? 1 : 0)) live(a, event)
      assert.deepEqual(counts(a), expected)
      a.dispose()
      const b = f.create()
      assert.deepEqual(counts(b), expected)
      for (const event of arrivals) live(b, event)
      assert.deepEqual(counts(b), expected)
      f.log([...arrivals].sort((a, b) => a.seq - b.seq))
      const recount = await b.recount('dsh')
      assert.deepEqual([totalTokens(recount.totals), recount.totals.calls], expected)
      assert.match(verifyLine(b, recount, 'en-US', 'dsh'), /^Verified/)
      await b.refresh()
      assert.deepEqual(counts(b), expected)
      assert.equal(b.pendingCount(), 0)
      b.dispose()
      assert.equal(JSON.parse(fs.readFileSync(f.cache)).superseded?.[id], undefined)
    })
  }
}

test('two pending retry markers survive restart before either settlement arrives', async t => {
  const f = fixture(t)
  f.log([first])
  const a = f.create()
  await a.refresh()
  live(a, retry(5))
  live(a, marker)
  a.dispose()
  const b = f.create()
  live(b, message(6, 20))
  live(b, final)
  live(b, second)
  assert.deepEqual(counts(b), [200, 3])
  f.log([first, marker, second, final, retry(5), message(6, 20)])
  await b.refresh()
  b.dispose()
  assert.equal(JSON.parse(fs.readFileSync(f.cache)).retryHistory?.[id], undefined)
})

test('a newer turn ends replacement even when the previous turn reappears during a partial flush', async t => {
  const f = fixture(t)
  const other = message(2, 50)
  other.data.turn = 2
  const events = [first, other, second]
  f.log([])
  const a = f.create()
  await a.refresh()
  for (const event of [...events].reverse()) live(a, event)
  for (let i = 1; i <= events.length; i++) {
    f.log(events.slice(0, i))
    assert.match(verifyLine(a, await a.recount('dsh'), 'en-US', 'dsh'), /^Verified/)
    await a.refresh()
    assert.deepEqual(counts(a), [210, 3])
  }
})

for (const replaced of [false, true]) {
  test('a late writer cannot undo ' + (replaced ? 'session replacement' : 'a same-sequence rewrite'), async t => {
    const f = fixture(t)
    f.log(replaced ? [first, message(2, 200, 2)] : [first])
    const stale = f.create()
    await stale.refresh()
    f.log([message(1, 2500)], replaced ? 'session-new' : id)
    const fresh = f.create()
    await fresh.refresh()
    assert.deepEqual(counts(fresh), [2500, 1])
    fresh.dispose()
    stale.dispose()
    const warm = f.create()
    assert.deepEqual(counts(warm), [2500, 1])
    await warm.refresh()
    assert.deepEqual(counts(warm), [2500, 1])
    assert.equal(warm.parsedFiles, 0)
  })
}

const claude = (rid, input, cached) => ({
  type: 'assistant', timestamp: now, message: {
    id: rid, model: 'sonnet',
    usage: { input_tokens: input, output_tokens: 0, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 },
  },
})

for (const source of ['claude', 'antigravity']) {
  test(source + ' selects the more complete copy per response regardless of filename', async t => {
    const f = fixture(t, source)
    const file = x => join(f.dir, x + (source === 'claude' ? '.jsonl' : '.db'))
    for (const [name, x, y] of [['a', 0, 60], ['b', 90, 0]]) {
      const responses = [['id-x', 10, x], ['id-y', 20, y]]
      if (source === 'claude') write(file(name), responses.map(row => claude(...row)))
      else makeAntigravityDb(DatabaseSync, file(name), {
        cascadeId: 'cascade-' + name,
        responses: responses.map(([rid, input, cached]) => ({ rid, input, cached, output: 0 })),
      })
    }
    const check = async ledger => {
      await ledger.refresh()
      assert.deepEqual(counts(ledger, source), [180, 2])
      assert.equal(ledger.allTime(source).cached, 150)
      assert.match(verifyLine(ledger, await ledger.recount(source), 'en-US', source), /^Verified/)
    }
    const ledger = f.create()
    await check(ledger)
    fs.renameSync(file('a'), file('z'))
    await check(ledger)
    ledger.dispose()
    await check(f.create())
  })
}

test('multi-source Verify includes external cache details', async t => {
  const f = fixture(t, 'claude')
  const file = join(f.dir, 'source.jsonl')
  write(file, [claude('id-x', 10, 90)])
  const ledger = f.create()
  await ledger.refresh()
  write(file, [claude('id-x', 90, 10)])
  for (const source of ['claude', 'all']) {
    const raw = await ledger.recount(source)
    assert.equal(ledger.compareRecount(raw, source).detailMismatches, 1)
    assert.match(verifyLine(ledger, raw, 'en-US', source), /mismatch/)
  }
})

test('Codex same-ms standalone rows distinguish models and suppress exact duplicates', async t => {
  const f = fixture(t, 'codex')
  const event = model => ({
    type: 'event_msg', timestamp: new Date(now).toISOString(),
    payload: { type: 'token_count', info: {
      model, total_token_usage: null,
      last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, total_tokens: 110 },
    } },
  })
  write(f.file, [event('model-a'), event('model-a'), event('model-b')])
  const { record, events } = await parseCodexLog(f.file, { rootDir: f.dir })
  assert.equal(totalTokens(record.totals), 220)
  assert.deepEqual(events.map(e => e.model), ['model-a', 'model-b'])
})
