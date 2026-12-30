// Host half: the panel/strip/turn-note feeds and the tap actions, driven through a
// fake dsh-go bridge. This is where locale leaks, the deferred image export and
// the per-scope image cache are caught.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, appendFileSync, existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { apply } from '../lib/index.js'
import { bindPanel } from './panel-bindings.js'
import { UsageLedger } from '../lib/ledger.js'
import { canRender } from '../lib/render.js'
import { resolveExecutable } from '../lib/exec.js'

const NOW = Date.now()
const z = (lines) => zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
const header = (id) => JSON.stringify({ type: 'session', version: 4, id, createdAt: NOW, cwd: '/p' })
const call = (seq, turn, input, cached, output, provider = 'deepseek-account') =>
  JSON.stringify({
    type: 'assistant/message', seq, time: NOW,
    data: { turn, step: seq, usage: { inputTokens: input, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: output }, message: { source: { provider, model: 'm1' } } },
  })
// A relay that does not report cache counters at all (fields absent, not zero).
const relayCall = (seq, turn, input, output) =>
  JSON.stringify({
    type: 'assistant/message', seq, time: NOW,
    data: { turn, step: seq, usage: { inputTokens: input, outputTokens: output }, message: { source: { provider: 'custom-relay', model: 'm1' } } },
  })

function setup(options = {}, refresh = undefined) {
  const home = mkdtempSync(join(tmpdir(), 'host-'))
  const imageDir = mkdtempSync(join(tmpdir(), 'host-img-'))
  for (const [id, lines] of [
    ['session-aaa', [header('session-aaa'), call(1, 1, 10, 900, 5), call(2, 2, 20, 1800, 6)]],
    ['session-bbb', [header('session-bbb'), relayCall(1, 1, 100, 10)]],
  ]) {
    const dir = join(home, 'sessions', 'proj', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), z(lines))
  }
  const handlers = {}
  const captures = {}
  const ctx = {
    on: (name, fn) => { handlers[name] = fn },
    effect: (fn) => { ctx._dispose = fn() },
    inject: (deps, fn) => fn(ctx),
  }
  ctx.dshGo = {
    refresh,
    panel: (id, def) => { (captures.panels ??= {})[id] = def },
    strip: (id, feed) => { captures.strip = feed },
    turnNote: (id, feed) => { captures.turnNote = feed },
  }
  apply(ctx, { home, imageDir, ...options })
  return { home, imageDir, ctx, captures, handlers }
}

const pull = (feed, scope, locale) => {
  let data
  const off = feed(scope, (next) => { data = next }, { locale })
  off()
  return data
}

