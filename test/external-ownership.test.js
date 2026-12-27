import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { historyNote, verifyLine } from '../lib/view.js'
import { UsageLedger } from '../lib/ledger.js'
import { totalTokens } from '../lib/tally.js'
import { makeAntigravityDb } from './antigravity-fixture.js'

const now = Date.UTC(2026, 9, 1)
const sqlite = await import('node:sqlite').catch(() => null)

function fixture(t, source) {
  const home = mkdtempSync(join(tmpdir(), 'ownership-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, source)
  mkdirSync(dir)
  const file = name => join(dir, name + (source === 'antigravity' ? '.db' : '.jsonl'))
  const cache = join(home, 'cache', 'dsh-go-token-usage', 'external-index.json')
  const ledger = (opts = {}) => {
    const l = new UsageLedger({ home, now: () => now, externalSources: { [source]: { enabled: true, dir } }, ...opts })
    t.after(() => l.dispose())
    return l
  }
  const write = (name, ...ids) => {
    if (source === 'antigravity') {
      makeAntigravityDb(sqlite.DatabaseSync, file(name), {
        cascadeId: 'session-' + name,
        responses: ids.map(i => ({ rid: 'r-' + i, input: i * 100, output: 0 })),
      })
    } else {
      writeFileSync(file(name), ids.map(i => JSON.stringify({
        type: 'assistant', timestamp: new Date(now).toISOString(),
        message: { id: 'id-' + i, model: 'm', usage: { input_tokens: i * 100, output_tokens: 0 } },
      })).join('\n') + '\n')
    }
  }
  return { home, ledger, file, cache, write }
}

for (const source of ['antigravity', 'claude']) {
  const opt = { skip: source === 'antigravity' && !sqlite }
  test(source + ': deleting the middle of a chain of duplicate responses preserves each call once', opt, async t => {
    const { ledger, file, write } = fixture(t, source)
    write('a', 1)
    // A unique response prevents a complete handoff of b to c for Claude.
    write('b', 1, 2, 4)
    write('c', 2, 3)
    const first = ledger()
    const check = l => {
      assert.equal(l.allTime(source).calls, 4)
      assert.equal(totalTokens(l.allTime(source)), 1000)
    }
    await first.refresh()
    check(first)
    unlinkSync(file('b'))
    await first.refresh()
    check(first)
    const cmp = first.compareRecount(await first.recount(source), source)
    assert.equal(cmp.unexplainedTokens, 0)
    assert.equal(cmp.unexplainedCalls, 0)
    first.dispose()
    const second = ledger()
    check(second)
    await second.refresh()
    check(second)
  })

  test(source + ': a stale writer cannot undo deduplication or recovery for the same file', opt, async t => {
    const { ledger, write, file } = fixture(t, source)
    write('b', 1, 2)
    const old = ledger()
    await old.refresh()
    write('a', 1)
    const other = ledger()
    await other.refresh()
    other.dispose()
    old.dispose()
    const stale = ledger()
    assert.equal(stale.allTime(source).calls, 2)
    await stale.refresh()
    unlinkSync(file('a'))
    write('a', 3)
    const current = ledger()
    await current.refresh()
    assert.equal(current.allTime(source).calls, 3)
    current.dispose()
    stale.dispose()
    assert.equal(ledger().allTime(source).calls, 3)
  })
}

test('external cache prefers newer ctime for a compacted file with identical mtime', async t => {
  const { ledger, file, write } = fixture(t, 'claude')
  const stamp = new Date(now)
  write('a', 1, 2, 3)
  utimesSync(file('a'), stamp, stamp)
  const old = ledger()
  await old.refresh()
  const first = statSync(file('a')).ctimeMs
  for (let i = 0; i < 20; i++) {
    write('a', 1)
    utimesSync(file('a'), stamp, stamp)
    if (statSync(file('a')).ctimeMs > first) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(statSync(file('a')).ctimeMs > first)
  const current = ledger()
  await current.refresh()
  current.dispose()
  old.dispose()
  assert.equal(ledger().allTime('claude').calls, 1)
})

test('same-stamp Codex record from a newer parser survives an older writer', async t => {
  const { ledger, file, cache } = fixture(t, 'codex')
  writeFileSync(file('a'), JSON.stringify({ type: 'event_msg', timestamp: new Date(now).toISOString(),
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 40, output_tokens: 20 } } } }) + '\n')
  const first = ledger()
  await first.refresh()
  first.dispose()
  const old = ledger()
  await old.refresh()
  const data = JSON.parse(readFileSync(cache, 'utf8'))
  const record = data.codex.files[file('a')]
  record.parserVersion++
  writeFileSync(cache, JSON.stringify(data))
  old.dispose()
  assert.equal(JSON.parse(readFileSync(cache, 'utf8')).codex.files[file('a')].parserVersion, record.parserVersion)
})

