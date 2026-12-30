import { createHash } from 'node:crypto'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import { badCounter, count, dayKey, isPlainObject, normalizeUsageEvent, usableTime } from '../tally.js'
import { emptyExternalRecord, foldExternalEvents, parseTimestamp, resolveSourceDir, safeOpenPath, streamTextLines } from './common.js'

export { discoverJsonlFiles as discoverCodexFiles } from './common.js'
export const CODEX_PARSER_VERSION = 10
// Images and tool output can dwarf the usage data. Read to the opening EOF
// unless the caller sets a file cap. Bound retained and invalid rows separately.
export const CODEX_MAX_LOG_BYTES = Infinity
const MAX_OVERSIZED_BYTES = 1024 ** 3
const MAX_USAGE_BYTES = 128 * 1024 * 1024
const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024
const DEFAULT_MAX_LINES = 2_000_000

/**
 * Resolve the Codex sessions directory.
 * Precedence: explicit `dir` → `home/sessions` → `DSH_TOKEN_USAGE_CODEX_DIR` →
 * `CODEX_HOME/sessions` → `~/.codex/sessions`.
 * @param {{ dir?: string, home?: string, env?: Record<string, string | undefined> }} [options]
 */
export function resolveCodexDir(options = {}) {
  return resolveSourceDir({
    explicitDir: options.dir,
    explicitHome: options.home,
    envDir: 'DSH_TOKEN_USAGE_CODEX_DIR',
    envHome: 'CODEX_HOME',
    homeSubdir: 'sessions',
    defaultParts: ['.codex', 'sessions'],
    env: options.env,
  })
}

// Store only the six counters while matching replays. undefined means
// missing and null marks a rejected block. A reported zero is a real value.
function usageFields(raw) {
  if (!isPlainObject(raw)) return raw == null ? undefined : null
  const fields = [raw.input_tokens, raw.cached_input_tokens, raw.cache_write_input_tokens,
    raw.output_tokens, raw.reasoning_output_tokens, raw.total_tokens]
  if (fields.some(badCounter)) return null
  return fields.some(value => value != null) ? fields : undefined
}

function usageBlock(fields) {
  if (!fields) return undefined
  const [input, cached, write, output, reasoning, total] = fields
  return {
    input_tokens: count(input), hasInputField: input != null,
    cached_input_tokens: count(cached), hasCacheField: cached != null,
    cache_write_input_tokens: count(write), hasCacheWriteField: write != null,
    output_tokens: count(output), hasOutputField: output != null,
    reasoning_output_tokens: count(reasoning), hasReasoningField: reasoning != null,
    total_tokens: count(total), hasTotalField: total != null,
  }
}

// A copy of the same ordinal and timestamp may omit the cumulative or the
// last-call block. Join only compatible observations, before computing deltas.
function mergeReplay(earlier, row) {
  if (earlier.explicitModel && row.explicitModel && earlier.explicitModel !== row.explicitModel) return false
  for (const key of ['total', 'last']) {
    const a = earlier[key], b = row[key]
    if (a && b && a.some((n, i) => n != null && b[i] != null && n !== b[i])) return false
  }
  for (const key of ['total', 'last']) {
    const a = earlier[key], b = row[key]
    if (!a) earlier[key] = b
    else if (b) for (let i = 0; i < a.length; i++) a[i] ??= b[i]
  }
  earlier.explicitModel ||= row.explicitModel
  earlier.model = earlier.explicitModel || earlier.model || row.model
  return true
}

const secondaryCounters = [
  ['total_tokens', 'hasTotalField'],
  ['cached_input_tokens', 'hasCacheField'],
  ['cache_write_input_tokens', 'hasCacheWriteField'],
  ['reasoning_output_tokens', 'hasReasoningField'],
]

// Exports can omit both cumulative input and output while retaining a
// secondary counter. An unchanged positive counter identifies a status echo.
function sparseProgress(tot, last, prev) {
  for (const [key, flag] of secondaryCounters) {
    if (!tot[flag] || !last[flag] || !last[key] || (prev && !prev[flag])) continue
    const increment = tot[key] - (prev?.[key] ?? 0)
    if (increment === 0) return false
    if (increment === last[key]) return true
    return undefined
  }
}

