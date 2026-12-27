import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { UsageLedger } from '../lib/ledger.js'
import { parseCodexLog } from '../lib/sources/codex.js'
import { parseClaudeLog } from '../lib/sources/claude.js'
import { hasBuiltinSqlite } from '../lib/sources/antigravity.js'
import { discoverJsonlFiles, isUnder } from '../lib/sources/common.js'
import { restoreRecord } from '../lib/sources/dsh.js'
import { dayKey, totalTokens } from '../lib/tally.js'
import { historyNote, hitRateText, turnNoteData, usageData, usageView, verifyLine } from '../lib/view.js'

const NOW = Date.parse('2026-12-26T12:00:00Z')
const SQLITE_OK = await hasBuiltinSqlite()

const mkTemp = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const claudeRow = (id, { input = 20, output = 10, read = 70, write = 0, ts = NOW } = {}) => JSON.stringify({
  type: 'assistant',
  timestamp: new Date(ts).toISOString(),
  message: {
    id,
    model: 'claude-test',
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: write,
    },
  },
})

async function writeAgyDb(file, cascadeId, rows) {
  const { DatabaseSync } = await import('node:sqlite')
  const varint = (n) => {
    const out = []
    let v = BigInt(n)
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n))
      v >>= 7n
    }
    out.push(Number(v))
    return Buffer.from(out)
  }
  const fldV = (num, val) => Buffer.concat([varint((num << 3) | 0), varint(val)])
  const fldB = (num, buf) => Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf])
  const encodeRow = ({ rid, input = 100, output = 20, cacheRead = 0 }) => {
    const parts = [fldV(1, 1535), fldV(2, input), fldV(3, output)]
    if (cacheRead > 0) parts.push(fldV(5, cacheRead))
    if (rid) parts.push(fldB(7, Buffer.from(rid)))
    const mus = Buffer.concat(parts)
    const f1 = Buffer.concat([fldV(3, 1535), fldB(4, mus)])
    return fldB(1, f1)
  }
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT); CREATE TABLE gen_metadata (idx INTEGER, data BLOB);')
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(cascadeId, cascadeId)
    const ins = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
    rows.forEach((row, idx) => ins.run(idx, encodeRow(row)))
  } finally {
    db.close()
  }
}

test('Codex optional counter gaps keep high-water baselines and never double-count cache_write or reasoning', async (t) => {
  const root = mkTemp(t, 'fix3-codex-opt-')
  const file = join(root, 'session.jsonl')
  const tc = (tot, last, ts, ord) => JSON.stringify({
    type: 'event_msg',
    timestamp: new Date(ts).toISOString(),
    ordinal: ord,
    payload: { type: 'token_count', info: { total_token_usage: tot, last_token_usage: last } },
  })
  writeFileSync(file, [
    tc(
      { input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 50, output_tokens: 100, reasoning_output_tokens: 80, total_tokens: 250 },
      { input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 50, output_tokens: 100, reasoning_output_tokens: 80, total_tokens: 250 },
      NOW,
      1,
    ),
    // Intermediate snapshot drops optional counters; matching last supplies cached=30
    tc(
      { input_tokens: 200, output_tokens: 150, total_tokens: 350 },
      { input_tokens: 100, cached_input_tokens: 30, output_tokens: 50, total_tokens: 150 },
      NOW + 1000,
      2,
    ),
    // Third snapshot restores cumulative counters without `last`: cached baseline should be 110 -> +40,
    // cache_write baseline should be 50 -> +10, reasoning baseline should be 80 -> +10
    tc(
      { input_tokens: 300, cached_input_tokens: 150, cache_write_input_tokens: 60, output_tokens: 200, reasoning_output_tokens: 90, total_tokens: 560 },
      undefined,
      NOW + 2000,
      3,
    ),
  ].join('\n'))
  const { record, events } = await parseCodexLog(file, { rootDir: root })
  assert.deepEqual(record.totals, {
    input: 150,
    cached: 150,
    cacheWrite: 60,
    output: 200,
    reasoning: 90,
    calls: 3,
  })
  assert.equal(totalTokens(record.totals), 560)
  assert.deepEqual(events.map((e) => e.cacheCounters), [true, true, true])
})

