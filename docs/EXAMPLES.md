# dsh-self · 四个用法

前提：插件已装进 desktop profile。下面每条都是 `self_patch` 的参数 JSON，直接交给工具就是一次调用。

`mode` 默认是 `observe`，所以每个例子的 `add` 只把补丁记成 `proposed`，还要第二步 `enable` 才生效。如果你把 `cordis.patch.yml` 里的 `config.mode` 改成 `auto`，`add` 会直接返回 `已生效：…`，第二步可以省掉。

补丁 id（`p_001`、`p_002`…）按会话递增，以 `add` 返回的为准；下面按新会话从 `p_001` 开始写。

## 1. 拒 python

**你说：**「这台机器没有 python，以后在 bash 里别用 python，用 python3。」

**agent 应该调：**

```json
{"action":"add","kind":"tool_deny","tool":"bash","match":"python ","text":"这台机器没有 python 命令，改用 python3","why":"本会话 bash 里 python 调用失败 2 次"}
```

`observe` 返回：

```
已记录为待启用：p_001 [proposed] tool_deny bash ~ python · hits 0 · 这台机器没有 python 命令，改用 python3；当前 mode=observe，用 action:"enable" 启用
```

**agent 接着调：**

```json
{"action":"enable","id":"p_001"}
```

返回：

```
已生效：p_001 [active] tool_deny bash ~ python · hits 0 · 这台机器没有 python 命令，改用 python3
```

之后任何 bash 调用的参数 JSON 里含 `python ` 都会被拒，拒绝理由就是 `text`。`python3 x.py` 不含 `python `（末尾有空格），所以不会误伤；反过来，命令正好以 `python` 结尾时也匹配不上——`match` 是死的子串。

## 2. 加一条回复风格规则

**你说：**「回复先给结论，再给依据，别用「好的，我来」开场。」

**agent 应该调：**

```json
{"action":"add","kind":"prompt_add","text":"回复先给结论，再给依据；不要用「好的，我来」开场","why":"你提过一次回复风格"}
```

`observe` 返回：

```
已记录为待启用：p_002 [proposed] prompt_add · hits 0 · 回复先给结论，再给依据；不要用「好的，我来」开场；当前 mode=observe，用 action:"enable" 启用
```

**agent 接着调：**

```json
{"action":"enable","id":"p_002"}
```

返回 `已生效：p_002 [active] prompt_add · hits 0 · …`，之后每个回合的系统提示里都多一行：

```
- 回复先给结论，再给依据；不要用「好的，我来」开场
```

注意：这条规则不区分任务类型，所有回合都带着；一个会话最多 3 条生效的 `prompt_add`，单条正文 400 字以内；`hits` 会一直是 0，因为 `prompt_add` 不经过拦截器。

## 3. 让危险命令先问你

**你说：**「rm -rf 之前先问我。」

**agent 应该调：**

```json
{"action":"add","kind":"ask_before","tool":"bash","match":"rm -rf","text":"这条命令会删文件，先确认再跑","why":"你要求危险命令先确认"}
```

**agent 接着调（`observe` 下）：**

```json
{"action":"enable","id":"p_003"}
```

之后每次 bash 调用，只要参数 JSON 里出现 `rm -rf`，调用就停下来等审批，理由显示 `这条命令会删文件，先确认再跑`；不含这段文字的命令正常执行。命中一次 `hits` +1。

`match` 是大小写敏感的 JSON 文本子串：`rm -r`、`rm -fr` 都不含 `rm -rf`，挡不住；把 `match` 写短能覆盖更多写法，但会问得更频繁。

## 4. 查看命中数

**你说：**「看看现在这些规则命中过几次。」

**agent 应该调：**

```json
{"action":"list"}
```

返回（示例，命中数是累计过几次拦截后的样子）：

```
mode=observe paused=false 共 3 条
p_001 [active] tool_deny bash ~ python · hits 3 · 这台机器没有 python 命令，改用 python3
p_002 [active] prompt_add · hits 0 · 回复先给结论，再给依据；不要用「好的，我来」开场
p_003 [retired] ask_before bash ~ rm -rf · hits 1 · 这条命令会删文件，先确认再跑
```

读法：

- 第一行是当前 `mode`、是否暂停、总条数（含 `retired`）。
- 每行结构：`id [状态] kind [tool ~ match] · hits N · 正文`。`prompt_add` 没有工具目标，所以没有 `tool ~ match` 段。
- `hits` 只统计拦截（`tool_deny` / `ask_before`）命中过几次；`prompt_add` 永远是 0。它不证明模型遵守了规则。
- `[retired]` 是撤销过的，仍占一行，但不再生效。
- `why` 不在 `list` 里；要看去 `$DSH_HOME/dsh-self/sessions/<sessionId>.json`（`DSH_HOME` 未设置时是 `~/.dsh`）。
- 没有补丁时返回 `本会话还没有补丁（mode=observe）`。

## 收尾：撤销与暂停

撤销一条（记录保留，状态变 `retired`，命中数不清零，同 id 还能再 `enable`）：

```json
{"action":"revoke","id":"p_003"}
```

返回 `已撤销：p_003`。

暂停整个会话（规则和拦截都停，记录不动）：

```json
{"action":"pause"}
```

返回 `已暂停：规则和拦截都停用，记录保留`。恢复：

```json
{"action":"pause","paused":false}
```

返回 `已恢复`，生效中的 `prompt_add` 会重新挂上。