// With unchanged cumulative writes only the previous additive portion
// remains in the total. Never infer which side a new write belongs to.
function fillMissingPrimary(block, prev = null) {
  if (!block?.hasTotalField || block.hasInputField === block.hasOutputField) return
  let available = block.total_tokens - block.input_tokens - block.output_tokens
  if (block.cache_write_input_tokens || prev?.cache_write_input_tokens) {
    if (!prev?.hasTotalField || !prev.hasCacheWriteField || !block.hasCacheWriteField
      || block.cache_write_input_tokens !== prev.cache_write_input_tokens) return
    const extra = prev.total_tokens - prev.input_tokens - prev.output_tokens
    if (extra < 0 || extra > prev.cache_write_input_tokens) return
    available -= extra
    const input = block.hasInputField ? block.input_tokens : available
    const output = block.hasOutputField ? block.output_tokens : available
    if (input < prev.input_tokens || output < prev.output_tokens) return
  }
  if (available < 0) return
  if (!block.hasInputField) block.input_tokens = available
  else block.output_tokens = available
  block.hasInputField = block.hasOutputField = true
}

// A missing primary counter is not evidence of a restart. Reconstruct it
// only when the visible increment agrees with the single-call sample.
function completeCumulative(tot, last, prev, changedSample) {
  const { hasInputField: hasInput, hasOutputField: hasOutput } = tot
  if (hasInput && hasOutput) return
  if (!hasInput && !hasOutput) {
    if (!last || !hasBilledUsage(last)) return
    const advanced = sparseProgress(tot, last, prev)
    if (advanced === undefined && (!prev || changedSample)) return
    tot.input_tokens = (prev?.input_tokens ?? 0) + (advanced ? last.input_tokens : 0)
    tot.output_tokens = (prev?.output_tokens ?? 0) + (advanced ? last.output_tokens : 0)
    return advanced === undefined ? 'ambiguous' : undefined
  }
  const known = hasInput ? 'input_tokens' : 'output_tokens'
  const missing = hasInput ? 'output_tokens' : 'input_tokens'
  const diff = tot[known] - (prev?.[known] ?? 0)
  const before = prev?.[missing] ?? 0
  const advanced = secondaryCounters.some(([key, flag]) => tot[flag] && tot[key] > (prev?.[key] ?? 0))
  const distinct = changedSample && last?.[missing] > 0 && (!tot.hasTotalField || !prev?.hasTotalField)
  if (last && diff === last[known] && (diff > 0 || advanced || distinct)) {
    tot[missing] = before + last[missing]
  } else if (diff >= 0) {
    tot[missing] = before
  }
}

// Optional counters may disappear between cumulative snapshots.
const usageRegressed = (curr, prev) =>
  curr.input_tokens < prev.input_tokens || curr.output_tokens < prev.output_tokens

function usageDiff(curr, prev) {
  const hasCacheField = curr.hasCacheField && prev.hasCacheField && curr.cached_input_tokens >= prev.cached_input_tokens
  const hasCacheWriteField = curr.hasCacheWriteField && prev.hasCacheWriteField
    && curr.cache_write_input_tokens >= prev.cache_write_input_tokens
  const hasReasoningField = curr.hasReasoningField && prev.hasReasoningField
    && curr.reasoning_output_tokens >= prev.reasoning_output_tokens
  const hasTotalField = curr.hasTotalField && prev.hasTotalField && curr.total_tokens >= prev.total_tokens
  return {
    input_tokens: curr.input_tokens - prev.input_tokens,
    cached_input_tokens: hasCacheField ? curr.cached_input_tokens - prev.cached_input_tokens : 0,
    cache_write_input_tokens: curr.hasCacheWriteField
      ? Math.max(0, curr.cache_write_input_tokens - prev.cache_write_input_tokens) : 0,
    output_tokens: curr.output_tokens - prev.output_tokens,
    reasoning_output_tokens: curr.hasReasoningField
      ? Math.max(0, curr.reasoning_output_tokens - prev.reasoning_output_tokens) : 0,
    total_tokens: hasTotalField ? curr.total_tokens - prev.total_tokens : 0,
    hasCacheField,
    hasCacheWriteField,
    hasReasoningField,
    hasTotalField,
  }
}

