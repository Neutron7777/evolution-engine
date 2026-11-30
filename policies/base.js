/**
 * Policy seam for the observation window.
 *
 * A policy decides two things and nothing else:
 *   1. which failure a freshly activated patch should be watched against, and
 *      for how many tool calls;
 *   2. whether that window closed as `improved` or `recurred`.
 *
 * Retirement itself stays in `index.js`: a policy can only report a verdict,
 * never mutate state, so a bad policy cannot make the plugin looser.
 */

/** Baseline: watch the most frequent failure for `watchCalls` calls. */
export const name = 'base'

/**
 * @param {{ state: object, patch: object, signals: object, cfg: object, calls: number }} input
 * @returns {{ key: string, startCall: number, untilCall: number, startCount: number, verdict: null } | null}
 */
export function startWatch({ state, patch, signals, cfg, calls }) {
  const rows = signals.list(state.sessionId)
  if (rows.length === 0) return null
  const dominant = rows.slice().sort((left, right) => right.count - left.count)[0]
  return {
    key: `${dominant.kind}:${dominant.key}`,
    startCall: calls,
    untilCall: calls + (cfg.watchCalls ?? 8),
    startCount: dominant.count,
    verdict: null,
  }
}

/**
 * @param {{ watch: object, countNow: number, calls: number }} input
 * @returns {'improved' | 'recurred'}
 */
export function judge({ watch, countNow }) {
  return countNow > watch.startCount ? 'recurred' : 'improved'
}
