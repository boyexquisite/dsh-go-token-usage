#!/usr/bin/env node
// dsh-go-token-usage installer.
//
//   npx dsh-go-token-usage install     # bridge (if this host lacks it) + the plugin
//   npx dsh-go-token-usage bridge      # only the dsh-go bridge
//   npx dsh-go-token-usage plugin      # only this plugin
//   npx dsh-go-token-usage status      # what is already installed
//
// Why the bridge: dsh-go draws the native strip / panel / turn notes only on hosts
// that serve /dsh-go/v1/*. The phone app's own engine ships it; a remote host
// (server, PC) has to install it once. This script fetches it from the upstream
// dsh-Go repository at a pinned commit — nothing is redistributed here.
//
// 2026-12-23: the upstream GitHub account (`ccch1mneyyy`, repos `dsh-Go` and
// `dsh-go-market`) is gone — every URL under it answers 404, and the pinned
// commit c36fe8c (bridge 0.4.0) is not present in any surviving mirror, so the
// default download cannot work any more. Rather than silently weakening the
// pin, the installer keeps verifying the same per-file SHA-256 against whatever
// host actually serves those bytes:
//   --bridge-from <dir>      copy a bridge that is already on this machine
//   DSH_GO_BRIDGE_REPO=…     a mirror that still serves the pinned bytes
// Byte verification is by content, not by repository, so a mirror passes only
// if it really holds the pinned files.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { isPseudoFsPath, resolveExecutable, resolveHome } from '../lib/exec.js'
import { swapIn } from '../lib/swap.js'

const OWN = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

// Upstream dsh-Go bridge, protocol v1 (package dsh-go-bridge 0.4.0). Pinned so a
// future upstream change cannot silently break installs; override with DSH_GO_BRIDGE_REF.
// DSH_GO_BRIDGE_REPO points at a mirror: the per-file SHA-256 below is checked by
// content, so another repository only works if it really serves the pinned bytes.
const BRIDGE_REPO = process.env.DSH_GO_BRIDGE_REPO || 'ccch1mneyyy/dsh-Go'
const BRIDGE_PINNED = 'c36fe8c1a8bc82ef08aae89023aea226117386ba'
const BRIDGE_REF = process.env.DSH_GO_BRIDGE_REF || BRIDGE_PINNED
const BRIDGE_SRC = 'runtime/bridge/dsh-go-bridge'
const BRIDGE_FILES = [
  'cordis.patch.yml',
  'package.json',
  'PRESET-NOTICE.txt',
  'lib/client.js',
  'lib/config-source.js',
  'lib/index.js',
  'lib/plugin-config.js',
  'lib/session-deletion.js',
  'lib/companion/full-context.js',
  'lib/companion/full-persona.js',
  'lib/companion/prompt-context.js',
  'lib/companion/recall-context.js',
  'lib/companion/recall-engine.js',
  'lib/companion/recall-markers.js',
  'lib/companion/recall-schema.js',
  'lib/companion/recall-selector.js',
  'lib/companion/recall.js',
  'lib/companion/routes.js',
  'lib/companion/schema.js',
  'lib/companion/signals-schema.js',
  'lib/companion/signals.js',
  'lib/companion/state.js',
  'lib/companion/store.js',
  'lib/native/capabilities.js',
  'lib/native/capability-runtime.js',
  'lib/native/core.js',
  'lib/native/effects.js',
  'lib/native/file-picker-runtime.js',
  'lib/native/limits.js',
  'lib/native/manifest.js',
  'lib/native/routes.js',
  'lib/native/util.js',
  'lib/native/ws.js',
]

