/**
 * Tests for the resident-process supervisor.
 *
 * The backoff is pure; start/stop/restart are exercised by forking the real
 * child with a 100ms heartbeat and watching the heartbeat log.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createDaemon, nextDelay, spawnEnv } from '../src/daemon.js'

const CHILD = fileURLToPath(new URL('../src/daemon-child.mjs', import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Poll until a condition holds; fixed sleeps made these tests flaky under load. */
async function waitFor(check, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await sleep(stepMs)
  }
  return false
}


function tempRun() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ee-daemon-'))
  return {
    dir,
    logFile: path.join(dir, 'daemon.log'),
    statusFile: path.join(dir, 'status.json'),
  }
}

test('the child is forced into plain-Node mode under Electron', () => {
  assert.deepEqual(spawnEnv({ A: '1' }, { electron: '33.0.0' }), { A: '1', ELECTRON_RUN_AS_NODE: '1' })
  assert.deepEqual(spawnEnv({ A: '1' }, { node: '22.0.0' }), { A: '1' })
  // An inherited flag is preserved, not duplicated.
  assert.equal(spawnEnv({ ELECTRON_RUN_AS_NODE: '1' }, { electron: '33.0.0' }).ELECTRON_RUN_AS_NODE, '1')
})

test('backoff grows and is capped', () => {
  assert.equal(nextDelay(1), 500)
  assert.equal(nextDelay(2), 1000)
  assert.equal(nextDelay(3), 2000)
  assert.equal(nextDelay(99), 30_000)
  assert.equal(nextDelay(-1), 500)
})

test('start forks a child, writes heartbeats and a status file', async () => {
  const run = tempRun()
  const daemon = createDaemon({ script: CHILD, ...run, intervalMs: 100 })
  try {
    daemon.start()
    const beats = () => (existsSync(run.logFile) ? (readFileSync(run.logFile, 'utf8').match(/\[child\] heartbeat/g) ?? []).length : 0)
    await waitFor(() => daemon.status().running && beats() >= 2)
    const status = daemon.status()
    assert.equal(status.running, true)
    assert.ok(status.pid > 0)
    assert.ok(existsSync(run.statusFile))
    const published = JSON.parse(readFileSync(run.statusFile, 'utf8'))
    assert.equal(published.pid, status.pid)
    const lines = readFileSync(run.logFile, 'utf8').trim().split('\n')
    assert.ok(lines.filter((line) => line.includes('[child] heartbeat')).length >= 2)
  } finally {
    daemon.stop()
  }
})

test('stop kills the child and no heartbeat follows', async () => {
  const run = tempRun()
  const daemon = createDaemon({ script: CHILD, ...run, intervalMs: 100 })
  daemon.start()
  await sleep(250)
  daemon.stop()
  await sleep(300)
  const before = readFileSync(run.logFile, 'utf8')
  await sleep(300)
  assert.equal(readFileSync(run.logFile, 'utf8'), before)
  assert.equal(daemon.status().running, false)
})

test('reconcile follows the master switch', async () => {
  const run = tempRun()
  const daemon = createDaemon({ script: CHILD, ...run, intervalMs: 100 })
  try {
    assert.equal(daemon.reconcile(false), 'unchanged')
    assert.equal(daemon.status().running, false)
    assert.equal(daemon.reconcile(true), 'started')
    assert.equal(await waitFor(() => daemon.status().running), true)
    assert.equal(daemon.reconcile(true), 'unchanged')
    assert.equal(daemon.reconcile(false), 'stopped')
    await sleep(150)
    assert.equal(daemon.status().running, false)
    // Resuming after a stop starts a fresh child.
    assert.equal(daemon.reconcile(true), 'started')
    assert.equal(await waitFor(() => daemon.status().running), true)
  } finally {
    daemon.stop()
  }
})

test('a killed child is restarted and the restart is logged', async () => {
  const run = tempRun()
  const daemon = createDaemon({ script: CHILD, ...run, intervalMs: 100 })
  try {
    daemon.start()
    await sleep(250)
    const first = daemon.status().pid
    process.kill(first, 'SIGKILL')
    await waitFor(() => daemon.status().restarts >= 1 && daemon.status().running)
    const second = daemon.status()
    assert.equal(second.running, true)
    assert.notEqual(second.pid, first)
    assert.ok(second.restarts >= 1)
    assert.match(readFileSync(run.logFile, 'utf8'), /restart #1/)
  } finally {
    daemon.stop()
  }
})
