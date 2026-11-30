/**
 * Policy `a` — watch the failure the patch claims to treat.
 *
 * The base policy watches whatever failure is currently most frequent. That is
 * the wrong yardstick for a patch that exists to fix one specific problem: when
 * an unrelated failure dominates the session, the window measures noise and can
 * retire a good patch (or keep a useless one). Policy `a` reads the claim out of
 * the patch itself instead:
 *
 *   tool_deny / ask_before -> the `tool_error:<target.tool>` signal;
 *   prompt_add             -> the `kind:key` the `why` text names, else the most
 *                             frequent signal (a prompt rule often has no single
 *                             tool to key on, so the fallback stays).
 *
 * No matching signal means no evidence that this patch has anything to fix, so
 * no window is opened and `review` keeps the gate. This is deliberate: falling
 * back to the global favourite for a tool patch would watch a failure the patch
 * does not claim to touch, which is exactly the misjudgement policy `a` avoids.
 * A window is only opened when the baseline count is at least 2 — one
 * occurrence is a symptom, not a pattern.
 *
 * Pure: reads only its arguments, never files, never the network.
 */

export const name = 'a'

/** Minimum baseline count before a window is worth opening. */
const MIN_START_COUNT = 2
/** Tool calls a window stays open when `cfg.watchCalls` is unusable. */
const DEFAULT_WATCH_CALLS = 8
/** Characters that continue an identifier; used to bound `kind:key` matches. */
const KEY_CHAR = /[A-Za-z0-9_.-]/

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const countOf = (value) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0)

/**
 * Snapshot the session's signals, dropping rows a watch key cannot represent.
 * A missing or broken recorder is "no evidence", never a throw.
 *
 * @param {object} state - session state; only `sessionId` is read.
 * @param {object} signals - `src/observe.js` recorder.
 * @returns {Array<{ kind: string, key: string, count: number }>}
 */
function readRows(state, signals) {
  if (typeof signals?.list !== 'function') return []
  let raw
  try {
    raw = signals.list(isObject(state) ? state.sessionId : undefined)
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []

  const rows = []
  for (const entry of raw) {
    if (!isObject(entry)) continue
    const kind = textOf(entry.kind)
    const key = textOf(entry.key)
    // `index.js` splits a watch key at the first colon, so a kind cannot hold one.
    if (kind === '' || key === '' || kind.includes(':')) continue
    rows.push({ kind, key, count: countOf(entry.count) })
  }
  return rows
}

/**
 * Highest count wins. The recorder lists most recently updated first, so a tie
 * keeps the freshest signal — same tie-break as the base policy's stable sort.
 */
function bestOf(rows) {
  let best = null
  for (const row of rows) {
    if (best === null || row.count > best.count) best = row
  }
  return best
}

/**
 * True when `why` names this signal. The match is bounded on both sides so a
 * claim on `tool_error:bash` is not credited with `tool_error:bash_extra`, and
 * `tool_error:bash` inside `mytool_error:bash` does not count either.
 */
function names(why, row) {
  if (why === '') return false
  const needle = `${row.kind}:${row.key}`
  const at = why.indexOf(needle)
  if (at < 0) return false
  const before = at === 0 ? '' : why[at - 1]
  const after = why[at + needle.length] ?? ''
  return !KEY_CHAR.test(before) && !KEY_CHAR.test(after)
}

/**
 * The one signal a patch claims to treat, or null when it makes no usable claim.
 *
 * @param {object} patch - `validateAdd` patch shape.
 * @param {Array<{ kind: string, key: string, count: number }>} rows
 * @returns {{ kind: string, key: string, count: number } | null}
 */
function claimedRow(patch, rows) {
  const kind = textOf(patch.kind)
  const target = isObject(patch.target) ? patch.target : {}

  if (kind === 'tool_deny' || kind === 'ask_before') {
    const tool = textOf(target.tool)
    if (tool === '') return null
    return bestOf(rows.filter((row) => row.kind === 'tool_error' && row.key === tool))
  }

  if (kind === 'prompt_add') {
    const why = textOf(patch.why)
    const named = rows.filter((row) => names(why, row))
    return named.length > 0 ? bestOf(named) : bestOf(rows)
  }

  // An unknown patch kind names no failure; guessing would defeat the policy.
  return null
}

/**
 * Open one observation window on the failure this patch claims to treat.
 *
 * @param {{ state: object, patch: object, signals: object, cfg: object, calls: number }} input
 * @returns {{ key: string, startCall: number, untilCall: number, startCount: number, verdict: null } | null}
 */
export function startWatch({ state, patch, signals, cfg, calls } = {}) {
  const rows = readRows(state, signals)
  if (rows.length === 0) return null

  const row = claimedRow(isObject(patch) ? patch : {}, rows)
  if (row === null || row.count < MIN_START_COUNT) return null

  const startCall = countOf(calls)
  const configured = isObject(cfg) ? cfg.watchCalls : undefined
  const span =
    Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_WATCH_CALLS

  return {
    key: `${row.kind}:${row.key}`,
    startCall,
    untilCall: startCall + span,
    startCount: row.count,
    verdict: null,
  }
}

/**
 * Close a window: the claimed failure grew -> recurred, otherwise improved.
 * `calls` is accepted for interface parity with `base` and is unused.
 *
 * @param {{ watch: object, countNow: number, calls: number }} input
 * @returns {'improved' | 'recurred'}
 */
export function judge({ watch, countNow } = {}) {
  const startCount = isObject(watch) ? countOf(watch.startCount) : 0
  return countOf(countNow) > startCount ? 'recurred' : 'improved'
}
