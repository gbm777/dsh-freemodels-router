/**
 * RouterView — the serializable, read-only snapshot rendered by the model
 * library's Freemodels provider card.
 *
 * Two orders are exposed, because they answer different questions:
 *   - `queue`    the chain a new freemodels/auto request would actually walk
 *                right now (exclusions, quota, cooldown and probe health
 *                applied, then capped at config.maxChainLength). This is the
 *                routing order, and row #1 is the next model to be tried.
 *   - `ranked`   the complete model-pool order from sortModels (free first,
 *                chosen metric descending, unknown metrics last). It never
 *                hides a model; `eligible` / `inQueue` annotate each row.
 *
 * `current` identifies the model currently in hand:
 *   active attempt → the candidate being connected/generating right now;
 *   otherwise      → the last model that successfully served a request;
 *   otherwise      → the top of the queue ("next up" while idle).
 *
 * Only provider ids, model ids/names and routing metrics are returned — never
 * API keys, base URLs, prompts or message content.
 *
 * @module dsh-freemodels-router/router-view
 */

import { metricValue, isFreeModel } from './sorter.js'
import { pairKey } from './cooldown.js'

export const ROUTER_VIEW_VERSION = 2

function rowId(row) {
  const id = row?.id ?? row?.model
  if (typeof id === 'string' && id.length > 0) return id
  if (typeof id === 'number' && Number.isFinite(id)) return String(id)
  return undefined
}

function identityKey(provider, id) {
  return `${provider}\u0000${id}`
}

function cleanNumber(n) {
  return Number(n.toFixed(2))
}

function trimNumber(n, digits = 2) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return ''
  return String(Number(n.toFixed(digits)))
}

/** Human-readable, locale-neutral metric value, e.g. 262.1K / 355B / 0.15x. */
export function formatMetric(row, sortField) {
  const value = metricValue(row, sortField)
  if (value === undefined || value === null || Number.isNaN(value)) return ''
  switch (sortField) {
    case 'parameterCount':
      return `${trimNumber(value, 2)}B`
    case 'paramsAndContext': {
      // Prefer the parameter size; when a model publishes only a context
      // window, show it (K/M) so the second sort key stays visible in the UI.
      const params = metricValue(row, 'parameterCount')
      if (params !== undefined && params !== null && !Number.isNaN(params)) {
        return `${trimNumber(params, 2)}B`
      }
      const ctx = metricValue(row, 'contextWindow')
      if (ctx === undefined || ctx === null || Number.isNaN(ctx)) return ''
      if (Math.abs(ctx) >= 1_000_000) return `${trimNumber(ctx / 1_000_000, 2)}M`
      if (Math.abs(ctx) >= 1_000) return `${trimNumber(ctx / 1_000, 1)}K`
      return trimNumber(ctx, 2)
    }
    case 'multiplier': {
      if (value === Number.POSITIVE_INFINITY) return '0x'
      if (!Number.isFinite(value) || value <= 0) return ''
      return `${trimNumber(1 / value, 4)}x`
    }
    default: {
      if (!Number.isFinite(value)) return ''
      if (Math.abs(value) >= 1_000_000) return `${trimNumber(value / 1_000_000, 2)}M`
      if (Math.abs(value) >= 1_000) return `${trimNumber(value / 1_000, 1)}K`
      return trimNumber(value, 2)
    }
  }
}

function metricForApi(row, sortField) {
  const value = metricValue(row, sortField)
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return cleanNumber(value)
}

function displayName(row, id) {
  return typeof row?.name === 'string' && row.name.trim() !== '' ? row.name.trim() : id
}

/**
 * Build the model-library view.
 *
 * @param objects.config normalized plugin config
 * @param objects.pool ModelPool (snapshot + candidates)
 * @param objects.quotaManager QuotaManager
 * @param objects.cooldownTracker CooldownTracker
 * @param objects.availabilityProber AvailabilityProber
 * @param objects.activity RoutingActivity
 * @param objects.now clock
 */
