/**
 * dsh-freemodels-router tests — mock llm service mirrors the verified
 * @deepseek-ai/dsh-llm 0.3.0-rc.4 contract (registration()/adapters map,
 * prepareCall -> { model, stream }, chunk vocabulary, error finishes).
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeConfig, ConfigError } from '../src/config.js'
import { Config } from '../src/config-schema.js'
import { ModelPool } from '../src/model-pool.js'
import { FreemodelsAdapter } from '../src/adapter.js'
import { QuotaManager } from '../src/quota-manager.js'
import { CooldownTracker } from '../src/cooldown.js'
import { PoolResolver } from '../src/pool.js'
import { AvailabilityProber } from '../src/availability-prober.js'
import { ROUTER_VIEW_VERSION } from '../src/router-view.js'

// ---- helpers ---------------------------------------------------------------

const usage = (n = 1) => ({ type: 'usage', usage: { inputTokens: n, outputTokens: n, totalTokens: 2 * n } })
const textStart = (i = 0) => ({ type: 'block-start', index: i, blockType: 'text' })
const textDelta = (t, i = 0) => ({ type: 'text-delta', index: i, text: t })
const finishOk = () => ({ type: 'finish', reason: { kind: 'stop' } })
const finishErr = (code, message = code) => ({ type: 'finish', reason: { kind: 'error', failure: { message, code } } })

/** Fake upstream adapter whose stream() replays scripted chunk sequences or throws. */
function upstreamAdapter(script) {
  return {
    prepareCallCalls: [],
    async listModels(provider) {
      return Object.keys(script)
        .filter(key => key.startsWith(provider + '/'))
        .map(key => ({ id: key.slice(provider.length + 1), name: key, contextWindow: 100 }))
    },
    async prepareCall(provider, model, signal) {
      this.prepareCallCalls.push({ provider, model })
      const entry = script[`${provider}/${model}`]
      return {
        model: { provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 1000 } },
        stream: (options) => entry(options, signal),
      }
    },
  }
}

function makeLlm({ providers = {}, dispatches } = {}) {
  const adapters = new Map()
  for (const [name, adapter] of Object.entries(providers)) {
    adapters.set(name, { provider: { id: name, name }, adapter, retryPolicy: undefined })
  }
  return {
    adapters,
    registration(provider) {
      const reg = adapters.get(provider)
      if (!reg) {
        const error = new Error(`no adapter registered for provider "${provider}"`)
        error.code = 'NO_ADAPTER'
        throw error
      }
      return reg
    },
    listProviders: async () => [...adapters.values()].map(reg => ({ ...reg.provider })),
    listModels: async (provider) => {
      const adapter = adapters.get(provider)?.adapter
      return adapter?.listModels ? adapter.listModels(provider) : []
    },
    resolveModelInfo: async () => ({ context: { contextWindow: 123456 } }),
  }
}

function makeStack({ providersConfig = {}, configOverrides = {} } = {}) {
  const config = normalizeConfig({ ...providersConfig, ...configOverrides })
  const now = () => Date.now()
  const quotaManager = new QuotaManager({ defaultMarkerMs: config.cooldownMinutes * 60_000, now })
  const cooldownTracker = new CooldownTracker({ now })
  const poolResolver = new PoolResolver(config)
  const availabilityProber = new AvailabilityProber({
    config, quotaManager, cooldownTracker, poolResolver, credentials: undefined, now, logger: {}, baseURLFor: () => undefined,
  })
  return { config, quotaManager, cooldownTracker, availabilityProber }
}

async function collect(iterator, { limit = 100 } = {}) {
  const chunks = []
  for await (const chunk of iterator) {
    chunks.push(chunk)
    if (chunks.length >= limit) break
  }
  return chunks
}

// ---- config ----------------------------------------------------------------

