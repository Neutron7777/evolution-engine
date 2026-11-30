/**
 * Tests for the global tier: one shared store plus the graduation predicate.
 *
 * `src/global-store.js` touches the filesystem, so each case uses a temp `root`;
 * `shouldPromoteGlobal` is pure and is fed through `recordOutcome`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createGlobalStore, normalizeGlobal } from '../src/global-store.js'
import { recordOutcome, shouldPromoteGlobal } from '../src/promotion.js'

const AT = '2026-03-04T05:06:07.000Z'

function patchOf(overrides = {}) {
  return {
    id: 'w_a_p_001',
    kind: 'prompt_add',
    payload: '用 python3 代替 python',
    status: 'active',
    scope: 'workspace',
    review: { verdict: 'approve', reason: 'narrow', provider: null, model: null, effort: null, at: AT },
    ...overrides,
  }
}

async function tempRoot() {
  return mkdtemp(path.join(tmpdir(), 'dsh-global-'))
}

test('save then load roundtrips patches and promotions', async () => {
  const root = await tempRoot()
  const store = createGlobalStore({ root })
  const patch = patchOf()
  await store.save({ patches: [patch], promotions: { abc12345: { improved: 2, recurred: 0, sessions: ['/w1', '/w2'], updatedAt: AT } } })

  const loaded = await store.load()
  assert.equal(loaded.patches.length, 1)
  assert.equal(loaded.patches[0].payload, patch.payload)
  assert.equal(loaded.promotions.abc12345.improved, 2)
  assert.deepEqual(loaded.promotions.abc12345.sessions, ['/w1', '/w2'])
})

test('a corrupt global file loads empty and is never overwritten', async () => {
  const root = await tempRoot()
  const store = createGlobalStore({ root })
  const file = store.fileOf()
  const { mkdir } = await import('node:fs/promises')
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, '{ not json')

  const loaded = await store.load()
  assert.deepEqual(loaded.patches, [])
  await store.save({ patches: [patchOf()], promotions: {} })
  assert.equal(await readFile(file, 'utf8'), '{ not json')
})

test('normalizeGlobal drops malformed patches and keeps the version', () => {
  const state = normalizeGlobal({ patches: [{ payload: 'ok' }, { payload: 3 }, null], promotions: { abc: { improved: 1 } } })
  assert.equal(state.version, 1)
  assert.equal(state.patches.length, 1)
  assert.equal(state.promotions.abc.improved, 1)
  assert.deepEqual(normalizeGlobal(null).patches, [])
})

test('one workspace is not enough for the global tier', () => {
  const patch = patchOf()
  const ledger = recordOutcome({}, patch, 'improved', '/w1', AT)
  assert.equal(shouldPromoteGlobal(ledger, patch, {}), false)
})

test('two distinct workspaces publish the rule', () => {
  const patch = patchOf()
  let ledger = recordOutcome({}, patch, 'improved', '/w1', AT)
  ledger = recordOutcome(ledger, patch, 'improved', '/w2', AT)
  assert.equal(shouldPromoteGlobal(ledger, patch, {}), true)
})

test('a recurrence blocks publication even after two adoptions', () => {
  const patch = patchOf()
  let ledger = recordOutcome({}, patch, 'improved', '/w1', AT)
  ledger = recordOutcome(ledger, patch, 'improved', '/w2', AT)
  ledger = recordOutcome(ledger, patch, 'recurred', '/w3', AT)
  assert.equal(shouldPromoteGlobal(ledger, patch, {}), false)
})

test('unreviewed or retired rules never publish', () => {
  const patch = patchOf()
  let ledger = recordOutcome({}, patch, 'improved', '/w1', AT)
  ledger = recordOutcome(ledger, patch, 'improved', '/w2', AT)
  assert.equal(shouldPromoteGlobal(ledger, patchOf({ review: { verdict: 'reject' } }), {}), false)
  assert.equal(shouldPromoteGlobal(ledger, patchOf({ status: 'retired' }), {}), false)
})
