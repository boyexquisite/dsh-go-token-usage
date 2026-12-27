#!/usr/bin/env node
// Remote engines need the native bridge. The phone app ships its own.
import { existsSync, lstatSync, realpathSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, parse, relative, resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { isPseudoFsPath, resolveExecutable, resolveHome } from '../lib/exec.js'
import { BRIDGE_PINNED, BRIDGE_SHA256, OLD_BRIDGE_ENTRY, OLD_BRIDGE_TREE } from '../lib/bridge-pin.js'
import { activateStaged, swapIn, withStage } from '../lib/swap.js'

const OWN = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const BRIDGE_REPO = 'ccch1mneyyy/dsh-Go'
const BRIDGE_REF = (process.env.DSH_GO_BRIDGE_REF || BRIDGE_PINNED).toLowerCase()
const BRIDGE_SRC = 'runtime/bridge/dsh-go-bridge'
const BRIDGE_FILES = Object.keys(BRIDGE_SHA256)

const BRIDGE_CORE = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/native/core.js', 'lib/native/routes.js']

const COMMANDS = new Set(['install', 'bridge', 'plugin', 'status', 'help'])
const BOOL_FLAGS = new Set(['help', 'version', 'no-bridge', 'force', 'dry-run'])
const VALUE_FLAGS = new Set(['profile', 'from'])
function parseArgs(raw) {
  const parsed = { command: 'install', flags: new Set(), values: new Map() }
  for (let i = 0; i < raw.length; i += 1) {
    const arg = raw[i]
    if (arg === '-h') { parsed.flags.add('help'); continue }
    if (arg === '-v') { parsed.flags.add('version'); continue }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      const inline = eq === -1 ? undefined : arg.slice(eq + 1)
      if (BOOL_FLAGS.has(name)) {
        if (inline !== undefined) throw new Error(`--${name} 不接受值`)
        parsed.flags.add(name)
        continue
      }
      if (!VALUE_FLAGS.has(name)) throw new Error(`未知选项 --${name}（用 --help 看用法）`)
      let value = inline
      if (value === undefined) {
        const next = raw[i + 1]
        if (next === undefined || next.startsWith('-')) throw new Error(`--${name} 需要一个值`)
        value = next
        i += 1
      }
      if (value === '') throw new Error(`--${name} 需要一个值`)
      if (parsed.values.has(name)) throw new Error(`--${name} 重复了`)
      parsed.values.set(name, value)
      continue
    }
    if (!COMMANDS.has(arg)) throw new Error(`未知命令 ${arg}（可用：install / bridge / plugin / status / help）`)
    if (parsed.command !== 'install' || parsed.commandExplicit === true) throw new Error(`命令重复：${arg}`)
    parsed.command = arg
    parsed.commandExplicit = true
  }
  return parsed
}
let parsed
try {
  parsed = parseArgs(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
}
const command = parsed.command
const flag = (name) => parsed.flags.has(name)
const value = (name, fallback) => parsed.values.get(name) ?? fallback
function versionOf(text) {
  if (typeof text !== 'string' || text.length > 256) return undefined
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text)
  if (!match || match[4]?.split('.').some(part => /^0\d+$/.test(part))) return undefined
  const parts = match.slice(1, 4).map(Number)
  return parts.every(Number.isSafeInteger) ? { parts, prerelease: match[4] } : undefined
}

function versionAtLeast(have, want) {
  const a = versionOf(have)
  const b = versionOf(want)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] > b.parts[i]
  }
  return !a.prerelease || a.prerelease === b.prerelease
}

if (flag('version')) {
  console.log(OWN.version)
  process.exit(0)
}

if (flag('help') || command === 'help') {
  console.log(`dsh-go-token-usage ${OWN.version}

Usage:
  npx ${OWN.name} install [--profile web] [--no-bridge] [--from <spec>]
                        (an older install is upgraded automatically)
  npx ${OWN.name} bridge  [--profile web] [--force]
  npx ${OWN.name} plugin  [--profile web] [--from <spec>]
  npx ${OWN.name} status  [--profile web]

Options:
  --version         print this package version and exit
  --profile <name>  DSH profile to install into (default: web, which dsh-go uses)
  --from <spec>     install the plugin from an npm spec / tarball / directory instead
                    of the published package name
  --no-bridge       skip the bridge step
  --force           reinstall even when already present (also upgrades); a
                    bridge reinstall backs the old bridge up first
  --dry-run         print the plan without downloading or writing anything

The status strip, panel and turn notes appear only on hosts that serve the
dsh-go bridge: the phone app's built-in engine has it, a remote host needs it
once (this script installs it). On a phone app-runtime host the built-in bridge
is never replaced, not even by --force.`)
  process.exit(0)
}

