import { setImmediate as yieldToHost } from 'node:timers/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { badCounter, isPlainObject, normalizeUsageEvent, splitModelKey, usableTime } from '../tally.js'
import { emptyExternalRecord, foldExternalEvents, parseTimestamp, resolveSourceDir, streamTextLines } from './common.js'

export const CLAUDE_PARSER_VERSION = 4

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

function digest(value, primary = false) {
  if (typeof value !== 'string' || !value.trim()) return ''
  return createHash('sha256').update(value.trim()).digest(primary ? 'hex' : 'base64url')
}

// Keep response IDs compatible with existing caches. Secondary digests use
// base64url to fit more history without truncating the hashes.
const originalId = hash => Buffer.from(hash, 'base64url').toString('hex')

function responseKey(row, groups, weak) {
  const message = digest(row.message.id, true)
  const request = digest(row.requestId)
  const uuid = digest(row.uuid)
  if (!request && !uuid) return message
  if (message) {
    const k = message + ':' + request
    let group = groups.get(k)
    if (!group) groups.set(k, group = { message, request, blocks: new Set() })
    if (uuid) group.blocks.add(uuid)
    return message
  }
  const k = request + ':' + uuid
  if (!weak.has(k)) weak.set(k, ['', request, uuid])
  return weak.get(k)
}

// A positive slot refers to a counted response and a negative one to a
// skipped copy. An unbilled zero-only block still needs its full digest.
function messageId(record, slot) {
  if (typeof slot !== 'number') return slot
  return slot > 0 ? record.responseIds[slot - 1] : record.skippedResponseIds[-slot - 1]
}

export function indexClaudeKeys(record, before = record) {
  if (!before.claudeKeys) return
  const slots = new Map()
  record.responseIds.forEach((id, i) => slots.set(id, i + 1))
  record.skippedResponseIds.forEach((id, i) => slots.set(id, -i - 1))
  record.claudeKeys = before.claudeKeys.map(key => {
    if (!key[0]) return key
    const id = messageId(before, key[0])
    const slot = slots.get(id) ?? id
    return key[0] === slot ? key : [slot, ...key.slice(1)]
  })
}

function associate(map, key, value) {
  if (!key || !value) return
  map.set(key, map.has(key) && map.get(key) !== value ? '' : value)
}

// Stream blocks and copies can drop message.id or requestId. Only build
// cross-file lookups for IDs that actually occur on incomplete blocks.
export function claudeResolver(records) {
  const requests = new Map(), blocks = new Map(), parents = new Map()
  const wanted = new Set()
  for (const rec of records) {
    for (const [msg, req, uuid] of rec.claudeKeys ?? []) {
      if (msg) continue
      if (req) wanted.add(req)
      if (uuid) wanted.add(uuid)
      associate(parents, uuid, req)
    }
  }
  for (const rec of records) {
    for (const key of rec.claudeKeys ?? []) {
      if (!key[0]) continue
      const msg = messageId(rec, key[0])
      const req = key[1]
      if (wanted.has(req)) associate(requests, req, msg)
      for (let i = 2; i < key.length; i++) {
        if (wanted.has(key[i])) associate(blocks, key[i], msg)
      }
    }
  }
  for (const [uuid, req] of parents) associate(requests, req, blocks.get(uuid))
  return ([, req, uuid]) => {
    const parent = req || parents.get(uuid)
    const message = requests.get(parent)
    const direct = blocks.get(uuid)
    // A block ID can distinguish two messages sharing one request.
    if (direct) return message && direct !== message ? '' : direct
    return message ?? (direct === '' || parent === '' ? '' : originalId(parent || uuid))
  }
}

export function claudeNeedsRelink(record, resolve) {
  return record.claudeKeys?.some(key => !key[0] && key[3] !== resolve(key))
}