// SHA-256 of every pinned bridge file at BRIDGE_REF. Downloaded bytes are verified
// against this map, so a compromised mirror/DNS/proxy cannot inject code into a
// rooted host. Custom BRIDGE_REF values skip the check (they are not in the map).
const BRIDGE_SHA256 = {
  'PRESET-NOTICE.txt': 'e61242af8da22f92bf592e48e29f7dbe452b932f38a41a59a3e6e674d5e7130d',
  'cordis.patch.yml': '9993e09a264ed0624587f2f4dd39f30a29b0f0b349780953f7fe32a9dfe67557',
  'lib/client.js': '9d826e51021a0133978b16ed5c87d67606f12639fd98829346f648a06884fcb3',
  'lib/companion/full-context.js': '83737e05d1f0af580ef6a087cd6b38c153b80cfee8ea9d76a78bd168a0e5f64f',
  'lib/companion/full-persona.js': '398c7261cdadf51632854535080443d83fe23cc3f0b63f46ac3647de32fe23cc',
  'lib/companion/prompt-context.js': '630d7587654bc23e695d08dd8776d6fdd679f25e76f576b5761911e15f8acc69',
  'lib/companion/recall-context.js': '770c7b01b9ebf578c99641bcc6a7716ada06b7572a15c85aaccca24c6ea4cbfb',
  'lib/companion/recall-engine.js': '1b3424c58f7dc02e7eda09f17af53e1e88c74d1676fe03e3cf57c83a5abdc62d',
  'lib/companion/recall-markers.js': '49ec14cb6ccb1cbe43f0cd9912e6e79a5804aaf3ac7141601d7c2ae38acfe41e',
  'lib/companion/recall-schema.js': '9749d220b1e66fc78545d8c71404bb089ebbc7ab9a7863a833d418b0d51d23cf',
  'lib/companion/recall-selector.js': '0a7780058d4272480fb37a2720fdc17a0d8f1957263e103117a6244da4972325',
  'lib/companion/recall.js': '66dea2bd7c7734a692867568a6de68e515968aa0a9852445b252145a42e94d36',
  'lib/companion/routes.js': '9d0f821dc78cdf1ad1f9fb8db77485aed80521f499d2b2b09f1b4b1486e6c02b',
  'lib/companion/schema.js': 'e1e32e223eea3d40c1d55a85255b62a0bbb30f3e5e08e088755f76b22f1dd63a',
  'lib/companion/signals-schema.js': '9797b7886b73a1bf1a1a92fd1ccb3e36c3d1029012a620570fda1eca1e8b1714',
  'lib/companion/signals.js': 'deba2f577cae0ccbd46e940e4ebcc547980d3a4a4b6be5dce2859c4b15172465',
  'lib/companion/state.js': '7d639e0770d9602f644f0d3870df911cd37d608818c819bb52c2c28f81c41715',
  'lib/companion/store.js': 'bb61d2f738ba03151ea3c9f85e14a2d5632cbe365e8a14cc7091476c979d6076',
  'lib/config-source.js': 'c19ce8151e00ce8277e267c0e680888d30be0ec45b632b06fd3072b4e6a0ae3e',
  'lib/index.js': 'b35104a3b546fbbf99d51b51a652b5e46d722e1d805780d232072cd8397c289d',
  'lib/native/capabilities.js': '845a298e0defe793acbaa7a1330e2bdbb164e1600ce389c0c08a6f93cac50135',
  'lib/native/capability-runtime.js': '2283fa147623396400b8cc055a0870f3e17feb581103cfd939a3dd802bbc72be',
  'lib/native/core.js': '81d17022a9f409d50d2d2416637c1a2a2cb7ce35ccc99074ea3ee5c1c6d657b5',
  'lib/native/effects.js': 'dc21b22d5fce2402d32d3d37071bfa50e5228f56ca0e3dd154980d2c2ad2ef16',
  'lib/native/file-picker-runtime.js': '2fcc8f06e6aaeb538e7d2a48aa164418fedd57f4add2e9911aca3bd4aa1c361f',
  'lib/native/limits.js': 'bf7215077362ddbd10e8dee7302f7a9ff8c71dc439773c4307de5ef681c6f8ac',
  'lib/native/manifest.js': '897378bfad0538e381c764915b7b772645cd3e5ec1e989656f98e174eaec02cf',
  'lib/native/routes.js': 'f1b46b019a8692b8d9f2fbc589d6bd51b2c4d04b307fb4336f50e91527e02500',
  'lib/native/util.js': '5d95310a47221010e68e1c93cebe7d198d1f57ace5a0a8cd4731c6ab57d24347',
  'lib/native/ws.js': 'a82bb23bb32eb973c93dc75210dbcfe6af221ceb0dbee9bf4695a22b72351c77',
  'lib/plugin-config.js': 'f12c64a428135fef287ce94815e8dcd1bf47476f95d6099d79131c48041f0a9d',
  'lib/session-deletion.js': '8483c8265cfad03d9f4f1b5a483f0f4a300bb97eb0027d8d60016c9f09706837',
  'package.json': 'e5bc88d5895c53cf5c551a77080125c15b04954bc0b3bc9b8810249861ee7c09',
}

