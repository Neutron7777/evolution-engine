/**
 * Sequence rules: "read before write", "check before edit", and similar.
 *
 * The old checker only knew how to judge a single call's arguments. A rule
 * like "read the file before editing it" is not about one call — it is about
 * the order of calls — so it needs its own objective evidence: how often, in
 * real history, the guarded call happened with no preceding look at the same
 * target.
 */

const READ_TOOLS = new Set(['read'])
const WRITE_TOOLS = new Set(['write', 'edit', 'bash'])
const TARGET_KEYS = ['file_path', 'path', 'file', 'target', 'filename']

/** Which tool a sequence rule guards, when we can tell from its text. */
export function parseSequenceRule(text) {
  const body = String(text ?? '')
  const lower = body.toLowerCase()
  const mentionsRead = /(read|读取|先读|看一眼|看一下文件)/i.test(body)
  if (!mentionsRead) return null
  // "edit 失败后再读取" is a retry rule, not an ordering rule.
  const orders = /(之前|以前|前|先|before|first)/i.test(body)
  if (!orders) return null
  for (const target of WRITE_TOOLS) {
    const english = new RegExp(`\\b${target}\\b`, 'i').test(lower)
    const chinese =
      (target === 'edit' && /编辑|修改|改动|改/.test(body)) ||
      (target === 'write' && /写入|写文件|新建文件/.test(body)) ||
      (target === 'bash' && /命令|终端|bash/.test(lower))
    if (english || chinese) {
      return { kind: 'read_before', target, lookback: 12 }
    }
  }
  return null
}

/** The file a call touches, or '' when it is not a file call. */
export function targetOf(call) {
  const args = call?.args ?? {}
  for (const key of TARGET_KEYS) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') return args[key]
  }
  return ''
}

/**
 * @param {Array<{tool: string, args: object}>} calls chronological calls
 * @param {{target: string, lookback?: number}} rule
 */
export function sequenceStats(calls, rule) {
  const lookback = Number(rule?.lookback) || 12
  const list = Array.isArray(calls) ? calls : []
  let total = 0
  let guarded = 0
  for (let index = 0; index < list.length; index += 1) {
    const call = list[index]
    if (!call || call.tool !== rule?.target) continue
    const target = targetOf(call)
    // A target-less call cannot be judged by a per-file rule.
    if (target === '') continue
    total += 1
    const from = Math.max(0, index - lookback)
    const looked = list
      .slice(from, index)
      .some((previous) => READ_TOOLS.has(previous?.tool) && targetOf(previous) === target)
    if (looked) guarded += 1
  }
  return { total, guarded, violations: total - guarded }
}

/** Merge per-session stats into one picture. */
export function mergeStats(all) {
  const out = { total: 0, guarded: 0, violations: 0 }
  for (const one of Array.isArray(all) ? all : []) {
    out.total += one?.total ?? 0
    out.guarded += one?.guarded ?? 0
    out.violations += one?.violations ?? 0
  }
  return out
}
