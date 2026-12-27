// Use a throwaway copy so parallel card renders never touch the active plugin.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { canRender } from '../lib/render.js'
import { UsageLedger } from '../lib/ledger.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const REAL_ASSETS = join(PKG, 'assets')
const NOW = Date.now()

// A live host can create and retire private usage images during npm test.
// Only the static files are test inputs.
const STATIC_ASSETS = ['.gitkeep', 'placeholder.png']
const repoAssets = () =>
  STATIC_ASSETS
    .map((name) => `${name}:${createHash('sha256').update(readFileSync(join(REAL_ASSETS, name))).digest('hex').slice(0, 16)}`)

/** A throwaway copy of the package (lib + scripts + assets + manifest). */
function tempPackage(assets = REAL_ASSETS) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-assets-pkg-'))
  mkdirSync(join(root, 'assets'))
  for (const name of STATIC_ASSETS) cpSync(join(assets, name), join(root, 'assets', name))
  for (const entry of ['lib', 'bin', 'scripts', 'package.json', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE', 'CHANGELOG.md']) {
    cpSync(join(PKG, entry), join(root, entry), { recursive: true })
  }
  return root
}

const images = (root) => readdirSync(join(root, 'assets')).filter((name) => /^usage-/.test(name))

test('isolated render fixtures leave pre-existing usage cards in the source only', t => {
  const source = tempPackage()
  t.after(() => rmSync(source, { recursive: true, force: true }))
  const assets = join(source, 'assets')
  const card = join(assets, 'usage-20261227-120000-p123xabcdef0123456789.png')
  writeFileSync(card, 'fixture')
  const copy = tempPackage(assets)
  t.after(() => rmSync(copy, { recursive: true, force: true }))
  assert.deepEqual(readdirSync(join(copy, 'assets')).sort(), STATIC_ASSETS)
  assert.equal(readFileSync(card, 'utf8'), 'fixture')
})

/** The repository assets must be byte-identical to before the test started. */
function assertRepoUntouched(before) {
  assert.deepEqual(repoAssets(), before, 'the repository assets/ must not be touched by a test')
}

