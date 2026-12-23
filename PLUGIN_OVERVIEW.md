# Orchestrate

Turns an outcome into approved Kanvas cards and verified work: roles, stage bindings, annotated plan review, local Mermaid, shared Definition of Done, card-proving runner.

## Delivery and runner
- `/orchestrate` topologies: direct, lite (shape + plan, plan lint), full (shape → plan + critic → human question round → optional interface pick → plan-review gate); header badge shows topology, human can change it.
- Thread Runs and board Goals share record, lifecycle, proof model, protected files, one active Run/project; submit shows proposed drafts, approval promotes/starts, request changes re-plans with annotations/comment/edits; pause/resume/retry/stop/dismiss/history in Run bar/CLI.
- Runner: one ready card/worker; restores protected files, runs `doneWhen`, rechecks green cards, retries once, blocks while others continue; final `doneWhen`+`verifyDone`; supervised/judged pause for Accept/Reject (judged cites comment).

## Planning and board
- Annotated review: Markdown + Mermaid via pele.run (display-only); select text for highlights, markers, summary overlay, general comment, Approve/Request changes/Cancel; 20 annotations; keyboard/phone/maximize; Goal dialog reuses it with Edit inputs for objective/constraints/material/attachments.
- Kanvas board: view/create `kanvas.json` (skill files, AGENTS.md if absent), ready cards, Run card; canonical format; Run card routes by `kind`.
- All-projects overview: Needs you/Ready/Running/Blocked filters, cross-project Needs you queue oldest first, per-project summaries.
- Approval signals: the Orchestrate sidebar entry carries a badge counting the cross-project Needs you queue (warning tone while a plan or Goal awaits approval), the owning thread shows a **Plan approval** metadata row, and a newly saved awaiting plan sends a bb notification through the `push-notifications` plugin when channels are enabled.

## Roles, routing, coordination
- Roles (provider/model/reasoning/instructions) bind shape, plan, interface, plan-review, worker, review, verify, coordinator or custom stages; `inherit` follows the thread tuple; bound instructions shape review/verify/acceptance.
- Task-kind routes: worker stage, UI lens policy Auto/Always/Never, custom lenses, dedicated stages; reject unbound stages/unconfigured kinds; failed verification escalates to its route stage (fresh thread + audit); capability ledger records outcomes as advisory evidence.
- Follow-ups: discoverFollowUps/CLI turn review backlog, blocked cards, blocked-run errors into proposed cards, idempotent per Run, never auto-scheduled; `intake` files one proposed Intake card (optional kind, deduped while open).
- Coordinator: persistent `coordinator`-stage thread/project; dialog/CLI/tool sends digest, state, board path, direction; proposes Goals/cards (deduped, cap 20) with objective/Done when/limits/material; human approves per-Goal autonomy or dismisses; never starts work; 10 check-ins (name/cron/TZ/prompt, editable) message it, may opt into automation policy; setup warnings.
- Digest + auto-follow POC: terminal Runs/Goals append a digest line (newest 12) for planners/coordinator, dialog/CLI read/clear (clear persists; no memory plugin). Auto-follow allowlists projects/kinds, caps cards 1..5, follow-ups/Run 1..3, attempts 1..2, wall-clock budget; follow-up Goals inherit doneWhen/lane/supervised/protected paths, auto-approve while policy/snapshot/caps/kinds/budget hold, timeout blocks for review; metrics from Goals.

## Settings, watchdog, integrations
- Settings: shared Definition of Done (editable default) for planning/workers/`/orchestrate` + task criteria; grouped prompts (Goal/Kanban, workflow, review lenses, watchdog resumePrompt), per-prompt reset + confirmed Reset all; role instructions per role.
- Watchdog resumes silent watched threads, stops at cap, notifies parent.
- Optional decision model (System One, Project Router endpoint): composer advisory gates, lane/autonomy inference in gate card, Goal fit/plan hints, preflight/run-config/plan-review signals via CLI/tool; debounced/throttled; unchanged without key; errors offer Retry/settings, never block.
- CLI/tools: `bb orchestrate ...`, `orchestrate_*`. Integrations: Kanvas (vendored), pele.run (local Mermaid), BB platform (model picker, BB Workflows for read-only agents, host file routes/terminal).
