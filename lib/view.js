import { EXTERNAL_SOURCE_IDS, SOURCE_IDS, compact, isExternalSource, isSourceId, lastDays, totalTokens } from './tally.js'
import { stripIcon, stripSuffix } from './peak.js'

const WORDS = {
  zh: {
    title: 'Token 用量',
    all: '累计',
    session: '本对话',
    sessionFor: (name) => `本对话（${name}）`,
    chatExcluded: (name) => `当前统计未包含 ${name}，可在下方检查客户端设置。`,
    today: '今日',
    week: '近 7 天',
    month: '近 30 天',
    total: '总量',
    hit: '命中率',
    reportedHit: '已报命中率',
    hitFraction: '缓存读取 / 已报输入',
    reportedCalls: '已报 / 总调用',
    calls: '调用（次）',
    tokens: 'tokens',
    times: '次',
    callOne: '次',
    daily: '日均',
    days: '活跃天数',
    activeDays: n => '活跃 ' + n + ' 天',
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
    statusCached: '仅缓存',
    statusIncludesCache: '含缓存',
    extCached: name => name + ' 目录不可用，显示缓存用量',
    statusScanning: '正在扫描',
    scanRetry: '扫描还在进行，完成后再试',
    statusOk: '正常',
    statusPartial: '部分异常',
    statusEmpty: '没有数据',
    statusZero: '确实为零',
    statusError: '读取失败',
    statusNoSqlite: '缺 SQLite',
    statusNotDetected: '未检测到',
    statusDisabled: '未启用',
    statusDisabledDetected: '已检测到',
    clientsFound: n => '已检测到 ' + n + ' 个客户端',
    multiClientTitle: '多客户端统计',
    multiClientManage: '客户端管理',
    multiClientDisclosure: '用量和模型名仅保留在本机，不保存聊天正文。默认目录如下，自定义目录优先。\nCodex  ~/.codex/sessions\n反重力  ~/.gemini/antigravity-cli/conversations\nClaude  ~/.claude/projects\n「全部开启」也包括之后检测到的客户端。',
    manageDisclosure: '仅在本机统计。关闭某个客户端后，其用量会从合计中移除。',
    enableExternal: '全部开启',
    dismissExternal: '暂不开启',
    disableExternal: '全部关闭',
    commonActions: '常用操作',
    toggle: (name, on) => `${on ? '关闭' : '开启'} ${name}`,
    reported: (rate, ratio) => `${rate}（已报 ${ratio}）`,
    settingsChanged: '统计设置已变更，请确认客户端后重试',
    settingsNotSaved: '设置仅本次生效，未能保存',
    refreshFailed: '刷新失败，请重试',
    externalEnabledToast: '已开启多客户端统计，正在扫描',
    externalDismissedToast: '已收起提示，可随时在下方开启',
    externalDisabledToast: '已停用外部数据源',
    sourceToggledToast: (name, on) => `${on ? '已开启' : '已关闭'} ${name}`,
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
    verifying: '正在核对，结果会自动更新',
    refreshing: '仍在刷新，完成后面板会自动更新',
    verify: '核对',
    unverified: '未核对',
    verifyOk: '核对：一致 ·',
    verifyCachedOnly: n => n + ' 份仅有缓存，无法核对原日志',
    verifyPartial: '核对：一致（可读部分）',
    unpaired: n => '旧缓存中有 ' + n + ' 次调用无法匹配输入量，仅计入用量，不参与命中率计算。',
    notReported: n => '有 ' + n + ' 次调用缺少完整计数，仅计入用量，不参与命中率计算。',
    verifyIncomplete: '核对不完整',
    verifyLagging: '核对不完整 · 有会话更新，请重试',
    shorter: (n) => `${n} 份日志变短`,
    retained: (n, tokens) => n + ' 份日志变短，缓存多 ' + tokens,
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
    turnReported: (tokens, rate) => `${tokens}·已报${rate}`,
    verifyNoRoot: '核对：跳过（找不到会话日志目录）',
    fileIssues: {
      scanErrors: '份未读全', unavailableDirs: '处路径不可读', oversizedLogs: '份过大',
      emptyLogs: '份为空', cacheDropped: '条缓存损坏', lostFiles: '份仅有缓存',
    },
    historyErrors: (n) => `${n} 个日志读不了，统计可能偏少`,
    historyEmpty: (n) => `${n} 个日志为空，统计可能偏少`,
    historyOversized: (n) => `${n} 个日志过大，已跳过`,
    cacheDamaged: '缓存损坏，已重新扫描',
    cacheOverlap: '旧缓存有重复响应，原始日志不足以核实',
    cacheOversized: '缓存超过大小上限，未覆盖原文件',
    cacheIO: '缓存读写失败，历史可能不全',
    configUnreadable: '客户端设置无法读取，请检查本机配置',
    configNewer: '客户端设置来自新版，本次选择不会保存',
    cacheDenied: '缓存读写用户不一致，历史可能不全',
    cacheLocked: '缓存被其他程序占用，历史可能不全',
    cacheNewer: '缓存来自更新的版本，只读',
    exportFailGeneric: '出图失败，请重试',
    verifyFailGeneric: '核对失败，请重试',
    historyNoRoot: '找不到会话日志目录，历史不可用',
    historyNoLogs: '本机没有会话日志，只含实时调用',
    historyLost: (n) => `${n} 份日志仅剩缓存，用量已保留`,
    verifyLost: (n) => `${n} 份仅有缓存`,
    historyUnavailableDirs: (n) => `${n} 处日志路径不可读，可能漏计`,
    historyCacheDropped: (n) => `${n} 条缓存记录损坏，历史可能不全`,
    verifySkippedDirs: (n) => `${n} 处未读全`,
    extNotDetected: (name) => `未检测到 ${name} 数据目录`,
    extNoData: (name) => `${name} 没有用量数据`,
    extZero: (name) => `${name} 用量确实为零`,
    extReadFailed: (name) => `${name} 读取失败，请检查目录权限或文件`,
    extNoSqlite: (name) => `${name} 读取失败：当前 Node 缺少内置 SQLite`,
    extErrors: (name, n) => `${name} 有 ${n} 个文件读不了`,
    extLost: (name, n) => `${name} 缺少 ${n} 份日志，用量按缓存保留`,
  },
  en: {
    title: 'Token usage',
    all: 'All time',
    session: 'This chat',
    sessionFor: (name) => `This chat (${name})`,
    chatExcluded: (name) => `${name} is not included. Check client settings below.`,
    today: 'Today',
    week: 'Last 7 days',
    month: 'Last 30 days',
    total: 'Total',
    hit: 'Hit rate',
    reportedHit: 'Reported hit rate',
    hitFraction: 'Cache reads / reported input',
    reportedCalls: 'Reported / calls',
    calls: 'Calls',
    tokens: 'tokens',
    times: 'calls',
    callOne: 'call',
    daily: 'Daily avg',
    days: 'Active days',
    activeDays: n => n + (n === 1 ? ' active day' : ' active days'),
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
    statusCached: 'Cached',
    statusIncludesCache: 'Incl. cached',
    extCached: name => name + ' folder unavailable, showing cached usage',
    statusScanning: 'Scanning',
    scanRetry: 'Still scanning. Try again when done.',
    statusOk: 'OK',
    statusPartial: 'Partial',
    statusEmpty: 'No data',
    statusZero: 'Zero',
    statusError: 'Read failed',
    statusNoSqlite: 'No SQLite',
    statusNotDetected: 'Not detected',
    statusDisabled: 'Off',
    statusDisabledDetected: 'Detected',
    clientsFound: n => n + ' clients detected',
    multiClientTitle: 'Multi-client usage',
    multiClientManage: 'Manage clients',
    multiClientDisclosure: 'Usage and model names stay local. No chat text is saved. Custom paths override these defaults.\nCodex  ~/.codex/sessions\nAntigravity  ~/.gemini/antigravity-cli/conversations\nClaude  ~/.claude/projects\nEnable all includes clients detected later.',
    manageDisclosure: 'Usage stays local. Disabling a client removes it from the combined total.',
    enableExternal: 'Enable all',
    dismissExternal: 'Not now',
    disableExternal: 'Disable all',
    commonActions: 'Quick actions',
    toggle: (name, on) => `${on ? 'Disable' : 'Enable'} ${name}`,
    reported: (rate, ratio) => `${rate} (${ratio} reported)`,
    settingsChanged: 'Clients changed. Check filter and retry',
    settingsNotSaved: 'Active for now, settings not saved',
    refreshFailed: 'Refresh failed, try again',
    externalEnabledToast: 'Multi-client enabled, scanning',
    externalDismissedToast: 'Dismissed for now',
    externalDisabledToast: 'External sources disabled',
    sourceToggledToast: (name, on) => `${on ? 'Enabled' : 'Disabled'} ${name}`,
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
    copy: 'Copy stats',
    verifying: 'Verifying… Results will update here.',
    refreshing: 'Still refreshing. The panel will update automatically.',
    verify: 'Verify',
    unverified: 'Not verified',
    verifyOk: 'Verified ·',
    verifyCachedOnly: n => n + ' cached · no originals to verify',
    verifyPartial: 'Verified readable logs',
    unpaired: n => 'Older records lack matching input totals for ' + n + (n === '1' ? ' call.' : ' calls.') + ' Only the usage total includes ' + (n === '1' ? 'it.' : 'them.'),
    notReported: n => (n === '1' ? 'One call lacks' : n + ' calls lack') + ' complete counters. Only the usage total includes ' + (n === '1' ? 'it.' : 'them.'),
    verifyIncomplete: 'Verify incomplete',
    verifyLagging: 'Verify incomplete · log changed, retry',
    shorter: (n) => `${n} shorter log(s)`,
    retained: (n, tokens) => n + ' shorter · +' + tokens + ' kept',
    verifyDiff: 'Diff',
    verifyDetails: 'Verify: token or cache coverage mismatch',
    verifyFail: 'Verify failed: ',
    exportImage: 'Create card',
    exportDone: 'Usage image ready',
    exportNoPython: 'Host cannot draw: needs python3 + Pillow',
    exportFail: 'Export failed: ',
    imagePlaceholder: 'Choose Create card in Quick actions, then take a screenshot',
    imageFooter: 'Counted from session logs · dsh-go-token-usage',
    imageFooterMulti: 'Counted from local client logs · dsh-go-token-usage',
    copied: 'Copied',
    refresh: 'Refresh',
    refreshed: 'Refreshed',
    updatedAll: (t) => `Updated ${t}`,
    strip: (session, today) => (session === null ? `Today ${today}` : `Chat ${session} · today ${today}`),
    turn: (tokens, hit) => `${tokens} · ${hit}`,
    turnReported: (tokens, rate) => `${tokens}·${rate} part`,
    verifyNoRoot: 'Verify skipped: no session log folder',
    fileIssues: {
      scanErrors: 'incomplete', unavailableDirs: 'unreadable paths', oversizedLogs: 'too large',
      emptyLogs: 'empty', cacheDropped: 'damaged cache entries', lostFiles: 'cached only',
    },
    historyErrors: (n) => `${n} log(s) unreadable — totals may be low`,
    historyEmpty: (n) => `${n} log(s) empty — totals may be low`,
    historyOversized: (n) => `${n} log(s) too large — skipped`,
    cacheDamaged: 'Cache was damaged — rescanned',
    cacheOverlap: 'Cached responses overlap. Logs missing',
    cacheOversized: 'Cache exceeds the size limit. Existing files kept',
    cacheIO: 'Cache read or write failed. History may be incomplete',
    configUnreadable: 'Cannot read client settings. Check local configuration.',
    configNewer: 'Client settings are from a newer version. Changes apply for this session only.',
    cacheDenied: 'Cache owner mismatch — history may be incomplete',
    cacheLocked: 'Cache locked by another program — history may be incomplete',
    cacheNewer: 'Cache comes from a newer version — read only',
    exportFailGeneric: 'Could not draw the card, please retry',
    verifyFailGeneric: 'Verify failed, please retry',
    historyNoRoot: 'No session log folder — history unavailable',
    historyNoLogs: 'No session logs here — live calls only',
    historyLost: (n) => `${n} missing — usage retained in cache`,
    verifyLost: (n) => `${n} cached`,
    historyUnavailableDirs: n => n + (n === 1 ? ' unreadable path' : ' unreadable paths') + ' — totals may be low',
    historyCacheDropped: (n) => `${n} cache record(s) corrupt — history may be incomplete`,
    verifySkippedDirs: n => n + (n === 1 ? ' read error' : ' read errors'),
    extNotDetected: (name) => `${name} data folder not detected`,
    extNoData: (name) => `No ${name} usage data yet`,
    extZero: (name) => `${name} usage is zero`,
    extReadFailed: (name) => `${name} read failed — check folder or files`,
    extNoSqlite: (name) => `${name} read failed: Node lacks built-in SQLite`,
    extErrors: (name, n) => `${name}: ${n} file(s) unreadable`,
    extLost: (name, n) => `${name}: ${n} missing — usage retained`,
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

const readFailed = s => s.status === 'error' || s.cacheOverlap || s.scanErrors > 0 || s.unavailableDirs > 0
const incompleteScan = s => readFailed(s) || s.oversizedLogs > 0 || s.emptyLogs > 0

/** Concise status text for one client state, separating no-data, read-failed, and zero. */
export function clientStatusLabel(state, locale) {
  const w = words(locale)
  if (!state) return w.statusEmpty
  if (state.status === 'cached') return w.statusCached
  if (state.status === 'disabled') return state.installed ? w.statusDisabledDetected : w.statusDisabled
  if (state.status === 'not-detected') return w.statusNotDetected
  if (state.scanning) return w.statusScanning
  if (state.status === 'error') return state.errorCode === 'NO_SQLITE' ? w.statusNoSqlite : w.statusError
  if (incompleteScan(state)) return w.statusPartial
  if (state.status === 'empty') return w.statusEmpty
  if (state.status === 'zero') return w.statusZero
  if (state.retained) return w.statusIncludesCache
  if (state.lostFiles > 0) return state.logFiles === 0 && !state.pending ? w.statusCached : w.statusIncludesCache
  return w.statusOk
}

export function clientNotice(state, locale) {
  if (!state) return ''
  const status = clientStatusLabel(state, locale)
  const w = words(locale)
  return status === w.statusOk || status === w.statusZero ? '' : status
}

function formatCoverageRatio(withCounters, calls) {
  const shortReported = displayCompact(withCounters)
  const shortTotal = displayCompact(calls)
  return shortReported !== shortTotal ? `${shortReported}/${shortTotal}` : `${withCounters}/${calls}`
}

// Use the same population for both sides of the fraction. Keep the
// reported call count visible whenever the rate covers only a subset.
function reportedRate(totals, coverage, compact = false) {
  if (!totals || !coverage) return '—'
  const { calls, withCounters, prompt, excludedReads = 0 } = coverage
  if (![calls, withCounters, prompt, totals.cached, excludedReads].every(Number.isSafeInteger) || excludedReads < 0) return '—'
  const reads = totals.cached - excludedReads
  if (!(withCounters > 0 && withCounters <= calls && prompt > 0 && reads >= 0 && reads <= prompt)) return '—'
  // Round the exact fraction once. Binary floats can turn 1.005% into 1%.
  const denominator = BigInt(prompt)
  const scale = compact ? 1 : 100
  const pct = Number((BigInt(reads) * BigInt(100 * scale) + denominator / 2n) / denominator) / scale
  if (pct === 100 && reads < prompt) return compact ? '>99%' : '>99.99%'
  if (pct === 0 && reads > 0) return compact ? '<1%' : '<0.01%'
  return `${pct}%`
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
  const cleaned = text.replace(/\p{Cs}/gu, '\ufffd').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim()
  if (!Number.isFinite(max) || max <= 0) return cleaned
  const chars = [...cleaned]
  return chars.length <= max ? cleaned : `${chars.slice(0, max - 1).join('').trimEnd()}…`
}

const fitText = (text, limit) => {
  const chars = [...String(text)]
  return chars.length <= limit ? String(text) : `${chars.slice(0, limit - 1).join('')}…`
}

export const displayCompact = compact

/** provider 名 → 来源标签：保留客户端和供应商。 */
export function sourceLabel(provider, locale, client = undefined) {
  const w = words(locale)
  const p = typeof provider === 'string' ? provider.trim() : ''
  const lower = p.toLowerCase()
  if (lower === '') return w.srcUnknown
  if (client === 'dsh' && isExternalSource(lower.split(':', 1)[0])) return w.clientDsh + ' · ' + p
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
    text: `${typeof title === 'string' ? title : w.session} · ${w.total} · ${w.tokens}`,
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
export function filterContext(ledger, requested = 'all', states = undefined) {
  if (!ledger?.hasEnabledExternalSources?.()) return { effective: 'all', multiActive: false }
  const available = ledger.availableSources?.(states) ?? ['dsh']
  if (available.length <= 1) return { effective: 'dsh', multiActive: false }
  return { effective: available.includes(requested) ? requested : 'all', multiActive: true }
}

const blankStatuses = new Set(['error', 'empty', 'not-detected', 'disabled'])

function combinedState(states) {
  const visible = SOURCE_IDS.map(id => states[id]).filter(s => s?.enabled && s.status !== 'not-detected')
  const scanning = visible.some(s => s.scanning)
  const failed = visible.some(incompleteScan)
  const readings = visible.filter(s => !blankStatuses.has(s.status))
  if (readings.some(s => s.totals?.calls > 0)) {
    const retained = readings.some(s => s.status === 'cached' || s.lostFiles > 0)
    const current = readings.some(s => s.status !== 'cached' && (s.logFiles || s.pending) && s.totals?.calls)
    return { status: !failed && retained && !current ? 'cached' : 'ok', scanning, retained, scanErrors: failed ? 1 : 0 }
  }
  if (visible.some(readFailed)) return { status: 'error', scanning }
  return { status: readings.length ? 'zero' : 'empty', scanning }
}

export function usageContext(ledger, source = 'all', batch = undefined) {
  const day = batch?.get('day') ?? ledger.today?.()
  const states = batch?.get('states') ?? ledger.clientStates?.(day)
  batch?.set('day', day)
  batch?.set('states', states)
  const { effective, multiActive } = filterContext(ledger, source, states)
  const client = multiActive ? effective : 'dsh'
  const activeState = client === 'all' && states ? combinedState(states) : states?.[client]
  const noData = blankStatuses.has(activeState?.status)
  return { day, states, effective, multiActive, activeState, noData }
}

// Anchor each report to one calendar day, including all cache denominators.
export function usageReport(ledger, source = 'all', batch = undefined) {
  const context = usageContext(ledger, source, batch)
  const { day, effective, noData } = context
  if (noData) return context
  const key = 'report:' + effective
  if (batch?.has(key)) return batch.get(key)
  const report = {
    ...context,
    all: ledger.allTime(effective),
    today: ledger.window(1, effective, day),
    week: ledger.window(7, effective, day),
    month: ledger.window(30, effective, day),
    allCoverage: ledger.allCacheCoverage(effective),
    todayCoverage: ledger.windowCacheCoverage(1, effective, day),
    weekCoverage: ledger.windowCacheCoverage(7, effective, day),
    monthCoverage: ledger.windowCacheCoverage(30, effective, day),
    models: ledger.todayModels(6, effective, true, day),
  }
  batch?.set(key, report)
  return report
}

// Allocate the remaining hundredths to the largest remainders, keeping the
// displayed shares at 100% without rounding tiny positive amounts down to zero.
export function displayedShares(ledger, states) {
  const shares = ledger.clientShares?.(null, states) ?? []
  const amount = shares.map(row => Number.isSafeInteger(row.tokens) && row.tokens > 0 ? BigInt(row.tokens) : 0n)
  const total = amount.reduce((sum, tokens) => sum + tokens, 0n)
  const points = amount.map(tokens => total ? Number(tokens * 10_000n / total) : 0)
  if (total) {
    const order = amount.map((tokens, i) => ({ i, rest: tokens * 10_000n % total }))
      .sort((a, b) => Number(b.rest - a.rest))
    const left = 10_000 - points.reduce((a, b) => a + b, 0)
    for (const { i } of order.slice(0, left)) points[i]++
  }
  return shares.map((item, i) => {
    const blank = blankStatuses.has(item.status)
    const share = points[i] === 0 && amount[i] > 0n ? '<0.01%'
      : points[i] === 10_000 && amount[i] < total ? '>99.99%' : points[i] / 100 + '%'
    return { ...item, percent: blank ? '—' : share, value: blank ? '—' : displayCompact(item.tokens) }
  })
}

export function resolveFilterSource(ledger, requested = 'all') {
  return filterContext(ledger, requested).effective
}

/** DSH Go uses "ext:<backend>:<id>". ACP backend IDs contain a colon. */
export function scopeSource(scope) {
  switch (scope?.backend ?? 'dsh') {
    case '':
    case 'dsh':
    case 'acp:dsh': return 'dsh'
    case 'codex': return 'codex'
    case 'acp:agy': return 'antigravity'
    default: return null
  }
}

/** The client filter changes period totals, never the identity of the open chat. */
export function chatUsage(ledger, scope) {
  const source = scopeSource(scope)
  const raw = scope?.sessionId
  if (!source || typeof raw !== 'string' || !raw) return undefined
  const backend = scope.backend
  const prefix = backend && backend !== 'dsh' ? `ext:${backend}:` : ''
  if (!raw.startsWith(prefix) || (!prefix && raw.startsWith('ext:'))) return undefined
  const id = raw.slice(prefix.length)
  if (!id) return undefined
  if (source === 'dsh') {
    return { source, totals: ledger.session(id), coverage: ledger.sessionCacheCoverage(id) }
  }
  const chat = ledger.externalSession(source, id)
  return { source, totals: chat?.totals, coverage: chat?.coverage }
}

/**
 * @param {any} scope
 * @param {any} caps
 * @param {{
 *   sources?: string[],
 *   externalEnabled?: boolean,
 *   externalPromptOpen?: boolean,
 *   clients?: Record<string, { enabled: boolean, detected: boolean }>,
 * }} [state]
 */
export function usageView(scope, caps, state = {}) {
  const w = words(caps?.locale)
  const source = scopeSource(scope)
  const inChat = typeof scope?.sessionId === 'string' && scope.sessionId !== ''
  const sources = Array.isArray(state?.sources) ? state.sources : []
  const externalEnabled = state?.externalEnabled === true
  const multiActive = externalEnabled && sources.length > 1

  const common = (key) => [
    row({ $: `data.${key}.hitLabel` }, `data.${key}.hit`),
    row({ $: `data.${key}.callsLabel` }, `data.${key}.calls`),
    row(w.inputTotal, `data.${key}.inputTotal`),
    row(w.output, `data.${key}.output`),
  ]

  const cards = [card('all', [headline(w, 'all', w.all), kv(common('all'))])]
  if (inChat) {
    const title = multiActive || isExternalSource(source) ? { $: 'data.sessionTitle' } : w.session
    cards.push(card('session', [headline(w, 'session', title), kv(common('session'))]))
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
      ? w.statusDisabledDetected + ' ' + clientLabel(detected[0], caps?.locale)
      : detected.length > 1 ? w.clientsFound(detected.length) : manageLabel,
    expanded: state.externalPromptOpen === true,
    children: [
      { type: 'callout', text: externalEnabled && !detected.length ? w.manageDisclosure : w.multiClientDisclosure, tone: 'info' },
      ...(clients.length ? [{
        type: 'list',
        items: clients.map((id) => ({
          title: w.toggle(clientLabel(id, caps?.locale), state.clients?.[id]?.enabled),
          trailing: { $: `data.externalStatus.${id}` },
          action: (state.clients?.[id]?.enabled ? 'disable-' : 'enable-') + id,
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
  if (isExternalSource(source) && !sources.includes(source)) {
    children.push({ type: 'callout', tone: 'info', text: w.chatExcluded(clientLabel(source, caps?.locale)) })
  }
  children.push(...cards)
  children.push(
    { type: 'stack', style: { gap: 'M' }, children: { $: 'data.details' } },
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

// A view-v2 binding is resolved once. Keep the changing, read-only nodes
// together and populate them with values, never bindings or actions. All open
// panels can then follow one data update, even when their languages differ.
export function panelDetails(scope, locale, data, preview) {
  const w = words(locale)
  const source = scopeSource(scope)
  const selected = data.selectedSource
  const showSource = source && selected !== source && !(source === 'dsh' && selected === 'all')
  const sessionTitle = showSource ? w.sessionFor(clientLabel(source, locale)) : w.session
  const details = []
  if (selected === 'all' && data.clientShare.labels.length > 1) {
    const share = data.clientShare
    details.push(card('share', [
      { type: 'text', text: w.clientShare, style: { size: TITLE_SIZE, weight: 'bold', color: COLORS.share } },
      {
        type: 'chart',
        kind: 'hbar',
        categories: share.labels,
        series: [{ name: w.tokens, values: share.values }],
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
        rows: share.rows,
      },
    ]))
  }
  const note = text => ({ type: 'text', text, tone: 'muted', style: { size: NOTE_SIZE } })
  if (preview) details.push(
    { type: 'image', src: preview.imageSrc, alt: w.title, aspect: preview.imageAspect },
    note(preview.imageCaption),
  )
  details.push(note(data.updated))
  return { sessionTitle, details }
}

function cacheWarning(state, w) {
  if (state?.cacheOverlap) return w.cacheOverlap
  if (state?.cacheIssue) return state.cacheIssue === 'oversized' ? w.cacheOversized : w.cacheIO
  if (state?.cacheDenied) return w.cacheDenied
  if (state?.configIssue) return state.configIssue === 'newer' ? w.configNewer : w.configUnreadable
  if (state?.cacheLocked) return w.cacheLocked
  if (state?.cacheNewer) return w.cacheNewer
  return ''
}

// A permanent history notice must not mask new gaps in the active logs.
function fileNote(state, w, name = '', cache = state) {
  const counts = { ...state, cacheDropped: cache?.cacheDropped }
  const keys = Object.keys(w.fileIssues).filter(key => counts[key] > 0)
  if (!keys.length) return ''
  if (keys.length > 1) {
    const notes = keys.map(key => counts[key] + ' ' + w.fileIssues[key])
    return [name, notes.join(' · ')].filter(Boolean).join(' ')
  }
  if (state.lostFiles) return name ? w.extLost(name, state.lostFiles) : w.historyLost(state.lostFiles)
  if (state.scanErrors) return name ? w.extErrors(name, state.scanErrors) : w.historyErrors(state.scanErrors)
  const prefix = name ? name + ' ' : ''
  if (state.unavailableDirs) return prefix + w.historyUnavailableDirs(state.unavailableDirs)
  if (state.oversizedLogs) return prefix + w.historyOversized(state.oversizedLogs)
  if (state.emptyLogs) return prefix + w.historyEmpty(state.emptyLogs)
  return prefix + w.historyCacheDropped(counts.cacheDropped)
}

/**
 * Honest caption about data boundaries for `source` (defaults to `'all'`),
 * clearly distinguishing missing data, read failure, lost cached files, and healthy zero.
 */
export function historyNote(ledger, locale, source = 'all', snapshot = undefined) {
  const w = words(locale)
  const effective = snapshot ? source : resolveFilterSource(ledger, source)
  const isSingleDsh = effective === 'dsh' || !ledger.hasEnabledExternalSources?.()

  if (isSingleDsh) {
    const state = ledger.sourceState('dsh')
    if (!state.scanned) return ''
    const warning = cacheWarning(state, w)
    if (warning) return warning
    if (state.rootMissing) return ledger.allTime?.('dsh')?.calls > 0 ? w.extCached(w.clientDsh) : w.historyNoRoot
    const issues = fileNote(state, w)
    if (issues) return issues
    if (state.cacheDamaged) return w.cacheDamaged
    if (state.logFiles === 0) return w.historyNoLogs
    return ''
  }

  const states = snapshot ?? ledger.clientStates()
  if (isExternalSource(effective)) {
    const st = states[effective]
    const srcState = typeof ledger.sourceState === 'function' ? ledger.sourceState(effective) : null
    const name = clientLabel(effective, locale)
    if (!st?.scanned) return ''
    const warning = cacheWarning(srcState, w)
    if (warning) return warning
    if (st.errorCode === 'NO_SQLITE') return w.extNoSqlite(name)
    if (st.status === 'not-detected') return w.extNotDetected(name)
    if (st.status === 'cached') return w.extCached(name)
    if (st.status === 'error') return w.extReadFailed(name)
    const issues = fileNote(st, w, name, srcState)
    if (issues) return issues
    if (srcState?.cacheDamaged) return w.cacheDamaged
    if (st.status === 'empty') return w.extNoData(name)
    if (st.status === 'zero') return w.extZero(name)
    return ''
  }

  // Multi-source 'all': surface any source-level failure or data boundary concisely.
  const combined = ledger.sourceState('all')
  if (!combined.scanned) return ''
  const warning = cacheWarning(combined, w)
  if (warning) return warning
  const notes = []
  for (const id of SOURCE_IDS) {
    const st = states[id]
    if (!st || !st.enabled || st.status === 'not-detected') continue
    const name = clientLabel(id, locale)
    if (st.errorCode === 'NO_SQLITE') notes.push(w.extNoSqlite(name))
    else if (st.status === 'cached') notes.push(w.extCached(name))
    else if (st.status === 'error' && !st.oversizedLogs) notes.push(w.extReadFailed(name))
    else {
      const issues = fileNote(st, w, name)
      if (issues) notes.push(issues)
    }
  }
  if (combined.cacheDropped > 0) notes.push(w.historyCacheDropped(combined.cacheDropped))
  else if (combined.cacheDamaged) notes.push(w.cacheDamaged)
  if (notes.length > 0) return notes.join(' · ')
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
export function verifyMessages(ledger, recount, source = recount?.source ?? 'all', changed = false) {
  const effective = resolveFilterSource(ledger, source)
  const state = ledger.sourceState(effective)
  const comparison = state.rootMissing ? undefined : ledger.compareRecount(recount, effective)
  if (changed && comparison && (comparison.unexplainedTokens || comparison.unexplainedCalls || comparison.detailMismatches)) {
    return { zh: WORDS.zh.verifyLagging, en: WORDS.en.verifyLagging }
  }
  return {
    zh: formatVerify(WORDS.zh, state, comparison),
    en: formatVerify(WORDS.en, state, comparison),
  }
}

function formatVerify(w, state, comparison) {
  if (state.cacheOverlap) return w.cacheOverlap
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
  if (comparison.lostFiles > 0 && comparison.recountTotals?.calls === 0 && shown.calls > 0
    && !comparison.unexplainedTokens && !comparison.unexplainedCalls) {
    return w.verifyCachedOnly(displayCompact(comparison.lostFiles))
  }
  if (comparison.retainedTokens > 0 && comparison.unexplainedTokens === 0 && comparison.unexplainedCalls === 0) {
    const retained = w.retained(comparison.shorterFiles, comparison.retainedTokens)
    return fit([w.verifyPartial, retained, lost])
      ?? fit([w === WORDS.zh ? '可读部分一致' : '', retained, lost])
      ?? fit([w.retained(comparison.shorterFiles, displayCompact(comparison.retainedTokens)), lost])
      ?? fit([retained]) ?? shorter
  }
  if (lost && !comparison.unexplainedTokens && !comparison.unexplainedCalls) {
    return fit([w.verifyPartial, shorter, lost]) ?? fit([w.verifyPartial, lost]) ?? w.verifyPartial
  }
  return fit([core, calls, shorter, lost])
    ?? fit([core, shorter, lost])
    ?? fit([core, shorter])
    ?? fit([core, lost])
    ?? fit([core])
    ?? core
}

/** The data model the panel binds to, filtered by `filterSource`. */
export function usageData(ledger, scope, locale, filterSource = 'all', batch = undefined) {
  const w = words(locale)
  const current = chatUsage(ledger, scope)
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
  const chat = bd(current?.totals, current?.coverage)
  // Only per-client data can be shared across chats within one notification.
  const key = (w === WORDS.en ? 'en:' : 'zh:') + filterSource
  if (batch?.has(key)) return { ...batch.get(key), session: chat }
  const {
    day, states, effective, activeState, noData, all: allTotals, today: todayTotals, week: weekTotals, month: monthTotals,
    allCoverage, todayCoverage, weekCoverage, monthCoverage, models,
  } = usageReport(ledger, filterSource, batch)
  const dates = lastDays(day, 7)
  const meta = ledger.meta(effective)
  const modelRows = noData
    ? []
    : models.map(([provider, model, tokens, client]) => [
        sanitizeLabel(model, MODEL_LABEL_MAX),
        sanitizeLabel(sourceLabel(provider, locale, client).replace(' · ', ' '), SOURCE_LABEL_MAX),
        displayCompact(tokens),
      ])

  const weekCovered = noData ? 0 : ledger.coveredDays(7, effective, day)
  const monthCovered = noData ? 0 : ledger.coveredDays(30, effective, day)
  const average = (totals, covered) =>
    (totals === undefined || totals.calls === 0
      ? '—'
      : displayCompact(Math.round(totalTokens(totals) / Math.max(1, covered))))
  const note = activeState?.scanning ? w.statusScanning : historyNote(ledger, locale, effective, states)
  const clock = formatClock(meta.newest)
  const updated = clock === '' ? note : note === '' ? w.updatedAll(clock) : `${w.updatedAll(clock)} · ${note}`

  const shares = displayedShares(ledger, states)
  const clientShare = {
    labels: shares.map(item => clientLabel(item.id, locale)),
    values: shares.map(item => item.tokens),
    rows: shares.map(item => [
      clientLabel(item.id, locale),
      clientStatusLabel(states?.[item.id] ?? item, locale),
      item.percent,
      item.value,
    ]),
  }

  const externalStatus = Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) =>
    [id, states ? clientStatusLabel(states[id], locale) : w.statusDisabled]))

  const verifyForScope = (isSourceId(effective) || effective === 'all') && ledger.verifyNotes?.[effective]
    ? ledger.verifyNotes[effective]
    : (effective === 'all' || !ledger.hasEnabledExternalSources?.() ? ledger.verifyNote : '')

  const panel = {
    selectedSource: effective,
    all: bd(allTotals, allCoverage),
    today: bd(todayTotals, todayCoverage),
    week: { ...bd(weekTotals, weekCoverage), daily: average(weekTotals, weekCovered), days: noData ? '—' : String(weekCovered) },
    month: { ...bd(monthTotals, monthCoverage), daily: average(monthTotals, monthCovered), days: noData ? '—' : String(monthCovered) },
    chart: {
      labels: dates.map((d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`),
      values: noData ? dates.map(() => 0) : ledger.dailyValues(7, effective, day),
    },
    modelRows,
    clientShare,
    externalStatus,
    lastVerify: localizedVerify(verifyForScope, locale) || w.unverified,
    historyNote: note,
    updated,
  }
  batch?.set(key, panel)
  return { ...panel, session: chat }
}

/**
 * Status strip (≤ 24 chars), with peak/off-peak suffix.
 * "This chat" keeps DSH semantics; "Today" reflects active ledger total.
 */
export function stripData(ledger, scope, locale, now = Date.now(), batch = undefined) {
  const w = words(locale)
  const suffix = stripSuffix(now, locale)
  let today = batch?.get('strip')
  if (today === undefined) {
    const day = batch?.get('day') ?? ledger.today?.()
    batch?.set('day', day)
    const tokens = totalTokens(ledger.window(1, 'all', day))
    today = tokens === 0 && usageContext(ledger, 'all', batch).noData ? '—' : displayCompact(tokens)
    batch?.set('strip', today)
  }
  const sessionId = typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : null
  const session = sessionId === null ? undefined : ledger.session(sessionId)
  const full = w.strip(session === undefined ? null : displayCompact(totalTokens(session)), today)
  const tight = full.replace(/\s*·\s*/g, '·')
  // Keep both counts. If the English price label cannot fit, the native
  // icon still indicates the current tariff.
  const text = [full + suffix, tight + suffix, full, tight].find(value => [...value].length <= 24)
  return { text: text ?? fitText(tight, 24), icon: stripIcon(now) }
}

// Matches the native bridge's turnNotesPerFeed limit.
const TURN_NOTE_MAX_TURNS = 64

export function turnNoteData(ledger, scope, locale) {
  const w = words(locale)
  const turns = ledger.sessionTurnsOf(scope?.sessionId)
  const recent = [...turns].sort((a, b) => a[0] - b[0]).slice(-TURN_NOTE_MAX_TURNS)
  const out = {}
  for (const [turn, totals] of recent) {
    const tokens = displayCompact(totalTokens(totals))
    const coverage = ledger.turnCacheCoverage(scope?.sessionId, turn)
    const rate = reportedRate(totals, coverage)
    const partial = rate !== '—' && coverage?.withCounters < coverage?.calls
    const candidates = []
    if (rate === '—') {
      candidates.push(tokens)
    } else if (partial) {
      const ratio = formatCoverageRatio(coverage.withCounters, coverage.calls)
      const compactRate = reportedRate(totals, coverage, true)
      candidates.push(
        w.turn(tokens, w.reported(rate, ratio)),
        `${tokens} · ${rate} (${ratio})`,
        `${tokens}·${rate} ${ratio}`,
        w.turnReported(tokens, rate),
        `${tokens}·${compactRate} ${ratio}`,
        w.turnReported(tokens, compactRate),
      )
    } else {
      candidates.push(w.turn(tokens, rate), `${tokens} · ${rate}`)
    }
    const text = candidates.find(item => [...item].length <= 16) ?? fitText(tokens, 16)
    out[String(turn)] = { text, tone: 'muted' }
  }
  return out
}

/** Plain-text summary for the clipboard, honoring the selected client filter. */
export function summaryText(ledger, scope, locale, filterSource = 'all') {
  const w = words(locale)
  const {
    states, effective, activeState, noData, multiActive, all, today, week, month,
    allCoverage: coverage, todayCoverage, weekCoverage, monthCoverage, models: topModels,
  } = usageReport(ledger, filterSource)
  const chat = chatUsage(ledger, scope)
  const number = n => n.toLocaleString('en-US')
  const addPeriod = (label, totals, coverage) => {
    const rate = reportedRate(totals, coverage)
    const calls = number(totals.calls) + ' ' + (totals.calls === 1 ? w.callOne : w.times)
    lines.push(label + ': ' + number(totalTokens(totals)) + ' tokens · ' + calls)
    if (rate === '—') {
      lines.push('  ' + w.hit + ' —')
      return
    }
    const hit = coverage.withCounters === coverage.calls ? rate
      : w.reported(rate, coverage.withCounters + '/' + coverage.calls)
    const reads = totals.cached - (coverage.excludedReads ?? 0)
    const fraction = number(reads) + ' / ' + number(coverage.prompt)
    lines.push('  ' + w.hit + ' ' + hit + ' · ' + w.hitFraction + ' ' + fraction)
  }
  const lines = []
  const notice = clientNotice(activeState, locale)
  if (multiActive || notice) {
    const label = clientLabel(multiActive ? effective : 'dsh', locale)
    lines.push(w.clientFilter + ': ' + label + (notice ? ' (' + notice + ')' : ''))
    if (effective === 'all' && typeof ledger.clientShares === 'function') {
      const parts = displayedShares(ledger, states).map((item) => {
        const name = clientLabel(item.id, locale)
        const note = clientNotice(states?.[item.id] ?? item, locale)
        const share = item.percent === '—' ? '' : item.percent + ' (' + number(item.tokens) + ')'
        return [name, share, note].filter(Boolean).join(' ')
      })
      if (parts.length > 0) lines.push(`${w.clientShare}: ${parts.join(' · ')}`)
    }
  }
  if (!activeState?.scanning && typeof ledger.sourceState === 'function') {
    const note = historyNote(ledger, locale, effective, states)
    if (note) lines.push(note)
  }
  if (noData) {
    for (const label of [w.all, w.today, w.week, w.month]) lines.push(label + ': — · ' + w.hit + ' —')
    return lines.join('\n')
  }
  addPeriod(w.all, all, coverage)
  const unpaired = coverage.unknown ?? 0
  const incomplete = coverage.calls - coverage.withCounters - unpaired
  if (incomplete > 0) lines.push('  ' + w.notReported(number(incomplete)))
  if (unpaired > 0) lines.push('  ' + w.unpaired(number(unpaired)))
  if (chat?.totals !== undefined && (effective === 'all' || effective === chat.source)) {
    addPeriod(multiActive ? w.sessionFor(clientLabel(chat.source, locale)) : w.session, chat.totals, chat.coverage)
  }
  addPeriod(w.today, today, todayCoverage)
  addPeriod(w.week, week, weekCoverage)
  addPeriod(w.month, month, monthCoverage)
  const models = topModels.map(([provider, model, tokens, client]) => ({
    name: sanitizeLabel(model, MODEL_LABEL_MAX), provider, tokens, client,
  }))
  if (models.length) lines.push(w.models)
  for (const { name, provider, tokens, client } of models) {
    const sameName = models.filter(item => item.name === name)
    const sameClient = sameName.filter(item => item.client === client)
    const label = sameClient.length > 1 || !client
      ? sanitizeLabel(sourceLabel(provider, locale, client), SOURCE_LABEL_MAX)
      : clientLabel(client, locale)
    lines.push('- ' + name + ': ' + displayCompact(tokens) + (sameName.length > 1 ? ' · ' + label : ''))
  }
  return lines.join('\n')
}

function formatClock(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
