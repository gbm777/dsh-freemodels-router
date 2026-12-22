/**
 * QuotaManager — the in-memory ledger of "how much is left" evidence.
 *
 * It stores two kinds of records:
 *   1. Provider / pool quota snapshots from the active detector (`quota_api`).
 *   2. Exhaustion markers written by passive observation or a 429 probe
 *      (`error_observed`).
 *
 * A snapshot is "exhausted" only while it is fresh:
 *   - `quota_api` snapshots stay authoritative until the next refresh replaces
 *     them (TTL is enforced by the background loop, not by silently flipping
 *     to available after expiry — stale positive data is refreshed, never
 *     assumed).
 *   - `error_observed` markers carry an explicit `until` (cooldown deadline).
 *     After that they stop counting as exhausted, but they are NOT treated as
 *     available: availability is a separate table and only fresh evidence
 *     (serving / successful probe) can mark a model available.
 *
 * Pool-scoped evidence takes precedence over per-model evidence so one 429 on
 * OpenRouter's shared free pool excludes every `:free` member, while paid
 * models (no pool) are untouched.
 */

export const SOURCE_QUOTA_API = 'quota_api'
export const SOURCE_ERROR_OBSERVED = 'error_observed'
export const SOURCE_INFERRED = 'inferred'

function clone(snapshot) {
  return snapshot === undefined ? undefined : { ...snapshot }
}

export class QuotaManager {
  /**
   * @param {object} [options]
   * @param {number} [options.defaultMarkerMs] fallback lifetime for error markers
   * @param {() => number} [options.now] injectable clock
   */
  constructor(options = {}) {
    this.defaultMarkerMs = typeof options.defaultMarkerMs === 'number' && options.defaultMarkerMs > 0
      ? options.defaultMarkerMs
      : 30 * 60 * 1000
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    /** `${provider}::${model}` | `pool::${poolId}` | provider -> QuotaSnapshot (+ until) */
    this.snapshots = new Map()
  }

  static poolKey(poolId) {
    return `pool::${poolId}`
  }

  static pairKey(provider, model) {
    return `${provider}::${model}`
  }

  static providerKey(provider) {
    return `provider::${provider}`
  }

