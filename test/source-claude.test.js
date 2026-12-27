import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, linkSync, unlinkSync, writeFileSync, readFileSync, appendFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { UsageLedger } from '../lib/ledger.js'
import { parseClaudeLog, resolveClaudeDir } from '../lib/sources/claude.js'
import { discoverJsonlFiles, splitLines } from '../lib/sources/common.js'
import { cardData } from '../lib/render.js'
import { usageData, usageView, summaryText } from '../lib/view.js'
import { totalTokens } from '../lib/tally.js'

const now = Date.parse('2026-12-24T12:00:00Z')
const row = (id, output = 10, read = 80) => JSON.stringify({
  type: 'assistant', sessionId: 'same-chat', timestamp: new Date(now).toISOString(),
  message: {
    id, model: 'claude-test', content: [{ text: 'private words' }],
    usage: { input_tokens: 15, output_tokens: output, cache_read_input_tokens: read,
      cache_creation_input_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 5 } },
  },
})

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'claude-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects')
  const dir = join(root, 'project')
  const sub = join(dir, 'chat', 'subagents')
  mkdirSync(sub, { recursive: true })
  mkdirSync(join(home, 'sessions'))
  const file = join(dir, 'chat.jsonl')
  const env = { CLAUDE_CONFIG_DIR: home, CODEX_HOME: home + '/none', ANTIGRAVITY_APP_DATA_DIR: home + '/none' }
  return { home, root, sub, file, options: { home, now: () => now, env } }
}

test('Claude Code counts final assistant usage once, including disjoint read and creation tokens', async (t) => {
  const { file, root } = fixture(t)
  writeFileSync(file, [row('a', 1), row('a'), row('a'), row('b', 10, 0),
    row('c', 20, null), row('d', -1), row('e').replace('assistant', 'user'), '{'].join('\n'))
  const { record, events } = await parseClaudeLog(file, { rootDir: root })
  assert.deepEqual(record.totals, { input: 45, cached: 80, cacheWrite: 15, output: 40, calls: 3, reasoning: 0 })
  assert.deepEqual(events.map(e => e.cacheCounters), [true, true, false])
  assert.equal(record.partial, true)
  assert.equal(JSON.stringify(record).includes('private words'), false)
  assert.equal(resolveClaudeDir({ env: { DSH_TOKEN_USAGE_CLAUDE_DIR: root, CLAUDE_CONFIG_DIR: '/other' } }), root)
})

test('Claude detection respects old consent, per-client opt-in, switches and restart', async (t) => {
  const { file, home, options } = fixture(t)
  writeFileSync(file, row('a'))
  const cache = join(home, 'cache', 'dsh-go-token-usage')
  mkdirSync(cache, { recursive: true })
  writeFileSync(join(cache, 'external-config.json'), JSON.stringify({v: 1, consent: 'granted', sources: { codex: {enabled:true} }}))
  const ledger = new UsageLedger(options)
  const cfg = ledger.externalConfig()
  assert.ok(cfg.sources.claude.detected)
  assert.equal(cfg.sources.claude.enabled, false)
  await ledger.refresh()
  assert.equal(ledger.allTime().calls, 0)
  assert.equal(ledger.external.get('claude').records.size, 0)
  assert.deepEqual(ledger.availableSources(), ['dsh'])
  const view = usageView({}, {}, {clients: cfg.sources, externalEnabled: true})
  assert.match(view.children.at(-1).label, /已检测到 Claude/)
  const menu = view.children.at(-1).children.find(c => c.type === 'list')
  assert.deepEqual(menu.items.map(i => i.action), ['enable-claude'])
  ledger.setExternalSources({claude:true})
  await ledger.refresh()
  assert.deepEqual(ledger.availableSources(), ['all', 'dsh', 'claude'])
  assert.equal(totalTokens(ledger.allTime()), 110)
  ledger.dispose()
  assert.ok(!readFileSync(join(cache, 'external-index.json'), 'utf8').includes('private words'))
  const second = new UsageLedger(options)
  assert.equal(second.allTime('claude').calls, 1)
  second.setExternalSources({claude:false})
  assert.equal(second.allTime().calls, 0)
  second.dispose()
})