test('normalizeConfig defaults and validation', () => {
  const config = normalizeConfig({})
  assert.equal(config.providerRoute, 'freemodels')
  assert.equal(config.autoModelId, 'auto')
  assert.equal(config.availabilityProbe.mode, 'off')
  assert.equal(config.sessionStickiness, true)
  assert.equal(config.maxChainLength, 10)
  assert.throws(() => normalizeConfig({ maxChainLength: 0 }), ConfigError)
  assert.throws(() => normalizeConfig({ sortField: 'bogus' }), ConfigError)
  assert.throws(() => normalizeConfig({ autoModelName: '' }), ConfigError)
})

test('Config schema materializes defaults and keeps enrichMetrics live', () => {
  // The host validates the loader row with this schema before calling apply().
  const parsed = Config({ autoModelName: 'Custom Auto' })
  assert.equal(parsed.autoModelName, 'Custom Auto')
  assert.equal(parsed.providerRoute, 'freemodels')
  assert.equal(parsed.autoModelId, 'auto')
  assert.equal(parsed.providerName, 'Freemodels')
  assert.equal(parsed.autoContextWindow, 262144)
  assert.equal(parsed.sortField, 'paramsAndContext')
  assert.equal(parsed.maxChainLength, 10)
  assert.deepEqual(parsed.excludeProviders, [])
  assert.deepEqual(parsed.pools, [])
  assert.equal(parsed.quotaDetection.enabled, true)
  assert.equal(parsed.quotaDetection.refreshMinutes, 30)
  assert.deepEqual(parsed.quotaDetection.providers, {})
  assert.equal(parsed.availabilityProbe.mode, 'off')
  assert.equal(parsed.availabilityProbe.catalogPath, '/v1/models')
  assert.equal(parsed.poolRefreshDebounceMs, 300)
  assert.equal(parsed.modelListTimeoutMs, 10000)

  // A volatile schema field reaches the plugin as a reference, not a boolean.
  assert.equal(typeof parsed.enrichMetrics, 'object')
  assert.equal(typeof parsed.enrichMetrics.get, 'function')
  assert.equal(parsed.enrichMetrics.get(), true)
  assert.equal(Config.dict.enrichMetrics.meta.volatile, true)
  assert.equal(Config.dict.providerName.meta.volatile, undefined)

  // Exotic-but-valid values survive schema resolution before normalizeConfig.
  const rich = Config({
    enrichMetrics: false,
    autoMaxOutputTokens: 8192,
    pools: [{ poolId: 'p', provider: 'prov', models: ['a'] }, { poolId: 'q', provider: 'prov2', pattern: '^x' }],
    quotaDetection: { providers: { prov: { mode: 'balance', url: 'https://example.test/quota', headers: { 'x-a': '1' }, isFree: true } } },
    availabilityProbe: { providers: { prov: { catalogPath: '/custom/models', allowAnonymous: true } } },
  })
  assert.equal(rich.enrichMetrics.get(), false)
  assert.equal(rich.autoMaxOutputTokens, 8192)
  assert.equal(rich.pools.length, 2)
  assert.equal(rich.quotaDetection.providers.prov.url, 'https://example.test/quota')
  assert.equal(rich.availabilityProbe.providers.prov.allowAnonymous, true)
  assert.doesNotThrow(() => normalizeConfig(rich))

  // Invalid enums/numbers still fail schema validation.
  assert.throws(() => Config({ sortField: 'bogus' }))
  assert.throws(() => Config({ autoContextWindow: 0 }))
  assert.throws(() => Config({ maxChainLength: 1.5 }))
})

test('normalizeConfig unwraps a volatile enrichMetrics reference and keeps it live', () => {
  const parsed = Config({ enrichMetrics: true })
  const config = normalizeConfig(parsed)
  assert.equal(config.enrichMetrics, true)
  // Simulate the settings runtime committing a new validated snapshot.
  const write = Object.getOwnPropertySymbols(parsed.enrichMetrics).find(s => String(s).includes('volatile.write'))
  assert.ok(write, 'expected cosmokit volatile write symbol')
  parsed.enrichMetrics[write](false)
  assert.equal(config.enrichMetrics, false)
  assert.equal(config.sessionStickiness, true)
  // A ref whose current snapshot is not a boolean is rejected at startup.
  const bad = { get: () => 'yes' }
  assert.throws(() => normalizeConfig({ enrichMetrics: bad }), ConfigError)
})

