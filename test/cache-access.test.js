import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UsageLedger } from '../lib/ledger.js'
import { historyNote } from '../lib/view.js'

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'usage-access-'))
  const cache = join(home, 'cache', 'dsh-go-token-usage')
  const index = join(cache, 'index.json')
  const config = join(cache, 'external-config.json')
  const dir = join(home, 'projects')
  for (const path of [cache, dir, join(home, 'sessions')]) fs.mkdirSync(path, { recursive: true })
  fs.writeFileSync(join(dir, 'log.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: Date.now(), message: { id: 'msg', usage: { input_tokens: 100 } },
  }))
  const instances = []
  const create = (settings = {}) => {
    const ledger = new UsageLedger({
      home, saveDebounceMs: 60_000, ...settings,
      env: { DSH_TOKEN_USAGE_SOURCES: 'claude', DSH_TOKEN_USAGE_CLAUDE_DIR: dir },
    })
    instances.push(ledger)
    return ledger
  }
  t.after(() => {
    for (const ledger of instances) ledger.dispose()
    fs.rmSync(home, { recursive: true, force: true })
  })
  // An unchanged external snapshot does not schedule another write.
  const updateLog = () => fs.appendFileSync(join(dir, 'log.jsonl'), '\n' + JSON.stringify({
    type: 'assistant', timestamp: Date.now(), message: { id: 'follow-up', usage: { input_tokens: 2 } },
  }))
  return { create, home, cache, index, config, updateLog }
}

for (const contents of ['{', '{}', '{"v":99,"consent":"declined","sources":{}}']) {
  test('unrecognized saved choices cannot silently enable environment defaults, ' + contents, async t => {
    const { create, config } = fixture(t)
    fs.writeFileSync(config, contents)
    const ledger = create()
    await ledger.refresh()
    assert.equal(ledger.hasEnabledExternalSources(), false)
    assert.equal(ledger.allTime().calls, 0)
    assert.match(historyNote(ledger, 'en-US'), /settings/)
    const newer = contents.includes('99')
    assert.equal(ledger.setExternalSources({ claude: true }), !newer)
    if (newer) assert.equal(fs.readFileSync(config, 'utf8'), contents)
    else assert.equal(ledger.sourceState().configIssue, '')
    assert.equal(create().hasEnabledExternalSources(), !newer)
  })
}

function otherUser(t, file, method = 'lstatSync') {
  const original = fs[method]
  t.mock.method(fs, method, function(path, ...args) {
    const st = original.call(fs, path, ...args)
    if (path === file && st) st.uid = typeof st.uid === 'bigint' ? st.uid + 1n : st.uid + 1
    return st
  })
}

for (const file of ['index.json', 'external-index.json', 'external-config.json', 'index.json.bak', 'external-index.json.bak', 'directory']) {
  test('readable foreign ' + file + ' stays unchanged even under root', { skip: !process.getuid }, async t => {
    const { create, cache, updateLog } = fixture(t)
    for (let i = 0; i < 2; i++) {
      updateLog()
      const ledger = create()
      ledger.setExternalSources({ claude: true })
      await ledger.refresh()
      ledger.dispose()
    }
    const target = file === 'directory' ? cache : join(cache, file)
    fs.chmodSync(target, file === 'directory' ? 0o755 : 0o644)
    const state = () => {
      const stat = fs.statSync(target)
      return [stat.mode, stat.ctimeMs, stat.isFile() ? fs.readFileSync(target) : fs.readdirSync(target)]
    }
    const before = state()
    updateLog()
    otherUser(t, target, file === 'directory' ? 'statSync' : 'lstatSync')
    const next = create()
    await next.refresh()
    if (file === 'external-config.json' || file === 'directory') {
      assert.equal(next.hasEnabledExternalSources(), false)
      assert.equal(next.setExternalSources({ claude: false }), false)
    }
    next.dispose()
    assert.deepEqual(state(), before)
    assert.ok(next.sourceState().cacheDenied || next.sourceState().configIssue === 'owner')
    assert.equal(fs.readdirSync(cache).some(name => name.endsWith('.tmp')), false)
  })
}

