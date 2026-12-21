/**
 * RoutingActivity — live, read-only telemetry for the model-library panel.
 *
 * The adapter owns the routing decisions; this class only records them so the
 * browser can answer two questions without ever entering the request path:
 *   1. which model is being tried / generating right now, and
 *   2. which model last finished a request successfully.
 *
 * It is deliberately tiny and dependency-free. Every transition is defensive:
 * telemetry must never be able to break a completion or a failover.
 *
 * State model:
 *   run.phase      trying → serving → served
 *                         ↘ exhausted | aborted | failed | interrupted
 *   attempt.phase  trying → serving → served
 *                         ↘ failed | aborted | interrupted
 *
 * `current()` prefers a live run (the one updated most recently when several
 * sessions overlap). With no live run it returns the last successfully served
 * model, which is also the sticky candidate the next request will try first.
 * Before any successful request it returns undefined; the view then falls back
 * to the top-ranked candidate ("next up").
 *
 * @module dsh-freemodels-router/routing-activity
 */

export class RoutingActivity {
  constructor({ now = Date.now } = {}) {
    this.now = now
    this.nextRunId = 1
    /** Live runs only. */
    this.runs = new Map()
    /** Most recently finished run (any terminal outcome). */
    this.last = undefined
  }

  beginRun({ sessionKey, requestedModel } = {}) {
    const at = this.now()
    const run = {
      id: this.nextRunId++,
      sessionKey: sessionKey === undefined || sessionKey === null ? 'default' : String(sessionKey),
      requestedModel: requestedModel === undefined ? undefined : String(requestedModel),
      phase: 'trying',
      startedAt: at,
      updatedAt: at,
      finishedAt: undefined,
      attempts: [],
      currentAttempt: undefined,
    }
    this.runs.set(run.id, run)
    return run
  }

  beginAttempt(run, candidate) {
    const at = this.now()
    const attempt = {
      ordinal: run.attempts.length + 1,
      provider: String(candidate?.provider ?? ''),
      model: String(candidate?.model ?? ''),
      name: typeof candidate?.name === 'string' && candidate.name.length > 0 ? candidate.name : undefined,
      isFree: candidate?.isFree === true,
      phase: 'trying',
      startedAt: at,
      servingAt: undefined,
      finishedAt: undefined,
      failure: undefined,
    }
    run.attempts.push(attempt)
    run.currentAttempt = attempt
    run.phase = 'trying'
    run.updatedAt = at
    return attempt
  }

  /** First content chunk (or a successful content-less finish) arrived. */
  markServing(run, candidate) {
    if (!run || !this.runs.has(run.id)) return
    const at = this.now()
    let attempt = run.currentAttempt
    if (!attempt || attempt.provider !== String(candidate?.provider ?? '') || attempt.model !== String(candidate?.model ?? '')) {
      attempt = this.beginAttempt(run, candidate)
    }
    if (attempt.phase !== 'serving') {
      attempt.phase = 'serving'
      attempt.servingAt = at
    }
    run.phase = 'serving'
    run.updatedAt = at
  }

  failAttempt(run, attempt, failure) {
    if (!run || !attempt) return
    const at = this.now()
    attempt.phase = 'failed'
    attempt.finishedAt = at
    attempt.failure = {
      code: String(failure?.code ?? 'UNKNOWN'),
      message: String(failure?.message ?? '').slice(0, 240),
    }
    if (run.currentAttempt === attempt) {
      run.phase = 'trying'
      run.updatedAt = at
    }
  }

  finishServed(run) {
    if (!run || !this.runs.has(run.id)) return
    const at = this.now()
    if (run.currentAttempt) {
      run.currentAttempt.phase = 'served'
      run.currentAttempt.finishedAt = at
    }
    run.phase = 'served'
    run.finishedAt = at
    run.updatedAt = at
    this.runs.delete(run.id)
    this.last = run
  }

  finishExhausted(run) {
    this.#finishUnserved(run, 'exhausted')
  }

  finishAborted(run) {
    this.#finishUnserved(run, 'aborted')
  }

  finishFailed(run) {
    this.#finishUnserved(run, 'failed')
  }

  /**
   * Defensive cleanup when a consumer abandons the async generator before a
   * terminal verdict (e.g. it calls return() mid-stream).
   */
  release(run) {
    if (!run || !this.runs.has(run.id)) return
    const at = this.now()
    const attempt = run.currentAttempt
    if (attempt && (attempt.phase === 'trying' || attempt.phase === 'serving')) attempt.phase = 'interrupted'
    run.phase = 'interrupted'
    run.finishedAt = at
    run.updatedAt = at
    this.runs.delete(run.id)
    this.last = run
  }

  #finishUnserved(run, phase) {
    if (!run || !this.runs.has(run.id)) return
    const at = this.now()
    if (run.currentAttempt && run.currentAttempt.phase === 'serving') {
      // A partial reply was already shown; it is no longer a retry candidate.
      run.currentAttempt.phase = phase
      run.currentAttempt.finishedAt = at
    }
    run.phase = phase
    run.finishedAt = at
    run.updatedAt = at
    this.runs.delete(run.id)
    this.last = run
  }

  /** Live run if any, otherwise the last successfully served run. */
  current() {
    let active
    for (const run of this.runs.values()) {
      if (!run.currentAttempt) continue
      if (!active || run.updatedAt >= active.updatedAt) active = run
    }
    if (active) return { origin: 'active', run: active, attempt: active.currentAttempt }
    const last = this.last
    if (last && last.phase === 'served' && last.currentAttempt) {
      return { origin: 'last-served', run: last, attempt: last.currentAttempt }
    }
    return undefined
  }

  get activeCount() {
    let count = 0
    for (const run of this.runs.values()) if (run.currentAttempt) count++
    return count
  }
}

export default RoutingActivity
