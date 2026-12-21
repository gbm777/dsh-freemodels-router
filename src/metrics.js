/**
 * Best-effort extraction of sort metrics from llm.resolveModelInfo output.
 *
 * The service's resolved model info nests context/output limits under
 * different keys depending on the adapter; probe the known spellings and
 * keep whatever is finite. Missing metrics are fine — they only affect
 * freemodels-internal ordering, never availability.
 */

function pickDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

export function extractMetricsShared(info) {
  if (!info || typeof info !== 'object') return undefined
  const sources = [info, info.model, info.info, info.limits, info.limit, info.context].filter(s => s && typeof s === 'object')
  const out = {}
  for (const source of sources) {
    if (out.contextWindow === undefined) {
      const v = pickDefined(source.contextWindow, source.context_window, source.contextLength, source.context)
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) out.contextWindow = v
    }
    if (out.parameterCount === undefined) {
      const v = pickDefined(source.parameterCount, source.parameter_count, source.params)
      if (typeof v === 'number' && Number.isFinite(v)) out.parameterCount = v
    }
    if (out.maxOutputTokens === undefined) {
      const v = pickDefined(source.maxOutputTokens, source.max_output_tokens, source.outputTokens, source.maxTokens)
      if (typeof v === 'number' && Number.isFinite(v)) out.maxOutputTokens = v
    }
    if (out.multiplier === undefined) {
      const v = pickDefined(source.multiplier, source.priceMultiplier, source.creditMultiplier)
      if (typeof v === 'number' && Number.isFinite(v)) out.multiplier = v
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}
