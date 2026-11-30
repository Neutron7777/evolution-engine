/**
 * Policy `c` — judge recurrence by relative growth, not by absolute count.
 *
 * The hypothesis: a failure count is a noisy number, so the question is not
 * "did it go up?" but "did it go up more than this baseline can wobble?".
 * 3 -> 4 is noise; 3 -> 9 is a recurrence. The higher the starting count, the
 * more calls it takes to tell those apart, so the threshold grows with the
 * baseline and a heavy baseline also buys a longer window.
 *
 * Contract mirrors `policies/base.js`: `startWatch` picks one signal key and a
 * call window, `judge` turns the closing count into a verdict. Pure functions:
 * no I/O, no imports, no mutation of the arguments; a policy can never loosen
 * the plugin, only report `improved` / `recurred`.
 */

export const name = 'c'

/** Patch kinds guarded against a specific `tool_error:<tool>` signal. */
const TOOL_KINDS = new Set(['tool_deny', 'ask_before'])
/** Calls watched when `cfg.watchCalls` is absent or unusable. */
const DEFAULT_WATCH_CALLS = 8
/** A baseline at least this heavy gets extra observation calls. */
const HEAVY_BASELINE = 6
/** Extra calls granted to a heavy baseline: more evidence, longer watch. */
const EXTRA_CALLS = 4
/** Below two observations there is no shape to judge, only a single event. */
const MIN_START_COUNT = 2
/** A recurrence is never less than this many extra failures. */
const MIN_THRESHOLD = 2
/** Fraction of the baseline that counts as "more than noise". */
const GROWTH_FRACTION = 0.5

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const toCount = (value, fallback = 0) => (Number.isInteger(value) && value >= 0 ? value : fallback)
const isText = (value) => typeof value === 'string' && value.trim().length > 0

/** A row is usable only when it can be turned into a stable `kind:key` count. */
function isUsableRow(row) {
  return (
    isObject(row) &&
    isText(row.kind) &&
    isText(row.key) &&
    Number.isInteger(row.count) &&
    row.count >= 0
  )
}

/**
 * Read the session's signals defensively: `countWatch` in index.js resolves the
 * key again at judging time, so a key we cannot round-trip would silently
 * count 0 and fake an `improved`. Anything unreadable becomes "no evidence".
 */
function readRows(input) {
  try {
    const rows = input.signals.list(input.state.sessionId)
    return Array.isArray(rows) ? rows.filter(isUsableRow) : []
  } catch {
    return []
  }
}

/**
 * Choose the signal this patch claims to address.
 *
 * - `tool_deny` / `ask_before` name a tool, so the matching failure is
 *   `tool_error:<target.tool>` — even when another signal is noisier.
 * - `prompt_add` carries no target, so it watches the most frequent signal;
 *   ties fall to the most recently updated row (`signals.list` is newest first,
 *   and a stable sort by count keeps that order).
 * - No matching row means there is nothing to watch: return null rather than
 *   invent a key or a baseline.
 */
function pickRow(patch, rows) {
  const kind = patch.kind
  if (kind === 'prompt_add') {
    const sorted = rows.slice().sort((left, right) => right.count - left.count)
    return sorted[0] ?? null
  }
  if (!TOOL_KINDS.has(kind)) return null
  const target = isObject(patch.target) ? patch.target : {}
  if (!isText(target.tool)) return null
  const tool = target.tool.trim()
  return rows.find((row) => row.kind === 'tool_error' && row.key === tool) ?? null
}

/** Positive integer or null, so a broken config falls back instead of stretching the window. */
function readWatchCalls(cfg) {
  const calls = isObject(cfg) ? cfg.watchCalls : undefined
  return Number.isInteger(calls) && calls > 0 ? calls : null
}

/**
 * @param {{ state: object, patch: object, signals: object, cfg?: object, calls?: number }} input
 * @returns {{ key: string, startCall: number, untilCall: number, startCount: number, verdict: null } | null}
 */
export function startWatch(input) {
  try {
    const source = isObject(input) ? input : {}
    const patch = isObject(source.patch) ? source.patch : null
    if (!patch || !isText(patch.kind)) return null

    const row = pickRow(patch, readRows(source))
    if (!row) return null

    const startCount = row.count
    if (startCount < MIN_START_COUNT) return null

    const startCall = toCount(source.calls)
    const watchCalls = readWatchCalls(source.cfg) ?? DEFAULT_WATCH_CALLS
    // A heavy baseline is harder to move by chance, so it gets a longer window
    // before the verdict is fixed.
    const extraCalls = startCount >= HEAVY_BASELINE ? EXTRA_CALLS : 0
    return {
      key: `${row.kind}:${row.key}`,
      startCall,
      untilCall: startCall + watchCalls + extraCalls,
      startCount,
      verdict: null,
    }
  } catch {
    return null
  }
}

/**
 * @param {{ watch: object, countNow: number, calls?: number }} input
 * @returns {'improved' | 'recurred'}
 *
 * `growth >= max(2, ceil(baseline * 0.5))` is a recurrence. Below that the rise
 * is inside the noise band implied by the baseline, so the patch is credited.
 * Never throws: an unreadable count is treated as 0, i.e. a decline.
 */
export function judge(input) {
  const source = isObject(input) ? input : {}
  const watch = isObject(source.watch) ? source.watch : {}
  const startCount = toCount(watch.startCount)
  const countNow = toCount(source.countNow)
  const baseline = Math.max(startCount, 1)
  const growth = countNow - startCount
  const threshold = Math.max(MIN_THRESHOLD, Math.ceil(baseline * GROWTH_FRACTION))
  return growth >= threshold ? 'recurred' : 'improved'
}
