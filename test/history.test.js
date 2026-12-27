// History-retention guarantees: a younger generation, a re-created file or a stale
// cache must never silently erase usage that was already counted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync, unlinkSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { UsageLedger } from '../lib/ledger.js'
import { totalTokens } from '../lib/tally.js'
import { historyNote, summaryText, usageData, verifyLine } from '../lib/view.js'

const NOW = new Date(2026, 10, 12, 12, 0, 0).getTime()
const header = (id = 'session-aaa') => JSON.stringify({ type: 'session', version: 4, id, createdAt: NOW, cwd: '/p' })
const call = (seq, turn, step, input = 10, cached = 100, output = 5) =>
  JSON.stringify({ type: 'assistant/message', seq, time: NOW, data: { turn, step, usage: { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: output }, message: { source: { provider: 'p', model: 'm1' } } } })
const frame = (lines) => zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))

function home() {
  const root = mkdtempSync(join(tmpdir(), 'history-'))
  const dir = join(root, 'sessions', 'proj', 'session-aaa')
  mkdirSync(dir, { recursive: true })
  return { root, dir, zstd: join(dir, 'session.v4.jsonl.zstd') }
}
const tokens = (ledger) => totalTokens(ledger.allTime())

test('a header-only newer generation does not erase the complete older one', async () => {
  const h = home()
  try {
    writeFileSync(join(h.dir, 'session.v3.jsonl.zstd'), frame([header(), call(1, 1, 1), call(2, 2, 1, 20, 200, 6)]))
    writeFileSync(h.zstd, frame([header()])) // header written, first event torn
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    assert.equal(tokens(ledger), 341)
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('a whitespace-only newer generation does not erase history either', async () => {
  const h = home()
  try {
    writeFileSync(join(h.dir, 'session.v3.jsonl.zstd'), frame([header(), call(1, 1, 1), call(2, 2, 1, 20, 200, 6)]))
    writeFileSync(join(h.dir, 'session.v4.jsonl'), '\n')
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    assert.equal(tokens(ledger), 341)
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('a log re-created shorter after it disappeared keeps the counted history', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1), call(2, 2, 1, 20, 200, 6)]))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    assert.equal(tokens(ledger), 341)
    unlinkSync(h.zstd)
    await ledger.refresh()
    assert.equal(ledger.sourceState().lostFiles, 1)
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    await ledger.refresh()
    assert.equal(tokens(ledger), 341, 'the shorter re-created file must not drop billed history')
    assert.equal(ledger.sourceState().lostFiles, 0)
    const recount = await ledger.recount()
    assert.equal(ledger.compareRecount(recount).shorterFiles, 1)
    assert.match(verifyLine(ledger, recount, "zh"), /日志变短/)
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('an old cache entry without a log position is dropped on load', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    mkdirSync(join(h.root, 'cache', 'dsh-go-token-usage'), { recursive: true })
    const legacy = {
      v: 7,
      files: {},
      pending: { aaa: [{ seq: -1, time: NOW, totals: { input: 7, cached: 70, cacheWrite: 0, output: 3, reasoning: 0, calls: 1 } }] },
    }
    writeFileSync(join(h.root, 'cache', 'dsh-go-token-usage', 'index.json'), JSON.stringify(legacy))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    assert.equal(ledger.pendingCount(), 0)
    await ledger.refresh()
    assert.equal(tokens(ledger), 115)
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('an identical re-settlement in the log releases its provisional live entry', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    const u = { input: 10, cached: 100, cacheWrite: 0, output: 5, reasoning: 0, calls: 1 }
    ledger.noteLive('session-aaa', 2, NOW, u, 'm1', 1, 'p', 1)
    // 日志追平之前，实时重结算也只保留一次调用。
    assert.equal(tokens(ledger), 115)
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1), call(2, 1, 1)])) // identical settlement, seq 2
    await ledger.refresh()
    assert.equal(tokens(ledger), 115, 'the call is counted once, the live entry is gone')
    assert.equal(ledger.pendingCount(), 0)
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('aliases never reach the cache file (downgrade cannot double-count)', async () => {
  const h = home()
  const copyDir = join(h.root, 'sessions', 'proj2', 'session-aaa')
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    mkdirSync(copyDir, { recursive: true })
    cpSync(h.zstd, join(copyDir, 'session.v4.jsonl.zstd'))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    assert.equal(tokens(ledger), 115)
    ledger.dispose()
    const cache = JSON.parse(readFileSync(join(h.root, 'cache', 'dsh-go-token-usage', 'index.json'), 'utf8'))
    assert.equal(cache.v, 11)
    assert.equal(Object.keys(cache.files).length, 1, 'only the owning record is persisted')
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('a stale timezone in the cache forces a re-read of the log', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    const first = new UsageLedger({ home: h.root, now: () => NOW })
    await first.refresh()
    first.dispose()
    const cachePath = join(h.root, 'cache', 'dsh-go-token-usage', 'index.json')
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'))
    for (const rec of Object.values(cache.files)) rec.tzOffset = 12345 // a different host timezone
    writeFileSync(cachePath, JSON.stringify(cache))
    const second = new UsageLedger({ home: h.root, now: () => NOW })
    await second.refresh()
    assert.equal(second.parsedFiles, 1, 'the record was re-read for the new timezone')
    assert.equal(tokens(second), 115)
    second.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('unknown cache coverage only affects the windows it covers', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    const first = new UsageLedger({ home: h.root, now: () => NOW })
    await first.refresh()
    first.dispose()
    const cachePath = join(h.root, 'cache', 'dsh-go-token-usage', 'index.json')
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'))
    const yesterday = new Date(NOW - 86_400_000)
    const key = yesterday.getFullYear() + '-' + String(yesterday.getMonth() + 1).padStart(2, '0') + '-' + String(yesterday.getDate()).padStart(2, '0')
    cache.files['/gone/session.v4.jsonl.zstd'] = {
      id: 'session-gone',
      days: { [key]: { input: 1, cached: 0, cacheWrite: 0, output: 1, reasoning: 0, calls: 1 } },
      turns: {},
      lastSeq: 0,
      lastTime: NOW - 86_400_000,
      missing: true,
      // no cacheDays/cacheTurns: written by an older version
    }
    writeFileSync(cachePath, JSON.stringify(cache))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    assert.equal(ledger.windowCacheKnown(1), true, "today's known coverage is not poisoned by old records")
    assert.equal(ledger.sessionCacheKnown('session-aaa'), true)
    assert.equal(ledger.allCacheKnown(), false, 'the whole ledger still has an unknown day')
    const data = usageData(ledger, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.equal(data.today.hit, '90.91%')
    assert.equal(data.all.hit, '90.91%')
    assert.equal(data.all.calls, '1/2')
    assert.match(summaryText(ledger, {}, 'zh'), /旧缓存中有 1 次调用无法匹配输入量/)
    assert.doesNotMatch(summaryText(ledger, {}, 'zh'), /缺少完整计数/)
    assert.match(summaryText(ledger, {}, 'en'), /matching input totals for 1 call\./)
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('a seeded log with a lost header still skips its inherited prefix', async () => {
  const h = home()
  try {
    const lines = [
      call(0, 1, 1, 100, 1000, 10),
      call(1, 2, 1, 100, 1000, 10),
      JSON.stringify({ type: 'session/end-seed', seq: 2, time: NOW, data: { inherited: true } }),
      call(3, 3, 1, 7, 70, 3),
    ]
    writeFileSync(h.zstd, frame(lines))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    assert.equal(tokens(ledger), 80, 'the inherited prefix is not billed twice even without a header')
    assert.equal(ledger.allTime().calls, 1)
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('an inherited-prefix cut clears every aggregate field, not a hand-picked list', async () => {
  // 用空白会话作对照，新增聚合字段也必须在 end-seed 处清空。
  const cut = home()
  const blank = home()
  const identity = new Set(['id', 'origin', 'createdAt', 'isSeeded', 'inheritedCut', 'version',
    'mtimeMs', 'size', 'ctimeMs', 'tzOffset', 'partial', 'tornSeeded'])
  try {
    // No header: the inherited prefix is folded first and then cut by the marker,
    // which is the branch that has to clear the aggregate fields one by one.
    writeFileSync(cut.zstd, frame([
      call(0, 1, 1, 100, 1000, 10),
      call(1, 2, 1, 100, 1000, 10),
      JSON.stringify({ type: 'session/end-seed', seq: 2, time: NOW, data: { inherited: true } }),
    ]))
    writeFileSync(blank.zstd, frame([header()]))
    const cutLedger = new UsageLedger({ home: cut.root, now: () => NOW })
    const blankLedger = new UsageLedger({ home: blank.root, now: () => NOW })
    await cutLedger.refresh()
    await blankLedger.refresh()
    assert.equal(tokens(cutLedger), 0, 'the inherited prefix bills nothing')
    const seeded = cutLedger.records.get(cut.zstd)
    const empty = blankLedger.records.get(blank.zstd)
    assert.equal(seeded.isSeeded, true)
    const keys = new Set([...Object.keys(seeded), ...Object.keys(empty)])
    for (const key of keys) {
      if (identity.has(key)) continue
      assert.deepEqual(seeded[key], empty[key], `record field "${key}" still holds the inherited prefix`)
    }
    cutLedger.dispose()
    blankLedger.dispose()
  } finally {
    rmSync(cut.root, { recursive: true, force: true })
    rmSync(blank.root, { recursive: true, force: true })
  }
})

test('two copies of one session: Verify picks the same winner as the panel', async () => {
  // 同 id 的两份副本描述同一批调用，只能算一份。面板按「日志位置 → 引擎服务的那一代 →
  // 文件还在 → 更大」挑（#dedupeSessions）；recount 以前在日志位置打平时改成「谁 token 多
  // 挑谁」，于是同一份数据面板显示 24、核对说差 22176 —— 假的「差 N tokens」。现在两边共用
  // compareCopies()，这条用例就是那个反例。
  const root = mkdtempSync(join(tmpdir(), 'history-tie-'))
  try {
    const copies = [join(root, 'sessions', 'proj-a', 'session-aaa'), join(root, 'sessions', 'proj-b', 'session-aaa')]
    for (const dir of copies) mkdirSync(dir, { recursive: true })
    // call(seq, turn, step, input, cached, output): same log position (seq 1, 2), so only
    // the generation separates them — v4 is far fatter, v5 is what the engine serves.
    const fat = [header(), call(1, 1, 0, 1000, 10000, 100), call(2, 2, 0, 1000, 10000, 100)].join('\n') + '\n'
    const slim = [header(), call(1, 1, 0, 1, 10, 1), call(2, 2, 0, 1, 10, 1)].join('\n') + '\n'
    writeFileSync(join(copies[0], 'session.v4.jsonl'), fat)
    writeFileSync(join(copies[1], 'session.v5.jsonl'), slim)
    const ledger = new UsageLedger({ home: root, now: () => NOW })
    await ledger.refresh()
    assert.equal(tokens(ledger), 24, 'the panel counts the generation the engine serves (2 × 12)')
    const recount = await ledger.recount()
    assert.equal(totalTokens(recount.totals), 24, 'and Verify reads the same copy, not the fatter one (2 × 11100)')
    assert.match(verifyLine(ledger, recount), /一致/, 'so the check line says consistent')
    ledger.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a damaged cache falls back to the backup instead of losing history', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    const first = new UsageLedger({ home: h.root, now: () => NOW })
    await first.refresh()
    first.dispose()
    const second = new UsageLedger({ home: h.root, now: () => NOW })
    await second.refresh()
    second.dispose() // a second save turns the first cache into index.json.bak
    const cacheDir = join(h.root, 'cache', 'dsh-go-token-usage')
    writeFileSync(join(cacheDir, 'index.json'), '{not json')
    const third = new UsageLedger({ home: h.root, now: () => NOW })
    assert.equal(tokens(third), 115, 'history survived through the backup')
    assert.equal(third.sourceState().cacheDamaged, true)
    await third.refresh()
    assert.equal(tokens(third), 115)
    third.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('a corrupt index.json never overwrites a good .bak, and no .tmp is left behind', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    const first = new UsageLedger({ home: h.root, now: () => NOW })
    await first.refresh()
    first.dispose()
    const second = new UsageLedger({ home: h.root, now: () => NOW })
    await second.refresh()
    second.dispose()
    const cacheDir = join(h.root, 'cache', 'dsh-go-token-usage')
    const bakPath = join(cacheDir, 'index.json.bak')
    const goodBak = readFileSync(bakPath, 'utf8')
    assert.doesNotThrow(() => JSON.parse(goodBak))
    writeFileSync(join(cacheDir, 'index.json'), '{not json')
    const third = new UsageLedger({ home: h.root, now: () => NOW })
    await third.refresh()
    third.dispose()
    assert.equal(readFileSync(bakPath, 'utf8'), goodBak, 'the good backup was kept')
    assert.doesNotThrow(() => JSON.parse(readFileSync(join(cacheDir, 'index.json'), 'utf8')))
    assert.deepEqual(readdirSync(cacheDir).filter((name) => name.endsWith('.tmp')), [])
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('an empty log is called out instead of being reported as "no logs"', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    const emptyDir = join(h.root, 'sessions', 'proj', 'session-empty')
    mkdirSync(emptyDir, { recursive: true })
    writeFileSync(join(emptyDir, 'session.v4.jsonl.zstd'), Buffer.alloc(0))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    assert.equal(ledger.sourceState().emptyLogs, 1)
    assert.equal(historyNote(ledger, 'zh-CN'), '1 个日志为空，统计可能偏少')
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('a call-count-only mismatch still shows up in Verify', async () => {
  const h = home()
  try {
    writeFileSync(h.zstd, frame([header(), call(1, 1, 1)]))
    const ledger = new UsageLedger({ home: h.root, now: () => NOW })
    await ledger.refresh()
    const rec = [...ledger.records.values()][0]
    rec.totals.calls += 1 // calls differ, tokens do not
    const line = verifyLine(ledger, await ledger.recount(), 'zh-CN')
    assert.equal(line, '核对：差 1 次')
    ledger.dispose()
  } finally {
    rmSync(h.root, { recursive: true, force: true })
  }
})

test('legacy denominators: infer complete days, exclude both sides of missing mixed days, rescan surviving logs', async t => {
  const h = home()
  t.after(() => rmSync(h.root, { recursive: true, force: true }))
  const unknown = JSON.parse(call(2, 1, 2, 400, 0, 10))
  delete unknown.data.usage.cacheReadTokens
  writeFileSync(h.zstd, frame([header(), call(1, 1, 1, 20, 80), JSON.stringify(unknown)]))
  const options = { home:h.root, now:() => NOW }
  const first = new UsageLedger(options)
  await first.refresh()
  first.dispose()
  const index = join(h.root, 'cache', 'dsh-go-token-usage', 'index.json')
  const cache = JSON.parse(readFileSync(index, 'utf8'))
  const mixed = cache.files[h.zstd]
  delete mixed.checksum
  delete mixed.cachePrompt
  delete mixed.cachePromptTurns
  const day = Object.keys(mixed.days)[0]
  const full = { input:60, cached:40, cacheWrite:0, output:5, reasoning:0, calls:1 }
  cache.files['/gone/full'] = { id:'full', days:{[day]:full}, turns:{1:full}, cacheDays:{[day]:1}, cacheTurns:{1:1}, missing:true }
  cache.files['/gone/mixed'] = { ...mixed, id:'unavailable', missing:true }
  writeFileSync(index, JSON.stringify(cache))
  const ledger = new UsageLedger(options)
  t.after(() => ledger.dispose())
  assert.equal(usageData(ledger, {}).all.hit, '40%')
  assert.equal(usageData(ledger, {}).all.calls, '1/5')
  assert.equal(ledger.turnCacheCoverage('full', 1).prompt, 100)
  await ledger.refresh()
  const result = usageData(ledger, {sessionId:'aaa'})
  assert.equal(result.all.hit, '60%')
  assert.equal(result.all.calls, '2/5')
  assert.equal(result.today.hit, result.all.hit)
  assert.equal(result.session.hit, '80%')
  assert.equal(result.session.calls, '1/2')
  assert.equal(ledger.allTime().cached, 200)
  assert.equal(ledger.allCacheCoverage().excludedReads, 80)
  assert.equal(ledger.allCacheCoverage().prompt, 200)
})

test('a complete turn breakdown can supply a missing daily denominator and vice versa', async t => {
  const first = { ...JSON.parse(call(1, 1, 1, 20, 80)), time: NOW - 86400000 }
  const second = JSON.parse(call(2, 2, 1, 400, 0))
  delete second.data.usage.cacheReadTokens
  for (const kind of ['day', 'turn', 'no turns', 'different counts', 'different tokens', 'multiple gaps']) {
    const h = home()
    t.after(() => rmSync(h.root, { recursive: true, force: true }))
    const mixedTurn = kind === 'turn'
    const a = { ...first, time: mixedTurn ? first.time : NOW }
    const b = mixedTurn ? { ...second, data: { ...second.data, turn: 1, step: 2 } } : second
    writeFileSync(h.zstd, frame([header(), JSON.stringify(a), JSON.stringify(b)]))
    const open = () => new UsageLedger({ home: h.root, now: () => NOW })
    const initial = open()
    await initial.refresh()
    initial.dispose()
    unlinkSync(h.zstd)
    const index = join(h.root, 'cache', 'dsh-go-token-usage', 'index.json')
    const data = JSON.parse(readFileSync(index))
    const record = data.files[h.zstd]
    for (const key of ['checksum', 'coverageStamp', 'cachePrompt', 'cachePromptTurns', 'lastSlot']) delete record[key]
    if (kind === 'no turns') record.turns = {}
    if (kind === 'different counts') record.cacheTurns[2] = 1
    if (kind === 'different tokens') record.turns[2].input++
    if (kind === 'multiple gaps') {
      const bucket = Object.values(record.days)[0]
      record.days['2024-01-01'] = bucket
      record.cacheDays['2024-01-01'] = 1
      record.turns[3] = record.turns[1]
      record.turns[4] = record.turns[2]
      record.cacheTurns[3] = 1
    }
    writeFileSync(index, JSON.stringify(data))
    const recovered = kind === 'day' || mixedTurn
    for (let pass = 0; pass < 2; pass++) {
      const current = open()
      t.after(() => current.dispose())
      await current.refresh()
      const coverage = current.allCacheCoverage()
      assert.equal(coverage.prompt, recovered ? 100 : 0, kind)
      assert.equal(coverage.withCounters, recovered ? 1 : 0, kind)
      assert.equal(usageData(current, {}).all.hit, recovered ? '80%' : '—', kind)
      if (recovered) assert.equal(current.turnCacheCoverage('session-aaa', 1).prompt, 100)
      current.dispose()
    }
  }
})