test('Codex forked session strips inherited prefix even when a standalone last_token_usage arrives first', async (t) => {
  const root = mkTemp(t, 'fix3-codex-fork-')
  const file = join(root, 'fork.jsonl')
  writeFileSync(file, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'child-1', forked_from_id: 'parent-1', timestamp: new Date(NOW).toISOString() } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: new Date(NOW).toISOString(),
      ordinal: 1,
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: new Date(NOW + 1000).toISOString(),
      ordinal: 2,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 10200, output_tokens: 2040, total_tokens: 12240 },
          last_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        },
      },
    }),
  ].join('\n'))
  const { record } = await parseCodexLog(file, { rootDir: root })
  assert.equal(totalTokens(record.totals), 240)
  assert.equal(record.totals.calls, 2)
})

test('Claude deleted owner keeps history when surviving duplicate fails re-read, then hands off once recovered', async (t) => {
  const home = mkTemp(t, 'fix3-claude-loss-')
  const projects = join(home, 'projects')
  const dir = join(projects, 'p1')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(home, 'sessions'))
  const a = join(dir, 'a.jsonl')
  const b = join(dir, 'b.jsonl')
  writeFileSync(a, claudeRow('R1'))
  writeFileSync(b, claudeRow('R1'))
  const opts = { home, now: () => NOW, externalSources: { claude: { enabled: true, dir: projects } } }

  const l1 = new UsageLedger(opts)
  await l1.refresh()
  assert.equal(l1.allTime('claude').calls, 1)
  l1.dispose()

  // Delete a.jsonl while b.jsonl is temporarily corrupt/unreadable
  unlinkSync(a)
  writeFileSync(b, 'NOT VALID JSON')
  const l2 = new UsageLedger(opts)
  await l2.refresh()
  assert.equal(l2.allTime('claude').calls, 1, 'history from missing a.jsonl must not vanish when b.jsonl fails to re-read')
  assert.equal(totalTokens(l2.allTime('claude')), 100)
  assert.ok(l2.clientStates().claude.scanErrors > 0)
  l2.dispose()

  // Once b.jsonl recovers, a.jsonl hands off cleanly without double counting
  writeFileSync(b, claudeRow('R1'))
  const l3 = new UsageLedger(opts)
  t.after(() => l3.dispose())
  await l3.refresh()
  assert.equal(l3.allTime('claude').calls, 1)
  assert.equal(totalTokens(l3.allTime('claude')), 100)
  assert.equal(l3.compareRecount(await l3.recount('claude'), 'claude').unexplainedTokens, 0)
})

test('Claude missing owner sharing a response with a live file does not cause a false Verify diff', async (t) => {
  const home = mkTemp(t, 'fix3-claude-verify-')
  const projects = join(home, 'projects')
  const dir = join(projects, 'p1')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(home, 'sessions'))
  const a = join(dir, 'a.jsonl')
  const b = join(dir, 'b.jsonl')
  writeFileSync(a, [claudeRow('R1'), claudeRow('R2')].join('\n'))
  writeFileSync(b, claudeRow('R1'))
  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: { claude: { enabled: true, dir: projects } } })
  t.after(() => ledger.dispose())
  await ledger.refresh()
  unlinkSync(a)
  await ledger.refresh()

  const rec = await ledger.recount('claude')
  const cmp = ledger.compareRecount(rec, 'claude')
  assert.equal(cmp.unexplainedTokens, 0)
  assert.equal(cmp.unexplainedCalls, 0)
  assert.equal(cmp.lostTokens, 100, 'only R2 is actually lost on disk')
  assert.equal(cmp.lostCalls, 1)
  assert.match(verifyLine(ledger, rec, 'zh-CN', 'claude'), /^核对：一致/)

  // A genuine unscanned addition on b.jsonl must still show up as an unexplained diff
  appendFileSync(b, '\n' + claudeRow('R3', { input: 30, output: 20, read: 0 }))
  const rec2 = await ledger.recount('claude')
  const cmp2 = ledger.compareRecount(rec2, 'claude')
  assert.equal(cmp2.unexplainedTokens, 50)
  assert.equal(cmp2.unexplainedCalls, 1)
})

