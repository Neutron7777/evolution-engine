/**
 * Automatic promotion ledger for dsh-self.
 *
 * A session rule may be promoted to the workspace without a human/agent asking,
 * but only after the observation window judged it `improved` in two different
 * sessions and never judged it `recurred`. This module is only the decision
 * half: it hashes a rule to a cross-session fingerprint, records verdicts in a
 * plain ledger, and answers whether the ledger clears the bar.
 *
 * Everything here is pure: no I/O, no mutation of arguments, no throwing. The
 * caller owns the ledger file placement and decides what to do with a `true`.
 *
 * Ledger shape (a plain object, safe to JSON round-trip):
 *
 *   {
 *     "<fingerprint>": {
 *       improved: number,    // every `improved` verdict ever seen
 *       recurred: number,    // every `recurred` verdict ever seen
 *       sessions: string[],  // distinct session ids, most recent 20
 *       updatedAt: string    // last verdict's ISO stamp
 *     }
 *   }
 *
 * The fingerprint deliberately covers only `kind` + normalized `payload`: it is
 * the rule's identity across sessions, where ids, targets and timestamps differ.
 */
import { createHash } from 'node:crypto'

import { KINDS } from './state.js'

/** Improved verdicts needed by default before a rule can auto-promote. */
export const DEFAULT_AUTO_PROMOTE_AFTER = 2
/** Distinct sessions an improved rule must be seen in. */
export const MIN_SESSIONS = 2
/** Distinct session ids kept per rule; oldest are dropped first. */
export const MAX_SESSIONS = 20

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const toCount = (value) => (Number.isInteger(value) && value >= 0 ? value : 0)
const isText = (value) => typeof value === 'string' && value.trim().length > 0

/** Collapse leading/trailing and runs of whitespace so cosmetic edits match. */
function normalizePayload(payload) {
  return typeof payload === 'string' ? payload.trim().replace(/\s+/gu, ' ') : ''
}

/** A rule without a known kind or a non-empty payload has no identity. */
function isRuleShaped(patch) {
  return isObject(patch) && KINDS.includes(patch.kind) && normalizePayload(patch.payload) !== ''
}

/**
 * Stable cross-session identity: sha256 of `kind:payload`, first 8 hex chars.
 * A patch without a known kind or a non-empty (normalized) payload returns ''.
 */
export function fingerprintOf(patch) {
  if (!isRuleShaped(patch)) return ''
  return createHash('sha256')
    .update(`${patch.kind}:${normalizePayload(patch.payload)}`, 'utf8')
    .digest('hex')
    .slice(0, 8)
}

