import test from 'node:test'
import assert from 'node:assert/strict'

import { createSignals } from '../src/observe.js'
import { judge, name, startWatch } from '../policies/b.js'

const NOW = 1_700_000_000_000
const SESSION = 's1'
const KEY = 'tool_error:bash'

/** Pin the wall clock for the duration of one call, then restore it. */
function withNow(now, run) {
  const real = Date.now
  Date.now = () => now
  try {
    return run()
  } finally {
    Date.now = real
  }
}

/** A clock that refuses to be read, to prove judge stays pure. */
function withBrokenClock(run) {
  const real = Date.now
  Date.now = () => {
    throw new Error('the clock must not be read here')
  }
  try {
    return run()
  } finally {
    Date.now = real
  }
}

const ROWS = [{ kind: 'tool_error', key: 'bash', count: 3, firstAt: NOW - 9_000, lastAt: NOW - 1_000, detail: 'boom' }]

/** Signals stub with the one method the policy uses. */
function signalsWith(rows = ROWS) {
  return {
    list: (sessionId) => (sessionId === SESSION ? rows : []),
  }
}

/** The previous patch's window, eight calls long by default. */
function previousPatch(extra = {}, patchExtra = {}) {
  return {
    id: 'p_001',
    status: 'active',
    ...patchExtra,
    watch: { key: KEY, startCall: 100, untilCall: 108, startCount: 1, verdict: null, ...extra },
  }
}

function stateWith(patches) {
  return { sessionId: SESSION, patches }
}

/** One call of the policy with a pinned clock and no previous window. */
function watchAt({ calls = 108, cfg = {}, state = stateWith([]), signals = signalsWith(), patch = { id: 'p_002' } } = {}) {
  return withNow(NOW, () => startWatch({ state, patch, signals, cfg, calls }))
}

const windowOf = (watch) => watch.untilCall - watch.startCall

test('exports the policy name and both seam functions', () => {
  assert.equal(name, 'b')
  assert.equal(typeof startWatch, 'function')
  assert.equal(typeof judge, 'function')
})

test('dense previous window (< 3s per call) shrinks the window to 6', () => {
  // 8 calls in 8 seconds: one second per call.
  const state = stateWith([previousPatch({ startAt: NOW - 8_000 })])
  const watch = watchAt({ state })

  assert.equal(windowOf(watch), 6)
  assert.equal(watch.startCall, 108)
  assert.equal(watch.startCount, 3)
  assert.equal(watch.key, KEY)
  assert.equal(watch.verdict, null)
  assert.equal(watch.startAt, NOW)
})

test('normal previous window keeps the base window of 8', () => {
  // 8 calls in 80 seconds: ten seconds per call.
  const state = stateWith([previousPatch({ startAt: NOW - 80_000 })])
  const watch = watchAt({ state })

  assert.equal(windowOf(watch), 8)
  assert.equal(watch.startAt, NOW)
})

test('sparse previous window (> 30s per call) grows the window to 12', () => {
  // 8 calls in 480 seconds: one minute per call.
  const state = stateWith([previousPatch({ startAt: NOW - 480_000 })])
  const watch = watchAt({ state })

  assert.equal(windowOf(watch), 12)
})

test('the 3s and 30s edges are not dense or sparse, only strict comparisons count', () => {
  const denseEdge = watchAt({ state: stateWith([previousPatch({ startAt: NOW - 24_000 })]) })
  const sparseEdge = watchAt({ state: stateWith([previousPatch({ startAt: NOW - 240_000 })]) })

  assert.equal(windowOf(denseEdge), 8, 'exactly 3s per call keeps the base window')
  assert.equal(windowOf(sparseEdge), 8, 'exactly 30s per call keeps the base window')
})

test('the first patch has no previous window, so it gets the base window', () => {
  const watch = watchAt({ state: stateWith([]) })
  assert.equal(windowOf(watch), 8)
  assert.equal(watch.startAt, NOW)
})

