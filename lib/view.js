import { EXTERNAL_SOURCE_IDS, SOURCE_IDS, compact, isExternalSource, isSourceId, lastDays, percent, totalTokens } from './tally.js'
import { stripIcon, stripSuffix } from './peak.js'

const WORDS = {
  zh: {
    title: 'Token 用量',
    all: '累计',
    session: '本对话',
    sessionDsh: '本对话（DSH）',
    today: '今日',
    week: '近 7 天',
    month: '近 30 天',
    total: '总量',
    hit: '命中率',
    reportedHit: '已报命中率',
    reportedCalls: '已报 / 总调用',
    calls: '调用（次）',
    tokens: 'tokens',
    times: '次',
    callOne: '次',
    daily: '日均',
    days: '覆盖天数（天）',
    models: '今日模型',
    modelCol: '模型',
    sourceCol: '来源',
    tokensCol: 'tokens',
    clientFilter: '客户端',
    clientAll: '全部',
    clientDsh: 'DSH',
    clientCodex: 'Codex',
    clientClaude: 'Claude',
    clientAntigravity: '反重力',
    clientShare: '客户端占比',
    clientShareCaption: '各客户端累计 tokens',
    clientCol: '客户端',
    statusCol: '状态',
    shareCol: '占比',
    statusOk: '正常',
    statusPartial: '部分异常',
    statusEmpty: '没有数据',
    statusZero: '确实为零',
    statusError: '读取失败',
    statusNoSqlite: '缺 SQLite',
    statusNotDetected: '未检测到',
    statusDisabled: '未启用',
    statusDisabledDetected: '已检测到',
    multiClientTitle: '多客户端统计',
    multiClientManage: '客户端管理',
    multiClientDisclosure: '只读本机用量与模型名，不保存正文、不联网。Codex 在 ~/.codex/sessions，反重力在 ~/.gemini/antigravity-cli/conversations，Claude Code 在 ~/.claude/projects。自定义目录优先。',
    enableExternal: '全部开启',
    dismissExternal: '暂不开启',
    disableExternal: '全部关闭',
    commonActions: '常用操作',
    toggle: (name, on) => `${on ? '关闭' : '开启'} ${name}`,
    reported: (rate, ratio) => `${rate}（已报 ${ratio}）`,
    externalEnabledToast: '已开启多客户端统计，正在扫描',
    externalDismissedToast: '已暂不开启，可随时在底部展开启用',
    externalDisabledToast: '已停用外部数据源',
    sourceToggledToast: (name, on) => `${on ? '已开启' : '已关闭'} ${name}`,
    filteredToast: (name) => `已切换：${name}`,
    srcAccount: '官方 · 账号',
    srcApiKey: '官方 · API Key',
    srcSubscription: '订阅 · ',
    srcRelay: '中转 · ',
    srcThird: '第三方 · ',
    srcUnknown: '未知来源',
    srcCodex: 'Codex',
    srcAntigravity: '反重力',
    input: '未缓存输入',
    cached: '缓存读取',
    cacheWrite: '缓存写入',
    inputTotal: '输入合计',
    output: '输出',
    reasoning: '其中推理',
    chart: '每天 tokens（含缓存）',
    copy: '复制统计',
    verify: '核对',
    unverified: '未核对',
    verifyOk: '核对：一致 ·',
    verifyIncomplete: '核对不完整',
    verifyLagging: '核对不完整 · 有会话更新，请重试',
    shorter: (n) => `${n} 个日志变短`,
    verifyPending: '核对：差',
    verifyDiff: '核对：差',
    verifyDetails: '核对：用量明细或缓存覆盖不一致',
    verifyFail: '核对失败：',
    exportImage: '生成图片',
    exportDone: '已生成用量图',
    exportNoPython: '这台主机缺 python3 或 Pillow，出不了图',
    exportFail: '出图失败：',
    imagePlaceholder: '在「常用操作」中生成图片后可截图保存',
    imageFooter: '数据来自本机会话记录 · dsh-go-token-usage',
    imageFooterMulti: '数据来自本机多客户端记录 · dsh-go-token-usage',
    copied: '已复制',
    refresh: '刷新',
    refreshed: '已刷新',
    updatedAll: (t) => `已更新 ${t}`,
    strip: (session, today) => (session === null ? `今日 ${today}` : `本对话 ${session} · 今日 ${today}`),
    turn: (tokens, hit) => `${tokens} · 命中${hit}`,
    verifyNoRoot: '核对：跳过（找不到会话日志目录）',
    historyErrors: (n) => `${n} 个日志读不了，统计可能偏少`,
    historyEmpty: (n) => `${n} 个日志为空，统计可能偏少`,
    historyOversized: (n) => `${n} 个日志过大，已跳过`,
    cacheDamaged: '缓存损坏，已重新扫描',
    cacheDenied: '缓存读写用户不一致，历史可能不全',
    cacheLocked: '缓存被其他程序占用，历史可能不全',
    cacheNewer: '缓存来自更新的版本，只读',
    exportFailGeneric: '出图失败，请重试',
    verifyFailGeneric: '核对失败，请重试',
    historyNoRoot: '找不到会话日志目录，历史不可用',
    historyNoLogs: '本机没有会话日志，只含实时调用',
    historyLost: (n) => `${n} 个日志已不存在，历史按缓存保留`,
    verifyLost: (n) => `${n} 个日志已丢失`,
    historyUnavailableDirs: (n) => `${n} 个目录读不了，新日志可能没计入`,
    historyCacheDropped: (n) => `${n} 条缓存记录损坏，历史可能不全`,
    verifySkippedDirs: (n) => `${n} 处读不了`,
    extNotDetected: (name) => `未检测到 ${name} 数据目录`,
    extNoData: (name) => `${name} 没有用量数据`,
    extZero: (name) => `${name} 用量确实为零`,
    extReadFailed: (name) => `${name} 读取失败，请检查目录权限或文件`,
    extNoSqlite: (name) => `${name} 读取失败：当前 Node 缺少内置 SQLite`,
    extErrors: (name, n) => `${name} 有 ${n} 个文件读不了`,
    extLost: (name, n) => `${name} 缓存保留 ${n} 份已删日志用量`,
  },
  en: {
    title: 'Token usage',
    all: 'All time',
    session: 'This chat',
    sessionDsh: 'This chat (DSH)',
    today: 'Today',
    week: 'Last 7 days',
    month: 'Last 30 days',
    total: 'Total',
    hit: 'Hit rate',
    reportedHit: 'Reported hit rate',
    reportedCalls: 'Reported / calls',
    calls: 'Calls',
    tokens: 'tokens',
    times: 'calls',
    callOne: 'call',
    daily: 'Daily avg',
    days: 'Days covered',
    models: 'Models today',
    modelCol: 'Model',
    sourceCol: 'Source',
    tokensCol: 'tokens',
    clientFilter: 'Client',
    clientAll: 'All',
    clientDsh: 'DSH',
    clientCodex: 'Codex',
    clientClaude: 'Claude',
    clientAntigravity: 'Antigravity',
    clientShare: 'Client share',
    clientShareCaption: 'All-time tokens by client',
    clientCol: 'Client',
    statusCol: 'Status',
    shareCol: 'Share',
    statusOk: 'OK',
    statusPartial: 'Partial',
    statusEmpty: 'No data',
    statusZero: 'Zero',
    statusError: 'Read failed',
    statusNoSqlite: 'No SQLite',
    statusNotDetected: 'Not detected',
    statusDisabled: 'Off',
    statusDisabledDetected: 'Detected',
    multiClientTitle: 'Multi-client usage',
    multiClientManage: 'Manage clients',
    multiClientDisclosure: 'Local usage and model names only. No stored chat text or network. Codex reads ~/.codex/sessions, Antigravity ~/.gemini/antigravity-cli/conversations, Claude Code ~/.claude/projects. Custom paths take priority.',
    enableExternal: 'Enable all',
    dismissExternal: 'Not now',
    disableExternal: 'Disable all',
    commonActions: 'Quick actions',
    toggle: (name, on) => `${on ? 'Disable' : 'Enable'} ${name}`,
    reported: (rate, ratio) => `${rate} (${ratio} reported)`,
    externalEnabledToast: 'Multi-client enabled, scanning',
    externalDismissedToast: 'Dismissed; enable anytime below',
    externalDisabledToast: 'External sources disabled',
    sourceToggledToast: (name, on) => `${on ? 'Enabled' : 'Disabled'} ${name}`,
    filteredToast: (name) => `Filter: ${name}`,
    srcAccount: 'official · account',
    srcApiKey: 'official · API key',
    srcSubscription: 'subscription · ',
    srcRelay: 'relay · ',
    srcThird: 'third-party · ',
    srcUnknown: 'unknown source',
    srcCodex: 'Codex',
    srcAntigravity: 'Antigravity',
    input: 'Uncached input',
    cached: 'Cache reads',
    cacheWrite: 'Cache writes',
    inputTotal: 'Input total',
    output: 'Output',
    reasoning: 'Reasoning',
    chart: 'Tokens per day (cache included)',
    copy: 'Copy summary',
    verify: 'Verify',
    unverified: 'Not verified',
    verifyOk: 'Verified ·',
    verifyIncomplete: 'Verify incomplete',
    verifyLagging: 'Verify incomplete · log changed, retry',
    shorter: (n) => `${n} shorter log(s)`,
    verifyPending: 'Diff',
    verifyDiff: 'Diff',
    verifyDetails: 'Verify: token or cache coverage mismatch',
    verifyFail: 'Verify failed: ',
    exportImage: 'Generate image',
    exportDone: 'Usage image ready',
    exportNoPython: 'Host cannot draw: needs python3 + Pillow',
    exportFail: 'Export failed: ',
    imagePlaceholder: 'Choose Generate image in Quick actions, then take a screenshot',
    imageFooter: 'Counted from session logs · dsh-go-token-usage',
    imageFooterMulti: 'Counted from local client logs · dsh-go-token-usage',
    copied: 'Copied',
    refresh: 'Refresh',
    refreshed: 'Refreshed',
    updatedAll: (t) => `Updated ${t}`,
    strip: (session, today) => (session === null ? `Today ${today}` : `Chat ${session} · today ${today}`),
    turn: (tokens, hit) => `${tokens} · ${hit}`,
    verifyNoRoot: 'Verify skipped: no session log folder',
    historyErrors: (n) => `${n} log(s) unreadable — totals may be low`,
    historyEmpty: (n) => `${n} log(s) empty — totals may be low`,
    historyOversized: (n) => `${n} log(s) too large — skipped`,
    cacheDamaged: 'Cache was damaged — rescanned',
    cacheDenied: 'Cache owner mismatch — history may be incomplete',
    cacheLocked: 'Cache locked by another program — history may be incomplete',
    cacheNewer: 'Cache comes from a newer version — read only',
    exportFailGeneric: 'Could not draw the card, please retry',
    verifyFailGeneric: 'Verify failed, please retry',
    historyNoRoot: 'No session log folder — history unavailable',
    historyNoLogs: 'No session logs here — live calls only',
    historyLost: (n) => `${n} log(s) gone — history kept from cache`,
    verifyLost: (n) => `${n} log(s) gone`,
    historyUnavailableDirs: (n) => `${n} dir(s) unreadable — new logs may be missing`,
    historyCacheDropped: (n) => `${n} cache record(s) corrupt — history may be incomplete`,
    verifySkippedDirs: (n) => `${n} dir(s) unreadable`,
    extNotDetected: (name) => `${name} data folder not detected`,
    extNoData: (name) => `No ${name} usage data yet`,
    extZero: (name) => `${name} usage is zero`,
    extReadFailed: (name) => `${name} read failed — check folder or files`,
    extNoSqlite: (name) => `${name} read failed: Node lacks built-in SQLite`,
    extErrors: (name, n) => `${name}: ${n} file(s) unreadable`,
    extLost: (name, n) => `${name}: ${n} file(s) gone — kept from cache`,
  },
}