// ---- model pool ------------------------------------------------------------

test('ModelPool.refresh lists providers, excludes itself, sorts free-first', async () => {
  const freeA = { id: 'm-free-a', name: 'free a', pricing: 'free', contextWindow: 1000 }
  const freeB = { id: 'm-free-b', name: 'free b', pricing: 'free', contextWindow: 9000 }
  const paid = { id: 'm-paid', name: 'paid', contextWindow: 5000 }
  const llm = {
    listProviders: async () => [{ id: 'alpha', name: 'Alpha' }, { id: 'freemodels', name: 'Freemodels' }, { id: 'beta', name: 'Beta' }],
    listModels: async (provider) => provider === 'alpha' ? [paid, freeA] : [freeB],
    resolveModelInfo: async () => ({}),
  }
  // Explicit contextWindow config: the default is parameterCount, but this
  // fixture publishes context sizes only.
  const { config } = makeStack({ configOverrides: { sortField: 'contextWindow' } })
  const pool = new ModelPool({ llm, config, log: {} })
  const summary = await pool.refresh()
  assert.deepEqual(summary.providers.sort(), ['alpha', 'beta'])
  assert.equal(summary.models, 3)
  const ids = pool.snapshot.sorted.map(row => row.id)
  // free first (bigger context first within the group), paid last
  assert.deepEqual(ids, ['m-free-b', 'm-free-a', 'm-paid'])
  // self provider never enters the snapshot
  assert.ok(!pool.snapshot.models.has('freemodels'))
})

test('ModelPool.refresh isolates a failing provider but keeps earlier data', async () => {
  let betaCalls = 0
  const llm = {
    listProviders: async () => [{ id: 'alpha', name: 'A' }, { id: 'beta', name: 'B' }],
    listModels: async (provider) => {
      if (provider === 'beta') {
        betaCalls++
        if (betaCalls === 1) throw new Error('boom')
        return [{ id: 'm2', name: 'm2', contextWindow: 100 }]
      }
      return [{ id: 'm1', name: 'm1', contextWindow: 100 }]
    },
    resolveModelInfo: async () => ({}),
  }
  const { config } = makeStack({})
  const pool = new ModelPool({ llm, config, log: {} })
  const summary = await pool.refresh()
  assert.deepEqual(summary.providers, ['alpha'])
  assert.equal(summary.skipped[0].provider, 'beta')
  assert.equal(pool.snapshot.sorted.length, 1)
  // second pass: beta recovers
  const recovered = await pool.refresh()
  assert.equal(recovered.models, 2)
})

test('ModelPool.candidates filters exhausted/cooldown/excluded and honors sticky + cap', async () => {
  const rows = [
    { provider: 'a', id: 'm1', name: 'm1', contextWindow: 100 },
    { provider: 'a', id: 'm2', name: 'm2', contextWindow: 200 },
    { provider: 'b', id: 'm3', name: 'm3', contextWindow: 300 },
    { provider: 'c', id: 'm4', name: 'm4', contextWindow: 400 },
  ]
  const { config, quotaManager, cooldownTracker, availabilityProber } = makeStack({ configOverrides: { excludeProviders: ['c'] } })
  const pool = new ModelPool({ llm: {}, config, log: {} })
  pool.snapshot = Object.freeze({
    sorted: Object.freeze(rows.map(r => ({ ...r }))),
    models: new Map([['a', []], ['b', []], ['c', []]]),
    providers: ['a', 'b', 'c'],
    updatedAt: Date.now(),
  })
  quotaManager.markExhausted('a', 'm1', '429')
  const chain = pool.candidates({
    quotaManager,
    cooldownTracker,
    availabilityProber,
    sticky: { provider: 'b', model: 'm3' },
    maxChainLength: 2,
  })
  // m1 exhausted, c excluded by config, m3 sticky → front; cap 2
  assert.deepEqual(chain.map(c => `${c.provider}/${c.model}`), ['b/m3', 'a/m2'])
})

// ---- adapter contract ------------------------------------------------------