for (const size of [0, 2500]) {
  test('ignored Claude log retains ownership and is not repeatedly opened, size=' + size, async t => {
    const { ledger, file, write } = fixture(t, 'claude')
    write('a', 1)
    write('b', 1, 2)
    const l = ledger({ maxLogBytes: 2000 })
    await l.refresh()
    writeFileSync(file('b'), Buffer.alloc(size))
    write('a', 2, 3)
    for (let round = 0; round < 2; round++) {
      await l.refresh()
      assert.equal(l.sourceState('claude').scanErrors, 0)
      assert.equal(l.sourceState('claude')[size ? 'oversizedLogs' : 'emptyLogs'], 1)
      assert.equal(l.external.get('claude').needsDedupe, false)
      assert.equal(l.allTime('claude').calls, 2)
    }
    write('b', 1, 2)
    await l.refresh()
    assert.equal(l.allTime('claude').calls, 3)
  })
}

test('Antigravity size budget includes the WAL before parsing, even for warm caches', { skip: !sqlite }, async t => {
  const { ledger, write, file } = fixture(t, 'antigravity')
  write('a', 1)
  const l = ledger({ maxDbBytes: statSync(file('a')).size })
  await l.refresh()
  assert.equal(l.allTime('antigravity').calls, 1)
  writeFileSync(file('a') + '-wal', Buffer.alloc(64))
  await l.refresh()
  assert.equal(l.sourceState('antigravity').oversizedLogs, 1)
  assert.equal(l.sourceState('antigravity').scanErrors, 0)
  assert.equal(l.sourceState('antigravity').lostFiles, 0)
  assert.equal(l.allTime('antigravity').calls, 1)
  unlinkSync(file('a') + '-wal')
  await l.refresh()
  assert.equal(l.sourceState('antigravity').oversizedLogs, 0)
})

test('external cache read denial is visible immediately without disabling the DSH cache', { skip: process.getuid?.() === 0 }, async t => {
  const { ledger, cache, write } = fixture(t, 'claude')
  write('a', 1)
  const first = ledger()
  await first.refresh()
  first.dispose()
  chmodSync(cache, 0)
  const next = ledger()
  assert.equal(next.sourceState('all').cacheDenied, true)
  assert.equal(next.sourceState('claude').cacheDenied, true)
  assert.equal(next.sourceState('dsh').cacheDenied, false)
})

for (const seeded of [false, true]) {
  test(`stale saves after a Claude move cannot restore both paths (warm=${seeded})`, async t => {
    const { ledger, write, file } = fixture(t, 'claude')
    write('a', 1, 2)
    if (seeded) {
      const base = ledger()
      await base.refresh()
      base.dispose()
    }
    const stale = ledger()
    await stale.refresh()
    renameSync(file('a'), file('b'))
    const recent = ledger()
    await recent.refresh()
    recent.dispose()
    stale.dispose()
    const warm = ledger()
    assert.equal(warm.allTime('claude').calls, 2)
    await warm.refresh()
    assert.equal(warm.allTime('claude').calls, 2)
  })
}