/** Display label for a client/filter key. */
export function clientLabel(id, locale) {
  const w = words(locale)
  if (id === 'dsh') return w.clientDsh
  if (id === 'claude') return w.clientClaude
  if (id === 'codex') return w.clientCodex
  if (id === 'antigravity') return w.clientAntigravity
  return w.clientAll
}

/** Concise status text for one client state, separating no-data, read-failed, and zero. */
export function clientStatusLabel(state, locale) {
  const w = words(locale)
  if (!state) return w.statusEmpty
  if (state.status === 'disabled') return state.installed ? w.statusDisabledDetected : w.statusDisabled
  if (state.status === 'not-detected') return w.statusNotDetected
  if (state.status === 'error') return state.errorCode === 'NO_SQLITE' ? w.statusNoSqlite : w.statusError
  if (state.status === 'empty') return w.statusEmpty
  if (state.status === 'zero') return w.statusZero
  if ((state.scanErrors ?? 0) > 0 || (state.unavailableDirs ?? 0) > 0) return w.statusPartial
  return w.statusOk
}

function formatCoverageRatio(withCounters, calls) {
  const shortReported = displayCompact(withCounters)
  const shortTotal = displayCompact(calls)
  return shortReported !== shortTotal ? `${shortReported}/${shortTotal}` : `${withCounters}/${calls}`
}