  /** Write a snapshot produced by the detector or by observation. */
  applySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.provider !== 'string') {
      return undefined
    }
    const now = this.now()
    const copy = {
      ...snapshot,
      checkedAt: typeof snapshot.checkedAt === 'number' ? snapshot.checkedAt : now,
    }
    if (typeof copy.exhausted !== 'boolean') copy.exhausted = false
    if (copy.source === undefined) copy.source = SOURCE_INFERRED
    if (copy.kind === undefined) copy.kind = 'unknown'
    if (typeof copy.isFree !== 'boolean') copy.isFree = false

    const keys = []
    if (copy.poolId) keys.push(QuotaManager.poolKey(copy.poolId))
    if (copy.model) keys.push(QuotaManager.pairKey(copy.provider, copy.model))
    if (keys.length === 0) keys.push(QuotaManager.providerKey(copy.provider))

    for (const key of keys) {
      const previous = this.snapshots.get(key)
      // An active error marker is real evidence; an indeterminate active
      // check ("unknown, maybe network error") must not erase it.
      if (previous && previous.source === SOURCE_ERROR_OBSERVED
          && (previous.until ?? 0) > now
          && copy.kind === 'unknown' && copy.exhausted !== true) {
        continue
      }
      // An error marker written by serving must not be overwritten by an older
      // in-flight API response that was requested before the error happened.
      if (previous && previous.source === SOURCE_ERROR_OBSERVED
          && (previous.until ?? 0) > now
          && copy.source === SOURCE_QUOTA_API
          && copy.checkedAt < previous.checkedAt) {
        continue
      }
      this.snapshots.set(key, copy)
    }
    return copy
  }

  /**
   * Record observed exhaustion (429 / QUOTA / 402 / 403).
   * @param {string} provider
   * @param {string} model
   * @param {string} reason
   * @param {object} [options]
   * @param {string|null} [options.poolId] when set, only the pool is marked
   * @param {number} [options.ttlMs] marker lifetime (default cooldownMinutes)
   * @param {boolean} [options.isFree]
   */
  markExhausted(provider, model, reason, options = {}) {
    const now = this.now()
    const ttl = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? options.ttlMs : this.defaultMarkerMs
    const poolId = options.poolId ?? null
    const snapshot = {
      provider,
      model: poolId ? undefined : model,
      poolId: poolId ?? undefined,
      kind: 'unknown',
      remaining: 0,
      isFree: options.isFree ?? Boolean(poolId),
      exhausted: true,
      checkedAt: now,
      source: SOURCE_ERROR_OBSERVED,
      reason: reason ?? 'rate_limited',
      until: now + ttl,
    }
    const key = poolId ? QuotaManager.poolKey(poolId) : QuotaManager.pairKey(provider, model)
    // Preserve an existing longer marker for the same key.
    const previous = this.snapshots.get(key)
    if (previous && previous.source === SOURCE_ERROR_OBSERVED && (previous.until ?? 0) > snapshot.until) {
      snapshot.until = previous.until
    }
    this.snapshots.set(key, snapshot)
    return snapshot
  }

  /** True when the snapshot is currently exhausted (error markers expire). */
  #isActiveExhausted(snapshot) {
    if (!snapshot || !snapshot.exhausted) return false
    if (snapshot.source === SOURCE_ERROR_OBSERVED) {
      return (snapshot.until ?? 0) > this.now()
    }
    return true
  }

  /**
   * Is this model (or its pool) exhausted?
   * Order: pool-scoped snapshot first, then provider/model, then provider.
   */
  isExhausted(provider, model, poolId) {
    if (poolId) {
      const pool = this.snapshots.get(QuotaManager.poolKey(poolId))
      if (this.#isActiveExhausted(pool)) return true
    }
    if (model) {
      const pair = this.snapshots.get(QuotaManager.pairKey(provider, model))
      if (this.#isActiveExhausted(pair)) return true
    }
    const providerSnap = this.snapshots.get(QuotaManager.providerKey(provider))
    return this.#isActiveExhausted(providerSnap)
  }

  /** Most recent snapshot for a provider / pool (pool wins when given). */
  getSnapshot(provider, poolId) {
    if (poolId) {
      const pool = this.snapshots.get(QuotaManager.poolKey(poolId))
      if (pool) return clone(pool)
    }
    return clone(this.snapshots.get(QuotaManager.providerKey(provider)))
  }

  /** Snapshot for a specific model pair, if any. */
  getModelSnapshot(provider, model) {
    return clone(this.snapshots.get(QuotaManager.pairKey(provider, model)))
  }

  /** All snapshots (copies) for diagnostics / UI. */
  listSnapshots() {
    return [...this.snapshots.values()].map(clone)
  }

  /** When was this provider (or pool) last actively checked? 0 when never. */
  lastCheckedAt(provider, poolId) {
    const snapshot = this.getSnapshot(provider, poolId)
    return snapshot ? snapshot.checkedAt : 0
  }

  /**
   * Real serving is the strongest evidence: drop exhaustion markers that a
   * successful request contradicts. Model-scoped and (when the model belongs
   * to one) pool-scoped records are affected; a provider-level snapshot and
   * unrelated models are untouched.
   */
  clearExhausted(provider, model, poolId) {
    const now = this.now()
    const keys = []
    if (poolId) keys.push(QuotaManager.poolKey(poolId))
    if (model) keys.push(QuotaManager.pairKey(provider, model))
    for (const key of keys) {
      const snapshot = this.snapshots.get(key)
      if (!snapshot) continue
      if (snapshot.source === SOURCE_ERROR_OBSERVED) {
        this.snapshots.delete(key)
      } else if (snapshot.exhausted) {
        // A successful serve contradicts "exhausted"; keep the snapshot as
        // inferred evidence that the window has room again, without claiming
        // any specific remaining amount.
        this.snapshots.set(key, {
          ...snapshot,
          exhausted: false,
          source: SOURCE_INFERRED,
          reason: 'serving_observed',
          checkedAt: now,
        })
      }
    }
  }

  /**
   * Manual reactivation: drop the provider-level snapshot that blocks every
   * model of a provider. Model/pool scoped snapshots are untouched.
   */
  clearProvider(provider) {
    this.snapshots.delete(QuotaManager.providerKey(provider))
  }

  /** Clear expired error markers (called from the background loop). */
  tick() {
    const now = this.now()
    const cleared = []
    for (const [key, snapshot] of this.snapshots) {
      if (snapshot.source === SOURCE_ERROR_OBSERVED && snapshot.exhausted && (snapshot.until ?? 0) <= now) {
        // Expiry only removes the exhaustion claim; it never asserts "available".
        this.snapshots.delete(key)
        cleared.push(key)
      }
    }
    return cleared
  }

  /** Drop every snapshot (manual reset / tests). */
  reset() {
    this.snapshots.clear()
  }
}

export default QuotaManager
