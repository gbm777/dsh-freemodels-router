/**
 * ModelPool — the freemodels adapter's view of every routable model.
 *
 * The pool keeps ONE immutable snapshot at a time. `freemodels` requests only
 * ever read the snapshot (never refresh inside a request), while refreshes run
 * event-driven off `llm/adapters-updated` (debounced) plus one startup pass.
 * A refresh that finishes out of order is discarded by generation count, so
 * the published snapshot is always the newest complete one.
 *
 * Rows come from `llm.listProviders()` + `llm.listModels(provider)`. Catalog
 * rows carry no metrics, so an enrichment pass fills contextWindow & co. via
 * `llm.resolveModelInfo` (best effort, cached) — that is what gives the
 * contextWindow sort real numbers. Neither listing nor enrichment ever
 * filters a model: sorting decides only the freemodels-internal order.
 *
 * @module dsh-freemodels-router/model-pool
 */

import { sortModels, isFreeModel } from './sorter.js'
import { extractMetricsShared } from './metrics.js'
import { pairKey } from './cooldown.js'

const ENRICH_TIMEOUT_MS = 5000
const ENRICH_CONCURRENCY = 4

/**
 * Race a promise against a wall-clock timeout. The llm service's
 * `listModels(provider)` takes no signal, so a hanging provider catalog can
 * only be beaten by racing — an ignored second argument would hang the whole
 * pool refresh (and with it every freemodels request through ensureReady).
 */
function withTimeout(promise, ms, message) {
  let timer
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
      timer.unref?.()
    }),
  ]).finally(() => clearTimeout(timer))
}

export class ModelPool {
  /**
   * @param objects.llm the `llm` service (listProviders/listModels/resolveModelInfo)
   * @param objects.config normalized plugin config
   */
  constructor({ llm, config, log = {}, now = Date.now }) {
    this.llm = llm
    this.config = config
    this.log = log
    this.now = now
    /** provider -> raw catalog rows */
    this.models = new Map()
    /** pairKey -> metric patch from resolveModelInfo */
    this.enrichCache = new Map()
    this.enrichPending = new Set()
    this.enrichQueue = []
    this.enrichActive = 0
    this.snapshot = Object.freeze({ sorted: [], models: new Map(), updatedAt: 0, providers: [] })
    this.refreshing = false
    this.lastRefreshAt = 0
    this.lastError = undefined
    this.lastSummary = undefined
  }

  /** generation guard: only the newest scheduled refresh may publish */
  #generation = 0
  #debounceTimer = null
  #pendingRefresh = false

