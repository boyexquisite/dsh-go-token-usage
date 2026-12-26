import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { apply } from '../lib/index.js'
import { UsageLedger } from '../lib/ledger.js'
import { peakPanelData, peakPanelView, stripSuffix } from '../lib/peak.js'
import { cardData, canRender, renderUsageImage } from '../lib/render.js'
import { hasBuiltinSqlite, parseAntigravityDb } from '../lib/sources/antigravity.js'
import { parseCodexLog } from '../lib/sources/codex.js'
import { parseDshSessionLog } from '../lib/sources/dsh.js'
import { isDayKey, totalTokens } from '../lib/tally.js'
import { historyNote, imagePanelData, stripData, summaryText, usageData } from '../lib/view.js'

const PKG_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const NOW = Date.UTC(2026, 11, 26, 8, 0, 0)

function varint(n) {
  let v = BigInt(n)
  const out = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return Buffer.from(out)
}
const pbVarint = (field, value) => Buffer.concat([varint((field << 3) | 0), varint(value)])
const pbBytes = (field, buf) => Buffer.concat([varint((field << 3) | 2), varint(buf.length), buf])
const pbStr = (field, text) => pbBytes(field, Buffer.from(text, 'utf8'))

function makeAntigravityDb(DatabaseSync, file, { cascadeId, responses }) {
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `)
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(cascadeId, cascadeId)
    const ins = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)')
    responses.forEach((r, idx) => {
      const mus = Buffer.concat([
        pbVarint(1, 1),
        pbVarint(2, r.input),
        pbVarint(3, r.output),
        pbVarint(5, r.cached ?? 0),
        pbStr(7, r.rid),
      ])
      const f1 = Buffer.concat([pbVarint(3, 1), pbBytes(4, mus)])
      ins.run(idx, pbBytes(1, f1))
    })
  } finally {
    db.close()
  }
}

function writeDshZstd(home, sessionId, events, version = 4) {
  const dir = join(home, 'sessions', 'proj', `session-${sessionId}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `session.v${version}.jsonl.zstd`)
  const lines = [
    JSON.stringify({ type: 'session', version, id: `session-${sessionId}`, createdAt: NOW, cwd: '/p' }),
    ...events.map((e) => JSON.stringify(e)),
  ]
  writeFileSync(file, zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
  return file
}