test('providerInfo/listModels/resolveModel contract', async () => {
  const { config, quotaManager, cooldownTracker, availabilityProber } = makeStack({})
  const pool = new ModelPool({ llm: {}, config, log: {} })
  const adapter = new FreemodelsAdapter({ llm: makeLlm(), pool, quotaManager, cooldownTracker, availabilityProber, config, log: {} })
  assert.deepEqual(adapter.providerInfo('freemodels'), { id: 'freemodels', name: 'Freemodels' })
  const models = await adapter.listModels('freemodels')
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'auto')
  const info = await adapter.resolveModel('freemodels', 'auto')
  assert.equal(info.provider, 'freemodels')
  assert.equal(info.context.contextWindow, config.autoContextWindow)
  await assert.rejects(() => adapter.resolveModel('freemodels', 'other'), /unknown model/)
  await assert.rejects(() => adapter.listModels('other'), /only the "freemodels" route/)
})

test('prepareCall contract: DSH entry point returns static auto metadata and a dispatchable failover stream', async () => {
  const calls = []
  const upA = upstreamAdapter({
    'a/m1': async function* () {
      calls.push('a/m1')
      yield usage()
      yield textStart()
      yield textDelta('via prepared call')
      yield finishOk()
    },
  })
  const upB = upstreamAdapter({
    b: async function* () {
      throw new Error('second candidate must not be called when the first succeeds')
    },
  })
  const llm = makeLlm({ providers: { a: upA, b: upB } })
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  await pool.refresh()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })

  // The runtime invokes this directly on our duck-typed adapter.
  assert.equal(typeof adapter.prepareCall, 'function')
  const prepared = await adapter.prepareCall('freemodels', 'auto')
  assert.equal(typeof prepared.stream, 'function')
  assert.equal(prepared.model.provider, 'freemodels')
  assert.equal(prepared.model.id, 'auto')
  assert.equal(prepared.model.name, stack.config.autoModelName)
  assert.deepEqual(prepared.model.inputModalities, ['text', 'image'])
  assert.equal(prepared.model.context.contextWindow, stack.config.autoContextWindow)

  const options = { provider: 'freemodels', model: 'auto', messages: [], sessionId: 'prepared-session' }
  const chunks = await collect(prepared.stream(options))
  assert.deepEqual(calls, ['a/m1'])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'via prepared call')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
  assert.deepEqual(adapter.stickyFor(options), { provider: 'a', model: 'm1' })

  // The metadata is static per route; invalid routes/models still reject at preparation.
  await assert.rejects(() => adapter.prepareCall('freemodels', 'other'), /unknown model/)
  await assert.rejects(() => adapter.prepareCall('other', 'auto'), /only the "freemodels" route/)

  // Optional base-class hooks are called directly by the runtime; they must exist.
  assert.equal(adapter.imageRequestPricing('freemodels', 'auto'), undefined)
  const image = { width: 800, height: 600, bytes: 1234 }
  assert.deepEqual(adapter.imageRequestTarget('freemodels', 'auto', image), {
    width: 800, height: 600, maxImageBytes: 1234, imageTargetBytes: 1234,
  })
})

test('stream: first candidate success yields its chunks once', async () => {
  const calls = []
  const upA = upstreamAdapter({
    'a/m1': async function* () {
      calls.push('a/m1')
      yield usage()
      yield textStart()
      yield textDelta('hello')
      yield finishOk()
    },
  })
  const llm = makeLlm({ providers: { a: upA } })
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  await pool.refresh()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })
  const chunks = await collect(adapter.stream({ provider: 'freemodels', model: 'auto', messages: [], sessionId: 's1' }))
  assert.deepEqual(calls, ['a/m1'])
  assert.equal(chunks.filter(c => c.type === 'usage').length, 1)
  assert.equal(chunks.filter(c => c.type === 'text-delta').length, 1)
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
  // sticky: same session prefers the served model next time
  assert.deepEqual(adapter.stickyFor({ sessionId: 's1' }), { provider: 'a', model: 'm1' })
})

