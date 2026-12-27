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

test('Codex associates early usage with the first context and reads epoch millisecond strings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-models-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'usage.jsonl')
  const block = n => ({ input_tokens: 100 * n, output_tokens: 10 * n, total_tokens: 110 * n })
  const first = JSON.parse(tcLine(block(1), block(1), DAY1, 1))
  first.timestamp = String(DAY1)
  writeFileSync(file, [
    JSON.stringify(first), ctxLine('first', DAY1, 2), tcLine(block(2), block(1), DAY1, 3),
    ctxLine('last', DAY2, 4), tcLine(block(3), block(1), DAY2, 5),
  ].join('\n'))
  const { events } = await parseCodexLog(file, { rootDir: root, fallbackTime: DAY2 })
  assert.deepEqual(events.map(event => event.model), ['first', 'first', 'last'])
  assert.equal(events[0].timestamp, DAY1)
})

test('a copied parent context cannot override the model in the Codex child header', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-child-model-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'usage.jsonl')
  writeFileSync(file, [
    metaLine('child', { model: 'child-model', forked_from_id: 'parent', subagent_history_start_ordinal: 7 }),
    ctxLine('parent-model', DAY1, 4),
    tcLine({ input_tokens: 1000, output_tokens: 100 }, { input_tokens: 100, output_tokens: 10 }, DAY1, 8),
  ].join('\n'))
  const { events } = await parseCodexLog(file, { rootDir: root })
  assert.deepEqual(events.map(e => [e.model, e.total]), [['child-model', 110]])
})

test('Codex explicit additive write-only calls stay on the correct day', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-write-only-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'usage.jsonl')
  const write = { input_tokens: 0, output_tokens: 0, cache_write_input_tokens: 44, total_tokens: 44 }
  const next = { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
  writeFileSync(file, [
    tcLine(write, write, DAY1, 1), tcLine(write, write, DAY1, 2),
    tcLine({ ...next, total_tokens: 154, cache_write_input_tokens: 44 }, next, DAY2, 3),
  ].join('\n'))
  const { events, record } = await parseCodexLog(file, { rootDir: root })
  assert.deepEqual(events.map(e => e.total), [44, 110])
  assert.equal(record.days[dayKey(DAY1)].cacheWrite, 44)
  assert.equal(record.days[dayKey(DAY2)].cacheWrite, 0)
})

