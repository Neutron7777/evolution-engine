import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { archivePatch, listArchive, snapshotOf } from '../src/archive.js'

const patch = { id: 'p_042', kind: 'prompt_add', payload: '先读再写', why: '历史 19 次', status: 'active', watch: { verdict: 'improved' } }

test('a snapshot keeps what a restore would need', () => {
  const snap = snapshotOf(patch, 'revoked', '2026-01-01T00:00:00Z')
  assert.equal(snap.id, 'p_042')
  assert.equal(snap.payload, '先读再写')
  assert.equal(snap.verdict, 'improved')
  assert.equal(snap.reason, 'revoked')
})

test('archiving writes a file and lists it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ee-archive-'))
  const result = archivePatch(patch, { dir, at: '2026-01-01T00:00:00Z' })
  assert.equal(result.ok, true)
  assert.ok(existsSync(result.file))
  const listed = listArchive(dir)
  assert.equal(listed.length, 1)
  assert.equal(JSON.parse(readFileSync(path.join(dir, listed[0]), 'utf8')).id, 'p_042')
})

test('the folder is capped at max files, oldest first', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ee-archive-'))
  for (let i = 0; i < 5; i += 1) {
    archivePatch({ ...patch, id: `p_${i}` }, { dir, at: `2026-01-0${i + 1}T00:00:00Z`, max: 3 })
  }
  const files = readdirSync(dir).sort()
  assert.equal(files.length, 3)
  assert.ok(!files.some((name) => name.startsWith('p_0-')))
})

test('a broken directory returns an error instead of throwing', () => {
  const result = archivePatch(patch, { dir: '/dev/null/nope' })
  assert.equal(result.ok, false)
  assert.ok(result.error)
})
