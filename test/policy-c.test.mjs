/**
 * Tests for policies/c.js — pure functions, no I/O.
 *
 * The policy hypothesis: a failure count is judged by how much it grew
 * relative to its own baseline, so a small bump is noise and a big one is a
 * recurrence, and a heavier baseline needs a bigger absolute bump.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { judge, name, startWatch } from '../policies/c.js'

const SESSION = 's1'
const START_CALL = 100

/** Minimal signal row: only kind/key/count are meaningful to the policy. */
const row = (kind, key, count) => ({ kind, key, count, firstAt: 0, lastAt: 0, detail: '' })

/** Signals stub matching createSignals: `list(sessionId)` returns the rows. */
function fakeSignals(rows, { throws = false } = {}) {
  return {
    list: (sessionId) => {
      if (throws) throw new Error('broken signals table')
      return sessionId === SESSION ? rows.map((entry) => ({ ...entry })) : []
    },
  }
}

const toolPatch = (tool, kind = 'tool_deny') => ({ kind, target: { tool } })
const promptPatch = { kind: 'prompt_add', target: { section: 'self', order: 0 } }

/** Standard watch input with a well-formed state and clock. */
function input({ patch, rows, cfg = { watchCalls: 8 }, calls = START_CALL, signals } = {}) {
  return {
    state: { sessionId: SESSION, patches: [] },
    patch,
    signals: signals ?? fakeSignals(rows),
    cfg,
    calls,
  }
}

test('exports the policy name the seam looks up', () => {
  assert.equal(name, 'c')
})

test('tool patches watch their own tool even when another signal is noisier', () => {
  const watch = startWatch(
    input({
      patch: toolPatch('bash'),
      rows: [row('tool_error', 'read', 12), row('tool_error', 'bash', 3)],
    }),
  )
  assert.ok(watch)
  assert.equal(watch.key, 'tool_error:bash')
  assert.equal(watch.startCount, 3)
  assert.equal(watch.startCall, START_CALL)
  assert.equal(watch.untilCall, START_CALL + 8)
  assert.equal(watch.verdict, null)
})

test('ask_before resolves its tool the same way as tool_deny', () => {
  const watch = startWatch(input({ patch: toolPatch('bash', 'ask_before'), rows: [row('tool_error', 'bash', 2)] }))
  assert.ok(watch)
  assert.equal(watch.key, 'tool_error:bash')
})

test('prompt_add watches the most frequent signal', () => {
  const watch = startWatch(
    input({
      patch: promptPatch,
      rows: [row('tool_error', 'bash', 2), row('command_error', 'node', 7), row('tool_error', 'read', 4)],
    }),
  )
  assert.ok(watch)
  assert.equal(watch.key, 'command_error:node')
  assert.equal(watch.startCount, 7)
  // Heavy baseline: 8 default calls plus 4 more.
  assert.equal(watch.untilCall, START_CALL + 12)
})

test('returns null when no related key can be found', () => {
  // No signals at all.
  assert.equal(startWatch(input({ patch: promptPatch, rows: [] })), null)
  // The tool has never failed: no matching `tool_error:<tool>` row.
  assert.equal(startWatch(input({ patch: toolPatch('bash'), rows: [row('tool_error', 'read', 9)] })), null)
  // A tool patch without a usable tool name.
  assert.equal(startWatch(input({ patch: { kind: 'tool_deny', target: {} }, rows: [row('tool_error', 'bash', 5)] })), null)
  // Only tool_deny / ask_before / prompt_add have a defined mapping.
  assert.equal(startWatch(input({ patch: { kind: 'unknown_kind' }, rows: [row('tool_error', 'bash', 5)] })), null)
})

test('returns null when the starting count is below two', () => {
  assert.equal(startWatch(input({ patch: toolPatch('bash'), rows: [row('tool_error', 'bash', 1)] })), null)
  assert.equal(startWatch(input({ patch: promptPatch, rows: [row('tool_error', 'bash', 0)] })), null)
})

test('a heavy baseline gets four extra observation calls', () => {
  const light = startWatch(input({ patch: toolPatch('bash'), rows: [row('tool_error', 'bash', 5)] }))
  const heavy = startWatch(input({ patch: toolPatch('bash'), rows: [row('tool_error', 'bash', 6)] }))
  assert.equal(light.untilCall, START_CALL + 8)
  assert.equal(heavy.untilCall, START_CALL + 12)
})