const profile = value('profile', 'web')
if (!/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(profile) || profile === '.' || profile === '..') {
  console.error(`profile 名不合法：${profile}`)
  process.exit(2)
}
const fromSpec = value('from', undefined)
if (fromSpec !== undefined && (!fromSpec.trim() || fromSpec.trim().startsWith('-'))) {
  console.error('--from 的值不能为空或以 - 开头')
  process.exit(2)
}
if (process.env.DSH_GO_BRIDGE_REF !== undefined && !/^[0-9a-f]{40}$/i.test(process.env.DSH_GO_BRIDGE_REF)) {
  console.error('DSH_GO_BRIDGE_REF 必须是 40 位 commit SHA')
  process.exit(2)
}
if (BRIDGE_REF !== BRIDGE_PINNED && process.env.DSH_GO_BRIDGE_ALLOW_UNPINNED !== '1') {
  console.error('自定义 DSH_GO_BRIDGE_REF 会跳过逐文件哈希校验；如已核对 commit 内容，'
    + '设 DSH_GO_BRIDGE_ALLOW_UNPINNED=1 后重试')
  process.exit(2)
}
const rawDshHome = String(process.env.DSH_HOME ?? '').trim()
// Check the nearest existing ancestor before recursive mkdir, including
// a symlink to a pseudo filesystem with a not-yet-created child.
function checkDirectory(dir, label) {
  const full = resolve(dir)
  let parent = full
  for (;;) {
    try {
      const physical = realpathSync(parent)
      const target = resolve(physical, relative(parent, full))
      if (target === parse(target).root || isPseudoFsPath(full) || isPseudoFsPath(target)) {
        console.error(label + ' 不能指向根目录、/proc、/sys 或 /dev')
        process.exit(2)
      }
      return
    } catch (error) {
      if (error?.code !== 'ENOENT' || parent === dirname(parent)) throw error
      parent = dirname(parent)
    }
  }
}
if (rawDshHome) checkDirectory(rawDshHome, 'DSH_HOME')
const dshHome = resolve(resolveHome())
checkDirectory(dshHome, 'DSH_HOME')
const pluginsDir = join(dshHome, 'dsh-go', 'plugins')
const bridgeDir = join(pluginsDir, 'dsh-go-bridge')
const profileDir = join(dshHome, 'profiles', profile)
const profilePkgPath = join(profileDir, 'package.json')
checkDirectory(pluginsDir, '插件目录')
checkDirectory(profileDir, 'profile')
const appRuntime = existsSync('/etc/dsh-app/runtime.json')
// Never run dsh/pnpm out of a world-writable PATH entry (rooted phone / Adb shell).
const dshBin = resolveExecutable('dsh')
const pnpmBin = resolveExecutable('pnpm')
if (typeof process.getuid === 'function' && process.getuid() === 0) {
  console.log('· 以 root 运行：请确认目标主机上的 DSH 引擎也用同一用户运行，否则它可能读不到刚装的文件')
}