test('Claude parser strips UTF-8 BOM, fast-skips non-assistant lines, and keeps partial consistent when skipping responses', async (t) => {
  const root = mkTemp(t, 'fix3-claude-bom-')
  const file = join(root, 'bom.jsonl')
  const bigUser = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(4096) } })
  writeFileSync(file, '\uFEFF' + [bigUser, claudeRow('R1')].join('\n'))
  const { record } = await parseClaudeLog(file, { rootDir: root })
  assert.equal(record.totals.calls, 1)
  assert.equal(record.partial, false)

  // Corrupt line with a skipped response id still flags partial and does not pollute skippedResponseIds
  const bad = join(root, 'bad.jsonl')
  writeFileSync(bad, [
    claudeRow('R1'),
    JSON.stringify({ type: 'assistant', timestamp: 'bad-ts', message: { id: 'R2', model: 'm', usage: { input_tokens: -1, output_tokens: 10 } } }),
  ].join('\n'))
  const skip = new Set(record.responseIds)
  const parsedWithSkip = await parseClaudeLog(bad, { rootDir: root, skipResponseIds: skip })
  assert.equal(parsedWithSkip.record.partial, true)
  assert.deepEqual(parsedWithSkip.record.skippedResponseIds, record.responseIds)
})

test('Antigravity recount matches scan with duplicate cascade_id copies and cross-DB dedupe survives restart & rewrite recovery', { skip: !SQLITE_OK && 'no node:sqlite' }, async (t) => {
  const home = mkTemp(t, 'fix3-agy-home-')
  const dir = mkTemp(t, 'fix3-agy-dir-')
  mkdirSync(join(home, 'sessions'))
  await writeAgyDb(join(dir, 'a.db'), 'conv-same', [{ rid: 'resp-1', input: 100, output: 20 }])
  await writeAgyDb(join(dir, 'b.db'), 'conv-same', [
    { rid: 'resp-1', input: 100, output: 20 },
    { rid: 'resp-2', input: 200, output: 40 },
  ])
  const l1 = new UsageLedger({ home, now: () => NOW, externalSources: { antigravity: { enabled: true, dir } } })
  t.after(() => l1.dispose())
  await l1.refresh()
  const rec = await l1.recount('antigravity')
  assert.equal(rec.totals.calls, 2)
  assert.equal(l1.compareRecount(rec, 'antigravity').unexplainedTokens, 0)

  // Cross-DB distinct cascade_id dedupe must persist across restart and recover if owner is rewritten
  const home2 = mkTemp(t, 'fix3-agy-home2-')
  const dir2 = mkTemp(t, 'fix3-agy-dir2-')
  mkdirSync(join(home2, 'sessions'))
  const opts2 = { home: home2, now: () => NOW, externalSources: { antigravity: { enabled: true, dir: dir2 } } }
  await writeAgyDb(join(dir2, 'b.db'), 'conv-b', [
    { rid: 'resp-1', input: 100, output: 20 },
    { rid: 'resp-2', input: 200, output: 40 },
  ])
  const m1 = new UsageLedger(opts2)
  await m1.refresh()
  m1.dispose()

  await writeAgyDb(join(dir2, 'a.db'), 'conv-a', [{ rid: 'resp-1', input: 100, output: 20 }])
  const m2 = new UsageLedger(opts2)
  await m2.refresh()
  assert.equal(m2.allTime('antigravity').calls, 2)
  assert.equal(totalTokens(m2.allTime('antigravity')), 360)
  m2.dispose()

  // Reload from cache before scanning: must not resurrect pre-dedupe b.db
  const m3 = new UsageLedger(opts2)
  assert.equal(m3.allTime('antigravity').calls, 2)
  assert.equal(totalTokens(m3.allTime('antigravity')), 360)
  m3.dispose()

  // Rewrite a.db so it no longer contains resp-1: b.db recovers resp-1 via skippedResponseIds
  unlinkSync(join(dir2, 'a.db'))
  await writeAgyDb(join(dir2, 'a.db'), 'conv-a', [{ rid: 'resp-3', input: 50, output: 10 }])
  const m4 = new UsageLedger(opts2)
  t.after(() => m4.dispose())
  await m4.refresh()
  assert.equal(m4.allTime('antigravity').calls, 3)
  assert.equal(totalTokens(m4.allTime('antigravity')), 420)
  assert.equal(m4.compareRecount(await m4.recount('antigravity'), 'antigravity').unexplainedTokens, 0)
})

