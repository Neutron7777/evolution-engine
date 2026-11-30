/**
 * Tests for src/workspace-admin.js — pure workspace rule administration.
 *
 * No filesystem, no mocks: the module only reshapes the workspace objects that
 * `src/workspace.js` loads. Every demotion test also proves the input workspace
 * was not modified, because callers keep using that reference until they save.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  activeWorkspacePromptCount,
  demotePatch,
  listWorkspaceRules,
} from '../src/workspace-admin.js'

const NOW = '2026-01-01T00:00:00.000Z'
const LATER = '2026-01-02T00:00:00.000Z'
const KEY = '/Users/testuser/Documents/proj'

/** Shaped like a rule promoted out of a session into this workspace. */
function rule(id, overrides = {}) {
  return {
    id,
    sessionId: 's1',
    rev: 1,
    kind: 'prompt_add',
    target: { section: 'self', order: 0 },
    payload: `规则 ${id}`,
    status: 'active',
    why: '失败 3 次',
    evidence: { hits: 0, lastHitAt: null },
    createdBy: 'agent',
    scope: 'workspace',
    promotedFrom: 's1',
    promotedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function workspace(patches = [], extra = {}) {
  return { version: 1, key: KEY, patches, ...extra }
}

/** Freeze every nested object so an accidental in-place write would throw. */
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

test('demotePatch retires one rule and returns a fresh workspace', () => {
  const first = rule('w_1')
  const second = rule('w_2', { kind: 'tool_deny', target: { tool: 'bash' } })
  const ws = workspace([first, second])

  const result = demotePatch(ws, 'w_1', NOW)

  assert.equal(result.ok, true)
  assert.equal(result.error, undefined)
  assert.equal(result.alreadyRetired, undefined)
  assert.equal(result.patch.status, 'retired')
  assert.equal(result.patch.retiredBy, 'manual')
  assert.equal(result.patch.demotedAt, NOW)
  assert.equal(result.patch.updatedAt, NOW)
  assert.equal(result.patch.payload, first.payload)

  assert.notEqual(result.workspace, ws)
  assert.equal(result.workspace.version, 1)
  assert.equal(result.workspace.key, KEY)
  assert.equal(result.workspace.patches.length, 2)
  assert.equal(result.workspace.patches[0], result.patch)
  assert.deepEqual(result.workspace.patches[1], second)

  // The input is untouched: callers may keep it until the save succeeds.
  assert.equal(ws.patches[0], first)
  assert.equal(ws.patches[0].status, 'active')
  assert.equal('demotedAt' in ws.patches[0], false)
})

test('demotePatch keeps the rule position when it is not the first', () => {
  const ws = workspace([rule('w_1'), rule('w_2')])

  const result = demotePatch(ws, 'w_2', LATER)

  assert.deepEqual(
    result.workspace.patches.map((patch) => patch.id),
    ['w_1', 'w_2'],
  )
  assert.equal(result.workspace.patches[1], result.patch)
  assert.equal(result.workspace.patches[0], ws.patches[0], 'untouched rules are shared, not rebuilt')
})

test('demotePatch preserves version, key and unknown fields on both levels', () => {
  const ws = workspace(
    [rule('w_1', { reviewedBy: 'manual', meta: { note: '保留' } })],
    { version: 3, corrupt: false, note: '手工维护', revision: 7 },
  )

  const result = demotePatch(ws, 'w_1', LATER)

  assert.equal(result.ok, true)
  assert.equal(result.workspace.version, 3, 'a future version number is not downgraded')
  assert.equal(result.workspace.key, KEY)
  assert.equal(result.workspace.corrupt, false)
  assert.equal(result.workspace.note, '手工维护')
  assert.equal(result.workspace.revision, 7)
  assert.equal(result.patch.reviewedBy, 'manual')
  assert.deepEqual(result.patch.meta, { note: '保留' })
  assert.equal(result.patch.demotedAt, LATER)
})

test('demotePatch copies nothing when the rule is already retired', () => {
  const ws = workspace([rule('w_1')])
  const first = demotePatch(ws, 'w_1', NOW)

  const again = demotePatch(first.workspace, 'w_1', LATER)

  assert.equal(again.ok, true)
  assert.equal(again.alreadyRetired, true)
  assert.equal(again.patch, first.patch, 'the stored retired record is returned as is')
  assert.equal(again.patch.updatedAt, NOW, 'a repeat call does not bump the timestamp')
  assert.equal(again.patch.demotedAt, NOW)
  assert.equal('workspace' in again, false, 'no workspace copy is made')
})

test('demotePatch reports an unknown id and changes nothing', () => {
  const ws = workspace([rule('w_1')])
  const before = JSON.stringify(ws)

  assert.deepEqual(demotePatch(ws, 'w_999', NOW), { ok: false, error: '工作区里没有 w_999' })
  assert.equal(JSON.stringify(ws), before)
})

test('demotePatch keeps the stored timestamps when nowIso is missing or empty', () => {
  const ws = workspace([rule('w_1', { updatedAt: LATER })])

  const without = demotePatch(ws, 'w_1')
  assert.equal(without.ok, true)
  assert.equal(without.patch.updatedAt, LATER)
  assert.equal('demotedAt' in without.patch, false)

  const blank = demotePatch(ws, 'w_1', '')
  assert.equal(blank.patch.updatedAt, LATER)
  assert.equal('demotedAt' in blank.patch, false)

  // A field left over from an earlier demotion is preserved, not erased.
  const rePromoted = rule('w_2', { demotedAt: NOW })
  const kept = demotePatch(workspace([rePromoted]), 'w_2', '')
  assert.equal(kept.patch.demotedAt, NOW)
})

test('demotePatch never mutates its arguments, even when they are frozen', () => {
  const ws = deepFreeze(workspace([rule('w_1')]))

  assert.doesNotThrow(() => demotePatch(ws, 'w_1', NOW))
  const result = demotePatch(ws, 'w_1', LATER)

  assert.equal(result.ok, true)
  assert.equal(ws.patches[0].status, 'active')
})

test('listWorkspaceRules lists active rules in stored order by default', () => {
  const ws = workspace([
    rule('w_1'),
    rule('w_2', { status: 'retired' }),
    rule('w_3', { kind: 'tool_deny', target: { tool: 'bash' } }),
    rule('w_4', { status: 'proposed' }),
  ])

  assert.deepEqual(
    listWorkspaceRules(ws).map((patch) => patch.id),
    ['w_1', 'w_3'],
  )
  assert.deepEqual(
    listWorkspaceRules(ws, { includeRetired: false }).map((patch) => patch.id),
    ['w_1', 'w_3'],
  )
  assert.notEqual(listWorkspaceRules(ws), ws.patches, 'a fresh array is returned')
})

test('listWorkspaceRules includeRetired lists every rule in stored order', () => {
  const ws = workspace([
    rule('w_1'),
    rule('w_2', { status: 'retired' }),
    rule('w_3', { status: 'proposed' }),
    rule('w_4', { status: 'retired' }),
  ])

  assert.deepEqual(
    listWorkspaceRules(ws, { includeRetired: true }).map((patch) => patch.id),
    ['w_1', 'w_2', 'w_3', 'w_4'],
  )
})

test('listWorkspaceRules survives malformed workspaces, records and options', () => {
  for (const bad of [null, undefined, {}, [], { patches: null }, { patches: 'nope' }, { patches: {} }]) {
    assert.deepEqual(listWorkspaceRules(bad), [])
    assert.deepEqual(listWorkspaceRules(bad, { includeRetired: true }), [])
  }

  const ws = workspace([null, 'junk', rule('w_1'), 42, rule('w_2', { status: 'retired' })])
  assert.deepEqual(
    listWorkspaceRules(ws).map((patch) => patch.id),
    ['w_1'],
  )
  assert.equal(listWorkspaceRules(ws, null).length, 1, 'null options fall back to the default')
  assert.equal(listWorkspaceRules(ws, 'bogus').length, 1, 'non-object options fall back to the default')
  assert.equal(listWorkspaceRules(ws, { includeRetired: true }).length, 2)
})

test('activeWorkspacePromptCount counts only active prompt rules', () => {
  const ws = workspace([
    rule('w_1'),
    rule('w_2', { payload: '第二条规则' }),
    rule('w_3', { status: 'retired' }),
    rule('w_4', { status: 'proposed' }),
    rule('w_5', { kind: 'tool_deny', target: { tool: 'bash' } }),
  ])

  assert.equal(activeWorkspacePromptCount(ws), 2)
})

test('activeWorkspacePromptCount returns 0 for anything unreadable', () => {
  for (const bad of [null, undefined, {}, [], { patches: null }, { patches: 'nope' }, 'x', 7]) {
    assert.equal(activeWorkspacePromptCount(bad), 0)
  }
  assert.equal(activeWorkspacePromptCount(workspace([null, 'junk', 3])), 0)
})

test('demotePatch survives malformed input and never throws', () => {
  const ws = workspace([rule('w_1')])

  for (const bad of [null, undefined, {}, [], { patches: null }, { patches: 'nope' }, { patches: {} }]) {
    const result = demotePatch(bad, 'w_1', NOW)
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'string')
    assert.ok(result.error.startsWith('工作区里没有'), result.error)
  }

  for (const id of [null, undefined, 42, {}, [], Symbol('w_1')]) {
    const result = demotePatch(ws, id, NOW)
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'string')
  }

  // A non-string id must never match a loose record: only stored string ids do.
  const loose = workspace([rule('w_9', { id: '' })])
  assert.equal(demotePatch(loose, '', NOW).ok, false)
  assert.equal(loose.patches[0].status, 'active')

  assert.equal(ws.patches[0].status, 'active')
  assert.equal(demotePatch(null, 'w_1').ok, false)
})
