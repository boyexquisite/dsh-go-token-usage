import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { makeAntigravityDb } from './antigravity-fixture.js'
import { UsageLedger } from '../lib/ledger.js'
import { settlementOf, totalTokens } from '../lib/tally.js'
import { cardData } from '../lib/render.js'
import { clientStatusLabel, hitRateText, summaryText, usageData, verifyLine } from '../lib/view.js'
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
  ledger.noteLive(id, v.seq, v.time, v.totals, v.model, v.turn, v.provider, v.step, v.cacheCounters, v.closesSlot)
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
  const create = ({ maxLogBytes } = {}) => {
    const externalSources = source ? { [source]: { enabled: true, dir } } : false
    const ledger = new UsageLedger({ home, now: () => now, externalSources, maxLogBytes })
    instances.push(ledger)
    return ledger
  }
  return { home, dir, file, cache, log, create }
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
  delete record.checksum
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

for (const arrival of ['pending', 'replayed', 'streamed']) {
  test('an inherited cut excludes ' + arrival + ' calls until the first child settlement', async t => {
    const f = fixture(t)
    const seed = { type: 'session/end-seed', seq: 2, time: now + 2, data: { inherited: true } }
    const ledger = f.create()
    if (arrival === 'pending') live(ledger, first)
    if (arrival === 'streamed') {
      f.log([first])
      await ledger.refresh()
    }
    f.log([first, seed])
    await ledger.refresh()
    if (arrival === 'replayed') live(ledger, first)
    assert.deepEqual(counts(ledger), [0, 0])
    assert.equal(ledger.pendingCount(), 0)
    ledger.dispose()
    const warm = f.create()
    assert.deepEqual(counts(warm), [0, 0])
    live(warm, first)
    live(warm, second)
    assert.deepEqual(counts(warm), [60, 1])
    assert.match(verifyLine(warm, await warm.recount('dsh'), 'en-US', 'dsh'), /^Verified/)
    f.log([first, seed, second])
    await warm.refresh()
    assert.deepEqual(counts(warm), [60, 1])
  })
}

for (const field of ['day', 'model', 'turn']) {
  test('Verify catches a change of ' + field + ' at unchanged totals and coverage', async t => {
    const f = fixture(t)
    const a = f.create()
    const row = message(1, 10, 1, 90)
    row.data.message = { source: { provider: 'p', model: 'a' } }
    f.log([row])
    await a.refresh()
    if (field === 'day') row.time -= 86400000
    if (field === 'model') row.data.message.source.model = 'other'
    if (field === 'turn') row.data.turn = 11
    f.log([row])
    const raw = await a.recount('dsh')
    assert.deepEqual(raw.totals, a.allTime('dsh'))
    assert.equal(a.compareRecount(raw, 'dsh').detailMismatches, 1)
    assert.match(verifyLine(a, raw, 'zh-CN', 'dsh'), /不一致/)
    await a.refresh()
    assert.match(verifyLine(a, raw, 'zh-CN', 'dsh'), /^核对：一致/)
  })
}

test('Verify checks an external model change even with identical usage', async t => {
  const f = fixture(t, 'claude')
  const file = join(f.dir, 'source.jsonl')
  const row = claude('id-x', 10, 90)
  write(file, [row])
  const ledger = f.create()
  await ledger.refresh()
  row.message.model = 'opus'
  write(file, [row])
  for (const source of ['claude', 'all']) {
    const raw = await ledger.recount(source)
    assert.equal(ledger.compareRecount(raw, source).detailMismatches, 1)
    assert.match(verifyLine(ledger, raw, 'en-US', source), /mismatch/)
  }
})

for (const source of ['claude', 'antigravity']) {
  for (const reversed of [false, true]) {
    test(source + ' resolves in-file snapshots before summing, reversed=' + reversed, async t => {
      const f = fixture(t, source)
      const reads = reversed ? [90, 0] : [0, 90]
      if (source === 'claude') {
        write(join(f.dir, 'a.jsonl'), reads.map(n => ({ ...claude('id-x', 10, n), timestamp: now + n })))
      } else {
        makeAntigravityDb(DatabaseSync, join(f.dir, 'a.db'), {
          cascadeId: 'cascade-a',
          responses: reads.map(cached => ({ rid: 'id-x', input: 10, cached, output: 0 })),
        })
      }
      for (const parsed of [1, 0]) {
        const a = f.create()
        await a.refresh()
        const rt = a.external.get(source)
        assert.equal(rt.parsedFiles, parsed)
        const [record] = rt.records.values()
        assert.equal(record.rawEventCount, 1)
        assert.equal(record.rawTokens, 100)
        assert.deepEqual(counts(a, source), [100, 1])
        assert.equal(a.allTime(source).cached, 90)
        assert.match(verifyLine(a, await a.recount(source), 'en-US', source), /^Verified/)
        a.dispose()
      }
    })
  }
}