test('stream: 429 on first candidate fails over to the second, no chunks leak', async () => {
  const upA = upstreamAdapter({
    'a/m1': async function* () {
      yield usage()
      yield finishErr('RATE_LIMIT', '429 too many requests')
    },
  })
  const upB = upstreamAdapter({
    'b/m2': async function* () {
      yield textStart()
      yield textDelta('from-b')
      yield finishOk()
    },
  })
  const llm = makeLlm({ providers: { a: upA, b: upB } })
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  await pool.refresh()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })
  const chunks = await collect(adapter.stream({ provider: 'freemodels', model: 'auto', messages: [] }))
  assert.deepEqual(upB.prepareCallCalls, [{ provider: 'b', model: 'm2' }])
  // failed candidate's usage chunk must NOT leak into the output
  assert.equal(chunks.filter(c => c.type === 'usage').length, 0)
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'from-b'))
  // failed route is marked exhausted for later turns
  assert.equal(stack.quotaManager.isExhausted('a', 'm1'), true)
})

test('stream: mid-stream failure after content passes through (no splice)', async () => {
  const upA = upstreamAdapter({
    'a/m1': async function* () {
      yield textStart()
      yield textDelta('half')
      throw Object.assign(new Error('socket dropped'), { code: 'TRANSPORT' })
    },
  })
  const llm = makeLlm({ providers: { a: upA } })
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  await pool.refresh()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })
  await assert.rejects(async () => {
    await collect(adapter.stream({ provider: 'freemodels', model: 'auto', messages: [] }))
  }, /socket dropped/)
})

test('stream: chain exhaustion throws one informative error preferring quota', async () => {
  const upA = upstreamAdapter({
    'a/m1': async function* () {
      yield finishErr('RATE_LIMIT', 'plan quota exhausted')
    },
  })
  const upB = upstreamAdapter({
    'b/m2': async function* () {
      yield finishErr('TIMEOUT', 'gateway timeout')
    },
  })
  const llm = makeLlm({ providers: { a: upA, b: upB } })
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  await pool.refresh()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })
  await assert.rejects(
    () => collect(adapter.stream({ provider: 'freemodels', model: 'auto', messages: [] })),
    (error) => {
      assert.equal(error.code, 'FREEMODELS_CHAIN_EXHAUSTED')
      assert.match(error.message, /额度类失败/)
      assert.match(error.message, /RATE_LIMIT/)
      return true
    },
  )
})

test('stream: no self-recursion — freemodels rows never become candidates', async () => {
  const selfAware = {
    async prepareCall() { throw new Error('freemodels must never be dispatched to itself') },
    async listModels() { return [{ id: 'auto', name: 'auto', contextWindow: 999 }] },
  }
  const upA = upstreamAdapter({
    'a/m1': async function* () {
      yield textStart()
      yield textDelta('via-a')
      yield finishOk()
    },
  })
  const llm = makeLlm({ providers: { freemodels: selfAware, a: upA } })
  // Poison the snapshot as if a listing had returned freemodels rows first.
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  pool.snapshot = Object.freeze({
    sorted: Object.freeze([
      { provider: 'freemodels', id: 'auto', name: 'auto', contextWindow: 999 },
      { provider: 'a', id: 'm1', name: 'm1', contextWindow: 100 },
    ]),
    models: new Map([['freemodels', []], ['a', []]]),
    providers: ['freemodels', 'a'],
    updatedAt: Date.now(),
  })
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })
  const chain = pool.candidates({ quotaManager: stack.quotaManager, cooldownTracker: stack.cooldownTracker, availabilityProber: stack.availabilityProber })
  assert.deepEqual(chain.map(c => c.provider), ['a'])
  const chunks = await collect(adapter.stream({ provider: 'freemodels', model: 'auto', messages: [] }))
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'via-a'))
  assert.deepEqual(upA.prepareCallCalls, [{ provider: 'a', model: 'm1' }])
})

