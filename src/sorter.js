/**
 * Pure, stable model sorting.
 *
 * Contract: sorting NEVER filters, hides, or rewrites identity. Every input
 * model appears exactly once in the output; paid models stay in the list,
 * just after free ones. The functions here perform no network I/O.
 *
 * Real DSH `LlmModelInfo` rows carry only provider/id/name/description/badge.
 * Adapter-specific metric fields (contextWindow, parameterCount, ...) are
 * honoured when present; otherwise conservative parsers read explicit tokens
 * out of the display name/description. Missing metrics sort last within their
 * group so the original catalog order is preserved.
 */

/**
 * Flatten any string-ish metadata value into text fragments. Some providers
 * publish localized badges as `{ en, zh }` tables (WorkBuddy does this for CN
 * promotions), so a plain `typeof text === 'string'` check is not enough.
 */
function textValues(value, out = []) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length > 0) out.push(trimmed)
  } else if (Array.isArray(value)) {
    for (const item of value) textValues(item, out)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) textValues(item, out)
  }
  return out
}

/** Does this text carry a standalone "free" token or the Chinese "免费"? */
function hasFreeToken(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  if (text.includes('免费')) return true
  return text.toLowerCase().split(/[^a-z0-9]+/).includes('free')
}

/**
 * Is this model free? Explicit rules first, then catalog-derived evidence.
 *
 * Real DSH `LlmModelInfo` rows expose no pricing fields. Providers still
 * advertise zero-cost models through the fields they do publish:
 * - WorkBuddy appends the credit multiplier to the display name: "Hy4 flash · x0.00".
 * - Its promotion badge may be a localized `{ en, zh }` table ("限时免费").
 * - Some catalogs use an id suffix such as "hy4flash-free".
 * Those are the same facts a user sees in the model picker, so relying on
 * them keeps auto-routing aligned with what is actually free right now.
 */
export function isFreeModel(model) {
  if (!model || typeof model !== 'object') return false
  if (model.pricing === 'free' || model.pricing === 'FREE') return true
  if (model.pricing && typeof model.pricing === 'object') {
    // { prompt: 0, completion: 0 } / { input: 0, output: 0 } => free
    const nums = ['prompt', 'completion', 'input', 'output', 'price', 'cost']
      .map(k => model.pricing[k])
      .filter(v => typeof v === 'number')
    if (nums.length > 0 && nums.every(v => v === 0)) return true
  }
  if (finiteOrUndefined(model.multiplier) === 0) return true
  if (model.isFree === true || model.free === true) return true

  const nameTexts = textValues(model.name)
  const badgeTexts = textValues(model.badge?.text)
  const allTexts = [...nameTexts, ...textValues(model.description), ...badgeTexts]
  // Display names like "Hy4 flash · x0.00" / "Hy3 · x0.00" mean zero credits.
  if (parseMultiplierFromText(allTexts.join(' ')) === 0) return true

  const id = typeof model.id === 'string' ? model.id : ''
  if (hasFreeToken(id) || nameTexts.some(hasFreeToken)) return true
  if (Array.isArray(model.tags) && model.tags.some(tag => hasFreeToken(tag))) return true
  if (badgeTexts.some(hasFreeToken)) return true
  return false
}

function finiteOrUndefined(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/** Parse "128K" / "1M" / "200k" style context lengths from text. */
function parseContextFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  const m = /(\d+(?:\.\d+)?)\s*([km])\b[^.\n]{0,24}\bcontext\b/i.exec(text)
    || /\bcontext(?:\s+(?:window|length|size))?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*([km])\b/i.exec(text)
  if (!m) return undefined
  const n = Number(m[1])
  const unit = m[2].toLowerCase()
  return Math.round(n * (unit === 'm' ? 1_000_000 : 1_000))
}

/** Parse "550B" / "7b" style parameter counts from text, in billions. */
function parseParamsFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  const m = /(\d+(?:\.\d+)?)\s*([bB])\b/.exec(text)
  if (!m) return undefined
  const n = Number(m[1])
  if (!Number.isFinite(n)) return undefined
  return n
}

/** Parse "x0.25" / "×0.5" multiplier from text. */
function parseMultiplierFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  // The prefix must not be part of a word ("max 128k" is not a multiplier).
  const m = /(?<![a-z0-9])[x×]\s*(\d+(?:\.\d+)?)/i.exec(text)
  if (!m) return undefined
  const n = Number(m[1])
  return Number.isFinite(n) ? n : undefined
}

/** Numeric metric for one model; undefined when unknown. */
export function metricValue(model, sortField) {
  if (!model || typeof model !== 'object') return undefined
  const text = [...textValues(model.name), ...textValues(model.description), ...textValues(model.badge?.text)].join(' ')
  switch (sortField) {
    case 'contextWindow': {
      return finiteOrUndefined(model.contextWindow)
        ?? finiteOrUndefined(model.context_window)
        ?? finiteOrUndefined(model.context?.contextWindow)
        ?? finiteOrUndefined(model.limits?.contextWindow)
        ?? parseContextFromText(text)
    }
    case 'parameterCount': {
      const explicit = finiteOrUndefined(model.parameterCount)
        ?? finiteOrUndefined(model.parameter_count)
        ?? finiteOrUndefined(model.params)
      if (explicit !== undefined) return explicit > 1e6 ? explicit / 1e9 : explicit
      return parseParamsFromText(text)
    }
    case 'maxOutputTokens': {
      return finiteOrUndefined(model.maxOutputTokens)
        ?? finiteOrUndefined(model.max_output_tokens)
        ?? finiteOrUndefined(model.limits?.maxOutputTokens)
        ?? finiteOrUndefined(model.outputTokens)
    }
    case 'multiplier': {
      const m = finiteOrUndefined(model.multiplier) ?? parseMultiplierFromText(text)
      if (m === undefined) return undefined
      // "multiplier 倒数": smaller multiplier = better = sorts earlier.
      if (m === 0) return Number.POSITIVE_INFINITY
      return 1 / m
    }
    default:
      return undefined
  }
}

/**
 * Sort a copy of `models`. Stable: original relative order breaks ties and
 * unknown metrics sort after known ones inside the same free/paid group.
 */
export function sortModels(models, config = {}) {
  const list = Array.isArray(models) ? models : []
  const sortField = config.sortField ?? 'contextWindow'
  const freeFirst = config.freeFirst !== false
  const decorated = list.map((model, index) => ({
    model,
    index,
    free: isFreeModel(model) ? 0 : 1,
    metric: metricValue(model, sortField),
  }))
  decorated.sort((a, b) => {
    if (freeFirst && a.free !== b.free) return a.free - b.free
    const am = a.metric
    const bm = b.metric
    const aKnown = am !== undefined && am !== null && !Number.isNaN(am)
    const bKnown = bm !== undefined && bm !== null && !Number.isNaN(bm)
    if (aKnown && bKnown) {
      if (am > bm) return -1
      if (am < bm) return 1
    } else if (aKnown !== bKnown) {
      return aKnown ? -1 : 1
    }
    return a.index - b.index
  })
  return decorated.map(d => d.model)
}

export default sortModels
