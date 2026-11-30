/**
 * dsh-self — session-scoped self-modification for DeepSeek Harness.
 *
 * This file is wiring only: the state machine lives in `src/state.js`, the file
 * sidecar in `src/store.js`, the failure signals in `src/observe.js`, the human
 * command in `src/commands.js`, and the text in `src/format.js`.
 *
 * Three tightening-only edits, all keyed by session id:
 *   prompt_add  one standing rule in this session's system prompt
 *   tool_deny   refuse a tool call, with a reason the model can read
 *   ask_before  route a tool call through the user's approval first
 *
 * Prompt rules are ONE section per session whose text is a function read at each
 * assembly. Enabling, revoking or pausing therefore changes state and nothing
 * else — no per-patch mount to leak when a generation of the plugin unloads.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { condenseRule, formatCommand, formatList } from './src/format.js'
import { createSignals } from './src/observe.js'
import { registerSelfCommand } from './src/commands.js'
import { DEFAULT_REVIEW, buildReviewRequest, collectText, parseVerdict } from './src/review.js'
import { DEFAULTS, activeOf, enablePatch, revokePatch, setPaused, validateAdd } from './src/state.js'
import { Config } from './src/config.js'
import { TOOL_HINTS, inferTool, pickEvictVictim } from './src/evict.js'
import { createDaemon } from './src/daemon.js'
import { parseSequenceRule } from './src/sequence.js'
import { fileURLToPath } from 'node:url'
import { buildStrengthenRequest, cleanStrengthened, composeMessage, explainDecision, isCompleteTaskOrder, shouldStrengthen } from './src/strengthen.js'
import { createStore } from './src/store.js'
import { createWorkspaceStore } from './src/workspace.js'
import { demotePatch } from './src/workspace-admin.js'
import { archivePatch, listArchive } from './src/archive.js'
import { formatShadow } from './src/shadow.js'
import { appendRecord, lastHash, verifyChain } from './src/ledger.js'
import { createAnchorStore } from './src/anchor.js'
import {
  explainPromotion,
  fingerprintOf,
  recordOutcome,
  shouldAutoPromote,
  shouldPromoteGlobal,
} from './src/promotion.js'
import { createGlobalStore } from './src/global-store.js'
import * as basePolicy from './policies/base.js'
import * as aPolicy from './policies/a.js'
import * as bPolicy from './policies/b.js'
import * as cPolicy from './policies/c.js'

/** After first-party guidance and before the deployment persona suffix. */
const SECTION_ORDER = 7000
const SECTION_NAME = 'dsh-self'
const nowIso = () => new Date().toISOString()

export const inject = ['tools', 'commands', 'agents', 'llm', 'sessions', 'workingDirectory']

/** Build the model-facing tool around the per-plugin `runTool` closure. */
function createSelfPatchTool(runTool) {
  return {
    name: 'self_patch',
    description:
      '修改这个会话自己的行为，改动会随会话保存、重启后仍在。三种补丁：prompt_add 加一条常驻规则；tool_deny 拒绝某个工具调用并给出理由；ask_before 让某个调用先经过用户批准。signals 查看本会话反复出现的失败，作为 why 的依据。只能收紧，不能给自己开新权限。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'list', 'enable', 'revoke', 'pause', 'signals', 'promote', 'demote', 'learn', 'audit', 'verify', 'rewrite', 'daemon', 'detect', 'sequence', 'cycle', 'archive', 'preview', 'shadow'],
          description: 'add / list / enable / revoke / pause / signals / promote / demote / learn / audit',
        },
        tier: {
          type: 'string',
          enum: ['workspace', 'global'],
          description: 'promote 的目标层级，默认 workspace；global 需要先有项目规则',
        },
        kind: { type: 'string', enum: ['prompt_add', 'tool_deny', 'ask_before'], description: 'add 时必填' },
        tool: { type: 'string', description: 'tool_deny 或 ask_before 监视的工具名' },
        match: { type: 'string', description: '可选：调用参数里包含这段文字时才生效' },
        text: { type: 'string', description: 'prompt_add 的规则正文，或拒绝 / 询问的理由（模型会读到）' },
        why: { type: 'string', description: '依据：哪里出了问题、出现了几次' },
        id: { type: 'string', description: 'enable 或 revoke 的补丁 id' },
        limit: { type: 'number', description: 'learn 一次最多处理几条历史失败，默认 3' },
        samples: { type: 'number', description: 'verify 回放几条历史参数，默认 4' },
        rounds: { type: 'number', description: 'cycle 连续跑几轮 learn，默认 2，上限 5' },
        shadowAction: { type: 'string', enum: ['list', 'promote', 'drop'], description: 'shadow 子动作' },
        tool: { type: 'string', description: 'shadow 关联的工具名' },
        dryRun: { type: 'boolean', description: 'cycle 只列候选、不安装' },
        daemonAction: { type: 'string', enum: ['status', 'start', 'stop'], description: 'daemon 动作，默认 status' },
        paused: { type: 'boolean', description: 'pause 时的目标状态，省略则切换' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      return runTool(args ?? {}, exec)
    },
  }
}

/** Rules currently in force, one bullet per patch; empty string when none. */
/** Read the plain text of one DSH message, whatever shape it uses. */
function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  if (typeof message.text === 'string') return message.text
  const content = Array.isArray(message.content) ? message.content : []
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

/** Replace that text in place, keeping every other field of the message. */
function withMessageText(message, text) {
  if (typeof message.text === 'string') return { ...message, text }
  const content = Array.isArray(message.content) ? message.content : []
  const at = content.findIndex((part) => part && part.type === 'text')
  if (at === -1) return { ...message, content: [...content, { type: 'text', text }] }
  const next = content.slice()
  next[at] = { ...next[at], text }
  return { ...message, content: next }
}

/** One source of truth for which words belong to which tool. */
const hintsFor = (tool) => TOOL_HINTS[tool] ?? []

function DescriptionOf(patch) {
  return `${String(patch.kind ?? '')} · ${String(patch.payload ?? '').slice(0, 40)}`
}

function renderRules(state, workspace, global, cfg = {}) {
  if (!state || state.paused === true) return ''
  const lines = []
  const seen = new Set()
  const add = (prefix, payload) => {
    try {
      const text = String(payload ?? '').trim()
      if (!text || seen.has(text)) return
      seen.add(text)
      lines.push(`${prefix}${condenseRule(text, cfg.promptStyle)}`)
    } catch (error) {
      // A rule that cannot be rendered is dropped for this turn; it must never
      // be the reason a user's message fails.
      noteFailure('renderRules', `rule render failed: ${error?.message ?? String(error)}`)
    }
  }
  for (const patch of global?.patches ?? []) {
    if (patch.status === 'active' && patch.kind === 'prompt_add') add('- [全局] ', patch.payload)
  }
  for (const patch of workspace?.patches ?? []) {
    if (patch.status === 'active' && patch.kind === 'prompt_add') add('- [项目] ', patch.payload)
  }
  for (const patch of activeOf(state)) {
    if (patch.kind === 'prompt_add') add('- ', patch.payload)
  }
  return lines.join('\n')
}

export { Config }

const POLICIES = { base: basePolicy, a: aPolicy, b: bPolicy, c: cPolicy }