async function parseRows(t, lines) {
  const root = mkdtempSync(join(tmpdir(), 'codex-counters-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'session.jsonl')
  writeFileSync(file, lines.join('\n') + '\n')
  return parseCodexLog(file, { rootDir: root })
}

test('replaying a block of ordinals cannot simulate a rollback, a new timestamp can', async t => {
  const step = n => ({ input_tokens: 100 * n, output_tokens: 10 * n, total_tokens: 110 * n })
  const one = tcLine(step(1), step(1), DAY1, 1)
  const two = tcLine(step(2), step(1), DAY1, 2)
  const { record } = await parseRows(t, [
    one, two, one, two, tcLine(step(3), step(1), DAY1, 3), tcLine(step(1), step(1), DAY2, 1),
  ])
  assert.equal(totalTokens(record.totals), 440)
  assert.equal(record.totals.calls, 4)
})

test('a missing input or output counter and the following status echo preserve cumulative baselines', async t => {
  const step = n => ({ input_tokens: 100 * n, output_tokens: 10 * n, cached_input_tokens: 40 * n, total_tokens: 110 * n })
  const { record } = await parseRows(t, [
    tcLine(step(1), step(1), DAY1, 1),
    tcLine({ ...step(2), output_tokens: undefined }, step(1), DAY1, 2),
    tcLine({ ...step(2), output_tokens: undefined }, step(1), DAY1, 3),
    tcLine({ ...step(3), input_tokens: undefined }, step(1), DAY2, 4),
    tcLine(step(4), step(1), DAY2, 5),
  ])
  assert.equal(record.totals.calls, 4)
  assert.equal(record.totals.cached, 160)
  assert.equal(totalTokens(record.days[dayKey(DAY1)]), 220)
  assert.equal(totalTokens(record.days[dayKey(DAY2)]), 220)
})

test('a subagent cut excludes the copied cumulative prefix even without a fork ID', async t => {
  const step = n => ({ input_tokens: 100 * n, output_tokens: 10 * n, total_tokens: 110 * n })
  const { record } = await parseRows(t, [
    metaLine('child', { subagent_history_start_ordinal: 3 }),
    tcLine(step(9), step(1), DAY1, 2),
    tcLine(step(10), step(1), DAY2, 3),
    tcLine(step(11), step(1), DAY2, 4),
  ])
  assert.equal(totalTokens(record.totals), 220)
  assert.equal(record.days[dayKey(DAY1)], undefined)
})

test('a later cumulative counter distinguishes two identical cache-only writes from a status echo', async t => {
  const base = { input_tokens: 100, output_tokens: 10 }
  const write = n => ({ input_tokens: 0, output_tokens: 0, cache_write_input_tokens: n, total_tokens: n })
  const cumulative = n => ({ ...base, cache_write_input_tokens: n, total_tokens: n + 110 })
  const lines = [
    tcLine(cumulative(0), undefined, DAY1, 1),
    tcLine(cumulative(5), write(5), DAY1, 2),
    tcLine(base, write(5), DAY1, 3),
  ]
  const pending = await parseRows(t, lines)
  assert.equal(pending.record.partial, true)
  assert.equal(pending.record.totals.cacheWrite, 5)
  for (const total of [11, 16]) {
    const { record } = await parseRows(t, [...lines, tcLine(cumulative(total), write(6), DAY2, 4)])
    assert.equal(record.partial, false)
    assert.equal(record.totals.cacheWrite, total)
    assert.equal(record.days[dayKey(DAY1)].cacheWrite, total - 6)
    assert.equal(record.days[dayKey(DAY2)].cacheWrite, 6)
  }
})

test('Codex accepts Unix seconds across a calendar boundary instead of booking in 1970', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-seconds-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'usage.jsonl')
  const usage = { input_tokens: 75, output_tokens: 25, total_tokens: 100 }
  const event = { ...JSON.parse(tcLine(usage, usage)), timestamp: String(DAY2 / 1000) }
  writeFileSync(file, [metaLine('epoch'), JSON.stringify(event)].join('\n'))
  const { record } = await parseCodexLog(file, { rootDir: root })
  assert.deepEqual(Object.keys(record.days), [dayKey(DAY2)])
})

test('one counter can settle a run of cache-only writes and echoes across midnight', async t => {
  const base = { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80 }
  const write = n => ({ input_tokens: 0, output_tokens: 0, cache_write_input_tokens: n, total_tokens: n })
  const cumulative = n => ({ ...base, cache_write_input_tokens: n, total_tokens: n + 110 })
  const rows = [
    tcLine(cumulative(0), undefined, DAY1, 1),
    tcLine(cumulative(5), write(5), DAY1, 2),
    ...[3, 4, 5, 6].map(i => tcLine(base, write(5), DAY1 + i, i)),
  ]
  for (const count of [0, 1, 2, 3, 4]) {
    const total = 11 + 5 * count
    const { events, record } = await parseRows(t, [...rows, tcLine(cumulative(total), write(6), DAY2, 7)])
    assert.equal(record.partial, false)
    assert.equal(record.totals.cacheWrite, total)
    assert.equal(record.totals.calls, 3 + count)
    assert.equal(record.days[dayKey(DAY1)].cacheWrite, total - 6)
    assert.equal(record.days[dayKey(DAY2)].cacheWrite, 6)
    assert.equal(events.at(-1).total, 6)
    assert.equal(events[0].cacheRead, 80)
  }
  const unresolved = await parseRows(t, [...rows, tcLine(cumulative(21), undefined, DAY2, 7)])
  assert.equal(unresolved.record.partial, true)
  assert.equal(unresolved.record.totals.cacheWrite, 21)
})

