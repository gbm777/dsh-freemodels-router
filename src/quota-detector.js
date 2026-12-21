/**
 * QuotaDetector — active quota/balance queries against provider endpoints.
 *
 * Scope: ONLY balance / quota endpoints. This module never calls a model
 * inference endpoint, so an active quota check can never consume the very
 * free quota it is measuring.
 *
 * Every HTTP request carries `AbortSignal.timeout(config.timeoutMs)`.
 * Parsing/transport failures never throw: they produce
 * `{ kind: 'unknown', exhausted: false, reason }`, which means "we do not
 * know", not "the quota is fine". `unknown` never marks a model available and
 * never erases an active error-observation marker (see QuotaManager).
 */

import { DEFAULT_BASE_URLS, resolveApiKey } from './config.js'
import { SOURCE_INFERRED, SOURCE_QUOTA_API } from './quota-manager.js'
import { OPENROUTER_FREE_POOL } from './pool.js'

/** Convert a possibly-string numeric field to a finite number, or undefined. */
function num(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/**
 * Built-in response parsers. Each receives `(data, ctx)` and returns one
 * partial snapshot or an array of partial snapshots. They must be defensive:
 * missing fields produce `kind: 'unknown'` with a reason, never an exception.
 */
export const BUILTIN_PARSERS = Object.freeze({
  /**
   * DeepSeek: GET /user/balance
   * { is_available: true, balance_infos: [{ currency, total_balance,
   *   granted_balance, topped_up_balance }] }
   * Exhausted when is_available === false OR the balance is <= 0.
   * We deliberately do not try to split granted vs topped-up: provider-level
   * zero balance is the exhaustion signal (v3 §4.2).
   */
  deepseek_balance(data, ctx = {}) {
    if (!data || typeof data !== 'object') {
      return { kind: 'unknown', exhausted: false, reason: 'parse_error:not_an_object' }
    }
    const infos = Array.isArray(data.balance_infos) ? data.balance_infos : []
    const info = infos.find(i => i && typeof i === 'object') ?? {}
    const remaining = num(info.total_balance)
    const granted = num(info.granted_balance)
    const toppedUp = num(info.topped_up_balance)
    const currency = typeof info.currency === 'string' ? info.currency : undefined
    const availableFlag = data.is_available
    let exhausted
    if (availableFlag === false) exhausted = true
    else if (remaining !== undefined) exhausted = remaining <= 0
    else exhausted = false
    const known = remaining !== undefined || typeof availableFlag === 'boolean'
    return {
      kind: known ? 'balance' : 'unknown',
      remaining,
      currency,
      grantedBalance: granted,
      toppedUpBalance: toppedUp,
      isFree: false,
      exhausted,
      reason: known ? undefined : 'parse_error:no_balance_info',
    }
  },

  /**
   * OpenRouter: GET /api/v1/key
   * { data: { limit_remaining, usage, is_free_tier, free_model_daily_requests:
   *   { used, limit, remaining } } }  (some gateways return the fields flat)
   *
   * Two independent truths are produced:
   *   - free pool (`openrouter::free`): exhausted when the daily free requests
   *     are used up; this excludes only `:free` members.
   *   - paid balance: limit_remaining <= 0 excludes paid models, but a null
   *     limit_remaining means "no cap configured", not exhausted.
   */
  openrouter_key(data, ctx = {}) {
    const root = data && typeof data === 'object' && data.data && typeof data.data === 'object' ? data.data : data
    if (!root || typeof root !== 'object') {
      return { kind: 'unknown', exhausted: false, reason: 'parse_error:not_an_object' }
    }
    const out = []
    const free = root.free_model_daily_requests
    if (free && typeof free === 'object') {
      const remaining = num(free.remaining)
      const limit = num(free.limit)
      const used = num(free.used)
      const computedRemaining = remaining !== undefined
        ? remaining
        : (limit !== undefined && used !== undefined ? limit - used : undefined)
      if (computedRemaining !== undefined || limit !== undefined) {
        out.push({
          kind: 'quota',
          poolId: ctx.poolId || OPENROUTER_FREE_POOL,
          remaining: computedRemaining,
          limit,
          isFree: true,
          exhausted: computedRemaining !== undefined ? computedRemaining <= 0 : false,
          reason: computedRemaining === undefined ? 'parse_error:free_remaining_missing' : undefined,
        })
      }
    }
    const limitRemaining = num(root.limit_remaining)
    const usage = num(root.usage)
    const limit = num(root.limit)
    if (limitRemaining !== undefined) {
      out.push({
        kind: 'balance',
        remaining: limitRemaining,
        limit,
        usage,
        currency: 'USD',
        isFree: false,
        exhausted: limitRemaining <= 0,
      })
    } else if (out.length === 0) {
      out.push({
        kind: 'unknown',
        remaining: undefined,
        isFree: false,
        exhausted: false,
        reason: 'parse_error:no_quota_fields',
      })
    }
    return out
  },

  /**
   * Generic helper for gateways exposing a simple remaining field. Not wired
   * to any provider by default; usable as `parser: generic_remaining`.
   */
  generic_remaining(data, ctx = {}) {
    const root = data && typeof data === 'object' && data.data && typeof data.data === 'object' ? data.data : data
    if (!root || typeof root !== 'object') {
      return { kind: 'unknown', exhausted: false, reason: 'parse_error:not_an_object' }
    }
    const remaining = num(root.remaining) ?? num(root.remaining_tokens) ?? num(root.balance)
    const limit = num(root.limit) ?? num(root.total)
    if (remaining === undefined) {
      return { kind: 'unknown', exhausted: false, reason: 'parse_error:remaining_missing' }
    }
    return {
      kind: root.currency ? 'balance' : 'quota',
      remaining,
      limit,
      currency: typeof root.currency === 'string' ? root.currency : undefined,
      isFree: ctx.isFree ?? false,
      exhausted: remaining <= 0,
    }
  },
})

/**
 * Built-in provider presets: what to call and how to read the answer. A config
 * entry overrides any field; omitting a provider from config falls back to
 * these when the provider is one of the built-ins, else `mode: 'none'`.
 */
export const BUILTIN_PROVIDERS = Object.freeze({
  deepseek: Object.freeze({
    mode: 'balance',
    url: 'https://api.deepseek.com/user/balance',
    parser: 'deepseek_balance',
    baseURL: DEFAULT_BASE_URLS.deepseek,
  }),
  openrouter: Object.freeze({
    mode: 'quota',
    url: 'https://openrouter.ai/api/v1/key',
    parser: 'openrouter_key',
    baseURL: DEFAULT_BASE_URLS.openrouter,
  }),
})

export class QuotaDetector {
  /**
   * @param {object} options
   * @param {object} options.config normalized plugin config
   * @param {import('./quota-manager.js').QuotaManager} [options.quotaManager]
   * @param {typeof fetch} [options.fetch]
   * @param {object} [options.credentials] DSH credentials service (optional)
   * @param {() => number} [options.now]
   * @param {object} [options.logger]
   */
  constructor(options = {}) {
    this.config = options.config ?? {}
    this.quotaManager = options.quotaManager
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.credentials = options.credentials
    this.env = options.env ?? process.env
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.logger = options.logger
    this.parsers = new Map(Object.entries(BUILTIN_PARSERS))
    /** provider -> { snapshot, at } */
    this.cache = new Map()
  }

  get detectionConfig() {
    return this.config.quotaDetection ?? {}
  }

  /** Register a custom named parser (extension point). */
  registerParser(name, parser) {
    if (typeof parser !== 'function') throw new TypeError('parser must be a function')
    this.parsers.set(name, parser)
  }

  /** Effective provider entry: built-in preset overlaid with user config. */
  providerEntry(provider) {
    const configured = this.detectionConfig.providers?.[provider] ?? {}
    const preset = BUILTIN_PROVIDERS[provider] ?? {}
    if (configured.mode === 'none') return { ...preset, ...configured, mode: 'none' }
    const entry = { ...preset, ...configured }
    if (entry.mode === undefined) entry.mode = 'none'
    if (entry.parser === undefined) entry.parser = preset.parser
    if (entry.url === undefined) entry.url = preset.url
    return entry
  }

  /** Resolve the parser function for a provider entry. */
  resolveParser(provider, entry = this.providerEntry(provider)) {
    const spec = entry?.parser
    if (typeof spec === 'function') return spec
    if (typeof spec === 'string' && this.parsers.has(spec)) return this.parsers.get(spec)
    return undefined
  }

  /** Providers that should be actively queried (mode balance|quota). */
  listActiveProviders() {
    const names = new Set(Object.keys(this.detectionConfig.providers ?? {}))
    for (const name of Object.keys(BUILTIN_PROVIDERS)) {
      if (this.detectionConfig.providers?.[name] === undefined) names.add(name)
    }
    return [...names].filter(name => {
      const entry = this.providerEntry(name)
      return entry.mode === 'balance' || entry.mode === 'quota'
    })
  }

  invalidate(provider) {
    if (provider === undefined) {
      this.cache.clear()
      return
    }
    this.cache.delete(provider)
  }

  /** Is the cached snapshot missing or older than refreshMinutes? */
  isStale(provider, refreshMinutes = this.detectionConfig.refreshMinutes ?? 30) {
    const hit = this.cache.get(provider)
    if (!hit) return true
    return this.now() - hit.at >= refreshMinutes * 60_000
  }

  #baseSnapshot(provider, entry, extra = {}) {
    return {
      provider,
      kind: 'unknown',
      isFree: false,
      exhausted: false,
      checkedAt: this.now(),
      source: SOURCE_QUOTA_API,
      ...extra,
    }
  }

  /**
   * Execute one active query for `provider`. Never throws.
   * @param {string} provider
   * @param {object} [override] per-call provider entry override (mode/url/...)
   * @returns {Promise<object>} primary QuotaSnapshot (also written to quotaManager)
   */
  async detect(provider, override) {
    const configured = this.providerEntry(provider)
    const entry = { ...configured, ...(override ?? {}) }
    const mode = entry.mode ?? 'none'

    if (mode === 'none') {
      // No API: graceful degradation to passive observation only. We do not
      // guess, and we do not issue any HTTP request.
      const snapshot = this.#baseSnapshot(provider, entry, {
        kind: 'unknown',
        exhausted: false,
        source: SOURCE_INFERRED,
        reason: 'quota_mode_none',
      })
      this.cache.set(provider, { snapshot, at: this.now() })
      return snapshot
    }

    const fail = (reason, extra = {}) => {
      const snapshot = this.#baseSnapshot(provider, entry, {
        kind: 'unknown',
        exhausted: false,
        reason,
        ...extra,
      })
      // Only an actual API answer may overwrite prior evidence; an unknown
      // transport failure leaves the manager untouched.
      this.cache.set(provider, { snapshot, at: this.now() })
      return snapshot
    }

    if (typeof this.fetchImpl !== 'function') return fail('fetch_unavailable')
    if (typeof entry.url !== 'string' || entry.url === '') return fail('url_missing')

    const parser = this.resolveParser(provider, entry)
    if (!parser) return fail(`unknown_parser:${String(entry.parser)}`)

    const key = await resolveApiKey(provider, entry, {
      credentials: this.credentials,
      env: this.env,
    })
    if (!key.ok && !entry.allowAnonymous) {
      return fail(key.reason || 'credential_missing')
    }

    const timeoutMs = entry.timeoutMs ?? this.detectionConfig.timeoutMs ?? 10_000
    const headers = {
      Accept: 'application/json',
      ...(entry.headers && typeof entry.headers === 'object' ? entry.headers : {}),
    }
    if (key.ok) headers.Authorization = `Bearer ${key.value}`

    let response
    try {
      response = await this.fetchImpl(entry.url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const name = error?.name
      if (name === 'TimeoutError' || name === 'AbortError') return fail('timeout')
      return fail(`network_error:${error?.code || error?.message || 'unknown'}`)
    }

    if (!response || typeof response.status !== 'number') return fail('invalid_response')
    if (response.status < 200 || response.status >= 300) {
      return fail(`http_${response.status}`, { httpStatus: response.status })
    }

    let data
    try {
      data = await response.json()
    } catch {
      return fail('parse_error:invalid_json')
    }

    let parsed
    try {
      parsed = parser(data, { provider, entry, now: this.now(), isFree: entry.isFree })
    } catch (error) {
      return fail(`parse_error:${error?.message || 'parser_threw'}`)
    }
    const list = (Array.isArray(parsed) ? parsed : [parsed]).filter(p => p && typeof p === 'object')
    if (list.length === 0) return fail('parse_error:empty_result')

    const snapshots = list.map(partial => {
      const snapshot = this.#baseSnapshot(provider, entry, {
        ...partial,
        isFree: partial.isFree ?? entry.isFree ?? false,
        exhausted: partial.exhausted === true,
        source: SOURCE_QUOTA_API,
      })
      if (snapshot.model === undefined && snapshot.poolId === undefined && partial.model) snapshot.model = partial.model
      return snapshot
    })

    if (this.quotaManager) {
      for (const snapshot of snapshots) this.quotaManager.applySnapshot(snapshot)
    }
    const primary = snapshots.find(s => s.poolId !== undefined) ?? snapshots[0]
    this.cache.set(provider, { snapshot: primary, at: this.now() })
    if (primary.kind === 'unknown' && primary.reason) {
      this.logger?.debug?.(`quota-detector: ${provider} parse issue: ${primary.reason}`)
    }
    return primary
  }

  /**
   * Refresh a provider only when its cached snapshot is stale (or `force`).
   * Returns the cached/primary snapshot; never throws.
   */
  async refresh(provider, { force = false, override } = {}) {
    if (!force && !this.isStale(provider)) {
      const hit = this.cache.get(provider)
      if (hit) return hit.snapshot
    }
    return this.detect(provider, override)
  }

  /** Refresh every active provider sequentially (tiny N, low request volume). */
  async refreshAll({ force = false } = {}) {
    const results = []
    for (const provider of this.listActiveProviders()) {
      try {
        results.push(await this.refresh(provider, { force }))
      } catch (error) {
        results.push({ provider, kind: 'unknown', exhausted: false, reason: `unexpected:${error?.message || error}` })
      }
    }
    return results
  }
}

export default QuotaDetector
