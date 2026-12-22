/**
 * Configuration defaults + validation for dsh-freemodels-router (v4).
 *
 * Design rule (inherited from v3): config is the single source of truth. Every
 * tunable that can burn quota (probe mode, interval, concurrency, per-cycle
 * budget, refresh period, chain length) is explicit here, validated once at
 * plugin load, and never guessed at call time.
 *
 * v4 differences vs v3: the plugin registers the virtual `freemodels` provider
 * instead of hooking the request path, so the manual-lock keys are gone
 * (picking any concrete provider IS the manual mode) and session stickiness
 * replaces them. Availability probing defaults to `off`: the adapter's own
 * failover attempts are the cheapest availability evidence, and providerInfo
 * rows carry no baseURL for a generic prober to hit anyway.
 */

export class ConfigError extends Error {
  constructor(message) {
    super(`dsh-freemodels-router config: ${message}`)
    this.name = 'ConfigError'
  }
}

export const SORT_FIELDS = Object.freeze([
  // Composite default: parameter count first, context-window length second,
  // both descending across one global cross-provider free-model pool.
  'paramsAndContext',
  'contextWindow',
  'parameterCount',
  'maxOutputTokens',
  'multiplier',
])

export const PROBE_MODES = Object.freeze(['catalog_only', 'minimal_chat', 'off'])
export const QUOTA_MODES = Object.freeze(['balance', 'quota', 'none'])

/** Canonical active-quota endpoints for the built-in provider presets. */
export const DEFAULT_QUOTA_URLS = Object.freeze({
  deepseek: 'https://api.deepseek.com/user/balance',
  openrouter: 'https://openrouter.ai/api/v1/key',
})

/** Default chat/catalog base URLs for the two built-in providers. */
export const DEFAULT_BASE_URLS = Object.freeze({
  deepseek: 'https://api.deepseek.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
})

export const DEFAULT_CONFIG = Object.freeze({
  // --- virtual provider ----------------------------------------------------
  providerRoute: 'freemodels',
  autoModelId: 'auto',
  autoModelName: 'Freemodels Auto',
  providerName: 'Freemodels',
  // Static metadata for freemodels/auto. Deliberately NOT derived from the
  // current chain head: per-call metadata jitter would make the context meter
  // and admission checks flap while the chain reorders.
  autoContextWindow: 262144,
  autoMaxOutputTokens: undefined,

  // --- internal routing ----------------------------------------------------
  // Free models first, then a global descending sort across ALL providers by
  // parameter count, with context-window length as the second key (catalogs
  // that publish no size still compete on context instead of falling back to
  // per-provider catalog order).
  sortField: 'paramsAndContext',
  freeFirst: true,
  maxChainLength: 10,
  excludeProviders: [],
  cooldownMinutes: 30,
  // Prefer the last model that actually served this session before walking
  // the sorted chain again (turn-to-turn stability, fewer cold probes).
  sessionStickiness: true,
  // Background fill-in of catalog metrics (contextWindow ...) via
  // llm.resolveModelInfo so sortField has real numbers to sort on.
  enrichMetrics: true,
  // Manual per-model annotations: [{ provider, model, isFree?, priority? }].
  // Live-editable through the settings service; priority ascending pins a
  // model ahead of the automatic free/metric order.
  modelAnnotations: [],

  // --- custom shared pools -------------------------------------------------
  // [{ poolId: 'my-gateway::free', provider: 'my-gateway', pattern: ':free$' }]
  pools: [],

  // --- quota detection -----------------------------------------------------
  quotaDetection: {
    enabled: true,
    refreshMinutes: 30,
    timeoutMs: 10_000,
    providers: {},
  },

  // --- availability probing ------------------------------------------------
  // `off` by default: failover attempts themselves are the availability
  // evidence. `minimal_chat` spends tokens; enable deliberately.
  availabilityProbe: {
    mode: 'off',
    intervalMinutes: 15,
    timeoutMs: 10_000,
    concurrency: 3,
    maxPerCycle: 5,
    catalogPath: '/v1/models',
    providers: {},
  },

  // --- model pool refresh --------------------------------------------------
  poolRefreshDebounceMs: 300,
  modelListTimeoutMs: 10_000,
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function boolValue(value, fallback, path) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(`${path} must be a boolean`)
  return value
}

function numberValue(value, fallback, path, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false, exclusiveMin = false } = {}) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigError(`${path} must be a finite number`)
  }
  if (integer && !Number.isInteger(value)) throw new ConfigError(`${path} must be an integer`)
  if (exclusiveMin ? value <= min : value < min) {
    throw new ConfigError(`${path} must be ${exclusiveMin ? '>' : '>='} ${min}`)
  }
  if (value > max) throw new ConfigError(`${path} must be <= ${max}`)
  return value
}