for (const contents of [null, '{', '{}', '[]', '{"v":11,"files":[]}', '{"v":11}']) {
  test('late writer merges a valid backup when the primary is ' + (contents ?? 'missing'), async t => {
    const f = fixture(t)
    const stale = f.create()
    const active = f.create()
    live(active, first)
    active.dispose()
    const backup = f.cache + '.bak'
    fs.renameSync(f.cache, backup)
    const valid = fs.readFileSync(backup, 'utf8')
    if (contents !== null) fs.writeFileSync(f.cache, contents)
    const reader = f.create()
    assert.deepEqual(counts(reader), [100, 1])
    assert.equal(reader.sourceState('dsh').cacheDamaged, true)
    stale.dispose()
    assert.equal(fs.readFileSync(backup, 'utf8'), valid)
    assert.deepEqual(counts(f.create()), [100, 1])
  })
}

for (const source of ['claude', 'codex']) {
  test(source + ' retains complete totals across a torn rewrite but accepts the final shorter log', async t => {
    const f = fixture(t, source)
    const file = join(f.dir, 'torn.jsonl')
    const data = n => source === 'claude' ? claude('id-' + n, 100, 0) : {
      type: 'event_msg', timestamp: now + n, ordinal: n, payload: {
        type: 'token_count', info: { total_token_usage: { input_tokens: 100 * n, output_tokens: 0 } },
      },
    }
    write(file, [data(1), data(2)])
    const a = f.create()
    await a.refresh()
    assert.deepEqual(counts(a, source), [200, 2])
    write(file, [data(1)])
    fs.appendFileSync(file, '{"type":')
    await a.refresh()
    assert.deepEqual(counts(a, source), [200, 2])
    assert.equal(a.sourceState(source).scanErrors, 1)
    a.dispose()
    const b = f.create()
    await b.refresh()
    assert.deepEqual(counts(b, source), [200, 2])
    write(file, [data(1)])
    await b.refresh()
    assert.deepEqual(counts(b, source), [100, 1])
    assert.equal(b.sourceState(source).scanErrors, 0)
  })
}

test('an external index interrupted during rotation keeps its backup through a stale save', async t => {
  const f = fixture(t, 'claude')
  const stale = f.create()
  await stale.refresh()
  write(join(f.dir, 'a.jsonl'), [claude('id-x', 10, 90)])
  const other = f.create()
  await other.refresh()
  other.dispose()
  const index = join(f.home, 'cache', 'dsh-go-token-usage', 'external-index.json')
  fs.renameSync(index, index + '.bak')
  fs.writeFileSync(index, '{"v":1}')
  stale.dispose()
  assert.deepEqual(counts(f.create(), 'claude'), [100, 1])
})

for (const kind of ['oversize', 'short read', 'I/O error', 'oversize on write']) {
  test('cache ' + kind + ' leaves the previous index intact', async t => {
    const f = fixture(t)
    f.log([first])
    const a = f.create()
    await a.refresh()
    a.dispose()
    const original = fs.readFileSync(f.cache)
    const { openSync, readSync } = fs
    let indexFd
    t.mock.method(fs, 'openSync', (path, ...args) => {
      const fd = openSync(path, ...args)
      if (path === f.cache) indexFd = fd
      else if (fd === indexFd) indexFd = undefined
      return fd
    })
    t.mock.method(fs, 'readSync', (fd, ...args) => {
      if (fd === indexFd && kind === 'short read') return 0
      if (fd === indexFd && kind === 'I/O error') throw Object.assign(new Error('read failed'), { code: 'EIO' })
      return readSync(fd, ...args)
    })
    const maxCacheBytes = kind === 'oversize' ? original.length - 1 : original.length + 10
    const next = new UsageLedger({ home: f.home, maxCacheBytes })
    t.after(() => next.dispose())
    const later = message(2, 200, 2)
    later.data.turn = 2
    f.log([first, later])
    await next.refresh()
    assert.deepEqual(counts(next), [300, 2])
    next.dispose()
    t.mock.restoreAll()
    assert.equal(next.sourceState().cacheIssue, kind.startsWith('oversize') ? 'oversized' : 'io')
    assert.match(usageData(next, {}, 'zh-CN').updated, /缓存(超过大小上限|读写失败)/)
    assert.deepEqual(fs.readFileSync(f.cache), original)
  })
}

