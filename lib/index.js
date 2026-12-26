import { existsSync, readFileSync, rmSync } from 'node:fs'
import { UsageLedger } from './ledger.js'
import { renderUsageImage } from './render.js'
import { EXTERNAL_SOURCE_IDS, isExternalSource, settlementOf } from './tally.js'
import {
  clientLabel,
  imagePanelData,
  resolveFilterSource,
  stripData,
  summaryText,
  turnNoteData,
  usageData,
  usageView,
  verifyLine,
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
const IMAGE_CACHE_MAX = 8
const FILTER_CACHE_MAX = 64

export function apply(ctx, options = {}) {
  const ledger = new UsageLedger(options)
  /** 每个对话+筛选源最近一次生成的用量图；别的对话不显示这张图。 */
  const lastImages = new Map()
  /** 每个对话/面板作用域选中的客户端筛选器。 */
  const selectedSources = new Map()
  const feeds = new Set()
  const renderControllers = new Set()
  let pollTimer
  let scanTimer
  let disposed = false

  const scopeKeyOf = (scope) => (typeof scope?.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : '__global__')

  const filterFor = (scope) => {
    const raw = selectedSources.get(scopeKeyOf(scope)) ?? 'all'
    return resolveFilterSource(ledger, raw)
  }

  const rememberFilter = (scope, source) => {
    const key = scopeKeyOf(scope)
    selectedSources.delete(key)
    selectedSources.set(key, source)
    for (const old of selectedSources.keys()) {
      if (selectedSources.size <= FILTER_CACHE_MAX) break
      selectedSources.delete(old)
    }
  }

  const viewStateFor = (scope) => {
    const cfg = ledger.externalConfig()
    const sources = ledger.availableSources()
    const selectedSource = filterFor(scope)
    return {
      sources,
      selectedSource,
      externalEnabled: cfg.anyEnabled,
      externalPromptOpen: !cfg.anyEnabled && cfg.consent === null && cfg.anyDetected,
      clients: cfg.sources,
    }
  }

  const setAllClients = (enabled) => ledger.setExternalSources(
    Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) => [id, enabled])),
  )

  const clearVerifyState = (sourceId = null) => {
    delete ledger.verifyNotes.all
    ledger.verifyNote = ''
    if (sourceId !== null) delete ledger.verifyNotes[sourceId]
  }

  const resetFilters = (sourceToClear = null) => {
    if (sourceToClear === null) {
      selectedSources.clear()
      return
    }
    for (const [k, v] of [...selectedSources.entries()]) {
      if (v === sourceToClear) selectedSources.delete(k)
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

  const imageKeyFor = (scope, source) => `${typeof scope?.sessionId === 'string' ? scope.sessionId : ''}\0${source}`

  const rememberImage = (scope, source, image) => {
    const key = imageKeyFor(scope, source)
    lastImages.delete(key)
    lastImages.set(key, image)
    for (const old of lastImages.keys()) {
      if (lastImages.size <= IMAGE_CACHE_MAX) break
      lastImages.delete(old)
    }
  }

  const imageFor = (scope, source) => {
    const key = imageKeyFor(scope, source)
    const image = lastImages.get(key)
    if (image === undefined) return null
    if (!existsSync(image.file)) {
      lastImages.delete(key)
      return null
    }
    return image
  }

  const buildPanelData = (scope, locale) => {
    const source = filterFor(scope)
    return {
      ...usageData(ledger, scope, locale, source),
      ...imagePanelData(imageFor(scope, source), locale),
    }
  }

  function feed(scope, emit, build) {
    if (disposed) return () => {}
    const push = () => {
      if (disposed) return
      emit(build(scope))
    }
    const off = ledger.listen(push)
    feeds.add(off)
    startPolling()
    push()
    kickRefresh(ledger)
    return () => {
      off()
      feeds.delete(off)
      if (feeds.size === 0) stopPolling()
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
    )
    scanSoon()
  })

  ctx.effect(() => () => {
    disposed = true
    stopPolling()
    if (scanTimer !== undefined) clearTimeout(scanTimer)
    scanTimer = undefined
    for (const controller of renderControllers) controller.abort()
    renderControllers.clear()
    ledger.dispose()
  })

  ctx.inject(['dshGo'], (ctx) => {
    const exportImage = (scope, event) => {
      const w = words(event?.locale)
      const source = filterFor(scope)
      return {
        pending: { label: w.exportImage, timeoutMs: 60_000 },
        result: async (signal) => {
          if (disposed || signal?.aborted) return []
          const controller = new AbortController()
          const abort = () => controller.abort()
          renderControllers.add(controller)
          signal?.addEventListener('abort', abort, { once: true })
          try {
            const protectedFiles = [...lastImages.values()].map((item) => item.file).filter((file) => existsSync(file))
            const image = await renderUsageImage({
              ledger,
              scope,
              locale: event?.locale,
              outDir: options.imageDir,
              protectedFiles,
              signal: controller.signal,
              source,
            })
            if (controller.signal.aborted) {
              rmSync(image.file, { force: true })
              return []
            }
            rememberImage(scope, source, image)
            return filterFor(scope) === source
              ? [
                  { type: 'toast', text: w.exportDone },
                  { type: 'patch', id: 'usage', data: imagePanelData(image, event?.locale) },
                ]
              : [{ type: 'toast', text: w.exportDone }]
          } catch (error) {
            if (controller.signal.aborted) return []
            const message = String(error?.message || error)
            const text = message.includes('missing-python') ? w.exportNoPython : w.exportFailGeneric
            return { type: 'toast', text: text.slice(0, 40) }
          } finally {
            signal?.removeEventListener('abort', abort)
            renderControllers.delete(controller)
          }
        },
      }
    }

    ctx.dshGo.panel('usage', {
      view: (scope, caps) => usageView(scope, caps, viewStateFor(scope)),
      data: (scope, emit, caps) =>
        feed(scope, emit, (active) => buildPanelData(active, caps?.locale)),
      actions: {
        filter: (scope, event) => {
          const raw = typeof event?.value === 'string'
            ? event.value
            : (typeof event?.value?.value === 'string' ? event.value.value : 'all')
          const next = resolveFilterSource(ledger, raw)
          rememberFilter(scope, next)
          const w = words(event?.locale)
          return [
            { type: 'refresh' },
            { type: 'patch', id: 'usage', data: buildPanelData(scope, event?.locale) },
            { type: 'toast', text: w.filteredToast(clientLabel(next, event?.locale)).slice(0, 40) },
          ]
        },
        'enable-external': (scope, event) => {
          const w = words(event?.locale)
          setAllClients(true)
          clearVerifyState()
          resetFilters(null)
          rememberFilter(scope, 'all')
          kickRefresh(ledger)
          ctx.dshGo.refresh?.('usage')
          return [
            { type: 'refresh' },
            { type: 'patch', id: 'usage', data: buildPanelData(scope, event?.locale) },
            { type: 'toast', text: w.externalEnabledToast.slice(0, 40) },
          ]
        },
        'dismiss-external': (scope, event) => {
          const w = words(event?.locale)
          setAllClients(false)
          clearVerifyState()
          ctx.dshGo.refresh?.('usage')
          return [
            { type: 'refresh' },
            { type: 'toast', text: w.externalDismissedToast.slice(0, 40) },
          ]
        },
        'disable-external': (scope, event) => {
          const w = words(event?.locale)
          setAllClients(false)
          clearVerifyState()
          resetFilters(null)
          rememberFilter(scope, 'all')
          ctx.dshGo.refresh?.('usage')
          return [
            { type: 'refresh' },
            { type: 'patch', id: 'usage', data: buildPanelData(scope, event?.locale) },
            { type: 'toast', text: w.externalDisabledToast.slice(0, 40) },
          ]
        },
        ...Object.fromEntries(EXTERNAL_SOURCE_IDS.map((id) => [`toggle-${id}`, (scope, event) => {
          const w = words(event?.locale)
          const next = !ledger.externalSettings[id].enabled
          ledger.setExternalSources({ [id]: next })
          clearVerifyState(next ? null : id)
          if (!next) {
            resetFilters(id)
            rememberFilter(scope, filterFor(scope))
          }
          if (next) kickRefresh(ledger)
          ctx.dshGo.refresh?.('usage')
          return [
            { type: 'refresh' },
            { type: 'patch', id: 'usage', data: buildPanelData(scope, event?.locale) },
            { type: 'toast', text: w.sourceToggledToast(clientLabel(id, event?.locale), next).slice(0, 40) },
          ]
        }])),
        refresh: (scope, event) => {
          const w = words(event?.locale)
          return {
            pending: { label: w.refresh, timeoutMs: 15_000 },
            result: async (signal) => {
              if (signal?.aborted) return []
              await ledger.refresh()
              if (signal?.aborted) return []
              return { toast: w.refreshed }
            },
          }
        },
        export: (scope, event) => exportImage(scope, event),
        copy: (scope, event) => [
          { type: 'copy', text: summaryText(ledger, scope, event?.locale, filterFor(scope)) },
          { type: 'toast', text: words(event?.locale).copied },
        ],
        verify: (scope, event) => {
          const w = words(event?.locale)
          const source = filterFor(scope)
          return {
            pending: { label: w.verify, timeoutMs: 60_000 },
            result: async (signal) => {
              try {
                if (signal?.aborted) return []
                await ledger.refresh()
                if (signal?.aborted) return []
                if (isExternalSource(source) && !ledger.externalSettings[source]?.enabled) return []
                const recount = await ledger.recount(source)
                if (signal?.aborted) return []
                if (isExternalSource(source) && !ledger.externalSettings[source]?.enabled) return []
                const line = verifyLine(ledger, recount, event?.locale, source)
                ledger.verifyNotes[source] = line
                if (source === 'all' || (source === 'dsh' && !ledger.hasEnabledExternalSources())) ledger.verifyNote = line
                return filterFor(scope) === source
                  ? [
                      { type: 'toast', text: line },
                      { type: 'patch', id: 'usage', data: { lastVerify: line } },
                    ]
                  : [{ type: 'toast', text: line }]
              } catch {
                return { type: 'toast', text: w.verifyFailGeneric }
              }
            },
          }
        },
      },
    })

    ctx.dshGo.panel('peak', {
      view: (scope, caps) => peakPanelView(caps),
      data: (scope, emit, caps) => {
        const push = () => {
          if (!disposed) emit(peakPanelData(Date.now(), caps?.locale))
        }
        push()
        const timer = setInterval(push, 60_000)
        timer.unref?.()
        return () => clearInterval(timer)
      },
    })

    ctx.dshGo.strip('usage-strip', (scope, emit, caps) => {
      const off = feed(scope, emit, (id) => stripData(ledger, id, caps?.locale))
      let last = null
      const timer = setInterval(() => {
        if (disposed) return
        const next = stripData(ledger, scope, caps?.locale)
        if (last !== null && last.text === next.text && last.icon === next.icon) return
        last = next
        emit(next)
      }, 60_000)
      timer.unref?.()
      return () => {
        off()
        clearInterval(timer)
      }
    })

    ctx.dshGo.turnNote('usage-turn', (scope, emit, caps) =>
      feed(scope, emit, (id) => turnNoteData(ledger, id, caps?.locale)),
    )
  })
}
