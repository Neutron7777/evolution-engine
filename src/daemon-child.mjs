/**
 * The resident child. It does one thing: prove it is alive, on a schedule.
 *
 * No business logic on purpose — this is the heartbeat that later capabilities
 * will hang off. It dies when the IPC channel to EE closes, so closing the app
 * can never leave it behind.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { createWorker } from './job-runner.mjs'

const intervalMs = Number(process.argv[2]) || 15_000
const logFile = process.argv[3] || path.join(process.cwd(), 'daemon.log')

function beat() {
  const line = `${new Date().toISOString()} [child] heartbeat pid=${process.pid}\n`
  try {
    mkdirSync(path.dirname(logFile), { recursive: true })
    appendFileSync(logFile, line)
  } catch {
    // A heartbeat that cannot be written still proves the loop runs.
  }
}

beat()

// The same process also drains the job queue: the heartbeat proves it is alive,
// the jobs are what make being alive useful.
const worker = createWorker({
  root: path.join(path.dirname(logFile), '..', 'jobs'),
  log: (line) => {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} [worker] ${line}\n`)
    } catch {
      // A lost worker log line must not stop the worker.
    }
  },
  pollMs: Math.min(intervalMs, 15_000),
})
worker.start()

const timer = setInterval(beat, intervalMs)
if (typeof timer.unref === 'function') timer.unref()

// The parent died without a clean dispose: leave with it.
process.on('disconnect', () => {
  process.exit(0)
})
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