for (const fault of ['bucket', 'denied', 'oversized']) {
  test('an external cache with a ' + fault + ' fault can recover from backup', async t => {
    const f = fixture(t, 'claude')
    const file = join(f.dir, 'one.jsonl')
    write(file, [claude('id-1', 50, 50)])
    const a = f.create()
    await a.refresh()
    a.dispose()
    const cache = join(f.home, 'cache', 'dsh-go-token-usage', 'external-index.json')
    const original = fs.readFileSync(cache)
    fs.copyFileSync(cache, cache + '.bak')
    fs.unlinkSync(file)
    if (fault === 'bucket') {
      const bad = JSON.parse(original)
      bad.claude.files = null
      fs.writeFileSync(cache, JSON.stringify(bad))
    } else if (fault === 'denied') {
      const { openSync } = fs
      t.mock.method(fs, 'openSync', (file, ...args) => {
        if (file === cache) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        return openSync(file, ...args)
      })
    } else {
      fs.appendFileSync(cache, ' '.repeat(100))
    }
    const next = new UsageLedger({ home: f.home, externalSources: { claude: { dir: f.dir } }, maxCacheBytes: original.length + 50 })
    t.after(() => next.dispose())
    await next.refresh()
    assert.deepEqual(counts(next, 'claude'), [100, 1])
    assert.equal(next.sourceState('claude').cacheDamaged, true)
    if (fault === 'oversized') assert.equal(next.sourceState().cacheIssue, 'oversized')
    if (fault === 'denied') assert.equal(next.sourceState().cacheDenied, true)
    next.dispose()
    assert.deepEqual(fs.readFileSync(cache + '.bak'), original)
    if (fault === 'oversized') assert.equal(fs.statSync(cache).size, original.length + 100)
  })
}

test('same current offset with different DST history rebuckets DSH, live events and Claude exactly once', async t => {
  const initial = process.env.TZ
  t.after(() => {
    if (initial === undefined) delete process.env.TZ
    else process.env.TZ = initial
  })
  process.env.TZ = 'America/New_York'
  const offset = new Date().getTimezoneOffset()
  const other = offset === 300 ? 'America/Panama' : 'America/Puerto_Rico'
  const stamp = Date.parse(offset === 300 ? '2026-06-09T04:30:00Z' : '2026-01-09T04:30:00Z')
  const f = fixture(t, 'claude')
  const dsh = join(f.home, 'sessions', 'p', id)
  fs.mkdirSync(dsh, { recursive: true })
  const event = { ...message(1, 10, 1, 90), time: stamp }
  write(join(dsh, 'session.v4.jsonl'), [{ type: 'session', version: 4, id }, event])
  write(join(f.dir, 'a.jsonl'), [{ ...claude('rid', 10, 10), timestamp: stamp }])
  const firstDay = offset === 300 ? '2026-06-09' : '2026-01-08'
  const secondDay = offset === 300 ? '2026-06-08' : '2026-01-09'
  const a = f.create()
  await a.refresh()
  assert.equal(a.days.get(firstDay).calls, 2)
  a.dispose()
  process.env.TZ = other
  assert.equal(new Date().getTimezoneOffset(), offset)
  for (const parsed of [1, 0]) {
    const next = f.create()
    await next.refresh()
    assert.equal(next.parsedFiles, parsed)
    assert.equal(next.external.get('claude').parsedFiles, parsed)
    assert.equal(next.days.get(secondDay).calls, 2)
    assert.match(verifyLine(next, await next.recount(), 'en-US'), /^Verified/)
    next.dispose()
  }
  const liveOnly = fixture(t).create()
  await liveOnly.refresh()
  live(liveOnly, event)
  assert.equal(liveOnly.days.get(secondDay).calls, 1)
  process.env.TZ = 'America/New_York'
  await liveOnly.refresh()
  assert.equal(liveOnly.days.get(firstDay).calls, 1)
})

for (const seeded of [false, true]) {
  test('escaped DSH usage, seed and retry tokens preserve settlement rules, seeded=' + seeded, async t => {
    const f = fixture(t)
    const event = { type: 'session/end-seed', data: { inherited: true }, seq: 2 }
    const rows = [{ type: 'session', version: 4, id, createdAt: now, isSeeded: seeded },
      first, event, message(3, 40), retry(4), message(5, 20)]
    write(f.file, rows)
    const jsonl = fs.readFileSync(f.file, 'utf8').replaceAll('/', '\\/').replaceAll('"usage"', '"u\\u0073age"')
    fs.writeFileSync(f.file, jsonl)
    const ledger = f.create()
    await ledger.refresh()
    assert.deepEqual(counts(ledger), [60, 2])
    assert.equal(ledger.records.get(f.file).inheritedCut, 2)
    assert.equal(ledger.scanErrors, 0)
    assert.match(verifyLine(ledger, await ledger.recount(), 'en-US'), /^Verified/)
  })
}

