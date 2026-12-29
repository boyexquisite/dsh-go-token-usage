import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cacheHitRate,
  compact,
  dayKey,
  emptyTotals,
  isDayKey,
  lastDays,
  percent,
  sanitizeBucket,
  sanitizeCoverage,
  sumDays,
  totalTokens,
  usageOf,
} from '../lib/tally.js'

const event = (usage, extra = {}) => ({
  type: 'assistant/message',
  seq: 1,
  time: 1_700_000_000_000,
  data: { turn: 1, usage, message: { source: { provider: 'p', model: 'm1' } }, ...extra },
})

test('usageOf: counts are disjoint and totalTokens includes the cache', () => {
  const u = usageOf(event({ inputTokens: 1030, outputTokens: 554, cacheReadTokens: 11904, cacheWriteTokens: 0, totalTokens: 13488 }))
  assert.equal(u.totals.input, 1030)
  assert.equal(u.totals.cached, 11904)
  assert.equal(u.totals.output, 554)
  assert.equal(u.totals.calls, 1)
  assert.equal(u.model, 'm1')
  const totals = { ...emptyTotals(), ...u.totals }
  assert.equal(totalTokens(totals), 13488)
})

test('usageOf: ignores events without billed usage', () => {
  assert.equal(usageOf({ type: 'turn/start' }), undefined)
  assert.equal(usageOf({ type: 'assistant/message', data: {} }), undefined)
  assert.equal(usageOf(event({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })), undefined)
})

test('cacheHitRate: prompt = uncached + cache reads + cache writes', () => {
  assert.equal(cacheHitRate({ input: 100, cached: 900, cacheWrite: 0 }), 0.9)
  assert.equal(cacheHitRate({ input: 0, cached: 0, cacheWrite: 0 }), null)
  assert.equal(percent(0.634), '63%')
  assert.equal(percent(null), '—')
  assert.equal(percent(0.997), '99.7%') // a real 99.7% must not read as 100%
  assert.equal(percent(0.9997), '>99.9%') // near-100% must not read as exactly 100%
  assert.equal(percent(0.0004), '<0.1%')
  assert.equal(percent(1), '100%')
})

test('compact: k / M / B boundaries', () => {
  assert.equal(compact(980), '980')
  assert.equal(compact(3735), '3.74k')
  assert.equal(compact(2085), '2.09k')
  assert.equal(compact(999_500_000_000), '1T')
  assert.equal(compact(8_823), '8.82k')
  assert.equal(compact(12_400), '12.4k')
  assert.equal(compact(186_000), '186k')
  assert.equal(compact(999_600), '1M') // 999.6k rounds up a unit instead of printing 1000k
  assert.equal(compact(1_250_000), '1.25M')
  assert.equal(compact(174_920_000), '175M')
  assert.equal(compact(3_590_000_000), '3.59B')
  assert.equal(compact(0), '0')
  assert.equal(compact(-1), '—')
})

test('dayKey / lastDays: local calendar days, oldest first', () => {
  const today = '2026-11-12'
  const days = lastDays(today, 7)
  assert.equal(days.length, 7)
  assert.equal(days.at(-1), today)
  assert.equal(days[0], '2026-11-06')
  assert.match(dayKey(Date.now()), /^\d{4}-\d{2}-\d{2}$/)
})

test('sumDays: works with a Map and skips missing days', () => {
  const a = { ...emptyTotals(), input: 10, calls: 2 }
  const b = { ...emptyTotals(), output: 5, calls: 1 }
  const days = new Map([
    ['2026-11-11', a],
    ['2026-11-12', b],
  ])
  const sum = sumDays(days, ['2026-11-10', '2026-11-11', '2026-11-12'])
  assert.equal(sum.input, 10)
  assert.equal(sum.output, 5)
  assert.equal(sum.calls, 3)
})

import { settlementOf, lastUsageSample, settlementSample } from '../lib/tally.js'

