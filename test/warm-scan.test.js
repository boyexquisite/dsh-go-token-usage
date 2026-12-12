// A warm poll must be free: `#scan` no longer rebuilds the aggregates when it
// proved that nothing it feeds them changed (lib/ledger.js `aggregatesDirty`).
// That is a performance contract, so it needs two kinds of proof:
//   1. a warm poll really does no rebuild (a sentinel planted in the aggregates
//      survives it) and still leaves the numbers exactly where a rebuild would;
//   2. every mutation that *can* change the aggregates still rebuilds, and after
//      any sequence of mutations the incremental state equals a full rebuild.
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UsageLedger } from '../lib/ledger.js'
import { emptyTotals, totalTokens } from '../lib/tally.js'

const NOW = new Date(2026, 11, 12, 9, 0, 0).getTime()
const DAY = 24 * 60 * 60 * 1000

const header = (id) => JSON.stringify({ type: 'session', version: 4, id, createdAt: NOW - 30 * DAY })
const call = (seq, turn, step, usage) => JSON.stringify({
  type: 'assistant/message',
  seq,
  time: NOW - (seq % 25) * DAY,
  data: { turn, step, usage, message: { source: { provider: 'p', model: `m${seq % 3}` } } },
})
const billed = (input, cached, output) => ({ inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: output })

function makeHome(ids) {
  const home = mkdtempSync(join(tmpdir(), 'warm-scan-'))
  const dirs = new Map()
  for (const id of ids) {
    const dir = join(home, 'sessions', 'proj', id)
    mkdirSync(dir, { recursive: true })
    dirs.set(id, dir)
    writeFileSync(join(dir, 'session.v4.jsonl'), `${header(id)}\n`)
  }
  return { home, dirs, file: (id, version = 4) => join(dirs.get(id), `session.v${version}.jsonl`) }
}

/** Every aggregate field the panel, the strip and Verify read. */
function aggregates(ledger) {
  const entries = (map) => [...map].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const buckets = (map) => entries(map).map(([key, value]) => [key, { ...value }])
  const nestedTotals = (map) => entries(map).map(([key, inner]) => [key, [...inner].sort((a, b) => a[0] - b[0]).map(([t, v]) => [t, { ...v }])])
  const nestedCounts = (map) => entries(map).map(([key, inner]) => [key, [...inner].sort((a, b) => a[0] - b[0])])
  return {
    days: buckets(ledger.days),
    sessions: buckets(ledger.sessions),
    modelsByDay: entries(ledger.modelsByDay).map(([key, inner]) => [key, [...inner].sort()]),
    sessionTurns: nestedTotals(ledger.sessionTurns),
    cacheDays: entries(ledger.cacheDays),
    cacheSessions: entries(ledger.cacheSessions),
    cachePromptDays: entries(ledger.cachePromptDays),
    cachePromptSessions: entries(ledger.cachePromptSessions),
    cacheUnknownDays: entries(ledger.cacheUnknownDays),
    cacheUnknownSessions: entries(ledger.cacheUnknownSessions),
    allCalls: ledger.allCalls,
    allCacheCalls: ledger.allCacheCalls,
    allCacheUnknown: ledger.allCacheUnknown,
  }
}

/** Assert the incremental aggregates are exactly what a full rebuild produces. */
function assertNoDrift(ledger, label) {
  const incremental = aggregates(ledger)
  const allTime = ledger.allTime()
  ledger.rebuildAggregates()
  assert.deepEqual(incremental, aggregates(ledger), `${label}: incremental state drifted from a rebuild`)
  assert.deepEqual(allTime, ledger.allTime(), `${label}: allTime drifted`)
}

