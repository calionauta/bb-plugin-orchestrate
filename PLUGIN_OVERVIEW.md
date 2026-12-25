# Orchestrate

Turns an outcome into approved Kanvas cards and verified work: roles, stage bindings, annotated plan review, local Mermaid, shared Definition of Done and a card-proving runner.

## Planning strategies
Planning strategy (`planningMode`) is orthogonal to lane, review policy and autonomy:
- `structured` (default for thread Runs): the plugin-owned runner persists stages, gates and receipts in SQLite. Full lane: shape → plan + critic → batched questions → interface (reuse, pick/challenge/repair) → lint → conditional plan review (hard triggers, >2 tasks, >8 criteria, a pick, or replan); lite: lite-plan → questions → lint. Gates take answers, first reaction and interface pick.
- `one-shot` (default for board Goals): one self-audited planner pass → lint → human approval, no gates.

Both give planners the same inputs (request, Definition of Done, done-when, limits, plan input, attachments, kinds) and normalize to one linted RunPlan; origin defaults live in Settings, overridable per Run/Goal. With `planningModeAuto` on, the decision model picks the strategy: structured always applies, one-shot only at confidence ≥ `decisionThreshold`, else origin default. Structured board Goals drive the Goal dialog.

## Delivery and runner
- Thread Runs and board Goals share record, lifecycle, proof model and protected files. Board Goals default to `queue` (FIFO) or `--start parallel`; approved Goals share one worker slot.
- Runner: restores protected files, runs `doneWhen`, rechecks green cards, retries once, blocks while others continue; final checks; supervised/judged pauses for Accept/Reject with citations. Chain adoption runs `todo` cards in dependency order with human result acceptance; without `--finalCheck` no shell check runs and legacy prose `doneWhen` is migrated out.
- History and archive keep live and archived Runs/Goals with evidence; done cards and finished Goals archive into plugin SQLite and restore with dependencies.
- Finished-card feed: each finished Goal/Run card writes one entry (agent sentence and type via `orchestrate_feed_entry`, project, time, optional screenshot) that survives archive; `GET /feed?projectId=<id>` returns it. The Feed tab shows a day-grouped timeline with a "Since you last looked" split, type chips and thumbnails, opening the thread or card.

## Planning and board
- Annotated review: Markdown + Mermaid (pele.run), highlights, markers, comments, Approve / Request changes, 20 annotations; Goal dialog adds Edit inputs.
- Kanvas board: view/create `kanvas.json`, ready cards, Run card; per-project and all-projects Overview with Needs you/Ready/Running/Blocked filters, batch approvals, chain Goal and archive/history.
- Cards tie to their worker thread; a new turn reopens the card/Goal and rechecks it. Awaiting acceptance shows evidence with Accept result / Send back.
- Sidebar badge counts the Needs you queue; awaiting plans send a push when enabled.

## Roles, routing, coordination
- Roles (provider/model/reasoning/instructions) bind shape, plan, interface, plan-review, worker, review, verify, coordinator or custom stages; task-kind routes pick worker stage and lenses, escalating failed verification.
- Follow-ups turn review backlog, blocked cards and errors into proposed cards; the Coordinator proposes Goals/cards from the project digest, state and your direction, with optional check-in automations.
- Digest and auto-follow: terminal outcomes append a digest line; auto-follow proposes cards within policy caps.

## Settings and integrations
- Settings: Definition of Done, grouped prompts with reset, role instructions, planning defaults, decision model, watchdog, Git delivery and archive.
- Optional decision model: composer gates, lane/autonomy inference, Goal fit and plan hints, kinds invocation/preflight/plan-review/goal/goal-plan/planning-mode/run-config; advisory, errors never block.
- CLI/tools: `bb orchestrate ...`, `orchestrate_*`; Kanvas, pele.run Mermaid, BB Workflows and host file routes.
