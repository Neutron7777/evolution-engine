# Changelog

## Unreleased

- `audit` now reports its scope: active / retired / archived / ledger counts (`src/audit.js`).
- README documents shadow rules: how they are measured, how stats appear, how to promote or drop.

## 0.1.0 — 2026-12-01

First public cut.

- `self_patch` tool: add / list / enable / revoke / pause / signals / promote / demote / learn / audit / verify / rewrite / daemon / detect.
- Evidence-gated learning: mine → propose → review → install → A/B replay → auto-revoke.
- Rule cap with weakest-first eviction ranked by evidence, not age.
- Prompt strengthener: structured task order, completeness gate, sentence-boundary truncation, scored and explainable gate.
- Resident process: supervised child, restart with backoff, follows the EE switch, job queue with timeout and refusal rules.
- Hash-chained ledger with an external anchor for every accept, revoke, promote and demote.
- Session → workspace → global tiers.
- 226 tests.