// A one-to-one rename preserves the existing counters, even for missing
// logs. A split or a merge needs the original block boundaries.
export function relinkClaude({ record, events = [] }, resolve) {
  const ids = new Map(), keys = []
  for (const key of record.claudeKeys) {
    const msg = messageId(record, key[0])
    const id = msg || key[3] || originalId(key[1] || key[2])
    const next = msg || resolve(key)
    if (!next || (!msg && !key[3]) || (ids.has(id) && ids.get(id) !== next)) return
    ids.set(id, next)
    keys.push(key[0] ? key : ['', key[1], key[2], next])
  }
  const rename = id => ids.get(id) ?? id
  const all = [...record.responseIds, ...record.skippedResponseIds]
  if (ids.size !== new Set(ids.values()).size || all.length !== new Set(all.map(rename)).size) return
  const updated = {
    ...record, claudeKeys: keys, responseIds: record.responseIds.map(rename),
    skippedResponseIds: record.skippedResponseIds.map(rename),
    fragments: record.fragments?.map(([id, ...rest]) => [rename(id), ...rest]),
  }
  if (incomplete.has(record)) incomplete.add(updated)
  const remapped = events.map(event => {
    const eventId = rename(event.eventId)
    if (eventId === event.eventId) return event
    const copy = { ...event, eventId }
    if (snapshots.has(event)) snapshots.set(copy, snapshots.get(event))
    return copy
  })
  return { record: updated, events: remapped }
}

// The per-TTL counters partition the top-level write count. Some exports
// keep just the breakdown. Never add both to the same request.
function creationTokens(usage) {
  if (usage.cache_creation_input_tokens != null) return usage.cache_creation_input_tokens
  if (usage.cache_creation == null) return undefined
  if (!isPlainObject(usage.cache_creation)) return NaN
  const { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour } = usage.cache_creation
  if (badCounter(five) || badCounter(hour)) return NaN
  if (five == null && hour == null) return undefined
  return (five ?? 0) + (hour ?? 0)
}

// A block can update only output. Its newer timestamp must not be assigned
// to older input fields. Keep the origin of each field until deduplication.
const fields = ['output', 'cacheRead', 'cacheWrite', 'input', 'model']
const snapshots = new WeakMap()

// Only an otherwise valid record can lose its warning when another
// snapshot supplies missing counters. Syntax and timing errors stay visible.
const incomplete = new WeakSet()
export const missingClaudeInput = record => incomplete.has(record)

export function checkClaudeInputs(record, events) {
  if (record.partial) return
  for (const event of events) {
    const entry = snapshots.get(event)
    if (entry?.cacheRead == null || entry.input != null) continue
    record.partial = true
    incomplete.add(record)
    break
  }
}

function later(a, b) {
  for (const key of ['timestamp', ...fields]) {
    const left = a[key] ?? -1, right = b[key] ?? -1
    if (left !== right) return left > right ? a : b
  }
  return a
}

function snapshot(a, b) {
  if (!a) return b
  const origins = {}
  const result = { timestamp: Math.max(a.timestamp || 0, b.timestamp || 0), origins }
  for (const field of fields) {
    const left = a.origins?.[field] ?? a
    const right = b.origins?.[field] ?? b
    const origin = left[field] == null ? right : right[field] == null ? left : later(left, right)
    if (origin[field] != null) {
      result[field] = origin[field]
      origins[field] = origin
    }
  }
  return result
}

function claudeEvent(entry, sessionId, eventId) {
  const event = normalizeUsageEvent({
    ...entry, source: 'claude', sessionId, eventId, provider: 'claude',
    cacheCounters: entry.cacheRead != null && entry.input != null,
  })
  if (event && !('rejected' in event) && (entry.origins || fields.some(key => entry[key] == null))) {
    snapshots.set(event, entry)
  }
  return event
}

// A log can rotate between input and output blocks. Keep the numeric
// observations in responseIds order, sharing the record's model names.
function readingModels(record) {
  const models = new Set([''])
  for (const day of Object.values(record.models)) {
    for (const key of Object.keys(day)) models.add(splitModelKey(key)[1])
  }
  return [...models]
}

export function saveClaudeReadings(record, events) {
  delete record.claudeReadings
  if (!events.length || events.length !== record.responseIds.length || events.length !== record.eventCount) return
  const models = new Map(readingModels(record).map((name, i) => [name, i]))
  const readings = []
  for (const [index, event] of events.entries()) {
    if (event.eventId !== record.responseIds[index] || !usableTime(event.timestamp)) return
    const entry = snapshots.get(event) ?? event
    const row = [record.lastTime - event.timestamp, models.get(event.model), entry.output ?? null,
      entry.cacheRead ?? null, entry.cacheWrite ?? null, entry.input ?? null]
    // Preserve individual field times only for a response spanning several blocks.
    if (entry.origins) {
      for (const [i, key] of fields.entries()) {
        const time = entry.origins[key]?.timestamp
        if (time != null && time !== entry.timestamp) row.push(i, entry.timestamp - time)
      }
    }
    readings.push(row)
  }
  record.claudeReadings = readings
}

