# dsh-self · 行为与实现

一个会话里的 agent 用它改自己的运行时：加一条常驻规则、拒绝某类工具调用、或让某个调用先经过用户批准。补丁按会话 id 存盘，恢复会话时重新生效。

运行中的实现按模块拆开：`index.js` 只是接线层（工具定义 + ctx 事件），逻辑在 `src/` 五个模块里。整个包只 import `node:` 内置模块与相对路径，零第三方依赖。

## 行为表

| kind | 什么时候挂上 / 生效 | 插件做什么 | 计数 |
|---|---|---|---|
| `prompt_add` | 每个会话挂**一段** name 为 `dsh-self` 的 system prompt；正文每次装配时动态求值，把当前生效的规则拼成若干行 `- <text>` | 序位 `7000`，`interpolate: false`；`pause` 或没有生效规则时正文为空，这一段不产生任何字 | `evidence.hits` 永远 0（不经过拦截器） |
| `tool_deny` | 每次工具调用前（未 `pause`） | 命中则返回 `{ kind: "deny", reason: <text> }`，调用不执行 | 命中一次 `hits` +1，更新 `lastHitAt` |
| `ask_before` | 每次工具调用前（未 `pause`） | 命中则返回 `{ kind: "ask", reason: <text> }`，交给宿主先问用户 | 命中一次 `hits` +1，更新 `lastHitAt` |

匹配规则（`tools/pre-execute` 里逐条过）：

1. `patch.target.tool` 与 `exec.name` 精确相等；
2. 有 `match` 时，`JSON.stringify(exec.arguments ?? null)` 必须包含这段子串——区分大小写，对 JSON 文本匹配，不是对解析后的值；
3. 按补丁加入顺序遍历，第一条 `active` 且匹配的拦截类补丁决定结果并计数，后面的不再看；
4. `exec.name === "self_patch"` 永远放行；会话 `paused` 时所有补丁都不拦。

## 动作与参数

参数以 `index.js` 里 `parameters` 为准；`required` 只有 `action`，其余由代码校验。

| action | 其他参数 | 做什么 | 成功返回（示例） |
|---|---|---|---|
| `add` | `kind`、`text` 必填；`tool_deny` / `ask_before` 还要 `tool`，`match` 可选；`why` 可选 | 校验、写盘；`mode` 决定 `active` 还是 `proposed` | `已生效：p_001 [active] tool_deny bash ~ python · hits 0 · <text>` |
| `list` | 无 | 列出本会话全部补丁（含 `retired`） | `mode=observe paused=false 共 2 条` + 每行一条 |
| `enable` | `id` | 把 `proposed` / `retired` 的补丁改成 `active`；`prompt_add` 要过条数上限 | `已生效：p_001 [active] …` |
| `revoke` | `id` | 状态改成 `retired`，摘掉对应的 prompt 段 | `已撤销：p_001` |
| `pause` | `paused` 可选布尔 | 会话级总开关；省略则取反 | `已暂停：规则和拦截都停用，记录保留` / `已恢复` |

代码里的校验与原文案：

- `action` 必须是 `add` / `list` / `enable` / `revoke` / `pause`；
- `add` 的 `kind` 必须是三种之一；`text` 去空白后不能为空（三种都要，拦截类的 `text` 就是理由）；
- `prompt_add` 的 `text.length` 不能超过 `maxPromptChars`（400），超出返回 `text 超长：… 先压缩再存`；
- `tool_deny` / `ask_before` 必须有 `tool`；`tool === "self_patch"` 直接拒：`不能拦截 self_patch 自己，否则没法撤`；
- 生效中的 `prompt_add` 到 3 条、生效中的补丁到 6 条都拒绝新增，提示先 `revoke`；
- `enable` 在 `paused` 时被拒：先 `action:"pause", paused:false`；
- 找不到 `id` 返回 `找不到补丁 <id>`；
- 没有会话上下文（`exec.agent.id` 缺失）返回 `self_patch 需要会话上下文，这里没有 agent`。

`list` 每行格式（`describe()`）：`<id> [<status>] <kind>`，拦截类在 `kind` 后面多一段 ` <tool> ~ <match>`，然后是 ` · hits <n> · <payload>`。

