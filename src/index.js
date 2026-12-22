/**
 * dsh-freemodels-router (v4) — the `freemodels` virtual provider.
 *
 * Architecture (v4): instead of wrapping `llm.listModels`/`llm.prepareCall`
 * or hooking the agent waterfalls (the v3 approach — its `agent/pre-step`
 * handler returned `undefined` and clobbered the harness's decision object,
 * crashing every turn), this plugin registers ONE virtual provider:
 *
 *   ctx.llm.registerAdapter(['freemodels'], adapter)
 *
 * Selecting `freemodels/auto` in the picker means "let the plugin route".
 * The adapter streams through the sorted candidate chain with quota/cooldown/
 * availability-aware failover. Requests aimed at any concrete model never
 * enter this adapter, so manual selection is untouched by construction —
 * there is no request-path hook left that could interfere with it.
 *
 * Provider additions/removals are picked up from `llm/adapters-updated`
 * (payload-free registry notification; listener failures are isolated by the
 * service) plus `app-boot/config-reload`, both debounced into one pool walk.
 *
 * @module dsh-freemodels-router
 */

import { normalizeConfig, ConfigError } from './config.js'
import { Config } from './config-schema.js'
import { ModelPool } from './model-pool.js'
import { FreemodelsAdapter } from './adapter.js'
import { QuotaManager } from './quota-manager.js'
import { CooldownTracker, pairKey } from './cooldown.js'
import { PoolResolver } from './pool.js'
import { QuotaDetector } from './quota-detector.js'
import { AvailabilityProber } from './availability-prober.js'
import { RoutingActivity } from './routing-activity.js'
import { buildRouterView } from './router-view.js'
import { ROUTER_RPC_CHANNEL, createRouterRpc } from './router-rpc.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-freemodels-router'
// `Config` is the Schemastery schema the host uses to validate this row and to
// build the live settings namespace surfaced on the Models page. It must stay
// exported here: without it the provider's configurable directory row has no
// form and is filtered out of the model library even when apply() succeeds.
export { Config }
// The adapter hands its routes to the llm service; resolve it eagerly so a
// missing service fails at load with a clear inject error instead of later.
// `timer` backs ctx.setInterval for the captured lifecycle loop started below.
export const inject = ['llm', 'timer']

/** Debug lifecycle trace: proves load/start and captures apply() errors that
 * the harness otherwise swallows into uncaptured console output. */
const DEBUG_LOG = process.env.FREEMODELS_DEBUG_LOG || path.join(os.homedir(), '.dsh', 'logs', 'freemodels-router.log')
function trace(event, extra = {}) {
  try {
    fs.appendFileSync(DEBUG_LOG, JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid, ...extra }) + '\n')
  } catch { /* diagnostics must never break the plugin */ }
}

function getLogger(ctx) {
  if (typeof ctx?.logger === 'function') return ctx.logger(name)
  if (ctx?.logger && typeof ctx.logger === 'object') return ctx.logger
  return { info() {}, warn() {}, error() {}, debug() {} }
}

