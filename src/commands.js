/**
 * `/self` human command for dsh-self.
 *
 * Registers one plugin-owned command on the host command registry. The
 * definition shape, invocation shape and result shape below are copied from
 * the host package `@deepseek-ai/dsh-commands` (src/index.ts), never imported:
 * this package is linked into the profile and cannot resolve host packages.
 *
 * Host facts this module relies on:
 * - `name` is a lowercase name WITHOUT the leading slash (src/index.ts:64-66,
 *   validated against /^[a-z][a-z0-9_-]*$/u at src/index.ts:32,180-182).
 * - `description` is a required non-empty string (src/index.ts:66-67,183-188).
 * - the handler field is `handler`, not `execute` (src/index.ts:76-77,189-191).
 * - the handler receives one invocation object carrying the receiving `agent`
 *   (src/index.ts:41-58) and returns
 *   `{ kind: 'success', text? } | { kind: 'error', text }` (src/types.ts:34-41).
 * - `ctx.commands.register(definition)` returns the effect disposer
 *   (src/index.ts:280-292).
 *
 * State loading and text rendering are injected by the project owner, so this
 * module imports nothing from `src/state.js` or `src/format.js`.
 */

/** Fallback line shown when the command runs without a receiving session. */
const NO_SESSION_TEXT = '这个命令要在会话里用'

/** Discovery copy for the command list. */
const DESCRIPTION = '查看本会话的自我改进补丁'

/** Reject incomplete wiring before a broken command reaches the registry. */
function assertWiring(ctx, loadState, render) {
  if (typeof loadState !== 'function') {
    throw new TypeError('registerSelfCommand: loadState must be a function')
  }
  if (typeof render !== 'function') {
    throw new TypeError('registerSelfCommand: render must be a function')
  }
  if (typeof ctx?.commands?.register !== 'function') {
    throw new TypeError('registerSelfCommand: ctx.commands.register is required')
  }
}

/**
 * Register the `/self` command on the host command registry.
 *
 * @param ctx - Cordis plugin context exposing the `commands` service.
 * @param deps - injected collaborators.
 * @param deps.loadState - `(sessionId) => SessionState | Promise<SessionState>`.
 * @param deps.render - `(state) => string | Promise<string>`; the project owner
 *   wires `format.formatCommand` behind it.
 * @returns A disposer that unregisters the command, always callable.
 */
export function registerSelfCommand(ctx, { loadState, render } = {}) {
  assertWiring(ctx, loadState, render)

  async function handler(invocation) {
    const sessionId = invocation?.agent?.id
    // The host guarantees an agent; a direct call may not, so stay defensive.
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { kind: 'error', text: NO_SESSION_TEXT }
    }
    const state = await loadState(sessionId)
    const text = await render(state)
    // The host requires success text to be a string when supplied.
    return { kind: 'success', text: typeof text === 'string' ? text : String(text) }
  }

  const dispose = ctx.commands.register({
    name: 'self',
    description: DESCRIPTION,
    handler,
  })

  return () => {
    if (typeof dispose === 'function') dispose()
  }
}
