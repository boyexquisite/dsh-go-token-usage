// Unit tests for the Codex CLI source adapter (all synthetic, sanitized fixtures).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverCodexFiles, parseCodexLog, resolveCodexDir } from '../lib/sources/codex.js'
import { cacheHitRate, dayKey, totalTokens } from '../lib/tally.js'

const DAY1 = new Date(2026, 11, 19, 23, 55, 0).getTime()
const DAY2 = new Date(2026, 11, 20, 0, 5, 0).getTime()
const iso = (ms) => new Date(ms).toISOString()

const metaLine = (id, extra = {}) =>
  JSON.stringify({ timestamp: iso(DAY1), ordinal: 0, type: 'session_meta', payload: { id, model_provider: 'openai', ...extra } })

const ctxLine = (model, ts = DAY1, ordinal = 1) =>
  JSON.stringify({ timestamp: iso(ts), ordinal, type: 'turn_context', payload: { model } })

const tcLine = (total, last, ts = DAY1, ordinal = 2) =>
  JSON.stringify({
    timestamp: iso(ts),
    ordinal,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: total,
        last_token_usage: last,
        last_usage_includes_reasoning: true,
      },
    },
  })

test('codex: monotonic deltas, no cache/reasoning double-counting, and hit rate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-src-'))
  try {
    const dir = join(root, '2026', '12', '19')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'rollout-001.jsonl')
    // Turn 1: input=1000 (cached=800 -> uncached=200), output=100 (reasoning=40), total=1100
    // Turn 2: delta input=500 (cached=400 -> uncached=100), output=50 (reasoning=20), total=550
    const u1 = { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 }
    const u2 = { input_tokens: 500, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 20, total_tokens: 550 }
    const tot2 = { input_tokens: 1500, cached_input_tokens: 1200, cache_write_input_tokens: 0, output_tokens: 150, reasoning_output_tokens: 60, total_tokens: 1650 }
    writeFileSync(file, [
      metaLine('sess-codex-1'),
      ctxLine('gpt-6.3-astra', DAY1, 1),
      tcLine(u1, u1, DAY1, 2),
      // Duplicate cumulative event + compaction context-only event: must both be skipped!
      tcLine(u1, u1, DAY1 + 1000, 3),
      tcLine(u1, { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 28108 }, DAY1 + 2000, 4),
      tcLine(tot2, u2, DAY1 + 3000, 5),
    ].join('\n') + '\n')

    const { record, events } = await parseCodexLog(file, { rootDir: root })
    assert.equal(events.length, 2, 'duplicates and compaction echoes must be ignored')
    assert.equal(record.id, 'sess-codex-1')
    assert.equal(record.totals.input, 300, 'uncached input = (1000-800) + (500-400)')
    assert.equal(record.totals.cached, 1200)
    assert.equal(record.totals.cacheWrite, 0)
    assert.equal(record.totals.output, 150, 'reasoning must not be added on top of output')
    assert.equal(record.totals.reasoning, 60)
    assert.equal(record.totals.calls, 2)
    assert.equal(totalTokens(record.totals), 1650, 'must match cumulative total_tokens exactly')
    assert.equal(Math.round(cacheHitRate(record.totals) * 100), 80)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex: cache_write_input_tokens handles both additive and included forms without double-counting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-cw-'))
  try {
    const file = join(root, 'rollout-cw.jsonl')
    // Event 1: cache_write=200 is separate from input_tokens=1000 -> total=1000+200+50=1250
    const t1 = { input_tokens: 1000, cached_input_tokens: 500, cache_write_input_tokens: 200, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 1250 }
    // Event 2: delta input=600, cached=300, cache_write=100 included inside input_tokens -> delta total=600+40=640
    const t2 = { input_tokens: 1600, cached_input_tokens: 800, cache_write_input_tokens: 300, output_tokens: 90, reasoning_output_tokens: 20, total_tokens: 1890 }
    const l2 = { input_tokens: 600, cached_input_tokens: 300, cache_write_input_tokens: 100, output_tokens: 40, reasoning_output_tokens: 10, total_tokens: 640 }
    writeFileSync(file, [
      metaLine('sess-cw'),
      ctxLine('gpt-6.3-astra', DAY1, 1),
      tcLine(t1, t1, DAY1, 2),
      tcLine(t2, l2, DAY1 + 1000, 3),
    ].join('\n') + '\n')
    const { events, record } = await parseCodexLog(file, { rootDir: root })
    assert.equal(events.length, 2)
    assert.equal(events[0].input, 500)
    assert.equal(events[0].cacheRead, 500)
    assert.equal(events[0].cacheWrite, 200)
    assert.equal(events[0].total, 1250)
    assert.equal(events[1].input, 200)
    assert.equal(events[1].cacheRead, 300)
    assert.equal(events[1].cacheWrite, 100)
    assert.equal(events[1].total, 640)
    assert.equal(totalTokens(record.totals), 1890)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex: cumulative rollback, cross-day split, and model switching', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-rb-'))
  try {
    const file = join(root, 'rollout-rb.jsonl')
    const t1 = { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 30, total_tokens: 1100 }
    // Rollback (session restarted on day 2): total resets below t1
    const t2 = { input_tokens: 300, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10, total_tokens: 340 }
    // Next call after rollback
    const t3 = { input_tokens: 500, cached_input_tokens: 250, cache_write_input_tokens: 0, output_tokens: 80, reasoning_output_tokens: 20, total_tokens: 580 }
    const l3 = { input_tokens: 200, cached_input_tokens: 150, cache_write_input_tokens: 0, output_tokens: 40, reasoning_output_tokens: 10, total_tokens: 240 }
    writeFileSync(file, [
      metaLine('sess-rb'),
      ctxLine('model-a', DAY1, 1),
      tcLine(t1, t1, DAY1, 2),
      ctxLine('model-b', DAY2, 3),
      tcLine(t2, t2, DAY2, 4),
      tcLine(t3, l3, DAY2 + 60_000, 5),
    ].join('\n') + '\n')

    const { record } = await parseCodexLog(file, { rootDir: root })
    const d1 = dayKey(DAY1)
    const d2 = dayKey(DAY2)
    assert.equal(totalTokens(record.days[d1]), 1100)
    assert.equal(totalTokens(record.days[d2]), 580)
    assert.equal(totalTokens(record.totals), 1680)
    assert.equal(record.models[d1]['codex:openai\u0000model-a'], 1100)
    assert.equal(record.models[d2]['codex:openai\u0000model-b'], 580)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex: forked/subagent sessions skip inherited prefix and keep child session id', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-fork-'))
  try {
    const file = join(root, 'rollout-fork.jsonl')
    const parentU = { input_tokens: 9000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 100, total_tokens: 9500 }
    const childOwn = { input_tokens: 400, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 450 }
    const childTot = { input_tokens: 9400, cached_input_tokens: 8200, cache_write_input_tokens: 0, output_tokens: 550, reasoning_output_tokens: 110, total_tokens: 9950 }
    const childTot2 = { input_tokens: 9700, cached_input_tokens: 8400, cache_write_input_tokens: 0, output_tokens: 600, reasoning_output_tokens: 120, total_tokens: 10300 }
    const childOwn2 = { input_tokens: 300, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 350 }

    writeFileSync(file, [
      metaLine('child-id', { forked_from_id: 'parent-id', subagent_history_start_ordinal: 50 }),
      // Embedded parent session_meta copied by Codex CLI
      metaLine('parent-id'),
      // Parent token_count before subagent_history_start_ordinal: must be skipped
      tcLine(parentU, parentU, DAY1, 20),
      ctxLine('gpt-6.3-astra', DAY1, 51),
      // First child event carries parent cumulative total -> must count only childOwn
      tcLine(childTot, childOwn, DAY1 + 1000, 52),
      tcLine(childTot2, childOwn2, DAY1 + 2000, 53),
    ].join('\n') + '\n')

    const { record } = await parseCodexLog(file, { rootDir: root })
    assert.equal(record.id, 'child-id', 'embedded parent meta must not overwrite child session id')
    assert.equal(totalTokens(record.totals), 800, 'only child own calls (450 + 350) are counted')
    assert.equal(record.totals.calls, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('codex: damaged lines, corrupt files, missing dir, and env resolution', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-err-'))
  try {
    // 1. Mixed valid + damaged lines
    const partial = join(root, 'partial.jsonl')
    const valid = { input_tokens: 200, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 220 }
    const badCounter = { input_tokens: -5, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 5 }
    writeFileSync(partial, [
      metaLine('sess-partial'),
      ctxLine('gpt-6.3-astra', DAY1, 1),
      '{broken json "token_count"',
      tcLine(badCounter, badCounter, DAY1, 2),
      tcLine(valid, valid, DAY1 + 1000, 3),
    ].join('\n') + '\n')
    const parsed = await parseCodexLog(partial, { rootDir: root })
    assert.equal(parsed.record.partial, true)
    assert.equal(totalTokens(parsed.record.totals), 220)

    // 2. Completely corrupt file throws
    const garbage = join(root, 'garbage.jsonl')
    writeFileSync(garbage, 'not json at all\nstill broken\n')
    await assert.rejects(() => parseCodexLog(garbage, { rootDir: root }), /corrupt/)

    // 3. Symlink escaping root is refused
    const outside = mkdtempSync(join(tmpdir(), 'codex-out-'))
    const secret = join(outside, 'secret.jsonl')
    writeFileSync(secret, metaLine('escaped') + '\n')
    const link = join(root, 'escape.jsonl')
    symlinkSync(secret, link)
    await assert.rejects(() => parseCodexLog(link, { rootDir: root }), /escapes/)
    rmSync(outside, { recursive: true, force: true })

    // 4. Missing directory
    const missing = await discoverCodexFiles(join(root, 'does-not-exist'))
    assert.equal(missing.rootMissing, true)
    assert.deepEqual(missing.files, [])

    // 5. Env var resolution (CODEX_HOME & DSH_TOKEN_USAGE_CODEX_DIR)
    assert.equal(
      resolveCodexDir({ env: { CODEX_HOME: '/tmp/custom-codex' } }),
      '/tmp/custom-codex/sessions',
    )
    assert.equal(
      resolveCodexDir({ env: { CODEX_HOME: '/tmp/custom-codex', DSH_TOKEN_USAGE_CODEX_DIR: '/tmp/direct-dir' } }),
      '/tmp/direct-dir',
    )
    assert.equal(
      resolveCodexDir({ dir: '/tmp/explicit', env: { DSH_TOKEN_USAGE_CODEX_DIR: '/tmp/direct-dir' } }),
      '/tmp/explicit',
    )
    // Pseudo-fs paths are ignored
    assert.notEqual(resolveCodexDir({ dir: '/proc/self', env: { CODEX_HOME: '/tmp/fallback-codex' } }), '/proc/self')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex missing cumulative read fields never cause a rollback, false miss or inherited hit', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-gaps-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const file = join(root, 'usage.jsonl')
  const block = (n, reads) => ({input_tokens:100*n, output_tokens:10*n, total_tokens:110*n, cached_input_tokens:reads, cache_write_input_tokens:0})
  writeFileSync(file, [
    tcLine(block(1, 80), block(1, 80), DAY1, 1),
    tcLine(block(2), block(1, 30), DAY1, 2),
    tcLine(block(3, 150), block(1, 40), DAY1, 3),
    tcLine(block(4), undefined, DAY1, 4),
    tcLine(block(5, 240), undefined, DAY1, 5),
  ].join('\n'))
  const {record, events} = await parseCodexLog(file, {rootDir:root})
  assert.equal(totalTokens(record.totals), 550)
  assert.equal(record.totals.cached, 150)
  assert.deepEqual(events.map(e=>e.cacheCounters), [true,true,true,false,false])
  assert.equal(record.cachePrompt[dayKey(DAY1)], 300)
})

test('Codex reconciles standalone usage with the next cumulative event', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-standalone-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const file = join(root, 'usage.jsonl')
  const block = n => ({input_tokens:100*n, output_tokens:10*n, cached_input_tokens:60*n, total_tokens:110*n})
  writeFileSync(file, [
    tcLine(block(1), block(1), DAY1, 1),
    tcLine(null, block(1), DAY1 + 1, 2),
    tcLine(null, block(1), DAY1 + 1, 3),
    tcLine(block(3), block(1), DAY1 + 2, 4),
  ].join('\n'))
  const { record } = await parseCodexLog(file, {rootDir:root})
  assert.equal(totalTokens(record.totals), 330)
  assert.equal(record.totals.calls, 3)
  assert.equal(record.totals.cached, 180)
})

test('Codex rollback uses matching last counters as the new cumulative baseline', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-reset-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'usage.jsonl')
  const bare = { input_tokens: 100, output_tokens: 100 }
  const last = { ...bare, cached_input_tokens: 80, cache_write_input_tokens: 50, reasoning_output_tokens: 80, total_tokens: 250 }
  const next = { input_tokens: 200, output_tokens: 200, cached_input_tokens: 150, cache_write_input_tokens: 60, reasoning_output_tokens: 90, total_tokens: 460 }
  writeFileSync(file, [
    tcLine({ input_tokens: 400, output_tokens: 400 }),
    tcLine(bare, last, DAY1, 3),
    tcLine(next, undefined, DAY1, 4),
  ].join('\n'))
  const { record, events } = await parseCodexLog(file, { rootDir: root })
  assert.equal(record.totals.cached, 150)
  assert.equal(record.totals.cacheWrite, 60)
  assert.equal(record.totals.reasoning, 90)
  assert.equal(totalTokens(record.totals), 1260)
  assert.deepEqual(events.map(e => e.cacheCounters), [false, true, true])
})