test('honours cfg.watchCalls, with the heavy baseline bonus applied on top', () => {
  const light = startWatch(input({ patch: toolPatch('bash'), rows: [row('tool_error', 'bash', 2)], cfg: { watchCalls: 3 } }))
  const heavy = startWatch(input({ patch: toolPatch('bash'), rows: [row('tool_error', 'bash', 9)], cfg: { watchCalls: 3 } }))
  assert.equal(light.untilCall, START_CALL + 3)
  assert.equal(heavy.untilCall, START_CALL + 7)
  // A broken watchCalls falls back to the default instead of collapsing the window.
  const broken = startWatch(input({ patch: toolPatch('bash'), rows: [row('tool_error', 'bash', 2)], cfg: { watchCalls: -4 } }))
  assert.equal(broken.untilCall, START_CALL + 8)
})

test('small growth on a small baseline is noise: improved', () => {
  // 3 -> 4: growth 1, threshold max(2, ceil(1.5)) = 2.
  assert.equal(judge({ watch: { key: 'tool_error:bash', startCount: 3, startCall: 100, untilCall: 108 }, countNow: 4 }), 'improved')
  // 2 -> 3: still only one extra failure.
  assert.equal(judge({ watch: { startCount: 2 }, countNow: 3 }), 'improved')
  // No change, and a decline, are improved.
  assert.equal(judge({ watch: { startCount: 3 }, countNow: 3 }), 'improved')
  assert.equal(judge({ watch: { startCount: 7 }, countNow: 2 }), 'improved')
})

test('big growth on the same baseline is a recurrence', () => {
  // 3 -> 9 is the case the hypothesis names.
  assert.equal(judge({ watch: { startCount: 3 }, countNow: 9 }), 'recurred')
  // Exactly at the threshold also recurs: growth 2 against threshold 2.
  assert.equal(judge({ watch: { startCount: 3 }, countNow: 5 }), 'recurred')
  // An identical small rise on a 2 baseline clears the floor of 2.
  assert.equal(judge({ watch: { startCount: 2 }, countNow: 4 }), 'recurred')
})

test('a higher baseline raises the absolute threshold', () => {
  // baseline 10 -> threshold max(2, 5) = 5.
  assert.equal(judge({ watch: { startCount: 10 }, countNow: 14 }), 'improved')
  assert.equal(judge({ watch: { startCount: 10 }, countNow: 15 }), 'recurred')
  // baseline 5 -> threshold ceil(2.5) = 3, so the same +2 that recurred at 3 stays noise.
  assert.equal(judge({ watch: { startCount: 5 }, countNow: 7 }), 'improved')
  assert.equal(judge({ watch: { startCount: 5 }, countNow: 8 }), 'recurred')
})

test('judge never throws on malformed input', () => {
  const verdicts = [
    judge(),
    judge(null),
    judge({}),
    judge({ watch: null, countNow: 5 }),
    judge({ watch: { startCount: '3' }, countNow: 99 }),
    judge({ watch: { startCount: 3 }, countNow: Number.NaN }),
    judge({ watch: { startCount: 3 }, countNow: undefined }),
    judge({ watch: { startCount: -2, verdict: null } }),
    judge({ watch: { startCount: 1.5 }, countNow: 2.5 }),
  ]
  for (const verdict of verdicts) {
    assert.ok(verdict === 'improved' || verdict === 'recurred')
  }
  // An unreadable count is treated as zero: a decline, never an alarm.
  assert.equal(judge({ watch: { startCount: 4 }, countNow: 'many' }), 'improved')
})

test('startWatch never throws on malformed input', () => {
  assert.equal(startWatch(), null)
  assert.equal(startWatch(null), null)
  assert.equal(startWatch({}), null)
  assert.equal(startWatch({ state: null, patch: toolPatch('bash'), signals: fakeSignals([row('tool_error', 'bash', 5)]) }), null)
  assert.equal(startWatch({ state: { sessionId: SESSION }, patch: null, signals: fakeSignals([row('tool_error', 'bash', 5)]) }), null)
  // A signals table that throws reads as "no evidence".
  assert.equal(
    startWatch({ state: { sessionId: SESSION }, patch: toolPatch('bash'), signals: fakeSignals([], { throws: true }) }),
    null,
  )
  // Rows too malformed to form a key are ignored.
  const watch = startWatch(
    input({
      patch: toolPatch('bash'),
      rows: [row('', 'bash', 9), row('tool_error', '', 9), { kind: 'tool_error', key: 'bash', count: 'many' }, row('tool_error', 'bash', 5)],
    }),
  )
  assert.ok(watch)
  assert.equal(watch.key, 'tool_error:bash')
  assert.equal(watch.startCount, 5)
})