`prompt_add` 没有工具目标，行里就没有 `tool ~ match` 这一段。`why` 存盘但不在 `list` 里打印；没有任何补丁时只返回一句 `本会话还没有补丁（mode=observe）`。

## mode 与状态机

- 新建补丁时 `mode === "auto"` → `active`，否则 `proposed`；`mode` 只严格判断是否等于 `"auto"`，写成别的值按 `observe` 走。
- `enable`：`proposed`（以及 `retired`）→ `active`。实现只拦 `status === "active"` 的重复启用，不区分 `proposed` 与 `retired`。
- `revoke`：任意状态 → `retired`。
- `pause` 是会话级开关，存在 `SessionState.paused`，不改变任何补丁的 `status`；暂停时不挂 prompt 段、不做拦截，恢复时重新挂所有生效的 `prompt_add`。
- 没有自动过期、没有淘汰、没有 `edit`；`retired` 记录一直留在文件里。

## 数据文件

```
$DSH_HOME/dsh-self/sessions/<safeId>.json
```

`DSH_HOME` 未设置时是 `~/.dsh`。`safeId` 是 session id 里除 `[A-Za-z0-9._-]` 以外的字符替换成 `_`。本机实例：`~/.dsh/dsh-self/sessions/session-<uuid>.json`。

会话状态（`SessionState`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `version` | number | 恒 `1`；不匹配的旧文件按空状态处理 |
| `sessionId` | string | agent id（DSH 里 `Agent.id` 即 SessionId） |
| `seq` | number | 补丁 id 计数器，只增不减，撤销的 id 不复用 |
| `paused` | boolean | 会话级暂停 |
| `patches` | array | 按加入顺序排的补丁，拦截时也是这个顺序 |

补丁（`Patch`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `p_001`、`p_002`…（`p_` + 至少 3 位序号） |
| `sessionId` | string | 与文件同一 id |
| `rev` | number | 目前恒 `1`，没有递增逻辑 |
| `kind` | string | `prompt_add` / `tool_deny` / `ask_before` |
| `target` | object | `prompt_add` 是 `{ section: "self", order: 0 }`；拦截类是 `{ tool, match? }`（`match` 没给就没有这个键） |
| `payload` | string | `text` 去掉首尾空白后的原文 |
| `status` | string | `proposed` / `active` / `retired` |
| `why` | string | 可为空串；模型自述，插件不校验 |
| `evidence` | object | `{ hits: number, lastHitAt: ISO 字符串或 null }` |
| `createdBy` | string | 目前恒 `"agent"`（没有人工直接创建的入口） |
| `createdAt` / `updatedAt` | string | ISO 时间；命中只更新 `evidence`，不动 `updatedAt` |

配置（`cordis.patch.yml` 的 `config`，缺省值写在 `index.js` 的 `DEFAULTS`）：

| 键 | 缺省 | 作用 |
|---|---|---|
| `mode` | `observe` | 新补丁是否立即生效 |
| `maxActivePatches` | `6` | 生效补丁总数上限 |
| `maxPromptPatches` | `3` | 生效 `prompt_add` 条数上限 |
| `maxPromptChars` | `400` | `prompt_add` 的 `text` 长度上限 |
| `persist` | `true` | `false` 时完全不写盘，只在内存里 |

读写语义：

- 写盘是原子的：同目录写 `<file>.tmp` 再 `rename`；同一会话的写操作排队串行；写失败被吞掉，不会报给用户。
- 内存副本是权威：同一会话第一次用到时读盘并缓存，之后只有 `save` 才重写文件。
- 文件不存在等于首次运行，用空状态。
- 文件读/解析失败（`ENOENT` 除外）时用空状态，并把该会话标成 `corrupt`，此后 `save` 跳过，不覆盖坏文件。
- `version` 不是 `1` 或 `patches` 不是数组时按空状态处理，且不标 `corrupt`——下一次保存会覆盖。
- 没有文件锁、没有版本合并：两个进程同时改同一个会话文件，后写的覆盖先写的。