test('Codex status echo can establish an explicit zero counter without adding a call', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'codex-echo-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'usage.jsonl')
  const bare = { input_tokens: 100, output_tokens: 50 }
  writeFileSync(file, [
    tcLine(bare), tcLine({ ...bare, cached_input_tokens: 0 }, undefined, DAY1, 3),
    tcLine({ input_tokens: 200, output_tokens: 100, cached_input_tokens: 60 }, undefined, DAY1, 4),
  ].join('\n'))
  const { record, events } = await parseCodexLog(file, { rootDir: root })
  assert.equal(record.totals.cached, 60)
  assert.deepEqual(events.map(e => e.cacheCounters), [false, true])
})

test('Codex standalone calls in the same millisecond differ by cache write and total', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-standalone-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 's.jsonl')
  const first = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, cache_write_input_tokens: 20, total_tokens: 140 }
  const second = { ...first, cache_write_input_tokens: 50, total_tokens: 170 }
  writeFileSync(file, [
    tcLine(null, first, DAY1, 1),
    tcLine(null, second, DAY1, 2),
    tcLine(null, second, DAY1, 3),
  ].join('\n'))
  const { record } = await parseCodexLog(file, { rootDir: root })
  assert.equal(record.totals.calls, 2)
  assert.equal(totalTokens(record.totals), 310)
  assert.equal(record.totals.cached, 80)
  assert.equal(record.totals.cacheWrite, 70)
})

test('a billed cumulative event separates identical standalone calls at one timestamp', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-separated-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 's.jsonl')
  const block = n => ({ input_tokens: 100 * n, output_tokens: 0, total_tokens: 100 * n })
  writeFileSync(file, [
    tcLine(null, block(1), DAY1, 1),
    tcLine(block(2), block(1), DAY1, 2),
    tcLine(null, block(1), DAY1, 3),
  ].join('\n'))
  const { record } = await parseCodexLog(file, { rootDir: root })
  assert.equal(totalTokens(record.totals), 300)
  assert.equal(record.totals.calls, 3)
})
