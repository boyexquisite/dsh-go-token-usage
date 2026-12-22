// Codex CLI session log source adapter.
//
// Reads `<CODEX_HOME>/sessions/**/*.jsonl` (default `~/.codex/sessions`):
// - Extracts `event_msg` events with `payload.type === 'token_count'`.
// - Computes monotonic deltas from `total_token_usage` (never sums cumulative totals),
//   skipping duplicate emissions, compaction context-only updates, and handling
//   cumulative rollbacks and forked/subagent inherited prefixes.
// - Separates cached input (`cached_input_tokens`) out of `input_tokens` so cache hits
//   are never double-counted; keeps `reasoning_output_tokens` as a subset of `output_tokens`.
// - Never reads credentials (`auth.json`), config files, SQLite stores, or message bodies.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { isPseudoFsPath } from '../exec.js'
import { badCounter, count, isPlainObject, normalizeUsageEvent, usableTime } from '../tally.js'
import { emptyExternalRecord, foldNormalizedEvents, resolveSourceDir, streamTextLines } from './common.js'

const MAX_SCAN_DEPTH = 8
const DEFAULT_MAX_LOG_BYTES = 128 * 1024 * 1024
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

/**
 * Recursively discover `.jsonl` session logs under `rootDir` using `stat`
 * (proot/FUSE safe) with symlink-loop protection.
 */
export async function discoverCodexFiles(rootDir) {
  if (typeof rootDir !== 'string' || rootDir === '' || isPseudoFsPath(rootDir)) {
    return { files: [], rootMissing: true, rootError: false, unavailable: [] }
  }
  let rootStat
  try {
    rootStat = await fsp.stat(rootDir)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { files: [], rootMissing: true, rootError: false, unavailable: [] }
    }
    return { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  }
  if (!rootStat.isDirectory()) {
    return { files: [], rootMissing: false, rootError: true, unavailable: [rootDir] }
  }
  const files = []
  const unavailable = []
  const visitedDirs = new Set()

  const walk = async (dir, depth) => {
    if (depth > MAX_SCAN_DEPTH) return
    let real
    try {
      real = await fsp.realpath(dir)
    } catch {
      unavailable.push(dir)
      return
    }
    if (isPseudoFsPath(real) || visitedDirs.has(real)) return
    visitedDirs.add(real)
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      unavailable.push(dir)
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      let st
      try {
        st = await fsp.stat(full)
      } catch {
        unavailable.push(full)
        continue
      }
      if (st.isDirectory()) {
        await walk(full, depth + 1)
      } else if (st.isFile() && entry.name.endsWith('.jsonl')) {
        files.push({
          file: full,
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs > 0 ? st.ctimeMs : 0,
        })
      }
    }
  }

  await walk(rootDir, 0)
  // If root itself could not be read at all (EACCES during readdir), flag rootError.
  const rootError = unavailable.includes(rootDir) && files.length === 0
  files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  return { files, rootMissing: false, rootError, unavailable }
}

/** Parse ISO-8601 or numeric timestamp into epoch ms, or 0 if invalid. */
function parseTimestamp(value) {
  if (typeof value === 'number') return usableTime(value) ? value : 0
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value)
    return usableTime(ms) ? ms : 0
  }
  return 0
}

/**
 * Validate and extract a Codex usage block (`total_token_usage` or `last_token_usage`).
 * Returns `{ rejected: true }` on malformed counters, or `undefined` when absent.
 */
function parseCodexUsageBlock(raw) {
  if (!isPlainObject(raw)) return undefined
  const fields = [
    raw.input_tokens,
    raw.cached_input_tokens,
    raw.cache_write_input_tokens,
    raw.output_tokens,
    raw.reasoning_output_tokens,
    raw.total_tokens,
  ]
  if (fields.every((v) => v === undefined || v === null)) return undefined
  if (fields.some(badCounter)) return { rejected: true }
  const hasCacheField = Number.isSafeInteger(raw.cached_input_tokens) || Number.isSafeInteger(raw.cache_write_input_tokens)
  return {
    rejected: false,
    input_tokens: count(raw.input_tokens),
    cached_input_tokens: count(raw.cached_input_tokens),
    cache_write_input_tokens: count(raw.cache_write_input_tokens),
    output_tokens: count(raw.output_tokens),
    reasoning_output_tokens: count(raw.reasoning_output_tokens),
    total_tokens: count(raw.total_tokens),
    hasCacheField,
  }
}

