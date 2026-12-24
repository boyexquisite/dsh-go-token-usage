// 面板视图、数据模型、状态条文案（支持多客户端筛选、占比与外部源隐私授权）。
//
// 面板沿用视图 v2 的彩色分组卡片：累计 → 本对话 → 今日 → 近 7 天 → 近 30 天。
// 外部数据源（Codex CLI / Antigravity CLI）默认可选，需明确告知读取范围并由用户开启；
// 开启后顶部出现入口筛选 [ 全部 ] [ DSH ] [ Codex ] [ 反重力 ]（未安装的自动隐藏），
// 并在「全部」视图下展示各客户端占比。
import { cacheHitRate, compact, isSourceId, lastDays, percent, totalTokens } from './tally.js'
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
    statusDisabledDetected: '未启用（已检测到）',
    multiClientTitle: '多客户端统计（Codex / 反重力）',
    multiClientManage: '多客户端管理',
    multiClientDisclosure: '可选功能：开启后仅只读扫描本机 Codex CLI（~/.codex/sessions/**/*.jsonl）和 Antigravity CLI（~/.gemini/antigravity-cli/conversations/*.db）中的 token 计数与模型名；不读凭据、不保存聊天正文、不联网。',
    multiClientActiveNote: '仅只读统计本机 Codex 与反重力日志中的 token 计数与模型名，不读凭据、不保存正文、不联网。',
    enableExternal: '开启多客户端',
    dismissExternal: '暂不开启',
    disableExternal: '停用外部统计',
    enableCodex: '开启 Codex',
    disableCodex: '关闭 Codex',
    enableAgy: '开启反重力',
    disableAgy: '关闭反重力',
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
    verifyPending: '核对：差',
    verifyDiff: '核对：差',
    verifyFail: '核对失败：',
    exportImage: '生成图片',
    exportDone: '已生成用量图',
    exportNoPython: '这台主机缺 python3 或 Pillow，出不了图',
    exportFail: '出图失败：',
    imageHint: 'App 图片暂不支持长按保存，截图即可',
    imagePlaceholder: '点「生成图片」生成用量卡',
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
    extLost: (name, n) => `${name} 有 ${n} 个记录文件已不存在，按缓存保留`,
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
    statusDisabledDetected: 'Off (detected)',
    multiClientTitle: 'Multi-client (Codex / Antigravity)',
    multiClientManage: 'Multi-client sources',
    multiClientDisclosure: 'Optional: reads only token counters and model names from local Codex CLI (~/.codex/sessions/**/*.jsonl) and Antigravity CLI (~/.gemini/antigravity-cli/conversations/*.db) in read-only mode. No credentials, no message text, no network.',
    multiClientActiveNote: 'Read-only local token counters & model names only. No credentials, no chat text, no network.',
    enableExternal: 'Enable multi-client',
    dismissExternal: 'Not now',
    disableExternal: 'Disable external',
    enableCodex: 'Enable Codex',
    disableCodex: 'Disable Codex',
    enableAgy: 'Enable Antigravity',
    disableAgy: 'Disable Antigravity',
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
    verifyPending: 'Diff',
    verifyDiff: 'Diff',
    verifyFail: 'Verify failed: ',
    exportImage: 'Generate image',
    exportDone: 'Usage image ready',
    exportNoPython: 'Host cannot draw: needs python3 + Pillow',
    exportFail: 'Export failed: ',
    imageHint: 'No long-press save yet — screenshot it',
    imagePlaceholder: 'Tap Generate image to draw the card',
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

/**
 * Hit rate for a scope: exact when every call reported cache counters, "≈" when
 * only some did, "—" only when nothing in the scope reported them.
 */