test('Claude subagents, copied rows, cache, filtered exports and recount use the same population', async (t) => {
  const { file, sub, options } = fixture(t)
  writeFileSync(file, row('a'))
  const agent = join(sub, 'agent-1.jsonl')
  writeFileSync(agent, [row('a'), row('b')].join('\n'))
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  const ledger = new UsageLedger(options)
  await ledger.refresh()
  assert.equal(ledger.allTime().calls, 2)
  assert.equal(ledger.window(1, 'claude').cached, 160)
  const data = usageData(ledger, {}, 'zh', 'claude')
  assert.equal(data.today.hit, '80%')
  assert.deepEqual(data.modelRows, [['claude-test', 'Claude', '220']])
  const view = usageView({}, {}, {sources:ledger.availableSources(), clients:ledger.externalConfig().sources, externalEnabled: true})
  assert.deepEqual(view.children[0].options.map(o => o.label), ['全部', 'DSH', 'Claude'])
  assert.match(summaryText(ledger, {}, 'zh', 'claude'), /Claude[\s\S]*80%/)
  assert.equal(cardData({ledger, source:'all'}).clients.at(-1).name, 'Claude')
  assert.equal((await ledger.recount('claude')).totals.calls, 2)
  appendFileSync(agent, '\n'+row('c'))
  await ledger.refresh()
  assert.equal(ledger.allTime().calls, 3)
  ledger.dispose()
  const again = new UsageLedger(options)
  await again.refresh()
  assert.equal(again.allTime().calls, 3)
  assert.equal(again.compareRecount(await again.recount()).unexplainedTokens, 0)
  again.dispose()
})

test('external JSONL sources reject directory symlinks escaping the configured root', async t => {
  const { home, root } = fixture(t)
  const elsewhere = join(home, 'elsewhere')
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, 'secret.jsonl'), row('secret'))
  symlinkSync(elsewhere, join(root, 'link'), 'dir')
  assert.deepEqual((await discoverJsonlFiles(root)).files, [])
  await assert.rejects(parseClaudeLog(join(root, 'link', 'secret.jsonl'), {rootDir:root}), /escapes/)
})

test('splitLines enforces byte limits inside chunks, across boundaries and at EOF', async () => {
  const chunks = [Buffer.from('oversize\n好\n123'), Buffer.from('4\n5\n6')]
  assert.deepEqual(await Array.fromAsync(splitLines(chunks, {maxLineBytes:3})), ['好','5','6'])
  await assert.rejects(Array.fromAsync(splitLines(chunks, {maxLines:4})), /too many/)
})

test('moving Claude logs in either sort direction preserves one copy across reload and append', async t => {
  const {file, root, options} = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  writeFileSync(file, row('original'))
  const initial = new UsageLedger(options)
  await initial.refresh()
  initial.dispose()
  const first = new UsageLedger(options)
  const moved = join(root, 'a.jsonl')
  renameSync(file, moved)
  await first.refresh()
  assert.equal(first.allTime().calls, 1)
  assert.equal(first.compareRecount(await first.recount('claude')).unexplainedTokens, 0)
  first.dispose()
  const next = new UsageLedger(options)
  t.after(() => next.dispose())
  assert.equal(next.allTime().calls, 1)
  renameSync(moved, file)
  appendFileSync(file, '\n' + row('new'))
  await next.refresh()
  assert.equal(next.allTime().calls, 2)
  assert.equal(next.compareRecount(await next.recount('claude')).unexplainedTokens, 0)
})

test('Claude duplicate becomes billable again when the owning log is rewritten', async t => {
  const {file, root, options} = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  const owner = join(root, 'a.jsonl')
  writeFileSync(owner, row('first'))
  writeFileSync(file, row('first'))
  const first = new UsageLedger(options)
  await first.refresh()
  assert.equal(first.allTime().calls, 1)
  first.dispose()
  writeFileSync(owner, row('replacement'))
  const next = new UsageLedger(options)
  t.after(() => next.dispose())
  await next.refresh()
  assert.equal(next.allTime().calls, 2)
  assert.equal(next.compareRecount(await next.recount('claude')).unexplainedTokens, 0)
})

