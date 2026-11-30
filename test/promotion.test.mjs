/**
 * Tests for src/promotion.js — automatic workspace-promotion ledger.
 *
 * Pure functions only: no filesystem, no timers, no network. Each case builds
 * the ledger through `recordOutcome` so the tests exercise the same path the
 * plugin would.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_AUTO_PROMOTE_AFTER,
  MAX_SESSIONS,
  MIN_SESSIONS,
  explainPromotion,
  fingerprintOf,
  recordOutcome,
  shouldAutoPromote,
} from '../src/promotion.js'

const AT = '2026-01-02T03:04:05.000Z'
const HASH8 = /^[0-9a-f]{8}$/

/** A rule in the shape state.js normalizes before promotion is considered. */
function patchOf(overrides = {}) {
  return {
    id: 'p_001',
    sessionId: 's_1',
    kind: 'prompt_add',
    target: { section: 'self', order: 0 },
    payload: '用 python3 代替 python',
    status: 'active',
    review: { verdict: 'approve', reason: 'narrow', provider: null, model: null, effort: null, at: AT },
    // Auto-promotion now demands real evidence: a watched failure seen twice and
    // (for policy rules) at least one interception.
    watch: { key: 'tool_error:read', startCall: 0, untilCall: 8, startCount: 3, verdict: 'improved' },
    evidence: { hits: 1, lastHitAt: AT },
    ...overrides,
  }
}

/** Fold `[[sessionId, verdict], …]` into a fresh ledger, oldest first. */
function recordAll(entries, patch = patchOf()) {
  return entries.reduce(
    (ledger, [session, verdict]) => recordOutcome(ledger, patch, verdict, session, AT),
    {},
  )
}

const fp = () => fingerprintOf(patchOf())

test('fingerprintOf is an 8-hex stable hash of kind + payload', () => {
  const base = fp()
  assert.match(base, HASH8)
  assert.equal(fingerprintOf(patchOf()), base)
  // ids, sessions, targets and timestamps do not define the rule.
  assert.equal(fingerprintOf(patchOf({ id: 'p_099', sessionId: 's_9' })), base)
  assert.equal(fingerprintOf(patchOf({ target: { tool: 'bash', match: 'x' } })), base)
  assert.equal(fingerprintOf(patchOf({ createdAt: '2026-02-02T00:00:00.000Z' })), base)
  // kind and payload do.
  assert.notEqual(fingerprintOf(patchOf({ kind: 'tool_deny' })), base)
  assert.notEqual(fingerprintOf(patchOf({ payload: '用 python3 代替所有 python 调用' })), base)
})

test('fingerprintOf treats whitespace-only differences as the same rule', () => {
  const base = fp()
  assert.equal(fingerprintOf(patchOf({ payload: '  用 python3 代替 python  ' })), base)
  assert.equal(fingerprintOf(patchOf({ payload: '\n用 python3\t代替  python\r\n' })), base)
  assert.equal(fingerprintOf(patchOf({ payload: '用\n python3 代替 python ' })), base)
})

test('fingerprintOf returns an empty string for anything not rule-shaped', () => {
  assert.equal(fingerprintOf(null), '')
  assert.equal(fingerprintOf(undefined), '')
  assert.equal(fingerprintOf([]), '')
  assert.equal(fingerprintOf({}), '')
  assert.equal(fingerprintOf(patchOf({ kind: 'not_a_kind' })), '')
  assert.equal(fingerprintOf(patchOf({ payload: '' })), '')
  assert.equal(fingerprintOf(patchOf({ payload: ' \n\t ' })), '')
  assert.equal(fingerprintOf(patchOf({ payload: 42 })), '')
})

test('recordOutcome returns a fresh ledger and never mutates its input', () => {
  const empty = Object.freeze({})
  const first = recordOutcome(empty, patchOf(), 'improved', 's_1', AT)
  assert.notEqual(first, empty)
  assert.deepEqual(first[fp()], { improved: 1, recurred: 0, sessions: ['s_1'], updatedAt: AT })
  assert.equal(first[fp()].improved, 1)
  assert.equal(empty[fp()], undefined)

  const second = recordOutcome(first, patchOf(), 'improved', 's_2', '2026-01-03T00:00:00.000Z')
  assert.notEqual(second, first)
  // The first ledger's record is untouched, including its sessions array.
  assert.deepEqual(first[fp()], { improved: 1, recurred: 0, sessions: ['s_1'], updatedAt: AT })
  assert.deepEqual(second[fp()].sessions, ['s_1', 's_2'])
  assert.equal(second[fp()].updatedAt, '2026-01-03T00:00:00.000Z')
})

test('recordOutcome accumulates improved/recurred and dedupes sessions', () => {
  let ledger = {}
  ledger = recordOutcome(ledger, patchOf(), 'improved', 's_1', AT)
  ledger = recordOutcome(ledger, patchOf(), 'recurred', 's_1', AT)
  ledger = recordOutcome(ledger, patchOf(), 'improved', 's_1', AT)
  assert.deepEqual(ledger[fp()], { improved: 2, recurred: 1, sessions: ['s_1'], updatedAt: AT })

  // Session ids are trimmed before they are compared.
  const padded = recordOutcome(ledger, patchOf(), 'improved', '  s_1  ', AT)
  assert.deepEqual(padded[fp()].sessions, ['s_1'])
  assert.equal(padded[fp()].improved, 3)
})

