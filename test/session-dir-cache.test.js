// The session-directory name cache (lib/ledger.js `dirNames`) saves one readdir per
// session per poll. Everything that can go wrong with it is a *staleness* bug, so the
// tests here are about what must still be seen and what must never be believed:
//   - an appended log (the directory stamp does not move for an append);
//   - a new generation (the directory stamp does move, but only after 2 s of trust);
//   - a remembered name that is gone (must repair the list, not report a phantom path);
//   - a directory that is not a directory any more (reported, and never cached);
//   - and a fuzz that runs the same mutation sequence against a cached and an uncached
//     ledger, which must never disagree.
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fsp from 'node:fs/promises'
import { UsageLedger } from '../lib/ledger.js'
import { totalTokens } from '../lib/tally.js'

const NOW = Date.now()
const DAY = 24 * 60 * 60 * 1000
/** Older than DIR_MTIME_TRUST_MS so the cached list may be reused. */
const AGED = new Date(NOW - 60_000)

const header = (id) => JSON.stringify({ type: 'session', version: 4, id, createdAt: NOW - 30 * DAY })
const call = (seq, turn, input = 10, cached = 100, output = 5) => JSON.stringify({
  type: 'assistant/message',
  seq,
  time: NOW - (seq % 10) * DAY,
  data: { turn, step: 0, usage: { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: output }, message: { source: { provider: 'p', model: 'm1' } } },
})

function makeHome(ids) {
  const home = mkdtempSync(join(tmpdir(), 'dir-cache-'))
  const dirs = new Map()
  for (const id of ids) {
    const dir = join(home, 'sessions', 'proj', id)
    mkdirSync(dir, { recursive: true })
    dirs.set(id, dir)
    writeFileSync(join(dir, 'session.v4.jsonl'), [header(id), call(1, 1)].join('\n') + '\n')
    utimesSync(dir, AGED, AGED)
  }
  return { home, dirs }
}

const log = (dir, version = 4) => join(dir, `session.v${version}.jsonl`)
const tokens = (ledger) => totalTokens(ledger.allTime())

/** Every aggregate field, so a difference cannot hide in one of them. */
function aggregates(ledger) {
  const entries = (map) => [...map].sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  return JSON.stringify({
    days: entries(ledger.days).map(([k, v]) => [k, { ...v }]),
    sessions: entries(ledger.sessions).map(([k, v]) => [k, { ...v }]),
    sessionTurns: entries(ledger.sessionTurns).map(([k, inner]) => [k, [...inner].sort((a, b) => a[0] - b[0])]),
    models: entries(ledger.modelsByDay).map(([k, inner]) => [k, [...inner].sort()]),
    cacheDays: entries(ledger.cacheDays),
    allCalls: ledger.allCalls,
    allCacheCalls: ledger.allCacheCalls,
    logFiles: ledger.logFiles,
    emptyLogs: ledger.emptyLogs,
    oversizedLogs: ledger.oversizedLogs,
    scanErrors: ledger.scanErrors,
    pending: entries(ledger.pending).map(([k, list]) => [k, list.map((e) => ({ ...e }))]),
  })
}

