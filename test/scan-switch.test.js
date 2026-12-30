import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { zstdCompressSync } from 'node:zlib'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { UsageLedger } from '../lib/ledger.js'
import { emptyExternalRecord, foldExternalEvents, splitLines, streamTextLines } from '../lib/sources/common.js'
import { normalizeUsageEvent, totalTokens } from '../lib/tally.js'

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'scan-switch-'))
  const dir = join(home, 'first'), alt = join(home, 'second'), cod = join(home, 'codex')
  for (const root of [dir, alt, cod, join(home, 'sessions')]) fs.mkdirSync(root)
  const write = (root, row) => fs.writeFileSync(join(root, 'one.jsonl'), JSON.stringify({ timestamp: Date.now(), ...row }) + '\n')
  for (const [root, amount] of [[dir, 100], [alt, 200]]) {
    write(root, { type: 'assistant', message: { id: 'm' + amount, model: 'Claude', usage: { input_tokens: amount } } })
  }
  write(cod, { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 80, output_tokens: 0 } } } })
  const opts = { home, externalSources: { claude: { enabled: true, dir }, codex: { enabled: false, dir: cod } } }
  const ledger = new UsageLedger(opts)
  t.after(() => {
    ledger.dispose()
    fs.rmSync(home, { recursive: true, force: true })
  })
  return { ledger, dir, alt, opts }
}

for (const action of ['disable', 'change directory', 'enable Codex', 'cancel Verify', 'disable during Verify']) {
  test('while discovering Claude files, ' + action, async t => {
    const { ledger, dir, alt } = fixture(t)
    const cancel = new AbortController()
    const { open, readdir } = fsp
    let opens = 0, switched = false
    t.mock.method(fsp, 'readdir', async (path, ...args) => {
      const listing = await readdir(path, ...args)
      if (path === dir && !switched) {
        switched = true
        if (action === 'cancel Verify') cancel.abort()
        else if (action === 'enable Codex') ledger.setExternalSources({ codex: true })
        else if (action === 'change directory') ledger.setExternalSources({ claude: { dir: alt } })
        else ledger.setExternalSources({ claude: false })
      }
      return listing
    })
    t.mock.method(fsp, 'open', (file, ...args) => {
      if (file === join(dir, 'one.jsonl')) opens++
      return open(file, ...args)
    })
    if (action.includes('Verify')) {
      const result = await ledger.recount('claude', cancel.signal)
      assert.equal(result.totals.calls, 0)
    } else {
      await ledger.refresh()
    }
    assert.ok(switched)
    assert.equal(opens, action === 'enable Codex' ? 1 : 0)
    assert.equal(totalTokens(ledger.allTime()), action === 'enable Codex' ? 180 : action === 'change directory' ? 200 : 0)
  })
}

test('only oversized rows spend the discard budget, including a row split across chunks', async () => {
  const options = { maxLineBytes: 3, maxOversizedBytes: 8 }
  const chunks = [Buffer.from('abc\n1234\ndef\n56'), Buffer.from('78\nghi\n')]
  assert.deepEqual(await Array.fromAsync(splitLines(chunks, options)), ['abc', 'def', 'ghi'])
  async function* runaway() {
    yield Buffer.from('1234\nabc\n56')
    yield Buffer.from('789')
    assert.fail('must stop before reading another chunk of an unterminated row')
  }
  await assert.rejects(Array.fromAsync(splitLines(runaway(), options)), /oversized log lines/)
})

test('log scans stop at the opening file size and enforce the discard budget on disk', async t => {
  const { dir } = fixture(t)
  const file = join(dir, 'snapshot.jsonl')
  fs.writeFileSync(file, 'abc\ndef\n')
  const options = { rootDir: dir, maxLogBytes: Infinity, maxLineBytes: 3, maxOversizedBytes: 4 }
  const lines = streamTextLines(file, options)
  assert.equal((await lines.next()).value, 'abc')
  fs.appendFileSync(file, '12345')
  assert.deepEqual(await Array.fromAsync(lines), ['def'])
  await assert.rejects(Array.fromAsync(streamTextLines(file, options)), /oversized log lines/)
})

