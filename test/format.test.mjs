import test from 'node:test'
import assert from 'node:assert/strict'

import { condenseRule } from '../src/format.js'

test('summary style keeps one sentence, full style keeps everything', () => {
  const rule = '读文件前先确认路径存在。如果报 not found，先 glob 再读。'
  assert.equal(condenseRule(rule, 'full'), rule)
  assert.equal(condenseRule(rule, 'summary'), '读文件前先确认路径存在。')
  assert.equal(condenseRule('', 'summary'), '')
  assert.equal(condenseRule('没有句号的规则', 'summary'), '没有句号的规则')
})