test('unbooking a live re-settlement on an excluded legacy mixed day never corrupts reads or sibling hit rates', (t) => {
  const home = mkTemp(t, 'fix3-unbook-excluded-')
  const cdir = join(home, 'cache', 'dsh-go-token-usage')
  mkdirSync(cdir, { recursive: true })
  mkdirSync(join(home, 'sessions'))
  const day = dayKey(NOW)
  writeFileSync(join(cdir, 'index.json'), JSON.stringify({
    v: 11,
    files: {
      [join(home, 'sessions', 'p', 's1', 'session.v1.jsonl')]: {
        id: 's1',
        days: { [day]: { input: 120, cached: 80, cacheWrite: 0, output: 20, reasoning: 0, calls: 2 } },
        turns: { 1: { input: 120, cached: 80, cacheWrite: 0, output: 20, reasoning: 0, calls: 2 } },
        cacheDays: { [day]: 1 },
        cacheTurns: { 1: 1 },
        lastSeq: 5,
        lastTime: NOW,
        lastSlot: {
          turn: 1, step: 1, seq: 5, time: NOW,
          totals: { input: 20, cached: 80, cacheWrite: 0, output: 10, reasoning: 0, calls: 1 },
          model: 'm1', provider: 'p1', cacheCounters: true, counted: true,
        },
        missing: true,
      },
    },
    pending: {},
  }))
  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: false })
  t.after(() => ledger.dispose())
  ledger.noteLive('s2', 1, NOW, { input: 50, cached: 50, cacheWrite: 0, output: 10, reasoning: 0, calls: 1 }, 'm1', 1, 'p1', 1, true)
  assert.equal(usageData(ledger, {}, 'zh-CN').today.hit, '50%')

  ledger.noteLive('s1', 6, NOW, { input: 90, cached: 10, cacheWrite: 0, output: 10, reasoning: 0, calls: 1 }, 'm1', 1, 'p1', 1, true)
  const incToday = usageData(ledger, {}, 'zh-CN').today
  const incCov = ledger.windowCacheCoverage(1)
  assert.equal(incToday.hit, '30%')
  assert.equal(incToday.calls, '2/3')
  assert.equal(incCov.excludedReads, 0)

  ledger.rebuildAggregates()
  assert.deepEqual(usageData(ledger, {}, 'zh-CN').today, incToday)
  assert.deepEqual(ledger.windowCacheCoverage(1), incCov)
})

test('symlinked $DSH_HOME/sessions root is allowed while internal escaping symlinks remain blocked', async (t) => {
  const home = mkTemp(t, 'fix3-dsh-home-')
  const externalSessions = mkTemp(t, 'fix3-dsh-ext-')
  const outsideSecret = mkTemp(t, 'fix3-dsh-secret-')
  const sessDir = join(externalSessions, 'proj', 's1')
  mkdirSync(sessDir, { recursive: true })
  const logBody = [
    JSON.stringify({ type: 'session', id: 's1', createdAt: NOW }),
    JSON.stringify({ type: 'assistant/message', seq: 1, time: NOW, data: { turn: 1, step: 1, usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 20 } } }),
  ].join('\n') + '\n'
  writeFileSync(join(sessDir, 'session.v1.jsonl'), logBody)
  // Also place an escaping symlink inside the symlinked sessions dir
  const secretLog = join(outsideSecret, 'secret.jsonl')
  writeFileSync(secretLog, logBody)
  const badDir = join(externalSessions, 'proj', 's-bad')
  mkdirSync(badDir, { recursive: true })
  symlinkSync(secretLog, join(badDir, 'session.v1.jsonl'))
  symlinkSync(externalSessions, join(home, 'sessions'), 'dir')

  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: false })
  t.after(() => ledger.dispose())
  await ledger.refresh()
  assert.equal(totalTokens(ledger.allTime()), 120, 'legitimate log under symlinked sessions root must be counted')
  assert.equal(ledger.sourceState().logFiles, 1)
  assert.equal(ledger.sourceState().scanErrors, 1, 'escaping symlink inside sessions must still be rejected')
})