test('panel, strip and turn notes render in both locales', async () => {
  const { home, imageDir, ctx, captures } = setup()
  await new Promise((resolve) => setTimeout(resolve, 250))
  try {
    const zh = pull(captures.panels.usage.data, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.match(zh.updated, /^(已更新 |\d{2}\/\d{2} \d{2}:\d{2})/)
    assert.equal(zh.lastVerify, '未核对')
    const en = pull(captures.panels.usage.data, { sessionId: 'session-aaa' }, 'en-US')
    assert.match(en.updated, /^(Updated |\d{2}\/\d{2} \d{2}:\d{2})/)
    assert.equal(en.lastVerify, 'Not verified')
    const relay = pull(captures.panels.usage.data, { sessionId: 'session-bbb' }, 'en-US')
    assert.equal(relay.session.hit, '—')
    const strip = pull(captures.strip, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.ok([...strip.text].length <= 24)
    const notes = pull(captures.turnNote, { sessionId: 'session-aaa' }, 'en-US')
    for (const note of Object.values(notes)) assert.ok([...note.text].length <= 16, note.text)
    ctx._dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
  }
})

test('refresh and verify actions answer in the requested locale', async () => {
  const { home, imageDir, ctx, captures } = setup()
  await new Promise((resolve) => setTimeout(resolve, 250))
  try {
    const refresh = captures.panels.usage.actions.refresh({}, { locale: 'en-US' })
    assert.ok(refresh.pending && refresh.result)
    assert.deepEqual(await refresh.result(), { toast: 'Refreshed' })
    // The engine appended a call after the last scan. Verify refreshes first, so
    // the fresh comparison is consistent instead of a fake "diff" on stale rows.
    appendFileSync(
      join(home, 'sessions', 'proj', 'session-aaa', 'session.v4.jsonl.zstd'),
      z([call(3, 3, 30, 2700, 7)]),
    )
    const verify = captures.panels.usage.actions.verify({}, { locale: 'en-US' })
    const effects = await verify.result()
    assert.match(effects[0].text, /^Verified · /)
    assert.ok([...effects[0].text].length <= 40)
    assert.equal(effects[1].data.lastVerify, effects[0].text)
    assert.match(pull(captures.panels.usage.data, {}, 'zh-CN').lastVerify, /^核对：一致/)
    assert.equal(pull(captures.panels.usage.data, {}, 'en-US').lastVerify, effects[0].text)
    ctx._dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
  }
})

test('image export is deferred and stays scoped to its chat', { skip: !canRender() && 'host has no python3 + Pillow' }, async () => {
  const { home, imageDir, ctx, captures } = setup()
  await new Promise((resolve) => setTimeout(resolve, 250))
  try {
    const exported = captures.panels.usage.actions.export({ sessionId: 'session-aaa' }, { locale: 'zh-CN' })
    assert.ok(exported.pending && exported.result, 'slow work must use the deferred effect')
    const effects = await exported.result()
    const patch = effects.find((effect) => effect.type === 'patch')
    assert.match(patch.data.imageSrc, /^asset:usage-\d{8}-\d{6}-[a-z0-9]+\.png$/)
    const files = readdirSync(imageDir).filter((name) => name.endsWith('.png'))
    assert.equal(files.length, 1)
    const mine = pull(captures.panels.usage.data, { sessionId: 'session-aaa' }, 'zh-CN')
    assert.equal(mine.imageSrc, patch.data.imageSrc, 'this chat shows its own card')
    const other = pull(captures.panels.usage.data, { sessionId: 'session-bbb' }, 'zh-CN')
    assert.equal(other.imageSrc, 'asset:placeholder.png', 'another chat keeps the placeholder')
    ctx._dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
  }
})

test('deferred actions stop as soon as the bridge aborts', async () => {
  const { home, imageDir, ctx, captures } = setup()
  await new Promise((resolve) => setTimeout(resolve, 250))
  try {
    const aborted = new AbortController()
    aborted.abort()
    const refresh = captures.panels.usage.actions.refresh({}, { locale: 'en-US' })
    assert.deepEqual(await refresh.result(aborted.signal), [], 'aborted refresh returns nothing')
    const verify = captures.panels.usage.actions.verify({}, { locale: 'en-US' })
    assert.deepEqual(await verify.result(aborted.signal), [], 'aborted verify returns nothing')
    const before = readdirSync(imageDir).filter((name) => name.endsWith('.png')).length
    const exported = captures.panels.usage.actions.export({ sessionId: 'session-aaa' }, { locale: 'en-US' })
    assert.deepEqual(await exported.result(aborted.signal), [], 'aborted export returns nothing')
    assert.equal(readdirSync(imageDir).filter((name) => name.endsWith('.png')).length, before, 'aborted export must not render a card')
    const panel = pull(captures.panels.usage.data, { sessionId: 'session-aaa' }, 'en-US')
    assert.equal(panel.lastVerify, 'Not verified', 'aborted verify must not store a result')
  } finally {
    ctx._dispose()
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
  }
})

test('abort during image rendering kills the Python child and removes partial output', { skip: !canRender() && 'host has no python3 + Pillow' }, () => {
  const { home, imageDir } = setup()
  const tools = mkdtempSync(join(tmpdir(), 'host-abort-'))
  const pidFile = join(tools, 'renderer.pid')
  const wrapper = join(tools, 'python-wrapper.sh')
  try {
    const python = resolveExecutable('python3') ?? 'python3'
    // Publish the pid file atomically: the polling test must never observe the
    // file after open() but before the pid is flushed. An empty file parses as
    // pid 0, and process.kill(0, 0) succeeds, producing a false leak report.
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "-c" ]; then exec ${JSON.stringify(python)} "$@"; fi\nexec ${JSON.stringify(python)} -c 'import os,time; p=os.environ["AUDIT_RENDER_PID"]; t=p+".tmp"; f=open(t,"w"); f.write(str(os.getpid())); f.close(); os.replace(t,p); time.sleep(30)' "$@"\n`, { mode: 0o755 })
    const indexUrl = new URL('../lib/index.js', import.meta.url).href
    const code = `
      import { existsSync, readFileSync, readdirSync } from 'node:fs';
      const { apply } = await import(${JSON.stringify(indexUrl)});
      const captures = { panels: {} };
      const ctx = { on() {}, effect(fn) { ctx.dispose = fn() }, inject(deps, fn) { fn(ctx) } };
      ctx.dshGo = { panel(id, def) { captures.panels[id] = def }, strip() {}, turnNote() {} };
      apply(ctx, { home: ${JSON.stringify(home)}, imageDir: ${JSON.stringify(imageDir)} });
      await new Promise((resolve) => setTimeout(resolve, 250));
      const before = readdirSync(${JSON.stringify(imageDir)}).filter((name) => name.endsWith('.png')).length;
      const controller = new AbortController();
      const action = captures.panels.usage.actions.export({ sessionId: 'session-aaa' }, { locale: 'zh-CN' });
      const pending = action.result(controller.signal);
      let ready = false;
      for (let i = 0; i < 500; i++) {
        if (existsSync(${JSON.stringify(pidFile)})) { ready = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (!ready) throw new Error('renderer did not start');
      const pid = Number(readFileSync(${JSON.stringify(pidFile)}, 'utf8').trim());
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('renderer pid is not a positive integer');
      controller.abort();
      const effects = await pending;
      if (JSON.stringify(effects) !== '[]') throw new Error('aborted export returned effects');
      let alive = true;
      for (let i = 0; i < 100 && alive; i++) {
        try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') alive = false; else throw error }
        if (alive) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (alive) throw new Error('renderer survived abort');
      const after = readdirSync(${JSON.stringify(imageDir)}).filter((name) => name.endsWith('.png')).length;
      if (after !== before) throw new Error('aborted export left a PNG');
      ctx.dispose();
      console.log('mid-render abort cleaned child and output');
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, DSH_TOKEN_USAGE_PYTHON: wrapper, AUDIT_RENDER_PID: pidFile },
    })
    assert.match(out, /cleaned child/)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
    rmSync(tools, { recursive: true, force: true })
  }
})

test('the image cache keeps at most 8 chats and drops files that are gone', { skip: !canRender() && 'host has no python3 + Pillow' }, async () => {
  const { home, imageDir, ctx, captures } = setup()
  try {
    const ids = []
    for (let i = 0; i < 10; i += 1) {
      const id = `session-${String(i).padStart(3, '0')}`
      ids.push(id)
      const dir = join(home, 'sessions', 'proj', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), z([header(id), call(1, 1, 10, 900, 5)]))
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
    const srcs = []
    for (const id of ids) {
      const exported = captures.panels.usage.actions.export({ sessionId: id }, { locale: 'zh-CN' })
      const effects = await exported.result()
      const patch = effects.find((effect) => effect.type === 'patch')
      srcs.push(patch.data.imageSrc)
      assert.match(patch.data.imageSrc, /^asset:usage-\d{8}-\d{6}-[a-z0-9]+\.png$/)
    }
    for (const id of ids.slice(2)) {
      const mine = pull(captures.panels.usage.data, { sessionId: id }, 'zh-CN')
      assert.notEqual(mine.imageSrc, 'asset:placeholder.png', `${id} should still show its card`)
    }
    for (const id of ids.slice(0, 2)) {
      const evicted = pull(captures.panels.usage.data, { sessionId: id }, 'zh-CN')
      assert.equal(evicted.imageSrc, 'asset:placeholder.png', `${id} must fall off the 8-entry cache`)
    }
    const newest = ids[ids.length - 1]
    rmSync(join(imageDir, srcs[srcs.length - 1].slice('asset:'.length)))
    const gone = pull(captures.panels.usage.data, { sessionId: newest }, 'zh-CN')
    assert.equal(gone.imageSrc, 'asset:placeholder.png', 'a deleted card file falls back to the placeholder')
  } finally {
    ctx._dispose()
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
  }
})

async function multiClientPanel(t, refresh) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-clients-'))
  const env = { CLAUDE_CONFIG_DIR: dir, CODEX_HOME: dir, ANTIGRAVITY_APP_DATA_DIR: dir }
  const { home, imageDir, ctx, captures, handlers } = setup({
    env, externalSources: {
      claude: { enabled: true, dir },
      codex: { enabled: true, dir: join(dir, 'absent') },
    },
  }, refresh)
  t.after(() => {
    ctx._dispose()
    for (const root of [dir, home, imageDir]) rmSync(root, { recursive: true, force: true })
  })
  const panel = captures.panels.usage
  const scope = { sessionId: 'session-aaa' }
  const act = (id, value) => panel.actions[id](scope, { value, locale: 'en-US' })
  await act('refresh').result()
  return { panel, scope, act, ctx, imageDir, dir, captures, handlers }
}

