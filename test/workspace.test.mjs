/**
 * Tests for src/workspace.js — workspace-scoped rule storage.
 *
 * Every test runs under a fresh mkdtemp root; nothing here reads or writes
 * `~/.dsh`. The real filesystem is used on purpose (no mocks).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { WORKSPACE_VERSION, createWorkspaceStore } from '../src/workspace.js'

const HASH8 = /^[0-9a-f]{8}$/

/** One isolated `$DSH_HOME` per test, removed afterwards. */
async function tempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-self-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function directoryOf(root) {
  return path.join(root, 'dsh-self', 'workspaces')
}

function at(day) {
  return new Date(Date.UTC(2026, 0, day)).toISOString()
}

/** Shaped like a Patch promoted out of a session. */
function rule(id, updatedAt = at(1), overrides = {}) {
  return {
    id,
    sessionId: 's1',
    rev: 1,
    kind: 'prompt_add',
    target: { section: 'self', order: 0 },
    payload: `规则 ${id}`,
    status: 'active',
    why: '失败 3 次',
    evidence: { hits: 0, lastHitAt: null },
    createdBy: 'agent',
    createdAt: updatedAt,
    updatedAt,
    ...overrides,
  }
}

function workspace(key, patches = []) {
  return { version: WORKSPACE_VERSION, key, patches }
}

test('fileOf() uses <root>/dsh-self/workspaces with a sanitized prefix and sha256 suffix', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root })
  const key = '/Users/testuser/Documents/proj'

  const file = store.fileOf(key)
  assert.equal(path.dirname(file), directoryOf(root))
  const name = path.basename(file)
  assert.ok(name.startsWith('_Users_atomchen_Documents_proj-'), name)
  assert.match(name.slice(-13, -5), HASH8)
  assert.equal(name, `${name.replace(/[^A-Za-z0-9._-]/g, '_')}`, 'file name is filesystem safe')
  assert.equal(store.fileOf(key), file, 'same key, same file')
  assert.notEqual(store.fileOf(`${key}2`), file, 'different key, different file')
})

test('save() then load() roundtrips one workspace and leaves no temporary file', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root })
  const key = '/Users/testuser/Documents/proj'
  const state = workspace(key, [rule('p_001'), rule('p_002', at(2), { payload: '第二条规则' })])

  await store.save(state)
  await store.flush()

  const raw = await readFile(store.fileOf(key), 'utf8')
  assert.deepEqual(JSON.parse(raw), state, 'file holds pretty-printed JSON of the state')
  assert.ok(raw.includes('\n  "key"'), 'file is pretty-printed')
  assert.deepEqual(await readdir(directoryOf(root)), [path.basename(store.fileOf(key))], 'no .tmp leftovers')

  assert.deepEqual(await store.load(key), state)
})

test('two workspace keys keep separate files and separate rules', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root })
  const alpha = '/Users/testuser/proj-alpha'
  const beta = '/Users/testuser/proj-beta'

  await Promise.all([
    store.save(workspace(alpha, [rule('p_001', at(1), { payload: 'alpha 规则' })])),
    store.save(workspace(beta, [rule('p_001', at(2), { payload: 'beta 规则' })])),
  ])
  await store.flush()

  const files = await readdir(directoryOf(root))
  assert.equal(files.length, 2)
  assert.notEqual(store.fileOf(alpha), store.fileOf(beta))

  const loadedAlpha = await store.load(alpha)
  const loadedBeta = await store.load(beta)
  assert.deepEqual(loadedAlpha.patches.map((patch) => patch.payload), ['alpha 规则'])
  assert.deepEqual(loadedBeta.patches.map((patch) => patch.payload), ['beta 规则'])
  assert.equal((await readFile(store.fileOf(alpha), 'utf8')).includes('beta 规则'), false)
})

test('a corrupt file loads as empty, marked corrupt, and save never overwrites it', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createWorkspaceStore({ root, onError: (error) => errors.push(error) })
  const key = '/Users/testuser/Documents/proj'
  await mkdir(directoryOf(root), { recursive: true })
  await writeFile(store.fileOf(key), '{not json', 'utf8')

  const state = await store.load(key)
  assert.deepEqual(state, { version: WORKSPACE_VERSION, key, patches: [], corrupt: true })
  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof Error)
  assert.match(errors[0].message, /JSON|Unexpected|token/i, 'parse error was reported')

  // Both the marker on the loaded state and the remembered key stop the write.
  await store.save({ ...state, patches: [rule('p_001')] })
  await store.save(workspace(key, [rule('p_002')]))
  await store.flush()

  assert.equal(await readFile(store.fileOf(key), 'utf8'), '{not json', 'corrupt file untouched')
})

test('an unreadable path (a directory named like the file) is also corrupt', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createWorkspaceStore({ root, onError: (error) => errors.push(error) })
  const key = '/Users/testuser/Documents/proj'
  await mkdir(directoryOf(root), { recursive: true })
  await mkdir(store.fileOf(key))

  const state = await store.load(key)
  assert.equal(state.corrupt, true)
  assert.equal(errors.length, 1)

  await store.save(workspace(key, [rule('p_001')]))
  await store.flush()
  assert.deepEqual(await readdir(directoryOf(root)), [path.basename(store.fileOf(key))])
})

