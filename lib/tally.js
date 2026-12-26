// Token tallies and unified cross-client accounting schema. Pure: no I/O, no clock.
//
// All sources normalize into one disjoint
// billing model before entering the ledger:
// - `input` is uncached input tokens (never includes cache reads or cache writes)
// - `cached` / `cacheRead` is cache-read tokens
// - `cacheWrite` is cache-write tokens
// - `output` is total output tokens (already includes `reasoning`)
// - `reasoning` is thinking/reasoning tokens (subset of `output`, never added twice)
// - `total = input + cached + cacheWrite + output`

/**
 * @typedef {'dsh' | 'codex' | 'antigravity' | 'claude'} SourceId
 *
 * @typedef {object} Totals
 * @property {number} input uncached input tokens
 * @property {number} cached cache-read tokens
 * @property {number} cacheWrite cache-write tokens
 * @property {number} output output tokens (includes reasoning)
 * @property {number} reasoning reasoning tokens
 * @property {number} calls billed calls
 *
 * @typedef {object} NormalizedUsageEvent
 * @property {SourceId} source
 * @property {string} sessionId
 * @property {string} eventId
 * @property {number} timestamp
 * @property {string} model
 * @property {string} provider
 * @property {number} input
 * @property {number} output
 * @property {number} cacheRead
 * @property {number} cacheWrite
 * @property {number} reasoning
 * @property {number} total
 * @property {boolean} cacheCounters
 */

/** @typedef {Exclude<SourceId, 'dsh'>} ExternalSourceId */
/** @type {readonly ExternalSourceId[]} */
export const EXTERNAL_SOURCE_IDS = Object.freeze(['codex', 'antigravity', 'claude'])
/** @type {readonly SourceId[]} */
export const SOURCE_IDS = Object.freeze(['dsh', ...EXTERNAL_SOURCE_IDS])
/** @returns {value is import('./tally.js').ExternalSourceId} */
export const isExternalSource = (value) => EXTERNAL_SOURCE_IDS.includes(value)

export const isSourceId = (value) => SOURCE_IDS.includes(value)

/** @returns {Totals} */
export const emptyTotals = () => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 0 })

/** Model totals are keyed by provider too (and prefixed with client for external sources). */
export const MODEL_SEP = '\u0000'
export const modelKey = (provider, model) => `${typeof provider === 'string' ? provider : ''}${MODEL_SEP}${model}`
export const splitModelKey = (key) => {
  const at = key.indexOf(MODEL_SEP)
  return at < 0 ? ['', key] : [key.slice(0, at), key.slice(at + 1)]
}

export const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/
/** A day bucket key must be a real calendar day, not "NaN-NaN-NaN" or "2026-02-31". */
export const isDayKey = (key) => {
  if (typeof key !== 'string' || !DAY_KEY.test(key)) return false
  const year = Number(key.slice(0, 4))
  const month = Number(key.slice(5, 7))
  const day = Number(key.slice(8, 10))
  const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0))
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day
}

// Reject unsafe counts before an overflowing sum corrupts a persisted bucket.
export const count = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0)

/** Whether one raw counter cannot be billed at all (present but not a non-negative integer). */
export const badCounter = (v) => v !== undefined && v !== null && !(Number.isSafeInteger(v) && v >= 0)

export const promptTokens = (t) => t.input + t.cached + t.cacheWrite

/** A cached bucket is usable only when every counter is a finite non-negative number. */
export const sanitizeBucket = (bucket) => {
  if (!isPlainObject(bucket)) return undefined
  const clean = emptyTotals()
  for (const key of Object.keys(clean)) {
    const value = bucket[key]
    if (!Number.isFinite(value) || value < 0) return undefined
    clean[key] = value
  }
  return clean
}

/** Coverage maps are untrusted: keep only finite counts (optionally allowing 0). */
export const sanitizeCoverage = (value, { allowZero = false } = {}) => {
  if (!isPlainObject(value)) return null
  const clean = {}
  for (const [key, n] of Object.entries(value)) {
    if (Number.isFinite(n) && (allowZero ? n >= 0 : n > 0)) clean[key] = n
  }
  return clean
}

/**
 * Normalize one raw event from any source adapter into the unified internal format.
 * Guarantees disjoint buckets (no double counting of cache or reasoning) and safe ints.
 * @param {any} raw
 * @returns {NormalizedUsageEvent | { rejected: true } | undefined}
 */