test('client changes invalidate aggregate and single-client verification, including disable/re-enable', async t => {
  const { panel, scope, act, ctx } = await multiClientPanel(t)
  const aggregate = act('verify').result()
  act('toggle-claude')
  act('toggle-claude')
  assert.deepEqual(await aggregate, [])
  act('filter', 'claude')
  const client = act('verify').result()
  act('disable-external')
  act('enable-external')
  assert.deepEqual(await client, [])
  act('filter', 'claude')
  assert.equal(pull(panel.data, scope, 'en-US').lastVerify, 'Not verified')
  const disposed = act('verify').result()
  ctx._dispose()
  assert.deepEqual(await disposed, [])
})

test('all panel feeds see cleared results synchronously and the fallback filter stays dynamic', async t => {
  const { panel, scope, act } = await multiClientPanel(t)
  act('filter', 'claude')
  const other = { sessionId: 'session-bbb' }
  panel.actions.filter(other, { value: 'claude' })
  await act('verify').result()
  let latest
  const off = panel.data(other, data => { latest = data }, { locale: 'en-US' })
  t.after(off)
  assert.notEqual(latest.lastVerify, 'Not verified')
  act('toggle-claude')
  assert.equal(latest.lastVerify, 'Not verified')
  act('toggle-claude')
  await act('refresh').result()
  assert.equal(latest.selectedSource, 'all')
  assert.equal(pull(panel.data, scope, 'en-US').selectedSource, 'all')
  act('filter', 'claude')
  await act('verify').result()
  act('disable-external')
  act('enable-external')
  act('filter', 'claude')
  assert.equal(pull(panel.data, scope, 'en-US').lastVerify, 'Not verified')
})

test('changing clients cancels both queued and started image exports', async t => {
  const { act, imageDir, panel, scope } = await multiClientPanel(t)
  act('filter', 'claude')
  const queued = act('export')
  const started = act('export').result()
  act('toggle-claude')
  act('toggle-claude')
  assert.deepEqual(await started, [])
  assert.deepEqual(await queued.result(), [])
  assert.deepEqual(readdirSync(imageDir), [])
  act('filter', 'claude')
  assert.equal(pull(panel.data, scope, 'en-US').imageSrc, 'asset:placeholder.png')
})

test('client switches warn when not saved and never overwrite newer settings', async t => {
  const { home, imageDir, ctx, captures } = setup()
  t.after(() => {
    ctx._dispose()
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
  })
  const dir = join(home, 'cache', 'dsh-go-token-usage')
  const config = join(dir, 'external-config.json')
  mkdirSync(dir, { recursive: true })
  const newer = JSON.stringify({ v: 99, consent: 'declined', sources: {} })
  writeFileSync(config, newer)
  const actions = captures.panels.usage.actions
  const en = actions['toggle-claude']({}, { locale: 'en-US' })
  assert.match(en.find(x => x.type === 'toast').text, /not saved/)
  const zh = actions['disable-external']({}, { locale: 'zh-CN' })
  assert.match(zh.find(x => x.type === 'toast').text, /未能保存/)
  assert.equal(readFileSync(config, 'utf8'), newer)
})

test('detecting a new client refreshes the open panel once and invalidates an old verification', async t => {
  const root = mkdtempSync(join(tmpdir(), 'panel-detect-'))
  const dir = join(root, 'new')
  const { home, imageDir, ctx, captures, handlers } = setup({ externalSources: { claude: { enabled: true, dir } } })
  t.after(() => {
    ctx._dispose()
    for (const folder of [root, home, imageDir]) rmSync(folder, { recursive: true, force: true })
  })
  const panel = captures.panels.usage
  const event = { locale: 'zh-CN' }
  const act = id => panel.actions[id]({}, event).result()
  const options = async () => (await panel.view({}, event)).children.find(x => x.type === 'select')?.options.map(x => x.value)
  let latest
  t.after(panel.data({}, data => { latest = data }, event))
  await act('refresh')
  assert.equal(await options(), undefined)
  const refreshed = []
  ctx.dshGo.refresh = id => refreshed.push(id)
  await act('verify')
  mkdirSync(dir)
  const message = { id: 'm', model: 'Claude', usage: { input_tokens: 50, cache_read_input_tokens: 80 } }
  const file = join(dir, 'one.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: NOW, message }) + '\n')
  await act('refresh')
  await act('refresh')
  assert.deepEqual(refreshed, ['usage'])
  assert.deepEqual(await options(), ['all', 'dsh', 'claude'])
  assert.equal(latest.lastVerify, '未核对')
  await act('verify')
  handlers['session/event']({ id: 'session-aaa' }, JSON.parse(call(3, 3, 1, 20, 2)))
  assert.equal(latest.lastVerify, '未核对')
  const total = latest.all.total
  rmSync(dir, { recursive: true })
  await act('refresh')
  assert.equal(latest.all.total, total)
  assert.equal(latest.externalStatus.claude, '仅缓存')
  assert.match((await act('verify'))[0].text, /核对不完整/)
})

test('disposing the plugin releases all panel timers even if the bridge never unsubscribes', async t => {
  const timers = new Set()
  const start = global.setInterval
  const stop = global.clearInterval
  t.mock.method(global, 'setInterval', (...args) => {
    const timer = start(...args)
    timers.add(timer)
    return timer
  })
  t.mock.method(global, 'clearInterval', timer => {
    timers.delete(timer)
    stop(timer)
  })
  const { ctx, home, imageDir, captures } = setup()
  t.after(() => {
    for (const timer of timers) stop(timer)
    rmSync(home, { recursive: true, force: true })
    rmSync(imageDir, { recursive: true, force: true })
  })
  const subscribe = () => [captures.panels.peak.data, captures.panels.usage.data, captures.strip, captures.turnNote]
    .map(fn => fn({}, () => {}, { locale: 'zh-CN' }))
  await captures.panels.usage.actions.refresh({}, {}).result()
  assert.throws(() => captures.panels.usage.data({}, () => { throw new Error('closed') }), /closed/)
  assert.equal(timers.size, 0)
  const offs = subscribe()
  assert.ok(timers.size > 0)
  ctx._dispose()
  assert.equal(timers.size, 0)
  for (const off of [...offs, ...subscribe()]) off()
  assert.equal(timers.size, 0)
})

for (const allCancelled of [false, true]) {
  test('repeated Verify taps share one read and cancel independently, cancel all ' + allCancelled, async t => {
    const { panel, scope } = await multiClientPanel(t)
    const { recount } = UsageLedger.prototype
    let reads = 0, active
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    t.mock.method(UsageLedger.prototype, 'recount', async function(source, signal) {
      reads++
      active = signal
      started.resolve()
      await gate.promise
      return recount.call(this, source, signal)
    })
    let other
    const off = panel.data({ sessionId: 'session-bbb' }, data => { other = data }, { locale: 'zh-CN' })
    t.after(off)
    const controllers = ['en-US', 'zh-CN', 'en-US'].map(() => new AbortController())
    const requests = controllers.map((c, i) =>
      panel.actions.verify(scope, { locale: i === 1 ? 'zh-CN' : 'en-US' }).result(c.signal))
    await started.promise
    controllers[0].abort()
    if (allCancelled) controllers.slice(1).forEach(c => c.abort())
    assert.equal(active.aborted, allCancelled)
    assert.deepEqual(await requests[0], [])
    gate.resolve()
    const [, zh, en] = await Promise.all(requests)
    assert.equal(reads, 1)
    if (allCancelled) {
      assert.deepEqual(zh, [])
      assert.deepEqual(en, [])
      assert.equal(other.lastVerify, '未核对')
    } else {
      assert.match(zh[0].text, /^核对/)
      assert.match(en[0].text, /^Verif/)
      assert.equal(other.lastVerify, zh[0].text)
    }
  })
}

for (const timing of ['before', 'after', 'background']) {
  test('a log updated ' + timing + ' the Verify read never yields a false difference', async t => {
    const { panel, scope, act, dir } = await multiClientPanel(t)
    const write = amount => writeFileSync(join(dir, 'client.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: NOW, message: { id: 'a', model: 'claude', usage: { input_tokens: amount } },
    }) + '\n')
    write(110)
    await act('refresh').result()
    act('filter', 'claude')
    const { recount } = UsageLedger.prototype
    t.mock.method(UsageLedger.prototype, 'recount', async function(source, signal) {
      if (timing === 'before') write(1234)
      const result = await recount.call(this, source, signal)
      if (timing !== 'before') write(1234)
      if (timing === 'background') await this.refresh()
      return result
    })
    const [toast] = await act('verify').result()
    assert.match(toast.text, timing === 'before' ? /^Verified/ : /log changed/)
    const data = pull(panel.data, scope, 'en-US')
    assert.equal(data.all.total, '1.23k')
    assert.equal(data.lastVerify, toast.text)
  })
}