// Keep cumulative high-water marks when an intermediate snapshot omits an
// optional field, so the next snapshot never double-counts prior totals.
function mergeCumulativeBaseline(prev, curr, delta) {
  const prevMissing = prev === null
  const cacheKnown = curr.hasCacheField || Boolean((prevMissing || prev.hasCacheField) && delta.hasCacheField)
  const cacheWriteKnown = curr.hasCacheWriteField || Boolean((prevMissing || prev.hasCacheWriteField) && delta.hasCacheWriteField)
  const reasoningKnown = curr.hasReasoningField || Boolean((prevMissing || prev.hasReasoningField) && delta.hasReasoningField)
  const totalKnown = curr.hasTotalField || Boolean((prevMissing || prev.hasTotalField) && delta.hasTotalField)
  return {
    input_tokens: curr.input_tokens,
    output_tokens: curr.output_tokens,
    cached_input_tokens: curr.hasCacheField
      ? curr.cached_input_tokens
      : (prev?.cached_input_tokens ?? 0) + (delta.hasCacheField ? delta.cached_input_tokens : 0),
    cache_write_input_tokens: curr.hasCacheWriteField
      ? curr.cache_write_input_tokens
      : (prev?.cache_write_input_tokens ?? 0) + (delta.hasCacheWriteField ? delta.cache_write_input_tokens : 0),
    reasoning_output_tokens: curr.hasReasoningField
      ? curr.reasoning_output_tokens
      : (prev?.reasoning_output_tokens ?? 0) + (delta.hasReasoningField ? delta.reasoning_output_tokens : 0),
    total_tokens: curr.hasTotalField
      ? curr.total_tokens
      : (prev?.total_tokens ?? 0) + (delta.hasTotalField ? delta.total_tokens : 0),
    hasCacheField: cacheKnown,
    hasCacheWriteField: cacheWriteKnown,
    hasReasoningField: reasoningKnown,
    hasTotalField: totalKnown,
  }
}

// On a zero-delta cumulative status echo, never downgrade previously known
// optional counter baselines when the echo omits those optional fields.
function preserveOptionalBaseline(prev, curr) {
  return {
    input_tokens: curr.input_tokens,
    output_tokens: curr.output_tokens,
    cached_input_tokens: curr.hasCacheField && (!prev.hasCacheField || curr.cached_input_tokens >= prev.cached_input_tokens)
      ? curr.cached_input_tokens : prev.cached_input_tokens,
    cache_write_input_tokens: curr.hasCacheWriteField && (!prev.hasCacheWriteField || curr.cache_write_input_tokens >= prev.cache_write_input_tokens)
      ? curr.cache_write_input_tokens : prev.cache_write_input_tokens,
    reasoning_output_tokens: curr.hasReasoningField && (!prev.hasReasoningField || curr.reasoning_output_tokens >= prev.reasoning_output_tokens)
      ? curr.reasoning_output_tokens : prev.reasoning_output_tokens,
    total_tokens: curr.hasTotalField && (!prev.hasTotalField || curr.total_tokens >= prev.total_tokens)
      ? curr.total_tokens : prev.total_tokens,
    hasCacheField: prev.hasCacheField || curr.hasCacheField,
    hasCacheWriteField: prev.hasCacheWriteField || curr.hasCacheWriteField,
    hasReasoningField: prev.hasReasoningField || curr.hasReasoningField,
    hasTotalField: prev.hasTotalField || curr.hasTotalField,
  }
}

function matchesParentSnapshot(parent, curr) {
  return parent?.hasInputField && parent.hasOutputField && curr?.hasInputField && curr.hasOutputField
    && curr.input_tokens === parent.input_tokens && curr.output_tokens === parent.output_tokens
    && secondaryCounters.every(([key, flag]) => !parent[flag] || !curr[flag] || parent[key] === curr[key])
}

// A larger cumulative value without a per-call sample could mean that
// counters restarted. Return the smaller compatible increment's baseline.
function inheritedBaseline(parent, previous, curr) {
  if (!parent?.hasInputField || !parent.hasOutputField || !curr.hasInputField || !curr.hasOutputField) return
  const base = previous ? advanceUsage(parent, previous) : parent
  if (usageRegressed(curr, base)) return
  const diff = usageDiff(curr, base)
  if (diff.cached_input_tokens > diff.input_tokens || (curr.hasCacheField && base.hasCacheField && !diff.hasCacheField)) return
  return base
}

function isForkWithInheritedPrefix(isFork, tot, last, prior) {
  if (!isFork || last === undefined || !hasBilledUsage(last)) return false
  const priorIn = prior?.input_tokens ?? 0
  const priorOut = prior?.output_tokens ?? 0
  if (tot.input_tokens < last.input_tokens + priorIn || tot.output_tokens < last.output_tokens + priorOut) {
    return false
  }
  if (tot.hasTotalField && last.hasTotalField && (prior === null || prior.hasTotalField)) {
    return tot.total_tokens > last.total_tokens + (prior?.total_tokens ?? 0)
  }
  return (tot.input_tokens + tot.output_tokens) > (last.input_tokens + last.output_tokens + priorIn + priorOut)
}