test('P0-1: mergePending validates disk entries and collapses superseded same-slot settlements', () => {
  const home = mkdtempSync(join(tmpdir(), 'fix4-pending-'))
  try {
    const first = new UsageLedger({ home, now: () => NOW })
    first.noteLive('s1', 11, NOW, { input: 500, cached: 0, cacheWrite: 0, output: 100, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, true)
    first.dispose()

    // Inject a corrupt disk pending entry to verify mergePending validates disk side.
    const cacheFile = join(home, 'cache', 'dsh-go-token-usage', 'index.json')
    const raw = JSON.parse(readFileSync(cacheFile, 'utf8'))
    raw.pending.s1.push({ seq: 99, time: NOW, totals: { input: -50, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 } })
    writeFileSync(cacheFile, JSON.stringify(raw))

    // Re-settle slot (1, 0) from seq 11 to seq 12 in a fresh process.
    const second = new UsageLedger({ home, now: () => NOW })
    second.noteLive('s1', 12, NOW, { input: 500, cached: 0, cacheWrite: 0, output: 300, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, true)
    second.dispose()

    const saved = JSON.parse(readFileSync(cacheFile, 'utf8'))
    assert.deepEqual(saved.pending.s1.map((e) => e.seq), [12])

    const third = new UsageLedger({ home, now: () => NOW })
    assert.equal(totalTokens(third.allTime('dsh')), 800)
    assert.equal(third.allTime('dsh').calls, 1)

    // Void replacement of seq 12 must not resurrect seq 12 on disk.
    third.noteLive('s1', 13, NOW, { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, false)
    third.dispose()

    const fourth = new UsageLedger({ home, now: () => NOW })
    assert.equal(totalTokens(fourth.allTime('dsh')), 0)
    assert.equal(fourth.allTime('dsh').calls, 0)
    fourth.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P0-2: Antigravity cross-DB dedupe keeps raw completeness across idle refreshes and renames', async (t) => {
  if (!(await hasBuiltinSqlite())) return t.skip('node:sqlite unavailable')
  const { DatabaseSync } = await import('node:sqlite')
  const home = mkdtempSync(join(tmpdir(), 'fix4-agy-dedupe-'))
  const agyDir = join(home, 'agy')
  mkdirSync(agyDir, { recursive: true })
  try {
    // Repro A: rename + new call + idle refresh + restart
    makeAntigravityDb(DatabaseSync, join(agyDir, 'a.db'), {
      cascadeId: 'conv-a',
      responses: [{ rid: 'R1', input: 100, output: 10 }, { rid: 'R2', input: 200, output: 20 }],
    })
    makeAntigravityDb(DatabaseSync, join(agyDir, 'b.db'), {
      cascadeId: 'conv-b',
      responses: [{ rid: 'R1', input: 100, output: 10 }, { rid: 'R2', input: 200, output: 20 }, { rid: 'R3', input: 300, output: 30 }],
    })
    const ledger = new UsageLedger({ home, now: () => NOW, externalSources: { antigravity: { enabled: true, dir: agyDir } } })
    await ledger.refresh()
    assert.equal(ledger.allTime('antigravity').calls, 3)

    // Move a.db -> z.db with a new call R4
    rmSync(join(agyDir, 'a.db'))
    makeAntigravityDb(DatabaseSync, join(agyDir, 'z.db'), {
      cascadeId: 'conv-a',
      responses: [{ rid: 'R1', input: 100, output: 10 }, { rid: 'R2', input: 200, output: 20 }, { rid: 'R4', input: 400, output: 40 }],
    })
    await ledger.refresh()
    assert.equal(ledger.allTime('antigravity').calls, 4)

    // Idle refresh with no disk changes must keep R4 and never resurrect missing a.db
    await ledger.refresh()
    assert.equal(ledger.allTime('antigravity').calls, 4)
    assert.equal(totalTokens(ledger.allTime('antigravity')), 1100)
    assert.equal(ledger.sourceState('antigravity').lostFiles, 0)
    const cmp = ledger.compareRecount(await ledger.recount('antigravity'), 'antigravity')
    assert.equal(cmp.unexplainedTokens, 0)
    assert.equal(cmp.unexplainedCalls, 0)
    ledger.dispose()

    // Restart from external-index.json must stay at 4 calls and not retain superseded a.db
    const reloaded = new UsageLedger({ home, now: () => NOW, externalSources: { antigravity: { enabled: true, dir: agyDir } } })
    assert.equal(reloaded.allTime('antigravity').calls, 4)
    await reloaded.refresh()
    assert.equal(reloaded.allTime('antigravity').calls, 4)
    reloaded.dispose()

    // Repro B: two live copies of same cascade_id with shared responses
    makeAntigravityDb(DatabaseSync, join(agyDir, 'c.db'), {
      cascadeId: 'conv-a',
      responses: [{ rid: 'R1', input: 100, output: 10 }, { rid: 'R2', input: 200, output: 20 }],
    })
    const l2 = new UsageLedger({ home, now: () => NOW, externalSources: { antigravity: { enabled: true, dir: agyDir } } })
    await l2.refresh()
    assert.equal(l2.allTime('antigravity').calls, 4)
    await l2.refresh()
    assert.equal(l2.allTime('antigravity').calls, 4)
    const cmp2 = l2.compareRecount(await l2.recount('antigravity'), 'antigravity')
    assert.equal(cmp2.unexplainedTokens, 0)
    assert.equal(cmp2.unexplainedCalls, 0)
    l2.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P0-3: mergeExternalRecords persists rewritten smaller external log when file is newer', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fix4-ext-rewrite-'))
  const claudeDir = join(home, 'claude')
  mkdirSync(claudeDir, { recursive: true })
  const file = join(claudeDir, 'proj.jsonl')
  const line = (id, out) => JSON.stringify({
    type: 'assistant',
    timestamp: new Date(NOW).toISOString(),
    message: { id, model: 'claude-sonnet', usage: { input_tokens: 100, output_tokens: out, cache_read_input_tokens: 0 } },
  })
  try {
    writeFileSync(file, [line('m1', 10), line('m2', 20), line('m3', 30)].join('\n') + '\n')
    utimesSync(file, new Date(NOW), new Date(NOW))
    const l1 = new UsageLedger({ home, now: () => NOW, externalSources: { claude: { enabled: true, dir: claudeDir } } })
    await l1.refresh()
    assert.equal(l1.allTime('claude').calls, 3)
    l1.dispose()

    // Rewrite smaller with strictly newer mtime
    writeFileSync(file, line('m1', 10) + '\n')
    utimesSync(file, new Date(NOW + 5000), new Date(NOW + 5000))
    const l2 = new UsageLedger({ home, now: () => NOW + 5000, externalSources: { claude: { enabled: true, dir: claudeDir } } })
    await l2.refresh()
    assert.equal(l2.allTime('claude').calls, 1)
    l2.dispose()

    // Warm cache on next startup must reflect the 1-call rewrite, not stale 3 calls
    const l3 = new UsageLedger({ home, now: () => NOW + 10000, externalSources: { claude: { enabled: true, dir: claudeDir } } })
    assert.equal(l3.allTime('claude').calls, 1)
    assert.equal(totalTokens(l3.allTime('claude')), 110)
    l3.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-4, P1-7, P2-14, P2-15: live rejected settlement ignored, mid-flight verify/filter/toggle races guarded', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fix4-index-'))
  const claudeDir = join(home, 'claude')
  const codexDir = join(home, 'codex')
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(codexDir, { recursive: true })
  writeDshZstd(home, 'dsh1', [
    { type: 'assistant/message', seq: 1, time: NOW, data: { turn: 1, step: 0, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 }, message: { source: { provider: 'p', model: 'm' } } } },
  ])
  writeFileSync(join(claudeDir, 'c.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: new Date(NOW).toISOString(),
    message: { id: 'cm1', model: 'claude', usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0 } },
  }) + '\n')
  writeFileSync(join(codexDir, 'x.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'cx1', timestamp: new Date(NOW).toISOString() } }),
    JSON.stringify({ type: 'event_msg', timestamp: new Date(NOW).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 } } } }),
  ].join('\n') + '\n')

  const handlers = new Map()
  const panels = new Map()
  const refreshes = []
  let disposeCb = () => {}
  const ctx = {
    on: (name, fn) => handlers.set(name, fn),
    effect: (fn) => { disposeCb = fn() },
    inject: (_deps, fn) => fn({
      dshGo: {
        panel: (id, def) => panels.set(id, def),
        strip: () => {},
        turnNote: () => {},
        refresh: (id) => refreshes.push(id),
      },
    }),
  }
  try {
    apply(ctx, {
      home,
      now: () => NOW,
      externalSources: {
        claude: { enabled: true, dir: claudeDir },
        codex: { enabled: true, dir: codexDir },
      },
    })
    const usage = panels.get('usage')
    const onEvent = handlers.get('session/event')
    let latestData
    const off = usage.data({ sessionId: 'live1' }, (d) => { latestData = d }, { locale: 'zh-CN' })

    // P1-4: valid live settlement followed by corrupt negative settlement must NOT void slot
    onEvent({ id: 'live1' }, { type: 'assistant/message', seq: 1, time: NOW, data: { turn: 1, step: 0, usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 0 }, message: { source: { provider: 'p', model: 'm' } } } })
    assert.equal(latestData.session.total, '250')
    onEvent({ id: 'live1' }, { type: 'assistant/message', seq: 2, time: NOW, data: { turn: 1, step: 0, usage: { inputTokens: -10 }, message: { source: { provider: 'p', model: 'm' } } } })
    assert.equal(latestData.session.total, '250', 'rejected counter must not void valid live slot')
    onEvent({ id: 'live1' }, { type: 'assistant/message', seq: 3, time: NOW, data: { turn: 2, step: 0, usage: { inputTokens: -10, outputTokens: 99 }, message: { source: { provider: 'p', model: 'm' } } } })
    assert.equal(latestData.session.total, '250', 'rejected counter must not add partial output')

    // Wait for initial scan
    await usage.actions.refresh({ sessionId: 'live1' }, { locale: 'zh-CN' }).result()

    // P2-15: filter scope A to claude, disable claude from scope B -> scope A filter cleared & refresh broadcast
    usage.actions.filter({ sessionId: 'chatA' }, { value: 'claude', locale: 'zh-CN' })
    refreshes.length = 0
    usage.actions['toggle-claude']({ sessionId: 'chatB' }, { locale: 'zh-CN' })
    assert.ok(refreshes.includes('usage'), 'toggle broadcasts view refresh to other scopes')
    // Re-enable claude from chatB: chatA must stay on 'all', not snap back to 'claude'
    usage.actions['toggle-claude']({ sessionId: 'chatB' }, { locale: 'zh-CN' })
    await usage.actions.refresh({ sessionId: 'chatB' }, { locale: 'zh-CN' }).result()
    let chatAData
    const offA = usage.data({ sessionId: 'chatA' }, (d) => { chatAData = d }, { locale: 'zh-CN' })
    assert.equal(chatAData.selectedSource, 'all')
    offA()

    // P1-7: mid-flight disable during verify returns [] and does not report bogus diff
    usage.actions.filter({ sessionId: 'chatA' }, { value: 'claude', locale: 'zh-CN' })
    const verifyPending = usage.actions.verify({ sessionId: 'chatA' }, { locale: 'zh-CN' })
    const verifyPromise = verifyPending.result()
    usage.actions['toggle-claude']({ sessionId: 'chatA' }, { locale: 'zh-CN' })
    const verifyEffects = await verifyPromise
    assert.deepEqual(verifyEffects, [])

    // P2-14: switching filter mid-verify does not patch old source's verify line onto new filter
    usage.actions.filter({ sessionId: 'chatA' }, { value: 'codex', locale: 'zh-CN' })
    const v2 = usage.actions.verify({ sessionId: 'chatA' }, { locale: 'zh-CN' }).result()
    usage.actions.filter({ sessionId: 'chatA' }, { value: 'dsh', locale: 'zh-CN' })
    const v2Effects = await v2
    assert.equal(v2Effects.some((e) => e.type === 'patch'), false)

    off()
    disposeCb()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-5: render.py bold font list covers WenQuanYi/DroidSansFallback and guards CJK bold fallback', () => {
  const src = readFileSync(join(PKG_DIR, 'scripts', 'render.py'), 'utf8')
  assert.match(src, /FONT_BOLD[\s\S]*wqy-zenhei\.ttc/)
  assert.match(src, /FONT_BOLD[\s\S]*wqy-microhei\.ttc/)
  assert.match(src, /FONT_BOLD[\s\S]*DroidSansFallback\.ttf/)
  assert.match(src, /if CJK_OK and not supports_cjk\(BOLD_PATH\):\s*\n\s*BOLD_PATH = REGULAR_PATH/)
})

