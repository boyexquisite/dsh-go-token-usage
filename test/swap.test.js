import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rename as renameAsync } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultFs, swapIn } from '../lib/swap.js'

function makeDirs() {
  const root = mkdtempSync(join(tmpdir(), 'swap-'))
  const source = join(root, 'source')
  const stable = join(root, 'plugin')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'p', version: '2.0.0' }))
  return { root, source, stable }
}

test('a successful swap leaves the new copy and one backup', async () => {
  const { root, source, stable } = makeDirs()
  try {
    mkdirSync(stable, { recursive: true })
    writeFileSync(join(stable, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0' }))
    await swapIn(source, stable)
    assert.equal(JSON.parse(readFileSync(join(stable, 'package.json'), 'utf8')).version, '2.0.0')
    const backups = readdirSync(root).filter((name) => name.startsWith('plugin.bak-'))
    assert.equal(backups.length, 1, 'the previous copy is kept for one rollback window')
    assert.equal(JSON.parse(readFileSync(join(root, backups[0], 'package.json'), 'utf8')).version, '1.0.0')
    // Older backups do not pile up.
    await swapIn(source, stable)
    await swapIn(source, stable)
    assert.equal(readdirSync(root).filter((name) => name.startsWith('plugin.bak-')).length, 1)
    assert.equal(readdirSync(root).filter((name) => name.includes('.partial-')).length, 0, 'no staging dir is left behind')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a first install (nothing installed yet) works', async () => {
  const { root, source, stable } = makeDirs()
  try {
    await swapIn(source, stable)
    assert.equal(JSON.parse(readFileSync(join(stable, 'package.json'), 'utf8')).version, '2.0.0')
    assert.equal(readdirSync(root).filter((name) => name.startsWith('plugin.bak-')).length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a failed swap puts the old copy back instead of leaving nothing', async () => {
  const { root, source, stable } = makeDirs()
  try {
    mkdirSync(stable, { recursive: true })
    writeFileSync(join(stable, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0' }))
    const fs = {
      ...defaultFs,
      rename: async (from, to) => {
        // The final "move the new copy into place" fails.
        if (from.includes('.partial-') && to === stable) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' })
        return renameAsync(from, to)
      },
    }
    await assert.rejects(swapIn(source, stable, { fs }), (error) => {
      assert.match(error.message, /旧副本已还原/)
      assert.doesNotMatch(error.message, /原副本未动|原副本保持不变/)
      return true
    })
    assert.equal(JSON.parse(readFileSync(join(stable, 'package.json'), 'utf8')).version, '1.0.0', 'the old copy is usable again')
    assert.equal(readdirSync(root).filter((name) => name.includes('.partial-')).length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('when even the restore fails the error names the backup that still holds the old copy', async () => {
  const { root, source, stable } = makeDirs()
  try {
    mkdirSync(stable, { recursive: true })
    writeFileSync(join(stable, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0' }))
    let backups = []
    const fs = {
      ...defaultFs,
      rename: async (from, to) => {
        if (from.includes('.partial-') && to === stable) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' })
        if (from.includes('.bak-') && to === stable) throw Object.assign(new Error('EIO: restore failed'), { code: 'EIO' })
        if (to.includes('.bak-')) backups.push(to)
        return renameAsync(from, to)
      },
    }
    await assert.rejects(swapIn(source, stable, { fs }), (error) => {
      assert.match(error.message, /恢复也失败/)
      assert.ok(error.message.includes(backups[0]), 'the message says where the old copy is')
      return true
    })
    assert.equal(readdirSync(backups[0]).includes('package.json'), true, 'the old copy really is there')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a failed first registration retracts the staged copy, leaving its source untouched', async t => {
  const { root, source, stable } = makeDirs()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const activate = async () => { throw new Error('registration failed') }
  await assert.rejects(swapIn(source, stable, { activate }), /新副本已撤回/)
  assert.deepEqual(readdirSync(root), ['source'])
  assert.ok(readFileSync(join(source, 'package.json'), 'utf8').includes('2.0.0'))
})

test('a second installer cannot rotate the rollback copy during registration', async t => {
  const { root, source, stable } = makeDirs()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(stable)
  writeFileSync(join(stable, 'old'), 'keep')
  const activate = async () => {
    await assert.rejects(swapIn(source, stable), /另一个安装/)
    throw new Error('registration failed')
  }
  await assert.rejects(swapIn(source, stable, { activate }), /registration failed.*旧副本已还原/)
  assert.equal(readFileSync(join(stable, 'old'), 'utf8'), 'keep')
  assert.deepEqual(readdirSync(root).sort(), ['plugin', 'source'])
  await swapIn(source, stable)
})

test('an unrelated replacement survives both rollback and staging cleanup', async t => {
  const { root, source, stable } = makeDirs()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(stable)
  writeFileSync(join(stable, 'old'), 'keep')
  let staged
  const activate = async () => {
    await renameAsync(stable, stable + '.moved')
    for (const dir of [stable, staged]) {
      mkdirSync(dir)
      writeFileSync(join(dir, 'other'), 'untouched')
    }
  }
  await assert.rejects(swapIn(source, stable, { activate, validate: path => { staged = path } }), /保留当前目录/)
  for (const dir of [stable, staged]) assert.equal(readFileSync(join(dir, 'other'), 'utf8'), 'untouched')
  const backup = readdirSync(root).find(name => name.startsWith('plugin.bak-usage-'))
  assert.equal(readFileSync(join(root, backup, 'old'), 'utf8'), 'keep')
})

test('only a dead installer with a recognized marker can be reclaimed', async t => {
  const { root, source, stable } = makeDirs()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const lock = stable + '.usage-lock'
  mkdirSync(lock)
  const other = join(lock, 'owner')
  writeFileSync(other, 'unknown')
  await assert.rejects(swapIn(source, stable), /安装锁不可用/)
  assert.equal(readFileSync(other, 'utf8'), 'unknown')
  await renameAsync(other, join(lock, '2147483647-1234567890abcdef'))
  await swapIn(source, stable)
  assert.deepEqual(readdirSync(root).sort(), ['plugin', 'source'])
})