// ── arguments ───────────────────────────────────────────────────────────────
// Options may appear before or after the command; unknown flags are errors
// instead of silently starting an install.
const COMMANDS = new Set(['install', 'bridge', 'plugin', 'status', 'help'])
const BOOL_FLAGS = new Set(['help', 'version', 'no-bridge', 'force', 'dry-run'])
const VALUE_FLAGS = new Set(['profile', 'from', 'bridge-from'])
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
const versionOf = (text) => {
  const parts = String(text).split('.').map((part) => Number.parseInt(part, 10))
  return parts.every(Number.isFinite) ? parts : undefined
}
const versionAtLeast = (have, want) => {
  const a = versionOf(have)
  const b = versionOf(want)
  if (a === undefined || b === undefined) return false
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  }
  return true
}

if (flag('version')) {
  console.log(OWN.version)
  process.exit(0)
}

if (flag('help') || command === 'help') {
  console.log(`dsh-go-token-usage ${OWN.version}

Usage:
  npx ${OWN.name} install [--profile web] [--no-bridge] [--from <spec>]
                        [--bridge-from <dir>]
                        (an older install is upgraded automatically)
  npx ${OWN.name} bridge  [--profile web] [--force] [--bridge-from <dir>]
  npx ${OWN.name} plugin  [--profile web] [--from <spec>]
  npx ${OWN.name} status  [--profile web]

Options:
  --version         print this package version and exit
  --profile <name>  DSH profile to install into (default: web, which dsh-go uses)
  --from <spec>     install the plugin from an npm spec / tarball / directory instead
                    of the published package name
  --bridge-from <dir>  take the bridge from a directory already on this machine
                    instead of downloading it (every file is still checked against
                    the pinned SHA-256; use it when the upstream repo is unreachable)
  --no-bridge       skip the bridge step
  --force           reinstall even when already present (also upgrades); a
                    bridge reinstall backs the old bridge up first
  --dry-run         print the plan without downloading or writing anything

Environment:
  DSH_GO_BRIDGE_REPO=<owner/repo>  download the pinned bytes from a mirror on
                    GitHub instead of the upstream repo (still hash-checked, so a
                    mirror only works if it really holds the same files)
  DSH_GO_BRIDGE_REF=<sha>          use another commit; skips the per-file check and
                    requires DSH_GO_BRIDGE_ALLOW_UNPINNED=1

The status strip, panel and turn notes appear only on hosts that serve the
dsh-go bridge: the phone app's built-in engine has it, a remote host needs it
once (this script installs it). On a phone app-runtime host the built-in bridge
is never replaced, not even by --force.`)
  process.exit(0)
}

// ── environment ─────────────────────────────────────────────────────────────

