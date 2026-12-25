# Orchestrate

Turns an outcome into approved Kanvas cards and verified work: roles, stage bindings, annotated plan review, local Mermaid, shared Definition of Done, card-proving runner.

## Planning strategies
Planning strategy (`planningMode`) is orthogonal to lane, policy, autonomy:
- `structured` (default, thread Runs): the runner keeps stages, gates and receipts in SQLite. Full lane: shape → plan + critic → questions → interface (reuse, pick/challenge/repair) → lint → conditional plan review (hard triggers, >2 tasks, >8 criteria, a pick, replan); lite: lite-plan → questions → lint. Gates take answers, reaction, interface pick.
- `one-shot` (default, board Goals): one self-audited planner pass → lint → human approval, no gates.

Both normalize to one linted RunPlan; origin defaults live in Settings, overridable per Run/Goal. With `planningModeAuto`, the decision model picks: structured always applies, one-shot only at confidence ≥ `decisionThreshold`, else origin default; structured board Goals drive the Goal dialog.

## Delivery and runner
- Thread Runs and board Goals share record, lifecycle, proof model, protected files. Board Goals default to `queue` (FIFO) or `--start parallel`; approved ones share one worker slot.
- Runner: restores protected files, runs `doneWhen`, rechecks green cards, retries once, blocks while others continue; final checks; supervised/judged pauses for Accept/Reject with citations. Chain adoption runs `todo` cards in dependency order with human acceptance; without `--finalCheck` no shell check runs and legacy prose `doneWhen` migrates out.
- History and archive: done cards and finished Goals archive into plugin SQLite and restore with dependencies; Runs/Goals keep evidence.
- Finished-card feed: each finished Goal/Run card writes an entry (agent sentence and type via `orchestrate_feed_entry`, project, time, screenshot) that survives archive; `GET /feed?projectId=<id>` returns it. Feed tab: day-grouped timeline, "Since you last looked" split, type chips, thumbnails.

## Planning and board
- Annotated review: Markdown + Mermaid (pele.run), highlights, markers, comments, Approve / Request changes, 20 annotations; Goal dialog adds Edit inputs. Coordinator proposals reuse it with Dismiss and Request changes.
- Kanvas board: view/create `kanvas.json`, ready cards, Run card; a board Start (`doing`) adopts the card into a real worker thread, persisted across reloads and linked as **Thread** in Overview; failed starts return the card to `todo` with a note. Project and all-projects Overview with Needs you/Ready/Running/Blocked filters, batch approvals, chain Goal, archive/history.
- Cards tie to their worker thread; a new turn reopens and rechecks it. Each state line carries what the run is doing or what needs you, progress, one primary action and the rest in its menu, and acts on its run without selecting it first. Opening a line (or an Overview Goal row title) opens the Run room as a side sheet over the current page — cards master–detail, triaged findings, final check, delivery and run details in tabs. Awaiting acceptance shows the result evidence in the Run room, with Accept / Send back from the primary action.
- Sidebar badge counts the Needs you queue; awaiting plans push if enabled.

## Roles, routing, coordination
- Roles (provider/model/reasoning/instructions) bind shape, plan, interface, plan-review, worker, review, verify, coordinator, custom stages; task-kind routes pick worker stage and lenses and escalate failed verification.
- Follow-ups turn review backlog, blocked cards and errors into proposed cards; the Coordinator proposes Goals/cards from the project digest and your direction, woken by check-ins or coalesced digests. Its dialog takes messages and check-ins, and lists pending proposals as a compact queue opening the review dialog.
- Workers escalate with `orchestrate_escalate` (parks the card for human or coordinator); the overlap guard blocks colliding declared files in one checkout.
- Digest and auto-follow: terminal outcomes append a digest line; auto-follow proposes cards within caps.

## Settings and integrations
- Settings: Definition of Done, prompts with reset, role instructions, planning defaults, decision model, watchdog, coordination toggles, Git, archive.
- Optional decision model: composer gates, lane/autonomy inference, Goal fit and plan hints, kinds invocation/preflight/plan-review/goal/goal-plan/planning-mode/run-config; advisory, never blocking.
- CLI/tools: `bb orchestrate ...`, `orchestrate_*`; Kanvas, pele.run Mermaid, BB Workflows, host file routes.
