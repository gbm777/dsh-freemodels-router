/**
 * Routing observability tests — live activity tracking, the read-only view
 * consumed by the model-library panel, and its authenticated RPC bridge.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { normalizeConfig } from '../src/config.js'
import { sortModels } from '../src/sorter.js'
import { ModelPool } from '../src/model-pool.js'
import { FreemodelsAdapter } from '../src/adapter.js'
import { QuotaManager } from '../src/quota-manager.js'
import { CooldownTracker } from '../src/cooldown.js'
import { PoolResolver } from '../src/pool.js'
import { AvailabilityProber } from '../src/availability-prober.js'
import { RoutingActivity } from '../src/routing-activity.js'
import { buildRouterView, formatMetric, ROUTER_VIEW_VERSION } from '../src/router-view.js'
import { createRouterRpc, ROUTER_RPC_CHANNEL } from '../src/router-rpc.js'

const usage = () => ({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
const textStart = { type: 'block-start', index: 0, blockType: 'text' }
const textDelta = (text) => ({ type: 'text-delta', index: 0, text })
const finishOk = { type: 'finish', reason: { kind: 'stop' } }
const finishErr = (code, message = code) => ({ type: 'finish', reason: { kind: 'error', failure: { message, code } } })

function makeStack(overrides = {}) {
  const config = normalizeConfig(overrides)
  const now = () => Date.now()
  const quotaManager = new QuotaManager({ defaultMarkerMs: config.cooldownMinutes * 60_000, now })
  const cooldownTracker = new CooldownTracker({ now })
  const poolResolver = new PoolResolver(config)
  const availabilityProber = new AvailabilityProber({
    config, quotaManager, cooldownTracker, poolResolver, credentials: undefined, now, logger: {}, baseURLFor: () => undefined,
  })
  return { config, quotaManager, cooldownTracker, availabilityProber }
}

// ---- RoutingActivity -------------------------------------------------------

test('RoutingActivity: trying → serving → failover → served, then exhausted', () => {
  let now = 1_000
  const activity = new RoutingActivity({ now: () => now })
  assert.equal(activity.current(), undefined)
  assert.equal(activity.activeCount, 0)

  const c1 = { provider: 'a', model: 'alpha', isFree: true }
  const c2 = { provider: 'b', model: 'beta', isFree: false }
  const run = activity.beginRun({ sessionKey: 's1', requestedModel: 'auto' })
  assert.equal(activity.current(), undefined, 'a run without a chosen candidate has no current model yet')
  const a1 = activity.beginAttempt(run, c1)
  assert.equal(a1.ordinal, 1)
  assert.equal(activity.current().origin, 'active')
  assert.equal(activity.current().attempt.phase, 'trying')
  assert.equal(activity.current().attempt.provider, 'a')

  now = 1_010
  activity.markServing(run, c1)
  assert.equal(a1.phase, 'serving')
  assert.equal(a1.servingAt, 1_010)
  assert.equal(run.phase, 'serving')

  now = 1_020
  activity.failAttempt(run, a1, { code: 'RATE_LIMIT', message: 'x'.repeat(300) })
  assert.equal(a1.phase, 'failed')
  assert.equal(a1.failure.code, 'RATE_LIMIT')
  assert.equal(a1.failure.message.length, 240, 'failure text is bounded before leaving the host')
  assert.equal(activity.current().origin, 'active')
  assert.equal(activity.current().run.phase, 'trying')

  now = 1_030
  const a2 = activity.beginAttempt(run, c2)
  assert.equal(a2.ordinal, 2)
  assert.equal(activity.current().attempt.provider, 'b')
  now = 1_040
  activity.markServing(run, c2)
  assert.equal(activity.current().attempt.phase, 'serving')
  now = 1_050
  activity.finishServed(run)

  let current = activity.current()
  assert.equal(current.origin, 'last-served')
  assert.equal(current.attempt.provider, 'b')
  assert.equal(current.attempt.phase, 'served')
  assert.equal(current.run.finishedAt, 1_050)
  assert.equal(current.run.attempts.length, 2)
  assert.equal(activity.activeCount, 0)

  now = 1_060
  const run2 = activity.beginRun({ sessionKey: 's2' })
  const b1 = activity.beginAttempt(run2, c2)
  now = 1_070
  activity.markServing(run2, c2)
  now = 1_080
  activity.failAttempt(run2, b1, { code: 'TIMEOUT', message: 'gateway timeout' })
  activity.finishExhausted(run2)
  assert.equal(activity.current(), undefined, 'an exhausted request has no model in hand')
  assert.equal(run2.phase, 'exhausted')
})

test('RoutingActivity: concurrent runs report the most recently updated live one', () => {
  let now = 2_000
  const activity = new RoutingActivity({ now: () => now })
  const c1 = { provider: 'a', model: 'alpha' }
  const c2 = { provider: 'b', model: 'beta' }
  const r1 = activity.beginRun({ sessionKey: 's1' })
  const r2 = activity.beginRun({ sessionKey: 's2' })
  activity.beginAttempt(r1, c1)
  now = 2_010
  activity.beginAttempt(r2, c2)
  assert.equal(activity.activeCount, 2)
  assert.equal(activity.current().run.id, r2.id)
  now = 2_020
  activity.markServing(r1, c1)
  assert.equal(activity.current().attempt.provider, 'a')
  activity.release(r1)
  assert.equal(activity.current().attempt.provider, 'b', 'releasing one run leaves the other visible')
  activity.release(r2)
  assert.equal(activity.current(), undefined, 'an abandoned partial run never looks "last served"')
  assert.equal(activity.activeCount, 0)
})

// ---- formatting ------------------------------------------------------------

test('formatMetric renders the configured sort metric', () => {
  assert.equal(formatMetric({ contextWindow: 262_144 }, 'contextWindow'), '262.1K')
  assert.equal(formatMetric({ contextWindow: 1_000_000 }, 'contextWindow'), '1M')
  assert.equal(formatMetric({ contextWindow: 32_000 }, 'contextWindow'), '32K')
  assert.equal(formatMetric({ parameterCount: 355 }, 'parameterCount'), '355B')
  assert.equal(formatMetric({ name: 'Qwen3 7B' }, 'parameterCount'), '7B')
  // Composite default: show parameters when present, context length otherwise.
  assert.equal(formatMetric({ parameterCount: 355, contextWindow: 262_144 }, 'paramsAndContext'), '355B')
  assert.equal(formatMetric({ contextWindow: 262_144 }, 'paramsAndContext'), '262.1K')
  assert.equal(formatMetric({ contextWindow: 1_000_000 }, 'paramsAndContext'), '1M')
  assert.equal(formatMetric({}, 'paramsAndContext'), '')
  assert.equal(formatMetric({ maxOutputTokens: 65_536 }, 'maxOutputTokens'), '65.5K')
  assert.equal(formatMetric({ multiplier: 0 }, 'multiplier'), '0x')
  assert.equal(formatMetric({ multiplier: 0.15 }, 'multiplier'), '0.15x')
  assert.equal(formatMetric({}, 'contextWindow'), '')
})

// ---- router view -----------------------------------------------------------

test('buildRouterView: canonical candidate order, full base ranking, and current model', () => {
  const stack = makeStack({ maxChainLength: 2, sortField: 'contextWindow', freeFirst: true })
  const { config, quotaManager, cooldownTracker, availabilityProber } = stack
  const rows = [
    { provider: 'paid', id: 'big', name: 'Big Paid', contextWindow: 1_000_000 },
    { provider: 'free', id: 'fast', name: 'Fast Free', contextWindow: 128_000, isFree: true },
    { provider: 'paid', id: 'mini', name: 'Mini Paid', contextWindow: 32_000 },
    { provider: 'free', id: 'wide', name: 'Wide Free', contextWindow: 262_144, isFree: true },
  ]
  const sorted = sortModels(rows, config)
  const pool = new ModelPool({ llm: {}, config, log: {} })
  pool.snapshot = Object.freeze({
    sorted: Object.freeze(sorted),
    models: new Map([['free', []], ['paid', []]]),
    providers: ['free', 'paid'],
    updatedAt: 777,
  })
  // One provider exhausted: it stays in the complete ranking but not in the route queue.
  quotaManager.markExhausted('paid', 'big', 'quota test')

  const activity = new RoutingActivity({ now: () => 5_000 })
  const build = () => buildRouterView({ config, pool, quotaManager, cooldownTracker, availabilityProber, activity, now: () => 4_242 })

  const idle = build()
  assert.equal(idle.version, ROUTER_VIEW_VERSION)
  assert.equal(idle.generatedAt, 4_242)
  assert.deepEqual(idle.route, { provider: 'freemodels', modelId: 'auto', modelName: 'Freemodels Auto', providerName: 'Freemodels' })
  assert.deepEqual(idle.sort, { field: 'contextWindow', freeFirst: true, maxChainLength: 2 })
  assert.deepEqual(idle.pool, { total: 4, free: 2, providers: 2, updatedAt: 777, refreshing: false })
  assert.equal(idle.eligibleCount, 3)

  // Actual routing order: free first, larger context first, exhausted filtered, capped at 2.
  assert.deepEqual(idle.queue.map(r => `${r.position}:${r.provider}/${r.model}`), ['1:free/wide', '2:free/fast'])
  assert.deepEqual(idle.queue.map(r => r.metricText), ['262.1K', '128K'])
  assert.equal(idle.queue[0].isFree, true)
  assert.equal(idle.queue[0].name, 'Wide Free')

  // Complete base ranking never hides a model, including the quota-blocked one.
  assert.deepEqual(idle.ranked.map(r => r.model), ['wide', 'fast', 'big', 'mini'])
  assert.deepEqual(idle.ranked.map(r => r.eligible), [true, true, false, true])
  assert.deepEqual(idle.ranked.map(r => r.inQueue), [true, true, false, false])
  assert.equal(idle.ranked[1].queuePosition, 2)
  assert.equal(idle.ranked[2].queuePosition, null)
  assert.equal(idle.ranked[3].eligible, true, 'eligible but beyond maxChainLength is standby')

  // Nothing has run yet: the top candidate is shown as next up.
  assert.equal(idle.current.origin, 'next-up')
  assert.equal(idle.current.state, 'next-up')
  assert.equal(idle.current.active, false)
  assert.equal(idle.current.provider, 'free')
  assert.equal(idle.current.model, 'wide')
  assert.equal(idle.current.position, 1)
  assert.equal(idle.activity.activeCount, 0)

  // JSON-safe even though the multiplier metric can be Infinity for free rows.
  const parsed = JSON.parse(JSON.stringify(idle))
  assert.equal(parsed.current.model, 'wide')

  // After a successful request the last served model becomes the current one.
  const run = activity.beginRun({ sessionKey: 's1' })
  activity.beginAttempt(run, { provider: 'paid', model: 'mini' })
  activity.markServing(run, { provider: 'paid', model: 'mini' })
  activity.finishServed(run)
  const after = build()
  assert.equal(after.current.origin, 'last-served')
  assert.equal(after.current.state, 'last-served')
  assert.equal(after.current.active, false)
  assert.equal(after.current.provider, 'paid')
  assert.equal(after.current.model, 'mini')
  assert.equal(after.current.metricText, '32K')
  assert.equal(after.current.position, null, 'sticky last-served may sit outside the canonical top chain')
  assert.equal(after.current.finishedAt, 5_000)
})

test('buildRouterView: multiplier sort is JSON-safe for a free 0x model', () => {
  const stack = makeStack({ sortField: 'multiplier', freeFirst: true, maxChainLength: 3 })
  const rows = [
    { provider: 'a', id: 'zero', name: 'Zero', multiplier: 0 },
    { provider: 'b', id: 'paid', name: 'Paid', multiplier: 1 },
    { provider: 'c', id: 'cheap', name: 'Cheap', multiplier: 0.15 },
  ]
  const sorted = sortModels(rows, stack.config)
  const pool = new ModelPool({ llm: {}, config: stack.config, log: {} })
  pool.snapshot = Object.freeze({ sorted: Object.freeze(sorted), models: new Map(), providers: ['a', 'b', 'c'], updatedAt: 1 })
  const view = buildRouterView({ ...stack, pool, activity: new RoutingActivity({ now: () => 1 }), now: () => 1 })
  assert.deepEqual(view.queue.map(r => r.model), ['zero', 'cheap', 'paid'])
  assert.deepEqual(view.queue.map(r => r.metricText), ['0x', '0.15x', '1x'])
  assert.equal(view.queue[0].metric, null, 'Infinity must never cross the RPC boundary')
  assert.deepEqual(view.ranked.map(r => r.metricText), ['0x', '0.15x', '1x'])
  assert.doesNotThrow(() => JSON.stringify(view))
})

// ---- adapter integration ---------------------------------------------------

test('adapter.stream reports live attempts and the last served model', async () => {
  let openGate
  const gate = new Promise((resolve) => { openGate = resolve })
  const script = {
    'a/m1': async function* () {
      yield usage()
      yield finishErr('RATE_LIMIT', '429 plan quota exhausted')
    },
    'b/m2': async function* () {
      await gate
      yield usage()
      yield textStart
      yield textDelta('from-b')
      yield finishOk
    },
  }
  const adapters = new Map()
  for (const provider of Object.keys(script).map(key => key.split('/')[0])) {
    const adapter = {
      prepareCallCalls: [],
      async prepareCall(p, model) {
        this.prepareCallCalls.push({ provider: p, model })
        return {
          model: { provider: p, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 1000 } },
          stream: (options) => script[`${p}/${model}`](options),
        }
      },
    }
    adapters.set(provider, { provider: { id: provider, name: provider }, adapter, retryPolicy: undefined })
  }
  const llm = { registration: (provider) => adapters.get(provider) }

  const stack = makeStack({ maxChainLength: 2, availabilityProbe: { mode: 'off' } })
  const { config, quotaManager, cooldownTracker, availabilityProber } = stack
  const pool = new ModelPool({ llm, config, log: {} })
  pool.snapshot = Object.freeze({
    sorted: Object.freeze([
      { provider: 'a', id: 'm1', name: 'Alpha', contextWindow: 100 },
      { provider: 'b', id: 'm2', name: 'Beta', contextWindow: 100 },
    ]),
    models: new Map([['a', []], ['b', []]]),
    providers: ['a', 'b'],
    updatedAt: 1,
  })
  const activity = new RoutingActivity()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, activity, log: {} })
  const view = () => buildRouterView({ ...stack, pool, activity })

  const before = view()
  assert.deepEqual(before.queue.map(r => `${r.provider}/${r.model}`), ['a/m1', 'b/m2'])
  assert.equal(before.current.origin, 'next-up')
  assert.equal(before.current.provider, 'a')

  const iterator = adapter.stream({ provider: 'freemodels', model: 'auto', messages: [], sessionId: 's1' })
  const firstNext = iterator.next()
  // Let candidate a fail pre-content and candidate b reach its upstream gate.
  await new Promise(resolve => setImmediate(resolve))

  const tryingView = view()
  assert.equal(tryingView.activity.activeCount, 1)
  assert.equal(tryingView.current.origin, 'active')
  assert.equal(tryingView.current.state, 'trying')
  assert.equal(tryingView.current.active, true)
  assert.equal(tryingView.current.provider, 'b')
  assert.equal(tryingView.current.model, 'm2')
  assert.equal(tryingView.current.attemptOrdinal, 2)
  assert.equal(tryingView.current.attemptCount, 2)
  const live = activity.current()
  assert.equal(live.run.attempts.length, 2)
  assert.equal(live.run.attempts[0].phase, 'failed')
  assert.equal(live.run.attempts[0].failure.code, 'RATE_LIMIT')
  assert.equal(live.run.attempts[1].phase, 'trying')
  assert.equal(tryingView.queue.some(r => r.provider === 'a'), false, 'failed quota candidate leaves the fresh queue')

  openGate()
  const first = await firstNext
  assert.equal(first.done, false)
  assert.equal(first.value.type, 'usage')

  // The first upstream event proves the candidate answered: trying → serving.
  const servingView = view()
  assert.equal(servingView.current.origin, 'active')
  assert.equal(servingView.current.state, 'serving')
  assert.equal(servingView.current.active, true)
  assert.equal(servingView.current.provider, 'b')
  assert.equal(typeof servingView.current.servingAt, 'number')

  const second = await iterator.next()
  assert.equal(second.done, false)
  assert.equal(second.value.type, 'block-start')
  assert.equal(view().current.state, 'serving')

  const rest = [second.value]
  for (;;) {
    const step = await iterator.next()
    if (step.done) break
    rest.push(step.value)
  }
  assert.ok(rest.some(c => c.type === 'text-delta' && c.text === 'from-b'))
  assert.equal(rest.at(-1).reason.kind, 'stop')

  const servedView = view()
  assert.equal(servedView.activity.activeCount, 0)
  assert.equal(servedView.current.origin, 'last-served')
  assert.equal(servedView.current.state, 'last-served')
  assert.equal(servedView.current.active, false)
  assert.equal(servedView.current.provider, 'b')
  assert.equal(servedView.current.model, 'm2')
  assert.equal(servedView.current.attemptOrdinal, 2)
  assert.equal(servedView.current.attemptCount, 2)
  assert.equal(typeof servedView.current.finishedAt, 'number')
  assert.equal(activity.current().attempt.phase, 'served')
  assert.deepEqual(adapter.stickyFor({ sessionId: 's1' }), { provider: 'b', model: 'm2' })
})

test('adapter.stream releases telemetry when a consumer abandons a streaming reply', async () => {
  const script = {
    'a/m1': async function* () {
      yield textStart
      yield textDelta('partial')
      yield finishOk
    },
  }
  const adapterRegistry = new Map([['a', {
    provider: { id: 'a', name: 'A' },
    adapter: {
      async prepareCall(provider, model) {
        return {
          model: { provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 1000 } },
          stream: () => script[`${provider}/${model}`](),
        }
      },
    },
    retryPolicy: undefined,
  }]])
  const llm = { registration: (provider) => adapterRegistry.get(provider) }
  const stack = makeStack({ maxChainLength: 1, availabilityProbe: { mode: 'off' } })
  const pool = new ModelPool({ llm, config: stack.config, log: {} })
  pool.snapshot = Object.freeze({
    sorted: Object.freeze([{ provider: 'a', id: 'm1', name: 'Alpha', contextWindow: 100 }]),
    models: new Map([['a', []]]), providers: ['a'], updatedAt: 1,
  })
  const activity = new RoutingActivity()
  const adapter = new FreemodelsAdapter({ llm, pool, ...stack, activity, log: {} })
  const iterator = adapter.stream({ provider: 'freemodels', model: 'auto', messages: [] })
  const first = await iterator.next()
  assert.equal(first.value.type, 'block-start')
  assert.equal(activity.current().attempt.phase, 'serving')
  await iterator.return()
  assert.equal(activity.activeCount, 0)
  assert.equal(activity.current(), undefined, 'an abandoned reply must not leave a stale current model')
})

// ---- RPC bridge ------------------------------------------------------------

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(status, headers = {}) { this.statusCode = status; Object.assign(this.headers, headers); return this },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk); return this },
  }
}

function makeReq({ method = 'POST', headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.method = method
  req.headers = headers
  return req
}

test('router RPC: pure handler exposes only the read endpoint and never throws', async () => {
  const sample = { version: 1, current: { provider: 'free', model: 'wide' }, queue: [] }
  const { handle } = createRouterRpc({ getView: () => sample })
  const ok = await handle('get')
  assert.deepEqual(ok, { ok: true, value: sample })
  const unknown = await handle('set')
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'unknown-endpoint')
  const broken = createRouterRpc({ getView: () => { throw new Error('boom') }, log: { warn() {} } })
  const failed = await broken.handle('get')
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'internal')
  assert.match(failed.error.message, /boom/)
})

test('router RPC: HTTP route uses the connection fence and the client envelope', async () => {
  const sample = { version: 1, current: { provider: 'free', model: 'wide' }, queue: [{ position: 1 }] }
  let rejection
  const { route } = createRouterRpc({
    getView: () => sample,
    getFence: () => ({ requestRejection: () => rejection }),
    log: { warn() {} },
  })
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, ROUTER_RPC_CHANNEL)
  const envelope = { type: 'client-request', rpcId: 'rpc-1', method: 'get', payload: {} }
  const headers = { 'content-type': 'application/json; charset=utf-8' }

  // Authorized read → server-response envelope with the view intact.
  const resOk = makeRes()
  await route.handler(makeReq({ headers, body: envelope }), resOk)
  assert.equal(resOk.statusCode, 200)
  const parsed = JSON.parse(resOk.body)
  assert.equal(parsed.type, 'server-response')
  assert.equal(parsed.rpcId, 'rpc-1')
  assert.deepEqual(parsed.result, { ok: true, value: sample })

  // Connection fence refusal → 403, getView never leaks data.
  rejection = 403
  const resDenied = makeRes()
  await route.handler(makeReq({ headers, body: envelope }), resDenied)
  assert.equal(resDenied.statusCode, 403)
  assert.deepEqual(JSON.parse(resDenied.body), { error: 'unauthorized' })
  rejection = undefined

  // Unknown endpoint still answers as a normal RPC error envelope.
  const resUnknown = makeRes()
  await route.handler(makeReq({ headers, body: { ...envelope, rpcId: 'rpc-2', method: 'mutate' } }), resUnknown)
  assert.equal(resUnknown.statusCode, 200)
  assert.equal(JSON.parse(resUnknown.body).result.error.code, 'unknown-endpoint')

  // Write-shaped methods are not accepted by the route at all.
  const resGet = makeRes()
  await route.handler(makeReq({ method: 'GET', headers }), resGet)
  assert.equal(resGet.statusCode, 405)

  // Malformed body never reaches getView.
  const resBad = makeRes()
  await route.handler(makeReq({ headers, body: '{not-json' }), resBad)
  assert.equal(resBad.statusCode, 400)
})
