// Token tallies from DSH session records. Pure: no I/O, no clock.
//
// A model call is an `assistant/message` event whose `data.usage` is a TokenUsage
// (@deepseek-ai/dsh-llm). Counts are disjoint: `inputTokens` is uncached input,
// cache hits are `cacheReadTokens`, `reasoningTokens` is part of `outputTokens`.
//
/**
 * @typedef {object} Totals
 * @property {number} input uncached input tokens
 * @property {number} cached cache-read tokens
 * @property {number} cacheWrite cache-write tokens
 * @property {number} output output tokens (includes reasoning)
 * @property {number} reasoning reasoning tokens
 * @property {number} calls billed calls
 */

/** @returns {Totals} */
export const emptyTotals = () => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, calls: 0 })

// 2026-11-28 审查 P2-3：`1e308` 是有限数但两个相加就是 Infinity，JSON.stringify 把它写成
// null，缓存桶下次加载失败、历史就没了。账单计数只接受非负安全整数；不是整数的字段记作
// 「样本不可用」，由调用方标成日志不完整，而不是悄悄当 0 抹掉。
const count = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0)

/** Whether one raw counter cannot be billed at all (present but not a non-negative integer). */
const badCounter = (v) => v !== undefined && v !== null && !(Number.isSafeInteger(v) && v >= 0)

export const promptTokens = (t) => t.input + t.cached + t.cacheWrite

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
  // A sample whose counters cannot be billed (huge, fractional, negative or not a
  // number) is reported as rejected: the caller skips it and marks the log
  // incomplete instead of book-keeping a zero that looks like a real answer.
  const counters = [sample.inputTokens, sample.cacheReadTokens, sample.cacheWriteTokens, sample.outputTokens, sample.reasoningTokens]
  // 2026-11-30 复审 P2：五个字段一个都没带（只回 totalTokens、或字段名对不上）时，
  // 以前会算成「合法的零结算」，按引擎的替换语义顶掉同槽位上一笔已经计过的账
  // （实测 1050 token 静默蒸发，partial 还是 false）。这种事件当「没有结算」。
  // 字段齐全但都是 0 仍然按零结算处理（真·零调用的形状）。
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
    cacheCounters: Number.isFinite(sample.cacheReadTokens) || Number.isFinite(sample.cacheWriteTokens),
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
