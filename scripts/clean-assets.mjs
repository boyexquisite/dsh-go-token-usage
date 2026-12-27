// 仅清理本包内生成的用量图。目录异常、清理失败或存在未知文件时拒绝打包。
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const assets = join(dirname(dirname(fileURLToPath(import.meta.url))), 'assets')
// Repository-controlled assets; everything else in assets/ is local runtime data.
const ALLOWED = new Set(['.gitkeep', 'placeholder.png'])
// Current naming (with random suffix) and the legacy naming without it.
const USAGE_IMAGE = /^usage-\d{8}-\d{6}(-[a-z0-9]+)?\.png$/
/** The repository placeholder is a tiny PNG; a private card is orders of magnitude bigger. */
const PLACEHOLDER_MAX_BYTES = 64 * 1024
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// 换占位图时也要更新指纹，避免把改名的私人用量图带进包。
const PLACEHOLDER_SHA256 = '413afe96ae486fe031edbe8905df16c46868b71034d6946249232a3d3bfc6312'

function assetProblem(name) {
  const path = join(assets, name)
  let st
  try {
    st = lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined // 允许不存在（比如没有 .gitkeep）
    return `无法读取：${error.message}`
  }
  if (st.isSymbolicLink()) return '是符号链接'
  if (!st.isFile()) return '不是普通文件'
  if (name === '.gitkeep' && st.size !== 0) return '应为空文件'
  if (st.size > PLACEHOLDER_MAX_BYTES) return `超过 ${PLACEHOLDER_MAX_BYTES} 字节`
  if (name === 'placeholder.png') {
    let head
    try {
      head = readFileSync(path)
    } catch (error) {
      return `无法读取：${error.message}`
    }
    if (head.length < PNG_MAGIC.length || !head.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return '不是 PNG'
    if (createHash('sha256').update(head).digest('hex') !== PLACEHOLDER_SHA256) return '不是仓库里那张占位图（SHA-256 不符）'
  }
  return undefined
}

function readAssets() {
  try {
    if (!lstatSync(assets).isDirectory()) throw new Error('expected a real directory, not a file or link')
    return readdirSync(assets)
  } catch (error) {
    if (error?.code === 'ENOENT') return null // 没有 assets 目录也没关系
    console.error(`dsh-go-token-usage: cannot read assets/: ${error.message}`)
    process.exit(1)
  }
}

const names = readAssets()
if (names !== null) {
  let removed = 0
  for (const name of names) {
    if (!USAGE_IMAGE.test(name)) continue
    try {
      rmSync(join(assets, name), { force: true })
      removed += 1
    } catch (error) {
      // Never swallow this: the leftover check below turns it into a hard failure.
      console.error(`dsh-go-token-usage: cannot remove assets/${name}: ${error.message}`)
    }
  }
  if (removed > 0) console.log(`dsh-go-token-usage: removed ${removed} local usage image(s) from the package`)

  const unexpected = (readAssets() ?? []).filter((name) => !ALLOWED.has(name))
  if (unexpected.length > 0) {
    console.error('dsh-go-token-usage: refusing to pack because assets/ still contains local or unexpected files:')
    for (const name of unexpected) console.error(`  assets/${name}`)
    console.error('Remove them (or update scripts/clean-assets.mjs if the card filename format changed) and retry.')
    process.exit(1)
  }
  const problems = []
  for (const name of ALLOWED) {
    const problem = assetProblem(name)
    if (problem !== undefined) problems.push(`assets/${name}：${problem}`)
  }
  if (problems.length > 0) {
    console.error('dsh-go-token-usage: refusing to pack because an allow-listed asset is not the repository file:')
    for (const line of problems) console.error(`  ${line}`)
    console.error('Restore assets/ from git (only .gitkeep and the placeholder PNG may ship) and retry.')
    process.exit(1)
  }
}
