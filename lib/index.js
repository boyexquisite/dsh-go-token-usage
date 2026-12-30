import { lstatSync, readFileSync, rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { UsageLedger } from './ledger.js'
import { renderUsageImage } from './render.js'
import { EXTERNAL_SOURCE_IDS, isExternalSource, settlementOf } from './tally.js'
import {
  clientLabel,
  imagePanelData,
  resolveFilterSource,
  scopeSource,
  stripData,
  summaryText,
  turnNoteData,
  usageData,
  usageView,
  localizedVerify,
  verifyMessages,
  words,
} from './view.js'
import { peakPanelData, peakPanelView } from './peak.js'

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const name = PKG.name

// Unhandled refresh rejections can terminate the DSH host.
function kickRefresh(ledger) {
  try {
    const p = ledger.refresh()
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch {
    // 同步抛出同样不能让它冒到事件循环里
  }
}

const SCAN_DEBOUNCE_MS = 1500
const POLL_MS = 20_000
// The native bridge flushes a full feed at most four times per second.
const FEED_FLUSH_MS = 250
const MAX_VIEW_WAIT_MS = 1500 // Leave headroom for the bridge's 3 s view timeout.
const IMAGE_CACHE_MAX = 8
// Several plugin instances can publish into the same package directory.
const retainedFiles = new Set()
const FILTER_CACHE_MAX = 64

// The native bridge expires pending actions after 60 s. A cold scan plus an
// independent recount can outlive that window on a phone.
const BACKGROUND = Symbol('background')
async function waitForPanel(work, signal, onCancel) {
  let timer, abort
  const limit = new Promise(resolve => {
    abort = () => {
      onCancel?.()
      resolve(undefined)
    }
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => resolve(BACKGROUND), 45_000)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, limit])
  } finally {
    signal?.removeEventListener('abort', abort)
    clearTimeout(timer)
  }
}

const verifying = { zh: words('zh').verifying, en: words('en').verifying }

