// Installer behaviour that used to bite users: dry-run side effects, half-finished
// bridge downloads, overwritten local hardening, ignored upgrades, loose argument
// parsing and permission fixes that escaped $DSH_HOME.
import { BRIDGE_PINNED, BRIDGE_SHA256 } from '../lib/bridge-pin.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const INSTALLER = join(PKG, 'bin', 'install.mjs')
const OWN = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'))
const SOURCE = readFileSync(INSTALLER, 'utf8')
const BRIDGE_FILES = Object.keys(BRIDGE_SHA256)

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), '.installer-test-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  // Fake dsh/pnpm: log arguments, or fail when FAKE_FAIL is set.
  for (const name of ['dsh', 'pnpm']) {
    writeFileSync(
      join(bin, name),
      '#!/bin/sh\nif [ -n "$FAKE_FAIL" ]; then exit 1; fi\nif [ -n "$FAKE_LOG" ]; then echo "$@" >> "$FAKE_LOG"; fi\nexit 0\n',
      { mode: 0o755 },
    )
  }
  const env = { ...process.env, DSH_HOME: join(root, 'dsh'), PATH: `${bin}:${process.env.PATH}` }
  return { root, home: env.DSH_HOME, env }
}

function spawn(installer, args, env, nodeArgs = [], options = {}) {
  try {
    return { status: 0, stdout: execFileSync(process.execPath, [...nodeArgs, installer, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], ...options }) }
  } catch (error) {
    return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }
  }
}

function run(args, env, nodeArgs = [], options = {}) {
  return spawn(INSTALLER, args, env, nodeArgs, options)
}

function modeOf(path) {
  return statSync(path).mode & 0o777
}

/** A complete but purely synthetic bridge tree (hashes differ from the pin unless copied from upstream). */
function writeSyntheticBridge(dir) {
  for (const file of BRIDGE_FILES) {
    const path = join(dir, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `synthetic ${file}\n`)
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-go-bridge', version: '0.4.0' }))
}

/** Preload module that serves bridge downloads from $STUB_UPSTREAM instead of the network. */
const FETCH_STUB = `import { existsSync, readFileSync } from 'node:fs'
const UPSTREAM = process.env.STUB_UPSTREAM
const PREFIX = '/runtime/bridge/dsh-go-bridge/'
globalThis.fetch = async (url) => {
  const text = String(url)
  const at = text.indexOf(PREFIX)
  if (at === -1) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
  const file = UPSTREAM + '/' + decodeURIComponent(text.slice(at + PREFIX.length))
  if (!existsSync(file)) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
  const body = readFileSync(file)
  return new Response(body)
}
`

/** chmod every entry of a tree (never follows symlinks). */
function chmodTree(root, dirMode, fileMode) {
  const walk = (path) => {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return
    chmodSync(path, st.isDirectory() ? dirMode : fileMode)
    if (!st.isDirectory()) return
    for (const entry of readdirSync(path)) walk(join(path, entry))
  }
  walk(root)
}

function writePluginFiles(dir, version = OWN.version) {
  mkdirSync(join(dir, 'lib'), { recursive: true })
  const pkg = { name: OWN.name, version, main: OWN.main, dsh: OWN.dsh }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  writeFileSync(join(dir, OWN.main), 'export const name = ' + JSON.stringify(OWN.name))
  writeFileSync(join(dir, OWN.dsh.bundle.patch), 'name: ' + OWN.name)
}

function writePluginInstall(home, version) {
  const profile = join(home, 'profiles', 'web')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { [OWN.name]: version } }))
  const mod = join(profile, 'node_modules', OWN.name)
  mkdirSync(mod, { recursive: true })
  writePluginFiles(mod, version)
  return profile
}