export function hitRateText(totals, coverage) {
  if (totals === undefined) return '—'
  const calls = coverage?.calls ?? 0
  const withCounters = coverage?.withCounters ?? 0
  if (calls === 0 || withCounters === 0) return '—'
  const prompt = coverage?.prompt
  const known = Number.isFinite(prompt) && prompt > 0
  const rate = known ? Math.min(1, Math.max(0, (totals.cached ?? 0) / prompt)) : cacheHitRate(totals)
  const value = percent(rate)
  if (value === '—') return '—'
  return withCounters >= calls ? value : `≈${value}`
}

/** zh unless the app's locale says otherwise. */
export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh
}

// 2026-12-24 审计 P2：除了 C0/C1/行分隔符，还要清双向控制符与零宽/隐写类字符 ——
// 模型名/来源标签来自上游 JSON，含 RLO(U+202E) 能把界面文字倒着显示、BOM/ZWSP 能造成
// 「看起来一样其实是另一个名字」。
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

/** provider 名 → 来源标签：DSH 保持原口径；外部源标 Codex / 反重力。 */
export function sourceLabel(provider, locale) {
  const w = words(locale)
  const p = typeof provider === 'string' ? provider.trim() : ''
  const lower = p.toLowerCase()
  if (lower === '') return w.srcUnknown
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
    hit: percent(cacheHitRate(t)),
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
export function resolveFilterSource(ledger, requested = 'all') {
  if (!ledger || typeof ledger.hasEnabledExternalSources !== 'function' || !ledger.hasEnabledExternalSources()) {
    return 'all'
  }
  const avail = typeof ledger.availableSources === 'function' ? ledger.availableSources() : ['dsh']
  if (avail.length <= 1) return 'dsh'
  if (requested === 'all' || avail.includes(requested)) return requested
  return 'all'
}

/**
 * 面板视图（v2）。
 * - 单源默认模式（未启用外部源或未传 state）：保持原有 5 张彩色卡片顺序和主按钮栏，
 *   并在底部提供可展开的「多客户端统计（Codex / 反重力）」隐私告知与启用入口。
 * - 多源启用模式：顶部增加 [ 全部 ] [ DSH ] [ Codex ] [ 反重力 ] 分段筛选（未安装客户端
 *   自动隐藏），在「全部」视角展示各客户端占比卡片与图表；「本对话」保持原有 DSH 语义。
 * @param {any} scope
 * @param {any} caps
 * @param {{
 *   sources?: string[],
 *   selectedSource?: string,
 *   externalEnabled?: boolean,
 *   externalPromptOpen?: boolean,
 *   codexEnabled?: boolean,
 *   antigravityEnabled?: boolean,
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
    row(w.hit, `data.${key}.hit`),
    row(w.calls, `data.${key}.calls`),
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

  const externalSection = externalEnabled
    ? {
        type: 'collapsible',
        label: w.multiClientManage,
        expanded: false,
        children: [
          { type: 'callout', text: w.multiClientActiveNote, tone: 'info' },
          kv([
            row(w.clientCodex, 'data.externalStatus.codex'),
            row(w.clientAntigravity, 'data.externalStatus.antigravity'),
          ]),
          {
            type: 'actions',
            items: [
              { label: state?.codexEnabled ? w.disableCodex : w.enableCodex, action: 'toggle-codex' },
              { label: state?.antigravityEnabled ? w.disableAgy : w.enableAgy, action: 'toggle-antigravity' },
              { label: w.disableExternal, action: 'disable-external' },
            ],
          },
        ],
      }
    : {
        type: 'collapsible',
        label: w.multiClientTitle,
        expanded: state?.externalPromptOpen === true,
        children: [
          { type: 'callout', text: w.multiClientDisclosure, tone: 'info' },
          kv([
            row(w.clientCodex, 'data.externalStatus.codex'),
            row(w.clientAntigravity, 'data.externalStatus.antigravity'),
          ]),
          {
            type: 'actions',
            items: [
              { label: w.enableExternal, action: 'enable-external', icon: 'add' },
              { label: w.dismissExternal, action: 'dismiss-external' },
            ],
          },
        ],
      }

  const children = []
  if (multiActive) {
    children.push({
      type: 'segmented',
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
    { type: 'text', text: w.imageHint, tone: 'muted', style: { size: NOTE_SIZE } },
    {
      type: 'actions',
      items: [
        { label: w.copy, action: 'copy', icon: 'summary' },
        { label: w.exportImage, action: 'export', icon: 'image' },
        { label: w.verify, action: 'verify', icon: 'check' },
        { label: w.refresh, action: 'refresh', icon: 'refresh' },
      ],
    },
    { type: 'text', text: { $: 'data.lastVerify' }, tone: 'muted', style: { size: NOTE_SIZE } },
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
  const caption = typeof image.tokens === 'string' && typeof image.hit === 'string'
    ? `${w.today} ${image.tokens} tokens · ${w.hit} ${image.hit}`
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
  if (effective === 'codex' || effective === 'antigravity') {
    const st = states[effective]
    const name = clientLabel(effective, locale)
    if (!st.scanned) return ''
    if (st.errorCode === 'NO_SQLITE') return w.extNoSqlite(name)
    if (st.status === 'not-detected') return w.extNotDetected(name)
    if (st.status === 'error') return w.extReadFailed(name)
    if (st.lostFiles > 0) return w.extLost(name, st.lostFiles)
    if (st.scanErrors > 0) return w.extErrors(name, st.scanErrors)
    if (st.unavailableDirs > 0) return w.historyUnavailableDirs(st.unavailableDirs)
    if (st.status === 'empty') return w.extNoData(name)
    if (st.status === 'zero') return w.extZero(name)
    if (st.oversizedLogs > 0) return w.historyOversized(st.oversizedLogs)
    if (st.emptyLogs > 0) return w.historyEmpty(st.emptyLogs)
    return ''
  }

  // Multi-source 'all': surface any source-level failure or data boundary concisely.
  const notes = []
  for (const id of ['dsh', 'codex', 'antigravity']) {
    const st = states[id]
    if (!st || !st.enabled || st.status === 'not-detected') continue
    const name = clientLabel(id, locale)
    if (st.errorCode === 'NO_SQLITE') notes.push(w.extNoSqlite(name))
    else if (st.status === 'error') notes.push(w.extReadFailed(name))
    else if (st.scanErrors > 0) notes.push(w.extErrors(name, st.scanErrors))
    else if (st.lostFiles > 0) notes.push(w.extLost(name, st.lostFiles))
  }
  if (notes.length > 0) return notes.join(' · ')
  const combined = ledger.sourceState('all')
  if (!combined.scanned) return ''
  if (combined.cacheDenied) return w.cacheDenied
  if (combined.cacheLocked) return w.cacheLocked
  if (combined.cacheNewer) return w.cacheNewer
  if (combined.cacheDamaged) return w.cacheDamaged
  if (combined.unavailableDirs > 0) return w.historyUnavailableDirs(combined.unavailableDirs)
  if (combined.cacheDropped > 0) return w.historyCacheDropped(combined.cacheDropped)
  if (combined.rootMissing) return w.historyNoRoot
  if (combined.logFiles === 0) return w.historyNoLogs
  return ''
}

/**
 * The one-line self-check the Verify button shows (≤ 40 chars).
 */
export function verifyLine(ledger, recount, locale, source = recount?.source ?? 'all') {
  const w = words(locale)
  const effective = resolveFilterSource(ledger, source)
  const state = ledger.sourceState(effective)
  if (state.rootMissing && (effective === 'dsh' || !ledger.hasEnabledExternalSources?.() || effective === 'all')) {
    return w.verifyNoRoot
  }
  if (effective !== 'dsh' && effective !== 'all' && state.rootMissing) {
    return w.verifyNoRoot
  }
  const comparison = ledger.compareRecount(recount, effective)
  if (state.scanErrors > 0 || comparison.skippedDirs > 0) {
    const count = Math.max(state.scanErrors || 0, comparison.skippedDirs)
    const detail = `${w.verifyIncomplete} · ${w.verifySkippedDirs(count)}`
    return [...detail].length <= 40 ? detail : w.verifyIncomplete
  }
  const shown = comparison.shownTotals
  const core = comparison.unexplainedTokens === 0 && comparison.unexplainedCalls === 0
    ? `${w.verifyOk} ${displayCompact(totalTokens(shown))}`
    : comparison.unexplainedTokens === 0
      ? `${w.verifyDiff} ${displayCompact(comparison.unexplainedCalls)} ${w.times}`
      : `${w.verifyDiff} ${displayCompact(comparison.unexplainedTokens)} tokens`
  const calls = comparison.unexplainedTokens === 0 && comparison.unexplainedCalls === 0
    ? `${displayCompact(shown.calls)} ${shown.calls === 1 ? w.callOne : w.times}`
    : ''
  const lost = comparison.lostFiles > 0 ? w.verifyLost(comparison.lostFiles) : ''
  const skipped = comparison.skippedDirs > 0 ? w.verifySkippedDirs(comparison.skippedDirs) : ''
  const fit = (parts) => {
    const line = parts.filter((part) => part !== '').join(' · ')
    return [...line].length <= 40 ? line : undefined
  }
  return fit([core, calls, lost, skipped])
    ?? fit([core, lost, skipped])
    ?? fit([core, skipped])
    ?? fit([core, lost])
    ?? fit([core])
    ?? core
}

/** The data model the panel binds to, filtered by `filterSource`. */
export function usageData(ledger, scope, locale, filterSource = 'all') {
  const w = words(locale)
  const effective = resolveFilterSource(ledger, filterSource)
  const isExternalSingle = effective === 'codex' || effective === 'antigravity'
  const states = typeof ledger.clientStates === 'function' ? ledger.clientStates() : null
  const activeState = isExternalSingle && states ? states[effective] : null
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
    value.hit = hitRateText(totals, coverage)
    return value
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

  const externalStatus = {
    codex: states ? clientStatusLabel(states.codex, locale) : w.statusDisabled,
    antigravity: states ? clientStatusLabel(states.antigravity, locale) : w.statusDisabled,
  }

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
    lastVerify: verifyForScope || w.unverified,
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
    const full = (coverage?.withCounters ?? 0) === 0 ? tokens : w.turn(tokens, hitRateText(totals, coverage))
    const text = [...full].length <= 16 ? full : fitText(tokens, 16)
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
  const effective = resolveFilterSource(ledger, filterSource)
  const multiActive = typeof ledger.hasEnabledExternalSources === 'function'
    && ledger.hasEnabledExternalSources()
    && (ledger.availableSources?.().length ?? 1) > 1
  const today = ledger.window(1, effective)
  const week = ledger.window(7, effective)
  const month = ledger.window(30, effective)
  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : null
  const session = sessionId === null ? undefined : ledger.session(sessionId)
  const hitOf = (totals, coverage) => hitRateText(totals, coverage)
  const lines = []
  if (multiActive) {
    lines.push(`${w.clientFilter}: ${clientLabel(effective, locale)}`)
    if (effective === 'all' && typeof ledger.clientShares === 'function') {
      const parts = ledger.clientShares(null).map((item) => {
        const label = clientLabel(item.id, locale)
        if (item.status === 'error' || item.status === 'empty' || item.status === 'not-detected') {
          return `${label} ${clientStatusLabel(item, locale)}`
        }
        return `${label} ${percent(item.share)} (${displayCompact(item.tokens)})`
      })
      if (parts.length > 0) lines.push(`${w.clientShare}: ${parts.join(' · ')}`)
    }
  }
  if (session !== undefined && (effective === 'all' || effective === 'dsh')) {
    lines.push(`${w.session}: ${displayCompact(totalTokens(session))} tokens`)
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
