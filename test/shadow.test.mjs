import test from 'node:test'
import assert from 'node:assert/strict'
import { formatShadow, shadowVerdict } from '../src/shadow.js'

test('a quiet window with enough calls counts as improving', () => {
  assert.equal(shadowVerdict({ baseline: 20, current: 0, calls: 12 }).verdict, 'improving')
  assert.equal(shadowVerdict({ baseline: 20, current: 5, calls: 12 }).verdict, 'improving')
})

test('no movement is not-improving, not a tie', () => {
  assert.equal(shadowVerdict({ baseline: 20, current: 19, calls: 12 }).verdict, 'not-improving')
  assert.equal(shadowVerdict({ baseline: 10, current: 6, calls: 12 }).verdict, 'unclear')
})

test('too few calls is no-data, however quiet it looks', () => {
  assert.equal(shadowVerdict({ baseline: 0, current: 0, calls: 0 }).verdict, 'no-data')
  assert.equal(shadowVerdict({ baseline: 20, current: 0, calls: 3 }).verdict, 'no-data')
})

test('the line states the numbers, not just a verdict', () => {
  const line = formatShadow({ id: 'p_9', payload: '先读再写' }, { baseline: 20, current: 8, calls: 12 })
  assert.match(line, /p_9/)
  assert.match(line, /历史 20 次，观察期新增 8 次/)
  assert.match(line, /转正/)
})