// Use the same population for both sides of the fraction. Keep the
// reported call count visible whenever the rate covers only a subset.
function reportedRate(totals, coverage) {
  if (!totals || !coverage) return '—'
  const { calls, withCounters, prompt, excludedReads = 0 } = coverage
  const reads = totals.cached - excludedReads
  if (!(withCounters > 0 && withCounters <= calls && prompt > 0 && reads >= 0 && reads <= prompt)) return '—'
  const pct = Number((100 * reads / prompt).toFixed(2))
  return pct === 100 && reads < prompt ? '>99.99%'
    : pct === 0 && reads > 0 ? '<0.01%' : `${pct}%`
}

function reportedCompactRate(totals, coverage) {
  if (!totals || !coverage) return '—'
  const { calls, withCounters, prompt, excludedReads = 0 } = coverage
  const reads = totals.cached - excludedReads
  if (!(withCounters > 0 && withCounters <= calls && prompt > 0 && reads >= 0 && reads <= prompt)) return '—'
  return percent(reads / prompt)
}

export function hitRateText(totals, coverage, locale = 'zh-CN') {
  const rate = reportedRate(totals, coverage)
  if (rate === '—' || coverage.withCounters === coverage.calls) return rate
  return words(locale).reported(rate, formatCoverageRatio(coverage.withCounters, coverage.calls))
}

/** zh unless the app's locale says otherwise. */
export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh
}

// Untrusted labels may contain bidi controls or invisible separators.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u2028\u2029\ufeff]+/g
const MODEL_LABEL_MAX = 48
const SOURCE_LABEL_MAX = 32

export function sanitizeLabel(value, max) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  const cleaned = text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim()
  if (!Number.isFinite(max) || max <= 0) return cleaned
  const chars = [...cleaned]
  return chars.length <= max ? cleaned : `${chars.slice(0, max - 1).join('').trimEnd()}…`
}

const fitText = (text, limit) => {
  const chars = [...String(text)]
  return chars.length <= limit ? String(text) : `${chars.slice(0, limit - 1).join('')}…`
}

/** @type {Array<[number, string]>} */
const BIG_UNITS = [[1e18, 'E'], [1e15, 'P'], [1e12, 'T']]

export function displayCompact(n) {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n < 1e12) return compact(n)
  if (n >= 1e21) return '999E'
  let index = BIG_UNITS.findIndex(([base]) => n >= base)
  if (index < 0) return compact(n)
  const scale = (i) => {
    const v = n / BIG_UNITS[i][0]
    const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2
    return Number(v.toFixed(digits))
  }
  let value = scale(index)
  if (value >= 1000 && index > 0) {
    index -= 1
    value = scale(index)
  }
  if (value >= 1000) return '999E'
  return `${value}${BIG_UNITS[index][1]}`
}

