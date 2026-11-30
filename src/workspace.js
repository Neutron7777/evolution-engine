/**
 * Workspace-scoped rule storage for dsh-self.
 *
 * A rule proved useful in one session can be promoted to the workspace that
 * session ran in, so later sessions started in the same project carry it too.
 * This module is only the storage half: it names, reads, caps and writes one
 * file per workspace. How a session rule is promoted, re-keyed and applied is
 * not its business.
 *
 * Layout: `<root>/dsh-self/workspaces/<safeKey>-<hash8>.json`, one file per
 * workspace. A workspace key is the workspace's absolute path. The readable
 * part of the file name makes the directory greppable; the sha256 prefix keeps
 * two keys that sanitize to the same text apart. The original key is kept in
 * the file, because the file name is lossy.
 *
 * Writes are serialized per key: a temporary file first, then a rename over the
 * target, so a crash never leaves a half-written sidecar behind. A failed write
 * is handed to `onError`; `save` never rejects. There is no cross-process lock,
 * so two processes writing the same workspace file is last-write-wins.
 *
 * A file that cannot be read or parsed is reported as `corrupt`, and `save` for
 * that key becomes a no-op, so bytes we cannot see are never overwritten.
 *
 * This module has no top-level side effects and reads no env at import time.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const WORKSPACE_VERSION = 1

/** Rules kept per workspace; the least recently updated ones are dropped. */
const MAX_PATCHES = 8

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const toText = (value, fallback = '') => (typeof value === 'string' ? value : fallback)

/** Epoch milliseconds of an ISO timestamp; NaN for anything unreadable. */
function updatedAtOf(value) {
  if (typeof value !== 'string' || value.length === 0) return Number.NaN
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : Number.NaN
}

/**
 * Keep at most MAX_PATCHES records, dropping the ones updated longest ago.
 *
 * Selection is by `updatedAt`; the result keeps the order the rules were stored
 * in, so applying them stays deterministic. A tie goes to the later entry,
 * which is the one a caller most likely just wrote. Records that are not plain
 * objects are dropped: the file must stay a patch list, not an archive.
 */
function capPatches(raw) {
  const patches = Array.isArray(raw) ? raw.filter(isObject) : []
  if (patches.length <= MAX_PATCHES) return patches

  const recency = patches.map((patch, index) => ({ index, at: updatedAtOf(patch.updatedAt) }))
  recency.sort((a, b) => {
    const aKnown = !Number.isNaN(a.at)
    const bKnown = !Number.isNaN(b.at)
    // An unreadable timestamp cannot be newer than a readable one.
    if (aKnown !== bKnown) return aKnown ? -1 : 1
    if (aKnown && a.at !== b.at) return b.at - a.at
    return b.index - a.index
  })
  const keep = new Set(recency.slice(0, MAX_PATCHES).map((entry) => entry.index))
  return patches.filter((_, index) => keep.has(index))
}

function emptyWorkspace(key) {
  return { version: WORKSPACE_VERSION, key: String(key ?? ''), patches: [] }
}

/** Keep only plain promotion counters; anything else is dropped. */
function normalizePromotions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [fingerprint, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue
    out[String(fingerprint)] = {
      improved: Number.isInteger(value.improved) && value.improved > 0 ? value.improved : 0,
      recurred: Number.isInteger(value.recurred) && value.recurred > 0 ? value.recurred : 0,
      sessions: Array.isArray(value.sessions) ? value.sessions.filter((s) => typeof s === 'string').slice(0, 20) : [],
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    }
  }
  return out
}

/**
 * Turn whatever was on disk into a valid WorkspaceState.
 *
 * The requested key wins over a key found in the file: `fileOf()` is
 * deterministic, so a mismatch means the file was moved or hand-edited, and
 * trusting its content could make a later `save` write into another workspace's
 * file. The version is not enforced: a readable file with a different version
 * is repaired field by field, the way normalizeState treats a session file.
 * Only unreadable bytes are corruption.
 */
function normalizeWorkspace(parsed, key) {
  const source = isObject(parsed) ? parsed : {}
  const state = emptyWorkspace(key)
  state.patches = capPatches(source.patches)
  // Promotions appear only once a rule has an outcome; an unused workspace keeps
  // the original on-disk shape.
  const promotions = normalizePromotions(source.promotions)
  if (Object.keys(promotions).length > 0) state.promotions = promotions
  return state
}

/** Readable prefix plus a sha256 prefix so lossy sanitizing cannot collide. */
function safeKey(key) {
  const text = String(key ?? '')
  const readable = text.replace(/[^A-Za-z0-9._-]/g, '_')
  const digest = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8)
  return `${readable}-${digest}`
}

