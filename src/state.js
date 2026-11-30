/**
 * Pure state machine for dsh-self.
 *
 * Nothing in this module performs I/O or mutates its arguments: every
 * function takes the current state and returns either a value or a fresh
 * object. The project owner applies the result to the in-memory state before
 * handing it to the store:
 *
 *   const add = validateAdd(state, args, cfg, nowIso)
 *   if (!add.ok) return add.error
 *   state.seq += 1                       // the patch id is derived from seq
 *   state.patches.push(add.patch)
 *
 *   const enabled = enablePatch(state, id, cfg, nowIso)
 *   if (!enabled.ok) return enabled.error
 *   state.patches = state.patches.map((p) => (p.id === enabled.patch.id ? enabled.patch : p))
 *
 *   state.paused = setPaused(state, next)
 *
 * Validation rules are the v0.1 rules, unchanged: observe creates `proposed`,
 * auto creates `active`; caps are checked before a new patch is recorded, and
 * a rejection never changes the state.
 */

export const STATE_VERSION = 1
export const KINDS = ['prompt_add', 'tool_deny', 'ask_before']
export const ACTIONS = ['add', 'list', 'enable', 'revoke', 'pause', 'signals']
export const DEFAULTS = Object.freeze({
  mode: 'observe',
  maxActivePatches: 6,
  maxPromptPatches: 3,
  maxPromptChars: 400,
  persist: true,
  /** Tool calls a freshly activated patch is watched for before judging it. */
  watchCalls: 8,
  /** Promote a proven rule to the workspace without an explicit call. */
  autoPromote: true,
  /** Improved verdicts in this many distinct sessions make a rule eligible. */
  autoPromoteAfter: 2,
  /** Publish a rule globally once this many workspaces have adopted it. */
  globalPromote: true,
  /** Distinct workspaces that must adopt a rule before it goes global. */
  globalPromoteAfter: 2,
})

// `shadow` rules are installed but never rendered; they only collect numbers.
const STATUSES = ['proposed', 'active', 'shadow', 'retired']
/** Signals kept per session; bounded so a noisy session cannot bloat the file. */
const MAX_SIGNALS = 32

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const toCount = (value, fallback = 0) => (Number.isInteger(value) && value >= 0 ? value : fallback)
const toText = (value, fallback = '') => (typeof value === 'string' ? value : fallback)

/** Default one field at a time so a partly broken config still runs. */
function readConfig(value) {
  const source = isObject(value) ? value : {}
  return {
    mode: source.mode === 'auto' ? 'auto' : DEFAULTS.mode,
    maxActivePatches: toCount(source.maxActivePatches, DEFAULTS.maxActivePatches),
    maxPromptPatches: toCount(source.maxPromptPatches, DEFAULTS.maxPromptPatches),
    maxPromptChars: toCount(source.maxPromptChars, DEFAULTS.maxPromptChars),
    persist: typeof source.persist === 'boolean' ? source.persist : DEFAULTS.persist,
  }
}

/** `p_007` -> 7, anything else -> 0. */
function idNumber(id) {
  const match = /^p_(\d+)$/u.exec(id)
  return match ? Number(match[1]) : 0
}

/** A timestamp only moves forward when the caller supplies one. */
function stamp(previous, nowIso) {
  return typeof nowIso === 'string' && nowIso.length > 0 ? nowIso : previous
}

/** Start with the stored value when it is sane, otherwise leave it alone. */
function safeState(state, sessionId) {
  if (isObject(state)) return state
  return emptyState(sessionId)
}

function findPatch(state, id) {
  const wanted = String(id ?? '')
  const patches = Array.isArray(state?.patches) ? state.patches : []
  return patches.find((patch) => isObject(patch) && patch.id === wanted) ?? null
}

