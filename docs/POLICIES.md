# 观察窗策略（policy）

补丁生效后，插件要回答两个问题：**盯哪个失败**、**窗口关时算好还是坏**。这两件事被抽成 `policies/<name>.js`，可以用 `config.policy` 切换，核心只负责“判成 recurred 就退回”。

## 接口

```js
export const name = 'x'
export function startWatch({ state, patch, signals, cfg, calls }) // -> watch | null
export function judge({ watch, countNow, calls })                 // -> 'improved' | 'recurred'
```

- `startWatch` 返回 `{ key, startCall, untilCall, startCount, verdict: null }`，或 `null` 表示这条补丁不设窗口（留给 review 兜底）。
- `key` 形如 `tool_error:bash`，核心按第一个 `:` 切开去查计数。
- `judge` 只返回结论；**退回动作在核心**，策略改不了补丁状态，所以写坏的策略不会让插件变宽。

## 四份实现

| 策略 | 假设 | 选键 | 判定 | 已知弱点 |
|---|---|---|---|---|
| `base` | 盯全局最高频失败就够 | 最高频信号 | 任何增长即复发 | 高频失败常与这条补丁无关，窗口在给别处判刑 |
| `a` 精准派 | 盯补丁自称要治的那个失败 | `tool_deny`/`ask_before` 精确找 `tool_error:<tool>`；`prompt_add` 从 `why` 里匹配 `kind:key` | 增长即复发 | 失败分散时开不了窗；旁路伤害看不见 |
| `b` 节奏派 | 窗口该跟调用密度走 | 沿用最高频 | 增长 ≥2 才复发；窗口按上一条窗口的间隔在 4–20 之间伸缩 | 空档会把间隔算大→窗口偏大→漏判复发 |
| `c` 证据派 | 看相对变化，不看绝对增长 | 精确找目标工具；进度墙 | 增长 ≥ max(2, ⌈基线×0.5⌉) | 基线小的时候阈值太硬，噪声会误杀 |

## 怎么选

`cordis.patch.yml` 里加 `policy: a|b|c`（默认 `base`），重载 bundle 生效。四个策略都有独立的纯函数测试（`test/policy-*.test.mjs`），合计 108 项。

## 怎么比

任务型 bench 测不到策略——执行 agent 根本不调用 `self_patch`，补丁从未激活。策略只能在**场景型 bench（v3）**里比：真复发、假阳性、过宽规则三种场景，看生效率、误杀率、正确退回率。详见 `bench/RESULTS.md` 与 `bench/v3/README.md`。