async function applyInner(ctx, rawConfig = {}) {
  let config
  try {
    config = normalizeConfig(rawConfig)
  } catch (error) {
    if (error instanceof ConfigError) throw error
    throw error
  }
  const log = getLogger(ctx)
  const now = () => Date.now()

  const credentials = (() => {
    try {
      if (typeof ctx.get === 'function') return ctx.get('credentials')
      return ctx.credentials
    } catch {
      return undefined
    }
  })()

  const poolResolver = new PoolResolver(config)
  const quotaManager = new QuotaManager({ defaultMarkerMs: config.cooldownMinutes * 60_000, now })
  const cooldownTracker = new CooldownTracker({ now })
  const quotaDetector = new QuotaDetector({ config, quotaManager, credentials, now, logger: log })
  // baseURLFor stays undefined: providerInfo rows carry no baseURL, so HTTP
  // probing can only work for providers explicitly configured under
  // availabilityProbe.providers. The adapter's own failover attempts remain
  // the primary availability signal.
  const availabilityProber = new AvailabilityProber({
    config,
    quotaManager,
    cooldownTracker,
    poolResolver,
    credentials,
    now,
    logger: log,
    baseURLFor: () => undefined,
  })

  const pool = new ModelPool({ llm: ctx.llm, config, log: { ...log, trace: (event, extra) => trace(event, extra) }, now })
  // Live attempt/served telemetry is written by the adapter and read by the
  // model-library panel; both share this one instance.
  const activity = new RoutingActivity({ now })
  const adapter = new FreemodelsAdapter({
    llm: ctx.llm,
    pool,
    quotaManager,
    cooldownTracker,
    availabilityProber,
    config,
    log,
    activity,
  })

  // 1. Register the virtual provider. The registry disposes this with our
  //    fiber (its dispose is a ctx.effect internally) — do not dispose twice.
  //    A duplicate means another plugin already owns the route: fail loudly
  //    instead of silently co-owning it.
  ctx.llm.registerAdapter([config.providerRoute], adapter)
  trace('adapter-registered', { route: config.providerRoute })

  // 1b. Surface the route in the GUI. registerAdapter alone only feeds core
  //     routing: the settings model-library page lists configurable providers,
  //     and the picker's catalog needs directory membership. This is the same
  //     triple registration dsh-our-free-model uses (verified working on this
  //     app build). settingsNs ties the row to our loader entry's config.
  const settingsNs = ctx.fiber?.entry?.options?.id ?? name
  try {
    ctx.llm.registerConfigurableProviders?.([
      {
        provider: config.providerRoute,
        displayName: config.providerName,
        settingsNs,
        settingsPath: [],
      },
    ])
    ctx.llm.registerModelDiscovery?.(settingsNs, async () => [{
      id: config.autoModelId,
      name: config.autoModelName,
      contextWindow: config.autoContextWindow,
      ...(config.autoMaxOutputTokens === undefined ? {} : { maxTokens: config.autoMaxOutputTokens }),
      inputModalities: ['text', 'image'],
    }])
  } catch (error) {
    trace('gui-register-error', { message: String(error?.message || error) })
    log.warn?.(`freemodels: GUI catalog registration failed: ${error?.message || error}`)
  }
  trace('gui-registered', { settingsNs, providerRoute: config.providerRoute, autoModelId: config.autoModelId })
  log.info?.(`freemodels: provider "${config.providerRoute}" registered (auto model "${config.autoModelId}")`)

  // 2. Topology events → debounced pool refresh. New providers appear in the
  //    chain on the NEXT freemodels request; nothing else to do.
  const disposers = []
  const hook = (event, handler) => {
    try {
      const dispose = ctx.on(event, handler)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log.warn?.(`freemodels: could not listen on ${event}: ${error?.message || error}`)
    }
  }
  hook('llm/adapters-updated', () => pool.scheduleRefresh())
  hook('app-boot/config-reload', () => pool.scheduleRefresh())

  // 2b. Read-only routing view for the Freemodels model-library card: the
  //     ordered queue, the complete base ranking and the model in hand now.
  let routingViewReads = 0
  const getRoutingView = () => {
    const view = buildRouterView({
      config,
      pool,
      quotaManager,
      cooldownTracker,
      availabilityProber,
      activity,
      now,
    })
    // One diagnostic line proves the browser panel reached this host instance;
    // the 1s poll itself stays quiet.
    if (routingViewReads++ === 0) {
      trace('routing-view-read', {
        activeCount: view.activity.activeCount,
        poolTotal: view.pool.total,
        poolFree: view.pool.free,
        queueTop: view.queue[0] ? `${view.queue[0].provider}/${view.queue[0].model}` : null,
        current: view.current ? `${view.current.origin}:${view.current.provider}/${view.current.model}` : null,
      })
    }
    return view
  }
  // Manual reactivation: clear every penalty recorded against one model —
  // cooldown pair, its shared pool, quota-exhaustion markers (pair / pool /
  // provider level) and probe-unavailable records. Because no priority state
  // is stored as a penalty, the model re-enters the chain at its manual
  // annotation priority or its automatic ranking.
  const reactivateModel = (payload = {}) => {
    const provider = typeof payload?.provider === 'string' ? payload.provider.trim() : ''
    const model = typeof payload?.model === 'string' ? payload.model.trim() : ''
    if (!provider || !model) {
      return { ok: false, error: { code: 'bad-request', message: 'provider and model are required' } }
    }
    const pair = pairKey(provider, model)
    const poolId = poolResolver.resolvePoolId(provider, model) ?? undefined
    cooldownTracker.clear(pair, poolId)
    quotaManager.clearExhausted(provider, model, poolId)
    quotaManager.clearProvider(provider)
    availabilityProber.clearRecord(provider, model)
    trace('model-reactivated', { provider, model, poolId: poolId ?? null })
    log.info?.(`freemodels: manually reactivated ${provider}/${model}`)
    return { ok: true, value: { provider, model, poolId: poolId ?? null, reactivatedAt: now() } }
  }

  // Manual annotation editing (free override + priority pin). The Models page
  // card writes modelAnnotations through the host settings service, which
  // persists to the profile patch and commits the new array into this
  // plugin's volatile ref without a restart.
  let settingsService
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['settings'], (sctx) => {
        settingsService = sctx.settings
        if (typeof sctx.effect === 'function') {
          sctx.effect(() => () => {
            if (settingsService === sctx.settings) settingsService = undefined
          })
        }
      })
    }
  } catch (error) {
    log.warn?.(`freemodels: settings service unavailable: ${error?.message || error}`)
  }
  const resolveSettings = () => {
    if (settingsService && typeof settingsService.mutate === 'function') return settingsService
    try {
      if (typeof ctx.get === 'function') {
        const late = ctx.get('settings', false)
        if (late && typeof late.mutate === 'function') {
          settingsService = late
          return late
        }
      }
    } catch { /* fall through to property access */ }
    if (ctx.settings && typeof ctx.settings.mutate === 'function') {
      settingsService = ctx.settings
      return settingsService
    }
    return undefined
  }

  const badAnnotationRequest = (message) => ({ ok: false, error: { code: 'bad-request', message } })

  const parseAnnotationPatch = (payload) => {
    if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) {
      return badAnnotationRequest('invalid annotation payload')
    }
    const provider = typeof payload.provider === 'string' ? payload.provider.trim() : ''
    const model = typeof payload.model === 'string' ? payload.model.trim() : ''
    if (!provider || !model) return badAnnotationRequest('provider and model are required')
    const patch = {}
    if (Object.prototype.hasOwnProperty.call(payload, 'isFree')) {
      if (payload.isFree === null || payload.isFree === undefined) patch.isFree = null
      else if (typeof payload.isFree === 'boolean') patch.isFree = payload.isFree
      else return badAnnotationRequest('isFree must be a boolean or null')
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'priority')) {
      if (payload.priority === null || payload.priority === undefined) patch.priority = null
      else if (Number.isInteger(payload.priority) && payload.priority >= 1) patch.priority = payload.priority
      else return badAnnotationRequest('priority must be an integer >= 1 or null')
    }
    if (!Object.prototype.hasOwnProperty.call(patch, 'isFree')
      && !Object.prototype.hasOwnProperty.call(patch, 'priority')) {
      return badAnnotationRequest('isFree or priority is required')
    }
    return { ok: true, provider, model, patch }
  }

  let annotationWrites = Promise.resolve()
  const applyAnnotation = async (request) => {
    const settings = resolveSettings()
    if (!settings) {
      return { ok: false, error: { code: 'unavailable', message: 'settings service is unavailable' } }
    }
    const current = Array.isArray(config.modelAnnotations)
      ? config.modelAnnotations.map(entry => ({ ...entry }))
      : []
    const index = current.findIndex(entry => entry.provider === request.provider && entry.model === request.model)
    const existing = index >= 0 ? current[index] : undefined
    const isFree = Object.prototype.hasOwnProperty.call(request.patch, 'isFree')
      ? (request.patch.isFree === null ? undefined : request.patch.isFree)
      : existing?.isFree
    const priority = Object.prototype.hasOwnProperty.call(request.patch, 'priority')
      ? (request.patch.priority === null ? undefined : request.patch.priority)
      : existing?.priority
    const nextEntry = { provider: request.provider, model: request.model }
    if (isFree !== undefined) nextEntry.isFree = isFree
    if (priority !== undefined) nextEntry.priority = priority
    const keep = nextEntry.isFree !== undefined || nextEntry.priority !== undefined
    const next = current.slice()
    if (keep) {
      if (index >= 0) next[index] = nextEntry
      else next.push(nextEntry)
    } else if (index >= 0) {
      next.splice(index, 1)
    }
    if (JSON.stringify(next) === JSON.stringify(current)) {
      return { ok: true, value: { annotation: keep ? nextEntry : null, annotations: next } }
    }
    await settings.mutate(settingsNs, [{ op: 'set', path: ['modelAnnotations'], value: next }])
    // The volatile ref now carries the new array; re-sort from the existing
    // catalog snapshot without another registry walk.
    try {
      pool.reapplyAnnotations()
    } catch (error) {
      log.warn?.(`freemodels: annotation re-sort failed: ${error?.message || error}`)
    }
    trace('model-annotated', {
      provider: request.provider,
      model: request.model,
      isFree: nextEntry.isFree ?? null,
      priority: nextEntry.priority ?? null,
      kept: keep,
    })
    log.info?.(`freemodels: manual annotation saved for ${request.provider}/${request.model}`)
    return { ok: true, value: { annotation: keep ? nextEntry : null, annotations: next } }
  }

  const annotateModel = (payload) => {
    const parsed = parseAnnotationPatch(payload)
    if (!parsed.ok) return Promise.resolve(parsed)
    const task = annotationWrites.then(async () => {
      try {
        return await applyAnnotation(parsed)
      } catch (error) {
        log.warn?.(`freemodels: annotation write failed: ${error?.message || error}`)
        return {
          ok: false,
          error: { code: 'write-failed', message: String(error?.message ?? error).slice(0, 300) },
        }
      }
    })
    annotationWrites = task.then(() => undefined, () => undefined)
    return task
  }

  let disposeRouterRoute
  const installRouterRoute = (svcCtx) => {
    try {
      const { route } = createRouterRpc({
        getView: getRoutingView,
        actions: { annotate: annotateModel, reactivate: reactivateModel },
        getFence: () => svcCtx.connection,
        log,
      })
      disposeRouterRoute = svcCtx.webServer.register(route)
      trace('router-rpc-registered', { channel: ROUTER_RPC_CHANNEL, dispose: typeof disposeRouterRoute })
    } catch (error) {
      trace('router-rpc-error', { message: String(error?.message || error) })
      log.warn?.(`freemodels: routing-state RPC registration failed: ${error?.message || error}`)
    }
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['webServer', 'connection'], installRouterRoute)
    else if (typeof ctx.webServer?.register === 'function') installRouterRoute(ctx)
  } catch (error) {
    trace('router-rpc-error', { message: String(error?.message || error) })
    log.warn?.(`freemodels: routing-state RPC registration failed: ${error?.message || error}`)
  }

  // 3. Background cycle: quota snapshots + optional availability probing.
  //    Everything reads the pool snapshot — the cycle never lists the
  //    registry itself, so it cannot fight a concurrent refresh.
  async function runCycle() {
    const summary = { quota: [], catalogs: [], probes: [], skipped: [] }
    cooldownTracker.tick()
    availabilityProber.tick()
    quotaManager.tick()

    if (config.quotaDetection.enabled) {
      for (const provider of quotaDetector.listActiveProviders()) {
        if (!quotaDetector.isStale(provider)) continue
        try {
          const snapshot = await quotaDetector.refresh(provider, { force: true })
          summary.quota.push({
            provider,
            kind: snapshot?.kind,
            exhausted: snapshot?.exhausted,
            reason: snapshot?.reason,
          })
        } catch (error) {
          summary.quota.push({ provider, kind: 'unknown', exhausted: false, reason: `unexpected:${error?.message || error}` })
        }
      }
    }

    if (availabilityProber.mode === 'off') return summary

    const models = pool.snapshot.sorted
    for (const [provider] of pool.snapshot.models) {
      const catalog = availabilityProber.catalogStatus(provider)
      if (catalog.checkedAt && now() - catalog.checkedAt < availabilityProber.intervalMs) continue
      if (quotaManager.isExhausted(provider)) {
        summary.skipped.push({ provider, reason: 'provider_quota_exhausted' })
        continue
      }
      try {
        const obs = await availabilityProber.probeCatalog(provider)
        summary.catalogs?.push?.({
          provider,
          reachable: obs.reachable,
          latencyMs: obs.latencyMs,
          httpStatus: obs.httpStatus,
          reason: obs.reason,
        })
      } catch (error) {
        summary.catalogs?.push?.({ provider, reachable: false, reason: `unexpected:${error?.message || error}` })
      }
    }

    if (availabilityProber.mode !== 'minimal_chat') return summary
    let used = 0
    for (const row of models) {
      if (used >= config.availabilityProbe.maxPerCycle) break
      const id = row?.id ?? row?.model
      if (!id) continue
      const provider = row.provider
      const poolId = poolResolver.resolvePoolId(provider, id) ?? undefined
      if (quotaManager.isExhausted(provider, id, poolId)) continue
      if (cooldownTracker.isCoolingDown(pairKey(provider, id), poolId)) continue
      const record = availabilityProber.getStatus(provider, id)
      if (record.status === 'available') continue
      if (record.nextProbeAt > now()) continue
      used++
      try {
        const result = await availabilityProber.probeMinimalChat(provider, id)
        summary.probes.push({ provider, model: id, status: result?.status, code: result?.code, latencyMs: result?.latencyMs })
      } catch (error) {
        summary.probes.push({ provider, model: id, status: 'error', reason: String(error?.message || error) })
      }
    }
    return summary
  }

  // Initial refresh + periodic cycle. Raw setTimeout/setInterval created in
  // apply() never fire in this host (three restarts of evidence — the probe
  // trace below records the verdict), so the first refresh runs directly and
  // the periodic cycle uses the host-provided lifecycle timer if present.
  void pool.refresh()
    .catch(error => log.warn?.('freemodels: initial pool refresh failed: ' + (error?.message || error)))
    .then(async () => {
      // Registry self-check: dump what the llm service itself reports, so
      // a GUI-visibility question can be answered from the host side.
      try {
        const providers = await ctx.llm.listProviders()
        trace('registry-providers', { providers: providers.map(p => p?.id ?? p?.name) })
      } catch (error) {
        trace('registry-providers-error', { message: String(error?.message || error) })
      }
      try {
        const declared = await ctx.llm.listConfigurableProviders?.()
        trace('registry-configurable', { providers: (declared ?? []).map(e => e?.provider) })
      } catch (error) {
        trace('registry-configurable-error', { message: String(error?.message || error) })
      }
      try {
        const models = await ctx.llm.listModels(config.providerRoute)
        trace('registry-own-models', { models: models.map(m => m?.id) })
      } catch (error) {
        trace('registry-own-models-error', { message: String(error?.message || error) })
      }
    })
    .then(() => runCycle())
    .catch(error => log.warn?.('freemodels: initial cycle failed: ' + (error?.message || error)))

  const loopEnabled = config.quotaDetection.enabled || config.availabilityProbe.mode !== 'off'
  let intervalTimer = null
  if (loopEnabled && typeof ctx.setInterval === 'function') {
    const intervalMs = Math.max(1000, config.availabilityProbe.intervalMinutes * 60_000)
    intervalTimer = ctx.setInterval(() => {
      runCycle().catch(error => log.warn?.('freemodels: background cycle failed: ' + (error?.message || error)))
    }, intervalMs)
  } else if (loopEnabled) {
    log.warn?.('freemodels: no lifecycle timer available from the host; running passive (no background cycles)')
  }

  // 4. Manual control surface (spec §4.2/§4.3).
  const api = {
    name,
    config,
    refresh: () => pool.refresh({ force: true }),
    refreshQuota: async () => {
      const out = []
      for (const provider of quotaDetector.listActiveProviders()) {
        try {
          out.push(await quotaDetector.refresh(provider, { force: true }))
        } catch (error) {
          out.push({ provider, kind: 'unknown', exhausted: false, reason: `unexpected:${error?.message || error}` })
        }
      }
      return out
    },
    probeAll: () => runCycle(),
    getSnapshot: () => pool.snapshot,
    candidates: (options = {}) => pool.candidates({
      quotaManager,
      cooldownTracker,
      availabilityProber,
      ...options,
    }),
    pool,
    quotaManager,
    availabilityProber,
    cooldownTracker,
    activity,
    getRoutingView,
    reactivate: reactivateModel,
    annotate: annotateModel,
    reapplyAnnotations: () => pool.reapplyAnnotations(),
  }
  let provided = false
  try {
    if (typeof ctx.provide === 'function') {
      const dispose = ctx.provide('freemodels', api)
      if (typeof dispose === 'function') disposers.push(dispose)
      provided = true
    }
  } catch (error) {
    log.warn?.('freemodels: ctx.provide failed: ' + (error?.message || error))
  }
  if (!provided) {
    try {
      ctx.freemodels = api
    } catch {
      // frozen context: hooks and the adapter still work
    }
  }

  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => async () => {
        if (typeof intervalTimer === 'function') intervalTimer()
        else if (intervalTimer) clearInterval(intervalTimer)
        intervalTimer = null
        if (typeof disposeRouterRoute === 'function') {
          const dispose = disposeRouterRoute
          disposeRouterRoute = undefined
          try {
            await dispose()
          } catch {
            // route already gone with the service context
          }
        }
        pool.dispose()
        while (disposers.length > 0) {
          const dispose = disposers.pop()
          try {
            dispose()
          } catch {
            // best-effort teardown
          }
        }
      }, 'dsh-freemodels-router: dispose hooks, timers and pool')
    }
  } catch (error) {
    log.debug?.('freemodels: ctx.effect unavailable: ' + (error?.message || error))
  }

  log.info?.(
    `freemodels: ready (probe=${config.availabilityProbe.mode}, quota=${config.quotaDetection.enabled ? 'on' : 'off'}, sort=${config.sortField}, chain<=${config.maxChainLength})`,
  )
  trace('ready', { ctxSetInterval: typeof ctx.setInterval, ctxSetTimeout: typeof ctx.setTimeout })
  // Cordis treats a plugin's return value as an effect/disposer. `api` is
  // already published through ctx.provide and registered as a disposable by
  // ctx.effect above; returning it (or an array of disposers) from apply would
  // make Cordis reject it with "Invalid effect" and tear the fiber down again.
  return undefined
}

export async function apply(ctx, rawConfig = {}) {
  trace('apply-start', { hasLlm: !!ctx.llm, configKeys: Object.keys(rawConfig ?? {}) })
  try {
    return await applyInner(ctx, rawConfig)
  } catch (error) {
    trace('apply-error', { message: String(error?.message || error), stack: String(error?.stack || '').slice(0, 900) })
    throw error
  }
}

export { normalizeConfig, ConfigError }
export default { name, inject, apply, Config }