test('cfg.watchCalls replaces the base and the adjustments apply to it', () => {
  const normal = watchAt({ cfg: { watchCalls: 10 }, state: stateWith([previousPatch({ startAt: NOW - 80_000 })]) })
  const dense = watchAt({ cfg: { watchCalls: 10 }, state: stateWith([previousPatch({ startAt: NOW - 8_000 })]) })
  const sparse = watchAt({ cfg: { watchCalls: 10 }, state: stateWith([previousPatch({ startAt: NOW - 480_000 })]) })

  assert.equal(windowOf(normal), 10)
  assert.equal(windowOf(dense), 8)
  assert.equal(windowOf(sparse), 14)
})

test('the window stays inside 4..20 for out-of-range configuration', () => {
  const tiny = watchAt({ cfg: { watchCalls: 2 }, state: stateWith([]) })
  const huge = watchAt({ cfg: { watchCalls: 100 }, state: stateWith([]) })
  const hugeSparse = watchAt({ cfg: { watchCalls: 100 }, state: stateWith([previousPatch({ startAt: NOW - 480_000 })]) })

  assert.equal(windowOf(tiny), 4)
  assert.equal(windowOf(huge), 20)
  assert.equal(windowOf(hugeSparse), 20)
})

test('the most recently started previous window is the one that sets the rhythm', () => {
  const stale = previousPatch({ startCall: 50, startAt: NOW - 580_000 })
  const recent = { ...previousPatch({ startCall: 104, startAt: NOW - 4_000 }), id: 'p_003' }
  const watch = watchAt({ state: stateWith([stale, recent]) })

  // Recent window: 4 calls in 4s is dense. The stale one alone would say sparse.
  assert.equal(windowOf(watch), 6)
})

test('a reloaded watch without startAt still measures rhythm from createdAt', () => {
  // src/state.js keeps a fixed watch shape, so startAt is dropped on reload and
  // only the owning patch's createdAt survives.
  const createdAt = new Date(NOW - 8_000).toISOString()
  const state = stateWith([previousPatch({}, { createdAt })])
  const watch = watchAt({ state })

  assert.equal(windowOf(watch), 6)
})

test('reads the dominant signal through the real recorder', () => {
  const signals = createSignals({ now: () => NOW })
  signals.record({ sessionId: SESSION, kind: 'tool_error', key: 'bash' })
  signals.record({ sessionId: SESSION, kind: 'tool_error', key: 'bash' })
  signals.record({ sessionId: SESSION, kind: 'command_error', key: 'bash' })
  const watch = withNow(NOW, () =>
    startWatch({ state: stateWith([]), patch: { id: 'p_002' }, signals, cfg: {}, calls: 9 }),
  )

  assert.equal(watch.key, 'tool_error:bash')
  assert.equal(watch.startCount, 2)
  assert.equal(watch.startCall, 9)
  assert.equal(windowOf(watch), 8)
})

test('startWatch returns null with nothing to watch and never throws', () => {
  const cases = [
    () => startWatch(),
    () => startWatch(null),
    () => startWatch({}),
    () => startWatch({ state: null, signals: signalsWith(), cfg: {}, calls: 3 }),
    () => startWatch({ state: stateWith([]), signals: null, cfg: {}, calls: 3 }),
    () => startWatch({ state: stateWith([]), patch: {}, signals: signalsWith([]), cfg: {}, calls: 3 }),
    () => startWatch({ state: stateWith([]), signals: { list: () => [] }, cfg: {}, calls: 3 }),
    () => startWatch({ state: stateWith([]), signals: { list: () => 'not a list' }, cfg: {}, calls: 3 }),
    () => startWatch({ state: stateWith([]), signals: { list: () => [{}, { kind: 1, key: {}, count: '3' }] }, cfg: {}, calls: 3 }),
    () => startWatch({ state: stateWith([]), signals: signalsWith([{ kind: 'k', key: 'v', count: 0 }]), cfg: {}, calls: 3 }),
  ]

  for (const run of cases) {
    let result
    assert.doesNotThrow(() => {
      result = run()
    })
    assert.equal(result, null)
  }

  assert.equal(
    withBrokenClock(() => startWatch({ state: stateWith([]), signals: { list: () => { throw new Error('boom') } }, cfg: {}, calls: 3 })),
    null,
  )
})