test('unsafe counters, a reasoning-only sample and an invalid sequence do not erase a booked slot', async t => {
  const f = fixture(t)
  const bad = message(2, Number.MAX_SAFE_INTEGER)
  bad.data.usage.outputTokens = 999
  const reasoning = message(3, 0)
  reasoning.data.usage = { reasoningTokens: 50 }
  const overflow = message(4, Number.MAX_SAFE_INTEGER, 2)
  overflow.time += 86_400_000
  f.log([message(1, 500), bad, reasoning, overflow, message(Number.MAX_SAFE_INTEGER + 1, 700)])
  const ledger = f.create()
  await ledger.refresh()
  assert.deepEqual(counts(ledger), [500, 1])
  assert.equal(ledger.errors, 1)
  const max = message(6, Number.MAX_SAFE_INTEGER, 1, 2)
  live(ledger, max)
  live(ledger, message(Number.MAX_SAFE_INTEGER + 1, 75, 1))
  assert.deepEqual(counts(ledger), [500, 1])
  ledger.dispose()
  fs.unlinkSync(f.file)
  assert.deepEqual(counts(f.create()), [500, 1])
})

test('calendar overflow uses the session date and still restores after log rotation', async t => {
  const f = fixture(t)
  f.log([{ ...message(1, 200), time: 8.64e15 }])
  const ledger = f.create()
  await ledger.refresh()
  assert.deepEqual(counts(ledger), [200, 1])
  assert.deepEqual([...ledger.days.keys()], [ledger.today()])
  ledger.dispose()
  fs.unlinkSync(f.file)
  assert.deepEqual(counts(f.create()), [200, 1])
})

test('hit rates round once, including exact ties and incomplete counters', () => {
  const rate = (cached, prompt) => hitRateText({ cached }, { calls: 1, withCounters: 1, prompt })
  assert.equal(rate(201, 20_000), '1.01%')
  assert.equal(rate(19_999, 20_000), '>99.99%')
  assert.equal(rate(1, 20_000), '0.01%')
  assert.equal(rate(1, 20_001), '<0.01%')
  assert.equal(rate(0.5, 50), '—')
  assert.equal(rate(1, Number.MAX_SAFE_INTEGER + 1), '—')
  assert.equal(hitRateText({ cached: 206 }, { calls: 2, withCounters: 1, excludedReads: 5, prompt: 20_000 }), '1.01%（已报 1/2）')
})

for (const source of ['dsh', 'claude']) {
  test(source + ' recovers one corrupt log from backup without reverting its peers', async t => {
    const f = fixture(t, source === 'dsh' ? undefined : source)
    const file = f.file
    const cache = source === 'dsh' ? f.cache : join(f.home, 'cache', 'dsh-go-token-usage', 'external-index.json')
    const other = source === 'dsh' ? join(f.dir, '..', 'other', 'session.v4.jsonl') : join(f.dir, 'other.jsonl')
    if (source === 'dsh') fs.mkdirSync(join(f.dir, '..', 'other'))
    const writeUsage = (path, name, amount) => write(path, source === 'dsh'
      ? [{ type: 'session', version: 4, id: name, createdAt: now }, message(1, amount)]
      : [{ type: 'assistant', timestamp: now, message: { id: name, usage: { input_tokens: amount } } }])
    writeUsage(file, 'a', 30)
    writeUsage(other, 'b', 70)
    const first = f.create()
    await first.refresh()
    first.dispose()
    writeUsage(other, 'b', 210)
    const second = f.create()
    await second.refresh()
    second.dispose()
    const originalBackup = fs.readFileSync(cache + '.bak', 'utf8')
    const data = JSON.parse(fs.readFileSync(cache))
    const damaged = (source === 'dsh' ? data : data.claude).files[file]
    Object.values(damaged.days)[0].input = 999
    fs.writeFileSync(cache, JSON.stringify(data))
    fs.unlinkSync(file)
    fs.unlinkSync(other)
    const recovered = f.create()
    assert.equal(recovered.sourceState(source).cacheDamaged, true)
    assert.deepEqual(counts(recovered, source), [240, 2])
    await recovered.refresh()
    recovered.dispose()
    assert.equal(fs.readFileSync(cache + '.bak', 'utf8'), originalBackup)
    const again = f.create()
    assert.deepEqual(counts(again, source), [240, 2])
    assert.equal(again.sourceState(source).cacheDamaged, false)
  })
}

