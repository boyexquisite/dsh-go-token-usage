#!/usr/bin/env node
// 引用体检：用 tsc --checkJs 抓「调用了不存在的符号 / 读了不存在的属性」，
// 跟基线比只报新增，避免存量噪音淹没真问题。
//
//   node scripts/refcheck.mjs            比对基线，有新增就退出码 1
//   node scripts/refcheck.mjs --update   重写基线（确认当前错误都可接受后）
//   node scripts/refcheck.mjs --list     列出当前全部错误
//
// 基线只记「文件 + 错误码 + 消息」，不含行列号：改代码导致行号漂移不会误报。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const baselinePath = path.join(root, '.tscheck-baseline.json')
const tscBin = path.join(root, 'node_modules', '.bin', 'tsc')

const mode = process.argv.includes('--update') ? 'update'
  : process.argv.includes('--list') ? 'list' : 'diff'

if (!fs.existsSync(tscBin)) {
  console.error('找不到 node_modules/.bin/tsc —— 先跑 npm install')
  process.exit(2)
}

let raw = ''
try {
  raw = execFileSync(tscBin, ['-p', 'tsconfig.check.json'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
} catch (err) {
  raw = `${err.stdout || ''}${err.stderr || ''}`
}

const LINE = /^(.+?)\((\d+),(\d+)\): (error) (TS\d+): (.+)$/
const found = new Map() // key -> { file, code, msg, at: [...] }
for (const line of raw.split('\n')) {
  const m = line.match(LINE)
  if (!m) continue
  const [, file, row, col, , code, msg] = m
  const key = `${file} | ${code} | ${msg}`
  if (!found.has(key)) found.set(key, { file, code, msg, at: [] })
  found.get(key).at.push(`${row}:${col}`)
}

const keys = [...found.keys()].sort()

if (mode === 'list') {
  for (const k of keys) console.log(`  ${k}  @${found.get(k).at.join(',')}`)
  console.log(`\n共 ${keys.length} 条`)
  process.exit(0)
}

if (mode === 'update') {
  fs.writeFileSync(baselinePath, `${JSON.stringify({ generated: new Date().toISOString(), errors: keys }, null, 2)}\n`)
  console.log(`基线已写入 ${path.relative(process.cwd(), baselinePath) || baselinePath}：${keys.length} 条`)
  process.exit(0)
}

const baseline = fs.existsSync(baselinePath)
  ? new Set(JSON.parse(fs.readFileSync(baselinePath, 'utf8')).errors || [])
  : new Set()

const keySet = new Set(keys)
const added = keys.filter(k => !baseline.has(k))
const gone = [...baseline].filter(k => !keySet.has(k))

console.log(`基线 ${baseline.size} 条，本次 ${keys.length} 条`)

if (added.length) {
  console.log(`\n新增 ${added.length} 条 —— 这几处要么是真错，要么改漏了引用：`)
  for (const k of added) console.log(`  + ${k}\n    @${found.get(k).at.join(',')}`)
}
if (gone.length) {
  console.log(`\n消失 ${gone.length} 条（改好了，或结构变了；确认后可 --update 收基线）：`)
  for (const k of gone.slice(0, 8)) console.log(`  - ${k}`)
  if (gone.length > 8) console.log(`  … 共 ${gone.length} 条`)
}

if (added.length) {
  console.log('\nFAIL')
  process.exit(1)
}
console.log('\nOK（无新增）')