export function readClaudeEvents(record) {
  if (!record.claudeReadings || record.claudeReadings.length !== record.responseIds.length) return
  const models = readingModels(record)
  const events = []
  for (const [index, row] of record.claudeReadings.entries()) {
    const [age, modelIndex, output, cacheRead, cacheWrite, input] = row
    const timestamp = record.lastTime - age
    const model = models[modelIndex]
    if (model === undefined || !Number.isFinite(age) || !usableTime(timestamp)) return
    const entry = { timestamp, model: model || undefined, output, cacheRead, cacheWrite, input, origins: {} }
    for (let i = 6; i < row.length; i += 2) {
      const key = fields[row[i]], time = timestamp - row[i + 1]
      if (!key || (time !== 0 && !usableTime(time))) return
      entry.origins[key] = { timestamp: time, [key]: entry[key] }
    }
    const event = claudeEvent(entry, record.id, record.responseIds[index])
    if (!event || 'rejected' in event || !event.total) return
    events.push(event)
  }
  return events
}

export function mergeClaudeSnapshots(a, b, owner) {
  if (a.eventId !== b.eventId) return owner
  const left = snapshots.get(a) ?? a, right = snapshots.get(b) ?? b
  const event = claudeEvent(snapshot(left, right), owner.sessionId, owner.eventId)
  return event && !('rejected' in event) && event.total > 0 ? event : owner
}

// A skipped copy may be the sole source of a later counter. Keep only
// matching response digests, numeric fields and their observation times.
export function claudeFragments(event, winner) {
  const row = snapshots.get(event) ?? event
  const merged = snapshots.get(winner.retained ?? winner.event)
  const raw = snapshots.get(winner.raw) ?? winner.raw
  const parts = []
  if (!merged) return parts
  for (const key of fields) {
    if (key === 'model' || row[key] == null) continue
    const origin = row.origins?.[key] ?? row
    const chosen = merged.origins?.[key] ?? merged
    // A retained owner can be restored from its old file after this
    // contributor vanishes. Match the persisted field by value and time.
    const used = winner.retained
      ? row[key] === merged[key] && chosen.timestamp === origin.timestamp
      : merged[key] !== raw[key] && origin === chosen
    if (used) parts.push([event.eventId, key, origin.timestamp || origin.observedAt || 0, row[key]])
  }
  return parts
}

export function restoreClaudeFragments(event, parts) {
  let entry = snapshots.get(event) ?? event
  for (const [, key, timestamp, value] of parts) {
    if (!fields.includes(key) || key === 'model' || !usableTime(timestamp) || value == null || badCounter(value)) continue
    if (value === 0 && entry[key] != null) continue
    entry = snapshot(entry, value ? { timestamp, [key]: value } : { timestamp: 0, observedAt: timestamp, [key]: 0 })
  }
  if (entry === (snapshots.get(event) ?? event)) return event
  const merged = claudeEvent(entry, event.sessionId, event.eventId)
  return merged && !('rejected' in merged) && merged.total >= event.total ? merged : event
}