test('a cancelled log read stops even in a buffered chunk and closes the file', async t => {
  const { dir } = fixture(t)
  const file = join(dir, 'long.jsonl')
  fs.writeFileSync(file, 'one\ntwo\n'.repeat(32_000))
  const controller = new AbortController()
  const { open } = fsp
  let handle
  t.mock.method(fsp, 'open', async (...args) => (handle = await open(...args)))
  const lines = streamTextLines(file, { rootDir: dir, maxLogBytes: 1_000_000, signal: controller.signal })
  assert.equal((await lines.next()).value, 'one')
  controller.abort()
  await assert.rejects(lines.next(), { name: 'AbortError' })
  assert.equal(handle.fd, -1)
})

test('an interrupted scan cannot publish or persist half a new snapshot', async t => {
  const { ledger, dir, opts } = fixture(t)
  await ledger.refresh()
  const row = id => JSON.stringify({
    type: 'assistant', timestamp: Date.now(), message: { id, usage: { input_tokens: 200 } },
  }) + '\n'
  fs.writeFileSync(join(dir, 'one.jsonl'), row('new1'))
  fs.writeFileSync(join(dir, 'two.jsonl'), row('new2'))
  const { open } = fsp
  t.mock.method(fsp, 'open', (file, ...args) => {
    if (file === join(dir, 'two.jsonl')) ledger.setExternalSources({ claude: false })
    return open(file, ...args)
  })
  await ledger.refresh()
  assert.equal(totalTokens(ledger.allTime()), 0)
  ledger.dispose()
  fs.rmSync(dir, { recursive: true })
  const next = new UsageLedger(opts)
  t.after(() => next.dispose())
  assert.equal(totalTokens(next.allTime('claude')), 100)
})

for (const initiallyEnabled of [false, true]) {
  test('re-enable Claude with another client active and a newer cache from another writer, initially ' + initiallyEnabled, async t => {
    const { ledger, dir, opts } = fixture(t)
    await ledger.refresh()
    ledger.dispose()
    const sources = { claude: { enabled: initiallyEnabled, dir }, codex: { ...opts.externalSources.codex, enabled: true } }
    const reader = new UsageLedger({ ...opts, externalSources: sources })
    t.after(() => reader.dispose())
    if (initiallyEnabled) reader.setExternalSources({ claude: false })
    else assert.equal(reader.external.get('claude').records.size, 0)
    const writer = new UsageLedger(opts)
    const file = join(dir, 'one.jsonl')
    const row = { type: 'assistant', timestamp: Date.now(), message: { id: 'second', usage: { input_tokens: 100 } } }
    fs.appendFileSync(file, JSON.stringify(row) + '\n')
    await writer.refresh()
    writer.dispose()
    fs.unlinkSync(file)
    reader.setExternalSources({ claude: true })
    assert.equal(totalTokens(reader.allTime('claude')), 200)
    await reader.refresh()
    assert.equal(totalTokens(reader.allTime()), 280)
  })
}

test('manual refresh retries a transient open failure without waiting for a file change', async t => {
  const { ledger, dir } = fixture(t)
  const { open } = fsp
  const file = join(dir, 'one.jsonl')
  let attempts = 0
  t.mock.method(fsp, 'open', (path, ...args) => {
    if (path === file && ++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    return open(path, ...args)
  })
  await ledger.refresh()
  assert.equal(ledger.sourceState('claude').scanErrors, 1)
  await ledger.refresh()
  assert.equal(attempts, 1)
  await ledger.refresh({ retryFailed: true })
  assert.equal(attempts, 2)
  assert.equal(ledger.sourceState('claude').scanErrors, 0)
  assert.equal(totalTokens(ledger.allTime()), 100)
})

for (const action of ['dispose', 'toggle', 'refresh']) {
  test('DSH publishes a whole scan if another action interrupts it, action ' + action, async t => {
    const home = fs.mkdtempSync(join(tmpdir(), 'usage-atomic-scan-'))
    const dirs = ['a', 'b', 'c', 'd'].map(name => join(home, 'sessions', 'project', 'session-' + name))
    for (const dir of dirs) fs.mkdirSync(dir, { recursive: true })
    const write = amount => dirs.forEach((dir, i) => {
      const row = { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: amount } } }
      const header = { type: 'session', id: 'session-' + i, createdAt: Date.now() }
      fs.writeFileSync(join(dir, 'session.v4.jsonl'), JSON.stringify(header) + '\n' + JSON.stringify(row) + '\n')
    })
    const opts = { home, externalSources: false }
    const ledger = new UsageLedger(opts)
    t.after(() => { ledger.dispose(); fs.rmSync(home, { recursive: true, force: true }) })
    const tokens = l => totalTokens(l.allTime())
    write(100)
    await ledger.refresh()
    write(2100)
    const { open } = fsp
    let seen = 0
    let during
    let manual
    t.mock.method(fsp, 'open', (file, ...args) => {
      if (String(file).endsWith('.jsonl') && ++seen === 3) {
        if (action === 'dispose') ledger.dispose()
        if (action === 'toggle') ledger.setExternalSources({ claude: false })
        if (action === 'refresh') {
          write(44444)
          manual = Promise.all([ledger.refresh({ retryFailed: true }), ledger.refresh({ retryFailed: true })])
        }
        during = tokens(ledger)
      }
      return open(file, ...args)
    })
    await ledger.refresh()
    await manual
    assert.equal(during, 400)
    const total = action === 'refresh' ? 177776 : action === 'toggle' ? 8400 : 400
    assert.equal(tokens(ledger), total)
    if (action === 'refresh') assert.equal(seen, 8, 'two taps require only one follow-up scan')
    ledger.dispose()
    const warm = new UsageLedger(opts)
    try { assert.equal(tokens(warm), total) } finally { warm.dispose() }
  })
}