for (const mode of ['evidence', 'unknown', 'rewrite']) {
  test('a shorter log recovers only unambiguous reported input, case ' + mode, async t => {
    const f = fixture(t)
    const billed = message(1, 20, 1, 80)
    const unknown = message(2, 400, 2)
    delete unknown.data.usage.cacheReadTokens
    const extra = message(3, 40, 3, mode === 'unknown' ? 0 : 60)
    extra.data.turn = 2
    f.log([billed, unknown, extra])
    const first = f.create()
    await first.refresh()
    first.dispose()
    const data = JSON.parse(fs.readFileSync(f.cache))
    const saved = data.files[f.file]
    delete saved.checksum
    delete saved.coverageStamp
    saved.cachePrompt = {}
    saved.cachePromptTurns = {}
    fs.writeFileSync(f.cache, JSON.stringify(data))
    f.log([mode === 'rewrite' ? message(1, 10, 1, 90) : billed, unknown])
    const ledger = f.create()
    await ledger.refresh()
    const raw = await ledger.recount('dsh')
    const cmp = ledger.compareRecount(raw)
    assert.equal(cmp.shorterFiles, 1)
    if (mode === 'rewrite') {
      assert.equal(cmp.retainedTokens, 0)
      assert.equal(cmp.unexplainedTokens, 100)
      assert.equal(ledger.allCacheCoverage().unknown, 3)
      assert.match(verifyLine(ledger, raw, 'zh-CN'), /差 100/)
      return
    }
    assert.equal(cmp.retainedTokens, mode === 'unknown' ? 40 : 100)
    assert.equal(cmp.retainedCalls, 1)
    assert.equal(cmp.unexplainedTokens, 0)
    assert.equal(ledger.allCacheCoverage().unknown, mode === 'unknown' ? 3 : 0)
    assert.equal(ledger.turnCacheCoverage(id, 1).prompt, 100)
    assert.match(verifyLine(ledger, raw, 'zh-CN'), /日志变短.+缓存多/)
    assert.match(verifyLine(ledger, raw, 'en-US'), /shorter.+kept/)
    assert.equal(usageData(ledger, {}).all.hit, mode === 'unknown' ? '—' : '70%')
    ledger.dispose()
    const warm = f.create()
    await warm.refresh()
    assert.equal(warm.parsedFiles, 0)
    assert.equal(usageData(warm, {}).all.hit, mode === 'unknown' ? '—' : '70%')
  })
}

test('Codex without IDs counts different projects but never an identical exported log twice', async t => {
  const f = fixture(t, 'codex')
  const second = join(f.dir, 'alternate', 'session.v4.jsonl')
  const copy = join(f.dir, 'renamed.jsonl')
  fs.mkdirSync(join(f.dir, 'alternate'))
  const event = n => ({
    type: 'event_msg', timestamp: now, payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: n, output_tokens: 0, total_tokens: n },
    } },
  })
  write(f.file, [event(100)])
  write(second, [event(120)])
  fs.copyFileSync(second, copy)
  const result = await parseCodexLog(copy, { rootDir: f.dir })
  assert.equal(result.events[0].sessionId, result.record.id)
  assert.equal(result.events[0].eventId, 'codex:' + result.record.id + ':1')
  let ledger = f.create()
  for (let i = 0; i < 2; i++) {
    await ledger.refresh()
    assert.deepEqual(counts(ledger, 'codex'), [220, 2])
    assert.equal(ledger.compareRecount(await ledger.recount('codex')).unexplainedTokens, 0)
    ledger.dispose()
    if (i === 0) {
      fs.unlinkSync(second)
      ledger = f.create()
    }
  }
})

test('a torn anonymous Codex rewrite keeps the complete snapshot despite its changed fingerprint', async t => {
  const f = fixture(t, 'codex')
  const event = { type: 'event_msg', timestamp: now, payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 70, output_tokens: 0, total_tokens: 70 },
  } } }
  write(f.file, [event, { ...event, timestamp: now + 1 }])
  const ledger = f.create()
  await ledger.refresh()
  assert.deepEqual(counts(ledger, 'codex'), [140, 2])
  write(f.file, [event])
  fs.appendFileSync(f.file, '{')
  await ledger.refresh()
  assert.deepEqual(counts(ledger, 'codex'), [140, 2])
})

test('Claude anonymous repeated rows count separately and copied rows do not expose content in cache', async t => {
  const f = fixture(t, 'claude')
  const row = text => ({
    type: 'assistant', timestamp: now, message: {
      model: 'example', content: [{ text }], usage: { input_tokens: 50, output_tokens: 10 },
    },
  })
  const x = row('private words'), y = row('different private words')
  const second = join(f.dir, 'copy.jsonl')
  write(f.file, [x, x])
  write(second, [x, x, y])
  let ledger = f.create()
  await ledger.refresh()
  assert.deepEqual(counts(ledger, 'claude'), [180, 3])
  fs.unlinkSync(f.file)
  await ledger.refresh()
  assert.deepEqual(counts(ledger, 'claude'), [180, 3])
  ledger.dispose()
  const cache = fs.readFileSync(join(f.home, 'cache', 'dsh-go-token-usage', 'external-index.json'), 'utf8')
  assert.doesNotMatch(cache, /private words/)
  ledger = f.create()
  assert.deepEqual(counts(ledger, 'claude'), [180, 3])
  await ledger.refresh()
  assert.equal(ledger.compareRecount(await ledger.recount('claude')).unexplainedTokens, 0)
})

