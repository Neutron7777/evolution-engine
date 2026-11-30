/**
 * Tests for src/evict.js — choosing which rule loses its slot.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { TOOL_HINTS, coveredBy, inferTool, pickEvictVictim } from '../src/evict.js'

const at = (iso) => ({ updatedAt: iso })

function patchOf(overrides = {}) {
  return {
    id: 'p_x',
    kind: 'prompt_add',
    status: 'active',
    payload: '某条规则',
    evidence: { hits: 0 },
    ...at('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

test('nothing to evict when nothing is active', () => {
  assert.equal(pickEvictVictim([]), null)
  assert.equal(pickEvictVictim([patchOf({ status: 'retired' })]), null)
})

test('the weakest evidence leaves first, not the oldest rule', () => {
  const weak = patchOf({ id: 'p_weak', watch: { startCount: 4 } })
  const strong = patchOf({ id: 'p_strong', watch: { startCount: 102 } })
  assert.equal(pickEvictVictim([strong, weak]).id, 'p_weak')
})

test('an unproven rule goes before a proven one even if it is newer', () => {
  const proven = patchOf({ id: 'p_proven', watch: { startCount: 19, verdict: 'improved' } })
  const fresh = patchOf({ id: 'p_fresh', watch: { startCount: 3 } })
  assert.equal(pickEvictVictim([proven, fresh]).id, 'p_fresh')
})

test('among never-fired rules the oldest goes first', () => {
  const old = patchOf({ id: 'p_old', updatedAt: '2026-01-01T00:00:00.000Z' })
  const fresh = patchOf({ id: 'p_new', updatedAt: '2026-02-01T00:00:00.000Z' })
  assert.equal(pickEvictVictim([fresh, old]).id, 'p_old')
})

test('the rule protecting the same tool is never evicted for itself', () => {
  const readRule = patchOf({ id: 'p_read', payload: 'read 找不到时先确认路径' })
  const writeRule = patchOf({ id: 'p_write', payload: '写文件前先重读', evidence: { hits: 2 } })
  assert.equal(pickEvictVictim([readRule, writeRule], { tool: 'read' }).id, 'p_write')
  assert.equal(pickEvictVictim([readRule], { tool: 'read' }), null)
})

test('a hint excludes the rule that already covers the same tool', () => {
  const writeRule = patchOf({ id: 'p_write', payload: '写文件前先重读' })
  const other = patchOf({ id: 'p_bash', payload: '调用 bash 前补齐 description', evidence: { hits: 1 } })
  const victim = pickEvictVictim([writeRule, other], { tool: 'write', hints: ['write', '写入', '写文件'] })
  assert.equal(victim.id, 'p_bash')
})

test('a rule installed moments ago is exempt', () => {
  const fresh = patchOf({ id: 'p_fresh', evidence: { hits: 0 } })
  const older = patchOf({ id: 'p_older', evidence: { hits: 1 } })
  assert.equal(pickEvictVictim([fresh, older], { exclude: ['p_fresh'] }).id, 'p_older')
})

test('deny rules are not candidates — only prompt slots compete', () => {
  const deny = patchOf({ id: 'p_deny', kind: 'tool_deny', evidence: { hits: 0 } })
  const prompt = patchOf({ id: 'p_prompt', evidence: { hits: 3 } })
  assert.equal(pickEvictVictim([deny, prompt]).id, 'p_prompt')
})

test('the tool map is the single canonical definition', () => {
  assert.deepEqual(Object.keys(TOOL_HINTS).sort(), [
    'bash',
    'edit',
    'read',
    'subagent',
    'web_fetch',
    'web_search',
    'write',
  ])
  assert.ok(Object.isFrozen(TOOL_HINTS))
  for (const hints of Object.values(TOOL_HINTS)) {
    assert.ok(Array.isArray(hints) && hints.length > 0)
  }
})

test('inferTool reads both Chinese and English rule text', () => {
  assert.equal(inferTool({ payload: 'read 找不到时先确认路径' }), 'read')
  assert.equal(inferTool({ payload: 'Read the file twice before editing it' }), 'read')
  assert.equal(inferTool({ payload: '写文件前先重读' }), 'write')
  assert.equal(inferTool({ payload: '调用 bash 前补齐 description' }), 'bash')
  assert.equal(inferTool({ payload: '抓取网页失败先检查 URL 编码' }), 'web_fetch')
  assert.equal(inferTool({ payload: '搜索前先想清楚关键词' }), 'web_search')
  assert.equal(inferTool({ payload: '子代理返回空结果时先缩小任务' }), 'subagent')
})

test('inferTool prefers the watch key and tolerates empty input', () => {
  assert.equal(inferTool({ payload: '与本条无关', watch: { key: 'tool_error:web_fetch' } }), 'web_fetch')
  assert.equal(inferTool({ payload: 'read 相关', watch: { key: 'tool_error:bash' } }), 'bash')
  assert.equal(inferTool({ payload: '任意规则', watch: { key: 'tool_error:subagent · timeout' } }), 'subagent')
  assert.equal(inferTool(), '')
  assert.equal(inferTool(null), '')
  assert.equal(inferTool({}), '')
  assert.equal(inferTool({ payload: '与本条无关', watch: { key: 'tool_error:unknown' } }), '')
  // Word-boundary matching keeps "read" out of unrelated English words.
  assert.equal(inferTool({ payload: 'this thread is already resolved' }), '')
})

test('coveredBy reads payload plus watch key and never throws on empty input', () => {
  assert.equal(coveredBy({ payload: '读取文件前先确认路径' }, 'read'), true)
  assert.equal(coveredBy({ payload: '写文件前先重读' }, 'read'), false)
  assert.equal(coveredBy({ payload: '任意规则', watch: { key: 'tool_error:read' } }, 'read'), true)
  assert.equal(coveredBy({ payload: '任意规则' }, ''), false)
  assert.equal(coveredBy(null, 'read'), false)
  assert.equal(coveredBy({}, 'read'), false)
  assert.equal(coveredBy({ payload: '抓取网页失败' }, 'web-fetch'), true)
  // An unknown tool still covers itself by name.
  assert.equal(coveredBy({ payload: '调用 glob 前传 pattern' }, 'glob'), true)
})

test('coveredBy extras only supplement the default map', () => {
  const patch = { payload: '先看退出码' }
  assert.equal(coveredBy(patch, 'bash'), false)
  assert.equal(coveredBy(patch, 'bash', ['退出码']), true)
  assert.equal(coveredBy(patch, 'bash', 'not-an-array'), false)
  assert.equal(coveredBy(patch, 'bash', [null, '', '  ']), false)
})

test('default mapping: a read rule is not evicted to make room for a read rule', () => {
  const readRule = patchOf({ id: 'p_read', payload: '读取文件失败时先确认路径是否存在', watch: { startCount: 5 } })
  const bashRule = patchOf({ id: 'p_bash', payload: '调用 bash 前补齐 description', watch: { startCount: 99 } })
  // The bash rule has stronger evidence, so it must be the one that leaves.
  assert.equal(pickEvictVictim([readRule, bashRule], { tool: 'read' }).id, 'p_bash')
  assert.equal(pickEvictVictim([readRule], { tool: 'read' }), null)
  assert.equal(pickEvictVictim([readRule], { tool: 'read', hints: ['完全无关的词'] }), null)
})

test('a rule watched on a tool is protected for it even when the words name another', () => {
  const watched = patchOf({ id: 'p_watched', payload: '调用 bash 前补齐 description', watch: { key: 'tool_error:edit', startCount: 1 } })
  const weak = patchOf({ id: 'p_weak', payload: '写文件前先重读', watch: { startCount: 0 } })
  assert.equal(pickEvictVictim([watched, weak], { tool: 'edit' }).id, 'p_weak')
  assert.equal(pickEvictVictim([watched], { tool: 'edit' }), null)
})

test('an empty tool leaves every rule evictable', () => {
  const weak = patchOf({ id: 'p_weak', payload: '读取文件前先确认路径', watch: { startCount: 1 } })
  const strong = patchOf({ id: 'p_strong', payload: '写文件前先重读', watch: { startCount: 9 } })
  assert.equal(pickEvictVictim([weak, strong], { tool: '' }).id, 'p_weak')
  assert.equal(pickEvictVictim([weak, strong], { tool: null }).id, 'p_weak')
  assert.equal(pickEvictVictim([weak, strong], {}).id, 'p_weak')
})

test('with no tool, explicit hints still exclude the rule they describe', () => {
  const covered = patchOf({ id: 'p_covered', payload: '先看退出码' })
  const other = patchOf({ id: 'p_other', payload: '写文件前先重读', evidence: { hits: 1 } })
  assert.equal(pickEvictVictim([covered, other], { hints: ['退出码'] }).id, 'p_other')
})
