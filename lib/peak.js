// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const CST_OFFSET = 8 * 60 * MINUTE
// 北京时间下的峰时窗口（分钟数，左闭右开）。
const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]]
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
// 国办发明电〔2025〕7 号、〔2026〕10 号。调休上班的周末仍是谷价。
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

const validLocalTime = (ms) => Number.isFinite(ms) && Math.abs(ms + CST_OFFSET) <= 8.64e15

function localParts (ms) {
  const safe = validLocalTime(ms) ? ms : Date.now()
  const date = new Date(safe + CST_OFFSET)
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return {
    year: date.getUTCFullYear(),
    key: `${date.getUTCFullYear()}-${month}-${day}`,
    weekday: date.getUTCDay(),
    minute: date.getUTCHours() * 60 + date.getUTCMinutes(),
  }
}

const hasCalendar = part => part.year === 2026 || part.year === 2027
const hasPeakHours = part => part.weekday !== 0 && part.weekday !== 6 && !HOLIDAYS.has(part.key)

export function isPeakAt (ms) {
  const part = localParts(ms)
  if (!hasPeakHours(part) || !PEAK_WINDOWS.some(([from, to]) => part.minute >= from && part.minute < to)) return false
  // A weekday inside the peak window might still be a public holiday.
  return hasCalendar(part) ? true : null
}

// UTC+8 没有夏令时。每天只需检查四个时段边界，长假跳过整天。
function nextSwitchAt (ms) {
  if (!validLocalTime(ms)) return null
  const midnight = Math.floor((ms + CST_OFFSET) / DAY) * DAY - CST_OFFSET
  for (let day = 0; day < 32; day++) {
    const start = midnight + day * DAY
    if (!validLocalTime(start)) break
    const part = localParts(start)
    if (!hasCalendar(part)) break
    if (!hasPeakHours(part)) continue
    for (const window of PEAK_WINDOWS) {
      for (const minute of window) {
        const next = start + minute * MINUTE
        if (next > ms) return validLocalTime(next) ? next : null
      }
    }
  }
  return null
}

function clockLabel (minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
}

function durationLabel (ms) {
  if (ms < MINUTE) return '<1m'
  const total = Math.ceil(ms / MINUTE)
  const hours = Math.floor(total / 60)
  if (hours === 0) return `${total}m`
  const minutes = total % 60
  return minutes === 0 ? `${hours}h` : `${hours}h${String(minutes).padStart(2, '0')}m`
}

function monthDayLabel (ms) {
  const date = new Date(ms + CST_OFFSET)
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`
}

export function stripSuffix (ms = Date.now(), locale) {
  const peak = isPeakAt(ms)
  if (peak === null) return ''
  if (EN(locale)) return peak ? ' · peak' : ' · off-peak'
  return peak ? ' · 峰价' : ' · 谷价'
}

export function stripIcon (ms = Date.now()) {
  const peak = isPeakAt(ms)
  return peak === null ? 'chart' : peak ? 'warning' : 'coin'
}

export function peakPanelData (ms = Date.now(), locale) {
  const en = EN(locale)
  const peak = isPeakAt(ms)
  const next = nextSwitchAt(ms)
  const part = localParts(ms)
  const holiday = HOLIDAYS.has(part.key)
  const weekend = part.weekday === 0 || part.weekday === 6
  const weekdays = en ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : WEEKDAY_NAMES
  let dayWord = ''
  if (holiday) dayWord = en ? 'holiday' : '节假日低谷'
  else if (weekend) dayWord = en ? 'weekend' : '周末低谷'
  else if (hasCalendar(part)) dayWord = en ? 'weekday' : '工作日'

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

  const status = peak === null
    ? { rate: en ? 'Check current rate' : '时段待确认', tone: 'muted', bg: 'gray' }
    : peak
      ? { rate: en ? 'Peak · full price' : '峰价 · 标准价', tone: 'warn', bg: 'orange' }
      : { rate: en ? 'Off-peak · half price' : '谷价 · 半价', tone: 'good', bg: 'green' }
  return {
    ...status,
    day: [weekdays[part.weekday], dayWord, en ? 'UTC+8' : '北京时间',
      hasCalendar(part) ? '' : (en ? 'Holiday dates unavailable' : '节假日表未更新')].filter(Boolean).join(' · '),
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
          { label: '未命中输入', off: '1', peak: '2' },
          { label: '缓存命中', off: '0.02', peak: '0.04' },
          { label: '输出', off: '4', peak: '8' },
        ],
      },
      {
        key: 'pro',
        color: 'violet',
        rows: [
          { label: '未命中输入', off: '4.5', peak: '9' },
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
          { label: 'Cache miss', off: '0.15', peak: '0.30' },
          { label: 'Cache hit', off: '0.003', peak: '0.006' },
          { label: 'Output', off: '0.60', peak: '1.20' },
        ],
      },
      {
        key: 'pro',
        color: 'violet',
        rows: [
          { label: 'Cache miss', off: '0.66', peak: '1.32' },
          { label: 'Cache hit', off: '0.022', peak: '0.044' },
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
          { type: 'metric', label: zh ? 'DeepSeek API 峰谷价' : 'DeepSeek API pricing', value: { $: 'data.rate' }, tone: { $: 'data.tone' }, caption: { $: 'data.day' } },
          { type: 'text', text: { $: 'data.next' }, style: { size: 'caption', color: 'gray' } },
        ],
      },
      { type: 'text', text: table.unit, style: { size: 'caption', color: 'gray' } },
      ...cards,
      {
        type: 'stack',
        style: { card: 'surface', padding: 'S' },
        children: [
          {
            type: 'text',
            text: zh
              ? 'DeepSeek API 按北京时间计价。周一至周五 09:00–12:00、14:00–18:00 是峰时，其余时段半价。周末和中国法定节假日全天半价，含调休上班的周末。节假日表覆盖 2026–2027 年。'
              : 'DeepSeek API peak hours are 09:00–12:00 and 14:00–18:00 Beijing time, Monday to Friday. All other hours are half price, including weekends and Chinese public holidays. The holiday calendar covers 2026–2027.',
            style: { size: 'caption', color: 'gray' },
          },
        ],
      },
    ],
  }
}