test('stream: abort surfaces immediately, no further candidates tried', async () => {
  const controller = new AbortController()
  const upA = upstreamAdapter({
    'a/m1': async function* (options, signal) {
      yield textStart()
      signal?.throwIfAborted?.()
      throw Object.assign(new Error('aborted by caller'), { code: 'ABORTED' })
    },
  })
  const upB = upstreamAdapter({ 'b/m2': async function* () { yield finishOk() } })
  const llm = makeLlm({ providers: { a: upA, b: upB } })
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  await pool.refresh()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })
  // ABORTED arrives as an error finish? No — pi-ai maps aborts to reason kind
  // 'aborted'; our dispatch treats non-failover pre-content errors by
  // surfacing them once the chain is out, but ABORTED must rethrow directly.
  const iterator = adapter.stream({ provider: 'freemodels', model: 'auto', messages: [], signal: controller.signal })
  const chunks = await collect(iterator).catch(error => ({ error }))
  if (chunks.error) {
    assert.equal(chunks.error.code, 'ABORTED')
  } else {
    // content flowed then ABORTED throw propagated
    assert.ok(chunks.some(c => c.type === 'text-delta'))
  }
  assert.deepEqual(upB.prepareCallCalls, [])
})

test('stream: unknown upstream (provider vanished) fails over', async () => {
  // Provider listed in the pool snapshot but its adapter registration is gone.
  const llm = makeLlm({ providers: {} })
  const stack = makeStack({})
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  pool.snapshot = Object.freeze({
    sorted: Object.freeze([
      { provider: 'ghost', id: 'm1', name: 'm1', contextWindow: 100 },
      { provider: 'real', id: 'm2', name: 'm2', contextWindow: 90 },
    ]),
    models: new Map([['ghost', []], ['real', []]]),
    providers: ['ghost', 'real'],
    updatedAt: Date.now(),
  })
  const upReal = upstreamAdapter({ 'real/m2': async function* () { yield textDelta('ok') } })
  llm.adapters.set('real', { provider: { id: 'real', name: 'Real' }, adapter: upReal, retryPolicy: undefined })
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, log: {} })
  const chunks = await collect(adapter.stream({ provider: 'freemodels', model: 'auto', messages: [] }))
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'ok'))
})

test('pool refresh debounce coalesces bursts', async () => {
  let refreshes = 0
  const llm = {
    listProviders: async () => [{ id: 'a', name: 'A' }],
    listModels: async () => [{ id: 'm', name: 'm', contextWindow: 1 }],
    resolveModelInfo: async () => ({}),
  }
  const { config } = makeStack({ configOverrides: { poolRefreshDebounceMs: 30 } })
  const pool = new ModelPool({ llm, config, log: {} })
  const original = pool.refresh.bind(pool)
  pool.refresh = async (...args) => {
    refreshes++
    return original(...args)
  }
  pool.scheduleRefresh()
  pool.scheduleRefresh()
  pool.scheduleRefresh()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(refreshes, 1)
})

test('refresh survives a provider whose catalog hangs (wall-clock timeout)', async () => {
  const { config } = makeStack({ configOverrides: { modelListTimeoutMs: 1000 } })
  const llm = {
    listProviders: async () => [{ id: 'hung', name: 'Hung' }, { id: 'good', name: 'Good' }],
    listModels: async (provider) => {
      if (provider === 'hung') return new Promise(() => {})   // never settles
      return [{ id: 'ok', name: 'ok', contextWindow: 1000 }]
    },
    resolveModelInfo: async () => ({}),
  }
  const pool = new ModelPool({ llm, config, log: {} })
  const started = Date.now()
  const summary = await pool.refresh()
  // The hung provider was cut off by the timeout; the healthy one made it in.
  assert.deepEqual(summary.providers, ['good'])
  assert.equal(summary.skipped[0].provider, 'hung')
  assert.match(summary.skipped[0].reason, /timed out/)
  assert.equal(pool.snapshot.sorted.length, 1)
  assert.ok(Date.now() - started < 5000, 'refresh must not block longer than the timeout')
})