export function normalizeUsageEvent(raw) {
  if (!isPlainObject(raw) || !isSourceId(raw.source)) return undefined
  const fields = [raw.input, raw.output, raw.cacheRead, raw.cacheWrite, raw.reasoning]
  if (fields.some(badCounter)) return { rejected: true }
  const input = count(raw.input)
  const output = count(raw.output)
  const cacheRead = count(raw.cacheRead)
  const cacheWrite = count(raw.cacheWrite)
  const reasoning = Math.min(count(raw.reasoning), output)
  const total = input + cacheRead + cacheWrite + output
  if (!Number.isSafeInteger(total)) return { rejected: true }
  return {
    source: raw.source,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '',
    eventId: typeof raw.eventId === 'string' ? raw.eventId.trim() : '',
    timestamp: usableTime(raw.timestamp) ? raw.timestamp : 0,
    model: typeof raw.model === 'string' ? raw.model.trim() : '',
    provider: typeof raw.provider === 'string' ? raw.provider.trim() : '',
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    total,
    cacheCounters: raw.cacheCounters === true,
  }
}

/** Convert one normalized event into a single-call Totals bucket. */
export function eventToTotals(ev) {
  return {
    input: ev.input,
    cached: ev.cacheRead,
    cacheWrite: ev.cacheWrite,
    output: ev.output,
    reasoning: ev.reasoning,
    calls: 1,
  }
}

/**
 * The usage one logged assistant message adds, or undefined when it adds none.
 * @deprecated Ledger accounting uses settlementOf() (messages *and* retried
 * attempts). Kept as a small public helper for callers that only need a message.
 * @param {any} event a parsed session-log event
 * @returns {{ totals: Totals, model: string, provider: string } | undefined}
 */
export function usageOf(event) {
  if (event?.type !== 'assistant/message') return undefined
  const u = event.data?.usage
  if (typeof u !== 'object' || u === null) return undefined
  const totals = {
    input: count(u.inputTokens),
    cached: count(u.cacheReadTokens),
    cacheWrite: count(u.cacheWriteTokens),
    output: count(u.outputTokens),
    reasoning: count(u.reasoningTokens),
    calls: 1,
  }
  if (totals.input + totals.cached + totals.cacheWrite + totals.output === 0) return undefined
  const source = event.data?.message?.source
  return {
    totals,
    model: typeof source?.model === 'string' ? source.model : '',
    provider: typeof source?.provider === 'string' ? source.provider : '',
  }
}

/** a += b, returns a. */
export function addTotals(a, b) {
  for (const k of Object.keys(a)) a[k] += b[k] ?? 0
  return a
}

/** Whether two totals describe the same billed buckets (calls/推理 excluded). */
export const bucketsEqual = (a, b) =>
  a.input === b.input && a.cached === b.cached && a.cacheWrite === b.cacheWrite && a.output === b.output

/** Epoch-ms values outside this range are not real event times (Date limit). */
export const MAX_EPOCH_MS = 8.64e15

/** Whether an epoch-ms value can be rendered as a real calendar time. */
export const usableTime = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_EPOCH_MS

/** The last usage sample embedded in an Assistant stream, per the engine's rule. */
export function lastUsageSample(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i]?.chunk
    if (chunk?.type === 'usage' && chunk.usage !== null && typeof chunk.usage === 'object') return chunk.usage
  }
  return undefined
}

/**
 * The billed sample one durable Assistant settlement reports, following the
 * engine's own `tokenUsage` projection rule: a finished message prefers
 * `data.usage`, a retried/failed attempt reports the last usage sample of its
 * recorded stream. Compaction summaries are not settlements — the engine's
 * projection ignores them too — so they stay out of the ledger.
 *
 * A zero-token sample is still returned: the engine's projection lets it replace
 * the settlement slot for its turn+step (add-replacing with zero buckets), so the
 * ledger needs to see it to stay token-identical. Callers count nothing for it.
 *
 * @param {any} event a parsed session-log event
 * @returns {{ totals: Totals, model: string, provider: string, turn?: number, step?: number, seq: number, time: number, cacheCounters: boolean, rejected?: true } | undefined}
 */