/** provider 名 → 来源标签：保留客户端和供应商。 */
export function sourceLabel(provider, locale) {
  const w = words(locale)
  const p = typeof provider === 'string' ? provider.trim() : ''
  const lower = p.toLowerCase()
  if (lower === '') return w.srcUnknown
  if (lower === 'claude') return w.clientClaude
  if (lower === 'codex') return w.srcCodex
  if (lower.startsWith('codex:')) {
    const sub = p.slice('codex:'.length).trim()
    return sub === '' ? w.srcCodex : `${w.srcCodex} · ${sub}`
  }
  if (lower === 'antigravity') return w.srcAntigravity
  if (lower.startsWith('antigravity:')) {
    const sub = p.slice('antigravity:'.length).trim()
    return sub === '' ? w.srcAntigravity : `${w.srcAntigravity} · ${sub}`
  }
  if (lower === 'deepseek-account' || (lower.includes('deepseek') && lower.includes('account'))) return w.srcAccount
  if (lower.includes('api-key') || lower.includes('apikey')) return w.srcApiKey
  if (lower === 'custom-command-code' || lower.includes('command-code')) return w.srcSubscription + 'command-code'
  if (lower.startsWith('custom-')) {
    const name = lower.slice('custom-'.length)
    return name === '' ? w.srcUnknown : w.srcRelay + name
  }
  if (lower.includes('official')) return w.srcAccount
  return w.srcThird + p
}

const COLORS = { all: 'blue', session: 'green', today: 'orange', week: 'teal', month: 'violet', share: 'indigo' }
const TITLE_SIZE = 'body'
const NOTE_SIZE = 'caption'
const GRAY = 'gray'

const breakdown = (t) => {
  if (t === undefined) {
    return { total: '—', input: '—', cached: '—', cacheWrite: '—', inputTotal: '—', output: '—', reasoning: '—', calls: '—', hit: '—' }
  }
  const inputTotal = t.input + t.cached + t.cacheWrite
  return {
    total: displayCompact(totalTokens(t)),
    input: displayCompact(t.input),
    cached: displayCompact(t.cached),
    cacheWrite: displayCompact(t.cacheWrite),
    inputTotal: displayCompact(inputTotal),
    output: displayCompact(t.output),
    reasoning: t.reasoning > 0 ? displayCompact(t.reasoning) : '—',
    calls: displayCompact(t.calls),
  }
}

function headline(w, key, title) {
  return {
    type: 'text',
    text: `${title} · ${w.total} · ${w.tokens}`,
    style: { size: TITLE_SIZE, weight: 'bold' },
    spans: [
      { text: title, weight: 'bold', color: COLORS[key] },
      { text: '  ' },
      { text: { $: `data.${key}.total` }, weight: 'bold', color: COLORS[key] },
      { text: ' ' + w.tokens, color: GRAY },
    ],
  }
}

const row = (label, value) => ({ label, value: { $: value } })
const kv = (items) => ({ type: 'keyValue', items })
const card = (key, children) => ({
  type: 'stack',
  style: { card: 'tinted', background: COLORS[key], padding: 'M', gap: 'S' },
  children,
})

/** Normalize requested source filter against the ledger's available sources. */
export function filterContext(ledger, requested = 'all') {
  if (!ledger?.hasEnabledExternalSources?.()) return { effective: 'all', multiActive: false }
  const available = ledger.availableSources?.() ?? ['dsh']
  if (available.length <= 1) return { effective: 'dsh', multiActive: false }
  return { effective: available.includes(requested) ? requested : 'all', multiActive: true }
}

export function resolveFilterSource(ledger, requested = 'all') {
  return filterContext(ledger, requested).effective
}

/**
 * @param {any} scope
 * @param {any} caps
 * @param {{
 *   sources?: string[],
 *   selectedSource?: string,
 *   externalEnabled?: boolean,
 *   externalPromptOpen?: boolean,
 *   clients?: Record<string, { enabled: boolean, detected: boolean }>,
 * }} [state]
 */