for (const ext of ['.jsonl', '.jsonl.zstd']) {
  test('a short read ending on a full record cannot silently commit a prefix, ' + ext, async t => {
    const { ledger, opts } = fixture(t)
    const dir = join(opts.home, 'sessions', 'project', 'session-truncated')
    fs.mkdirSync(dir, { recursive: true })
    const file = join(dir, 'session.v4' + ext)
    const lines = [
      { type: 'session', id: 'session-truncated', createdAt: Date.now() },
      ...[1, 2].map(seq => ({ type: 'assistant/message', seq, data: { turn: seq, step: 0, usage: { inputTokens: 80 } } })),
    ].map(row => {
      const data = Buffer.from(JSON.stringify(row) + '\n')
      return ext === '.jsonl' ? data : zstdCompressSync(data)
    })
    const full = Buffer.concat(lines)
    fs.writeFileSync(file, full)
    const { open } = fsp
    let truncate = true
    t.mock.method(fsp, 'open', async (path, ...args) => {
      const handle = await open(path, ...args)
      if (path === file && truncate) {
        const stat = handle.stat.bind(handle)
        handle.stat = async () => {
          const before = await stat()
          fs.truncateSync(file, full.length - lines.at(-1).length)
          truncate = false
          return before
        }
      }
      return handle
    })
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime('dsh')), 0)
    assert.equal(ledger.sourceState('dsh').scanErrors, 1)
    fs.writeFileSync(file, full)
    await ledger.refresh()
    assert.equal(totalTokens(ledger.allTime('dsh')), 160)
    assert.equal(ledger.sourceState('dsh').scanErrors, 0)
  })
}

test('a large fold yields to a cancellation before committing its last batch', async () => {
  const cancel = new AbortController()
  const events = Array(20_000).fill(normalizeUsageEvent({ source: 'claude', input: 3 }))
  const rec = emptyExternalRecord('claude')
  setImmediate(() => cancel.abort())
  await assert.rejects(foldExternalEvents(rec, events, Date.now(), cancel.signal), { name: 'AbortError' })
  assert.ok(rec.eventCount > 0 && rec.eventCount < events.length)
})

test('one read per shared file on first scan, none on an unchanged restart, full reads for Verify', async t => {
  const { ledger, dir, opts } = fixture(t)
  const one = join(dir, 'one.jsonl'), two = join(dir, 'two.jsonl')
  fs.writeFileSync(two, JSON.stringify({
    type: 'assistant', timestamp: Date.now() + 1, message: { id: 'm100', usage: { output_tokens: 50 } },
  }))
  const { open } = fsp
  const opened = []
  t.mock.method(fsp, 'open', (file, ...args) => {
    if (file === one || file === two) opened.push(file)
    return open(file, ...args)
  })
  await ledger.refresh()
  assert.deepEqual(opened.splice(0).sort(), [one, two])
  assert.equal(totalTokens(ledger.allTime()), 150)
  ledger.dispose()
  const index = ledger.externalCacheFile
  const before = fs.statSync(index, { bigint: true })
  const next = new UsageLedger(opts)
  t.after(() => next.dispose())
  await next.refresh()
  assert.deepEqual(opened, [])
  assert.equal(totalTokens(next.allTime()), 150)
  const result = await next.recount('claude')
  assert.equal(totalTokens(result.totals), 150)
  assert.deepEqual([...new Set(opened)].sort(), [one, two])
  next.dispose()
  const after = fs.statSync(index, { bigint: true })
  assert.equal(before.ctimeNs, after.ctimeNs)
  const data = JSON.parse(fs.readFileSync(index))
  delete data.claude.files[two]
  fs.writeFileSync(index, JSON.stringify(data))
  const repaired = new UsageLedger(opts)
  t.after(() => repaired.dispose())
  await repaired.refresh()
  assert.equal(totalTokens(repaired.allTime()), 150)
})

