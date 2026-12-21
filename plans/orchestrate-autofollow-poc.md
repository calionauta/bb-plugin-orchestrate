# Auto-follow POC — bounded autonomy on top of Orchestrate's gates

Date: 2026-12-21. Status: implemented and verified in fake-host tests plus live BB CLI/UI smoke checks (Flow settings save/validation, Digest/Coordinator dialogs). Live-model quality/cost trials are still the remaining decision input.

## What it does

When a terminal Run/Goal (board Goal or thread-origin Run) completes, blocks or fails and has follow-up items, the POC can start **one follow-up Goal** under a human-configured policy instead of only proposing cards.

- Policy (plugin kv `auto-follow-policy:v1`, CLI `bb orchestrate auto-follow`, RPC `auto_follow_set`/`auto_follow_get`):
  - `enabled` (default false)
  - `projects`: allowlist of project ids (empty = no project allowed)
  - `kinds`: allowlisted low-risk task kinds for auto-approved cards (empty = any kind; every card must declare a listed kind otherwise)
  - `maxCards` 1..5 (default 2): card cap for the follow-up plan
  - `maxPerRun` 1..3 (default 1): auto-follow Goals per parent run
  - `maxAttempts` 1..2 (default 1): failed verification attempts per card before blocking
  - `maxMinutes` (default 30, min 0.01 in POC for fast tests): wall-clock budget from creation; enforced across all non-terminal states (planning, running and human gates/pauses — gates do not pause the clock). Lowering the policy later tightens existing Goals via min(snapshot, current) for both `maxMinutes` and `maxAttempts`.