const usageEqual = (a, b) =>
  a.input_tokens === b.input_tokens
  && a.cached_input_tokens === b.cached_input_tokens
  && a.cache_write_input_tokens === b.cache_write_input_tokens
  && a.output_tokens === b.output_tokens
  && a.reasoning_output_tokens === b.reasoning_output_tokens
  && a.total_tokens === b.total_tokens

const usageRegressed = (curr, prev) =>
  curr.input_tokens < prev.input_tokens
  || curr.cached_input_tokens < prev.cached_input_tokens
  || curr.cache_write_input_tokens < prev.cache_write_input_tokens
  || curr.output_tokens < prev.output_tokens
  || curr.reasoning_output_tokens < prev.reasoning_output_tokens
  || curr.total_tokens < prev.total_tokens

const usageDiff = (curr, prev) => ({
  input_tokens: curr.input_tokens - prev.input_tokens,
  cached_input_tokens: curr.cached_input_tokens - prev.cached_input_tokens,
  cache_write_input_tokens: curr.cache_write_input_tokens - prev.cache_write_input_tokens,
  output_tokens: curr.output_tokens - prev.output_tokens,
  reasoning_output_tokens: curr.reasoning_output_tokens - prev.reasoning_output_tokens,
  total_tokens: curr.total_tokens - prev.total_tokens,
  hasCacheField: curr.hasCacheField || prev.hasCacheField,
})

const hasBilledInputOrOutput = (u) => u.input_tokens > 0 || u.output_tokens > 0

/**
 * Convert one Codex incremental usage delta to our unified disjoint event model.
 * - `input_tokens` already includes `cached_input_tokens` (never double-counted).
 * - `output_tokens` already includes `reasoning_output_tokens` (never double-counted).
 * - `cache_write_input_tokens` inclusion vs separation is checked against `total_tokens`
 *   when non-zero so both API variants stay exact.
 */
function codexDeltaToEvent(delta, meta) {
  if (!hasBilledInputOrOutput(delta)) return undefined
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

/** Extract a fallback session id from a Codex rollout filename when metadata is absent. */
function sessionIdFromFilename(file) {
  const base = path.basename(file, '.jsonl')
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)
  return uuid !== null ? uuid[1] : base
}

/**
 * Parse one Codex CLI `.jsonl` log file into normalized usage events and a folded record.
 * @param {string} file
 * @param {{
 *   rootDir?: string,
 *   maxLogBytes?: number,
 *   maxLineBytes?: number,
 *   maxLines?: number,
 *   fallbackTime?: number,
 * }} [options]
 */