test('a warm poll rebuilds nothing and changes nothing', async () => {
  const { home, file } = makeHome(['session-w1'])
  try {
    writeFileSync(file('session-w1'), [
      header('session-w1'),
      call(1, 1, 0, billed(10, 100, 5)),
      call(2, 2, 0, billed(20, 200, 7)),
    ].join('\n') + '\n')
    const ledger = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    await ledger.refresh()
    const settled = aggregates(ledger)
    assert.equal(totalTokens(ledger.allTime()), 342)

    // A sentinel a rebuild would erase: the poll below must leave it alone, which
    // is only possible when the poll skipped the rebuild.
    ledger.days.set('1999-01-01', { ...emptyTotals(), input: 1, calls: 1 })
    const planted = ledger.days.get('1999-01-01')

    await ledger.refresh()
    await ledger.refresh()
    assert.equal(ledger.parsedFiles, 0, 'a warm poll parses no log')
    assert.equal(ledger.days.get('1999-01-01'), planted, 'a warm poll must not rebuild the aggregates')
    ledger.days.delete('1999-01-01')

    assert.deepEqual(aggregates(ledger), settled, 'warm polls leave the aggregates exactly as they were')
    assert.equal(ledger.pendingCount(), 0)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('any change the scan does see clears the sentinel and rebuilds', async () => {
  const { home, file } = makeHome(['session-w2'])
  try {
    writeFileSync(file('session-w2'), [header('session-w2'), call(1, 1, 0, billed(10, 100, 5))].join('\n') + '\n')
    const ledger = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), 115)

    ledger.days.set('1999-01-01', { ...emptyTotals(), input: 1, calls: 1 })
    appendFileSync(file('session-w2'), `${call(2, 1, 1, billed(4, 40, 1))}\n`)
    await ledger.refresh()
    assert.equal(ledger.parsedFiles, 1, 'the appended log is parsed')
    assert.equal(ledger.days.get('1999-01-01'), undefined, 'a parse must rebuild (the sentinel is gone)')
    assert.equal(totalTokens(ledger.allTime()), 160)
    assertNoDrift(ledger, 'after an append')
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a newer generation wins and the older one drops out of the totals', async () => {
  const { home, file } = makeHome(['session-w3'])
  try {
    writeFileSync(file('session-w3', 4), [
      header('session-w3'),
      call(1, 1, 0, billed(10, 100, 5)),
      call(2, 2, 0, billed(10, 100, 5)),
    ].join('\n') + '\n')
    const ledger = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), 230)

    // The engine rolls a new generation. Its header carries the same session id, so
    // the older file becomes an alias instead of a second copy of the history.
    writeFileSync(file('session-w3', 5), [header('session-w3'), call(3, 3, 0, billed(1, 10, 1))].join('\n') + '\n')
    await ledger.refresh()
    assertNoDrift(ledger, 'after a new generation')
    assert.equal(totalTokens(ledger.allTime()), 12, 'only the generation the engine serves is billed')
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a pending live call is still settled by the scan that contains it', async () => {
  const { home, file } = makeHome(['session-w4'])
  try {
    writeFileSync(file('session-w4'), [header('session-w4'), call(1, 1, 0, billed(10, 100, 5))].join('\n') + '\n')
    const ledger = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    await ledger.refresh()
    ledger.noteLive('session-w4', 2, NOW, { ...emptyTotals(), input: 4, cached: 40, output: 2, calls: 1 }, 'm', 1, 'p', 1, true)
    assert.equal(ledger.pendingCount(), 1)
    assertNoDrift(ledger, 'with a pending call')
    appendFileSync(file('session-w4'), `${call(2, 1, 1, billed(4, 40, 2))}\n`)
    await ledger.refresh()
    assert.equal(ledger.pendingCount(), 0, 'the scan drops the entry the log now holds')
    assert.equal(totalTokens(ledger.allTime()), 161, 'the logged call replaces the provisional one')
    assertNoDrift(ledger, 'after the live call settled')
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('shrunk, emptied and deleted logs keep the totals and never drift', async () => {
  const { home, file } = makeHome(['session-w5', 'session-w6'])
  try {
    writeFileSync(file('session-w5'), [
      header('session-w5'),
      call(1, 1, 0, billed(10, 100, 5)),
      call(2, 2, 0, billed(10, 100, 5)),
    ].join('\n') + '\n')
    writeFileSync(file('session-w6'), [header('session-w6'), call(1, 1, 0, billed(20, 200, 9))].join('\n') + '\n')
    const ledger = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    await ledger.refresh()
    const full = totalTokens(ledger.allTime())
    assert.equal(full, 230 + 229)

    // Crash repair rewrites the log shorter: billed calls we already counted must stay.
    truncateSync(file('session-w5'), 0)
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), full, 'an emptied log keeps its counted calls')
    assertNoDrift(ledger, 'after the log was emptied')

    // The log is gone: totals stay, only the source is marked missing.
    unlinkSync(file('session-w6'))
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), full, 'a deleted log keeps its counted calls')
    assert.equal(ledger.sourceState().lostFiles, 1)
    assertNoDrift(ledger, 'after the log was deleted')
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('fuzz: live calls, appends, new generations and removals never drift', async () => {
  const home = mkdtempSync(join(tmpdir(), 'warm-fuzz-'))
  try {
    let seed = 424242
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    const ids = ['session-z1', 'session-z2', 'session-z3']
    const state = new Map()
    const pathOf = (id, version) => join(home, 'sessions', 'proj', id, `session.v${version}.jsonl`)
    const writeLog = (id) => {
      const s = state.get(id)
      mkdirSync(join(home, 'sessions', 'proj', id), { recursive: true })
      writeFileSync(pathOf(id, s.version), `${s.lines.join('\n')}\n`)
      s.file = pathOf(id, s.version)
    }
    for (const id of ids) {
      mkdirSync(join(home, 'sessions', 'proj', id), { recursive: true })
      state.set(id, { version: 4, lines: [header(id)], file: pathOf(id, 4) })
      writeLog(id)
    }
    const ledger = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    await ledger.refresh()
    let seq = 1
    for (let round = 0; round < 40; round += 1) {
      const id = ids[Math.floor(rnd() * ids.length)]
      const roll = rnd()
      if (roll < 0.4) {
        const s = state.get(id)
        const turn = Math.floor(rnd() * 5)
        const step = Math.floor(rnd() * 2)
        const usage = rnd() < 0.2 ? {} : billed(Math.floor(rnd() * 30), Math.floor(rnd() * 200), Math.floor(rnd() * 7))
        const line = call(seq++, turn, step, usage)
        s.lines.push(line)
        appendFileSync(s.file, `${line}\n`)
      } else if (roll < 0.6) {
        ledger.noteLive(id, seq++, NOW, {
          ...emptyTotals(),
          calls: 1,
          input: Math.floor(rnd() * 20),
          cached: Math.floor(rnd() * 100),
          output: Math.floor(rnd() * 5),
        }, `m${seq % 3}`, Math.floor(rnd() * 5), 'p', Math.floor(rnd() * 2), rnd() < 0.5)
      } else if (roll < 0.7) {
        ledger.noteRetryStarted(id, Math.floor(rnd() * 5), Math.floor(rnd() * 2), seq++)
      } else if (roll < 0.85) {
        const s = state.get(id)
        s.version += 1
        writeLog(id)
      } else if (roll < 0.93) {
        try {
          unlinkSync(state.get(id).file)
        } catch {
          // already gone
        }
      } else {
        const s = state.get(id)
        if (s.lines.length > 2) {
          s.lines.length = 1
          writeLog(id)
        }
      }
      await ledger.refresh()
      assertNoDrift(ledger, `round ${round}`)
      const totals = ledger.allTime()
      for (const key of Object.keys(totals)) {
        assert.ok(Number.isFinite(totals[key]) && totals[key] >= 0, `round ${round}: ${key} left the sane range`)
      }
    }
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an alias flip is derived, never cached, and survives a restart', async () => {
  // 别名是扫描期的推导结果：`#writeCache` 不写 alias（`rec.alias !== true`），`#load`
  // 也不恢复它，`#dedupeSessions()` 每趟重推一遍。所以「alias 变了但没置 changed」不会
  // 影响持久化——这条用例把那个结论钉住：翻转前后都不让 alias 进缓存，重启后数字不变。
  const home = mkdtempSync(join(tmpdir(), 'alias-restart-'))
  const id = 'session-al1'
  const copyA = join(home, 'sessions', 'proj-a', id)
  const copyB = join(home, 'sessions', 'proj-b', id)
  try {
    for (const dir of [copyA, copyB]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(copyA, 'session.v4.jsonl'), [
      header(id),
      call(1, 1, 0, billed(10, 100, 5)),
      call(2, 2, 0, billed(10, 100, 5)),
    ].join('\n') + '\n')
    writeFileSync(join(copyB, 'session.v4.jsonl'), [header(id), call(1, 1, 0, billed(1, 10, 1))].join('\n') + '\n')

    const ledger = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), 230, 'one copy owns the session, the other is an alias')
    assert.equal(ledger.allTime().calls, 2)
    assertNoDrift(ledger, 'with two copies of one session')

    // The other copy overtakes it: the owner flips, and the totals follow it.
    appendFileSync(join(copyB, 'session.v4.jsonl'), [
      call(2, 2, 0, billed(2, 20, 2)),
      call(3, 3, 0, billed(3, 30, 3)),
    ].join('\n') + '\n')
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime()), 72, 'the more complete copy owns the session now')
    assert.equal(ledger.allTime().calls, 3, 'still one copy of the history, never both')
    assertNoDrift(ledger, 'after the owner flipped')

    // dispose() flushes synchronously: the snapshot must hold no alias flag at all.
    ledger.dispose()
    const cachePath = join(home, 'cache', 'dsh-go-token-usage', 'index.json')
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'))
    const records = Object.values(cache.files ?? {})
    assert.ok(records.length > 0, 'the cache holds the records it owns')
    assert.deepEqual(records.filter((rec) => rec.alias === true), [], 'aliases must never reach the cache file')

    // A restart re-derives the same picture from the cache + logs.
    const again = new UsageLedger({ home, now: () => NOW, saveDebounceMs: 60_000 })
    assert.equal(totalTokens(again.allTime()), 72, 'a restart keeps the numbers')
    assert.equal(again.allTime().calls, 3)
    await again.refresh()
    assert.equal(totalTokens(again.allTime()), 72, 'and a scan after the restart does not double-count')
    assertNoDrift(again, 'after a restart')
    again.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
