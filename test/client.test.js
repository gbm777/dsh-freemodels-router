/**
 * Browser-entry smoke tests. They execute the real client bundle factory in a
 * VM with a tiny React stub, so wiring regressions (missing imports, wrong
 * lifecycle wrapping, missing slot registration) fail under `node --test`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function loadClient() {
  let definition
  const styleElement = { textContent: '', removed: false, setAttribute() {}, remove() { this.removed = true } }
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
    document: {
      createElement: () => styleElement,
      head: { appendChild() {} },
    },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'client registers itself with __ModuleLoader__')
  return { definition, styleElement }
}

function fakeReact() {
  const hookCalls = []
  return {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(initial) { hookCalls.push('useState'); return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect(fn) { hookCalls.push('useEffect') },
    hookCalls,
  }
}

test('client bundle materializes and wires locale, styles, and keyed provider-card slot', () => {
  const { definition, styleElement } = loadClient()
  assert.equal(definition.id, 'dsh-freemodels-router')
  const React = fakeReact()
  const plugin = definition.factory((id) => {
    assert.equal(id, 'react', 'only React is requested from the baseline module table')
    return React
  })
  assert.deepEqual([...plugin.inject], ['slots', 'connection', 'locale'])

  const effects = []
  const registrations = []
  let localeDictionaries
  let styleEffect
  const ctx = {
    effect(fn, label) {
      effects.push({ label, dispose: fn() })
    },
    locale: {
      register(ns, dictionaries) { localeDictionaries = { ns, dictionaries }; return () => {} },
      bind: (ns) => (key) => `[${ns}:${key}]`,
    },
    connection: { rpc: { call() { return Promise.resolve({ ok: true, value: null }) } } },
    slots: {
      inject(name, register) {
        assert.equal(name, 'settings.models.provider-card')
        register()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)

  assert.equal(effects.length, 2)
  assert.equal(localeDictionaries.ns, 'freemodels-router.routing')
  assert.ok(localeDictionaries.dictionaries.zh && localeDictionaries.dictionaries.en)
  styleEffect = styleElement.textContent
  assert.match(styleEffect, /\.fmr-panel\{/)
  assert.equal(registrations.length, 1, 'no ctx.effect wrapper swallows the slot injection')
  const { options, component } = registrations[0]
  assert.equal(options.name, 'settings.models.provider-card')
  assert.equal(options.key, 'dsh-freemodels-router')
  assert.equal(options.id, 'freemodels-router-routing')
  assert.equal(typeof component, 'function')
  assert.equal(typeof options.inject, 'function')

  // Rendering the first (loading) state must not throw ReferenceError for hooks.
  const injected = options.inject()
  assert.equal(typeof injected.rpcCall, 'function')
  assert.equal(typeof injected.t, 'function')
  const tree = component({ rpcCall: injected.rpcCall, t: injected.t })
  assert.equal(tree.type, 'section')
  assert.equal(tree.props['data-freemodels-routing'], '1')
  assert.ok(React.hookCalls.includes('useState'))
  assert.ok(React.hookCalls.includes('useEffect'))
  assert.ok(JSON.stringify(tree.children[0].children).includes('freemodels-router.routing'))

  for (const effect of effects) if (typeof effect.dispose === 'function') effect.dispose()
  assert.equal(styleElement.removed, true, 'style element is removed on disposal')
})
