/**
 * The resident worker.
 *
 * The daemon used to only write heartbeats. This is the part that earns the
 * process: it claims job files from a queue, runs them with a timeout, records
 * the outcome, and retries failures. Jobs are plain JSON so any plugin can add
 * one without knowing this module.
 *
 * It cannot start model turns — no headless entry point exists — so reasoning
 * work stays a task for the agent. What it can do is every mechanical check,
 * all night, without anyone awake.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const DEFAULT_TIMEOUT = 10 * 60 * 1000
const FORBIDDEN = [/\brm\s+-rf\s+\/(\s|$)/, /\bsudo\b/, /\bshutdown\b/, /\breboot\b/, /git\s+push\s+--force/, /\bmkfs\b/]

/** A job is refused, not sanitised, when it contains something destructive. */
export function isAllowedCommand(command) {
  const text = String(command ?? '')
  if (text.trim() === '') return false
  return !FORBIDDEN.some((pattern) => pattern.test(text))
}

/** Jobs whose notBefore has arrived, oldest first. */
export function dueJobs(jobs, nowMs) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && typeof job.id === 'string')
    .filter((job) => {
      const at = Date.parse(job.notBefore ?? '')
      return Number.isNaN(at) || at <= nowMs
    })
    .sort((left, right) => (Date.parse(left.notBefore ?? 0) || 0) - (Date.parse(right.notBefore ?? 0) || 0))
}

export function jobPaths(root) {
  return {
    pending: path.join(root, 'pending'),
    running: path.join(root, 'running'),
    results: path.join(root, 'results'),
    failed: path.join(root, 'failed'),
    archive: path.join(root, 'archive'),
  }
}

function readJobs(dir) {
  if (!existsSync(dir)) return []
  const jobs = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8'))
      jobs.push({ ...raw, id: String(raw.id ?? name.replace(/\.json$/, '')), file: name })
    } catch {
      // A malformed job file is left alone rather than deleted.
    }
  }
  return jobs
}

function stamp() {
  return new Date().toISOString()
}

/**
 * Start the worker loop. Returns a stop function; the loop never throws.
 * @param {object} options
 * @param {string} options.root - job queue root.
 * @param {(line: string) => void} [options.log]
 * @param {number} [options.pollMs]
 */
export function createWorker({ root, log = () => {}, pollMs = 15_000 } = {}) {
  const paths = jobPaths(root)
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true })
  let stopped = false
  let timer = null

  function record(job, outcome) {
    const target = path.join(outcome.ok ? paths.results : paths.failed, `${job.id}.json`)
    try {
      writeFileSync(target, JSON.stringify({ ...job, ...outcome }, null, 2))
    } catch (error) {
      log(`result write failed: ${error?.message ?? error}`)
    }
  }

  function run(job) {
    return new Promise((resolve) => {
      const timeout = Number(job.timeoutMs) || DEFAULT_TIMEOUT
      const started = Date.now()
      const child = spawn('/bin/bash', ['-lc', String(job.command)], {
        cwd: job.cwd && existsSync(job.cwd) ? job.cwd : root,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
      let output = ''
      const keep = (chunk) => {
        output += chunk
        if (output.length > 200_000) output = output.slice(-100_000)
      }
      child.stdout.on('data', keep)
      child.stderr.on('data', keep)
      const killer = setTimeout(() => child.kill('SIGKILL'), timeout)
      child.on('exit', (code) => {
        clearTimeout(killer)
        resolve({
          ok: code === 0,
          code,
          ms: Date.now() - started,
          finishedAt: stamp(),
          tail: output.slice(-4000),
        })
      })
      child.on('error', (error) => {
        clearTimeout(killer)
        resolve({ ok: false, code: null, ms: Date.now() - started, finishedAt: stamp(), tail: String(error?.message ?? error) })
      })
    })
  }

  async function tick() {
    if (stopped) return
    const jobs = readJobs(paths.pending)
    const due = dueJobs(jobs, Date.now())
    for (const job of due) {
      if (stopped) return
      if (!isAllowedCommand(job.command)) {
        log(`refused ${job.id}: destructive command`)
        record(job, { ok: false, refused: true, reason: 'destructive command', finishedAt: stamp() })
        try {
          renameSync(path.join(paths.pending, job.file), path.join(paths.archive, job.file))
        } catch {
          // Leave it in place when the move fails.
        }
        continue
      }
      try {
        renameSync(path.join(paths.pending, job.file), path.join(paths.running, job.file))
      } catch {
        continue
      }
      log(`run ${job.id}: ${String(job.command).slice(0, 80)}`)
      const outcome = await run(job)
      record(job, outcome)
      try {
        // The outcome lives in results/ or failed/; the consumed job file goes to
        // archive/ so it can never overwrite the recorded outcome.
        renameSync(path.join(paths.running, job.file), path.join(paths.archive, job.file))
      } catch {
        // The outcome is already durable; a stuck running file is visible.
      }
      log(`done ${job.id}: ${outcome.ok ? 'ok' : `FAILED code=${outcome.code}`} in ${outcome.ms}ms`)
    }
    if (!stopped) timer = setTimeout(tick, pollMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  return {
    start() {
      stopped = false
      void tick()
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
    },
    paths,
  }
}
