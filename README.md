# Evolution Engine (EE)

**A DeepSeek Harness plugin that lets an agent edit its own runtime — and makes those edits earn their place.**

Most "self-improving agent" setups let the model write whatever rule it likes and move on. EE treats every self-edit as a claim that has to survive evidence: a rule ships only after it beats its own A/B replay, it is watched while it runs, and it is retired when it stops helping.

> Experimental. Read [SECURITY.md](SECURITY.md) before installing — it explains what this plugin reads and what it can execute.

## What it does

An agent gets one tool, `self_patch`, and through it can:

| Action | Effect |
|---|---|
| `add` | install a standing rule (prompt rule, tool denial, or an approval gate) |
| `list` / `enable` / `revoke` / `pause` | inspect and control those rules |
| `learn` | mine the local session history for a recurring failure and propose a rule for it |
| `verify` | replay a rule against real past turns, A/B, and auto-revoke it if it does not win |
| `signals` | show what has been failing, with counts and samples |
| `promote` / `demote` | move a proven rule from this session to the workspace or the whole machine |
| `audit` | verify the append-only ledger that records every change |
| `rewrite` | preview how the prompt strengthener would rewrite a sentence |

### Prompt strengthening

Before the agent reads your message, one pass turns it into a task order: goal, steps, deliverable, explicit non-goals, acceptance, effort, assumptions — with your original words appended verbatim underneath. The gate is scored and explainable (`self_patch(action:"detect", text:"…")` tells you why a sentence was or was not strengthened).

### Resident process

A supervised child process runs while EE is on: it heartbeats, and it drains a job queue (`~/.dsh/dsh-self/jobs/`). Jobs are plain JSON; the worker runs them with a timeout, records the outcome, and refuses a small set of destructive commands. It is a guard rail, not a sandbox.

## Install

```sh
dsh plugin --profile desktop add /path/to/evolution-engine
```

Or link a working copy:

```json
"@local/dsh-self": "link:/path/to/evolution-engine"
```

Plugin code does not hot-reload; restart the app or toggle the plugin after editing.

## Use

Ask the agent to inspect itself:

```
self_patch(action:"list")
self_patch(action:"signals", tool:"bash")
self_patch(action:"learn")            # propose a rule from real failures
self_patch(action:"verify", id:"p_022")
self_patch(action:"detect", text:"帮我看看这个报错")
```

The **EE** switch next to the composer turns the whole engine on or off. Off means stock Harness: no rules, no rewrite, no resident process.

## How a rule earns its place

```
mine history → propose → review → install → replay A/B → watch → promote or retire
```

- Every rule carries a watch key and an evidence count.
- `verify` replays past turns with and without the rule; a rule that ties or loses is revoked automatically.
- The weakest rule is evicted when the cap is reached, ranked by evidence strength rather than age.
- Every accept, revoke, promote and demote is appended to a hash-chained ledger, anchored outside the session file.

## Layout

```
index.js              plugin wiring and the self_patch tool
src/strengthen.js     task-order rewrite + scored gate
src/evict.js          which rule to retire, and one source of truth for tool hints
src/daemon.js         supervisor: fork, restart with backoff, follow the EE switch
src/daemon-child.mjs  heartbeat + job queue drain
src/job-runner.mjs    queue, execution, refusal rules
src/{store,ledger,anchor,promotion,workspace,global-store,observe,review}.js
policies/             policy presets
test/                 226 tests, no network
```

## Status

Working, used daily by its author; not hardened for strangers' machines. The resident process is off by default in fresh installs.

## License

MIT
