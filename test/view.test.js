import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, cpSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { UsageLedger } from '../lib/ledger.js'
import { totalTokens } from '../lib/tally.js'
import { displayCompact, displayedShares, historyNote, stripData, summaryText, turnNoteData, usageData, usageView, verifyLine } from '../lib/view.js'

const NOW = new Date(2026, 10, 12, 12, 0, 0).getTime()
const header = JSON.stringify({ type: 'session', version: 4, id: 'session-aaa', createdAt: NOW, cwd: '/p' })
const call = (seq, turn, input, cached, output) =>
  JSON.stringify({
    type: 'assistant/message',
    seq,
    time: NOW - (10 - turn) * 60_000,
    data: {
      turn,
      step: 1,
      usage: { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: output, totalTokens: input + cached + output },
      message: { source: { provider: 'p', model: 'm1' } },
    },
  })

function homeWithLog() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-view-'))
  const dir = join(home, 'sessions', 'proj', 'session-aaa')
  mkdirSync(dir, { recursive: true })
  const lines = [header]
  for (let turn = 1; turn <= 3; turn++) lines.push(call(turn, turn, 10 * turn, 1000 * turn, 5 * turn))
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')))
  return home
}

const collect = (node, type, out = []) => {
  if (node === null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collect(item, type, out)
    return out
  }
  if (node.type === type) out.push(node)
  for (const value of Object.values(node)) collect(value, type, out)
  return out
}

const sections = (view) => view.children.filter((c) => c.type === 'stack')