test('repeated totals with both cumulative input and output omitted are not new charges', async t => {
  const block = n => ({
    input_tokens: 100 * n, output_tokens: 10 * n, cached_input_tokens: 80 * n,
    reasoning_output_tokens: 6 * n, cache_write_input_tokens: 0, total_tokens: 110 * n,
  })
  for (const key of ['total_tokens', 'cached_input_tokens', 'reasoning_output_tokens']) {
    const thin = n => ({ [key]: block(n)[key] })
    const { record, events } = await parseRows(t, [
      tcLine(thin(1), block(1), DAY1, 1),
      tcLine(thin(1), block(1), DAY1 + 1, 2),
      tcLine(thin(2), block(1), DAY1 + 2, 3),
      tcLine(thin(2), block(1), DAY2, 4),
      tcLine(block(3), block(1), DAY2 + 1, 5),
    ])
    assert.equal(record.partial, false)
    assert.deepEqual(events.map(e => e.timestamp), [DAY1, DAY1 + 2, DAY2 + 1])
    assert.equal(record.totals.calls, 3)
    assert.equal(record.totals.cached, 240)
    assert.equal(record.rawTokens, 330)
  }
  const { record } = await parseRows(t, [
    tcLine(block(1), block(1), DAY1, 1),
    tcLine({ cache_write_input_tokens: 0 }, block(1), DAY2, 2),
  ])
  assert.equal(record.partial, true)
  assert.equal(record.totals.calls, 1)
})

test('Codex rejects a blank or malformed export but allows a valid zero-usage log', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-partial-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'test.jsonl')
  for (const content of ['  \n', '\ufeff', '{invalid}', '{"export":}']) {
    writeFileSync(file, content)
    await assert.rejects(parseCodexLog(file), /corrupt/)
  }
  writeFileSync(file, metaLine('session-no-billed-calls'))
  const parsed = await parseCodexLog(file)
  assert.equal(parsed.record.rawEventCount, 0)
  assert.equal(parsed.record.partial, false)
})

test('compatible ordinal replays fill omitted cumulative, last and read counters before billing', async t => {
  const block = (input, cached, output) => ({
    input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output,
  })
  const first = block(100, 70, 10)
  const full = tcLine(first, first, DAY1, 1)
  const bare = { ...first, cached_input_tokens: undefined }
  const count = tcLine(bare, bare, DAY1, 1)
  const cumulative = tcLine(first, null, DAY1, 1)
  const single = tcLine(null, first, DAY1, 1)
  const rest = [
    tcLine(block(140, 90, 30), block(40, 20, 20), DAY1 + 1, 2),
    tcLine(block(248, 140, 41), block(108, 50, 11), DAY2, 3),
  ]
  for (const [a, b] of [[full, single], [count, full], [cumulative, single], [single, cumulative]]) {
    for (const lines of [[a, b, ...rest], [a, ...rest, b]]) {
      const { record, events } = await parseRows(t, lines)
      assert.deepEqual(events.map(e => e.total), [110, 60, 119])
      assert.equal(record.totals.cached, 140)
      assert.equal(record.partial, false)
    }
  }
})

test('matching an ordinal across a real reset does not erase either call', async t => {
  const block = { input_tokens: 75, output_tokens: 25 }
  const both = tcLine(block, block, DAY1, 1)
  const { events } = await parseRows(t, [
    both, tcLine({ input_tokens: 150, output_tokens: 50 }, block, DAY1, 2),
    tcLine(block, block, DAY2, 1), tcLine(undefined, block, DAY1, 1),
  ])
  assert.deepEqual(events.map(e => e.timestamp), [DAY1, DAY1, DAY2])
})

test('infer only one missing primary from a disjoint total and reject impossible hit rates', async t => {
  const full = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, total_tokens: 120 }
  for (const which of ['input_tokens', 'output_tokens']) {
    const thin = { ...full, [which]: undefined }
    for (const line of [tcLine(thin, thin), tcLine(null, thin), tcLine(thin, null)]) {
      const { record } = await parseRows(t, [line])
      assert.equal(totalTokens(record.totals), 120)
      assert.equal(record.totals.cached, 80)
      assert.equal(record.cachePrompt[dayKey(DAY1)], 100)
      assert.equal(record.partial, false)
    }
  }
  const broken = { ...full, cached_input_tokens: 500 }
  const { record, events } = await parseRows(t, [
    tcLine(broken, broken, DAY1, 1),
    tcLine({ input_tokens: 200, output_tokens: 40, total_tokens: 240, cached_input_tokens: 160 }, full, DAY1, 2),
  ])
  assert.equal(totalTokens(record.totals), 240)
  assert.equal(record.totals.cached, 80)
  assert.deepEqual(events.map(e => e.cacheCounters), [false, true])
  assert.equal(record.cachePrompt[dayKey(DAY1)], 100)
  assert.equal(record.partial, true)
  for (const orphan of [{ total_tokens: 120 }, { cached_input_tokens: 80 }]) {
    assert.equal((await parseRows(t, [tcLine(orphan, orphan)])).record.partial, true)
  }
})

