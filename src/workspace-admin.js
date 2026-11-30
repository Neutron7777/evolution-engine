/**
 * Workspace rule administration for dsh-self.
 *
 * A rule that proved useful in one session can be promoted into its workspace
 * (see `src/workspace.js`). Promotion copies it into the workspace file, and
 * until this module existed that copy could not be taken back: only deleting
 * the file removed it. `demotePatch` is the missing reverse direction — it marks
 * one stored workspace rule retired so later sessions stop applying it, while
 * leaving the original session rule and the workspace file untouched.
 *
 * Everything here is pure: no imports, no I/O, and no argument mutation.
 * Storage belongs to the caller — `demotePatch` returns a fresh workspace object
 * that can be handed to `workspaceStore.save()` as is. Callers that keep the old
 * reference keep seeing the old, still-active rule.
 *
 * Input from disk may be malformed, so nothing here throws:
 * - a missing or already-retired rule is a result value, not an exception;
 * - a workspace without a readable `patches` array is treated as holding no
 *   rules, so `demotePatch` and the list helpers answer "none" instead of
 *   failing;
 * - `id` is only matched when it is a non-empty string; anything else is
 *   rendered for the message without ever being coerced implicitly.
 */

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The stored rule list, or null when the workspace cannot be read. */
function patchesOf(workspace) {
  return isObject(workspace) && Array.isArray(workspace.patches) ? workspace.patches : null
}

/** Render an id for a Chinese message without letting a hostile value throw. */
function displayId(id) {
  if (typeof id === 'string') return id
  try {
    return String(id ?? '')
  } catch {
    // A value whose `toString` throws still only costs the id in the message.
    return ''
  }
}

/** True for a patch record this module is willing to look at. */
const isPatch = (value) => isObject(value)

/**
 * Retire one workspace rule.
 *
 * The rule is found by id and replaced by a copy carrying `status: "retired"`
 * and `retiredBy: "manual"`. `nowIso` stamps both `demotedAt` and `updatedAt`;
 * when it is missing or empty, each field keeps the value the stored patch had,
 * so an unspecified clock never invents a timestamp.
 *
 * The input workspace and patch are not modified. A successful call returns a
 * new workspace that keeps `version`, `key` and every other field via spread,
 * with the replaced patch at its original index.
 *
 * An already-retired rule is reported with `alreadyRetired: true`; that branch
 * copies nothing and returns the stored patch, so a repeated demote cannot bump
 * its timestamps. An unknown id (or an unreadable workspace) returns
 * `{ ok: false, error }` and changes nothing.
 *
 * @param {object} workspace - `{ version, key, patches, ... }` as loaded.
 * @param {string} id - workspace rule id, e.g. `w_abc123_p_016`.
 * @param {string} [nowIso] - ISO timestamp for the demotion.
 * @returns {{ ok: boolean, workspace?: object, patch?: object,
 *   alreadyRetired?: boolean, error?: string }}
 */
export function demotePatch(workspace, id, nowIso) {
  const stored = patchesOf(workspace)
  // An unreadable workspace holds no rule with that id, so every dead end fails
  // with the same wording as a plain miss.
  if (stored === null) return { ok: false, error: `工作区里没有 ${displayId(id)}` }
  // Ids are stored as strings. A non-string id must never match a malformed
  // patch whose id happens to be empty or otherwise loose.
  if (typeof id !== 'string' || id.length === 0) {
    return { ok: false, error: `工作区里没有 ${displayId(id)}` }
  }

  const index = stored.findIndex((patch) => isPatch(patch) && patch.id === id)
  if (index === -1) return { ok: false, error: `工作区里没有 ${displayId(id)}` }

  const patch = stored[index]
  if (patch.status === 'retired') return { ok: true, patch, alreadyRetired: true }

  const retired = { ...patch, status: 'retired', retiredBy: 'manual' }
  if (typeof nowIso === 'string' && nowIso.length > 0) {
    retired.demotedAt = nowIso
    retired.updatedAt = nowIso
  }

  const patches = stored.slice()
  patches[index] = retired
  // Spread, not rebuild: version, key and fields added by later versions of this
  // plugin must survive a demotion untouched.
  return { ok: true, workspace: { ...workspace, patches }, patch: retired }
}

/**
 * List workspace rules in storage order.
 *
 * Default is the rules actually in force (`status === "active"`); with
 * `includeRetired` the retired (and any other stored) records are listed too.
 * Malformed records are skipped, and an unreadable workspace lists as `[]`.
 * Every call returns a fresh array, so callers cannot edit the source by
 * pushing into the result.
 *
 * `options` may be omitted; a null or non-object value is treated as `{}` so a
 * sloppy call cannot throw.
 *
 * @param {object} workspace
 * @param {{ includeRetired?: boolean }} [options]
 * @returns {object[]}
 */
export function listWorkspaceRules(workspace, options) {
  const stored = patchesOf(workspace)
  if (stored === null) return []
  const includeRetired = isObject(options) ? options.includeRetired : false
  const rules = stored.filter(isPatch)
  return includeRetired ? rules : rules.filter((patch) => patch.status === 'active')
}

/**
 * How many active prompt rules a workspace carries.
 *
 * This is the number the promotion cap is checked against, so it counts exactly
 * what `renderRules` will inject into the system prompt: active rules of kind
 * `prompt_add`. Deny/ask rules are unlimited and do not count; retired or
 * proposed prompt rules are not in force and do not count either.
 *
 * An unreadable workspace counts as 0.
 *
 * @param {object} workspace
 * @returns {number}
 */
export function activeWorkspacePromptCount(workspace) {
  const stored = patchesOf(workspace)
  if (stored === null) return 0
  let count = 0
  for (const patch of stored) {
    if (isPatch(patch) && patch.status === 'active' && patch.kind === 'prompt_add') count += 1
  }
  return count
}