test('the bridge broadcasts patches to all locales of one scope without changing their languages', async t => {
  const { panel, scope, act, dir } = await multiClientPanel(t)
  writeFileSync(join(dir, 'chat.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: NOW, message: { id: 'x', usage: { input_tokens: 123 } },
  }))
  await act('refresh').result()
  const data = {}
  const subscribe = lang => panel.data(scope, d => { data[lang] = d }, { locale: lang })
  const off = subscribe('zh')
  t.after(off)
  t.after(subscribe('en'))
  const send = async (name, locale, value = undefined) => {
    const task = panel.actions[name](scope, { locale, value })
    const effects = task.pending ? await task.result() : task
    for (const effect of effects) {
      if (effect.type === 'patch') for (const lang in data) Object.assign(data[lang], effect.data)
    }
    const includesDsh = data.zh.selectedSource !== 'claude'
    assert.equal(data.zh.all.hitLabel, includesDsh ? '已报命中率' : '命中率')
    assert.equal(data.en.all.hitLabel, includesDsh ? 'Reported hit rate' : 'Hit rate')
    assert.equal(data.zh.selectedSource, data.en.selectedSource)
    return effects
  }
  await send('filter', 'zh', { value: 'claude' })
  assert.equal(data.en.selectedSource, 'claude')
  await send('verify', 'en')
  assert.match(data.zh.lastVerify, /^核对/)
  assert.match(data.en.lastVerify, /^Verified/)
  if (canRender()) {
    await send('export', 'zh')
    assert.match(data.en.imageCaption, /^Today/)
    assert.match(data.zh.imageCaption, /^今日/)
    assert.equal(data.zh.imageSrc, data.en.imageSrc)
  }
  await send('filter', 'en', 'all')
  await send('toggle-claude', 'zh')
  await send('toggle-claude', 'en')
  off()
  const single = act('filter', 'all')
  assert.ok(single.some(effect => effect.type === 'patch'))
})

test('the strip and price panel share a timer aligned to the next minute', async t => {
  const { home, imageDir, captures, ctx } = setup()
  t.after(() => {
    ctx._dispose()
    for (const dir of [home, imageDir]) rmSync(dir, { recursive: true, force: true })
  })
  await captures.panels.usage.actions.refresh({}, {}).result()
  const switchAt = Date.UTC(2027, 0, 4, 1)
  let now = switchAt - 250
  t.mock.method(Date, 'now', () => now)
  const start = global.setTimeout
  const stop = global.clearTimeout
  const tasks = new Map()
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 250 && ms !== 60_000) return start(fn, ms, ...args)
    const handle = {}
    tasks.set(handle, { fn, ms })
    return handle
  })
  t.mock.method(global, 'clearTimeout', handle => {
    if (!tasks.delete(handle)) stop(handle)
  })
  let strip, panel
  const offStrip = captures.strip({}, d => { strip = d })
  const offPeak = captures.panels.peak.data({}, d => { panel = d })
  assert.equal(strip.icon, 'coin')
  assert.equal(panel.tone, 'good')
  assert.deepEqual([...tasks.values()].map(t => t.ms), [250])
  const [{ fn }] = tasks.values()
  tasks.clear()
  now = switchAt
  fn()
  assert.equal(strip.icon, 'warning')
  assert.equal(panel.tone, 'warn')
  assert.deepEqual([...tasks.values()].map(t => t.ms), [60_000])
  offStrip()
  assert.equal(tasks.size, 1)
  offPeak()
  assert.equal(tasks.size, 0)
})

function triggerSlowAction(t) {
  const schedule = globalThis.setTimeout
  let expire
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay !== 45_000) return schedule(callback, delay, ...args)
    expire = callback
    return { unref() {} }
  })
  return () => expire()
}

