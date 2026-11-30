/**
 * The resident process supervisor.
 *
 * EE is a plugin: it lives exactly as long as the Harness mounts it. A plugin
 * that wants to keep working between turns needs a child process, and that
 * child must never outlive its parent — an orphan would keep writing heartbeats
 * for an app the user already closed.
 *
 * So: fork once on mount, restart with backoff when it dies, and terminate on
 * unmount. The child also exits on its own when the IPC channel closes, which
 * covers the parent being killed without a clean dispose.
 */
import { fork } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * The child must be plain Node, even though the parent runs inside Electron.
 * Without this flag the Electron binary boots as a second Harness instance —
 * which is exactly how a resident process crashed the app once.
 */
export function spawnEnv(base = process.env, versions = process.versions) {
  const env = { ...base }
  if (versions && versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/** Backoff for a child that keeps dying: 500ms, 1s, 2s … capped at 30s. */
export function nextDelay(restarts) {
  const attempt = Math.max(0, Number(restarts) || 0)
  return Math.min(30_000, 500 * 2 ** Math.max(0, attempt - 1))
}

/**
 * @param {object} options
 * @param {string} options.script - absolute path of the child module.
 * @param {string} options.logFile - heartbeat + supervisor log.
 * @param {string} options.statusFile - where the current pid is published.
 * @param {number} [options.intervalMs] - heartbeat interval.
 * @param {number} [options.maxRestarts] - give up after this many in a row.
 * @param {() => Date} [options.now]
 */
export function createDaemon(options = {}) {
  const {
    script,
    logFile,
    statusFile,
    intervalMs = 15_000,
    maxRestarts = 5,
    now = () => new Date(),
    onError = () => {},
  } = options

  let child = null
  let restarts = 0
  let stopped = false
  let startedAt = null
  let restartTimer = null
  let lastPid = null

  function log(line) {
    try {
      mkdirSync(path.dirname(logFile), { recursive: true })
      appendFileSync(logFile, `${now().toISOString()} [supervisor] ${line}\n`)
    } catch (error) {
      onError(error)
    }
  }

  function publish(extra = {}) {
    try {
      mkdirSync(path.dirname(statusFile), { recursive: true })
      writeFileSync(
        statusFile,
        JSON.stringify(
          {
            pid: child?.pid ?? null,
            running: Boolean(child),
            restarts,
            startedAt,
            updatedAt: now().toISOString(),
            ...extra,
          },
          null,
          2,
        ),
      )
    } catch (error) {
      onError(error)
    }
  }

  function spawnChild() {
    const started = now()
    const node = process.execPath
    child = fork(script, [String(intervalMs), logFile], {
      execPath: node,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: spawnEnv(),
      // The child must not inherit the agent environment's cwd assumptions.
      cwd: path.dirname(statusFile),
    })
    if (!child.pid) {
      log('spawn produced no pid; not treating it as running')
      child = null
      publish({ running: false, error: 'spawn produced no pid' })
      return
    }
    lastPid = child.pid
    startedAt = started.toISOString()
    publish()
    log(`started pid=${child.pid} interval=${intervalMs}ms`)

    child.on('exit', (code, signal) => {
      const pid = lastPid ?? 'unknown'
      child = null
      publish({ lastExit: { code, signal, at: now().toISOString() } })
      if (stopped) {
        log(`stopped pid=${pid}`)
        return
      }
      if (restarts >= maxRestarts) {
        log(`gave up after ${restarts} restarts (last pid=${pid})`)
        return
      }
      restarts += 1
      const delay = nextDelay(restarts)
      log(`child exited code=${code ?? 'null'} signal=${signal ?? 'null'}; restart #${restarts} in ${delay}ms`)
      restartTimer = setTimeout(() => {
        if (!stopped) spawnChild()
      }, delay)
      if (typeof restartTimer.unref === 'function') restartTimer.unref()
    })
  }

  function start() {
    if (child) return
    // Resuming after a pause is allowed; only an explicit stop() sets `stopped`,
    // and start() is the one place that clears it again.
    stopped = false
    spawnChild()
  }

  function stop() {
    // Reconciling every couple of seconds means stop() is often called twice;
    // the second call must not write another "stop requested" line.
    if (stopped && !child && !restartTimer) return
    stopped = true
    if (restartTimer) clearTimeout(restartTimer)
    restartTimer = null
    const current = child
    child = null
    if (current) {
      try {
        current.kill('SIGTERM')
      } catch (error) {
        onError(error)
      }
    }
    publish({ running: false })
    log('stop requested')
  }

  function status() {
    return { pid: child?.pid ?? null, running: Boolean(child), restarts, startedAt, stopped }
  }

  /**
   * Keep the child in step with the master switch: no child while EE is off,
   * one child while it is on. Returns the action taken, for tests and logs.
   */
  function reconcile(enabled) {
    const want = Boolean(enabled)
    const running = Boolean(child)
    if (want && !running) {
      start()
      return 'started'
    }
    if (!want && running) {
      stop()
      return 'stopped'
    }
    return 'unchanged'
  }

  return { start, stop, status, reconcile }
}