test('recordOutcome ignores anything that is not a usable observation', () => {
  const base = recordAll([['s_1', 'improved']])
  for (const [patch, verdict, session] of [
    [patchOf(), 'unclear', 's_9'],
    [patchOf(), 'IMPROVED', 's_9'],
    [patchOf(), '', 's_9'],
    [patchOf(), undefined, 's_9'],
    [patchOf(), 'improved', ''],
    [patchOf(), 'improved', '   '],
    [patchOf(), 'improved', 7],
    [patchOf({ kind: 'not_a_kind' }), 'improved', 's_9'],
    [patchOf({ payload: '' }), 'improved', 's_9'],
    [null, 'improved', 's_9'],
  ]) {
    const next = recordOutcome(base, patch, verdict, session, AT)
    assert.notEqual(next, base)
    assert.deepEqual(next, base)
  }
  // No ledger at all still yields a usable object instead of throwing.
  assert.deepEqual(recordOutcome(null, null, 'improved', null, null), {})
  assert.equal(recordOutcome(undefined, patchOf(), 'improved', 's_1', AT)[fp()].improved, 1)
})

test(`recordOutcome keeps at most ${MAX_SESSIONS} sessions, newest last`, () => {
  let ledger = {}
  for (let index = 0; index < MAX_SESSIONS + 5; index += 1) {
    ledger = recordOutcome(ledger, patchOf(), 'improved', `s_${index}`, AT)
  }
  const record = ledger[fp()]
  assert.equal(record.sessions.length, MAX_SESSIONS)
  assert.equal(record.sessions[0], 's_5')
  assert.equal(record.sessions.at(-1), `s_${MAX_SESSIONS + 4}`)
  assert.equal(record.improved, MAX_SESSIONS + 5)
})

test('recordOutcome keeps updatedAt when the caller supplies no stamp', () => {
  const first = recordOutcome({}, patchOf(), 'improved', 's_1', AT)
  const second = recordOutcome(first, patchOf(), 'improved', 's_2', undefined)
  assert.equal(second[fp()].updatedAt, AT)
  const third = recordOutcome(second, patchOf(), 'improved', 's_3', '')
  assert.equal(third[fp()].updatedAt, AT)
})

test('shouldAutoPromote fires after improved in two different sessions', () => {
  const one = recordAll([['s_1', 'improved']])
  assert.equal(shouldAutoPromote(one, patchOf()), false)

  const two = recordAll([['s_1', 'improved'], ['s_2', 'improved']])
  assert.equal(shouldAutoPromote(two, patchOf()), true)

  // The patch being judged is the session's own copy: only the rule text matters.
  assert.equal(shouldAutoPromote(two, patchOf({ id: 'p_042', sessionId: 's_2' })), true)
  // A different rule text sharing the kind does not inherit the evidence.
  assert.equal(shouldAutoPromote(two, patchOf({ payload: '另一条规则' })), false)
})

test('shouldAutoPromote counts sessions, not verdicts', () => {
  const same = recordAll([
    ['s_1', 'improved'],
    ['s_1', 'improved'],
    ['s_1', 'improved'],
  ])
  assert.equal(shouldAutoPromote(same, patchOf()), false)
})

test('a single recurred verdict blocks automatic promotion forever', () => {
  const ledger = recordAll([
    ['s_1', 'improved'],
    ['s_2', 'improved'],
    ['s_3', 'recurred'],
    ['s_4', 'improved'],
    ['s_5', 'improved'],
  ])
  assert.equal(ledger[fp()].improved, 4)
  assert.equal(ledger[fp()].recurred, 1)
  assert.equal(shouldAutoPromote(ledger, patchOf()), false)
  assert.match(explainPromotion(ledger, patchOf()), /永不自动提升/)

  // Later improved verdicts never clear it either.
  const later = recordOutcome(ledger, patchOf(), 'improved', 's_6', AT)
  assert.equal(shouldAutoPromote(later, patchOf()), false)
})

test('the promotion gates still require review approve and status active', () => {
  const ledger = recordAll([['s_1', 'improved'], ['s_2', 'improved']])
  assert.equal(shouldAutoPromote(ledger, patchOf({ review: { verdict: 'reject' } })), false)
  assert.equal(shouldAutoPromote(ledger, patchOf({ review: { verdict: 'unclear' } })), false)
  assert.equal(shouldAutoPromote(ledger, patchOf({ review: undefined })), false)
  assert.equal(shouldAutoPromote(ledger, patchOf({ status: 'proposed' })), false)
  assert.equal(shouldAutoPromote(ledger, patchOf({ status: 'retired' })), false)
  assert.equal(shouldAutoPromote(ledger, patchOf({ status: undefined })), false)
  assert.equal(shouldAutoPromote(ledger, patchOf()), true)
})