test('Claude accepts numeric Unix seconds and millisecond strings on the same day', async t => {
  const { file, root } = fixture(t)
  const times = [now / 1000, String(now / 1000 + 0.123), String(now + 234)]
  const lines = times.map((timestamp, i) => ({ ...JSON.parse(row(String(i))), timestamp }))
  writeFileSync(file, lines.map(x => JSON.stringify(x)).join('\n'))
  const { events, record } = await parseClaudeLog(file, { rootDir: root })
  assert.deepEqual(events.map(event => event.timestamp), [now, now + 123, now + 234])
  assert.equal(Object.keys(record.days).length, 1)
})

for (const kind of ['file', 'directory', 'hardlink', 'rename']) {
  test('Claude without response IDs counts a ' + kind + ' alias once after removal and restart', async t => {
    const { file, root, options } = fixture(t)
    const message = JSON.parse(row('example'))
    delete message.message.id
    writeFileSync(file, JSON.stringify(message))
    const alias = join(root, 'a.jsonl')
    if (kind === 'file') symlinkSync(file, alias)
    if (kind === 'directory') symlinkSync(join(root, 'project'), alias, 'dir')
    if (kind === 'hardlink') linkSync(file, alias)
    const settings = { ...options, externalSources: { claude: { dir: root } } }
    const ledger = new UsageLedger(settings)
    try {
      await ledger.refresh()
      assert.equal(ledger.allTime('claude').calls, 1)
      if (kind === 'rename') renameSync(file, alias)
      else unlinkSync(alias)
      await ledger.refresh()
      assert.equal(ledger.allTime('claude').calls, 1)
      const result = ledger.compareRecount(await ledger.recount('claude'))
      assert.equal(result.lostTokens, 0)
      assert.equal(result.unexplainedTokens, 0)
    } finally {
      ledger.dispose()
    }
    const warm = new UsageLedger(settings)
    try {
      assert.equal(warm.allTime('claude').calls, 1)
      await warm.refresh()
      assert.equal(warm.allTime('claude').calls, 1)
    } finally {
      warm.dispose()
    }
  })
}

test('invalid explicit paths cannot enable fallback directories or scan a filesystem root', async t => {
  const { root, home } = fixture(t)
  for (const dir of ['//', '/tmp/..', '/proc/self', '/dev/null']) {
    assert.equal(resolveClaudeDir({ dir, env: { CLAUDE_CONFIG_DIR: home } }), '')
  }
  const link = join(root, 'bad-root')
  symlinkSync('/', link, 'dir')
  const result = await discoverJsonlFiles(link, AbortSignal.abort())
  assert.equal(result.rootError, true)
  assert.deepEqual(result.files, [])
})

test('deep project logs are found, recursion limits and file escapes are reported', async t => {
  const { root, home } = fixture(t)
  const dir = join(root, 'd/'.repeat(12))
  mkdirSync(join(dir, 'd/'.repeat(40)), { recursive: true })
  const regular = join(dir, 'a.jsonl')
  const outside = join(home, 'b.jsonl')
  writeFileSync(regular, row('a'))
  writeFileSync(outside, row('b'))
  symlinkSync(outside, join(dir, 'link.jsonl'))
  const result = await discoverJsonlFiles(root)
  assert.deepEqual(result.files.map(entry => entry.file), [regular])
  assert.equal(result.unavailable.length, 2)
})

test('Claude uses the write breakdown only when the aggregate is absent', async t => {
  const { file } = fixture(t)
  const ttl = { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 14 }
  const content = [undefined, null, 20, 10].map((total, i) => {
    const a = JSON.parse(row('a' + i))
    a.message.usage.cache_creation = ttl
    a.message.usage.cache_creation_input_tokens = total
    return JSON.stringify(a)
  })
  writeFileSync(file, content.join('\n'))
  const { record, events } = await parseClaudeLog(file)
  assert.deepEqual(events.map(e => e.cacheWrite), [20, 20, 20, 10])
  assert.equal(record.totals.cacheWrite, 70)
  assert.equal(record.rawTokens, 490)
  assert.deepEqual(Object.values(record.cachePrompt), [450])
})

test('Claude combines cumulative output with reported inputs from the same response in either order', async t => {
  const { file } = fixture(t)
  const initial = row('same', 2)
  const final = JSON.parse(row('same'))
  final.timestamp = now + 1
  final.message.usage = { output_tokens: 50 }
  const last = JSON.stringify(final)
  for (const blocks of [[initial, last], [last, initial], [initial, last, initial]]) {
    writeFileSync(file, blocks.join('\n'))
    const { record } = await parseClaudeLog(file)
    assert.equal(record.rawEventCount, 1)
    assert.equal(record.rawTokens, 150)
    assert.equal(record.totals.output, 50)
    assert.equal(record.totals.cached, 80)
    assert.equal(record.lastTime, now + 1)
  }
})