export function buildRouterView({ config, pool, quotaManager, cooldownTracker, availabilityProber, activity, now = Date.now }) {
  const sortField = config.sortField ?? 'paramsAndContext'
  const snapshot = pool.snapshot ?? { sorted: [], providers: [], updatedAt: 0 }
  const rows = []
  for (const row of Array.isArray(snapshot.sorted) ? snapshot.sorted : []) {
    const id = rowId(row)
    if (!id || !row?.provider) continue
    rows.push({ row, provider: String(row.provider), id })
  }

  const excludedProviders = new Set(Array.isArray(config.excludeProviders) ? config.excludeProviders : [])
  const blockedReasonFor = (provider, id) => {
    if (provider === config.providerRoute) return 'self'
    if (excludedProviders.has(provider)) return 'excluded'
    const poolId = pool.poolResolver?.resolvePoolId?.(provider, id)
      ?? availabilityProber?.poolResolver?.resolvePoolId?.(provider, id)
      ?? undefined
    if (quotaManager?.isExhausted?.(provider, id, poolId)) return 'quota'
    if (cooldownTracker?.isCoolingDown?.(pairKey(provider, id), poolId)) return 'cooldown'
    if (availabilityProber?.getStatus?.(provider, id)?.status === 'unavailable') return 'unavailable'
    return null
  }
  const annotationFor = (provider, id) => {
    for (const entry of config.modelAnnotations ?? []) {
      if (entry.provider === provider && entry.model === id) {
        return {
          ...(entry.isFree === undefined ? {} : { isFree: entry.isFree }),
          ...(entry.priority === undefined ? {} : { priority: entry.priority }),
        }
      }
    }
    return null
  }

  // One call to the router's own filter/order code: the panel can never drift
  // from what stream() would do. No sticky key is passed — the list is the
  // session-independent base order; the live current model is reported above.
  const eligibleAll = pool.candidates({
    quotaManager,
    cooldownTracker,
    availabilityProber,
    maxChainLength: Number.MAX_SAFE_INTEGER,
  })
  const maxChainLength = Math.max(1, Number(config.maxChainLength) || 1)
  const byKey = new Map(rows.map(({ row, provider, id }) => [identityKey(provider, id), row]))
  const eligibleKeys = new Set(eligibleAll.map(c => identityKey(String(c.provider), String(c.model))))

  const queuePositions = new Map()
  const queue = eligibleAll.slice(0, maxChainLength).map((candidate, index) => {
    const provider = String(candidate.provider)
    const model = String(candidate.model)
    const key = identityKey(provider, model)
    const row = byKey.get(key)
    queuePositions.set(key, index + 1)
    return {
      position: index + 1,
      provider,
      model,
      name: displayName(row, model),
      isFree: candidate.isFree === true,
      available: candidate.status === 'available',
      annotation: annotationFor(provider, model),
      metric: metricForApi(row, sortField),
      metricText: formatMetric(row, sortField),
    }
  })

  let freeCount = 0
  const providerSet = new Set()
  const ranked = rows.map(({ row, provider, id }, index) => {
    const free = isFreeModel(row)
    if (free) freeCount++
    providerSet.add(provider)
    const key = identityKey(provider, id)
    return {
      rank: index + 1,
      provider,
      model: id,
      name: displayName(row, id),
      isFree: free,
      eligible: eligibleKeys.has(key),
      blockedReason: blockedReasonFor(provider, id),
      annotation: annotationFor(provider, id),
      inQueue: queuePositions.has(key),
      queuePosition: queuePositions.get(key) ?? null,
      metric: metricForApi(row, sortField),
      metricText: formatMetric(row, sortField),
    }
  })

  const rawCurrent = activity?.current?.()
  let current = null
  if (rawCurrent) {
    const { origin, run, attempt } = rawCurrent
    const key = identityKey(attempt.provider, attempt.model)
    const row = byKey.get(key)
    const active = origin === 'active'
    const state = active ? (attempt.phase === 'serving' ? 'serving' : 'trying') : 'last-served'
    current = {
      origin,
      state,
      active,
      provider: attempt.provider,
      model: attempt.model,
      name: displayName(row, attempt.model),
      isFree: typeof row !== 'undefined' ? isFreeModel(row) : attempt.isFree === true,
      metric: metricForApi(row, sortField),
      metricText: formatMetric(row, sortField),
      position: queuePositions.get(key) ?? null,
      attemptOrdinal: attempt.ordinal ?? null,
      attemptCount: run.attempts.length,
      startedAt: attempt.startedAt ?? null,
      servingAt: attempt.servingAt ?? null,
      finishedAt: run.finishedAt ?? null,
    }
  } else if (queue.length > 0) {
    const top = queue[0]
    current = {
      origin: 'next-up',
      state: 'next-up',
      active: false,
      provider: top.provider,
      model: top.model,
      name: top.name,
      isFree: top.isFree,
      metric: top.metric,
      metricText: top.metricText,
      position: 1,
      attemptOrdinal: null,
      attemptCount: 0,
      startedAt: null,
      servingAt: null,
      finishedAt: null,
    }
  }

  return {
    version: ROUTER_VIEW_VERSION,
    generatedAt: now(),
    route: {
      provider: config.providerRoute,
      modelId: config.autoModelId,
      modelName: config.autoModelName,
      providerName: config.providerName,
    },
    sort: {
      field: sortField,
      freeFirst: config.freeFirst !== false,
      maxChainLength,
    },
    pool: {
      total: rows.length,
      free: freeCount,
      providers: typeof snapshot.providers?.length === 'number' ? snapshot.providers.length : providerSet.size,
      updatedAt: snapshot.updatedAt ?? 0,
      refreshing: pool.refreshing === true,
    },
    eligibleCount: eligibleAll.length,
    queue,
    ranked,
    current,
    activity: {
      activeCount: activity?.activeCount ?? 0,
    },
  }
}

export default buildRouterView
