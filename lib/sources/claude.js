import path from 'node:path'
import { createHash } from 'node:crypto'
import { isPlainObject, normalizeUsageEvent, usableTime } from '../tally.js'
import { emptyExternalRecord, foldNormalizedEvents, resolveSourceDir, streamTextLines } from './common.js'

export function resolveClaudeDir(options = {}) {
  return resolveSourceDir({
    explicitDir: options.dir,
    explicitHome: options.home,
    envDir: 'DSH_TOKEN_USAGE_CLAUDE_DIR',
    envHome: 'CLAUDE_CONFIG_DIR',
    homeSubdir: 'projects',
    defaultParts: ['.claude', 'projects'],
    env: options.env,
  })
}

// Claude Code can log several blocks of one assistant response. Keep the
// final usage snapshot, and identify copied responses without persisting text.
function responseKey(row) {
  const messageId = row.message.id
  const id = typeof messageId === 'string' && messageId ? messageId : row.requestId || row.uuid
  if (typeof id !== 'string' || !id) return ''
  return createHash('sha256').update(id).digest('hex')
}

export async function parseClaudeLog(file, options = {}) {
  const rootDir = options.rootDir ?? path.dirname(file)
  const rec = emptyExternalRecord('claude')
  // Subagent logs may share their parent's sessionId but contain distinct calls.
  rec.id = path.relative(rootDir, file)
  rec.provider = 'claude'
  const byResponse = new Map()
  const skipped = new Set()
  let lineNumber = 0
  let valid = false
  for await (const line of streamTextLines(file, {
    rootDir,
    maxLogBytes: options.maxLogBytes ?? 128 * 1024 * 1024,
    maxLineBytes: options.maxLineBytes,
    maxLines: options.maxLines,
  })) {
    lineNumber++
    if (!line.trim()) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      rec.partial = true
      continue
    }
    if (!isPlainObject(row)) {
      rec.partial = true
      continue
    }
    valid = true
    if (row.type !== 'assistant' || !isPlainObject(row.message)) continue
    const { usage, model } = row.message
    if (!isPlainObject(usage) || model === '<synthetic>') continue
    const key = responseKey(row)
    if (key && options.skipResponseIds?.has(key)) {
      skipped.add(key)
      continue
    }
    const timestamp = typeof row.timestamp === 'number' ? row.timestamp : Date.parse(row.timestamp)
    if (!usableTime(timestamp)) rec.partial = true
    const event = normalizeUsageEvent({
      source: 'claude',
      sessionId: rec.id,
      eventId: key || `line:${lineNumber}`,
      timestamp,
      provider: rec.provider,
      model,
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens,
      cacheWrite: usage.cache_creation_input_tokens,
      cacheCounters: Number.isSafeInteger(usage.cache_read_input_tokens),
    })
    if (!event || 'rejected' in event) {
      rec.partial = true
      continue
    }
    if (event.total > 0) byResponse.set(event.eventId, event)
  }
  if (!valid && rec.partial) throw new Error('claude: corrupt log file')
  const events = [...byResponse.values()]
  rec.skippedResponseIds = [...skipped]
  rec.responseIds = [...byResponse.keys()].filter((id) => !id.startsWith('line:'))
  foldNormalizedEvents(rec, events, options.fallbackTime)
  return { record: rec, events }
}