test('missing Claude inputs cannot inflate another response’s hit rate on the same day', async t => {
  const { file, options } = fixture(t)
  const missing = JSON.parse(row('unknown', 20, 900))
  delete missing.message.usage.input_tokens
  writeFileSync(file, [row('complete'), JSON.stringify(missing)].join('\n'))
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  for (const parsed of [1, 0]) {
    const a = new UsageLedger(options)
    t.after(() => a.dispose())
    await a.refresh()
    assert.equal(a.external.get('claude').parsedFiles, parsed)
    for (const source of ['claude', 'all']) {
      assert.equal(a.allTime(source).cached, 980)
      for (const c of [a.allCacheCoverage(source), a.windowCacheCoverage(1, source)]) {
        assert.deepEqual(c, { calls: 2, withCounters: 1, prompt: 100, excludedReads: 900, unknown: 0 })
      }
      const { today } = usageData(a, {}, 'zh', source)
      assert.equal(today.hit, '80%')
      assert.equal(today.hitLabel, '已报命中率')
      assert.equal(today.calls, '1/2')
      assert.match(summaryText(a, {}, 'zh', source), /80%.*1\/2.*80 \/ 100/)
      assert.match(summaryText(a, {}, 'zh', source), /1 次调用缺少完整计数/)
      assert.match(summaryText(a, {}, 'en', source), /One call lacks complete counters/)
      const fresh = await a.recount(source)
      assert.equal(a.compareRecount(fresh, source).detailMismatches, 0)
    }
    a.dispose()
  }
})

function block(index) {
  const usage = [
    { input_tokens: 16, cache_read_input_tokens: 700, cache_creation_input_tokens: 11, output_tokens: 1 },
    { input_tokens: 15, cache_read_input_tokens: 900, cache_creation_input_tokens: 23, output_tokens: 3 },
    { output_tokens: 17 },
    { output_tokens: 80 },
  ][index]
  return JSON.stringify({
    type: 'assistant', timestamp: now + index,
    message: { id: 'private-message-id', model: 'sample', content: 'private-chat-text', usage },
  })
}

test('out-of-order Claude stream blocks track the last observation of each counter', async t => {
  const { file } = fixture(t)
  for (const order of [[0, 2, 1, 3], [3, 0, 1, 2], [1, 2, 0, 3], [3, 2, 1, 0]]) {
    writeFileSync(file, order.map(block).join('\n'))
    const { record } = await parseClaudeLog(file)
    assert.equal(record.eventCount, 1)
    assert.equal(record.totals.input, 15)
    assert.equal(record.totals.output, 80)
    assert.equal(record.totals.cached, 900)
    assert.equal(record.totals.cacheWrite, 23)
    assert.equal(record.lastTime, now + 3)
  }
})

for (const removeFirst of [false, true]) {
  test('a partial Claude copy cannot replace a complete response after restart, input removed=' + removeFirst, async t => {
    const { file, root, home, options } = fixture(t)
    options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
    const output = join(root, 'tail.jsonl')
    const write = () => {
      writeFileSync(file, [block(0), block(1)].join('\n'))
      writeFileSync(output, [block(2), block(3)].join('\n'))
    }
    write()
    const check = async (missing = 0) => {
      const ledger = new UsageLedger(options)
      t.after(() => ledger.dispose())
      await ledger.refresh()
      assert.equal(totalTokens(ledger.allTime()), 1018)
      assert.equal(ledger.allTime('claude').calls, 1)
      assert.equal(ledger.allTime('claude').cached, 900)
      assert.equal(ledger.allCacheCoverage('claude').prompt, 938)
      for (const source of ['claude', 'all']) {
        const compare = ledger.compareRecount(await ledger.recount(source), source)
        assert.equal(compare.lostTokens, missing)
        assert.equal(compare.unexplainedTokens, 0)
        assert.equal(compare.unexplainedCalls, 0)
        assert.equal(compare.detailMismatches, 0)
      }
      ledger.dispose()
    }
    await check()
    const cache = readFileSync(join(home, 'cache', 'dsh-go-token-usage', 'external-index.json'), 'utf8')
    assert.doesNotMatch(cache, /private-message-id|private-chat-text/)
    unlinkSync(removeFirst ? file : output)
    await check(removeFirst ? 938 : 77)
    await check(removeFirst ? 938 : 77)
    write()
    await check()
  })
}

