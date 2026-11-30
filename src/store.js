/**
 * File storage for dsh-self — the only module that touches the filesystem.
 *
 * Layout: `<root>/dsh-self/sessions/<safeId>.json`, one file per session.
 * Writes are serialized per session: temporary file first, then rename over the
 * target, so a crash never leaves a half-written sidecar behind.
 *
 * A file that cannot be read or parsed is reported as `corrupt` on the returned
 * state; `save` for that session then becomes a no-op, so unreadable data is
 * never overwritten.
 *
 * This module has no top-level side effects and reads no env at import time.
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { emptyState, normalizeState } from './state.js'

/** Turn a raw session id into a safe single path segment. */
function safeId(sessionId) {
  return String(sessionId ?? '').replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * Create a store bound to one `$DSH_HOME`.
 *
 * @param {object} options
 * @param {string} [options.root] - `$DSH_HOME`; tests pass a temp directory.
 *   Defaults to `$DSH_HOME` from the environment, then `~/.dsh`, matching v0.1.
 * @param {boolean} [options.persist=true] - false makes `save` a no-op.
 * @param {(error: Error) => void} [options.onError] - receives I/O failures.
 * @returns {{ fileOf: (sessionId: string) => string,
 *   load: (sessionId: string) => Promise<object>,
 *   save: (state: object) => Promise<void>,
 *   flush: () => Promise<void>,
 *   dir: () => string }}
 */
export function createStore({ root, persist = true, onError = () => {} } = {}) {
  const baseRoot =
    typeof root === 'string' && root.length > 0
      ? root
      : process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const sessionsDirectory = path.join(baseRoot, 'dsh-self', 'sessions')

  /** sessionId -> tail of that session's serialized write chain. */
  const tails = new Map()
  /** session ids whose file was found unreadable / unparsable. */
  const corruptIds = new Set()
  let temporaryCounter = 0

  function report(error) {
    try {
      onError(error)
    } catch {
      // A broken error handler must never break the caller.
    }
  }

  function dir() {
    return sessionsDirectory
  }

  function fileOf(sessionId) {
    return path.join(sessionsDirectory, `${safeId(sessionId)}.json`)
  }

  /**
   * Load one session state. A missing file is the normal first run and yields
   * an empty state; any other read/parse failure yields an empty state marked
   * `corrupt` and is remembered so later saves skip the file.
   */
  async function load(sessionId) {
    const id = String(sessionId ?? '')

    let text
    try {
      text = await readFile(fileOf(id), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState(id)
      // Read failures other than "no file" are treated as corruption: the file
      // may still hold data we cannot see, so it must not be overwritten.
      corruptIds.add(id)
      report(error)
      const state = emptyState(id)
      state.corrupt = true
      return state
    }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      corruptIds.add(id)
      report(error)
      const state = emptyState(id)
      state.corrupt = true
      return state
    }

    return normalizeState(parsed, id)
  }

  /** Write one state atomically; never rejects, failures go to `onError`. */
  async function writeAtomic(sessionId, state) {
    let temporary = null
    try {
      await mkdir(sessionsDirectory, { recursive: true })
      const target = fileOf(sessionId)
      temporary = `${target}.${process.pid}.${(temporaryCounter += 1)}.tmp`
      await writeFile(temporary, JSON.stringify(state, null, 2), 'utf8')
      await rename(temporary, target)
      temporary = null
    } catch (error) {
      if (temporary) {
        try {
          await unlink(temporary)
        } catch {
          // Leave a stray temp file behind rather than hide the real error.
        }
      }
      report(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /**
   * Queue one write. Writes for the same session run strictly one after
   * another, so the last call wins. Resolves when this write finished (or was
   * skipped), never rejects.
   */
  function save(state) {
    if (persist === false) return Promise.resolve()
    if (typeof state !== 'object' || state === null) return Promise.resolve()
    if (state.corrupt === true) return Promise.resolve()

    const sessionId = String(state.sessionId ?? '')
    if (sessionId.length === 0) {
      report(new Error('状态缺少 sessionId，未写入'))
      return Promise.resolve()
    }
    if (corruptIds.has(sessionId)) return Promise.resolve()

    const previous = tails.get(sessionId) ?? Promise.resolve()
    // `previous` already swallows its own failures, so a plain chain is enough.
    const next = previous.then(() => writeAtomic(sessionId, state))
    tails.set(sessionId, next)
    return next
  }

  /** Wait until every queued write (including ones queued meanwhile) is done. */
  async function flush() {
    for (;;) {
      const pending = [...tails.values()]
      if (pending.length === 0) return
      await Promise.all(pending)
      for (const [sessionId, tail] of [...tails.entries()]) {
        if (pending.includes(tail)) tails.delete(sessionId)
      }
    }
  }

  return { fileOf, load, save, flush, dir }
}