/** Missing or malformed fields fall back to a valid default; nothing throws. */
function normalizeTarget(target, kind) {
  const source = isObject(target) ? target : {}
  const match =
    typeof source.match === 'string' && source.match.length > 0 ? { match: source.match } : {}
  const tool = toText(source.tool)

  // A policy patch is only useful with a tool name; keep whatever was stored.
  if (tool.length > 0) return { tool, ...match }

  // Prompt rules carry a section name and an ordering offset.
  if (kind === 'prompt_add' || typeof source.section === 'string') {
    return {
      section: toText(source.section, 'self') || 'self',
      order: Number.isFinite(source.order) ? source.order : 0,
    }
  }

  // Unknown target shape: an empty object keeps the patch inert, never looser.
  return {}
}

/** Keep a stored reviewer verdict; an unknown shape is dropped, never guessed. */
function normalizeReview(raw) {
  if (!isObject(raw)) return undefined
  const verdict = raw.verdict
  if (verdict !== 'approve' && verdict !== 'reject' && verdict !== 'unclear') return undefined
  return {
    verdict,
    reason: toText(raw.reason),
    provider: typeof raw.provider === 'string' ? raw.provider : null,
    model: typeof raw.model === 'string' ? raw.model : null,
    effort: typeof raw.effort === 'string' ? raw.effort : null,
    at: toText(raw.at),
  }
}

/** Keep a stored observation window; an unreadable one is dropped. */
function normalizeWatch(raw) {
  if (!isObject(raw)) return undefined
  const key = toText(raw.key)
  if (key === '') return undefined
  const verdict = raw.verdict === 'improved' || raw.verdict === 'recurred' ? raw.verdict : null
  return {
    key,
    startCall: toCount(raw.startCall),
    untilCall: toCount(raw.untilCall),
    startCount: toCount(raw.startCount),
    verdict,
  }
}

/** Rebuild one patch; entries too broken to identify are dropped. */
function normalizePatch(raw, sessionId) {
  if (!isObject(raw)) return null
  const kind = KINDS.includes(raw.kind) ? raw.kind : null
  if (!kind) return null
  const id = toText(raw.id)
  if (id.length === 0) return null

  const evidence = isObject(raw.evidence) ? raw.evidence : {}
  const review = normalizeReview(raw.review)
  const watch = normalizeWatch(raw.watch)
  return {
    id,
    sessionId: toText(raw.sessionId, sessionId) || sessionId,
    rev: toCount(raw.rev, 1) || 1,
    kind,
    target: normalizeTarget(raw.target, kind),
    payload: toText(raw.payload),
    status: STATUSES.includes(raw.status) ? raw.status : 'proposed',
    why: toText(raw.why),
    evidence: {
      hits: toCount(evidence.hits, 0),
      lastHitAt: typeof evidence.lastHitAt === 'string' ? evidence.lastHitAt : null,
    },
    ...(review ? { review } : {}),
    ...(watch ? { watch } : {}),
    ...(raw.retiredBy === 'auto' ? { retiredBy: 'auto' } : {}),
    // A rule lives in its session until it earns promotion to the workspace.
    scope: raw.scope === 'workspace' ? 'workspace' : 'session',
    ...(typeof raw.promotedFrom === 'string' && raw.promotedFrom ? { promotedFrom: raw.promotedFrom } : {}),
    ...(typeof raw.promotedAt === 'string' && raw.promotedAt ? { promotedAt: raw.promotedAt } : {}),
    createdBy: raw.createdBy === 'human' ? 'human' : 'agent',
    createdAt: toText(raw.createdAt),
    updatedAt: toText(raw.updatedAt),
  }
}

export function emptyState(sessionId) {
  return {
    version: STATE_VERSION,
    sessionId: String(sessionId ?? ''),
    seq: 0,
    paused: false,
    patches: [],
    signals: [],
    counters: { calls: 0, errors: 0, repeats: 0, cwd: '', policy: '' },
    ledger: [],
  }
}

/**
 * Turn whatever was on disk into a valid SessionState.
 * A missing field or a wrong type is replaced by its default, never thrown.
 */