test('a truncated contributor retains its counters until it is readable or replaced', async t => {
  const { file, root, options } = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  const output = join(root, 'tail.jsonl')
  writeFileSync(file, block(1))
  writeFileSync(output, block(3))
  const ledger = new UsageLedger(options)
  t.after(() => ledger.dispose())
  await ledger.refresh()
  for (const temporary of ['', '\n', ' \t\n', '{invalid}', block(3)]) {
    writeFileSync(output, temporary)
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), 1018)
  }
  writeFileSync(output, row('other'))
  await ledger.refresh()
  assert.equal(totalTokens(ledger.allTime()), 941 + 110)
  assert.equal(ledger.allTime().calls, 2)
  assert.equal(ledger.compareRecount(await ledger.recount('claude'), 'claude').unexplainedTokens, 0)
})

test('explicit zero fragments fill missing inputs or reads without erasing usage or changing days', async t => {
  const sample = (id, usage, offset = 0) => JSON.stringify({
    type: 'assistant', timestamp: now + offset, message: { id, model: 'sample', usage },
  })
  const a = sample('a', { input_tokens: 10, output_tokens: 4 })
  const miss = sample('a', { cache_read_input_tokens: 0 }, 86400000)
  const b = sample('b', { cache_read_input_tokens: 40, output_tokens: 5 })
  const hit = sample('b', { input_tokens: 0 }, -86400000)
  const c = sample('c', { input_tokens: 10, cache_read_input_tokens: 30, output_tokens: 8 })
  const zero = sample('c', { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }, 1)
  const free = sample('unbilled', { cache_read_input_tokens: 0 })
  for (const groups of [
    [[a, miss, b, hit, c, zero, free]],
    [[zero, c, hit, b, miss, a], [free]],
    [[a, b, c], [miss, hit, zero, free]],
    [[hit], [miss], [a], [c, zero], [b], [free]],
  ]) {
    const { options, root } = fixture(t)
    options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
    groups.forEach((group, i) => writeFileSync(join(root, i + '.jsonl'), group.join('\n')))
    for (const parsed of [groups.length, 0]) {
      const ledger = new UsageLedger(options)
      t.after(() => ledger.dispose())
      await ledger.refresh()
      assert.equal(ledger.external.get('claude').parsedFiles, parsed)
      assert.equal(ledger.sourceState('claude').scanErrors, 0)
      assert.deepEqual(ledger.windowCacheCoverage(1), { calls: 3, withCounters: 3, prompt: 90, excludedReads: 0, unknown: 0 })
      assert.equal(ledger.allTime().cached, 70)
      assert.equal(ledger.allTime().input, 20)
      assert.equal(ledger.allTime().output, 17)
      assert.equal(usageData(ledger, {}, 'zh', 'claude').today.hit, '77.78%')
      const fresh = await ledger.recount('claude')
      assert.deepEqual(fresh.unavailable, [])
      assert.equal(ledger.compareRecount(fresh, 'claude').detailMismatches, 0)
      ledger.dispose()
    }
  }
})

test('joined counters do not make a restored or appended Claude file look shorter', async t => {
  const { options, root, file } = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  const tail = join(root, 'tail.jsonl')
  const message = (id, usage) => JSON.stringify({ type: 'assistant', timestamp: now, message: { id, usage } })
  const base = message('same', { input_tokens: 30 })
  const first = message('same', { cache_read_input_tokens: 40, output_tokens: 5 })
  const miss = message('new', { cache_read_input_tokens: 0 })
  writeFileSync(file, base)
  writeFileSync(tail, [first, miss].join('\n'))
  async function check(extra = false) {
    const ledger = new UsageLedger(options)
    t.after(() => ledger.dispose())
    await ledger.refresh()
    const expected = extra ? 2 : 1
    assert.equal(ledger.allTime().calls, expected)
    assert.equal(ledger.allCacheCoverage().withCounters, expected)
    assert.equal(ledger.allCacheCoverage().prompt, extra ? 76 : 70)
    assert.equal(ledger.sourceState('claude').scanErrors, 0)
    const fresh = await ledger.recount('claude')
    const diff = ledger.compareRecount(fresh, 'claude')
    assert.equal(diff.detailMismatches, 0)
    assert.equal(diff.unexplainedTokens, 0)
    assert.equal(diff.unexplainedCalls, 0)
    ledger.dispose()
  }
  await check()
  unlinkSync(file)
  await check()
  writeFileSync(file, base)
  await check()
  appendFileSync(tail, '\n' + message('new', { input_tokens: 6, output_tokens: 3 }))
  await check(true)
  await check(true)
})