test('restorePrompts rejects impossible count=0 cached>0 buckets and shorter DSH logs persist cleared missing flag', async (t) => {
  const restored = restoreRecord({
    id: 's1',
    days: { '2026-12-26': { input: 100, cached: 50, cacheWrite: 0, output: 10, reasoning: 0, calls: 1 } },
    cacheDays: {},
    cacheTurns: {},
  })
  assert.equal(restored.cachePrompt, null)

  const home = mkTemp(t, 'fix3-shorter-')
  const sdir = join(home, 'sessions', 'p1', 's1')
  const cdir = join(home, 'cache', 'dsh-go-token-usage')
  mkdirSync(sdir, { recursive: true })
  mkdirSync(cdir, { recursive: true })
  const log = join(sdir, 'session.v1.jsonl')
  writeFileSync(log, [
    JSON.stringify({ type: 'session', id: 's1', createdAt: NOW }),
    JSON.stringify({ type: 'assistant/message', seq: 1, time: NOW, data: { turn: 1, step: 1, usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 20 } } }),
  ].join('\n') + '\n')
  writeFileSync(join(cdir, 'index.json'), JSON.stringify({
    v: 11,
    files: {
      [log]: {
        id: 's1',
        days: { '2026-12-26': { input: 20, cached: 180, cacheWrite: 0, output: 40, reasoning: 0, calls: 2 } },
        turns: { 1: { input: 20, cached: 180, cacheWrite: 0, output: 40, reasoning: 0, calls: 2 } },
        cacheDays: null,
        cacheTurns: null,
        lastSeq: 5,
        lastTime: NOW,
        missing: true,
      },
    },
  }))
  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: false, saveDebounceMs: 0 })
  await ledger.refresh()
  assert.equal(ledger.sourceState().lostFiles, 0)
  assert.deepEqual(ledger.records.get(log).cacheDays, {})
  ledger.dispose()

  const saved = JSON.parse(readFileSync(join(cdir, 'index.json'), 'utf8'))
  assert.equal(saved.files[log].missing, undefined)
})

test('turnNoteData keeps partial hit rate within 16 chars and coverage ratios compact cleanly without collisions', (t) => {
  const home = mkTemp(t, 'fix3-turn-notes-')
  const ledger = new UsageLedger({ home, now: () => NOW, externalSources: false })
  t.after(() => ledger.dispose())
  // Turn 1: 12 calls reported out of 13, large token count (previously dropped hit rate completely)
  for (let i = 1; i <= 12; i++) {
    ledger.noteLive('s1', i, NOW, { input: 30_000, cached: 270_000, cacheWrite: 0, output: 1000, reasoning: 0, calls: 1 }, 'm', 1, 'p', i, true)
  }
  ledger.noteLive('s1', 13, NOW, { input: 200_000, cached: 0, cacheWrite: 0, output: 1000, reasoning: 0, calls: 1 }, 'm', 1, 'p', 13, false)
  const notesZh = turnNoteData(ledger, { sessionId: 's1' }, 'zh-CN')
  const notesEn = turnNoteData(ledger, { sessionId: 's1' }, 'en-US')
  assert.ok([...notesZh['1'].text].length <= 16, notesZh['1'].text)
  assert.ok(notesZh['1'].text.includes('%'), `expected hit rate in zh note, got: ${notesZh['1'].text}`)
  assert.ok([...notesEn['1'].text].length <= 16, notesEn['1'].text)
  assert.ok(notesEn['1'].text.includes('%'), `expected hit rate in en note, got: ${notesEn['1'].text}`)

  for (const notes of [notesZh, notesEn]) {
    assert.doesNotMatch(notes['1'].text, /≈/)
    assert.match(notes['1'].text, /12\/13|已报|part/)
  }

  // Coverage ratio formatting: large distinct counts compact, colliding counts stay exact
  assert.equal(
    hitRateText({ cached: 980_000 }, { calls: 107_346, withCounters: 106_416, prompt: 1_000_000 }, 'zh-CN'),
    '98%（已报 106k/107k）',
  )
  assert.equal(
    hitRateText({ cached: 980_000 }, { calls: 107_346, withCounters: 107_345, prompt: 1_000_000 }, 'zh-CN'),
    '98%（已报 107345/107346）',
  )
})