test('apply registers the route into the GUI catalog and returns a valid (undefined) effect', async () => {
  const mod = await import('../src/index.js')
  const { apply, Config: exportedConfig, default: pluginDefault } = mod
  assert.equal(exportedConfig, Config, 'index must export the runtime Config schema for the host')
  assert.equal(pluginDefault.Config, Config)
  const calls = { registerAdapter: [], configurable: [], discovery: [], effects: [], provided: [], injected: [], routes: [] }
  const listeners = new Map()
  let refreshed = null
  let routeDisposed = false
  const llm = {
    listProviders: async () => [{ id: 'a', name: 'A' }],
    listModels: async () => [{ id: 'm', name: 'm', contextWindow: 1 }],
    resolveModelInfo: async () => ({}),
    registerAdapter: (providers, adapter) => { calls.registerAdapter.push(providers); return () => {} },
    registerConfigurableProviders: (entries) => { calls.configurable.push(...entries) },
    registerModelDiscovery: (ns, discover) => { calls.discovery.push({ ns, discover }) },
  }
  const ctx = {
    llm,
    on: (event, handler) => { listeners.set(event, handler); return () => {} },
    get: () => undefined,
    inject: (deps, callback) => {
      calls.injected.push(deps)
      callback({
        webServer: { register: (route) => { calls.routes.push(route); return () => { routeDisposed = true } } },
        connection: { requestRejection: () => undefined },
      })
    },
    provide: (service, api) => { calls.provided.push({ service, api }); return () => {} },
    effect: (fn) => { calls.effects.push(fn) },
    setInterval: () => () => {},
    fiber: { entry: { options: { id: 'dsh-freemodels-router' } } },
    logger: {},
  }
  // Feed the exact shape the host hands to apply(): schema-resolved config
  // whose volatile enrichMetrics is a stable { get() } reference.
  const parsed = Config({ enrichMetrics: true, quotaDetection: { enabled: false } })
  const rv = await apply(ctx, parsed)
  assert.equal(rv, undefined, 'Cordis rejects any non-disposer return value as Invalid effect')
  refreshed = calls.provided[0].api
  assert.equal(refreshed.name, 'dsh-freemodels-router')
  assert.equal(refreshed.config.enrichMetrics, true)
  const write = Object.getOwnPropertySymbols(parsed.enrichMetrics).find(s => String(s).includes('volatile.write'))
  parsed.enrichMetrics[write](false)
  assert.equal(refreshed.config.enrichMetrics, false, 'live settings change must reach the published api config')
  assert.deepEqual(calls.registerAdapter, [['freemodels']])
  assert.equal(calls.configurable.length, 1)
  assert.equal(calls.configurable[0].provider, 'freemodels')
  assert.equal(calls.configurable[0].displayName, 'Freemodels')
  assert.equal(calls.configurable[0].settingsNs, 'dsh-freemodels-router')
  assert.deepEqual(calls.configurable[0].settingsPath, [])
  assert.equal(calls.discovery[0].ns, 'dsh-freemodels-router')
  const models = await calls.discovery[0].discover()
  assert.deepEqual(models, [{ id: 'auto', name: 'Freemodels Auto', contextWindow: 262144, inputModalities: ['text', 'image'] }])
  assert.equal(calls.effects.length, 1)
  const dispose = calls.effects[0]()
  assert.equal(typeof dispose, 'function', 'lifecycle effect must return a disposer')
  // Settings service (modelAnnotations writes) is injected first; the routing
  // panel's read-only RPC is registered behind webServer + connection.
  assert.deepEqual(calls.injected, [['settings'], ['webServer', 'connection']])
  assert.equal(calls.routes.length, 1)
  assert.equal(calls.routes[0].kind, 'prefix')
  assert.equal(calls.routes[0].path, '/freemodels-router-state')
  assert.equal(typeof refreshed.getRoutingView, 'function')
  const view = refreshed.getRoutingView()
  assert.equal(view.route.provider, 'freemodels')
  assert.equal(view.route.modelId, 'auto')
  assert.equal(view.sort.field, 'paramsAndContext')
  assert.equal(view.version, ROUTER_VIEW_VERSION)
  await dispose()
  assert.equal(routeDisposed, true, 'unloading the plugin must unregister its RPC route')
})
