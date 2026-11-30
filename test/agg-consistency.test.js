// The incremental aggregation must be indistinguishable from a full rebuild.
//
// 2026-11-30: `noteLive` stopped rebuilding every record on each model call and
// now only swaps out the pending/unbook contribution of the session that
// changed. That is only safe if the incremental result equals the full rebuild
// in every field, including the "replaced logged slot" correction. This test
// fuzzes live settlements and compares the two after every batch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UsageLedger } from '../lib/ledger.js'
import { emptyTotals } from '../lib/tally.js'

const NOW = new Date(2026, 10, 13, 1, 0, 0).getTime()
const DAY = 24 * 60 * 60 * 1000

const header = (id) => JSON.stringify({ type: 'session', version: 4, id, createdAt: NOW - 10 * DAY })
const call = (seq, turn, step, usage) => JSON.stringify({
  type: 'assistant/message',
  seq,
  time: NOW - 3 * DAY,
  data: {
    turn,
    step,
    usage,
    message: { source: { provider: 'p', model: 'm' + (seq % 3) } },
  },
})

/** Deterministic PRNG so a failure is reproducible. */
function rng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function snapshot(ledger) {
  const sortedPairs = (map) => [...map].map(([k, v]) => [k, v]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const totalsPairs = (map) => sortedPairs(map).map(([k, v]) => [k, { ...v }])
  const nestedTotals = (map) => sortedPairs(map)
    .map(([k, inner]) => [k, [...inner].map(([t, v]) => [t, { ...v }]).sort((a, b) => a[0] - b[0])])
  const nestedNumbers = (map) => sortedPairs(map)
    .map(([k, inner]) => [k, [...inner].sort((a, b) => a[0] - b[0])])
  const models = (map) => sortedPairs(map)
    .map(([k, inner]) => [k, [...inner].sort((a, b) => String(a[0]).localeCompare(String(b[0])))])
  return {
    days: totalsPairs(ledger.days),
    sessions: totalsPairs(ledger.sessions),
    modelsByDay: models(ledger.modelsByDay),
    sessionTurns: nestedTotals(ledger.sessionTurns),
    cacheDays: sortedPairs(ledger.cacheDays),
    cacheSessions: sortedPairs(ledger.cacheSessions),
    cacheTurns: nestedNumbers(ledger.cacheTurns),
    cachePromptDays: sortedPairs(ledger.cachePromptDays),
    cachePromptSessions: sortedPairs(ledger.cachePromptSessions),
    cachePromptTurns: nestedNumbers(ledger.cachePromptTurns),
    cacheUnknownDays: sortedPairs(ledger.cacheUnknownDays),
    cacheUnknownSessions: sortedPairs(ledger.cacheUnknownSessions),
    cacheUnknownTurns: nestedNumbers(ledger.cacheUnknownTurns),
    allCalls: ledger.allCalls,
    allCacheCalls: ledger.allCacheCalls,
    allCacheUnknown: ledger.allCacheUnknown,
    pending: sortedPairs(ledger.pending).map(([k, list]) => [k, list.map((entry) => ({ ...entry }))]),
  }
}

test('incremental noteLive equals a full rebuild (fuzz)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-agg-'))
  try {
    const ids = ['session-a1', 'session-a2', 'session-a3']
    for (const [index, id] of ids.entries()) {
      const dir = join(home, 'sessions', 'proj', id)
      mkdirSync(dir, { recursive: true })
      const lines = [header(id)]
      for (let seq = 1; seq <= 6; seq++) {
        // 第三个会话不带 cache 计数，走「覆盖率未知」那条分支
        const usage = index === 2
          ? { inputTokens: 10, outputTokens: 4 }
          : { inputTokens: 10 + seq, cacheReadTokens: 100 + seq, cacheWriteTokens: 0, outputTokens: 5 }
        lines.push(call(seq, seq, 0, usage))
      }
      writeFileSync(join(dir, 'session.v4.jsonl'), lines.join('\n') + '\n')
    }
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()

    const pick = rng(20261130)
    let seqCursor = 100
    for (let round = 0; round < 12; round++) {
      for (let step = 0; step < 15; step++) {
        const target = ids[Math.floor(pick() * ids.length)]
        const seq = seqCursor++
        const turn = Math.floor(pick() * 8)
        const stepIndex = Math.floor(pick() * 3)
        const shape = pick()
        const totals = { ...emptyTotals(), calls: 1 }
        if (shape < 0.2) {
          // zero-token settlement (replaces the slot with nothing)
        } else if (shape < 0.5) {
          totals.input = Math.floor(pick() * 50)
          totals.output = Math.floor(pick() * 20)
        } else {
          totals.input = Math.floor(pick() * 50)
          totals.cached = Math.floor(pick() * 500)
          totals.output = Math.floor(pick() * 20)
        }
        const counters = pick() < 0.5
        ledger.noteLive(
          target, seq, NOW - Math.floor(pick() * 5) * DAY, totals,
          pick() < 0.9 ? 'm' + (seq % 3) : '', turn, 'p', stepIndex, counters,
        )
        if (pick() < 0.15) ledger.noteRetryStarted(target, turn, stepIndex)
      }
      const incremental = snapshot(ledger)
      ledger.rebuildAggregates()
      const rebuilt = snapshot(ledger)
      assert.deepEqual(incremental, rebuilt, `round ${round}: incremental state drifted from a full rebuild`)
    }

    // A scan after the fuzz must also land on the same numbers.
    const beforeScan = snapshot(ledger)
    ledger.rebuildAggregates()
    assert.deepEqual(beforeScan, snapshot(ledger))
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('incremental refresh keeps working after a rebuild', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-agg2-'))
  try {
    const dir = join(home, 'sessions', 'proj', 'session-b1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl'), [
      header('session-b1'),
      call(1, 1, 0, { inputTokens: 10, cacheReadTokens: 50, outputTokens: 5 }),
    ].join('\n') + '\n')
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    ledger.noteLive('session-b1', 2, NOW, { ...emptyTotals(), input: 4, cached: 40, output: 2, calls: 1 }, 'm', 1, 'p', 0, true)
    assert.equal(ledger.allTime().calls, 1, 'the live call replaces the logged slot')
    ledger.rebuildAggregates()
    ledger.noteLive('session-b1', 3, NOW, { ...emptyTotals(), input: 7, output: 1, calls: 1 }, 'm', 2, 'p', 0, false)
    const incremental = snapshot(ledger)
    ledger.rebuildAggregates()
    assert.deepEqual(incremental, snapshot(ledger))
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a re-settled slot keeps the logged turn cache counters', async () => {
  // 2026-11-30 复审 P1 的回归：同一份贡献里多个 turn 时，减掉旧贡献的过程中
  // 外层 map 不能在循环内被删 —— 否则剩下的 turn 被跳过，负数回冲（unbook）丢失，
  // 每轮命中率分母偏小（实测 22 变成 8），要等下一次全量重建才跳回来。
  const home = mkdtempSync(join(tmpdir(), 'dsh-agg3-'))
  try {
    const dir = join(home, 'sessions', 'proj', 'session-c1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl'), [
      JSON.stringify({ type: 'session', version: 4, id: 'session-c1', createdAt: NOW - 10 * DAY }),
      call(1, 1, 0, { inputTokens: 4, cacheReadTokens: 10, outputTokens: 1 }),
    ].join('\n') + '\n')
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()

    const check = (label) => {
      const before = snapshot(ledger)
      ledger.rebuildAggregates()
      assert.deepEqual(before, snapshot(ledger), `${label}: incremental state drifted`)
    }
    const live = (seq, turn, step, usage, counters) =>
      ledger.noteLive('session-c1', seq, NOW, { ...emptyTotals(), ...usage }, 'm', turn, 'p', step, counters)

    // turn 0 先占一笔带缓存的实时结算
    live(2, 0, 0, { input: 2, cached: 30, output: 1, calls: 1 }, true)
    check('after turn 0')
    // 日志里最后那个槽位（turn 1/step 0）被零结算顶掉
    live(3, 1, 0, { calls: 1 }, false)
    check('after void replacement')
    // 再来一笔真的：日志那笔 14 必须先被扣掉，只剩这 22
    live(4, 1, 0, { input: 2, cached: 20, output: 1, calls: 1 }, true)
    check('after real replacement')

    assert.equal(ledger.turnCacheCoverage('session-c1', 1).prompt, 22, 'turn 1 分母只能是新的 22')
    assert.equal(ledger.turnCacheCoverage('session-c1', 0).prompt, 32, 'turn 0 不受影响')
    assert.equal(ledger.sessionCacheCoverage('session-c1').prompt, 54, '会话级 prompt = 32 + 22')
    assert.equal(ledger.allTime().calls, 2, 'turn 0 + turn 1 = 两笔调用')
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
