# Contributing

## Before you write code

Run the suite — it needs no network:

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" --test test/*.test.mjs
```

On other platforms, substitute your Harness binary, or run `node --test test/*.test.mjs` if the modules resolve.

## Rules of the house

- A new behaviour needs a test that fails without it.
- Self-edits must stay explainable: if a rule, an eviction or a rewrite cannot say *why* it happened, it is not ready.
- Never widen capability silently. The plugin is allowed to tighten its own behaviour; anything that grants new power is a design discussion first.
- Keep runtime data out of git: no ledgers, sessions, queues or `ALL-SOURCE.txt`.

## Pull requests

Describe the failure you saw, the change, and the evidence (test name, before/after output). Small, single-purpose PRs get merged fastest.