export function usageView(scope, caps, state = {}) {
  const w = words(caps?.locale)
  const inChat = typeof scope?.sessionId === 'string' && scope.sessionId !== ''
  const sources = Array.isArray(state?.sources) ? state.sources : []
  const externalEnabled = state?.externalEnabled === true
  const multiActive = externalEnabled && sources.length > 1
  const selectedSource = multiActive
    ? (sources.includes(state?.selectedSource) ? state.selectedSource : 'all')
    : 'all'

  const common = (key) => [
    row({ $: `data.${key}.hitLabel` }, `data.${key}.hit`),
    row({ $: `data.${key}.callsLabel` }, `data.${key}.calls`),
    row(w.inputTotal, `data.${key}.inputTotal`),
    row(w.output, `data.${key}.output`),
  ]

  const cards = [card('all', [headline(w, 'all', w.all), kv(common('all'))])]
  if (inChat) {
    const sessionTitle = multiActive && selectedSource !== 'all' && selectedSource !== 'dsh'
      ? w.sessionDsh
      : w.session
    cards.push(card('session', [headline(w, 'session', sessionTitle), kv(common('session'))]))
  }
  if (multiActive && selectedSource === 'all') {
    cards.push(
      card('share', [
        { type: 'text', text: w.clientShare, style: { size: TITLE_SIZE, weight: 'bold', color: COLORS.share } },
        {
          type: 'chart',
          kind: 'hbar',
          categories: { $: 'data.clientShare.labels' },
          series: [{ name: w.tokens, values: { $: 'data.clientShare.values' } }],
          caption: w.clientShareCaption,
        },
        {
          type: 'table',
          columns: [
            w.clientCol,
            w.statusCol,
            { label: w.shareCol, align: 'end' },
            { label: w.tokensCol, align: 'end' },
          ],
          rows: { $: 'data.clientShare.rows' },
        },
      ]),
    )
  }
  cards.push(
    card('today', [
      headline(w, 'today', w.today),
      kv(common('today')),
      { type: 'text', text: w.models, style: { size: NOTE_SIZE, weight: 'bold', color: COLORS.today } },
      {
        type: 'table',
        columns: [w.modelCol, w.sourceCol, { label: w.tokensCol, align: 'end' }],
        rows: { $: 'data.modelRows' },
      },
    ]),
  )
  cards.push(
    card('week', [
      headline(w, 'week', w.week),
      kv([...common('week'), row(w.daily, 'data.week.daily'), row(w.days, 'data.week.days')]),
      {
        type: 'chart',
        kind: 'bar',
        categories: { $: 'data.chart.labels' },
        series: [{ name: w.tokens, values: { $: 'data.chart.values' } }],
        caption: w.chart,
      },
    ]),
  )
  cards.push(
    card('month', [
      headline(w, 'month', w.month),
      kv([
        ...common('month'),
        row(w.daily, 'data.month.daily'),
        row(w.days, 'data.month.days'),
        row(w.input, 'data.month.input'),
        row(w.cached, 'data.month.cached'),
        row(w.cacheWrite, 'data.month.cacheWrite'),
        row(w.reasoning, 'data.month.reasoning'),
      ]),
    ]),
  )

  const clients = EXTERNAL_SOURCE_IDS.filter((id) =>
    state.clients?.[id]?.detected || sources.includes(id))
  const detected = clients.filter((id) => state.clients?.[id]?.detected && !state.clients[id].enabled)
  const manageLabel = externalEnabled ? w.multiClientManage : w.multiClientTitle
  const externalSection = {
    type: 'collapsible',
    label: detected.length === 1
      ? `${manageLabel} · ${w.statusDisabledDetected} ${clientLabel(detected[0], caps?.locale)}`
      : detected.length > 1
        ? `${manageLabel} · ${w.statusDisabledDetected} ${detected.map((id) => clientLabel(id, caps?.locale)).join(' / ')}`
        : manageLabel,
    expanded: state.externalPromptOpen === true,
    children: [
      { type: 'callout', text: w.multiClientDisclosure, tone: 'info' },
      ...(clients.length ? [{
        type: 'list',
        items: clients.map((id) => ({
          title: w.toggle(clientLabel(id, caps?.locale), state.clients?.[id]?.enabled),
          trailing: { $: `data.externalStatus.${id}` },
          action: `toggle-${id}`,
        })),
      }] : []),
      {
        type: 'actions',
        items: externalEnabled
          ? [{ label: w.disableExternal, action: 'disable-external' }]
          : [
              { label: w.enableExternal, action: 'enable-external' },
              { label: w.dismissExternal, action: 'dismiss-external' },
            ],
      },
    ],
  }

  const children = []
  if (multiActive) {
    children.push({
      type: 'select',
      label: w.clientFilter,
      bind: 'data.selectedSource',
      options: sources.map((id) => ({ label: clientLabel(id, caps?.locale), value: id })),
      onChange: 'filter',
    })
  }
  children.push(
    ...cards,
    { type: 'image', src: { $: 'data.imageSrc' }, alt: w.title, aspect: { $: 'data.imageAspect' } },
    { type: 'text', text: { $: 'data.imageCaption' }, tone: 'muted', style: { size: NOTE_SIZE } },
    {
      type: 'collapsible',
      label: w.commonActions,
      expanded: false,
      children: [
        { type: 'actions', items: [
          { label: w.copy, action: 'copy' },
          { label: w.exportImage, action: 'export' },
        ] },
        { type: 'actions', items: [
          { label: w.verify, action: 'verify' },
          { label: w.refresh, action: 'refresh' },
        ] },
        { type: 'text', text: { $: 'data.lastVerify' }, tone: 'muted', style: { size: NOTE_SIZE } },
      ],
    },
    { type: 'text', text: { $: 'data.updated' }, tone: 'muted', style: { size: NOTE_SIZE } },
    externalSection,
  )

  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    style: { gap: 'M' },
    children,
  }
}

const PLACEHOLDER_SRC = 'asset:placeholder.png'
const PLACEHOLDER_ASPECT = 810 / 240

export function imagePanelData(image, locale) {
  const w = words(locale)
  if (image === null || image === undefined) {
    return { imageSrc: PLACEHOLDER_SRC, imageAspect: PLACEHOLDER_ASPECT, imageCaption: w.imagePlaceholder }
  }
  const hit = image.todayCoverage !== undefined
    ? hitRateText(image.todayTotals, image.todayCoverage, locale)
    : image.hit
  const caption = typeof image.tokens === 'string' && typeof hit === 'string'
    ? `${w.today} ${image.tokens} tokens · ${w.hit} ${hit}`
    : image.caption
  return { imageSrc: image.src, imageAspect: image.aspect, imageCaption: caption }
}

/**
 * Honest caption about data boundaries for `source` (defaults to `'all'`),
 * clearly distinguishing missing data, read failure, lost cached files, and healthy zero.
 */
