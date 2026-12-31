# Orchestrate

Turns an outcome into approved Kanvas cards and verified work: roles, stages, plan review, Mermaid, Definition of Done, card-proving runner.

## Planning strategies
Planning strategy (`planningMode`) is orthogonal to lane, policy, autonomy:
- `structured` (default, thread Runs): SQLite stages, gates and receipts; full lane: shape → plan + critic → questions → interface (reuse/pick/challenge/repair) → lint → conditional plan review; lite: lite-plan → questions → lint.
- `one-shot` (default, board Goals): one self-audited planner pass → lint → approval, no gates.

Both normalize to one linted RunPlan; origin defaults live in Settings and override per Run/Goal; `planningModeAuto` picks one-shot at ≥ `decisionThreshold`. Board-origin sessions pin one project thread (skipping archived/deleted/workflow-agent threads), replace it when missing, retry a transient cancelled start once, and record failures in the Goal feed.

## Delivery and runner
- Thread Runs and board Goals share record, lifecycle and proof model. Board Goals default to `queue` (FIFO) or `--start parallel`; approved ones share one worker slot.
- Runner restores protected files, runs `doneWhen`, rechecks green cards, retries once, blocks while others continue, then final checks; supervised/judged pauses for Accept/Reject with citations. Chain adoption runs `todo` cards in order; without `--finalCheck` no shell check runs.
- History archives in SQLite and restores with dependencies; Runs/Goals keep evidence.
- Feed `GET /feed?projectId=<id>`: Goal/Run summaries + individual cards; day-grouped tab with "Since you last looked".

## Planning and board
- Annotated review: Markdown + Mermaid, highlights, comments, Approve / Request changes, 20 annotations; Goal dialog adds Edit inputs.
- Kanvas board: view/create `kanvas.json`, ready cards; board Start adopts a card into a worker thread. Project Overview: Needs you/Ready/Running/Blocked filters, batch approvals, chain Goal, archive.
- Cards tie to their worker thread; a new turn reopens and rechecks it. State lines carry progress, one primary action and a menu without selecting first. Run room shows cards, findings, final check, delivery and details in tabs.
- Sidebar badge counts Needs you and shows a pulsing green dot while a Run/Goal, planning workflow or Orchestrate thread is active.

## Goal Sync Guard
- Event-driven drift detection for active Runs/Goals on `thread.idle`, `experimental_thread.settled`, thread failure/archival/deletion and turn-failed events, internal Goal/card transitions and startup reconciliation; checks coalesce per project and defer while the checkout is busy.
- Sweeps run only when scopes are tracked: every 60 seconds with jitter (up to 15 seconds), zero polling when nothing is tracked. Expected changes recorded in the journal and plugin-owned `kanvas.json` are excluded; probe failure or overflow degrades without alert.
- Alerts go to the Goal thread, feed and coordinator event, deduplicated by fingerprint with a 24-hour re-alert cooldown; explicit ack suppresses only the matching fingerprint; orphaned scopes are kept 24 hours from `orphanedAt` before pruning.
- `goalView` and `goal-status --json` expose a compact `sync` summary (state, lastFingerprint, drift with kind/paths/count/summary, latest override, updatedAt). `orchestrate_manual_override({projectId, goalId?, reason, paths?, mode: "ack"|"cancel_goal_and_cards", stop?})` requires a bounded reason and `stop: true` while the Goal is active, then records an audited override, feed entry and coordinator event; `bb orchestrate sync-guard status|override` is the matching CLI with a flat action positional and `--project`, `--goal`, `--reason`, repeatable `--path`, `--mode`, `--stop` and `--json` flags.

## Roles, routing, coordination
- Roles (provider/model/reasoning/instructions) bind shape, plan, interface, plan-review, worker, review, verify, coordinator and custom stages; task-kind routes pick worker stage/lenses and escalate failed verification.
- Follow-ups turn review backlog, blocked cards and errors into a Coordinator proposal for one grouped follow-up Goal by default (no planner before approval unless Auto-follow allows) or proposed cards; effective mode supports per-project overrides. Stale findings are filtered by review file hash. Coordinator proposes Goals/cards from digest and direction, woken by check-ins or coalesced digests.
- Workers escalate with `orchestrate_escalate` (parks the card for human or coordinator); overlap guard blocks colliding declared files in one checkout.
- Stall monitor (opt-in): nudges silent workers, parks after the cap, wakes the coordinator once on unanswered escalation. Idle sweep (opt-in): with nothing ready and no active Goal, one bounded coordinator wake asks for new card proposals. Terminal outcomes also append digest lines; allowlisted projects auto-follow within caps.

## Settings and integrations
- Settings: Definition of Done, prompts, roles, planning defaults, decision model, watchdog, coordination, Git, archive.
- Execution directives: user-authored prompt preludes or env vars per provider (empty on fresh install); CLI args/setup gated until bb launch hooks.
- Optional decision model: composer gates, lane/autonomy inference, Goal fit/plan hints and advisory decision endpoints.
- CLI/tools: `bb orchestrate ...`, `orchestrate_*`; Kanvas, Mermaid, BB Workflows, host routes.