const profile = value('profile', 'web')
if (!/^[A-Za-z0-9._-]+$/.test(profile) || profile === '.' || profile === '..') {
  console.error(`profile 名不合法：${profile}`)
  process.exit(2)
}
const fromSpec = value('from', undefined)
if (fromSpec !== undefined && fromSpec.startsWith('-')) {
  console.error('--from 的值不能以 - 开头')
  process.exit(2)
}
const bridgeFromDir = value('bridge-from', undefined)
if (bridgeFromDir !== undefined) {
  if (bridgeFromDir.startsWith('-')) {
    console.error('--bridge-from 的值不能以 - 开头')
    process.exit(2)
  }
  if (isPseudoFsPath(bridgeFromDir)) {
    console.error(`--bridge-from 不能指向 /proc、/sys 或 /dev（${bridgeFromDir}）`)
    process.exit(2)
  }
  if (!existsSync(bridgeFromDir)) {
    console.error(`--bridge-from 的目录不存在：${bridgeFromDir}`)
    process.exit(2)
  }
}
if (process.env.DSH_GO_BRIDGE_REF !== undefined && !/^[0-9a-f]{40}$/i.test(process.env.DSH_GO_BRIDGE_REF)) {
  console.error('DSH_GO_BRIDGE_REF 必须是 40 位 commit SHA')
  process.exit(2)
}
// 镜像仓库名会直接拼进 URL：只放行 owner/repo 这两种 GitHub 命名。
if (process.env.DSH_GO_BRIDGE_REPO !== undefined && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(process.env.DSH_GO_BRIDGE_REPO)) {
  console.error('DSH_GO_BRIDGE_REPO 必须是 owner/repo 形式')
  process.exit(2)
}
// 2026-11-27：自定义 ref 会整体跳过逐文件 SHA256，等于把任意 fork commit 装进
// 有 root 权限的远程主机。默认拒绝，必须显式确认「已自行核对 commit」才放行。
if (BRIDGE_REF !== BRIDGE_PINNED && process.env.DSH_GO_BRIDGE_ALLOW_UNPINNED !== '1') {
  console.error('自定义 DSH_GO_BRIDGE_REF 会跳过逐文件哈希校验；如已核对 commit 内容，'
    + '设 DSH_GO_BRIDGE_ALLOW_UNPINNED=1 后重试')
  process.exit(2)
}
const rawDshHome = String(process.env.DSH_HOME ?? '').trim()
if (isPseudoFsPath(rawDshHome)) {
  // Node 24/22: mkdirSync('/proc/x', {recursive:true}) can spin forever, so refuse
  // before any mkdir/rm/cp touches the target instead of falling back silently.
  console.error(`DSH_HOME 不能指向 /proc、/sys 或 /dev（${rawDshHome}）：这些文件系统不接受 mkdir，安装会卡死。请换一个正常目录。`)
  process.exit(2)
}
const dshHome = resolveHome()
if (isPseudoFsPath(dshHome)) {
  console.error(`解析出的 DSH_HOME 落在 /proc、/sys 或 /dev 下（${dshHome}），安装器拒绝运行。`)
  process.exit(2)
}
const pluginsDir = join(dshHome, 'dsh-go', 'plugins')
const bridgeDir = join(pluginsDir, 'dsh-go-bridge')
const profileDir = join(dshHome, 'profiles', profile)
const profilePkgPath = join(profileDir, 'package.json')
const appRuntime = existsSync('/etc/dsh-app/runtime.json')
// Never run dsh/pnpm out of a world-writable PATH entry (rooted phone / Adb shell).
const dshBin = resolveExecutable('dsh')
const pnpmBin = resolveExecutable('pnpm')
if (typeof process.getuid === 'function' && process.getuid() === 0) {
  console.log('· 以 root 运行：请确认目标主机上的 DSH 引擎也用同一用户运行，否则它可能读不到刚装的文件')
}

function profilePkg() {
  try {
    return JSON.parse(readFileSync(profilePkgPath, 'utf8'))
  } catch {
    return undefined
  }
}

function deps() {
  return profilePkg()?.dependencies ?? {}
}