test('the smaller confirmed echo set resolves mixed pending write amounts across midnight', async t => {
  const base = { input_tokens: 100, output_tokens: 10 }
  const write = n => ({ input_tokens: 0, output_tokens: 0, cache_write_input_tokens: n, total_tokens: n })
  const cumulative = n => ({ ...base, cache_write_input_tokens: n, total_tokens: n + 110 })
  const { record, events } = await parseRows(t, [
    tcLine(cumulative(0), undefined, DAY1, 1),
    tcLine(cumulative(3), write(3), DAY1, 2),
    tcLine(base, write(3), DAY1 + 1, 3),
    tcLine(base, write(2), DAY2, 4),
    tcLine(base, write(2), DAY2 + 1, 5),
    tcLine(cumulative(17), write(9), DAY2 + 2, 6),
  ])
  assert.equal(record.partial, false)
  assert.deepEqual(events.map(e => e.cacheWrite), [0, 3, 3, 2, 9])
  assert.equal(record.days[dayKey(DAY1)].cacheWrite, 6)
  assert.equal(record.days[dayKey(DAY2)].cacheWrite, 11)
})

test('unchanged cumulative writes allow exact day splits after the last-call block disappears', async t => {
  for (const included of [false, true]) for (const missing of ['input_tokens', 'output_tokens']) {
    const first = { input_tokens: included ? 104 : 90, cached_input_tokens: 40,
      cache_write_input_tokens: 14, output_tokens: 10, total_tokens: 114 }
    const second = { ...first, input_tokens: first.input_tokens + 70, cached_input_tokens: 90,
      output_tokens: 40, total_tokens: 214, [missing]: undefined }
    const third = { ...first, input_tokens: first.input_tokens + 90, cached_input_tokens: 95,
      output_tokens: 45, total_tokens: 239 }
    const { record, events } = await parseRows(t, [
      tcLine(first, first, DAY1 - 500, 1), tcLine(second, null, DAY1, 2),
      tcLine(second, null, DAY1, 3), tcLine(third, null, DAY2, 4),
    ])
    assert.equal(record.partial, false)
    assert.deepEqual(events.map(e => e.total), [114, 100, 25])
    assert.equal(record.cachePrompt[dayKey(DAY1)], 174)
    assert.equal(record.cachePrompt[dayKey(DAY2)], 20)
    assert.equal(record.days[dayKey(DAY2)].cached, 5)
  }
})

test('one bad Codex block does not discard the independent sample or move usage to the next day', async t => {
  const step = n => ({ input_tokens: 100 * n, cached_input_tokens: 70 * n, output_tokens: 10 * n, total_tokens: 110 * n })
  for (const bad of [{ ...step(1), input_tokens: -1 }, { ...step(1), output_tokens: 'bad' }, ['damaged']]) {
    for (const damaged of [tcLine(bad, step(1), DAY1, 1), tcLine(step(1), bad, DAY1, 1)]) {
      const { record, events } = await parseRows(t, [damaged, tcLine(step(2), step(1), DAY2, 2)])
      assert.equal(record.partial, true)
      assert.deepEqual(events.map(e => e.total), [110, 110])
      assert.equal(record.days[dayKey(DAY1)].cached, 70)
      assert.equal(record.days[dayKey(DAY2)].cached, 70)
    }
  }
})

test('a damaged cumulative status echo cannot bill the last call twice', async t => {
  const first = { input_tokens: 100, cached_input_tokens: 30, output_tokens: 20 }
  const next = { input_tokens: 80, cached_input_tokens: 50, output_tokens: 10 }
  const damaged = { input_tokens: -1 }
  const { record, events } = await parseRows(t, [
    tcLine(first, first, DAY1, 1), tcLine(damaged, first, DAY1 + 1, 2),
    tcLine(damaged, next, DAY2, 3), tcLine(damaged, next, DAY2 + 1, 4),
  ])
  assert.equal(record.partial, true)
  assert.deepEqual(events.map(e => e.total), [120, 90])
  assert.equal(record.totals.cached, 80)
})