for (const online of [false, true]) {
  test('unpaired DSH cache reads stay out of hit rates across restart and correction, live=' + online, async t => {
    const f = fixture(t)
    const a = message(1, 20, 1, 80)
    const b = message(2, undefined, 2, 900)
    const c = message(3, 40, 2, 60)
    const check = async (ledger, corrected = false) => {
      const totals = ledger.allTime()
      assert.equal(totalTokens(totals), corrected ? 200 : 1000)
      const expected = corrected
        ? { calls: 2, withCounters: 2, prompt: 200, excludedReads: 0, unknown: 0 }
        : { calls: 2, withCounters: 1, prompt: 100, excludedReads: 900, unknown: 0 }
      for (const coverage of [
        ledger.turnCacheCoverage(id, 1), ledger.sessionCacheCoverage(id),
        ledger.windowCacheCoverage(1), ledger.allCacheCoverage(), ledger.allCacheCoverage('dsh'),
      ]) assert.deepEqual(coverage, expected)
      const panel = usageData(ledger, { sessionId: id }, 'zh')
      for (const bucket of [panel.all, panel.session, panel.today]) assert.equal(bucket.hit, corrected ? '70%' : '80%')
      const cmp = ledger.compareRecount(await ledger.recount())
      assert.equal(cmp.unexplainedTokens + cmp.unexplainedCalls + cmp.detailMismatches, 0)
    }
    f.log(online ? [a] : [a, b])
    const first = f.create()
    await first.refresh()
    if (online) live(first, b)
    await check(first)
    first.dispose()
    const second = f.create()
    await second.refresh()
    await check(second)
    f.log([a, b])
    await second.refresh()
    await check(second)
    live(second, c)
    await check(second, true)
    f.log([a, b, c])
    await second.refresh()
    await check(second, true)
    second.dispose()
    await check(f.create(), true)
  })
}

for (const source of ['dsh', 'codex', 'claude', 'antigravity']) {
  test(source + ' preserves the most complete partial snapshot across a second interrupted rewrite', async t => {
    const f = fixture(t, source === 'dsh' ? undefined : source)
    const replace = (length, truncated = true) => {
      const ids = Array.from({ length }, (_, j) => j + 1)
      if (source === 'antigravity') {
        const file = join(f.dir, 'log.db')
        fs.rmSync(file, { force: true })
        makeAntigravityDb(DatabaseSync, file, { cascadeId: id, responses: ids.map(i => ({ rid: 'r' + i, input: 100, output: 0 })) })
        if (truncated) {
          const db = new DatabaseSync(file)
          try {
            db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(length, Buffer.from([0x0a, 0xff]))
          } finally { db.close() }
        }
        return
      }
      if (source === 'dsh') f.log(ids.map(i => message(3 - length + i, 100, i)))
      if (source === 'claude') write(f.file, ids.map(i => claude('id-' + i, 100, 0)))
      if (source === 'codex') write(f.file, ids.map(i => ({
        type: 'event_msg', ordinal: i, timestamp: now + i,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100 * i, output_tokens: 0 } } },
      })))
      if (truncated) fs.appendFileSync(f.file, '{"type":')
    }
    for (const length of [3, 2, 1]) {
      replace(length)
      const l = f.create()
      await l.refresh()
      assert.deepEqual(counts(l, source), [300, 3])
      assert.equal(l.sourceState(source).scanErrors, 1)
      l.dispose()
    }
    const fresh = f.create()
    assert.deepEqual(counts(fresh, source), [300, 3])
    replace(1, false)
    await fresh.refresh()
    assert.deepEqual(counts(fresh, source), [100, 1])
    assert.equal(fresh.sourceState(source).scanErrors, 0)
  })
}