test('save() trims to the 8 most recently updated rules and never throws', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root })
  const key = '/Users/testuser/proj-cap'
  const patches = Array.from({ length: 10 }, (_, index) =>
    rule(`p_${String(index + 1).padStart(3, '0')}`, at(index + 1)),
  )
  const state = workspace(key, patches)

  await store.save(state)
  await store.flush()

  assert.equal(state.patches.length, 8, 'the caller copy is trimmed before save resolves')
  const loaded = await store.load(key)
  assert.deepEqual(loaded, state)
  assert.deepEqual(
    loaded.patches.map((patch) => patch.id),
    ['p_003', 'p_004', 'p_005', 'p_006', 'p_007', 'p_008', 'p_009', 'p_010'],
  )
  assert.equal((await readFile(store.fileOf(key), 'utf8')).includes('"p_001"'), false)
})

test('the cap keeps recency, not insertion order, and preserves stored order', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root })
  const key = '/Users/testuser/proj-recency'
  const fresh = Array.from({ length: 8 }, (_, index) =>
    rule(`p_${String(index + 1).padStart(3, '0')}`, at(index + 2)),
  )
  const stale = rule('p_009', at(1), { payload: '最旧的规则' })

  await store.save(workspace(key, [...fresh, stale]))
  await store.flush()

  const loaded = await store.load(key)
  assert.equal(loaded.patches.length, 8)
  assert.deepEqual(
    loaded.patches.map((patch) => patch.id),
    ['p_001', 'p_002', 'p_003', 'p_004', 'p_005', 'p_006', 'p_007', 'p_008'],
  )
  assert.equal((await readFile(store.fileOf(key), 'utf8')).includes('p_009'), false)
})

test('writes are serialized, flush() waits, and the last save wins', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root })
  const key = '/Users/testuser/Documents/proj'
  const first = workspace(key, [rule('p_001', at(1))])
  const second = workspace(key, [rule('p_001', at(1)), rule('p_002', at(2))])
  const third = workspace(key, [rule('p_001', at(1)), rule('p_003', at(3))])

  // Fire without awaiting in between: the queue must keep call order.
  const writes = [store.save(first), store.save(second), store.save(third)]
  await Promise.all(writes)
  await store.flush()

  assert.deepEqual(await store.load(key), third)
  assert.deepEqual(await readdir(directoryOf(root)), [path.basename(store.fileOf(key))])
  await store.flush() // resolves again when the queue is already idle
})

test('list() returns sorted keys, skips broken files, and reads keys from file contents', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root })
  const alpha = '/Users/testuser/proj-alpha'
  const beta = '/Users/testuser/proj-beta'

  assert.deepEqual(await store.list(), [], 'missing directory lists as empty')
  await Promise.all([
    store.save(workspace(beta, [rule('p_001')])),
    store.save(workspace(alpha, [rule('p_001')])),
  ])
  await store.flush()
  assert.deepEqual(await store.list(), [alpha, beta])

  // A broken file is skipped; a readable file is trusted for its stored key,
  // because the file name is lossy.
  await writeFile(path.join(directoryOf(root), 'junk.json'), '{oops', 'utf8')
  await writeFile(
    path.join(directoryOf(root), 'manual.json'),
    JSON.stringify(workspace('/Users/testuser/proj-manual')),
    'utf8',
  )
  assert.deepEqual(await store.list(), [alpha, beta, '/Users/testuser/proj-manual'])
})

test('write failures go to onError and never reject save() or flush()', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createWorkspaceStore({ root, onError: (error) => errors.push(error) })
  // A file where the workspaces directory should be makes mkdir fail for real.
  await mkdir(path.join(root, 'dsh-self'), { recursive: true })
  await writeFile(directoryOf(root), 'blocker', 'utf8')

  await store.save(workspace('/Users/testuser/proj', [rule('p_001')]))
  await store.flush()

  assert.equal(errors.length, 1)
  assert.ok(errors[0] instanceof Error)
  assert.deepEqual(await readdir(path.join(root, 'dsh-self')), ['workspaces'])
})

test('save() without a key reports and writes nothing', async (t) => {
  const root = await tempRoot(t)
  const errors = []
  const store = createWorkspaceStore({ root, onError: (error) => errors.push(error) })

  await store.save({ version: WORKSPACE_VERSION, patches: [rule('p_001')] })
  await store.flush()

  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /key/)
  await assert.rejects(readdir(directoryOf(root)), { code: 'ENOENT' })
})

test('persist:false never writes and loads as empty', async (t) => {
  const root = await tempRoot(t)
  const store = createWorkspaceStore({ root, persist: false })
  const key = '/Users/testuser/Documents/proj'

  await store.save(workspace(key, [rule('p_001')]))
  await store.flush()

  await assert.rejects(readdir(directoryOf(root)), { code: 'ENOENT' })
  assert.deepEqual(await store.load(key), workspace(key))
})