test('an inherited snapshot is a baseline for a child without a usable first sample', async t => {
  const step = n => ({ input_tokens: 100 * n, cached_input_tokens: 70 * n, output_tokens: 10 * n, total_tokens: 110 * n })
  for (const last of [null, { cached_input_tokens: 'bad' }, step(0)]) {
    const { record, events } = await parseRows(t, [
      metaLine('child', { forked_from_id: 'source', subagent_history_start_ordinal: 3 }),
      tcLine(step(9), step(1), DAY1, 2),
      tcLine(step(10), last, DAY2, 3),
      tcLine(step(11), step(1), DAY2 + 1, 4),
    ])
    assert.deepEqual(events.map(e => e.total), [110, 110])
    assert.equal(record.totals.cached, 140)
    assert.equal(record.partial, true)
    assert.equal(record.excludedReads[dayKey(DAY2)], 70)
    assert.equal(record.cachePrompt[dayKey(DAY2)], 100)
    assert.equal(record.days[dayKey(DAY1)], undefined)
  }
})

test('a parent status repeated after a fork does not turn the next child counter reset into another charge', async t => {
  const step = n => ({ input_tokens: 100 * n, cached_input_tokens: 70 * n, output_tokens: 10 * n, total_tokens: 110 * n })
  for (const echo of [null, step(1)]) {
    for (const base of [0, 9]) {
      const { record, events } = await parseRows(t, [
        metaLine('child', { subagent_history_start_ordinal: 3 }),
        tcLine(step(9), step(1), DAY1, 2), tcLine(step(9), echo, DAY1 + 1, 3),
        tcLine(null, step(1), DAY2, 4), tcLine(step(base + 2), step(1), DAY2 + 1, 5),
        tcLine(step(base + 3), step(1), DAY2 + 2, 6),
      ])
      assert.deepEqual(events.map(e => e.total), [110, 110, 110])
      assert.equal(record.days[dayKey(DAY1)], undefined)
      assert.equal(record.partial, false)
    }
  }
})

const reading = (n, read) => ({
  input_tokens: 100 * n, output_tokens: 10 * n, total_tokens: 110 * n, cached_input_tokens: read,
})

test('a later cumulative Codex read and its matching last sample resolve a single earlier gap on its own day', async t => {
  for (const missing of [tcLine(reading(2), undefined, DAY1, 2), tcLine(null, reading(1), DAY1, 2)]) {
    const { record, events } = await parseRows(t, [
      tcLine(reading(1, 80), reading(1, 80), DAY1, 1), missing,
      tcLine(reading(3, 170), reading(1, 60), DAY2, 3),
    ])
    assert.equal(record.partial, false)
    assert.deepEqual(events.map(e => [e.input, e.cacheRead, e.cacheCounters]), [[20, 80, true], [70, 30, true], [40, 60, true]])
    assert.equal(record.days[dayKey(DAY1)].cached, 110)
    assert.equal(record.days[dayKey(DAY2)].cached, 60)
    assert.equal(record.cachePrompt[dayKey(DAY1)], 200)
    assert.equal(record.cachePrompt[dayKey(DAY2)], 100)
    assert.equal(totalTokens(record.totals), 330)
  }
})

test('Codex can confirm a missing first read including zero after a matching status or later billed call', async t => {
  for (const value of [0, 35, 100]) {
    const start = tcLine(reading(1), undefined, DAY1, 1)
    const echo = tcLine(reading(1, value), reading(1, value), DAY1, 2)
    const next = tcLine(reading(2, value + 25), reading(1, 25), DAY2, 3)
    for (const steps of [[start, echo], [start, next], [start, echo, next]]) {
      const { events, record } = await parseRows(t, steps)
      assert.equal(record.partial, false)
      assert.equal(events[0].cacheCounters, true)
      assert.equal(events[0].cacheRead, value)
      assert.equal(events[0].input, 100 - value)
      assert.equal(record.cachePrompt[dayKey(DAY1)], 100)
    }
  }
})