test('P1-6 & P2-16: blankExternal renders dashes in cardData/summaryText/caption and locale switch keeps hit clean', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fix4-blank-ext-'))
  const emptyCodex = join(home, 'codex-empty')
  const brokenAgy = join(home, 'agy-broken')
  mkdirSync(emptyCodex, { recursive: true })
  mkdirSync(brokenAgy, { recursive: true })
  writeFileSync(join(brokenAgy, 'bad.db'), 'not sqlite')
  writeDshZstd(home, 'partial1', [
    { type: 'assistant/message', seq: 1, time: NOW, data: { turn: 1, step: 0, usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 10 }, message: { source: { provider: 'p', model: 'm' } } } },
    { type: 'assistant/message', seq: 2, time: NOW, data: { turn: 1, step: 1, usage: { inputTokens: 200, outputTokens: 20 }, message: { source: { provider: 'p', model: 'm' } } } },
  ])
  try {
    const ledger = new UsageLedger({
      home,
      now: () => NOW,
      externalSources: {
        codex: { enabled: true, dir: emptyCodex },
        antigravity: { enabled: true, dir: brokenAgy },
      },
    })
    await ledger.refresh()

    for (const src of ['codex', 'antigravity']) {
      const cd = cardData({ ledger, scope: {}, locale: 'zh-CN', now: NOW, source: src })
      assert.equal(cd.rows[0].value, '—')
      assert.equal(cd.rows[0].extra, '')
      assert.deepEqual(cd.models, [])
      const text = summaryText(ledger, {}, 'zh-CN', src)
      assert.ok(!text.includes('0 tokens'), `${src}: ${text}`)
      assert.ok(text.includes('—'), `${src}: ${text}`)
    }

    if (canRender()) {
      const errImg = await renderUsageImage({ ledger, scope: {}, locale: 'zh-CN', now: NOW, outDir: home, source: 'antigravity' })
      assert.match(errImg.caption, /— tokens/)
      // P2-16: partial coverage image generated in zh-CN renders cleanly in en-US
      const partImg = await renderUsageImage({ ledger, scope: {}, locale: 'zh-CN', now: NOW, outDir: home, source: 'dsh' })
      const enPanel = imagePanelData(partImg, 'en-US')
      assert.ok(enPanel.imageCaption.includes('1/2 reported'), enPanel.imageCaption)
      assert.ok(!/已报|命中/.test(enPanel.imageCaption), enPanel.imageCaption)
    }
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-8, P1-9, P1-10: DSH verify with live re-settlement/void, retry+void independent preservation, and retry-started clearing lastSlot', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fix4-dsh-live-'))
  try {
    // P1-8: live re-settlement and void replacement have 0 unexplained verify diff
    writeDshZstd(home, 'v1', [
      { type: 'assistant/message', seq: 10, time: NOW, data: { turn: 1, step: 0, usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 0 }, message: { source: { provider: 'p', model: 'm' } } } },
    ])
    const l1 = new UsageLedger({ home, now: () => NOW })
    await l1.refresh()
    l1.noteLive('v1', 11, NOW, { input: 1200, cached: 0, cacheWrite: 0, output: 300, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, true)
    let cmp = l1.compareRecount(await l1.recount('dsh'), 'dsh')
    assert.equal(cmp.unexplainedTokens, 0)
    assert.equal(cmp.unexplainedCalls, 0)

    l1.noteLive('v1', 12, NOW, { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, false)
    cmp = l1.compareRecount(await l1.recount('dsh'), 'dsh')
    assert.equal(cmp.unexplainedTokens, 0)
    assert.equal(cmp.unexplainedCalls, 0)
    l1.dispose()

    // P1-9 Path A: retry -> nonzero -> zero keeps pre-retry call (1000) intact
    const homeA = mkdtempSync(join(tmpdir(), 'fix4-retry-a-'))
    try {
      writeDshZstd(homeA, 'ra', [
        { type: 'assistant/attempt', seq: 10, time: NOW, data: { turn: 1, step: 0, stream: [{ chunk: { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 } } }], message: { source: { provider: 'p', model: 'm' } } } },
      ])
      const la = new UsageLedger({ home: homeA, now: () => NOW })
      await la.refresh()
      la.noteRetryStarted('ra', 1, 0, 11)
      la.noteLive('ra', 12, NOW, { input: 900, cached: 0, cacheWrite: 0, output: 150, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, true)
      assert.equal(totalTokens(la.allTime('dsh')), 2250)
      la.noteLive('ra', 13, NOW, { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, false)
      assert.equal(totalTokens(la.allTime('dsh')), 1200)
      assert.equal(la.allTime('dsh').calls, 1)
      la.dispose()
    } finally {
      rmSync(homeA, { recursive: true, force: true })
    }

    // P1-9 Path B: retry -> zero -> nonzero (across restart too) keeps both calls
    const homeB = mkdtempSync(join(tmpdir(), 'fix4-retry-b-'))
    try {
      writeDshZstd(homeB, 'rb', [
        { type: 'assistant/attempt', seq: 10, time: NOW, data: { turn: 1, step: 0, stream: [{ chunk: { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 } } }], message: { source: { provider: 'p', model: 'm' } } } },
      ])
      const lb1 = new UsageLedger({ home: homeB, now: () => NOW })
      await lb1.refresh()
      lb1.noteRetryStarted('rb', 1, 0, 11)
      lb1.noteLive('rb', 12, NOW, { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, false)
      lb1.dispose()

      const lb2 = new UsageLedger({ home: homeB, now: () => NOW })
      lb2.noteLive('rb', 13, NOW, { input: 500, cached: 0, cacheWrite: 0, output: 100, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, true)
      assert.equal(totalTokens(lb2.allTime('dsh')), 1800)
      assert.equal(lb2.allTime('dsh').calls, 2)
      lb2.dispose()
    } finally {
      rmSync(homeB, { recursive: true, force: true })
    }

    // P1-10: parseDshSessionLog clears rec.lastSlot when log ends on llm/retry-started
    const homeC = mkdtempSync(join(tmpdir(), 'fix4-retry-log-'))
    try {
      const f = writeDshZstd(homeC, 'rc', [
        { type: 'assistant/attempt', seq: 10, time: NOW, data: { turn: 1, step: 0, stream: [{ chunk: { type: 'usage', usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 0 } } }], message: { source: { provider: 'p', model: 'm' } } } },
        { type: 'llm/retry-started', seq: 11, time: NOW, data: { turn: 1, step: 0 } },
      ])
      const parsed = await parseDshSessionLog(f, { home: homeC, maxLogBytes: 1 << 20, maxLineBytes: 1 << 20, maxDecodedBytes: 1 << 20, maxLines: 1000, now: () => NOW })
      assert.equal(parsed.lastSlot, null)
      const lc = new UsageLedger({ home: homeC, now: () => NOW })
      await lc.refresh()
      lc.noteLive('rc', 12, NOW, { input: 1200, cached: 0, cacheWrite: 0, output: 300, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, true)
      assert.equal(totalTokens(lc.allTime('dsh')), 2500)
      assert.equal(lc.allTime('dsh').calls, 2)
      lc.dispose()
    } finally {
      rmSync(homeC, { recursive: true, force: true })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-11: Codex first-cumulative backfill, zero-delta echo optional preservation, and fork without total_tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fix4-codex-'))
  try {
    // 7a + 7b
    const f1 = join(dir, 'gaps.jsonl')
    writeFileSync(f1, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'c1', timestamp: new Date(NOW).toISOString() } }),
      // Event 1: total_token_usage omits cached/cache_write/reasoning/total, last supplies them
      JSON.stringify({
        type: 'event_msg', timestamp: new Date(NOW).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 100, output_tokens: 100 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 50, output_tokens: 100, reasoning_output_tokens: 80, total_tokens: 250 },
          },
        },
      }),
      // Event 2: zero-delta status echo omitting optional fields must not poison hasCacheField
      JSON.stringify({
        type: 'event_msg', timestamp: new Date(NOW + 1000).toISOString(),
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, output_tokens: 100 } } },
      }),
      // Event 3: cumulative with all optional fields, no last_token_usage
      JSON.stringify({
        type: 'event_msg', timestamp: new Date(NOW + 2000).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 200, cached_input_tokens: 150, cache_write_input_tokens: 60, output_tokens: 200, reasoning_output_tokens: 90, total_tokens: 460 },
          },
        },
      }),
    ].join('\n') + '\n')
    const r1 = await parseCodexLog(f1, { rootDir: dir, fallbackTime: NOW })
    assert.equal(r1.events.length, 2)
    assert.equal(r1.record.totals.cached, 150)
    assert.equal(r1.record.totals.cacheWrite, 60)
    assert.equal(r1.record.totals.reasoning, 90)
    assert.equal(r1.events[1].cacheCounters, true)

    // 7c: forked session omitting total_tokens still strips inherited parent prefix
    const f2 = join(dir, 'fork.jsonl')
    writeFileSync(f2, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'child', forked_from_id: 'parent', timestamp: new Date(NOW).toISOString() } }),
      JSON.stringify({
        type: 'event_msg', timestamp: new Date(NOW).toISOString(),
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 1000 },
            last_token_usage: { input_tokens: 200, cached_input_tokens: 100, output_tokens: 50 },
          },
        },
      }),
    ].join('\n') + '\n')
    const r2 = await parseCodexLog(f2, { rootDir: dir, fallbackTime: NOW })
    assert.equal(r2.events.length, 1)
    assert.equal(totalTokens(r2.record.totals), 250)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-12: DSH warm-cache timezone change unbooks rec.lastSlot from original day without negative buckets', () => {
  const home = mkdtempSync(join(tmpdir(), 'fix4-tz-'))
  try {
    const cacheDir = join(home, 'cache', 'dsh-go-token-usage')
    mkdirSync(cacheDir, { recursive: true })
    // 2026-12-25T15:30:00Z is 2026-12-25 in UTC+8 (offset +480) and 2026-12-26 in UTC+9 (+540)
    // and 2026-12-25 in UTC+0. Use an offset whose calendar day differs from local TZ.
    const t = Date.UTC(2026, 11, 25, 23, 30, 0)
    const localOffset = -new Date(t).getTimezoneOffset()
    const altOffset = localOffset >= 0 ? -720 : 720
    const origDate = new Date(t + altOffset * 60_000)
    const origDay = `${origDate.getUTCFullYear()}-${String(origDate.getUTCMonth() + 1).padStart(2, '0')}-${String(origDate.getUTCDate()).padStart(2, '0')}`
    const totals = { input: 200, cached: 800, cacheWrite: 0, output: 100, reasoning: 0, calls: 1 }
    const cache = {
      v: 11,
      files: {
        [join(home, 'sessions', 'p', 'session-tz1', 'session.v4.jsonl')]: {
          id: 'tz1',
          origin: '',
          createdAt: t,
          days: { [origDay]: totals },
          models: {},
          turns: { 1: totals },
          cacheDays: { [origDay]: 1 },
          cacheTurns: { 1: 1 },
          cachePrompt: { [origDay]: 1000 },
          cachePromptTurns: { 1: 1000 },
          version: 4,
          lastSeq: 10,
          lastTime: t,
          lastSlot: { turn: 1, step: 0, seq: 10, time: t, totals, model: 'm', provider: 'p', cacheCounters: true, counted: true },
          tzOffset: altOffset,
          missing: true,
        },
      },
      pending: {},
      slots: {},
      closedSlots: {},
      retryMarks: {},
    }
    writeFileSync(join(cacheDir, 'index.json'), JSON.stringify(cache))
    const ledger = new UsageLedger({ home, now: () => t + 1000 })
    ledger.noteLive('tz1', 11, t + 1000, { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, false)
    for (const bucket of ledger.days.values()) {
      for (const v of Object.values(bucket)) assert.ok(v >= 0, `negative bucket: ${JSON.stringify(bucket)}`)
    }
    assert.equal(totalTokens(ledger.allTime('dsh')), 0)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-13, P2-17, P2-20: oversized external file stays non-missing, reports empty+oversized instead of zero, and surfaces cache warnings', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fix4-ext-oversize-'))
  const codexDir = join(home, 'codex')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(codexDir, { recursive: true })
  const file = join(codexDir, 'big.jsonl')
  try {
    // First valid scan
    writeFileSync(file, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'c-big', timestamp: new Date(NOW).toISOString() } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(NOW).toISOString(), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10, total_tokens: 110 } } } }),
    ].join('\n') + '\n')
    const l1 = new UsageLedger({ home, now: () => NOW, maxLogBytes: 512, externalSources: { codex: { enabled: true, dir: codexDir } } })
    await l1.refresh()
    assert.equal(l1.allTime('codex').calls, 1)

    // File grows past maxLogBytes: must NOT be marked missing
    writeFileSync(file, 'x'.repeat(1024))
    await l1.refresh()
    assert.equal(l1.sourceState('codex').lostFiles, 0)
    assert.equal(l1.sourceState('codex').oversizedLogs, 1)
    assert.ok(historyNote(l1, 'zh-CN', 'codex').includes('过大'))
    assert.ok(historyNote(l1, 'zh-CN', 'all').includes('过大'))
    l1.dispose()

    // Fresh ledger with only an oversized file -> status 'empty', NOT 'zero'
    const home2 = mkdtempSync(join(tmpdir(), 'fix4-ext-only-big-'))
    try {
      const l2 = new UsageLedger({ home: home2, now: () => NOW, maxLogBytes: 512, externalSources: { codex: { enabled: true, dir: codexDir } } })
      await l2.refresh()
      assert.equal(l2.clientStates().codex.status, 'empty')
      assert.ok(historyNote(l2, 'zh-CN', 'codex').includes('过大'))
      // Single-external historyNote surfaces cache warnings
      l2.cacheLocked = true
      assert.ok(historyNote(l2, 'zh-CN', 'codex').includes('占用'))
      l2.dispose()
    } finally {
      rmSync(home2, { recursive: true, force: true })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P2-18, P2-19, P2-21, P2-22, P2-23, P2-24, P2-25: peak case-insensitivity, WAL guards, live-only void, partial dir, partial lines, dayKey, install extra check', async () => {
  // P2-18: case-insensitive EN-US & extreme ms guard
  assert.match(stripSuffix(NOW, 'EN-US'), /off-peak|peak/)
  assert.ok(peakPanelData(NOW, 'EN-US').rate.includes('price'))
  assert.ok(!peakPanelData(1e21, 'zh-CN').day.includes('undefined'))
  assert.equal(peakPanelView({ locale: 'EN-US' }).children[0].children[0].label, 'Pricing now')

  // P2-23: isDayKey rejects impossible calendar days
  assert.equal(isDayKey('2026-02-31'), false)
  assert.equal(isDayKey('2026-02-28'), true)
  assert.equal(isDayKey('2024-02-29'), true)

  // P2-19: Antigravity rejects symlinked -wal and oversized db+wal
  if (await hasBuiltinSqlite()) {
    const { DatabaseSync } = await import('node:sqlite')
    const agyDir = mkdtempSync(join(tmpdir(), 'fix4-wal-guard-'))
    try {
      const dbFile = join(agyDir, 'ok.db')
      makeAntigravityDb(DatabaseSync, dbFile, { cascadeId: 'w1', responses: [{ rid: 'r1', input: 10, output: 5 }] })
      symlinkSync('/etc/hosts', `${dbFile}-wal`)
      await assert.rejects(() => parseAntigravityDb(dbFile, { rootDir: agyDir, maxDbBytes: 10 * 1024 * 1024 }), /unsafe sqlite -wal/)
      rmSync(`${dbFile}-wal`)
      writeFileSync(`${dbFile}-wal`, Buffer.alloc(4096))
      await assert.rejects(() => parseAntigravityDb(dbFile, { rootDir: agyDir, maxDbBytes: 10000 }), /db\+wal too large|db too large/)
    } finally {
      rmSync(agyDir, { recursive: true, force: true })
    }
  }

  // P2-21: live-only session replaced by void matches full rebuild
  const home = mkdtempSync(join(tmpdir(), 'fix4-misc-'))
  try {
    const l = new UsageLedger({ home, now: () => NOW })
    l.noteLive('live-only', 1, NOW, { input: 100, cached: 0, cacheWrite: 0, output: 10, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, true)
    l.noteLive('live-only', 2, NOW, { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 }, 'm', 1, 'p', 0, false)
    assert.equal(l.session('live-only'), undefined)
    l.dispose()

    // P2-22: DSH session dir with valid v1 + broken v2 symlink keeps v1 read and non-missing
    const v1 = writeDshZstd(home, 'sib1', [
      { type: 'assistant/message', seq: 1, time: NOW, data: { turn: 1, step: 0, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 }, message: { source: { provider: 'p', model: 'm' } } } },
    ], 1)
    symlinkSync('/does/not/exist', join(dirname(v1), 'session.v2.jsonl.zstd'))
    const lsib = new UsageLedger({ home, now: () => NOW })
    await lsib.refresh()
    assert.equal(totalTokens(lsib.allTime('dsh')), 120)
    assert.equal(lsib.sourceState('dsh').lostFiles, 0)
    assert.equal(lsib.sourceState('dsh').unavailableDirs, 1)
    lsib.dispose()

    // P2-23: oversized line sets rec.partial = true in Codex and DSH
    const cdir = join(home, 'codex-over')
    mkdirSync(cdir, { recursive: true })
    const cfile = join(cdir, 'over.jsonl')
    writeFileSync(cfile, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'ov1', timestamp: new Date(NOW).toISOString() } }),
      '{"huge":"' + 'a'.repeat(500) + '"}',
      '{truncated-line-no-brace',
    ].join('\n') + '\n')
    const parsedC = await parseCodexLog(cfile, { rootDir: cdir, maxLineBytes: 200, fallbackTime: NOW })
    assert.equal(parsedC.record.partial, true)

    // P2-24: corrupt disk cache entries are stripped on next save
    const cacheFile = join(home, 'cache', 'dsh-go-token-usage', 'index.json')
    const cur = JSON.parse(readFileSync(cacheFile, 'utf8'))
    cur.files['/corrupt/entry'] = { days: 'not-an-object' }
    writeFileSync(cacheFile, JSON.stringify(cur))
    const lclean = new UsageLedger({ home, now: () => NOW })
    await lclean.refresh()
    lclean.dispose()
    const after = JSON.parse(readFileSync(cacheFile, 'utf8'))
    assert.equal('/corrupt/entry' in after.files, false)

    // P2-25: bin/install.mjs bridgeHealth does not falsely flag lib as extra
    const fakeBridge = join(home, 'dsh-go', 'plugins', 'dsh-go-bridge')
    mkdirSync(join(fakeBridge, 'lib', 'native'), { recursive: true })
    mkdirSync(join(fakeBridge, 'lib', 'companion'), { recursive: true })
    writeFileSync(join(fakeBridge, 'package.json'), JSON.stringify({ name: 'dsh-go-bridge', version: '0.4.0' }))
    writeFileSync(join(fakeBridge, 'lib', 'index.js'), '')
    const dryOut = execFileSync(process.execPath, [join(PKG_DIR, 'bin', 'install.mjs'), 'bridge', '--force', '--dry-run'], {
      env: { ...process.env, DSH_HOME: home },
      encoding: 'utf8',
    })
    assert.ok(!dryOut.includes('不管理的文件，会一起被备份：lib'), dryOut)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
