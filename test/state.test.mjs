/**
 * Tests for src/state.js — pure functions, no I/O.
 *
 * Every rejection test also proves the state did not change, matching the v0.1
 * rule "a refusal never mutates".
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ACTIONS,
  DEFAULTS,
  KINDS,
  STATE_VERSION,
  activeCount,
  activeOf,
  describePatch,
  emptyState,
  enablePatch,
  normalizeState,
  revokePatch,
  setPaused,
  validateAdd,
} from '../src/state.js'

const NOW = '2026-01-01T00:00:00.000Z'
const LATER = '2026-01-02T00:00:00.000Z'
const OBSERVE = { ...DEFAULTS, mode: 'observe' }
const AUTO = { ...DEFAULTS, mode: 'auto' }

/** Minimal valid patch fixture used where validateAdd cannot produce it. */
function rawPatch(overrides = {}) {
  return {
    id: 'p_001',
    sessionId: 's1',
    rev: 1,
    kind: 'tool_deny',
    target: { tool: 'bash' },
    payload: '用 python3',
    status: 'proposed',
    why: '',
    evidence: { hits: 0, lastHitAt: null },
    createdBy: 'agent',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

/** Build a canonical state from raw JSON-ish input. */
function built(sessionId, raw) {
  return normalizeState({ version: STATE_VERSION, sessionId, ...raw }, sessionId)
}

/** The convention the project owner uses: apply a successful add result. */
function applyAdd(state, result) {
  state.seq += 1
  state.patches.push(result.patch)
  return result.patch
}

/** Add and apply one patch, throwing when it was unexpectedly rejected. */
function add(state, args, cfg = OBSERVE, now = NOW) {
  const result = validateAdd(state, args, cfg, now)
  assert.equal(result.ok, true, result.ok ? '' : result.error)
  return applyAdd(state, result)
}

/** Fill a state with `count` active patches of one kind (auto mode). */
function seed(state, count, kind = 'tool_deny', cfg = AUTO) {
  for (let index = 0; index < count; index += 1) {
    const args =
      kind === 'prompt_add'
        ? { kind, text: `规则 ${index}`, why: '重复失败' }
        : { kind, tool: `tool_${index}`, text: `理由 ${index}`, why: '重复失败' }
    add(state, args, cfg)
  }
  return state
}

function errorOf(result) {
  assert.equal(result.ok, false)
  assert.equal(typeof result.error, 'string')
  assert.ok(result.error.length > 0)
  assert.ok(!result.error.includes('\n'), 'error must be one line')
  return result.error
}

test('exports the contract constants', () => {
  assert.equal(STATE_VERSION, 1)
  assert.deepEqual(KINDS, ['prompt_add', 'tool_deny', 'ask_before'])
  assert.deepEqual(ACTIONS, ['add', 'list', 'enable', 'revoke', 'pause', 'signals'])
  assert.deepEqual(DEFAULTS, {
    mode: 'observe',
    maxActivePatches: 6,
    maxPromptPatches: 3,
    maxPromptChars: 400,
    persist: true,
    watchCalls: 8,
    autoPromote: true,
    autoPromoteAfter: 2,
    globalPromote: true,
    globalPromoteAfter: 2,
  })
})

test('emptyState returns a fresh, complete session state', () => {
  const state = emptyState('s1')
  assert.deepEqual(state, {
    version: 1,
    sessionId: 's1',
    seq: 0,
    paused: false,
    patches: [],
    signals: [],
    counters: { calls: 0, errors: 0, repeats: 0, cwd: '', policy: '' },
    ledger: [],
  })
  state.patches.push(rawPatch())
  assert.deepEqual(emptyState('s1').patches, [], 'fresh arrays are not shared')
  assert.equal(emptyState().sessionId, '')
})

test('normalizeState tolerates missing and wrongly typed fields', () => {
  assert.deepEqual(normalizeState(null, 's1'), emptyState('s1'))
  assert.deepEqual(normalizeState(undefined, 's1'), emptyState('s1'))
  assert.deepEqual(normalizeState('garbage', 's1'), emptyState('s1'))
  assert.deepEqual(normalizeState([], 's1'), emptyState('s1'))

  const state = normalizeState(
    { version: 2, seq: 'x', paused: 'true', patches: 'nope' },
    's1',
  )
  assert.equal(state.version, 1)
  assert.equal(state.seq, 0)
  assert.equal(state.paused, false)
  assert.deepEqual(state.patches, [])
})

test('normalizeState repairs patch fields and drops unusable entries', () => {
  const state = built('s1', {
    seq: 2,
    paused: true,
    patches: [
      { id: 'p_001', kind: 'prompt_add' },
      rawPatch({ id: 'p_002', status: 'bogus', evidence: { hits: -3, lastHitAt: 5 } }),
      { id: 'p_003', kind: 'not_a_kind' },
      { kind: 'tool_deny' },
      'junk',
      rawPatch({ id: 'p_002' }),
    ],
  })

  assert.equal(state.paused, true)
  assert.equal(state.patches.length, 2)
  const [prompt, tool] = state.patches
  assert.equal(prompt.id, 'p_001')
  assert.equal(prompt.status, 'proposed')
  assert.deepEqual(prompt.target, { section: 'self', order: 0 })
  assert.equal(prompt.sessionId, 's1')
  assert.deepEqual(prompt.evidence, { hits: 0, lastHitAt: null })
  assert.equal(prompt.createdBy, 'agent')
  assert.equal(tool.id, 'p_002')
  assert.equal(tool.status, 'proposed')
  assert.deepEqual(tool.evidence, { hits: 0, lastHitAt: null })
  assert.equal(tool.sessionId, 's1')
})

test('normalizeState keeps seq ahead of stored ids and preserves corrupt', () => {
  const state = built('s1', { seq: 1, patches: [rawPatch({ id: 'p_009' })] })
  assert.equal(state.seq, 9)

  const corrupt = normalizeState({ corrupt: true, patches: [] }, 's1')
  assert.equal(corrupt.corrupt, true)
})

test('activeOf and activeCount filter by status and kind', () => {
  const state = built('s1', {
    patches: [
      rawPatch({ id: 'p_001', status: 'active', kind: 'prompt_add' }),
      rawPatch({ id: 'p_002', status: 'active', kind: 'tool_deny' }),
      rawPatch({ id: 'p_003', status: 'proposed', kind: 'tool_deny' }),
      rawPatch({ id: 'p_004', status: 'retired', kind: 'tool_deny' }),
    ],
  })

  assert.deepEqual(
    activeOf(state).map((patch) => patch.id),
    ['p_001', 'p_002'],
  )
  assert.equal(activeCount(state), 2)
  assert.equal(activeCount(state, 'prompt_add'), 1)
  assert.equal(activeCount(state, 'tool_deny'), 1)
  assert.equal(activeCount(state, 'ask_before'), 0)
  assert.deepEqual(activeOf(null), [])
  assert.equal(activeCount(undefined), 0)
})

test('validateAdd in observe mode creates a proposed patch without mutating', () => {
  const state = emptyState('s1')
  const before = structuredClone(state)

  const result = validateAdd(
    state,
    { kind: 'tool_deny', tool: 'bash', match: 'python ', text: '  这台机器没有 python，用 python3  ', why: ' 失败 3 次 ' },
    OBSERVE,
    NOW,
  )

  assert.equal(result.ok, true)
  const patch = result.patch
  assert.equal(patch.id, 'p_001')
  assert.equal(patch.sessionId, 's1')
  assert.equal(patch.rev, 1)
  assert.equal(patch.kind, 'tool_deny')
  assert.deepEqual(patch.target, { tool: 'bash', match: 'python ' })
  assert.equal(patch.payload, '这台机器没有 python，用 python3')
  assert.equal(patch.status, 'proposed')
  assert.equal(patch.why, '失败 3 次')
  assert.deepEqual(patch.evidence, { hits: 0, lastHitAt: null })
  assert.equal(patch.createdBy, 'agent')
  assert.equal(patch.createdAt, NOW)
  assert.equal(patch.updatedAt, NOW)

  // Purity: the caller applies the result, the function does not.
  assert.deepEqual(state, before)

  applyAdd(state, result)
  assert.equal(state.seq, 1)
  assert.equal(state.patches.length, 1)

  const second = add(state, { kind: 'ask_before', tool: 'bash', text: '先问一下' })
  assert.equal(second.id, 'p_002')
})

test('validateAdd in auto mode creates an active patch', () => {
  const state = emptyState('s1')
  const patch = add(state, { kind: 'prompt_add', text: '别用 emoji' }, AUTO)
  assert.equal(patch.status, 'active')
  assert.deepEqual(patch.target, { section: 'self', order: 0 })
  assert.equal(activeCount(state, 'prompt_add'), 1)
})

test('validateAdd pads the id and keeps match text verbatim', () => {
  const state = emptyState('s1')
  state.seq = 41
  const patch = add(state, { kind: 'tool_deny', tool: '  bash  ', match: '  --recursive ', text: '别递归' })
  assert.equal(patch.id, 'p_042')
  assert.equal(patch.target.tool, 'bash', 'tool is trimmed')
  assert.equal(patch.target.match, '  --recursive ', 'match is not trimmed')
})

test('validateAdd rejects bad input without changing the state', () => {
  const state = emptyState('s1')
  state.patches.push(rawPatch({ id: 'p_001', status: 'active' }))
  state.seq = 1
  const before = structuredClone(state)

  assert.match(errorOf(validateAdd(state, { kind: 'bogus', text: 'x' }, OBSERVE, NOW)), /kind 必须是/)
  assert.match(errorOf(validateAdd(state, { kind: 'tool_deny', tool: 'bash', text: '   ' }, OBSERVE, NOW)), /text 不能为空/)
  assert.match(errorOf(validateAdd(state, { kind: 'tool_deny', text: 'x' }, OBSERVE, NOW)), /tool_deny 需要 tool 参数/)
  assert.match(errorOf(validateAdd(state, { kind: 'ask_before', tool: '  ', text: 'x' }, OBSERVE, NOW)), /ask_before 需要 tool 参数/)
  assert.match(
    errorOf(validateAdd(state, { kind: 'tool_deny', tool: 'self_patch', text: 'x' }, OBSERVE, NOW)),
    /不能拦截 self_patch 自己/,
  )
  assert.match(errorOf(validateAdd(state, {}, OBSERVE, NOW)), /kind 必须是/)

  assert.deepEqual(state, before, 'rejections never touch the state')
})

test('validateAdd enforces maxPromptChars at the boundary', () => {
  const state = emptyState('s1')
  const exact = '字'.repeat(DEFAULTS.maxPromptChars)
  assert.equal(validateAdd(state, { kind: 'prompt_add', text: exact }, OBSERVE, NOW).ok, true)

  const over = `${exact}字`
  const error = errorOf(validateAdd(state, { kind: 'prompt_add', text: over }, OBSERVE, NOW))
  assert.match(error, /text 超长：401 > 400 字/)
})

test('validateAdd refuses prompt patches beyond maxPromptPatches', () => {
  const state = seed(emptyState('s1'), DEFAULTS.maxPromptPatches, 'prompt_add')
  const before = structuredClone(state)

  const observeError = errorOf(
    validateAdd(state, { kind: 'prompt_add', text: '再来一条' }, OBSERVE, NOW),
  )
  assert.match(observeError, /prompt 规则已到上限 3 条，先 revoke 一条/)
  // v0.1 semantics: the cap is checked in observe mode too.
  assert.deepEqual(state, before)

  const autoError = errorOf(validateAdd(state, { kind: 'prompt_add', text: '再来一条' }, AUTO, NOW))
  assert.match(autoError, /prompt 规则已到上限 3 条/)
})

test('validateAdd refuses any patch when active patches are at the cap', () => {
  const state = seed(emptyState('s1'), DEFAULTS.maxActivePatches, 'tool_deny')
  const before = structuredClone(state)

  const error = errorOf(
    validateAdd(state, { kind: 'ask_before', tool: 'bash', text: '先问一下' }, AUTO, NOW),
  )
  assert.match(error, /生效中的补丁已到上限 6 条，先 revoke 一条/)
  assert.deepEqual(state, before)
})

test('validateAdd honours custom cap config', () => {
  const tight = { ...DEFAULTS, maxPromptPatches: 1, maxActivePatches: 1, maxPromptChars: 5 }
  const state = emptyState('s1')
  add(state, { kind: 'prompt_add', text: '12345' }, AUTO, NOW)
  assert.match(
    errorOf(validateAdd(state, { kind: 'prompt_add', text: '小规则' }, tight, NOW)),
    /prompt 规则已到上限 1 条/,
  )
  assert.match(
    errorOf(validateAdd(state, { kind: 'tool_deny', tool: 'bash', text: 'x' }, tight, NOW)),
    /生效中的补丁已到上限 1 条/,
  )
})

test('enablePatch activates a proposed patch and keeps the input intact', () => {
  const state = seed(emptyState('s1'), 1, 'tool_deny', OBSERVE)
  const proposed = state.patches[0]
  assert.equal(proposed.status, 'proposed')
  const before = structuredClone(state)

  const result = enablePatch(state, 'p_001', OBSERVE, LATER)
  assert.equal(result.ok, true)
  assert.equal(result.patch.status, 'active')
  assert.equal(result.patch.updatedAt, LATER)
  assert.equal(result.alreadyActive, undefined)
  assert.deepEqual(state, before, 'enablePatch returns a new patch')

  // The owner replaces the stored entry with the returned patch.
  state.patches = state.patches.map((patch) => (patch.id === result.patch.id ? result.patch : patch))
  assert.equal(activeCount(state), 1)

  const again = enablePatch(state, 'p_001', OBSERVE, LATER)
  assert.equal(again.ok, true)
  assert.equal(again.alreadyActive, true)
  assert.equal(again.patch, state.patches[0], 'already active returns the stored patch')
})

test('enablePatch rejects unknown ids, paused states and the prompt cap', () => {
  const state = emptyState('s1')
  seed(state, DEFAULTS.maxPromptPatches, 'prompt_add', AUTO)
  state.patches.push(
    rawPatch({ id: 'p_010', kind: 'prompt_add', status: 'proposed', payload: '再一条' }),
  )
  state.seq = 10
  const before = structuredClone(state)

  assert.match(errorOf(enablePatch(state, 'p_999', OBSERVE, LATER)), /找不到补丁 p_999/)
  assert.match(
    errorOf(enablePatch(state, 'p_010', OBSERVE, LATER)),
    /prompt 规则已到上限 3 条，先 revoke 一条/,
  )
  assert.deepEqual(state, before)

  const paused = seed(emptyState('s2'), 1, 'tool_deny', OBSERVE)
  paused.paused = true
  assert.match(
    errorOf(enablePatch(paused, 'p_001', OBSERVE, LATER)),
    /当前是暂停状态，先 action:"pause", paused:false 再启用/,
  )
})

test('enablePatch does not apply the prompt cap to policy patches', () => {
  const state = emptyState('s1')
  seed(state, DEFAULTS.maxPromptPatches, 'prompt_add', AUTO)
  state.patches.push(rawPatch({ id: 'p_010', kind: 'tool_deny', status: 'proposed' }))
  const result = enablePatch(state, 'p_010', OBSERVE, LATER)
  assert.equal(result.ok, true)
  assert.equal(result.patch.status, 'active')
})

test('revokePatch retires a patch, is idempotent and keeps the input intact', () => {
  const state = seed(emptyState('s1'), 1, 'tool_deny', AUTO)
  const before = structuredClone(state)

  const result = revokePatch(state, 'p_001', LATER)
  assert.equal(result.ok, true)
  assert.equal(result.patch.status, 'retired')
  assert.equal(result.patch.updatedAt, LATER)
  assert.equal(result.alreadyRetired, undefined)
  assert.deepEqual(state, before)

  state.patches = [result.patch]
  const again = revokePatch(state, 'p_001', LATER)
  assert.equal(again.ok, true)
  assert.equal(again.alreadyRetired, true)
  assert.equal(again.patch.status, 'retired')

  assert.match(errorOf(revokePatch(state, 'p_404')), /找不到补丁 p_404/)
})

test('revokePatch works while paused', () => {
  const state = seed(emptyState('s1'), 1, 'tool_deny', AUTO)
  state.paused = true
  assert.equal(revokePatch(state, 'p_001', LATER).ok, true)
})

test('setPaused returns the new flag without mutating the state', () => {
  const state = emptyState('s1')
  assert.equal(setPaused(state, true), true)
  assert.equal(state.paused, false)
  assert.equal(setPaused(state, false), false)

  state.paused = false
  assert.equal(setPaused(state, undefined), true, 'omitted next toggles')
  assert.equal(setPaused(state, 'nope'), true, 'non-boolean toggles')
  state.paused = true
  assert.equal(setPaused(state, undefined), false)
  assert.equal(setPaused(undefined, undefined), true)
})

test('describePatch renders one line with id, status, kind, hits, payload', () => {
  assert.equal(
    describePatch(rawPatch({ id: 'p_001', status: 'active', evidence: { hits: 2, lastHitAt: NOW } })),
    'p_001 [active] tool_deny bash · hits 2 · 用 python3',
  )
  assert.equal(
    describePatch(
      rawPatch({
        id: 'p_002',
        kind: 'prompt_add',
        target: { section: 'self', order: 0 },
        status: 'proposed',
        payload: '别用 emoji',
      }),
    ),
    'p_002 [proposed] prompt_add · hits 0 · 别用 emoji',
  )
  assert.equal(
    describePatch(rawPatch({ id: 'p_003', target: { tool: 'bash', match: 'python ' } })),
    'p_003 [proposed] tool_deny bash ~ python  · hits 0 · 用 python3',
  )
  assert.equal(describePatch(null), '')
})