function enumValue(value, allowed, fallback, path) {
  if (value === undefined) return fallback
  if (!allowed.includes(value)) {
    throw new ConfigError(`${path} must be one of ${allowed.join(' | ')} (got ${JSON.stringify(value)})`)
  }
  return value
}

function stringValue(value, fallback, path) {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new ConfigError(`${path} must be a string`)
  return value
}

function nonEmptyStringValue(value, fallback, path) {
  const out = stringValue(value, fallback, path)
  if (out.length === 0) throw new ConfigError(`${path} must be non-empty`)
  return out
}

function stringArray(value, path) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) {
    throw new ConfigError(`${path} must be an array of strings`)
  }
  return [...value]
}

/** Validate and copy the manual model-annotation list. */
export function normalizeModelAnnotations(raw, path = 'modelAnnotations') {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new ConfigError(`${path} must be an array`)
  const out = []
  const indexByKey = new Map()
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]
    if (!isPlainObject(entry)) throw new ConfigError(`${path}[${i}] must be an object`)
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
    if (!provider) throw new ConfigError(`${path}[${i}].provider must be a non-empty string`)
    const model = typeof entry.model === 'string' ? entry.model.trim() : ''
    if (!model) throw new ConfigError(`${path}[${i}].model must be a non-empty string`)
    const annotation = { provider, model }
    if (entry.isFree !== undefined) {
      annotation.isFree = boolValue(entry.isFree, undefined, `${path}[${i}].isFree`)
    }
    if (entry.priority !== undefined) {
      annotation.priority = numberValue(entry.priority, undefined, `${path}[${i}].priority`, { min: 1, integer: true })
    }
    if (annotation.isFree === undefined && annotation.priority === undefined) {
      throw new ConfigError(`${path}[${i}] must set isFree or priority`)
    }
    const key = `${provider}\u0000${model}`
    if (indexByKey.has(key)) {
      out[indexByKey.get(key)] = annotation
    } else {
      indexByKey.set(key, out.length)
      out.push(annotation)
    }
  }
  return out
}

function normalizePools(raw) {
  const out = []
  if (raw === undefined) return out
  const entries = []
  if (Array.isArray(raw)) {
    for (const item of raw) entries.push([undefined, item])
  } else if (isPlainObject(raw)) {
    for (const [poolId, item] of Object.entries(raw)) entries.push([poolId, item])
  } else {
    throw new ConfigError('pools must be an array or an object map')
  }
  for (const [mapKey, item] of entries) {
    if (!isPlainObject(item)) throw new ConfigError('each pools entry must be an object')
    const poolId = stringValue(item.poolId ?? mapKey, undefined, 'pools[].poolId')
    if (!poolId) throw new ConfigError('pools[].poolId is required')
    if (item.pattern !== undefined) {
      if (typeof item.pattern !== 'string') throw new ConfigError('pools[].pattern must be a string')
      try {
        // Compile early so a bad pattern fails at load, not on first request.
        new RegExp(item.pattern)
      } catch (error) {
        throw new ConfigError(`pools[].pattern is not a valid regular expression: ${error.message}`)
      }
    }
    out.push({
      poolId,
      provider: item.provider === undefined ? undefined : stringValue(item.provider, undefined, 'pools[].provider'),
      pattern: item.pattern,
      models: item.models === undefined ? undefined : stringArray(item.models, 'pools[].models'),
    })
  }
  return out
}