test('prepack cleanup removes both current and legacy usage images', () => {
  const before = repoAssets()
  const root = tempPackage()
  try {
    const assets = join(root, 'assets')
    const created = ['usage-20261112-120000-abcd12.png', 'usage-20261112-120000.png']
    for (const name of created) writeFileSync(join(assets, name), Buffer.from('png'))
    execFileSync(process.execPath, [join(root, 'scripts', 'clean-assets.mjs')], { encoding: 'utf8' })
    const left = readdirSync(assets)
    for (const name of created) assert.equal(left.includes(name), false, `${name} must be cleaned before packing`)
    assert.deepEqual(images(root), [])
    assertRepoUntouched(before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * Parse the JSON document printed by `npm pack --json`.
 *
 * npm <= 11 printed a top-level array; npm 12 prints an object keyed by package
 * name. Prepack scripts may also print plain text lines to stdout around the
 * document. Try line-aligned slices (start at a line beginning with `{`/`[`,
 * end where the JSON actually ends) instead of cutting between the first `[`
 * and the last `]`, which can pick up brackets inside the plain-text lines.
 */
function parsePackJson(out) {
  const lines = out.split(/\r?\n/)
  const starts = lines
    .map((line, i) => ({ i, text: line.trimStart() }))
    .filter(({ text }) => text.startsWith('{') || text.startsWith('['))
    .map(({ i }) => i)
  for (const start of starts) {
    for (let end = lines.length; end > start; end--) {
      const text = lines.slice(start, end).join('\n').trim()
      if (!text) continue
      try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object') return parsed
      } catch {}
    }
  }
  throw new Error(`npm pack --json did not print a JSON document:\n${out}`)
}

test('npm pack never includes local usage images', () => {
  const before = repoAssets()
  const root = tempPackage()
  try {
    writeFileSync(join(root, 'assets', 'usage-20261112-120000-abc123.png'), Buffer.from('png'))
    writeFileSync(join(root, 'lib', 'local.js'), 'local')
    writeFileSync(join(root, 'lib', 'sources', 'draft.js'), 'unreleased')
    writeFileSync(join(root, 'bin', 'debug.mjs'), 'debug')
    const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' })
    const json = parsePackJson(out)
    const entries = Array.isArray(json) ? json : Object.values(json)
    const entry = entries.find((item) => item && Array.isArray(item.files))
    assert.ok(entry, `npm pack --json output has no entry with files: ${out}`)
    const files = entry.files.map((file) => file.path)
    assert.equal(files.some((path) => /assets\/usage-/.test(path)), false, files.join(','))
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    assert.deepEqual(files.sort(), ['package.json', ...manifest.files].sort())
    assertRepoUntouched(before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('prune keeps images other chats are still showing', { skip: !canRender() && 'host has no python3 + Pillow' }, async () => {
  const before = repoAssets()
  // The plugin only prunes when outDir is its own package assets, so test against a
  // throwaway package copy instead of the repository's assets/.
  const root = tempPackage()
  const home = mkdtempSync(join(tmpdir(), 'assets-prune-'))
  try {
    const { renderUsageImage } = await import(pathToFileURL(join(root, 'lib', 'render.js')).href)
    const dir = join(home, 'sessions', 'proj', 'session-aaa')
    mkdirSync(dir, { recursive: true })
    const header = JSON.stringify({ type: 'session', version: 4, id: 'session-aaa', createdAt: NOW, cwd: '/p' })
    const call = JSON.stringify({ type: 'assistant/message', seq: 1, time: NOW, data: { turn: 1, step: 1, usage: { inputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 5 }, message: { source: { provider: 'p', model: 'm1' } } } })
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from([header, call].join('\n') + '\n')))
    const ledger = new UsageLedger({ home, now: () => NOW })
    await ledger.refresh()
    const keep = await renderUsageImage({ ledger, locale: 'zh-CN', now: NOW })
    const protectedFiles = [keep.file]
    for (let i = 1; i <= 3; i += 1) {
      await renderUsageImage({ ledger, locale: 'zh-CN', now: NOW + i * 1000, protectedFiles })
    }
    const left = images(root)
    assert.ok(left.includes(keep.src.slice('asset:'.length)), 'the protected card must survive pruning')
    assert.ok(left.length <= 4, `prune kept ${left.length} images`)
    assert.ok(!left.includes('placeholder.png'), 'the placeholder is not a usage card')
    ledger.dispose()
    assertRepoUntouched(before)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

test('parallel exports keep every visible card and the last tap wins in one chat', { skip: !canRender() }, async t => {
  const root = tempPackage()
  const home = mkdtempSync(join(tmpdir(), 'assets-concurrency-'))
  mkdirSync(join(home, 'sessions'))
  let panel
  let dispose
  const ctx = {
    on() {},
    effect(fn) { dispose = fn() },
    inject(_, fn) { fn(ctx) },
    dshGo: { panel(id, item) { if (id === 'usage') panel = item }, strip() {}, turnNote() {} },
  }
  t.after(() => {
    dispose?.()
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })
  const { apply } = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  apply(ctx, { home, externalSources: false })
  await panel.actions.refresh({}, {}).result()
  const tap = sessionId => panel.actions.export({ sessionId }, { locale: 'zh-CN' })
  const file = effects => effects.find(e => e.type === 'patch').data.imageSrc.slice('asset:'.length)
  const chats = ['a', 'b', 'c', 'd', 'e']
  const cards = (await Promise.all(chats.map(id => tap(id).result()))).map(file)
  assert.equal(new Set(cards).size, chats.length)
  const old = tap('repeat')
  const running = tap('repeat').result()
  const last = tap('repeat')
  const latest = file(await last.result())
  assert.deepEqual(await old.result(), [])
  assert.deepEqual(await running, [])
  assert.deepEqual(images(root).sort(), [...cards, latest].sort())
})

test('visible cards survive other instances and the closed-chat limit', { skip: !canRender() }, async t => {
  const root = tempPackage()
  const home = mkdtempSync(join(tmpdir(), 'assets-open-'))
  mkdirSync(join(home, 'sessions'))
  const release = []
  t.after(() => {
    for (const off of release.reverse()) off()
    for (const dir of [root, home]) rmSync(dir, { recursive: true, force: true })
  })
  const { apply } = await import(pathToFileURL(join(root, 'lib', 'index.js')).href)
  const host = () => {
    let panel, dispose
    apply({
      on() {},
      effect(fn) { dispose = fn() },
      inject(_, fn) { fn(this) },
      dshGo: { panel(id, item) { if (id === 'usage') panel = item }, strip() {}, turnNote() {} },
    }, { home, externalSources: false })
    release.push(dispose)
    return { panel, dispose }
  }
  const first = host()
  const second = host()
  const open = async (panel, sessionId) => {
    const scope = { sessionId }
    const off = panel.data(scope, () => {}, { locale: 'zh-CN' })
    release.push(off)
    const effects = await panel.actions.export(scope, { locale: 'zh-CN' }).result()
    const src = effects.find(e => e.type === 'patch').data.imageSrc
    const read = () => {
      let current
      panel.data(scope, data => { current = data.imageSrc }, { locale: 'zh-CN' })()
      return current
    }
    return { src, off, read }
  }
  const peer = await open(first.panel, 'peer')
  const cards = []
  for (let i = 0; i < 9; i++) cards.push(await open(second.panel, String(i)))
  for (const card of [peer, ...cards]) assert.equal(card.read(), card.src)
  cards[0].off()
  assert.notEqual(cards[0].read(), cards[0].src)
  peer.off()
  first.dispose()
  await open(second.panel, 'new')
  const files = images(root)
  assert.ok(!files.includes(peer.src.slice(6)))
  assert.ok(!files.includes(cards[0].src.slice(6)))
  for (const card of cards.slice(1)) assert.equal(card.read(), card.src)
})

test('a shared package reclaims other hosts’ cards only after exit', { skip: !canRender() }, async t => {
  const root = tempPackage()
  const home = mkdtempSync(join(tmpdir(), 'assets-owner-'))
  const ledger = new UsageLedger({ home, externalSources: false })
  const peer = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd: home })
  t.after(() => {
    if (peer.exitCode === null) peer.kill()
    ledger.dispose()
    for (const dir of [root, home]) rmSync(dir, { recursive: true, force: true })
  })
  await once(peer, 'spawn')
  const { renderUsageImage } = await import(pathToFileURL(join(root, 'lib', 'render.js')).href)
  const name = 'usage-20261112-120000-p' + peer.pid + 'xabcdef0123456789.png'
  writeFileSync(join(root, 'assets', name), 'peer')
  for (let i = 0; i < 3; i++) await renderUsageImage({ ledger })
  assert.ok(images(root).includes(name))
  peer.stdin.end()
  await once(peer, 'exit')
  await renderUsageImage({ ledger })
  assert.ok(!images(root).includes(name))
})

test('the renderer publishes no asset for invalid output or a failed process', { skip: !canRender() }, async t => {
  const root = tempPackage()
  const home = mkdtempSync(join(tmpdir(), 'assets-output-'))
  mkdirSync(join(home, 'sessions'))
  const ledger = new UsageLedger({ home, externalSources: false })
  t.after(() => {
    ledger.dispose()
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })
  const { renderUsageImage } = await import(pathToFileURL(join(root, 'lib', 'render.js')).href)
  for (const ending of ['print({"width":1})', 'print(\'{"width":1,"height":2}\')', 'raise SystemExit(1)']) {
    writeFileSync(join(root, 'scripts', 'render.py'), [
      'import sys',
      'with open(sys.argv[2], "wb") as f: f.write(b"unfinished" * 100)',
      ending,
    ].join('\n'))
    await assert.rejects(renderUsageImage({ ledger, locale: 'en-US' }))
    assert.deepEqual(images(root), [])
  }
})

test('a symlinked assets root cannot redirect card publishing to the package root', { skip: !canRender() }, async t => {
  const root = tempPackage()
  const home = mkdtempSync(join(tmpdir(), 'assets-loop-'))
  const ledger = new UsageLedger({ home, externalSources: false })
  t.after(() => {
    ledger.dispose()
    for (const dir of [root, home]) rmSync(dir, { recursive: true, force: true })
  })
  const { renderUsageImage, safeEnsureDir } = await import(pathToFileURL(join(root, 'lib', 'render.js')).href)
  const assets = join(root, 'assets')
  rmSync(assets, { recursive: true })
  symlinkSync('.', assets, 'dir')
  await assert.rejects(renderUsageImage({ ledger, now: NOW }), /assets-dir-outside-package/)
  assert.equal(images(root).length, 0)
  const alias = join(home, 'alias')
  symlinkSync('/proc', alias, 'dir')
  assert.equal(safeEnsureDir(alias), false)
  assert.equal(safeEnsureDir('/'), false)
})
