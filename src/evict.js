/**
 * Which rule gives up its slot when a better one arrives.
 *
 * The learning loop stalls the moment every prompt slot is used. Refusing to
 * learn is worse than learning at the cost of one slot, so the oldest, least
 * exercised rule leaves — never the rule that protects the same tool the new
 * one is about, or the loop would keep replacing its own fix.
 *
 * Tool ownership used to be guessed from a caller-supplied hint list while
 * index.js kept a second copy of the same words, so the two could drift apart.
 * This module is now the one definition: callers read TOOL_HINTS / inferTool
 * instead of carrying their own copy. `hints` survives only as an additive
 * escape hatch for words that appear late and are not worth putting here.
 */

/** The one definition of "which words mean this tool". Read-only on purpose. */
export const TOOL_HINTS = Object.freeze({
  read: Object.freeze(['read', '读取', '读取文件']),
  write: Object.freeze(['write', '写入', '写文件']),
  edit: Object.freeze(['edit', '编辑']),
  bash: Object.freeze(['bash', '命令', '终端']),
  web_fetch: Object.freeze(['web_fetch', '抓取', '网页']),
  web_search: Object.freeze(['web_search', '搜索']),
  subagent: Object.freeze(['subagent', '子代理', '子任务']),
})

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key)

/** Coerce a stored field to text without trusting its type; never throws. */
function toText(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value !== null && typeof value === 'object') {
    try {
      const json = JSON.stringify(value)
      return typeof json === 'string' ? json : ''
    } catch {
      return ''
    }
  }
  return ''
}

/** A rule is described by its payload and by the signal key it watches. */
function ruleText(patch) {
  const payload = toText(patch?.payload)
  const key = toText(patch?.watch?.key)
  return `${payload} ${key}`.trim().toLowerCase()
}

/** Lower-case a tool name and accept the dash spelling of a known tool. */
function normalizeTool(tool) {
  const name = toText(tool).trim().toLowerCase()
  if (name === '' || hasOwn(TOOL_HINTS, name)) return name
  const underscored = name.replace(/-/g, '_')
  return hasOwn(TOOL_HINTS, underscored) ? underscored : name
}

/**
 * The tool a patch explicitly watches, when its `watch.key` names one:
 * `tool_error:read`, `tool_error:web_fetch`, `read · path missing`, ...
 */
function watchKeyTool(patch) {
  const key = toText(patch?.watch?.key).trim().toLowerCase()
  if (key === '') return ''
  const colon = key.indexOf(':')
  const after = (colon === -1 ? key : key.slice(colon + 1)).trim()
  if (after === '') return ''
  const raw = /^[a-z][a-z0-9_-]*/.exec(after)?.[0] ?? ''
  const tool = normalizeTool(raw)
  return tool !== '' && hasOwn(TOOL_HINTS, tool) ? tool : ''
}

const HINT_PATTERN = new Map()

/**
 * Does `text` mention `hint`? Chinese and multi-word hints are plain substrings.
 * A single latin word needs a word boundary so "read" is not found inside
 * "thread" or "already", plus the common inflections ("reads", "reading").
 */
function matchesHint(text, hint) {
  const needle = toText(hint).trim().toLowerCase()
  if (text === '' || needle === '') return false
  if (!/^[a-z][a-z0-9]*$/.test(needle)) return text.includes(needle)
  let pattern = HINT_PATTERN.get(needle)
  if (!pattern) {
    const eDrop = needle.endsWith('e') ? `${needle.slice(0, -1)}ing|` : ''
    pattern = new RegExp(`(?<![a-z0-9])(?:${eDrop}${needle}(?:s|es|ed|ing)?)(?![a-z0-9])`)
    HINT_PATTERN.set(needle, pattern)
  }
  return pattern.test(text)
}

/**
 * Which tool a rule is about, derived from its payload and its watch key.
 * An explicit watch key always wins: it was written by the engine, not guessed.
 * Ambiguous text resolves to the longest matched word, earliest mention first.
 *
 * @param {object|null} patch
 * @returns {string} a key of TOOL_HINTS, or '' when nothing identifies a tool.
 */