for (const surface of ['panel', 'copy', 'card']) {
  test(surface + ' uses one local day for every figure across midnight', async t => {
    const f = fixture(t)
    const before = new Date(2026, 11, 31, 23, 59, 59, 999).getTime()
    f.log([
      { ...message(1, 75, 1, 25), time: before },
      { ...message(2, 10, 2, 190), time: before + 1 },
    ])
    const l = f.create()
    await l.refresh()
    let count = 0
    l.now = () => before + (count++ ? 1 : 0)
    const read = () => {
      if (surface === 'panel') {
        const data = usageData(l, {}, 'en')
        assert.equal(data.chart.values.at(-1), Number(data.today.total))
        return [data.today.total, data.today.hit]
      }
      if (surface === 'card') {
        const value = cardData({ ledger: l, now: before, locale: 'en' }).rows[1]
        return [value.value, value.meta.match(/[0-9]+%/)?.[0]]
      }
      const text = summaryText(l, {}, 'en')
      return text.match(/Today: (\d+) tokens[^\n]*\n[^\n]*?([0-9]+%)/)?.slice(1, 3)
    }
    assert.deepEqual(read(), ['100', '25%'])
    assert.deepEqual(read(), ['200', '95%'])
    assert.equal(count, 2)
  })
}

for (const source of ['codex', 'antigravity', 'claude']) {
  test(source + ' collapses aliases already billed by an older index and rechecks a replaced link', async t => {
    const f = fixture(t, source)
    const db = source === 'antigravity'
    const raw = join(f.dir, 'raw.data')
    const [a, b, c] = ['a', 'b', 'c'].map(name => join(f.dir, name + (db ? '.db' : '.jsonl')))
    const createLog = (file, input) => {
      if (db) makeAntigravityDb(DatabaseSync, file, {
        cascadeId: '', responses: [{ rid: '', input, output: 0 }],
      })
      else write(file, [source === 'claude' ? claude(undefined, input, 0) : {
        type: 'event_msg', timestamp: now,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 0 } } },
      }])
    }
    createLog(raw, 100)
    fs.symlinkSync(raw, a)
    fs.symlinkSync(raw, b)
    const initial = f.create()
    await initial.refresh()
    assert.deepEqual(counts(initial, source), [100, 1])
    assert.equal(initial.sourceState(source).logFiles, 1)
    const index = initial.externalCacheFile
    initial.dispose()
    fs.linkSync(raw, c)
    const old = JSON.parse(fs.readFileSync(index, 'utf8'))
    const first = old[source].files[a]
    for (const [file, id] of [[b, 'old-link'], [c, 'old-hardlink']]) {
      old[source].files[file] = { ...first, id, checksum: undefined, fileKey: undefined, parserVersion: 0 }
    }
    fs.writeFileSync(index, JSON.stringify(old))
    const updated = f.create()
    await updated.refresh()
    assert.deepEqual(counts(updated, source), [100, 1])
    assert.equal(updated.sourceState(source).lostFiles, 0)
    assert.equal(updated.compareRecount(await updated.recount(source)).lostTokens, 0)
    updated.dispose()
    const warm = f.create()
    assert.deepEqual(counts(warm, source), [100, 1])
    fs.unlinkSync(b)
    createLog(b, 50)
    await warm.refresh()
    assert.deepEqual(counts(warm, source), [150, 2])
  })
}

const codexSample = n => JSON.stringify({
  type: 'event_msg', ordinal: n, timestamp: now + n,
  payload: { type: 'token_count', info: { total_token_usage: {
    input_tokens: n * 100, output_tokens: 0, cached_input_tokens: n * 90,
  } } },
})

test('Codex replaces a cached prefix once when a larger limit admits the complete rollout', async t => {
  const f = fixture(t, 'codex')
  const old = f.create({ maxLogBytes: 512 })
  fs.writeFileSync(f.file, codexSample(1) + '\n')
  await old.refresh()
  const tool = JSON.stringify({ type: 'response_item', payload: { output: 'x'.repeat(1024) } })
  fs.appendFileSync(f.file, tool + '\n' + codexSample(2) + '\n')
  await old.refresh()
  assert.deepEqual(counts(old, 'codex'), [100, 1])
  assert.equal(clientStatusLabel(old.clientStates().codex, 'zh'), '部分异常')
  old.dispose()

  for (const parsed of [1, 0]) {
    const ledger = f.create()
    await ledger.refresh()
    assert.equal(ledger.external.get('codex').parsedFiles, parsed)
    assert.equal(clientStatusLabel(ledger.clientStates().codex, 'zh'), '正常')
    assert.deepEqual(counts(ledger, 'codex'), [200, 2])
    assert.equal(ledger.allTime('codex').cached, 180)
    ledger.dispose()
  }
})