for (const file of ['index.json', 'external-index.json']) {
  test('a supported primary cannot rotate over a newer ' + file + '.bak', async t => {
    const { create, cache, updateLog } = fixture(t)
    const ledger = create()
    await ledger.refresh()
    ledger.dispose()
    updateLog()
    const target = join(cache, file)
    const prior = fs.readFileSync(target)
    const future = '{"v":99,"future":true}'
    fs.writeFileSync(target + '.bak', future)
    const next = create()
    await next.refresh()
    next.dispose()
    assert.equal(fs.readFileSync(target + '.bak', 'utf8'), future)
    assert.deepEqual(fs.readFileSync(target), prior)
    assert.equal(next.sourceState().cacheNewer, true)
  })
}

test('replaced lock cancels the write, and a successful external save keeps the warning', async t => {
  const { create, cache, index } = fixture(t)
  const original = fs.fsyncSync
  let changed = false
  const lock = index + '.lock'
  t.mock.method(fs, 'fsyncSync', function(fd) {
    if (!changed && fs.existsSync(lock)) {
      changed = true
      fs.renameSync(lock, lock + '.held')
      fs.writeFileSync(lock, 'another writer')
    }
    return original.call(fs, fd)
  })
  const ledger = create()
  await ledger.refresh()
  ledger.dispose()
  assert.equal(fs.existsSync(index), false)
  assert.equal(fs.existsSync(join(cache, 'external-index.json')), true)
  assert.equal(fs.readFileSync(lock, 'utf8'), 'another writer')
  assert.equal(ledger.sourceState().cacheLocked, true)
  assert.equal(fs.readdirSync(cache).some(name => name.endsWith('.tmp')), false)
})

test('a background save failure and its recovery reach the panel before the next scan', { timeout: 5000 }, async t => {
  const { create, index } = fixture(t)
  const ledger = create({ externalSources: false, saveDebounceMs: 2 })
  const lock = index + '.lock'
  fs.mkdirSync(lock)
  const notes = []
  const failed = Promise.withResolvers()
  const recovered = Promise.withResolvers()
  const hold = setInterval(() => {}, 1000)
  t.after(() => clearInterval(hold))
  ledger.listen(reason => {
    if (reason !== 'storage') return
    notes.push(historyNote(ledger, 'en-US'))
    if (ledger.sourceState().cacheLocked) failed.resolve()
    else recovered.resolve()
  })
  await ledger.refresh()
  await failed.promise
  fs.rmdirSync(lock)
  await ledger.refresh({ retryFailed: true })
  await recovered.promise
  assert.equal(notes.length, 2)
  assert.notEqual(notes[0], notes[1])
  assert.equal(fs.existsSync(index), true)
})

test('two hosts merge independent client toggles and reload the other host’s choices', async t => {
  const { create, home, config } = fixture(t)
  const left = create(), right = create()
  await right.refresh()
  assert.equal(right.allTime().calls, 1)
  const dir = join(home, 'codex-logs')
  fs.mkdirSync(dir)
  assert.equal(left.setExternalSources({ claude: false, codex: { enabled: true, dir } }), true)
  assert.equal(right.setExternalSources({ antigravity: true }), true)
  const choice = JSON.parse(fs.readFileSync(config, 'utf8'))
  assert.deepEqual(choice.sources.codex, { enabled: true, dir })
  assert.equal(choice.sources.claude.enabled, false)
  assert.equal(choice.sources.antigravity.enabled, true)
  assert.equal(right.allTime().calls, 0)
  await left.refresh()
  assert.deepEqual(left.externalConfig(), right.externalConfig())
  assert.deepEqual(left.externalConfig(), create().externalConfig())
  assert.equal(right.setExternalSources({ codex: false, antigravity: false }), true)
  await left.refresh()
  assert.equal(left.externalConfig().consent, 'declined')
  assert.equal(left.hasEnabledExternalSources(), false)
})