/** Distinct, trimmed session ids in first-seen order; anything else is dropped. */
function uniqueSessions(raw) {
  const rows = Array.isArray(raw) ? raw : []
  const seen = new Set()
  const out = []
  for (const row of rows) {
    if (typeof row !== 'string') continue
    const id = row.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** Never mutate the caller's ledger; an absent one reads as empty. */
function copyOf(ledger) {
  return isObject(ledger) ? { ...ledger } : {}
}

/**
 * Watch threshold; a broken or non-positive value falls back to the default so
 * a typo cannot make promotion looser than intended.
 */
function autoPromoteAfter(cfg) {
  const raw = isObject(cfg) ? cfg.autoPromoteAfter : undefined
  return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_AUTO_PROMOTE_AFTER
}

/** The stored record for a patch, or null when absent/malformed. */
function entryOf(ledger, patch) {
  if (!isObject(ledger)) return null
  const fingerprint = fingerprintOf(patch)
  if (fingerprint === '') return null
  const entry = ledger[fingerprint]
  return isObject(entry) ? entry : null
}

/**
 * Record one observation-window outcome.
 *
 * Only `improved` and `recurred` are verdicts; anything else (including a
 * malformed patch or a blank session id) returns a shallow copy of the ledger
 * unchanged. The result is a fresh object: the caller's ledger and its records
 * are never touched.
 *
 * @param {object} ledger
 * @param {object} patch
 * @param {'improved'|'recurred'} verdict
 * @param {string} sessionId
 * @param {string} nowIso
 * @returns {object} the next ledger
 */
export function recordOutcome(ledger, patch, verdict, sessionId, nowIso) {
  const next = copyOf(ledger)
  if (verdict !== 'improved' && verdict !== 'recurred') return next
  if (!isRuleShaped(patch)) return next

  const session = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (session === '') return next

  const fingerprint = fingerprintOf(patch)
  const previous = isObject(next[fingerprint]) ? next[fingerprint] : {}
  const sessions = uniqueSessions(previous.sessions)
  if (!sessions.includes(session)) sessions.push(session)
  // A missing stamp must not erase the last one the caller had.
  const updatedAt = isText(nowIso)
    ? nowIso
    : typeof previous.updatedAt === 'string'
      ? previous.updatedAt
      : ''

  next[fingerprint] = {
    improved: toCount(previous.improved) + (verdict === 'improved' ? 1 : 0),
    recurred: toCount(previous.recurred) + (verdict === 'recurred' ? 1 : 0),
    // Oldest sessions are dropped first; the gate only needs the distinct count.
    sessions: sessions.slice(-MAX_SESSIONS),
    updatedAt,
  }
  return next
}

/**
 * True only when the ledger clears every gate: enough improved verdicts from at
 * least two sessions, no recurred verdict ever, and the patch is currently
 * review-approved and active.
 *
 * A single `recurred` is permanent: no later `improved` can undo it.
 *
 * @param {object} ledger
 * @param {object} patch
 * @param {object} [cfg] - `{ autoPromoteAfter?: number }`
 * @returns {boolean}
 */
export function shouldAutoPromote(ledger, patch, cfg) {
  const entry = entryOf(ledger, patch)
  if (!entry) return false
  if (patch.status !== 'active') return false
  const review = isObject(patch.review) ? patch.review : null
  if (review?.verdict !== 'approve') return false
  if (toCount(entry.recurred) > 0) return false
  if (toCount(entry.improved) < autoPromoteAfter(cfg)) return false
  if (uniqueSessions(entry.sessions).length < MIN_SESSIONS) return false
  // "Improved" only means the watched failure did not grow; require that the
  // rule was addressing a failure that had actually been seen twice, and that a
  // policy rule really intercepted something.
  const watch = isObject(patch.watch) ? patch.watch : null
  if (!watch || toCount(watch.startCount) < 2) return false
  if (patch.kind !== 'prompt_add' && toCount(isObject(patch.evidence) ? patch.evidence.hits : 0) < 1) return false
  return true
}

/**
 * One model-facing Chinese sentence about the remaining gates. Never throws.
 *
 * @param {object} ledger
 * @param {object} patch
 * @param {object} [cfg]
 * @returns {string}
 */
export function explainPromotion(ledger, patch, cfg) {
  try {
    if (!isRuleShaped(patch)) {
      return '这不是一条可识别的规则（缺 kind 或 payload），无法自动提升'
    }
    const need = autoPromoteAfter(cfg)
    const entry = entryOf(ledger, patch)
    if (!entry) {
      return `还没有观察记录：需要 ${need} 次 improved、${MIN_SESSIONS} 个会话，且一次 recurred 都不能有`
    }

    const improved = toCount(entry.improved)
    const recurred = toCount(entry.recurred)
    if (recurred > 0) return `已在观察窗判 recurred ${recurred} 次，永不自动提升`

    const sessions = uniqueSessions(entry.sessions)
    const review = isObject(patch.review) ? patch.review : {}
    const missing = []
    if (review.verdict !== 'approve') missing.push(`审查通过（当前 ${review.verdict ?? '未审查'}）`)
    if (patch.status !== 'active') missing.push(`生效状态（当前 ${patch.status ?? '未知'}）`)
    if (improved < need) missing.push(`${need - improved} 次 improved（已有 ${improved} 次）`)
    if (sessions.length < MIN_SESSIONS) {
      missing.push(`${MIN_SESSIONS - sessions.length} 个会话的 improved（已有 ${sessions.length} 个）`)
    }

    if (missing.length === 0) {
      return `条件已齐：${improved} 次 improved、${sessions.length} 个会话、0 次 recurred，可以自动提升`
    }
    return `还差 ${missing.join('、')}`
  } catch {
    // A broken ledger shape must not turn a question into an exception.
    return '无法判断这条规则能否自动提升'
  }
}

/**
 * A rule graduates to the global tier once two different workspaces have
 * adopted it. The promotion ledger keys on the workspace path, so `sessions`
 * holds workspace keys here.
 */
export function shouldPromoteGlobal(ledger, patch, cfg = {}) {
  const entry = entryOf(ledger, patch)
  if (!entry) return false
  if (patch.status !== 'active') return false
  const review = isObject(patch.review) ? patch.review : null
  if (review?.verdict !== 'approve') return false
  if (toCount(entry.recurred) > 0) return false
  if (toCount(entry.improved) < (Number.isInteger(cfg.globalPromoteAfter) ? cfg.globalPromoteAfter : 2)) return false
  return uniqueSessions(entry.sessions).length >= 2
}
