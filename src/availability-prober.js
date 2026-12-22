/**
 * AvailabilityProber — layered, cost-aware model availability evidence.
 *
 * Three evidence layers (strongest last):
 *   L1 catalog  : GET {baseURL}/models  — free, proves the gateway answers
 *                 and its catalog is readable. NEVER marks a model available.
 *   L2 minimal  : POST {baseURL}/chat/completions with max_tokens: 1 — costs
 *                 real quota, so it is budgeted (interval, concurrency,
 *                 maxPerCycle) and skipped for exhausted quota or an active
 *                 pool cooldown.
 *   L3 serving  : a real user request succeeded — zero extra cost and the
 *                 strongest evidence there is ("serving is stronger evidence
 *                 than any probe"). Recorded via `recordServing`.
 *
 * Cost guardrails (all mandatory, see v3 §4.3/§6):
 *   - mode `off` / `catalog_only` never issues a chat request.
 *   - a provider/model pair is probed at most once per `intervalMinutes`.
 *   - at most `concurrency` probes are in flight at any moment.
 *   - the background loop spends at most `maxPerCycle` probes per cycle.
 *   - exhausted quota (model/pool/provider) => skip; no extra 429 is burned.
 *   - an active pool cooldown => skip every member of that pool.
 *   - `probeMinimalChat` never retries: one failure is one record.
 *   - a failed probe never extends an existing cooldown; it only pushes
 *     `nextProbeAt` out (2min doubling, capped at 15min).
 *
 * Recovery semantics: when a cooldown expires the status becomes `unknown`,
 * never `available`. Availability requires fresh positive evidence.
 */

import { DEFAULT_BASE_URLS, resolveApiKey } from './config.js'
import { extractRetryAfterMs, pairKey, poolKey } from './cooldown.js'
import { BUILTIN_PROVIDERS } from './quota-detector.js'

export const PROBE_FAILURE_BACKOFF_START_MS = 2 * 60 * 1000
export const PROBE_FAILURE_BACKOFF_MAX_MS = 15 * 60 * 1000

/** Minimal counting semaphore used to bound in-flight probe requests. */
export class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 1)
    this.active = 0
    this.waiters = []
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1
      return
    }
    await new Promise(resolve => this.waiters.push(resolve))
    this.active += 1
  }

  release() {
    this.active -= 1
    const next = this.waiters.shift()
    if (next) next()
  }

  async run(task) {
    await this.acquire()
    try {
      return await task()
    } finally {
      this.release()
    }
  }
}

function classifyStatus(status) {
  if (status === 429) return 'rate_limited'
  if (status === 402) return 'payment_required'
  if (status === 403) return 'tier_gate'
  if (status === 401) return 'auth_error'
  if (status >= 500) return 'server_error'
  return `http_${status}`
}

export class AvailabilityProber {
  /**
   * @param {object} options
   * @param {object} options.config normalized plugin config
   * @param {import('./quota-manager.js').QuotaManager} options.quotaManager
   * @param {import('./cooldown.js').CooldownTracker} options.cooldownTracker
   * @param {import('./pool.js').PoolResolver} options.poolResolver
   * @param {typeof fetch} [options.fetch]
   * @param {object} [options.credentials]
   * @param {(provider: string) => string|undefined} [options.baseURLFor]
   * @param {() => number} [options.now]
   * @param {object} [options.logger]
   */
  constructor(options = {}) {
    this.config = options.config ?? {}
    this.quotaManager = options.quotaManager
    this.cooldown = options.cooldownTracker
    this.poolResolver = options.poolResolver
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.credentials = options.credentials
    this.env = options.env ?? process.env
    this.baseURLForOverride = options.baseURLFor
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.logger = options.logger
    const ap = this.config.availabilityProbe ?? {}
    this.semaphore = new Semaphore(ap.concurrency ?? 3)
    /** pair -> AvailabilityRecord (+ internal flags) */
    this.records = new Map()
    /** provider -> catalog observation */
    this.catalogs = new Map()
  }

  get probeConfig() {
    return this.config.availabilityProbe ?? {}
  }

  get mode() {
    return this.probeConfig.mode ?? 'minimal_chat'
  }

  get intervalMs() {
    return (this.probeConfig.intervalMinutes ?? 15) * 60_000
  }

  get timeoutMs() {
    return this.probeConfig.timeoutMs ?? 10_000
  }