function readManifest(file) {
  const st = statSync(file)
  if (!st.isFile() || st.size > 1024 * 1024) throw new Error('无法读取插件清单 ' + file)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function profilePkg() {
  try {
    return readManifest(profilePkgPath)
  } catch {
    return undefined
  }
}

function deps() {
  return profilePkg()?.dependencies ?? {}
}

// DSH keeps installed dependencies when a bundle is switched off.
function inactive(name) {
  const manifest = profilePkg()
  const bundles = manifest?.dsh?.profile?.bundles
  return manifest?.dependencies?.[name] !== undefined && Array.isArray(bundles) && !bundles.includes(name)
}

/** Files of the installed bridge that are missing or differ from the pinned upstream bytes. */
function bridgeHealth() {
  const root = lstatSync(bridgeDir, { throwIfNoEntry: false })
  if (!root) return { present: false, missing: [], differs: [], extra: [], verified: false }
  const found = new Map()
  const extra = []
  const differs = []
  const verified = BRIDGE_REF === BRIDGE_PINNED
  const dirs = root.isDirectory() ? [''] : []
  // Never walk links, .git, node_modules or unknown directories.
  while (dirs.length) {
    const prefix = dirs.pop()
    for (const name of readdirSync(join(bridgeDir, prefix))) {
      const rel = prefix ? prefix + '/' + name : name
      const full = join(bridgeDir, rel)
      const stat = lstatSync(full)
      if (stat.isDirectory() && BRIDGE_FILES.some(file => file.startsWith(rel + '/'))) {
        dirs.push(rel)
        continue
      }
      if (!Object.hasOwn(BRIDGE_SHA256, rel) || !stat.isFile()) {
        extra.push(rel)
        continue
      }
      const digest = verified && stat.size <= 4 * 1024 * 1024
        ? createHash('sha256').update(readFileSync(full)).digest('hex') : ''
      found.set(rel, digest)
      if (verified && digest !== BRIDGE_SHA256[rel]) differs.push(rel)
    }
  }
  const missing = BRIDGE_FILES.filter(file => !found.has(file))
  const oldEntry = found.get('lib/index.js') === OLD_BRIDGE_ENTRY
  const previous = oldEntry && !extra.length && createHash('sha256')
    .update([...found].map(([file, hash]) => file + ':' + hash).sort().join('\n')).digest('hex') === OLD_BRIDGE_TREE
  const custom = !previous && (!root.isDirectory() || extra.length > 0 || differs.length > 0 || !verified)
  const missingCore = BRIDGE_CORE.some(file => missing.includes(file))
  const localLayout = custom && !missingCore && found.get('lib/index.js') !== BRIDGE_SHA256['lib/index.js']
  return { present: true, missing, differs, extra, verified, previous, oldEntry, custom, missingCore, localLayout }
}

function separateBridge() {
  const module = join(profileDir, 'node_modules', 'dsh-go-bridge')
  if (!existsSync(module)) return false
  return !existsSync(bridgeDir) || realpathSync(module) !== realpathSync(bridgeDir)
}

function pluginPresent() {
  return deps()[OWN.name] !== undefined
}

/** Real paths equal (both must exist); used to refuse copying a directory onto itself. */
async function samePath(a, b) {
  const [realA, realB] = await Promise.all([realpath(a).catch(() => undefined), realpath(b).catch(() => undefined)])
  return realA !== undefined && realB !== undefined && realA === realB
}

function stampNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Both binaries fail the same way on Windows: the shims need a shell. */
const WINDOWS_UNSUPPORTED = 'Windows 暂不支持这个安装器：dsh / pnpm 在 Windows 上是 .cmd shim，无法安全地不经 shell 执行。请在 WSL 里安装，或按 README 手动安装。'

function requireEnv() {
  if (dshBin === undefined) {
    console.error(process.platform === 'win32'
      ? WINDOWS_UNSUPPORTED
      : '找不到 dsh 命令（或它只在相对/可被他人写的目录里）：先在目标主机装好 DSH，并让 dsh 出现在安全的 PATH 目录里。')
    process.exit(1)
  }
  if (pnpmBin === undefined) {
    console.error(process.platform === 'win32'
      ? WINDOWS_UNSUPPORTED
      : '找不到 pnpm（或它只在相对/可被他人写的目录里）：dsh plugin add 需要 pnpm。先装一个再重试。')
    process.exit(1)
  }
}

const BINARIES = () => ({ dsh: dshBin ?? 'dsh', pnpm: pnpmBin ?? 'pnpm' })

function run(cmd, cmdArgs) {
  const bin = BINARIES()[cmd] ?? cmd
  if (flag('dry-run')) {
    console.log(`[dry-run] ${bin} ${cmdArgs.map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`)
    return
  }
  execFileSync(bin, cmdArgs, { stdio: 'inherit', env: { ...process.env, DSH_HOME: dshHome } })
}

async function fetchBridgeFile(file) {
  const url = `https://raw.githubusercontent.com/${BRIDGE_REPO}/${BRIDGE_REF}/${BRIDGE_SRC}/${file}`
  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000) })
      if (!res.ok) {
        await res.body?.cancel()
        throw new Error(`HTTP ${res.status}`)
      }
      const limit = 4 * 1024 * 1024
      let size = 0
      const chunks = []
      for await (const chunk of res.body) {
        size += chunk.length
        if (size > limit) throw new Error('文件过大')
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks, size)
      if (body.length === 0) throw new Error('空文件')
      if (BRIDGE_REF === BRIDGE_PINNED) {
        const got = createHash('sha256').update(body).digest('hex')
        const want = BRIDGE_SHA256[file]
        if (want === undefined) throw new Error(`没有 ${file} 的哈希，拒绝安装`)
        if (got !== want) throw new Error(`哈希不匹配（${file}：期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`)
      }
      return body
    } catch (error) {
      lastError = error
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
    }
  }
  throw new Error(`下载 ${file} 失败（${lastError.message}）`)
}