test('startWatch tolerates malformed state, calls and config', () => {
  const broken = [
    () => startWatch({ state: { sessionId: SESSION, patches: 'nope' }, patch: {}, signals: signalsWith(), cfg: null, calls: 4 }),
    () => startWatch({ state: { sessionId: SESSION, patches: [null, 5, { watch: 'x' }] }, patch: null, signals: signalsWith(), cfg: {}, calls: 4 }),
    () => startWatch({ state: stateWith([]), patch: {}, signals: signalsWith(), cfg: { watchCalls: 'many' }, calls: Number.NaN }),
    () => startWatch({ state: stateWith([]), patch: {}, signals: signalsWith(), cfg: {}, calls: -5 }),
    () => startWatch({ state: stateWith([]), patch: {}, signals: signalsWith(), cfg: {}, calls: 'ten' }),
  ]

  for (const run of broken) {
    let watch
    assert.doesNotThrow(() => {
      watch = withNow(NOW, run)
    })
    assert.ok(watch, 'a valid signal row still yields a window')
    const window = windowOf(watch)
    assert.ok(window >= 4 && window <= 20, `window ${window} stays inside 4..20`)
    assert.equal(watch.startCount, 3)
    assert.ok(Number.isInteger(watch.startCall))
  }
})

test('startWatch keeps working when the clock throws, only losing startAt', () => {
  let watch
  assert.doesNotThrow(() => {
    watch = withBrokenClock(() =>
      startWatch({ state: stateWith([]), patch: {}, signals: signalsWith(), cfg: {}, calls: 7 }),
    )
  })
  assert.equal(windowOf(watch), 8)
  assert.equal(watch.startAt, undefined)
})

test('judge counts recurrences against the baseline: one improved, two recurred', () => {
  const watch = { key: KEY, startCall: 10, untilCall: 18, startCount: 2, verdict: null }

  assert.equal(judge({ watch, countNow: 2, calls: 18 }), 'improved', 'no recurrence')
  assert.equal(judge({ watch, countNow: 3, calls: 18 }), 'improved', 'a single recurrence is not enough')
  assert.equal(judge({ watch, countNow: 4, calls: 18 }), 'recurred', 'two recurrences retire the patch')
  assert.equal(judge({ watch, countNow: 9, calls: 18 }), 'recurred', 'more than two still recurs')
})

test('judge never reads the clock', () => {
  const watch = { key: KEY, startCall: 10, untilCall: 18, startCount: 2, verdict: null }
  const verdict = withBrokenClock(() => judge({ watch, countNow: 4, calls: 18 }))
  assert.equal(verdict, 'recurred')
})

test('judge fails to improved on malformed input and never throws', () => {
  const malformed = [
    () => judge(),
    () => judge(null),
    () => judge({}),
    () => judge({ watch: null, countNow: 3 }),
    () => judge({ watch: 'nope', countNow: 3 }),
    () => judge({ watch: {}, countNow: 3 }),
    () => judge({ watch: { startCount: 'many' }, countNow: 3 }),
    () => judge({ watch: { startCount: -1 }, countNow: 3 }),
    () => judge({ watch: { startCount: 1 }, countNow: Number.NaN }),
    () => judge({ watch: { startCount: 1 }, countNow: Number.POSITIVE_INFINITY }),
    () => judge({ watch: { startCount: 5 }, countNow: 2, calls: 'x' }),
    () => judge({ watch: { startCount: 1 }, countNow: undefined }),
    () =>
      judge({
        watch: {
          get startCount() {
            throw new Error('hostile getter')
          },
        },
        countNow: 3,
      }),
  ]

  for (const run of malformed) {
    let verdict
    assert.doesNotThrow(() => {
      verdict = run()
    })
    assert.equal(verdict, 'improved')
  }
})

test('judge only ever returns one of the two seam verdicts', () => {
  const seen = new Set()
  for (const startCount of [0, 1, 2]) {
    for (const countNow of [0, 1, 2, 3, 4, 5]) {
      seen.add(judge({ watch: { startCount }, countNow, calls: 20 }))
    }
  }
  assert.deepEqual([...seen].sort(), ['improved', 'recurred'])
})