test('a malformed saved path must not grant access to a different default directory', async t => {
  const { create, config } = fixture(t)
  const ledger = create()
  await ledger.refresh()
  assert.equal(ledger.allTime().calls, 1)
  fs.writeFileSync(config, JSON.stringify({ v: 1, consent: 'granted', sources: { claude: { enabled: true, dir: 1 } } }))
  await ledger.refresh()
  assert.equal(ledger.allTime().calls, 0)
  assert.equal(ledger.sourceState().configIssue, 'damaged')
  assert.equal(create().hasEnabledExternalSources(), false)
  assert.equal(ledger.setExternalSources({ claude: true }), true)
  assert.equal(ledger.sourceState().configIssue, '')
  await ledger.refresh()
  assert.equal(ledger.allTime().calls, 1)
})

test('an occupied choices lock leaves changes local until a successful save', async t => {
  const { create, config } = fixture(t)
  const ledger = create()
  const lock = config + '.lock'
  fs.writeFileSync(lock, String(process.pid))
  assert.equal(ledger.setExternalSources({ claude: false }), false)
  await ledger.refresh()
  assert.equal(ledger.hasEnabledExternalSources(), false)
  assert.equal(fs.existsSync(config), false)
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
  fs.unlinkSync(lock)
  assert.equal(ledger.setExternalSources({ codex: true }), true)
  assert.equal(create().externalConfig().sources.claude.enabled, false)
})

for (const file of ['index.json', 'external-index.json', 'external-config.json']) {
  for (const existing of [false, true]) {
    test('a newer ' + file + ' arriving during fsync is retained, existing=' + existing, async t => {
      const { create, cache, updateLog } = fixture(t)
      const target = join(cache, file)
      if (existing) {
        const writer = create()
        writer.setExternalSources({ claude: true })
        await writer.refresh()
        writer.dispose()
      }
      updateLog()
      const original = fs.fsyncSync
      let swapped = false
      const future = '{"v":99,"newChoice":true}'
      t.mock.method(fs, 'fsyncSync', function(fd) {
        if (!swapped && fs.existsSync(target + '.lock')) {
          swapped = true
          fs.writeFileSync(target, future)
        }
        return original.call(fs, fd)
      })
      const ledger = create()
      if (file === 'external-config.json') assert.equal(ledger.setExternalSources({ claude: false }), false)
      await ledger.refresh()
      ledger.dispose()
      assert.equal(swapped, true)
      assert.equal(fs.readFileSync(target, 'utf8'), future)
      assert.equal(fs.readdirSync(cache).some(name => name.endsWith('.tmp') || name.endsWith('.lock')), false)
    })
  }
}

for (const consent of ['declined', null]) {
  test('revoking consent stops active clients immediately and on restart, ' + consent, async t => {
    const { create } = fixture(t)
    const ledger = create()
    await ledger.refresh()
    assert.equal(ledger.allTime().calls, 1)
    assert.ok(ledger.setExternalSources({ consent }))
    assert.equal(ledger.externalConfig().consent, consent)
    assert.equal(ledger.hasEnabledExternalSources(), false)
    assert.equal(ledger.allTime().calls, 0)
    const next = create()
    await next.refresh()
    assert.equal(next.externalConfig().consent, consent)
    assert.equal(next.allTime().calls, 0)
  })
}

const live = (ledger, seq) => ledger.noteLive('session-old', seq, Date.now(),
  { input: seq * 5, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 1 }, 'model', seq, 'provider', 1)

test('a denied DSH index leaves configuration and external history writable', { skip: !process.getuid }, async t => {
  const { create, cache, index, updateLog } = fixture(t)
  const first = create()
  await first.refresh()
  first.dispose()
  const prior = fs.readFileSync(index)
  otherUser(t, index)
  const ledger = create()
  assert.equal(ledger.sourceState('claude').cacheDenied, false)
  assert.equal(ledger.sourceState('dsh').cacheDenied, true)
  assert.equal(ledger.setExternalSources({ codex: false }), true)
  updateLog()
  await ledger.refresh()
  ledger.dispose()
  assert.deepEqual(fs.readFileSync(index), prior)
  assert.equal(create().allTime('claude').calls, 2)
  assert.equal(fs.readdirSync(cache).some(name => name.endsWith('.lock')), false)
})