// Advance the baseline even when only last_token_usage is present, otherwise
// the next cumulative snapshot bills that same call a second time.
function advanceUsage(prev, last) {
  if (!prev) return last
  return {
    input_tokens: prev.input_tokens + last.input_tokens,
    cached_input_tokens: prev.cached_input_tokens + last.cached_input_tokens,
    cache_write_input_tokens: prev.cache_write_input_tokens + last.cache_write_input_tokens,
    output_tokens: prev.output_tokens + last.output_tokens,
    reasoning_output_tokens: prev.reasoning_output_tokens + last.reasoning_output_tokens,
    total_tokens: prev.total_tokens + last.total_tokens,
    hasCacheField: prev.hasCacheField && last.hasCacheField,
    hasCacheWriteField: prev.hasCacheWriteField && last.hasCacheWriteField,
    hasReasoningField: prev.hasReasoningField && last.hasReasoningField,
    hasTotalField: prev.hasTotalField && last.hasTotalField,
  }
}

const hasBilledUsage = (u) => u.input_tokens > 0 || u.output_tokens > 0
  || (u.cache_write_input_tokens > 0 && u.total_tokens === u.cache_write_input_tokens)

// A repeated write-only sample can be either a status echo or another write.
function pendingWriteGap(prev, tot, last) {
  if (!prev || !tot) return undefined
  const writes = prev.hasCacheWriteField && tot.hasCacheWriteField
  const total = prev.hasTotalField && tot.hasTotalField
  if ((writes || total) && tot.input_tokens === prev.input_tokens && tot.output_tokens === prev.output_tokens
    && (!writes || tot.cache_write_input_tokens === prev.cache_write_input_tokens)
    && (!total || tot.total_tokens === prev.total_tokens)) return 0
  if (!last) return undefined
  if (tot.input_tokens - prev.input_tokens !== last.input_tokens
    || tot.output_tokens - prev.output_tokens !== last.output_tokens) return undefined
  if (writes && last.hasCacheWriteField) {
    return tot.cache_write_input_tokens - prev.cache_write_input_tokens - last.cache_write_input_tokens
  }
  if (total && last.hasTotalField) {
    return tot.total_tokens - prev.total_tokens - last.total_tokens
  }
}

// A cumulative increment can settle a whole run of pending writes. With
// echoes mixed in, accept a subset only if every choice bills the same bucket.
function confirmedWrites(pending, gap) {
  const sum = pending.reduce((n, row) => n + row.event.total, 0)
  if (gap < 0 || gap > sum || !Number.isSafeInteger(sum)) return null
  if (gap === 0) return []
  if (gap === sum) return pending
  // A large write may be uniquely determined by the smaller set of echoes.
  const exclude = sum - gap < gap
  const amount = exclude ? sum - gap : gap
  const possible = pending.filter(row => row.event.total <= amount)
  if (!possible.length) return null
  let selected = possible
  if (possible.reduce((n, row) => n + row.event.total, 0) !== amount) {
    const first = possible[0].event
    const count = amount / first.total
    if (!Number.isSafeInteger(count) || count > possible.length) return null
    const day = dayKey(first.timestamp)
    if (!possible.every(({ event }) => event.total === first.total && event.model === first.model
      && event.provider === first.provider && event.cacheCounters === first.cacheCounters
      && dayKey(event.timestamp) === day)) return null
    selected = exclude ? possible.slice(-count) : possible.slice(0, count)
  }
  if (!exclude) return selected
  const echoes = new Set(selected)
  return pending.filter(row => !echoes.has(row))
}

/**
 * Convert one Codex incremental usage delta to our unified disjoint event model.
 * - `input_tokens` already includes `cached_input_tokens` (never double-counted).
 * - `output_tokens` already includes `reasoning_output_tokens` (never double-counted).
 * - `cache_write_input_tokens` inclusion vs separation is checked against `total_tokens`
 *   when non-zero so both API variants stay exact.
 */
function codexDeltaToEvent(delta, meta) {
  if (!hasBilledUsage(delta)) return undefined
  const cacheRead = Math.min(delta.cached_input_tokens, delta.input_tokens)
  let cacheWrite = delta.cache_write_input_tokens
  let uncachedInput
  if (cacheWrite > 0 && delta.total_tokens > 0) {
    const errAdditive = Math.abs((delta.input_tokens + cacheWrite + delta.output_tokens) - delta.total_tokens)
    const errIncluded = Math.abs((delta.input_tokens + delta.output_tokens) - delta.total_tokens)
    if (errAdditive < errIncluded) {
      // cache_write_input_tokens is separate from input_tokens
      uncachedInput = Math.max(0, delta.input_tokens - cacheRead)
    } else {
      // cache_write_input_tokens is included inside input_tokens
      const remaining = Math.max(0, delta.input_tokens - cacheRead)
      cacheWrite = Math.min(cacheWrite, remaining)
      uncachedInput = Math.max(0, remaining - cacheWrite)
    }
  } else {
    const remaining = Math.max(0, delta.input_tokens - cacheRead)
    if (cacheWrite > 0) cacheWrite = Math.min(cacheWrite, remaining)
    uncachedInput = Math.max(0, remaining - cacheWrite)
  }
  const output = delta.output_tokens
  const reasoning = Math.min(delta.reasoning_output_tokens, output)
  return normalizeUsageEvent({
    source: 'codex',
    sessionId: meta.sessionId,
    eventId: meta.eventId,
    timestamp: meta.timestamp,
    model: meta.model,
    provider: meta.provider,
    input: uncachedInput,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    cacheCounters: delta.hasCacheField,
  })
}

