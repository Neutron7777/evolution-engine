/**
 * Tests for src/store.js — the only module that touches the filesystem.
 *
 * Every test runs under a fresh mkdtemp root; nothing here reads or writes
 * `~/.dsh`. The real filesystem is used on purpose (no mocks).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import { createStore } from '../src/store.js'
import { emptyState, normalizeState } from '../src/state.js'

const NOW = '2026-01-01T00:00:00.000Z'

/** One isolated `$DSH_HOME` per test, removed afterwards. */
async function tempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-self-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function patch(id, overrides = {}) {
  return {
    id,
    sessionId: 's1',
    rev: 1,
    kind: 'tool_deny',
    target: { tool: 'bash' },
    payload: '用 python3',
    status: 'active',
    why: '失败 3 次',
    evidence: { hits: 0, lastHitAt: null },
    createdBy: 'agent',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

/** Canonical state as it would come back from normalizeState. */
function canonicalState(sessionId, { seq = 1, paused = false, patches = [] } = {}) {
  return normalizeState(
    { version: 1, sessionId, seq, paused, patches },
    sessionId,
  )
}

test('dir() and fileOf() use <root>/dsh-self/sessions and sanitize ids', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root })

  assert.equal(store.dir(), path.join(root, 'dsh-self', 'sessions'))
  assert.equal(store.fileOf('abc'), path.join(root, 'dsh-self', 'sessions', 'abc.json'))
  assert.equal(store.fileOf('a/b:c d'), path.join(root, 'dsh-self', 'sessions', 'a_b_c_d.json'))
  assert.equal(store.fileOf('会话-1'), path.join(root, 'dsh-self', 'sessions', '__-1.json'))
})

test('createStore defaults the root to DSH_HOME, then ~/.dsh', () => {
  const store = createStore()
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  assert.equal(store.dir(), path.join(home, 'dsh-self', 'sessions'))
})

test('load() of a missing file returns an empty state and creates nothing', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root })

  const state = await store.load('missing')
  assert.deepEqual(state, emptyState('missing'))
  await assert.rejects(readdir(store.dir()), { code: 'ENOENT' })
})

test('save() then load() roundtrips and leaves no temporary file', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root })
  const state = canonicalState('s1', { seq: 2, patches: [patch('p_001'), patch('p_002', { status: 'proposed' })] })

  await store.save(state)
  await store.flush()

  const raw = await readFile(store.fileOf('s1'), 'utf8')
  assert.deepEqual(JSON.parse(raw), state, 'file holds pretty-printed JSON of the state')
  assert.ok(raw.includes('\n  "sessionId"'), 'file is pretty-printed')

  assert.deepEqual(await readdir(store.dir()), ['s1.json'], 'no .tmp leftovers')
  assert.deepEqual(await store.load('s1'), state)
})

test('writes to one session are serialized and the last save wins', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root })
  const first = canonicalState('s1', { seq: 1, patches: [patch('p_001')] })
  const second = canonicalState('s1', { seq: 2, patches: [patch('p_001'), patch('p_002')] })
  const third = canonicalState('s1', { seq: 3, paused: true, patches: [patch('p_001')] })

  // Fire without awaiting in between: the queue must keep call order.
  const writes = [store.save(first), store.save(second), store.save(third)]
  await Promise.all(writes)
  await store.flush()

  assert.deepEqual(await store.load('s1'), third)
  assert.deepEqual(await readdir(store.dir()), ['s1.json'])
})

test('losing state of one session cannot fail another session write', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root })
  const a = canonicalState('a', { seq: 1, patches: [patch('p_001')] })
  const b = canonicalState('b', { seq: 1, patches: [patch('p_001', { sessionId: 'b' })] })

  await Promise.all([store.save(a), store.save(b)])
  await store.flush()

  assert.deepEqual((await readdir(store.dir())).sort(), ['a.json', 'b.json'])
  assert.deepEqual(await store.load('a'), a)
  assert.deepEqual(await store.load('b'), b)
})