## 撤销语义

- `revoke` = 把 `status` 改成 `retired` 并摘掉 prompt 段；记录、id、命中数都留着，`list` 里显示 `[retired]`。
- 对已 `retired` 的补丁再 `revoke` 返回 `已撤销：<id>`，不做改动。
- 撤销的 id 不复用（`seq` 只增）；撤销后同一个 id 还能再 `enable` 回来。
- `revoke` 不重置 `evidence.hits`；命中数只有删文件才会清。
- `pause` 不是撤销：补丁还是 `active`，恢复后原样生效。
- 删文件不等于立刻忘掉：本进程里已加载的状态仍在内存里生效，下一次 `save` 会把文件重新写出来；要真正清空得删文件并重启会话。

## 实现备注（v0.1 踩过的坑）

- **`@deepseek-ai/dsh-tools` 解析不到。** 直接 `import { defineTool } from '@deepseek-ai/dsh-tools'` 会失败：workspace 里被 link 的插件不在 dsh 安装的解析路径上，报 `ERR_MODULE_NOT_FOUND`。现在手写一份等价于 `defineTool` 产物的 ToolDefinition（`name` / `description` / `parameters` JSON Schema / `output` / `execute`），参数在代码里再校验一遍，零外部依赖。
- **`inject` 必须声明。** 文件顶部要 `export const inject = ['tools']`，否则 Cordis 报 `cannot get property "tools" without inject`，整个插件不激活。
- **`interpolate: false` 必须给。** prompt 段挂在 `agent.ctx.systemPrompt.section()` 上；不关插值的话，规则正文里出现 `{{…}}` 会被当模板变量解析，让整次提示装配失败。代码注释里写明这条规则可能是引用的代码片段，所以按字面量处理。

其它实现事实：

- 提示段序位是 `SECTION_ORDER + patch.order`，`SECTION_ORDER` 为 `7000`，而 `order` 固定为 0。代码注释：在 first-party 指引（约 6000 结束）之后、deployment persona 后缀之前。
- 生效 `prompt_add` 需要拿得到 agent 作用域里的 `systemPrompt.section`；拿不到时 `add` 会停在 `proposed` 并附一行原因，`enable` 返回 `没法启用：…`。
- 事件只挂三个：`agent/created`（恢复生效的 prompt 段，`paused` 时跳过）、`agent/disposed`（摘掉该会话的段）、`tools/pre-execute`（唯一的拦截点）。
- 卸载由一个 `ctx.effect` 负责：摘掉本代注册的 prompt 段并清空内存状态。

## 审查（独立模型）

每条 `add` 提案会先交给另一个模型审一遍，再决定能不能生效。审查员看不到会话记录，只拿到：提案的三类字段、`why`、以及本会话计数到的失败信号。它回答一个问题——这条规则够不够窄、证据支不支持它。

- **降级链**：按 `config.review.chain` 顺序试，第一条能出话的路由说了算；结果里记 `provider` / `model` / `effort`。
- **失败关闭**：链上全部失败时结论是 `unclear`，`auto` 模式不会因为 `unclear` 就生效；只有 `approve` 能自动落地。
- **驳回拦截**：结论 `reject` 的补丁，`enable` 会直接拒绝，并附上审查理由；想改就重新 `add`。
- **预算**：默认 `maxTokens: 800`、`timeoutMs: 20000`。思考型模型可能先花光预算再输出，此时会按 `length` 翻倍重试一次。

出厂链：`siliconflow/deepseek-ai/DeepSeek-V4.1-Flash`（low）→ `deepseek-account/deepseek-flash`。硅基流动当前余额不足，实际落在第二条；补上余额后第一条自动恢复。zhipu 实测不可用（能返回但常空回复），已从链里移除，别再挂回去。

## 已知限制