  /** Effective probe/provider entry: config entries overlaid on built-in base URLs. */
  probeEntry(provider) {
    const entry = this.probeConfig.providers?.[provider] ?? {}
    const quotaEntry = this.config.quotaDetection?.providers?.[provider] ?? {}
    const preset = BUILTIN_PROVIDERS[provider] ?? {}
    return {
      baseURL: entry.baseURL ?? quotaEntry.baseURL ?? preset.baseURL,
      timeoutMs: entry.timeoutMs ?? quotaEntry.timeoutMs ?? this.timeoutMs,
      catalogPath: entry.catalogPath ?? this.probeConfig.catalogPath ?? '/v1/models',
      apiKey: entry.apiKey ?? quotaEntry.apiKey,
      credentialRef: entry.credentialRef ?? quotaEntry.credentialRef,
      apiKeyEnv: entry.apiKeyEnv ?? quotaEntry.apiKeyEnv,
      headers: entry.headers ?? quotaEntry.headers,
      allowAnonymous: entry.allowAnonymous ?? quotaEntry.allowAnonymous ?? false,
      poolId: entry.poolId ?? quotaEntry.poolId,
    }
  }

  baseURLFor(provider) {
    if (typeof this.baseURLForOverride === 'function') {
      const hit = this.baseURLForOverride(provider)
      if (typeof hit === 'string' && hit !== '') return hit.replace(/\/+$/, '')
    }
    const entry = this.probeEntry(provider)
    if (typeof entry.baseURL === 'string' && entry.baseURL !== '') return entry.baseURL.replace(/\/+$/, '')
    const builtin = DEFAULT_BASE_URLS[provider]
    return builtin ? builtin.replace(/\/+$/, '') : undefined
  }

  poolIdFor(provider, model) {
    const entry = this.probeEntry(provider)
    if (typeof entry.poolId === 'string' && entry.poolId !== '') return entry.poolId
    return this.poolResolver?.resolvePoolId(provider, model) ?? null
  }

  async headersFor(provider, { json = false } = {}) {
    const entry = this.probeEntry(provider)
    const headers = {
      Accept: json ? 'application/json' : '*/*',
      ...(entry.headers && typeof entry.headers === 'object' ? entry.headers : {}),
    }
    if (json) headers['Content-Type'] = 'application/json'
    const key = await resolveApiKey(provider, entry, { credentials: this.credentials, env: this.env })
    if (key.ok) headers.Authorization = `Bearer ${key.value}`
    return { headers, hasKey: key.ok }
  }

