# Launch kit

Everything below is the operating layer: how the repo presents itself, how a release goes out, and how issues are handled week to week.

## Repo identity

- **Name**: `evolution-engine`
- **Description**: `A DeepSeek Harness plugin that lets an agent edit its own runtime — and makes those edits earn their place.`
- **Topics**: `deepseek-harness` `ai-agents` `self-improving-agents` `agent-tooling` `prompt-engineering` `typescript` `nodejs`
- **Social preview**: 1280×640. Left: the sentence “rules earn their place”. Right: the loop `mine → propose → replay → watch → retire`. Keep it to two colours; no screenshot needed.

## First release

1. Tag `v0.1.0`, title `v0.1.0 — first public cut`.
2. Body = CHANGELOG 0.1.0, plus one paragraph on what to try first (`self_patch(action:"detect")` is the cheapest demo).
3. Pin the repo on the profile.

## Launch sequence

- **Day 0**: publish repo, release, and a short post describing one concrete failure it caught (a real before/after, not a feature list).
- **Day 1**: answer every issue within 24h; label them.
- **Week 1**: one follow-up post per real question received — questions are the roadmap.

## Weekly rhythm (30 min)

1. Triage open issues: `bug` vs `enhancement` vs `question`.
2. Reply drafts: short, specific, no roadmap promises.
3. One changelog entry per merged PR.
4. Monthly: check that SECURITY.md still matches what the code actually does.

## What not to do

- Do not publish benchmark numbers that cannot be reproduced from the repo.
- Do not describe the daemon as sandboxed.
- Do not accept a PR that widens capability without a stated rollback path.