function linkedRow({ id, requestId, uuid, extra = 0, usage }) {
  return JSON.stringify({
    type: 'assistant', timestamp: now + extra, requestId, uuid,
    message: { id, model: 'claude-test', usage: usage ?? { input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 1 } },
  })
}

const full = linkedRow({ id: 'secret-msg', requestId: 'secret-req', uuid: 'secret-uuid' })
const last = linkedRow({ requestId: 'secret-req', uuid: 'secret-tail', extra: 4, usage: { output_tokens: 10 } })

test('Claude blocks with fewer identifiers resolve in either order without collapsing different messages', async t => {
  const { file } = fixture(t)
  const finish = linkedRow({ uuid: 'secret-uuid', extra: 6, usage: { output_tokens: 10 } })
  const write = linkedRow({ uuid: 'secret-tail', extra: 3, usage: { cache_creation_input_tokens: 5 } })
  const other = linkedRow({ id: 'other', requestId: 'secret-req', uuid: 'other-uuid' })
  for (const [rows, expected, calls] of [
    [[full, last], 110, 1], [[full, finish], 110, 1], [[full, last, write], 115, 1],
    [[full, other], 202, 2], [[other, full, finish], 211, 2],
  ]) for (const order of [rows, rows.slice().reverse()]) {
    writeFileSync(file, order.join('\n'))
    const { record, events } = await parseClaudeLog(file)
    assert.equal(totalTokens(record.totals), expected)
    assert.equal(events.length, calls)
    assert.equal(record.partial, false)
    assert.doesNotMatch(JSON.stringify(record), /secret-/)
  }
})

for (const reverse of [false, true]) {
  test('Claude response links survive split files, moves and cold verification, reversed=' + reverse, async t => {
    const { file, root, options, home } = fixture(t)
    options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
    const [first, tail] = reverse ? [join(root, 'z.jsonl'), file] : [file, join(root, 'z.jsonl')]
    const check = async (count = 110) => {
      const ledger = new UsageLedger(options)
      try {
        await ledger.refresh()
        assert.equal(ledger.allTime().calls, 1)
        assert.equal(totalTokens(ledger.allTime()), count)
        assert.equal(ledger.sourceState('claude').scanErrors, 0)
        const comparison = ledger.compareRecount(await ledger.recount('claude'), 'claude')
        assert.equal(comparison.unexplainedTokens, 0)
        assert.equal(comparison.unexplainedCalls, 0)
        assert.equal(comparison.detailMismatches, 0)
      } finally {
        ledger.dispose()
      }
    }
    writeFileSync(tail, last)
    await check(10)
    writeFileSync(first, full)
    await check()
    await check()
    assert.doesNotMatch(readFileSync(join(home, 'cache', 'dsh-go-token-usage', 'external-index.json'), 'utf8'), /secret-/)
    unlinkSync(reverse ? first : tail)
    await check()
    await check()
    writeFileSync(reverse ? first : tail, reverse ? full : last)
    await check()
  })
}