test('a newer handoff to an already-known Claude copy survives stale shutdown', async t => {
  const { ledger, write, file } = fixture(t, 'claude')
  write('a', 1, 2)
  write('b', 1, 2, 3)
  const initial = ledger()
  await initial.refresh()
  initial.dispose()
  const stale = ledger()
  await stale.refresh()
  unlinkSync(file('a'))
  const current = ledger()
  await current.refresh()
  current.dispose()
  stale.dispose()
  const warm = ledger()
  assert.equal(warm.allTime('claude').calls, 3)
  assert.equal(totalTokens(warm.allTime('claude')), 600)
})

test('first concurrent save retains a deleted file’s unique responses without duplicating the intersection', async t => {
  const { ledger, write, file } = fixture(t, 'claude')
  write('a', 1, 2)
  write('b', 1, 3)
  const early = ledger()
  await early.refresh()
  unlinkSync(file('a'))
  const late = ledger()
  await late.refresh()
  late.dispose()
  early.dispose()
  const warm = ledger()
  assert.equal(totalTokens(warm.allTime('claude')), 600)
  assert.equal(warm.allTime('claude').calls, 3)
  await warm.refresh()
  assert.equal(totalTokens(warm.allTime('claude')), 600)
  assert.equal(warm.allTime('claude').calls, 3)
})

test('restore with an earlier mtime wins over a stale writer on warm load', async t => {
  const { ledger, write, file } = fixture(t, 'claude')
  write('a', 1, 2, 3)
  const stale = ledger()
  await stale.refresh()
  assert.equal(stale.allTime('claude').calls, 3)
  write('a', 1)
  const earlier = new Date(now - 3600_000)
  utimesSync(file('a'), earlier, earlier)
  const fresh = ledger()
  await fresh.refresh()
  assert.equal(fresh.allTime('claude').calls, 1)
  fresh.dispose()
  stale.dispose()
  assert.equal(ledger().allTime('claude').calls, 1)
})

for (const source of ['antigravity', 'claude']) {
  test(source + ': intersecting copies with reversed ID order have identical owners on cold and warm Verify',
    { skip: source === 'antigravity' && !sqlite }, async t => {
      const { ledger, write } = fixture(t, source)
      write('a', 1)
      write('b', 2)
      write('c', 2, 1)
      for (let boot = 0; boot < 3; boot++) {
        const current = ledger()
        const raw = await current.recount(source)
        assert.equal(totalTokens(raw.totals), 300)
        await current.refresh()
        assert.equal(totalTokens(current.allTime(source)), 300)
        for (const recount of [raw, await current.recount(source)]) {
          const cmp = current.compareRecount(recount, source)
          assert.equal(cmp.unexplainedTokens + cmp.unexplainedCalls + cmp.detailMismatches, 0)
        }
        current.dispose()
      }
    })
}

test('a missing Claude owner stays retired when the files that took over vanish too', async t => {
  const { ledger, write, file } = fixture(t, 'claude')
  write('a', 1, 2)
  write('b', 1, 3)
  write('c', 2)
  const current = ledger()
  await current.refresh()
  for (const name of ['a', 'b', 'c']) {
    unlinkSync(file(name))
    await current.refresh()
    assert.equal(totalTokens(current.allTime('claude')), 600)
    assert.equal(current.allTime('claude').calls, 3)
  }
  current.dispose()
  assert.equal(totalTokens(ledger().allTime('claude')), 600)
})

test('a restored Claude path can hand off twice before the next save', async t => {
  const { ledger, write, file } = fixture(t, 'claude')
  write('a', 1, 2)
  write('b', 1, 3)
  write('c', 2)
  const base = ledger()
  await base.refresh()
  base.dispose()
  const current = ledger()
  unlinkSync(file('a'))
  await current.refresh()
  write('a', 1, 2)
  utimesSync(file('a'), new Date(now), new Date(now))
  await current.refresh()
  unlinkSync(file('a'))
  await current.refresh()
  current.dispose()
  const reopened = ledger()
  assert.equal(totalTokens(reopened.allTime('claude')), 600)
  assert.equal(reopened.allTime('claude').calls, 3)
})