export function historyNote(ledger, locale, source = 'all') {
  const w = words(locale)
  const effective = resolveFilterSource(ledger, source)
  const isSingleDsh = effective === 'dsh' || !ledger.hasEnabledExternalSources?.()

  if (isSingleDsh) {
    const state = ledger.sourceState('dsh')
    if (!state.scanned) return ''
    if (state.rootMissing) return w.historyNoRoot
    if (state.lostFiles > 0) return w.historyLost(state.lostFiles)
    if (state.unavailableDirs > 0) return w.historyUnavailableDirs(state.unavailableDirs)
    if (state.cacheDropped > 0) return w.historyCacheDropped(state.cacheDropped)
    if (state.scanErrors > 0) return w.historyErrors(state.scanErrors)
    if (state.cacheDenied) return w.cacheDenied
    if (state.cacheLocked) return w.cacheLocked
    if (state.cacheNewer) return w.cacheNewer
    if (state.cacheDamaged) return w.cacheDamaged
    if (state.oversizedLogs > 0) return w.historyOversized(state.oversizedLogs)
    if (state.emptyLogs > 0) return w.historyEmpty(state.emptyLogs)
    if (state.logFiles === 0) return w.historyNoLogs
    return ''
  }

  const states = ledger.clientStates()
  if (isExternalSource(effective)) {
    const st = states[effective]
    const srcState = typeof ledger.sourceState === 'function' ? ledger.sourceState(effective) : null
    const name = clientLabel(effective, locale)
    if (!st?.scanned) return ''
    if (st.errorCode === 'NO_SQLITE') return w.extNoSqlite(name)
    if (st.status === 'not-detected') return w.extNotDetected(name)
    if (st.status === 'error') return w.extReadFailed(name)
    if (st.lostFiles > 0) return w.extLost(name, st.lostFiles)
    if (st.scanErrors > 0) return w.extErrors(name, st.scanErrors)
    if (st.unavailableDirs > 0) return w.historyUnavailableDirs(st.unavailableDirs)
    if (srcState?.cacheDenied) return w.cacheDenied
    if (srcState?.cacheLocked) return w.cacheLocked
    if (srcState?.cacheNewer) return w.cacheNewer
    if (srcState?.cacheDamaged) return w.cacheDamaged
    if ((srcState?.cacheDropped ?? 0) > 0) return w.historyCacheDropped(srcState.cacheDropped)
    if (st.oversizedLogs > 0) return w.historyOversized(st.oversizedLogs)
    if (st.emptyLogs > 0) return w.historyEmpty(st.emptyLogs)
    if (st.status === 'empty') return w.extNoData(name)
    if (st.status === 'zero') return w.extZero(name)
    return ''
  }

  // Multi-source 'all': surface any source-level failure or data boundary concisely.
  const combined = ledger.sourceState('all')
  if (!combined.scanned) return ''
  const notes = []
  for (const id of SOURCE_IDS) {
    const st = states[id]
    if (!st || !st.enabled || st.status === 'not-detected') continue
    const name = clientLabel(id, locale)
    if (st.errorCode === 'NO_SQLITE') notes.push(w.extNoSqlite(name))
    else if (st.status === 'error') notes.push(w.extReadFailed(name))
    else if (st.scanErrors > 0) notes.push(w.extErrors(name, st.scanErrors))
    else if (st.lostFiles > 0) notes.push(w.extLost(name, st.lostFiles))
  }
  if (notes.length > 0) return notes.join(' · ')
  if (combined.cacheDenied) return w.cacheDenied
  if (combined.cacheLocked) return w.cacheLocked
  if (combined.cacheNewer) return w.cacheNewer
  if (combined.cacheDamaged) return w.cacheDamaged
  if (combined.unavailableDirs > 0) return w.historyUnavailableDirs(combined.unavailableDirs)
  if (combined.cacheDropped > 0) return w.historyCacheDropped(combined.cacheDropped)
  if (combined.oversizedLogs > 0) return w.historyOversized(combined.oversizedLogs)
  if (combined.emptyLogs > 0) return w.historyEmpty(combined.emptyLogs)
  if (combined.rootMissing) return w.historyNoRoot
  if (combined.logFiles === 0) return w.historyNoLogs
  return ''
}

export function localizedVerify(note, locale) {
  return typeof note === 'string' ? note : note?.[words(locale) === WORDS.en ? 'en' : 'zh']
}

export function verifyLine(ledger, recount, locale, source) {
  return localizedVerify(verifyMessages(ledger, recount, source), locale)
}

// Compare once. Keep the two short labels, never the session maps from the recount.
export function verifyMessages(ledger, recount, source = recount?.source ?? 'all') {
  const effective = resolveFilterSource(ledger, source)
  const state = ledger.sourceState(effective)
  const comparison = state.rootMissing ? undefined : ledger.compareRecount(recount, effective)
  return {
    zh: formatVerify(WORDS.zh, state, comparison),
    en: formatVerify(WORDS.en, state, comparison),
  }
}

function formatVerify(w, state, comparison) {
  if (state.rootMissing) return w.verifyNoRoot
  if (state.scanErrors > 0 || comparison.skippedDirs > 0) {
    const count = Math.max(state.scanErrors || 0, comparison.skippedDirs)
    const detail = `${w.verifyIncomplete} · ${w.verifySkippedDirs(count)}`
    return [...detail].length <= 40 ? detail : w.verifyIncomplete
  }
  if (comparison.lagging > 0) return w.verifyLagging
  if (comparison.detailMismatches > 0 && comparison.unexplainedTokens === 0 && comparison.unexplainedCalls === 0) {
    return w.verifyDetails
  }
  const shown = comparison.shownTotals
  const core = comparison.unexplainedTokens === 0 && comparison.unexplainedCalls === 0
    ? `${w.verifyOk} ${displayCompact(totalTokens(shown))}`
    : comparison.unexplainedTokens === 0
      ? `${w.verifyDiff} ${displayCompact(comparison.unexplainedCalls)} ${comparison.unexplainedCalls === 1 ? w.callOne : w.times}`
      : `${w.verifyDiff} ${displayCompact(comparison.unexplainedTokens)} tokens`
  const calls = comparison.unexplainedTokens === 0 && comparison.unexplainedCalls === 0
    ? `${displayCompact(shown.calls)} ${shown.calls === 1 ? w.callOne : w.times}`
    : ''
  const lost = comparison.lostFiles > 0 ? w.verifyLost(comparison.lostFiles) : ''
  const shorter = comparison.shorterFiles > 0 ? w.shorter(comparison.shorterFiles) : ''
  const fit = (parts) => {
    const line = parts.filter((part) => part !== '').join(' · ')
    return [...line].length <= 40 ? line : undefined
  }
  return fit([core, calls, shorter, lost])
    ?? fit([core, shorter, lost])
    ?? fit([core, shorter])
    ?? fit([core, lost])
    ?? fit([core])
    ?? core
}

