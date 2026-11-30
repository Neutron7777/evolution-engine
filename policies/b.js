/**
 * Rhythm policy: the observation window follows the tool-call density.
 *
 * A fixed `watchCalls` window is unfair: eight calls in a fast tool loop span
 * seconds, eight calls in a slow session span half a day, so the same number of
 * calls means very different amounts of evidence. This policy keeps the base
 * size but reads the rhythm of the previous patch's window: dense windows
 * shrink, sparse windows grow.
 *
 * `startWatch` stamps `startAt` so the next window can measure this one; `judge`
 * stays pure and never reads the clock. It also requires two recurrences, not
 * one: a single repeat can be the same pit showing up in a different disguise.
 */
export const name = 'b'

const DEFAULT_WATCH_CALLS = 8
const DENSE_GAP_MS = 3_000
const SPARSE_GAP_MS = 30_000
const SHRINK = 2
const GROW = 4
const MIN_WINDOW = 4
const MAX_WINDOW = 20
/** Recurrences before a patch is retired; one alone is treated as noise. */
const RECUR_THRESHOLD = 2

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isCount = (value) => Number.isInteger(value) && value >= 0
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)

/** Wall clock, but a broken clock must not lose the window: null means unknown. */
function readNow() {
  try {
    const value = Date.now()
    return isFiniteNumber(value) ? value : null
  } catch {
    return null
  }
}

/**
 * When a watch started, in epoch ms: its own stamp when present, otherwise the
 * owning patch's `createdAt` (the only timestamp that survives a reload, since
 * `src/state.js` keeps a fixed watch shape).
 */
function startAnchor(watch, patch) {
  if (isFiniteNumber(watch.startAt)) return watch.startAt
  const created = typeof patch.createdAt === 'string' ? Date.parse(patch.createdAt) : NaN
  return Number.isFinite(created) ? created : null
}

/**
 * Average gap between tool calls inside the previous patch's window, in ms.
 *
 * Only the window's start is recorded, never its close, so the span runs from
 * that start to `now` at the current call count, assuming an even call rate.
 * Unknown or contradictory data returns null, which means "use the base size".
 */
function previousGap(state, patch, calls, now) {
  const patches = Array.isArray(state?.patches) ? state.patches : []
  const currentId = typeof patch?.id === 'string' ? patch.id : null
  let newest = null
  for (const other of patches) {
    if (!isObject(other) || other === patch) continue
    if (currentId !== null && other.id === currentId) continue
    const watch = isObject(other.watch) ? other.watch : null
    if (!watch || !isCount(watch.startCall)) continue
    const anchor = startAnchor(watch, other)
    if (anchor === null) continue
    if (newest === null || watch.startCall > newest.startCall) {
      newest = { startCall: watch.startCall, anchor }
    }
  }
  if (newest === null || now === null) return null

  const spanCalls = calls - newest.startCall
  const spanMs = now - newest.anchor
  // No calls elapsed or a clock that runs backwards: no rhythm to trust.
  if (!(spanCalls > 0) || !(spanMs >= 0)) return null
  return spanMs / spanCalls
}

const clampWindow = (value) => Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, value))

/** Base size from config; anything that is not a positive integer means 8. */
function baseWindow(cfg) {
  const configured = cfg?.watchCalls
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_WATCH_CALLS
}

/** Dense rhythm buys fewer calls, sparse rhythm buys more, both within 4..20. */
function windowFor(cfg, gap) {
  const base = baseWindow(cfg)
  if (gap === null) return clampWindow(base)
  if (gap < DENSE_GAP_MS) return clampWindow(base - SHRINK)
  if (gap > SPARSE_GAP_MS) return clampWindow(base + GROW)
  return clampWindow(base)
}

/** Signal rows, read defensively: a broken recorder means nothing to watch. */
function readRows(signals, state) {
  let listed
  try {
    listed = signals.list(state.sessionId)
  } catch {
    return []
  }
  if (!Array.isArray(listed)) return []
  return listed.filter(
    (row) =>
      isObject(row) &&
      typeof row.kind === 'string' &&
      typeof row.key === 'string' &&
      isCount(row.count) &&
      row.count > 0,
  )
}

/**
 * @param {{ state: object, patch: object, signals: object, cfg: object, calls: number }} input
 * @returns {{ key: string, startCall: number, untilCall: number, startCount: number, startAt?: number, verdict: null } | null}
 */
export function startWatch(input = {}) {
  const { state, patch, signals, cfg, calls } = isObject(input) ? input : {}
  try {
    const rows = readRows(signals, state)
    if (rows.length === 0) return null
    const dominant = rows.slice().sort((left, right) => right.count - left.count)[0]

    const now = readNow()
    const startCall = isCount(calls) ? calls : 0
    const window = windowFor(cfg, previousGap(state, patch, startCall, now))
    const watch = {
      key: `${dominant.kind}:${dominant.key}`,
      startCall,
      untilCall: startCall + window,
      startCount: dominant.count,
      verdict: null,
    }
    // A missing clock only costs the rhythm memory, never the window itself.
    if (now !== null) watch.startAt = now
    return watch
  } catch {
    return null
  }
}

/**
 * @param {{ watch: object, countNow: number, calls: number }} input
 * @returns {'improved' | 'recurred'}
 */
export function judge(input = {}) {
  try {
    const { watch, countNow } = isObject(input) ? input : {}
    if (!isObject(watch) || !isCount(watch.startCount) || !isCount(countNow)) return 'improved'
    return countNow - watch.startCount >= RECUR_THRESHOLD ? 'recurred' : 'improved'
  } catch {
    return 'improved'
  }
}