export function apply(ctx, config = {}) {
  const cfg = {
    ...DEFAULTS,
    ...(config ?? {}),
    review: { ...DEFAULT_REVIEW, ...((config ?? {}).review ?? {}) },
  }
  // A volatile Config field validates into `{ get() }`, so this reads the live
  // switch value instead of a snapshot taken at mount.
  const engineOn = () => {
    const value = cfg.engineEnabled ?? cfg.enabled
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get() !== false
    return value !== false
  }

  const dshHome = () => process.env.DSH_HOME || path.join(homedir(), '.dsh')

  // The resident process: one child that proves EE is alive between turns.
  // It exists only while this plugin is mounted; dispose kills it.
  const daemonDir = path.join(dshHome(), 'dsh-self', 'daemon')
  const archiveDir = path.join(dshHome(), 'dsh-self', 'archive')
  const daemon =
    cfg.daemon === false
      ? null
      : createDaemon({
          script: fileURLToPath(new URL('./src/daemon-child.mjs', import.meta.url)),
          logFile: path.join(daemonDir, 'daemon.log'),
          statusFile: path.join(daemonDir, 'status.json'),
          intervalMs: Number(cfg.daemonIntervalMs) || 15000,
          maxRestarts: Number(cfg.daemonMaxRestarts) || 5,
          onError: (error) => noteFailure('daemon', `daemon: ${error?.message ?? String(error)}`),
        })
  if (daemon) {
    daemon.reconcile(engineOn())
    // The switch is volatile: read it on a short timer instead of remounting.
    const timer = setInterval(() => daemon.reconcile(engineOn()), 2000)
    if (typeof timer.unref === 'function') timer.unref()
    ctx.effect(() => () => {
      clearInterval(timer)
      daemon.stop()
    })
  }

  const store = createStore({ persist: cfg.persist !== false })
  const workspaceStore = createWorkspaceStore({ persist: cfg.persist !== false })
  const anchorStore = createAnchorStore({ persist: cfg.persist !== false })
  const globalStore = createGlobalStore({ persist: cfg.persist !== false })
  let globalState = null
  let globalLoading = null

  /** One shared global tier for every workspace; loaded once per apply. */
  function loadGlobal() {
    if (globalState) return Promise.resolve(globalState)
    if (!globalLoading) {
      globalLoading = globalStore.load().then((state) => {
        globalState = state
        return state
      })
    }
    return globalLoading
  }
  const signals = createSignals()

  /** sessionId -> { key, state } for the workspace the session runs in. */
  const sessionWorkspaces = new Map()

  /** sessionId -> loaded state; the store itself never caches. */
  const states = new Map()
  /** sessionId -> tool calls observed since this plugin loaded. */
  const callCounts = new Map()
  /** sessionId -> signature of the previous call, for repeat detection. */
  const lastSignature = new Map()
  /** sessionId -> pending debounce timer that flushes counters. */
  const flushTimers = new Map()
  /** sessionId -> disposer of that session's single prompt section. */
  const sections = new Map()
  /** Why a mount failed during plugin load; bounded, surfaced by `list`. */
  const diagnostics = []
  const noteFailure = (sessionId, failure) => {
    if (diagnostics.length < 20) diagnostics.push({ sessionId, failure })
  }


  let miningCache

  /**
   * Fold failures mined from older transcripts into this session's evidence.
   *
   * The plugin used to learn only from the conversation it was in. `mining.json`
   * is produced offline by tools/mine.mjs from every stored session, so a rule
   * can be justified by history that predates this conversation.
   */
  function seedHistory(sessionId) {
    if (miningCache === undefined) {
      try {
        const file = path.join(dshHome(), 'dsh-self', 'mining.json')
        miningCache = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        miningCache = null
      }
    }
    const rows = Array.isArray(miningCache?.rows) ? miningCache.rows : []
    if (rows.length === 0) return
    signals.load(
      sessionId,
      rows.slice(0, 20).map((row) => ({
        kind: 'tool_error',
        key: `${row.tool} · ${row.shape}`.slice(0, 120),
        count: Math.max(1, Number(row.count) || 1),
        detail: `历史：${row.sessions} 个会话出现过，共 ${row.count} 次`,
      })),
    )
  }

  const TOOL_HINTS = {
    read: ['read', '读取', '读取文件'],
    write: ['write', '写入', '写文件'],
    edit: ['edit', '编辑'],
    bash: ['bash', '命令', '终端'],
    web_fetch: ['web_fetch', '抓取', '网页'],
    web_search: ['web_search', '搜索'],
    subagent: ['subagent', '子代理', '子任务'],
  }

  /**
   * Rules learned before per-rule windows existed all watched the loudest
   * signal. Point each at the tool it actually talks about.
   */
  function retargetWatches(state) {
    if (!Array.isArray(miningCache?.rows) || miningCache.rows.length === 0) return false
    let changed = false
    for (const patch of state.patches) {
      if (patch.status !== 'active' || patch.kind !== 'prompt_add' || !patch.watch) continue
      const tool = inferTool(patch)
      if (!tool) continue
      const key = `tool_error:${tool}`
      if (patch.watch.key === key) continue
      const row = miningCache.rows.filter((entry) => entry.tool === tool).sort((a, b) => b.count - a.count)[0]
      patch.watch = { ...patch.watch, key, startCount: row ? Number(row.count) || 0 : patch.watch.startCount }
      changed = true
    }
    return changed
  }

  async function loadState(sessionId) {
    const cached = states.get(sessionId)
    if (cached) return cached
    const state = await store.load(sessionId)
    await workspaceOf(sessionId)
    const chain = verifyChain(state.ledger ?? [])
    if (!chain.ok) {
      noteFailure(sessionId, `账本断在第 ${chain.brokenAt} 条：${chain.reason ?? ''}`.trim())
    }
    const anchor = await anchorStore.read(sessionId)
    if (anchor) {
      const current = lastHash(state.ledger ?? [])
      if (anchor.lastHash !== current) {
        noteFailure(sessionId, '账本与外部锚点不一致：记录被改过或被剪掉了尾巴')
      } else if (Number(anchor.records) > (state.ledger?.length ?? 0)) {
        noteFailure(sessionId, '账本比锚点短：尾部记录被删过')
      }
    }
    // Evidence persists with the session, so a reload does not blind the
    // reviewer or reset a running watch window.
    signals.load(sessionId, state.signals)
    seedHistory(sessionId)
    if (retargetWatches(state)) void persist(state)
    states.set(sessionId, state)
    return state
  }

  const persist = (state) => store.save(state)

  /** Append one tamper-evident record to the session's hash chain. */
  function noteEvent(state, type, payload) {
    state.ledger = appendRecord(state.ledger ?? [], {
      at: nowIso(),
      type,
      payload: payload ?? null,
    })
    // Keep the last hash outside the session file: a chain that was shortened or
    // rebuilt no longer matches this anchor.
    void anchorStore.write(state.sessionId, {
      sessionId: state.sessionId,
      lastHash: lastHash(state.ledger),
      records: state.ledger.length,
      at: nowIso(),
    })
  }

  /**
   * Fold a decided watch window into the workspace's promotion counters, and
   * promote automatically once the rule has improved in two different sessions
   * without ever recurring.
   */
  async function settlePromotions(sessionId, state, settled) {
    const entry = sessionWorkspaces.get(sessionId)
    if (!entry || settled.length === 0) return
    const workspace = entry.state
    let promotions = workspace.promotions ?? {}
    let dirty = false
    for (const item of settled) {
      const patch = state.patches.find((entryPatch) => entryPatch.id === item.id)
      if (!patch) continue
      const fingerprint = fingerprintOf(patch)
      if (!fingerprint) continue
      const known = promotions[fingerprint]
      // One outcome per session per rule: a reload must not double count.
      if (known && Array.isArray(known.sessions) && known.sessions.includes(sessionId)) continue
      promotions = recordOutcome(promotions, patch, item.verdict, sessionId, nowIso())
      dirty = true
      if (cfg.autoPromote === false) continue
      if (!shouldAutoPromote(promotions, patch, cfg)) continue
      if ((workspace.patches ?? []).some((shared) => fingerprintOf(shared) === fingerprint)) continue
      workspace.patches = [
        ...(workspace.patches ?? []),
        {
          ...patch,
          id: `w_${String(sessionId).slice(-6)}_${patch.id}`,
          scope: 'workspace',
          status: 'active',
          watch: undefined,
          promotedFrom: sessionId,
          promotedAt: nowIso(),
          updatedAt: nowIso(),
        },
      ]
      noteEvent(state, 'promote.auto', { id: patch.id, fingerprint })
      await settleGlobal(patch, entry.key)
      diagnostics.push({ sessionId, failure: `auto-promote ${patch.id}` })
      dirty = true
    }
    workspace.promotions = promotions
    if (dirty) await workspaceStore.save(workspace)
  }

  /** Load (once) the workspace rule set for a session's effective directory. */
  async function workspaceOf(sessionId) {
    const cached = sessionWorkspaces.get(sessionId)
    if (cached) return cached.state
    let key = ''
    try {
      const session = ctx.sessions?.get?.(sessionId)
      key = ctx.workingDirectory?.get?.(session) ?? ''
    } catch {
      key = ''
    }
    if (!key) return null
    const state = await workspaceStore.load(key)
    sessionWorkspaces.set(sessionId, { key, state })
    return state
  }

  const callsOf = (sessionId) => callCounts.get(sessionId) ?? 0

  /** Copy the in-memory signal table onto the session record. */
  function syncSignals(state) {
    state.signals = signals.dump(state.sessionId)
  }

  function countWatch(state, watch) {
    const index = watch.key.indexOf(':')
    if (index <= 0) return 0
    return signals.count(state.sessionId, watch.key.slice(0, index), watch.key.slice(index + 1))
  }

  /**
   * Start watching a freshly activated patch: the dominant failure is the one it
   * claims to address, and the window closes after `watchCalls` tool calls.
   * Without any recorded signal there is nothing to watch, which stays visible
   * as a patch with no `watch` field rather than a guessed verdict.
   */
  function startWatch(state, patch) {
    if (patch.watch) return
    const policy = POLICIES[cfg.policy] ?? basePolicy
    const watch = policy.startWatch({
      state,
      patch,
      signals,
      cfg,
      calls: callsOf(state.sessionId),
    })
    if (watch) patch.watch = watch
  }

  /** Close every due window; a recurrence retires the patch on its own. */
  /**
   * Record one workspace's adoption in the global ledger, and publish the rule
   * globally once a second workspace has adopted it too.
   */
  async function settleGlobal(patch, workspaceKey) {
    if (cfg.globalPromote === false) return
    const global = await loadGlobal()
    const fingerprint = fingerprintOf(patch)
    if (!fingerprint) return
    const known = global.promotions?.[fingerprint]
    if (Array.isArray(known?.sessions) && known.sessions.includes(workspaceKey)) return
    global.promotions = recordOutcome(global.promotions ?? {}, patch, 'improved', workspaceKey, nowIso())
    if (shouldPromoteGlobal(global.promotions, patch, cfg)) {
      const payload = String(patch.payload ?? '').trim()
      const exists = (global.patches ?? []).some((entry) => String(entry.payload ?? '').trim() === payload)
      if (!exists) {
        const tag = String(workspaceKey).replace(/[^A-Za-z0-9]+/g, '').slice(-6) || 'ws'
        global.patches = [
          ...(global.patches ?? []),
          {
            ...patch,
            id: `g_${tag}_${patch.id}`,
            scope: 'global',
            status: 'active',
            watch: undefined,
            promotedFrom: workspaceKey,
            promotedAt: nowIso(),
            updatedAt: nowIso(),
          },
        ]
      }
    }
    await globalStore.save(global)
  }

  function evaluateWatches(state) {
    const now = callsOf(state.sessionId)
    const settled = []
    for (const patch of state.patches) {
      if (!patch.watch || patch.watch.verdict) continue
      if (patch.status !== 'active') continue
      if (now < patch.watch.untilCall) continue
      const policy = POLICIES[cfg.policy] ?? basePolicy
      const verdict = policy.judge({
        watch: patch.watch,
        countNow: countWatch(state, patch.watch),
        calls: now,
      })
      const recurred = verdict === 'recurred'
      patch.watch = { ...patch.watch, verdict: recurred ? 'recurred' : 'improved' }
      if (recurred) {
        patch.status = 'retired'
        patch.retiredBy = 'auto'
        patch.updatedAt = nowIso()
      }
      settled.push({ id: patch.id, verdict: patch.watch.verdict })
      noteEvent(state, `watch.${patch.watch.verdict}`, { id: patch.id, key: patch.watch.key })
    }
    return settled
  }

  /** Replay historical failures with and without one rule; objective where possible. */
  async function runVerify(patch, sampleLimit) {
    const tool = String(patch.watch?.key ?? '').split(':').slice(1).join(':')
    const rows = (miningCache?.rows ?? []).filter(
      (row) => row.tool === tool && Array.isArray(row.argSamples) && row.argSamples.length > 0,
    )
    if (rows.length === 0) return { error: '历史里没有可回放的调用参数' }
    const checker = checkerFor(patch, tool)
    if (!checker) {
      const sequence = parseSequenceRule(String(patch.payload ?? ''))
      if (sequence) {
        const stats = miningCache?.sequences?.[sequence.target] ?? { total: 0, violations: 0 }
        return {
          name: `序列：${sequence.target} 之前先 read`,
          evidenceOnly: true,
          target: sequence.target,
          total: Number(stats.total) || 0,
          violations: Number(stats.violations) || 0,
          rate: Number(stats.total) > 0 ? Math.round((Number(stats.violations) / Number(stats.total)) * 100) : 0,
        }
      }
      return { error: `这条规则没有客观判据，只能用审查 + 观察窗：${patch.payload}` }
    }
    const row = rows[0]
    const samples = row.argSamples.slice(0, sampleLimit)
    let withRule = 0
    let withoutRule = 0
    for (const sample of samples) {
      const situation = `工具：${tool}\n上一次这一调用失败的参数：${sample}\n失败原因：${row.shape}`
      const plain = await askArgs(situation, null)
      const guided = await askArgs(situation, patch.payload)
      if (plain && checker.check(plain)) withoutRule += 1
      if (guided && checker.check(guided)) withRule += 1
    }
    return { name: checker.name, samples: samples.length, withRule, withoutRule }
  }

  /**
   * One strengthening pass. Failure returns '' and the original message goes
   * through untouched — the filter must never be able to block a request.
   */
  async function strengthenText(text) {
    const request = buildStrengthenRequest(text, cfg)
    for (const route of reviewChain()) {
      for (const budget of [700, 1200]) {
        let attempt = await callReviewer(request, route, budget, cfg.strengthenTimeoutMs ?? 6000)
        if (attempt.failure && /reasoning effort/i.test(attempt.failure.message ?? '') && route.reasoningEffort) {
          attempt = await callReviewer(request, { ...route, reasoningEffort: undefined }, budget, cfg.strengthenTimeoutMs ?? 6000)
        }
        if (attempt.failure) break
        const cleaned = cleanStrengthened(attempt.text, cfg)
        // A half-written task order is worse than none: retry bigger, then give up
        // and let the original through.
        if (cleaned !== '' && isCompleteTaskOrder(cleaned)) return cleaned
      }
    }
    return ''
  }

  /** Ask the model for one tool call's arguments, optionally under a rule. */
  async function askArgs(situation, rule) {
    const system = [
      '你是 DeepSeek Harness 里的编码代理。只输出一个 JSON 对象：{"args": {...}}，表示你会为这次工具调用填写的参数。不要解释，不要代码块。',
      rule ? `必须遵守的规则：${rule}` : '',
    ]
      .filter(Boolean)
      .join('\n')
    for (const route of reviewChain()) {
      for (const budget of [200, 400]) {
        let attempt = await callReviewer({ system, user: situation }, route, budget)
        if (attempt.failure && /reasoning effort/i.test(attempt.failure.message ?? '') && route.reasoningEffort) {
          attempt = await callReviewer({ system, user: situation }, { ...route, reasoningEffort: undefined }, budget)
        }
        if (attempt.failure || !attempt.text.trim()) continue
        const match = attempt.text.match(/\{[\s\S]*\}/)
        if (!match) continue
        try {
          const parsed = JSON.parse(match[0])
          return parsed.args && typeof parsed.args === 'object' ? parsed.args : parsed
        } catch {
          // Not JSON; try a bigger budget on the same route.
        }
      }
    }
    return null
  }

  /** An objective check for a rule, or null when the rule has no measurable shape. */
  function checkerFor(patch, tool) {
    const text = String(patch.payload ?? '')
    if (tool === 'bash' && /description/i.test(text)) {
      return {
        name: 'bash 调用是否带 description',
        check: (args) => Boolean(args && typeof args.description === 'string' && args.description.trim().length > 0),
      }
    }
    return null
  }

  /**
   * Turn one recurring failure into a one-sentence rule. The model writes the
   * rule; the reviewer still has to approve it before it is installed.
   */
  async function proposeRule(route, row) {
    const request = {
      system:
        '你在给自己的工具调用写一条必须遵守的常驻规则。只输出规则正文：一句中文、祈使句、可直接执行，' +
        '不超过 40 字。不要解释，不要编号，不要提到具体文件路径或本次任务。规则只能约束自己，不能申请新权限。',
      user:
        `反复出现的失败：\n工具：${row.tool}\n现象：${row.shape}\n次数：${row.count}，出现在 ${row.sessions} 个不同会话里。\n原文：${row.sample.slice(0, 400)}\n\n` +
        '写一条能直接避免这个具体错误的规则。规则必须针对原样出现的错误（缺参数、路径不存在、同一路径重试等），' +
        '不得猜测样本里没有的原因（如超时、性能、权限）。样本不足以判断原因时，只输出 SKIP。',
    }
    let reason = 'empty'
    for (const route of reviewChain()) {
      for (const budget of [200, 400, 800]) {
        let attempt = await callReviewer(request, route, budget)
        // Some routes reject an effort field outright; the same model without it
        // is still the cheap writer we want.
        if (attempt.failure && /reasoning effort/i.test(attempt.failure.message ?? '') && route.reasoningEffort) {
          attempt = await callReviewer(request, { ...route, reasoningEffort: undefined }, budget)
        }
        if (attempt.failure) {
          reason = attempt.failure.message ?? 'failed'
          break
        }
        const raw = attempt.text.trim()
        if (raw === '') {
          reason = `empty (${attempt.reasonKind ?? 'no finish'})`
          continue
        }
        const first =
          raw
            .replace(/^["'「]|["'」]$/g, '')
            .split('\n')
            .map((line) => line.trim())
            .find((line) => line.length > 0) ?? ''
        if (first.length === 0) {
          reason = 'blank line'
          continue
        }
        return first.slice(0, 120)
      }
    }
    return { failed: reason }
  }

  /**
   * One reviewer request. The adapter reports unsupported effort as an `error`
   * finish rather than a throw, so the finish reason is returned to the caller.
   */
  async function callReviewer(
    request,
    route,
    maxTokens = cfg.review.maxTokens ?? DEFAULT_REVIEW.maxTokens,
    timeoutMs = cfg.review.timeoutMs ?? DEFAULT_REVIEW.timeoutMs,
  ) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const chunks = []
      for await (const chunk of ctx.llm.stream({
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
        system: request.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: request.user }] }],
        maxTokens,
        signal: controller.signal,
      })) {
        chunks.push(chunk)
      }
      const finish = chunks.find((chunk) => chunk?.type === 'finish')
      const failure = finish?.reason?.kind === 'error' ? finish.reason.failure : undefined
      return { text: collectText(chunks), failure, reasonKind: finish?.reason?.kind }
    } catch (error) {
      return { text: '', failure: { message: error?.message ?? String(error) } }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Configured routes, in order, with the legacy single-route shape accepted. */
  function reviewChain() {
    const configured = Array.isArray(cfg.review.chain) ? cfg.review.chain.filter(Boolean) : []
    if (configured.length > 0) return configured
    return [
      {
        provider: cfg.review.provider ?? DEFAULT_REVIEW.chain[0].provider,
        model: cfg.review.model ?? DEFAULT_REVIEW.chain[0].model,
        reasoningEffort: cfg.review.reasoningEffort,
      },
    ]
  }

  /**
   * Ask a cheaper model about one proposal, walking the configured chain.
   * Fails closed: no reviewer means `unclear`, which never activates a patch.
   */
  async function reviewPatch(patch, sessionSignals) {
    const request = buildReviewRequest({ patch, signals: sessionSignals, cfg: cfg.review })
    const failures = []
    for (const route of reviewChain()) {
      let attempt = await callReviewer(request, route)
      // A provider with no effort levels rejects the field outright; the same
      // model without it is still the cheap reviewer we wanted.
      if (attempt.failure?.code === 'UNSUPPORTED_REASONING_EFFORT' && route.reasoningEffort) {
        attempt = await callReviewer(request, { ...route, reasoningEffort: undefined })
      }
      // A thinking model can spend the whole budget before printing the verdict.
      if (!attempt.failure && !attempt.text.trim() && attempt.reasonKind === 'length') {
        const doubled = (cfg.review.maxTokens ?? DEFAULT_REVIEW.maxTokens) * 2
        attempt = await callReviewer(request, route, doubled)
      }
      if (!attempt.failure && attempt.text.trim()) {
        return {
          ...parseVerdict(attempt.text),
          provider: route.provider,
          model: route.model,
          effort: route.reasoningEffort ?? null,
          at: nowIso(),
        }
      }
      // An empty successful reply usually means the budget went to reasoning
      // tokens; treat it as a failed route and let the chain continue.
      failures.push(
        `${route.provider}/${route.model}: ${attempt.failure?.message ?? 'empty reply'}`,
      )
    }
    return {
      verdict: 'unclear',
      reason: `审查失败：${failures.join(' | ') || '没有可用路由'}`,
      provider: null,
      model: null,
      at: nowIso(),
    }
  }

  /** Idempotent: one section per agent, text resolved at each assembly. */
  function ensureSection(agent, state) {
    if (!agent?.id) return
    if (sections.has(agent.id)) return
    const scoped = agent.ctx
    if (!scoped?.systemPrompt?.section) {
      noteFailure(agent.id, 'no scoped prompt context')
      return
    }
    try {
      sections.set(
        agent.id,
        scoped.systemPrompt.section({
          name: SECTION_NAME,
          order: SECTION_ORDER,
          text: () => (engineOn() ? renderRules(state, sessionWorkspaces.get(agent.id)?.state ?? null, globalState, cfg) : ''),
          // A rule may quote code containing `{{…}}`; interpolating it would make
          // prompt assembly fail on an unknown variable, so keep it literal.
          interpolate: false,
        }),
      )
    } catch (error) {
      noteFailure(agent.id, error?.message ?? 'section registration failed')
    }
  }

  const replace = (state, next) => {
    state.patches = state.patches.map((patch) => (patch.id === next.id ? next : patch))
  }

  const describe = (patch) =>
    `${patch.id} [${patch.status}]${patch.scope === 'workspace' ? '[项目]' : ''} ${patch.kind}${
      patch.target?.tool ? ` ${patch.target.tool}${patch.target.match ? ` ~ ${patch.target.match}` : ''}` : ''
    } · hits ${patch.evidence?.hits ?? 0}${patch.review?.verdict ? ` · 审查 ${patch.review.verdict}` : ''} · ${patch.payload}`

  async function addPatch(agent, state, args) {
    const result = validateAdd(state, { ...args, sessionId: state.sessionId }, cfg, nowIso())
    if (!result.ok) return result.error

    state.seq += 1
    const review = await reviewPatch(result.patch, signals.list(state.sessionId))
    result.patch.review = review
    // Auto mode still needs the reviewer to agree; a missing reviewer never
    // promotes anything on its own.
    if (cfg.mode === 'auto' && review.verdict !== 'approve') result.patch.status = 'proposed'
    state.patches.push(result.patch)
    noteEvent(state, 'patch.add', { id: result.patch.id, kind: result.patch.kind })
    if (result.patch.status === 'active') {
      ensureSection(agent, state)
      startWatch(state, result.patch)
    }
    await persist(state)

    const stored = state.patches.find((patch) => patch.id === result.patch.id) ?? result.patch
    if (stored.status === 'active') return `已生效：${describe(stored)}`
    const reviewed =
      stored.review?.verdict === 'reject'
        ? `；审查未通过：${stored.review.reason || '（无理由）'}`
        : stored.review?.verdict === 'unclear'
          ? `；审查未完成：${stored.review.reason || '（无结果）'}`
          : ''
    const hint = cfg.mode === 'auto' ? '' : '；当前 mode=observe，用 action:"enable" 启用'
    return `已记录为待启用：${describe(stored)}${reviewed}${hint}`
  }

  /** Shadow rules never render; this is the only place their numbers surface. */
  function shadowLines(state, sessionId) {
    return state.patches
      .filter((patch) => patch.status === 'shadow')
      .map((patch) => {
        const tool = String(patch.watch?.key ?? '').split(':').slice(1).join(':')
        const since = Number(patch.watch?.startSignal) || 0
        const current = tool ? Math.max(0, signals.count(sessionId, 'tool_error', tool) - since) : 0
        const calls = Math.max(0, callsOf(sessionId) - (Number(patch.watch?.startCall) || 0))
        return formatShadow(patch, { baseline: Number(patch.watch?.startCount) || 0, current, calls })
      })
  }

  async function runTool(args, exec) {
    if (!engineOn()) return 'Evolution Engine 已关闭（EE 开关处于 off）。打开后再用 self_patch。'
    const sessionId = exec?.agent?.id
    if (!sessionId) return 'self_patch 需要会话上下文，这里没有 agent'
    const state = await loadState(sessionId)
    const agent = exec.agent
    const action = String(args.action ?? '')

    if (action === 'list') {
      const text = formatList(state, cfg, signals.list(sessionId))
      const workspace = sessionWorkspaces.get(sessionId)?.state
      const shared = (workspace?.patches ?? []).map(
        (patch) => `项目规则 ${patch.id} [${patch.status}] ${patch.kind} · ${patch.payload}`,
      )
      const loadedGlobal = await loadGlobal()
      const globalRows = (loadedGlobal?.patches ?? []).map(
        (patch) => `全局规则 ${patch.id} [${patch.status}] ${patch.kind} · ${patch.payload}`,
      )
      const lines = [
        text,
        ...(globalRows.length ? ['全局规则：', ...globalRows] : []),
        ...(shared.length ? ['工作区规则：', ...shared] : []),
        ...(shadowLines(state, sessionId).length
          ? ['影子规则（不进入提示词，仅统计）：', ...shadowLines(state, sessionId)]
          : []),
      ]
      // A mount that failed at plugin load would otherwise be invisible.
      const chain = verifyChain(state.ledger ?? [])
      lines.push(`账本 ${state.ledger?.length ?? 0} 条 · 校验 ${chain.ok ? 'ok' : `断在 ${chain.brokenAt}`}`)
      // Which row the EE switch writes to, so the switch's own effect is visible
      // from the agent side instead of guessed from behaviour.
      let rowId
      try {
        const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
        const rows = (editor?.configuration?.() ?? []).filter(({ entry }) => entry?.options?.name === '@local/dsh-self')
        rowId = rows.length === 1 ? rows[0].entry.options.id : undefined
      } catch {
        rowId = undefined
      }
      lines.push(`EE 开关：${engineOn() ? 'on' : 'off'} · 配置行 ${rowId ?? '未找到'}`)
      if (daemon) {
        const status = daemon.status()
        lines.push(`常驻进程：${status.running ? 'running' : 'stopped'} pid=${status.pid ?? '—'} 重启=${status.restarts}`)
      }
      if (diagnostics.length) lines.push(`挂载告警 ${diagnostics.length} 条：${diagnostics[0].failure}`)
      return lines.join('\n')
    }

    if (action === 'learn') {
      const rows = (miningCache?.rows ?? []).filter((row) => row.sessions >= 2 && row.count >= 8)
      if (rows.length === 0) return '还没有挖掘历史，先跑 tools/mine.mjs'
      // Environmental failures (aborted calls, timeouts, provider queues) cannot
      // be fixed by a rule about our own behaviour, so they are not candidates.
      const infra = /(aborted|timed out|fetch failed|execution-override|research budget|queue is full|API error|unavailable|cross-origin redirect|exceeds maxDepth|not a git repository)/i
      const covered = (row) => state.patches.some((patch) => {
        if (patch.status !== 'active') return false
        const text = `${patch.payload ?? ''} ${patch.watch?.key ?? ''}`.toLowerCase()
        return hintsFor(row.tool).some((hint) => text.includes(hint.toLowerCase())) || text.includes(String(row.tool).toLowerCase())
      })
      const seenTools = new Set()
      const picks = rows
        .filter((row) => !infra.test(row.shape) && !covered(row))
        .sort((a, b) => b.count - a.count)
        .filter((row) => {
          if (seenTools.has(row.tool)) return false
          seenTools.add(row.tool)
          return true
        })
        .slice(0, args.limit ?? 3)
      if (picks.length === 0) return '历史里的失败都已经有对应规则，或都是基础设施问题'
      const route = reviewChain()[0]
      const results = []
      const addedThisRun = []
      for (const row of picks) {
        const rule = await proposeRule(route, row)
        if (rule === 'SKIP') {
          results.push(`${row.tool}: 样本不足以写规则，跳过`)
          continue
        }
        if (typeof rule !== 'string') {
          results.push(`${row.tool}: 生成失败（${rule.failed}）`)
          continue
        }
        // A full slot row would otherwise stop the loop entirely: make room by
        // retiring the least valuable rule first.
        const promptCount = state.patches.filter((entry) => entry.status === 'active' && entry.kind === 'prompt_add').length
        if (promptCount >= (cfg.maxPromptPatches ?? 3)) {
          const victim = pickEvictVictim(state.patches, { tool: row.tool, hints: hintsFor(row.tool), exclude: addedThisRun })
          if (!victim) {
            results.push(`${row.tool} ×${row.count} → 规则位已满，且没有可撤的规则`)
            continue
          }
          const revoked = revokePatch(state, victim.id, nowIso())
          if (revoked.ok) replace(state, revoked.patch)
          noteEvent(state, 'evict', { id: victim.id, for: row.tool })
          results.push(`腾位：撤下 ${victim.id}（${DescriptionOf(victim)}）`)
        }

        // The reviewer reads the signal table, so the mined row must appear there
        // under the plain tool key with its real count and sample.
        signals.load(sessionId, [
          {
            kind: 'tool_error',
            key: row.tool,
            count: row.count,
            firstAt: Date.now(),
            lastAt: Date.now(),
            detail: `${row.shape}｜样本：${row.sample.slice(0, 160)}`,
          },
        ])
        const outcome = await runTool(
          {
            action: 'add',
            kind: 'prompt_add',
            text: rule,
            why: `历史：${row.tool} 同类失败 ${row.count} 次，横跨 ${row.sessions} 个会话；样本 ${row.shape}`,
          },
          exec,
        )
        const installedMatch = /(p_\d+)/.exec(outcome)
        if (installedMatch) addedThisRun.push(installedMatch[1])
        let line = `${row.tool} ×${row.count} → ${outcome}`
        if (/已生效/.test(outcome)) {
          const installed = state.patches.find((entry) => String(entry.payload).includes(rule))
          if (installed) {
            // The policy watches the dominant failure, which is usually some
            // other tool. Point this rule's window at the failure it was written
            // for, or its evidence weight would just mirror the loudest signal.
            installed.watch = {
              key: `tool_error:${row.tool}`,
              startCall: callsOf(sessionId),
              untilCall: callsOf(sessionId) + (cfg.watchCalls ?? 8),
              startCount: Number(row.count) || 0,
              verdict: null,
            }
          }
          if (installed) {
            const proof = await runVerify(installed, 4)
            if (!proof.error && proof.evidenceOnly) {
              line += `｜序列证据：${proof.violations}/${proof.total} 次 ${proof.target} 之前没有 read（${proof.rate}%）`
            } else if (!proof.error) {
              line += `｜回放：有规则 ${proof.withRule}/${proof.samples}，无规则 ${proof.withoutRule}/${proof.samples}`
              if (proof.withRule <= proof.withoutRule) {
                const revoked = revokePatch(state, installed.id, nowIso())
                if (revoked.ok) replace(state, revoked.patch)
                line += ` → 没有超过基线，已自动撤下`
              }
            }
          }
        }
        results.push(line)
      }
      return results.join('\n')
    }

    if (action === 'cycle') {
      // One entry point for the loop: learn installs into this session, verify
      // runs on every install, and promotion stays a decision the user makes.
      const rounds = Math.max(1, Math.min(5, Number(args.rounds) || 2))
      const infra = /(aborted|timed out|fetch failed|execution-override|research budget|queue is full|API error|unavailable|cross-origin redirect|exceeds maxDepth|not a git repository)/i
      const wanted = (miningCache?.rows ?? []).filter((row) => row.sessions >= 2 && row.count >= 8 && !infra.test(row.shape))
      const covered = (row) =>
        state.patches.some((patch) => {
          if (patch.status !== 'active') return false
          const text = `${patch.payload ?? ''} ${patch.watch?.key ?? ''}`.toLowerCase()
          return hintsFor(row.tool).some((hint) => text.includes(hint.toLowerCase())) || text.includes(String(row.tool).toLowerCase())
        })
      const candidates = wanted.filter((row) => !covered(row))

      if (args.dryRun === true) {
        const top = candidates.slice(0, 3).map((row) => `${row.tool} ×${row.count}（${row.sessions} 个会话）· ${row.shape.slice(0, 60)}`)
        return [
          `闭环预演：${candidates.length} 个候选，未安装任何规则`,
          ...(top.length ? top.map((line) => `· ${line}`) : ['· 没有候选：失败都已有规则，或都是基础设施问题']),
        ].join('\n')
      }

      await evaluateWatches(state)
      const lines = []
      for (let round = 1; round <= rounds; round += 1) {
        const outcome = await runTool({ action: 'learn', limit: args.limit ?? 2 }, exec)
        lines.push(`第 ${round} 轮\n${outcome}`)
        if (!/已生效|腾位/.test(outcome)) break
      }
      const promotable = state.patches.filter((patch) => patch.status === 'active' && patch.watch?.verdict === 'improved')
      lines.push(
        promotable.length
          ? `可提升到 workspace：${promotable.map((patch) => patch.id).join('、')}（要你确认）`
          : '暂无可提升规则：观察窗还没有判定为「有改善」（需要先 promote 才会跨会话）',
      )
      return lines.join('\n\n')
    }

    if (action === 'audit') {
      const rows = miningCache?.rows ?? []
      if (rows.length === 0) return '还没有挖掘历史，先跑 tools/mine.mjs'

      const byTool = new Map()
      for (const row of rows) {
        if (!byTool.has(row.tool)) byTool.set(row.tool, [])
        byTool.get(row.tool).push(row)
      }

      const active = state.patches.filter((patch) => patch.status === 'active')
      const findings = []
      for (const patch of active) {
        const tool = String(patch.watch?.key ?? '').split(':').slice(1).join(':')
        const installedAt = Date.parse(patch.createdAt ?? '') || Date.parse(patch.updatedAt ?? '') || 0
        const toolRows = byTool.get(tool) ?? []
        // A failure seen after the rule was installed means the rule is not
        // covering the case it was written for.
        const after = toolRows
          .filter((row) => Number(row.lastSeen) > installedAt)
          .sort((a, b) => b.count - a.count)
        if (tool && after.length > 0) findings.push({ patch, kind: 'still-failing', row: after[0] })
        else if (tool && toolRows.length === 0) findings.push({ patch, kind: 'dead', row: null })
      }

      if (findings.length === 0) {
        return `审了 ${active.length} 条生效规则：历史里没有它们装完之后仍在犯的同类失败`
      }

      const route = reviewChain()[0]
      const report = []
      for (const finding of findings.slice(0, args.limit ?? 2)) {
        const { patch, kind, row } = finding
        if (kind === 'dead') {
          const revoked = revokePatch(state, patch.id, nowIso())
          if (revoked.ok) {
            replace(state, revoked.patch)
            noteEvent(state, 'audit.retire', { id: patch.id, reason: 'dead' })
            report.push(`${patch.id} → 已撤下（历史里已经没有它针对的失败）`)
          }
          continue
        }
        const rule = await proposeRule(route, row)
        if (typeof rule !== 'string' || rule === 'SKIP') {
          report.push(`${patch.id} → 仍在犯 ${row.tool} 失败 ×${row.count}，但写不出更好的规则`)
          continue
        }
        signals.load(sessionId, [
          {
            kind: 'tool_error',
            key: row.tool,
            count: row.count,
            firstAt: Date.now(),
            lastAt: Date.now(),
            detail: `${row.shape}｜样本：${row.sample.slice(0, 160)}`,
          },
        ])
        const outcome = await runTool(
          {
            action: 'add',
            kind: patch.kind,
            text: rule,
            tool: patch.target?.tool,
            match: patch.target?.match,
            why: `${patch.id} 装完仍出现 ${row.tool} 同类失败 ${row.count} 次：${row.shape}`,
          },
          exec,
        )
        if (/已生效/.test(outcome)) {
          const revoked = revokePatch(state, patch.id, nowIso())
          if (revoked.ok) replace(state, revoked.patch)
          noteEvent(state, 'audit.rewrite', { from: patch.id, to: rule })
          report.push(`${patch.id} → 改写为新规则「${rule}」并在观察窗里验证`)
        } else {
          report.push(`${patch.id} → 改写被拒：${outcome.slice(0, 80)}`)
        }
      }
      await persist(state)
      return report.join('\n')
    }

    if (action === 'verify') {
      const patch = state.patches.find((entry) => entry.id === String(args.id ?? ''))
      if (!patch) return `找不到补丁 ${args.id ?? ''}`
      const result = await runVerify(patch, args.samples ?? 4)
      if (result.error) return result.error
      if (result.evidenceOnly) {
        return [
          `验证 ${patch.id}：${result.name}`,
          `历史：${result.total} 次「${result.target}」调用中，${result.violations} 次（${result.rate}%）之前没有读同一文件`,
          result.violations > 0 ? '证据成立：这条规则有真实可修的情况' : '证据不成立：历史上没有出现这类顺序问题',
        ].join('\n')
      }
      return [
        `验证 ${patch.id}：${result.name}`,
        `样本 ${result.samples} 条（历史真实失败参数）`,
        `有规则通过 ${result.withRule} 条，无规则通过 ${result.withoutRule} 条`,
      ].join('\n')
    }

    if (action === 'rewrite') {
      const source = String(args.text ?? '').trim()
      if (source === '') return 'rewrite 需要 text：把要强化的那句话放进去'
      if (!shouldStrengthen(source, cfg)) return `这句话不会被强化（不是任务，或太短，或带了跳过前缀）：${source}`
      const strengthened = await strengthenText(source)
      if (strengthened === '') return '强化失败（模型没给出可用结果），实发时会原样放行'
      return `${strengthened}\n\n—— 实发时还会在末尾附上你的原话`
    }

    if (action === 'sequence') {
      const stats = miningCache?.sequences ?? {}
      const edit = stats.edit ?? { total: 0, violations: 0 }
      const write = stats.write ?? { total: 0, violations: 0 }
      const pct = (one) => (Number(one.total) > 0 ? Math.round((Number(one.violations) / Number(one.total)) * 100) : 0)
      return [
        `序列证据（来自 ${miningCache?.totals?.sessions ?? miningCache?.sessions ?? 0} 个会话）`,
        `edit：${edit.total} 次里 ${edit.violations} 次（${pct(edit)}%）前面没读过同一文件`,
        `write：${write.total} 次里 ${write.violations} 次（${pct(write)}%）前面没读过同一文件（新建文件本就无需先读，仅供参考）`,
      ].join('\n')
    }

    if (action === 'detect') {
      const text = String(args.text ?? '')
      const decision = explainDecision(text, { ...cfg, strengthen: cfg.strengthen })
      return [
        `${decision.strengthen ? '会强化' : '会跳过'}（得分 ${decision.score}）`,
        ...decision.reasons.map((reason) => `· ${reason}`),
        `· 原文：${text}`,
      ].join('\n')
    }

    if (action === 'daemon') {
      if (!daemon) return '常驻进程已在配置里关闭（daemon: false）'
      const step = String(args.daemonAction ?? args.step ?? 'status')
      if (step === 'start') {
        daemon.start()
        await persist(state)
        return `常驻进程：${JSON.stringify(daemon.status())}`
      }
      if (step === 'stop') {
        daemon.stop()
        await persist(state)
        return '常驻进程已停止'
      }
      const status = daemon.status()
      return [
        `常驻进程 ${status.running ? '运行中' : '未运行'}`,
        `pid=${status.pid ?? '无'} 重启=${status.restarts} 启动于 ${status.startedAt ?? '—'}`,
        `日志 ${path.join(daemonDir, 'daemon.log')}`,
      ].join('\n')
    }

    if (action === 'signals') {
      const rows = signals.list(sessionId)
      if (rows.length === 0) return '本会话还没有可复用的失败信号'
      return `本会话最近的失败：\n${rows.map((row) => `${row.kind}:${row.key} ×${row.count}`).join('\n')}`
    }

    if (action === 'pause') {
      state.paused = setPaused(state, typeof args.paused === 'boolean' ? args.paused : undefined)
      await persist(state)
      return state.paused ? '已暂停：规则和拦截都停用，记录保留' : '已恢复'
    }

    if (action === 'revoke') {
      const result = revokePatch(state, String(args.id ?? ''), nowIso())
      if (!result.ok) return result.error
      // A ledger proves it happened; the archive means it can come back.
      archivePatch(result.patch, { dir: archiveDir, reason: 'revoked', at: nowIso() })
      replace(state, result.patch)
      await persist(state)
      return result.alreadyRetired ? `已经撤销：${result.patch.id}` : `已撤销：${result.patch.id}`
    }

    if (action === 'shadow') {
      const step = String(args.shadowAction ?? 'list')
      const text = String(args.text ?? '').trim()
      if (step === 'promote' || step === 'drop') {
        const id = String(args.id ?? '')
        const patch = state.patches.find((entry) => entry.id === id)
        if (!patch) return `找不到影子规则 ${id}`
        if (step === 'promote') {
          patch.status = 'active'
          patch.updatedAt = nowIso()
          await persist(state)
          return `已转正：${id}（下一轮开始生效）`
        }
        state.patches = state.patches.filter((entry) => entry.id !== id)
        await persist(state)
        return `已丢弃影子规则：${id}`
      }
      if (text !== '') {
        // A shadow rule is installed but never rendered: it can measure, not act.
        const tool = String(args.tool ?? '').trim()
        if (tool === '') return 'shadow 需要 tool：这条规则针对哪个工具的失败'
        const mined = (miningCache?.rows ?? []).find((row) => row.tool === tool)
        const baseline = Math.max(signals.count(sessionId, 'tool_error', tool), Number(mined?.count) || 0)
        const id = `s_${String(Date.now()).slice(-6)}`
        state.patches.push({
          id,
          kind: 'prompt_add',
          payload: text,
          why: `影子观察：${tool} 历史失败 ${baseline} 次`,
          status: 'shadow',
          createdAt: nowIso(),
          updatedAt: nowIso(),
          watch: {
            key: `tool_error:${tool}`,
            startCount: baseline,
            startSignal: signals.count(sessionId, 'tool_error', tool),
            startCall: callsOf(sessionId),
            verdict: null,
          },
        })
        await persist(state)
        return `影子规则已装：${id}（不进入提示词，基线 ${baseline} 次）｜观察够了下 shadowAction:"promote" 转正，或 "drop" 丢掉`
      }
      const shadows = shadowLines(state, sessionId)
      return shadows.length === 0 ? '没有影子规则' : shadows.join('\n')
    }

    if (action === 'preview') {
      // Show exactly what the model will read, so a style change can be checked
      // without guessing.
      const workspace = await workspaceOf(sessionId)
      const rendered = renderRules(state, workspace, globalState, cfg).trim()
      return rendered === '' ? '提示词里没有规则' : rendered
    }

    if (action === 'archive') {
      const files = listArchive(archiveDir)
      if (files.length === 0) return '归档为空：还没有规则被撤销或降级'
      return [`归档 ${files.length} 份（${archiveDir}）`, ...files.map((name) => `· ${name}`)].join('\n')
    }

    if (action === 'enable') {
      const result = enablePatch(state, String(args.id ?? ''), cfg, nowIso())
      if (!result.ok) return result.error
      if (result.alreadyActive) return `已经在生效：${describe(result.patch)}`
      if (result.patch.review?.verdict === 'reject') {
        return `审查未通过：${result.patch.review.reason || '（无理由）'}；改正文后重新 add`
      }
      replace(state, result.patch)
      ensureSection(agent, state)
      startWatch(state, result.patch)
      await persist(state)
      return `已生效：${describe(result.patch)}`
    }

    if (action === 'demote') {
      const targetId = String(args.id ?? '')
      if (targetId.startsWith('g_')) {
        const global = await loadGlobal()
        if (!(global.patches ?? []).some((entry) => entry.id === targetId)) return `全局里没有 ${targetId}`
        global.patches = (global.patches ?? []).map((entry) =>
          entry.id === targetId
            ? { ...entry, status: 'retired', retiredBy: 'manual', demotedAt: nowIso(), updatedAt: nowIso() }
            : entry,
        )
        await globalStore.save(global)
        noteEvent(state, 'demote.global', { id: targetId })
        await persist(state)
        return `已从全局撤下：${targetId}`
      }
      const workspace = await workspaceOf(sessionId)
      if (!workspace) return '拿不到这个会话的工作区目录'
      const result = demotePatch(workspace, String(args.id ?? ''), nowIso())
      if (!result.ok) return result.error
      if (result.alreadyRetired) return `已经降级：${result.patch.id}`
      const key = sessionWorkspaces.get(sessionId)?.key ?? ''
      sessionWorkspaces.set(sessionId, { key, state: result.workspace })
      await workspaceStore.save(result.workspace)
      archivePatch(result.patch, { dir: archiveDir, reason: 'demoted', at: nowIso() })
      noteEvent(state, 'demote', { id: result.patch.id })
      await persist(state)
      return `已从工作区撤下：${result.patch.id}`
    }

    if (action === 'promote' && args.tier === 'global') {
      const workspace = await workspaceOf(sessionId)
      const target = (workspace?.patches ?? []).find((entry) => entry.id === String(args.id ?? ''))
      if (!target) return `项目墙上没有 ${args.id ?? ''}`
      if (target.status !== 'active') return '只有生效中的项目规则才能升到全局'
      if (target.review?.verdict !== 'approve') return '审查没通过的项目规则不能升到全局'
      const global = await loadGlobal()
      const payload = String(target.payload ?? '').trim()
      if ((global.patches ?? []).some((entry) => String(entry.payload ?? '').trim() === payload)) {
        return '全局已经有同一条规则'
      }
      global.patches = [
        ...(global.patches ?? []),
        { ...target, id: `g_manual_${target.id}`, scope: 'global', status: 'active', promotedAt: nowIso(), updatedAt: nowIso() },
      ]
      // Count the adoption too, so a manual promotion and an automatic one feed
      // the same ledger.
      global.promotions = recordOutcome(global.promotions ?? {}, target, 'improved', sessionWorkspaces.get(sessionId)?.key ?? '', nowIso())
      await globalStore.save(global)
      noteEvent(state, 'promote.global', { id: target.id })
      await persist(state)
      return `已升到全局：${target.payload}`
    }

    if (action === 'promote') {
      const patch = state.patches.find((entry) => entry.id === String(args.id ?? ''))
      if (!patch) return `找不到补丁 ${args.id ?? ''}`
      // Window judgement runs from the tool-result feed, which may settle after
      // this call read the state; close any due window before deciding.
      const settled = evaluateWatches(state)
      if (settled.length > 0) await settlePromotions(sessionId, state, settled)
      if (patch.watch?.verdict !== 'improved') return '只有观察窗判 improved 的规则才能提升'
      if (patch.review?.verdict !== 'approve') return '只有审查通过（approve）的规则才能提升'
      if (patch.status !== 'active') return '只有生效中的规则才能提升'
      const workspace = await workspaceOf(sessionId)
      if (!workspace) return '拿不到这个会话的工作区目录，无法提升'
      const existing = workspace.patches ?? []
      const twin = existing.find((entry) => entry.kind === patch.kind && entry.payload === patch.payload)
      if (twin && twin.status === 'active') return '这个工作区已经有同一条规则'
      if (twin) {
        // A demoted rule keeps its record; promoting the same text revives it
        // instead of piling up duplicates.
        workspace.patches = existing.map((entry) => {
          if (entry.id !== twin.id) return entry
          const { retiredBy, demotedAt, ...rest } = entry
          return { ...rest, status: 'active', updatedAt: nowIso() }
        })
        await workspaceStore.save(workspace)
        noteEvent(state, 'promote.revive', { id: patch.id })
        return `已恢复工作区规则：${twin.id}`
      }
      if (patch.kind === 'prompt_add' && existing.filter((p) => p.status === 'active' && p.kind === 'prompt_add').length >= 3) {
        return '工作区提示规则已满 3 条，先降级一条'
      }
      workspace.patches = [
        ...existing,
        {
          ...patch,
          id: `w_${String(sessionId).slice(-6)}_${patch.id}`,
          scope: 'workspace',
          status: 'active',
          watch: undefined,
          evidence: { hits: patch.evidence?.hits ?? 0, lastHitAt: patch.evidence?.lastHitAt ?? null },
          promotedFrom: sessionId,
          promotedAt: nowIso(),
          updatedAt: nowIso(),
        },
      ]
      await workspaceStore.save(workspace)
      noteEvent(state, 'promote.manual', { id: patch.id })
      const key = sessionWorkspaces.get(sessionId)?.key ?? ''
      await settleGlobal(patch, key)
      return `已提升到工作区 ${key}：${patch.payload}`
    }

    return addPatch(agent, state, args)
  }

  ctx.effect(() => ctx.tools.register(createSelfPatchTool(runTool)))

  ctx.effect(() =>
    registerSelfCommand(ctx, {
      loadState,
      render: (state) => formatCommand(state, cfg, signals.list(state.sessionId)),
    }),
  )

  ctx.effect(() =>
    ctx.on('agent/created', async ({ agent }) => {
      if (!agent?.id) return
      const state = await loadState(agent.id)
      await loadGlobal()
      ensureSection(agent, state)
    }),
  )

  ctx.effect(() =>
    ctx.on('agent/disposed', ({ agent }) => {
      const dispose = sections.get(agent?.id)
      if (!dispose) return
      sections.delete(agent.id)
      try {
        void dispose()
      } catch {
        // Disposal must never break the caller.
      }
    }),
  )

  // A plugin reload does not replay `agent/created`, so attach the live agents.
  ctx.effect(() => {
    for (const agent of ctx.agents?.list?.() ?? []) {
      if (!agent?.id) continue
      // The global tier must be loaded before the prompt section renders, or the
      // first render after a reload silently drops it.
      void Promise.all([loadState(agent.id), loadGlobal()])
        .then(([state]) => ensureSection(agent, state))
        .catch((error) => {
          noteFailure(agent.id, `load: ${error?.message ?? String(error)}`)
        })
    }
  })

  // Observe-only: every tool outcome advances the call counter, failures become
  // reusable signals, and due watch windows are judged against those signals.
  ctx.effect(() =>
    ctx.on('tools/result', (exec, result) => {
      if (!engineOn()) return
      const sessionId = exec?.agent?.id
      if (!sessionId) return
      callCounts.set(sessionId, callsOf(sessionId) + 1)
      const failed = result?.isError === true
      if (failed) {
        signals.record({
          sessionId,
          kind: 'tool_error',
          key: String(exec.name ?? ''),
          detail: result?.error?.message ?? '',
        })
      }
      const signature = (() => {
        try {
          return `${exec.name}\u0000${JSON.stringify(exec.arguments ?? null)}`
        } catch {
          return String(exec.name ?? '')
        }
      })()
      const repeated = lastSignature.get(sessionId) === signature
      lastSignature.set(sessionId, signature)
      void loadState(sessionId)
        .then((state) => {
          const cwd = (() => {
            try {
              const session = ctx.sessions?.get?.(sessionId)
              // The header keeps the workspace a session was created in; the
              // effective directory is what a subagent's `cwd` actually changes.
              return ctx.workingDirectory?.get?.(session) ?? state.counters?.cwd ?? ''
            } catch {
              return state.counters?.cwd ?? ''
            }
          })()
          state.counters = {
            calls: (state.counters?.calls ?? 0) + 1,
            errors: (state.counters?.errors ?? 0) + (failed ? 1 : 0),
            repeats: (state.counters?.repeats ?? 0) + (repeated ? 1 : 0),
            cwd,
            // The arm is recorded by the harness itself, so a report cannot be
            // re-attributed to another policy by renaming a run directory.
            policy: String(cfg.policy ?? 'base'),
          }
          if (failed) syncSignals(state)
          const settled = evaluateWatches(state)
          const judged = settled.length > 0
          if (judged) void settlePromotions(sessionId, state, settled)
          // Failures are worth a durable write immediately; ordinary calls are
          // flushed by a debounce so a long session is not one write per call.
          if (failed || judged) {
            if (flushTimers.has(sessionId)) {
              clearTimeout(flushTimers.get(sessionId))
              flushTimers.delete(sessionId)
            }
            void persist(state)
            return
          }
          if (flushTimers.has(sessionId)) clearTimeout(flushTimers.get(sessionId))
          flushTimers.set(
            sessionId,
            setTimeout(() => {
              flushTimers.delete(sessionId)
              void persist(state)
            }, 2000),
          )
        })
        .catch(() => {})
    }),
  )

  // The strengthener: rewrite the user's own message once, before the agent
  // reads it. One pass, no dialogue, and the original words stay verbatim.
  ctx.effect(() =>
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!engineOn() || cfg.strengthen === 'off') return decision
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const messages = decision.messages.slice()
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message?.role !== 'user') continue
        const text = messageText(message)
        if (!shouldStrengthen(text, cfg)) return decision
        const strengthened = await strengthenText(text)
        if (strengthened === '') return decision
        messages[index] = withMessageText(message, composeMessage(text, strengthened))
        return { ...decision, messages }
      }
      return decision
    }),
  )

  ctx.effect(() =>
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (!engineOn()) return next()
      const sessionId = exec?.agent?.id
      if (!sessionId || exec.name === 'self_patch') return next()
      const state = await loadState(sessionId)
      if (state.paused) return next()
      const callText = (() => {
        try {
          return JSON.stringify(exec.arguments ?? null)
        } catch {
          return ''
        }
      })()
      for (const patch of state.patches) {
        if (patch.status !== 'active') continue
        if (patch.kind !== 'tool_deny' && patch.kind !== 'ask_before') continue
        if (patch.target?.tool !== exec.name) continue
        if (patch.target?.match && !callText.includes(patch.target.match)) continue
        replace(state, {
          ...patch,
          evidence: { hits: (patch.evidence?.hits ?? 0) + 1, lastHitAt: nowIso() },
        })
        void persist(state)
        if (patch.kind === 'tool_deny') return { kind: 'deny', reason: patch.payload }
        return { kind: 'ask', reason: patch.payload }
      }
      // Workspace rules were proven in an earlier session; they outrank new
      // session rules only in the sense that they were learned first.
      const workspace = sessionWorkspaces.get(sessionId)?.state
      for (const patch of workspace?.patches ?? []) {
        if (patch.status !== 'active') continue
        if (patch.kind !== 'tool_deny' && patch.kind !== 'ask_before') continue
        if (patch.target?.tool !== exec.name) continue
        if (patch.target?.match && !callText.includes(patch.target.match)) continue
        if (patch.kind === 'tool_deny') return { kind: 'deny', reason: patch.payload }
        return { kind: 'ask', reason: patch.payload }
      }
      return next()
    }),
  )

  // Own the teardown as an effect so unloading the plugin unmounts what it added.
  ctx.effect(() => () => {
    for (const dispose of sections.values()) {
      try {
        void dispose()
      } catch {
        // ignore
      }
    }
    sections.clear()
    states.clear()
    for (const timer of flushTimers.values()) clearTimeout(timer)
    flushTimers.clear()
    lastSignature.clear()
  })
}