test('Codex reads past 1 GiB in both scans, flags oversized lines and respects an explicit file cap', async t => {
  const f = fixture(t, 'codex')
  const ledger = f.create()
  fs.writeFileSync(f.file, codexSample(1) + '\n')
  // One sparse oversized line. Check the usage after it without writing a GiB of fixture data.
  fs.truncateSync(f.file, 1024 ** 3)
  fs.appendFileSync(f.file, '\n' + codexSample(2) + '\n')
  await ledger.refresh()
  assert.deepEqual(counts(ledger, 'codex'), [200, 2])
  assert.equal(ledger.sourceState('codex').oversizedLogs, 0)
  assert.equal(ledger.sourceState('codex').scanErrors, 1)
  assert.equal((await ledger.recount('codex')).totals.calls, 2)
  ledger.dispose()

  const limited = f.create({ maxLogBytes: 1024 ** 3 })
  await limited.refresh()
  assert.equal(limited.sourceState('codex').oversizedLogs, 1)
  assert.deepEqual(counts(limited, 'codex'), [200, 2])
  assert.equal((await limited.recount('codex')).totals.calls, 0)
})

for (const source of ['dsh', 'claude']) {
  test(source + ' retained history does not hide a new read failure in the panel, copy or card', async t => {
    const f = fixture(t, source === 'dsh' ? null : source)
    const first = f.file
    if (source === 'dsh') f.log([message(1, 100)])
    else write(first, [claude('old', 100, 0)])
    const ledger = f.create()
    await ledger.refresh()
    fs.unlinkSync(first)
    const second = source === 'dsh' ? join(f.dir, 'session.v5.jsonl') : join(f.dir, 'new.jsonl')
    for (const [content, problem, en] of [['', '为空', 'empty'], ['{', '未读全', 'incomplete']]) {
      fs.writeFileSync(second, content)
      await ledger.refresh()
      for (const id of [source, 'all']) {
        const data = usageData(ledger, {}, 'zh-CN', id)
        assert.ok(data.updated.includes(problem))
        assert.ok(data.updated.includes('仅有缓存'))
        const copy = summaryText(ledger, {}, 'en-US', id)
        assert.ok(copy.includes(en))
        assert.match(copy, /cached only/)
        assert.match(cardData({ ledger, source: id, locale: 'zh-CN', now }).subtitle, /部分异常/)
      }
    }
  })
}

test('idle restarts keep the last distinct DSH backup without rewriting either file', async t => {
  const f = fixture(t)
  async function restart(input) {
    if (input) f.log([message(1, input, 1, 40)])
    const ledger = f.create()
    await ledger.refresh()
    ledger.dispose()
    return fs.readFileSync(f.cache)
  }
  const old = await restart(100)
  const current = await restart(200)
  assert.notDeepEqual(current, old)
  const { renameSync } = fs
  let writes = 0
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === f.cache || dest === f.cache + '.bak') writes++
    return renameSync(src, dest)
  })
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await restart(), current)
    assert.deepEqual(fs.readFileSync(f.cache + '.bak'), old)
  }
  assert.equal(writes, 0)
  fs.writeFileSync(f.cache + '.bak', '{')
  assert.deepEqual(await restart(), current)
  assert.deepEqual(fs.readFileSync(f.cache + '.bak'), current)
})

const finished = (seq, n) => ({
  type: 'assistant/attempt', seq, time: now + seq,
  data: { turn: 1, step: 1, stream: [
    { type: 'chunk', chunk: { type: 'usage', usage: message(seq, n).data.usage } },
    { type: 'chunk', chunk: { type: 'finish', reason: 'error' } },
  ] },
})

test('finished attempt closes the replacement slot after settling, including equal buckets', async t => {
  const f = fixture(t)
  const a = f.create()
  const first = finished(1, 100)
  first.data.stream.pop()
  f.log([first, finished(2, 100)])
  await a.refresh()
  assert.deepEqual(counts(a), [100, 1])
  assert.equal(a.records.get(f.file).lastSlot, null)
  live(a, message(3, 40))
  assert.deepEqual(counts(a), [140, 2])
  f.log([first, finished(2, 100), message(3, 40), message(4, 60)])
  await a.refresh()
  assert.deepEqual(counts(a), [160, 2])
  const recount = await a.recount('dsh')
  assert.equal(a.compareRecount(recount, 'dsh').unexplainedTokens, 0)
})

test('a v11 cache using pre-finish accounting is rescanned exactly once', async t => {
  const f = fixture(t)
  f.log([finished(1, 100), message(2, 60)])
  const seed = f.create()
  await seed.refresh()
  seed.dispose()
  const data = JSON.parse(fs.readFileSync(f.cache))
  const saved = data.files[f.file]
  saved.coverageStamp = saved.coverageStamp.replace(/^[^:]+:/, 'read-v2:')
  fs.writeFileSync(f.cache, JSON.stringify(data))
  for (const parsed of [1, 0]) {
    const ledger = f.create()
    await ledger.refresh()
    assert.equal(ledger.parsedFiles, parsed)
    assert.deepEqual(counts(ledger), [160, 2])
    ledger.dispose()
  }
})
