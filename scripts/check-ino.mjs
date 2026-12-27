#!/usr/bin/env node
// 删除再创建时，内核可能复用 inode。身份校验要包含时间戳或调用统一的身份函数。
// 只需比较 inode 的场景，在本行或上一行用 ino-ok 写明理由。
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const dirs = ['lib', 'bin'].filter((d) => fs.existsSync(path.join(root, d)))
const ID_CTOR = /\b(idOf|fileIdOf|dirIdOf|lockIdOf)\s*\(/
const SAFE = /birthtime|ctime/i
const MARK = /ino-ok:/

/**
 * 行内、或者紧贴在上一行的注释块里有没有 ino-ok 说明。
 *
 * 故意不放宽到「邻近几行」：那样两行相邻的 `.ino` 会互相借光，门就漏了。
 * 跨行的 if 条件想写理由，就把条件先收成一个变量，标记写在那行。
 */
function marked(lines, index) {
  if (MARK.test(lines[index])) return true
  for (let k = index - 1; k >= 0 && k > index - 4; k -= 1) {
    if (MARK.test(lines[k])) return true
    if (!/^\s*(\/\/|\*|\/\*)/.test(lines[k])) return false
  }
  return false
}

let problems = 0
let scanned = 0
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
  .filter((file) => file.endsWith('.js') || file.endsWith('.mjs'))

for (const dir of dirs) {
  for (const file of walk(path.join(root, dir))) {
    scanned += 1
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (!/\.ino\b/.test(line)) return
      if (SAFE.test(line) || ID_CTOR.test(line)) return
      if (marked(lines, i)) return
      problems += 1
      console.error(`${path.relative(root, file)}:${i + 1}: 只比 inode 又没写理由 —— ${line.trim()}`)
    })
  }
}

// 发布包缺少源码时也要拒绝空扫描。这里 fail-closed。
if (scanned === 0) {
  console.error(`没扫到任何 .js/.mjs（检查目录：${dirs.length > 0 ? dirs.join(', ') : '无 lib/ 或 bin/'}）——`
    + ' 检查器什么都没查，不能报 OK。')
  process.exit(1)
}

if (problems > 0) {
  console.error(`\n${problems} 处裸 inode 比对。inode 号会被复用，见 scripts/check-ino.mjs 文件头的说明。`)
  process.exit(1)
}
console.log('inode 身份体检：OK（每个 .ino 都有复合身份或 ino-ok 说明）')
