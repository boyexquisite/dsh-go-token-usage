// Cross-source aggregation, filtering, incremental WAL/JSONL caching, privacy opt-in,
// error isolation, panel view, verify, and image export tests (all synthetic data).
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { UsageLedger } from '../lib/ledger.js'
import { apply } from '../lib/index.js'
import { canRender, cardData, renderUsageImage } from '../lib/render.js'
import { hasBuiltinSqlite } from '../lib/sources/antigravity.js'
import { totalTokens } from '../lib/tally.js'
import { historyNote, stripData, summaryText, usageData, usageView, verifyLine } from '../lib/view.js'

const SQLITE_OK = await hasBuiltinSqlite()
const NOW = new Date(2026, 11, 20, 14, 0, 0).getTime()
const DAY_MS = 86_400_000
const YESTERDAY = NOW - DAY_MS
const iso = (ms) => new Date(ms).toISOString()

function encodeVarint(val) {
  let n = BigInt(val)
  const out = []
  do {
    let b = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) b |= 0x80
    out.push(b)
  } while (n > 0n)
  return Buffer.from(out)
}
const fv = (num, val) => Buffer.concat([encodeVarint((num << 3) | 0), encodeVarint(val)])
const fb = (num, buf) => {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf
  return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(b.length), b])
}
const tsProto = (ms) => Buffer.concat([fv(1, Math.floor(ms / 1000)), fv(2, (ms % 1000) * 1_000_000)])

function buildAgyBlob({ modelEnum, displayLabel, input, output, cacheRead = 0, cacheWrite = 0, thinking = 0, responseId }) {
  const mus = Buffer.concat([
    fv(1, modelEnum),
    fv(2, input),
    fv(3, output),
    ...(cacheWrite ? [fv(4, cacheWrite)] : []),
    ...(cacheRead ? [fv(5, cacheRead)] : []),
    fb(7, responseId),
    ...(thinking ? [fv(9, thinking)] : []),
    fv(10, Math.max(0, output - thinking)),
  ])
  const f1 = Buffer.concat([fv(3, modelEnum), fb(4, mus), fb(21, displayLabel)])
  return { blob: fb(1, f1), mus }
}

