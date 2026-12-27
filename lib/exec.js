import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import { delimiter, dirname, isAbsolute, join, parse, resolve } from 'node:path'

export const processAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// execFile cannot launch .cmd/.bat shims without a shell.
const WINDOWS_EXTENSIONS = ['.exe', '.com']
/** Writable by the current group or by everyone: another user may replace its contents. */
const WRITABLE_MODE = 0o022
/** Sticky directories (/tmp and friends): only the owner may unlink or rename an entry. */
const STICKY_BIT = 0o1000
/**
 * Kernel pseudo filesystems: `mkdirSync(path, { recursive: true })` under these
 * can spin forever (mkdir returns ENOENT while the parent already exists), so a
 * poisoned DSH_HOME/HOME must never reach a recursive mkdir.
 */
const PSEUDO_FS_ROOTS = ['/proc', '/sys', '/dev']

/** True when `path` resolves under /proc, /sys or /dev. The single copy of this
 * rule: the ledger, the renderer and the executable lookup all import it, so a
 * path guard fixed here is fixed everywhere. A resolve() that throws counts as
 * pseudo (refusing a path is always the safe answer). */
export function isPseudoFsPath(path) {
  if (typeof path !== 'string' || path === '') return false
  let resolved
  try {
    resolved = resolve(path)
  } catch {
    return true
  }
  return PSEUDO_FS_ROOTS.some((root) => resolved === root || resolved.startsWith(`${root}/`))
}

// The sticky bit protects entries in shared directories such as /tmp.
// A sticky regular file is still writable according to its permission bits.
function isThirdPartyWritable(st) {
  if ((st.mode & WRITABLE_MODE) === 0) return false
  return !(st.isDirectory() && (st.mode & STICKY_BIT) !== 0)
}

// Validate ownership of both the path as written and the link target.
function trustedPath(path) {
  const uid = process.getuid?.()
  const check = (full) => {
    let current = resolve(full)
    for (;;) {
      const st = lstatSync(current)
      if (uid !== undefined && st.uid !== 0 && st.uid !== uid) return false
      if (st.isSymbolicLink()) {
        if (!check(realpathSync(current))) return false
      } else if (isThirdPartyWritable(st)) return false
      const parent = dirname(current)
      if (parent === current) return true
      current = parent
    }
  }
  return check(path) && check(realpathSync(path))
}

// Use the same check for PATH, explicit interpreter overrides and fixed paths.
export function isTrustedExecutable(path) {
  if (typeof path !== 'string' || path === '' || !isAbsolute(path)) return false
  try {
    if (isPseudoFsPath(path)) return false
    const st = statSync(path)
    if (!st.isFile()) return false
    if (process.platform !== 'win32' && (st.mode & 0o111) === 0) return false
    return trustedPath(path)
  } catch {
    return false
  }
}

export function resolveExecutable(name) {
  if (typeof name !== 'string' || name === '') return undefined
  const isWindows = process.platform === 'win32'
  const extensions = isWindows ? WINDOWS_EXTENSIONS : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    // A relative entry would make the returned path relative too, and the caller
    // executes it through PATH again (cwd-dependent hijack).
    if (!isAbsolute(dir)) continue
    let dirStat
    try {
      dirStat = statSync(dir)
    } catch {
      continue
    }
    if (!dirStat.isDirectory()) continue
    if ((dirStat.mode & WRITABLE_MODE) !== 0) continue
    for (const extension of extensions) {
      const candidate = join(dir, name + extension)
      try {
        const fileStat = statSync(candidate)
        if (!fileStat.isFile()) continue
        if (!trustedPath(candidate)) continue
        if ((fileStat.mode & WRITABLE_MODE) !== 0) continue
        if (!isWindows) accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // keep looking
      }
    }
  }
  return undefined
}

export function cleanDirPath(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text === '\\' || text.includes('\0')) return ''
  try {
    const dir = resolve(text)
    return dir === parse(dir).root || isPseudoFsPath(dir) ? '' : dir
  } catch {
    return ''
  }
}

const customHome = env => env !== process.env && (Object.hasOwn(env, 'HOME') || Object.hasOwn(env, 'USERPROFILE'))

/** A supplied home must not fall through to the host user's other clients. */
export function resolveUserHome(env = process.env) {
  const supplied = customHome(env)
  const scope = supplied ? env : process.env
  const dir = cleanDirPath(scope.HOME) || cleanDirPath(scope.USERPROFILE)
  if (dir || supplied) return dir
  try { return cleanDirPath(os.homedir()) } catch { return '' } // Android UIDs can lack a passwd entry.
}

export function resolveHome(explicit, env = process.env) {
  const configured = cleanDirPath(explicit ?? env.DSH_HOME ?? (customHome(env) ? undefined : process.env.DSH_HOME))
  if (configured) return configured
  const userHome = resolveUserHome(env)
  if (userHome) return join(userHome, '.dsh')
  try {
    const fallback = join(process.cwd(), '.dsh')
    if (!isPseudoFsPath(fallback)) return fallback
  } catch {
    // cwd is gone: fall through to a relative path
  }
  try {
    const temp = join(os.tmpdir(), '.dsh')
    if (!isPseudoFsPath(temp)) return temp
  } catch {
    // tmpdir unavailable
  }
  return '.dsh'
}
