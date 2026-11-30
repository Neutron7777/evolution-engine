# 常驻进程

EE 是插件：它只活在 Harness 挂载它的时候。要在两次对话之间继续做事，需要一个子进程，而这个子进程**不能活得比父进程久**——否则你关了 app，它还在后台写心跳。

## 行为

- 插件挂载时 fork 一个子进程；插件卸载（关 EE、禁用 bundle）时 `SIGTERM`。
- 子进程只做一件事：按 `daemonIntervalMs`（默认 15 秒）往日志写一行心跳。
- 父进程意外消失时，IPC 断开，子进程自杀，不留孤儿。
- 子进程被杀：看护逻辑按 500ms、1s、2s……最多 30 秒退避重启，连续 `daemonMaxRestarts` 次（默认 5）后放弃并记日志。

## 文件

```
~/.dsh/dsh-self/daemon/daemon.log     # 心跳 + 看护日志
~/.dsh/dsh-self/daemon/status.json    # pid / running / restarts / startedAt
```

## 操作

| 目的 | 做法 |
|---|---|
| 查状态 | `self_patch(action:"daemon")` 或 `self_patch(action:"list")` 末行 |
| 停止 | `self_patch(action:"daemon", daemonAction:"stop")` |
| 重启 | `self_patch(action:"daemon", daemonAction:"start")` |
| 关闭功能 | 配置 `daemon: false` |

## 验收（实测过）

1. 启动后 `ps -p <pid>` 能看到，pid 与 `status.json` 一致。
2. `stop` 后 300ms 内无新心跳，`ps` 查不到。
3. `kill -9 <pid>` 后 ~3 秒内出现新 pid，日志有一行 `restart #1`。
4. 心跳行间隔与配置一致。
5. `daemon: false` 或未安装插件时，Harness 启动流程不受影响。

## 限制

- 子进程只是心跳，不做业务；后续能力要挂在这个心跳上。
- 同机多实例会各起一个子进程，日志会混写（用 status.json 的 pid 区分）。