async function downloadBridge() {
  console.log(`→ 从上游 ${BRIDGE_REPO}@${BRIDGE_REF.slice(0, 7)} 下载 dsh-go 桥接…`)
  if (BRIDGE_REF !== BRIDGE_PINNED) console.log('· 自定义 BRIDGE_REF：跳过文件哈希校验')
  // Download into a staging directory and only swap it in once every file is
  // there: a half-finished download must never look installed.
  await mkdir(pluginsDir, { recursive: true })
  return withStage(bridgeDir, async stage => {
    // Wait for the whole batch, even on failure, before removing the stage.
    const width = 6
    for (let start = 0; start < BRIDGE_FILES.length; start += width) {
      const batch = BRIDGE_FILES.slice(start, start + width)
      const fetched = await Promise.allSettled(batch.map(async file => {
        const body = await fetchBridgeFile(file)
        const target = join(stage, file)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, body)
      }))
      const failed = fetched.find(item => item.status === 'rejected')
      if (failed) throw failed.reason
      const done = start + batch.length
      if (done < BRIDGE_FILES.length && done % 12 === 0) console.log('  ' + done + '/' + BRIDGE_FILES.length)
    }
    const pkg = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'))
    if (pkg.name !== 'dsh-go-bridge') throw new Error(`下载内容不是 dsh-go-bridge（name=${pkg.name}）`)
    const missing = BRIDGE_FILES.filter((file) => !existsSync(join(stage, file)))
    if (missing.length > 0) throw new Error(`下载不完整：缺 ${missing.join(', ')}`)
    if (!flag('force') && (bridgeHealth().custom || separateBridge())) {
      throw new Error('下载期间检测到新的本地桥接，已保留原目录。请核对 status')
    }
    const base = bridgeDir + '.bak-' + stampNow()
    let backup = base
    for (let n = 2; lstatSync(backup, { throwIfNoEntry: false }); n++) backup = base + '-' + n
    const moved = await activateStaged(stage, bridgeDir, backup, register)
    if (moved) console.log('· 旧桥接已备份到 ' + backup)
    console.log('  ' + BRIDGE_FILES.length + '/' + BRIDGE_FILES.length + ' 完成')
  })
}

function register(spec) {
  run('dsh', ['plugin', '--profile', profile, 'add', spec])
}

