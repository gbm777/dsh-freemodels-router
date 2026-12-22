/**
 * dsh-freemodels-router — browser client.
 *
 * Contributes a read-only routing panel to the plugin's own provider card in
 * Settings → Models (keyed slot `settings.models.provider-card`). It shows:
 *   - which model is up right now (trying / generating / last served / next up)
 *   - the ordered candidate chain the adapter will actually try this round
 *   - the full model-pool ranking on demand
 *
 * The panel polls a tiny host RPC. Besides reading routing state it can
 * manually annotate a model (free override / priority pin) and reactivate a
 * failed or quota-exhausted model; all state changes go through host RPCs.
 */
window.__ModuleLoader__.load({
  id: 'dsh-freemodels-router',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect } = React
    const NS = 'freemodels-router.routing'
    const RPC_CHANNEL = '/freemodels-router-state'
    const REFRESH_MS = 1000

    const zh = {
      '模型路由': '模型路由',
      '当前轮到': '当前轮到',
      '正在尝试': '正在尝试',
      '正在生成': '正在生成',
      '上次成功': '上次成功',
      '下一位 · 等待请求': '下一位 · 等待请求',
      '第 {n} 次尝试': '第 {n} 次尝试',
      '{n} 个请求进行中': '{n} 个请求进行中',
      '免费优先': '免费优先',
      '仅按指标排序': '仅按指标排序',
      '上下文窗口越大越优先': '上下文窗口越大越优先',
      '参数规模越大越优先': '参数规模越大越优先',
      '参数与上下文越大越优先': '参数优先 · 上下文次之 · 全局降序',
      '最大输出越大越优先': '最大输出越大越优先',
      '倍率越低越优先': '倍率越低越优先',
      '上下文窗口': '上下文窗口',
      '参数规模': '参数规模',
      '参数与上下文': '参数 / 上下文',
      '最大输出': '最大输出',
      '倍率': '倍率',
      '路由候选顺序': '路由候选顺序',
      '最多 {n} 位 · 逐位尝试至成功': '最多 {n} 位 · 逐位尝试至成功',
      '模型池正在刷新…': '模型池正在刷新…',
      '当前没有可用候选': '当前没有可用候选',
      '正在读取路由状态…': '正在读取路由状态…',
      '路由状态暂不可用': '路由状态暂不可用',
      '当前': '当前',
      '免费': '免费',
      '计费': '计费',
      '已验证': '已验证',
      '候补': '候补',
      '展开全部 {n} 个模型排序': '展开全部 {n} 个模型排序',
      '收起完整排序': '收起完整排序',
      '模型池基础排序（{n} 个模型）': '模型池基础排序（{n} 个模型）',
      '灰色行表示当前未进入候选链；候补表示超出本轮尝试上限。': '灰色行表示当前未进入候选链；候补表示超出本轮尝试上限。',
      '标注': '编辑标注',
      '收起': '收起',
      '手动免费': '手动免费',
      '手动计费': '手动计费',
      '优先级 {n}': '优先级 {n}',
      '额度用完': '额度用完',
      '冷却中': '冷却中',
      '失效': '失效',
      '重新激活': '重新激活',
      '免费标注': '免费标注',
      '自动': '自动',
      '优先级': '优先级',
      '保存': '保存',
      '清除': '清除',
      '数字越小越靠前': '数字越小越靠前',
      '优先级必须是正整数': '优先级必须是正整数',
      '标注会立即生效并持久化；优先级数字越小越靠前。': '标注会立即生效并持久化；优先级数字越小越靠前。',
      '重新激活会清除该模型的冷却、额度与失效记录，恢复其原有优先级。': '重新激活会清除该模型的冷却、额度与失效记录，恢复其原有优先级。',
      '操作失败：{msg}': '操作失败：{msg}',
    }

    const en = {
      '模型路由': 'Model routing',
      '当前轮到': 'Current model',
      '正在尝试': 'Trying',
      '正在生成': 'Generating',
      '上次成功': 'Last served',
      '下一位 · 等待请求': 'Next up · waiting for a request',
      '第 {n} 次尝试': 'Attempt {n}',
      '{n} 个请求进行中': '{n} requests in flight',
      '免费优先': 'Free first',
      '仅按指标排序': 'Metric order only',
      '上下文窗口越大越优先': 'larger context window first',
      '参数规模越大越优先': 'larger parameter count first',
      '参数与上下文越大越优先': 'parameters first, context next · global descending',
      '最大输出越大越优先': 'larger output limit first',
      '倍率越低越优先': 'lower multiplier first',
      '上下文窗口': 'Context window',
      '参数规模': 'Parameters',
      '参数与上下文': 'Params / Context',
      '最大输出': 'Max output',
      '倍率': 'Multiplier',
      '路由候选顺序': 'Route candidate order',
      '最多 {n} 位 · 逐位尝试至成功': 'Up to {n} · tried in order until one succeeds',
      '模型池正在刷新…': 'Refreshing the model pool…',
      '当前没有可用候选': 'No candidate is currently available',
      '正在读取路由状态…': 'Reading routing state…',
      '路由状态暂不可用': 'Routing state unavailable',
      '当前': 'Now',
      '免费': 'Free',
      '计费': 'Paid',
      '已验证': 'Verified',
      '候补': 'Standby',
      '展开全部 {n} 个模型排序': 'Show full ranking of {n} models',
      '收起完整排序': 'Hide full ranking',
      '模型池基础排序（{n} 个模型）': 'Model-pool base ranking ({n} models)',
      '灰色行表示当前未进入候选链；候补表示超出本轮尝试上限。': 'Dimmed rows are outside the current candidate chain; Standby means beyond this round’s attempt cap.',
      '标注': 'Edit',
      '收起': 'Done',
      '手动免费': 'Manual free',
      '手动计费': 'Manual paid',
      '优先级 {n}': 'Priority {n}',
      '额度用完': 'Quota exhausted',
      '冷却中': 'Cooling down',
      '失效': 'Unavailable',
      '重新激活': 'Reactivate',
      '免费标注': 'Free tag',
      '自动': 'Auto',
      '优先级': 'Priority',
      '保存': 'Save',
      '清除': 'Clear',
      '数字越小越靠前': 'Lower runs first',
      '优先级必须是正整数': 'Priority must be a positive integer',
      '标注会立即生效并持久化；优先级数字越小越靠前。': 'Annotations apply immediately and persist; lower priority numbers run first.',
      '重新激活会清除该模型的冷却、额度与失效记录，恢复其原有优先级。': 'Reactivate clears this model’s cooldown, quota and failure records and restores its existing priority.',
      '操作失败：{msg}': 'Action failed: {msg}',
    }

    const METRIC_KEY = {
      paramsAndContext: '参数与上下文',
      contextWindow: '上下文窗口',
      parameterCount: '参数规模',
      maxOutputTokens: '最大输出',
      multiplier: '倍率',
    }

    const SORT_KEY = {
      paramsAndContext: '参数与上下文越大越优先',
      contextWindow: '上下文窗口越大越优先',
      parameterCount: '参数规模越大越优先',
      maxOutputTokens: '最大输出越大越优先',
      multiplier: '倍率越低越优先',
    }

    const STATE_KEY = {
      trying: '正在尝试',
      serving: '正在生成',
      'last-served': '上次成功',
      'next-up': '下一位 · 等待请求',
    }

    const BLOCK_KEY = {
      quota: '额度用完',
      cooldown: '冷却中',
      unavailable: '失效',
    }

    /** Substitute {name} placeholders without relying on locale interpolation. */
    function fill(text, params) {
      let out = String(text)
      if (params) {
        for (const key of Object.keys(params)) out = out.replace('{' + key + '}', String(params[key]))
      }
      return out
    }

    function describeSort(t, sort) {
      if (!sort) return ''
      const parts = [sort.freeFirst ? t('免费优先') : t('仅按指标排序')]
      parts.push(t(SORT_KEY[sort.field] || sort.field))
      return parts.join(' · ')
    }

    function metricLabel(t, field, value) {
      if (value === undefined || value === null || value === '') return ''
      return t(METRIC_KEY[field] || field) + ' ' + value
    }

    const css = `
.fmr-panel{
  --fmr-accent: var(--dsw-alias-brand-primary,#58a6ff);
  --fmr-good: var(--dsw-alias-state-success-primary,#22c55e);
  --fmr-warn: var(--dsw-alias-state-warn-label,#f59e0b);
  --fmr-state: var(--fmr-accent);
  box-sizing:border-box;
  width:100%;
  margin-top:10px;
  padding:12px 14px;
  border-radius:10px;
  border:1px solid color-mix(in srgb,currentColor 12%,transparent);
  background:color-mix(in srgb,currentColor 3%,transparent);
  display:flex;
  flex-direction:column;
  gap:10px;
  font-size:12px;
  line-height:1.45;
  text-align:left;
  color:inherit;
}
.fmr-panel *,.fmr-panel *::before,.fmr-panel *::after{box-sizing:border-box}
.fmr-header{display:flex;align-items:center;justify-content:space-between;gap:6px 12px;flex-wrap:wrap;min-width:0}
.fmr-heading{display:flex;align-items:center;gap:7px;flex:none;font-size:13px;font-weight:600;letter-spacing:.01em}
.fmr-title-dot{width:6px;height:6px;border-radius:50%;background:var(--fmr-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--fmr-accent) 18%,transparent);flex:none}
.fmr-concurrency{font-size:10.5px;font-weight:550;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--fmr-accent) 14%,transparent);color:var(--fmr-accent);white-space:nowrap}
.fmr-sort{font-size:11px;opacity:.66;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmr-current{
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  padding:10px 12px;border-radius:9px;min-width:0;
  border:1px solid color-mix(in srgb,var(--fmr-state) 34%,transparent);
  background:linear-gradient(110deg,color-mix(in srgb,var(--fmr-state) 13%,transparent),color-mix(in srgb,var(--fmr-state) 4%,transparent));
  transition:border-color .25s ease,background .25s ease;
}
.fmr-current.is-trying{--fmr-state:var(--fmr-warn)}
.fmr-current.is-serving{--fmr-state:var(--fmr-good)}
.fmr-current.is-last-served{--fmr-state:var(--fmr-good)}
.fmr-current.is-next-up{--fmr-state:var(--fmr-accent)}
.fmr-current-main{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 auto}
.fmr-current-caption{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;font-weight:650;letter-spacing:.04em;color:var(--fmr-state)}
.fmr-attempt{font-weight:500;letter-spacing:0;opacity:.78}
.fmr-current-id{display:flex;align-items:center;gap:6px;min-width:0;font-size:15px;font-weight:650;line-height:1.35;min-height:20px}
.fmr-beacon{width:8px;height:8px;border-radius:50%;background:var(--fmr-state);box-shadow:0 0 0 3px color-mix(in srgb,var(--fmr-state) 18%,transparent);flex:none}
.fmr-current.is-live .fmr-beacon{animation:fmr-pulse 1.4s ease-in-out infinite}
.fmr-current-provider{opacity:.84;white-space:nowrap;max-width:45%;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}
.fmr-current-model{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace);font-size:.93em;letter-spacing:-.01em}
.fmr-sep{opacity:.35;flex:none;font-weight:400}
.fmr-current-side{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex:none;text-align:right}
.fmr-state{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:650;line-height:1.45;white-space:nowrap;color:var(--fmr-state);background:color-mix(in srgb,var(--fmr-state) 14%,transparent);border:1px solid color-mix(in srgb,var(--fmr-state) 28%,transparent)}
.fmr-current-metric{font-size:11px;opacity:.66;white-space:nowrap}
.fmr-section{display:flex;flex-direction:column;gap:6px;min-width:0}
.fmr-section-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px 10px;flex-wrap:wrap}
.fmr-section-title{font-size:12px;font-weight:600}
.fmr-section-hint{font-size:11px;opacity:.58}
.fmr-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px;min-width:0}
.fmr-row{display:flex;align-items:center;gap:8px;padding:5px 7px;border-radius:7px;min-width:0;border:1px solid transparent;transition:background .2s ease,border-color .2s ease}
.fmr-row.is-current{background:color-mix(in srgb,var(--fmr-accent) 11%,transparent);border-color:color-mix(in srgb,var(--fmr-accent) 30%,transparent)}
.fmr-row.is-blocked{opacity:.46}
.fmr-rank{flex:none;min-width:25px;height:22px;padding:0 4px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;background:color-mix(in srgb,currentColor 7%,transparent);opacity:.8}
.fmr-row.is-current .fmr-rank{background:var(--fmr-accent);color:var(--dsw-alias-bg-overlay,#101419);opacity:1;font-weight:700}
.fmr-identity{display:flex;align-items:center;gap:5px;min-width:0;flex:1 1 auto}
.fmr-row-provider{font-size:11.5px;opacity:.7;white-space:nowrap;max-width:44%;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}
.fmr-row-model{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace);font-size:11.5px;font-weight:550;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fmr-row.is-current .fmr-row-model{font-weight:650}
.fmr-tags{display:flex;align-items:center;gap:5px;flex:none;white-space:nowrap}
.fmr-pill{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1;border:1px solid transparent;white-space:nowrap}
.fmr-pill.is-current{color:var(--fmr-accent);background:color-mix(in srgb,var(--fmr-accent) 15%,transparent);border-color:color-mix(in srgb,var(--fmr-accent) 32%,transparent)}
.fmr-pill.is-free{color:var(--fmr-good);background:color-mix(in srgb,var(--fmr-good) 13%,transparent);border-color:color-mix(in srgb,var(--fmr-good) 28%,transparent)}
.fmr-pill.is-paid{opacity:.62;background:color-mix(in srgb,currentColor 7%,transparent);border-color:color-mix(in srgb,currentColor 11%,transparent)}
.fmr-pill.is-verified{color:var(--fmr-accent);background:color-mix(in srgb,var(--fmr-accent) 11%,transparent);border-color:color-mix(in srgb,var(--fmr-accent) 24%,transparent)}
.fmr-pill.is-standby{opacity:.7;background:color-mix(in srgb,currentColor 7%,transparent);border-color:color-mix(in srgb,currentColor 11%,transparent)}
.fmr-metric{font-size:11px;opacity:.66;font-variant-numeric:tabular-nums;margin-left:2px}
.fmr-row.is-current .fmr-metric{opacity:.82}
.fmr-pill.is-manual{color:var(--fmr-accent);background:color-mix(in srgb,var(--fmr-accent) 12%,transparent);border-color:color-mix(in srgb,var(--fmr-warn) 36%,transparent)}
.fmr-pill.is-blocked{color:var(--fmr-warn);background:color-mix(in srgb,var(--fmr-warn) 13%,transparent);border-color:color-mix(in srgb,var(--fmr-warn) 30%,transparent)}
.fmr-btn{appearance:none;border:1px solid color-mix(in srgb,currentColor 18%,transparent);background:color-mix(in srgb,currentColor 5%,transparent);color:inherit;font:inherit;font-size:10.5px;font-weight:600;line-height:1.5;padding:1px 7px;border-radius:6px;cursor:pointer;white-space:nowrap}
.fmr-btn:hover:not(:disabled){border-color:var(--fmr-accent);color:var(--fmr-accent)}
.fmr-btn:focus-visible{outline:2px solid var(--fmr-accent);outline-offset:1px}
.fmr-btn:disabled{opacity:.5;cursor:default}
.fmr-btn.is-primary{color:var(--fmr-accent);border-color:color-mix(in srgb,var(--fmr-accent) 40%,transparent);background:color-mix(in srgb,var(--fmr-accent) 12%,transparent)}
.fmr-btn.is-active{color:var(--dsw-alias-bg-overlay,#101419);background:var(--fmr-accent);border-color:var(--fmr-accent)}
.fmr-row.is-editing{flex-wrap:wrap}
.fmr-editor{flex:1 0 100%;display:flex;flex-direction:column;gap:6px;padding:7px 6px 5px;margin-top:3px;border-top:1px dashed color-mix(in srgb,currentColor 14%,transparent)}
.fmr-editor-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.fmr-editor-label{font-size:11px;opacity:.7;min-width:52px}
.fmr-seg{display:inline-flex;gap:4px;flex-wrap:wrap}
.fmr-input{width:74px;padding:2px 6px;border-radius:6px;border:1px solid color-mix(in srgb,currentColor 20%,transparent);background:transparent;color:inherit;font:inherit;font-size:11px}
.fmr-input:focus-visible{outline:2px solid var(--fmr-accent);outline-offset:1px}
.fmr-editor-hint{font-size:10.5px;opacity:.55;line-height:1.5}
.fmr-error{font-size:11px;color:var(--fmr-warn)}
.fmr-placeholder{padding:6px 2px;font-size:12px;opacity:.62}
.fmr-empty{padding:8px 10px;border-radius:7px;border:1px dashed color-mix(in srgb,currentColor 16%,transparent);font-size:11.5px;opacity:.66}
.fmr-toggle{align-self:flex-start;display:inline-flex;align-items:center;gap:5px;padding:3px 2px;margin:0;border:0;background:none;color:var(--fmr-accent);font:inherit;font-size:11.5px;font-weight:550;line-height:1.5;cursor:pointer;border-radius:4px}
.fmr-toggle:hover{text-decoration:underline}
.fmr-toggle:focus-visible{outline:2px solid var(--fmr-accent);outline-offset:2px}
.fmr-chevron{display:inline-block;font-size:10px;line-height:1;transition:transform .15s ease}
.fmr-toggle[aria-expanded="true"] .fmr-chevron{transform:rotate(180deg)}
.fmr-ranked{display:flex;flex-direction:column;gap:6px;min-width:0}
.fmr-ranked-head{font-size:11px;font-weight:600;opacity:.72;letter-spacing:.01em}
.fmr-ranked-list{max-height:308px;overflow-y:auto;overscroll-behavior:contain;padding-right:4px;scrollbar-width:thin;scrollbar-color:color-mix(in srgb,currentColor 24%,transparent) transparent}
.fmr-ranked-list::-webkit-scrollbar{width:6px}
.fmr-ranked-list::-webkit-scrollbar-thumb{background:color-mix(in srgb,currentColor 24%,transparent);border-radius:999px}
.fmr-ranked-list::-webkit-scrollbar-track{background:transparent}
.fmr-legend{font-size:10.5px;line-height:1.5;opacity:.5}
@keyframes fmr-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.78)}}
@media (prefers-reduced-motion:reduce){
  .fmr-current.is-live .fmr-beacon{animation:none}
  .fmr-current,.fmr-row,.fmr-chevron{transition:none}
}
@media (max-width:560px){
  .fmr-current{flex-wrap:wrap}
  .fmr-current-side{align-items:flex-start;text-align:left;flex-direction:row;flex-wrap:wrap;gap:8px}
  .fmr-row{flex-wrap:wrap}
  .fmr-tags{margin-left:33px}
}
`

    function RoutingPanel({ rpcCall, t }) {
      const [state, setState] = useState({ loading: true, data: null, error: null })
      const [expanded, setExpanded] = useState(false)
      const [editingKey, setEditingKey] = useState(null)
      const [priorityDraft, setPriorityDraft] = useState('')
      const [action, setAction] = useState({ key: null, busy: false, error: null })

      const keyOf = (row) => String(row.provider) + '\u0000' + String(row.model)

      const reloadNow = async () => {
        try {
          const result = await rpcCall('get', {})
          if (result && result.ok === true) {
            setState({ loading: false, data: result.value, error: null })
            return
          }
          const message = result && result.error && result.error.message ? String(result.error.message) : 'RPC failed'
          setState((prev) => ({ loading: false, data: prev.data, error: message }))
        } catch (error) {
          const message = error && error.message ? String(error.message) : String(error)
          setState((prev) => ({ loading: false, data: prev.data, error: message }))
        }
      }

      const runAction = async (key, endpoint, payload) => {
        setAction({ key, busy: true, error: null })
        try {
          const result = await rpcCall(endpoint, payload)
          if (result && result.ok === true) {
            await reloadNow()
            setAction({ key, busy: false, error: null })
            return true
          }
          const message = result && result.error && result.error.message ? String(result.error.message) : 'RPC failed'
          setAction({ key, busy: false, error: String(message) })
          return false
        } catch (error) {
          const message = error && error.message ? String(error.message) : String(error)
          setAction({ key, busy: false, error: String(message) })
          return false
        }
      }

      const annotate = (row, patch) => runAction(keyOf(row), 'annotate', { provider: row.provider, model: row.model, ...patch })
      const reactivate = (row) => runAction(keyOf(row), 'reactivate', { provider: row.provider, model: row.model })

      const toggleEdit = (row) => {
        const key = keyOf(row)
        if (editingKey === key) {
          setEditingKey(null)
          return
        }
        setEditingKey(key)
        const annotation = row.annotation || {}
        setPriorityDraft(annotation.priority !== undefined && annotation.priority !== null ? String(annotation.priority) : '')
        setAction({ key, busy: false, error: null })
      }

      const savePriority = (row) => {
        const key = keyOf(row)
        const trimmed = String(priorityDraft || '').trim()
        if (!/^[1-9]\d*$/.test(trimmed)) {
          setAction({ key, busy: false, error: t('优先级必须是正整数') })
          return
        }
        annotate(row, { priority: Number(trimmed) })
      }

      useEffect(() => {
        let alive = true
        let timer = null
        const poll = async () => {
          try {
            const result = await rpcCall('get', {})
            if (!alive) return
            if (result && result.ok === true) {
              setState({ loading: false, data: result.value, error: null })
            } else {
              const message = result && result.error && result.error.message ? String(result.error.message) : 'RPC failed'
              setState((prev) => ({ loading: false, data: prev.data, error: message }))
            }
          } catch (error) {
            if (!alive) return
            const message = error && error.message ? String(error.message) : String(error)
            setState((prev) => ({ loading: false, data: prev.data, error: message }))
          } finally {
            if (alive) timer = setTimeout(poll, REFRESH_MS)
          }
        }
        poll()
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
        }
      }, [rpcCall])

      const data = state.data
      if (!data) {
        const text = state.loading ? t('正在读取路由状态…') : t('路由状态暂不可用') + (state.error ? '：' + state.error : '')
        return h('section', { className: 'fmr-panel', 'data-freemodels-routing': '1', 'aria-label': t('模型路由') },
          h('div', { className: 'fmr-placeholder' }, text),
        )
      }

      const current = data.current || null
      const sort = data.sort || {}
      const queue = Array.isArray(data.queue) ? data.queue : []
      const ranked = Array.isArray(data.ranked) ? data.ranked : []
      const activeCount = data.activity && Number(data.activity.activeCount) > 0 ? data.activity.activeCount : 0

      const isCurrent = (row) => current !== null && current.provider === row.provider && current.model === row.model

      const renderQueueRow = (row) => {
        const currentRow = isCurrent(row)
        const className = 'fmr-row' + (currentRow ? ' is-current' : '') + (currentRow && current.active ? ' is-live' : '')
        return h('li', { key: 'q-' + row.provider + '/' + row.model, className },
          h('span', { className: 'fmr-rank' }, String(row.position).padStart(2, '0')),
          h('span', { className: 'fmr-identity' },
            h('span', { className: 'fmr-row-provider' }, row.provider),
            h('span', { className: 'fmr-sep' }, '/'),
            h('span', { className: 'fmr-row-model', title: row.name && row.name !== row.model ? row.name : undefined }, row.model),
          ),
          h('span', { className: 'fmr-tags' },
            currentRow ? h('span', { className: 'fmr-pill is-current' }, t('当前')) : null,
            h('span', { className: 'fmr-pill ' + (row.isFree ? 'is-free' : 'is-paid') }, row.isFree ? t('免费') : t('计费')),
            row.annotation && row.annotation.isFree === true ? h('span', { className: 'fmr-pill is-manual' }, t('手动免费')) : null,
            row.annotation && row.annotation.isFree === false ? h('span', { className: 'fmr-pill is-manual' }, t('手动计费')) : null,
            row.annotation && row.annotation.priority !== undefined && row.annotation.priority !== null
              ? h('span', { className: 'fmr-pill is-manual' }, fill(t('优先级 {n}'), { n: row.annotation.priority })) : null,
            row.available ? h('span', { className: 'fmr-pill is-verified' }, t('已验证')) : null,
            row.metricText ? h('span', { className: 'fmr-metric' }, metricLabel(t, sort.field, row.metricText)) : null,
          ),
        )
      }

      const renderRankRow = (row) => {
        const currentRow = isCurrent(row)
        const standby = row.eligible === true && row.inQueue !== true
        const annotation = row.annotation || {}
        const key = keyOf(row)
        const editing = editingKey === key
        const busy = action.busy && action.key === key
        const error = action.error && action.key === key ? action.error : null
        const blockedReason = typeof row.blockedReason === 'string' ? row.blockedReason : null
        const canReactivate = blockedReason === 'quota' || blockedReason === 'cooldown' || blockedReason === 'unavailable'
        const className = 'fmr-row' + (currentRow ? ' is-current' : '') + (row.eligible === true ? '' : ' is-blocked') + (editing ? ' is-editing' : '')
        return h('li', { key: 'r-' + row.provider + '/' + row.model, className },
          h('span', { className: 'fmr-rank' }, String(row.rank).padStart(2, '0')),
          h('span', { className: 'fmr-identity' },
            h('span', { className: 'fmr-row-provider' }, row.provider),
            h('span', { className: 'fmr-sep' }, '/'),
            h('span', { className: 'fmr-row-model', title: row.name && row.name !== row.model ? row.name : undefined }, row.model),
          ),
          h('span', { className: 'fmr-tags' },
            currentRow ? h('span', { className: 'fmr-pill is-current' }, t('当前')) : null,
            h('span', { className: 'fmr-pill ' + (row.isFree ? 'is-free' : 'is-paid') }, row.isFree ? t('免费') : t('计费')),
            annotation.isFree === true ? h('span', { className: 'fmr-pill is-manual' }, t('手动免费')) : null,
            annotation.isFree === false ? h('span', { className: 'fmr-pill is-manual' }, t('手动计费')) : null,
            annotation.priority !== undefined && annotation.priority !== null
              ? h('span', { className: 'fmr-pill is-manual' }, fill(t('优先级 {n}'), { n: annotation.priority })) : null,
            blockedReason && BLOCK_KEY[blockedReason]
              ? h('span', { className: 'fmr-pill is-blocked' }, t(BLOCK_KEY[blockedReason])) : null,
            standby ? h('span', { className: 'fmr-pill is-standby' }, t('候补')) : null,
            row.metricText ? h('span', { className: 'fmr-metric' }, metricLabel(t, sort.field, row.metricText)) : null,
            canReactivate ? h('button', {
              type: 'button',
              className: 'fmr-btn is-primary',
              disabled: busy,
              title: t('重新激活会清除该模型的冷却、额度与失效记录，恢复其原有优先级。'),
              onClick: () => reactivate(row),
            }, t('重新激活')) : null,
            h('button', {
              type: 'button',
              className: 'fmr-btn' + (editing ? ' is-active' : ''),
              'aria-expanded': editing ? 'true' : 'false',
              onClick: () => toggleEdit(row),
            }, editing ? t('收起') : t('标注')),
          ),
          editing ? h('div', { className: 'fmr-editor' },
            h('div', { className: 'fmr-editor-row' },
              h('span', { className: 'fmr-editor-label' }, t('免费标注')),
              h('div', { className: 'fmr-seg' },
                h('button', {
                  type: 'button',
                  disabled: busy,
                  className: 'fmr-btn' + (annotation.isFree === undefined ? ' is-active' : ''),
                  onClick: () => annotate(row, { isFree: null }),
                }, t('自动')),
                h('button', {
                  type: 'button',
                  disabled: busy,
                  className: 'fmr-btn' + (annotation.isFree === true ? ' is-active' : ''),
                  onClick: () => annotate(row, { isFree: true }),
                }, t('免费')),
                h('button', {
                  type: 'button',
                  disabled: busy,
                  className: 'fmr-btn' + (annotation.isFree === false ? ' is-active' : ''),
                  onClick: () => annotate(row, { isFree: false }),
                }, t('计费')),
              ),
            ),
            h('div', { className: 'fmr-editor-row' },
              h('span', { className: 'fmr-editor-label' }, t('优先级')),
              h('input', {
                type: 'number',
                min: 1,
                step: 1,
                value: priorityDraft,
                placeholder: t('数字越小越靠前'),
                'aria-label': t('优先级'),
                className: 'fmr-input',
                onChange: (event) => setPriorityDraft(event.target.value),
                onKeyDown: (event) => { if (event.key === 'Enter') savePriority(row) },
              }),
              h('button', {
                type: 'button',
                disabled: busy,
                className: 'fmr-btn is-primary',
                onClick: () => savePriority(row),
              }, t('保存')),
              annotation.priority !== undefined && annotation.priority !== null
                ? h('button', {
                    type: 'button',
                    disabled: busy,
                    className: 'fmr-btn',
                    onClick: () => annotate(row, { priority: null }),
                  }, t('清除'))
                : null,
            ),
            error ? h('div', { className: 'fmr-error' }, fill(t('操作失败：{msg}'), { msg: error })) : null,
            h('div', { className: 'fmr-editor-hint' }, t('标注会立即生效并持久化；优先级数字越小越靠前。')),
          ) : null,
        )
      }

      const stateKey = current ? (STATE_KEY[current.state] || '下一位 · 等待请求') : ''
      const currentMetric = current && current.metricText ? metricLabel(t, sort.field, current.metricText) : ''
      const currentTitle = current && current.name && current.name !== current.model ? current.name : undefined

      return h('section', { className: 'fmr-panel', 'data-freemodels-routing': '1', 'aria-label': t('模型路由') },
        h('div', { className: 'fmr-header' },
          h('div', { className: 'fmr-heading' },
            h('span', { className: 'fmr-title-dot', 'aria-hidden': 'true' }),
            h('span', null, t('模型路由')),
            activeCount > 1 ? h('span', { className: 'fmr-concurrency' }, fill(t('{n} 个请求进行中'), { n: activeCount })) : null,
          ),
          h('div', { className: 'fmr-sort', title: describeSort(t, sort) }, describeSort(t, sort)),
        ),
        current ? h('div', { className: 'fmr-current is-' + current.state + (current.active ? ' is-live' : ''), 'data-state': current.state },
          h('div', { className: 'fmr-current-main' },
            h('div', { className: 'fmr-current-caption' },
              h('span', null, t('当前轮到')),
              current.origin === 'active' && current.attemptOrdinal > 1
                ? h('span', { className: 'fmr-attempt' }, fill(t('第 {n} 次尝试'), { n: current.attemptOrdinal }))
                : null,
            ),
            h('div', { className: 'fmr-current-id', title: currentTitle },
              h('span', { className: 'fmr-beacon', 'aria-hidden': 'true' }),
              h('span', { className: 'fmr-current-provider' }, current.provider),
              h('span', { className: 'fmr-sep' }, '/'),
              h('span', { className: 'fmr-current-model' }, current.model),
            ),
          ),
          h('div', { className: 'fmr-current-side' },
            h('span', { className: 'fmr-state' }, t(stateKey)),
            currentMetric ? h('span', { className: 'fmr-current-metric' }, currentMetric) : null,
          ),
        ) : null,
        h('div', { className: 'fmr-section' },
          h('div', { className: 'fmr-section-head' },
            h('span', { className: 'fmr-section-title' }, t('路由候选顺序')),
            h('span', { className: 'fmr-section-hint' }, fill(t('最多 {n} 位 · 逐位尝试至成功'), { n: sort.maxChainLength })),
          ),
          queue.length > 0
            ? h('ol', { className: 'fmr-list', 'aria-label': t('路由候选顺序') }, queue.map(renderQueueRow))
            : h('div', { className: 'fmr-empty' }, data.pool && data.pool.refreshing ? t('模型池正在刷新…') : t('当前没有可用候选')),
        ),
        ranked.length > 0 ? h(React.Fragment, null,
          h('button', {
            type: 'button',
            className: 'fmr-toggle',
            'aria-expanded': expanded ? 'true' : 'false',
            onClick: () => setExpanded((value) => !value),
          },
            h('span', { className: 'fmr-chevron', 'aria-hidden': 'true' }, '▼'),
            h('span', null, expanded ? t('收起完整排序') : fill(t('展开全部 {n} 个模型排序'), { n: ranked.length })),
          ),
          expanded ? h('div', { className: 'fmr-ranked' },
            h('div', { className: 'fmr-ranked-head' }, fill(t('模型池基础排序（{n} 个模型）'), { n: ranked.length })),
            h('ol', { className: 'fmr-list fmr-ranked-list', 'aria-label': fill(t('模型池基础排序（{n} 个模型）'), { n: ranked.length }) }, ranked.map(renderRankRow)),
            h('div', { className: 'fmr-legend' }, t('灰色行表示当前未进入候选链；候补表示超出本轮尝试上限。')),
          ) : null,
        ) : null,
      )
    }

    return {
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'freemodels-router.routing.locale')
        ctx.effect(() => {
          const styleElement = document.createElement('style')
          styleElement.setAttribute('data-freemodels-router', 'routing-panel')
          styleElement.textContent = css
          document.head.appendChild(styleElement)
          return () => styleElement.remove()
        }, 'freemodels-router.routing.styles')

        const t = ctx.locale.bind(NS)
        const rpcCall = (endpoint, payload) => ctx.connection.rpc.call(RPC_CHANNEL, endpoint, payload)

        // Like other client plugins, let slots.inject own its fiber cleanup:
        // it returns no effect for ctx.effect to collect.
        ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
          name: 'settings.models.provider-card',
          id: 'freemodels-router-routing',
          key: 'dsh-freemodels-router',
          locale: NS,
          inject: () => ({ rpcCall, t }),
        }, RoutingPanel))
      },
    }
  },
})