- Start rules (`lib/autofollow.ts:autoFollowStartDecision`):
  - policy enabled and project allowlisted; parent has follow-up specs (`followUpSpecs`)
  - parent is not itself an auto-follow Goal (no chains)
  - no other non-terminal Goal/Run active for the project (a blocked parent is replaced/superseded)
  - fewer than `maxPerRun` auto-follow Goals already created for the parent (counted from the parent's persisted `autoFollowChildren`, so it survives log truncation/`--clear-log`)
- The follow-up Goal:
  - objective `Follow-up for <parentId>: <titles>` (items capped at 8, objective <= 600 chars)
  - inherits parent `doneWhen`, `lane`; forces `autonomy: supervised`
  - `limits` states the card cap, kinds, attempts, time budget and "fix only the follow-up items"
  - `autoFollow.policy` stores the full policy snapshot at creation; `autoFollow.deadlineAt` stores the budget deadline; the parent records the child id in `autoFollowChildren` in the same enqueue/persist that creates the follow-up
  - planner prompt appends `## Auto-follow source (POC policy cap: N card(s))` with the item list, kind allowlist and budget
- Auto-approval rules (`server.ts:maybeAutoApproveFollowUp`):
  - plan is submitted normally (lint, revision checks, `saveGoalPacket`)
  - only when the creation snapshot/deadline are valid, the parent Goal and its plan still exist, policy is still enabled for the project, the effective deadline has not passed, effective kinds (normalized/lowercased snapshot ∩ current, conflict refused) allow every card kind, `1 <= tasks <= min(policy.maxCards, parent maxCards)` and `parent.protectedPaths ⊆ plan.protectedPaths`
  - approval goes through one `approveRunInternal` enqueue with source `auto-follow-poc`, atomically recording `approval` and `autoFollow.approved` (with the effective policy snapshot: min(snapshot, current) attempts/minutes); judged/supervised acceptance still stays with the human
  - over-cap / disallowed kind / missing protected paths / expired budget / missing snapshot, deadline, parent or parent plan / approval errors leave the plan in `awaiting_approval` for the human, not auto-approved (fail-closed)
- Execution limits:
  - `maxAttempts`: the per-card cap is min(creation snapshot, current policy); `maxAttempts=1` blocks the card on its first failed verification without a retry nudge
  - time cap: the timer is armed at creation (planning) and restored on startup for every non-terminal auto-follow Goal; lowering the policy reschedules it. If the effective deadline is reached in any non-terminal status (including `awaiting_approval`/`paused`/`awaiting_review`), every planner/worker/review/handoff thread id is stopped, review handoff timers are cleared, `autoFollow.timedOutAt` is recorded, and the Goal becomes `blocked` for human review
- Evidence log (`auto-follow-log:v1`, newest 50): `created`, `skipped` (reason code), `approved`, `awaiting-human` (reason code), each with parent run, follow-up id and timestamp; `auto_follow_get` returns policy + log + metrics:
  - `metrics.shadow`: follow-up proposal cards found on project boards by state (proposed/active/done/discarded); acceptance rate = done/(done+discarded) over decided cards
  - `metrics.goals`: follow-up goal counts by status, auto-approved count (derived from goal approval/autoFollow records), cards, attempts, escalations, `avgElapsedMs` (updatedAt-createdAt for terminal Goals; includes human wait/pause)
  - `metrics.log`: created/approved counts derived from goals (survive log truncation/clear), skipped/awaiting-human from the retained newest-50 event log, timed-out split into `timedOutBeforeRun` (auto-approve refused) and `timedOutRunning` (goal blocked by the cap; derived from `timedOutAt`)
- Flow UI: **Auto-follow (POC)** section edits all policy fields and shows the metrics (shadow + Phase 1).

## Evidence collected

| Check | Command | Result |
|---|---|---|
| Pure policy/plan checks (caps, kinds lowercased, protected paths, snapshots, effective kinds conflict, effective budget min, deadline helper, objective/limits) | `node --test test/autofollow.test.mjs` | 5/5 pass |
| Blocked parent → one follow-up Goal with policy snapshot/deadline; within-cap plan auto-approved (source `auto-follow-poc`) + metrics | `node --test --test-name-pattern="auto-follow POC" test/goal.test.mjs` | pass |
| Plan over card cap (2 cards vs maxCards 1) stays `awaiting_approval`, logged `awaiting-human` reason `max-cards` | same | pass |
| Kind allowlist (`bug`) accepted, `maxAttempts=1` blocks after first failed verification without retry; metrics aggregate | same | pass |
| Time budget stops an auto-approved run at `deadlineAt` (goal blocked, card pending, log reason `time-budget`, `timedOut=1`); planning timer armed and policy lowering tightens it; gate timeout blocks awaiting_approval; protected paths enforced; parent `autoFollowChildren` persisted | same | pass |
| CLI `auto-follow --enable --kinds ... --max-attempts ... --max-minutes ... --json` and `--stats` | same | pass |
| Shadow metrics aggregate follow-up proposal states on boards (`proposed/active/done/discarded`, acceptance rate) | `node --test test/coordinator.test.mjs` | 11/11 pass |
| Live BB plugin CLI (`bb plugin reload orchestrate`; `bb orchestrate auto-follow --json`) | loaded `0.13.2`, policy/metrics JSON matches contract | pass |
| Live BB UI in headless browser: Flow → Auto-follow renders + invalid input rejected + Save persists (`maxCards 3` then restored `2`) | `bb browser-automation` snapshot + DOM checks + CLI readback | pass |
| Live BB UI Kanvas toolbar on `bb-plugin-orchestrate`: Digest dialog opens/reads empty digest; Coordinator dialog shows start/resume copy; no goals/threads created | `bb browser-automation` snapshot + DOM checks | pass |
| Type check / build / full suite | `tsc --noEmit`; `node --test test/*.test.mjs`; `bb plugin build` | 155/155 pass, build OK |

## Not proven (needs live data before a product decision)

- Planner quality with real models (does the follow-up plan stay focused, declare allowed kinds and stay within the card cap?), token/latency cost per follow-up, and whether auto-approved plans ever weaken verification (`doneWhen` inherited, card checks generated by planner). Fake-host tests validate the enforcement paths, not model behaviour.
- Human acceptance UX for supervised judged cards spawned by auto-follow in a real browser session (Flow settings, Digest dialog and Coordinator dialog were clicked in the live BB UI and verified; a full supervised acceptance flow with a live worker is still to observe).
- Multi-machine / concurrent Workers: caps and superseded parent rely on the plugin's in-process enqueue and per-project active Run invariant.
- Parent deletion between follow-up creation and auto-approval is fail-closed in code (`parent-missing` / `parent-plan-missing`), but no public RPC deletes a superseded parent, so that path has no integration test yet.
- The wall-clock cap now intentionally includes time spent at human gates/pauses; if human wait time should be excluded after promotion, persist remaining milliseconds and re-arm on resume.

## Decision checklist

1. Keep as opt-in POC, promote to config/UI (`maxCards`, `maxPerRun`, allowlist) only if live trials show plans stay in scope and no gate bypasses.
2. If promoted, add a Flow/Settings UI for the policy and a visible "auto-follow" badge on the follow-up Goal; consider chained follow-ups only with an explicit depth cap and human checkpoint.
3. Kill criteria: any auto-approved plan touching unexpected files/AC, any silent gate bypass, or cost per follow-up exceeding the saved human round-trip.

## Related gap POCs landed in the same pass

- **Digest view/clear UI**: Kanvas toolbar **Digest** dialog (loads `digest_get`, shows text/entries, Refresh, two-step Clear via `digest_clear`).
- **Coordinator reuse**: stored per-project coordinator thread id; subsequent `coordinator` calls message the existing thread with a freshly built digest/state/direction prompt; archived/gone threads respawn. Persisted in kv and restored on reload.
- **Proposed-card approval**: verified from `assets/kanvas.html` that the Kanvas UI already supports moving `proposed` cards (single/bulk Approve); plugin side keeps them `proposed` until then. Not clicked in a live browser in this pass.
- **Digest safety/robustness**: digest block is framed as untrusted historical data with `<project-digest>` delimiters and angle/backtick sanitization; invalid timestamps dropped; clear persisted before entries and re-filtered on read/load; post-clear terminal outcomes recorded again.
