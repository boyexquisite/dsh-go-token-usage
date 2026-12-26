#!/usr/bin/env node
// inode 身份体检：防止「只比 dev:ino」的身份校验回潮。
//
// 背景：inode 号会被内核复用 —— ext4 上 unlink / rmdir 之后立刻重建同名对象，新对象
// 很可能拿到刚释放的那个 ino（同名目录实测 200/200，同名文件视分配器状态而定，CI 上中过）。
// 只比 dev:ino 的校验会把「同名新对象」当成旧对象：旧删除确认删掉新数据、回滚删掉别人
// 刚建的文件、锁释放删掉别人的活锁。2026-12-02 修过一轮（dsh-go-files / token-usage /
// api-balance 三个仓库同一类问题），这个脚本就是那一轮之后加的门。
//
// 规则：出现 `.ino` 的代码行，必须满足其一 ——
//   1) 同一行还比了 birthtime / ctime（复合身份：重建出来的对象必然对不上）；
//   2) 同一行用了 idOf( / fileIdOf( / dirIdOf( / lockIdOf(（身份是集中定义、有注释的）；
//   3) 行内或上一行有 `ino-ok: 理由` 注释（说清这里为什么只比 inode 是安全的）。
//
//   node scripts/check-ino.mjs
//
// 退出码 0 = 所有 .ino 都有说法；1 = 有裸 inode 比对。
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

// 一个 .js 都没扫到（目录不存在、包被裁过、跑错了根目录）不是「没问题」：那样这道门什么都
// 没查，却会打印 OK，等于把裸 inode 比对放行。这里 fail-closed。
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