for (const outcome of ['success', 'failure', 'clients changed']) {
  test('a slow Verify releases the pending action and finishes in the panel, ' + outcome, async t => {
    const { panel, scope, act } = await multiClientPanel(t)
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    const done = Promise.withResolvers()
    const { recount } = UsageLedger.prototype
    let signal, reads = 0, latest
    t.mock.method(UsageLedger.prototype, 'recount', async function(source, cancel) {
      reads++
      signal = cancel
      started.resolve()
      await gate.promise
      if (outcome === 'failure') throw new Error('read failed')
      return recount.call(this, source, cancel)
    })
    const off = panel.data(scope, data => {
      latest = data.lastVerify
      if (/^核对[：失]/.test(latest)) done.resolve()
    }, { locale: 'zh-CN' })
    t.after(off)
    const expire = triggerSlowAction(t)
    const answer = act('verify').result()
    await started.promise
    expire()
    assert.match((await answer)[0].text, /Verifying/)
    assert.match(latest, /正在核对/)
    assert.equal(signal.aborted, false)
    assert.match((await act('verify').result())[0].text, /Verifying/)
    assert.equal(reads, 1)
    if (outcome === 'clients changed') act('disable-external')
    gate.resolve()
    if (outcome === 'clients changed') {
      assert.equal(signal.aborted, true)
      await act('refresh').result()
      assert.equal(latest, '未核对')
    } else {
      await done.promise
      assert.match(latest, outcome === 'success' ? /一致/ : /核对失败/)
    }
  })
}

test('a slow refresh cannot report success before it completes', async t => {
  const { act } = await multiClientPanel(t)
  const gate = Promise.withResolvers()
  const expire = triggerSlowAction(t)
  t.mock.method(UsageLedger.prototype, 'refresh', () => gate.promise)
  const answer = act('refresh').result()
  expire()
  assert.match((await answer).toast, /Still refreshing/)
  gate.resolve()
})

test('a live bridge loads a card on first export and hides it when gone', { skip: !canRender() }, async t => {
  const changes = []
  const { ctx, captures, home, imageDir } = setup({}, (id, scope) => changes.push([id, scope?.sessionId]))
  t.after(() => {
    ctx._dispose()
    for (const dir of [home, imageDir]) rmSync(dir, { recursive: true, force: true })
  })
  const panel = captures.panels.usage
  const scope = { sessionId: 'session-aaa' }
  const other = { sessionId: 'session-bbb' }
  const options = { locale: 'en-US' }
  await panel.actions.refresh(scope, options).result()
  const template = panel.view(scope, options)
  const shown = target => {
    const current = bindPanel(template, pull(panel.data, target, options.locale))
    return current.children.some(node => node.children?.some(child => child.type === 'image'))
  }
  changes.length = 0
  assert.equal(shown(scope), false)
  assert.equal(shown(other), false)
  for (let i = 0; i < 2; i++) {
    const effects = await panel.actions.export(scope, options).result()
    assert.equal(effects[0].text, 'Usage image ready')
    assert.ok(shown(scope))
    assert.equal(shown(other), false)
    assert.deepEqual(changes, [], 'showing a card must not invalidate its pending export')
  }
  for (const name of readdirSync(imageDir)) rmSync(join(imageDir, name), { force: true })
  assert.equal(shown(scope), false)
  assert.deepEqual(changes, [], 'deleting a card only changes the feed')
})

test('a picker save patches same-language peers without a stale frame, including repeat picks', async t => {
  const changes = []
  const { panel, scope, act, dir } = await multiClientPanel(t, (id, scope) => changes.push([id, scope]))
  const opts = { locale: 'en-US' }
  writeFileSync(join(dir, 'filter.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: NOW, message: { id: 'filter', usage: { input_tokens: 817 } },
  }))
  await act('refresh').result()
  let active
  t.after(panel.data(scope, value => { active = value }, opts))
  changes.length = 0
  const template = await panel.view(scope, opts)
  const visible = () => bindPanel(template, active)
  const share = () => visible().children.flatMap(node => node.children ?? []).find(node => node.style?.background === 'indigo')
  assert.ok(share())
  const reads = t.mock.method(UsageLedger.prototype, 'clientStates')
  const reports = t.mock.method(UsageLedger.prototype, 'todayModels')
  for (let i = 0; i < 2; i++) {
    const effects = act('filter', { bind: 'data.selectedSource', value: 'claude' })
    assert.deepEqual(effects.map(e => e.type), ['patch'])
    assert.equal(effects[0].data.selectedSource, 'claude')
    assert.deepEqual(effects[0].data, active, 'the HTTP reply matches the live snapshot')
    assert.equal(active.all.total, '817')
    assert.equal(reads.mock.callCount(), i + 1, 'reuse the client state used for validation')
    assert.equal(reports.mock.callCount(), i + 1, 'no second report for the reply')
    assert.equal(share(), undefined)
    assert.match(JSON.stringify(visible()), /This chat \(DSH\)/)
    assert.deepEqual(changes, [], 'a stale frame before the reply cancels the save')
  }
  for (let i = 0; i < 80; i++) panel.actions.filter({ sessionId: 'session-' + i }, { ...opts, value: 'dsh' })
  assert.equal(active.selectedSource, 'claude')
  assert.equal(pull(panel.data, scope, 'en-US').selectedSource, 'claude')
  act('filter', 'all')
  assert.deepEqual(changes, [])
  assert.equal(active.selectedSource, 'all')
  assert.deepEqual(share().children.find(n => n.type === 'table').rows, active.clientShare.rows)
  assert.doesNotMatch(JSON.stringify(visible()), /This chat \(DSH\)/)
  assert.deepEqual(await panel.view(scope, opts), template)
})

for (const action of ['refresh', 'verify']) {
  test('changing clients immediately closes pending ' + action + ' during a stalled read', async t => {
    const { act } = await multiClientPanel(t)
    const gate = Promise.withResolvers()
    t.mock.method(UsageLedger.prototype, 'refresh', () => gate.promise)
    const result = act(action).result()
    act('disable-external')
    const effects = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve('pending')))])
    gate.resolve()
    assert.deepEqual(effects, [])
  })
}

async function peerPanel(t) {
  const dir = mkdtempSync(join(tmpdir(), 'panel-peer-'))
  const env = { DSH_TOKEN_USAGE_CLAUDE_DIR: dir, DSH_TOKEN_USAGE_SOURCES: 'claude' }
  writeFileSync(join(dir, 'active.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: NOW, message: { id: 'msg', usage: { input_tokens: 817 } },
  }))
  const { home, imageDir, ctx, captures, handlers } = setup({ env })
  const peer = new UsageLedger({ home, env })
  t.after(() => {
    ctx._dispose()
    peer.dispose()
    for (const root of [dir, home, imageDir]) rmSync(root, { recursive: true, force: true })
  })
  const panel = captures.panels.usage
  const scope = { sessionId: 'session-aaa' }
  const act = (id, value) => panel.actions[id](scope, { value, locale: 'en-US' })
  await act('refresh').result()
  act('filter', 'claude')
  let latest
  t.after(panel.data(scope, data => { latest = data }, { locale: 'en-US' }))
  await act('refresh').result()
  assert.equal(latest.selectedSource, 'claude')
  return { peer, imageDir, act, panel, scope, handlers, captures, selected: () => latest.selectedSource }
}

