// 峰价 / 谷价：时段判定、状态条上的短标签、价目表面板。
//
// 规则来自 DeepSeek 官方定价页：峰时只有工作日 UTC 01:00-04:00、06:00-10:00
// （北京时间 09:00-12:00、14:00-18:00），排除中国法定节假日；其余时间一律半价。
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
// 中国标准时间固定 UTC+8，没有夏令时。
const CST_OFFSET = 8 * 60 * MINUTE
// 北京时间下的峰时窗口（分钟数，左闭右开）。
const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
// 最远往后找 8 天内的下一次切换；平时足够，春节那种连续 9 天低谷再放宽到 32 天。
const NEXT_SCAN_DAYS = 8

// 2026–2027 年的中国法定节假日。调休上班的周六日不落在周一至周五，按低谷算。
// 数据来源：国务院办公厅节假日安排 + DeepSeek 官方价格页（峰谷时段/单价），
// 最后核对 2026-11-21（2027 端午 6/9、中秋 9/15 官方通知本就各只放 1 天，不是漏填）；2028 安排发布后需人工补表（仓内没有自动抓取脚本）。
// 2026：国办发明电〔2025〕7 号；2027：国办发明电〔2026〕10 号（2026-11-05 发布）。
// 2028 年的安排发布前，表外年份只会按周末判断，元旦这类节假日会误判成峰时。
const HOLIDAYS = (() => {
  const set = new Set()
  const addRange = (year, month, from, to) => {
    for (let day = from; day <= to; day += 1) {
      set.add(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
    }
  }
  addRange(2026, 1, 1, 3) // 元旦
  addRange(2026, 2, 15, 23) // 春节
  addRange(2026, 4, 4, 6) // 清明
  addRange(2026, 5, 1, 5) // 劳动节
  addRange(2026, 6, 19, 21) // 端午
  addRange(2026, 9, 25, 27) // 中秋
  addRange(2026, 10, 1, 7) // 国庆
  addRange(2027, 1, 1, 3) // 元旦
  addRange(2027, 2, 5, 13) // 春节
  addRange(2027, 4, 3, 5) // 清明
  addRange(2027, 5, 1, 5) // 劳动节
  addRange(2027, 6, 9, 9) // 端午
  addRange(2027, 9, 15, 15) // 中秋
  addRange(2027, 10, 1, 7) // 国庆
  return set
})()

const EN = (locale) => typeof locale === 'string' && locale.toLowerCase().startsWith('en')

function localParts (ms) {
  const safe = Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : Date.now()
  const date = new Date(safe + CST_OFFSET)
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return {
    key: `${date.getUTCFullYear()}-${month}-${day}`,
    weekday: date.getUTCDay(),
    minute: date.getUTCHours() * 60 + date.getUTCMinutes(),
  }
}

/** 这一毫秒是不是峰价（工作日 + 非节假日 + 落在峰时窗口）。 */
export function isPeakAt (ms) {
  const part = localParts(ms)
  if (part.weekday === 0 || part.weekday === 6) return false
  if (HOLIDAYS.has(part.key)) return false
  return PEAK_WINDOWS.some(([from, to]) => part.minute >= from && part.minute < to)
}

// 下一次峰/谷切换的时刻；按分钟扫描，状态只可能整分钟切换。
function nextSwitchAt (ms) {
  // 2026-11-16 复检：|ms| 超过 JS 安全整数（2^53）时 probe += MINUTE 不再改变数值，
  // 循环会挂死（peakPanelData(±1e21) 实测 rc=124）。导出 API/测试可能传入，先挡掉。
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null
  const current = isPeakAt(ms)
  let probe = Math.floor(ms / MINUTE) * MINUTE + MINUTE
  for (const days of [NEXT_SCAN_DAYS, 32]) {
    const limit = probe + days * DAY
    for (; probe < limit; probe += MINUTE) {
      if (isPeakAt(probe) !== current) return probe
    }
  }
  return null
}

function clockLabel (minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
}

function durationLabel (ms) {
  const total = Math.max(0, Math.floor(ms / MINUTE))
  const hours = Math.floor(total / 60)
  if (hours === 0) return `${total}m`
  const minutes = total % 60
  return minutes === 0 ? `${hours}h` : `${hours}h${String(minutes).padStart(2, '0')}m`
}

function monthDayLabel (ms) {
  const date = new Date(ms + CST_OFFSET)
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`
}

/**
 * 状态条尾部标签：' · 谷价' / ' · 峰价'。
 * 分隔符两侧都留空格，跟正文里的「 · 」保持同一个节奏，别让某个间隔看起来少一格。
 */
export function stripSuffix (ms = Date.now(), locale) {
  const peak = isPeakAt(ms)
  if (EN(locale)) return peak ? ' · peak' : ' · off-peak'
  return peak ? ' · 峰价' : ' · 谷价'
}

/**
 * 状态条图标：谷价用金币、峰价用警示。
 * App 目前不给状态条文字上色，图标形状是唯一能被一眼看出的区分。
 */
export function stripIcon (ms = Date.now()) {
  return isPeakAt(ms) ? 'warning' : 'coin'
}

/** 「峰谷价」面板的数据（文字已按 locale 拼好，视图只做绑定）。 */
export function peakPanelData (ms = Date.now(), locale) {
  const en = EN(locale)
  const peak = isPeakAt(ms)
  const next = nextSwitchAt(ms)
  const part = localParts(ms)
  const holiday = HOLIDAYS.has(part.key)
  const weekend = part.weekday === 0 || part.weekday === 6
  const weekdays = en ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : WEEKDAY_NAMES
  const dayWord = en ? (holiday ? 'holiday' : weekend ? 'weekend' : 'weekday') : (holiday ? '节假日低谷' : weekend ? '周末低谷' : '工作日')

  let nextText = '—'
  if (next !== null) {
    const nextPart = localParts(next)
    const gap = next - ms
    const when = gap < 3 * DAY
      ? `${weekdays[nextPart.weekday]} ${clockLabel(nextPart.minute)}`
      : `${monthDayLabel(next)} ${clockLabel(nextPart.minute)}`
    const target = en ? (peak ? 'off-peak' : 'peak') : (peak ? '转谷价' : '转峰价')
    nextText = gap < DAY
      ? (en ? `${target} in ${durationLabel(gap)} (${clockLabel(nextPart.minute)})` : `距${target} ${durationLabel(gap)}（${clockLabel(nextPart.minute)}）`)
      : (en ? `Next ${target}: ${when}` : `下次${target}：${when}`)
  }

  return {
    rate: peak ? (en ? 'Peak · full price' : '峰价 · 标准价') : (en ? 'Off-peak · half price' : '谷价 · 半价'),
    tone: peak ? 'warn' : 'good',
    // 状态卡片的底色：谷价绿、峰价橙，一眼看出贵不贵。
    bg: peak ? 'orange' : 'green',
    day: `${weekdays[part.weekday]} · ${dayWord}`,
    next: nextText,
  }
}

// 官方定价：中文页按人民币，英文页按美元；谷价＝空闲时段，峰价＝高峰时段。
// 单位都是「每百万 token」。
const PRICE_TABLES = {
  zh: {
    unit: '谷价 / 峰价 · 元 / 百万 token',
    cards: [
      {
        key: 'flash',
        color: 'blue',
        rows: [
          { label: '输入', off: '1', peak: '2' },
          { label: '缓存命中', off: '0.02', peak: '0.04' },
          { label: '输出', off: '4', peak: '8' },
        ],
      },
      {
        key: 'pro',
        color: 'violet',
        rows: [
          { label: '输入', off: '4.5', peak: '9' },
          { label: '缓存命中', off: '0.15', peak: '0.30' },
          { label: '输出', off: '13.5', peak: '27' },
        ],
      },
    ],
  },
  en: {
    unit: 'off-peak / peak · USD per 1M tokens',
    cards: [
      {
        key: 'flash',
        color: 'blue',
        rows: [
          { label: 'Input', off: '0.15', peak: '0.30' },
          { label: 'cache hit', off: '0.003', peak: '0.006' },
          { label: 'Output', off: '0.60', peak: '1.20' },
        ],
      },
      {
        key: 'pro',
        color: 'violet',
        rows: [
          { label: 'Input', off: '0.66', peak: '1.32' },
          { label: 'cache hit', off: '0.022', peak: '0.044' },
          { label: 'Output', off: '1.98', peak: '3.96' },
        ],
      },
    ],
  },
}

/** 价格表：名称在左、价格在右，一行一项，不折行。 */
function priceBlock (card) {
  return {
    type: 'keyValue',
    items: card.rows.map((row) => [row.label, `${row.off} / ${row.peak}`]),
  }
}

/** 「峰谷价」面板的视图（v2：彩色卡片，一屏放完）。 */
export function peakPanelView (caps) {
  const en = EN(caps?.locale)
  const zh = !en
  const table = en ? PRICE_TABLES.en : PRICE_TABLES.zh
  const cards = table.cards.map((card) => ({
    type: 'stack',
    style: { card: 'tinted', background: card.color, padding: 'S', gap: 'S' },
    children: [
      { type: 'text', text: card.key, style: { size: 'subtitle', weight: 'bold', color: card.color } },
      priceBlock(card),
    ],
  }))
  return {
    v: 2,
    type: 'stack',
    style: { gap: 'S' },
    children: [
      {
        type: 'stack',
        style: { card: 'tinted', background: { $: 'data.bg' }, padding: 'S', gap: 'S' },
        children: [
          { type: 'metric', label: zh ? '当前计费' : 'Pricing now', value: { $: 'data.rate' }, tone: { $: 'data.tone' }, caption: { $: 'data.day' } },
          { type: 'text', text: { $: 'data.next' }, style: { size: 'caption', color: 'gray' } },
        ],
      },
      { type: 'text', text: table.unit, style: { size: 'caption', color: 'gray' } },
      ...cards,
      // 尾巴上的说明：缩成一块小灰字，别再拿一个大号蓝色 callout 抢视线。
      {
        type: 'stack',
        style: { card: 'surface', padding: 'S' },
        children: [
          {
            type: 'text',
            text: zh
              ? '峰时只算工作日 09:00–12:00、14:00–18:00，其余时段（含周末和法定节假日）全都半价。节假日按国办 2026–2027 年安排，调休上班的周末仍按低谷算。'
              : 'Peak is weekdays 09:00–12:00 and 14:00–18:00 only; everything else, weekends and public holidays included, is half price. Holidays follow China\u2019s 2026–2027 schedule and make-up working weekends count as off-peak.',
            style: { size: 'caption', color: 'gray' },
          },
        ],
      },
    ],
  }
}
