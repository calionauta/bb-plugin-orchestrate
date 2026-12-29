# Orchestrate

Turns an outcome into approved Kanvas cards and verified work: roles, stages, plan review, Mermaid, Definition of Done, card-proving runner.

## Planning strategies
Planning strategy (`planningMode`) is orthogonal to lane, policy, autonomy:
- `structured` (default, thread Runs): SQLite stages, gates and receipts; full lane: shape → plan + critic → questions → interface (reuse/pick/challenge/repair) → lint → conditional plan review; lite: lite-plan → questions → lint.
- `one-shot` (default, board Goals): one self-audited planner pass → lint → approval, no gates.

Both normalize to one linted RunPlan; origin defaults live in Settings, overridable per Run/Goal; `planningModeAuto` picks one-shot at ≥ `decisionThreshold`, else origin default.

## Delivery and runner
- Thread Runs and board Goals share record, lifecycle, proof model, protected files. Board Goals default to `queue` (FIFO) or `--start parallel`; approved ones share one worker slot.
- Runner: restores protected files, runs `doneWhen`, rechecks green cards, retries once, blocks while others continue, then final checks; supervised/judged pauses for Accept/Reject with citations. Chain adoption runs `todo` cards in order; without `--finalCheck` no shell check runs and legacy prose `doneWhen` migrates out.
- History/archive: done cards and finished Goals archive in SQLite and restore with dependencies; Runs/Goals keep evidence.
- Finished-card feed: finished Goal/Run cards write entries that survive archive; `GET /feed?projectId=<id>` returns them. Feed tab: day-grouped timeline, "Since you last looked" split, type chips, thumbnails.

## Planning and board
- Annotated review: Markdown + Mermaid (pele.run), highlights, markers, comments, Approve / Request changes, 20 annotations; Goal dialog adds Edit inputs; coordinator proposals reuse it.
- Kanvas board: view/create `kanvas.json`, ready cards, Run card; board Start (`doing`) adopts the card into a real worker thread, persisted across reloads and linked as **Thread** in Overview; failed starts return it to `todo` with a note. Project/all-projects Overview: Needs you/Ready/Running/Blocked filters, batch approvals, chain Goal, archive.
- Cards tie to their worker thread; a new turn reopens and rechecks it. State lines carry progress, one primary action and a menu without selecting first. Opening a line or Goal title opens the Run room — cards master–detail, findings, final check, delivery and details in tabs; awaiting acceptance shows evidence with Accept / Send back.
- Sidebar badge counts the Needs you queue (black circle, top right) and shows a pulsing green dot (bottom right) while a Run/Goal is executing, a planning workflow is running, or an Orchestrate thread (worker, planner, coordinator) is active; awaiting plans push if enabled.

## Roles, routing, coordination
- Roles (provider/model/reasoning/instructions) bind shape, plan, interface, plan-review, worker, review, verify, coordinator and custom stages; task-kind routes pick worker stage/lenses and escalate failed verification.
- Follow-ups turn review backlog, blocked cards and errors into one grouped follow-up Goal (default; human-approved unless Auto-follow allows) or proposed cards; the Coordinator proposes Goals/cards from the digest and your direction, woken by check-ins or coalesced digests, and lists pending proposals in its dialog.
- Workers escalate with `orchestrate_escalate` (parks the card for human or coordinator); overlap guard blocks colliding declared files in one checkout.
- Stall monitor (opt-in): nudges a silent worker thread, parks the card after the nudge cap, wakes the coordinator once on an unanswered coordinator escalation.
- Idle sweep (opt-in): when the board has nothing ready and no Goal is active, one bounded coordinator wake asks for new card proposals, with cooldowns and a pending-proposal cap.
- Digest and auto-follow: terminal outcomes append a digest line; auto-follow starts one grouped follow-up Goal within caps.

## Settings and integrations
- Settings: Definition of Done, prompts with reset, roles, planning defaults, decision model, watchdog, coordination, Git, archive.
- Execution directives: user-authored prompt preludes or env vars per bb provider (empty on fresh install); CLI args/setup gated until bb launch hooks.
- Optional decision model: composer gates, lane/autonomy inference, Goal fit/plan hints, kinds invocation/preflight/plan-review/goal/goal-plan/planning-mode/run-config; advisory, never blocking.
- CLI/tools: `bb orchestrate ...`, `orchestrate_*`; Kanvas, pele.run Mermaid, BB Workflows, host file routes.
