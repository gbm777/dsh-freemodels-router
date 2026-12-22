/**
 * Schemastery schema for the freemodels-router loader row.
 *
 * DSH validates every plugin's raw config with this schema before `apply`, and
 * the Models settings page only exposes a configurable provider when the
 * plugin's settings namespace is live (at least one `.volatile()` field).
 * `normalizeConfig` in config.js remains the authoritative normalizer: this
 * schema mirrors its defaults and broad field shapes, while range checks that
 * Schemastery cannot express (integer steps, exclusive minima, regex URLs)
 * stay in `normalizeConfig`.
 *
 * `enrichMetrics` and `modelAnnotations` are live-editable. `applyInner` reads
 * those references through getters on the normalized config (config.js), so a
 * settings save takes effect without restarting the plugin. Changing any other
 * field restarts the plugin, which rebuilds the adapter and its static
 * registrations.
 *
 * @module dsh-freemodels-router/config-schema
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_CONFIG, SORT_FIELDS, PROBE_MODES, QUOTA_MODES } from './config.js'

const positiveNumber = z.number().min(Number.MIN_VALUE)
const integer = z.number().step(1).min(1)

/** One provider entry in quotaDetection.providers / availabilityProbe.providers. */
const providerHttp = z.object({
  mode: z.union(QUOTA_MODES),
  url: z.string(),
  baseURL: z.string(),
  parser: z.union([z.string(), z.function()]),
  headers: z.dict(z.any()),
  timeoutMs: z.number().min(1000),
  apiKey: z.string(),
  credentialRef: z.string(),
  apiKeyEnv: z.string(),
  poolId: z.string(),
  catalogPath: z.string(),
  isFree: z.boolean(),
  allowAnonymous: z.boolean(),
})

/** One manual model annotation: free override and/or priority pin. */
const modelAnnotation = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  isFree: z.boolean(),
  priority: integer,
})

/** One custom shared-pool rule. Extra provider fields are preserved by object resolution. */
const poolEntry = z.object({
  poolId: z.string(),
  provider: z.string(),
  pattern: z.string(),
  models: z.array(z.string()),
})

export const Config = z.object({
  // --- virtual provider ----------------------------------------------------
  providerRoute: z.string().min(1).default(DEFAULT_CONFIG.providerRoute)
    .description('Provider route registered with the LLM service (select as <route>/<autoModelId>).'),
  autoModelId: z.string().min(1).default(DEFAULT_CONFIG.autoModelId)
    .description('Model id of the router-managed auto model.'),
  autoModelName: z.string().min(1).default(DEFAULT_CONFIG.autoModelName)
    .description('Display name of the auto model in the session model picker.'),
  providerName: z.string().min(1).default(DEFAULT_CONFIG.providerName)
    .description('Display name of the provider in the model library.'),
  autoContextWindow: integer.default(DEFAULT_CONFIG.autoContextWindow)
    .description('Static context window advertised for the auto model.'),
  autoMaxOutputTokens: integer
    .description('Optional static maximum output tokens advertised for the auto model.'),

  // --- internal routing ----------------------------------------------------
  sortField: z.union(SORT_FIELDS).default(DEFAULT_CONFIG.sortField)
    .description('Metric used to order the auto routing chain.'),
  freeFirst: z.boolean().default(DEFAULT_CONFIG.freeFirst)
    .description('Prefer free models before paid models when building the chain.'),
  maxChainLength: integer.default(DEFAULT_CONFIG.maxChainLength)
    .description('Maximum number of candidates tried for one auto request.'),
  excludeProviders: z.array(z.string()).default([])
    .description('Providers skipped by the auto chain; manual model picks are unaffected.'),
  cooldownMinutes: positiveNumber.default(DEFAULT_CONFIG.cooldownMinutes)
    .description('Minutes a rate-limited or failed candidate is kept in cooldown.'),
  sessionStickiness: z.boolean().default(DEFAULT_CONFIG.sessionStickiness)
    .description('Prefer the model that last served this session.'),
  enrichMetrics: z.boolean().default(DEFAULT_CONFIG.enrichMetrics).volatile()
    .description('Live setting: fill missing catalog metrics via resolveModelInfo before sorting.'),
  modelAnnotations: z.array(modelAnnotation).default([]).volatile()
    .description('Live setting: manual per-model free overrides and priority pins.'),

  // --- custom shared pools -------------------------------------------------
  pools: z.union([z.array(poolEntry), z.dict(poolEntry)]).default([])
    .description('Custom shared pool rules (array, or object map keyed by poolId).'),

  // --- quota detection -----------------------------------------------------
  quotaDetection: z.object({
    enabled: z.boolean().default(DEFAULT_CONFIG.quotaDetection.enabled),
    refreshMinutes: positiveNumber.default(DEFAULT_CONFIG.quotaDetection.refreshMinutes),
    timeoutMs: z.number().min(1000).default(DEFAULT_CONFIG.quotaDetection.timeoutMs),
    providers: z.dict(providerHttp).default({}),
  }).default({})
    .description('Passive quota detection settings.'),

  // --- availability probing ------------------------------------------------
  availabilityProbe: z.object({
    mode: z.union(PROBE_MODES).default(DEFAULT_CONFIG.availabilityProbe.mode),
    intervalMinutes: positiveNumber.default(DEFAULT_CONFIG.availabilityProbe.intervalMinutes),
    timeoutMs: z.number().min(1000).default(DEFAULT_CONFIG.availabilityProbe.timeoutMs),
    concurrency: integer.default(DEFAULT_CONFIG.availabilityProbe.concurrency),
    maxPerCycle: integer.default(DEFAULT_CONFIG.availabilityProbe.maxPerCycle),
    catalogPath: z.string().default(DEFAULT_CONFIG.availabilityProbe.catalogPath),
    providers: z.dict(providerHttp).default({}),
  }).default({})
    .description('Background availability probing settings.'),

  // --- model pool refresh --------------------------------------------------
  poolRefreshDebounceMs: z.number().min(0).max(60_000).default(DEFAULT_CONFIG.poolRefreshDebounceMs)
    .description('Debounce applied to registry topology events before refreshing the pool.'),
  modelListTimeoutMs: z.number().min(1000).default(DEFAULT_CONFIG.modelListTimeoutMs)
    .description('Timeout for one provider catalog listing during pool refresh.'),
})

export default Config
