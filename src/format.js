/**
 * Human-readable output for dsh-self.
 *
 * `formatList` backs `self_patch(action:"list")` (the model reads it, so one
 * line per patch plus a compact signal summary). `formatCommand` backs the
 * `/self` command and stays shorter: counts, active ids and the next action.
 *
 * Both are pure: no I/O, no clock, and a malformed state or signal list never
 * throws. Neither ever emits a blank line.
 */
import { DEFAULTS, describePatch } from './state.js'

const LIST_SIGNALS = 5
const COMMAND_SIGNALS = 3

function readMode(cfg) {
  return typeof cfg?.mode === 'string' && cfg.mode.length > 0 ? cfg.mode : DEFAULTS.mode
}

function patchesOf(state) {
  return Array.isArray(state?.patches) ? state.patches : []
}

/** Keep only usable signal rows, strongest first, without mutating input. */
function readSignals(signals) {
  if (!Array.isArray(signals)) return []
  const rows = []
  for (const raw of signals) {
    if (typeof raw !== 'object' || raw === null) continue
    const kind = typeof raw.kind === 'string' ? raw.kind.trim() : ''
    const key = typeof raw.key === 'string' ? raw.key.trim() : ''
    if (kind.length === 0 && key.length === 0) continue
    const count = Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 0
    rows.push({ kind, key, count })
  }
  return rows.sort(
    (left, right) =>
      right.count - left.count ||
      left.kind.localeCompare(right.kind) ||
      left.key.localeCompare(right.key),
  )
}

/** One short label per signal: `kind:key ×count`. */
function signalLabel(row) {
  const name = [row.kind, row.key].filter((part) => part.length > 0).join(':')
  return `${name} ×${row.count}`
}

/** Summary used by both formatters; empty string when there is nothing to say. */
function signalSummary(signals, limit) {
  const rows = readSignals(signals)
  if (rows.length === 0) return ''
  const shown = rows.slice(0, limit).map(signalLabel).join(' · ')
  return rows.length > limit ? `${shown} 等 ${rows.length} 类` : shown
}

/**
 * Verbose listing for the model: every patch on one line, then the repeated
 * problems that could justify another patch.
 */
/**
 * Rules normally go into the prompt in full. `summary` keeps only the first
 * sentence, the way a skill index lists a title and loads the body on demand.
 */
export function condenseRule(text, style = 'full') {
  const body = String(text ?? '').trim()
  if (style !== 'summary' || body === '') return body
  const first = body.split(/(?<=[。！？.!?])\s*/)[0] ?? body
  const cut = first.length > 120 ? `${first.slice(0, 120)}…` : first
  return cut
}

export function formatList(state, cfg, signals) {
  const mode = readMode(cfg)
  const patches = patchesOf(state)
  const summary = signalSummary(signals, LIST_SIGNALS)

  if (patches.length === 0) {
    const empty = `本会话还没有补丁（mode=${mode}）`
    return summary ? `${empty}；最近重复：${summary}` : empty
  }

  const header = `mode=${mode} paused=${state?.paused === true} 共 ${patches.length} 条`
  const lines = [
    header,
    ...patches.map((patch) => {
      const review = patch?.review?.verdict ? ` · 审查 ${patch.review.verdict}` : ''
      const watch = patch?.watch?.verdict ? ` · 观察 ${patch.watch.verdict}` : ''
      return `${describePatch(patch)}${review}${watch}`
    }),
  ]
  if (summary) lines.push(`最近重复：${summary}`)
  return lines.join('\n')
}

/**
 * Short view for `/self`: how many patches are in each state, which ones are
 * live, and which one can be enabled next.
 */
export function formatCommand(state, cfg, signals) {
  const mode = readMode(cfg)
  const patches = patchesOf(state)
  const summary = signalSummary(signals, COMMAND_SIGNALS)

  if (patches.length === 0) {
    const empty = `本会话还没有补丁（mode=${mode}）`
    return summary ? `${empty}；最近重复：${summary}` : empty
  }

  const count = (status) => patches.filter((patch) => patch?.status === status).length
  const shadow = count('shadow')
  const ids = (status) =>
    patches
      .filter((patch) => patch?.status === status && typeof patch.id === 'string')
      .map((patch) => patch.id)

  const pausedNote = state?.paused === true ? ' · 已暂停' : ''
  const lines = [
    `self · mode=${mode}${pausedNote} · 生效 ${count('active')} / 待启用 ${count('proposed')}${shadow ? ` / 影子 ${shadow}` : ''} / 已撤销 ${count('retired')}`,
  ]

  const active = ids('active')
  if (active.length > 0) lines.push(`生效：${active.join(', ')}`)
  const pending = ids('proposed')
  if (pending.length > 0) lines.push(`待启用：${pending.join(', ')}（action:"enable"）`)
  if (summary) lines.push(`最近重复：${summary}`)

  return lines.join('\n')
}
