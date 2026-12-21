/**
 * CooldownTracker — a pure state machine for per-model and per-pool cooldowns.
 *
 * No network, no timers: `now` is injected so the whole ladder is unit-testable
 * with a fake clock. Keys are opaque strings; the caller supplies the pair key
 * (`provider::model`) and, for shared pools, the pool key (`pool::<poolId>`).
 *
 * Why graded backoff for 429:
 *   A single rate-limit burst is usually transient (90s), but repeated 429s on
 *   the same pair mean the free window is truly saturated. Doubling the pause
 *   (90s → 2m → 10m → 1h → 1d) stops hammering the provider while still
 *   recovering quickly from a one-off burst. `Retry-After` / `retryDelay` is
 *   the provider's own statement and always wins over our heuristic.
 *
 * Why 402/403 are different from 429:
 *   402 (out of credits) and 403 (tier gate) are not transient — waiting 90s
 *   cannot fix them. They get a flat 24h floor. A successful request later
 *   clears the hit counter and the cooldown.
 *
 * Why probe failures never extend cooldown:
 *   Cooldowns describe *serving* failures. A probe is our own curiosity; if it
 *   fails while a cooldown is already active, that cooldown keeps its original
 *   deadline (the probe only pushes `nextProbeAt` out in the prober).
 */

export const LADDER_429_MS = Object.freeze([
  90 * 1000,        // 90s
  2 * 60 * 1000,    // 2min
  10 * 60 * 1000,   // 10min
  60 * 60 * 1000,   // 1h
  24 * 60 * 60 * 1000, // 1day
])

export const MIN_402_MS = 24 * 60 * 60 * 1000
export const DEFAULT_TRANSIENT_MS = 5 * 60 * 1000

export const PAIR_SEPARATOR = '::'
export const POOL_PREFIX = 'pool::'

export function pairKey(provider, model) {
  return `${provider}${PAIR_SEPARATOR}${model}`
}

export function poolKey(poolId) {
  return `${POOL_PREFIX}${poolId}`
}

export function splitPair(pair) {
  const idx = String(pair).indexOf(PAIR_SEPARATOR)
  if (idx === -1) return { provider: String(pair), model: '' }
  return { provider: String(pair).slice(0, idx), model: String(pair).slice(idx + PAIR_SEPARATOR.length) }
}

/**
 * Parse a Retry-After-like value into milliseconds from `now`.
 * Accepts:
 *   - number: milliseconds (already resolved) when finite and > 0
 *   - numeric string: seconds (HTTP Retry-After header form)
 *   - HTTP-date string: absolute date
 *   - object: { retryAfterMs } | { retryDelay } | { retryDelayMs }
 * Returns undefined when the value is absent/unparseable.
 */
export function parseRetryAfterMs(value, now = Date.now()) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const seconds = Number(trimmed)
      return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
    }
    const date = Date.parse(trimmed)
    if (Number.isFinite(date)) {
      const delta = date - now
      return delta > 0 ? delta : undefined
    }
    return undefined
  }
  if (typeof value === 'object') {
    for (const key of ['retryAfterMs', 'retryDelayMs']) {
      const n = value[key]
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) return n
    }
    for (const key of ['retryDelay', 'retryAfter']) {
      if (value[key] !== undefined) {
        const nested = parseRetryAfterMs(value[key], now)
        if (nested !== undefined) return nested
      }
    }
  }
  return undefined
}

/**
 * Extract a provider-stated retry delay from an error-shaped object.
 * Looks at Retry-After headers (case-insensitive) and body-level retryDelay
 * fields that OpenAI-compatible gateways commonly return in 429 bodies.
 */
export function extractRetryAfterMs(error, now = Date.now()) {
  if (!error || typeof error !== 'object') return undefined
  const headers = error.headers ?? error.response?.headers ?? error.cause?.headers
  if (headers) {
    const get = typeof headers.get === 'function'
      ? (name) => headers.get(name)
      : (name) => {
          const hit = Object.keys(headers).find(k => k.toLowerCase() === name)
          return hit === undefined ? undefined : headers[hit]
        }
    const candidates = [
      get('retry-after'),
      get('x-ratelimit-reset-after'),
      get('x-ratelimit-reset'),
    ]
    for (const candidate of candidates) {
      const ms = parseRetryAfterMs(candidate, now)
      if (ms !== undefined) return ms
    }
  }
  for (const source of [error, error.body, error.data, error.details, error.response?.data, error.error]) {
    if (!source || typeof source !== 'object') continue
    for (const key of ['retryAfterMs', 'retryDelayMs', 'retryAfter', 'retryDelay', 'retry_after', 'retry_delay']) {
      const value = source[key]
      if (value === undefined || value === null) continue
      // Body-level retryDelay from gateways is usually seconds (e.g. "1.5s" or 30).
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        // Heuristic: values under 1 day are treated as seconds when they came
        // from a body field named retryDelay/retry_after; ms keys are explicit.
        if (key === 'retryAfterMs' || key === 'retryDelayMs') return value
        return value * 1000
      }
      if (typeof value === 'string') {
        const withUnit = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i.exec(value.trim())
        if (withUnit) {
          const n = Number(withUnit[1])
          const unit = withUnit[2].toLowerCase()
          const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000
          return n * factor
        }
        const ms = parseRetryAfterMs(value, now)
        if (ms !== undefined) return ms
      }
    }
  }
  return undefined
}