for (const source of ['claude', 'antigravity']) {
  for (const reversed of [false, true]) {
    test(source + ': concurrent writers with partially shared responses can lose both raw files, reversed=' + reversed,
      { skip: source === 'antigravity' && !sqlite }, async t => {
        const { ledger, write, file } = fixture(t, source)
        write('a', 1, 2)
        const a = ledger()
        await a.refresh()
        unlinkSync(file('a'))
        write('b', 2, 3)
        const b = ledger()
        await b.refresh()
        unlinkSync(file('b'))
        for (const writer of reversed ? [b, a] : [a, b]) writer.dispose()
        const current = ledger()
        for (const scan of [false, true]) {
          if (scan) await current.refresh()
          assert.equal(totalTokens(current.allTime(source)), 600)
          assert.equal(current.allTime(source).calls, 3)
          assert.equal(current.allCacheCoverage(source).prompt, source === 'claude' ? 0 : 600)
        }
        const cmp = current.compareRecount(await current.recount(source), source)
        assert.equal(cmp.lostTokens, 600)
        assert.equal(cmp.lostCalls, 3)
        assert.equal(current.sourceState().cacheOverlap, false)
      })
  }
}

test('Verify flags an older overlapping cache without inventing the cost of a missing response', async t => {
  const { ledger, write, file, cache } = fixture(t, 'claude')
  write('a', 1, 2)
  const a = ledger()
  await a.refresh()
  a.dispose()
  const archived = JSON.parse(readFileSync(cache)).claude.files[file('a')]
  unlinkSync(file('a'))
  unlinkSync(cache)
  write('b', 2, 3)
  const b = ledger()
  await b.refresh()
  b.dispose()
  const index = JSON.parse(readFileSync(cache))
  index.claude.files[file('a')] = archived
  writeFileSync(cache, JSON.stringify(index))
  unlinkSync(file('b'))
  const current = ledger()
  await current.refresh()
  assert.equal(current.sourceState('all').cacheOverlap, true)
  assert.match(historyNote(current, 'zh-CN', 'claude'), /重复响应/)
  const raw = await current.recount('claude')
  assert.match(verifyLine(current, raw, 'en-US', 'claude'), /overlap/)
  write('a', 1, 2)
  await current.refresh()
  assert.equal(current.sourceState('claude').cacheOverlap, false)
  assert.equal(totalTokens(current.allTime('claude')), 600)
})

test('an intact Codex log can correct a parent prefix from an older parser, even when the new share is partial', async t => {
  const { file, cache, ledger } = fixture(t, 'codex')
  const path = file('child')
  const block = n => ({ input_tokens: 100 * n, cached_input_tokens: 80 * n, output_tokens: 10 * n, total_tokens: 110 * n })
  const event = (i, n, last) => ({
    type: 'event_msg', ordinal: i, timestamp: new Date(now + i).toISOString(),
    payload: { type: 'token_count', info: { total_token_usage: block(n), last_token_usage: last } },
  })
  writeFileSync(path, [
    { type: 'session_meta', payload: { id: 'child', forked_from_id: 'other', subagent_history_start_ordinal: 3 } },
    event(2, 9, block(1)), event(3, 10, null), event(4, 11, block(1)),
  ].map(x => JSON.stringify(x)).join('\n') + '\n')
  const original = ledger()
  await original.refresh()
  original.dispose()

  const disk = JSON.parse(readFileSync(cache, 'utf8'))
  const old = disk.codex.files[path]
  delete old.checksum
  old.parserVersion = 6
  old.partial = false
  old.rawTokens = 1210
  const day = Object.keys(old.days)[0]
  old.totals = old.days[day] = { input: 220, cached: 880, output: 110, cacheWrite: 0, reasoning: 0, calls: 2 }
  old.cacheDays[day] = 2
  old.cachePrompt[day] = 1100
  old.excludedReads = {}
  writeFileSync(cache, JSON.stringify(disk))
  for (const expected of [1210, 220]) {
    const current = ledger()
    assert.equal(totalTokens(current.allTime('codex')), expected)
    await current.refresh()
    assert.equal(totalTokens(current.allTime('codex')), 220)
    assert.equal(current.sourceState('codex').scanErrors, 1)
    current.dispose()
  }
  const saved = JSON.parse(readFileSync(cache, 'utf8')).codex.files[path]
  assert.equal(saved.partial, true)
  assert.equal(saved.rawTokens, 220)
  assert.equal(saved.excludedReads[day], 80)
})