export async function parseCodexLog(file, options = {}) {
  const rootDir = options.rootDir ?? path.dirname(file)
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  let fallbackTime = options.fallbackTime
  if (!usableTime(fallbackTime)) {
    try {
      fallbackTime = fs.statSync(file).mtimeMs
    } catch {
      fallbackTime = Date.now()
    }
  }

  const rec = emptyExternalRecord('codex')
  /** @type {import('../tally.js').NormalizedUsageEvent[]} */
  const events = []
  let sessionId = ''
  let forkedFromId = ''
  let subagentStartOrdinal = -1
  let sessionTime = 0
  let provider = ''
  let currentModel = ''
  let prevTotal = null
  let lastStandaloneSig = ''
  let lineNo = 0
  let validJsonLines = 0
  let badJsonLines = 0
  let firstLine = true

  for await (let line of streamTextLines(file, { rootDir, maxLogBytes, maxLineBytes, maxLines })) {
    lineNo += 1
    if (firstLine) {
      firstLine = false
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1)
    }
    const trimmed = line.trim()
    if (trimmed === '') continue

    // Fast path: skip high-volume response/tool lines without JSON.parse unless needed.
    const relevant = trimmed.includes('"token_count"')
      || trimmed.includes('"session_meta"')
      || trimmed.includes('"turn_context"')
    if (!relevant) {
      // Spot-check that the line starts like JSON so completely corrupt non-JSON files fail.
      if (trimmed.charCodeAt(0) === 0x7b) validJsonLines += 1
      else badJsonLines += 1
      continue
    }

    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      badJsonLines += 1
      rec.partial = true
      continue
    }
    if (!isPlainObject(obj)) {
      badJsonLines += 1
      rec.partial = true
      continue
    }
    validJsonLines += 1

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

    if (type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim() !== '') {
        currentModel = payload.model.trim()
      }
      continue
    }

    if (type !== 'event_msg' || payload.type !== 'token_count') continue

    // Skip inherited parent history copied before the subagent's own ordinal boundary.
    if (subagentStartOrdinal >= 0 && Number.isInteger(obj.ordinal) && obj.ordinal < subagentStartOrdinal) {
      continue
    }

    const info = payload.info
    if (!isPlainObject(info)) continue

    const tot = parseCodexUsageBlock(info.total_token_usage)
    const last = parseCodexUsageBlock(info.last_token_usage)
    if (tot?.rejected || last?.rejected) {
      rec.partial = true
      continue
    }

    const eventModel = (typeof info.model === 'string' && info.model.trim() !== '') ? info.model.trim() : currentModel
    const ts = parseTimestamp(obj.timestamp) || sessionTime || fallbackTime
    const sid = sessionId || sessionIdFromFilename(file)
    const ord = Number.isInteger(obj.ordinal) ? obj.ordinal : lineNo
    const eventId = `codex:${sid}:${ord}`

    let delta = null
    if (tot !== undefined) {
      if (prevTotal === null) {
        // First token_count in this file.
        // If this is a forked session whose first cumulative total already carries
        // the parent's historical total (tot > last > 0), count only `last` and
        // anchor `prevTotal = tot` so subsequent deltas exclude the inherited prefix.
        if (
          forkedFromId !== ''
          && last !== undefined
          && hasBilledInputOrOutput(last)
          && tot.total_tokens > last.total_tokens
          && tot.input_tokens >= last.input_tokens
          && tot.output_tokens >= last.output_tokens
        ) {
          delta = last
        } else if (hasBilledInputOrOutput(tot)) {
          delta = tot
        }
        prevTotal = tot
      } else if (usageEqual(tot, prevTotal)) {
        // Duplicate cumulative emission (e.g. post-turn status echo or compaction re-emit).
        continue
      } else if (usageRegressed(tot, prevTotal)) {
        // Cumulative counter rolled back (e.g. session reset / restart).
        if (
          last !== undefined
          && hasBilledInputOrOutput(last)
          && last.input_tokens <= tot.input_tokens
          && last.output_tokens <= tot.output_tokens
        ) {
          delta = last
        } else if (hasBilledInputOrOutput(tot)) {
          delta = tot
        }
        prevTotal = tot
      } else {
        const diff = usageDiff(tot, prevTotal)
        prevTotal = tot
        if (!hasBilledInputOrOutput(diff)) continue
        delta = diff
      }
    } else if (last !== undefined && hasBilledInputOrOutput(last)) {
      // Fallback for events carrying only `last_token_usage`.
      const sig = `${ts}:${last.input_tokens}:${last.cached_input_tokens}:${last.output_tokens}:${last.reasoning_output_tokens}`
      if (sig === lastStandaloneSig) continue
      lastStandaloneSig = sig
      delta = last
    }

    if (delta === null) continue
    const normalized = codexDeltaToEvent(delta, {
      sessionId: sid,
      eventId,
      timestamp: ts,
      model: eventModel,
      provider: provider || 'openai',
    })
    if (normalized === undefined) continue
    if ('rejected' in normalized) {
      rec.partial = true
      continue
    }
    events.push(normalized)
  }

  if (validJsonLines === 0 && badJsonLines > 0) {
    throw new Error('codex: corrupt log file')
  }

  // Backfill model name on any early events emitted before the first turn_context.
  if (currentModel !== '') {
    for (const ev of events) {
      if (ev.model === '') ev.model = currentModel
    }
  }

  rec.id = sessionId || sessionIdFromFilename(file)
  rec.provider = provider || 'openai'
  foldNormalizedEvents(rec, events, sessionTime || fallbackTime)
  return { record: rec, events }
}
