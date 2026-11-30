/**
 * Session-scoped failure-signal recorder.
 *
 * Pure in-memory: nothing is written to disk. A signal is identified by
 * `kind:key` inside one session. Repeats within `windowMs` add to its count;
 * a repeat after the window starts a new count. The store holds at most
 * `maxKeys` distinct signals across all sessions, evicting the least recently
 * updated one when full.
 *
 * `record` never throws: malformed input is ignored and reported as count 0.
 */

const DEFAULT_WINDOW_MS = 300_000
const DEFAULT_MAX_KEYS = 64

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0
const isPositiveNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0
const isPositiveInteger = (value) => Number.isInteger(value) && value > 0

/** Keep detail as a short printable string; anything non-textual is dropped. */
function normalizeDetail(detail) {
  if (typeof detail === 'string') return detail
  if (typeof detail === 'number' || typeof detail === 'boolean' || typeof detail === 'bigint') {
    return String(detail)
  }
  return ''
}

/**
 * @param {object} [options]
 * @param {number} [options.windowMs] - how long a signal stays hot, in ms.
 * @param {number} [options.maxKeys] - maximum number of distinct signals kept.
 * @param {() => number} [options.now] - clock override for tests, epoch ms.
 * @returns {{ record: Function, list: Function, clear: Function }}
 */
export function createSignals(options = {}) {
  const windowMs = isPositiveNumber(options?.windowMs) ? options.windowMs : DEFAULT_WINDOW_MS
  const maxKeys = isPositiveInteger(options?.maxKeys) ? options.maxKeys : DEFAULT_MAX_KEYS
  const clock = typeof options?.now === 'function' ? options.now : () => Date.now()

  /** LRU-ordered store: composite key -> signal entry (Map order tracks last update). */
  const store = new Map()

  const compositeOf = (sessionId, kind, key) => `${sessionId}\u0000${kind}:${key}`

  function readTime() {
    try {
      const value = clock()
      if (typeof value === 'number' && Number.isFinite(value)) return value
    } catch {
      // A broken clock must not break recording; fall back to wall time.
    }
    return Date.now()
  }

  /**
   * Record one occurrence of a failure signal.
   * @param {{ sessionId: string, kind: string, key: string, detail?: string }} [input]
   * @returns {{ count: number }} the accumulated count, or 0 when input was ignored.
   */
  function record(input) {
    if (input === null || typeof input !== 'object') return { count: 0 }
    const { sessionId, kind, key, detail } = input
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(kind) || !isNonEmptyString(key)) {
      return { count: 0 }
    }

    const at = readTime()
    const id = compositeOf(sessionId, kind, key)
    let entry = store.get(id)
    // A silent gap at least as long as the window means the old count is stale.
    if (entry && at - entry.lastAt >= windowMs) entry = undefined

    if (entry) {
      entry.count += 1
      entry.lastAt = at
      const nextDetail = normalizeDetail(detail)
      if (nextDetail !== '') entry.detail = nextDetail
    } else {
      entry = {
        sessionId,
        kind,
        key,
        count: 1,
        firstAt: at,
        lastAt: at,
        detail: normalizeDetail(detail),
      }
    }

    // Delete before set so Map iteration order stays least-recently-updated first.
    store.delete(id)
    store.set(id, entry)
    while (store.size > maxKeys) store.delete(store.keys().next().value)
    return { count: entry.count }
  }

  /**
   * Read the signals of one session, most recently updated first.
   * @param {string} sessionId
   * @returns {Array<{ kind: string, key: string, count: number, firstAt: number, lastAt: number, detail: string }>}
   */
  function list(sessionId) {
    if (!isNonEmptyString(sessionId)) return []
    const out = []
    for (const entry of store.values()) {
      if (entry.sessionId !== sessionId) continue
      out.push({
        kind: entry.kind,
        key: entry.key,
        count: entry.count,
        firstAt: entry.firstAt,
        lastAt: entry.lastAt,
        detail: entry.detail,
      })
    }
    return out.reverse()
  }

  /** Drop every signal belonging to one session. */
  function clear(sessionId) {
    if (!isNonEmptyString(sessionId)) return
    for (const [id, entry] of store) {
      if (entry.sessionId === sessionId) store.delete(id)
    }
  }

  /**
   * Serialize one session's signals, oldest first, for the session sidecar.
   * @param {string} sessionId
   * @returns {Array<object>}
   */
  function dump(sessionId) {
    return list(sessionId).reverse().map((row) => ({ ...row }))
  }

  /**
   * Restore signals persisted with a session. Malformed rows are skipped.
   * @param {string} sessionId
   * @param {Array<object>} rows
   */
  function load(sessionId, rows) {
    if (!isNonEmptyString(sessionId) || !Array.isArray(rows)) return
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
      const kind = isNonEmptyString(row.kind) ? row.kind : ''
      const key = isNonEmptyString(row.key) ? row.key : ''
      if (kind === '' || key === '') continue
      const count = Number.isInteger(row.count) && row.count > 0 ? row.count : 1
      const firstAt = Number.isFinite(row.firstAt) ? row.firstAt : readTime()
      const lastAt = Number.isFinite(row.lastAt) ? row.lastAt : firstAt
      const id = compositeOf(sessionId, kind, key)
      store.delete(id)
      store.set(id, {
        sessionId,
        kind,
        key,
        count,
        firstAt,
        lastAt,
        detail: normalizeDetail(row.detail),
      })
    }
    while (store.size > maxKeys) store.delete(store.keys().next().value)
  }

  /** Current count for one `kind:key` pair, 0 when unrecorded. */
  function count(sessionId, kind, key) {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(kind) || !isNonEmptyString(key)) return 0
    return store.get(compositeOf(sessionId, kind, key))?.count ?? 0
  }

  return { record, list, clear, dump, load, count }
}