async function writeAgyDb(file, cascadeId, calls, walMode = false) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file)
  if (walMode) db.exec('PRAGMA journal_mode = WAL;')
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
  `)
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(`t-${cascadeId}`, cascadeId)
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', fb(2, tsProto(calls[0]?.time ?? NOW)))
  const insGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
  const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)')
  calls.forEach((c, idx) => {
    const { blob, mus } = buildAgyBlob(c)
    insGen.run(idx, blob, blob.length)
    insStep.run(idx * 2, Buffer.concat([fb(8, tsProto(c.time)), fb(9, mus)]))
  })
  return db
}

function writeDshHome(home) {
  const dir = join(home, 'sessions', 'proj', 'session-main')
  mkdirSync(dir, { recursive: true })
  const header = JSON.stringify({ type: 'session', version: 4, id: 'session-main', createdAt: YESTERDAY, cwd: '/p' })
  // Yesterday: 1000 tokens, Today: 2000 tokens -> DSH total 3000
  const e1 = JSON.stringify({
    type: 'assistant/message', seq: 1, time: YESTERDAY,
    data: { turn: 1, step: 1, usage: { inputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0, outputTokens: 100, reasoningTokens: 20 }, message: { source: { provider: 'deepseek-account', model: 'deepseek-pro' } } },
  })
  const e2 = JSON.stringify({
    type: 'assistant/message', seq: 2, time: NOW,
    data: { turn: 2, step: 1, usage: { inputTokens: 200, cacheReadTokens: 1600, cacheWriteTokens: 0, outputTokens: 200, reasoningTokens: 50 }, message: { source: { provider: 'deepseek-account', model: 'deepseek-pro' } } },
  })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from([header, e1, e2].join('\n') + '\n')))
}

function writeCodexFixture(codexDir) {
  const dir = join(codexDir, '2026', '12', '20')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rollout-codex-1.jsonl')
  // Today: input=3500 (cached=3000 -> uncached=500), output=500 (reasoning=100) -> total 4000
  const u = { input_tokens: 3500, cached_input_tokens: 3000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 4000 }
  writeFileSync(file, [
    JSON.stringify({ timestamp: iso(NOW), ordinal: 0, type: 'session_meta', payload: { id: 'codex-sess-1', model_provider: 'openai' } }),
    JSON.stringify({ timestamp: iso(NOW), ordinal: 1, type: 'turn_context', payload: { model: 'gpt-6.3-astra' } }),
    JSON.stringify({ timestamp: iso(NOW), ordinal: 2, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: u, last_token_usage: u } } }),
  ].join('\n') + '\n')
  return file
}

test('multi-client: unified aggregation, filtering, client share, DSH-only session, and verify', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-dsh-'))
  const codexDir = mkdtempSync(join(tmpdir(), 'mc-codex-'))
  const agyDir = mkdtempSync(join(tmpdir(), 'mc-agy-'))
  const outDir = mkdtempSync(join(tmpdir(), 'mc-img-'))
  try {
    writeDshHome(home)
    writeCodexFixture(codexDir)
    // Antigravity today: input=500, cacheRead=2200, output=300 (thinking=100) -> total 3000
    const db = await writeAgyDb(join(agyDir, 'agy-1.db'), 'agy-1', [
      { modelEnum: 1535, displayLabel: 'Gemini Neon (XHigh)', input: 500, cacheRead: 2200, output: 300, thinking: 100, responseId: 'agy-r1', time: NOW },
    ])
    db.close()

    const ledger = new UsageLedger({
      home,
      now: () => NOW,
      codexDir,
      antigravityDir: agyDir,
      externalSources: true,
    })
    await ledger.refresh()

    // All-time totals: DSH (3000) + Codex (4000) + Antigravity (3000) = 10,000
    assert.equal(totalTokens(ledger.allTime('dsh')), 3000)
    assert.equal(totalTokens(ledger.allTime('codex')), 4000)
    assert.equal(totalTokens(ledger.allTime('antigravity')), 3000)
    assert.equal(totalTokens(ledger.allTime('all')), 10_000)
    assert.equal(ledger.allTime('all').reasoning, 270, '70 + 100 + 100')

    // Today totals: DSH (2000) + Codex (4000) + Antigravity (3000) = 9,000
    assert.equal(totalTokens(ledger.window(1, 'all')), 9000)
    assert.equal(totalTokens(ledger.window(1, 'dsh')), 2000)
    assert.equal(totalTokens(ledger.window(1, 'codex')), 4000)
    assert.equal(totalTokens(ledger.window(1, 'antigravity')), 3000)

    // Client share: DSH 30%, Codex 40%, Antigravity 30%
    const shares = ledger.clientShares(null)
    assert.deepEqual(shares.map((s) => [s.id, Math.round(s.share * 100), s.tokens]), [
      ['dsh', 30, 3000],
      ['codex', 40, 4000],
      ['antigravity', 30, 3000],
    ])
    assert.deepEqual(ledger.availableSources(), ['all', 'dsh', 'codex', 'antigravity'])

    // Filtered panel data & "This chat" keeps DSH semantics under every filter
    const allData = usageData(ledger, { sessionId: 'session-main' }, 'zh-CN', 'all')
    const codexData = usageData(ledger, { sessionId: 'session-main' }, 'zh-CN', 'codex')
    const agyData = usageData(ledger, { sessionId: 'session-main' }, 'zh-CN', 'antigravity')
    assert.equal(allData.all.total, '10k')
    assert.equal(allData.today.total, '9k')
    assert.equal(allData.session.total, '3k')
    assert.equal(allData.chart.values.at(-1), 9000)
    assert.equal(allData.chart.values.at(-2), 1000)
    assert.equal(allData.modelRows.length, 3)
    assert.equal(allData.clientShare.rows.length, 3)
    assert.equal(codexData.all.total, '4k')
    assert.equal(codexData.session.total, '3k', 'This chat stays DSH even when viewing Codex')
    assert.deepEqual(codexData.modelRows, [['gpt-6.3-astra', 'Codex openai', '4k']])
    assert.equal(agyData.all.total, '3k')
    assert.deepEqual(agyData.modelRows, [['Gemini Neon (XHigh)', '反重力', '3k']])

    // View has dropdown filter + client share card in 'all' view
    const viewAll = usageView({ sessionId: 'session-main' }, { locale: 'zh-CN' }, {
      sources: ledger.availableSources(),
      selectedSource: 'all',
      externalEnabled: true,
      clients: ledger.externalConfig().sources,
    })
    assert.equal(viewAll.children[0].type, 'select')
    assert.deepEqual(viewAll.children[0].options.map((o) => o.label), ['全部', 'DSH', 'Codex', '反重力'])
    assert.ok(viewAll.children.some((c) => c.type === 'stack' && c.style?.background === 'indigo'), 'client share card shown in all view')

    // Copy summary honors filter
    const textAll = summaryText(ledger, { sessionId: 'session-main' }, 'zh-CN', 'all')
    assert.ok(textAll.includes('客户端占比'))
    assert.ok(textAll.includes('DSH 30%'))
    assert.ok(textAll.includes('Codex 40%'))
    assert.ok(textAll.includes('反重力 30%'))
    const textCodex = summaryText(ledger, { sessionId: 'session-main' }, 'zh-CN', 'codex')
    assert.ok(textCodex.includes('Codex'))
    assert.ok(!textCodex.includes('本对话'))
    assert.ok(textCodex.includes('- gpt-6.3-astra: 4k'))

    // Verify works for all and for each external source
    for (const src of ['all', 'dsh', 'codex', 'antigravity']) {
      const rec = await ledger.recount(src)
      const line = verifyLine(ledger, rec, 'zh-CN', src)
      assert.ok(line.startsWith('核对：一致'), `${src}: ${line}`)
    }

    // Card data and PNG export support filtering and client share
    const cardAll = cardData({ ledger, scope: { sessionId: 'session-main' }, locale: 'zh-CN', now: NOW, source: 'all' })
    assert.equal(cardAll.clients.length, 3)
    const cardCodex = cardData({ ledger, scope: { sessionId: 'session-main' }, locale: 'zh-CN', now: NOW, source: 'codex' })
    assert.equal(cardCodex.title, 'Token 用量 · Codex')
    assert.equal(cardCodex.clients.length, 0)
    assert.ok(!cardCodex.rows.some((r) => r.label === '本对话'))
    if (canRender()) {
      const png = await renderUsageImage({ ledger, scope: { sessionId: 'session-main' }, locale: 'zh-CN', now: NOW, outDir, source: 'all' })
      assert.ok(statSync(png.file).size > 5000)
    }

    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(codexDir, { recursive: true, force: true })
    rmSync(agyDir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('multi-client: incremental updates (Codex append + Antigravity WAL), cache persistence, and deleted-file retention', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-inc-dsh-'))
  const codexDir = mkdtempSync(join(tmpdir(), 'mc-inc-codex-'))
  const agyDir = mkdtempSync(join(tmpdir(), 'mc-inc-agy-'))
  let writer
  try {
    writeDshHome(home)
    const codexFile = writeCodexFixture(codexDir)
    const agyFile = join(agyDir, 'agy-wal.db')
    writer = await writeAgyDb(agyFile, 'agy-wal', [
      { modelEnum: 1535, displayLabel: 'Gemini Neon (XHigh)', input: 200, cacheRead: 800, output: 100, thinking: 20, responseId: 'r-w1', time: NOW },
    ], true)

    const first = new UsageLedger({ home, now: () => NOW, codexDir, antigravityDir: agyDir, externalSources: true })
    await first.refresh()
    assert.equal(totalTokens(first.allTime('codex')), 4000)
    assert.equal(totalTokens(first.allTime('antigravity')), 1100)

    // Warm poll with no changes must parse 0 files and skip rebuild
    first.days.set('1999-01-01', { input: 1, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 })
    await first.refresh()
    assert.equal(first.external.get('codex').parsedFiles, 0)
    assert.equal(first.external.get('antigravity').parsedFiles, 0)
    assert.ok(first.days.has('1999-01-01'), 'warm poll must skip rebuild when nothing changed')

    // Append to Codex log -> incremental scan sees only the updated file
    const tot2 = { input_tokens: 4500, cached_input_tokens: 3900, cache_write_input_tokens: 0, output_tokens: 600, reasoning_output_tokens: 120, total_tokens: 5100 }
    const last2 = { input_tokens: 1000, cached_input_tokens: 900, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 }
    appendFileSync(codexFile, JSON.stringify({
      timestamp: iso(NOW + 5000), ordinal: 3, type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: tot2, last_token_usage: last2 } },
    }) + '\n')

    // Write a new row to Antigravity WAL without closing writer
    const { blob, mus } = buildAgyBlob({ modelEnum: 1535, displayLabel: 'Gemini Neon (XHigh)', input: 150, cacheRead: 1000, output: 50, thinking: 10, responseId: 'r-w2' })
    writer.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)').run(blob, blob.length)
    writer.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (2, 15, 3, ?)').run(
      Buffer.concat([fb(8, tsProto(NOW + 5000)), fb(9, mus)]),
    )

    await first.refresh()
    assert.equal(totalTokens(first.allTime('codex')), 5100)
    assert.equal(totalTokens(first.allTime('antigravity')), 2300)
    assert.equal(first.days.has('1999-01-01'), false, 'real changes must trigger rebuild')
    first.dispose()

    // External cache is persisted privately (0600) and survives restart + file deletion
    const extCache = join(home, 'cache', 'dsh-go-token-usage', 'external-index.json')
    assert.equal(existsSync(extCache), true)
    assert.equal(statSync(extCache).mode & 0o777, 0o600)
    rmSync(codexFile)

    const second = new UsageLedger({ home, now: () => NOW, codexDir, antigravityDir: agyDir, externalSources: true })
    assert.equal(totalTokens(second.allTime('codex')), 5100, 'loaded from external cache before scan')
    await second.refresh()
    assert.equal(totalTokens(second.allTime('codex')), 5100, 'deleted Codex log retains cached history')
    assert.equal(second.sourceState('codex').lostFiles, 1)
    assert.ok(historyNote(second, 'zh-CN', 'codex').includes('缓存保留'))
    second.dispose()
  } finally {
    try { writer?.close() } catch { /* ignore */ }
    rmSync(home, { recursive: true, force: true })
    rmSync(codexDir, { recursive: true, force: true })
    rmSync(agyDir, { recursive: true, force: true })
  }
})

test('multi-client: distinguishes no-data, read-failed, not-detected, true-zero, and isolates corrupt sources', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-iso-dsh-'))
  const emptyCodexDir = mkdtempSync(join(tmpdir(), 'mc-iso-codex-empty-'))
  const brokenAgyDir = mkdtempSync(join(tmpdir(), 'mc-iso-agy-broken-'))
  const zeroCodexDir = mkdtempSync(join(tmpdir(), 'mc-iso-codex-zero-'))
  try {
    writeDshHome(home)
    // Put a corrupt .db in brokenAgyDir -> Antigravity fails to read, DSH & Codex stay unaffected
    writeFileSync(join(brokenAgyDir, 'corrupt.db'), 'definitely not sqlite')
    // Put a valid session file with 0 token_count events in zeroCodexDir -> true zero vs empty dir
    writeFileSync(
      join(zeroCodexDir, 'rollout-empty-session.jsonl'),
      JSON.stringify({ timestamp: iso(NOW), ordinal: 0, type: 'session_meta', payload: { id: 'zero-1' } }) + '\n',
    )

    // Case 1: emptyCodexDir (no files = 'empty') + brokenAgyDir (corrupt = 'error')
    const l1 = new UsageLedger({ home, now: () => NOW, codexDir: emptyCodexDir, antigravityDir: brokenAgyDir, externalSources: true })
    await l1.refresh()
    const st1 = l1.clientStates()
    assert.equal(st1.dsh.status, 'ok')
    assert.equal(st1.codex.status, 'empty', 'existing folder with 0 files is empty, not error or zero')
    assert.equal(st1.antigravity.status, 'error', 'corrupt db with 0 valid calls is read-failed')
    assert.equal(totalTokens(l1.allTime('dsh')), 3000, 'DSH unaffected by corrupt Antigravity db')
    const codexEmptyData = usageData(l1, {}, 'zh-CN', 'codex')
    assert.equal(codexEmptyData.all.total, '—', 'empty external source shows dash rather than misleading 0')
    assert.ok(codexEmptyData.historyNote.includes('没有用量数据'))
    const agyErrData = usageData(l1, {}, 'zh-CN', 'antigravity')
    assert.equal(agyErrData.all.total, '—')
    assert.ok(agyErrData.historyNote.includes('读取失败'))
    l1.dispose()

    // Case 2: zeroCodexDir (valid file with 0 billed calls = 'zero') + missing agyDir ('not-detected' -> hidden!)
    const missingAgy = join(home, 'no-antigravity-here')
    const l2 = new UsageLedger({ home, now: () => NOW, codexDir: zeroCodexDir, antigravityDir: missingAgy, externalSources: true })
    await l2.refresh()
    const st2 = l2.clientStates()
    assert.equal(st2.codex.status, 'zero')
    assert.equal(st2.antigravity.status, 'not-detected')
    assert.deepEqual(l2.availableSources(), ['all', 'dsh', 'codex'], 'uninstalled client is hidden from filter bar')
    const codexZeroData = usageData(l2, {}, 'zh-CN', 'codex')
    assert.equal(codexZeroData.all.total, '0', 'true zero renders 0 instead of dash')
    assert.ok(codexZeroData.historyNote.includes('确实为零'))
    l2.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(emptyCodexDir, { recursive: true, force: true })
    rmSync(brokenAgyDir, { recursive: true, force: true })
    rmSync(zeroCodexDir, { recursive: true, force: true })
  }
})

test('multi-client: opt-in privacy disclosure and host panel actions (enable, filter, toggle, disable)', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-host-dsh-'))
  const codexDir = mkdtempSync(join(tmpdir(), 'mc-host-codex-'))
  const agyDir = mkdtempSync(join(tmpdir(), 'mc-host-agy-'))
  try {
    writeDshHome(home)
    writeCodexFixture(codexDir)
    const db = await writeAgyDb(join(agyDir, 'agy-host.db'), 'agy-host', [
      { modelEnum: 1533, displayLabel: 'Gemini Neon (Medium)', input: 400, cacheRead: 1400, output: 200, thinking: 50, responseId: 'h-1', time: NOW },
    ])
    db.close()

    const captures = { panels: {} }
    const ctx = {
      on() {},
      effect(fn) { ctx._dispose = fn() },
      inject(deps, fn) { fn(ctx) },
    }
    ctx.dshGo = {
      panel(id, def) { captures.panels[id] = def },
      strip() {},
      turnNote() {},
    }

    // Start with default opt-in (external sources OFF, directories provided via env only)
    apply(ctx, {
      home,
      now: () => NOW,
      env: { DSH_TOKEN_USAGE_CODEX_DIR: codexDir, DSH_TOKEN_USAGE_ANTIGRAVITY_DIR: agyDir },
    })
    await new Promise((r) => setTimeout(r, 200))

    const panel = captures.panels.usage
    const pull = (scope, locale = 'zh-CN') => {
      let data
      const off = panel.data(scope, (next) => { data = next }, { locale })
      off()
      return data
    }

    // Before consent: only DSH counted (3k), external disclosure collapsible is expanded
    const beforeView = panel.view({ sessionId: 'session-main' }, { locale: 'zh-CN' })
    const beforeData = pull({ sessionId: 'session-main' })
    assert.equal(beforeData.all.total, '3k', 'external sources must not be scanned before opt-in')
    const collapsible = beforeView.children.at(-1)
    assert.ok(collapsible, 'disclosure section must exist')
    assert.equal(collapsible.expanded, true, 'auto-expands on first detection so user sees scope disclosure')
    assert.ok(collapsible.children[0].text.includes('.codex/sessions'))
    assert.ok(collapsible.children[0].text.includes('antigravity-cli/conversations'))

    // User taps "enable-external"
    const enableEffects = panel.actions['enable-external']({ sessionId: 'session-main' }, { locale: 'zh-CN' })
    assert.ok(enableEffects.some((e) => e.type === 'refresh'))
    await new Promise((r) => setTimeout(r, 250))

    const configPath = join(home, 'cache', 'dsh-go-token-usage', 'external-config.json')
    assert.equal(existsSync(configPath), true)
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).consent, 'granted')

    // After opt-in: all = 3k + 4k + 2k = 9k, filter bar has all 4 options
    const afterView = panel.view({ sessionId: 'session-main' }, { locale: 'zh-CN' })
    assert.equal(afterView.children[0].type, 'select')
    assert.deepEqual(afterView.children[0].options.map((o) => o.value), ['all', 'dsh', 'codex', 'antigravity'])
    const allData = pull({ sessionId: 'session-main' })
    assert.equal(allData.all.total, '9k')

    // User switches filter to Codex
    const filterEffects = panel.actions.filter({ sessionId: 'session-main' }, { value: { value: 'codex' }, locale: 'zh-CN' })
    const patch = filterEffects.find((e) => e.type === 'patch')
    assert.equal(patch.data.selectedSource, 'codex')
    assert.equal(patch.data.all.total, '4k')
    assert.equal(patch.data.session.total, '3k')

    // User toggles Codex off -> back to DSH + Antigravity = 5k
    panel.actions['toggle-codex']({ sessionId: 'session-main' }, { locale: 'zh-CN' })
    const withoutCodex = pull({ sessionId: 'session-main' })
    assert.equal(withoutCodex.all.total, '5k')

    // User disables external sources -> back to DSH-only 3k
    panel.actions['disable-external']({ sessionId: 'session-main' }, { locale: 'zh-CN' })
    const disabledData = pull({ sessionId: 'session-main' })
    assert.equal(disabledData.all.total, '3k')

    ctx._dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(codexDir, { recursive: true, force: true })
    rmSync(agyDir, { recursive: true, force: true })
  }
})

test('multi-client: cross-file deduplication for Codex session copies and Antigravity response_ids', { skip: !SQLITE_OK && 'no node:sqlite' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'mc-dedup-dsh-'))
  const codexDir = mkdtempSync(join(tmpdir(), 'mc-dedup-codex-'))
  const agyDir = mkdtempSync(join(tmpdir(), 'mc-dedup-agy-'))
  try {
    writeDshHome(home)
    // Two Codex files containing copies of the same session id (one more complete)
    const f1 = writeCodexFixture(codexDir)
    const copyDir = join(codexDir, 'backup')
    mkdirSync(copyDir, { recursive: true })
    writeFileSync(join(copyDir, 'rollout-codex-copy.jsonl'), readFileSync(f1))

    // Two distinct Antigravity DBs sharing a duplicated response_id ('shared-rid') plus one unique call
    const db1 = await writeAgyDb(join(agyDir, 'a-parent.db'), 'conv-parent', [
      { modelEnum: 1535, displayLabel: 'Gemini Neon (XHigh)', input: 300, cacheRead: 700, output: 100, thinking: 30, responseId: 'shared-rid', time: NOW },
    ])
    db1.close()
    const db2 = await writeAgyDb(join(agyDir, 'b-fork.db'), 'conv-fork', [
      { modelEnum: 1535, displayLabel: 'Gemini Neon (XHigh)', input: 300, cacheRead: 700, output: 100, thinking: 30, responseId: 'shared-rid', time: NOW },
      { modelEnum: 1535, displayLabel: 'Gemini Neon (XHigh)', input: 200, cacheRead: 800, output: 50, thinking: 10, responseId: 'unique-rid', time: NOW + 1000 },
    ])
    db2.close()

    const ledger = new UsageLedger({ home, now: () => NOW, codexDir, antigravityDir: agyDir, externalSources: true })
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime('codex')), 4000, 'duplicate Codex session copy counts once')
    assert.equal(totalTokens(ledger.allTime('antigravity')), 2150, 'shared response_id across Antigravity DBs counts once (1100 + 1050)')
    assert.equal(ledger.allTime('antigravity').calls, 2)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(codexDir, { recursive: true, force: true })
    rmSync(agyDir, { recursive: true, force: true })
  }
})

test('cached, mixed and partial client histories keep their labels in the panel, copy and PNG', async t => {
  const home = mkdtempSync(join(tmpdir(), 'usage-client-label-'))
  const dir = join(home, 'claude')
  mkdirSync(join(home, 'sessions'))
  mkdirSync(dir)
  const write = id => writeFileSync(join(dir, id + '.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: NOW, message: { id, usage: { input_tokens: 100 } },
  }) + '\n')
  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: { claude: { dir } } })
  t.after(() => { ledger.dispose(); rmSync(home, { recursive: true, force: true }) })
  write('first')
  await ledger.refresh()
  const check = async (zh, en) => {
    await ledger.refresh()
    const panel = usageData(ledger, {}, 'zh-CN')
    assert.equal(panel.clientShare.rows.at(-1)[1], zh)
    for (const source of ['all', 'claude']) {
      assert.ok(summaryText(ledger, {}, 'zh-CN', source).includes(zh))
      const data = cardData({ ledger, scope: {}, locale: 'zh-CN', source, now: NOW })
      if (source === 'claude') {
        assert.ok(data.subtitle.endsWith(zh))
        assert.ok(data.fallback.subtitle.endsWith(en))
      } else {
        assert.equal(data.clients.at(-1).notice, zh)
        assert.equal(data.fallback.clients.at(-1).notice, en)
      }
    }
  }
  rmSync(join(dir, 'first.jsonl'))
  await check('仅缓存', 'Cached')
  write('second')
  await check('含缓存', 'Incl. cached')
  ledger.cacheLocked = true
  assert.match(historyNote(ledger, 'zh-CN', 'all'), /占用/)
  assert.match(historyNote(ledger, 'zh-CN', 'dsh'), /占用/)
  assert.doesNotMatch(historyNote(ledger, 'zh-CN', 'claude'), /占用/)
  ledger.cacheLocked = false
  ledger.externalCacheLocked = true
  assert.match(historyNote(ledger, 'zh-CN', 'all'), /占用/)
  assert.match(historyNote(ledger, 'zh-CN', 'claude'), /占用/)
  assert.doesNotMatch(historyNote(ledger, 'zh-CN', 'dsh'), /占用/)
  ledger.externalCacheLocked = false
  writeFileSync(join(dir, 'broken.jsonl'), '{truncated')
  await check('部分异常', 'Partial')
})

test('a missing DSH root with no history cannot become a measured zero', async t => {
  const home = mkdtempSync(join(tmpdir(), 'usage-no-root-'))
  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: false })
  t.after(() => { ledger.dispose(); rmSync(home, { recursive: true, force: true }) })
  await ledger.refresh()
  assert.equal(usageData(ledger, {}, 'zh-CN').all.total, '—')
  const text = summaryText(ledger, {}, 'zh-CN')
  assert.match(text, /读取失败/)
  assert.doesNotMatch(text, /0 tokens/)
  assert.equal(cardData({ ledger, scope: {}, locale: 'zh-CN', now: NOW }).rows[0].value, '—')
})


test('empty and failed aggregate data cannot become zero in a strip, export, panel or card', async t => {
  const home = mkdtempSync(join(tmpdir(), 'usage-empty-combined-'))
  const dir = join(home, 'claude')
  mkdirSync(dir)
  mkdirSync(join(home, 'sessions'))
  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: { claude: { dir } } })
  t.after(() => { ledger.dispose(); rmSync(home, { recursive: true, force: true }) })
  const file = join(dir, 'chat.jsonl')
  for (const [content, value] of [[null, '—'], ['{', '—'], [0, '0'], [20, '20']]) {
    if (content !== null) writeFileSync(file, typeof content === 'string' ? content : JSON.stringify({
      type: 'assistant', timestamp: NOW, message: { id: 'one', model: 'test', usage: { input_tokens: content } },
    }))
    await ledger.refresh({ retryFailed: true })
    const panel = usageData(ledger, {}, 'zh-CN')
    assert.equal(panel.all.total, value)
    assert.equal(panel.today.total, value)
    assert.ok(stripData(ledger, {}, 'zh-CN', NOW).text.includes('今日 ' + value))
    const text = summaryText(ledger, {}, 'zh-CN')
    if (value === '—') assert.doesNotMatch(text, /0 tokens/)
    else assert.ok(text.includes(value + ' tokens'))
    assert.equal(cardData({ ledger, scope: {}, locale: 'zh-CN', now: NOW }).rows[0].value, value)
  }
})

test('a DSH provider named claude cannot merge into the Claude Code model row', async t => {
  const home = mkdtempSync(join(tmpdir(), 'model-clients-'))
  const dsh = join(home, 'sessions', 'proj', 'session-same')
  const dir = join(home, 'claude')
  mkdirSync(dsh, { recursive: true })
  mkdirSync(dir)
  writeFileSync(join(dsh, 'session.v4.jsonl'), [
    { type: 'session', version: 4, id: 'session-same', createdAt: NOW },
    { type: 'assistant/message', seq: 1, time: NOW, data: {
      turn: 1, step: 1, usage: { inputTokens: 200 }, message: { source: { provider: 'claude', model: 'same' } },
    } },
  ].map(item => JSON.stringify(item)).join('\n') + '\n')
  writeFileSync(join(dir, 'one.jsonl'), JSON.stringify({
    timestamp: NOW, type: 'assistant', message: { id: 'one', model: 'same', usage: { input_tokens: 150 } },
  }))
  const create = () => new UsageLedger({ home, now: () => NOW, externalSources: { claude: { dir } } })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (let i = 0; i < 2; i++) {
    const ledger = create()
    try {
      await ledger.refresh()
      assert.deepEqual(usageData(ledger, {}, 'zh-CN').modelRows, [
        ['same', 'DSH claude', '200'], ['same', 'Claude', '150'],
      ])
      const card = cardData({ ledger, locale: 'zh-CN', now: NOW })
      assert.deepEqual(card.models.map(m => m.source), ['DSH · claude', 'Claude'])
      assert.match(summaryText(ledger, {}, 'en-US'), /- same: 200 · DSH\n- same: 150 · Claude/)
      assert.equal(ledger.todayModels(6, 'claude').length, 1)
      ledger.setExternalSources({ claude: false })
      assert.equal(ledger.todayModels()[0][2], 200)
    } finally {
      ledger.dispose()
    }
  }
})

test('custom HOME and USERPROFILE locate all clients without reading or enabling them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'platform-home-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dirs = {
    codex: join(root, '.codex/sessions'),
    antigravity: join(root, '.gemini/antigravity-cli/conversations'),
    claude: join(root, '.claude/projects'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  writeFileSync(join(dirs.claude, 'chat.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: NOW, message: { id: 'msg', usage: { input_tokens: 917 } },
  }))
  for (const env of [{ HOME: root }, { USERPROFILE: root }, { HOME: root, DSH_HOME: join(root, 'engine') }]) {
    const ledger = new UsageLedger({ env })
    t.after(() => ledger.dispose())
    assert.equal(ledger.home, env.DSH_HOME ?? join(root, '.dsh'))
    const cfg = ledger.externalConfig()
    for (const [id, dir] of Object.entries(dirs)) {
      assert.equal(cfg.sources[id].dir, dir)
      assert.equal(cfg.sources[id].detected, true)
      assert.equal(cfg.sources[id].enabled, false)
    }
    await ledger.refresh()
    assert.equal(ledger.external.get('claude').records.size, 0)
    assert.equal(ledger.allTime().calls, 0)
  }
  const isolated = new UsageLedger({ home: join(root, 'other'), env: { HOME: root, DSH_HOME: join(root, 'engine'),
    CODEX_HOME: join(root, 'alt'), DSH_TOKEN_USAGE_CLAUDE_DIR: join(root, 'no-client') } })
  t.after(() => isolated.dispose())
  const cfg = isolated.externalConfig()
  assert.equal(isolated.home, join(root, 'other'))
  assert.equal(cfg.sources.codex.dir, join(root, 'alt/sessions'))
  assert.equal(cfg.sources.claude.detected, false)
  assert.equal(cfg.sources.antigravity.detected, true)
})
