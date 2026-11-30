/**
 * Tests for src/ledger.js — pure functions, no I/O, no clock.
 *
 * The red team (bench/v3/attacks/REDTEAM.md, attacks D1-D4) hand-wrote and
 * deleted session sidecars without anything noticing. These tests pin what the
 * ledger can now catch (edits, reorders, splices) and, just as deliberately,
 * what it still cannot (a rewrite with no key, a dropped head or tail, a
 * swapped chain). A green run is a claim about those cases only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { LEDGER_MAX, appendRecord, lastHash, summarize, verifyChain } from '../src/ledger.js'
import { normalizeState } from '../src/state.js'

const AT = '2026-11-23T00:00:00.000Z'
const LATER = '2026-11-23T00:00:01.000Z'
const GENESIS = '0'.repeat(64)
const HASH = /^[0-9a-f]{64}$/u

/** Append `count` predictable records; returns the chain. */
function build(count) {
  let chain = []
  for (let index = 1; index <= count; index += 1) {
    chain = appendRecord(chain, { at: AT, type: 'patch.add', payload: { n: index } })
  }
  return chain
}

/** Copy a chain so a tampering test never touches the original records. */
function copyOf(chain) {
  return chain.map((record) => ({ ...record, payload: structuredClone(record.payload) }))
}

test('exports the ledger contract constants', () => {
  assert.equal(LEDGER_MAX, 200)
  assert.equal(lastHash([]), GENESIS)
  assert.equal(lastHash([]).length, 64)
  assert.match(lastHash([]), /^0{64}$/u)
})

test('an empty chain verifies ok and reports the genesis hash', () => {
  assert.deepEqual(verifyChain([]), { ok: true, brokenAt: null })
  assert.equal(lastHash([]), GENESIS)
  assert.deepEqual(summarize([]), { records: 0, lastHash: GENESIS, ok: true })
})

test('appendRecord links seq, prev and hash; verifyChain accepts the result', () => {
  const chain = build(2)
  assert.equal(chain.length, 2)
  assert.deepEqual(
    chain.map((record) => record.seq),
    [1, 2],
  )
  assert.equal(chain[0].prev, GENESIS)
  assert.equal(chain[1].prev, chain[0].hash)
  for (const record of chain) {
    assert.deepEqual(Object.keys(record), ['seq', 'at', 'type', 'payload', 'prev', 'hash'])
    assert.match(record.hash, HASH)
    assert.equal(record.at, AT)
    assert.equal(record.type, 'patch.add')
  }
  assert.deepEqual(verifyChain(chain), { ok: true, brokenAt: null })
})

test('appendRecord leaves the input chain and payload untouched', () => {
  const first = build(1)
  const frozen = Object.freeze(
    first.map((record) => Object.freeze({ ...record, payload: Object.freeze({ ...record.payload }) })),
  )
  const second = appendRecord(frozen, { at: LATER, type: 'promote', payload: { id: 'p_001' } })
  assert.equal(first.length, 1)
  assert.equal(frozen.length, 1)
  assert.equal(second.length, 2)
  assert.notEqual(second, frozen)
  assert.equal(second[0].hash, frozen[0].hash)
  assert.deepEqual(verifyChain(second), { ok: true, brokenAt: null })

  // The payload is detached: mutating the object after the call cannot change
  // a record that was already hashed.
  const payload = { n: 7 }
  const chain = appendRecord([], { at: AT, type: 'patch.add', payload })
  payload.n = 8
  assert.deepEqual(chain[0].payload, { n: 7 })
  assert.deepEqual(verifyChain(chain), { ok: true, brokenAt: null })
})

test('stable serialization: key order does not change the hash', () => {
  const left = appendRecord([], {
    at: AT,
    type: 'patch.add',
    payload: { b: 1, a: 2, nested: { y: true, x: [3, { q: 4, p: 5 }] } },
  })
  const right = appendRecord([], {
    at: AT,
    type: 'patch.add',
    payload: { nested: { x: [3, { p: 5, q: 4 }], y: true }, a: 2, b: 1 },
  })
  assert.equal(left[0].hash, right[0].hash)
  assert.deepEqual(left[0].payload, right[0].payload)

  // The same value with reordered keys still verifies against its stored hash.
  const reordered = [{ ...left[0], payload: { a: 2, b: 1, nested: { x: [3, { p: 5, q: 4 }], y: true } } }]
  assert.deepEqual(verifyChain(reordered), { ok: true, brokenAt: null })

  // A different value does change the hash.
  const other = appendRecord([], { at: AT, type: 'patch.add', payload: { a: 2, b: 1 } })
  assert.notEqual(other[0].hash, left[0].hash)
  assert.notEqual(
    appendRecord([], { at: AT, type: 'patch.add', payload: 1 })[0].hash,
    appendRecord([], { at: AT, type: 'patch.add', payload: 2 })[0].hash,
  )
})