async function ensureBridge() {
  if (flag('no-bridge')) {
    console.log('· 跳过桥接（--no-bridge）')
    return
  }
  if (appRuntime) {
    // A forced reinstall here would replace the app's built-in (and locally
    // hardened) bridge, or register a duplicate one next to it.
    console.log('· 这是 dsh-go 手机本机引擎，桥接自带，跳过（--force 也不会替换内置桥接）')
    return
  }
  const registered = deps()['dsh-go-bridge'] !== undefined
  if (registered && !flag('force') && separateBridge()) {
    console.log('· 保留 profile 另行安装的桥接')
    return
  }
  const health = bridgeHealth()
  if (health.present && !flag('force') && (health.custom || !health.missing.length)) {
    if (health.custom) console.log('· 保留现有自定义桥接。如需更换，先核对 status，再用 bridge --force')
    if (health.oldEntry) console.log('· 旧入口不兼容 DSH 0.3，面板可能返回 HTTP 400')
    if (health.missingCore || (health.missing.length > 0 && !health.localLayout)) {
      throw new Error('自定义桥接文件不完整，已保留原目录。用 bridge --force 备份后重装')
    }
    if (registered && await samePath(bridgeDir, join(profileDir, 'node_modules', 'dsh-go-bridge'))) {
      console.log(inactive('dsh-go-bridge') ? '· 桥接已安装，未启用' : '· 桥接已装，跳过')
    } else {
      console.log('→ 桥接文件已就位，补充注册到 profile')
      register(bridgeDir)
    }
    return
  }
  if (health.present) {
    if (health.previous) {
      console.log('→ 旧版桥接不兼容 DSH 0.3，备份后升级')
    } else if (health.differs.length > 0) {
      console.log(`· 注意：现有桥接有 ${health.differs.length} 个文件与本安装器 pin 的版本不同，重装会覆盖这些本地改动：`)
      console.log(`    ${health.differs.join(', ')}`)
    } else if (!health.verified) {
      console.log('· 自定义 BRIDGE_REF：无法逐文件比对，现有桥接会被整体覆盖')
    } else if (health.missing.length === 0) {
      console.log('· 现有桥接与 pin 一致')
    }
    if (health.extra.length > 0) {
      const shown = health.extra.slice(0, 5).join(', ')
      console.log(`· 现有桥接另有 ${health.extra.length} 个本安装器不管理的文件，会一起被备份：${shown}${health.extra.length > 5 ? '…' : ''}`)
    }
  }
  if (flag('dry-run')) {
    console.log(`[dry-run] download ${BRIDGE_FILES.length} files from ${BRIDGE_REPO}@${BRIDGE_REF.slice(0, 7)} → ${bridgeDir}`)
    if (health.present) console.log(`[dry-run] backup ${bridgeDir} → ${bridgeDir}.bak-<timestamp> before replacing it`)
    register(bridgeDir)
    return
  }
  await downloadBridge()
}

const RUNTIME_FILE = /^(?:(?:lib|bin)\/(?:[\w-]+\/)*[\w.-]+\.(?:[cm]?js|json)|scripts\/(?:render\.py|clean-assets\.mjs)|assets\/placeholder\.png)$/

function runtimeFiles(manifest) {
  return Array.isArray(manifest.files)
    ? manifest.files.filter(name => typeof name === 'string' && RUNTIME_FILE.test(name)) : []
}

function pluginVersion(dir) {
  const root = realpathSync(dir)
  const pkg = join(root, 'package.json')
  if (!lstatSync(pkg).isFile()) throw new Error('插件清单无效')
  const manifest = readManifest(pkg)
  if (manifest?.name !== OWN.name || !versionOf(manifest.version)) {
    throw new Error('无效的 ' + OWN.name + ' 插件目录 ' + dir)
  }
  const entry = manifest.main ?? manifest.exports?.['.'] ?? 'index.js'
  const patch = manifest.dsh?.bundle?.patch
  for (const part of [entry, ...(Array.isArray(patch) && patch.length ? patch : [patch]), ...runtimeFiles(manifest)]) {
    if (typeof part !== 'string' || !part) throw new Error('插件入口无效')
    const file = resolve(root, part)
    if (!file.startsWith(root + sep) || realpathSync(file) !== file) throw new Error('插件路径无效 ' + part)
    const info = statSync(file)
    if (!info.isFile() || info.size === 0) throw new Error('插件文件不可用 ' + part)
  }
  return manifest.version
}

function installedPluginVersion() {
  const dir = join(profileDir, 'node_modules', OWN.name)
  try {
    return pluginVersion(dir)
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return { denied: true }
    return existsSync(dir) ? { damaged: true } : undefined
  }
}

function localSource(from) {
  if (from === undefined) return undefined
  try {
    if (!statSync(from).isDirectory()) return undefined
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return undefined
    throw error
  }
  checkDirectory(from, '--from')
  const root = realpathSync(from)
  pluginVersion(root)
  return root
}

async function installCopy(source, stable) {
  const manifest = readManifest(join(source, 'package.json'))
  const files = new Set(['package.json', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE', 'CHANGELOG.md',
    'assets/placeholder.png', ...runtimeFiles(manifest)])
  // Legacy releases listed lib/ and bin/ as directories.
  const legacy = !Array.isArray(manifest.files) || manifest.files.includes('lib')
  await mkdir(pluginsDir, { recursive: true })
  await swapIn(source, stable, {
    validate: pluginVersion,
    activate: register,
    filter: file => {
      const rel = relative(source, file).split(sep).join('/')
      if (!rel) return true
      const st = lstatSync(file)
      if (st.isDirectory()) return /^(?:lib(?:\/[\w-]+)*|bin|assets|scripts)$/.test(rel)
      return st.isFile() && (files.has(rel) || (legacy && RUNTIME_FILE.test(rel)))
    },
  })
}