test('a missing Claude owner can leave identity evidence without retaining charges', async t => {
  const { file, root, options } = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  writeFileSync(file, linkedRow({ id: 'a', requestId: 'r', uuid: 'u', extra: 2 }))
  writeFileSync(join(root, 'b.jsonl'), linkedRow({ requestId: 'r' }))
  writeFileSync(join(root, 'c.jsonl'), linkedRow({ uuid: 'u' }))
  const check = async count => {
    const ledger = new UsageLedger(options)
    try {
      await ledger.refresh()
      assert.equal(ledger.allTime().calls, count)
      assert.equal(totalTokens(ledger.allTime()), 101 * count)
      assert.equal(ledger.sourceState('claude').lostFiles, 0)
      const comparison = ledger.compareRecount(await ledger.recount('claude'), 'claude')
      assert.equal(comparison.lostFiles, 0)
      assert.equal(comparison.unexplainedTokens, 0)
      assert.equal(comparison.unexplainedCalls, 0)
      assert.equal(comparison.detailMismatches, 0)
    } finally {
      ledger.dispose()
    }
  }
  await check(1)
  unlinkSync(file)
  await check(1)
  await check(1)
  writeFileSync(join(root, 'd.jsonl'), linkedRow({ id: 'other' }))
  await check(2)
  await check(2)
})

test('one-to-one Claude links read each split log once per scan or verification', async t => {
  const { file, root, options } = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  const tail = join(root, 'tail.jsonl')
  writeFileSync(file, full)
  writeFileSync(tail, last)
  const open = fsp.open
  const reads = []
  t.mock.method(fsp, 'open', (path, ...args) => {
    if (path === file || path === tail) reads.push(path)
    return open(path, ...args)
  })
  const ledger = new UsageLedger(options)
  t.after(() => ledger.dispose())
  await ledger.refresh()
  assert.deepEqual(reads.splice(0).sort(), [file, tail].sort())
  await ledger.refresh()
  assert.equal(reads.length, 0)
  const comparison = ledger.compareRecount(await ledger.recount('claude'), 'claude')
  assert.deepEqual(reads.sort(), [file, tail].sort())
  assert.equal(comparison.unexplainedTokens, 0)
  assert.equal(totalTokens(ledger.allTime()), 110)
})

test('an ambiguous Claude request does not silently collapse two distinct responses', async t => {
  const { file } = fixture(t)
  const other = linkedRow({ id: 'other', requestId: 'secret-req', uuid: 'other-uuid' })
  writeFileSync(file, [full, other, last].join('\n'))
  const { record } = await parseClaudeLog(file)
  assert.equal(record.partial, true)
  assert.equal(record.totals.input, 40)
  assert.equal(record.totals.cached, 160)
})

for (const first of ['input', 'output']) {
  test(`rotated Claude logs join a cached ${first} block without charging unrelated calls twice`, async t => {
    const { file, root, home, options } = fixture(t)
    options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
    const head = [block(1), row('unrelated')].join('\n')
    const tail = block(3)
    writeFileSync(file, first === 'input' ? head : tail)
    const original = new UsageLedger(options)
    await original.refresh()
    original.dispose()
    unlinkSync(file)
    const copy = join(root, 'copy.jsonl')
    writeFileSync(copy, first === 'input' ? tail : head)
    for (let boot = 0; boot < 4; boot++) {
      const l = new UsageLedger(options)
      t.after(() => l.dispose())
      await l.refresh()
      assert.deepEqual(l.allTime('claude'), { input: 30, cached: 980, cacheWrite: 28, output: 90, reasoning: 0, calls: 2 })
      assert.equal(l.allCacheCoverage('claude').prompt, 1038)
      assert.equal(l.allCacheCoverage('claude').withCounters, 2)
      const cmp = l.compareRecount(await l.recount('claude'), 'claude')
      assert.equal(cmp.unexplainedTokens + cmp.unexplainedCalls + cmp.detailMismatches, 0)
      if (boot === 1) unlinkSync(copy)
      if (boot === 2) writeFileSync(file, first === 'input' ? head : tail)
      l.dispose()
    }
    const index = readFileSync(join(home, 'cache', 'dsh-go-token-usage', 'external-index.json'), 'utf8')
    assert.doesNotMatch(index, /private-message-id|private-chat-text|private words|unrelated/)
  })
}

