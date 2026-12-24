# Orchestrate

Turns an outcome into approved Kanvas cards and verified work: roles, stage bindings, annotated plan review, local Mermaid, shared Definition of Done, and a card-proving runner.

## Planning strategies
Planning strategy (`planningMode`) is orthogonal to lane, review policy and autonomy:
- `structured` (default for thread Runs): the plugin-owned runner persists stages, gates and receipts in SQLite. Full lane: shape → plan + critic → batched questions → interface (reuse receipt, or pick/challenge/repair) → deterministic lint → conditional plan review (hard triggers, >2 tasks, >8 criteria, a real interface pick, or replan); lite lane: lite-plan → questions → lint. Gates take your answers, first reaction and interface pick.
- `one-shot` (default for board Goals): one self-audited planner pass → lint → human approval, no gates.

Both give planners the same inputs (request, Definition of Done, done-when, limits, plan input, attachments, task kinds) and normalize to the same linted RunPlan. Origin defaults live in Settings and are overridable per Run/Goal. With `planningModeAuto` on, the decision model picks the strategy from the request: structured always applies, one-shot only at confidence at or above the shared `decisionThreshold`; low confidence or errors fall back to the origin default. Structured board Goals drive the Goal dialog; restart recovery, stale-output guards and cancel persist for both.

## Delivery and runner
- Thread Runs and board Goals share record, lifecycle, proof model and protected files. Board Goals default to `queue` (FIFO) or `--start parallel`; approved Goals run cards through one shared worker slot.
- Runner: restores protected files, runs `doneWhen`, rechecks green cards, retries once, blocks while others continue; final `doneWhen`/`verifyDone`; supervised/judged pauses for Accept/Reject with citations. Kanvas chain adoption runs existing `todo` cards in dependency order with human result acceptance; without `--finalCheck` no command is stored or run, and legacy default-prose `doneWhen` is stripped and migrated.
- History and archive keep live and archived Runs/Goals with evidence; done cards and finished Goals archive off the board into plugin SQLite and restore with dependencies.
- Finished-card feed: each card a Goal or Run finishes writes one entry (agent-chosen sentence and type at finish via `orchestrate_feed_entry`, project, time, optional stored screenshot) that survives archive; `GET /feed?projectId=<id>` returns it. The Orchestrate page Feed tab renders it as a timeline grouped by day with a "Since you last looked" split, change-type filter chips, one-line sentence and screenshot thumbnail, opening the worker thread (or the card) per entry.

## Planning and board
- Annotated review: Markdown + Mermaid (pele.run), text highlights, markers, comments, Approve / Request changes, 20 annotations; Goal dialog adds Edit inputs.
- Kanvas board: view/create `kanvas.json`, ready cards, Run card; per-project and all-projects Overview with Needs you, Ready, Running and Blocked filters, batch approvals, Run chain as Goal and archive/history.
- Verified cards tie to their worker thread; a new turn reopens the card/Goal on the board and rechecks it. Goal-level Awaiting acceptance shows evidence with Accept result / Send back.
- Sidebar badge counts the Needs you queue; awaiting plans send a push notification when enabled.

## Roles, routing, coordination
- Roles (provider/model/reasoning/instructions) bind shape, plan, interface, plan-review, worker, review, verify, coordinator or custom stages; task-kind routes choose worker stage, UI lens policy and custom lenses, and escalate failed verification.
- Follow-ups turn review backlog, blocked cards and errors into proposed cards; the Coordinator proposes Goals/cards from project digest, state and your direction with optional check-in automations.
- Digest and auto-follow: terminal outcomes append a digest line; auto-follow proposes follow-up cards within policy caps.

## Settings and integrations
- Settings: Definition of Done, grouped prompts with per-prompt reset, role instructions, planning defaults, decision model (System One), watchdog, Git delivery and archive.
- Optional decision model: composer advisory gates, lane/autonomy inference, Goal fit and plan hints, and kinds invocation/preflight/plan-review/goal/goal-plan/planning-mode/run-config; advisory only, errors never block.
- CLI/tools: `bb orchestrate ...`, `orchestrate_*`; Kanvas, pele.run Mermaid, BB Workflows and host file routes.
