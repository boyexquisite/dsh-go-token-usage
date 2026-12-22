// Multi-client token usage ledger.
//
// Primary source (always enabled): DSH session logs under `$DSH_HOME/sessions`,
// cached in `$DSH_HOME/cache/dsh-go-token-usage/index.json` (format v11, unchanged),
// plus live provisional accounting via `noteLive` / `noteRetryStarted`.
//
// Optional external sources (opt-in with explicit scope disclosure):
// - Codex CLI (`~/.codex/sessions/**/*.jsonl`, respects `CODEX_HOME`)
// - Antigravity CLI (`~/.gemini/antigravity-cli/conversations/*.db`, respects `ANTIGRAVITY_APP_DATA_DIR`)
// External source config lives in `external-config.json` and incremental caches
// live in `external-index.json` so DSH's own index.json stays 100% compatible.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  addTotals,
  bucketsEqual,
  dayKey,
  emptyTotals,
  EXTERNAL_SOURCE_IDS,
  isPlainObject,
  isSourceId,
  lastDays,
  modelKey,
  promptTokens,
  SOURCE_IDS,
  splitModelKey,
  sumDays,
  totalTokens,
  usableTime,
} from './tally.js'
import { isPseudoFsPath, resolveHome } from './exec.js'
import {
  compareExternalCopies,
  currentTzOffset,
  isUnder,
  NO_TZ,
  probeDirectory,
  restoreExternalRecord,
} from './sources/common.js'
import {
  byCompleteness,
  compareCopies,
  discoverDshSessionFiles,
  normalizeSessionId,
  parseDshSessionLog,
  restorePending,
  restoreRecord,
  settlementTimeOf,
  slotKey,
} from './sources/dsh.js'
import { discoverCodexFiles, parseCodexLog, resolveCodexDir } from './sources/codex.js'
import { discoverAntigravityDbs, hasBuiltinSqlite, parseAntigravityDb, resolveAntigravityDir } from './sources/antigravity.js'

export { normalizeSessionId }

// v11 gives every retry slot a monotonic opened/consumed position. Older writers
// see the newer version and leave it alone instead of resurrecting stale markers.
const INDEX_VERSION = 11
const EXTERNAL_INDEX_VERSION = 1
const EXTERNAL_CONFIG_VERSION = 1
const SAVE_DEBOUNCE_MS = 4000
const SAVE_LOCK_WAIT_MS = 1500
const SAVE_LOCK_RETRY_MS = 25
const SAVE_LOCK_DISPOSE_WAIT_MS = 250
const SAVE_LOCK_STALE_MS = 60_000
const SAVE_LOCK_ANCIENT_MS = 30 * 60_000

/**
 * Composite lock file identity (`dev:ino:birthtimeNs`): protects against inode reuse
 * when a stale lock is reclaimed and another process recreates the same filename.
 */
const lockIdOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeNs}`

const totalCalls = (days) => {
  let calls = 0
  for (const bucket of days.values()) calls += bucket.calls
  return calls
}

const sumCacheCalls = (cacheDays) => {
  let calls = 0
  for (const count of cacheDays.values()) calls += count
  return calls
}

const emptyAgg = () => ({
  days: new Map(),
  modelsByDay: new Map(),
  cacheDays: new Map(),
  cachePromptDays: new Map(),
  cacheUnknownDays: new Map(),
  allCalls: 0,
  allCacheCalls: 0,
  allCacheUnknown: 0,
})

const clearAgg = (agg) => {
  agg.days.clear()
  agg.modelsByDay.clear()
  agg.cacheDays.clear()
  agg.cachePromptDays.clear()
  agg.cacheUnknownDays.clear()
  agg.allCalls = 0
  agg.allCacheCalls = 0
  agg.allCacheUnknown = 0
}

const liveTotals = (usage) => {
  if (!isPlainObject(usage)) return undefined
  const totals = emptyTotals()
  for (const key of Object.keys(totals)) {
    const value = usage[key]
    if (!Number.isSafeInteger(value) || value < 0) return undefined
    totals[key] = value
  }
  return totals.calls >= 1 ? totals : undefined
}

const procStartTick = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const tick = Number.parseInt(fields[19], 10)
    return Number.isInteger(tick) ? tick : undefined
  } catch {
    return undefined
  }
}

const PROCESS_START_TICK = procStartTick(process.pid) ?? 0

const processAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const readLockOwner = (lockFile) => {
  try {
    const text = fs.readFileSync(lockFile, 'utf8')
    const [pid, start] = text.trim().split(/\s+/)
    const value = Number.parseInt(pid, 10)
    if (!Number.isInteger(value) || value <= 0) return undefined
    const tick = Number.parseInt(start, 10)
    return { pid: value, tick: Number.isInteger(tick) ? tick : 0 }
  } catch {
    return undefined
  }
}

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* wait */ }
  }
}

const mergeRecords = (mine, disk) => {
  const other = isPlainObject(disk) && isPlainObject(disk.files) ? disk.files : {}
  const out = {}
  for (const [file, raw] of Object.entries(other)) if (isPlainObject(raw)) out[file] = raw
  for (const [file, rec] of Object.entries(mine ?? {})) {
    const raw = out[file]
    if (raw === undefined) {
      out[file] = rec
      continue
    }
    const knownSeq = Number.isInteger(raw.lastSeq) ? raw.lastSeq : -1
    if (knownSeq > (rec.lastSeq ?? -1) && restoreRecord(raw) !== undefined) continue
    out[file] = rec
  }
  return out
}

const mergeExternalRecords = (source, mine, diskFiles) => {
  const other = isPlainObject(diskFiles) ? diskFiles : {}
  const out = {}
  for (const [file, raw] of Object.entries(other)) if (isPlainObject(raw)) out[file] = raw
  for (const [file, rec] of Object.entries(mine ?? {})) {
    const raw = out[file]
    if (raw === undefined) {
      out[file] = rec
      continue
    }
    const otherEvents = Number.isInteger(raw.eventCount) ? raw.eventCount : 0
    const myEvents = Number.isInteger(rec.eventCount) ? rec.eventCount : 0
    if (otherEvents > myEvents && restoreExternalRecord(source, raw) !== undefined) continue
    out[file] = rec
  }
  return out
}

const mergeSlots = (live, disk, pending, retries) => {
  const out = {}
  const current = (id, state) => state.closed !== true || (retries.closed[id] ?? []).includes(slotKey(state.turn, state.step))
  const position = (id, state) => Number.isInteger(state.seq) ? state.seq
    : state.closed === true ? retries.marks[id]?.[slotKey(state.turn, state.step)]?.[0] ?? -1 : -1
  for (const [id, state] of Object.entries(isPlainObject(disk) ? disk : {})) {
    const list = Array.isArray(pending?.[id]) ? pending[id] : []
    if (list.length === 0) continue
    if (!isPlainObject(state) || !current(id, state)) continue
    if (Number.isInteger(state.seq) && !list.some((entry) => entry.seq === state.seq)) continue
    out[id] = state
  }
  for (const [id, state] of Object.entries(live ?? {})) {
    if (!isPlainObject(state) || !current(id, state)) continue
    if (Number.isInteger(state.seq) && !(pending[id] ?? []).some((entry) => entry.seq === state.seq)) continue
    if (out[id] === undefined || position(id, state) >= position(id, out[id])) out[id] = state
  }
  return out
}

const mergeRetryMarks = (disk, mine = new Map()) => {
  const all = new Map()
  const put = (id, key, opened, consumed) => {
    if (typeof id !== 'string' || id === '' || typeof key !== 'string' || key === '') return
    if (!Number.isFinite(opened) || !Number.isFinite(consumed) || opened < -0.5 || consumed < -1) return
    let slots = all.get(id)
    if (slots === undefined) all.set(id, (slots = new Map()))
    const old = slots.get(key) ?? [-0.5, -1]
    slots.set(key, [Math.max(old[0], opened), Math.max(old[1], consumed)])
  }
  if (isPlainObject(disk?.retryMarks)) {
    for (const [id, slots] of Object.entries(disk.retryMarks)) {
      if (!isPlainObject(slots)) continue
      for (const [key, value] of Object.entries(slots)) {
        if (Array.isArray(value) && value.length === 2) put(id, key, value[0], value[1])
      }
    }
  } else if (isPlainObject(disk?.closedSlots)) {
    for (const [id, keys] of Object.entries(disk.closedSlots)) {
      if (Array.isArray(keys)) for (const key of keys) put(id, key, -0.5, -1)
    }
  }
  for (const [id, slots] of mine) {
    for (const [key, value] of slots) put(id, key, value[0], value[1])
  }
  const marks = Object.create(null)
  const closed = Object.create(null)
  for (const [id, slots] of all) {
    const entries = Object.create(null)
    const active = []
    for (const [key, value] of slots) {
      entries[key] = value
      if (value[0] > value[1]) active.push(key)
    }
    marks[id] = entries
    if (active.length > 0) closed[id] = active
  }
  return { marks, closed }
}

const mergePending = (mine, disk, settledSeq = new Map()) => {
  const other = isPlainObject(disk) && isPlainObject(disk.pending) ? disk.pending : {}
  const out = {}
  const ids = new Set([...Object.keys(other), ...Object.keys(mine ?? {})])
  for (const id of ids) {
    const byPosition = new Map()
    const settled = settledSeq.get(id) ?? -1
    for (const [list, own] of [[other[id], false], [mine?.[id], true]]) {
      if (!Array.isArray(list)) continue
      for (const entry of list) {
        const restored = own ? restorePending(entry) : entry
        const seq = restored?.seq
        if (restored === undefined || !Number.isInteger(seq)) continue
        if (seq <= settled) continue
        byPosition.set(seq, restored)
      }
    }
    const list = [...byPosition.values()].sort((a, b) => a.seq - b.seq)
    if (list.length > 0) out[id] = list
  }
  return out
}

/** Parse env `DSH_TOKEN_USAGE_SOURCES` into enabled flags, or null when unset. */
function parseEnvExternalSources(env = process.env) {
  const raw = typeof env?.DSH_TOKEN_USAGE_SOURCES === 'string' ? env.DSH_TOKEN_USAGE_SOURCES.trim().toLowerCase() : ''
  if (raw === '') return null
  if (raw === 'none' || raw === 'off' || raw === 'false' || raw === '0' || raw === 'dsh') {
    return { consent: 'declined', codex: false, antigravity: false }
  }
  if (raw === 'all' || raw === 'true' || raw === '1') {
    return { consent: 'granted', codex: true, antigravity: true }
  }
  const parts = new Set(raw.split(/[\s,]+/).filter(Boolean))
  const codex = parts.has('codex')
  const antigravity = parts.has('antigravity') || parts.has('agy')
  return { consent: codex || antigravity ? 'granted' : 'declined', codex, antigravity }
}

function emptyExternalRuntimeState(source, dir) {
  return {
    source,
    dir,
    records: new Map(),
    ignored: new Map(),
    failed: new Map(),
    unavailable: [],
    scannedAt: 0,
    parsedFiles: 0,
    logFiles: 0,
    discoveredFiles: 0,
    rootMissing: false,
    rootError: false,
    scanErrors: 0,
    emptyLogs: 0,
    oversizedLogs: 0,
    errorCode: '',
    cacheDamaged: false,
    cacheDropped: 0,
  }
}

export class UsageLedger {
  /**
   * @param {{
   *   home?: string, now?: () => number, maxLogBytes?: number, maxLineBytes?: number,
   *   maxDecodedBytes?: number, maxLines?: number, maxCacheBytes?: number, maxDbBytes?: number,
   *   saveDebounceMs?: number, dirCache?: boolean,
   *   externalSources?: boolean | 'all' | 'none' | {
   *     codex?: boolean | { enabled?: boolean, dir?: string, home?: string },
   *     antigravity?: boolean | { enabled?: boolean, dir?: string, home?: string },
   *   },
   *   codexDir?: string, codexHome?: string,
   *   antigravityDir?: string, antigravityHome?: string,
   *   env?: Record<string, string | undefined>,
   * }} [options]
   */
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now())
    this.env = options.env ?? process.env
    this.home = resolveHome(options.home)
    this.dir = path.join(this.home, 'cache', 'dsh-go-token-usage')
    this.file = path.join(this.dir, 'index.json')
    this.externalCacheFile = path.join(this.dir, 'external-index.json')
    this.externalConfigFile = path.join(this.dir, 'external-config.json')

    // ── DSH source state ───────────────────────────────────────────────────
    /** @type {Map<string, any>} */
    this.records = new Map()
    /** @type {Map<string, Array<{ seq: number, time: number, totals: any, model: string, provider?: string, turn?: number, step?: number, cacheCounters?: boolean, void?: boolean, independent?: boolean }>>} */
    this.pending = new Map()
    /** @type {Map<string, { turn?: number, step?: number, entry?: any, closed?: boolean }>} */
    this.liveLast = new Map()
    /** @type {Map<string, any>} */
    this.slotById = new Map()
    /** @type {Map<string, Set<string>>} */
    this.closedSlots = new Map()
    /** @type {Map<string, Map<string, [number, number]>>} */
    this.retryMarks = new Map()

    // ── Combined ("all") aggregates — kept on top-level properties for full
    // compatibility with existing tests and incremental warm-scan sentinels ──
    /** @type {Map<string, any>} */
    this.days = new Map()
    /** @type {Map<string, any>} DSH per-session totals (always DSH-only semantics) */
    this.sessions = new Map()
    /** @type {Map<string, Map<string, number>>} */
    this.modelsByDay = new Map()
    /** @type {Map<string, Map<number, any>>} DSH per-session turns (always DSH-only) */
    this.sessionTurns = new Map()
    this.cacheDays = new Map()
    this.cacheSessions = new Map()
    this.cacheTurns = new Map()
    this.cachePromptDays = new Map()
    this.cachePromptSessions = new Map()
    this.cachePromptTurns = new Map()
    this.cacheUnknownDays = new Map()
    this.cacheUnknownSessions = new Map()
    this.cacheUnknownTurns = new Map()
    this.allCalls = 0
    this.allCacheCalls = 0
    this.allCacheUnknown = 0

    // ── Per-source aggregates ('dsh', 'codex', 'antigravity') ──────────────
    /** @type {Map<import('./tally.js').SourceId, ReturnType<typeof emptyAgg>>} */
    this.sourceAggs = new Map([
      ['dsh', emptyAgg()],
      ['codex', emptyAgg()],
      ['antigravity', emptyAgg()],
    ])

    /** @type {Map<string, any>} */
    this.contribLive = new Map()
    /** @type {Map<string, any>} */
    this.recById = new Map()
    this.scanErrors = 0
    this.emptyLogs = 0
    this.oversizedLogs = 0
    this.cacheDamaged = false
    this.cacheNewer = false
    this.cacheLocked = false
    this.cacheDenied = false
    this.externalCacheNewer = false
    this.savePromise = undefined
    this.maxLogBytes = Number.isFinite(options.maxLogBytes) ? options.maxLogBytes : 128 * 1024 * 1024
    this.maxLineBytes = Number.isFinite(options.maxLineBytes) ? options.maxLineBytes : 32 * 1024 * 1024
    this.maxDecodedBytes = Number.isFinite(options.maxDecodedBytes)
      ? options.maxDecodedBytes : 256 * 1024 * 1024
    this.maxLines = Number.isFinite(options.maxLines) ? options.maxLines : 2_000_000
    this.maxCacheBytes = Number.isFinite(options.maxCacheBytes) ? options.maxCacheBytes : 64 * 1024 * 1024
    this.maxDbBytes = Number.isFinite(options.maxDbBytes) ? options.maxDbBytes : 256 * 1024 * 1024
    this.saveDebounceMs = Number.isFinite(options.saveDebounceMs) && options.saveDebounceMs >= 0
      ? options.saveDebounceMs : SAVE_DEBOUNCE_MS
    this.ignored = new Map()
    this.dirNames = new Map()
    this.dirCacheEnabled = options.dirCache !== false
    this.failed = new Map()
    this.unavailable = []
    this.cacheDropped = 0
    this.loaded = false
    this.scanning = undefined
    this.listeners = new Set()
    this.saveTimer = undefined
    this.scannedAt = 0
    this.parsedFiles = 0
    this.errors = 0
    this.disposed = false
    this.logFiles = 0
    this.rootMissing = false
    this.verifyNote = ''
    /** @type {Record<string, string>} per-filter last verify note */
    this.verifyNotes = {}

    // ── External sources configuration & state ─────────────────────────────
    this.externalConsent = null
    /** @type {Record<'codex' | 'antigravity', { enabled: boolean, dir: string, customDir: string }>} */
    this.externalSettings = {
      codex: { enabled: false, dir: '', customDir: '' },
      antigravity: { enabled: false, dir: '', customDir: '' },
    }
    this.#initExternalSettings(options)
    /** @type {Map<'codex' | 'antigravity', ReturnType<typeof emptyExternalRuntimeState>>} */
    this.external = new Map([
      ['codex', emptyExternalRuntimeState('codex', this.externalSettings.codex.dir)],
      ['antigravity', emptyExternalRuntimeState('antigravity', this.externalSettings.antigravity.dir)],
    ])
    this.externalDirty = false

    this.#load()
    if (this.hasEnabledExternalSources()) {
      this.#loadExternalCache()
      this.#rebuild()
    }
  }

  // ── external source configuration ─────────────────────────────────────────

  #initExternalSettings(options) {
    const extOpt = options.externalSources
    const codexOpt = isPlainObject(extOpt) ? extOpt.codex : undefined
    const agyOpt = isPlainObject(extOpt) ? extOpt.antigravity : undefined

    const explicitCodexDir = (isPlainObject(codexOpt) ? codexOpt.dir : undefined) ?? options.codexDir
    const explicitCodexHome = (isPlainObject(codexOpt) ? codexOpt.home : undefined) ?? options.codexHome
    const explicitAgyDir = (isPlainObject(agyOpt) ? agyOpt.dir : undefined) ?? options.antigravityDir
    const explicitAgyHome = (isPlainObject(agyOpt) ? agyOpt.home : undefined) ?? options.antigravityHome

    // Saved opt-in configuration on disk (only honored when options did not disable externalSources).
    const saved = extOpt === false || extOpt === 'none' ? null : this.#readExternalConfig()

    const savedCodexDir = typeof saved?.sources?.codex?.dir === 'string' ? saved.sources.codex.dir : ''
    const savedAgyDir = typeof saved?.sources?.antigravity?.dir === 'string' ? saved.sources.antigravity.dir : ''

    const codexDir = resolveCodexDir({
      dir: explicitCodexDir || savedCodexDir || undefined,
      home: explicitCodexHome,
      env: this.env,
    })
    const agyDir = resolveAntigravityDir({
      dir: explicitAgyDir || savedAgyDir || undefined,
      home: explicitAgyHome,
      env: this.env,
    })

    this.externalSettings.codex.dir = codexDir
    this.externalSettings.codex.customDir = explicitCodexDir || savedCodexDir || ''
    this.externalSettings.antigravity.dir = agyDir
    this.externalSettings.antigravity.customDir = explicitAgyDir || savedAgyDir || ''

    if (extOpt === false || extOpt === 'none') {
      this.externalConsent = 'declined'
      this.externalSettings.codex.enabled = false
      this.externalSettings.antigravity.enabled = false
      return
    }
    if (extOpt === true || extOpt === 'all') {
      this.externalConsent = 'granted'
      this.externalSettings.codex.enabled = true
      this.externalSettings.antigravity.enabled = true
      return
    }

    const hasExplicitObject = isPlainObject(extOpt)
    const hasExplicitPath = Boolean(explicitCodexDir || explicitCodexHome || explicitAgyDir || explicitAgyHome)
    if (hasExplicitObject || hasExplicitPath) {
      const codexEnabled = typeof codexOpt === 'boolean'
        ? codexOpt
        : isPlainObject(codexOpt)
          ? codexOpt.enabled !== false
          : Boolean(explicitCodexDir || explicitCodexHome)
      const agyEnabled = typeof agyOpt === 'boolean'
        ? agyOpt
        : isPlainObject(agyOpt)
          ? agyOpt.enabled !== false
          : Boolean(explicitAgyDir || explicitAgyHome)
      this.externalSettings.codex.enabled = codexEnabled
      this.externalSettings.antigravity.enabled = agyEnabled
      this.externalConsent = (codexEnabled || agyEnabled) ? 'granted' : 'declined'
      return
    }

    // Next priority: persisted user choice from panel opt-in.
    if (saved !== null) {
      this.externalConsent = saved.consent
      this.externalSettings.codex.enabled = saved.sources?.codex?.enabled === true
      this.externalSettings.antigravity.enabled = saved.sources?.antigravity?.enabled === true
      return
    }

    // Finally: environment variable opt-in (`DSH_TOKEN_USAGE_SOURCES=all|codex,antigravity|none`).
    const fromEnv = parseEnvExternalSources(this.env)
    if (fromEnv !== null) {
      this.externalConsent = fromEnv.consent
      this.externalSettings.codex.enabled = fromEnv.codex
      this.externalSettings.antigravity.enabled = fromEnv.antigravity
    }
  }

  /** Whether at least one external client source (Codex or Antigravity) is enabled. */
  hasEnabledExternalSources() {
    return this.externalSettings.codex.enabled || this.externalSettings.antigravity.enabled
  }

  /** Inspect external source settings + lightweight directory presence detection (no content reads). */
  externalConfig() {
    const codexProbe = probeDirectory(this.externalSettings.codex.dir)
    const agyProbe = probeDirectory(this.externalSettings.antigravity.dir)
    return {
      consent: this.externalConsent,
      anyEnabled: this.hasEnabledExternalSources(),
      anyDetected: codexProbe.exists || agyProbe.exists,
      sources: {
        codex: {
          enabled: this.externalSettings.codex.enabled,
          dir: this.externalSettings.codex.dir,
          detected: codexProbe.exists,
          readable: codexProbe.readable,
        },
        antigravity: {
          enabled: this.externalSettings.antigravity.enabled,
          dir: this.externalSettings.antigravity.dir,
          detected: agyProbe.exists,
          readable: agyProbe.readable,
        },
      },
    }
  }

  /**
   * Enable, disable, or dismiss external sources after user confirmation in the panel.
   * Persists the choice in `external-config.json` (0600 inside `$DSH_HOME`).
   * @param {{ consent?: 'granted' | 'declined' | null, codex?: boolean | { enabled?: boolean, dir?: string }, antigravity?: boolean | { enabled?: boolean, dir?: string } }} patch
   */
  setExternalSources(patch = {}) {
    if (this.disposed) return false
    const hadAny = this.hasEnabledExternalSources()
    if (patch.codex !== undefined) {
      if (typeof patch.codex === 'boolean') this.externalSettings.codex.enabled = patch.codex
      else if (isPlainObject(patch.codex)) {
        if (typeof patch.codex.enabled === 'boolean') this.externalSettings.codex.enabled = patch.codex.enabled
        if (typeof patch.codex.dir === 'string') {
          this.externalSettings.codex.customDir = patch.codex.dir.trim()
          this.externalSettings.codex.dir = resolveCodexDir({
            dir: this.externalSettings.codex.customDir || undefined,
            env: this.env,
          })
          const state = this.external.get('codex')
          if (state) state.dir = this.externalSettings.codex.dir
        }
      }
    }
    if (patch.antigravity !== undefined) {
      if (typeof patch.antigravity === 'boolean') this.externalSettings.antigravity.enabled = patch.antigravity
      else if (isPlainObject(patch.antigravity)) {
        if (typeof patch.antigravity.enabled === 'boolean') this.externalSettings.antigravity.enabled = patch.antigravity.enabled
        if (typeof patch.antigravity.dir === 'string') {
          this.externalSettings.antigravity.customDir = patch.antigravity.dir.trim()
          this.externalSettings.antigravity.dir = resolveAntigravityDir({
            dir: this.externalSettings.antigravity.customDir || undefined,
            env: this.env,
          })
          const state = this.external.get('antigravity')
          if (state) state.dir = this.externalSettings.antigravity.dir
        }
      }
    }
    if (patch.consent !== undefined) {
      this.externalConsent = patch.consent
    } else if (this.hasEnabledExternalSources()) {
      this.externalConsent = 'granted'
    } else {
      this.externalConsent = 'declined'
    }
    if (!hadAny && this.hasEnabledExternalSources()) {
      this.#loadExternalCache()
    }
    this.#writeExternalConfig()
    this.#rebuild()
    this.#emit()
    return true
  }

  // ── public queries (all support optional `source = 'all'`) ────────────────

  /** Today's key in the host's local calendar. */
  today() {
    return dayKey(this.now())
  }

  /** Called by the feed: remember it wants updates; returns an unsubscribe. */
  listen(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Resolve the aggregate store for a source filter ('all' | 'dsh' | 'codex' | 'antigravity'). */
  #aggOf(source = 'all') {
    if (source === 'all' || !isSourceId(source)) {
      return {
        days: this.days,
        modelsByDay: this.modelsByDay,
        cacheDays: this.cacheDays,
        cachePromptDays: this.cachePromptDays,
        cacheUnknownDays: this.cacheUnknownDays,
        allCalls: this.allCalls,
        allCacheCalls: this.allCacheCalls,
        allCacheUnknown: this.allCacheUnknown,
      }
    }
    return this.sourceAggs.get(/** @type {import('./tally.js').SourceId} */ (source)) ?? emptyAgg()
  }

  /** Totals of the `n` local days ending with today. */
  window(n, source = 'all') {
    const agg = this.#aggOf(source)
    return sumDays(agg.days, lastDays(this.today(), n))
  }

  /** Totals of every day the ledger knows for `source`. */
  allTime(source = 'all') {
    const agg = this.#aggOf(source)
    const out = emptyTotals()
    for (const t of agg.days.values()) addTotals(out, t)
    return out
  }

  /** Per-turn totals of one DSH chat (always DSH semantics). */
  sessionTurnsOf(id) {
    if (typeof id !== 'string' || id === '') return new Map()
    return this.sessionTurns.get(normalizeSessionId(id)) ?? new Map()
  }

  /** Totals of one DSH chat, or undefined when the ledger has never seen it (always DSH semantics). */
  session(id) {
    if (typeof id !== 'string' || id === '') return undefined
    return this.sessions.get(normalizeSessionId(id))
  }

  /** How many of the `n` days ending today actually have model calls. */
  coveredDays(n, source = 'all') {
    const agg = this.#aggOf(source)
    let covered = 0
    for (const date of lastDays(this.today(), n)) {
      const bucket = agg.days.get(date)
      if (bucket !== undefined && totalTokens(bucket) > 0) covered += 1
    }
    return covered
  }

  /** Tokens per day for the `n` days ending today, oldest first. */
  dailyValues(n, source = 'all') {
    const agg = this.#aggOf(source)
    const today = this.today()
    return lastDays(today, n).map((date) => totalTokens(agg.days.get(date) ?? emptyTotals()))
  }

  /** Calls counted provisionally (DSH live) but not yet seen in session files. */
  pendingCount() {
    let count = 0
    for (const list of this.pending.values()) for (const entry of list) if (entry.void !== true) count += 1
    return count
  }

  /** Detailed per-client status, explicitly separating not-detected, error, empty, zero, and ok. */
  clientStates() {
    const dshTotals = this.allTime('dsh')
    const dshToday = this.window(1, 'dsh')
    const dshTokens = totalTokens(dshTotals)
    let dshStatus = 'ok'
    if (this.scannedAt === 0 && dshTotals.calls === 0) {
      dshStatus = 'empty'
    } else if (this.rootMissing && dshTotals.calls === 0) {
      dshStatus = 'error'
    } else if (this.scanErrors > 0 && dshTotals.calls === 0) {
      dshStatus = 'error'
    } else if (dshTotals.calls === 0) {
      dshStatus = this.logFiles > 0 ? 'zero' : 'empty'
    } else if (dshTokens === 0) {
      dshStatus = 'zero'
    }

    const dsh = {
      id: 'dsh',
      enabled: true,
      installed: !this.rootMissing,
      dir: path.join(this.home, 'sessions'),
      status: dshStatus,
      scanned: this.scannedAt > 0,
      totals: dshTotals,
      todayTotals: dshToday,
      logFiles: this.logFiles,
      lostFiles: this.#dshLostInfo().lostFiles,
      scanErrors: this.scanErrors,
      unavailableDirs: this.unavailable.length,
      emptyLogs: this.emptyLogs,
      oversizedLogs: this.oversizedLogs,
      errorCode: this.rootMissing ? 'root-missing' : '',
    }

    /** @type {Record<string, any>} */
    const out = { dsh }
    for (const id of EXTERNAL_SOURCE_IDS) {
      const cfg = this.externalSettings[id]
      const rt = this.external.get(id)
      const totals = this.allTime(id)
      const todayTotals = this.window(1, id)
      const tokens = totalTokens(totals)
      const lost = this.#externalLostInfo(id)
      const probe = probeDirectory(cfg.dir)
      const hasHistory = totals.calls > 0 || lost.lostFiles > 0 || (rt?.records.size ?? 0) > 0
      const installed = rt && rt.scannedAt > 0 ? (!rt.rootMissing) : probe.exists

      let status
      if (!cfg.enabled) {
        status = 'disabled'
      } else if (rt?.errorCode === 'NO_SQLITE') {
        status = 'error'
      } else if (rt && rt.scannedAt > 0) {
        if (rt.rootMissing && !hasHistory) {
          status = 'not-detected'
        } else if ((rt.rootError || rt.scanErrors > 0) && totals.calls === 0) {
          status = 'error'
        } else if (totals.calls === 0) {
          status = rt.discoveredFiles > 0 ? 'zero' : 'empty'
        } else if (tokens === 0) {
          status = 'zero'
        } else {
          status = 'ok'
        }
      } else if (!probe.exists && !hasHistory) {
        status = 'not-detected'
      } else if (probe.exists && !probe.readable && !hasHistory) {
        status = 'error'
      } else if (tokens > 0) {
        status = 'ok'
      } else {
        status = 'empty'
      }

      out[id] = {
        id,
        enabled: cfg.enabled,
        installed,
        dir: cfg.dir,
        status,
        scanned: (rt?.scannedAt ?? 0) > 0,
        totals,
        todayTotals,
        logFiles: rt?.logFiles ?? 0,
        discoveredFiles: rt?.discoveredFiles ?? 0,
        lostFiles: lost.lostFiles,
        scanErrors: rt?.scanErrors ?? 0,
        unavailableDirs: rt?.unavailable.length ?? 0,
        emptyLogs: rt?.emptyLogs ?? 0,
        oversizedLogs: rt?.oversizedLogs ?? 0,
        errorCode: rt?.errorCode ?? (rt?.rootError ? 'dir-unreadable' : ''),
      }
    }
    return out
  }

  /**
   * Filter options that should be exposed in the panel's client selector.
   * Uninstalled external clients without cached history or errors are hidden.
   */
  availableSources() {
    if (!this.hasEnabledExternalSources()) return ['dsh']
    const states = this.clientStates()
    const visible = ['dsh']
    for (const id of EXTERNAL_SOURCE_IDS) {
      const st = states[id]
      if (!st.enabled) continue
      if (st.status === 'not-detected') continue
      visible.push(id)
    }
    if (visible.length <= 1) return ['dsh']
    return ['all', ...visible]
  }

  /**
   * Per-client share of tokens (all-time when `windowDays == null`, else last `windowDays` days).
   * @param {number | null} [windowDays]
   */
  clientShares(windowDays = null) {
    const states = this.clientStates()
    const entries = []
    let grandTotal = 0
    for (const id of SOURCE_IDS) {
      const st = states[id]
      if (id !== 'dsh' && (!st.enabled || st.status === 'not-detected')) continue
      const bucket = windowDays === null ? st.totals : this.window(windowDays, id)
      const tokens = totalTokens(bucket)
      grandTotal += tokens
      entries.push({
        id,
        tokens,
        calls: bucket.calls,
        status: st.status,
        errorCode: st.errorCode,
        scanErrors: st.scanErrors,
        unavailableDirs: st.unavailableDirs,
        installed: st.installed,
        enabled: st.enabled,
        share: 0,
      })
    }
    for (const entry of entries) {
      entry.share = grandTotal > 0 ? entry.tokens / grandTotal : 0
    }
    return entries
  }

  #dshLostInfo() {
    const lostTotals = emptyTotals()
    let lostFiles = 0
    for (const rec of this.#ownedRecords()) {
      if (rec.missing !== true) continue
      lostFiles += 1
      addTotals(lostTotals, rec.totals)
    }
    return { lostFiles, lostTotals }
  }

  #externalLostInfo(source) {
    const lostTotals = emptyTotals()
    let lostFiles = 0
    for (const rec of this.#ownedExternalRecords(source)) {
      if (rec.missing !== true) continue
      lostFiles += 1
      addTotals(lostTotals, rec.totals)
    }
    return { lostFiles, lostTotals }
  }

  /**
   * What the last scan saw on disk for `source` (defaults to `'all'`, preserving exact
   * DSH field shape when external sources are disabled).
   */
  sourceState(source = 'all') {
    if (source === 'dsh' || (source === 'all' && !this.hasEnabledExternalSources())) {
      const { lostFiles, lostTotals } = this.#dshLostInfo()
      return {
        scanned: this.scannedAt > 0,
        logFiles: this.logFiles,
        rootMissing: this.rootMissing,
        unavailableDirs: this.unavailable.length,
        lostFiles,
        lostTotals,
        errors: this.errors,
        scanErrors: this.scanErrors,
        emptyLogs: this.emptyLogs,
        oversizedLogs: this.oversizedLogs,
        cacheDamaged: this.cacheDamaged,
        cacheDenied: this.cacheDenied,
        cacheLocked: this.cacheLocked,
        cacheNewer: this.cacheNewer,
        cacheDropped: this.cacheDropped,
        pending: this.pendingCount(),
      }
    }
    if (source === 'codex' || source === 'antigravity') {
      const rt = this.external.get(source)
      const { lostFiles, lostTotals } = this.#externalLostInfo(source)
      return {
        scanned: (rt?.scannedAt ?? 0) > 0,
        logFiles: rt?.logFiles ?? 0,
        discoveredFiles: rt?.discoveredFiles ?? 0,
        rootMissing: rt?.rootMissing ?? true,
        rootError: rt?.rootError ?? false,
        unavailableDirs: rt?.unavailable.length ?? 0,
        lostFiles,
        lostTotals,
        errors: rt?.scanErrors ?? 0,
        scanErrors: rt?.scanErrors ?? 0,
        emptyLogs: rt?.emptyLogs ?? 0,
        oversizedLogs: rt?.oversizedLogs ?? 0,
        errorCode: rt?.errorCode ?? '',
        cacheDamaged: rt?.cacheDamaged ?? false,
        cacheDenied: this.cacheDenied,
        cacheLocked: this.cacheLocked,
        cacheNewer: this.externalCacheNewer,
        cacheDropped: rt?.cacheDropped ?? 0,
        pending: 0,
      }
    }
    // Combined multi-source state ('all' with external sources enabled).
    const dsh = this.sourceState('dsh')
    const lostTotals = emptyTotals()
    addTotals(lostTotals, dsh.lostTotals)
    let logFiles = dsh.logFiles
    let unavailableDirs = dsh.unavailableDirs
    let lostFiles = dsh.lostFiles
    let errors = dsh.errors
    let scanErrors = dsh.scanErrors
    let emptyLogs = dsh.emptyLogs
    let oversizedLogs = dsh.oversizedLogs
    let cacheDamaged = dsh.cacheDamaged
    let cacheDropped = dsh.cacheDropped
    let anyRootPresent = !dsh.rootMissing
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[id].enabled) continue
      const st = this.sourceState(id)
      if (!st.rootMissing) anyRootPresent = true
      logFiles += st.logFiles
      unavailableDirs += st.unavailableDirs
      lostFiles += st.lostFiles
      addTotals(lostTotals, st.lostTotals)
      errors += st.errors
      scanErrors += st.scanErrors
      emptyLogs += st.emptyLogs
      oversizedLogs += st.oversizedLogs
      cacheDamaged = cacheDamaged || st.cacheDamaged
      cacheDropped += st.cacheDropped
    }
    return {
      scanned: this.scannedAt > 0,
      logFiles,
      rootMissing: !anyRootPresent,
      unavailableDirs,
      lostFiles,
      lostTotals,
      errors,
      scanErrors,
      emptyLogs,
      oversizedLogs,
      cacheDamaged,
      cacheDenied: this.cacheDenied,
      cacheLocked: this.cacheLocked,
      cacheNewer: this.cacheNewer || this.externalCacheNewer,
      cacheDropped,
      pending: this.pendingCount(),
    }
  }

  /**
   * Re-read raw files from scratch for Verify (supports `'all' | 'dsh' | 'codex' | 'antigravity'`).
   */
  async recount(source = 'all') {
    const empty = () => ({
      source,
      totals: emptyTotals(),
      days: new Map(),
      sessions: new Map(),
      seqs: new Map(),
      files: 0,
      unavailable: [],
      bySource: {},
    })
    if (this.disposed) return empty()
    if (source === 'dsh' || (source === 'all' && !this.hasEnabledExternalSources())) {
      const dsh = await this.#recountDsh()
      return { ...dsh, source: source === 'dsh' ? 'dsh' : 'all' }
    }
    if (source === 'codex' || source === 'antigravity') {
      const ext = await this.#recountExternal(source)
      return { ...ext, source }
    }
    // Multi-source 'all': recount DSH + every enabled external source.
    const dsh = await this.#recountDsh()
    const totals = emptyTotals()
    addTotals(totals, dsh.totals)
    const days = new Map()
    for (const [day, bucket] of dsh.days) {
      days.set(day, { ...bucket })
    }
    const unavailable = [...dsh.unavailable]
    let files = dsh.files
    /** @type {Record<string, any>} */
    const bySource = { dsh }
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[id].enabled) continue
      const ext = await this.#recountExternal(id)
      bySource[id] = ext
      addTotals(totals, ext.totals)
      files += ext.files
      for (const item of ext.unavailable) unavailable.push(item)
      for (const [day, bucket] of ext.days) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
      }
    }
    return {
      source: 'all',
      totals,
      days,
      sessions: dsh.sessions,
      seqs: dsh.seqs,
      files,
      unavailable,
      bySource,
    }
  }

  async #recountDsh() {
    const empty = () => ({
      totals: emptyTotals(),
      days: new Map(),
      sessions: new Map(),
      seqs: new Map(),
      files: 0,
      unavailable: [],
    })
    const { sessions, unavailable, rootMissing } = await discoverDshSessionFiles({
      home: this.home,
      dirNames: this.dirNames,
      dirCacheEnabled: this.dirCacheEnabled,
      now: this.now,
    })
    if (rootMissing) unavailable.push(path.join(this.home, 'sessions'))
    if (this.disposed) return empty()
    const parsed = new Map()
    let filesRead = 0
    for (const { candidates } of sessions) {
      const usable = []
      for (const candidate of candidates) {
        if (candidate.size === 0 || candidate.size > this.maxLogBytes) {
          unavailable.push(candidate.file)
          continue
        }
        try {
          const rec = await parseDshSessionLog(candidate.file, this.#dshParseOpts())
          if (rec.partial) unavailable.push(candidate.file)
          usable.push({ candidate, record: rec })
        } catch {
          unavailable.push(candidate.file)
        }
      }
      if (usable.length === 0) continue
      usable.sort(byCompleteness)
      const rec = usable[0].record
      filesRead += 1
      rec.version = usable[0].candidate.version
      rec.size = usable[0].candidate.size
      const id = normalizeSessionId(rec.id)
      const key = id === '' ? `file:${usable[0].candidate.file}` : `id:${id}`
      const copy = { file: usable[0].candidate.file, record: rec }
      const known = parsed.get(key)
      if (known === undefined || compareCopies(copy, known) < 0) parsed.set(key, copy)
    }
    const totals = emptyTotals()
    const days = new Map()
    const bySession = new Map()
    const seqs = new Map()
    for (const { record: rec } of parsed.values()) {
      const id = normalizeSessionId(rec.id)
      for (const [day, bucket] of Object.entries(rec.days)) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
        addTotals(totals, bucket)
      }
      if (id !== '') {
        const sessionTotals = bySession.get(id) ?? emptyTotals()
        addTotals(sessionTotals, rec.totals)
        bySession.set(id, sessionTotals)
        seqs.set(id, Math.max(seqs.get(id) ?? -1, rec.lastSeq))
      }
    }
    return { totals, days, sessions: bySession, seqs, files: filesRead, unavailable }
  }

  async #recountExternal(source) {
    const dir = this.externalSettings[source].dir
    const found = source === 'codex' ? await discoverCodexFiles(dir) : await discoverAntigravityDbs(dir)
    const unavailable = [...found.unavailable]
    if (found.rootError) unavailable.push(dir)
    const parsed = new Map()
    let filesRead = 0
    const seenRid = new Set()
    const sizeLimit = source === 'codex' ? this.maxLogBytes : this.maxDbBytes
    for (const candidate of found.files) {
      if (candidate.size === 0 || candidate.size > sizeLimit) {
        unavailable.push(candidate.file)
        continue
      }
      try {
        const result = source === 'codex'
          ? await parseCodexLog(candidate.file, {
              rootDir: dir,
              maxLogBytes: this.maxLogBytes,
              maxLineBytes: this.maxLineBytes,
              maxLines: this.maxLines,
              fallbackTime: candidate.mtimeMs,
            })
          : await parseAntigravityDb(candidate.file, {
              rootDir: dir,
              maxDbBytes: this.maxDbBytes,
              fallbackTime: candidate.mtimeMs,
              skipResponseIds: seenRid,
            })
        const rec = result.record
        rec.size = candidate.size
        if (rec.partial) unavailable.push(candidate.file)
        if (source === 'antigravity') {
          for (const rid of rec.responseIds) seenRid.add(rid)
        }
        filesRead += 1
        const key = rec.id !== '' ? `id:${rec.id}` : `file:${candidate.file}`
        const copy = { file: candidate.file, record: rec }
        const known = parsed.get(key)
        if (known === undefined || compareExternalCopies(copy, known) < 0) parsed.set(key, copy)
      } catch {
        unavailable.push(candidate.file)
      }
    }
    const totals = emptyTotals()
    const days = new Map()
    const sessions = new Map()
    for (const { file, record: rec } of parsed.values()) {
      for (const [day, bucket] of Object.entries(rec.days)) {
        const target = days.get(day) ?? days.set(day, emptyTotals()).get(day)
        addTotals(target, bucket)
        addTotals(totals, bucket)
      }
      const key = rec.id || file
      const s = sessions.get(key) ?? emptyTotals()
      addTotals(s, rec.totals)
      sessions.set(key, s)
    }
    return { totals, days, sessions, seqs: new Map(), files: filesRead, unavailable, rootMissing: found.rootMissing }
  }

  /** Whether every recorded call carried cache counters. */
  cacheKnown() {
    return this.allCacheKnown()
  }

  allCacheCoverage(source = 'all') {
    const agg = this.#aggOf(source)
    let prompt = 0
    for (const value of agg.cachePromptDays.values()) prompt += value
    return { calls: agg.allCalls, withCounters: agg.allCacheCalls, unknown: agg.allCacheUnknown, prompt }
  }

  windowCacheCoverage(n, source = 'all') {
    const agg = this.#aggOf(source)
    let calls = 0
    let withCounters = 0
    let unknown = 0
    let prompt = 0
    for (const day of lastDays(this.today(), n)) {
      calls += agg.days.get(day)?.calls ?? 0
      withCounters += agg.cacheDays.get(day) ?? 0
      unknown += agg.cacheUnknownDays.get(day) ?? 0
      prompt += agg.cachePromptDays.get(day) ?? 0
    }
    return { calls, withCounters, unknown, prompt }
  }

  sessionCacheCoverage(id) {
    const normalized = normalizeSessionId(id)
    return {
      calls: this.sessions.get(normalized)?.calls ?? 0,
      withCounters: this.cacheSessions.get(normalized) ?? 0,
      unknown: this.cacheUnknownSessions.get(normalized) ?? 0,
      prompt: this.cachePromptSessions.get(normalized) ?? 0,
    }
  }

  turnCacheCoverage(id, turn) {
    const normalized = normalizeSessionId(id)
    return {
      calls: this.sessionTurns.get(normalized)?.get(turn)?.calls ?? 0,
      withCounters: this.cacheTurns.get(normalized)?.get(turn) ?? 0,
      unknown: this.cacheUnknownTurns.get(normalized)?.get(turn) ?? 0,
      prompt: this.cachePromptTurns.get(normalized)?.get(turn) ?? 0,
    }
  }

  allCacheKnown(source = 'all') {
    const { calls, withCounters, unknown } = this.allCacheCoverage(source)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  windowCacheKnown(n, source = 'all') {
    const { calls, withCounters, unknown } = this.windowCacheCoverage(n, source)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  sessionCacheKnown(id) {
    const { calls, withCounters, unknown } = this.sessionCacheCoverage(id)
    return calls > 0 && unknown === 0 && withCounters >= calls
  }

  /**
   * Compare the ledger against a fresh recount per session (supports single source or multi-source).
   */
  compareRecount(recount, source = recount?.source ?? 'all') {
    if (source === 'dsh' || (source === 'all' && !recount?.bySource)) {
      return this.#compareDshRecount(recount)
    }
    if (source === 'codex' || source === 'antigravity') {
      return this.#compareExternalRecount(source, recount)
    }
    // Multi-source 'all' comparison: sum per-source comparisons.
    const dshComp = this.#compareDshRecount(recount.bySource.dsh)
    const shownTotals = emptyTotals()
    const recountTotals = emptyTotals()
    const pendingTotals = emptyTotals()
    addTotals(shownTotals, dshComp.shownTotals)
    addTotals(recountTotals, dshComp.recountTotals)
    addTotals(pendingTotals, dshComp.pendingTotals)
    let lostTokens = dshComp.lostTokens
    let lostCalls = dshComp.lostCalls
    let lostFiles = dshComp.lostFiles
    let unexplainedTokens = dshComp.unexplainedTokens
    let unexplainedCalls = dshComp.unexplainedCalls
    let skippedDirs = dshComp.skippedDirs
    const lagging = dshComp.lagging
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!recount.bySource?.[id]) continue
      const extComp = this.#compareExternalRecount(id, recount.bySource[id])
      addTotals(shownTotals, extComp.shownTotals)
      addTotals(recountTotals, extComp.recountTotals)
      lostTokens += extComp.lostTokens
      lostCalls += extComp.lostCalls
      lostFiles += extComp.lostFiles
      unexplainedTokens += extComp.unexplainedTokens
      unexplainedCalls += extComp.unexplainedCalls
      skippedDirs += extComp.skippedDirs
    }
    return {
      shownTotals,
      recountTotals,
      pendingTotals,
      lostTokens,
      lostCalls,
      lostFiles,
      unexplainedTokens,
      unexplainedCalls,
      skippedDirs,
      lagging,
    }
  }

  #compareExternalRecount(source, recount) {
    const rt = this.external.get(source)
    const unavailable = [...new Set([...(rt?.unavailable ?? []), ...(recount?.unavailable ?? [])])]
    const skipped = new Set()
    if (unavailable.length > 0 && rt) {
      for (const [file, rec] of rt.records) {
        if (rec.alias === true) continue
        if (isUnder(file, unavailable)) skipped.add(rec.id || file)
      }
    }
    const shown = new Map()
    const missing = new Set()
    for (const [file, rec] of this.#ownedExternalEntries(source)) {
      const key = rec.id || file
      if (skipped.has(key)) continue
      const target = shown.get(key) ?? emptyTotals()
      addTotals(target, rec.totals)
      shown.set(key, target)
      if (rec.missing === true) missing.add(key)
    }
    const ids = new Set([...shown.keys(), ...(recount?.sessions?.keys() ?? [])])
    const shownTotals = emptyTotals()
    const recountTotals = emptyTotals()
    let lostTokens = 0
    let lostCalls = 0
    let lostFiles = 0
    let unexplainedTokens = 0
    let unexplainedCalls = 0
    for (const key of ids) {
      if (skipped.has(key)) continue
      const shownFor = shown.get(key) ?? emptyTotals()
      const recountFor = recount?.sessions?.get(key) ?? emptyTotals()
      addTotals(shownTotals, shownFor)
      addTotals(recountTotals, recountFor)
      const shownTokens = totalTokens(shownFor)
      const recountTokens = totalTokens(recountFor)
      if (missing.has(key)) {
        lostFiles += 1
        lostTokens += Math.max(0, shownTokens - recountTokens)
        lostCalls += Math.max(0, shownFor.calls - recountFor.calls)
        unexplainedTokens += Math.max(0, recountTokens - shownTokens)
        unexplainedCalls += Math.max(0, recountFor.calls - shownFor.calls)
      } else {
        unexplainedTokens += Math.abs(shownTokens - recountTokens)
        unexplainedCalls += Math.abs(shownFor.calls - recountFor.calls)
      }
    }
    return {
      shownTotals,
      recountTotals,
      pendingTotals: emptyTotals(),
      lostTokens,
      lostCalls,
      lostFiles,
      unexplainedTokens,
      unexplainedCalls,
      skippedDirs: new Set(unavailable).size,
      lagging: 0,
    }
  }

  #compareDshRecount(recount) {
    const unavailable = [...new Set([...(this.unavailable ?? []), ...(recount?.unavailable ?? [])])]
    const skipped = new Set()
    if (unavailable.length > 0) {
      for (const [file, rec] of this.records) {
        if (rec.alias === true) continue
        const id = normalizeSessionId(rec.id)
        if (id !== '' && isUnder(file, unavailable)) skipped.add(id)
      }
    }
    const pending = new Map()
    const pendingOutOfLog = new Map()
    const pendingSeq = new Map()
    const seqs = recount?.seqs instanceof Map ? recount.seqs : undefined
    for (const [id, list] of this.pending) {
      if (skipped.has(id)) continue
      const target = pending.get(id) ?? emptyTotals()
      const outside = pendingOutOfLog.get(id) ?? emptyTotals()
      const cutoff = seqs?.get(id) ?? -1
      for (const entry of list) {
        if (Number.isInteger(entry.seq) && entry.seq > (pendingSeq.get(id) ?? -1)) pendingSeq.set(id, entry.seq)
        addTotals(target, entry.totals)
        if (!Number.isInteger(entry.seq) || entry.seq > cutoff) addTotals(outside, entry.totals)
      }
      pending.set(id, target)
      pendingOutOfLog.set(id, outside)
    }
    const shown = new Map()
    const missing = new Set()
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id === '' || skipped.has(id)) continue
      const target = shown.get(id) ?? emptyTotals()
      addTotals(target, rec.totals)
      shown.set(id, target)
      if (rec.missing === true) missing.add(id)
    }
    for (const [id] of pending) {
      const target = shown.get(id) ?? emptyTotals()
      const live = this.#liveContribution(id, false)
      addTotals(target, live.session ?? emptyTotals())
      shown.set(id, target)
    }
    const ids = new Set([...shown.keys(), ...recount.sessions.keys()])
    const shownTotals = emptyTotals()
    const recountTotals = emptyTotals()
    const pendingTotals = emptyTotals()
    const ledgerSeq = this.#fileSeq()
    const recountSeqs = recount?.seqs instanceof Map ? recount.seqs : undefined
    let lostTokens = 0
    let lostCalls = 0
    let lostFiles = 0
    let unexplainedTokens = 0
    let unexplainedCalls = 0
    let lagging = 0
    for (const id of ids) {
      if (skipped.has(id)) continue
      const recountSeq = recountSeqs?.get(id)
      if (Number.isInteger(recountSeq) && recountSeq > (ledgerSeq.get(id) ?? -1)
        && recountSeq > (pendingSeq.get(id) ?? -1)) {
        lagging += 1
        continue
      }
      const shownFor = shown.get(id) ?? emptyTotals()
      const recountFor = recount.sessions.get(id) ?? emptyTotals()
      const pendingFor = pending.get(id) ?? emptyTotals()
      const pendingOutsideFor = pendingOutOfLog.get(id) ?? emptyTotals()
      addTotals(shownTotals, shownFor)
      addTotals(recountTotals, recountFor)
      addTotals(pendingTotals, pendingFor)
      const shownTokens = totalTokens(shownFor)
      const recountTokens = totalTokens(recountFor)
      const pendingTokens = totalTokens(pendingOutsideFor)
      if (missing.has(id)) {
        lostFiles += 1
        lostTokens += Math.max(0, shownTokens - recountTokens - pendingTokens)
        lostCalls += Math.max(0, shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
        unexplainedTokens += Math.max(0, recountTokens + pendingTokens - shownTokens)
        unexplainedCalls += Math.max(0, recountFor.calls + pendingOutsideFor.calls - shownFor.calls)
      } else {
        unexplainedTokens += Math.abs(shownTokens - recountTokens - pendingTokens)
        unexplainedCalls += Math.abs(shownFor.calls - recountFor.calls - pendingOutsideFor.calls)
      }
    }
    return {
      shownTotals,
      recountTotals,
      pendingTotals,
      lostTokens,
      lostCalls,
      lostFiles,
      unexplainedTokens,
      unexplainedCalls,
      skippedDirs: new Set(unavailable).size,
      lagging,
    }
  }

  /** Today's token totals by provider + model, biggest first: [[provider, model, tokens]]. */
  todayModels(limit = 6, source = 'all') {
    const agg = this.#aggOf(source)
    const byModel = agg.modelsByDay.get(this.today())
    if (byModel === undefined) return []
    return [...byModel.entries()]
      .filter(([, tokens]) => Number.isFinite(tokens) && tokens > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key, tokens]) => [...splitModelKey(key), tokens])
  }

  /** How many chats the ledger knows and the newest event time. */
  meta(source = 'all') {
    let chats = 0
    let files = 0
    let newest = 0
    let errors = 0
    if (source === 'all' || source === 'dsh') {
      for (const rec of this.#ownedRecords()) {
        files += 1
        if (rec.origin !== 'subagent') chats += 1
        if (rec.lastTime > newest) newest = rec.lastTime
      }
      for (const list of this.pending.values()) {
        for (const entry of list) if (entry.time > newest) newest = entry.time
      }
      errors += this.errors
    }
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (source !== 'all' && source !== id) continue
      if (!this.externalSettings[id].enabled) continue
      const rt = this.external.get(id)
      for (const rec of this.#ownedExternalRecords(id)) {
        files += 1
        chats += 1
        if (rec.lastTime > newest) newest = rec.lastTime
      }
      errors += rt?.scanErrors ?? 0
    }
    return { chats, files, newest, errors, scannedAt: this.scannedAt }
  }

  /** Live DSH model call before the session log catches up. */
  noteLive(sessionId, seq, time, usage, model = '', turn = undefined, provider = '', step = undefined, cacheCounters = false) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (id === '') return
    const totals = liveTotals(usage)
    if (totals === undefined) return
    if (!Number.isInteger(seq) || seq < 0) return
    const at = usableTime(time) ? time : this.now()
    const safeTurn = Number.isInteger(turn) && turn >= 0 ? turn : undefined
    const safeStep = Number.isInteger(step) && step >= 0 ? step : undefined
    const cleanModel = typeof model === 'string' ? model : ''
    const cleanProvider = typeof provider === 'string' ? provider : ''
    const counters = cacheCounters === true
    const zero = totalTokens(totals) === 0
    const position = seq
    const list = this.pending.get(id) ?? []
    if (list.some((entry) => entry.seq === position)) return
    const last = this.liveLast.get(id)
    const retried = safeStep !== undefined && this.#consumeClosedSlot(id, safeTurn, safeStep, position)
    const closedSlot = retried || (last !== undefined && last.closed === true && safeStep !== undefined
      && last.turn === safeTurn && last.step === safeStep)
    const sameSlot = !retried && last !== undefined && last.closed !== true && safeStep !== undefined
      && last.turn === safeTurn && last.step === safeStep
    if (zero) {
      if (sameSlot && last.entry !== undefined && list.includes(last.entry)) {
        const index = list.indexOf(last.entry)
        if (index >= 0) list.splice(index, 1)
      }
      const logged = this.slotById.get(id)
      const replacesLogged = !sameSlot && !retried
        && logged !== undefined && logged !== null && logged.counted === true
        && safeStep !== undefined && logged.turn === safeTurn && logged.step === safeStep
        && position > logged.seq
        && !list.some((entry) => entry.turn === safeTurn && entry.step === safeStep)
      const occupant = sameSlot || replacesLogged
        ? {
            seq: position,
            time: at,
            totals,
            model: cleanModel,
            provider: cleanProvider,
            turn: safeTurn,
            step: safeStep,
            cacheCounters: counters,
            void: true,
          }
        : undefined
      if (occupant !== undefined) list.push(occupant)
      if (list.length === 0) this.pending.delete(id)
      else this.pending.set(id, list)
      this.liveLast.set(id, { turn: safeTurn, step: safeStep, entry: occupant, closed: false })
      this.#refreshLive(id)
      this.#scheduleSave()
      this.#emit()
      return
    }
    if (sameSlot && last.entry !== undefined && list.includes(last.entry)) {
      const existing = last.entry
      const moved = dayKey(existing.time) !== dayKey(at)
        || existing.model !== cleanModel
        || existing.provider !== cleanProvider
        || existing.cacheCounters !== counters
        || existing.void === true
      const changed = !bucketsEqual(existing.totals, totals) || existing.totals.reasoning !== totals.reasoning
      existing.seq = position
      existing.totals = totals
      if (moved) {
        existing.time = at
        existing.model = cleanModel
        existing.provider = cleanProvider
        existing.cacheCounters = counters
        delete existing.void
        this.liveLast.set(id, { turn: safeTurn, step: safeStep, entry: existing, closed: false })
      }
      if (moved || changed) {
        this.#refreshLive(id)
        this.#emit()
      }
      this.#scheduleSave()
      return
    }
    const entry = {
      seq: position,
      time: at,
      totals,
      model: cleanModel,
      provider: cleanProvider,
      turn: safeTurn,
      step: safeStep,
      cacheCounters: counters,
      ...(closedSlot ? { independent: true } : {}),
    }
    list.push(entry)
    this.pending.set(id, list)
    this.liveLast.set(id, { turn: safeTurn, step: safeStep, entry, closed: false })
    this.#refreshLive(id)
    this.#scheduleSave()
    this.#emit()
  }

  noteRetryStarted(sessionId, turn, step, retrySeq = undefined) {
    if (this.disposed) return
    const id = normalizeSessionId(sessionId)
    if (id === '' || !Number.isInteger(step)) return
    const key = slotKey(turn, step)
    let marks = this.retryMarks.get(id)
    if (marks === undefined) this.retryMarks.set(id, (marks = new Map()))
    const previous = marks.get(key) ?? [-0.5, -1]
    let known = Math.max(-1, previous[1], this.recById.get(id)?.lastSeq ?? -1)
    for (const entry of this.pending.get(id) ?? []) known = Math.max(known, entry.seq)
    const opened = Number.isSafeInteger(retrySeq) && retrySeq >= 0 ? retrySeq : known + 0.5
    if (opened <= previous[1]) return
    marks.set(key, [Math.max(previous[0], opened), previous[1]])
    let closed = this.closedSlots.get(id)
    if (closed === undefined) this.closedSlots.set(id, (closed = new Set()))
    closed.add(key)
    this.#scheduleSave()
    const last = this.liveLast.get(id)
    if (last !== undefined && last.turn === turn && last.step === step) {
      this.liveLast.set(id, { turn, step, entry: undefined, closed: true })
    }
  }

  #consumeClosedSlot(id, turn, step, position) {
    const closed = this.closedSlots.get(id)
    if (closed === undefined) return false
    const key = slotKey(turn, step)
    if (!closed.has(key)) return false
    const marks = this.retryMarks.get(id)
    const previous = marks?.get(key)
    if (previous === undefined || position <= previous[0]) return false
    marks.set(key, [previous[0], Math.max(previous[1], position)])
    closed.delete(key)
    if (closed.size === 0) this.closedSlots.delete(id)
    return true
  }

  /** Re-read changed logs across DSH and any enabled external sources. */
  async refresh() {
    if (this.disposed) return undefined
    if (this.scanning !== undefined) return this.scanning
    this.scanning = this.#scan().finally(() => {
      this.scanning = undefined
    })
    return this.scanning
  }

  /** Flush once and stop writing/emitting. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    try {
      if (!this.cacheDenied && this.#cacheInsideHome() && this.#ensureCacheDir() && this.#cacheInsideHome()) {
        if (!this.cacheNewer) this.#saveSync()
        if (this.hasEnabledExternalSources() && !this.externalCacheNewer) this.#saveExternalSync()
      }
    } catch {
      // 缓存写不进去不影响读数
    }
  }

  // ── scanning ──────────────────────────────────────────────────────────────

  #dshParseOpts() {
    return {
      home: this.home,
      maxLogBytes: this.maxLogBytes,
      maxLineBytes: this.maxLineBytes,
      maxDecodedBytes: this.maxDecodedBytes,
      maxLines: this.maxLines,
      now: this.now,
    }
  }

  async #scan() {
    const firstScan = this.scannedAt === 0
    const dshResult = await this.#scanDsh()
    if (this.disposed) return

    let externalChanged = false
    let externalDirty = false
    for (const id of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[id].enabled) continue
      try {
        const res = await this.#scanExternalSource(id)
        if (this.disposed) return
        if (res.changed) externalChanged = true
        if (res.dirty) externalDirty = true
      } catch {
        // Isolation: an unexpected failure in one external source never breaks DSH or sibling sources.
        const rt = this.external.get(id)
        if (rt) {
          rt.scanErrors = Math.max(1, rt.scanErrors)
          rt.scannedAt = Date.now()
        }
      }
    }
    if (this.disposed) return

    this.scannedAt = Date.now()
    this.loaded = true
    const aggregatesDirty = dshResult.aggregatesDirty || externalDirty
    if (aggregatesDirty || firstScan) this.#rebuild()
    if (dshResult.changed || dshResult.parsed > 0 || firstScan || externalChanged) {
      if (externalChanged || (firstScan && this.hasEnabledExternalSources())) this.externalDirty = true
      this.#scheduleSave()
    }
    this.#emit()
  }

  async #scanDsh() {
    const { sessions, rootMissing, unavailable } = await discoverDshSessionFiles({
      home: this.home,
      dirNames: this.dirNames,
      dirCacheEnabled: this.dirCacheEnabled,
      now: this.now,
    })
    if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
    this.unavailable = rootMissing ? [] : [...new Set(unavailable)].sort()
    const seen = new Set()
    const unresolved = new Set()
    const failedNow = new Set()
    const tz = currentTzOffset()
    let parsed = 0
    let usableSessions = 0
    let changed = false
    let aggregatesDirty = false
    this.emptyLogs = 0
    this.oversizedLogs = 0
    for (const { candidates } of sessions) {
      const evaluated = []
      for (const candidate of candidates) {
        const { file, size, mtimeMs, ctimeMs, version } = candidate
        const known = this.records.get(file)
        const unchanged = known !== undefined
          && known.missing !== true
          && known.mtimeMs === mtimeMs
          && known.size === size
          && (known.ctimeMs === ctimeMs || known.ctimeMs <= 0 || ctimeMs <= 0)
          && known.tzOffset === tz
          && isPlainObject(known.cacheDays)
          && isPlainObject(known.cacheTurns)
        if (unchanged) {
          if (known.partial) failedNow.add(file)
          evaluated.push({ candidate, record: known })
          continue
        }
        const ignored = this.ignored.get(file)
        if (ignored !== undefined && ignored.size === size && ignored.mtimeMs === mtimeMs && ignored.ctimeMs === ctimeMs) {
          if (ignored.kind === 'oversized') this.oversizedLogs += 1
          else if (ignored.kind === 'empty') this.emptyLogs += 1
          continue
        }
        const failed = this.failed.get(file)
        if (failed !== undefined && failed.size === size && failed.mtimeMs === mtimeMs && failed.ctimeMs === ctimeMs) {
          failedNow.add(file)
          continue
        }
        if (size === 0) {
          this.emptyLogs += 1
          this.ignored.set(file, { size, mtimeMs, ctimeMs, kind: 'empty' })
          continue
        }
        if (size > this.maxLogBytes) {
          this.oversizedLogs += 1
          this.ignored.set(file, { size, mtimeMs, ctimeMs, kind: 'oversized' })
          continue
        }
        try {
          const rec = await parseDshSessionLog(file, this.#dshParseOpts())
          if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
          rec.mtimeMs = mtimeMs
          rec.size = size
          rec.ctimeMs = ctimeMs
          rec.version = version
          this.failed.delete(file)
          if (rec.partial) failedNow.add(file)
          const previous = this.records.get(file)
          const sameSession = previous !== undefined && normalizeSessionId(previous.id) === normalizeSessionId(rec.id)
          if (sameSession && rec.lastSeq < previous.lastSeq) {
            previous.mtimeMs = mtimeMs
            previous.size = size
            previous.ctimeMs = ctimeMs
            previous.tzOffset = tz
            delete previous.missing
            if (previous.alias === true) {
              delete previous.alias
              aggregatesDirty = true
            }
            this.ignored.delete(file)
            evaluated.push({ candidate, record: previous })
            continue
          }
          delete rec.missing
          delete rec.alias
          this.records.set(file, rec)
          this.ignored.delete(file)
          changed = true
          aggregatesDirty = true
          parsed += 1
          evaluated.push({ candidate, record: rec })
        } catch {
          this.failed.set(file, { size, mtimeMs, ctimeMs })
          failedNow.add(file)
        }
      }
      if (evaluated.length === 0) {
        for (const candidate of candidates) if (this.records.has(candidate.file)) unresolved.add(candidate.file)
        continue
      }
      evaluated.sort(byCompleteness)
      const winner = evaluated[0]
      usableSessions += 1
      if (winner.record.alias === true) {
        changed = true
        aggregatesDirty = true
      }
      delete winner.record.alias
      seen.add(winner.candidate.file)
      for (const loser of evaluated.slice(1)) {
        if (loser.record.alias !== true) {
          changed = true
          aggregatesDirty = true
        }
        loser.record.alias = true
        seen.add(loser.candidate.file)
        this.records.set(loser.candidate.file, loser.record)
      }
      for (const candidate of candidates) {
        if (seen.has(candidate.file)) continue
        const stale = this.records.get(candidate.file)
        if (stale !== undefined && stale.alias !== true) {
          stale.alias = true
          aggregatesDirty = true
        }
      }
    }
    if (this.disposed) return { changed: false, parsed: 0, aggregatesDirty: false }
    const present = new Set()
    for (const { candidates } of sessions) for (const candidate of candidates) present.add(candidate.file)
    for (const file of [...this.ignored.keys()]) if (!present.has(file)) this.ignored.delete(file)
    for (const file of [...this.failed.keys()]) if (!present.has(file)) this.failed.delete(file)
    if (!rootMissing) {
      for (const [file, rec] of this.records) {
        if (seen.has(file) || rec.missing === true) continue
        if (unresolved.has(file)) continue
        if (isUnder(file, this.unavailable)) continue
        rec.missing = true
        changed = true
        aggregatesDirty = true
      }
    }
    this.errors = failedNow.size
    this.scanErrors = failedNow.size
    if (this.#dedupeSessions()) aggregatesDirty = true
    this.logFiles = usableSessions
    this.rootMissing = rootMissing
    this.parsedFiles = parsed
    return { changed, parsed, aggregatesDirty }
  }

  async #scanExternalSource(source) {
    const rt = this.external.get(source)
    const dir = this.externalSettings[source].dir
    rt.dir = dir
    rt.errorCode = ''

    if (source === 'antigravity' && !(await hasBuiltinSqlite())) {
      rt.errorCode = 'NO_SQLITE'
      rt.rootMissing = false
      rt.rootError = true
      rt.scanErrors = 1
      rt.scannedAt = Date.now()
      return { changed: false, dirty: false }
    }

    const found = source === 'codex' ? await discoverCodexFiles(dir) : await discoverAntigravityDbs(dir)
    if (this.disposed) return { changed: false, dirty: false }

    rt.rootMissing = found.rootMissing
    rt.rootError = found.rootError
    rt.unavailable = found.rootMissing ? [] : [...new Set(found.unavailable)].sort()
    rt.discoveredFiles = found.files.length
    rt.emptyLogs = 0
    rt.oversizedLogs = 0

    const seen = new Set()
    const failedNow = new Set()
    const tz = currentTzOffset()
    const sizeLimit = source === 'codex' ? this.maxLogBytes : this.maxDbBytes
    let parsed = 0
    let usableFiles = 0
    let changed = false
    let dirty = false

    const stampMatches = (known, candidate) => {
      if (known === undefined || known.missing === true) return false
      if (known.size !== candidate.size || known.mtimeMs !== candidate.mtimeMs) return false
      if (known.ctimeMs > 0 && candidate.ctimeMs > 0 && known.ctimeMs !== candidate.ctimeMs) return false
      if (known.tzOffset !== tz) return false
      if (source === 'antigravity') {
        // Only compare WAL size + mtime: SQLite WAL readers themselves can bump
        // the WAL inode's ctime on open without any data being written.
        if (known.walSize !== candidate.walSize || known.walMtimeMs !== candidate.walMtimeMs) return false
      }
      return true
    }

    const failStampMatches = (entry, candidate) =>
      entry !== undefined
      && entry.size === candidate.size
      && entry.mtimeMs === candidate.mtimeMs
      && entry.ctimeMs === candidate.ctimeMs
      && (source !== 'antigravity' || (entry.walSize === candidate.walSize && entry.walMtimeMs === candidate.walMtimeMs))

    for (const candidate of found.files) {
      const { file, size, mtimeMs, ctimeMs } = candidate
      const walSize = candidate.walSize ?? -1
      const walMtimeMs = candidate.walMtimeMs ?? 0
      const walCtimeMs = candidate.walCtimeMs ?? -1

      const known = rt.records.get(file)
      if (stampMatches(known, candidate)) {
        if (known.partial) failedNow.add(file)
        seen.add(file)
        usableFiles += 1
        continue
      }
      const ignored = rt.ignored.get(file)
      if (failStampMatches(ignored, candidate)) {
        if (ignored.kind === 'oversized') rt.oversizedLogs += 1
        else if (ignored.kind === 'empty') rt.emptyLogs += 1
        continue
      }
      const failed = rt.failed.get(file)
      if (failStampMatches(failed, candidate)) {
        failedNow.add(file)
        if (known !== undefined) seen.add(file)
        continue
      }
      if (size === 0) {
        rt.emptyLogs += 1
        rt.ignored.set(file, { size, mtimeMs, ctimeMs, walSize, walMtimeMs, kind: 'empty' })
        continue
      }
      if (size > sizeLimit) {
        rt.oversizedLogs += 1
        rt.ignored.set(file, { size, mtimeMs, ctimeMs, walSize, walMtimeMs, kind: 'oversized' })
        continue
      }

      try {
        const result = source === 'codex'
          ? await parseCodexLog(file, {
              rootDir: dir,
              maxLogBytes: this.maxLogBytes,
              maxLineBytes: this.maxLineBytes,
              maxLines: this.maxLines,
              fallbackTime: mtimeMs,
            })
          : await parseAntigravityDb(file, {
              rootDir: dir,
              maxDbBytes: this.maxDbBytes,
              fallbackTime: mtimeMs,
            })
        if (this.disposed) return { changed: false, dirty: false }
        const rec = result.record
        rec.mtimeMs = mtimeMs
        rec.size = size
        rec.ctimeMs = ctimeMs
        rec.walMtimeMs = walMtimeMs
        rec.walSize = walSize
        rec.walCtimeMs = walCtimeMs
        rec.missing = false
        delete rec.alias
        rt.failed.delete(file)
        rt.ignored.delete(file)
        if (rec.partial) failedNow.add(file)
        rt.records.set(file, rec)
        seen.add(file)
        usableFiles += 1
        parsed += 1
        changed = true
        dirty = true
      } catch (error) {
        if (error?.code === 'NO_SQLITE') rt.errorCode = 'NO_SQLITE'
        rt.failed.set(file, { size, mtimeMs, ctimeMs, walSize, walMtimeMs })
        failedNow.add(file)
        if (known !== undefined) seen.add(file)
      }
    }

    if (this.disposed) return { changed: false, dirty: false }
    const present = new Set(found.files.map((c) => c.file))
    for (const file of [...rt.ignored.keys()]) if (!present.has(file)) rt.ignored.delete(file)
    for (const file of [...rt.failed.keys()]) if (!present.has(file)) rt.failed.delete(file)

    if (!found.rootMissing && !found.rootError) {
      for (const [file, rec] of rt.records) {
        if (seen.has(file) || rec.missing === true) continue
        if (isUnder(file, rt.unavailable)) continue
        rec.missing = true
        changed = true
        dirty = true
      }
    }

    if (this.#dedupeExternalSessions(source)) dirty = true

    // Cross-DB Antigravity response_id conflict check: rare (e.g. manually copied DB
    // with a different cascade_id), handled cleanly by re-parsing only the colliding file.
    if (source === 'antigravity') {
      const resolved = await this.#dedupeAntigravityResponseIds(rt, dir)
      if (resolved) {
        changed = true
        dirty = true
      }
    }

    rt.logFiles = usableFiles
    rt.parsedFiles = parsed
    rt.scanErrors = failedNow.size + (found.rootError ? 1 : 0)
    rt.scannedAt = Date.now()
    return { changed, dirty }
  }

  /** Detect and resolve duplicate response_ids across distinct Antigravity conversation DBs. */
  async #dedupeAntigravityResponseIds(rt, dir) {
    const owned = [...rt.records.entries()]
      .filter(([, rec]) => rec.alias !== true)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    const seen = new Set()
    let modified = false
    for (const [file, rec] of owned) {
      if (!Array.isArray(rec.responseIds) || rec.responseIds.length === 0) continue
      let overlaps = false
      for (const rid of rec.responseIds) {
        if (seen.has(rid)) {
          overlaps = true
          break
        }
      }
      if (!overlaps) {
        for (const rid of rec.responseIds) seen.add(rid)
        continue
      }
      if (rec.missing === true) continue
      try {
        const result = await parseAntigravityDb(file, {
          rootDir: dir,
          maxDbBytes: this.maxDbBytes,
          fallbackTime: rec.mtimeMs,
          skipResponseIds: seen,
        })
        const updated = result.record
        updated.mtimeMs = rec.mtimeMs
        updated.size = rec.size
        updated.ctimeMs = rec.ctimeMs
        updated.walMtimeMs = rec.walMtimeMs
        updated.walSize = rec.walSize
        updated.walCtimeMs = rec.walCtimeMs
        updated.missing = false
        rt.records.set(file, updated)
        for (const rid of updated.responseIds) seen.add(rid)
        modified = true
      } catch {
        // Keep existing record if re-reading fails.
      }
    }
    return modified
  }

  // ── aggregates ────────────────────────────────────────────────────────────

  #fileSeq() {
    const out = new Map()
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id === '') continue
      const known = out.get(id) ?? -1
      if (rec.lastSeq > known) out.set(id, rec.lastSeq)
    }
    return out
  }

  #ownedRecords() {
    const out = []
    for (const rec of this.records.values()) if (rec.alias !== true) out.push(rec)
    return out
  }

  #ownedExternalEntries(source) {
    const rt = this.external.get(source)
    if (!rt) return []
    const out = []
    for (const [file, rec] of rt.records) if (rec.alias !== true) out.push([file, rec])
    return out
  }

  #ownedExternalRecords(source) {
    const rt = this.external.get(source)
    if (!rt) return []
    const out = []
    for (const rec of rt.records.values()) if (rec.alias !== true) out.push(rec)
    return out
  }

  #dedupeSessions() {
    let moved = false
    const byId = new Map()
    for (const [file, rec] of this.records) {
      const id = normalizeSessionId(rec.id)
      if (id === '') continue
      let list = byId.get(id)
      if (list === undefined) byId.set(id, (list = []))
      list.push({ file, record: rec })
    }
    for (const list of byId.values()) {
      if (list.length === 1) {
        if (list[0].record.alias === true) moved = true
        delete list[0].record.alias
        continue
      }
      list.sort(compareCopies)
      if (list[0].record.alias === true) moved = true
      delete list[0].record.alias
      for (const alias of list.slice(1)) {
        if (alias.record.alias !== true) moved = true
        alias.record.alias = true
      }
    }
    return moved
  }

  #dedupeExternalSessions(source) {
    const rt = this.external.get(source)
    if (!rt) return false
    let moved = false
    const byId = new Map()
    for (const [file, rec] of rt.records) {
      const id = typeof rec.id === 'string' ? rec.id.trim() : ''
      if (id === '') continue
      let list = byId.get(id)
      if (list === undefined) byId.set(id, (list = []))
      list.push({ file, record: rec })
    }
    for (const list of byId.values()) {
      if (list.length === 1) {
        if (list[0].record.alias === true) moved = true
        delete list[0].record.alias
        continue
      }
      list.sort(compareExternalCopies)
      if (list[0].record.alias === true) moved = true
      delete list[0].record.alias
      for (const alias of list.slice(1)) {
        if (alias.record.alias !== true) moved = true
        alias.record.alias = true
      }
    }
    return moved
  }

  #emptyContribution(id) {
    return {
      id,
      days: new Map(),
      models: new Map(),
      turns: new Map(),
      session: null,
      cacheDays: new Map(),
      cachePromptDays: new Map(),
      cacheTurns: new Map(),
      cachePromptTurns: new Map(),
      cacheSession: 0,
      cachePromptSession: 0,
      unknownSession: 0,
      unknownDays: new Map(),
      unknownTurns: new Map(),
      cacheCalls: 0,
    }
  }

  /** Apply a contribution's day/model/cache counters onto one aggregate bucket (`agg`). */
  #applyDayContribution(agg, c, sign) {
    const bump = (map, key, amount) => {
      if (amount === 0 || !Number.isFinite(amount)) return
      const next = (map.get(key) ?? 0) + sign * amount
      if (next > 0) map.set(key, next)
      else map.delete(key)
    }
    const totalsInto = (target, bucket) => {
      for (const key of Object.keys(target)) target[key] += sign * (bucket[key] ?? 0)
    }
    const bucketIsEmpty = (bucket) => Object.keys(bucket).every((key) => bucket[key] === 0)
    for (const [day, bucket] of c.days) {
      let target = agg.days.get(day)
      if (target === undefined) {
        if (sign < 0) continue
        agg.days.set(day, (target = emptyTotals()))
      }
      totalsInto(target, bucket)
      if (sign < 0 && bucketIsEmpty(target)) agg.days.delete(day)
    }
    for (const [day, byModel] of c.models) {
      let target = agg.modelsByDay.get(day)
      if (target === undefined) {
        if (sign < 0) continue
        agg.modelsByDay.set(day, (target = new Map()))
      }
      for (const [key, tokens] of byModel) bump(target, key, tokens)
      if (sign < 0 && target.size === 0) agg.modelsByDay.delete(day)
    }
    for (const [day, n] of c.cacheDays) bump(agg.cacheDays, day, n)
    for (const [day, n] of c.cachePromptDays) bump(agg.cachePromptDays, day, n)
    for (const [day, n] of c.unknownDays) bump(agg.cacheUnknownDays, day, n)
    agg.allCacheUnknown += sign * c.unknownSession
    if (agg.allCacheUnknown < 0) agg.allCacheUnknown = 0
    agg.allCacheCalls += sign * c.cacheCalls
    if (agg.allCacheCalls < 0) agg.allCacheCalls = 0
  }

  /** Apply a DSH contribution to the top-level ("all"), DSH-specific, and session/turn maps. */
  #applyContribution(c, sign) {
    const bump = (map, key, amount) => {
      if (amount === 0 || !Number.isFinite(amount)) return
      const next = (map.get(key) ?? 0) + sign * amount
      if (next > 0) map.set(key, next)
      else map.delete(key)
    }
    const totalsInto = (target, bucket) => {
      for (const key of Object.keys(target)) target[key] += sign * (bucket[key] ?? 0)
    }

    this.#applyDayContribution(this, c, sign)
    const dshAgg = this.sourceAggs.get('dsh')
    if (dshAgg) this.#applyDayContribution(dshAgg, c, sign)

    const id = c.id
    if (id !== '') {
      if (c.session !== null) {
        let target = this.sessions.get(id)
        if (target === undefined) {
          if (sign > 0) this.sessions.set(id, (target = emptyTotals()))
        }
        if (target !== undefined) {
          totalsInto(target, c.session)
          if (sign < 0 && Object.keys(target).every((key) => target[key] === 0)
            && !this.recById.has(id) && !this.pending.has(id)) {
            this.sessions.delete(id)
          }
        }
      }
      if (c.turns.size > 0) {
        let turns = this.sessionTurns.get(id)
        if (turns === undefined) {
          if (sign > 0) this.sessionTurns.set(id, (turns = new Map()))
        }
        if (turns !== undefined) {
          for (const [turn, bucket] of c.turns) {
            let target = turns.get(turn)
            if (target === undefined) {
              if (sign < 0) continue
              turns.set(turn, (target = emptyTotals()))
            }
            totalsInto(target, bucket)
            if (sign < 0 && Object.keys(target).every((key) => target[key] === 0)) {
              const own = this.recById.get(id)?.turns?.[turn]
              if (own === undefined) turns.delete(turn)
            }
          }
        }
      }
      bump(this.cacheSessions, id, c.cacheSession)
      bump(this.cachePromptSessions, id, c.cachePromptSession)
      bump(this.cacheUnknownSessions, id, c.unknownSession)
      this.#applyNestedCounters(this.cacheTurns, id, c.cacheTurns, sign, bump)
      this.#applyNestedCounters(this.cachePromptTurns, id, c.cachePromptTurns, sign, bump)
      this.#applyNestedCounters(this.cacheUnknownTurns, id, c.unknownTurns, sign, bump)
    }
  }

  #applyNestedCounters(outer, id, contribution, sign, bump) {
    if (contribution.size === 0) return
    let inner = outer.get(id)
    if (inner === undefined) {
      if (sign < 0) return
      outer.set(id, (inner = new Map()))
    }
    for (const [turn, n] of contribution) bump(inner, turn, n)
    if (sign < 0 && inner.size === 0) outer.delete(id)
  }

  #recordContribution(rec, id) {
    const c = this.#emptyContribution(id)
    for (const day in rec.days) {
      c.days.set(day, { ...rec.days[day] })
    }
    for (const day in rec.models) {
      const models = rec.models[day]
      const byModel = new Map()
      for (const model in models) {
        const tokens = models[model]
        if (Number.isFinite(tokens) && tokens !== 0) byModel.set(model, tokens)
      }
      if (byModel.size > 0) c.models.set(day, byModel)
    }
    if (id !== '') {
      c.session = { ...rec.totals }
      for (const turn in rec.turns ?? {}) {
        c.turns.set(Number(turn), { ...(rec.turns ?? {})[turn] })
      }
    }
    if (!isPlainObject(rec.cacheDays) || (id !== '' && !isPlainObject(rec.cacheTurns))) {
      c.unknownSession = rec.totals.calls
      for (const day in rec.days) c.unknownDays.set(day, rec.days[day].calls)
      for (const turn in rec.turns ?? {}) c.unknownTurns.set(Number(turn), (rec.turns ?? {})[turn].calls)
      return c
    }
    let recordCacheCalls = 0
    let recordPrompt = 0
    for (const day in rec.cacheDays) {
      const count = rec.cacheDays[day]
      if (!Number.isFinite(count) || count <= 0) continue
      c.cacheDays.set(day, count)
      recordCacheCalls += count
    }
    for (const day in rec.cachePrompt ?? {}) {
      const prompt = (rec.cachePrompt ?? {})[day]
      if (!Number.isFinite(prompt) || prompt <= 0) continue
      c.cachePromptDays.set(day, prompt)
      recordPrompt += prompt
    }
    c.cacheCalls = recordCacheCalls
    if (id === '') return c
    c.cacheSession = recordCacheCalls
    c.cachePromptSession = recordPrompt
    for (const turn in rec.cacheTurns ?? {}) {
      const count = rec.cacheTurns[turn]
      if (!Number.isFinite(count) || count <= 0) continue
      c.cacheTurns.set(Number(turn), count)
    }
    for (const turn in rec.cachePromptTurns ?? {}) {
      const prompt = (rec.cachePromptTurns ?? {})[turn]
      if (!Number.isFinite(prompt) || prompt <= 0) continue
      c.cachePromptTurns.set(Number(turn), prompt)
    }
    return c
  }

  #liveContribution(id, mutate = true) {
    const c = this.#emptyContribution(id)
    const rec = this.recById.get(id)
    const offset = rec !== undefined && Number.isInteger(rec.lastSeq) ? rec.lastSeq : -1
    const list = this.pending.get(id)
    const kept = []
    if (list !== undefined) {
      for (const entry of list) {
        if (!Number.isInteger(entry.seq) || entry.seq < 0) continue
        if (entry.seq <= offset) continue
        kept.push(entry)
        if (entry.void === true) continue
        const day = dayKey(entry.time)
        const bucket = c.days.get(day) ?? c.days.set(day, emptyTotals()).get(day)
        addTotals(bucket, entry.totals)
        if (c.session === null) c.session = emptyTotals()
        addTotals(c.session, entry.totals)
        if (entry.model !== '') {
          let byModel = c.models.get(day)
          if (byModel === undefined) c.models.set(day, (byModel = new Map()))
          const key = modelKey(entry.provider, entry.model)
          byModel.set(key, (byModel.get(key) ?? 0) + totalTokens(entry.totals))
        }
        if (Number.isInteger(entry.turn)) {
          const turnBucket = c.turns.get(entry.turn) ?? c.turns.set(entry.turn, emptyTotals()).get(entry.turn)
          addTotals(turnBucket, entry.totals)
        }
        if (entry.cacheCounters === true) {
          const prompt = promptTokens(entry.totals)
          c.cacheDays.set(day, (c.cacheDays.get(day) ?? 0) + 1)
          c.cachePromptDays.set(day, (c.cachePromptDays.get(day) ?? 0) + prompt)
          c.cacheCalls += 1
          if (id !== '') {
            c.cacheSession += 1
            c.cachePromptSession += prompt
            if (Number.isInteger(entry.turn)) {
              c.cacheTurns.set(entry.turn, (c.cacheTurns.get(entry.turn) ?? 0) + 1)
              if (prompt > 0) {
                c.cachePromptTurns.set(entry.turn, (c.cachePromptTurns.get(entry.turn) ?? 0) + prompt)
              }
            }
          }
        }
      }
    }
    if (mutate) {
      if (kept.length === 0) this.pending.delete(id)
      else this.pending.set(id, kept)
    }
    if (rec !== undefined && id !== '') this.#unbookContribution(c, rec, kept)
    return c
  }

  #unbookContribution(c, rec, kept) {
    const slot = rec.lastSlot
    if (slot === null) return
    if (slot.counted !== true || slot.step === undefined) return
    let occupant
    for (const entry of kept) {
      if (entry.turn !== slot.turn || entry.step !== slot.step) continue
      if (!(entry.seq > slot.seq)) continue
      if (entry.independent === true) continue
      if (occupant === undefined || entry.seq > occupant.seq) occupant = entry
    }
    if (occupant === undefined) return
    const time = usableTime(slot.time) ? slot.time : settlementTimeOf(slot, rec, this.now)
    const day = dayKey(time)
    let bucket = c.days.get(day)
    if (bucket === undefined) c.days.set(day, (bucket = emptyTotals()))
    for (const key of Object.keys(bucket)) bucket[key] -= slot.totals[key] ?? 0
    if (slot.model !== '') {
      const byModel = c.models.get(day) ?? c.models.set(day, new Map()).get(day)
      const key = modelKey(slot.provider, slot.model)
      byModel.set(key, (byModel.get(key) ?? 0) - totalTokens(slot.totals))
    }
    if (c.session === null) c.session = emptyTotals()
    for (const key of Object.keys(c.session)) c.session[key] -= slot.totals[key] ?? 0
    if (Number.isInteger(slot.turn) && slot.turn >= 0) {
      const turnBucket = c.turns.get(slot.turn) ?? c.turns.set(slot.turn, emptyTotals()).get(slot.turn)
      for (const key of Object.keys(turnBucket)) turnBucket[key] -= slot.totals[key] ?? 0
    }
    if (slot.cacheCounters !== true) return
    const prompt = promptTokens(slot.totals)
    const dec = (map, key, amount) => map.set(key, (map.get(key) ?? 0) - amount)
    dec(c.cacheDays, day, 1)
    dec(c.cachePromptDays, day, prompt)
    c.cacheCalls -= 1
    c.cacheSession -= 1
    c.cachePromptSession -= prompt
    if (!Number.isInteger(slot.turn) || slot.turn < 0) return
    dec(c.cacheTurns, slot.turn, 1)
    dec(c.cachePromptTurns, slot.turn, prompt)
  }

  /** Full rebuild across DSH + enabled external sources. */
  #rebuild() {
    this.days.clear()
    this.sessions.clear()
    this.modelsByDay.clear()
    this.sessionTurns.clear()
    this.cacheDays.clear()
    this.cacheSessions.clear()
    this.cacheTurns.clear()
    this.cachePromptDays.clear()
    this.cachePromptSessions.clear()
    this.cachePromptTurns.clear()
    this.cacheUnknownDays.clear()
    this.cacheUnknownSessions.clear()
    this.cacheUnknownTurns.clear()
    this.slotById.clear()
    this.allCalls = 0
    this.allCacheCalls = 0
    this.allCacheUnknown = 0
    this.recById.clear()
    this.contribLive.clear()
    for (const agg of this.sourceAggs.values()) clearAgg(agg)

    // 1. DSH historical records + live pending settlements
    for (const rec of this.#ownedRecords()) {
      const id = normalizeSessionId(rec.id)
      if (id !== '') {
        this.recById.set(id, rec)
        this.slotById.set(id, rec.lastSlot)
      }
      this.#applyContribution(this.#recordContribution(rec, id), 1)
    }
    for (const id of [...this.pending.keys()]) {
      const c = this.#liveContribution(id)
      this.contribLive.set(id, c)
      this.#applyContribution(c, 1)
    }

    // 2. Enabled external sources (Codex CLI & Antigravity CLI)
    for (const source of EXTERNAL_SOURCE_IDS) {
      if (!this.externalSettings[source].enabled) continue
      const sourceAgg = this.sourceAggs.get(source)
      for (const rec of this.#ownedExternalRecords(source)) {
        const c = this.#recordContribution(rec, '')
        this.#applyDayContribution(sourceAgg, c, 1)
        this.#applyDayContribution(this, c, 1)
      }
      sourceAgg.allCalls = totalCalls(sourceAgg.days)
      sourceAgg.allCacheCalls = sumCacheCalls(sourceAgg.cacheDays)
    }

    const dshAgg = this.sourceAggs.get('dsh')
    if (dshAgg) {
      dshAgg.allCalls = totalCalls(dshAgg.days)
      dshAgg.allCacheCalls = sumCacheCalls(dshAgg.cacheDays)
    }
    this.allCalls = totalCalls(this.days)
    this.allCacheCalls = sumCacheCalls(this.cacheDays)
  }

  #refreshLive(id) {
    const old = this.contribLive.get(id)
    if (old !== undefined) this.#applyContribution(old, -1)
    const next = this.#liveContribution(id)
    this.contribLive.set(id, next)
    this.#applyContribution(next, 1)
    const dshAgg = this.sourceAggs.get('dsh')
    if (dshAgg) {
      dshAgg.allCalls = totalCalls(dshAgg.days)
      dshAgg.allCacheCalls = sumCacheCalls(dshAgg.cacheDays)
    }
    this.allCalls = totalCalls(this.days)
    this.allCacheCalls = sumCacheCalls(this.cacheDays)
  }

  /** Test hook: force the full rebuild so incremental results can be compared. */
  rebuildAggregates() {
    this.#rebuild()
  }

  #emit() {
    if (this.disposed) return
    for (const fn of this.listeners) {
      try {
        fn()
      } catch {
        // 一个订阅者出错不影响其他订阅者
      }
    }
  }

  // ── persistence ───────────────────────────────────────────────────────────

  #readCacheFile(file) {
    let link
    try {
      link = fs.lstatSync(file)
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return { raw: undefined }
    }
    if (!link.isFile()) return { raw: undefined }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)
    let fd
    try {
      fd = fs.openSync(file, flags)
    } catch (error) {
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { unreadable: true }
      return { raw: undefined }
    }
    try {
      const st = fs.fstatSync(fd)
      // ino-ok: 这里只读 —— 只判「打开的还是 stat 看到的那一个」，最坏是读到同名新文件的内容，不写不删。
      if (!st.isFile() || st.size > this.maxCacheBytes || st.dev !== link.dev || st.ino !== link.ino) return { raw: undefined }
      if (st.nlink <= 1) {
        try { fs.fchmodSync(fd, 0o600) } catch { /* best effort */ }
      }
      const buffer = Buffer.alloc(st.size)
      let offset = 0
      while (offset < buffer.length) {
        const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      return { raw: buffer.subarray(0, offset).toString('utf8') }
    } finally {
      try { fs.closeSync(fd) } catch { /* closing is best effort */ }
    }
  }

  #readJsonWithBackup(primaryFile) {
    let damaged = false
    let denied = false
    for (const file of [primaryFile, `${primaryFile}.bak`]) {
      const result = this.#readCacheFile(file)
      if (result.unreadable === true) {
        denied = true
        continue
      }
      if (result.raw === undefined) {
        if (fs.existsSync(file)) damaged = true
        continue
      }
      try {
        return { data: JSON.parse(result.raw), damaged: damaged || file.endsWith('.bak'), denied: false }
      } catch {
        damaged = true
      }
    }
    return { data: undefined, damaged, denied }
  }

  #readExternalConfig() {
    try {
      if (!this.#cacheInsideHome()) return null
      const result = this.#readCacheFile(this.externalConfigFile)
      if (typeof result.raw !== 'string') return null
      const data = JSON.parse(result.raw)
      if (!isPlainObject(data) || data.v !== EXTERNAL_CONFIG_VERSION) return null
      const consent = data.consent === 'granted' || data.consent === 'declined' ? data.consent : null
      return { consent, sources: isPlainObject(data.sources) ? data.sources : {} }
    } catch {
      return null
    }
  }

  #writeExternalConfig() {
    try {
      if (this.cacheDenied || !this.#cacheInsideHome() || !this.#ensureCacheDir() || !this.#cacheInsideHome()) return false
      const payload = JSON.stringify({
        v: EXTERNAL_CONFIG_VERSION,
        consent: this.externalConsent,
        sources: {
          codex: {
            enabled: this.externalSettings.codex.enabled,
            dir: this.externalSettings.codex.customDir,
          },
          antigravity: {
            enabled: this.externalSettings.antigravity.enabled,
            dir: this.externalSettings.antigravity.customDir,
          },
        },
      })
      const tmp = `${this.externalConfigFile}.${process.pid}.${randomBytes(12).toString('hex')}.tmp`
      let created = false
      try {
        const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600)
        created = true
        try {
          fs.writeSync(fd, payload)
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        fs.renameSync(tmp, this.externalConfigFile)
      } catch (error) {
        if (created) try { fs.unlinkSync(tmp) } catch { /* ignore */ }
        throw error
      }
      return true
    } catch {
      return false
    }
  }

  #loadExternalCache() {
    try {
      if (!this.#cacheInsideHome()) return
      const { data, damaged, denied } = this.#readJsonWithBackup(this.externalCacheFile)
      if (denied) return
      if (!isPlainObject(data)) {
        if (damaged) {
          for (const id of EXTERNAL_SOURCE_IDS) {
            const rt = this.external.get(id)
            if (rt) rt.cacheDamaged = true
          }
        }
        return
      }
      if (Number.isInteger(data.v) && data.v > EXTERNAL_INDEX_VERSION) {
        this.externalCacheNewer = true
        return
      }
      if (data.v !== EXTERNAL_INDEX_VERSION) return
      for (const source of EXTERNAL_SOURCE_IDS) {
        const rt = this.external.get(source)
        if (!rt) continue
        rt.cacheDamaged = damaged
        rt.cacheDropped = 0
        const bucket = data[source]
        if (!isPlainObject(bucket) || !isPlainObject(bucket.files)) continue
        for (const [file, raw] of Object.entries(bucket.files)) {
          if (rt.records.has(file)) continue
          const restored = restoreExternalRecord(source, raw)
          if (restored === undefined) {
            rt.cacheDropped += 1
            continue
          }
          rt.records.set(file, restored)
        }
        this.#dedupeExternalSessions(source)
      }
    } catch {
      // Corrupt external cache: rescan on refresh().
    }
  }

  #load() {
    try {
      if (!this.#cacheInsideHome()) {
        this.cacheDamaged = true
        return
      }
      const { data, damaged, denied } = this.#readJsonWithBackup(this.file)
      this.cacheDamaged = damaged
      this.cacheDenied = denied
      this.cacheDropped = 0
      try {
        const fd = fs.openSync(this.dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0))
        try { if (fs.fstatSync(fd).isDirectory()) fs.fchmodSync(fd, 0o700) } finally { fs.closeSync(fd) }
      } catch { /* best effort */ }
      if (!isPlainObject(data)) return
      if (Number.isInteger(data.v) && data.v > INDEX_VERSION) {
        this.cacheNewer = true
        return
      }
      if (![INDEX_VERSION, 10, 9, 8, 7, 6].includes(data?.v)) return
      if (!isPlainObject(data.files)) return
      for (const [file, rec] of Object.entries(data.files)) {
        const restored = restoreRecord(rec)
        if (restored === undefined) {
          this.cacheDropped += 1
          continue
        }
        restored.tzOffset = data.v >= 10 && Number.isFinite(rec.tzOffset) ? rec.tzOffset : NO_TZ
        this.records.set(file, restored)
      }
      if (data.v >= 7 && typeof data.pending === 'object' && data.pending !== null) {
        for (const [id, list] of Object.entries(data.pending)) {
          if (!Array.isArray(list)) continue
          const entries = []
          for (const entry of list) {
            const restored = restorePending(entry)
            if (restored !== undefined) entries.push(restored)
          }
          if (entries.length > 0) this.pending.set(id, entries)
        }
      }
      if (isPlainObject(data.slots)) {
        for (const [id, state] of Object.entries(data.slots)) {
          if (!isPlainObject(state)) continue
          const list = this.pending.get(id) ?? []
          const entry = Number.isInteger(state.seq) ? list.find((item) => item.seq === state.seq) : undefined
          this.liveLast.set(id, {
            turn: Number.isInteger(state.turn) ? state.turn : undefined,
            step: Number.isInteger(state.step) ? state.step : undefined,
            entry,
            closed: entry === undefined && state.closed === true,
          })
        }
      }
      const retries = mergeRetryMarks(data)
      for (const [id, slots] of Object.entries(retries.marks)) {
        this.retryMarks.set(id, new Map(Object.entries(slots)))
      }
      for (const [id, keys] of Object.entries(retries.closed)) this.closedSlots.set(id, new Set(keys))
      this.loaded = true
      this.#dedupeSessions()
      this.#rebuild()
    } catch {
      // 没有缓存或缓存坏了：当作第一次运行，等 refresh() 扫盘。
    }
  }

  #cacheInsideHome() {
    if (isPseudoFsPath(this.home) || isPseudoFsPath(this.dir)) return false
    let homeReal
    try {
      homeReal = fs.realpathSync(this.home)
    } catch {
      return false
    }
    const inside = (real) => real === homeReal || real.startsWith(homeReal + path.sep)
    let probe = path.resolve(this.dir)
    for (let depth = 0; depth < 64; depth += 1) {
      try {
        return inside(fs.realpathSync(probe))
      } catch {
        const parent = path.dirname(probe)
        if (parent === probe) return false
        probe = parent
      }
    }
    return false
  }

  #scheduleSave() {
    if (this.disposed) return
    if (this.saveTimer !== undefined) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      this.#save()
    }, this.saveDebounceMs)
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref()
  }

  #ensureCacheDir() {
    if (isPseudoFsPath(this.dir) || isPseudoFsPath(this.home)) return false
    const targets = [path.join(this.home, 'cache'), this.dir]
    const isRealDir = (target) => {
      try {
        return fs.lstatSync(target).isDirectory()
      } catch {
        return false
      }
    }
    for (const target of targets) {
      let st
      try {
        st = fs.statSync(target)
      } catch {
        st = undefined
      }
      if (st !== undefined) {
        if (!st.isDirectory()) return false
        if (!this.#cacheInsideHome()) return false
        continue
      }
      try {
        fs.mkdirSync(target, { mode: 0o700 })
      } catch (error) {
        if (error?.code !== 'EEXIST') return false
      }
      if (!isRealDir(target)) return false
      if (!this.#cacheInsideHome()) return false
    }
    return true
  }

  #save() {
    try {
      if (this.cacheDenied) return
      if (!this.#cacheInsideHome()) return
      if (!this.#ensureCacheDir()) return
      if (!this.#cacheInsideHome()) return
      if (this.savePromise !== undefined) {
        this.#scheduleSave()
        return
      }
      this.savePromise = this.#saveAsync().catch(() => {}).finally(() => {
        this.savePromise = undefined
      })
    } catch {
      // 缓存写不进去不影响读数
    }
  }

  async #saveAsync() {
    let ok = true
    if (!this.cacheNewer) {
      ok = await this.#saveFileAsync(this.file, (lock) => this.#writeCache(lock))
    }
    if (this.externalDirty && this.hasEnabledExternalSources() && !this.externalCacheNewer && !this.disposed) {
      const extOk = await this.#saveFileAsync(this.externalCacheFile, (lock) => this.#writeExternalCache(lock))
      if (extOk) this.externalDirty = false
      ok = ok && extOk
    }
    return ok
  }

  async #saveFileAsync(targetFile, writer) {
    const deadline = Date.now() + SAVE_LOCK_WAIT_MS
    for (;;) {
      if (this.disposed) return false
      const lock = this.#acquireLock(targetFile)
      if (lock.ok) {
        try {
          return writer(lock)
        } finally {
          this.#releaseLock(lock)
        }
      }
      if (lock.ok !== true && lock.reason === 'blocked') {
        this.cacheLocked = true
        return false
      }
      if (Date.now() >= deadline) {
        this.#scheduleSave()
        return false
      }
      await new Promise((resolve) => { setTimeout(resolve, SAVE_LOCK_RETRY_MS).unref?.() })
    }
  }

  #saveSync() {
    return this.#saveFileSync(this.file, (lock) => this.#writeCache(lock))
  }

  #saveExternalSync() {
    const ok = this.#saveFileSync(this.externalCacheFile, (lock) => this.#writeExternalCache(lock))
    if (ok) this.externalDirty = false
    return ok
  }

  #saveFileSync(targetFile, writer) {
    const deadline = Date.now() + SAVE_LOCK_DISPOSE_WAIT_MS
    for (;;) {
      const lock = this.#acquireLock(targetFile)
      if (lock.ok) {
        try {
          return writer(lock)
        } finally {
          this.#releaseLock(lock)
        }
      }
      if (lock.ok !== true && lock.reason === 'blocked') {
        this.cacheLocked = true
        return false
      }
      if (Date.now() >= deadline) return false
      sleepSync(SAVE_LOCK_RETRY_MS)
    }
  }

  #acquireLock(targetFile = this.file) {
    const file = `${targetFile}.lock`
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let fd
      try {
        fd = fs.openSync(file, flags, 0o600)
      } catch (error) {
        if (error?.code !== 'EEXIST') return { ok: false, reason: 'blocked' }
        const seen = this.#lockState(file, uid)
        if (seen.state === 'foreign') return { ok: false, reason: 'blocked' }
        if (seen.state !== 'stale') return { ok: false, reason: 'busy' }
        try {
          const again = fs.lstatSync(file, { bigint: true })
          if (lockIdOf(again) !== seen.id) return { ok: false, reason: 'busy' }
          fs.unlinkSync(file)
        } catch {
          return { ok: false, reason: 'busy' }
        }
        continue
      }
      let id
      try {
        id = lockIdOf(fs.fstatSync(fd, { bigint: true }))
        fs.writeSync(fd, `${process.pid} ${PROCESS_START_TICK}\n`)
      } catch {
        // The lock still exists even if the note could not be written.
      } finally {
        try { fs.closeSync(fd) } catch { /* ignore */ }
      }
      return { ok: true, file, id }
    }
    return { ok: false, reason: 'busy' }
  }

  #lockState(file, uid) {
    let st
    try {
      st = fs.lstatSync(file, { bigint: true })
    } catch (error) {
      return { state: error?.code === 'ENOENT' ? 'missing' : 'foreign' }
    }
    if (!st.isFile() || (uid !== undefined && Number(st.uid) !== uid)) return { state: 'foreign' }
    const age = Date.now() - Number(st.mtimeMs)
    const owner = readLockOwner(file)
    if (owner !== undefined) {
      if (owner.pid !== process.pid) {
        if (!processAlive(owner.pid)) return { state: 'stale', id: lockIdOf(st) }
        if (owner.tick > 0) {
          const live = procStartTick(owner.pid)
          if (live !== undefined && live !== owner.tick) return { state: 'stale', id: lockIdOf(st) }
        }
      }
      if (age > SAVE_LOCK_ANCIENT_MS) return { state: 'stale', id: lockIdOf(st) }
      return { state: 'busy', id: lockIdOf(st) }
    }
    if (age > SAVE_LOCK_STALE_MS) return { state: 'stale', id: lockIdOf(st) }
    return { state: 'busy', id: lockIdOf(st) }
  }

  #releaseLock(lock) {
    try {
      const st = fs.lstatSync(lock.file, { bigint: true })
      if (lockIdOf(st) !== lock.id) return false
      fs.unlinkSync(lock.file)
      return true
    } catch {
      return false
    }
  }

  #touchLock(lock) {
    const now = new Date()
    try { fs.utimesSync(lock.file, now, now) } catch { /* ignore */ }
  }

  #atomicReplace(targetFile, currentRaw, body, lock) {
    const tmp = `${targetFile}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`
    let created = false
    try {
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600)
      created = true
      try {
        fs.writeSync(fd, body)
        this.#touchLock(lock)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      try {
        if (typeof currentRaw === 'string') {
          JSON.parse(currentRaw)
          fs.renameSync(targetFile, `${targetFile}.bak`)
        }
      } catch {
        // unreadable/corrupt main file: leave existing .bak alone
      }
      this.#touchLock(lock)
      fs.renameSync(tmp, targetFile)
    } catch (error) {
      if (created) try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      throw error
    }
  }

  #writeCache(lock) {
    const current = this.#readCacheFile(this.file)
    if (current.unreadable === true) {
      this.cacheDenied = true
      return false
    }
    let disk
    if (typeof current.raw === 'string') {
      try { disk = JSON.parse(current.raw) } catch { disk = undefined }
    }
    if (isPlainObject(disk) && Number.isInteger(disk.v) && disk.v > INDEX_VERSION) {
      this.cacheNewer = true
      return false
    }
    if (!isPlainObject(disk)) {
      const bak = this.#readCacheFile(`${this.file}.bak`)
      if (typeof bak.raw === 'string') {
        try {
          const older = JSON.parse(bak.raw)
          if (isPlainObject(older) && Number.isInteger(older.v) && older.v > INDEX_VERSION) {
            this.cacheNewer = true
            return false
          }
        } catch { /* ignore */ }
      }
    }
    const files = {}
    for (const [file, rec] of this.records) if (rec.alias !== true) files[file] = rec
    const pending = {}
    for (const [id, list] of this.pending) if (list.length > 0) pending[id] = list
    this.#touchLock(lock)
    const slots = this.#slotsForSave()
    const mergedFiles = mergeRecords(files, disk)
    const settledSeq = new Map()
    for (const raw of Object.values(mergedFiles)) {
      if (!isPlainObject(raw)) continue
      const id = normalizeSessionId(typeof raw.id === 'string' ? raw.id : '')
      if (id === '') continue
      const seq = Number.isInteger(raw.lastSeq) ? raw.lastSeq : -1
      if (seq > (settledSeq.get(id) ?? -1)) settledSeq.set(id, seq)
    }
    const mergedPending = mergePending(pending, disk, settledSeq)
    const retries = mergeRetryMarks(disk, this.retryMarks)
    const body = JSON.stringify({
      v: INDEX_VERSION,
      files: mergedFiles,
      pending: mergedPending,
      slots: mergeSlots(slots, isPlainObject(disk) ? disk.slots : undefined, mergedPending, retries),
      closedSlots: retries.closed,
      retryMarks: retries.marks,
    })
    this.#atomicReplace(this.file, current.raw, body, lock)
    this.cacheDamaged = false
    this.cacheDropped = 0
    return true
  }

  #writeExternalCache(lock) {
    const current = this.#readCacheFile(this.externalCacheFile)
    if (current.unreadable === true) {
      this.cacheDenied = true
      return false
    }
    let disk
    if (typeof current.raw === 'string') {
      try { disk = JSON.parse(current.raw) } catch { disk = undefined }
    }
    if (isPlainObject(disk) && Number.isInteger(disk.v) && disk.v > EXTERNAL_INDEX_VERSION) {
      this.externalCacheNewer = true
      return false
    }
    const payload = { v: EXTERNAL_INDEX_VERSION }
    for (const source of EXTERNAL_SOURCE_IDS) {
      const rt = this.external.get(source)
      const mine = {}
      if (rt) {
        for (const [file, rec] of rt.records) if (rec.alias !== true) mine[file] = rec
      }
      const diskFiles = isPlainObject(disk?.[source]) ? disk[source].files : undefined
      payload[source] = { files: mergeExternalRecords(source, mine, diskFiles) }
    }
    this.#atomicReplace(this.externalCacheFile, current.raw, JSON.stringify(payload), lock)
    for (const source of EXTERNAL_SOURCE_IDS) {
      const rt = this.external.get(source)
      if (rt) {
        rt.cacheDamaged = false
        rt.cacheDropped = 0
      }
    }
    return true
  }

  #slotsForSave() {
    const slots = {}
    for (const [id, state] of this.liveLast) {
      const holdsPending = state.entry !== undefined && (this.pending.get(id)?.includes(state.entry) ?? false)
      const closedNow = this.closedSlots.get(id)
      if (!holdsPending && (closedNow?.size ?? 0) === 0) continue
      slots[id] = {
        turn: Number.isInteger(state.turn) ? state.turn : null,
        step: Number.isInteger(state.step) ? state.step : null,
        closed: state.closed === true,
        seq: state.entry !== undefined && Number.isInteger(state.entry.seq) ? state.entry.seq : null,
      }
    }
    return slots
  }
}