test('Codex never assigns an ambiguous, reset, contradictory or inherited cumulative read to a prior call', async t => {
  const bare = tcLine(reading(1), undefined, DAY1, 1)
  const paid = tcLine(reading(3, 180), reading(1, 60), DAY2, 3)
  for (const [steps, partial] of [
    [[bare, tcLine(reading(2), undefined, DAY2, 2), paid], false],
    [[bare, tcLine(reading(2, 120), undefined, DAY2, 2)], false],
    [[tcLine(reading(2), undefined, DAY1, 1), tcLine(reading(1, 20), reading(1, 20), DAY2, 2)], false],
    [[bare, tcLine(reading(2, 180), reading(1, 60), DAY2, 2)], true],
    [[bare, tcLine(reading(2, 30), reading(1, 60), DAY2, 2)], true],
    [[metaLine('child', { forked_from_id: 'parent' }), tcLine(reading(2), reading(1), DAY1, 1), paid], false],
  ]) {
    const { events, record } = await parseRows(t, steps)
    assert.equal(events[0].cacheCounters, false)
    assert.equal(events[0].cacheRead, 0)
    assert.equal(record.partial, partial)
  }
})

test('a reset with its own missing cumulative read cannot backfill an earlier session', async t => {
  const { record, events } = await parseRows(t, [
    tcLine(reading(4), undefined, DAY1, 1),
    tcLine(reading(2), reading(1, 30), DAY2, 2),
    tcLine(reading(3, 180), reading(1, 60), DAY2, 3),
  ])
  assert.equal(events[0].cacheCounters, false)
  assert.equal(record.days[dayKey(DAY1)].cached, 0)
  assert.equal(record.days[dayKey(DAY2)].cached, 90)
})

test('unchanged cumulative usage resolves an ambiguous cache-write echo without an extra call', async t => {
  const base = { input_tokens: 11, output_tokens: 10 }
  const write = { input_tokens: 0, output_tokens: 0, cache_write_input_tokens: 10, total_tokens: 10 }
  const known = { ...base, cache_write_input_tokens: 12, total_tokens: 33 }
  const steps = [
    tcLine({ ...base, cache_write_input_tokens: 2, total_tokens: 23 }, undefined, DAY1, 1),
    tcLine(known, write, DAY1, 2), tcLine(base, write, DAY1, 3),
  ]
  assert.equal((await parseRows(t, steps)).record.partial, true)
  for (const last of [undefined, write]) {
    for (const total of [known, { ...base, total_tokens: 33 }, { ...base, cache_write_input_tokens: 12 }]) {
      const { record } = await parseRows(t, [...steps, tcLine(total, last, DAY2, 4)])
      assert.equal(record.partial, false)
      assert.equal(record.totals.calls, 2)
      assert.equal(record.totals.cacheWrite, 12)
      assert.equal(totalTokens(record.totals), 33)
      assert.equal(record.days[dayKey(DAY2)], undefined)
    }
  }
})

test('long tool rows keep line order, escaped usage fields and anonymous file identity', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-tool-rows-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'sample.jsonl')
  const tool = text => JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', text } })
  const usage = { input_tokens: 100, cached_input_tokens: 84, output_tokens: 5 }
  const charge = JSON.parse(tcLine(usage, usage))
  delete charge.ordinal
  charge.padding = 'x'.repeat(4096)
  const escaped = JSON.stringify(charge).replace('token_count', 'token_\\u0063ount')
  const content = text => [tool(text), tool('工具'.repeat(40_000)), ctxLine('m'), escaped].join('\n')
  const body = metaLine('active') + '\n' + content('x'.repeat(1024))
  writeFileSync(file, body)
  const { record, events } = await parseCodexLog(file)
  assert.equal(record.partial, false)
  assert.deepEqual(events.map(e => [e.eventId, e.model, e.total, e.cacheRead]), [['codex:active:5', 'm', 105, 84]])
  await assert.rejects(parseCodexLog(file, { maxLogBytes: 4096 }), /too large/)
  await assert.rejects(parseCodexLog(file, { maxLines: 4 }), /too many log lines/)
  const anonymous = async text => {
    writeFileSync(file, '{}\n' + content(text))
    return (await parseCodexLog(file)).record.id
  }
  assert.notEqual(await anonymous('x'.repeat(1024)), await anonymous('y'.repeat(1024)))
})
