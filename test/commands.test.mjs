import assert from 'node:assert/strict'
import { test } from 'node:test'

import { registerSelfCommand } from '../src/commands.js'

const SESSION_ID = 'sess-1'
const FALLBACK_TEXT = '这个命令要在会话里用'

/** Build a fake Cordis context that records every registered definition. */
function makeCtx() {
  const calls = []
  const disposals = []
  const ctx = {
    commands: {
      register(definition) {
        calls.push(definition)
        return () => {
          disposals.push(definition)
        }
      },
    },
  }
  return { ctx, calls, disposals }
}

/** Build a minimal valid SessionState fixture. */
function makeState() {
  return { version: 1, sessionId: SESSION_ID, seq: 0, paused: false, patches: [] }
}

test('registers a host-shaped /self definition and returns a disposer', () => {
  const { ctx, calls, disposals } = makeCtx()

  const dispose = registerSelfCommand(ctx, {
    loadState: async () => makeState(),
    render: () => '本会话没有自我改进补丁',
  })

  assert.equal(calls.length, 1)
  const definition = calls[0]

  // Host contract: lowercase name without the leading slash (src/index.ts:64).
  assert.equal(definition.name, 'self')
  assert.equal(definition.name.startsWith('/'), false)
  assert.match(definition.name, /^[a-z][a-z0-9_-]*$/)

  // description is required and non-empty (src/index.ts:66-67,183-188).
  assert.equal(typeof definition.description, 'string')
  assert.ok(definition.description.trim().length > 0)

  // The handler field is `handler`, never `execute` (src/index.ts:76-77).
  assert.equal(typeof definition.handler, 'function')
  assert.equal('execute' in definition, false)

  assert.equal(typeof dispose, 'function')
  assert.equal(disposals.length, 0)
  dispose()
  assert.equal(disposals.length, 1)
})

test('handler loads the state and returns the rendered text', async () => {
  const state = makeState()
  const loaded = []
  const rendered = []
  const { ctx, calls } = makeCtx()

  registerSelfCommand(ctx, {
    loadState: async (sessionId) => {
      loaded.push(sessionId)
      return state
    },
    render: (received) => {
      rendered.push(received)
      return '共 0 条补丁，未暂停'
    },
  })

  const result = await calls[0].handler({
    commandId: 'cmd-1',
    agent: { id: SESSION_ID },
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })

  assert.deepEqual(loaded, [SESSION_ID])
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0], state)
  assert.equal(result.kind, 'success')
  assert.equal(typeof result.text, 'string')
  assert.equal(result.text, '共 0 条补丁，未暂停')
})

test('falls back to the Chinese hint when no sessionId is available', async () => {
  let loadCalls = 0
  let renderCalls = 0
  const { ctx, calls } = makeCtx()

  registerSelfCommand(ctx, {
    loadState: async () => {
      loadCalls += 1
      return makeState()
    },
    render: () => {
      renderCalls += 1
      return 'should not render'
    },
  })

  // No invocation at all, an empty invocation, and an agent without an id.
  for (const invocation of [undefined, {}, { agent: {} }, { agent: { id: '' } }]) {
    const result = await calls[0].handler(invocation)
    assert.equal(result.kind, 'error')
    assert.equal(result.text, FALLBACK_TEXT)
    assert.equal(typeof result.text, 'string')
  }

  // Failure path changed nothing: no state load, no render, one registration.
  assert.equal(loadCalls, 0)
  assert.equal(renderCalls, 0)
  assert.equal(calls.length, 1)
})

test('propagates a loadState failure instead of reporting success', async () => {
  const { ctx, calls, disposals } = makeCtx()

  registerSelfCommand(ctx, {
    loadState: async () => {
      throw new Error('state file unreadable')
    },
    render: () => 'unreachable',
  })

  await assert.rejects(
    () => calls[0].handler({ agent: { id: SESSION_ID } }),
    /state file unreadable/,
  )
  assert.equal(calls.length, 1)
  assert.equal(disposals.length, 0)
})

test('rejects incomplete wiring before touching the registry', () => {
  const { ctx, calls } = makeCtx()

  assert.throws(() => registerSelfCommand(ctx, { render: () => 'x' }), TypeError)
  assert.throws(() => registerSelfCommand(ctx, { loadState: () => makeState() }), TypeError)
  assert.throws(
    () => registerSelfCommand({}, { loadState: () => makeState(), render: () => 'x' }),
    TypeError,
  )
  // Nothing reached the registry.
  assert.equal(calls.length, 0)
})
