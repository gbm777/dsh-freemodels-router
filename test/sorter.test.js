/**
 * Sorting regressions for freemodels/auto.
 *
 * The live router log showed poolFree=0 on a 107-model pool even though
 * WorkBuddy published four zero-credit models. Those rows carry their price
 * cue only in the display name ("· x0.00") and a localized badge object, not
 * in pricing fields. These tests pin that catalog-derived detection and the
 * default free-first + high-parameter order.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { isFreeModel, metricValue, sortModels } from '../src/sorter.js'
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.js'
import Config from '../src/config-schema.js'

test('isFreeModel recognizes WorkBuddy zero-credit display names and badge tables', () => {
  const rows = [
    {
      provider: 'workbuddy', id: 'hy4flash-free', name: 'Hy4 flash · x0.00',
      badge: { text: { en: '限时免费', zh: '限时免费' }, tone: 'promo' },
    },
    { provider: 'workbuddy-global', id: 'hy3', name: 'Hy3 · x0.00' },
    { provider: 'workbuddy-global', id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash · x0.00' },
    { provider: 'workbuddy', id: 'hy4flash-free', name: 'Hy4 flash · x0.00' },
  ]
  for (const row of rows) assert.equal(isFreeModel(row), true, `${row.provider}/${row.id}`)
})

test('isFreeModel accepts explicit/Chinese free markers but not paid lookalikes', () => {
  const free = [
    { id: 'mystery', name: 'Mystery', badge: { text: { en: 'Free', zh: '免费' } } },
    { id: 'mystery', name: 'Mystery', badge: { text: '限时免费' } },
    { id: 'hy4flash-free', name: 'Hy4 flash' },
    { id: 'vendor/free', name: 'Vendor Free' },
    { id: 'tier', name: 'Tier', tags: ['free-tier'] },
    { id: 'm', name: 'M', multiplier: '0' },
    { id: 'm', name: 'M', pricing: { prompt: 0, completion: 0 } },
  ]
  for (const row of free) assert.equal(isFreeModel(row), true, JSON.stringify(row))

  const paid = [
    { id: 'glm-5.3', name: 'GLM-5.3 · x0.79', badge: { text: { en: '20% off', zh: '限时 8 折' } } },
    { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', description: 'Higher cost, stronger reasoning.' },
    { id: 'carefree-7b', name: 'Carefree 7B' },
    { id: 'm', name: 'Max 128k context' },
    { id: 'm', name: 'M', pricing: { prompt: 1, completion: 2 } },
  ]
  for (const row of paid) assert.equal(isFreeModel(row), false, JSON.stringify(row))
})

test('metricValue reads explicit parameter sizes and localized badge text', () => {
  assert.equal(metricValue({ name: 'Gemma 4 31B-IT' }, 'parameterCount'), 31)
  assert.equal(metricValue({ name: 'Qwen4-35B-A3B' }, 'parameterCount'), 35)
  assert.equal(metricValue({ name: 'MiniCPM5-2B' }, 'parameterCount'), 2)
  assert.equal(metricValue({ name: 'DeepSeek-V4-Pro' }, 'parameterCount'), undefined)
  assert.equal(metricValue({ name: 'GLM-5.4' }, 'parameterCount'), undefined)
  assert.equal(metricValue({ name: 'Hy4 flash · x0.00' }, 'multiplier'), Number.POSITIVE_INFINITY)
  assert.equal(
    metricValue({ name: 'Hy4 flash', badge: { text: { en: '128K context', zh: '128K 上下文' } } }, 'contextWindow'),
    128_000,
  )
})

test('default order is free first, then larger known parameter count', () => {
  const rows = [
    { provider: 'workbuddy-global', id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash · x0.00' },
    { provider: 'amd', id: 'big-paid-405b', name: 'Big Paid 405B' },
    { provider: 'workbuddy', id: 'hy4flash-free', name: 'Hy4 flash · x0.00', badge: { text: { en: '限时免费', zh: '限时免费' } } },
    { provider: 'amd', id: 'qwen-35b', name: 'Qwen4-35B-A3B' },
    { provider: 'amd', id: 'gemma-31b', name: 'Gemma 4 31B-IT' },
    { provider: 'deepseek-official', id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
    { provider: 'workbuddy-global', id: 'hy3', name: 'Hy3 · x0.00' },
    { provider: 'amd', id: 'minicpm-2b', name: 'MiniCPM5-2B' },
    { provider: 'zai', id: 'glm-5.4', name: 'GLM-5.4' },
  ]
  const sorted = sortModels(rows, normalizeConfig({})).map(r => r.id)
  assert.deepEqual(sorted, [
    // Free group: all free rows outrank every paid model; unknown sizes tie stably.
    'deepseek-v4.1-flash', 'hy4flash-free', 'hy3',
    // Paid group: known parameter counts descend, unknown sizes stay last & stable.
    'big-paid-405b', 'qwen-35b', 'gemma-31b', 'minicpm-2b', 'deepseek-v4-pro', 'glm-5.4',
  ])
  assert.equal(sorted.length, rows.length, 'sorting must never filter')

  // Inside a group a known size beats an unknown one.
  const mixed = sortModels([
    { id: 'free-unknown', name: 'Mystery Free', badge: { text: '限时免费' } },
    { id: 'free-7b', name: 'Open 7B', tags: ['free'] },
  ], normalizeConfig({}))
  assert.deepEqual(mixed.map(r => r.id), ['free-7b', 'free-unknown'])
})

test('config defaults and schema agree on free-first + high-parameter sorting', () => {
  assert.equal(DEFAULT_CONFIG.sortField, 'parameterCount')
  assert.equal(DEFAULT_CONFIG.freeFirst, true)
  const normalized = normalizeConfig({})
  assert.equal(normalized.sortField, 'parameterCount')
  assert.equal(normalized.freeFirst, true)
  const parsed = Config({})
  assert.equal(parsed.sortField, 'parameterCount')
  assert.equal(parsed.freeFirst, true)
})
