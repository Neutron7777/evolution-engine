import test from 'node:test'
import assert from 'node:assert/strict'

import { createSignals } from '../src/observe.js'

const T0 = 1_000_000

/** A manually advanced clock so window behavior is deterministic. */
function fakeClock(start = T0) {
  let time = start
  return {
    now: () => time,
    advance: (amount) => {
      time += amount
    },
  }
}

test('accumulates repeats of the same signal in one session', () => {
  const clock = fakeClock()
  const signals = createSignals({ now: clock.now })

  assert.deepEqual(signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash', detail: 'first' }), { count: 1 })
  clock.advance(10)
  assert.deepEqual(signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash', detail: 'second' }), { count: 2 })
  clock.advance(10)
  assert.deepEqual(signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' }), { count: 3 })

  const entries = signals.list('s1')
  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0], {
    kind: 'tool_error',
    key: 'bash',
    count: 3,
    firstAt: T0,
    lastAt: T0 + 20,
    detail: 'second',
  })
})

test('keeps different kinds and keys of the same session apart', () => {
  const clock = fakeClock()
  const signals = createSignals({ now: clock.now })

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'read' })
  signals.record({ sessionId: 's1', kind: 'command_error', key: 'bash' })

  assert.equal(signals.list('s1').length, 3)
})

test('keeps sessions isolated from each other', () => {
  const clock = fakeClock()
  const signals = createSignals({ now: clock.now })

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  signals.record({ sessionId: 's2', kind: 'tool_error', key: 'bash' })

  assert.equal(signals.list('s1')[0].count, 2)
  assert.equal(signals.list('s2')[0].count, 1)
})

test('starts a new count once the window has passed', () => {
  const clock = fakeClock()
  const signals = createSignals({ windowMs: 100, now: clock.now })

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash', detail: 'old' })
  clock.advance(99)
  assert.deepEqual(signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' }), { count: 2 })

  // Exactly windowMs after the last update is stale: reset to 1 with a new firstAt.
  clock.advance(100)
  assert.deepEqual(signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash', detail: 'new' }), { count: 1 })
  const [entry] = signals.list('s1')
  assert.equal(entry.firstAt, T0 + 199)
  assert.equal(entry.lastAt, T0 + 199)
  assert.equal(entry.detail, 'new')

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  assert.equal(signals.list('s1')[0].count, 2)
})

test('evicts the least recently updated signal when maxKeys is full', () => {
  const clock = fakeClock()
  const signals = createSignals({ maxKeys: 2, now: clock.now })

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'a' })
  clock.advance(1)
  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'b' })
  clock.advance(1)
  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'a' }) // refresh a
  clock.advance(1)
  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'c' }) // evicts b

  const entries = signals.list('s1')
  assert.deepEqual(
    entries.map((entry) => entry.key),
    ['c', 'a'],
    'most recently updated first, oldest evicted',
  )
  assert.equal(entries.find((entry) => entry.key === 'a').count, 2)
})

test('clear removes one session only', () => {
  const clock = fakeClock()
  const signals = createSignals({ now: clock.now })

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  signals.record({ sessionId: 's2', kind: 'tool_error', key: 'bash' })

  signals.clear('s1')
  assert.deepEqual(signals.list('s1'), [])
  assert.equal(signals.list('s2').length, 1)

  signals.clear('s2')
  assert.deepEqual(signals.list('s2'), [])
})

test('ignores invalid input without throwing and without changing state', () => {
  const clock = fakeClock()
  const signals = createSignals({ now: clock.now })

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  const before = signals.list('s1')

  const invalidCalls = [
    () => signals.record(),
    () => signals.record(undefined),
    () => signals.record(null),
    () => signals.record('nope'),
    () => signals.record([1, 2]),
    () => signals.record({}),
    () => signals.record({ sessionId: 's1' }),
    () => signals.record({ sessionId: 's1', kind: 'tool_error' }),
    () => signals.record({ sessionId: '', kind: 'tool_error', key: 'bash' }),
    () => signals.record({ sessionId: 's1', kind: '', key: 'bash' }),
    () => signals.record({ sessionId: 's1', kind: 'tool_error', key: '   ' }),
    () => signals.record({ sessionId: 42, kind: 'tool_error', key: 'bash' }),
  ]

  for (const call of invalidCalls) {
    let result
    assert.doesNotThrow(() => {
      result = call()
    })
    assert.deepEqual(result, { count: 0 })
  }

  assert.deepEqual(signals.list('s1'), before, 'state is unchanged after invalid input')
  assert.deepEqual(signals.list(), [])
  assert.deepEqual(signals.list(''), [])
  assert.doesNotThrow(() => signals.clear())
  assert.equal(signals.list('s1').length, 1)
})

test('falls back to defaults for invalid configuration', () => {
  const clock = fakeClock()
  const signals = createSignals({ windowMs: -1, maxKeys: 0, now: clock.now })

  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' })
  assert.equal(signals.list('s1')[0].count, 2, 'invalid limits do not disable recording')

  assert.doesNotThrow(() => createSignals({ now: 'not a function' }))
  const defaults = createSignals()
  assert.doesNotThrow(() => defaults.record({ sessionId: 's1', kind: 'k', key: 'v' }))
  assert.equal(defaults.list('s1').length, 1)
})

test('tolerates a throwing clock', () => {
  const signals = createSignals({
    now: () => {
      throw new Error('clock exploded')
    },
  })
  assert.doesNotThrow(() => signals.record({ sessionId: 's1', kind: 'tool_error', key: 'bash' }))
  assert.equal(signals.list('s1').length, 1)
})