test('shouldAutoPromote survives malformed ledgers instead of throwing', () => {
  const key = fp()
  assert.equal(shouldAutoPromote(null, patchOf()), false)
  assert.equal(shouldAutoPromote({}, patchOf()), false)
  assert.equal(shouldAutoPromote({ [key]: null }, patchOf()), false)
  assert.equal(shouldAutoPromote({ [key]: 'x' }, patchOf()), false)
  assert.equal(shouldAutoPromote({ [key]: { improved: '2', recurred: 0, sessions: ['s_1', 's_2'] } }, patchOf()), false)
  // Duplicate ids in a hand-edited ledger are not two sessions.
  assert.equal(
    shouldAutoPromote({ [key]: { improved: 2, recurred: 0, sessions: ['s_1', 's_1'] } }, patchOf()),
    false,
  )
  assert.equal(
    shouldAutoPromote({ [key]: { improved: 2, recurred: 0, sessions: ['s_1', 's_2'], updatedAt: AT } }, patchOf()),
    true,
  )
})

test('autoPromoteAfter raises the improved bar and bad values fall back', () => {
  const two = recordAll([['s_1', 'improved'], ['s_2', 'improved']])
  assert.equal(shouldAutoPromote(two, patchOf(), { autoPromoteAfter: 3 }), false)
  assert.equal(shouldAutoPromote(two, patchOf(), { autoPromoteAfter: 2 }), true)
  assert.equal(shouldAutoPromote(two, patchOf(), { autoPromoteAfter: 1 }), true)

  const three = recordAll([
    ['s_1', 'improved'],
    ['s_2', 'improved'],
    ['s_3', 'improved'],
  ])
  assert.equal(shouldAutoPromote(three, patchOf(), { autoPromoteAfter: 3 }), true)

  // A typo must not make the gate looser than the default.
  for (const cfg of [null, undefined, {}, { autoPromoteAfter: 0 }, { autoPromoteAfter: -1 }, { autoPromoteAfter: '2' }, { autoPromoteAfter: 2.5 }]) {
    assert.equal(shouldAutoPromote(two, patchOf(), cfg), true)
    assert.equal(shouldAutoPromote(recordAll([['s_1', 'improved']]), patchOf(), cfg), false)
  }
  assert.equal(DEFAULT_AUTO_PROMOTE_AFTER, 2)
  assert.equal(MIN_SESSIONS, 2)
})

test('explainPromotion names the missing gates in one sentence', () => {
  const noRecord = explainPromotion({}, patchOf())
  assert.match(noRecord, /还没有观察记录/)
  assert.ok(!noRecord.includes('\n'))

  const two = recordAll([['s_1', 'improved'], ['s_2', 'improved']])
  assert.match(explainPromotion(two, patchOf({ review: { verdict: 'reject' } })), /还差 .*审查通过/)
  assert.match(explainPromotion(two, patchOf({ status: 'proposed' })), /还差 .*生效状态/)
  assert.match(explainPromotion(recordAll([['s_1', 'improved']]), patchOf()), /还差 1 次 improved/)
  assert.match(
    explainPromotion(recordAll([['s_1', 'improved'], ['s_2', 'improved']]), patchOf(), { autoPromoteAfter: 3 }),
    /^还差 1 次 improved（已有 2 次）$/,
  )

  // Enough improved verdicts but all in one session: the session gate is short.
  const oneSession = recordAll([['s_1', 'improved'], ['s_1', 'improved']])
  assert.equal(shouldAutoPromote(oneSession, patchOf()), false)
  assert.match(explainPromotion(oneSession, patchOf()), /还差 1 个会话的 improved/)

  assert.match(explainPromotion(two, patchOf()), /^条件已齐：/)
  assert.match(explainPromotion(two, patchOf()), /可以自动提升/)
})

test('explainPromotion never throws and always returns text', () => {
  for (const ledger of [undefined, null, 0, '', [], {}, { [fp()]: { improved: 99 } }]) {
    for (const patch of [undefined, null, 0, '', [], {}, patchOf()]) {
      const text = explainPromotion(ledger, patch)
      assert.equal(typeof text, 'string')
      assert.ok(text.length > 0)
    }
  }
  // A ledger whose property access throws is still described, not propagated.
  const hostile = new Proxy({}, { get() { throw new Error('boom') } })
  assert.equal(typeof explainPromotion(hostile, patchOf()), 'string')
})

test('a window that saw the failure only once never auto-promotes', () => {
  const weak = patchOf({ watch: { key: 'tool_error:read', startCount: 1, startCall: 0, untilCall: 8, verdict: 'improved' } })
  const ledger = recordAll([['s1', 'improved'], ['s2', 'improved']], weak)
  assert.equal(shouldAutoPromote(ledger, weak, {}), false)
})

test('a policy rule that never intercepted anything never auto-promotes', () => {
  const neverFired = patchOf({ kind: 'tool_deny', target: { tool: 'bash', match: 'python ' }, evidence: { hits: 0, lastHitAt: null } })
  const ledger = recordAll([['s1', 'improved'], ['s2', 'improved']], neverFired)
  assert.equal(shouldAutoPromote(ledger, neverFired, {}), false)
})
