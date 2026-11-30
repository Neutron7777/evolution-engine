import test from 'node:test'
import assert from 'node:assert/strict'

import { name, startWatch, judge } from '../policies/a.js'

const CFG = { watchCalls: 8 }
const STATE = { sessionId: 's1' }

/** One signal row as `src/observe.js` would return it. */
const row = (kind, key, count) => ({ kind, key, count, firstAt: 0, lastAt: 0, detail: '' })
/** Stand-in for the recorder: only `list` is read by the policy. */
const signalsOf = (rows) => ({ list: () => rows })
const promptPatch = (why) => ({ kind: 'prompt_add', target: { section: 'self', order: 0 }, payload: 'x', why })
const toolPatch = (kind, tool) => ({ kind, target: { tool }, payload: 'x', why: '' })
const start = (patch, rows, extra = {}) =>
  startWatch({ state: STATE, patch, signals: signalsOf(rows), cfg: CFG, calls: 0, ...extra })

test('name is a', () => {
  assert.equal(name, 'a')
})

test('tool patches watch their own tool_error, not the global favourite', () => {
  const rows = [row('tool_error', 'web_fetch', 9), row('tool_error', 'bash', 3)]
  for (const kind of ['tool_deny', 'ask_before']) {
    assert.deepEqual(start(toolPatch(kind, 'bash'), rows), {
      key: 'tool_error:bash',
      startCall: 0,
      untilCall: 8,
      startCount: 3,
      verdict: null,
    })
  }
})

test('tool patches do not fall back to an unrelated failure', () => {
  // The patch targets bash, which never errored; the loudest signal is irrelevant.
  const rows = [row('tool_error', 'web_fetch', 9), row('tool_error', 'read', 4)]
  assert.equal(start(toolPatch('tool_deny', 'bash'), rows), null)
})

test('tool patches without a target tool claim nothing', () => {
  const rows = [row('tool_error', 'bash', 3)]
  assert.equal(start({ kind: 'tool_deny', why: 'tool_error:bash ×3' }, rows), null)
  assert.equal(start(toolPatch('tool_deny', '  '), rows), null)
})

test('prompt_add watches the kind:key its why names, over the global favourite', () => {
  const rows = [row('tool_error', 'web_fetch', 9), row('tool_error', 'edit', 4)]
  const patch = promptPatch('编辑连续失败 4 次（tool_error:edit ×4），写清匹配再改')
  assert.deepEqual(start(patch, rows), {
    key: 'tool_error:edit',
    startCall: 0,
    untilCall: 8,
    startCount: 4,
    verdict: null,
  })
})

test('a named signal wins even when it is thin, so no window opens', () => {
  // why points at `read` (×1): too thin, and the global favourite must not hijack it.
  const rows = [row('tool_error', 'bash', 9), row('tool_error', 'read', 1)]
  assert.equal(start(promptPatch('tool_error:read 只出现一次'), rows), null)
})

test('prompt_add without a match falls back to the most frequent signal', () => {
  const rows = [row('tool_error', 'bash', 5), row('tool_error', 'read', 3)]
  const watch = start(promptPatch('一直重复同一种错误'), rows)
  assert.equal(watch.key, 'tool_error:bash')
  assert.equal(watch.startCount, 5)

  // Empty why behaves like an unmatched one.
  assert.equal(start(promptPatch(''), rows).key, 'tool_error:bash')
})

test('why matching is bounded, so bash is not credited for bash_extra', () => {
  const rows = [row('tool_error', 'bash_extra', 3), row('tool_error', 'bash', 2)]
  const watch = start(promptPatch('tool_error:bash ×2'), rows)
  assert.equal(watch.key, 'tool_error:bash')
  assert.equal(watch.startCount, 2)

  // And the long key still matches itself.
  assert.equal(start(promptPatch('tool_error:bash_extra ×3'), rows).key, 'tool_error:bash_extra')
})

test('a tie falls back to the freshest signal, the first row listed', () => {
  const rows = [row('tool_error', 'read', 4), row('tool_error', 'bash', 4)]
  assert.equal(start(promptPatch('没有点名'), rows).key, 'tool_error:read')
})

test('unmatched prompt_add with no evidence is not watched', () => {
  assert.equal(start(promptPatch('说不清'), []), null)
})

test('a baseline of exactly 2 opens the window', () => {
  const watch = start(promptPatch('tool_error:bash ×2'), [row('tool_error', 'bash', 2)])
  assert.equal(watch.startCount, 2)
})

test('untilCall honours calls and cfg.watchCalls, defaulting to 8', () => {
  const rows = [row('tool_error', 'bash', 2)]
  const patch = promptPatch('tool_error:bash ×2')
  assert.equal(start(patch, rows, { calls: 12 }).untilCall, 20)
  assert.equal(start(patch, rows, { calls: 12, cfg: { watchCalls: 4 } }).untilCall, 16)
  assert.equal(start(patch, rows, { calls: 12, cfg: {} }).untilCall, 20)
  assert.equal(start(patch, rows, { calls: 12, cfg: { watchCalls: 'x' } }).untilCall, 20)
})

test('judge reports improved when the claimed failure did not grow', () => {
  assert.equal(judge({ watch: { startCount: 3 }, countNow: 3, calls: 8 }), 'improved')
  assert.equal(judge({ watch: { startCount: 3 }, countNow: 0, calls: 8 }), 'improved')
})

test('judge reports recurred when the claimed failure grew', () => {
  assert.equal(judge({ watch: { startCount: 3 }, countNow: 4, calls: 8 }), 'recurred')
})

test('malformed input never throws', () => {
  assert.equal(startWatch(), null)
  assert.equal(startWatch({}), null)
  assert.equal(startWatch({ state: STATE, patch: {}, signals: signalsOf([]) }), null)
  assert.equal(start({ kind: 'unknown' }, [row('tool_error', 'bash', 3)]), null)
  assert.equal(start({}, [row('tool_error', 'bash', 3)]), null)

  // A broken recorder is treated as no evidence.
  const broken = { list: () => { throw new Error('boom') } }
  assert.equal(startWatch({ state: STATE, patch: promptPatch('x'), signals: broken, cfg: CFG, calls: 0 }), null)
  assert.equal(
    startWatch({ state: STATE, patch: promptPatch('x'), signals: { list: () => null }, cfg: CFG, calls: 0 }),
    null,
  )
  // No session id means the recorder has nothing to return, as in src/observe.js.
  const scoped = { list: (sessionId) => (typeof sessionId === 'string' && sessionId !== '' ? [row('tool_error', 'bash', 3)] : []) }
  assert.equal(
    startWatch({ state: null, patch: promptPatch('x'), signals: scoped, cfg: CFG, calls: 0 }),
    null,
  )

  // Junk rows are skipped, the valid one still wins.
  const rows = [null, 42, { kind: '', key: 'x', count: 9 }, { kind: 'a:b', key: 'c', count: 9 }, row('tool_error', 'bash', 3)]
  assert.equal(start(promptPatch('没有点名'), rows).key, 'tool_error:bash')

  assert.equal(judge(), 'improved')
  assert.equal(judge({ watch: null, countNow: 'x' }), 'improved')
  assert.equal(judge({ watch: { startCount: 'bad' }, countNow: 1 }), 'recurred')
})
