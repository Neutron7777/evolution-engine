/**
 * Shadow rules: installed, measured, not obeyed.
 *
 * The weakest evidence EE had was a reviewer's opinion. A shadow rule is
 * rendered nowhere, so it cannot change behaviour — but the failures it was
 * written for are still counted. If the count falls while it waits, the rule
 * has a case; if it does not, dropping it costs nothing.
 */

/**
 * @param {{baseline?: number, current?: number, calls?: number}} input
 * `current` counts failures observed since install, `calls` the tool calls that
 * had a chance to fail — without the window, two quiet minutes look like success.
 */
export function shadowVerdict({ baseline = 0, current = 0, calls = 0 } = {}) {
  const before = Number(baseline) || 0
  const now = Number(current) || 0
  if (Number(calls) < 8) return { delta: before - now, ratio: null, verdict: 'no-data' }
  if (now === 0) return { delta: before, ratio: 0, verdict: 'improving' }
  const ratio = before > 0 ? now / before : 1
  if (ratio <= 0.5) return { delta: before - now, ratio, verdict: 'improving' }
  if (ratio >= 0.9) return { delta: before - now, ratio, verdict: 'not-improving' }
  return { delta: before - now, ratio, verdict: 'unclear' }
}

export function formatShadow(patch, stats = {}) {
  const id = patch?.id ?? '?'
  const text = String(patch?.payload ?? '').trim()
  const { verdict } = shadowVerdict(stats)
  const label = {
    improving: '没有新增同类失败，可以转正',
    'not-improving': '失败率没降，可以丢掉',
    unclear: '变化不明显，再等等',
    'no-data': `观察不足（${stats.calls ?? 0}/8 次调用）`,
  }[verdict]
  return `${id} ${label}｜历史 ${stats.baseline ?? 0} 次，观察期新增 ${stats.current ?? 0} 次｜${text}`
}