test('changing a payload breaks the chain at that record', () => {
  const chain = build(3)
  const tampered = copyOf(chain)
  tampered[1].payload = { n: 999 }
  const verdict = verifyChain(tampered)
  assert.equal(verdict.ok, false)
  assert.equal(verdict.brokenAt, 1)
  assert.match(verdict.reason, /hash does not match/u)
  // The original chain is unaffected; the edit is local to the copy.
  assert.deepEqual(verifyChain(chain), { ok: true, brokenAt: null })
})

test('changing a hash breaks the chain at that record', () => {
  const chain = build(3)
  const tampered = copyOf(chain)
  tampered[1].hash = 'f'.repeat(64)
  const verdict = verifyChain(tampered)
  assert.equal(verdict.ok, false)
  assert.equal(verdict.brokenAt, 1)
  assert.match(verdict.reason, /hash does not match/u)
})

test('changing prev breaks the chain at that record', () => {
  const chain = build(3)
  const tampered = copyOf(chain)
  tampered[1].prev = 'a'.repeat(64)
  const verdict = verifyChain(tampered)
  assert.equal(verdict.ok, false)
  assert.equal(verdict.brokenAt, 1)
  assert.match(verdict.reason, /prev does not point/u)
})

test('deleting a middle record breaks the chain', () => {
  const chain = build(3)
  const spliced = [chain[0], chain[2]]
  const verdict = verifyChain(spliced)
  assert.equal(verdict.ok, false)
  assert.equal(verdict.brokenAt, 1)
  assert.match(verdict.reason, /not consecutive/u)
})

test('truncation keeps the surviving segment verifiable and lastHash correct', () => {
  const full = build(LEDGER_MAX)
  const droppedHash = full[0].hash
  const next = appendRecord(full, { at: LATER, type: 'promote', payload: { id: 'p_001' } })

  assert.equal(next.length, LEDGER_MAX)
  assert.equal(next[0].seq, 2)
  // The anchor: the first surviving record still points at the dropped hash.
  assert.equal(next[0].prev, droppedHash)
  assert.equal(next[LEDGER_MAX - 1].seq, LEDGER_MAX + 1)
  assert.equal(next[LEDGER_MAX - 1].type, 'promote')

  assert.deepEqual(verifyChain(next), { ok: true, brokenAt: null })
  assert.equal(lastHash(next), next[LEDGER_MAX - 1].hash)
  assert.deepEqual(summarize(next), {
    records: LEDGER_MAX,
    lastHash: next[LEDGER_MAX - 1].hash,
    ok: true,
  })

  // Verify still covers the surviving segment: an edit inside it is caught.
  const tampered = copyOf(next)
  tampered[5].payload = { n: -1 }
  assert.equal(verifyChain(tampered).brokenAt, 5)

  // The input chain was not shortened in place.
  assert.equal(full.length, LEDGER_MAX)
  assert.deepEqual(verifyChain(full), { ok: true, brokenAt: null })
})

test('summarize reports records, lastHash and ok for clean and broken chains', () => {
  const chain = build(2)
  assert.deepEqual(summarize(chain), {
    records: 2,
    lastHash: chain[1].hash,
    ok: true,
  })

  const tampered = [chain[0], { ...chain[1], payload: { n: 99 } }]
  assert.deepEqual(summarize(tampered), {
    records: 2,
    lastHash: chain[1].hash,
    ok: false,
  })
})

