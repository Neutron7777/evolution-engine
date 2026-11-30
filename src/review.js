/**
 * Independent review of one proposed patch.
 *
 * The reviewer is a different, cheaper model than the session's. It answers one
 * question: is this rule narrow enough, and does the evidence support it? It
 * never sees the session transcript — only the proposal and the counted signals
 * — so it cannot be talked into agreement by the same reasoning that wrote the
 * rule.
 *
 * This module is pure: prompt construction and output parsing only.
 */

/** Cheap reviewer defaults; override from the plugin config. */
export const DEFAULT_REVIEW = Object.freeze({
  /** Tried in order; the first route that answers reviews the patch. */
  chain: [
    { provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4.1-Flash', reasoningEffort: 'low' },
    { provider: 'deepseek-account', model: 'deepseek-flash' },
  ],
  maxTokens: 800,
  timeoutMs: 20000,
  maxSignalRows: 5,
})

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

const SYSTEM = [
  'You review one proposed rule for a coding agent harness. You are not the agent that wrote it.',
  'Approve only when all hold:',
  '1. The rule is narrow — it names the tool and, when possible, the exact failing command or path fragment.',
  '2. The evidence supports it — the counted failures name the same tool and the same cause.',
  '3. It is actionable — the agent can follow it without extra context.',
  'Reject when the rule is a blanket ban, when it generalises from one accident, when it contradicts the evidence, when it is unreadable, or when it merely restates general good practice.',
  'Reply with exactly one JSON object and nothing else:',
  '{"verdict":"approve"|"reject","reason":"<= 30 words"}',
].join('\n')

/** Render the counted signals the proposal claims to address. */
function renderSignals(signals, limit) {
  if (!Array.isArray(signals) || signals.length === 0) return '(none recorded)'
  return signals
    .slice(0, limit)
    .map((row) => {
      const detail = typeof row.detail === 'string' && row.detail ? ` — ${row.detail.slice(0, 120)}` : ''
      return `- ${row.kind}:${row.key} x${row.count}${detail}`
    })
    .join('\n')
}

/**
 * Build the reviewer request.
 * @param {{ patch: object, signals?: object[], cfg?: object }} input
 * @returns {{ system: string, user: string }}
 */
export function buildReviewRequest({ patch, signals = [], cfg = {} } = {}) {
  const source = isObject(patch) ? patch : {}
  const target = isObject(source.target) ? source.target : {}
  const scope =
    source.kind === 'prompt_add'
      ? '(a standing rule in the system prompt)'
      : `tool "${target.tool ?? '?'}"${target.match ? `, only when the call contains "${target.match}"` : ', EVERY call of that tool'}`

  const user = [
    `Proposed kind: ${source.kind ?? '?'}`,
    `Applies to: ${scope}`,
    `Rule text: ${String(source.payload ?? '').slice(0, 600)}`,
    `Stated reason: ${String(source.why ?? '').slice(0, 300) || '(none)'}`,
    '',
    'Counted failures in this session:',
    renderSignals(signals, cfg.maxSignalRows ?? DEFAULT_REVIEW.maxSignalRows),
  ].join('\n')

  return { system: SYSTEM, user }
}

/** Pull the first JSON object with a verdict out of the reviewer's reply. */
export function parseVerdict(text) {
  const raw = typeof text === 'string' ? text : ''
  const match = raw.match(/\{[\s\S]*?\}/)
  if (match) {
    try {
      const parsed = JSON.parse(match[0])
      const verdict = String(parsed.verdict ?? '').toLowerCase()
      if (verdict === 'approve' || verdict === 'reject') {
        return { verdict, reason: String(parsed.reason ?? '').slice(0, 200) }
      }
    } catch {
      // fall through to the keyword scan
    }
  }
  const lowered = raw.toLowerCase()
  if (lowered.includes('"approve"') || /\bapprove\b/.test(lowered)) {
    return { verdict: 'approve', reason: raw.slice(0, 200) }
  }
  if (lowered.includes('"reject"') || /\breject\b/.test(lowered)) {
    return { verdict: 'reject', reason: raw.slice(0, 200) }
  }
  return { verdict: 'unclear', reason: raw.slice(0, 200) || 'empty review' }
}

/** Collect `text-delta` chunks into the reviewer's final text. */
export function collectText(chunks) {
  let out = ''
  for (const chunk of chunks ?? []) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
  }
  return out
}