- **`prompt_add` 的命中数永远是 0。** 只有 `tool_deny` / `ask_before` 经过拦截器并计数，所以 `hits` 反映的是「拦过几次」，不是「规则被遵守了几次」。想知道模型有没有照做，当前没有机制。
- `why` 是模型自己写的，插件不校验、`list` 也不显示；要看去读 JSON 文件。
- 不能只暂停一条规则：`pause` 是整会话开关。
- 不能编辑：只能撤销再新增。
- `match` 是对参数 JSON 文本的子串匹配：可能命中键名或别的参数里的文字；不支持正则、不支持多条件、区分大小写。
- 上限只数 `active`：`observe` 模式下可以不断积累 `proposed`，不会触顶；`prompt_add` 单条 400 字仍然每条都查。
- 补丁键是 `exec.agent.id`（DSH 里 `Agent.id` 即 SessionId）：一个会话一个文件，跨会话不共享、不继承。
- 没有过期和自动清理；`retired` 记录永久留在文件里，文件会慢慢变大。
- 多进程同时写同一会话文件没有加锁，后写覆盖先写。
- `text` 长度按 JS `String.length` 算（一个 emoji 记 2）。
- 设计上不放开权限：没有 allow 类补丁，不能加工具，不能换模型，不能改配置。
- **失败信号是内存态。** 插件重载或应用重启后计数清零，审查员会看到"(none recorded)"，因而驳回依赖历史证据的提案。要跨重载攒证据，得把计数落盘（未做）。
- **审查只判证据，不判效果。** 它能不能通过，取决于规则是否窄、计数是否支持；它不评估这条规则生效后到底有没有减少失败。
- 不能在会话外调用：没有 `exec.agent` 就报缺少会话上下文。
- **插件热重载会留下上一代注册的提示段。** 段是注册在 agent 上下文上的，卸载插件不会自动摘掉别人的注册；重载后旧段仍会渲染，`revoke` 也撤不到它，只有重启应用才清干净。正常使用（不重载）没有这个现象。

## v0.2 结构（已接线并实测）

`docs/CONTRACT.md` 是拆分契约。`index.js` 现在只做接线，逻辑在五个模块里：

- `src/state.js` —— 纯函数状态机，不碰 I/O；
- `src/store.js` —— 唯一碰文件系统的模块，串行写队列 + 临时文件 + rename；
- `src/format.js` —— `list` 与 `/self` 的文本；
- `src/observe.js` —— 会话内失败信号，纯内存、不落盘；
- `src/commands.js` —— `/self` 命令（宿主里处理函数字段叫 `handler`，不是 `execute`）。

`self_patch` 的 action 现在有 6 个：`add` / `list` / `enable` / `revoke` / `pause` / `signals`。
`tools/result` 只读事件把失败调用记成 `tool_error:<工具名>`，`signals` 动作把它列出来，`why` 因此有据可查。

测试：`test/*.test.mjs` 共 51 项，`node --test` 全绿。实测过的链路：拒绝调用（含 `hits` 递增）、提示段挂载、会话文件落盘、失败信号记录、`/self` 注册。

## 作用域（v1.1）

会话规则可以被提升为工作区规则：`self_patch(action:"promote", id:"p_0NN")`，条件是审查 approve、观察窗 improved、当前 active；`self_patch(action:"demote", id:"w_…")` 撤下并立刻从提示段消失。工作区规则存在 `~/.dsh/dsh-self/workspaces/`，在提示段里带 `[项目]` 前缀，优先级高于会话规则。同一句话在 2 个会话里 improved 且从未 recurred 时自动提升（`autoPromote`，默认开）。详见 [WORKSPACE.md](WORKSPACE.md)。

## 账本（v1.2）

每个会话有一条哈希链，记录补丁增删、窗口判定与提升/降级；链尾指纹另存到 `~/.dsh/dsh-self/anchors/`，用来发现「被剪尾」与「整条重写」。`list` 会显示「账本 N 条 · 校验 ok」，异常时给出告警。详见 [WORKSPACE.md](WORKSPACE.md)。

## 三层作用域（v1.4）

规则分三层：会话 → 工作区 → 全局。会话规则要有审查通过和观察窗 `improved`；工作区规则要有真实证据；全局规则要在两个不同工作区都被采纳且从未复发。提示段按 `[全局]`、`[项目]`、会话的顺序注入并去重。详见 [WORKSPACE.md](WORKSPACE.md)。