/** The data model the panel binds to, filtered by `filterSource`. */
export function usageData(ledger, scope, locale, filterSource = 'all') {
  const w = words(locale)
  const effective = resolveFilterSource(ledger, filterSource)
  const isExternalSingle = isExternalSource(effective)
  const states = typeof ledger.clientStates === 'function' ? ledger.clientStates() : null
  const activeState = isExternalSingle ? (states?.[effective] ?? null) : null
  // For an external source with no data / read failure / not detected, render dashes
  // instead of misleading zeros so users distinguish error/empty from true zero.
  const blankExternal = activeState !== null
    && (activeState.status === 'error' || activeState.status === 'empty' || activeState.status === 'not-detected' || activeState.status === 'disabled')

  const today = ledger.today()
  const allTotals = blankExternal ? undefined : ledger.allTime(effective)
  const todayTotals = blankExternal ? undefined : ledger.window(1, effective)
  const weekTotals = blankExternal ? undefined : ledger.window(7, effective)
  const monthTotals = blankExternal ? undefined : ledger.window(30, effective)
  // "This chat" always keeps original DSH semantics.
  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : null
  const session = sessionId === null ? undefined : ledger.session(sessionId)
  const dates = lastDays(today, 7)
  const meta = ledger.meta(effective)
  const bd = (totals, coverage) => {
    const value = breakdown(totals)
    const hit = reportedRate(totals, coverage)
    const partial = hit !== '—' && coverage.withCounters < coverage.calls
    return {
      ...value,
      hit,
      hitLabel: partial ? w.reportedHit : w.hit,
      callsLabel: partial ? w.reportedCalls : w.calls,
      calls: partial ? formatCoverageRatio(coverage.withCounters, coverage.calls) : value.calls,
    }
  }
  const sessionCoverage = sessionId !== null ? ledger.sessionCacheCoverage(sessionId) : undefined
  const allCoverage = blankExternal ? undefined : ledger.allCacheCoverage(effective)
  const todayCoverage = blankExternal ? undefined : ledger.windowCacheCoverage(1, effective)
  const weekCoverage = blankExternal ? undefined : ledger.windowCacheCoverage(7, effective)
  const monthCoverage = blankExternal ? undefined : ledger.windowCacheCoverage(30, effective)

  const modelRows = blankExternal
    ? []
    : ledger.todayModels(6, effective).map(([provider, model, tokens]) => [
        sanitizeLabel(model, MODEL_LABEL_MAX),
        sanitizeLabel(sourceLabel(provider, locale).replace(' · ', ' '), SOURCE_LABEL_MAX),
        displayCompact(tokens),
      ])

  const weekCovered = blankExternal ? 0 : ledger.coveredDays(7, effective)
  const monthCovered = blankExternal ? 0 : ledger.coveredDays(30, effective)
  const average = (totals, covered) =>
    (totals === undefined || totals.calls === 0
      ? '—'
      : displayCompact(Math.round(totalTokens(totals) / Math.max(1, covered))))
  const note = historyNote(ledger, locale, effective)
  const clock = formatClock(meta.newest)
  const updated = clock === '' ? note : note === '' ? w.updatedAll(clock) : `${w.updatedAll(clock)} · ${note}`

  // Client share breakdown for multi-client 'all' view.
  const shares = typeof ledger.clientShares === 'function' ? ledger.clientShares(null) : []
  const clientShare = {
    labels: shares.map((item) => clientLabel(item.id, locale)),
    values: shares.map((item) => item.tokens),
    rows: shares.map((item) => {
      const st = states?.[item.id]
      const unavailable = item.status === 'error' || item.status === 'not-detected' || item.status === 'disabled'
      const noData = item.status === 'empty'
      const shareStr = unavailable || noData ? '—' : percent(item.share)
      const tokStr = unavailable || noData ? '—' : displayCompact(item.tokens)
      return [
        clientLabel(item.id, locale),
        clientStatusLabel(st ?? item, locale),
        shareStr,
        tokStr,
      ]
    }),
  }

  const externalStatus = Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) =>
    [id, states ? clientStatusLabel(states[id], locale) : w.statusDisabled]))

  const verifyForScope = (isSourceId(effective) || effective === 'all') && ledger.verifyNotes?.[effective]
    ? ledger.verifyNotes[effective]
    : (effective === 'all' || !ledger.hasEnabledExternalSources?.() ? ledger.verifyNote : '')

  return {
    selectedSource: effective,
    all: bd(allTotals, allCoverage),
    session: bd(session, sessionCoverage),
    today: bd(todayTotals, todayCoverage),
    week: { ...bd(weekTotals, weekCoverage), daily: average(weekTotals, weekCovered), days: blankExternal ? '—' : String(weekCovered) },
    month: { ...bd(monthTotals, monthCoverage), daily: average(monthTotals, monthCovered), days: blankExternal ? '—' : String(monthCovered) },
    chart: {
      labels: dates.map((d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`),
      values: blankExternal ? dates.map(() => 0) : ledger.dailyValues(7, effective),
    },
    modelRows,
    clientShare,
    externalStatus,
    lastVerify: localizedVerify(verifyForScope, locale) || w.unverified,
    historyNote: note,
    updated,
  }
}

/**
 * Status strip (≤ 24 chars), with peak/off-peak suffix.
 * "This chat" keeps DSH semantics; "Today" reflects active ledger total.
 */
export function stripData(ledger, scope, locale, now = Date.now()) {
  const w = words(locale)
  const suffix = stripSuffix(now, locale)
  const today = displayCompact(totalTokens(ledger.window(1)))
  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : null
  const session = sessionId === null ? undefined : ledger.session(sessionId)
  const full = w.strip(session === undefined ? null : displayCompact(totalTokens(session)), today)
  const tight = full.replace(/\s*·\s*/g, '·')
  const todayOnly = w.strip(null, today)
  for (const body of [full, tight, todayOnly]) {
    if ([...body, ...suffix].length <= 24) return { text: body + suffix, icon: stripIcon(now) }
  }
  return { text: fitText(todayOnly, 24 - [...suffix].length) + suffix, icon: stripIcon(now) }
}

const TURN_NOTE_MAX_TURNS = 120
const TURN_NOTE_MAX_BYTES = 12 * 1024

export function turnNoteData(ledger, scope, locale) {
  const w = words(locale)
  const turns = ledger.sessionTurnsOf(scope?.sessionId)
  const recent = [...turns].slice(-TURN_NOTE_MAX_TURNS)
  const picked = []
  let bytes = 0
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const [turn, totals] = recent[i]
    const tokens = displayCompact(totalTokens(totals))
    const coverage = ledger.turnCacheCoverage(scope?.sessionId, turn)
    const hit = hitRateText(totals, coverage, locale)
    const rate = reportedRate(totals, coverage)
    const partial = rate !== '—' && coverage?.withCounters < coverage?.calls
    const candidates = []
    if (hit === '—') {
      candidates.push(tokens)
    } else if (partial) {
      const ratio = formatCoverageRatio(coverage.withCounters, coverage.calls)
      const compactRate = reportedCompactRate(totals, coverage)
      candidates.push(
        w.turn(tokens, hit),
        `${tokens} · ${rate} (${ratio})`,
        `${tokens} · ${compactRate} ${ratio}`,
        w.turn(tokens, `≈${compactRate}`),
        `${tokens} · ≈${compactRate}`,
      )
    } else {
      candidates.push(w.turn(tokens, hit), `${tokens} · ${hit}`)
    }
    const text = candidates.find((item) => [...item].length <= 16) ?? fitText(tokens, 16)
    bytes += Buffer.byteLength(JSON.stringify({ [String(turn)]: { text, tone: 'muted' } }), 'utf8')
    if (bytes > TURN_NOTE_MAX_BYTES) break
    picked.push([String(turn), text])
  }
  const out = {}
  for (const [turn, text] of picked.reverse()) out[turn] = { text, tone: 'muted' }
  return out
}

/** Plain-text summary for the clipboard, honoring the selected client filter. */
export function summaryText(ledger, scope, locale, filterSource = 'all') {
  const w = words(locale)
  const { effective, multiActive } = filterContext(ledger, filterSource)
  const isExternalSingle = isExternalSource(effective)
  const states = typeof ledger.clientStates === 'function' ? ledger.clientStates() : null
  const activeState = isExternalSingle ? (states?.[effective] ?? null) : null
  const blankExternal = activeState !== null
    && (activeState.status === 'error' || activeState.status === 'empty' || activeState.status === 'not-detected' || activeState.status === 'disabled')
  const today = blankExternal ? undefined : ledger.window(1, effective)
  const week = blankExternal ? undefined : ledger.window(7, effective)
  const month = blankExternal ? undefined : ledger.window(30, effective)
  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : null
  const session = sessionId === null ? undefined : ledger.session(sessionId)
  const hitOf = (totals, coverage) => hitRateText(totals, coverage, locale)
  const lines = []
  if (multiActive) {
    const label = clientLabel(effective, locale)
    lines.push(blankExternal
      ? `${w.clientFilter}: ${label} (${clientStatusLabel(activeState, locale)})`
      : `${w.clientFilter}: ${label}`)
    if (effective === 'all' && typeof ledger.clientShares === 'function') {
      const parts = ledger.clientShares(null).map((item) => {
        const name = clientLabel(item.id, locale)
        if (item.status === 'error' || item.status === 'empty' || item.status === 'not-detected') {
          return `${name} ${clientStatusLabel(item, locale)}`
        }
        return `${name} ${percent(item.share)} (${displayCompact(item.tokens)})`
      })
      if (parts.length > 0) lines.push(`${w.clientShare}: ${parts.join(' · ')}`)
    }
  }
  if (session !== undefined && (effective === 'all' || effective === 'dsh')) {
    lines.push(`${w.session}: ${displayCompact(totalTokens(session))} tokens`)
  }
  if (blankExternal) {
    lines.push(`${w.today}: — · ${w.hit} —`)
    lines.push(`${w.week}: —`)
    lines.push(`${w.month}: — · ${w.hit} —`)
    return lines.join('\n')
  }
  lines.push(`${w.today}: ${displayCompact(totalTokens(today))} tokens · ${w.hit} ${hitOf(today, ledger.windowCacheCoverage(1, effective))} · ${today.calls} ${today.calls === 1 ? w.callOne : w.times}`)
  lines.push(`${w.week}: ${displayCompact(totalTokens(week))} tokens`)
  lines.push(`${w.month}: ${displayCompact(totalTokens(month))} tokens · ${w.hit} ${hitOf(month, ledger.windowCacheCoverage(30, effective))}`)
  for (const [, model, tokens] of ledger.todayModels(6, effective)) {
    lines.push(`- ${sanitizeLabel(model, MODEL_LABEL_MAX)}: ${displayCompact(tokens)}`)
  }
  return lines.join('\n')
}

function formatClock(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