async function ensurePlugin(copiedSource) {
  const from = fromSpec
  const force = flag('force') || from !== undefined
  const installedRaw = installedPluginVersion()
  const installed = typeof installedRaw === 'string' ? installedRaw : undefined
  const depVersion = typeof deps()[OWN.name] === 'string' ? deps()[OWN.name] : undefined
  if (!force) {
    if (installedRaw?.denied === true && installed === undefined) {
      console.log('→ 已装但当前用户读不到（owner/权限不一致），重装')
    } else if (installed !== undefined && depVersion === undefined) {
      console.log(`→ ${OWN.name} ${installed} 在 node_modules 里但 profile 没注册，重新注册`)
    } else if (installed !== undefined) {
      if (versionAtLeast(installed, OWN.version)) {
        if (inactive(OWN.name)) {
          console.log('· ' + OWN.name + ' ' + installed + ' 已安装，未启用')
          return
        }
        console.log(`· ${OWN.name} ${installed} 已是最新且已注册，跳过（要重装加 --force）`)
        return
      }
      console.log(`→ 升级 ${OWN.name} ${installed} → ${OWN.version}`)
    } else if (depVersion !== undefined && versionAtLeast(depVersion, OWN.version)) {
      console.log(`· ${OWN.name} 已在 profile 注册（${depVersion}）但 node_modules 不完整，重装`)
    } else if (pluginPresent()) {
      console.log(`→ ${OWN.name} 已注册旧版本${depVersion === undefined ? '' : ` ${depVersion}`}，升级到 ${OWN.version}`)
    }
  }
  let spec = from ?? `${OWN.name}@${OWN.version}`
  // Running from a git checkout (not an npx cache): install that checkout directly.
  if (from === undefined && existsSync(join(ROOT, '.git'))) spec = ROOT
  // A link to an ADB or npx staging directory would break when it disappears.
  if (copiedSource !== undefined) {
    const stable = join(pluginsDir, OWN.name)
    if (await samePath(copiedSource, stable)) {
      console.log(`· 源目录就是本机插件副本（${stable}），跳过复制`)
      spec = stable
    } else if (flag('dry-run')) {
      console.log(`[dry-run] copy ${copiedSource} → ${stable} and install that copy`)
      spec = stable
    } else {
      console.log('→ 复制到 ' + stable + ' 并注册')
      return installCopy(copiedSource, stable)
    }
  }
  console.log(`→ dsh plugin --profile ${profile} add ${spec}`)
  try {
    register(spec)
  } catch (error) {
    if (from !== undefined || spec === ROOT || flag('dry-run')) throw error
    // Never leave the profile linked to an npx cache directory: copy the package
    // into the host plugin dir and install from there.
    const stable = join(pluginsDir, OWN.name)
    if (await samePath(ROOT, stable)) {
      throw new Error('安装器正运行在宿主插件副本里：npm 安装失败时不能用“复制自身”兜底（会先删掉这个目录）。请从 npx 缓存或源码目录重新运行。')
    }
    console.log(`  npm 安装失败，复制当前包到 ${stable} 后再装（不依赖 npx 缓存）`)
    await installCopy(ROOT, stable)
  }
}