test('a peer disabling a client invalidates the open filter and queued exports', async t => {
  const { peer, imageDir, act, selected } = await peerPanel(t)
  const queued = act('export')
  assert.equal(peer.setExternalSources({ claude: false }), true)
  await act('refresh').result()
  assert.equal(selected(), 'all')
  assert.deepEqual(await queued.result(), [])
  assert.equal(peer.setExternalSources({ claude: true }), true)
  await act('refresh').result()
  assert.equal(selected(), 'all')
  assert.deepEqual(readdirSync(imageDir), [])
})

for (const action of ['view', 'data', 'filter', 'live']) {
  test('a revoked client cannot reappear via ' + action + ' before the next poll', async t => {
    const { peer, act, selected, panel, scope, handlers } = await peerPanel(t)
    assert.ok(peer.setExternalSources({ claude: false }))
    if (action === 'view') {
      const view = await panel.view(scope, { locale: 'en' })
      assert.ok(!view.children.some(n => n.type === 'select'))
    } else if (action === 'data') {
      const first = []
      t.after(panel.data(scope, data => first.push(data), { locale: 'en' }))
      assert.equal(first[0].selectedSource, 'all')
      assert.doesNotMatch(JSON.stringify(first[0]), /817/)
    } else if (action === 'filter') {
      const effects = act('filter', 'claude')
      assert.ok(effects.some(e => e.type === 'refresh'))
      assert.ok(!effects.some(e => e.type === 'patch' && e.data.selectedSource === 'claude'))
    } else {
      handlers['session/event']({ id: scope.sessionId }, JSON.parse(call(3, 3, 10, 100, 1)))
    }
    assert.equal(selected(), 'all')
  })
}

test('a new strip reads a peer revocation before calculating today’s usage', async t => {
  const { peer, captures, scope, selected } = await peerPanel(t)
  const before = pull(captures.strip, scope, 'en-US')
  assert.ok(peer.setExternalSources({ claude: false }))
  const received = []
  t.after(captures.strip(scope, data => received.push(data), { locale: 'en-US' }))
  assert.notEqual(before.text, received[0].text)
  assert.equal(selected(), 'all')
})

test('refresh reads a peer change before registering its own cancellation signal', async t => {
  const { peer, act, selected } = await peerPanel(t)
  for (const enabled of [false, true]) {
    assert.ok(peer.setExternalSources({ claude: enabled }))
    const result = await act('refresh').result()
    assert.equal(result.toast, 'Refreshed')
    assert.equal(selected(), 'all')
  }
})

test('verify rejects a queued check when its client has just been revoked by a peer', async t => {
  const { peer, act, selected } = await peerPanel(t)
  const queued = act('verify')
  assert.ok(peer.setExternalSources({ claude: false }))
  const effects = await queued.result()
  assert.equal(selected(), 'all')
  assert.match(effects.find(e => e.type === 'toast').text, /changed/i)
  assert.ok(!effects.some(e => e.type === 'patch'))
})

test('a native view never pairs a new filter with the previous throttled data', async t => {
  const { panel, scope, act } = await peerPanel(t)
  const caps = { locale: 'en-US' }
  let flushed, pending, timer
  t.after(panel.data(scope, data => {
    pending = data.selectedSource
    timer ??= setTimeout(() => { flushed = pending }, 250)
  }, caps))
  t.after(() => clearTimeout(timer))
  act('filter', 'dsh')
  await panel.view(scope, caps)
  assert.equal(flushed, 'dsh')
  assert.ok(!('then' in panel.view(scope, caps)), 'a settled view returns immediately')
})

test('a second filter change while a native view waits uses the newer bridge flush', async t => {
  const { panel, scope, act } = await peerPanel(t)
  const caps = { locale: 'en-US' }
  const first = Promise.withResolvers()
  let pending, flushed, timer
  t.after(panel.data(scope, data => {
    pending = data.selectedSource
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      flushed = pending
      first.resolve()
    }, flushed ? 250 : 120)
  }, caps))
  t.after(panel.data(scope, () => {}, { locale: 'zh-CN' }))
  t.after(() => clearTimeout(timer))
  act('filter', 'dsh')
  const request = panel.view(scope, caps)
  await first.promise
  assert.equal(flushed, 'dsh')
  act('filter', 'all')
  const view = await request
  const current = bindPanel(view, pull(panel.data, scope, caps.locale))
  const cards = current.children.flatMap(node => node.children ?? [])
  assert.ok(cards.some(node => node.style?.background === 'indigo'), 'All has its share card after the second switch')
  assert.equal(flushed, 'all')
  assert.ok(!('then' in panel.view(scope, caps)))
})

test('a revoked client cannot reach the clipboard before the next poll', async t => {
  const { peer, act, selected } = await peerPanel(t)
  assert.match(act('copy')[0].text, /817/)
  assert.ok(peer.setExternalSources({ claude: false }))
  const effects = act('copy')
  assert.ok(!effects.some(e => e.type === 'copy'))
  assert.match(effects.find(e => e.type === 'toast').text, /changed/i)
  assert.equal(selected(), 'all')
  assert.equal(act('copy')[0].type, 'copy')
})

for (const when of ['queued', 'rendering']) {
  test('a peer revocation prevents exporting a ' + when + ' card without waiting for a poll', { skip: !canRender() }, async t => {
    const { peer, act, selected, imageDir } = await peerPanel(t)
    const queued = act('export')
    const pending = when === 'rendering' ? queued.result() : null
    assert.ok(peer.setExternalSources({ claude: false }))
    const effects = await (pending ?? queued.result())
    assert.ok(![effects].flat().some(e => e.type === 'patch' || e.text === 'Usage image ready'))
    assert.equal(selected(), 'all')
    assert.deepEqual(readdirSync(imageDir), [])
  })
}