export function normalizeState(parsed, sessionId) {
  const source = isObject(parsed) ? parsed : {}
  const state = emptyState(sessionId)
  state.seq = toCount(source.seq)
  state.paused = source.paused === true

  const seen = new Set()
  if (Array.isArray(source.patches)) {
    for (const raw of source.patches) {
      const patch = normalizePatch(raw, state.sessionId)
      if (!patch || seen.has(patch.id)) continue
      seen.add(patch.id)
      state.patches.push(patch)
      // Keep the counter ahead of every stored id so new ids cannot collide.
      const number = idNumber(patch.id)
      if (number > state.seq) state.seq = number
    }
  }

  // Store marks unreadable / unparsable files; keep the marker when reloading.
  if (source.corrupt === true) state.corrupt = true

  // Signals ride along with the session so a reload does not erase the evidence
  // the reviewer and the watch window depend on.
  state.signals = normalizeSignals(source.signals)
  state.ledger = normalizeLedger(source.ledger)
  const counters = isObject(source.counters) ? source.counters : {}
  state.counters = {
    calls: toCount(counters.calls),
    errors: toCount(counters.errors),
    repeats: toCount(counters.repeats),
    cwd: toText(counters.cwd),
    policy: toText(counters.policy),
  }
  return state
}

/** Keep the hash chain intact: only well-formed records survive, capped. */
function normalizeLedger(raw) {
  if (!Array.isArray(raw)) return []
  const rows = []
  for (const row of raw) {
    if (!isObject(row)) continue
    const { seq, at, type, prev, hash } = row
    if (!Number.isInteger(seq) || seq < 1) continue
    if (typeof at !== 'string' || typeof type !== 'string') continue
    if (typeof prev !== 'string' || typeof hash !== 'string') continue
    rows.push({ seq, at, type, payload: row.payload ?? null, prev, hash })
    if (rows.length >= 200) break
  }
  return rows
}

/** Keep at most MAX_SIGNALS well-formed rows; anything else is dropped. */
function normalizeSignals(raw) {
  if (!Array.isArray(raw)) return []
  const rows = []
  for (const row of raw) {
    if (!isObject(row)) continue
    const kind = toText(row.kind)
    const key = toText(row.key)
    if (kind === '' || key === '') continue
    rows.push({
      kind,
      key,
      count: toCount(row.count, 1) || 1,
      firstAt: Number.isFinite(row.firstAt) ? row.firstAt : 0,
      lastAt: Number.isFinite(row.lastAt) ? row.lastAt : 0,
      detail: toText(row.detail),
    })
    if (rows.length >= MAX_SIGNALS) break
  }
  return rows
}

export function activeOf(state) {
  const patches = Array.isArray(state?.patches) ? state.patches : []
  return patches.filter((patch) => isObject(patch) && patch.status === 'active')
}

export function activeCount(state, kind) {
  return activeOf(state).filter((patch) => (kind ? patch.kind === kind : true)).length
}

/**
 * Validate one `self_patch(action:"add")` call.
 *
 * On success the caller owns applying it: bump `state.seq` and push the patch.
 * On failure the state is untouched.
 */