  #record(provider, model) {
    const key = pairKey(provider, model)
    let record = this.records.get(key)
    if (!record) {
      record = {
        provider,
        model,
        status: 'unknown',
        latencyMs: undefined,
        httpStatus: undefined,
        reason: undefined,
        lastCheckedAt: 0,
        nextProbeAt: 0,
        probeKind: 'none',
        lastServingAt: undefined,
        lastProbeAt: undefined,
        consecutiveProbeFailures: 0,
      }
      this.records.set(key, record)
    }
    return record
  }

  #public(record) {
    if (!record) return undefined
    const {
      consecutiveProbeFailures: _ignored,
      ...rest
    } = record
    return { ...rest }
  }

  /** Default record for a model that has never been observed. */
  getStatus(provider, model) {
    this.tick()
    const record = this.records.get(pairKey(provider, model))
    if (!record) {
      return {
        provider,
        model,
        status: 'unknown',
        lastCheckedAt: 0,
        nextProbeAt: 0,
        probeKind: 'none',
      }
    }
    return this.#public(record)
  }

  list() {
    this.tick()
    return [...this.records.values()].map(r => this.#public(r))
  }

  /**
   * Manual reactivation: forget the probe record for one pair, so the model
   * returns to `unknown` and becomes eligible again.
   */
  clearRecord(provider, model) {
    this.records.delete(pairKey(provider, model))
  }

  catalogStatus(provider) {
    return this.catalogs.get(provider) ?? {
      provider,
      reachable: false,
      checkedAt: 0,
    }
  }

  /**
   * Downgrade unavailable records whose cooldown has expired to `unknown`.
   * Expiry is the absence of an active block — not proof of availability.
   */
  tick() {
    if (!this.cooldown) return []
    const changed = []
    for (const record of this.records.values()) {
      if (record.status !== 'unavailable') continue
      const pair = pairKey(record.provider, record.model)
      const poolId = this.poolIdFor(record.provider, record.model)
      if (!this.cooldown.isCoolingDown(pair, poolId)) {
        record.status = 'unknown'
        record.reason = 'cooldown_expired'
        changed.push(pair)
      }
    }
    return changed
  }

  // ---------------------------------------------------------------------
  // Layer 1 — catalog reachability (no inference cost)
  // ---------------------------------------------------------------------

  /** Build candidate catalog URLs from the baseURL shape. */
  catalogUrls(provider) {
    const base = this.baseURLFor(provider)
    if (!base) return []
    const entry = this.probeEntry(provider)
    const catalogPath = entry.catalogPath || '/v1/models'
    const path = catalogPath.startsWith('/') ? catalogPath : `/${catalogPath}`
    const pathWithoutV1 = path.replace(/^\/v1(?=\/)/, '')
    const candidates = []
    if (/\/v1$/i.test(base)) {
      candidates.push(base + pathWithoutV1)
      candidates.push(base + '/models')
    } else {
      candidates.push(base + path)
      candidates.push(base + pathWithoutV1)
      candidates.push(base + '/models')
      candidates.push(base + '/v1/models')
    }
    return [...new Set(candidates)]
  }

  /**
   * Probe catalog reachability. Tries the configured path first, then falls
   * back by baseURL shape (/models, /v1/models). Returns the observation; a
   * 2xx with a model list means "gateway alive", NOT "model available".
   */
  async probeCatalog(provider) {
    const started = this.now()
    const urls = this.catalogUrls(provider)
    const observation = {
      provider,
      reachable: false,
      latencyMs: undefined,
      httpStatus: undefined,
      modelCount: undefined,
      checkedAt: started,
      url: undefined,
      reason: undefined,
    }
    if (urls.length === 0) {
      observation.reason = 'base_url_missing'
      this.catalogs.set(provider, observation)
      return observation
    }
    if (typeof this.fetchImpl !== 'function') {
      observation.reason = 'fetch_unavailable'
      this.catalogs.set(provider, observation)
      return observation
    }
    const { headers } = await this.headersFor(provider)
    const timeoutMs = this.probeEntry(provider).timeoutMs ?? this.timeoutMs
    let lastReason = 'catalog_unreachable'
    for (const url of urls) {
      const t0 = this.now()
      let response
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        const name = error?.name
        lastReason = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : `network_error:${error?.code || error?.message || 'unknown'}`
        continue
      }
      const latencyMs = Math.max(0, this.now() - t0)
      if (response.status >= 200 && response.status < 300) {
        let data
        try {
          data = await response.json()
        } catch {
          lastReason = 'parse_error:invalid_json'
          observation.httpStatus = response.status
          continue
        }
        const list = Array.isArray(data)
          ? data
          : (data && typeof data === 'object' && Array.isArray(data.data) ? data.data : undefined)
        if (!list) {
          lastReason = 'parse_error:not_a_model_list'
          observation.httpStatus = response.status
          continue
        }
        observation.reachable = true
        observation.latencyMs = latencyMs
        observation.httpStatus = response.status
        observation.modelCount = list.length
        observation.url = url
        observation.reason = undefined
        observation.checkedAt = this.now()
        this.catalogs.set(provider, observation)
        return observation
      }
      observation.httpStatus = response.status
      lastReason = `http_${response.status}`
      // 401/403 on catalog will not get better on another path; stop early.
      if (response.status === 401 || response.status === 403) break
      // Only 404/405 justify trying the next candidate path.
      if (response.status !== 404 && response.status !== 405) break
    }
    observation.reason = lastReason
    observation.checkedAt = this.now()
    observation.latencyMs = Math.max(0, this.now() - started)
    this.catalogs.set(provider, observation)
    return observation
  }

  // ---------------------------------------------------------------------
  // Layer 2 — minimal real request (costs quota; strictly budgeted)
  // ---------------------------------------------------------------------

  /**
   * Send ONE `max_tokens: 1` chat completion. No retry. Returns a result
   * object: `{ skipped: true, reason }` when a guardrail suppressed the
   * request, or `{ skipped: false, record }` with the updated record.
   */
  async probeMinimalChat(provider, model, options = {}) {
    const now = this.now()
    const mode = this.mode
    if (mode === 'off' || mode === 'catalog_only') {
      return { skipped: true, reason: mode === 'off' ? 'probe_mode_off' : 'probe_mode_catalog_only' }
    }
    const poolId = this.poolIdFor(provider, model)
    const pair = pairKey(provider, model)

    // Cheap gates before taking a concurrency slot.
    if (this.quotaManager?.isExhausted(provider, model, poolId)) {
      // Already known to be out of quota: a probe would only burn a 429.
      return { skipped: true, reason: 'quota_exhausted' }
    }
    if (this.cooldown?.isCoolingDown(pair, poolId)) {
      return { skipped: true, reason: 'cooling_down' }
    }
    if (!options.force) {
      const existing = this.records.get(pair)
      if (existing && existing.nextProbeAt > now) return { skipped: true, reason: 'not_due' }
      if (existing && existing.lastProbeAt !== undefined && now - existing.lastProbeAt < this.intervalMs) {
        return { skipped: true, reason: 'interval_not_elapsed' }
      }
    }
    const baseURL = this.baseURLFor(provider)
    if (!baseURL) return { skipped: true, reason: 'base_url_missing' }
    if (typeof this.fetchImpl !== 'function') return { skipped: true, reason: 'fetch_unavailable' }

    return this.semaphore.run(async () => {
      // Re-check gates after waiting for a slot: state may have changed.
      const t = this.now()
      if (this.quotaManager?.isExhausted(provider, model, poolId)) {
        return { skipped: true, reason: 'quota_exhausted' }
      }
      if (this.cooldown?.isCoolingDown(pair, poolId)) {
        return { skipped: true, reason: 'cooling_down' }
      }
      const record = this.#record(provider, model)
      if (!options.force) {
        if (record.nextProbeAt > t) return { skipped: true, reason: 'not_due' }
        if (record.lastProbeAt !== undefined && t - record.lastProbeAt < this.intervalMs) {
          return { skipped: true, reason: 'interval_not_elapsed' }
        }
      }

      const entry = this.probeEntry(provider)
      const { headers, hasKey } = await this.headersFor(provider, { json: true })
      if (!hasKey && !entry.allowAnonymous) {
        // Missing credentials is a configuration issue, not a model failure:
        // do not mark the model unavailable, just back off the probe.
        record.nextProbeAt = t + this.#probeBackoff(record)
        return { skipped: true, reason: 'credential_missing' }
      }
      const timeoutMs = entry.timeoutMs ?? this.timeoutMs
      const url = `${baseURL}/chat/completions`
      const body = JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'OK' }],
        max_tokens: 1,
        stream: false,
      })

      const t0 = this.now()
      let response
      try {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        const name = error?.name
        const isTimeout = name === 'TimeoutError' || name === 'AbortError'
        return {
          skipped: false,
          record: this.#recordProbeFailure(provider, model, poolId, record, {
            status: undefined,
            reason: isTimeout ? 'timeout' : `network_error:${error?.code || error?.message || 'unknown'}`,
            transient: true,
            retryAfterMs: undefined,
          }),
        }
      }
      const latencyMs = Math.max(0, this.now() - t0)

      if (response.status >= 200 && response.status < 300) {
        // Consume/cancel the tiny body so the connection can be reused.
        try {
          if (response.body && typeof response.body.cancel === 'function') await response.body.cancel()
          else if (typeof response.text === 'function') await response.text()
        } catch {
          // ignore body drain failures
        }
        record.status = 'available'
        record.latencyMs = latencyMs
        record.httpStatus = response.status
        record.reason = undefined
        record.lastCheckedAt = this.now()
        record.lastProbeAt = record.lastCheckedAt
        record.nextProbeAt = record.lastCheckedAt + this.intervalMs
        record.probeKind = 'minimal_chat'
        record.consecutiveProbeFailures = 0
        // Positive evidence: reset any stale 429 hit counters for this pair.
        if (this.cooldown && !this.cooldown.isCoolingDown(pair, poolId)) this.cooldown.clear(pair, poolId)
        return { skipped: false, record: this.#public(record) }
      }

      // Non-2xx: read a bounded error body to honour Retry-After / retryDelay.
      let retryAfterMs
      let bodyData
      try {
        const text = typeof response.text === 'function' ? await response.text() : ''
        if (text && text.length <= 16_384) {
          try {
            bodyData = JSON.parse(text)
          } catch {
            bodyData = undefined
          }
        }
      } catch {
        bodyData = undefined
      }
      retryAfterMs = extractRetryAfterMs({ headers: response.headers, body: bodyData }, this.now())
      if (retryAfterMs === undefined && bodyData && typeof bodyData === 'object') {
        // Some gateways put retryDelay in error.retryDelay.
        retryAfterMs = extractRetryAfterMs(bodyData, this.now())
      }

      const status = response.status
      const reason = classifyStatus(status)
      if (status === 429) {
        return {
          skipped: false,
          record: this.#recordProbeFailure(provider, model, poolId, record, {
            status,
            reason,
            retryAfterMs,
            rateLimited: true,
            latencyMs,
          }),
        }
      }
      if (status === 402 || status === 403) {
        return {
          skipped: false,
          record: this.#recordProbeFailure(provider, model, poolId, record, {
            status,
            reason,
            retryAfterMs,
            paymentOrTier: true,
            latencyMs,
          }),
        }
      }
      // 5xx, 401, 400, 404, ... are transient/unavailable but NOT quota exhaustion.
      return {
        skipped: false,
        record: this.#recordProbeFailure(provider, model, poolId, record, {
          status,
          reason,
          retryAfterMs,
          transient: true,
          latencyMs,
        }),
      }
    })
  }

  #probeBackoff(record) {
    const n = Math.max(1, record.consecutiveProbeFailures || 1)
    return Math.min(PROBE_FAILURE_BACKOFF_START_MS * 2 ** (n - 1), PROBE_FAILURE_BACKOFF_MAX_MS)
  }

  /**
   * Apply a failed probe result. Shared by probeMinimalChat and recordFailure.
   * Key rule: a failed probe only moves `nextProbeAt`; it never extends an
   * already-active cooldown (except that a fresh 429 itself is new evidence
   * and is recorded through the graded ladder).
   */
  #recordProbeFailure(provider, model, poolId, record, info) {
    const now = this.now()
    const pair = pairKey(provider, model)
    record.status = 'unavailable'
    record.reason = info.reason
    record.httpStatus = info.status
    if (info.latencyMs !== undefined) record.latencyMs = info.latencyMs
    record.lastCheckedAt = now
    record.probeKind = info.passive ? 'none' : 'minimal_chat'
    record.consecutiveProbeFailures = (record.consecutiveProbeFailures || 0) + 1

    const alreadyCooling = this.cooldown?.isCoolingDown(pair, poolId) ?? false
    if (this.cooldown) {
      if (info.rateLimited) {
        const result = this.cooldown.record429(pair, info.retryAfterMs, poolId ?? undefined)
        // A 429 on a minimal chat is quota evidence: write it to the quota
        // ledger too, scoped to the pool when the model belongs to one.
        this.quotaManager?.markExhausted(provider, model, info.reason || 'rate_limited', {
          poolId: poolId ?? undefined,
          ttlMs: result.durationMs,
          isFree: Boolean(poolId),
        })
      } else if (info.paymentOrTier) {
        const result = this.cooldown.record402Or403(pair, info.retryAfterMs, poolId ?? undefined)
        if (info.status === 402) {
          // Out of credits is a quota fact for this model/pool; a tier gate
          // (403) is an entitlement fact and is tracked by cooldown only.
          this.quotaManager?.markExhausted(provider, model, info.reason || 'payment_required', {
            poolId: poolId ?? undefined,
            ttlMs: result.durationMs,
            isFree: Boolean(poolId),
          })
        }
      } else if (info.transient) {
        // Do not extend an existing cooldown because of our own probe.
        if (!alreadyCooling) this.cooldown.recordTransient(pair, info.retryAfterMs, poolId ?? undefined)
      }
    }

    // Probe cadence: 2min doubling to 15min. This is deliberately independent
    // of the cooldown deadline: a failed probe must not extend an existing
    // cooldown, and the cooldown gate in probeMinimalChat still refuses to
    // spend a request while the cooldown is active.
    record.nextProbeAt = now + this.#probeBackoff(record)
    return this.#public(record)
  }

  // ---------------------------------------------------------------------
  // Layer 3 — passive observation (zero extra cost)
  // ---------------------------------------------------------------------

  /** A real user request succeeded: strongest evidence, clears cooldowns. */
  recordServing(provider, model, info = {}) {
    if (!provider || !model) return undefined
    const now = this.now()
    const record = this.#record(provider, model)
    const poolId = this.poolIdFor(provider, model)
    record.status = 'available'
    record.reason = undefined
    record.httpStatus = undefined
    record.lastServingAt = now
    record.lastCheckedAt = now
    if (info.latencyMs !== undefined) record.latencyMs = info.latencyMs
    record.consecutiveProbeFailures = 0
    // Serving is real evidence: clear the cooldown and its hit counter, and
    // drop error-observed quota markers that this success contradicts.
    if (this.cooldown) this.cooldown.clear(pairKey(provider, model), poolId ?? undefined)
    this.quotaManager?.clearExhausted?.(provider, model, poolId ?? undefined)
    // Next proactive probe (if any) is not due before the normal interval.
    record.nextProbeAt = now + this.intervalMs
    return this.#public(record)
  }

  /**
   * Classify a failed real request (LlmFailure / Error / HTTP-ish object) and
   * update cooldown + quota + availability accordingly. Returns the updated
   * record and the classification.
   */
  recordFailure(provider, model, error) {
    if (!provider || !model) return { record: undefined, classification: 'ignored' }
    const record = this.#record(provider, model)
    const poolId = this.poolIdFor(provider, model)
    const status = error?.status ?? error?.httpStatus ?? error?.statusCode
      ?? (typeof error?.code === 'string' && /^HTTP_(\d{3})$/.exec(error.code) ? Number(/^HTTP_(\d{3})$/.exec(error.code)[1]) : undefined)
    const code = typeof error?.code === 'string' ? error.code.toUpperCase() : ''
    const retryAfterMs = extractRetryAfterMs(error, this.now())

    const isRateLimit = status === 429
      || code === 'RATE_LIMIT' || code === 'RATE_LIMITED' || code === 'TOO_MANY_REQUESTS'
      || code === 'HTTP_429'
    const isQuota = code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || code === 'INSUFFICIENT_QUOTA'
      || code === 'INSUFFICIENT_BALANCE' || code === 'INSUFFICIENT_CREDITS' || code === 'PAYMENT_REQUIRED'
    const isPaymentOrTier = status === 402 || status === 403 || code === 'HTTP_402' || code === 'HTTP_403'
      || code === 'TIER_GATE' || code === 'MODEL_NOT_IN_PLAN'
    const isTransient = status === 401 || (typeof status === 'number' && status >= 500)
      || code === 'SERVER' || code === 'TIMEOUT' || code === 'TRANSPORT' || code === 'STREAM_CLOSED'
      || code === 'NETWORK' || code === 'EMPTY_RESPONSE' || code === 'MALFORMED_RESPONSE'
      || code === 'AUTH' || code === 'INVALID_CREDENTIAL' || code === 'HTTP_5' || /^HTTP_5\d\d$/.test(code)

    if (isRateLimit || isQuota) {
      // 429 / QUOTA: unavailable AND exhausted, with graded backoff or the
      // provider's stated retry delay. Pool members share the pool cooldown.
      const updated = this.#recordProbeFailure(provider, model, poolId, record, {
        status,
        reason: isQuota && !isRateLimit ? 'quota' : 'rate_limited',
        retryAfterMs,
        rateLimited: true,
        passive: true,
      })
      return { record: updated, classification: 'rate_limited' }
    }
    if (isPaymentOrTier) {
      const updated = this.#recordProbeFailure(provider, model, poolId, record, {
        status: status ?? (code === 'HTTP_402' ? 402 : 403),
        reason: status === 402 || code === 'HTTP_402' || code === 'PAYMENT_REQUIRED' ? 'payment_required' : 'tier_gate',
        retryAfterMs,
        paymentOrTier: true,
        passive: true,
      })
      return { record: updated, classification: 'payment_or_tier' }
    }
    if (isTransient) {
      const updated = this.#recordProbeFailure(provider, model, poolId, record, {
        status,
        reason: status >= 500 ? 'server_error' : (code || `http_${status}`).toLowerCase(),
        retryAfterMs,
        transient: true,
        passive: true,
      })
      return { record: updated, classification: 'transient' }
    }
    // Other client errors (bad request, unknown model): unavailable but not a
    // quota fact. Short transient cooldown avoids retrying a broken route.
    const updated = this.#recordProbeFailure(provider, model, poolId, record, {
      status,
      reason: (code || `http_${status ?? 'unknown'}`).toLowerCase(),
      retryAfterMs,
      transient: true,
      passive: true,
    })
    return { record: updated, classification: 'client_error' }
  }

  /** Clear all in-memory state (tests / operator reset). */
  reset() {
    this.records.clear()
    this.catalogs.clear()
  }
}

export default AvailabilityProber
