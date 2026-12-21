/**
 * FreemodelsAdapter — the `freemodels/auto` virtual provider.
 *
 * Contract notes (verified against @deepseek-ai/dsh-llm 0.3.0-rc.4):
 * - `registerAdapter(['freemodels'], adapter)` requires `providerInfo(route)`
 *   to return `{ id: route, name }`; `listModels` feeds the GUI picker, and
 *   `resolveModel` (NOT `resolveModelInfo`) supplies per-call metadata whose
 *   `context.contextWindow` drives admission and the context meter.
 * - `stream(options)` is an async generator of harness chunks; a terminal
 *   chunk is `{ type: 'finish', reason: { kind, failure? } }`. Anything the
 *   adapter throws is converted by the service into one failure chunk, so a
 *   chain exhaustion must throw a single, informative error.
 *
 * Failover design:
 * - Candidates come from the ModelPool snapshot (never a live listing — that
 *   would recurse through the registry while we ARE an adapter in it).
 * - Upstream streams are dispatched with the candidate's real provider/model;
 *   options.provider never stays 'freemodels' on a dispatch.
 * - A candidate that fails BEFORE its first content chunk is retried on the
 *   next candidate. Once content has flowed, failures pass through untouched:
 *   switching then would splice two models into one visible reply.
 * - Pre-content chunks (usage) are buffered until the candidate proves
 *   itself, so a failed first candidate contributes no chunks at all.
 *
 * @module dsh-freemodels-router/adapter
 */

import { pairKey } from './cooldown.js'
import { RoutingActivity } from './routing-activity.js'

/** Failure codes that justify trying the next candidate in the chain. */
const FAILOVER_CODES = new Set([
  'QUOTA', 'ACCOUNT_QUOTA', 'INSUFFICIENT_QUOTA', 'INSUFFICIENT_BALANCE', 'INSUFFICIENT_CREDITS',
  'PAYMENT_REQUIRED', 'TIER_GATE', 'MODEL_NOT_IN_PLAN',
  'RATE_LIMIT', 'RATE_LIMITED', 'TOO_MANY_REQUESTS',
  'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'EMPTY_RESPONSE', 'MALFORMED_RESPONSE',
  'INVALID_RESPONSE', 'INVALID_REQUEST', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED',
  'AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_SIGN_IN_REQUIRED',
  // Provider vanished from the registry between snapshot and dispatch, or
  // cannot take this request shape — another candidate may well can.
  'NO_ADAPTER', 'UNSUPPORTED_CONTENT',
])

/** Codes worth remembering as "the reason the free pool ran dry". */
const QUOTA_CODES = new Set([
  'QUOTA', 'ACCOUNT_QUOTA', 'INSUFFICIENT_QUOTA', 'INSUFFICIENT_BALANCE', 'INSUFFICIENT_CREDITS',
  'PAYMENT_REQUIRED', 'RATE_LIMIT', 'RATE_LIMITED', 'TOO_MANY_REQUESTS',
])

function isFailoverFailure(failure) {
  if (!failure || typeof failure !== 'object') return false
  const status = failure.status ?? failure.httpStatus ?? failure.statusCode
  if (typeof status === 'number' && status >= 400) return true
  const code = typeof failure.code === 'string' ? failure.code.toUpperCase() : ''
  if (!code) return false
  if (FAILOVER_CODES.has(code)) return true
  return /^HTTP_[45]\d\d$/.test(code)
}

function failureOf(error) {
  if (error && typeof error === 'object' && error.failure && typeof error.failure === 'object') {
    return { message: String(error.failure.message ?? error.message ?? 'unknown'), code: String(error.failure.code ?? 'UNKNOWN'), status: error.failure.status }
  }
  return { message: String(error?.message ?? error ?? 'unknown'), code: String(error?.code ?? 'UNKNOWN'), status: error?.status }
}

const CONTENT_CHUNK_TYPES = new Set(['block-start', 'text-delta', 'block-end', 'reasoning-delta', 'tool-call-delta'])

const STICKY_MAX = 50

