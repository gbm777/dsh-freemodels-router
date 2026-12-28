# Changelog

## 4.1.1 (local fork)

- fix(model-pool): a non-force `refresh()` arriving while another refresh is in flight no longer
  advances the generation counter before returning early. That early return used to invalidate the
  in-flight refresh, which then skipped publishing and never cleared `refreshing`, freezing the
  model pool snapshot (e.g. WorkBuddy models missing from Freemodels Auto).
- fix(model-pool): an ignored concurrent refresh now sets a pending flag so the in-flight refresh
  starts one follow-up walk on completion; catalog updates announced mid-walk are no longer lost.
- fix(model-pool): `scheduleRefresh({ delay: 0 })` clears the debounce timer handle to null after
  cancelling it.
- test: `node --test test/*.test.js` regression coverage (ignored concurrent refresh, follow-up
  coalescing, forced refresh precedence, recovery after ignored call).
