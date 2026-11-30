# dsh-self v0.2 · 模块契约

v0.2 把单文件 `index.js` 拆成几个可测的模块，加一个 `/self` 命令和一个信号记录器（已接线并实测）。
**只有项目经理改 `index.js`。** 其他人只交付各自模块与测试。

## 运行时事实

- 插件装在 desktop profile，运行中的进程是 DeepSeek Harness（Electron）。改动文件不会自动重载。
- 验证语法与跑测试（不要用 PATH 里的 node，不确定存在）：

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --check /tmp/x.mjs
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --test test/*.test.mjs
```

`--check` 只认 `.mjs`，先 `cp src/foo.js /tmp/foo.mjs` 再查。

## 硬约束

1. **零第三方依赖，零 `@deepseek-ai/*` 导入。** 这个包是 link 进 profile 的，宿主的包解析不到（v0.1 已经在那里翻过车）。
2. 只用 `node:` 内置模块。ESM，`"type": "module"`。
3. 代码与注释用英文；模型与用户可见的字符串用中文；标识符与字段名用英文。
4. 不写 `index.js`、`package.json`、`cordis.patch.yml`——那是项目经理的边界。
5. 不安装插件、不重启应用、不改 `~/.dsh` 下的任何东西。
6. 每个模块 `export` 函数，不写顶层副作用，不在 import 时读文件。

## 数据结构

```js
type Patch = {
  id: string                 // "p_001"
  sessionId: string
  rev: number
  kind: 'prompt_add' | 'tool_deny' | 'ask_before'
  target: { section?: string, order?: number } | { tool: string, match?: string }
  payload: string            // 提示正文 / 拒绝理由
  status: 'proposed' | 'active' | 'retired'
  why: string
  evidence: { hits: number, lastHitAt: string | null }
  createdBy: 'agent' | 'human'
  createdAt: string          // ISO
  updatedAt: string
}

type SessionState = {
  version: 1
  sessionId: string
  seq: number
  paused: boolean
  patches: Patch[]
}

type Config = {
  mode: 'observe' | 'auto'
  maxActivePatches: number   // 6
  maxPromptPatches: number   // 3
  maxPromptChars: number     // 400
  persist: boolean           // true
}
```

## src/state.js（纯函数，无 I/O）—— 负责人 A

```js
export const STATE_VERSION = 1
export const KINDS = ['prompt_add', 'tool_deny', 'ask_before']
export const ACTIONS = ['add', 'list', 'enable', 'revoke', 'pause', 'signals']
export const DEFAULTS = { mode: 'observe', maxActivePatches: 6, maxPromptPatches: 3, maxPromptChars: 400, persist: true }

export function emptyState(sessionId): SessionState
export function normalizeState(parsed, sessionId): SessionState   // 容错：字段缺失/类型错就用默认值，不抛
export function activeOf(state): Patch[]
export function activeCount(state, kind?): number
export function validateAdd(state, args, cfg, nowIso): { ok: true, patch } | { ok: false, error: string }
export function enablePatch(state, id, cfg): { ok: true, patch } | { ok: false, error: string }
export function revokePatch(state, id): { ok: true, patch } | { ok: false, error: string }
export function setPaused(state, next): boolean                  // 返回新的 paused
export function describePatch(patch): string                     // 一行，含 id/状态/hits/payload
```

规则（v0.1 已有，不要改语义）：

- `mode==='auto'` 新建即 `active`，否则 `proposed`。
- `prompt_add` 正文超 `maxPromptChars` 直接拒；`prompt_add` 生效数超 `maxPromptPatches` 拒。
- 生效总数超 `maxActivePatches` 拒。
- `tool_deny` / `ask_before` 必须给 `tool`；`tool === 'self_patch'` 拒（不然锁死自己）。
- `enablePatch` 遇到 prompt 类要检查 `maxPromptPatches`；已 active 的直接返回 ok。
- `revokePatch` 对已 retired 的返回 ok + 提示。
- 错误信息中文，一句话，说清怎么改。

## src/store.js（唯一碰文件系统的模块）—— 负责人 A

```js
export function createStore({ root, persist = true, onError = () => {} }): {
  fileOf(sessionId): string
  load(sessionId): Promise<SessionState>
  save(state): Promise<void>      // 串行队列 + 临时文件 + rename，失败交给 onError
  flush(): Promise<void>          // 等当前会话队列排空
  dir(): string
}
```

- `root` 是 `$DSH_HOME`（测试传临时目录）。
- 路径 `root/dsh-self/sessions/<safeId>.json`，`safeId` 只留 `[A-Za-z0-9._-]`，其余变 `_`。
- 文件损坏时返回空 state 并把它标为 `corrupt`，`save` 跳过（不覆盖原文件）。
- 并发写必须串行，`flush()` 可等待。

## src/format.js —— 负责人 A

```js
export function formatList(state, cfg, signals): string   // 给 self_patch(action:"list") 用
export function formatCommand(state, cfg, signals): string // 给 /self 用，可更短
```

`signals` 见下，可能是空数组。没有补丁时给一句人话，不要输出空行。

## src/observe.js —— 负责人 B

记录"这个会话里什么在反复出问题"，让 `why` 有据可查而不是模型自己编。

```js
export function createSignals({ windowMs = 300000, maxKeys = 64, now = () => Date.now() }): {
  record({ sessionId, kind, key, detail }): { count: number }
  list(sessionId): Array<{ kind, key, count, firstAt, lastAt, detail }>
  clear(sessionId): void
}
```

- 纯内存，不落盘（v0.2 明确不做持久化）。
- 去重键 `${kind}:${key}`，窗口内累计，窗口外重新计数。
- `maxKeys` 满了淘汰最久未更新的。
- 不抛异常；非法输入忽略。

接线由项目经理做：`tools/result` 是 emit（只读）事件，签名 `(exec, result)`。失败判定已由 task-2 在 asar 源码里核实：**`result.isError === true`**，失败信息在 **`result.error.message`**、错误码在 `result.error.info?.code`；不存在 `result.failure`。sessionId 取 `exec.agent?.id`（Agent.id 即 SessionId，可选，必须守卫）。

信号的时间是 **epoch ms**（`now()` 默认 `Date.now()`），不是 ISO；`list()` 按 `lastAt` 倒序；`maxKeys` 是全局上限（跨会话 LRU）。

## src/commands.js —— 负责人 C

```js
export function registerSelfCommand(ctx, { loadState, render }): () => void
```

- `render(state)` 由项目经理注入（它内部调 `format.formatCommand`），这样本模块不依赖 A 的文件。
- 宿主真实定义（task-3 已核对 `@deepseek-ai/dsh-commands/src/index.ts`）：`name` 不带斜杠且小写；`description` 必填非空；处理函数字段是 **`handler`**（不是 `execute`）；`handler(invocation)` 收到 `{ commandId, agent, rawInput, attachments, signal }`；返回 `{ kind: 'success', text? } | { kind: 'error', text }`；`register()` 返回 disposer。sessionId 取 `invocation.agent.id`。
- 拿不到 sessionId 时返回 `{ kind: 'error', text: '这个命令要在会话里用' }`。

## 测试 —— 各模块自带

`node:test` + `node:assert/strict`，文件名 `test/<module>.test.mjs`，直接 `import '../src/xxx.js'`。
每个模块至少覆盖：正常路径、边界（超限/重复/非法）、以及一次"失败后状态没变"。
不 mock 文件系统：`store` 用 `mkdtemp`。

## 验收

- 测试全绿（在报告里贴最后 5 行）。
- `--check` 通过。
- 报告里写明：导出是否与契约一致、任何偏离、以及你没验证的部分。