/** Shared HTTP provider fields for both quota endpoints and probe endpoints. */
function normalizeProviderHttp(name, raw, path, { requireUrl = false } = {}) {
  if (!isPlainObject(raw)) throw new ConfigError(`${path}.${name} must be an object`)
  const entry = { ...raw }
  entry.mode = enumValue(raw.mode, QUOTA_MODES, raw.url ? undefined : 'none', `${path}.${name}.mode`)
  if (entry.mode === undefined) {
    // A listed provider without a mode is treated as "no API, passive only".
    entry.mode = 'none'
  }
  if (raw.parser !== undefined && typeof raw.parser !== 'string' && typeof raw.parser !== 'function') {
    throw new ConfigError(`${path}.${name}.parser must be a built-in name, a registered parser name, or a function`)
  }
  if (raw.url !== undefined) {
    if (typeof raw.url !== 'string' || !/^https?:\/\//i.test(raw.url)) {
      throw new ConfigError(`${path}.${name}.url must be an http(s) URL`)
    }
  }
  if (requireUrl && entry.mode !== 'none' && entry.url === undefined) {
    throw new ConfigError(`${path}.${name}.url is required when mode is "${entry.mode}"`)
  }
  if (raw.baseURL !== undefined) {
    if (typeof raw.baseURL !== 'string' || !/^https?:\/\//i.test(raw.baseURL)) {
      throw new ConfigError(`${path}.${name}.baseURL must be an http(s) URL`)
    }
  }
  if (raw.headers !== undefined && !isPlainObject(raw.headers)) {
    throw new ConfigError(`${path}.${name}.headers must be an object`)
  }
  if (raw.timeoutMs !== undefined) {
    entry.timeoutMs = numberValue(raw.timeoutMs, undefined, `${path}.${name}.timeoutMs`, { min: 1000 })
  }
  for (const key of ['apiKey', 'credentialRef', 'apiKeyEnv', 'poolId', 'catalogPath']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string') {
      throw new ConfigError(`${path}.${name}.${key} must be a string`)
    }
  }
  entry.isFree = boolValue(raw.isFree, undefined, `${path}.${name}.isFree`)
  entry.allowAnonymous = boolValue(raw.allowAnonymous, false, `${path}.${name}.allowAnonymous`)
  return entry
}

function normalizeProviderMap(raw, path, options = {}) {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) throw new ConfigError(`${path} must be an object map keyed by provider name`)
  const out = {}
  for (const [name, entry] of Object.entries(raw)) {
    // Known providers have a canonical quota endpoint; an entry such as
    // `deepseek: { mode: balance }` can therefore omit `url`.
    const withDefaults = options.fillDefaultUrl && entry && typeof entry === 'object'
      && entry.url === undefined && DEFAULT_QUOTA_URLS[name]
      ? { ...entry, url: DEFAULT_QUOTA_URLS[name] }
      : entry
    out[name] = normalizeProviderHttp(name, withDefaults, path, options)
  }
  return out
}

/**
 * Validate and normalize raw plugin config (from the bundle patch row).
 * Unknown keys are preserved on provider entries for forward compatibility.
 */
