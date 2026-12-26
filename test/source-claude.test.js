import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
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
  assert.deepEqual(menu.items.map(i => i.action), ['toggle-claude'])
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