export function apply(ctx, options = {}) {
  const ledger = new UsageLedger(options)
  const lastImages = new Map()
  const selectedSources = new Map()
  const feeds = new Set()
  const panelFeeds = new Map()
  const minuteListeners = new Set()
  let minuteTimer
  const renderControllers = new Map()
  const verifications = new Map()
  let pollTimer
  let scanTimer
  let disposed = false
  let configVersion = 0
  let refreshController = new AbortController()
  let offLayout
  let refreshPanel

  const scopeKeyOf = (scope) => JSON.stringify([scope?.backend || 'dsh', scope?.sessionId ?? ''])
  const defaultFilter = (scope) => {
    const source = scopeSource(scope)
    return isExternalSource(source) ? source : 'all'
  }
  const requestedFor = (scope) => selectedSources.get(scopeKeyOf(scope)) ?? defaultFilter(scope)
  const filterFor = (scope) => resolveFilterSource(ledger, requestedFor(scope))

  const trimFilters = (keep = undefined) => {
    if (disposed || selectedSources.size <= FILTER_CACHE_MAX) return
    const open = new Set([...panelFeeds.values()].map(subscriber => subscriber.key))
    for (const old of selectedSources.keys()) {
      if (selectedSources.size <= FILTER_CACHE_MAX) break
      if (old !== keep && !open.has(old)) selectedSources.delete(old)
    }
  }

  const rememberFilter = (scope, source) => {
    const key = scopeKeyOf(scope)
    selectedSources.delete(key)
    if (source === defaultFilter(scope)) return
    selectedSources.set(key, source)
    trimFilters(key)
  }

  const viewStateFor = (scope) => {
    const cfg = ledger.externalConfig()
    const sources = ledger.availableSources()
    const selectedSource = filterFor(scope)
    return {
      sources,
      selectedSource,
      // Older bridges can only merge data into nodes already on screen.
      showImage: !refreshPanel || imageFor(scope, selectedSource) !== null,
      externalEnabled: cfg.anyEnabled,
      externalPromptOpen: !cfg.anyEnabled && cfg.consent === null && cfg.anyDetected,
      clients: cfg.sources,
    }
  }

  function cancelJobs() {
    refreshController.abort()
    if (!disposed) refreshController = new AbortController()
    for (const controller of renderControllers.values()) controller.abort()
    renderControllers.clear()
    for (const job of verifications.values()) job.controller.abort()
    verifications.clear()
  }

  async function verifySource(source, signal) {
    await ledger.refresh({ retryFailed: true })
    signal.throwIfAborted()
    const revision = ledger.verificationRevision(source)
    const recount = await ledger.recount(source, signal)
    signal.throwIfAborted()
    // A large recount can span an entire polling interval. Catch up with
    // appends before comparing and avoid reporting a moving log as drift.
    await ledger.refresh()
    signal.throwIfAborted()
    return verifyMessages(ledger, recount, source, revision !== ledger.verificationRevision(source))
  }

  // One independent recount per client. Each tap keeps its locale and can
  // stop waiting without cancelling another panel's work.
  async function sharedVerify(source, signal) {
    let job = verifications.get(source)
    if (!job) {
      const controller = new AbortController()
      const result = verifySource(source, controller.signal)
        .catch(() => ({ zh: words('zh').verifyFailGeneric, en: words('en').verifyFailGeneric }))
        .then(note => {
          if (verifications.get(source)?.controller === controller) {
            verifications.delete(source)
            ledger.setVerification(source, note)
          }
          return note
        })
      job = { controller, result, users: 0, background: false }
      verifications.set(source, job)
    }
    if (job.background) return verifying
    job.users++
    const release = () => {
      if (--job.users === 0 && !job.background && verifications.get(source) === job) {
        verifications.delete(source)
        job.controller.abort()
      }
    }
    const stop = signal ? AbortSignal.any([signal, job.controller.signal]) : job.controller.signal
    try {
      const answer = await waitForPanel(job.result, stop, release)
      if (answer !== BACKGROUND) return answer
      if (stop.aborted) return undefined
      if (verifications.get(source) !== job) return job.result
      if (!job.background) {
        job.background = true
        ledger.setVerification(source, verifying)
      }
      return verifying
    } finally {
      if (!stop.aborted) release()
    }
  }

  const scanSoon = () => {
    if (disposed || scanTimer !== undefined) return
    scanTimer = setTimeout(() => {
      scanTimer = undefined
      kickRefresh(ledger)
    }, SCAN_DEBOUNCE_MS)
    if (typeof scanTimer.unref === 'function') scanTimer.unref()
  }

  const stopPolling = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
  }

  const startPolling = () => {
    if (disposed || pollTimer !== undefined) return
    pollTimer = setInterval(() => kickRefresh(ledger), POLL_MS)
    if (typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  const imageKeyFor = (scope, source) => `${scopeKeyOf(scope)}\0${source}`

  function forgetImage(key) {
    retainedFiles.delete(lastImages.get(key)?.file)
    lastImages.delete(key)
  }

  function clearImages() {
    for (const key of lastImages.keys()) forgetImage(key)
  }

  function trimImages(keep) {
    if (disposed || lastImages.size <= IMAGE_CACHE_MAX) return
    const open = new Set([...panelFeeds.values()].map(subscriber => subscriber.key))
    for (const [key, image] of lastImages) {
      if (lastImages.size <= IMAGE_CACHE_MAX) break
      if (key === keep) continue
      const selected = filterFor(image.scope) === image.source
      if (selected && open.has(scopeKeyOf(image.scope))) continue
      forgetImage(key)
      if (selected) refreshPanel?.(image.scope)
    }
  }

  const rememberImage = (scope, source, image) => {
    const key = imageKeyFor(scope, source)
    forgetImage(key)
    lastImages.set(key, { ...image, scope, source })
    retainedFiles.add(image.file)
    trimImages(key)
  }

  const imageFor = (scope, source) => {
    const key = imageKeyFor(scope, source)
    const image = lastImages.get(key)
    if (image === undefined) return null
    let present = false
    try { present = lstatSync(image.file, { throwIfNoEntry: false })?.isFile() } catch {}
    if (!present) {
      forgetImage(key)
      refreshPanel?.(scope)
      return null
    }
    return image
  }

  const buildPanelData = (scope, locale, batch = undefined) => {
    const data = usageData(ledger, scope, locale, requestedFor(scope), batch)
    const source = data.selectedSource
    return {
      ...data,
      ...(verifications.get(source)?.background ? { lastVerify: words(locale).verifying } : {}),
      ...imagePanelData(imageFor(scope, source), locale),
    }
  }

  // The native bridge merges a patch into *every* locale for this scope.
  // Mixed-language subscribers need independent, localized data emissions.
  function panelPatch(scope, locale, data = undefined, publish = false) {
    const key = scopeKeyOf(scope)
    let mixed = false
    for (const [push, subscriber] of panelFeeds) {
      if (subscriber.key !== key) continue
      if (subscriber.language !== words(locale)) mixed = true
      if (publish) {
        try { push() } catch { subscriber.off() }
      }
    }
    if (mixed) return []
    return [{ type: 'patch', id: 'usage', data: data ?? buildPanelData(scope, locale) }]
  }

  // A second filter change can queue another bridge flush while a GET is
  // waiting for the first. Recheck the matching feeds before rendering.
  function panelView(scope, caps) {
    const key = scopeKeyOf(scope)
    const language = words(caps?.locale)
    const deadline = performance.now() + MAX_VIEW_WAIT_MS
    const whenReady = () => {
      ledger.syncExternalSettings()
      let ready = 0
      for (const feed of panelFeeds.values()) {
        if (feed.key === key && feed.language === language) ready = Math.max(ready, feed.ready)
      }
      const wait = Math.ceil(Math.min(ready, deadline) - performance.now())
      if (wait <= 0) return usageView(scope, caps, viewStateFor(scope))
      // A promise continuation may run before other timers due in this turn.
      return delay(wait).then(() => delay(1)).then(whenReady)
    }
    return whenReady()
  }

  function feed(scope, emit, build, { language = null, minute = false } = {}) {
    if (disposed) return () => {}
    ledger.syncExternalSettings()
    let cancelMinute
    const push = (_reason = undefined, batch = undefined) => {
      if (disposed || !feeds.has(off)) return
      const data = build(scope, batch)
      try { emit(data) } catch (error) {
        off()
        throw error
      }
      const panel = language && panelFeeds.get(push)
      if (panel) {
        const state = JSON.stringify([configVersion, data.selectedSource, data.imageSrc, data.clientShare?.labels])
        if (panel.state && panel.state !== state) panel.ready = performance.now() + FEED_FLUSH_MS + 1
        panel.state = state
      }
    }
    const unsubscribe = ledger.listen(push)
    const off = () => {
      if (!feeds.delete(off)) return
      unsubscribe()
      cancelMinute?.()
      if (panelFeeds.delete(push)) {
        trimFilters()
        trimImages()
      }
      if (feeds.size === 0) stopPolling()
    }
    feeds.add(off)
    if (language) panelFeeds.set(push, { key: scopeKeyOf(scope), language, off, ready: 0, state: '' })
    try { push() } catch (error) {
      off()
      throw error
    }
    if (disposed || !feeds.has(off)) return off
    if (minute) cancelMinute = everyMinute(() => {
      if (!ledger.syncExternalSettings()) push()
    })
    startPolling()
    kickRefresh(ledger)
    return off
  }

  // Align all open panels with the price boundary, even if the first panel
  // opened a few seconds before the switch.
  function scheduleMinute() {
    if (disposed || minuteTimer || !minuteListeners.size) return
    minuteTimer = setTimeout(() => {
      minuteTimer = undefined
      for (const push of minuteListeners) {
        try { push() } catch { minuteListeners.delete(push) }
      }
      scheduleMinute()
    }, 60_000 - Date.now() % 60_000)
    minuteTimer.unref?.()
  }

  function everyMinute(push) {
    if (disposed) return () => {}
    minuteListeners.add(push)
    scheduleMinute()
    return () => {
      minuteListeners.delete(push)
      if (minuteListeners.size === 0) {
        clearTimeout(minuteTimer)
        minuteTimer = undefined
      }
    }
  }

  kickRefresh(ledger)

  ctx.on('session/event', (session, event) => {
    if (disposed) return
    if (event?.type === 'llm/retry-started') {
      ledger.noteRetryStarted(session?.id, event?.data?.turn, event?.data?.step, event?.seq)
      return
    }
    const settlement = settlementOf(event)
    if (settlement === undefined || settlement.rejected === true) return
    ledger.noteLive(
      session?.id,
      settlement.seq,
      settlement.time,
      settlement.totals,
      settlement.model,
      settlement.turn,
      settlement.provider,
      settlement.step,
      settlement.cacheCounters,
      settlement.closesSlot,
    )
    scanSoon()
  })

  ctx.effect(() => () => {
    disposed = true
    for (const off of feeds) off()
    clearTimeout(minuteTimer)
    minuteTimer = undefined
    minuteListeners.clear()
    stopPolling()
    if (scanTimer !== undefined) clearTimeout(scanTimer)
    scanTimer = undefined
    cancelJobs()
    clearImages()
    offLayout?.()
    ledger.dispose()
  })

  ctx.inject(['dshGo'], (ctx) => {
    refreshPanel = typeof ctx.dshGo.refresh === 'function'
      ? scope => { try { ctx.dshGo.refresh('usage', scope) } catch {} }
      : undefined
    // Client options live in the view, outside the data feed.
    const layoutKey = () => {
      const cfg = ledger.externalConfig()
      const clients = EXTERNAL_SOURCE_IDS.map(id => [cfg.sources[id].enabled, cfg.sources[id].detected])
      return JSON.stringify([cfg.consent, ledger.availableSources(), clients])
    }
    let layout = layoutKey()
    offLayout?.()
    offLayout = ledger.listen(reason => {
      if (reason !== 'scan' && reason !== 'settings') return
      // A second host can change the saved choices during a scan.
      const hadImages = reason === 'settings' && lastImages.size > 0
      if (reason === 'settings') {
        configVersion++
        cancelJobs()
        clearImages()
        for (const [key, value] of selectedSources) {
          if (isExternalSource(value) && !ledger.externalSettings[value].enabled) selectedSources.delete(key)
        }
      }
      const next = layoutKey()
      if (layout === next && !hadImages) return
      layout = next
      ctx.dshGo.refresh?.('usage')
    })

    const settingsChanged = w => [{ type: 'refresh' }, { type: 'toast', text: w.settingsChanged }]

    const changeClients = (scope, event, enabled, id = null) => {
      if (disposed) return []
      const w = words(event?.locale)
      if (id === null && EXTERNAL_SOURCE_IDS.some(key => ledger.externalSettings[key].enabled !== enabled)) selectedSources.clear()
      const saved = ledger.setExternalSources(id === null
        ? Object.fromEntries(EXTERNAL_SOURCE_IDS.map((source) => [source, enabled]))
        : { [id]: enabled })
      if (ledger.hasEnabledExternalSources()) kickRefresh(ledger)
      const text = id === null ? (enabled ? w.externalEnabledToast : w.externalDisabledToast)
        : w.sourceToggledToast(clientLabel(id, event?.locale), enabled)
      return [
        { type: 'refresh' },
        ...panelPatch(scope, event?.locale),
        { type: 'toast', text: saved ? text.slice(0, 40) : w.settingsNotSaved },
      ]
    }

    // A cold scan can outlast the user's first tap. Never export a blank
    // snapshot or discard a scan still shared with other panels.
    const waitForUsage = async (signal, w) => {
      if (signal.aborted) return []
      const work = ledger.refresh().then(() => true, () => false)
      const result = await waitForPanel(work, signal)
      if (signal.aborted) return []
      if (result === BACKGROUND) return { type: 'toast', text: w.scanRetry }
      if (!result) return { type: 'toast', text: w.refreshFailed }
    }

    const exportImage = (scope, event) => {
      const w = words(event?.locale)
      const source = filterFor(scope)
      // The tap order wins even when the bridge starts deferred jobs out of order.
      const key = imageKeyFor(scope, source)
      const controller = new AbortController()
      let started = false
      renderControllers.get(key)?.abort()
      renderControllers.delete(key)
      renderControllers.set(key, controller)
      for (const oldest of renderControllers.keys()) {
        if (renderControllers.size <= FILTER_CACHE_MAX) break
        renderControllers.get(oldest).abort()
        renderControllers.delete(oldest)
      }
      return {
        pending: { label: w.exportImage, timeoutMs: 60_000 },
        result: async (signal) => {
          if (started) return []
          started = true
          const abort = () => controller.abort()
          let changed = false
          const canPublish = () => {
            changed = ledger.syncExternalSettings()
            return !changed
          }
          try {
            if (disposed || signal?.aborted || controller.signal.aborted) return []
            if (!canPublish()) return { type: 'toast', text: w.settingsChanged }
            signal?.addEventListener('abort', abort, { once: true })
            if (ledger.awaitingScan(source)) {
              const effect = await waitForUsage(controller.signal, w)
              if (effect) return effect
              if (controller.signal.aborted || !canPublish()) return []
            }
            const image = await renderUsageImage({
              ledger,
              scope,
              locale: event?.locale,
              outDir: options.imageDir,
              canPublish,
              protectedFiles: () => [...retainedFiles],
              signal: controller.signal,
              source,
            })
            if (controller.signal.aborted || image.source !== source) {
              rmSync(image.file, { force: true })
              return []
            }
            const firstCard = !lastImages.has(key)
            rememberImage(scope, source, image)
            const done = { type: 'toast', text: w.exportDone }
            if (filterFor(scope) !== source) return [done]
            const patch = panelPatch(scope, event?.locale, imagePanelData(image, event?.locale), true)
            if (firstCard) refreshPanel?.(scope)
            return [done, ...patch]
          } catch (error) {
            if (changed) return { type: 'toast', text: w.settingsChanged }
            if (controller.signal.aborted) return []
            const message = String(error?.message || error)
            const text = message.includes('missing-python') ? w.exportNoPython : w.exportFailGeneric
            return { type: 'toast', text: text.slice(0, 40) }
          } finally {
            signal?.removeEventListener('abort', abort)
            if (renderControllers.get(key) === controller) renderControllers.delete(key)
          }
        },
      }
    }

    ctx.dshGo.panel('usage', {
      view: panelView,
      data: (scope, emit, caps) =>
        feed(scope, emit, (active, batch) => buildPanelData(active, caps?.locale, batch), { language: words(caps?.locale) }),
      actions: {
        filter: (scope, event) => {
          const w = words(event?.locale)
          if (ledger.syncExternalSettings()) return settingsChanged(w)
          const raw = typeof event?.value === 'string'
            ? event.value
            : (typeof event?.value?.value === 'string' ? event.value.value : 'all')
          const next = resolveFilterSource(ledger, raw)
          const changed = next !== filterFor(scope)
          rememberFilter(scope, next)
          if (changed) trimImages()
          const patches = panelPatch(scope, event?.locale, undefined, true)
          // A refresh effect only reaches the caller. Peers also need new layout nodes.
          if (changed) refreshPanel?.(scope)
          return [
            { type: 'refresh' },
            ...patches,
            { type: 'toast', text: w.filteredToast(clientLabel(next, event?.locale)).slice(0, 40) },
          ]
        },
        'enable-external': (scope, event) => changeClients(scope, event, true),
        'disable-external': (scope, event) => changeClients(scope, event, false),
        'dismiss-external': (_scope, event) => {
          const w = words(event?.locale)
          if (ledger.syncExternalSettings() || ledger.hasEnabledExternalSources()) return settingsChanged(w)
          // An empty patch acknowledges detection without clearing any
          // clients selected by a peer while we waited for the write lock.
          const saved = ledger.setExternalSources()
          if (ledger.hasEnabledExternalSources()) return settingsChanged(w)
          return [
            { type: 'refresh' },
            { type: 'toast', text: saved ? w.externalDismissedToast.slice(0, 40) : w.settingsNotSaved },
          ]
        },
        ...Object.fromEntries(EXTERNAL_SOURCE_IDS.flatMap(id => [
          ['enable-' + id, (scope, event) => changeClients(scope, event, true, id)],
          ['disable-' + id, (scope, event) => changeClients(scope, event, false, id)],
          // Panels opened before the upgrade still send toggle actions.
          ['toggle-' + id, (scope, event) => changeClients(scope, event, !ledger.externalSettings[id].enabled, id)],
        ])),
        refresh: (_scope, event) => {
          const w = words(event?.locale)
          return {
            pending: { label: w.refresh, timeoutMs: 60_000 },
            result: async (signal) => {
              if (disposed || signal?.aborted) return []
              ledger.syncExternalSettings()
              const control = refreshController.signal
              const work = ledger.refresh({ retryFailed: true }).then(() => w.refreshed, () => w.refreshFailed)
              const stop = signal ? AbortSignal.any([control, signal]) : control
              const answer = await waitForPanel(work, stop)
              if (stop.aborted) return []
              return { toast: answer === BACKGROUND ? w.refreshing : answer }
            },
          }
        },
        export: (scope, event) => exportImage(scope, event),
        copy: (scope, event) => {
          if (disposed) return []
          const w = words(event?.locale)
          if (ledger.syncExternalSettings()) return settingsChanged(w)
          const source = filterFor(scope)
          const copy = () => [
            { type: 'copy', text: summaryText(ledger, scope, event?.locale, source) },
            { type: 'toast', text: w.copied },
          ]
          if (!ledger.awaitingScan(source)) return copy()
          const control = refreshController.signal
          return {
            pending: { label: w.copy, timeoutMs: 60_000 },
            result: async (signal) => {
              const stop = signal ? AbortSignal.any([control, signal]) : control
              const effect = await waitForUsage(stop, w)
              if (effect) return effect
              if (stop.aborted) return []
              if (ledger.syncExternalSettings() || source !== filterFor(scope)) return settingsChanged(w)
              return copy()
            },
          }
        },
        verify: (scope, event) => {
          const w = words(event?.locale)
          const source = filterFor(scope)
          const version = configVersion
          return {
            pending: { label: w.verify, timeoutMs: 60_000 },
            result: async (signal) => {
              const cancelled = () => disposed || signal?.aborted || version !== configVersion
                || (isExternalSource(source) && !ledger.externalSettings[source]?.enabled)
              try {
                if (cancelled()) return []
                if (ledger.syncExternalSettings()) return settingsChanged(w)
                const note = await sharedVerify(source, signal)
                if (cancelled() || !note) return []
                const line = localizedVerify(note, event?.locale)
                return filterFor(scope) === source
                  ? [
                      { type: 'toast', text: line },
                      ...panelPatch(scope, event?.locale, { lastVerify: line }),
                    ]
                  : [{ type: 'toast', text: line }]
              } catch {
                return cancelled() ? [] : { type: 'toast', text: w.verifyFailGeneric }
              }
            },
          }
        },
      },
    })

    ctx.dshGo.panel('peak', {
      view: (_scope, caps) => peakPanelView(caps),
      data: (_scope, emit, caps) => {
        const push = () => {
          if (!disposed) emit(peakPanelData(Date.now(), caps?.locale))
        }
        push()
        return everyMinute(push)
      },
    })

    ctx.dshGo.strip('usage-strip', (scope, emit, caps) => {
      let last
      const push = next => {
        if (last && last.text === next.text && last.icon === next.icon) return
        last = next
        emit(next)
      }
      const build = (id, batch = undefined) => stripData(ledger, id, caps?.locale, Date.now(), batch)
      return feed(scope, push, build, { minute: true })
    })

    ctx.dshGo.turnNote('usage-turn', (scope, emit, caps) =>
      feed(scope, emit, (id) => turnNoteData(ledger, id, caps?.locale)),
    )
  })
}
