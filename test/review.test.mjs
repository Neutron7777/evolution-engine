import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_REVIEW, buildReviewRequest, collectText, parseVerdict } from '../src/review.js'

test('parseVerdict reads a plain JSON verdict', () => {
  assert.deepEqual(parseVerdict('{"verdict":"approve","reason":"narrow and supported"}'), {
    verdict: 'approve',
    reason: 'narrow and supported',
  })
})

test('parseVerdict survives a fenced or chatty reply', () => {
  const reply = 'Sure.\n```json\n{"verdict": "reject", "reason": "blanket ban"}\n```\n'
  assert.equal(parseVerdict(reply).verdict, 'reject')
})

test('parseVerdict falls back to keywords, then unclear', () => {
  assert.equal(parseVerdict('I would APPROVE this.').verdict, 'approve')
  assert.equal(parseVerdict('reject: too broad').verdict, 'reject')
  assert.equal(parseVerdict('').verdict, 'unclear')
  assert.equal(parseVerdict('no idea').verdict, 'unclear')
  assert.equal(parseVerdict(null).verdict, 'unclear')
})

test('parseVerdict ignores a JSON object without a usable verdict', () => {
  assert.equal(parseVerdict('{"answer":"yes"}').verdict, 'unclear')
})

test('buildReviewRequest names the scope and the evidence', () => {
  const { system, user } = buildReviewRequest({
    patch: {
      kind: 'tool_deny',
      target: { tool: 'bash', match: 'python ' },
      payload: '这台机器没有 python，用 python3',
      why: '同一处失败 3 次',
    },
    signals: [{ kind: 'tool_error', key: 'bash', count: 3, detail: 'exit 127' }],
  })
  assert.match(system, /exactly one JSON object/)
  assert.match(user, /tool "bash"/)
  assert.match(user, /python /)
  assert.match(user, /tool_error:bash x3 — exit 127/)
  assert.match(user, /同一处失败 3 次/)
})

test('buildReviewRequest marks a blanket rule as every call', () => {
  const { user } = buildReviewRequest({
    patch: { kind: 'tool_deny', target: { tool: 'bash' }, payload: 'no bash' },
  })
  assert.match(user, /EVERY call/)
  assert.match(user, /\(none recorded\)/)
})

test('buildReviewRequest caps long text', () => {
  const { user } = buildReviewRequest({ patch: { kind: 'prompt_add', payload: 'x'.repeat(2000) } })
  assert.ok(user.includes('x'.repeat(600)))
  assert.ok(!user.includes('x'.repeat(601)))
})

test('collectText joins only visible deltas', () => {
  const chunks = [
    { type: 'reasoning-delta', text: 'thinking' },
    { type: 'text-delta', text: '{"verdict"' },
    { type: 'text-delta', text: ':"approve"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.equal(collectText(chunks), '{"verdict":"approve"}')
  assert.equal(collectText(undefined), '')
})

test('default chain starts cheap and ends with a working fallback', () => {
  assert.equal(DEFAULT_REVIEW.chain[0].provider, 'siliconflow')
  assert.equal(DEFAULT_REVIEW.chain[0].reasoningEffort, 'low')
  assert.ok(DEFAULT_REVIEW.chain.length >= 2)
  assert.ok(DEFAULT_REVIEW.maxTokens >= 800)
})

test('a stored verdict survives normalizeState', async () => {
  const { normalizeState } = await import('../src/state.js')
  const state = normalizeState(
    {
      version: 1,
      seq: 1,
      patches: [
        {
          id: 'p_001',
          kind: 'prompt_add',
          payload: 'rule',
          status: 'proposed',
          review: { verdict: 'approve', reason: 'ok', provider: 'zhipu', model: 'glm', effort: null, at: 'x' },
        },
      ],
    },
    's',
  )
  assert.equal(state.patches[0].review.verdict, 'approve')
  assert.equal(state.patches[0].review.provider, 'zhipu')
})

test('a malformed verdict is dropped rather than guessed', async () => {
  const { normalizeState } = await import('../src/state.js')
  const state = normalizeState(
    { version: 1, patches: [{ id: 'p_001', kind: 'prompt_add', payload: 'r', review: { verdict: 'maybe' } }] },
    's',
  )
  assert.equal(state.patches[0].review, undefined)
})