/** Files of the installed bridge that are missing or differ from the pinned upstream bytes. */
function bridgeHealth() {
  if (!existsSync(bridgeDir)) return { present: false, missing: [], differs: [], extra: [], verified: false }
  const missing = []
  const differs = []
  for (const file of BRIDGE_FILES) {
    const path = join(bridgeDir, file)
    if (!existsSync(path)) {
      missing.push(file)
      continue
    }
    if (BRIDGE_REF !== BRIDGE_PINNED) continue
    const want = BRIDGE_SHA256[file]
    if (want === undefined) continue
    let got
    try {
      got = createHash('sha256').update(readFileSync(path)).digest('hex')
    } catch {
      differs.push(file)
      continue
    }
    if (got !== want) differs.push(file)
  }
  const known = new Set(BRIDGE_FILES)
  const extra = []
  try {
    for (const entry of readdirSync(bridgeDir)) if (!known.has(entry) && !entry.startsWith('.')) extra.push(entry)
  } catch {
    // unreadable bridge dir: completeness already says something is wrong
  }
  return { present: true, missing, differs, extra, verified: BRIDGE_REF === BRIDGE_PINNED }
}

function bridgeComplete() {
  return BRIDGE_FILES.every((file) => existsSync(join(bridgeDir, file)))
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
  execFileSync(bin, cmdArgs, { stdio: 'inherit' })
}

// ── bridge ──────────────────────────────────────────────────────────────────

/**
 * 2026-12-23：上游账号已经不在了（每个 URL 都 404）。404 不是网络抖动，重试三次只是
 * 让人多等 2.4 秒再看到同样的失败，所以单独认出来，直接给可操作的出路。
 */
class BridgeGoneError extends Error {
  constructor(file, status) {
    super(`上游 ${BRIDGE_REPO} 已不存在（${file}：HTTP ${status}）`)
    this.name = 'BridgeGoneError'
  }
}

const BRIDGE_GONE_HINT = `上游 GitHub 账号 ccch1mneyyy（仓库 dsh-Go / dsh-go-market）已不可访问，本安装器 pin 的桥接 commit 再也下载不到了。三条出路：
  1) 本机已经装过桥接：npx ${OWN.name} bridge --bridge-from <已有桥接目录>（逐文件比对 SHA-256 后才换入）
  2) 找一份仍然存着 pin 版本字节的镜像：DSH_GO_BRIDGE_REPO=<owner/repo> npx ${OWN.name} bridge
  3) 手机本机引擎自带桥接，不需要安装器`

async function fetchBridgeFile(file) {
  const url = `https://raw.githubusercontent.com/${BRIDGE_REPO}/${BRIDGE_REF}/${BRIDGE_SRC}/${file}`
  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000) })
      // 404/410 = 仓库或 commit 不在了，重试无意义
      if (res.status === 404 || res.status === 410) throw new BridgeGoneError(file, res.status)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = Buffer.from(await res.arrayBuffer())
      if (body.length === 0) throw new Error('空文件')
      if (BRIDGE_REF === BRIDGE_PINNED) {
        const got = createHash('sha256').update(body).digest('hex')
        const want = BRIDGE_SHA256[file]
        if (want === undefined) throw new Error(`没有 ${file} 的哈希，拒绝安装`)
        if (got !== want) throw new Error(`哈希不匹配（${file}：期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`)
      }
      return body
    } catch (error) {
      if (error instanceof BridgeGoneError) throw error
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
    }
  }
  throw new Error(`下载 ${file} 失败（${lastError.message}）`)
}

/** 从本机已有的桥接目录取文件；同样逐文件对 pin 验哈希，验不过就整批拒绝。 */
async function readBridgeFileFrom(dir, file) {
  const path = join(dir, file)
  let body
  try {
    body = await readFile(path)
  } catch (error) {
    throw new Error(`--bridge-from 里缺 ${file}（${error.code ?? error.message}）`)
  }
  if (body.length === 0) throw new Error(`--bridge-from 里的 ${file} 是空文件`)
  if (BRIDGE_REF === BRIDGE_PINNED) {
    const got = createHash('sha256').update(body).digest('hex')
    const want = BRIDGE_SHA256[file]
    if (want === undefined) throw new Error(`没有 ${file} 的哈希，拒绝安装`)
    if (got !== want) throw new Error(`--bridge-from 的 ${file} 与 pin 不同（期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`)
  }
  return body
}

