# Security

EE is built to modify the agent it runs inside. That is the point, and that is the risk. Read this before installing it on a machine you care about.

## What it reads

- `~/.dsh/sessions/*` — local session transcripts, to mine recurring failures (`learn`) and to replay them (`verify`). Session content can include code, paths and anything you typed or pasted.
- `~/.dsh/profiles/<profile>/` — the plugin's own config row.

Nothing is sent anywhere. Mining, replay and scoring are local.

## What it can execute

- `self_patch` writes rules that change agent behaviour; a prompt rule is injected into the system prompt of later turns.
- The resident process runs jobs from `~/.dsh/dsh-self/jobs/` with `/bin/bash -lc`, with a timeout and captured output.
- The destructive-command filter (`rm -rf /`, `sudo`, `shutdown`, `mkfs`, `git push --force`) is a **guard rail, not a sandbox**. A determined command can bypass it. Do not point the queue at untrusted input.

## Defaults

- The resident process is **off by default** (`daemon: false` on a fresh install); enable it deliberately.
- Strengthening is conservative: it only rewrites messages the gate scores as tasks, and always keeps the original text verbatim below the rewrite.
- `mode: observe` records proposals without applying them.

## Reporting

Open an issue with the label `security` for anything that lets a rule or a job escape its intended scope. Please do not publish a working exploit before there is a fix.
