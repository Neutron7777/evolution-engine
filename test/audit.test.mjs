import test from 'node:test'
import assert from 'node:assert/strict'
import { auditFooter } from '../src/audit.js'

test('the footer carries every counter', () => {
  const line = auditFooter({ active: 3, retired: 9, archiveFiles: 4, ledgerRecords: 23 })
  assert.match(line, /生效 3 条/)
  assert.match(line, /已退役 9 条/)
  assert.match(line, /归档 4 份/)
  assert.match(line, /账本 23 条/)
})

test('missing counters read as zero, not blank', () => {
  assert.equal(auditFooter(), '审计范围：生效 0 条 · 已退役 0 条 · 归档 0 份 · 账本 0 条')
})

test('audit still says something when there are no rules at all', () => {
  const line = auditFooter({})
  assert.ok(line.trim().length > 0, 'a clean audit must not read as blank')
  assert.ok(line.includes('归档 0 份'))
  assert.ok(!line.includes('\n'), 'the footer stays one line')
})