/**
 * Create a workspace store bound to one `$DSH_HOME`.
 *
 * @param {object} options
 * @param {string} [options.root] - `$DSH_HOME`; tests pass a temp directory.
 *   Defaults to `$DSH_HOME` from the environment, then `~/.dsh`.
 * @param {boolean} [options.persist=true] - false makes `save` a no-op.
 * @param {(error: Error) => void} [options.onError] - receives I/O failures.
 * @returns {{ fileOf: (key: string) => string,
 *   load: (key: string) => Promise<object>,
 *   save: (state: object) => Promise<void>,
 *   flush: () => Promise<void>,
 *   list: () => Promise<string[]> }}
 */
export function createWorkspaceStore({ root, persist = true, onError = () => {} } = {}) {
  const baseRoot =
    typeof root === 'string' && root.length > 0
      ? root
      : process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const workspaceDirectory = path.join(baseRoot, 'dsh-self', 'workspaces')

  /** workspace key -> tail of that key's serialized write chain. */
  const tails = new Map()
  /** keys whose file was found unreadable / unparsable. */
  const corruptKeys = new Set()
  let temporaryCounter = 0

  function report(error) {
    try {
      onError(error)
    } catch {
      // A broken error handler must never break the caller.
    }
  }

  function fileOf(key) {
    return path.join(workspaceDirectory, `${safeKey(key)}.json`)
  }

  /**
   * Load one workspace state. A missing file is the normal first run and yields
   * an empty state; any other read/parse failure yields an empty state marked
   * `corrupt` and is remembered so later saves skip the file.
   */
  async function load(key) {
    const workspaceKey = toText(key)
    const empty = emptyWorkspace(workspaceKey)

    let text
    try {
      text = await readFile(fileOf(workspaceKey), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return empty
      // Read failures other than "no file" are treated as corruption: the file
      // may still hold data we cannot see, so it must not be overwritten.
      corruptKeys.add(workspaceKey)
      report(error)
      return { ...empty, corrupt: true }
    }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      corruptKeys.add(workspaceKey)
      report(error)
      return { ...empty, corrupt: true }
    }

    return normalizeWorkspace(parsed, workspaceKey)
  }

  /** Write one workspace atomically; never rejects, failures go to `onError`. */
  async function writeAtomic(workspaceKey, state) {
    let temporary = null
    try {
      await mkdir(workspaceDirectory, { recursive: true })
      const target = fileOf(workspaceKey)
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
   * Queue one write. Writes for the same workspace run strictly one after
   * another, so the last call wins; different workspaces may run in parallel.
   * Resolves when this write finished (or was skipped), never rejects.
   */
  function save(state) {
    if (!isObject(state)) return Promise.resolve()

    const workspaceKey = toText(state.key)
    // The cap is part of the state shape, so apply it to the caller's copy even
    // when this call writes nothing. The queued payload uses its own array so a
    // later push by the caller cannot slip past the cap.
    const patches = capPatches(state.patches)
    try {
      state.patches = patches
    } catch {
      // A frozen state is still written with the trimmed list.
    }

    if (persist === false) return Promise.resolve()
    if (state.corrupt === true) return Promise.resolve()
    if (workspaceKey.trim().length === 0) {
      report(new Error('工作区状态缺少 key，未写入'))
      return Promise.resolve()
    }
    if (corruptKeys.has(workspaceKey)) return Promise.resolve()

    const payload = { version: WORKSPACE_VERSION, key: workspaceKey, patches: patches.slice() }
    const promotions = normalizePromotions(state.promotions)
    if (Object.keys(promotions).length > 0) payload.promotions = promotions
    const previous = tails.get(workspaceKey) ?? Promise.resolve()
    // `previous` already swallows its own failures, so a plain chain is enough.
    const next = previous.then(() => writeAtomic(workspaceKey, payload))
    tails.set(workspaceKey, next)
    return next
  }

  /** Wait until every queued write (including ones queued meanwhile) is done. */
  async function flush() {
    for (;;) {
      const pending = [...tails.values()]
      if (pending.length === 0) return
      await Promise.all(pending)
      for (const [workspaceKey, tail] of [...tails.entries()]) {
        if (pending.includes(tail)) tails.delete(workspaceKey)
      }
    }
  }

  /**
   * Keys of every workspace file on disk, sorted for a deterministic answer.
   * The file name is lossy, so the key is read back from the file; files that
   * cannot be parsed are skipped (listing is best effort, not a health check).
   */
  async function list() {
    let entries
    try {
      entries = await readdir(workspaceDirectory, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      report(error)
      return []
    }

    const keys = new Set()
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isFile() || !entry.name.endsWith('.json')) return
        try {
          const text = await readFile(path.join(workspaceDirectory, entry.name), 'utf8')
          const parsed = JSON.parse(text)
          const key = isObject(parsed) ? toText(parsed.key) : ''
          if (key.length > 0) keys.add(key)
        } catch {
          // A broken file proves no usable workspace; skip it.
        }
      }),
    )
    return [...keys].sort()
  }

  return { load, save, flush, fileOf, list }
}