export class FreemodelsAdapter {
  /**
   * @param objects.pool ModelPool (snapshot source)
   * @param objects.quotaManager QuotaManager
   * @param objects.cooldownTracker CooldownTracker
   * @param objects.availabilityProber AvailabilityProber (optional)
   * @param objects.config normalized config
   * @param objects.activity optional RoutingActivity for live UI telemetry
   */
  constructor({ llm, pool, quotaManager, cooldownTracker, availabilityProber, config, log = {}, activity }) {
    this.llm = llm
    this.pool = pool
    this.quotaManager = quotaManager
    this.cooldownTracker = cooldownTracker
    this.availabilityProber = availabilityProber
    this.config = config
    this.log = log
    /** sessionId -> {provider, model} last actually-served candidate */
    this.sticky = new Map()
    /** Read-only live attempt/current-model telemetry for the model library. */
    this.activity = activity ?? new RoutingActivity()
  }

  // -- registry metadata ---------------------------------------------------

  providerInfo(provider) {
    // The registry validates `id === route` and a non-empty name.
    return { id: provider, name: this.config.providerName }
  }

  providerRetryPolicy() {
    // Retry semantics stay with the harness defaults; freemodels only changes
    // WHICH model serves, never how often one model is retried.
    return undefined
  }

  /**
   * The remaining LlmAdapter hooks are OPTIONAL on the base class, but the
   * runtime calls them directly on the registered adapter (not through `?.`).
   * A duck-typed adapter that omits them breaks after dispatch with a
   * TypeError, so provide the base class's neutral defaults explicitly.
   * Image pricing is unknown at the virtual route; callers fall back to their
   * neutral estimate. Dimensions pass through unchanged for upstream adapters.
   */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  /**
   * The picker sees exactly one entry: the auto route. Underlying models keep
   * their own providers — listing them here would duplicate them in the GUI
   * and break "manual selection bypasses freemodels".
   */
  async listModels(provider) {
    this.#assertRoute(provider)
    return [{
      provider,
      id: this.config.autoModelId,
      name: this.config.autoModelName,
      inputModalities: ['text', 'image'],
    }]
  }

  /**
   * Static metadata for freemodels/auto. Context/output caps come from config
   * (never from the current chain head): dynamic values would make admission
   * checks and the context meter flap while the chain reorders.
   */
  async resolveModel(provider, model) {
    this.#assertRoute(provider)
    if (model !== this.config.autoModelId) {
      const error = new Error(`freemodels: unknown model "${provider}/${model}" (only "${this.config.autoModelId}" exists)`)
      error.code = 'UNKNOWN_MODEL'
      throw error
    }
    return {
      provider,
      id: model,
      name: this.config.autoModelName,
      inputModalities: ['text', 'image'],
      context: { contextWindow: this.config.autoContextWindow },
      ...(this.config.autoMaxOutputTokens === undefined ? {} : { defaultMaxTokens: this.config.autoMaxOutputTokens }),
    }
  }

  // -- prepared calls (required by @deepseek-ai/dsh-llm) --------------------