test('--version and --help work without touching anything', () => {
  const box = sandbox()
  try {
    assert.equal(run(['--version'], box.env).stdout.trim(), OWN.version)
    const help = run(['--help'], box.env)
    assert.equal(help.status, 0)
    assert.match(help.stdout, /Usage:/)
    assert.match(help.stdout, /backs the old bridge up/, '--force bridge reinstall documents the backup')
    assert.equal(existsSync(join(box.home, 'profiles', 'web')), false)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('unknown flags and commands fail loudly instead of starting an install', () => {
  const box = sandbox()
  try {
    const badFlag = run(['install', '--nope'], box.env)
    assert.equal(badFlag.status, 2)
    assert.match(badFlag.stderr, /未知选项/)
    const badCmd = run(['frobnicate'], box.env)
    assert.equal(badCmd.status, 2)
    assert.match(badCmd.stderr, /未知命令/)
    const badFrom = run(['plugin', '--from', '--global'], box.env)
    assert.equal(badFrom.status, 2)
    assert.match(badFrom.stderr, /--from/)
    const badProfile = run(['status', '--profile', '../escape'], box.env)
    assert.equal(badProfile.status, 2)
    assert.match(badProfile.stderr, /profile/)
    assert.equal(existsSync(join(box.home, 'profiles', 'web')), false)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('--dry-run prints the plan and writes nothing (no bridge download)', () => {
  const box = sandbox()
  try {
    const out = run(['install', '--dry-run'], box.env)
    assert.equal(out.status, 0)
    assert.ok(out.stdout.includes('[dry-run] download ' + BRIDGE_FILES.length + ' files'))
    assert.match(out.stdout, /\[dry-run\] .*dsh plugin --profile web add/)
    assert.equal(existsSync(join(box.home, 'dsh-go', 'plugins', 'dsh-go-bridge')), false, 'dry-run must not write the bridge')
    assert.equal(existsSync(join(box.home, 'profiles', 'web')), false, 'dry-run must not touch the profile')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('a half-finished bridge directory is reported and never treated as installed', () => {
  const box = sandbox()
  try {
    const bridge = join(box.home, 'dsh-go', 'plugins', 'dsh-go-bridge')
    mkdirSync(bridge, { recursive: true })
    writeFileSync(join(bridge, 'package.json'), JSON.stringify({ name: 'dsh-go-bridge' }))
    const status = run(['status'], box.env)
    assert.equal(status.status, 0)
    assert.match(status.stdout, /不完整/)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('an older install is upgraded, the current one is left alone', () => {
  const box = sandbox()
  try {
    writePluginInstall(box.home, '0.0.1')
    const upgrade = run(['plugin', '--dry-run'], box.env)
    assert.equal(upgrade.status, 0)
    assert.match(upgrade.stdout, /升级/)
    // A git checkout installs itself; an npm install uses the published spec.
    assert.match(upgrade.stdout, new RegExp(`add (${PKG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${OWN.name}@${OWN.version})`))
    writePluginInstall(box.home, OWN.version)
    const skip = run(['plugin', '--dry-run'], box.env)
    assert.match(skip.stdout, /已是最新/)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('a leftover node_modules copy is not mistaken for a registered install', () => {
  const box = sandbox()
  try {
    const profile = join(box.home, 'profiles', 'web')
    mkdirSync(join(profile, 'node_modules', OWN.name), { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: {} }))
    writePluginFiles(join(profile, 'node_modules', OWN.name))
    const log = join(box.root, 'fake.log')
    const out = run(['plugin'], { ...box.env, FAKE_LOG: log })
    assert.equal(out.status, 0, out.stderr)
    assert.doesNotMatch(out.stdout, /已是最新/)
    assert.match(out.stdout, /没注册/)
    assert.match(readFileSync(log, 'utf8'), /plugin --profile web add/, 'the plugin is really registered')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('the pinned bridge hash manifest covers every downloaded file', () => {
  assert.match(BRIDGE_PINNED, /^[0-9a-f]{40}$/)
  assert.ok(BRIDGE_FILES.includes('lib/companion/request-admission.js'))
  assert.ok(BRIDGE_FILES.includes('lib/native/routes.js'))
  for (const file of BRIDGE_FILES) {
    assert.match(file, /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/)
    assert.match(BRIDGE_SHA256[file], /^[0-9a-f]{64}$/, file)
  }
})

test('a local directory --from is copied to a stable host path, not linked', () => {
  const box = sandbox()
  try {
    const source = join(box.root, 'source-600')
    mkdirSync(source, { recursive: true })
    writePluginFiles(source)
    chmodSync(source, 0o700)
    writeFileSync(join(source, '.env'), 'secret', { mode: 0o600 })
    chmodSync(join(source, '.env'), 0o600)
    const log = join(box.root, 'fake.log')
    const env = { ...box.env, FAKE_LOG: log }
    const out = run(['plugin', '--from', source], env)
    assert.equal(out.status, 0, out.stderr)
    const stable = join(box.home, 'dsh-go', 'plugins', OWN.name)
    assert.equal(existsSync(join(stable, 'package.json')), true, 'the package was copied under DSH_HOME')
    assert.equal(existsSync(join(stable, '.env')), false, 'private files stay out of the plugin copy')
    assert.equal(modeOf(join(source, '.env')), 0o600)
    const called = readFileSync(log, 'utf8')
    assert.ok(called.includes(stable), called)
    assert.ok(!called.includes(source), 'pnpm must not be pointed at the source directory')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('an install does not follow a profile symlink outside DSH_HOME and keeps modes', () => {
  const box = sandbox()
  try {
    const external = join(box.root, 'external-plugin')
    mkdirSync(join(external, 'lib'), { recursive: true })
    writeFileSync(join(external, '.env'), 'token\n')
    writeFileSync(join(external, 'tool'), '#!/bin/sh\n')
    writeFileSync(join(external, 'lib', 'run.sh'), '#!/bin/sh\n')
    chmodSync(join(external, '.env'), 0o600)
    chmodSync(join(external, 'tool'), 0o700)
    chmodSync(join(external, 'lib', 'run.sh'), 0o700)
    chmodSync(join(external, 'lib'), 0o700)
    chmodSync(external, 0o700)

    const profile = join(box.home, 'profiles', 'web')
    mkdirSync(join(profile, 'node_modules'), { recursive: true })
    symlinkSync(external, join(profile, 'node_modules', 'external-plugin'))
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'external-plugin': `link:${external}`, [OWN.name]: OWN.version } }))
    const other = join(profile, 'node_modules', 'other')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'secret.txt'), 'secret\n')
    chmodSync(join(other, 'secret.txt'), 0o600)
    chmodSync(profile, 0o700)

    const out = run(['plugin', '--force'], box.env)
    assert.equal(out.status, 0, out.stderr)

    assert.equal(modeOf(join(external, '.env')), 0o600, '0600 outside DSH_HOME must not become 0644')
    assert.equal(modeOf(join(external, 'tool')), 0o700, 'executable bit outside DSH_HOME must stay')
    assert.equal(modeOf(join(external, 'lib', 'run.sh')), 0o700)
    assert.equal(modeOf(join(external, 'lib')), 0o700)
    assert.equal(modeOf(external), 0o700)
    assert.equal(modeOf(join(other, 'secret.txt')), 0o600, 'unrelated profile files must not be chmodded')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('--dry-run does not change permissions of an existing install', () => {
  const box = sandbox()
  try {
    const profile = writePluginInstall(box.home, '0.0.1')
    const other = join(profile, 'node_modules', 'other')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'secret.txt'), 'secret\n')
    chmodSync(join(other, 'secret.txt'), 0o600)
    chmodSync(join(profile, 'node_modules', OWN.name, 'package.json'), 0o600)
    chmodSync(profile, 0o700)

    const out = run(['plugin', '--dry-run'], box.env)
    assert.equal(out.status, 0, out.stderr)
    assert.match(out.stdout, /\[dry-run\]/)
    assert.equal(modeOf(join(other, 'secret.txt')), 0o600, 'dry-run must not chmod unrelated files')
    assert.equal(modeOf(join(profile, 'node_modules', OWN.name, 'package.json')), 0o600, 'dry-run must not chmod the installed package')
    assert.equal(modeOf(profile), 0o700, 'dry-run must not chmod the profile directory')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('--from pointing at the host copy itself does not delete it', () => {
  const box = sandbox()
  try {
    const stable = join(box.home, 'dsh-go', 'plugins', OWN.name)
    mkdirSync(stable, { recursive: true })
    writePluginFiles(stable)
    const log = join(box.root, 'fake.log')
    const out = run(['plugin', '--from', stable], { ...box.env, FAKE_LOG: log })
    assert.equal(out.status, 0, out.stderr)
    assert.match(out.stdout, /源目录就是本机插件副本/)
    assert.equal(existsSync(join(stable, 'package.json')), true, 'the host copy must survive')
    assert.ok(readFileSync(log, 'utf8').includes(stable), 'the existing copy is what gets installed')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('--force --dry-run lists existing bridge files that differ from the pin without writing', () => {
  const box = sandbox()
  try {
    const bridge = join(box.home, 'dsh-go', 'plugins', 'dsh-go-bridge')
    writeSyntheticBridge(bridge)
    writeFileSync(join(bridge, 'lib', 'index.js'), '// local hardening\n')
    mkdirSync(join(box.home, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(box.home, 'profiles', 'web', 'package.json'), JSON.stringify({ dependencies: { 'dsh-go-bridge': `link:${bridge}` } }))

    const out = run(['bridge', '--force', '--dry-run'], box.env)
    assert.equal(out.status, 0, out.stderr)
    assert.ok(out.stdout.includes(BRIDGE_FILES.length + ' 个文件与本安装器 pin 的版本不同'))
    assert.match(out.stdout, /lib\/index\.js/)
    assert.ok(out.stdout.includes('[dry-run] download ' + BRIDGE_FILES.length + ' files'))
    assert.match(out.stdout, /\[dry-run\] backup/)
    assert.equal(readFileSync(join(bridge, 'lib', 'index.js'), 'utf8'), '// local hardening\n', 'dry-run must not replace anything')
    assert.deepEqual(readdirSync(join(box.home, 'dsh-go', 'plugins')), ['dsh-go-bridge'])
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('--force bridge reinstall keeps a timestamped backup of the old bridge', () => {
  const box = sandbox()
  try {
    const plugins = join(box.home, 'dsh-go', 'plugins')
    const bridge = join(plugins, 'dsh-go-bridge')
    writeSyntheticBridge(bridge)
    writeFileSync(join(bridge, 'lib', 'index.js'), '// local hardening\n')
    mkdirSync(join(box.home, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(box.home, 'profiles', 'web', 'package.json'), JSON.stringify({ dependencies: { 'dsh-go-bridge': `link:${bridge}` } }))

    const upstream = join(box.root, 'upstream')
    writeSyntheticBridge(upstream)
    const stub = join(box.root, 'stub-fetch.mjs')
    writeFileSync(stub, FETCH_STUB)
    const env = { ...box.env, STUB_UPSTREAM: upstream, DSH_GO_BRIDGE_REF: '0123456789abcdef0123456789abcdef01234567', DSH_GO_BRIDGE_ALLOW_UNPINNED: '1' }
    const out = run(['bridge', '--force'], env, ['--import', stub])
    assert.equal(out.status, 0, out.stderr)
    assert.match(out.stdout, /旧桥接已备份到/)
    assert.equal(readFileSync(join(bridge, 'lib', 'index.js'), 'utf8'), 'synthetic lib/index.js\n', 'pinned files are swapped in')
    const backups = readdirSync(plugins).filter((name) => /^dsh-go-bridge\.bak-\d{8}-\d{6}(-\d+)?$/.test(name))
    assert.equal(backups.length, 1, `expected one backup, got ${backups.join(',')}`)
    assert.match(readFileSync(join(plugins, backups[0], 'lib', 'index.js'), 'utf8'), /local hardening/)
    assert.equal(readdirSync(plugins).some((name) => name.includes('.partial-')), false, 'staging dir is cleaned up')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('status explains an unreadable install instead of printing [object Object]', (t) => {
  const box = sandbox()
  try {
    const profile = writePluginInstall(box.home, OWN.version)
    const pkgJson = join(profile, 'node_modules', OWN.name, 'package.json')

    const capture = (fn) => {
      try {
        return { status: 0, stdout: fn(), stderr: '' }
      } catch (error) {
        return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }
      }
    }

    let out
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      if (process.platform !== 'linux') return t.skip('needs setpriv (linux) to drop root for a 0600 file')
      try {
        execFileSync('setpriv', ['--help'], { stdio: 'ignore' })
      } catch {
        return t.skip('setpriv is not available')
      }
      // The unprivileged user needs to traverse both the sandbox and the Node path.
      const traversable = (target) => {
        let current = target
        for (;;) {
          let st
          try {
            st = statSync(current)
          } catch {
            return false
          }
          if (st.isDirectory() && (st.mode & 0o001) === 0) return false
          const parent = dirname(current)
          if (parent === current) return true
          current = parent
        }
      }
      // The sandbox tree itself is opened up by chmodTree() below, so only the path
      // above it has to be traversable already.
      if (!traversable(dirname(box.root)) || !traversable(process.execPath)) {
        return t.skip('the sandbox is not traversable by an unprivileged uid')
      }
      const pkgCopy = join(box.root, 'pkg')
      mkdirSync(pkgCopy, { recursive: true })
      cpSync(join(PKG, 'bin'), join(pkgCopy, 'bin'), { recursive: true })
      cpSync(join(PKG, 'lib'), join(pkgCopy, 'lib'), { recursive: true })
      cpSync(join(PKG, 'package.json'), join(pkgCopy, 'package.json'))
      chmodTree(box.root, 0o755, 0o644)
      writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { [OWN.name]: OWN.version } }))
      chmodSync(join(profile, 'node_modules', OWN.name, 'package.json'), 0o600)
      out = capture(() => execFileSync('setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', 'env', `DSH_HOME=${box.home}`, 'PATH=/usr/bin:/bin', process.execPath, join(pkgCopy, 'bin', 'install.mjs'), 'status'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
      assert.equal(out.status, 0, `the dropped-uid status run must succeed: ${out.stderr}`)
    } else {
      chmodSync(pkgJson, 0o000)
      out = run(['status'], box.env)
      chmodSync(pkgJson, 0o644)
    }
    assert.match(out.stdout, /当前用户读不到/)
    assert.doesNotMatch(out.stdout, /\[object Object\]/)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('--dry-run prints the plan even when dsh and pnpm are missing', () => {
  const box = sandbox()
  try {
    const empty = join(box.root, 'empty-path')
    mkdirSync(empty)
    const out = run(['install', '--dry-run'], { ...box.env, PATH: empty })
    assert.equal(out.status, 0, out.stderr)
    assert.ok(out.stdout.includes('[dry-run] download ' + BRIDGE_FILES.length + ' files'))
    assert.doesNotMatch(out.stdout, /找不到 dsh/)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('status reports a corrupted or unregistered bridge without claiming integrity', () => {
  const box = sandbox()
  try {
    const bridge = join(box.home, 'dsh-go', 'plugins', 'dsh-go-bridge')
    writeSyntheticBridge(bridge)
    const profile = join(box.home, 'profiles', 'web')
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: {} }))

    let out = run(['status'], box.env)
    assert.ok(out.stdout.includes(BRIDGE_FILES.length + ' 个文件与 pin 不同'))
    assert.match(out.stdout, /未注册到 profile/)

    writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-go-bridge': `link:${bridge}` } }))
    out = run(['status'], box.env)
    assert.doesNotMatch(out.stdout, /未注册到 profile/)

    rmSync(join(bridge, 'lib', 'index.js'))
    out = run(['status'], box.env)
    assert.match(out.stdout, /不完整（缺 1 个文件）/)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('the installer refuses to copy itself when run from the host plugin copy', () => {
  const box = sandbox()
  try {
    const stable = join(box.home, 'dsh-go', 'plugins', OWN.name)
    mkdirSync(stable, { recursive: true })
    cpSync(join(PKG, 'bin'), join(stable, 'bin'), { recursive: true })
    cpSync(join(PKG, 'lib'), join(stable, 'lib'), { recursive: true })
    cpSync(join(PKG, 'package.json'), join(stable, 'package.json'))
    const out = spawn(join(stable, 'bin', 'install.mjs'), ['plugin'], { ...box.env, FAKE_FAIL: '1' })
    assert.notEqual(out.status, 0)
    assert.match(`${out.stdout}${out.stderr}`, /运行在宿主插件副本里/)
    assert.equal(existsSync(join(stable, 'package.json')), true, 'the host copy must survive the failed npm install')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('the installer no longer carries dead bridge helpers', () => {
  assert.doesNotMatch(SOURCE, /function bridgePresent\(/)
  assert.doesNotMatch(SOURCE, /function has\(/)
  assert.doesNotMatch(SOURCE, /readable-check below still warns/)
})

test('a DSH_HOME under /proc fails fast instead of hanging on mkdir', () => {
  const box = sandbox()
  try {
    const out = run(['install'], { ...box.env, DSH_HOME: '/proc/audit-dsh-should-not-hang' }, [], { timeout: 10_000 })
    assert.notEqual(out.status, 0)
    assert.match(out.stderr, /\/proc|sys|dev/)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('--from a pseudo filesystem directory fails fast', () => {
  const box = sandbox()
  try {
    const out = run(['plugin', '--from', '/proc/self'], box.env, [], { timeout: 10_000 })
    assert.notEqual(out.status, 0)
    assert.match(out.stderr, /\/proc|sys|dev/)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('bridge inventory lists symlinks as leaves and never scans through them', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const bridge = join(box.home, 'dsh-go', 'plugins', 'dsh-go-bridge')
  writeSyntheticBridge(bridge)
  const external = join(box.root, 'outside')
  mkdirSync(external)
  writeFileSync(join(external, 'unrelated.txt'), 'untouched')
  symlinkSync(external, join(bridge, 'external'))
  symlinkSync('.', join(bridge, 'loop'))
  writeFileSync(join(bridge, 'lib', 'custom.js'), '')
  const result = run(['bridge', '--force', '--dry-run'], box.env, [], { timeout: 5000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /另有 3 个/)
  assert.match(result.stdout, /lib\/custom\.js/)
  assert.doesNotMatch(result.stdout, /unrelated\.txt|loop\//)
  assert.equal(run(['status'], box.env, [], { timeout: 5000 }).status, 0)
})

test('a local symlink installs independent bytes and leaves source control and exports behind', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const dir = join(box.root, 'temporary-source')
  const link = join(box.root, 'source link')
  writePluginFiles(dir)
  mkdirSync(join(dir, '.git'))
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets', 'usage-20261213-101500-old.png'), 'private')
  writeFileSync(join(dir, 'assets', 'placeholder.png'), 'included')
  symlinkSync(dir, link, 'dir')
  const out = run(['plugin', '--from', link], box.env)
  assert.equal(out.status, 0, out.stderr)
  rmSync(dir, { recursive: true })
  const stable = join(box.home, 'dsh-go', 'plugins', OWN.name)
  assert.ok(lstatSync(stable).isDirectory())
  assert.ok(existsSync(join(stable, OWN.main)))
  assert.ok(!existsSync(join(stable, '.git')))
  assert.deepEqual(readdirSync(join(stable, 'assets')), ['placeholder.png'])
})

test('a failed registration restores the plugin and bridge, even with a manual backup', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const plugins = join(box.home, 'dsh-go', 'plugins')
  const source = join(box.root, 'update')
  const stable = join(plugins, OWN.name)
  const bridge = join(plugins, 'dsh-go-bridge')
  const upstream = join(box.root, 'upstream')
  const stub = join(box.root, 'fetch.mjs')
  writePluginFiles(source)
  writePluginFiles(stable, '0.1.2')
  writePluginFiles(stable + '.bak-20260821', '0.1.1')
  writeSyntheticBridge(bridge)
  writeFileSync(join(bridge, 'lib', 'index.js'), 'old bridge')
  writeSyntheticBridge(upstream)
  writeFileSync(stub, FETCH_STUB)
  const env = { ...box.env, STUB_UPSTREAM: upstream, DSH_GO_BRIDGE_REF: 'a'.repeat(40), DSH_GO_BRIDGE_ALLOW_UNPINNED: '1', FAKE_FAIL: '1' }
  for (const cmd of [['plugin', '--from', source], ['bridge', '--force']]) {
    const out = run(cmd, env, ['--import', stub])
    assert.notEqual(out.status, 0)
    assert.match(out.stderr, /旧副本已还原/)
    assert.equal(readdirSync(plugins).some(name => name.includes('.partial-')), false)
  }
  const version = root => JSON.parse(readFileSync(join(root, 'package.json'))).version
  assert.equal(version(stable), '0.1.2')
  assert.equal(readFileSync(join(bridge, 'lib', 'index.js'), 'utf8'), 'old bridge')
  assert.equal(run(['plugin', '--from', source], box.env).status, 0)
  assert.equal(version(stable), OWN.version)
  assert.equal(version(stable + '.bak-20260821'), '0.1.1')
})

test('invalid sources cannot displace a working copy or start a bridge download', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const source = join(box.root, 'update')
  const stable = join(box.home, 'dsh-go', 'plugins', OWN.name)
  const log = join(box.root, 'registered')
  writePluginFiles(stable, '0.1.2')
  const env = { ...box.env, FAKE_LOG: log }
  for (const missing of ['package.json', OWN.main, OWN.dsh.bundle.patch]) {
    writePluginFiles(source)
    rmSync(join(source, missing))
    const out = run(['plugin', '--from', source], env)
    assert.notEqual(out.status, 0)
    assert.equal(JSON.parse(readFileSync(join(stable, 'package.json'))).version, '0.1.2')
  }
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'other-package', version: '1.2.3' }))
  const out = run(['install', '--dry-run', '--from', source], env)
  assert.notEqual(out.status, 0)
  assert.doesNotMatch(out.stdout, /download/)
  assert.ok(!existsSync(log))
})

test('prerelease and incomplete copies of the current version are not skipped', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const profile = writePluginInstall(box.home, OWN.version + '-rc.1')
  assert.match(run(['plugin', '--dry-run'], box.env).stdout, /升级/)
  writePluginInstall(box.home, OWN.version)
  rmSync(join(profile, 'node_modules', OWN.name, OWN.main))
  assert.match(run(['status'], box.env).stdout, /文件不完整/)
  assert.match(run(['plugin', '--dry-run'], box.env).stdout, /重装/)
})

test('installer validates root and symlinked destinations before making changes', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const link = join(box.root, 'pseudo')
  symlinkSync('/proc', link, 'dir')
  for (const home of ['/', '//', link, join(link, 'missing', 'child')]) {
    const out = run(['plugin', '--dry-run'], { ...box.env, DSH_HOME: home }, [], { timeout: 5000 })
    assert.equal(out.status, 2)
    assert.match(out.stderr, /根目录|\/proc/)
  }
})

test('a disabled profile layer is not advertised as active, or silently re-enabled', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const profile = writePluginInstall(box.home, OWN.version)
  const manifest = { dependencies: { [OWN.name]: OWN.version }, dsh: { profile: { bundles: ['another'] } } }
  writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest))
  const log = join(box.root, 'called')
  const env = { ...box.env, FAKE_LOG: log }
  for (const cmd of ['status', 'plugin']) {
    const out = run([cmd], env)
    assert.equal(out.status, 0, out.stderr)
    assert.match(out.stdout, /未启用/)
    assert.doesNotMatch(out.stdout, /已是最新且已注册|装好了/)
  }
  assert.equal(existsSync(log), false)
  assert.deepEqual(JSON.parse(readFileSync(join(profile, 'package.json'))), manifest)
})

test('local upgrades reject malformed semver while accepting valid prerelease and build identifiers', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const source = join(box.root, 'versioned')
  for (const suffix of ['-.', '-rc..1', '-01', '+bad_tag', '-rc+']) {
    writePluginFiles(source, OWN.version + suffix)
    assert.notEqual(run(['plugin', '--from', source, '--dry-run'], box.env).status, 0)
  }
  writePluginFiles(source, OWN.version + '-rc.2+build.008')
  assert.equal(run(['plugin', '--from', source, '--dry-run'], box.env).status, 0)
})

test('a locally adapted bridge with a smaller manifest is preserved on upgrade', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const bridge = join(box.home, 'dsh-go', 'plugins', 'dsh-go-bridge')
  writeSyntheticBridge(bridge)
  rmSync(join(bridge, 'lib', 'exec-hosts'), { recursive: true })
  const profile = join(box.home, 'profiles', 'web')
  mkdirSync(join(profile, 'node_modules'), { recursive: true })
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-go-bridge': 'link:' + bridge } }))
  symlinkSync(bridge, join(profile, 'node_modules', 'dsh-go-bridge'))
  const status = run(['status'], box.env)
  assert.match(status.stdout, /自定义版本/)
  assert.doesNotMatch(status.stdout, /不完整/)
  const install = run(['bridge', '--dry-run'], box.env)
  assert.equal(install.status, 0)
  assert.match(install.stdout, /保留现有自定义/)
  assert.doesNotMatch(install.stdout, /download|plugin --profile/)
  rmSync(join(bridge, 'lib', 'native', 'core.js'))
  assert.match(run(['status'], box.env).stdout, /不完整/)
  assert.match(run(['bridge', '--dry-run'], box.env).stderr, /保留原目录/)
})

test('a bridge installed separately in this profile is neither replaced nor relinked', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const profile = join(box.home, 'profiles', 'web')
  const bridge = join(profile, 'node_modules', 'dsh-go-bridge')
  writeSyntheticBridge(bridge)
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-go-bridge': '0.5.0' } }))
  const status = run(['status'], box.env)
  assert.match(status.stdout, /另行安装/)
  const result = run(['bridge', '--dry-run'], box.env)
  assert.equal(result.status, 0)
  assert.doesNotMatch(result.stdout, /download|plugin --profile/)
  assert.match(run(['bridge', '--force', '--dry-run'], box.env).stdout, /download/)
})

test('a package tree that fails pin verification leaves no stage or profile behind', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const upstream = join(box.root, 'upstream')
  writeSyntheticBridge(upstream)
  const stub = join(box.root, 'stub.mjs')
  writeFileSync(stub, FETCH_STUB)
  const result = run(['bridge'], { ...box.env, STUB_UPSTREAM: upstream }, ['--import', stub])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /哈希不匹配/)
  assert.deepEqual(readdirSync(join(box.home, 'dsh-go', 'plugins')), [])
  assert.equal(existsSync(join(box.home, 'profiles')), false)
})

test('declared runtime files are checked on install, repair and status', t => {
  const box = sandbox()
  t.after(() => rmSync(box.root, { recursive: true, force: true }))
  const profile = writePluginInstall(box.home, OWN.version)
  const source = join(profile, 'node_modules', OWN.name)
  const files = ['lib/sources/claude.js', 'scripts/render.py', 'assets/placeholder.png']
  for (const file of files) {
    mkdirSync(dirname(join(source, file)), { recursive: true })
    writeFileSync(join(source, file), 'content')
  }
  writeFileSync(join(source, 'package.json'), JSON.stringify({ ...OWN, files: [...files, OWN.main] }))
  writeFileSync(join(source, 'lib', 'draft.js'), 'local only')
  writeFileSync(join(source, 'assets', 'private.png'), 'local only')
  const out = run(['plugin', '--from', source], box.env)
  assert.equal(out.status, 0, out.stderr)
  const copy = join(box.home, 'dsh-go', 'plugins', OWN.name)
  for (const file of files) assert.ok(existsSync(join(copy, file)))
  for (const file of ['lib/draft.js', 'assets/private.png']) assert.equal(existsSync(join(copy, file)), false)
  for (const file of files) {
    writeFileSync(join(source, file), '')
    assert.match(run(['status'], box.env).stdout, /文件不完整/)
    assert.match(run(['plugin', '--dry-run'], box.env).stdout, /重装/)
    assert.notEqual(run(['plugin', '--from', source, '--dry-run'], box.env).status, 0)
    writeFileSync(join(source, file), 'content')
  }
})