test('live retries reach the panel, strip and turn note before a single debounced log scan', async t => {
  const { home, imageDir, ctx, captures, handlers } = setup({ now: () => NOW })
  t.after(() => {
    ctx._dispose()
    for (const dir of [home, imageDir]) rmSync(dir, { recursive: true, force: true })
  })
  const scope = { sessionId: 'session-live' }
  const session = { id: scope.sessionId }
  const locale = { locale: 'zh-CN' }
  const panel = captures.panels.usage
  let latest, notes, strip
  panel.data(scope, x => { latest = x }, locale)
  captures.strip(scope, x => { strip = x }, locale)
  captures.turnNote(scope, x => { notes = x }, locale)
  await panel.actions.refresh(scope, locale).result()
  const timers = []
  const schedule = setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 1500) return schedule(fn, ms, ...args)
    timers.push(fn)
    return { unref() {} }
  })
  const send = event => handlers['session/event'](session, event)
  const first = JSON.parse(call(1, 1, 100, 200, 0))
  const paid = JSON.parse(call(2, 2, 50, 150, 0))
  const retry = { type: 'llm/retry-started', seq: 3, time: NOW, data: { turn: 2, step: 2 } }
  const replace = JSON.parse(call(4, 2, 20, 80, 0))
  const final = JSON.parse(call(5, 2, 10, 40, 0))
  replace.data.step = final.data.step = 2
  const attempt = JSON.parse(call(6, 3, 50, 50, 0))
  attempt.type = 'assistant/attempt'
  attempt.data.stream = [{ chunk: { type: 'usage', usage: attempt.data.usage } }]
  delete attempt.data.usage
  for (const event of [first, paid, paid, retry, replace, final, attempt]) send(event)
  assert.equal(timers.length, 1)
  const check = () => {
    assert.equal(latest.session.total, '650')
    assert.equal(latest.session.calls, '4')
    assert.equal(latest.session.hit, '67.69%')
    assert.match(strip.text, /本对话 650/)
    assert.match(notes[2].text, /250.*76%/)
    assert.match(notes[3].text, /100.*50%/)
    assert.match(panel.actions.copy(scope, locale)[0].text, /本对话: 650 tokens · 4 次\n.*440 \/ 650/)
  }
  check()
  const dir = join(home, 'sessions', 'proj', scope.sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'),
    z([header(scope.sessionId), ...[first, paid, retry, replace, final, attempt].map(x => JSON.stringify(x))]))
  let scan
  const refresh = UsageLedger.prototype.refresh
  t.mock.method(UsageLedger.prototype, 'refresh', function(...args) {
    return (scan = refresh.apply(this, args))
  })
  timers[0]()
  assert.ok(scan)
  await scan
  check()
  assert.match((await panel.actions.verify(scope, locale).result())[0].text, /一致/)
})

test('one live push shares client totals but isolates sessions, filters and labels', async t => {
  const { panel, act, dir, handlers, captures } = await multiClientPanel(t)
  writeFileSync(join(dir, 'live.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: NOW, message: { id: 'live', usage: { input_tokens: 500 } },
  }))
  const feeds = []
  const scopes = Array.from({ length: 9 }, (_, i) => ({ sessionId: 'session-view-' + i }))
  const event = (i, seq = 1) =>
    handlers['session/event']({ id: scopes[i].sessionId }, JSON.parse(call(seq, seq, i + 1, 0, 0)))
  const filters = ['dsh', 'all', 'claude']
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i]
    event(i)
    for (const locale of ['zh-CN', 'en-US']) {
      const feed = { i, locale, data: null, strip: null }
      feeds.push(feed)
      t.after(panel.data(scope, next => { feed.data = next }, { locale }))
      t.after(captures.strip(scope, next => { feed.strip = next }, { locale }))
    }
  }
  await act('refresh').result()
  scopes.forEach((scope, i) => panel.actions.filter(scope, { value: filters[i % 3] }))
  const states = t.mock.method(UsageLedger.prototype, 'clientStates')
  for (const n of [2, 3]) {
    event(0, n)
    assert.equal(states.mock.callCount(), n - 1)
    for (const { i, locale, data, strip } of feeds) {
      assert.equal(data.selectedSource, filters[i % 3])
      assert.equal(data.session.total, String(i === 0 ? n : i + 1))
      assert.equal(data.lastVerify, locale === 'zh-CN' ? '未核对' : 'Not verified')
      assert.equal(data.all.total === '500', i % 3 === 2)
      const label = locale === 'zh-CN' ? '本对话' : 'Chat'
      assert.equal(strip.text.split('·')[0].trim(), label + ' ' + data.session.total)
    }
  }
})

for (const enabled of [false, true]) {
  test('Not now dismisses the detection prompt without disabling a peer selection, enabled=' + enabled, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dismiss-client-'))
    const env = { DSH_TOKEN_USAGE_CLAUDE_DIR: dir }
    const { home, imageDir, ctx, captures } = setup({ env })
    const peer = new UsageLedger({ home, env })
    t.after(() => {
      ctx._dispose()
      peer.dispose()
      for (const path of [dir, home, imageDir]) rmSync(path, { recursive: true, force: true })
    })
    const usage = captures.panels.usage
    const scope = { sessionId: 'session-aaa' }
    const event = { locale: 'en-US' }
    await usage.actions.refresh(scope, event).result()
    assert.ok((await usage.view(scope, event)).children.at(-1).expanded)
    if (enabled) assert.ok(peer.setExternalSources({ claude: true }))
    const effects = usage.actions['dismiss-external'](scope, event)
    const disk = JSON.parse(readFileSync(join(home, 'cache/dsh-go-token-usage/external-config.json'), 'utf8'))
    assert.equal(disk.consent, enabled ? 'granted' : 'declined')
    assert.equal(disk.sources.claude.enabled, enabled)
    assert.match(effects.find(e => e.type === 'toast').text, enabled ? /changed/ : /Dismissed/)
    const view = await usage.view(scope, event)
    assert.equal(view.children.at(-1).expanded, false)
    assert.equal(view.children.some(n => n.type === 'select'), enabled)
  })
}

test('repeating the same client action from two open panels keeps its displayed intent', async t => {
  const { panel, peer, scope } = await peerPanel(t)
  for (const enabled of [false, true]) {
    const view = await panel.view(scope, { locale: 'en-US' })
    const row = view.children.at(-1).children.find(child => child.type === 'list').items.find(item => item.title.endsWith('Claude'))
    assert.equal(row.title, enabled ? 'Enable Claude' : 'Disable Claude')
    for (const locale of ['en-US', 'zh-CN']) {
      const effects = panel.actions[row.action](scope, { locale })
      assert.ok(effects.some(e => e.type === 'refresh'))
      peer.syncExternalSettings()
      assert.equal(peer.externalConfig().sources.claude.enabled, enabled, row.title + ' in ' + locale)
    }
  }
})

test('a repeated choice does not invalidate a completed verification or pending render', async t => {
  const { panel, peer, scope, act } = await peerPanel(t)
  act('enable-claude')
  peer.syncExternalSettings()
  let latest
  t.after(panel.data(scope, data => { latest = data }, { locale: 'en-US' }))
  await act('verify').result()
  const verified = latest.lastVerify
  assert.match(verified, /^Verified/)
  const pending = canRender() ? act('export') : null
  act('enable-claude')
  assert.equal(latest.lastVerify, verified)
  assert.equal(peer.syncExternalSettings(), false)
  assert.ok(peer.setExternalSources({ claude: true }))
  const copy = act('copy')
  assert.ok(copy.some(effect => effect.type === 'copy'))
  assert.equal(latest.lastVerify, verified)
  if (pending) {
    const effects = await pending.result()
    assert.ok(effects.some(effect => effect.type === 'toast' && /image ready/i.test(effect.text)))
    assert.match(latest.imageSrc, /^asset:usage-/)
  }
})

