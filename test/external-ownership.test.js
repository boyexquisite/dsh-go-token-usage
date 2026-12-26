import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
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
