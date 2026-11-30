/**
 * Tests for the resident job worker: safety, due ordering, and one real run.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createWorker, dueJobs, isAllowedCommand } from '../src/job-runner.mjs'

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


function root() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ee-jobs-'))
  mkdirSync(path.join(dir, 'pending'), { recursive: true })
  return dir
}

function enqueue(dir, job) {
  writeFileSync(path.join(dir, 'pending', `${job.id}.json`), JSON.stringify(job))
}

test('destructive commands are refused', () => {
  assert.equal(isAllowedCommand('npm test'), true)
  assert.equal(isAllowedCommand('rm -rf /'), false)
  assert.equal(isAllowedCommand('sudo rm x'), false)
  assert.equal(isAllowedCommand('git push --force origin main'), false)
  assert.equal(isAllowedCommand('   '), false)
})

test('only due jobs run, oldest first', () => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  const jobs = [
    { id: 'c', notBefore: '2026-01-01T00:00:00Z' },
    { id: 'a', notBefore: '2025-12-31T23:00:00Z' },
    { id: 'b', notBefore: '2026-01-02T00:00:00Z' },
    { id: 'd' },
  ]
  // A job without notBefore is due immediately and sorts first.
  assert.deepEqual(dueJobs(jobs, now).map((job) => job.id), ['d', 'a', 'c'])
})

test('a job runs, records its result and leaves the queue', async () => {
  const dir = root()
  enqueue(dir, { id: 'j1', command: 'echo hello-ee', cwd: dir })
  const worker = createWorker({ root: dir, pollMs: 20 })
  try {
    worker.start()
    const result = path.join(dir, 'results', 'j1.json')
    assert.equal(await waitFor(() => existsSync(result)), true, 'result file missing')
    const parsed = JSON.parse(readFileSync(result, 'utf8'))
    assert.equal(parsed.ok, true)
    assert.match(parsed.tail, /hello-ee/)
    assert.equal(existsSync(path.join(dir, 'pending', 'j1.json')), false)
  } finally {
    worker.stop()
  }
})

test('a failing job is recorded as failed, not retried forever', async () => {
  const dir = root()
  enqueue(dir, { id: 'j2', command: 'exit 3', cwd: dir })
  const worker = createWorker({ root: dir, pollMs: 20 })
  try {
    worker.start()
    await waitFor(() => existsSync(path.join(dir, 'failed', 'j2.json')))
    const failed = JSON.parse(readFileSync(path.join(dir, 'failed', 'j2.json'), 'utf8'))
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 3)
    assert.equal(existsSync(path.join(dir, 'pending', 'j2.json')), false)
  } finally {
    worker.stop()
  }
})

test('a refused job never executes', async () => {
  const dir = root()
  const marker = path.join(dir, 'should-not-exist')
  enqueue(dir, { id: 'j3', command: `touch ${marker} && sudo reboot`, cwd: dir })
  const worker = createWorker({ root: dir, pollMs: 20 })
  try {
    worker.start()
    await waitFor(() => existsSync(path.join(dir, 'failed', 'j3.json')))
    assert.equal(existsSync(marker), false)
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'failed', 'j3.json'), 'utf8')).refused, true)
  } finally {
    worker.stop()
  }
})
