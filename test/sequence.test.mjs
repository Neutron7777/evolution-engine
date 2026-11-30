/** Sequence rules: who gets guarded, and what the history says. */
import test from 'node:test'
import assert from 'node:assert/strict'

import { mergeStats, parseSequenceRule, sequenceStats, targetOf } from '../src/sequence.js'

const call = (tool, file) => ({ tool, args: { file_path: file } })

test('read-before rules are recognised in both languages', () => {
  assert.deepEqual(parseSequenceRule('编辑文件前先 read 一遍'), { kind: 'read_before', target: 'edit', lookback: 12 })
  assert.equal(parseSequenceRule('write 之前先读取文件').target, 'write')
  assert.equal(parseSequenceRule('改之前先看一下文件').target, 'edit')
  assert.equal(parseSequenceRule('bash 命令前先读取文件').target, 'bash')
  // Not a sequence rule.
  assert.equal(parseSequenceRule('bash 调用要写 description'), null)
  assert.equal(parseSequenceRule('edit 失败时重新读取'), null)
})

test('a guarded call counts only when the same file was read first', () => {
  const calls = [
    call('read', '/a.js'),
    call('edit', '/a.js'),
    call('edit', '/b.js'),
  ]
  const stats = sequenceStats(calls, { target: 'edit', lookback: 12 })
  assert.deepEqual(stats, { total: 2, guarded: 1, violations: 1 })
})

test('a read of a different file does not guard the edit', () => {
  const calls = [call('read', '/a.js'), call('edit', '/b.js')]
  assert.equal(sequenceStats(calls, { target: 'edit' }).violations, 1)
})

test('older reads fall outside the lookback window', () => {
  const calls = [call('read', '/a.js')]
  for (let i = 0; i < 15; i += 1) calls.push({ tool: 'bash', args: {} })
  calls.push(call('edit', '/a.js'))
  assert.equal(sequenceStats(calls, { target: 'edit', lookback: 12 }).violations, 1)
})

test('calls without a file are skipped, not counted as violations', () => {
  const calls = [{ tool: 'edit', args: {} }, call('edit', '/a.js')]
  assert.deepEqual(sequenceStats(calls, { target: 'edit' }), { total: 1, guarded: 0, violations: 1 })
})

test('targets are read from the usual argument names', () => {
  assert.equal(targetOf({ tool: 'read', args: { path: '/x' } }), '/x')
  assert.equal(targetOf({ tool: 'read', args: { file: '/y' } }), '/y')
  assert.equal(targetOf({ tool: 'read', args: {} }), '')
})

test('per-session stats merge into one total', () => {
  const merged = mergeStats([
    { total: 3, guarded: 1, violations: 2 },
    { total: 2, guarded: 1, violations: 1 },
  ])
  assert.deepEqual(merged, { total: 5, guarded: 2, violations: 3 })
})