test('a corrupt file loads as empty, marked corrupt, and save never overwrites it', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createStore({ root, onError: (error) => errors.push(error) })
  await mkdir(store.dir(), { recursive: true })
  await writeFile(store.fileOf('s1'), '{not json', 'utf8')

  const state = await store.load('s1')
  assert.deepEqual(state, { ...emptyState('s1'), corrupt: true })
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof Error)

  state.seq = 9
  state.patches.push(patch('p_009'))
  await store.save(state)
  await store.flush()

  assert.equal(await readFile(store.fileOf('s1'), 'utf8'), '{not json', 'corrupt file untouched')
  assert.match(errors[0].message, /JSON|Unexpected|token/i, 'parse error was reported')
})

test('an unreadable path (a directory named like the file) is also corrupt', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createStore({ root, onError: (error) => errors.push(error) })
  await mkdir(store.dir(), { recursive: true })
  await mkdir(store.fileOf('s1'))

  const state = await store.load('s1')
  assert.equal(state.corrupt, true)
  assert.equal(errors.length, 1)

  await store.save({ ...emptyState('s1'), corrupt: true })
  await store.flush()
  assert.deepEqual(await readdir(store.dir()), ['s1.json'], 'no temp file for a corrupt session')
})

test('valid JSON with the wrong shape is repaired, not marked corrupt', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createStore({ root, onError: (error) => errors.push(error) })
  await mkdir(store.dir(), { recursive: true })
  await writeFile(store.fileOf('s1'), '{"version":2,"seq":"x","paused":"yes","patches":{}}', 'utf8')

  const state = await store.load('s1')
  assert.equal(state.corrupt, undefined)
  assert.equal(state.version, 1)
  assert.equal(state.seq, 0)
  assert.equal(state.paused, false)
  assert.deepEqual(state.patches, [])
  assert.equal(errors.length, 0)
})

test('write failures go to onError and never reject save() or flush()', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createStore({ root, onError: (error) => errors.push(error) })
  // A file where the sessions directory should be makes mkdir fail for real.
  await mkdir(path.join(root, 'dsh-self'), { recursive: true })
  await writeFile(path.join(root, 'dsh-self', 'sessions'), 'blocker', 'utf8')

  const state = emptyState('s1')
  await store.save(state)
  await store.flush()

  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof Error)
  assert.deepEqual(await readdir(path.join(root, 'dsh-self')), ['sessions'])
})

test('a throwing onError handler cannot break save()', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({
    root,
    onError: () => {
      throw new Error('handler exploded')
    },
  })
  await mkdir(path.join(root, 'dsh-self'), { recursive: true })
  await writeFile(path.join(root, 'dsh-self', 'sessions'), 'blocker', 'utf8')

  await store.save(emptyState('s1'))
  await store.flush()
})

test('persist:false never writes and loads as empty', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root, persist: false })
  const state = canonicalState('s1', { patches: [patch('p_001')] })

  await store.save(state)
  await store.flush()

  await assert.rejects(readdir(store.dir()), { code: 'ENOENT' })
  assert.deepEqual(await store.load('s1'), emptyState('s1'))
})

test('save() without a sessionId reports and writes nothing', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createStore({ root, onError: (error) => errors.push(error) })

  await store.save({ version: 1, seq: 0, paused: false, patches: [] })
  await store.flush()

  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /sessionId/)
  await assert.rejects(readdir(store.dir()), { code: 'ENOENT' })
})

test('load() does not cache, so external changes are visible', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root })
  const state = canonicalState('s1', { patches: [patch('p_001')] })

  await store.save(state)
  await store.flush()
  assert.deepEqual(await store.load('s1'), state)

  await rm(store.fileOf('s1'))
  assert.deepEqual(await store.load('s1'), emptyState('s1'))
})

test('two store instances on the same root see each other\u2019s writes', async (t) => {
  const root = await tempRoot(t)
  const one = createStore({ root })
  const two = createStore({ root })
  const state = canonicalState('s1', { seq: 1, patches: [patch('p_001')] })

  await one.save(state)
  await one.flush()

  assert.deepEqual(await two.load('s1'), state)
})

test('flush() resolves when the queue is idle', async (t) => {
  const root = await tempRoot(t)
  const store = createStore({ root })
  await store.flush()
  await store.flush()
})