// The missing read is already in inclusive input. Move it into the
// matching event before folding days, without changing the billed total.
function fillRead(record, event, read) {
  if (!Number.isSafeInteger(read) || read < 0 || read > event.input) {
    record.partial = true
    return
  }
  event.input -= read
  event.cacheRead = read
  event.cacheCounters = true
}

/** Extract a fallback session id from a Codex rollout filename when metadata is absent. */
function sessionIdFromFilename(file) {
  const base = path.basename(file, '.jsonl')
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)
  return uuid?.[1]?.toLowerCase() ?? ''
}

/**
 * Parse one Codex CLI `.jsonl` log file into normalized usage events and a folded record.
 * @param {string} file
 * @param {{
 *   rootDir?: string,
 *   maxLogBytes?: number,
 *   maxLineBytes?: number,
 *   maxLines?: number,
 *   signal?: AbortSignal,
 *   fallbackTime?: number,
 * }} [options]
 */
export async function parseCodexLog(file, options = {}) {
  const rootDir = options.rootDir ?? path.dirname(file)
  const maxLogBytes = options.maxLogBytes ?? CODEX_MAX_LOG_BYTES
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  let fallbackTime = options.fallbackTime
  if (!usableTime(fallbackTime)) {
    try {
      fallbackTime = fs.statSync(safeOpenPath(file, rootDir)).mtimeMs
    } catch {
      fallbackTime = Date.now()
    }
  }

  const rec = emptyExternalRecord('codex')
  rec.parserVersion = CODEX_PARSER_VERSION
  /** @type {import('../tally.js').NormalizedUsageEvent[]} */
  let events = []
  let sessionId = ''
  const rolloutId = sessionIdFromFilename(file)
  // Generic export names such as session.jsonl can repeat across projects.
  // Without a session ID or rollout UUID only identical logs share an identity.
  const anonymous = rolloutId ? null : createHash('sha256')
  let forkedFromId = ''
  let subagentStartOrdinal = -1
  let inheritedUsage = false
  let parentTotal, parentLast
  let adjustedPrefix = false
  let sessionTime = 0
  let provider = ''
  let currentModel = ''
  let firstModel = ''
  let prevTotal = null
  let seenCumulative = false
  let lastStandaloneSig = ''
  let previousSample = ''
  let missingRead
  const pendingWrites = []
  const settledWrites = []
  let usageBytes = 0
  const samples = []
  const seenOrdinals = new Map()
  let lineNo = 0
  let hasObject = false
  let firstLine = true

  for await (let line of streamTextLines(file, {
    rootDir,
    // Multi-MiB tool results otherwise require a round trip for every 64 KiB.
    highWaterMark: 1024 * 1024,
    maxLogBytes,
    maxLineBytes,
    maxOversizedBytes: MAX_OVERSIZED_BYTES,
    maxLines,
    signal: options.signal,
    skipLine: bytes => bytes.length >= 512 && hasObject && !!(sessionId || rolloutId)
      && bytes[0] === 123 && bytes[bytes.length - 1] === 125
      && !bytes.includes('"token_count"') && !bytes.includes('"session_meta"')
      && !bytes.includes('"turn_context"') && !bytes.includes('\\u'),
    onOversizedLine: () => { rec.partial = true },
  })) {
    lineNo += 1
    if (firstLine) {
      firstLine = false
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1)
    }
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (!sessionId) anonymous?.update(trimmed).update('\n')

    // Fast path: skip high-volume response/tool lines without JSON.parse unless needed.
    const relevant = trimmed.includes('"token_count"')
      || trimmed.includes('"session_meta"')
      || trimmed.includes('"turn_context"')
    if (hasObject && !relevant && !trimmed.includes('\\u')) {
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) rec.partial = true
      continue
    }

    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      rec.partial = true
      continue
    }
    if (!isPlainObject(obj)) {
      rec.partial = true
      continue
    }
    hasObject = true

    const type = obj.type
    const payload = obj.payload
    if (!isPlainObject(payload)) continue

    if (type === 'session_meta') {
      const metaId = typeof payload.id === 'string' ? payload.id.trim() : ''
      if (sessionId === '') {
        sessionId = metaId
        if (typeof payload.forked_from_id === 'string' && payload.forked_from_id.trim() !== '') {
          forkedFromId = payload.forked_from_id.trim()
        }
        if (Number.isInteger(payload.subagent_history_start_ordinal) && payload.subagent_history_start_ordinal >= 0) {
          subagentStartOrdinal = payload.subagent_history_start_ordinal
        }
        if (typeof payload.model_provider === 'string' && payload.model_provider.trim() !== '') {
          provider = payload.model_provider.trim()
        }
        if (typeof payload.model === 'string' && payload.model.trim() !== '' && currentModel === '') {
          currentModel = payload.model.trim()
          firstModel ||= currentModel
        }
        sessionTime = parseTimestamp(payload.timestamp) || parseTimestamp(obj.timestamp) || sessionTime
      } else if (metaId !== '' && metaId === forkedFromId) {
        // Inherited parent session_meta embedded in a forked subagent rollout:
        // do not overwrite the child session's id, but borrow provider if unset.
        if (provider === '' && typeof payload.model_provider === 'string' && payload.model_provider.trim() !== '') {
          provider = payload.model_provider.trim()
        }
      }
      continue
    }

    // Inherited turns must not supply a model for the child's own calls.
    if (subagentStartOrdinal >= 0 && Number.isInteger(obj.ordinal) && obj.ordinal < subagentStartOrdinal) {
      if (type === 'event_msg' && payload.type === 'token_count' && payload.info) {
        inheritedUsage = true
        parentTotal = usageBlock(usageFields(payload.info.total_token_usage))
        parentLast = usageBlock(usageFields(payload.info.last_token_usage))
        fillMissingPrimary(parentTotal)
        fillMissingPrimary(parentLast)
      }
      continue
    }

    if (type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim() !== '') {
        currentModel = payload.model.trim()
        firstModel ||= currentModel
      }
      continue
    }

    if (type !== 'event_msg' || payload.type !== 'token_count') continue

    const info = payload.info
    if (!isPlainObject(info)) continue

    const total = usageFields(info.total_token_usage)
    const last = usageFields(info.last_token_usage)
    if (total === null || last === null) rec.partial = true
    if (!total && !last) continue
    usageBytes += Buffer.byteLength(trimmed)
    if (usageBytes > MAX_USAGE_BYTES) throw new Error('codex: too many usage bytes')
    const explicitModel = typeof info.model === 'string' ? info.model.trim() : ''
    const eventTime = parseTimestamp(obj.timestamp)
    const row = {
      total, last, explicitModel, model: explicitModel || currentModel, provider: provider || 'openai',
      ts: eventTime || sessionTime || fallbackTime, ord: Number.isInteger(obj.ordinal) ? obj.ordinal : lineNo,
      fork: forkedFromId !== '' || inheritedUsage,
    }
    if (eventTime && Number.isSafeInteger(obj.ordinal) && obj.ordinal >= 0) {
      // A rollout normally has strictly increasing integer ordinals. Only
      // allocate a composite key if a reset reuses one at another timestamp.
      const prior = seenOrdinals.get(obj.ordinal)
      const key = prior && prior.ts !== eventTime ? obj.ordinal + ':' + eventTime : obj.ordinal
      const earlier = key === obj.ordinal ? prior : seenOrdinals.get(key)
      if (earlier && mergeReplay(earlier, row)) continue
      seenOrdinals.set(key, row)
    }
    samples.push(row)
  }
  if (!hasObject) throw new Error('codex: corrupt log file')
  rec.id = sessionId || rolloutId || 'anonymous:' + anonymous.digest('hex')
  const eventPrefix = 'codex:' + rec.id + ':'
  seenOrdinals.clear()
  for (let i = 0; i < samples.length; i++) {
    if (i && i % 2048 === 0) {
      await yieldToHost()
      options.signal?.throwIfAborted()
    }
    const row = samples[i]
    samples[i] = undefined
    const tot = usageBlock(row.total), last = usageBlock(row.last)
    fillMissingPrimary(last)
    if (!last || !hasBilledUsage(last)) fillMissingPrimary(tot, prevTotal)
    const sample = row.last?.join(',') ?? ''
    // A broken cumulative counter can accompany an echo of the last sample.
    if (row.total === null && sample === previousSample) continue
    let uncertainPrefix = false
    if (!seenCumulative && row.fork && tot) {
      // A status copied across the cut is neither a new call nor a new baseline.
      const hasLast = last && hasBilledUsage(last)
      if (matchesParentSnapshot(parentTotal, tot) && (!hasLast || matchesParentSnapshot(parentLast, last))) continue
      if (!hasLast && hasBilledUsage(tot)) {
        const base = inheritedBaseline(parentTotal, prevTotal, tot)
        if (base) {
          prevTotal = base
          seenCumulative = true
          uncertainPrefix = adjustedPrefix = true
        } else if (!parentTotal && row.last === null) continue
      }
    }
    if (tot && completeCumulative(tot, last, prevTotal, sample !== previousSample) === 'ambiguous') {
      rec.partial = true
      continue
    }
    if (last) previousSample = sample
    const meta = {
      sessionId: rec.id, eventId: eventPrefix + row.ord, timestamp: row.ts,
      model: row.model || firstModel, provider: row.provider,
    }
    if (pendingWrites.length) {
      const gap = pendingWriteGap(prevTotal, tot, last)
      if (tot && usageRegressed(tot, prevTotal)) {
        rec.partial = true
        pendingWrites.length = 0
      } else if (gap !== undefined) {
        const confirmed = confirmedWrites(pendingWrites, gap)
        if (confirmed === null) rec.partial = true
        else if (confirmed.length > 0) {
          for (const write of confirmed) settledWrites.push(write)
          prevTotal = {
            ...prevTotal,
            cache_write_input_tokens: prevTotal.cache_write_input_tokens + gap,
            total_tokens: prevTotal.total_tokens + gap,
          }
        }
        pendingWrites.length = 0
      } else if (tot && (tot.hasCacheWriteField || tot.hasTotalField)) {
        // No matching last sample: the cumulative delta below already includes
        // any earlier writes, but their dates or call count remain uncertain.
        rec.partial = true
        pendingWrites.length = 0
      }
    }
    const before = prevTotal
    const canRecover = !uncertainPrefix && (!row.fork || seenCumulative) && row.total !== null && row.last !== null
    if (!canRecover) missingRead = undefined
    let delta = null
    let cumulativeBase = null
    const writeEcho = tot && last && !last.input_tokens && !last.output_tokens && hasBilledUsage(last)
      && prevTotal && prevTotal.input_tokens === 0 && prevTotal.output_tokens === 0
    if (tot !== undefined && (hasBilledUsage(tot) || writeEcho)) {
      const prior = prevTotal
      const inheritedFork = isForkWithInheritedPrefix(row.fork, tot, last, prior)
      if (!seenCumulative && (prior === null || inheritedFork)) {
        // Charge only the child's sample while retaining the inherited baseline.
        if (inheritedFork) {
          delta = last
        } else if (hasBilledUsage(tot)) {
          delta = tot
          cumulativeBase = { prior: null, curr: tot }
        }
        prevTotal = tot
        seenCumulative = true
      } else if (usageRegressed(tot, prior)) {
        missingRead = undefined
        // Cumulative counter rolled back (e.g. session reset / restart).
        if (
          last !== undefined
          && hasBilledUsage(last)
          && last.input_tokens <= tot.input_tokens
          && last.output_tokens <= tot.output_tokens
          && (last.input_tokens !== tot.input_tokens || last.output_tokens !== tot.output_tokens)
        ) {
          delta = last
        } else if (hasBilledUsage(tot)) {
          delta = tot
          cumulativeBase = { prior: null, curr: tot }
        }
        prevTotal = tot
        seenCumulative = true
      } else {
        const diff = usageDiff(tot, prior)
        seenCumulative = true
        if (!hasBilledUsage(diff)) {
          const explicitWrite = last && !last.input_tokens && !last.output_tokens && hasBilledUsage(last)
          const confirmed = explicitWrite && (diff.hasTotalField ? diff.total_tokens === last.total_tokens
            : diff.hasCacheWriteField && diff.cache_write_input_tokens === last.cache_write_input_tokens)
          const previous = events.at(-1)
          const distinctWrite = explicitWrite && !diff.hasTotalField && !diff.hasCacheWriteField
            && (previous?.total !== last.total_tokens || previous?.cacheWrite !== last.cache_write_input_tokens)
          if (!confirmed && !distinctWrite) {
            if (explicitWrite && !diff.hasTotalField && !diff.hasCacheWriteField) {
              const event = codexDeltaToEvent(last, meta)
              if (event && !('rejected' in event)) pendingWrites.push({ event, index: events.length })
            }
            if (missingRead && tot.hasCacheField) {
              if (last?.hasCacheField && missingRead.event === events.at(-1)
                && last.input_tokens === missingRead.input && last.output_tokens === missingRead.event.output) {
                const read = tot.cached_input_tokens - prior.cached_input_tokens
                if (read === last.cached_input_tokens) fillRead(rec, missingRead.event, read)
                else rec.partial = true
              }
              missingRead = undefined
            }
            prevTotal = preserveOptionalBaseline(prior, tot)
            continue
          }
          delta = last
        } else delta = diff
        cumulativeBase = { prior, curr: tot }
      }
    } else if (last !== undefined && hasBilledUsage(last)) {
      // Fallback for events carrying only `last_token_usage`.
      const sig = JSON.stringify([row.ts, row.model, sample])
      if (sig === lastStandaloneSig) continue
      lastStandaloneSig = sig
      delta = last
      prevTotal = advanceUsage(prevTotal, last)
    }

    if (delta === null) {
      if ([tot, last].some(block => block && (block.total_tokens || block.cached_input_tokens
        || block.reasoning_output_tokens || block.cache_write_input_tokens))) rec.partial = true
      continue
    }
    if (tot !== undefined && hasBilledUsage(tot)) lastStandaloneSig = ''
    // A missing cumulative optional counter is not a reset. Only a matching
    // single-call sample can supply the missing increment.
    const lastMatchesDelta = last !== undefined
      && last.input_tokens === delta.input_tokens
      && last.output_tokens === delta.output_tokens
    if (lastMatchesDelta) {
      if (!delta.hasCacheField && last.hasCacheField) {
        delta = { ...delta, cached_input_tokens: last.cached_input_tokens, hasCacheField: true }
      }
      if (!delta.hasCacheWriteField && last.hasCacheWriteField) {
        delta = { ...delta, cache_write_input_tokens: last.cache_write_input_tokens, hasCacheWriteField: true }
      }
      if (!delta.hasReasoningField && last.hasReasoningField) {
        delta = { ...delta, reasoning_output_tokens: last.reasoning_output_tokens, hasReasoningField: true }
      }
      if (!delta.hasTotalField && last.hasTotalField) {
        delta = { ...delta, total_tokens: last.total_tokens, hasTotalField: true }
      }
    }
    const invalidRead = delta.cached_input_tokens > delta.input_tokens
    if (invalidRead) {
      // A malformed inclusive counter must not be clamped to a perfect hit.
      rec.partial = true
      if (cumulativeBase) cumulativeBase.curr.hasCacheField = false
      const reliable = lastMatchesDelta && last.hasCacheField && last.cached_input_tokens <= delta.input_tokens
      delta = { ...delta, hasCacheField: reliable, cached_input_tokens: reliable ? last.cached_input_tokens : 0 }
    }
    if (cumulativeBase !== null) {
      prevTotal = mergeCumulativeBaseline(cumulativeBase.prior, cumulativeBase.curr, delta)
    }
    const normalized = codexDeltaToEvent(delta, meta)
    if (normalized === undefined) continue
    if ('rejected' in normalized) {
      rec.partial = true
      continue
    }
    const inconsistent = (delta.total_tokens && delta.total_tokens !== normalized.total)
      || normalized.cacheWrite !== delta.cache_write_input_tokens
    if (inconsistent) rec.partial = true
    if (uncertainPrefix) normalized.cacheCounters = false
    // Between two known cumulative values, only one unreported call can
    // be solved by subtraction. A reset or a second gap breaks the chain.
    if (!canRecover || inconsistent || invalidRead) missingRead = undefined
    else if (prevTotal.hasCacheField) {
      if (missingRead && cumulativeBase?.prior && lastMatchesDelta && last.hasCacheField
        && last.hasInputField && last.hasOutputField && tot.hasInputField && tot.hasOutputField) {
        const read = tot.cached_input_tokens - before.cached_input_tokens - last.cached_input_tokens
        fillRead(rec, missingRead.event, read)
      }
      missingRead = undefined
    } else if (!delta.hasCacheField) {
      const prior = cumulativeBase ? cumulativeBase.prior : before
      missingRead = (prior === null || prior.hasCacheField) && (cumulativeBase || !tot)
        ? { event: normalized, input: delta.input_tokens } : undefined
    }
    events.push(normalized)
  }

  if (pendingWrites.length) rec.partial = true
  if (settledWrites.length) {
    // Merge by stream position once, without a splice per pending write.
    const ordered = []
    let at = 0
    for (const { index, event } of settledWrites) {
      while (at < index) ordered.push(events[at++])
      ordered.push(event)
    }
    while (at < events.length) ordered.push(events[at++])
    events = ordered
  }
  rec.provider = provider || 'openai'
  await foldExternalEvents(rec, events, sessionTime || fallbackTime, options.signal)
  // Distinguish an inherited prefix correction from an incomplete read
  // when deciding whether a legacy snapshot can be replaced.
  const correctedPrefix = adjustedPrefix && !rec.partial
  if (adjustedPrefix) rec.partial = true
  return { record: rec, events, correctedPrefix }
}
