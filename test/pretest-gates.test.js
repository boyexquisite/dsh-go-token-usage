// The pretest gates must fail closed. A gate that cannot see anything is not a
// pass: `refcheck.mjs` used to print "OK（无新增）" when tsc itself died (non-zero
// exit, no parsable diagnostic), and `check-ino.mjs` printed OK after scanning
// zero .js files. Both now exit non-zero; these cases pin that, plus the normal
// paths, so hardening one branch cannot silently break the other.
//
// Each case runs a *copy* of the real script inside a throwaway root: both scripts
// resolve their root from their own location, so a fake `node_modules/.bin/tsc`
// and a fake `lib/` are enough to drive them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))

/** A throwaway root holding a copy of one `scripts/` gate. */
function fixture(script) {
  const root = mkdtempSync(join(tmpdir(), `gate-${script.replace(/\W/g, '')}-`))
  mkdirSync(join(root, 'scripts'), { recursive: true })
  cpSync(join(REPO, 'scripts', script), join(root, 'scripts', script))
  return { root, scriptPath: join(root, 'scripts', script), run: (args = []) => spawnSync(
    process.execPath,
    [join(root, 'scripts', script), ...args],
    { cwd: root, encoding: 'utf8' },
  ) }
}

/** Drop a fake tsc into the fixture's node_modules, with the given body + exit code. */
function fakeTsc(root, body, status) {
  const bin = join(root, 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
  const path = join(bin, 'tsc')
  writeFileSync(path, `#!/bin/sh\n${body}\nexit ${status}\n`)
  chmodSync(path, 0o755)
}

const out = (result) => `${result.stdout ?? ''}${result.stderr ?? ''}`

test('refcheck: tsc dies without a diagnostic — the gate fails instead of reporting OK', () => {
  const f = fixture('refcheck.mjs')
  try {
    writeFileSync(join(f.root, 'tsconfig.check.json'), '{}\n')
    fakeTsc(f.root, 'echo "TypeError: tsconfig.check.json is not valid JSON" >&2', 2)
    const result = f.run()
    assert.notEqual(result.status, 0, 'a dead tsc must not look like a pass')
    assert.equal(result.status, 2, 'and it is reported as a tool failure, not as new errors')
    assert.match(out(result), /没有一条可解析的诊断/)
    assert.match(out(result), /tsconfig\.check\.json is not valid JSON/, 'the tsc output is shown')
    assert.doesNotMatch(out(result), /OK（无新增）/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('refcheck: --update refuses to write a baseline from a dead tsc', () => {
  const f = fixture('refcheck.mjs')
  try {
    writeFileSync(join(f.root, 'tsconfig.check.json'), '{}\n')
    fakeTsc(f.root, 'echo "Killed" >&2', '137')
    const result = f.run(['--update'])
    assert.equal(result.status, 2)
    assert.equal(existsSync(join(f.root, '.tscheck-baseline.json')), false, 'no baseline is written')
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('refcheck: a real diagnostic still reaches the diff, and a clean run still passes', () => {
  const f = fixture('refcheck.mjs')
  try {
    writeFileSync(join(f.root, 'tsconfig.check.json'), '{}\n')
    fakeTsc(f.root, `echo "lib/a.js(1,1): error TS2304: Cannot find name 'x'."`, 2)
    const failing = f.run()
    assert.equal(failing.status, 1, 'a new diagnostic is a failure of the gate, not of the tool')
    assert.match(out(failing), /新增 1 条/)
    assert.match(out(failing), /TS2304/)

    fakeTsc(f.root, 'true', 0)
    const clean = f.run()
    assert.equal(clean.status, 0)
    assert.match(out(clean), /OK（无新增）/)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('check-ino: scanning zero .js files fails instead of printing OK', () => {
  const f = fixture('check-ino.mjs')
  try {
    const result = f.run()
    assert.equal(result.status, 1, 'an empty scan is not a pass')
    assert.match(out(result), /没扫到任何 \.js/)
    assert.doesNotMatch(out(result), /身份体检：OK/, 'the success line must not appear')

    // A real directory without any .js is the same story.
    mkdirSync(join(f.root, 'lib'), { recursive: true })
    writeFileSync(join(f.root, 'lib', 'notes.md'), 'nothing to check\n')
    assert.equal(f.run().status, 1)
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})

test('check-ino: bare inode comparisons fail, composite identities and ino-ok marks pass', () => {
  const f = fixture('check-ino.mjs')
  try {
    mkdirSync(join(f.root, 'lib'), { recursive: true })
    const source = join(f.root, 'lib', 'a.js')
    writeFileSync(source, 'const same = st1.ino === st2.ino\n')
    const bare = f.run()
    assert.equal(bare.status, 1)
    assert.match(out(bare), /只比 inode/)
    assert.match(out(bare), /lib\/a\.js:1/)

    writeFileSync(source, "const id = lockIdOf(st)\n")
    assert.equal(f.run().status, 0, 'a shared identity helper is allowed')

    writeFileSync(source, 'const same = st1.ino === st2.ino && st1.birthtimeNs === st2.birthtimeNs\n')
    assert.equal(f.run().status, 0, 'a composite identity is allowed')

    writeFileSync(source, '// ino-ok: 只读，最坏读到同名新文件\nconst same = st1.ino === st2.ino\n')
    assert.equal(f.run().status, 0, 'a documented exception is allowed')
  } finally {
    rmSync(f.root, { recursive: true, force: true })
  }
})