export function settlementOf(event) {
  const type = event?.type
  if (type !== 'assistant/message' && type !== 'assistant/attempt') return undefined
  const fromMessage = type === 'assistant/message' && event.data?.usage !== null && typeof event.data?.usage === 'object'
  const sample = fromMessage ? event.data.usage : lastUsageSample(event.data?.stream)
  if (sample === undefined || sample === null || typeof sample !== 'object') return undefined
  const totals = {
    input: count(sample.inputTokens),
    cached: count(sample.cacheReadTokens),
    cacheWrite: count(sample.cacheWriteTokens),
    output: count(sample.outputTokens),
    reasoning: count(sample.reasoningTokens),
    calls: 1,
  }
  const counters = [sample.inputTokens, sample.cacheReadTokens, sample.cacheWriteTokens, sample.outputTokens, sample.reasoningTokens]
  // A missing sample must not replace a billed slot. Explicit zeros can.
  if (counters.every((v) => v === undefined || v === null)) return undefined
  const rejected = counters.some(badCounter)
  const source = event.data?.message?.source
  const turn = event.data?.turn
  const step = event.data?.step
  return {
    totals,
    model: typeof source?.model === 'string' ? source.model : '',
    provider: typeof source?.provider === 'string' ? source.provider : '',
    turn: Number.isInteger(turn) && turn >= 0 ? turn : undefined,
    step: Number.isInteger(step) && step >= 0 ? step : undefined,
    seq: Number.isInteger(event.seq) ? event.seq : -1,
    time: usableTime(event.time) ? event.time : 0,
    cacheCounters: Number.isFinite(sample.cacheReadTokens),
    ...(rejected ? { rejected: true } : {}),
  }
}

/** All billed tokens: uncached input + cache reads + cache writes + output. */
export const totalTokens = (t) => t.input + t.cached + t.cacheWrite + t.output

/** Share of prompt tokens served from the cache, 0–1; null without prompt tokens. */
export function cacheHitRate(t) {
  const prompt = t.input + t.cached + t.cacheWrite
  return prompt === 0 ? null : t.cached / prompt
}

/**
 * Three significant digits, one set of units everywhere: 980 · 8.82k · 186k ·
 * 1.25M · 175M · 3.59B. k/M/B/T follow how token counts are usually written
 * (B = billion = 十亿; an SI "G" means the same thing but reads as giga). Keeping
 * the digit count consistent makes numbers in one panel comparable at a glance.
 */
export function compact(n) {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n < 1000) return String(Math.round(n))
  /** @type {Array<[number, string]>} */
  const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']]
  for (const [base, suffix] of units) {
    if (n < base) continue
    const v = n / base
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2
    const rounded = Number(v.toFixed(digits))
    // 999.6k must become 1M, not "1000k".
    if (rounded >= 1000 && base !== 1e12) return compact(rounded * base)
    return `${rounded}${suffix}`
  }
  return String(Math.round(n))
}

/**
 * 0.634 → "63%"; null → "—". Rounds to whole percent, except that a value which
 * would round to 100% (or 0%) while not actually being there keeps one decimal —
 * a 99.7% cache hit rate must not read as "100%".
 */
export function percent(r) {
  if (r === null || !Number.isFinite(r)) return '—'
  const whole = Math.round(r * 100)
  if (whole >= 100 && r < 0.9995) return `${(r * 100).toFixed(1)}%`
  if (whole >= 100 && r < 1) return '>99.9%'
  if (whole <= 0 && r > 0) return r < 0.001 ? '<0.1%' : `${(r * 100).toFixed(1)}%`
  return `${whole}%`
}

/** Local calendar day of an epoch-ms time: "2026-10-25". */
export function dayKey(ms) {
  // Never emit "NaN-NaN-NaN": a malformed timestamp falls back to the epoch.
  const safe = Number.isFinite(ms) && Math.abs(ms) <= MAX_EPOCH_MS ? ms : 0
  const d = new Date(safe)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** The `n` local days ending with `today` (oldest first). */
export function lastDays(today, n) {
  const [y, m, d] = today.split('-').map(Number)
  const out = []
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(new Date(y, m - 1, d - i, 12).getTime()))
  return out
}

/** Sum of the day buckets in `days` (a Map or a plain object) restricted to `dates`. */
export function sumDays(days, dates) {
  const out = emptyTotals()
  for (const date of dates) {
    const t = days instanceof Map ? days.get(date) : days[date]
    if (t !== undefined) addTotals(out, t)
  }
  return out
}