test('Antigravity updates the matching response and keeps the rest until a complete replacement', { skip: !sqlite }, async t => {
  const { ledger, file, write } = fixture(t, 'antigravity')
  write('first', 1, 2)
  const current = ledger()
  await current.refresh()
  unlinkSync(file('first'))
  makeAntigravityDb(sqlite.DatabaseSync, file('left'), {
    cascadeId: 'left',
    responses: [{ rid: 'r-1', input: 100, output: 49 }],
  })
  await current.refresh()
  assert.equal(totalTokens(current.allTime()), 349)
  assert.equal(current.sourceState('antigravity').lostFiles, 1)
  write('right', 2)
  await current.refresh()
  assert.equal(totalTokens(current.allTime()), 349)
  assert.equal(current.sourceState('antigravity').lostFiles, 0)
  const raw = await current.recount('antigravity')
  assert.equal(current.compareRecount(raw, 'antigravity').unexplainedTokens, 0)
  unlinkSync(file('right'))
  unlinkSync(file('left'))
  await current.refresh()
  current.dispose()
  const warm = ledger()
  assert.equal(totalTokens(warm.allTime()), 349)
  assert.equal(warm.allTime().calls, 2)
})

for (const oldFirst of [true, false]) {
  for (const kind of ['same', 'extended', 'split']) {
    test(`Antigravity: first cache save across a ${kind} move, old first=${oldFirst}`, { skip: !sqlite }, async t => {
      const { ledger, file, write } = fixture(t, 'antigravity')
      write('first', 1, 2)
      const old = ledger()
      const next = ledger()
      await old.refresh()
      if (kind === 'split') await next.refresh()
      unlinkSync(file('first'))
      if (kind === 'same') write('new', 1, 2)
      else {
        const split = kind === 'split'
        makeAntigravityDb(sqlite.DatabaseSync, file('new'), {
          cascadeId: split ? 'split' : 'session-first',
          responses: [{ rid: 'r-1', input: 100, output: 49 }, ...(split ? [] : [
            { rid: 'r-2', input: 200, output: 0 }, { rid: 'r-3', input: 300, output: 0 },
          ])],
        })
        if (split) write('right', 2)
      }
      await next.refresh()
      const expected = kind === 'same' ? 300 : kind === 'split' ? 349 : 649
      assert.equal(totalTokens(next.allTime()), expected)
      if (kind !== 'same') {
        unlinkSync(file('new'))
        if (kind === 'split') unlinkSync(file('right'))
        await next.refresh()
      }
      for (const host of oldFirst ? [old, next] : [next, old]) host.dispose()
      const warm = ledger()
      for (const rescan of [false, true]) {
        if (rescan) await warm.refresh()
        assert.equal(totalTokens(warm.allTime()), expected)
        const counts = warm.compareRecount(await warm.recount('antigravity'), 'antigravity')
        assert.equal(counts.unexplainedTokens + counts.unexplainedCalls + counts.detailMismatches, 0)
      }
    })
  }
}

for (const cached of [0, 10]) {
  test(`equal totals keep an explicit cache read of ${cached} when the other writer saw no counters`, async t => {
    const { ledger, file } = fixture(t, 'claude')
    const write = (name, usage) => writeFileSync(file(name), JSON.stringify({
      type: 'assistant', timestamp: now, message: { id: 'same-call', usage: { ...usage, output_tokens: 5 } },
    }) + '\n')
    const first = ledger(), last = ledger()
    write('a', { input_tokens: 100 })
    await first.refresh()
    unlinkSync(file('a'))
    await first.refresh()
    write('b', { input_tokens: 100 - cached, cache_read_input_tokens: cached })
    await last.refresh()
    unlinkSync(file('b'))
    await last.refresh()
    first.dispose()
    last.dispose()
    const warm = ledger()
    await warm.refresh()
    const totals = warm.allTime('claude')
    assert.equal(totalTokens(totals), 105)
    assert.equal(totals.calls, 1)
    assert.equal(totals.cached, cached)
    assert.equal(warm.allCacheCoverage('claude').withCounters, 1)
    assert.equal(warm.allCacheCoverage('claude').prompt, 100)
  })
}