export function normalizeConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('config must be an object')
  }

  const sortField = enumValue(raw.sortField, SORT_FIELDS, DEFAULT_CONFIG.sortField, 'sortField')

  const qdRaw = raw.quotaDetection === undefined ? {} : raw.quotaDetection
  if (!isPlainObject(qdRaw)) throw new ConfigError('quotaDetection must be an object')
  const quotaDetection = {
    enabled: boolValue(qdRaw.enabled, DEFAULT_CONFIG.quotaDetection.enabled, 'quotaDetection.enabled'),
    refreshMinutes: numberValue(qdRaw.refreshMinutes, DEFAULT_CONFIG.quotaDetection.refreshMinutes, 'quotaDetection.refreshMinutes', { min: 0, exclusiveMin: true }),
    timeoutMs: numberValue(qdRaw.timeoutMs, DEFAULT_CONFIG.quotaDetection.timeoutMs, 'quotaDetection.timeoutMs', { min: 1000 }),
    providers: normalizeProviderMap(qdRaw.providers, 'quotaDetection.providers', { requireUrl: true, fillDefaultUrl: true }),
  }

  const apRaw = raw.availabilityProbe === undefined ? {} : raw.availabilityProbe
  if (!isPlainObject(apRaw)) throw new ConfigError('availabilityProbe must be an object')
  const availabilityProbe = {
    mode: enumValue(apRaw.mode, PROBE_MODES, DEFAULT_CONFIG.availabilityProbe.mode, 'availabilityProbe.mode'),
    intervalMinutes: numberValue(apRaw.intervalMinutes, DEFAULT_CONFIG.availabilityProbe.intervalMinutes, 'availabilityProbe.intervalMinutes', { min: 0, exclusiveMin: true }),
    timeoutMs: numberValue(apRaw.timeoutMs, DEFAULT_CONFIG.availabilityProbe.timeoutMs, 'availabilityProbe.timeoutMs', { min: 1000 }),
    concurrency: numberValue(apRaw.concurrency, DEFAULT_CONFIG.availabilityProbe.concurrency, 'availabilityProbe.concurrency', { min: 1, integer: true }),
    maxPerCycle: numberValue(apRaw.maxPerCycle, DEFAULT_CONFIG.availabilityProbe.maxPerCycle, 'availabilityProbe.maxPerCycle', { min: 1, integer: true }),
    catalogPath: stringValue(apRaw.catalogPath, DEFAULT_CONFIG.availabilityProbe.catalogPath, 'availabilityProbe.catalogPath'),
    providers: normalizeProviderMap(apRaw.providers, 'availabilityProbe.providers', { requireUrl: false }),
  }
  if (availabilityProbe.catalogPath !== '' && !availabilityProbe.catalogPath.startsWith('/')) {
    throw new ConfigError('availabilityProbe.catalogPath must start with "/"')
  }

  const autoContextWindow = numberValue(raw.autoContextWindow, DEFAULT_CONFIG.autoContextWindow, 'autoContextWindow', { min: 1, integer: true })

  // DSH's settings runtime passes schema `.volatile()` fields to plugins as
  // stable references (`{ get(): snapshot }`), not as raw values. Read the
  // current snapshot once for validation, then keep the normalized config's
  // `enrichMetrics` property live so a settings save takes effect without
  // restarting the plugin. Everything else in the config is restart-scoped.
  const enrichMetricsRef = raw.enrichMetrics !== null
    && typeof raw.enrichMetrics === 'object'
    && typeof raw.enrichMetrics.get === 'function'
    ? raw.enrichMetrics
    : null
  const initialEnrichMetrics = boolValue(
    enrichMetricsRef ? enrichMetricsRef.get() : raw.enrichMetrics,
    DEFAULT_CONFIG.enrichMetrics,
    'enrichMetrics',
  )
  const modelAnnotationsRef = raw.modelAnnotations !== null
    && typeof raw.modelAnnotations === 'object'
    && typeof raw.modelAnnotations.get === 'function'
    ? raw.modelAnnotations
    : null
  const initialModelAnnotations = normalizeModelAnnotations(
    modelAnnotationsRef ? modelAnnotationsRef.get() : raw.modelAnnotations,
  )

  const config = {
    providerRoute: nonEmptyStringValue(raw.providerRoute, DEFAULT_CONFIG.providerRoute, 'providerRoute'),
    autoModelId: nonEmptyStringValue(raw.autoModelId, DEFAULT_CONFIG.autoModelId, 'autoModelId'),
    autoModelName: nonEmptyStringValue(raw.autoModelName, DEFAULT_CONFIG.autoModelName, 'autoModelName'),
    providerName: nonEmptyStringValue(raw.providerName, DEFAULT_CONFIG.providerName, 'providerName'),
    autoContextWindow,
    autoMaxOutputTokens: numberValue(raw.autoMaxOutputTokens, undefined, 'autoMaxOutputTokens', { min: 1, integer: true }),
    sortField,
    freeFirst: boolValue(raw.freeFirst, DEFAULT_CONFIG.freeFirst, 'freeFirst'),
    maxChainLength: numberValue(raw.maxChainLength, DEFAULT_CONFIG.maxChainLength, 'maxChainLength', { min: 1, integer: true }),
    excludeProviders: stringArray(raw.excludeProviders, 'excludeProviders'),
    cooldownMinutes: numberValue(raw.cooldownMinutes, DEFAULT_CONFIG.cooldownMinutes, 'cooldownMinutes', { min: 0, exclusiveMin: true }),
    sessionStickiness: boolValue(raw.sessionStickiness, DEFAULT_CONFIG.sessionStickiness, 'sessionStickiness'),
    enrichMetrics: initialEnrichMetrics,
    modelAnnotations: initialModelAnnotations,
    pools: normalizePools(raw.pools),
    quotaDetection,
    availabilityProbe,
    poolRefreshDebounceMs: numberValue(raw.poolRefreshDebounceMs, DEFAULT_CONFIG.poolRefreshDebounceMs, 'poolRefreshDebounceMs', { min: 0, max: 60_000 }),
    modelListTimeoutMs: numberValue(raw.modelListTimeoutMs, DEFAULT_CONFIG.modelListTimeoutMs, 'modelListTimeoutMs', { min: 1000 }),
  }

  if (enrichMetricsRef) {
    Object.defineProperty(config, 'enrichMetrics', {
      enumerable: true,
      configurable: true,
      get() {
        const current = enrichMetricsRef.get()
        // The host validates every write against the schema; fall back to the
        // last known-good initial value if a non-boolean ever slips through.
        return typeof current === 'boolean' ? current : initialEnrichMetrics
      },
    })
  }
  if (modelAnnotationsRef) {
    Object.defineProperty(config, 'modelAnnotations', {
      enumerable: true,
      configurable: true,
      get() {
        try {
          return normalizeModelAnnotations(modelAnnotationsRef.get())
        } catch {
          // A malformed live value must never poison routing; keep last good.
          return initialModelAnnotations
        }
      },
    })
  }

  return config
}