for (const reverse of [false, true]) {
  test(`Claude blocks seen by separate hosts can meet after both files disappear, reverse=${reverse}`, async t => {
    const { file, root, options } = fixture(t)
    options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
    const input = new UsageLedger(options), output = new UsageLedger(options)
    writeFileSync(file, block(1))
    await input.refresh()
    unlinkSync(file)
    await input.refresh()
    const path = join(root, 'output.jsonl')
    writeFileSync(path, block(3))
    await output.refresh()
    unlinkSync(path)
    await output.refresh()
    for (const host of reverse ? [output, input] : [input, output]) host.dispose()
    const warm = new UsageLedger(options)
    t.after(() => warm.dispose())
    assert.equal(totalTokens(warm.allTime()), 1018)
    await warm.refresh()
    assert.equal(totalTokens(warm.allTime()), 1018)
    assert.equal(warm.allTime().calls, 1)
    assert.equal(warm.allCacheCoverage().prompt, 938)
  })
}

test('corrupt Claude reading details cannot change or discard the cached bill', async t => {
  const { file, root, home, options } = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  writeFileSync(file, block(1))
  const original = new UsageLedger(options)
  await original.refresh()
  original.dispose()
  unlinkSync(file)
  const cache = join(home, 'cache', 'dsh-go-token-usage', 'external-index.json')
  const data = JSON.parse(readFileSync(cache, 'utf8'))
  data.claude.files[file].responseReadings[0][2] = 123456789
  writeFileSync(cache, JSON.stringify(data))
  writeFileSync(join(root, 'tail.jsonl'), block(3))
  const warm = new UsageLedger(options)
  t.after(() => warm.dispose())
  assert.equal(totalTokens(warm.allTime()), 941)
  await warm.refresh()
  assert.equal(totalTokens(warm.allTime()), 941)
  assert.equal(warm.allTime().calls, 1)
})

test('a tight cache budget drops optional rows before bills and never replaces a good oversized index', async t => {
  const { file, home, options } = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  writeFileSync(file, Array.from({ length: 100 }, (_, i) => row('id-' + i)).join('\n'))
  const sizeProbe = new UsageLedger(options)
  await sizeProbe.refresh()
  sizeProbe.dispose()
  const cache = join(home, 'cache', 'dsh-go-token-usage', 'external-index.json')
  const data = JSON.parse(readFileSync(cache, 'utf8'))
  assert.equal(data.claude.files[file].responseReadings.length, 100)
  delete data.claude.files[file].responseReadings
  delete data.claude.files[file].readingChecksum
  const maxCacheBytes = Buffer.byteLength(JSON.stringify(data)) + 50
  unlinkSync(cache)
  const limited = new UsageLedger({ ...options, maxCacheBytes })
  await limited.refresh()
  limited.dispose()
  const saved = readFileSync(cache, 'utf8')
  assert.ok(Buffer.byteLength(saved) <= maxCacheBytes)
  assert.equal(JSON.parse(saved).claude.files[file].responseReadings, undefined)
  const warm = new UsageLedger({ ...options, maxCacheBytes })
  assert.equal(totalTokens(warm.allTime()), 11000)
  appendFileSync(file, '\n' + Array.from({ length: 25 }, (_, i) => row('new-' + i)).join('\n'))
  await warm.refresh()
  assert.equal(totalTokens(warm.allTime()), 13750)
  warm.dispose()
  assert.equal(readFileSync(cache, 'utf8'), saved)
  assert.equal(warm.sourceState('claude').cacheIssue, 'oversized')
})

test('a larger copy can still hold an earlier reading for one of the same responses', async t => {
  const { file, root, options } = fixture(t)
  options.env.DSH_TOKEN_USAGE_SOURCES = 'claude'
  const usage = (id, output, cached, time) => {
    const event = JSON.parse(row(id, output, cached))
    event.timestamp = now + time
    return JSON.stringify(event)
  }
  writeFileSync(file, [usage('one', 80, 1200, 4), usage('two', 3, 900, 1)].join('\n'))
  const initial = new UsageLedger(options)
  await initial.refresh()
  initial.dispose()
  unlinkSync(file)
  writeFileSync(join(root, 'new.jsonl'), [usage('one', 3, 900, 1), usage('two', 180, 1600, 5)].join('\n'))
  const warm = new UsageLedger(options)
  t.after(() => warm.dispose())
  await warm.refresh()
  assert.deepEqual(warm.allTime('claude'), {
    input: 30, output: 260, cached: 2800, cacheWrite: 10, calls: 2, reasoning: 0,
  })
  assert.equal(warm.allCacheCoverage('claude').prompt, 2840)
  assert.equal(warm.compareRecount(await warm.recount('claude'), 'claude').unexplainedTokens, 0)
})