test('usageView: five aligned cards in the requested order', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    const chat = usageView({ sessionId: 'session-aaa' }, { locale: 'zh-CN' })
    assert.equal(chat.v, 2)
    assert.equal(chat.children[0].type, 'stack', 'the first thing is the first card, not a note')
    const cards = sections(chat)
    assert.deepEqual(cards.map((c) => c.children[0].spans[0].text), ['累计', '本对话', '今日', '近 7 天', '近 30 天'])
    assert.deepEqual(cards.map((c) => c.style.background), ['blue', 'green', 'orange', 'teal', 'violet'])
    assert.equal(new Set(cards.map((c) => c.style.background)).size, 5)
    for (const card of cards) {
      assert.equal(card.style.card, 'tinted')
      assert.equal(card.style.padding, 'M')
      const headline = card.children[0]
      assert.equal(headline.style.size, 'body')
      assert.ok(headline.spans.some((span) => typeof span.text === 'string' && span.text.includes('tokens')))
      const kv = card.children.find((c) => c.type === 'keyValue')
      const panel = usageData(ledger, { sessionId: 'session-aaa' })
      const labels = kv.items.map(({label}) => typeof label === 'string'
        ? label : label.$.split('.').slice(1).reduce((data, key) => data[key], panel))
      // Every card starts with the same four aligned rows.
      assert.deepEqual(labels.slice(0, 4), ['命中率', '调用（次）', '输入合计', '输出'])
      assert.ok(kv.items.every((item) => item.value.$ !== undefined))
    }
    const todayTable = cards[2].children.find((c) => c.type === 'table')
    assert.deepEqual(todayTable.rows, { $: 'data.modelRows' })
    assert.deepEqual(todayTable.columns.map((c) => (typeof c === 'string' ? c : c.label)), ['模型', '来源', 'tokens'])
    const week = cards[3]
    assert.deepEqual(week.children[1].items.map((i) => i.label).slice(4), ['日均', '活跃天数'])
    assert.equal(collect(week, 'chart').length, 1)
    const month = cards[4]
    const monthLabels = month.children[1].items.map((i) => i.label)
    assert.deepEqual(monthLabels.slice(4), ['日均', '活跃天数', '未缓存输入', '缓存读取', '缓存写入', '其中推理'])
    assert.ok(month.children[1].items.length <= 24)
    assert.equal(collect(chat, 'row').length, 0)
    assert.equal(collect(chat, 'metric').length, 0)
    assert.ok(JSON.stringify(chat).length < 32 * 1024)

    const features = usageView({}, { locale: 'en-US' })
    assert.deepEqual(sections(features).map((c) => c.children[0].spans[0].text), ['All time', 'Today', 'Last 7 days', 'Last 30 days'])
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('usageData: windows, averages over days with calls, chart series and models', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    const data = usageData(ledger, { sessionId: 'session-aaa' })
    assert.equal(data.chart.values.length, 7)
    assert.equal(data.chart.values.at(-1), 6090)
    assert.equal(data.chart.labels.at(-1), '11/12')
    assert.equal(data.session.total, '6.09k')
    assert.equal(data.session.inputTotal, '6.06k')
    assert.equal(data.session.calls, '3')
    assert.equal(data.session.reasoning, '—') // engine reported no reasoning tokens
    assert.equal(data.month.hit, '99.01%')
    assert.equal(data.month.days, '1') // every call in this fixture is "today"
    assert.equal(data.month.daily, '6.09k') // average over the days that have calls
    assert.equal(data.week.days, '1')
    assert.deepEqual(data.modelRows[0], ['m1', '第三方 p', '6.09k'])
    assert.ok(data.updated.startsWith('已更新'))
    assert.equal(data.lastVerify, '未核对')
    ledger.verifyNote = '核对：一致 · 6.09k · 3 次'
    assert.equal(usageData(ledger, { sessionId: 'session-aaa' }, 'zh-CN').lastVerify, '核对：一致 · 6.09k · 3 次')
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('cards keep values as bindings and units out of the numbers', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    const chat = usageView({ sessionId: 'session-aaa' }, { locale: 'zh-CN' })
    const items = collect(chat, 'keyValue').flatMap((kv) => kv.items)
    assert.ok(items.every((item) => typeof item.value === 'object' && item.value.$ !== undefined))
    assert.ok(items.some((item) => item.label === '未缓存输入'))
    assert.ok(items.some((item) => item.label === '输入合计'), 'uncached input must not look like all the input')
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('strip and turn notes stay inside the protocol limits', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    for (const locale of ['zh-CN', 'en-US']) {
      const strip = stripData(ledger, { sessionId: 'session-aaa' }, locale, NOW)
      assert.ok([...strip.text].length <= 24, `${locale} strip: ${strip.text}`)
      assert.ok(['coin', 'warning'].includes(strip.icon), `icon: ${strip.icon}`)
    }
    const notes = turnNoteData(ledger, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.deepEqual(Object.keys(notes).sort(), ['1', '2', '3'])
    for (const note of Object.values(notes)) {
      assert.ok([...note.text].length <= 16, `note: ${note.text}`)
      assert.equal(note.tone, 'muted')
    }
    const text = summaryText(ledger, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.ok(text.includes('本对话'))
    assert.ok(text.includes('近 30 天'))
    // The model line must name the model and its token count, not the provider/—
    assert.ok(text.includes('- m1: 6.09k'), text)
    assert.ok(!text.includes('—'), text)
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('cache hit rate shows an em dash when the provider omits cache counters', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-nocache-'))
  try {
    const dir = join(home, 'sessions', 'proj', 'session-ccc')
    mkdirSync(dir, { recursive: true })
    const header = JSON.stringify({ type: 'session', version: 4, id: 'session-ccc', createdAt: NOW, cwd: '/p' })
    const event = JSON.stringify({
      type: 'assistant/message', seq: 0, time: NOW,
      data: { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 10 }, message: { source: { provider: 'relay-x', model: 'm' } } },
    })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from([header, event].join('\n') + '\n', 'utf8')))
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    assert.equal(ledger.cacheKnown(), false)
    const data = usageData(ledger, { sessionId: 'session-ccc' }, 'zh-CN')
    assert.equal(data.today.hit, '—')
    const notes = turnNoteData(ledger, { sessionId: 'session-ccc' }, 'zh-CN')
    assert.equal(notes['1'].text, '110')
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the panel explains a vanished log instead of showing zero history', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  const file = join(home, 'sessions', 'proj', 'session-aaa', 'session.v4.jsonl.zstd')
  rmSync(file)
  try {
    await ledger.refresh()
    const data = usageData(ledger, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.equal(data.all.total, '6.09k', 'the numbers read from that log stay counted')
    assert.equal(data.historyNote, '1 份日志仅剩缓存，用量已保留')
    assert.ok(data.updated.includes('用量已保留'), data.updated)
    assert.match(usageData(ledger, {}, 'en-US').historyNote, /usage retained in cache/)
    // Verify must not call this a mismatch: the log is gone, not the number wrong.
    const line = verifyLine(ledger, await ledger.recount(), 'zh-CN')
    assert.ok(line.includes('无法核对原日志'), line)
    assert.ok(line.includes('1 份仅有缓存'), line)
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a host with no logs at all says so; a healthy host says nothing extra', async () => {
  const bare = mkdtempSync(join(tmpdir(), 'dsh-bare-'))
  try {
    mkdirSync(join(bare, 'sessions', 'proj'), { recursive: true })
    const ledger = new UsageLedger({ home: bare, now: () => NOW })
    await ledger.refresh()
    const data = usageData(ledger, {}, 'zh-CN')
    assert.equal(data.historyNote, '本机没有会话日志，只含实时调用')
    assert.ok(data.updated.includes('只含实时调用'))
    ledger.dispose()
  } finally {
    rmSync(bare, { recursive: true, force: true })
  }

  // A host where the sessions root cannot be read at all gets its own wording.
  const noRoot = mkdtempSync(join(tmpdir(), 'dsh-noroot-view-'))
  const orphan = new UsageLedger({ home: noRoot, now: () => NOW })
  await orphan.refresh()
  try {
    assert.equal(usageData(orphan, {}, 'zh-CN').historyNote, '找不到会话日志目录，历史不可用')
    assert.equal(usageData(orphan, {}, 'en-US').historyNote, 'No session log folder — history unavailable')
  } finally {
    orphan.dispose()
    rmSync(noRoot, { recursive: true, force: true })
  }

  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    const data = usageData(ledger, {}, 'zh-CN')
    assert.equal(data.historyNote, '')
    assert.ok(data.updated.startsWith('已更新'))
    assert.ok(!data.updated.includes('·'))
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('verifyLine: a live call the log already holds is not a diff', async () => {
  // The engine can persist a settlement before the next scan folds it. The panel
  // counts it as a live entry, the recount counts it in the log: still one call,
  // so Verify must not report the pending tokens as a difference.
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    appendFileSync(
      join(home, 'sessions', 'proj', 'session-aaa', 'session.v4.jsonl.zstd'),
      zlib.zstdCompressSync(Buffer.from(call(4, 4, 40, 4000, 20) + '\n', 'utf8')),
    )
    ledger.noteLive('session-aaa', 4, NOW, { input: 40, cached: 4000, cacheWrite: 0, output: 20, reasoning: 0, calls: 1 }, 'm1', 4, 'p')
    const recount = await ledger.recount()
    const comparison = ledger.compareRecount(recount)
    assert.equal(comparison.unexplainedTokens, 0, JSON.stringify(comparison))
    assert.equal(comparison.unexplainedCalls, 0)
    assert.equal(comparison.pendingTotals.calls, 1)
    assert.ok(verifyLine(ledger, recount, 'zh-CN').startsWith('核对：一致'))
    assert.ok(verifyLine(ledger, recount, 'en-US').startsWith('Verified'))
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('verifyLine: consistent, pending live calls, and the plain diff', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    assert.equal(verifyLine(ledger, await ledger.recount(), 'zh-CN'), '核对：一致 · 6.09k · 3 次')
    // A live call the file has not caught up with is accounted for, not a mismatch.
    ledger.noteLive('session-aaa', 99, NOW, { input: 1, cached: 10, cacheWrite: 0, output: 1, reasoning: 0, calls: 1 }, 'm1', 4, 'p')
    assert.equal(verifyLine(ledger, await ledger.recount(), 'zh-CN'), '核对：一致 · 6.1k · 4 次')
    assert.ok(verifyLine(ledger, await ledger.recount(), 'en-US').startsWith('Verified'))
    // A genuine mismatch inside a readable log is still reported as a diff.
    const rec = [...ledger.records.values()][0]
    rec.days[Object.keys(rec.days)[0]].input += 1000
    rec.totals.input += 1000
    assert.equal(verifyLine(ledger, await ledger.recount(), 'zh-CN'), '核对：差 1k tokens')
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

function homeWithTwoChats() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mixed-'))
  const mk = (id, lines) => {
    const dir = join(home, 'sessions', 'proj', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')))
  }
  const official = (provider, model, u) => JSON.stringify({
    type: 'assistant/message', seq: 1, time: NOW,
    data: { turn: 1, step: 1, usage: u, message: { source: { provider, model } } },
  })
  mk('session-aaa', [JSON.stringify({ type: 'session', version: 4, id: 'session-aaa', createdAt: NOW, cwd: '/p' }),
    official('deepseek-account', 'm1', { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 5 })])
  mk('session-ccc', [JSON.stringify({ type: 'session', version: 4, id: 'session-ccc', createdAt: NOW, cwd: '/p' }),
    official('custom-relay', 'm2', { inputTokens: 100, outputTokens: 10 })])
  return home
}

test('cache hit rate is per chat: a relay chat shows a dash on a mixed host', async () => {
  const home = homeWithTwoChats()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    const official = usageData(ledger, { sessionId: 'session-aaa' }, 'zh-CN')
    const relay = usageData(ledger, { sessionId: 'session-ccc' }, 'zh-CN')
    assert.equal(official.session.hit, '90%')
    assert.equal(relay.session.hit, '—', 'relay chat must not read as a 0% cache hit rate')
    assert.equal(relay.all.hit, '90%')
    assert.equal(relay.all.hitLabel, '已报命中率')
    assert.equal(relay.all.callsLabel, '已报 / 总调用')
    assert.equal(relay.all.calls, '1/2')
    assert.equal(relay.today.hit, relay.all.hit)
    assert.equal(usageData(ledger, {}, 'en-US').all.hitLabel, 'Reported hit rate')
    const relayNotes = turnNoteData(ledger, { sessionId: 'session-ccc' }, 'zh-CN')
    assert.equal(relayNotes['1'].text, '110', 'no fabricated hit rate on its turn note')
    const officialNotes = turnNoteData(ledger, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.match(officialNotes['1'].text, /命中90%/)
    const copied = summaryText(ledger, { sessionId: 'session-ccc' }, 'zh-CN')
    assert.match(copied, /累计: 1,115 tokens · 2 次/)
    assert.match(copied, /本对话: 110 tokens · 1 次\n  命中率 —/)
    assert.match(copied, /命中率 90%（已报 1\/2） · 缓存读取 \/ 已报输入 900 \/ 1,000/)
    assert.doesNotMatch(copied, /900 \/ 1,100/)
    assert.match(summaryText(ledger, {}, 'en-US'), /Cache reads \/ reported input 900 \/ 1,000/)
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('dynamic panel strings follow the locale', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    const en = usageData(ledger, { sessionId: 'session-aaa' }, 'en-US')
    assert.match(en.updated, /^Updated /)
    assert.equal(en.lastVerify, 'Not verified')
    const zh = usageData(ledger, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.match(zh.updated, /^已更新 /)
    assert.equal(zh.lastVerify, '未核对')
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('turn notes stay inside 16 characters even with huge numbers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-huge-'))
  try {
    const dir = join(home, 'sessions', 'proj', 'session-huge')
    mkdirSync(dir, { recursive: true })
    const big = { inputTokens: 1, cacheReadTokens: 1_250_000_000_000, cacheWriteTokens: 0, outputTokens: 1 }
    const event = JSON.stringify({
      type: 'assistant/message', seq: 1, time: NOW,
      data: { turn: 1, step: 1, usage: big, message: { source: { provider: 'p', model: 'm1' } } },
    })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from([JSON.stringify({ type: 'session', version: 4, id: 'session-huge', createdAt: NOW, cwd: '/p' }), event].join('\n') + '\n')))
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    for (const locale of ['zh-CN', 'en-US']) {
      const notes = turnNoteData(ledger, { sessionId: 'session-huge' }, locale)
      for (const note of Object.values(notes)) assert.ok([...note.text].length <= 16, `${locale}: ${note.text}`)
    }
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('verify names lost history instead of a fake token diff', async () => {
  const { home, file } = (() => {
    const h = mkdtempSync(join(tmpdir(), 'dsh-lost-verify-'))
    const dir = join(h, 'sessions', 'proj', 'session-aaa')
    mkdirSync(dir, { recursive: true })
    return { home: h, file: join(dir, 'session.v4.jsonl.zstd') }
  })()
  const moved = mkdtempSync(join(tmpdir(), 'dsh-lost-moved-'))
  try {
    writeFileSync(file, zlib.zstdCompressSync(Buffer.from([header, call(1, 1, 10, 100, 5), call(2, 2, 20, 200, 6)].join('\n') + '\n')))
    const first = new UsageLedger({ home, now: () => NOW })
    await first.refresh()
    first.dispose()
    // The moved home keeps the cache but only a shorter copy of the log exists.
    cpSync(join(home, 'sessions'), join(moved, 'sessions'), { recursive: true })
    cpSync(join(home, 'cache'), join(moved, 'cache'), { recursive: true })
    writeFileSync(join(moved, 'sessions', 'proj', 'session-aaa', 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from([header, call(1, 1, 10, 100, 5)].join('\n') + '\n')))
    const ledger = new UsageLedger({ home: moved, now: () => NOW })
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), 341, 'cached history is kept')
    const line = verifyLine(ledger, await ledger.recount(), 'zh-CN')
    assert.ok(line.includes('一致（可读部分）'), line)
    assert.ok(line.includes('1 份仅有缓存'), line)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(moved, { recursive: true, force: true })
  }
})

test('verify skips when the sessions root is gone', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    rmSync(join(home, 'sessions'), { recursive: true, force: true })
    await ledger.refresh()
    const line = verifyLine(ledger, await ledger.recount(), 'zh-CN')
    assert.equal(line, '核对：跳过（找不到会话日志目录）')
    assert.equal(verifyLine(ledger, await ledger.recount(), 'en-US'), 'Verify skipped: no session log folder')
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('historyNote mentions logs it could not read', async () => {
  const home = homeWithLog()
  const brokenDir = join(home, 'sessions', 'proj', 'session-broken')
  try {
    mkdirSync(brokenDir, { recursive: true })
    writeFileSync(join(brokenDir, 'session.v4.jsonl.zstd'), Buffer.from('not a zstd frame at all'))
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    assert.equal(ledger.sourceState().scanErrors, 1)
    assert.equal(historyNote(ledger, 'zh-CN'), '1 个日志读不了，统计可能偏少')
    assert.match(historyNote(ledger, 'en-US'), /unreadable/)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a chat with no ledger record shows dashes instead of zeros', async () => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  await ledger.refresh()
  try {
    const data = usageData(ledger, { sessionId: 'session-unknown' }, 'zh-CN')
    assert.equal(data.session.total, '—')
    assert.equal(data.session.calls, '—')
    assert.equal(data.session.output, '—')
  } finally {
    ledger.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('abnormal model/provider names stay single-line, clipped and inside the data budget', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-labels-'))
  try {
    const dir = join(home, 'sessions', 'proj', 'session-labels')
    mkdirSync(dir, { recursive: true })
    const lines = [JSON.stringify({ type: 'session', version: 4, id: 'session-labels', createdAt: NOW, cwd: '/p' })]
    const names = [
      ['deepseek-account', 'deepseek-flash'],
      ['custom-relay', 'evil\nmodel'],
      ['custom-tab', 'tab\tname'],
      ['custom-control', 'nul\u0000name\u0007'],
      ['custom-' + 'p'.repeat(500), 'x'.repeat(5000)],
      ['custom-' + 'q'.repeat(500), 'y'.repeat(5000)],
      ['custom-' + 'r'.repeat(500), 'z'.repeat(5000)],
    ]
    names.forEach(([provider, model], index) => {
      lines.push(JSON.stringify({
        type: 'assistant/message', seq: index, time: NOW,
        data: { turn: 1, step: index + 1, usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 5 }, message: { source: { provider, model } } },
      }))
    })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    const data = usageData(ledger, { sessionId: 'session-labels' }, 'zh-CN')
    assert.equal(data.modelRows.length, 6)
    for (const [name, source] of data.modelRows) {
      assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(name), `control chars in model: ${JSON.stringify(name)}`)
      assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(source), `control chars in source: ${JSON.stringify(source)}`)
      assert.ok([...name].length <= 48, `model too long: ${[...name].length}`)
      assert.ok([...source].length <= 32, `source too long: ${[...source].length}`)
    }
    const payload = JSON.stringify({ ...data, imageSrc: 'asset:placeholder.png', imageAspect: 3.375, imageCaption: '' })
    assert.ok(Buffer.byteLength(payload, 'utf8') <= 32 * 1024, `panel data is ${Buffer.byteLength(payload, 'utf8')} bytes`)
    const text = summaryText(ledger, { sessionId: 'session-labels' }, 'zh-CN')
    assert.ok([...text].length <= 8000, `copy is ${[...text].length} chars`)
    for (const line of text.split('\n')) assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line), JSON.stringify(line))
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('displayCompact clamps huge totals and the strip/notes stay inside 24/16 chars', async () => {
  assert.equal(displayCompact(999), '999')
  assert.equal(displayCompact(1234), '1.23k')
  assert.equal(displayCompact(1e12), '1T')
  assert.equal(displayCompact(1e15), '1P')
  assert.equal(displayCompact(1e16), '10P')
  assert.equal(displayCompact(1e18), '1E')
  assert.equal(displayCompact(1e21), '999E')
  assert.equal(displayCompact(-1), '—')
  assert.equal(displayCompact(NaN), '—')
  for (const value of [1e15, 1e16, 1e18, 1e21]) assert.ok([...displayCompact(value)].length <= 5, displayCompact(value))

  const home = mkdtempSync(join(tmpdir(), 'dsh-huge-'))
  try {
    const dir = join(home, 'sessions', 'proj', 'session-huge')
    mkdirSync(dir, { recursive: true })
    const events = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-huge', createdAt: NOW, cwd: '/p' }),
      JSON.stringify({
        type: 'assistant/message', seq: 1, time: NOW,
        data: { turn: 1, step: 1, usage: { inputTokens: 1e15, cacheReadTokens: 8e15, outputTokens: 1 }, message: { source: { provider: 'p', model: 'm1' } } },
      }),
    ]
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(events.join('\n') + '\n')))
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    for (const locale of ['zh-CN', 'en-US']) {
      const data = usageData(ledger, { sessionId: 'session-huge' }, locale)
      assert.equal(data.all.total, '9P')
      assert.ok([...data.all.total].length <= 5)
      const strip = stripData(ledger, { sessionId: 'session-huge' }, locale, NOW)
      assert.ok([...strip.text].length <= 24, `${locale} strip: ${strip.text}`)
      assert.ok(!/000T|0000T|00000T/.test(strip.text), `cut number: ${strip.text}`)
      const notes = turnNoteData(ledger, { sessionId: 'session-huge' }, locale)
      for (const note of Object.values(notes)) {
        assert.ok([...note.text].length <= 16, `${locale} note: ${note.text}`)
        assert.ok(!/000T|0000T/.test(note.text), `cut number: ${note.text}`)
      }
      const text = summaryText(ledger, { sessionId: 'session-huge' }, locale)
      assert.ok(!text.includes('10000T'), text)
    }
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('summaryText lists the same six models as the panel and the image', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-six-'))
  try {
    const dir = join(home, 'sessions', 'proj', 'session-six')
    mkdirSync(dir, { recursive: true })
    const lines = [JSON.stringify({ type: 'session', version: 4, id: 'session-six', createdAt: NOW, cwd: '/p' })]
    for (let index = 0; index < 8; index += 1) {
      lines.push(JSON.stringify({
        type: 'assistant/message', seq: index, time: NOW,
        data: { turn: 1, step: index + 1, usage: { inputTokens: 10, cacheReadTokens: 900, outputTokens: 1 }, message: { source: { provider: 'deepseek-account', model: `m${index}` } } },
      }))
    }
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    const modelLines = summaryText(ledger, { sessionId: 'session-six' }, 'zh-CN').split('\n').filter((line) => line.startsWith('- '))
    assert.equal(modelLines.length, 6)
    assert.equal(usageData(ledger, { sessionId: 'session-six' }, 'zh-CN').modelRows.length, 6)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a never-scanned host does not show an updated-at dash', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-fresh-'))
  try {
    mkdirSync(join(home, 'sessions'), { recursive: true })
    const ledger = new UsageLedger({ home, now: () => NOW })
    // Deliberately no refresh(): this is the very first frame the panel gets.
    const data = usageData(ledger, {}, 'zh-CN')
    assert.equal(data.updated, '')
    assert.ok(!data.updated.includes('—'))
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('summary resolves detected clients once and tolerates a missing state entry', t => {
  const home = homeWithLog()
  const ledger = new UsageLedger({ home, now: () => NOW })
  t.after(() => { ledger.dispose(); rmSync(home, { recursive: true, force: true }) })
  let probes = 0
  ledger.hasEnabledExternalSources = () => true
  ledger.availableSources = () => ++probes === 1 ? ['all', 'dsh', 'codex'] : ['dsh']
  ledger.clientStates = () => ({})
  const text = summaryText(ledger, {}, 'en-US', 'codex')
  assert.equal(probes, 1)
  assert.match(text, /Codex/)
  probes = 0
  assert.doesNotThrow(() => usageData(ledger, {}, 'en-US', 'codex'))
})

test('a one-call discrepancy uses the singular label in English', () => {
  const ledger = {
    sourceState: () => ({ scanErrors: 0 }),
    compareRecount: () => ({ unexplainedTokens: 0, unexplainedCalls: 1, skippedDirs: 0 }),
  }
  assert.equal(verifyLine(ledger, {}, 'en-US'), 'Diff 1 call')
})

test('client share labels distribute rounding residue and preserve tiny positive values', () => {
  const format = tokens => displayedShares({ clientShares: () => tokens.map(n => ({ tokens: n, status: 'ok' })) })
    .map(item => item.percent)
  assert.deepEqual(format([625, 271, 95, 9]), ['62.5%', '27.1%', '9.5%', '0.9%'])
  assert.deepEqual(format([1, 1, 1]), ['33.34%', '33.33%', '33.33%'])
  assert.deepEqual(format([0, 0]), ['0%', '0%'])
  assert.deepEqual(format([1_000_000, 1]), ['>99.99%', '<0.01%'])
  const sample = [1_091_987_653, 2_354_321, 761_230, 56_708_213]
  const sum = format(sample).reduce((n, value) => n + Math.round(Number.parseFloat(value) * 100), 0)
  assert.equal(sum, 10_000)
})

test('client management keeps a short heading and hides absent clients without history', () => {
  const clients = {
    codex: { detected: true, enabled: false },
    antigravity: { detected: true, enabled: false },
    claude: { detected: true, enabled: false },
  }
  for (const locale of ['en-US', 'zh-CN']) {
    const panel = usageView({}, { locale }, { clients, showImage: false })
    assert.equal(collect(panel, 'image').length, 0)
    const management = panel.children.at(-1)
    assert.ok(management.label.length <= 20)
    assert.ok(management.label.includes('3'))
    assert.equal(collect(management, 'list')[0].items.length, 3)
  }
  clients.claude = { detected: false, enabled: true }
  const view = usageView({}, { locale: 'en-US' }, { clients, externalEnabled: true, sources: ['dsh'] })
  assert.equal(collect(view, 'select').length, 0)
  assert.deepEqual(collect(view, 'list')[0].items.map(i => i.action), ['enable-codex', 'enable-antigravity'])
  assert.ok(collect(view, 'actions').some(group => group.items.some(i => i.action === 'disable-external')))
})


test('long partial turn notes keep a truthful rate within the bridge limit', () => {
  const tokens = 1_250_000_000_000
  const prompt = 2_000_000
  for (const [cached, pattern] of [[1_999_800, />99%/], [1_999_999, />99%/], [1, /<1%/], [290_000, /14\.5%/]]) {
    const totals = { cached, input: tokens - cached, cacheWrite: 0, output: 0, calls: 10001 }
    const ledger = {
      sessionTurnsOf: () => [[1, totals]],
      turnCacheCoverage: () => ({ calls: totals.calls, withCounters: 10000, prompt }),
    }
    const { text } = turnNoteData(ledger, { sessionId: 'a' }, 'en-US')['1']
    assert.ok([...text].length <= 16)
    assert.match(text, pattern)
    assert.match(text, /part/)
  }
})

test('late messages cannot push the newest turns out of the native 64-note window', () => {
  const entries = Array.from({ length: 240 }, (_, i) => [240 - i, { input: 600, cached: 400, output: 5, calls: 1, cacheWrite: 0 }])
  const ledger = {
    sessionTurnsOf: () => new Map(entries),
    turnCacheCoverage: () => ({ calls: 1, withCounters: 1, prompt: 1000 }),
  }
  for (const locale of ['zh-CN', 'en-US']) {
    const notes = turnNoteData(ledger, { sessionId: 'session-long' }, locale)
    assert.deepEqual(Object.keys(notes), Array.from({ length: 64 }, (_, i) => String(177 + i)))
    assert.match(notes[240].text, /40%/)
    assert.ok(Buffer.byteLength(JSON.stringify(notes)) < 12 * 1024)
  }
})

test('long off-peak and peak labels cannot crowd either total out of the strip', () => {
  const bucket = input => ({ input, output: 0, cached: 0, cacheWrite: 0 })
  for (const input of [1, 999, 1234, 12345678, Number.MAX_SAFE_INTEGER]) {
    const ledger = { session: () => bucket(input), window: () => bucket(34567890123) }
    for (const hour of [2, 12]) {
      const at = Date.UTC(2026, 10, 13, hour)
      for (const locale of ['EN-US', 'zh-CN']) {
        const { text, icon } = stripData(ledger, { sessionId: 'chat' }, locale, at)
        const zh = locale === 'zh-CN'
        assert.ok([...text].length <= 24)
        const [chat, today, price] = text.split('·').map(part => part.trim())
        assert.equal(chat, (zh ? '本对话 ' : 'Chat ') + displayCompact(input))
        assert.equal(today, (zh ? '今日 ' : 'today ') + '34.6B')
        if (zh) assert.equal(price, hour === 2 ? '峰价' : '谷价')
        assert.equal(icon, hour === 2 ? 'warning' : 'coin')
      }
    }
  }
})