  /**
   * Refresh the pool from the live llm registry. Per-provider failures are
   * isolated: one broken provider must not keep the others out of the pool.
   */
  async refresh({ force = false } = {}) {
    const trace = this.log?.trace
    trace?.('refresh-begin')
    if (this.refreshing && !force) {
      // A refresh is already walking the registry; the debounce layer coalesced
      // callers, so treat this as "already in flight". Do not advance the
      // generation here: an early return must never invalidate the in-flight
      // refresh (that would leave `refreshing` stuck true and the snapshot frozen).
      // Remember the request so the in-flight refresh starts one more walk when
      // it finishes; otherwise catalog changes announced mid-walk are lost.
      this.#pendingRefresh = true
      return this.lastSummary ?? { providers: [], models: 0, skipped: [], at: this.lastRefreshAt }
    }
    const generation = ++this.#generation
    this.refreshing = true
    const summary = { providers: [], models: 0, skipped: [], at: 0 }
    try {
      const providers = []
      try {
        const listed = await this.llm.listProviders()
        for (const entry of Array.isArray(listed) ? listed : []) {
          const name = entry?.id ?? entry?.provider ?? entry?.name
          // Never route into ourselves: a freemodels candidate that dispatched
          // to freemodels would recurse without bound.
          if (typeof name === 'string' && name.length > 0 && name !== this.config.providerRoute) {
            providers.push(name)
          }
        }
      } catch (error) {
        this.lastError = error
        this.log.warn?.(`freemodels: listProviders failed: ${error?.message || error}`)
      }

      const models = new Map()
      for (const provider of providers) {
        try {
          trace?.('refresh-listing', { provider })
          const rows = await withTimeout(
            this.llm.listModels(provider),
            this.config.modelListTimeoutMs,
            `listModels(${provider}) timed out after ${this.config.modelListTimeoutMs}ms`,
          )
          if (generation !== this.#generation) return this.lastSummary ?? summary
          const list = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object')
          models.set(provider, list)
          summary.providers.push(provider)
          summary.models += list.length
        } catch (error) {
          if (generation !== this.#generation) return this.lastSummary ?? summary
          // Keep whatever an earlier pass learned about this provider instead
          // of dropping it because one listing attempt failed.
          const previous = this.models.get(provider)
          if (Array.isArray(previous)) {
            models.set(provider, previous)
            summary.providers.push(provider)
            summary.models += previous.length
          }
          summary.skipped.push({ provider, reason: String(error?.message || error) })
          this.log.warn?.(`freemodels: listModels(${provider}) failed: ${error?.message || error}`)
        }
      }

      if (generation !== this.#generation) return this.lastSummary ?? summary

      this.models = models
      const sorted = []
      for (const [provider, list] of models) {
        for (const patched of this.mergedModels(provider, list)) {
          sorted.push(this.applyAnnotation({ provider, ...patched }))
        }
      }
      // Sorting is display/route-order only: every model stays in the snapshot.
      const routed = sortModels(sorted, this.config)
      this.snapshot = Object.freeze({
        sorted: Object.freeze(routed),
        models: new Map(models),
        providers: Object.freeze([...providers]),
        updatedAt: this.now(),
      })
      this.kickEnrichment()
      this.lastRefreshAt = this.now()
      summary.at = this.lastRefreshAt
      this.lastSummary = summary
      trace?.('refresh-done', { providers: summary.providers, models: summary.models })
      this.lastError = undefined
      return summary
    } finally {
      if (generation === this.#generation) {
        this.refreshing = false
        if (this.#pendingRefresh) {
          this.#pendingRefresh = false
          this.scheduleRefresh({ delay: 0 })
        }
      }
    }
  }

  /** Manual annotation entry for one provider/model, if any. */
  annotationFor(provider, id) {
    const list = this.config.modelAnnotations
    if (!Array.isArray(list)) return undefined
    for (const entry of list) {
      if (entry.provider === provider && entry.model === id) return entry
    }
    return undefined
  }

  /** Return a row copy carrying the current manual free/priority annotation. */
  applyAnnotation(row) {
    const id = row?.id ?? row?.model
    const entry = id ? this.annotationFor(row.provider, id) : undefined
    if (!entry) {
      if (row?.manualFree === undefined && row?.manualPriority === undefined) return row
      const clone = { ...row }
      delete clone.manualFree
      delete clone.manualPriority
      return clone
    }
    const clone = { ...row }
    if (entry.isFree === undefined) delete clone.manualFree
    else clone.manualFree = entry.isFree
    if (entry.priority === undefined) delete clone.manualPriority
    else clone.manualPriority = entry.priority
    return clone
  }

  /** Re-sort the current catalog after a live annotation edit, without a registry walk. */
  reapplyAnnotations() {
    const sorted = []
    for (const [provider, list] of this.models) {
      for (const patched of this.mergedModels(provider, list)) {
        sorted.push(this.applyAnnotation({ provider, ...patched }))
      }
    }
    const routed = sortModels(sorted, this.config)
    this.snapshot = Object.freeze({
      ...this.snapshot,
      sorted: Object.freeze(routed),
    })
    return this.snapshot
  }

  /** Debounced refresh; N bursts of `llm/adapters-updated` become one walk. */
  scheduleRefresh({ delay } = {}) {
    if (this.#debounceTimer !== null) {
      clearTimeout(this.#debounceTimer)
      this.#debounceTimer = null
    }
    const wait = delay ?? this.config.poolRefreshDebounceMs
    if (wait <= 0) {
      void this.refresh().catch(error => {
        this.lastError = error
        this.log.warn?.(`freemodels: pool refresh failed: ${error?.message || error}`)
      })
      return
    }
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = null
      void this.refresh().catch(error => {
        this.lastError = error
        this.log.warn?.(`freemodels: pool refresh failed: ${error?.message || error}`)
      })
    }, wait)
    this.#debounceTimer.unref?.()
  }

  cancelScheduled() {
    if (this.#debounceTimer !== null) {
      clearTimeout(this.#debounceTimer)
      this.#debounceTimer = null
    }
  }

  /**
   * Resolve a refresh when a request finds the snapshot empty. Throws a clear
   * error (never an uncaught one) if no model showed up at all.
   */
  async ensureReady({ timeoutMs = 15_000 } = {}) {
    if (this.snapshot.sorted.length > 0) return this.snapshot
    if (this.refreshing) {
      const deadline = this.now() + timeoutMs
      while (this.now() < deadline) {
        if (this.snapshot.sorted.length > 0) return this.snapshot
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    await this.refresh({ force: true })
    return this.snapshot
  }

  /** Merge enrichment patches into raw rows without mutating the cache. */
  mergedModels(provider, raw) {
    const list = Array.isArray(raw) ? raw : []
    return list.map(row => {
      const id = row?.id ?? row?.model
      const patch = id ? this.enrichCache.get(pairKey(provider, id)) : undefined
      return patch ? { ...row, ...patch } : row
    })
  }

  /**
   * Build the ordered candidate chain from the current snapshot.
   * Order: sticky (last served for this session) first if still healthy, then
   * confirmed-available models, then unknown-but-not-blocked ones. Exhausted,
   * cooling-down, known-unavailable, excluded and (implicitly) freemodels
   * itself never enter the chain.
   */
  candidates({ quotaManager, cooldownTracker, availabilityProber, sticky, maxChainLength } = {}) {
    const excluded = new Set(this.config.excludeProviders)
    const eligible = []
    for (const row of this.snapshot.sorted) {
      const id = row?.id ?? row?.model
      if (!id) continue
      const provider = row.provider
      if (provider === this.config.providerRoute) continue
      if (excluded.has(provider)) continue
      const poolId = availabilityProber?.poolResolver?.resolvePoolId(provider, id) ?? undefined
      const pair = pairKey(provider, id)
      if (quotaManager?.isExhausted(provider, id, poolId)) continue
      if (cooldownTracker?.isCoolingDown(pair, poolId)) continue
      const status = availabilityProber?.getStatus?.(provider, id)?.status
      if (status === 'unavailable') continue
      const annotation = this.annotationFor(provider, id)
      eligible.push({
        provider,
        model: id,
        poolId,
        status: status === 'available' ? 'available' : 'unknown',
        isFree: isFreeModel(row),
        ...(annotation?.priority !== undefined ? { priority: annotation.priority } : {}),
      })
    }
    // Manual priority pins always lead (ascending), then probe-verified
    // models, then unknown-but-not-blocked ones.
    const pinned = []
    const available = []
    const unknown = []
    for (const candidate of eligible) {
      if (typeof candidate.priority === 'number') pinned.push(candidate)
      else if (candidate.status === 'available') available.push(candidate)
      else unknown.push(candidate)
    }
    let chain = [...pinned, ...available, ...unknown]
    if (sticky && this.config.sessionStickiness) {
      const index = chain.findIndex(c => c.provider === sticky.provider && c.model === sticky.model)
      if (index > 0) chain = [chain[index], ...chain.slice(0, index), ...chain.slice(index + 1)]
    }
    return chain.slice(0, maxChainLength ?? this.config.maxChainLength)
  }

  /** Queue metric enrichment for rows that lack the fields sorting sorts on. */
  kickEnrichment() {
    if (!this.config.enrichMetrics) return
    if (typeof this.llm.resolveModelInfo !== 'function') return
    for (const [provider, list] of this.models) {
      for (const row of Array.isArray(list) ? list : []) {
        const id = row?.id ?? row?.model
        if (!id) continue
        const pair = pairKey(provider, id)
        if (this.enrichCache.has(pair) || this.enrichPending.has(pair)) continue
        if (row.contextWindow !== undefined || row.parameterCount !== undefined
          || row.maxOutputTokens !== undefined || row.multiplier !== undefined) continue
        this.enrichPending.add(pair)
        this.enrichQueue.push({ provider, id, pair })
      }
    }
    this.#drainEnrich()
  }

  #drainEnrich() {
    while (this.enrichActive < ENRICH_CONCURRENCY && this.enrichQueue.length > 0) {
      const { provider, id, pair } = this.enrichQueue.shift()
      this.enrichActive++
      Promise.resolve()
        .then(() => this.llm.resolveModelInfo(provider, id, AbortSignal.timeout(ENRICH_TIMEOUT_MS)))
        .then(info => {
          const patch = extractMetricsShared(info)
          if (patch) {
            this.enrichCache.set(pair, patch)
            // Re-sort with the new numbers; cheap at catalog sizes.
            const sorted = []
            for (const [prov, list] of this.models) {
              for (const patched of this.mergedModels(prov, list)) {
                sorted.push(this.applyAnnotation({ provider: prov, ...patched }))
              }
            }
            this.snapshot = Object.freeze({
              ...this.snapshot,
              sorted: Object.freeze(sortModels(sorted, this.config)),
            })
          }
        })
        .catch(() => {
          // Metrics are advisory; a model that refuses to describe itself
          // simply sorts last within its group.
        })
        .finally(() => {
          this.enrichPending.delete(pair)
          this.enrichActive--
          if (this.enrichQueue.length > 0) this.#drainEnrich()
        })
    }
  }

  dispose() {
    this.cancelScheduled()
    this.enrichQueue.length = 0
  }
}
