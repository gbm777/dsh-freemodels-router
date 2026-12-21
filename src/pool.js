/**
 * Shared-pool resolution.
 *
 * Free tiers are frequently metered per *platform pool*, not per model:
 * OpenRouter counts every `:free` model against one daily request pool, and
 * many gateways share one account-level rate limit across free models. A 429
 * on one member is therefore evidence about the whole pool, and retrying each
 * member in turn would multiply the damage. `poolId` is the key both the
 * quota manager and the availability prober use to scope that evidence.
 *
 * Built-in rule: openrouter + model id containing `:free` => `openrouter::free`.
 * Everything else is model-scoped (null) unless `config.pools` maps it.
 */

import { ConfigError } from './config.js'

const OPENROUTER_FREE_POOL = 'openrouter::free'

export function normalizePoolRules(pools) {
  const rules = []
  if (pools === undefined || pools === null) return rules
  const entries = []
  if (Array.isArray(pools)) {
    for (const rule of pools) entries.push([undefined, rule])
  } else if (typeof pools === 'object') {
    for (const [poolId, rule] of Object.entries(pools)) entries.push([poolId, rule])
  } else {
    throw new ConfigError('pools must be an array or an object map')
  }
  for (const [mapKey, rule] of entries) {
    if (!rule || typeof rule !== 'object') throw new ConfigError('each pools rule must be an object')
    const poolId = rule.poolId ?? mapKey
    if (!poolId || typeof poolId !== 'string') throw new ConfigError('pools[].poolId is required')
    let regex
    if (rule.pattern !== undefined) {
      try {
        regex = new RegExp(rule.pattern)
      } catch (error) {
        throw new ConfigError(`pools[].pattern is not a valid regular expression: ${error.message}`)
      }
    }
    rules.push({
      poolId,
      provider: rule.provider === undefined ? undefined : String(rule.provider).toLowerCase(),
      regex,
      models: Array.isArray(rule.models) ? rule.models.map(String) : undefined,
    })
  }
  return rules
}

/**
 * Standalone resolver.
 * @param {string} provider
 * @param {string} model
 * @param {Array|object} [rules] custom pool rules (already normalized or raw)
 */
export function resolvePoolId(provider, model, rules = []) {
  const p = typeof provider === 'string' ? provider.toLowerCase() : ''
  const m = typeof model === 'string' ? model : ''
  if (!p) return null
  const normalized = rules.length > 0 && !Array.isArray(rules[0]?.poolId) && rules[0]?.regex === undefined
    ? normalizePoolRules(rules)
    : rules
  for (const rule of normalized) {
    if (!rule || typeof rule !== 'object') continue
    if (rule.provider !== undefined && String(rule.provider).toLowerCase() !== p) continue
    if (rule.models !== undefined && !rule.models.includes(m)) continue
    if (rule.regex !== undefined && !rule.regex.test(m)) continue
    return rule.poolId
  }
  // Built-in OpenRouter free pool: every `:free` model shares the daily pool.
  if (p === 'openrouter' && /:free(?:$|:)/i.test(m)) return OPENROUTER_FREE_POOL
  return null
}

export class PoolResolver {
  constructor(config = {}) {
    this.rules = normalizePoolRules(config.pools ?? config)
  }

  /** @returns {string|null} pool id, or null when the model is model-scoped. */
  resolvePoolId(provider, model) {
    const p = typeof provider === 'string' ? provider.toLowerCase() : ''
    const m = typeof model === 'string' ? model : ''
    if (!p) return null
    for (const rule of this.rules) {
      if (rule.provider !== undefined && rule.provider !== p) continue
      if (rule.models !== undefined && !rule.models.includes(m)) continue
      if (rule.regex !== undefined && !rule.regex.test(m)) continue
      return rule.poolId
    }
    if (p === 'openrouter' && /:free(?:$|:)/i.test(m)) return OPENROUTER_FREE_POOL
    return null
  }

  /** Alias used by callers that think in terms of a model object. */
  resolve(providerOrModel, maybeModel) {
    if (providerOrModel && typeof providerOrModel === 'object') {
      return this.resolvePoolId(providerOrModel.provider, providerOrModel.id ?? providerOrModel.model)
    }
    return this.resolvePoolId(providerOrModel, maybeModel)
  }
}

export { OPENROUTER_FREE_POOL }
export default PoolResolver