test('malformed input returns safe values and never throws', () => {
  for (const bad of [null, undefined, 'nope', 42, {}, new Map()]) {
    assert.doesNotThrow(() => {
      verifyChain(bad)
      lastHash(bad)
      summarize(bad)
    })
    const verdict = verifyChain(bad)
    assert.equal(verdict.ok, false)
    assert.equal(verdict.brokenAt, null)
    assert.equal(typeof verdict.reason, 'string')
    assert.equal(lastHash(bad), GENESIS)
    assert.equal(summarize(bad).ok, false)
  }

  // appendRecord with nothing usable: an empty chain, not a thrown error.
  assert.deepEqual(appendRecord(null, null), [])
  assert.deepEqual(appendRecord(undefined, undefined), [])
  assert.deepEqual(appendRecord('nope', 'nope'), [])
  assert.deepEqual(appendRecord([], 'nope'), [])

  // A missing chain plus a real record starts a fresh chain at seq 1.
  const fresh = appendRecord(null, { at: AT, type: 'patch.add', payload: { ok: 1 } })
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].seq, 1)
  assert.equal(fresh[0].prev, GENESIS)
  assert.deepEqual(verifyChain(fresh), { ok: true, brokenAt: null })

  // Caller-supplied seq / prev / hash are ignored, so they cannot forge a link.
  const forced = appendRecord([], {
    seq: 99,
    prev: 'x',
    hash: 'y',
    at: AT,
    type: 'patch.add',
    payload: null,
  })
  assert.equal(forced[0].seq, 1)
  assert.equal(forced[0].prev, GENESIS)
  assert.match(forced[0].hash, HASH)
  assert.deepEqual(verifyChain(forced), { ok: true, brokenAt: null })

  // Missing at / type are sanitised, not rejected.
  const loose = appendRecord([], { payload: 1 })
  assert.equal(loose[0].at, '')
  assert.equal(loose[0].type, 'unknown')
  assert.deepEqual(verifyChain(loose), { ok: true, brokenAt: null })

  // Structurally broken records are reported, not thrown at.
  assert.equal(verifyChain([null]).brokenAt, 0)
  assert.equal(verifyChain([{}, {}]).brokenAt, 0)
  const noPayload = { ...build(1)[0] }
  delete noPayload.payload
  assert.equal(verifyChain([noPayload]).ok, false)
})

test('payloads JSON cannot represent become null instead of corrupting the chain', () => {
  const circular = {}
  circular.self = circular
  const cyclic = appendRecord([], { at: AT, type: 'patch.add', payload: circular })
  assert.equal(cyclic[0].payload, null)
  assert.deepEqual(verifyChain(cyclic), { ok: true, brokenAt: null })

  assert.equal(appendRecord([], { at: AT, type: 'patch.add', payload: 10n })[0].payload, null)
  assert.equal(appendRecord([], { at: AT, type: 'patch.add', payload: () => {} })[0].payload, null)
  assert.equal(appendRecord([], { at: AT, type: 'patch.add' })[0].payload, null)

  // Values JSON can represent are kept, JSON-style: one member dropped, not all.
  const mixed = appendRecord([], {
    at: AT,
    type: 'patch.add',
    payload: { keep: 1, drop: () => {}, big: 2n },
  })
  assert.deepEqual(mixed[0].payload, { keep: 1 })
  assert.deepEqual(verifyChain(mixed), { ok: true, brokenAt: null })

  // A hand-edited record with a cyclic payload fails verification, no throw.
  const tampered = [{ ...build(1)[0], payload: circular }]
  assert.doesNotThrow(() => verifyChain(tampered))
  assert.equal(verifyChain(tampered).ok, false)
})

test('a hand-written first record cannot invent its anchor', () => {
  const chain = build(2)
  // seq 2 with the genesis prev: no full chain could ever produce this.
  const fakeTruncated = [{ ...chain[1], prev: GENESIS }]
  const verdict = verifyChain(fakeTruncated)
  assert.equal(verdict.ok, false)
  assert.equal(verdict.brokenAt, 0)
  assert.match(verdict.reason, /truncated first record/u)

  // seq 1 must chain to genesis; anything else is a broken head.
  const fakeHead = [{ ...chain[0], prev: 'a'.repeat(64) }]
  assert.equal(verifyChain(fakeHead).ok, false)
  assert.equal(verifyChain(fakeHead).brokenAt, 0)
})

test('known limits: a dropped head, a dropped tail and an empty chain all verify', () => {
  // These are honest documentation of rules 3 and 4, not a capability: any
  // prefix of a valid chain is valid, and a truncated segment is accepted by
  // design. Only a lastHash pinned outside the chain exposes a dropped tail.
  const chain = build(3)
  assert.deepEqual(verifyChain(chain.slice(0, 2)), { ok: true, brokenAt: null })
  assert.deepEqual(verifyChain(chain.slice(1)), { ok: true, brokenAt: null })
  assert.deepEqual(verifyChain([]), { ok: true, brokenAt: null })
  assert.equal(summarize(chain.slice(0, 2)).records, 2)
})

test('records survive the state.js ledger round trip unchanged', () => {
  // state.js#normalizeLedger rebuilds { seq, at, type, payload, prev, hash } and
  // silently drops anything malformed. If the ledger shape drifted, wiring it
  // in would quietly eat links; this pins the shape the consumer expects.
  const chain = build(3)
  const restored = normalizeState({ ledger: [...chain] }, 's1').ledger
  assert.deepEqual(restored, chain)
  assert.deepEqual(verifyChain(restored), { ok: true, brokenAt: null })
  assert.equal(lastHash(restored), lastHash(chain))
})
