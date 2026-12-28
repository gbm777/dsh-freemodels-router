import test from 'node:test'
import assert from 'node:assert/strict'
import { ModelPool } from '../src/model-pool.js'

const baseConfig = {
  providerRoute: 'freemodels',
  modelListTimeoutMs: 1000,
  poolRefreshDebounceMs: 0,
  sortField: 'paramsAndContext',
  freeFirst: true,
  maxChainLength: 10,
  excludeProviders: [],
  enrichMetrics: false,
  modelAnnotations: [],
  sessionStickiness: false,
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

async function settle(pool) {
  for (let i = 0; i < 50 && (pool.refreshing || pool.snapshot.sorted.length === 0); i++) await tick()
  await tick()
}

test('ignored concurrent refresh does not invalidate the in-flight refresh and schedules a follow-up', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const llm = {
    async listProviders() { return [{ id: 'workbuddy-global' }] },
    async listModels() {
      calls += 1
      if (calls === 1) await gate
      return [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash · x0.00' }]
    },
  }
  const pool = new ModelPool({ llm, config: baseConfig })
  const first = pool.refresh()
  assert.equal(pool.refreshing, true)
  // A debounced adapters-updated refresh lands while the first walk is still running.
  await pool.refresh()
  assert.equal(calls, 1, 'the ignored call must not start a second concurrent walk')
  release()
  await first
  await settle(pool)
  assert.equal(pool.refreshing, false)
  assert.equal(calls, 2, 'the ignored request must be honored by one follow-up walk')
  assert.equal(pool.snapshot.sorted.length, 1)
  assert.equal(pool.snapshot.sorted[0].provider, 'workbuddy-global')
})

test('burst of scheduleRefresh calls during a walk coalesces into one follow-up', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const llm = {
    async listProviders() { return [{ id: 'workbuddy' }] },
    async listModels() {
      calls += 1
      if (calls === 1) await gate
      return [{ id: 'hy4.1-flash', name: 'Hy4.1 flash · x0.00' }]
    },
  }
  const pool = new ModelPool({ llm, config: baseConfig })
  const first = pool.refresh()
  pool.scheduleRefresh({ delay: 0 })
  pool.scheduleRefresh({ delay: 0 })
  pool.scheduleRefresh({ delay: 0 })
  release()
  await first
  await settle(pool)
  assert.equal(pool.refreshing, false)
  assert.equal(calls, 2)
  assert.equal(pool.snapshot.sorted[0].id, 'hy4.1-flash')
})

test('force refresh during an in-flight refresh publishes the newer result', async () => {
  const gates = []
  let calls = 0
  const llm = {
    async listProviders() { return [{ id: 'workbuddy' }] },
    async listModels() {
      calls += 1
      const n = calls
      if (n === 1) {
        await new Promise(resolve => { gates.push(resolve) })
        return [{ id: 'stale-model', name: 'Stale' }]
      }
      return [{ id: 'fresh-model', name: 'Fresh' }]
    },
  }
  const pool = new ModelPool({ llm, config: baseConfig })
  const first = pool.refresh()
  const forced = pool.refresh({ force: true })
  // Let the forced walk finish, then release the stale walk.
  await forced
  gates.forEach(release => release())
  await first
  await settle(pool)
  assert.equal(pool.refreshing, false)
  assert.equal(pool.snapshot.sorted[0].id, 'fresh-model')
})

test('pool keeps refreshing after an ignored concurrent call', async () => {
  let release
  let gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const llm = {
    async listProviders() { return [{ id: 'workbuddy' }] },
    async listModels() {
      calls += 1
      await gate
      return [{ id: 'hy4.1-flash', name: 'Hy4.1 flash · x0.00' }]
    },
  }
  const pool = new ModelPool({ llm, config: baseConfig })
  const first = pool.refresh()
  await pool.refresh()
  release()
  await first
  await settle(pool)
  assert.equal(pool.refreshing, false)

  gate = new Promise(resolve => { release = resolve })
  const second = pool.refresh()
  assert.equal(pool.refreshing, true)
  release()
  await second
  await settle(pool)
  assert.equal(pool.refreshing, false)
  assert.equal(pool.snapshot.sorted[0].id, 'hy4.1-flash')
})