export async function parseClaudeLog(file, options = {}) {
  const rootDir = options.rootDir ?? path.dirname(file)
  const rec = emptyExternalRecord('claude')
  rec.parserVersion = CLAUDE_PARSER_VERSION
  // Subagent logs may share their parent's sessionId but contain distinct calls.
  rec.id = path.relative(rootDir, file)
  rec.provider = 'claude'
  const groups = new Map(), weak = new Map()
  const byResponse = new Map()
  const zeroes = new Map()
  const repeats = new Map()
  let lineNumber = 0
  let firstLine = true
  let valid = false
  for await (let line of streamTextLines(file, {
    rootDir,
    maxLogBytes: options.maxLogBytes ?? 128 * 1024 * 1024,
    maxLineBytes: options.maxLineBytes,
    maxLines: options.maxLines,
    signal: options.signal,
    onOversizedLine: () => { rec.partial = true },
  })) {
    lineNumber++
    if (firstLine) {
      firstLine = false
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1)
    }
    const trimmed = line.trim()
    if (!trimmed) continue
    // Fast path: skip non-assistant / non-usage lines (large tool outputs, snapshots)
    // without allocating parsed objects, while still flagging truncated/non-object lines.
    if (valid && (!trimmed.includes('"assistant"') || !trimmed.includes('"usage"')) && !trimmed.includes('\\u')) {
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) rec.partial = true
      continue
    }
    let row
    try {
      row = JSON.parse(trimmed)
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
    const timestamp = parseTimestamp(row.timestamp)
    if (!usableTime(timestamp)) rec.partial = true
    const entry = {
      timestamp, model: typeof model === 'string' && model.trim() ? model.trim() : undefined,
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheRead: usage.cache_read_input_tokens,
      cacheWrite: creationTokens(usage),
    }
    const counters = [entry.input, entry.output, entry.cacheRead, entry.cacheWrite]
    if (counters.some(badCounter)) {
      rec.partial = true
      continue
    }
    const key = responseKey(row, groups, weak)
    if (!counters.some(n => n > 0)) {
      // An unbilled block can confirm a zero, but cannot cancel usage
      // or move a response to a different day.
      if (key && usableTime(timestamp) && (entry.input === 0 || entry.cacheRead === 0)) {
        const hints = zeroes.get(key) ?? {}
        if (entry.input === 0) hints.input = timestamp
        if (entry.cacheRead === 0) hints.cacheRead = timestamp
        zeroes.set(key, hints)
      }
      continue
    }
    let id = key
    if (!id && usableTime(timestamp)) {
      // A copied, timestamped row has the same digest. Repeated rows in one
      // log are still separate calls. No message text goes into the index.
      const digest = createHash('sha256').update(trimmed).digest('hex')
      const occurrence = (repeats.get(digest) ?? 0) + 1
      repeats.set(digest, occurrence)
      id = 'row:' + digest + ':' + occurrence
    }
    if (!id) id = 'line:' + lineNumber
    const next = snapshot(byResponse.get(id), entry)
    const sum = (next.input ?? 0) + (next.output ?? 0) + (next.cacheRead ?? 0) + (next.cacheWrite ?? 0)
    if (Number.isSafeInteger(sum)) byResponse.set(id, next)
    else rec.partial = true
  }
  if (!valid) throw new Error('claude: corrupt log file')
  let processed = 0
  if (groups.size || weak.size) {
    rec.claudeKeys = []
    for (const { message, request, blocks } of groups.values()) rec.claudeKeys.push([message, request, ...blocks])
    for (const key of weak.values()) rec.claudeKeys.push(key)
  }
  if (weak.size) {
    const resolve = options.claudeResolve ?? claudeResolver([rec])
    for (const key of weak.values()) {
      if (++processed % 2048 === 0) {
        await yieldToHost()
        options.signal?.throwIfAborted()
      }
      key[3] = resolve(key)
      if (!key[3]) rec.partial = true
      const id = key[3] || originalId(key[1] || key[2])
      const entry = byResponse.get(key)
      if (entry) {
        byResponse.delete(key)
        byResponse.set(id, snapshot(byResponse.get(id), entry))
      }
      if (zeroes.has(key)) {
        const merged = zeroes.get(id) ?? {}
        for (const [field, time] of Object.entries(zeroes.get(key))) merged[field] = Math.max(merged[field] ?? 0, time)
        zeroes.delete(key)
        zeroes.set(id, merged)
      }
    }
  }
  for (const [id, hints] of zeroes) {
    if (++processed % 2048 === 0) {
      await yieldToHost()
      options.signal?.throwIfAborted()
    }
    let entry = byResponse.get(id)
    for (const [key, timestamp] of Object.entries(hints)) {
      if (!entry) (rec.fragments ??= []).push([id, key, timestamp, 0])
      else if (entry[key] == null) entry = snapshot(entry, { timestamp: 0, observedAt: timestamp, [key]: 0 })
    }
    if (entry) byResponse.set(id, entry)
  }
  const events = []
  for (const [id, entry] of byResponse) {
    if (++processed % 2048 === 0) {
      await yieldToHost()
      options.signal?.throwIfAborted()
    }
    const event = claudeEvent(entry, rec.id, id)
    if (!event || 'rejected' in event) {
      rec.partial = true
      continue
    }
    rec.rawEventCount++
    rec.rawTokens += event.total
    if (!id.startsWith('line:')) {
      if (options.skipResponseIds?.has(id)) {
        rec.skippedResponseIds.push(id)
        continue
      }
      rec.responseIds.push(id)
    }
    events.push(event)
  }
  indexClaudeKeys(rec)
  await foldExternalEvents(rec, events, options.fallbackTime, options.signal)
  checkClaudeInputs(rec, events)
  return { record: rec, events }
}