test('settlementOf: message usage, attempt stream sample, compaction excluded', () => {
  const message = { type: 'assistant/message', seq: 4, time: 1000, data: { turn: 2, step: 3, usage: { inputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4, reasoningTokens: 5 }, message: { source: { provider: 'deepseek', model: 'm1' } } } }
  const s = settlementOf(message)
  assert.deepEqual(s.totals, { input: 1, cached: 2, cacheWrite: 3, output: 4, reasoning: 5, calls: 1 })
  assert.equal(s.model, 'm1')
  assert.equal(s.provider, 'deepseek')
  assert.equal(s.turn, 2)
  assert.equal(s.step, 3)

  const attempt = { type: 'assistant/attempt', seq: 5, time: 1001, data: { turn: 2, step: 3, stream: [{ chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } } }, { chunk: { type: 'usage', usage: { inputTokens: 7, cacheReadTokens: 70, outputTokens: 3 } } }] } }
  const a = settlementOf(attempt)
  assert.equal(totalTokens(a.totals), 80)
  assert.equal(a.model, '')
  assert.equal(a.cacheCounters, true)

  assert.equal(settlementOf({ type: 'compaction/summary', seq: 9, data: { usage: { inputTokens: 5 } } }), undefined)
  assert.equal(settlementOf({ type: 'user/message', seq: 1 }), undefined)
  assert.equal(lastUsageSample([{ chunk: { type: 'text' } }]), undefined)
})

test('day keys validate the full ISO calendar date without normalizing overflows', () => {
  for (const key of ['0099-08-01', '2000-02-29', '2026-12-31']) assert.equal(isDayKey(key), true)
  for (const key of ['2026-02-31', '1900-02-29', '2026-06-31', '2026-00-00']) assert.equal(isDayKey(key), false)
})

test('calendar keys round-trip across the year 0099 and extreme timestamps', () => {
  assert.deepEqual(lastDays('0100-01-01', 2), ['0099-12-31', '0100-01-01'])
  assert.deepEqual(lastDays('0000-01-01', 7), ['0000-01-01'])
  assert.deepEqual(lastDays('2026-02-30', 3), [])
  assert.deepEqual(lastDays('2026-02-28', Infinity), [])
  for (const time of [NaN, Infinity, -8.64e15, 8.64e15, Date.UTC(9999, 11, 31, 23)]) {
    assert.ok(isDayKey(dayKey(time)))
  }
})

test('cached counters must be integers and the total must be exact', () => {
  const base = { ...emptyTotals(), calls: 1, input: 5 }
  assert.equal(sanitizeBucket({ ...base, input: 0.75 }), undefined)
  assert.equal(sanitizeBucket({ ...base, cached: Number.MAX_SAFE_INTEGER }), undefined)
  assert.deepEqual(sanitizeCoverage({ a: 0.5, b: 2, c: 1e20 }), { b: 2 })
  assert.equal(usageOf(event({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 5 })), undefined)
})

test('only settled attempts with a finish chunk close the slot, using their last stream sample', () => {
  const direct = { inputTokens: 3, outputTokens: 5, cost: 99 }
  const last = { inputTokens: 2, outputTokens: 4, cost: 1 }
  const usage = { type: 'chunk', chunk: { type: 'usage', usage: last } }
  const finish = { type: 'chunk', chunk: { type: 'finish', reason: 'error' } }
  const data = { usage: direct, stream: [usage, finish] }
  const msg = { type: 'assistant/message', data }
  const attempt = { type: 'assistant/attempt', data }
  assert.equal(settlementSample(msg), direct)
  assert.equal(settlementOf(msg).closesSlot, undefined)
  assert.equal(settlementSample(attempt), last)
  assert.equal(settlementOf(attempt).closesSlot, true)
  delete data.usage
  assert.equal(settlementSample(msg), last)
  assert.equal(settlementOf(msg).closesSlot, undefined)
  data.stream = [usage]
  assert.equal(settlementOf(attempt).closesSlot, undefined)
  data.stream = [finish]
  assert.equal(settlementOf(attempt), undefined)
  assert.equal(settlementSample({type:'tool/result', data:{usage:direct}}), undefined)
})
