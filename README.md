# Evolution Engine (EE)

**A DeepSeek Harness plugin that lets an agent edit its own runtime — and makes those edits earn their place.**

Most "self-improving agent" setups let the model write whatever rule it likes and move on. EE treats a self-edit as a claim with a cost: the weakest rule is evicted to make room, every rule is watched while it runs, and the record of what was installed, retired and promoted cannot be quietly rewritten.

Be precise about what "verified" means here, because the honest version is narrower than the ambitious one:

- **Objective replay** exists for two rule shapes only — "bash calls carry a description" and sequence rules ("read before edit"). The second is scored against 2203 real edit/write calls: 60% of edits happened with no prior read of the same file.
- **Everything else** is judged by a model reviewer plus a watch window over real failures. That is weaker evidence, and the tool output says so instead of implying a replay happened.

> Experimental. Read [SECURITY.md](SECURITY.md) before installing — it explains what this plugin reads and what it can execute.

![The EE switch next to the composer](docs/images/ee-switch.png)

The **EE** switch sits next to the composer. Off is stock Harness: no rules, no daemon, no rewrite.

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

## How it got here

![Evolution table](docs/images/evolution.png)

Six stages from a per-session rule registry to a public plugin — [open the table](docs/evolution.html) ([text version](docs/evolution.md)). Maturity is a judgement score, not a measurement.

## How a rule earns its place

```
mine history → propose → review → install → replay A/B → watch → promote or retire
```

- Every rule carries a watch key and an evidence count.
- `verify` runs an A/B replay where a checker exists; a rule that ties or loses is revoked automatically. Where no checker exists, the tool says so instead of pretending.
- Promotion to workspace or machine is **off by default**. A rule that only ever ran in one session should not silently change every session.
- The weakest rule is evicted when the cap is reached, ranked by evidence strength rather than age.
- Every accept, revoke, promote and demote is appended to a hash-chained ledger, anchored outside the session file.

## Shadow rules

A rule can be installed and measured without being obeyed:

```
self_patch(action:"shadow", text:"read the file before editing it", tool:"edit")
```

- It never renders into the prompt, so it cannot change behaviour.
- The failures it targets keep being counted. The queue window needs 8 calls before a verdict; before that it reports `no-data` instead of pretending to know.
- `self_patch(action:"shadow")` lists each rule with its baseline and the failures seen since install; `shadow` is also carried in `list`.
- Promote with `shadowAction:"promote"`, discard with `"drop"`. Promotion is still a human action.

This is the cheapest honest evidence available: it costs nothing while it waits, and it answers "did the failures actually stop" rather than "does a reviewer like the wording".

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

Tested against DeepSeek Harness 0.2.2-rc.5 on macOS. There is no `engines` gate yet:
the plugin hooks it uses are internal, so a DSH upgrade can break it silently. Pin the
version you tested against and treat an upgrade as a migration.

Working, used daily by its author; not hardened for strangers' machines. The resident process is off by default in fresh installs.

## License

MIT