export function validateAdd(state, args, cfg, nowIso) {
  const source = isObject(args) ? args : {}
  const config = readConfig(cfg)
  const current = safeState(state, source.sessionId)

  const kind = String(source.kind ?? '')
  if (!KINDS.includes(kind)) return { ok: false, error: `kind 必须是 ${KINDS.join(' / ')}` }

  const payload = String(source.text ?? '').trim()
  if (!payload) return { ok: false, error: 'text 不能为空' }
  if (kind === 'prompt_add' && payload.length > config.maxPromptChars) {
    return {
      ok: false,
      error: `text 超长：${payload.length} > ${config.maxPromptChars} 字，先压缩再存`,
    }
  }

  const tool = String(source.tool ?? '').trim()
  if (kind !== 'prompt_add') {
    if (!tool) return { ok: false, error: `${kind} 需要 tool 参数` }
    // Denying the patch tool would make every later change impossible.
    if (tool === 'self_patch') return { ok: false, error: '不能拦截 self_patch 自己，否则没法撤' }
  }

  if (kind === 'prompt_add' && activeCount(current, 'prompt_add') >= config.maxPromptPatches) {
    return {
      ok: false,
      error: `prompt 规则已到上限 ${config.maxPromptPatches} 条，先 revoke 一条`,
    }
  }
  if (activeCount(current) >= config.maxActivePatches) {
    return {
      ok: false,
      error: `生效中的补丁已到上限 ${config.maxActivePatches} 条，先 revoke 一条`,
    }
  }

  const timestamp = stamp('', nowIso)
  const nextSeq = toCount(current.seq) + 1
  const target = kind === 'prompt_add' ? { section: 'self', order: 0 } : { tool }
  // `match` is kept verbatim: trimming could turn a deliberate non-match into a
  // match and thereby loosen the policy.
  if (kind !== 'prompt_add' && typeof source.match === 'string' && source.match.length > 0) {
    target.match = source.match
  }

  const patch = {
    id: `p_${String(nextSeq).padStart(3, '0')}`,
    sessionId: String(current.sessionId ?? ''),
    rev: 1,
    kind,
    target,
    payload,
    status: config.mode === 'auto' ? 'active' : 'proposed',
    why: String(source.why ?? '').trim(),
    evidence: { hits: 0, lastHitAt: null },
    createdBy: 'agent',
    scope: 'session',
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  return { ok: true, patch }
}

/**
 * Validate enabling one patch.
 *
 * `alreadyActive` is true when the patch was active before this call; the
 * caller can use it to say "已经在生效" instead of "已生效".
 */
export function enablePatch(state, id, cfg, nowIso) {
  const config = readConfig(cfg)
  const current = safeState(state)
  const patch = findPatch(current, id)
  if (!patch) return { ok: false, error: `找不到补丁 ${String(id ?? '')}` }
  if (patch.status === 'active') return { ok: true, patch, alreadyActive: true }
  if (current.paused === true) {
    return { ok: false, error: '当前是暂停状态，先 action:"pause", paused:false 再启用' }
  }
  if (patch.kind === 'prompt_add' && activeCount(current, 'prompt_add') >= config.maxPromptPatches) {
    return {
      ok: false,
      error: `prompt 规则已到上限 ${config.maxPromptPatches} 条，先 revoke 一条`,
    }
  }

  return {
    ok: true,
    patch: { ...patch, status: 'active', updatedAt: stamp(patch.updatedAt, nowIso) },
  }
}

/**
 * Validate revoking one patch.
 *
 * `alreadyRetired` is true when it was retired before this call.
 */
export function revokePatch(state, id, nowIso) {
  const current = safeState(state)
  const patch = findPatch(current, id)
  if (!patch) return { ok: false, error: `找不到补丁 ${String(id ?? '')}` }
  if (patch.status === 'retired') return { ok: true, patch, alreadyRetired: true }
  return {
    ok: true,
    patch: { ...patch, status: 'retired', updatedAt: stamp(patch.updatedAt, nowIso) },
  }
}

/** Returns the next paused flag; the caller assigns it to `state.paused`. */
export function setPaused(state, next) {
  if (typeof next === 'boolean') return next
  return state?.paused !== true
}

/** One line for humans: id, status, kind, optional tool filter, hits, payload. */
export function describePatch(patch) {
  if (!isObject(patch)) return ''
  const source = patch
  const target = isObject(source.target) ? source.target : {}
  const tool = toText(target.tool)
  const match = toText(target.match)
  const scope = tool ? ` ${tool}${match ? ` ~ ${match}` : ''}` : ''
  const hits = toCount(isObject(source.evidence) ? source.evidence.hits : 0)
  return `${toText(source.id)} [${toText(source.status, 'unknown')}] ${toText(source.kind)}${scope} · hits ${hits} · ${toText(source.payload)}`
}