export function inferTool(patch) {
  const direct = watchKeyTool(patch)
  if (direct !== '') return direct

  const text = ruleText(patch)
  if (text === '') return ''

  let best = ''
  let bestLength = 0
  let bestAt = Number.POSITIVE_INFINITY
  for (const [tool, hints] of Object.entries(TOOL_HINTS)) {
    for (const hint of hints) {
      if (!matchesHint(text, hint)) continue
      const needle = hint.toLowerCase()
      const found = text.indexOf(needle)
      const at = found === -1 ? 0 : found
      if (needle.length > bestLength || (needle.length === bestLength && at < bestAt)) {
        best = tool
        bestLength = needle.length
        bestAt = at
      }
    }
  }
  return best
}

/**
 * Is this rule already covering `tool`? Both the payload and the watch key
 * count, and `extraHints` only adds words — it can never narrow the default
 * map, so a caller cannot accidentally un-protect a rule.
 *
 * @param {object|null} patch
 * @param {string} tool
 * @param {string[]} [extraHints]
 * @returns {boolean}
 */
export function coveredBy(patch, tool, extraHints = []) {
  const name = normalizeTool(tool)
  if (name === '') return false

  const text = ruleText(patch)
  if (text === '') return false

  if (watchKeyTool(patch) === name) return true

  const words = new Set([name, ...(TOOL_HINTS[name] ?? [])])
  for (const hint of Array.isArray(extraHints) ? extraHints : []) {
    const word = toText(hint).trim()
    if (word !== '') words.add(word.toLowerCase())
  }
  for (const word of words) if (matchesHint(text, word)) return true
  return false
}

/**
 * @param {Array<object>} patches - every patch of the session.
 * @param {{ tool?: string, hints?: string[], exclude?: string[] }} incoming - the
 *   tool the new rule is about, optional extra words that mark a rule as
 *   covering it, and the ids that must not be touched (a rule installed
 *   moments ago). `hints` is no longer required: coverage comes from TOOL_HINTS.
 * @returns {object|null} the patch to revoke, or null when nothing is evictable.
 */
export function pickEvictVictim(patches, incoming = {}) {
  const options = incoming !== null && typeof incoming === 'object' ? incoming : {}
  const active = (Array.isArray(patches) ? patches : []).filter(
    (patch) => patch && patch.status === 'active' && patch.kind === 'prompt_add',
  )
  if (active.length === 0) return null

  const exclude = new Set(Array.isArray(options.exclude) ? options.exclude.map(String) : [])
  const tool = normalizeTool(options.tool)
  const extraHints = (Array.isArray(options.hints) ? options.hints : [])
    .map((hint) => toText(hint).trim())
    .filter((hint) => hint !== '')

  const candidates = active.filter((patch) => {
    if (exclude.has(String(patch?.id))) return false
    if (tool !== '') {
      // Never give up the rule that already protects the incoming tool, or the
      // loop would keep replacing its own fix.
      if (inferTool(patch) === tool) return false
      if (coveredBy(patch, tool, extraHints)) return false
      return true
    }
    // No tool: keep the old behaviour, where only explicit hints filter.
    if (extraHints.length === 0) return true
    const text = ruleText(patch)
    return !extraHints.some((hint) => matchesHint(text, hint))
  })
  if (candidates.length === 0) return null

  const score = (patch) => {
    // The watched failure count at activation is the rule's evidence weight: a
    // rule written for 102 real failures is worth more than one written for 12,
    // no matter which was written first.
    const evidence = Number(patch.watch?.startCount) || 0
    const hits = Number(patch.evidence?.hits) || 0
    const improved = patch.watch?.verdict === 'improved' ? 1 : 0
    const at = Date.parse(patch.updatedAt ?? patch.createdAt ?? '') || 0
    return { evidence, fired: hits > 0 ? 1 : 0, improved, at }
  }

  candidates.sort((left, right) => {
    const a = score(left)
    const b = score(right)
    if (a.evidence !== b.evidence) return a.evidence - b.evidence
    if (a.improved !== b.improved) return a.improved - b.improved
    if (a.fired !== b.fired) return a.fired - b.fired
    return a.at - b.at
  })
  return candidates[0] ?? null
}