const PROVIDER_ENV_RE = /[^A-Za-z0-9]+/g

/**
 * Resolve an API key for one provider without ever logging it.
 *
 * Order: explicit `apiKey` -> DSH credentials service (the same store the
 * Models page writes) -> process environment. Reusing DSH's stored key means
 * the operator never has to duplicate a secret into this plugin's config.
 */
export async function resolveApiKey(providerName, providerConfig = {}, { credentials, env = process.env } = {}) {
  if (typeof providerConfig.apiKey === 'string' && providerConfig.apiKey.length > 0) {
    return { ok: true, value: providerConfig.apiKey, source: 'config' }
  }
  const ref = providerConfig.credentialRef || providerConfig.apiKeyEnv
  if (ref) {
    if (credentials && typeof credentials.resolve === 'function') {
      try {
        const hit = await credentials.resolve(ref)
        if (hit && typeof hit.value === 'string' && hit.value.length > 0) {
          return { ok: true, value: hit.value, source: 'credentials' }
        }
      } catch {
        // fall through to the environment
      }
    }
    const fromEnv = env?.[ref]
    if (typeof fromEnv === 'string' && fromEnv.length > 0) {
      return { ok: true, value: fromEnv, source: 'env' }
    }
    return { ok: false, reason: `credential_missing:${ref}` }
  }
  const fallbackRef = `${String(providerName).replace(PROVIDER_ENV_RE, '_').toUpperCase()}_API_KEY`
  if (credentials && typeof credentials.resolve === 'function') {
    // DSH stores provider keys in its credentials service under the env-style
    // reference name (e.g. DEEPSEEK_API_KEY); reuse it before process env.
    try {
      const hit = await credentials.resolve(fallbackRef)
      if (hit && typeof hit.value === 'string' && hit.value.length > 0) {
        return { ok: true, value: hit.value, source: 'credentials' }
      }
    } catch {
      // fall through to the environment
    }
  }
  const fromEnv = env?.[fallbackRef]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) {
    return { ok: true, value: fromEnv, source: 'env' }
  }
  return { ok: false, reason: 'credential_missing' }
}