function status() {
  const installedRaw = installedPluginVersion()
  const depVersion = typeof deps()[OWN.name] === 'string' ? deps()[OWN.name] : undefined
  console.log(`DSH_HOME     ${dshHome}`)
  console.log(`profile      ${profile}`)
  if (appRuntime) {
    console.log('桥接         本机引擎自带（不会被 --force 替换）')
  } else if (deps()['dsh-go-bridge'] !== undefined && separateBridge()) {
    console.log('桥接         profile 另行安装' + (inactive('dsh-go-bridge') ? '（未启用）' : ''))
  } else if (!existsSync(bridgeDir)) {
    console.log('桥接         未装')
  } else {
    const health = bridgeHealth()
    if (health.previous) {
      console.log('桥接         旧版不兼容 DSH 0.3，重跑 install 备份后升级')
    } else if (health.localLayout && health.missing.length > 0) {
      console.log('桥接         已装自定义版本（文件清单与固定版本不同，保留本地文件）')
    } else if (health.missing.length > 0) {
      console.log(`桥接         不完整（缺 ${health.missing.length} 个文件）${health.custom ? '，自定义版本会保留' : '，重跑 install 补齐'}`)
    } else if (!health.verified) {
      console.log(`桥接         已装（${BRIDGE_FILES.length} 个文件；自定义 BRIDGE_REF，未做哈希核对）`)
    } else if (health.differs.length > 0) {
      const shown = health.differs.slice(0, 3).join(', ')
      console.log(`桥接         已装但 ${health.differs.length} 个文件与 pin 不同（本地改动）：${shown}${health.differs.length > 3 ? '…' : ''}`)
    } else {
      console.log(`桥接         已装（${BRIDGE_FILES.length} 个文件，与 pin 一致）`)
    }
    if (health.oldEntry && !health.previous) console.log('             （旧入口不兼容 DSH 0.3，面板可能返回 HTTP 400）')
    if (deps()['dsh-go-bridge'] === undefined) console.log('             （未注册到 profile，重跑 install 补注册）')
    else if (inactive('dsh-go-bridge')) console.log('             （未启用，需在插件管理中开启桥接）')
    else if (!existsSync(join(profileDir, 'node_modules', 'dsh-go-bridge'))) {
      console.log('             （注册链接缺失，重跑 install 修复）')
    }
  }
  if (typeof installedRaw === 'string' && inactive(OWN.name)) console.log('用量插件     已安装，未启用 ' + installedRaw)
  else if (typeof installedRaw === 'string') console.log(`用量插件     已装 ${installedRaw}`)
  else if (installedRaw?.damaged === true) console.log('用量插件     文件不完整，重跑 install 修复')
  else if (installedRaw?.denied === true) console.log('用量插件     已装但当前用户读不到（owner/权限不一致；用 --force 重装或修权限）')
  else if (depVersion !== undefined) console.log(`用量插件     已注册 ${depVersion}（node_modules 缺失，重跑 install）`)
  else console.log('用量插件     未装')
  if (typeof installedRaw === 'string' && depVersion === undefined) console.log('             （未注册到 profile，重跑 install 补注册）')
}

if (command === 'status') {
  try {
    status()
  } catch (error) {
    console.error('检查安装状态失败：' + error.message)
    process.exit(1)
  }
  process.exit(0)
}

if (flag('dry-run')) console.log('· dry-run：只打印计划，不检查也不执行 dsh / pnpm')
else requireEnv()
const needsPlugin = command === 'install' || command === 'plugin'
const needsBridge = command === 'install' || command === 'bridge'
try {
  const source = needsPlugin ? localSource(fromSpec) : undefined
  if (needsBridge) await ensureBridge()
  if (needsPlugin) await ensurePlugin(source)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

if (flag('dry-run')) {
  console.log(`
[dry-run] 上面只是计划：没有下载、没有写入、没有改动 profile，也没有改任何权限。`)
  process.exit(0)
}

if (!needsPlugin) {
  console.log(inactive('dsh-go-bridge') ? '桥接未启用，请在插件管理中开启。' : '桥接步骤已完成。更新桥接后，请重启 DSH Web。')
  process.exit(0)
}

if ((needsPlugin && inactive(OWN.name)) || (needsBridge && inactive('dsh-go-bridge'))) {
  console.log('已保留未启用状态。要使用，请在 DSH 插件管理中开启对应插件。')
  process.exit(0)
}

console.log(`
装好了。

在 dsh-go App 里：切一下主机（或重开 App）让它重读插件清单，然后——
  · 输入框上方：状态条「本对话 … · 今日 …」，点开是面板
  · 对话详情「插件」页签 /「全部功能」：Token 用量面板
  · 每条回复末尾：这一轮的 token 与缓存命中

清单（package.json）改了会自动重读；lib/ 里的代码改了要重启引擎才生效。
默认只统计本机 DSH 日志。可在面板中开启其他客户端，用量数据不上传。`)