test('an append is seen even though the directory stamp never moved', async () => {
  const { home, dirs } = makeHome(['session-dc1'])
  try {
    const dir = dirs.get('session-dc1')
    const ledger = new UsageLedger({ home, now: () => Date.now(), saveDebounceMs: 60_000 })
    await ledger.refresh()
    await ledger.refresh() // the name list is cached now
    assert.deepEqual([...ledger.dirNames.keys()], [dir], 'the directory is cached')
    assert.equal(tokens(ledger), 115)

    // An append touches the log, not the directory: only the per-file stat can see it.
    appendFileSync(log(dir), `${call(2, 2)}\n`)
    await ledger.refresh()
    assert.equal(tokens(ledger), 230, 'the appended call is counted')
    assert.equal(ledger.parsedFiles, 1)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a new generation is picked up once the directory is touched', async () => {
  const { home, dirs } = makeHome(['session-dc2'])
  try {
    const dir = dirs.get('session-dc2')
    const ledger = new UsageLedger({ home, now: () => Date.now(), saveDebounceMs: 60_000 })
    await ledger.refresh()
    await ledger.refresh()
    assert.equal(tokens(ledger), 115)

    writeFileSync(log(dir, 5), [header('session-dc2'), call(3, 3, 1, 10, 1)].join('\n') + '\n')
    await ledger.refresh()
    assert.equal(tokens(ledger), 12, 'the generation the engine serves is billed, not the old one')
    assert.equal(ledger.logFiles, 1)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a remembered name that vanished repairs the list instead of reporting a path', async () => {
  const { home, dirs } = makeHome(['session-dc3'])
  try {
    const dir = dirs.get('session-dc3')
    const ledger = new UsageLedger({ home, now: () => Date.now(), saveDebounceMs: 60_000 })
    await ledger.refresh()
    await ledger.refresh()
    const entry = ledger.dirNames.get(dir)
    assert.ok(entry !== undefined)
    // Pretend the cached listing is stale in the way a coarse-mtime filesystem could
    // make it: a name we remember is no longer there.
    entry.names = [...entry.names, 'session.v9.jsonl']
    await ledger.refresh()
    assert.equal(ledger.sourceState().unavailableDirs, 0, 'a stale cached name is not an unreadable path')
    assert.equal(ledger.scanErrors, 0)
    assert.equal(tokens(ledger), 115, 'and the numbers do not move')
    assert.deepEqual(ledger.dirNames.get(dir).names, ['session.v4.jsonl'], 'the cache was replaced by the truth')
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a session directory that is not a directory is reported, then recovers', async () => {
  const { home, dirs } = makeHome(['session-dc4'])
  try {
    const dir = dirs.get('session-dc4')
    const ledger = new UsageLedger({ home, now: () => Date.now(), saveDebounceMs: 60_000 })
    await ledger.refresh()
    const full = tokens(ledger)
    assert.equal(full, 115)

    // A file where the session directory used to be: a path we cannot read, not a
    // deleted history — and the name cache must forget the directory entirely.
    rmSync(dir, { recursive: true, force: true })
    writeFileSync(dir, 'not a directory\n')
    await ledger.refresh()
    assert.equal(ledger.sourceState().unavailableDirs, 1)
    assert.equal(ledger.logFiles, 0)
    assert.equal(tokens(ledger), full, 'the counted history is kept')
    assert.equal(ledger.dirNames.has(dir), false, 'a failure is never cached')

    rmSync(dir, { force: true })
    mkdirSync(dir, { recursive: true })
    writeFileSync(log(dir), [header('session-dc4'), call(1, 1)].join('\n') + '\n')
    utimesSync(dir, AGED, AGED)
    await ledger.refresh()
    assert.equal(ledger.sourceState().unavailableDirs, 0)
    assert.equal(ledger.logFiles, 1)
    assert.equal(tokens(ledger), full)
    ledger.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('fuzz: a cached ledger never disagrees with an uncached one', async () => {
  const homes = [mkdtempSync(join(tmpdir(), 'dir-cache-a-')), mkdtempSync(join(tmpdir(), 'dir-cache-b-'))]
  try {
    const ids = ['session-df1', 'session-df2']
    const setup = (home) => {
      for (const id of ids) {
        const dir = join(home, 'sessions', 'proj', id)
        mkdirSync(dir, { recursive: true })
        writeFileSync(log(dir), [header(id), call(1, 1)].join('\n') + '\n')
        utimesSync(dir, AGED, AGED)
      }
    }
    for (const home of homes) setup(home)
    const cached = new UsageLedger({ home: homes[0], now: () => Date.now(), saveDebounceMs: 60_000 })
    const plain = new UsageLedger({ home: homes[1], now: () => Date.now(), saveDebounceMs: 60_000, dirCache: false })
    await cached.refresh()
    await plain.refresh()

    let seed = 20261212
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    let seq = 2
    for (let round = 0; round < 30; round += 1) {
      const id = ids[Math.floor(rnd() * ids.length)]
      const roll = rnd()
      const apply = (dir) => {
        if (roll < 0.4) appendFileSync(log(dir), `${call(seq++, 1 + Math.floor(rnd() * 4))}\n`)
        else if (roll < 0.6) writeFileSync(log(dir, 5), [header(id), call(1, 1, 2, 20, 2), call(2, 2, 2, 20, 2)].join('\n') + '\n')
        else if (roll < 0.75) truncateSync(log(dir), 0)
        else if (roll < 0.85) {
          try { unlinkSync(log(dir, 5)) } catch { /* not there */ }
        } else utimesSync(dir, AGED, AGED)
      }
      // Reproduce the *same* decision on both homes: pick the mutation first, apply it twice.
      const mutation = roll
      for (const home of homes) {
        const dir = join(home, 'sessions', 'proj', id)
        if (mutation < 0.4) appendFileSync(log(dir), `${call(seq, 2)}\n`)
        else if (mutation < 0.6) writeFileSync(log(dir, 5), [header(id), call(1, 1, 2, 20, 2), call(2, 2, 2, 20, 2)].join('\n') + '\n')
        else if (mutation < 0.75) truncateSync(log(dir), 0)
        else if (mutation < 0.85) { try { unlinkSync(log(dir, 5)) } catch { /* not there */ } }
        else utimesSync(dir, AGED, AGED)
      }
      if (mutation < 0.4) seq += 1
      await cached.refresh()
      await plain.refresh()
      assert.equal(aggregates(cached), aggregates(plain), `round ${round}: cached and uncached scans disagree`)
      assert.equal(cached.sourceState().unavailableDirs, plain.sourceState().unavailableDirs, `round ${round}: unreadable dirs`)
      const totals = cached.allTime()
      for (const key of Object.keys(totals)) assert.ok(Number.isFinite(totals[key]) && totals[key] >= 0, `round ${round}: ${key} left the sane range`)
    }
    // The scenarios above must actually have gone through the cached path.
    assert.ok(cached.dirNames.size > 0)
    cached.dispose()
    plain.dispose()
  } finally {
    for (const home of homes) rmSync(home, { recursive: true, force: true })
  }
})

test('a warm poll spends one readdir per project, not one per session', async () => {
  const { home } = makeHome(['session-dc5', 'session-dc6', 'session-dc7'])
  const realReaddir = fsp.readdir
  let reads = 0
  try {
    fsp.readdir = (...args) => {
      reads += 1
      return realReaddir.apply(fsp, args)
    }
    const count = async (options, rounds) => {
      const ledger = new UsageLedger({ home, now: () => Date.now(), saveDebounceMs: 60_000, ...options })
      await ledger.refresh()
      await ledger.refresh() // warm the name cache
      reads = 0
      for (let i = 0; i < rounds; i += 1) await ledger.refresh()
      ledger.dispose()
      return reads / rounds
    }
    const cached = await count({}, 3)
    const plain = await count({ dirCache: false }, 3)
    // sessions root + the one project dir; without the cache every session dir adds one.
    assert.equal(cached, 2)
    assert.equal(plain, 5)
  } finally {
    fsp.readdir = realReaddir
    rmSync(home, { recursive: true, force: true })
  }
})

test('Verify and manual refresh see new generations despite a stale directory stamp', async t => {
  const id = 'session-coarse'
  const { home, dirs } = makeHome([id])
  const dir = dirs.get(id)
  const ledger = new UsageLedger({ home, now: Date.now, saveDebounceMs: 60_000 })
  t.after(() => { ledger.dispose(); rmSync(home, { recursive: true, force: true }) })
  writeFileSync(log(dir, 5), [header(id), call(1, 1), call(2, 2), ''].join('\n'))
  utimesSync(dir, AGED, AGED)
  await ledger.refresh()
  const stale = ledger.dirNames.get(dir)
  stale.names = ['session.v4.jsonl']
  const counted = await ledger.recount('dsh')
  assert.equal(totalTokens(counted.totals), 230)
  assert.deepEqual(stale.names, ['session.v4.jsonl'], 'an independent recount cannot prime the scan cache')
  await ledger.refresh({ retryFailed: true })
  assert.deepEqual(ledger.dirNames.get(dir).names.sort(), ['session.v4.jsonl', 'session.v5.jsonl'])
  assert.equal(tokens(ledger), 230)
})

test('unsafe generation numbers cannot crowd out a valid session log', async t => {
  const id = 'session-generations'
  const { home, dirs } = makeHome([id])
  const ledger = new UsageLedger({ home, now: Date.now })
  t.after(() => { ledger.dispose(); rmSync(home, { recursive: true, force: true }) })
  for (let i = 0; i < 24; i++) writeFileSync(log(dirs.get(id), '9007199254740992' + i), header(id))
  await ledger.refresh()
  assert.equal(tokens(ledger), 115)
  assert.equal(totalTokens((await ledger.recount()).totals), 115)
})