test('UI and helper edge cases: multi-detected label, toggle filter cleanup, unscanned historyNote, isUnder empty dir, dir switch cache reload', async (t) => {
  // Keep the header short and show all detected clients when expanded.
  const view = usageView({}, { locale: 'zh-CN' }, {
    sources: ['dsh'],
    externalEnabled: false,
    externalPromptOpen: false,
    clients: {
      codex: { enabled: false, detected: true },
      antigravity: { enabled: false, detected: false },
      claude: { enabled: false, detected: true },
    },
  })
  const management = view.children.at(-1)
  assert.equal(management.label, '已检测到 2 个客户端')
  assert.deepEqual(management.children.find(c => c.type === 'list').items.map(i => i.title), ['开启 Codex', '开启 Claude'])

  // 2. isUnder never treats empty dir string '' as filesystem root '/'
  assert.equal(isUnder('/any/abs/path.jsonl', ['']), false)
  assert.equal((await discoverJsonlFiles('/nonexistent-fix3-dir-xyz')).rootMissing, true)

  // 3. toggle-${id} clears stale filter so re-enabling stays on 'all'
  const home = mkTemp(t, 'fix3-ui-toggle-')
  const claudeDir = join(home, 'claude')
  const codexDir = join(home, 'codex')
  mkdirSync(join(home, 'sessions'))
  mkdirSync(claudeDir)
  mkdirSync(codexDir)
  let panelDef
  let cleanup
  apply({
    on() {},
    effect(fn) { cleanup = fn() },
    inject(_deps, fn) {
      fn({ dshGo: { panel(id, def) { if (id === 'usage') panelDef = def }, strip() {}, turnNote() {} } })
    },
  }, { home, now: () => NOW, externalSources: { codex: { enabled: true, dir: codexDir }, claude: { enabled: true, dir: claudeDir } } })
  t.after(() => cleanup?.())
  const scope = { sessionId: 's1' }
  panelDef.actions.filter(scope, { value: 'claude', locale: 'zh-CN' })
  assert.equal(panelDef.actions['toggle-claude'](scope, { locale: 'zh-CN' }).find((e) => e.type === 'patch').data.selectedSource, 'all')
  assert.equal(panelDef.actions['toggle-claude'](scope, { locale: 'zh-CN' }).find((e) => e.type === 'patch').data.selectedSource, 'all')

  // 4. Multi-source 'all' historyNote stays empty before the first scan completes
  const home2 = mkTemp(t, 'fix3-hnote-')
  const cdir2 = join(home2, 'cache', 'dsh-go-token-usage')
  const codexDir2 = join(home2, 'codex')
  mkdirSync(cdir2, { recursive: true })
  mkdirSync(codexDir2, { recursive: true })
  writeFileSync(join(cdir2, 'index.json'), JSON.stringify({
    v: 11,
    files: {
      [join(home2, 'sessions', 'p', 's1', 'session.v1.jsonl')]: {
        id: 's1',
        days: { '2026-12-26': { input: 10, cached: 90, cacheWrite: 0, output: 10, reasoning: 0, calls: 1 } },
        cacheDays: { '2026-12-26': 1 },
        cachePrompt: { '2026-12-26': 100 },
        missing: true,
      },
    },
  }))
  const lUnscanned = new UsageLedger({ home: home2, now: () => NOW, externalSources: { codex: { enabled: true, dir: codexDir2 } } })
  t.after(() => lUnscanned.dispose())
  assert.equal(historyNote(lUnscanned, 'zh-CN', 'dsh'), '')
  assert.equal(historyNote(lUnscanned, 'zh-CN', 'all'), '')

  // 5. setExternalSources reloads cached history when switching directory while external sources are already enabled
  const home3 = mkTemp(t, 'fix3-dir-switch-')
  const c1 = join(home3, 'claude-1')
  const c2 = join(home3, 'claude-2')
  mkdirSync(join(home3, 'sessions'))
  mkdirSync(join(c1, 'p'), { recursive: true })
  mkdirSync(join(c2, 'p'), { recursive: true })
  writeFileSync(join(c1, 'p', 'a.jsonl'), claudeRow('R1'))
  writeFileSync(join(c2, 'p', 'b.jsonl'), claudeRow('R2', { input: 50, output: 50, read: 100 }))
  const lSwitch1 = new UsageLedger({ home: home3, now: () => NOW, externalSources: { claude: { enabled: true, dir: c1 } } })
  await lSwitch1.refresh()
  lSwitch1.dispose()
  const lSwitch2 = new UsageLedger({ home: home3, now: () => NOW, externalSources: { claude: { enabled: true, dir: c2 } } })
  await lSwitch2.refresh()
  assert.equal(totalTokens(lSwitch2.allTime('claude')), 200)
  // Switch back to c1 while already enabled: should load c1's cached record immediately
  lSwitch2.setExternalSources({ claude: { enabled: true, dir: c1 } })
  assert.equal(totalTokens(lSwitch2.allTime('claude')), 100)
  lSwitch2.dispose()

  // 6. external-config.json with consent: null stays null instead of turning into 'declined'
  const home4 = mkTemp(t, 'fix3-null-consent-')
  const cdir4 = join(home4, 'cache', 'dsh-go-token-usage')
  mkdirSync(cdir4, { recursive: true })
  writeFileSync(join(cdir4, 'external-config.json'), JSON.stringify({ v: 1, consent: null, sources: {} }))
  const lNull = new UsageLedger({ home: home4, now: () => NOW, env: {} })
  t.after(() => lNull.dispose())
  assert.equal(lNull.externalConfig().consent, null)
})