test('a closed subscriber is detached on the first failed update while its peers continue', async t => {
  const { panel, scope, captures, handlers } = await multiClientPanel(t)
  const intervals = new Set()
  const start = globalThis.setInterval, stop = globalThis.clearInterval
  t.mock.method(globalThis, 'setInterval', (...args) => {
    const timer = start(...args)
    intervals.add(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearInterval', timer => {
    intervals.delete(timer)
    stop(timer)
  })
  const failed = [0, 0, 0]
  let closed = false
  const opts = { locale: 'en-US' }
  const offs = [panel.data, captures.strip, captures.turnNote].map((feed, index) => feed(scope, () => {
    if (closed) {
      failed[index]++
      throw new Error('connection closed')
    }
  }, opts))
  let calls = 0
  const healthy = panel.data(scope, () => { calls++ }, opts)
  closed = true
  for (let seq = 3; seq <= 6; seq++) handlers['session/event']({ id: scope.sessionId }, JSON.parse(call(seq, seq, 3000, 1000, 500)))
  assert.deepEqual(failed, [1, 1, 1])
  assert.equal(calls, 5)
  assert.equal(intervals.size, 1)
  healthy()
  assert.equal(intervals.size, 0)
  for (const off of offs) off()
})

test('closing a burst of active panels restores the filter cache limit', async t => {
  const { panel } = await multiClientPanel(t)
  const opts = { locale: 'en-US' }
  const states = [], offs = []
  for (let i = 0; i < 72; i++) {
    const scope = { sessionId: 'busy-' + i }
    offs.push(panel.data(scope, data => { states[i] = data.selectedSource }, opts))
    panel.actions.filter(scope, { ...opts, value: 'claude' })
  }
  assert.ok(states.every(value => value === 'claude'))
  for (const off of offs) off()
  assert.equal(pull(panel.data, { sessionId: 'busy-0' }, opts.locale).selectedSource, 'all')
  assert.equal(pull(panel.data, { sessionId: 'busy-71' }, opts.locale).selectedSource, 'claude')
})

function coldPanel(t) {
  const { home, imageDir, ctx, captures } = setup({ now: () => NOW })
  const panel = captures.panels.usage
  const scope = { sessionId: 'session-aaa' }
  const act = id => panel.actions[id](scope, { locale: 'en-US' })
  t.after(() => {
    ctx._dispose()
    for (const dir of [home, imageDir]) rmSync(dir, { recursive: true, force: true })
  })
  return { panel, scope, act, imageDir }
}

test('first-frame copy waits for billed usage, then remains immediate', async t => {
  const { panel, scope, act } = coldPanel(t)
  let latest
  t.after(panel.data(scope, value => { latest = value }, { locale: 'zh-CN' }))
  assert.equal(latest.updated, '正在扫描')
  const first = act('copy')
  assert.ok(first.pending)
  const copied = await first.result()
  assert.equal(copied[0].type, 'copy')
  assert.match(copied[0].text, /2,851 tokens/)
  assert.doesNotMatch(copied[0].text, /Scanning/)
  assert.doesNotMatch(latest.updated, /正在扫描/)
  assert.deepEqual(act('copy'), copied)
})

test('first-frame image uses the same completed scan as the clipboard', { skip: !canRender() }, async t => {
  const { act } = coldPanel(t)
  const [card, copy] = await Promise.all([act('export').result(), act('copy').result()])
  assert.match(copy[0].text, /2,851 tokens/)
  const { imageCaption } = card.find(e => e.type === 'patch').data
  assert.match(imageCaption, /2\.85k tokens/)
  assert.match(imageCaption, /98\.9%/)
})

for (const id of ['copy', 'export']) {
  test('pending ' + id + ' cancels on opt-out without releasing stale data', async t => {
    const { act, imageDir } = coldPanel(t)
    const waiting = act(id).result()
    act('disable-external')
    assert.deepEqual(await waiting, [])
    assert.deepEqual(readdirSync(imageDir), [])
    await act('refresh').result()
    assert.match(act('copy')[0].text, /2,851 tokens/)
  })

  test('slow initial ' + id + ' never publishes an empty snapshot', async t => {
    const { act, imageDir } = coldPanel(t)
    const expire = triggerSlowAction(t)
    const waiting = act(id).result()
    expire()
    const reply = await waiting
    assert.equal(reply.type, 'toast')
    assert.match(reply.text, /scanning/i)
    assert.deepEqual(readdirSync(imageDir), [])
    await act('refresh').result()
    assert.match(act('copy')[0].text, /2,851 tokens/)
  })
}

test('live finished attempts survive delayed arrival, restart and log catch-up', async t => {
  const { home, imageDir, ctx, captures, handlers } = setup({ externalSources: false })
  const scope = { sessionId: 'session-finished' }
  const locale = { locale: 'zh-CN' }
  const panel = captures.panels.usage
  const first = { type: 'assistant/attempt', seq: 1, time: NOW, data: { turn: 1, step: 1, stream: [
    { type: 'chunk', chunk: { type: 'usage', usage: {inputTokens: 100, outputTokens: 0} } },
    { type: 'chunk', chunk: { type: 'finish', reason: 'error' } },
  ] } }
  const next = JSON.parse(call(2, 1, 60, 0, 0))
  next.data.step = 1
  let restarted
  t.after(() => {
    ctx._dispose()
    restarted?.dispose()
    for (const dir of [home, imageDir]) rmSync(dir, { recursive: true, force: true })
  })
  await panel.actions.refresh(scope, locale).result()
  for (const event of [next, first, first]) handlers['session/event']({ id: scope.sessionId }, event)
  const shown = pull(panel.data, scope, 'zh-CN')
  assert.equal(shown.session.total, '160')
  assert.equal(shown.session.calls, '1/2') // Only the second call reports cache counters.
  ctx._dispose()
  restarted = new UsageLedger({home, externalSources: false})
  const check = () => {
    const totals = restarted.session(scope.sessionId)
    assert.equal(totals.input, 160)
    assert.equal(totals.calls, 2)
  }
  check()
  const dir = join(home, 'sessions', 'proj', scope.sessionId)
  mkdirSync(dir, {recursive: true})
  for (const rows of [[first], [first, next]]) {
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), z([header(scope.sessionId), ...rows.map(x => JSON.stringify(x))]))
    await restarted.refresh()
    check()
  }
})