export class CooldownTracker {
  /**
   * @param {object} [options]
   * @param {number} [options.ladder] override ladder (ms)
   * @param {number} [options.transientMs] default transient cooldown
   * @param {() => number} [options.now] injectable clock
   */
  constructor(options = {}) {
    this.ladder = Array.isArray(options.ladder) && options.ladder.length > 0
      ? [...options.ladder]
      : [...LADDER_429_MS]
    this.transientMs = typeof options.transientMs === 'number' && options.transientMs > 0
      ? options.transientMs
      : DEFAULT_TRANSIENT_MS
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    /** key -> { until, hits, reason, setAt } */
    this.entries = new Map()
  }

  #entry(key) {
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { until: 0, hits: 0, reason: undefined, setAt: 0 }
      this.entries.set(key, entry)
    }
    return entry
  }

  #set(key, durationMs, reason, { bumpHits = false } = {}) {
    const now = this.now()
    const entry = this.#entry(key)
    if (bumpHits) entry.hits += 1
    // Never shorten an existing, longer cooldown for the same key.
    const until = Math.max(entry.until, now + Math.max(0, durationMs))
    entry.until = until
    entry.reason = reason
    entry.setAt = now
    return until
  }

  /**
   * Record a 429 (rate limit / quota window) on `pair`, and on `poolId` when
   * the pair belongs to a shared pool. `retryAfter` (ms | seconds-string |
   * HTTP-date | {retryAfterMs}) wins over the graded heuristic.
   */
  record429(pair, retryAfter, poolId) {
    const now = this.now()
    const entry = this.#entry(pair)
    const nextHit = entry.hits + 1
    const heuristic = this.ladder[Math.min(nextHit - 1, this.ladder.length - 1)]
    const stated = parseRetryAfterMs(retryAfter, now)
    const duration = stated !== undefined ? stated : heuristic
    entry.hits = nextHit
    const until = this.#set(pair, duration, stated !== undefined ? 'retry_after' : 'rate_limit')
    if (poolId) {
      const poolEntry = this.#entry(poolKey(poolId))
      // Pool hits mirror the pair's hit count so a pool-wide burst escalates too.
      poolEntry.hits = Math.max(poolEntry.hits, nextHit)
      this.#set(poolKey(poolId), duration, stated !== undefined ? 'retry_after' : 'rate_limit')
    }
    return { until, durationMs: duration, hits: entry.hits }
  }

  /** 402 out-of-credits / 403 tier gate: flat floor of at least 24h. */
  record402Or403(pair, retryAfter, poolId) {
    const now = this.now()
    const stated = parseRetryAfterMs(retryAfter, now)
    const duration = Math.max(MIN_402_MS, stated ?? 0)
    const until = this.#set(pair, duration, 'payment_or_tier')
    if (poolId) this.#set(poolKey(poolId), duration, 'payment_or_tier')
    return { until, durationMs: duration }
  }

  /** 5xx / timeout / transport error: short cooldown, never quota exhaustion. */
  recordTransient(pair, retryAfter, poolId, durationMs) {
    const now = this.now()
    const stated = parseRetryAfterMs(retryAfter, now)
    const duration = stated !== undefined
      ? stated
      : (typeof durationMs === 'number' && durationMs > 0 ? durationMs : this.transientMs)
    const until = this.#set(pair, duration, 'transient')
    if (poolId) this.#set(poolKey(poolId), duration, 'transient')
    return { until, durationMs: duration }
  }

  /** Is `pair` (or the given pool) still cooling down? */
  isCoolingDown(pair, poolId) {
    const now = this.now()
    if (poolId) {
      const poolEntry = this.entries.get(poolKey(poolId))
      if (poolEntry && poolEntry.until > now) return true
    }
    const entry = this.entries.get(pair)
    return Boolean(entry && entry.until > now)
  }

  /** Remaining cooldown for a key (0 when not cooling). */
  remaining(pair, poolId) {
    const now = this.now()
    let ms = 0
    const entry = this.entries.get(pair)
    if (entry && entry.until > now) ms = entry.until - now
    if (poolId) {
      const poolEntry = this.entries.get(poolKey(poolId))
      if (poolEntry && poolEntry.until > now) ms = Math.max(ms, poolEntry.until - now)
    }
    return ms
  }

  /** Full entry snapshot for a key (for diagnostics / tests). */
  get(key) {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    return { ...entry }
  }

  /**
   * Clear a pair (and optionally its pool) after a confirmed successful serve.
   * A success resets the 429 hit counter to zero.
   */
  clear(pair, poolId) {
    this.entries.delete(pair)
    if (poolId) this.entries.delete(poolKey(poolId))
  }

  /**
   * Expire entries whose deadline has passed. Returns the keys that expired
   * this tick so callers can downgrade their status to `unknown` — expiry is
   * NOT evidence of availability.
   */
  tick() {
    const now = this.now()
    const expired = []
    for (const [key, entry] of this.entries) {
      if (entry.until > 0 && entry.until <= now) {
        expired.push(key)
        // Keep the hit count for 429 keys so repeated bursts keep escalating,
        // but drop the active deadline.
        entry.until = 0
        entry.reason = undefined
      }
    }
    return expired
  }

  /** Reset every hit counter (tests / manual operator reset). */
  reset() {
    this.entries.clear()
  }
}

export default CooldownTracker