  /**
   * Bind the virtual model's metadata to the one-shot call handle the harness
   * consumes. DSH (>= 0.3.0-rc.4) always enters an adapter through
   * `prepareCall(provider, model, signal)` rather than calling `stream()`
   * directly; the base LlmAdapter class supplies this method, but this adapter
   * is a duck-typed implementation so it must provide its own. Without it every
   * routed turn fails with "registration.adapter.prepareCall is not a
   * function" before the first candidate is ever contacted.
   *
   * The returned `model` is the STATIC freemodels/auto metadata (never the
   * chain head), and `stream` stays the failover generator that resolves the
   * candidate chain at dispatch time.
   */
  async prepareCall(provider, model, signal) {
    signal?.throwIfAborted()
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  // -- streaming with failover ----------------------------------------------

  async *stream(options) {
    const { signal } = options ?? {}
    signal?.throwIfAborted()

    // The pool snapshot is the only catalog source inside a request: listing
    // here would call back into the registry we are registered with.
    if (this.pool.snapshot.sorted.length === 0) {
      await this.pool.ensureReady()
    }
    const chain = this.pool.candidates({
      quotaManager: this.quotaManager,
      cooldownTracker: this.cooldownTracker,
      availabilityProber: this.availabilityProber,
      sticky: this.stickyFor(options),
      maxChainLength: this.config.maxChainLength,
    })
    if (chain.length === 0) {
      const error = new Error('freemodels: 没有可用候选模型（模型池为空，或全部被排除/额度冷却中）。可稍后重试或手动选择具体模型。')
      error.code = 'FREEMODELS_NO_CANDIDATES'
      throw error
    }

    const run = this.activity.beginRun({ sessionKey: this.sessionKey(options), requestedModel: options?.model })
    let lastFailure
    let quotaFailure
    let attempts = 0

    try {
      for (const candidate of chain) {
        signal?.throwIfAborted()
        attempts++
        const attempt = this.activity.beginAttempt(run, candidate)
        try {
          const outcome = yield* this.#dispatch(candidate, options, run)
          if (outcome?.verdict === 'served') {
            this.#rememberServed(options, candidate)
            this.activity.finishServed(run)
            return
          }
          // outcome.failure is a pre-content error finish worth failing over on.
          this.activity.failAttempt(run, attempt, outcome.failure)
          this.#recordFailure(candidate, outcome.failure)
          if (QUOTA_CODES.has(String(outcome.failure.code).toUpperCase())) quotaFailure = outcome.failure
          lastFailure = outcome.failure
          this.log.info?.(`freemodels: ${candidate.provider}/${candidate.model} failed pre-content (${outcome.failure.code}) → next candidate`)
          continue
        } catch (error) {
          if (signal?.aborted || error?.code === 'ABORTED') {
            this.activity.failAttempt(run, attempt, failureOf(error))
            this.activity.finishAborted(run)
            throw error
          }
          const failure = failureOf(error)
          this.activity.failAttempt(run, attempt, failure)
          // A candidate whose adapter itself exploded mid-stream is not a
          // freemodels concern once content flowed; dispatch rethrows those.
          this.#recordFailure(candidate, failure)
          if (QUOTA_CODES.has(String(failure.code).toUpperCase())) quotaFailure = failure
          lastFailure = failure
          if (!isFailoverFailure(failure)) {
            // Non-transient, candidate-shaped errors (auth config, bad request
            // to this one provider) still justify the next candidate ONLY if
            // another exists; otherwise surface immediately for clarity.
            if (attempts >= chain.length) {
              this.activity.finishFailed(run)
              throw error
            }
            this.log.info?.(`freemodels: ${candidate.provider}/${candidate.model} unusable (${failure.code}) → next candidate`)
            continue
          }
          this.log.info?.(`freemodels: ${candidate.provider}/${candidate.model} failed (${failure.code}) → next candidate`)
          continue
        }
      }

      // Chain exhausted: prefer the quota evidence — "pool is dry" — over an
      // unrelated trailing timeout, then rethrow the last failure as one error.
      const best = quotaFailure ?? lastFailure
      const error = new Error(
        'freemodels: 候选模型链已耗尽'
        + `（共尝试 ${attempts} 个候选，${quotaFailure ? '存在额度类失败' : '无额度类失败'}）`
        + (best ? `：[${best.code}] ${best.message}` : ''),
        best ? { cause: best } : undefined,
      )
      error.code = 'FREEMODELS_CHAIN_EXHAUSTED'
      this.activity.finishExhausted(run)
      throw error
    } finally {
      // No-op after any terminal finish above; catches consumer return() and
      // unexpected throws so a dead run can never stay "current" forever.
      this.activity.release(run)
    }
  }

  /**
   * Run one candidate to a verdict. Returns { verdict: 'served' } once real
   * content has flowed (failover is then forbidden), or { verdict: 'failed',
   * failure } for a pre-content failure finish; throws for transport-level
   * failures before any chunk.
   */
  async *#dispatch(candidate, options, run) {
    const { signal } = options ?? {}
    const registration = this.#registrationFor(candidate.provider)
    // Mirror the service's own dispatch: prepare against the upstream adapter
    // and stream with the candidate's REAL route. options.provider must never
    // stay 'freemodels' here — that would recurse into this adapter.
    const prepared = await registration.adapter.prepareCall(candidate.provider, candidate.model, signal)
    const buffered = []
    let served = false
    const upstream = prepared.stream({ ...options, provider: candidate.provider, model: candidate.model })
    for await (const chunk of upstream) {
      if (served) {
        yield chunk
        continue
      }
      if (chunk.type === 'finish') {
        const reason = chunk.reason
        if (reason?.kind === 'error' && isFailoverFailure(reason.failure)) {
          const failure = {
            message: String(reason.failure?.message ?? 'upstream error finish'),
            code: String(reason.failure?.code ?? 'UNKNOWN'),
            status: reason.failure?.status,
          }
          return { verdict: 'failed', failure }
        }
        // Success (or a non-failover error like ABORTED) with no content:
        // hand the buffered chunks + terminal over untouched.
        this.activity.markServing(run, candidate)
        for (const held of buffered) yield held
        yield chunk
        if (reason?.kind === 'stop' || reason?.kind === 'tool-calls' || reason?.kind === 'max-tokens') {
          return { verdict: 'served' }
        }
        throw this.#asError(reason?.failure ?? { message: 'upstream aborted', code: 'ABORTED' })
      }
      if (CONTENT_CHUNK_TYPES.has(chunk.type)) {
        // First real content: the candidate wins; from here on failover is
        // forbidden (a mid-reply model switch would splice two replies).
        served = true
        this.activity.markServing(run, candidate)
        for (const held of buffered) yield held
        yield chunk
        continue
      }
      // usage / other metadata: hold until the candidate proves itself so a
      // failed first candidate contributes nothing to the assembled message.
      buffered.push(chunk)
    }
    if (served) return { verdict: 'served' }
    // Ended without content and without a terminal chunk: upstream contract
    // violation; treat as an empty response and try the next candidate.
    throw this.#asError({ message: 'upstream stream ended without content or finish', code: 'EMPTY_RESPONSE' })
  }