for (const kind of ['live', 'rotated', 'two hosts']) {
  for (const sameCascade of [true, false]) {
    test(`Antigravity takes the final row per response across ${kind} copies, same cascade=${sameCascade}`,
      { skip: !sqlite }, async t => {
        const { ledger, file } = fixture(t, 'antigravity')
        const make = (name, entries) => makeAntigravityDb(sqlite.DatabaseSync, file(name), {
          cascadeId: sameCascade ? 'one-chat' : name,
          responses: entries.map(([rid, output, cached]) => ({ rid, output, cached, input: 500 })),
        })
        make('first', [['one', 80, 1200], ['two', 3, 900]])
        const other = ledger(), current = ledger()
        await current.refresh()
        if (kind !== 'live') unlinkSync(file('first'))
        make('second', [['one', 3, 900], ['two', 180, 1600]])
        if (kind === 'two hosts') {
          await other.refresh()
          other.dispose()
        } else await current.refresh()
        current.dispose()
        const warm = ledger()
        for (const rescan of [false, true]) {
          if (rescan) await warm.refresh()
          const totals = warm.allTime('antigravity')
          assert.equal(totals.calls, 2)
          assert.equal(totals.cached, 2800)
          assert.equal(totals.output, 260)
          assert.equal(totalTokens(totals), 4060)
          assert.equal(warm.allCacheCoverage('antigravity').prompt, 3800)
          const raw = await warm.recount('antigravity')
          const cmp = warm.compareRecount(raw, 'antigravity')
          assert.equal(cmp.unexplainedTokens + cmp.unexplainedCalls + cmp.detailMismatches, 0)
          assert.equal(cmp.lostTokens, kind === 'live' ? 0 : 377)
        }
      })
  }
}

test('partly anonymous copies of one cascade still use a single database', { skip: !sqlite }, async t => {
  const { ledger, file } = fixture(t, 'antigravity')
  for (const name of ['a', 'b']) makeAntigravityDb(sqlite.DatabaseSync, file(name), {
    cascadeId: 'same-chat',
    responses: [{ rid: 'known', input: 20, output: 3 }, { rid: '', input: 70, output: name === 'a' ? 2 : 7 }],
  })
  const current = ledger()
  await current.refresh()
  assert.equal(totalTokens(current.allTime()), 100)
  const raw = await current.recount('antigravity')
  assert.equal(raw.totals.calls, 2)
  assert.equal(current.compareRecount(raw, 'antigravity').unexplainedTokens, 0)
})

test('restoring a partial Antigravity database cannot erase a newer charge from a removed copy', { skip: !sqlite }, async t => {
  const { ledger, file, write } = fixture(t, 'antigravity')
  write('old', 1, 2)
  const first = ledger()
  await first.refresh()
  unlinkSync(file('old'))
  makeAntigravityDb(sqlite.DatabaseSync, file('new'), {
    cascadeId: 'new-chat',
    responses: [{ rid: 'r-1', input: 100, output: 49 }],
  })
  await first.refresh()
  assert.equal(totalTokens(first.allTime()), 349)
  first.dispose()
  unlinkSync(file('new'))
  write('old', 1, 2)
  const warm = ledger()
  await warm.refresh()
  assert.equal(totalTokens(warm.allTime()), 349)
  assert.equal(warm.allTime().calls, 2)
  const fresh = await warm.recount('antigravity')
  const cmp = warm.compareRecount(fresh, 'antigravity')
  assert.equal(cmp.lostTokens, 49)
  assert.equal(cmp.unexplainedTokens, 0)
})