for (const file of ['index.json', 'external-index.json', 'directory']) {
  test('Refresh recovers retained history and new events after access returns to ' + file, { skip: !process.getuid }, async t => {
    const { create, cache, home } = fixture(t)
    const first = create()
    first.setExternalSources({ claude: true })
    live(first, 1)
    await first.refresh()
    first.dispose()
    fs.unlinkSync(join(home, 'projects', 'log.jsonl'))
    const target = file === 'directory' ? cache : join(cache, file)
    otherUser(t, target, file === 'directory' ? 'statSync' : 'lstatSync')
    const ledger = create()
    live(ledger, 2)
    await ledger.refresh()
    assert.equal(ledger.sourceState().cacheDenied, true)
    t.mock.restoreAll()
    await ledger.refresh({ retryFailed: true })
    assert.equal(ledger.sourceState().cacheDenied, false)
    assert.equal(ledger.allTime('dsh').calls, 2)
    assert.equal(ledger.allTime('dsh').input, 15)
    assert.equal(ledger.allTime('claude').calls, 1)
    assert.equal(ledger.sourceState('claude').lostFiles, 1)
    ledger.dispose()
    const next = create()
    assert.equal(next.allTime().calls, 3)
    assert.equal(next.allTime().input, 115)
  })
}

for (const name of ['index.json', 'external-index.json']) {
  for (const link of [true, false]) {
    test(name + ' stays readable through a failed final rename and can retry, hard links=' + link, async t => {
      const { create, cache, updateLog } = fixture(t)
      const target = join(cache, name)
      const old = create()
      await old.refresh()
      old.dispose()
      const initial = fs.readFileSync(target)
      updateLog()
      const { linkSync, renameSync } = fs
      let attempted = false, interrupted = false
      t.mock.method(fs, 'linkSync', (src, dest) => {
        if (src === target) {
          attempted = true
          if (!link) throw Object.assign(new Error('no hard links'), { code: 'EPERM' })
        }
        return linkSync(src, dest)
      })
      t.mock.method(fs, 'renameSync', (src, dest) => {
        if (dest === target && !interrupted) {
          interrupted = true
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        }
        return renameSync(src, dest)
      })
      const failed = create()
      await failed.refresh()
      failed.dispose()
      assert.ok(attempted && interrupted)
      assert.deepEqual(fs.readFileSync(target), initial)
      assert.equal(failed.sourceState().cacheIssue, 'io')
      const retry = create()
      await retry.refresh({ retryFailed: true })
      retry.dispose()
      assert.equal(retry.sourceState().cacheIssue, '')
      assert.equal(retry.sourceState().cacheLocked, false)
      assert.deepEqual(fs.readFileSync(target + '.bak'), initial)
      assert.equal(create().allTime().calls, 2)
      assert.equal(fs.readdirSync(cache).some(n => n.endsWith('.tmp') || n.endsWith('.lock')), false)
    })
  }
}

test('a primary replaced during backup rotation survives a stale writer', async t => {
  const { create, index, cache } = fixture(t)
  const old = create()
  await old.refresh()
  old.dispose()
  const before = fs.readFileSync(index)
  const { renameSync } = fs
  const future = '{"v":99,"future":true}'
  t.mock.method(fs, 'renameSync', (src, dest) => {
    renameSync(src, dest)
    if (dest === index + '.bak') {
      fs.writeFileSync(index + '.next', future)
      renameSync(index + '.next', index)
    }
  })
  const writer = create()
  await writer.refresh()
  writer.dispose()
  assert.ok(writer.sourceState().cacheLocked)
  assert.deepEqual(fs.readFileSync(index + '.bak'), before)
  assert.equal(fs.readFileSync(index, 'utf8'), future)
  assert.equal(fs.readdirSync(cache).some(n => n.endsWith('.tmp') || n.endsWith('.lock')), false)
})