test('file summaries track disappearance, reappearance, switching directories and live timestamps', async t => {
  const { ledger, dir, alt } = fixture(t)
  await ledger.refresh()
  const original = ledger.meta('claude')
  assert.equal(original.files, 1)
  assert.equal(ledger.clientStates().claude.lostFiles, 0)
  const log = join(dir, 'one.jsonl')
  const saved = fs.readFileSync(log)
  fs.unlinkSync(log)
  await ledger.refresh()
  const status = ledger.sourceState('claude')
  assert.equal(totalTokens(status.lostTotals), 100)
  status.lostTotals.input = 700
  assert.equal(totalTokens(ledger.sourceState().lostTotals), 100)
  assert.equal(ledger.clientStates().claude.lostFiles, 1)
  ledger.setExternalSources({ claude: { dir: alt } })
  assert.equal(ledger.meta().files, 0)
  assert.equal(ledger.sourceState().lostFiles, 0)
  await ledger.refresh()
  assert.equal(ledger.meta().files, 1)
  ledger.setExternalSources({ claude: { dir } })
  fs.writeFileSync(log, saved)
  await ledger.refresh()
  assert.equal(ledger.sourceState().lostFiles, 0)
  assert.equal(ledger.meta().newest, original.newest)
  ledger.noteLive('abc', 1, original.newest + 1200, {
    input: 10, cached: 5, output: 2, calls: 1, reasoning: 1, cacheWrite: 0,
  }, 'test', 1, 'provider', 1, true)
  assert.equal(ledger.meta().newest, original.newest + 1200)
  assert.equal(ledger.meta('claude').newest, original.newest)
})

test('normal polling retries temporary open failures for all log formats without reopening bad data', async t => {
  const { ledger, dir, opts } = fixture(t)
  const dsh = join(opts.home, 'sessions', 'project', 'session-a')
  fs.mkdirSync(dsh, { recursive: true })
  const header = { type: 'session', id: 'session-a', createdAt: Date.now() }
  const row = { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 55 } } }
  const file = join(dsh, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n' + JSON.stringify(row) + '\n')))
  const permanent = join(dir, 'denied.jsonl')
  fs.writeFileSync(permanent, '{}\n')
  const errors = new Map([
    [file, 'EMFILE'], [join(dir, 'one.jsonl'), 'EAGAIN'], [permanent, 'EACCES'],
    [join(opts.externalSources.codex.dir, 'one.jsonl'), 'EBUSY'],
  ])
  const attempts = new Map()
  const { open } = fsp
  t.mock.method(fsp, 'open', (file, ...args) => {
    const code = errors.get(file)
    if (code) {
      const count = (attempts.get(file) ?? 0) + 1
      attempts.set(file, count)
      if (count === 1 || code === 'EACCES') throw Object.assign(new Error(code), { code })
    }
    return open(file, ...args)
  })
  let clock = 1
  t.mock.method(performance, 'now', () => clock)
  ledger.setExternalSources({ codex: true })
  await ledger.refresh()
  assert.equal(totalTokens(ledger.allTime()), 0)
  assert.equal(attempts.size, 4)
  await ledger.refresh()
  assert.deepEqual([...attempts.values()], [1, 1, 1, 1])
  clock += 20_000
  await ledger.refresh()
  assert.equal(totalTokens(ledger.allTime()), 235)
  for (const path of errors.keys()) assert.equal(attempts.get(path), path === permanent ? 1 : 2)
})

for (const deferred of [false, true]) {
  test('a newly enabled client joins the last scan notification, deferred=' + deferred, async t => {
    const { ledger } = fixture(t)
    let second, calls = 0
    const start = () => {
      ledger.setExternalSources({ codex: true })
      second = ledger.refresh()
    }
    ledger.listen(reason => {
      if (reason !== 'scan' || ++calls !== 1) return
      if (deferred) queueMicrotask(start)
      else start()
    })
    await ledger.refresh()
    await second
    assert.equal(ledger.awaitingScan(), false)
    assert.equal(calls, 2)
    assert.equal(totalTokens(ledger.allTime()), 180)
  })
}