/** 把一批文件写进 staging 再整体换入；下载与本地拷贝共用这一段。 */
async function stageBridge(readOne, describe) {
  const stage = `${bridgeDir}.partial-${process.pid}`
  await rm(stage, { recursive: true, force: true })
  try {
    for (const [index, file] of BRIDGE_FILES.entries()) {
      const body = await readOne(file)
      const target = join(stage, file)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, body)
      if ((index + 1) % 8 === 0) console.log(`  ${index + 1}/${BRIDGE_FILES.length}`)
    }
    const pkg = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'))
    if (pkg.name !== 'dsh-go-bridge') throw new Error(`${describe}的内容不是 dsh-go-bridge（name=${pkg.name}）`)
    const missing = BRIDGE_FILES.filter((file) => !existsSync(join(stage, file)))
    if (missing.length > 0) throw new Error(`${describe}不完整：缺 ${missing.join(', ')}`)
    await mkdir(pluginsDir, { recursive: true })
    // Keep the old bridge (local hardening, hand edits) before swapping in the
    // pinned files; a failed swap puts it back.
    const backup = await backupBridge()
    try {
      await rename(stage, bridgeDir)
    } catch (error) {
      if (backup !== undefined) await rename(backup, bridgeDir).catch(() => {})
      throw error
    }
    if (backup !== undefined) console.log(`  （旧桥接备份在 ${backup}，确认无误后可删除）`)
    console.log(`  ${BRIDGE_FILES.length}/${BRIDGE_FILES.length} 完成`)
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

async function downloadBridge() {
  console.log(`→ 从 ${BRIDGE_REPO}@${BRIDGE_REF.slice(0, 7)} 下载 dsh-go 桥接…`)
  if (BRIDGE_REF !== BRIDGE_PINNED) console.log('· 自定义 BRIDGE_REF：跳过文件哈希校验')
  try {
    await stageBridge(fetchBridgeFile, '下载')
  } catch (error) {
    if (error instanceof BridgeGoneError) throw new Error(`${error.message}\n\n${BRIDGE_GONE_HINT}`)
    throw new Error(`${error.message}。网络不通时可先在别处拷一份 dsh-go-bridge 到 ${bridgeDir}，或用 --bridge-from <目录>`)
  }
}

async function copyBridgeFrom(dir) {
  console.log(`→ 从本机目录 ${dir} 取 dsh-go 桥接（逐文件比对 pin 的 SHA-256）…`)
  if (BRIDGE_REF !== BRIDGE_PINNED) console.log('· 自定义 BRIDGE_REF：跳过文件哈希校验')
  try {
    await stageBridge((file) => readBridgeFileFrom(dir, file), '本地目录')
  } catch (error) {
    throw new Error(`${error.message}。--bridge-from 只接受与 pin 逐字节一致的桥接；有本地加固的副本会被拒绝（先用 --force 重装一份原版，或直接用现有桥接）`)
  }
}

/** Move the existing bridge aside to <bridgeDir>.bak-<timestamp>; returns that path. */
async function backupBridge() {
  if (!existsSync(bridgeDir)) return undefined
  let target = `${bridgeDir}.bak-${stampNow()}`
  for (let attempt = 2; existsSync(target); attempt += 1) target = `${bridgeDir}.bak-${stampNow()}-${attempt}`
  await rename(bridgeDir, target)
  console.log(`· 旧桥接已备份到 ${target}`)
  return target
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
  // --bridge-from 是「从本机目录重装」的明确要求，与 --from 一样自带强制语义。
  const force = flag('force') || bridgeFromDir !== undefined
  const registered = deps()['dsh-go-bridge'] !== undefined
  const complete = bridgeComplete()
  if (complete && registered && !force) {
    console.log('· 桥接已装，跳过')
    return
  }
  if (complete && !force) {
    console.log('→ 桥接文件已就位，补充注册到 profile')
    run('dsh', ['plugin', '--profile', profile, 'add', bridgeDir])
    return
  }
  const health = bridgeHealth()
  if (health.present) {
    if (health.differs.length > 0) {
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
    if (bridgeFromDir !== undefined) {
      console.log(`[dry-run] copy ${BRIDGE_FILES.length} files from ${bridgeFromDir} → ${bridgeDir} (SHA-256 checked against the pin)`)
    } else {
      console.log(`[dry-run] download ${BRIDGE_FILES.length} files from ${BRIDGE_REPO}@${BRIDGE_REF.slice(0, 7)} → ${bridgeDir}`)
    }
    if (health.present) console.log(`[dry-run] backup ${bridgeDir} → ${bridgeDir}.bak-<timestamp> before replacing it`)
    run('dsh', ['plugin', '--profile', profile, 'add', bridgeDir])
    return
  }
  if (bridgeFromDir !== undefined) await copyBridgeFrom(bridgeFromDir)
  else await downloadBridge()
  run('dsh', ['plugin', '--profile', profile, 'add', bridgeDir])
}

// ── plugin ──────────────────────────────────────────────────────────────────

function installedPluginVersion() {
  try {
    return JSON.parse(readFileSync(join(profileDir, 'node_modules', OWN.name, 'package.json'), 'utf8')).version
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return { denied: true }
    return undefined
  }
}

async function ensurePlugin() {
  const from = fromSpec
  const force = flag('force') || from !== undefined
  const installedRaw = installedPluginVersion()
  const installed = typeof installedRaw === 'string' ? installedRaw : undefined
  const depVersion = typeof deps()[OWN.name] === 'string' ? deps()[OWN.name] : undefined
  if (!force) {
    if (installedRaw?.denied === true && installed === undefined) {
      console.log('→ 已装但当前用户读不到（owner/权限不一致），重装')
    } else if (installed !== undefined && depVersion === undefined) {
      // 2026-11-28 审查 P1-5：node_modules 里残留一份新版本、profile 却没注册时
      // （换过的 DSH_HOME、删掉依赖但没删目录），跳过就等于什么都没装。
      console.log(`→ ${OWN.name} ${installed} 在 node_modules 里但 profile 没注册，重新注册`)
    } else if (installed !== undefined) {
      if (versionAtLeast(installed, OWN.version)) {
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
  // A local directory would become a pnpm "link:" to its source (npx cache, ADB
  // temp dir, Termux private dir). Copy it somewhere the engine can read instead.
  let copiedSource
  if (from !== undefined) {
    try {
      if (statSync(from).isDirectory()) copiedSource = from
    } catch {
      copiedSource = undefined
    }
  }
  if (copiedSource !== undefined && isPseudoFsPath(copiedSource)) {
    console.error(`--from 不能指向 /proc、/sys 或 /dev（${copiedSource}）：复制这类目录会卡死。`)
    process.exit(2)
  }
  if (copiedSource !== undefined) {
    const stable = join(pluginsDir, OWN.name)
    if (await samePath(copiedSource, stable)) {
      // `--from` pointing at the host copy itself: deleting it first would
      // delete the source and leave nothing to copy back.
      console.log(`· 源目录就是本机插件副本（${stable}），跳过复制`)
      spec = stable
    } else if (flag('dry-run')) {
      console.log(`[dry-run] copy ${copiedSource} → ${stable} and install that copy`)
      spec = stable
    } else {
      await mkdir(pluginsDir, { recursive: true })
      // 2026-11-28 审查 P1-2：换入前不删旧副本（见 lib/swap.js），失败会还原。
      await swapIn(copiedSource, stable)
      spec = stable
    }
  }
  console.log(`→ dsh plugin --profile ${profile} add ${spec}`)
  try {
    run('dsh', ['plugin', '--profile', profile, 'add', spec])
  } catch (error) {
    if (from !== undefined || spec === ROOT || flag('dry-run')) throw error
    // Never leave the profile linked to an npx cache directory: copy the package
    // into the host plugin dir and install from there.
    const stable = join(pluginsDir, OWN.name)
    if (await samePath(ROOT, stable)) {
      throw new Error('安装器正运行在宿主插件副本里：npm 安装失败时不能用“复制自身”兜底（会先删掉这个目录）。请从 npx 缓存或源码目录重新运行。')
    }
    console.log(`  npm 安装失败，复制当前包到 ${stable} 后再装（不依赖 npx 缓存）`)
    await mkdir(pluginsDir, { recursive: true })
    await swapIn(ROOT, stable)
    run('dsh', ['plugin', '--profile', profile, 'add', stable])
  }
}

// ── status ──────────────────────────────────────────────────────────────────

function status() {
  const installedRaw = installedPluginVersion()
  const depVersion = typeof deps()[OWN.name] === 'string' ? deps()[OWN.name] : undefined
  console.log(`DSH_HOME     ${dshHome}`)
  console.log(`profile      ${profile}`)
  if (appRuntime) {
    console.log('桥接         本机引擎自带（不会被 --force 替换）')
  } else if (!existsSync(bridgeDir)) {
    console.log('桥接         未装')
  } else {
    // Existence is not integrity: a half-written or locally modified bridge is
    // reported as such instead of pretending 33 files are fine.
    const health = bridgeHealth()
    if (health.missing.length > 0) {
      console.log(`桥接         不完整（缺 ${health.missing.length} 个文件），重跑 install 补齐`)
    } else if (!health.verified) {
      console.log(`桥接         已装（${BRIDGE_FILES.length} 个文件；自定义 BRIDGE_REF，未做哈希核对）`)
    } else if (health.differs.length > 0) {
      const shown = health.differs.slice(0, 3).join(', ')
      console.log(`桥接         已装但 ${health.differs.length} 个文件与 pin 不同（本地改动）：${shown}${health.differs.length > 3 ? '…' : ''}`)
    } else {
      console.log(`桥接         已装（${BRIDGE_FILES.length} 个文件，与 pin 一致）`)
    }
    if (deps()['dsh-go-bridge'] === undefined) console.log('             （未注册到 profile，重跑 install 补注册）')
  }
  if (typeof installedRaw === 'string') console.log(`用量插件     已装 ${installedRaw}`)
  else if (installedRaw?.denied === true) console.log('用量插件     已装但当前用户读不到（owner/权限不一致；用 --force 重装或修权限）')
  else if (depVersion !== undefined) console.log(`用量插件     已注册 ${depVersion}（node_modules 缺失，重跑 install）`)
  else console.log('用量插件     未装')
}

// ── main ────────────────────────────────────────────────────────────────────

if (command === 'status') {
  status()
  process.exit(0)
}

if (flag('dry-run')) console.log('· dry-run：只打印计划，不检查也不执行 dsh / pnpm')
else requireEnv()
// 失败时只打印可操作的那一句，不甩栈：安装器要给人看的是「接下来怎么办」，
// 尤其是上游仓库已经不在了这种情况（见 BRIDGE_GONE_HINT）。
try {
  if (command === 'install' || command === 'bridge') await ensureBridge()
  if (command === 'install' || command === 'plugin') await ensurePlugin()
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

if (flag('dry-run')) {
  console.log(`
[dry-run] 上面只是计划：没有下载、没有写入、没有改动 profile，也没有改任何权限。`)
  process.exit(0)
}

console.log(`
装好了。

在 dsh-go App 里：切一下主机（或重开 App）让它重读插件清单，然后——
  · 输入框上方：状态条「本对话 … · 今日 …」，点开是面板
  · 对话详情「插件」页签 /「全部功能」：Token 用量面板
  · 每条回复末尾：这一轮的 token 与缓存命中

清单（package.json）改了会自动重读；lib/ 里的代码改了要重启引擎才生效。
数据只读本机 ${join(dshHome, 'sessions')}，不联网、不上传。`)
