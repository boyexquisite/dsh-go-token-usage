import { createHash } from 'node:crypto'
import { normalizeUsageEvent, splitModelKey, usableTime } from '../tally.js'
import { isUnder } from './common.js'
import { packClaudeReading, unpackClaudeReading } from './claude.js'

export const readingChecksum = rec => createHash('sha256').update(rec.checksum)
  .update(JSON.stringify([rec.lastTime, rec.responseReadings])).digest('base64url')

// Keep numeric observations in responseIds order, using the existing model
// table and time offsets. Missing counters must remain distinct from zeros.
function readingModels(record) {
  const models = new Set([''])
  for (const day of Object.values(record.models)) {
    for (const key of Object.keys(day)) models.add(splitModelKey(key)[1])
  }
  return [...models]
}

function eventId(source, id) {
  return source === 'antigravity' ? 'antigravity:rid:' + id : id
}

export function saveReadings(record, events) {
  delete record.responseReadings
  delete record.readingChecksum
  if (!events.length || events.length !== record.responseIds.length || events.length !== record.eventCount) return
  const models = new Map(readingModels(record).map((name, i) => [name, i]))
  const readings = []
  for (const [index, event] of events.entries()) {
    if (event.eventId !== eventId(record.source, record.responseIds[index]) || !usableTime(event.timestamp)) return
    const row = [record.lastTime - event.timestamp, models.get(event.model)]
    if (record.source === 'claude') packClaudeReading(event, row)
    else row.push(event.output, event.cacheRead, event.cacheWrite, event.input, event.reasoning)
    readings.push(row)
  }
  record.responseReadings = readings
}

export function readSavedEvents(record) {
  const { responseReadings, responseIds, source, id: sessionId } = record
  if (!Array.isArray(responseReadings) || responseReadings.length !== responseIds?.length) return
  const models = readingModels(record)
  const events = []
  for (const [index, row] of responseReadings.entries()) {
    if (!Array.isArray(row) || (source === 'claude' ? row.length % 2 !== 0 : row.length !== 7)) return
    const [age, modelIndex, output, cacheRead, cacheWrite, input, reasoning] = row
    const timestamp = record.lastTime - age
    const model = models[modelIndex]
    if (model === undefined || !Number.isFinite(age) || !usableTime(timestamp)) return
    const id = eventId(source, responseIds[index])
    const event = source === 'claude'
      ? unpackClaudeReading(row, timestamp, model, sessionId, id)
      : normalizeUsageEvent({
          source, sessionId, eventId: id, provider: source, timestamp, model,
          output, cacheRead, cacheWrite, input, reasoning, cacheCounters: true,
        })
    if (!event || 'rejected' in event || !event.total) return
    events.push(event)
  }
  return events
}

// Optional details must not displace historical totals. Trim older live
// readings first, keeping those from missing files for as long as possible.
export function externalCacheBody(payload, limit, settings) {
  const body = JSON.stringify(payload)
  let extra = Buffer.byteLength(body) - limit
  if (extra <= 0) return body
  const out = { ...payload }
  const candidates = []
  for (const source of ['claude', 'antigravity']) {
    if (!settings[source].enabled) continue
    const bucket = payload[source]
    const files = { ...bucket.files }
    out[source] = { ...bucket, files }
    for (const [file, rec] of Object.entries(files)) {
      if (rec.responseReadings && isUnder(file, [settings[source].dir])) candidates.push({ files, file, rec })
    }
  }
  candidates.sort(({ rec: a }, { rec: b }) => Number(!!a.missing) - Number(!!b.missing) || a.lastTime - b.lastTime)
  for (const { files, file, rec } of candidates) {
    const { responseReadings, readingChecksum, ...rest } = rec
    files[file] = rest
    extra -= Buffer.byteLength(JSON.stringify({ responseReadings, readingChecksum })) - 1
    if (extra <= 0) break
  }
  return JSON.stringify(out)
}