  #registrationFor(provider) {
    const llm = this.llm
    if (typeof llm?.registration === 'function') {
      // Throws a NO_ADAPTER failure for a provider that vanished — failover-worthy.
      return llm.registration(provider)
    }
    const registration = llm?.adapters?.get?.(provider)
    if (!registration) {
      const error = new Error(`freemodels: no adapter registered for provider "${provider}"`)
      error.code = 'NO_ADAPTER'
      throw error
    }
    return registration
  }

  #recordFailure(candidate, failure) {
    try {
      const classification = this.availabilityProber?.recordFailure?.(candidate.provider, candidate.model, failure)?.classification
      const code = String(failure?.code ?? '').toUpperCase()
      if (QUOTA_CODES.has(code) && this.quotaManager) {
        this.quotaManager.markExhausted(candidate.provider, candidate.model, failure?.message ?? code, {
          poolId: candidate.poolId ?? null,
          isFree: candidate.isFree,
        })
      }
      this.log.info?.(`freemodels: recorded failure ${candidate.provider}/${candidate.model} code=${failure?.code ?? '?'}${classification ? ` → ${classification}` : ''}`)
    } catch (error) {
      this.log.warn?.(`freemodels: recording failure failed: ${error?.message || error}`)
    }
  }

  #rememberServed(options, candidate) {
    try {
      this.availabilityProber?.recordServing?.(candidate.provider, candidate.model)
    } catch { /* serving evidence is advisory */ }
    if (!this.config.sessionStickiness) return
    const key = this.sessionKey(options)
    if (this.sticky.has(key)) this.sticky.delete(key)
    this.sticky.set(key, { provider: candidate.provider, model: candidate.model })
    while (this.sticky.size > STICKY_MAX) {
      this.sticky.delete(this.sticky.keys().next().value)
    }
  }

  stickyFor(options) {
    if (!this.config.sessionStickiness) return undefined
    const hit = this.sticky.get(this.sessionKey(options))
    if (!hit) return undefined
    // A sticky candidate that meanwhile went exhausted/cooldown is filtered
    // out by candidates() anyway; no special handling needed here.
    return hit
  }

  sessionKey(options) {
    const id = options?.sessionId
    return id === undefined || id === null ? 'default' : String(id)
  }

  #assertRoute(provider) {
    if (provider !== this.config.providerRoute) {
      const error = new Error(`freemodels: adapter owns only the "${this.config.providerRoute}" route (got "${provider}")`)
      error.code = 'UNKNOWN_MODEL'
      throw error
    }
  }

  #asError(failure) {
    const error = new Error(`[${failure.code ?? 'UNKNOWN'}] ${failure.message ?? 'upstream failure'}`)
    error.code = failure.code ?? 'UNKNOWN'
    if (failure.status !== undefined) error.status = failure.status
    return error
  }
}

// Exposed for tests.
export { isFailoverFailure, failureOf, CONTENT_CHUNK_TYPES }

// Re-exported so tests can build keys without importing cooldown.js twice.
export { pairKey }
