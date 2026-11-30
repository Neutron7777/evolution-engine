/**
 * Tests for src/strengthen.js — the one-pass message rewriter.
 *
 * Pure functions only: the model call lives in index.js, so everything here can
 * be pinned down without a provider.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildStrengthenRequest, cleanStrengthened, composeMessage, endsCleanly, isCompleteTaskOrder, missingSections, shouldStrengthen, truncateAtBoundary } from '../src/strengthen.js'

test('acknowledgements and one-liners pass through untouched', () => {
  for (const text of ['好', '好的。', '行', '继续', 'ok', 'OK!', '嗯嗯']) {
    assert.equal(shouldStrengthen(text), false, text)
  }
  // A short request is still a request: coverage matters more than length.
  assert.equal(shouldStrengthen('帮我看看'), true)
})

test('explicit bypasses and already-rewritten messages are skipped', () => {
  assert.equal(shouldStrengthen('/self list'), false)
  assert.equal(shouldStrengthen('!原样发送这条'), false)
  assert.equal(shouldStrengthen('【强化后的指令】\n做点事'), false)
})

test('a real instruction is strengthened', () => {
  assert.equal(shouldStrengthen('帮我用 python 写一个把图片批量转成 webp 的脚本，放在 tools 里'), true)
})

test('discussion and opinions pass through untouched', () => {
  // These are the messages that used to get mangled into fake tasks.
  assert.equal(shouldStrengthen('不，我觉得不是你说的这个问题，是因为它给的要求很多很详细'), false)
  assert.equal(shouldStrengthen('现在你觉得还能怎么做'), false)
  assert.equal(shouldStrengthen('是不是因为提示词太弱了？'), false)
  assert.equal(shouldStrengthen('为什么呢'), false)
})

test('a directive that mentions an opinion is still a task', () => {
  assert.equal(shouldStrengthen('我觉得应该把强化器单独拆出来，不要混在回复里'), true)
})

test('all-mode strengthens discussion too', () => {
  assert.equal(shouldStrengthen('现在你觉得这个项目还能怎么继续往下做', { strengthenMode: 'all' }), true)
})

test('the request asks for expansion into a task order, not a rephrase', () => {
  const { system, user } = buildStrengthenRequest('把项目收尾')
  // It must stay a filter, not a chat partner.
  assert.match(system, /不是助手/)
  assert.match(system, /不反问/)
  // The failure the user caught: dropping a clause of the original.
  assert.match(system, /每一个要求都要保留/)
  assert.match(system, /漏掉任何一件都算失败/)
  // Expansion, not adjectives.
  assert.match(system, /交付物/)
  assert.match(system, /验收/)
  assert.match(system, /假设/)
  assert.match(system, /不要用形容词/)
  assert.equal(user, '把项目收尾')
})

test('cleanStrengthened unwraps fences and drops a question back', () => {
  assert.equal(cleanStrengthened('```\n把脚本写进 tools/ 并跑通\n```'), '把脚本写进 tools/ 并跑通')
  assert.equal(cleanStrengthened('指令：把脚本写进 tools/'), '把脚本写进 tools/')
  assert.equal(cleanStrengthened('你要不要先确认一下？'), '')
  assert.equal(cleanStrengthened('   '), '')
})

test('over-long output is cut at a sentence end, never masked with an ellipsis', () => {
  const sentence = '第一句做完。第二句也做完。第三句还没写完但已经超出预算了'
  const out = cleanStrengthened(sentence, { strengthenMaxChars: 14 })
  assert.ok(out.length <= 14, `got ${out.length}`)
  assert.ok(out.endsWith('。'))
  assert.ok(!out.endsWith('…'))
})

test('over-long output with no sentence end is refused, not padded', () => {
  assert.equal(truncateAtBoundary('一二三四五六七八九十', 4), '')
  assert.equal(cleanStrengthened('一二三四五六七八九十', { strengthenMaxChars: 4 }), '')
})

test('a decimal point or path dot is not a sentence boundary', () => {
  assert.equal(truncateAtBoundary('价格 3.5 元一直写到超出预算', 6), '')
})

test('cleanStrengthened caps runaway output', () => {
  const long = '很长的指令'.repeat(200)
  const out = cleanStrengthened(long, { strengthenMaxChars: 50 })
  assert.ok(out.length <= 51, `got ${out.length}`)
})

test('a truncated task order is rejected, not shipped', () => {
  const cut = '目标：改点东西\n要做：\n- 扫描源码\n交付物：源码\n明确不做：不加新功能；'
  assert.equal(isCompleteTaskOrder(cut), false)
  const full = '目标：改点东西\n要做：\n- 扫描\n交付物：源码\n明确不做：不加功能\n验收：构建通过\n投入：30 分钟\n假设：无'
  assert.equal(isCompleteTaskOrder(full), true)
})

test('a task order cut inside its last assumption is not complete', () => {
  // The failure that started this: all seven headings printed, then the text
  // stops in the middle of the third assumption. Counting headings cannot see it.
  const cut = [
    '目标：把强化器拆成独立模块',
    '要做：',
    '- 扫源码',
    '- 补测试',
    '交付物：改两个文件',
    '明确不做：不装依赖',
    '验收：测试全绿',
    '投入：30 分钟',
    '假设：',
    '- 第一，输出目录是 tools',
    '- 第二，先跑全量测试',
    '- 第三，先不动 evict.js，因为',
  ].join('\n')
  assert.equal(endsCleanly(cut), false)
  assert.deepEqual(missingSections(cut), []) // every heading printed; the cut is what fails
  assert.equal(isCompleteTaskOrder(cut), false)
})

test('an order that stops at the assumption heading is not complete', () => {
  const body = '目标：a\n要做：b\n交付物：c\n明确不做：d\n验收：e\n投入：f'
  assert.equal(endsCleanly(`${body}\n假设`), false) // heading printed, body never arrived
  assert.equal(endsCleanly(`${body}\n假设：`), false) // heading plus a colon is not an answer
  assert.equal(isCompleteTaskOrder(`${body}\n假设`), false)
  assert.equal(isCompleteTaskOrder(`${body}\n假设：`), false)
})

test('a task order ending on 「假设：无」 is complete', () => {
  const done = '目标：加导出\n要做：\n- 扫源码\n交付物：改两个文件\n明确不做：不装依赖\n验收：npm test 全绿\n投入：20 分钟\n假设：无'
  assert.equal(endsCleanly(done), true) // 「无」 is an answer, not a dangling word
  assert.equal(isCompleteTaskOrder(done), true)
})

test('six of the seven headings are enough, five are not', () => {
  const six = '目标：a\n要做：b\n交付物：c\n明确不做：d\n验收：e\n投入：20 分钟'
  assert.deepEqual(missingSections(six), ['假设'])
  assert.equal(isCompleteTaskOrder(six), true)
  const five = '目标：a\n要做：b\n交付物：c\n明确不做：d\n验收：e'
  assert.deepEqual(missingSections(five), ['投入', '假设'])
  assert.equal(isCompleteTaskOrder(five), false)
})

test('endsCleanly reads the ending, not the mood', () => {
  assert.equal(endsCleanly(''), false) // nothing to end
  assert.equal(endsCleanly('   \n  '), false)
  assert.equal(endsCleanly('目标：改点东西，'), false) // comma: the sentence was still going
  assert.equal(endsCleanly('目标：改点东西。'), true) // full stop: it ended
  assert.equal(endsCleanly('先跑测试（npm test）'), true) // a closing bracket ends a sentence
  assert.equal(endsCleanly('还没想好，先这样…'), true) // so does the ellipsis
  assert.equal(endsCleanly('假设：无'), true)
  assert.equal(endsCleanly('要做：\n- 扫描源码'), true) // a list item may end on its last word
  assert.equal(endsCleanly('要做：'), false) // heading with no body
  assert.equal(endsCleanly('写入前先备份-'), false) // dangling dash
  assert.equal(endsCleanly('输出到（临时目录'), false) // bracket never closed
})

test('endsCleanly does not punish bullets that end on an ordinary word', () => {
  assert.equal(endsCleanly('假设：产物放在本地'), true)
  assert.equal(endsCleanly('假设：只改 src 里的文件'), true)
  assert.equal(endsCleanly('交付物：tools/build.py'), true)
  assert.equal(endsCleanly('假设：先按现有 naming 规则'), true)
})

test('missingSections names the headings that never printed', () => {
  const cut = '目标：改点东西\n要做：\n- 扫描源码\n交付物：源码'
  assert.deepEqual(missingSections(cut), ['明确不做', '验收', '投入', '假设'])
  const full = '目标：a\n要做：b\n交付物：c\n明确不做：d\n验收：e\n投入：f\n假设：无'
  assert.deepEqual(missingSections(full), [])
  // Prose that contains a section word is not that section.
  const prose = '目标：a\n要做：b\n交付物：c\n明确不做：d\n验收：e\n投入：f\n我假设输出目录是 tools'
  assert.deepEqual(missingSections(prose), ['假设'])
})

test('markdown decoration does not hide a heading', () => {
  const decorated = [
    '## 目标：改点东西',
    '**要做**：',
    '- 扫描源码',
    '**交付物：改两个文件**',
    '7. 明确不做：不装依赖',
    '**验收**：测试全绿',
    '**投入**：20 分钟',
    '**假设**：无',
  ].join('\n')
  assert.deepEqual(missingSections(decorated), [])
  assert.equal(isCompleteTaskOrder(decorated), true)
})

test('the completeness check never throws on junk', () => {
  for (const value of [undefined, null, 0, {}, [], true]) {
    assert.equal(isCompleteTaskOrder(value), false)
  }
})


test('the composed message keeps the rewrite first and the original last', () => {
  const composed = composeMessage('原话在这里', '强化后的说法', ['我假设输出目录是 tools/'])
  assert.ok(composed.startsWith('【强化后的指令】'))
  assert.ok(composed.includes('原话在这里'))
  assert.ok(composed.indexOf('原话在这里') > composed.indexOf('强化后的说法'))
  assert.match(composed, /我替你补的假设/)
})

test('assumptions are optional and capped at three', () => {
  const none = composeMessage('原话', '强化')
  assert.ok(!none.includes('我替你补的假设'))
  const many = composeMessage('原话', '强化', ['a', 'b', 'c', 'd'])
  assert.equal((many.match(/^- /gm) ?? []).length, 3)
})

test('summary style keeps one sentence, full style keeps everything', async () => {
  const { condenseRule } = await import('../src/format.js')
  const rule = '读文件前先确认路径存在。如果报 not found，先 glob 再读。'
  assert.equal(condenseRule(rule, 'full'), rule)
  assert.equal(condenseRule(rule, 'summary'), '读文件前先确认路径存在。')
  assert.equal(condenseRule('', 'summary'), '')
  assert.equal(condenseRule('没有句号的规则', 'summary'), '没有句号的规则')
})
