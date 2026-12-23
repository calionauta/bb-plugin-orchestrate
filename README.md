# Orchestrate

Orchestrate multi-stage work in BB with configurable roles, stage bindings, human-reviewed plans, a Kanvas board and a goal runner that proves every card with real checks before moving on.

It integrates [Kanvas](https://github.com/XMihura/Kanvas) for the board and card workflow and [pele.run](https://pele.run) for local Mermaid rendering.

## Capabilities

- **Roles and stage bindings** — reusable role profiles (provider, model, reasoning, instructions) bound to `shape`, `plan`, `interface`, `plan-review`, `worker`, `review` and `verify` (or custom stages); an `inherit` role follows the orchestrating thread's model tuple.
- **End-to-end delivery workflow** — one plugin skill, `/orchestrate`, covers direct plugin work and the full delivery loop: topology choice (direct / lite / full), shape, plan, one human question round, interface direction, plan review, delegated workers, fresh review and evidence-based verification. The chosen topology shows as a badge in the thread header with its expected steps; the human can change it there and the orchestrator is notified. A configured decision model is consulted in a separate advisory preflight step.
- **Plan review with comments and approval** — an in-thread form with Markdown and Mermaid rendered locally by [pele.run](https://pele.run); Mermaid diagrams are display-only. Select text in the rendered plan, write a note in the composer beside the selection and save to get a highlighted range with a numbered marker (20-per-review cap; selections outside the plan, inside a Mermaid diagram or shorter than 3 characters create nothing). Click a highlight, a numbered marker or a summary entry (or Enter/Space on a marker/entry) to edit or remove that annotation. The annotation count toggle and collapsible summary appear only once annotations exist and open on demand as an overlay that never reserves plan width. Leave a general comment beside the verdict actions, then **Approve plan**, **Request changes** or **Cancel**. The form works at phone widths with the composer clamped to the visual viewport and every annotation control keyboard reachable with accessible names and focus rings. Maximize opens a full-screen dialog; Esc closes the open editor first, then the summary, then restores maximize; any verdict closes it and returns the result to the agent. No marketplace plugin or extra dependency is required (the inline-comments plugin is neither installed nor required). The Goal plan dialog reuses the same annotated reviewer and response controls (general comment, busy/error status and verdict actions), and adds **Edit inputs** to revise the objective, constraints or starting material and re-plan; request changes in either dialog sends annotations, comment and edited inputs to the next planner.
- **Unified Run driver — thread Runs and board Goals** — `/orchestrate` in a thread creates a thread-origin **Run**: the thread shapes and submits a linted plan, the human approves it in the Run bar, and the plugin materializes `proposed` draft Kanvas cards under `Run: <objective>` when the plan is submitted and the runner promotes those same cards on approval, spawns workers, verifies each card by shell commands, rechecks regressions, guards protected files, retries once then blocks, and pauses for human Accept/Reject on judged/supervised cards. Board-origin **Goals** use the same record, runner, proof model, lifecycle, protected files and shared Definition of Done; their planner produces the plan and cards. One active Run per project, pause/resume/retry blocked/stop/dismiss, honest board sync errors, Run history keyed by run id (preserving records and backing up invalid legacy data) keep both origins compatible.
- **Kanvas board** — view the project's `kanvas.json`, create a board when missing, see ready cards and **Run card** with one click; Goal cards and notes are written back in Kanvas's canonical format.
- **Watchdog** — passively resumes watched threads that stop silently, stops tracking at the cap and notifies the parent.
- **Shared Definition of Done and configurable prompts** — one project baseline (editable in settings, with a built-in default) applies to Goal planning, Run/Goal workers, Kanvas run-card workers and `/orchestrate`; task-specific acceptance criteria add to it. Goal/Kanban prompts (validated placeholders), workflow and review-lens prompts, and the watchdog `resumePrompt` are grouped under **Settings → Plugins → Orchestrate → Orchestrate settings**, each resettable to its default with confirmation plus a confirmed **Reset all**. Role instructions stay per role.
- **Team routing, escalation and follow-ups** — plan tasks and Goal cards may carry an optional `kind` slug. Configured **task-kind routes** map a kind to a bound worker stage (so the stage binding's role/provider/model/reasoning runs the card), choose the UI lens policy (Auto follows the planner's `ui` flag, or Always/Never), optionally enable custom lenses and optionally pick dedicated review/verify/acceptance stages. A stage's role instructions also shape the review/verify/acceptance workflow step bound to it. After a failed verification, the retry spawns the route's explicit escalation stage as a fresh thread with an audit entry on the card; routes pointing at unbound stages are rejected on save and unconfigured kinds are rejected at plan submission. A persistent **capability ledger** records verified passes/failures, human rejections, escalations and attempt durations per kind/stage/role/model as an advisory-only summary (routing never changes on its own). With `discoverFollowUps` on (or via `bb orchestrate followups` / **Propose follow-ups** in the Run bar), review backlog items, blocked cards and a blocked run's error become `proposed` Kanvas cards for human approval — idempotent per Run, never scheduled automatically.
- **Project coordinator, digest and intake** — `bb orchestrate coordinator --message ...` (or `orchestrate_coordinator` / the **Coordinator** dialog in the Kanvas toolbar) starts or resumes the project's persistent coordinator thread bound to the `coordinator` stage (shown under **Coordination** in Settings → Plugins → Orchestrate → Flow): a stored coordinator thread is reused (same thread id) and messaged with a fresh project digest, current state, the board path and the human's direction; if it is gone/archived a new one is spawned and the response flags `replacedStale`. Sending from the dialog opens the coordinator thread in a split panel, and the dialog shows the stored thread's last message plus an **Open thread** button while it is usable (opening the thread closes the dialog). The coordinator can only propose work: `orchestrate_propose` queues Goal or card proposals (deduped while pending, capped at 20 pending) stored in plugin kv; the dialog shows each proposal's full objective/text, Goal Done when, Limits and optional starting material or card kind, with a per-Goal autonomy choice and **Approve**/**Dismiss**, and the toolbar button shows the pending count. Approving a Goal starts a planner thread with the chosen `auto`/`supervised` autonomy; approving a card files the usual `proposed` Intake card. `orchestrate_goal`, `orchestrate_run`, `orchestrate_spawn` and `orchestrate_intake` are blocked from the coordinator thread, so nothing starts before the human approves unless the check-in's automation policy opts in. The modal and setup dialog show setup status progressively (coordinator/plan stage bindings, routed task kinds) and warn when the plan stage is unbound. The seeded current state includes every active Run/Goal, board counts plus the ready, in-progress, proposed and blocked cards, and pending proposals. The **Digest** dialog in the Kanvas toolbar shows and clears the digest. Check-ins are up to 10 per project, configurable by name, cron, timezone and prompt, editable in place, and show their exact script in the Coordinator dialog (the header shows n/10 and Add is disabled at the cap); the dialog also states that all check-ins feed the project's single coordinator thread. Every terminal complete/blocked/failed Run/Goal appends one compact line to a **plugin-owned project digest** (plugin kv, newest 12 entries capped at 1400 chars) injected into the goal planner, the `plan`/`litePlan` workflow prompts and the coordinator — it never requires Engram, the BB Memory plugin or any other memory plugin and cannot conflict with one; agents can still keep richer learnings in those separately. `digest --clear` stays cleared across restarts (entries at or before the clear time stay forgotten); later terminal runs are recorded again. `bb orchestrate intake --text ...` (`orchestrate_intake`) turns free-form feedback into one `proposed` `Intake` card with a deterministic marker and optional configured `kind`; it is idempotent while an open card for the same text exists (done/cancelled cards do not block re-filing). `Run card` routes a card's `kind` to its bound stage. `bb orchestrate digest [--clear]` reads or clears the digest.
- **Auto-follow POC (opt-in, bounded)** — **Settings → Plugins → Orchestrate → Flow** **Auto-follow (POC)** settings, `bb orchestrate auto-follow`, and RPC `auto_follow_set` / `auto_follow_get` configure the allowlist of project ids and low-risk task kinds, card cap per follow-up plan (1..5), auto-follow Goals per parent run (1..3), failed-attempt cap per card (1..2), and wall-clock budget in minutes. With it enabled (and/or `discoverFollowUps` for shadow proposals), a terminal Run/Goal with follow-up specs starts up to `maxPerRun` follow-up Goals (counted on the parent, never chained from another auto-follow) that inherit the parent's `doneWhen`, lane and `supervised` autonomy; the follow-up plan must restate all parent `protectedPaths` (fail-closed if the parent/plan is missing). Its planner prompt lists the follow-up items, allowed kinds and budget. The follow-up plan is auto-approved only while the creation snapshot/deadline are valid, the policy still allows the project, every card's kind is allowlisted (case-insensitive, snapshot ∩ current), the card cap holds, parent protected paths are declared, and the wall-clock budget has not expired; lowering policy caps later tightens existing Goals via min(snapshot, current). The time cap is armed at creation during planning, rescheduled when policy tightens and restored on startup; when it fires in any non-terminal state (including human gates/pauses) it stops planner/worker/review/handoff threads and blocks the Goal for human review. Cards block on the first failed verification when `maxAttempts=1`. Goal-level metrics derive created/approved/timeouts from persisted Goals (so log truncation/clear does not hide them), the newest-50 event log records skipped/awaiting-human reasons, acceptance is done/(done+discarded), and elapsed time is `updatedAt-createdAt` including human wait; `auto_follow_get`/`--stats` returns all of it. POC only: see `plans/orchestrate-autofollow-poc.md` for validation evidence and remaining live-model evaluation.
- **CLI and agent tools** — the full flow is scriptable and available to other agents through `bb orchestrate ...` and the `orchestrate_*` tools.
- **Optional decision model** — connect the same System One decision endpoint Project Router uses to add advisory checks: the composer flags a `/orchestrate` prompt that looks like a direct change, and in one System One call can also infer lane (`lite`/`full`) and autonomy (`supervised`/`auto`) for the Run, shown in the gate card with visible overrides and passed to the skill as hash/TTL-scoped preflight advice; Goal dialogs show fit/plan hints, and `bb orchestrate decide` / `orchestrate_decide` expose preflight, `run-config` (lane+autonomy) and plan-review signals. Composer checks use a configurable debounce (system minimum 150 ms); proactive suggestions add a configurable throttle (system minimum 3000 ms) and at most one request in flight. Without an API key Orchestrate behaves exactly as before; errors show Retry/Open settings and never block work. Sending a prompt is never blocked by the detector.

## Integrations

- **Kanvas** — board format, CLI scripts and skill vendored from [XMihura/Kanvas](https://github.com/XMihura/Kanvas); Goal cards materialize into the same `kanvas.json` and card workers use `kanvas.py`. Kanvas's own CLI/HTML remain compatible.
- **[pele.run](https://pele.run)** — Mermaid diagrams in plan review and goal plan dialogs render locally through the [`pele`](https://github.com/obsidianmd/pele) renderer (flowchart, sequence, class, state, ER, Gantt, pie, journey, mindmap, timeline, quadrant, XY, git and kanban diagrams), with themeable SVG and no external rendering service.
- **BB platform** — provider/model picker for roles, BB Workflows runs for read-only planning/interface/review agents in the bundled skill, host-aware file routes for Kanvas, and host terminal API for goal verification.

## Install

From the BB marketplace (once listed), or from a clone for local development:

```sh
npm install
bb plugin build
bb plugin install .
bb plugin reload orchestrate
```

Requirements:

- BB `>= 0.52` and plugin SDK `>= 0.6.255` (see `engines` in `package.json`).
- Python 3 on the project host for the bundled Kanvas CLI scripts.
- A provider/model configured in BB for the roles you use; model usage is billed by those providers.

## Quick start

1. Open **Settings → Plugins → Orchestrate → Flow**, create at least a `planning` and a `worker` role and bind them to the `plan` and `worker` stages. Roles inherit BB's provider/model picker.
2. Open **Orchestrate** in the sidebar and select a project. If the project has no board yet, click **Create Kanvas board**; this writes `kanvas.json`, installs the Kanvas skill files and creates `AGENTS.md` when missing.
3. Click **New goal**, describe the outcome (up to 600 characters) and optionally add a **Final verification command**, **Constraints / non-goals**, a **starting plan/spec** (up to 20,000 characters) and up to 5 text plan files (64 KB each, 128 KB total). If a pasted goal exceeds the short goal limit, the form offers to move the overflow into the starting plan/spec instead of silently truncating it. Starting material is fed to the planner as input to refine against the repo, never approved as-is. The dialog explains how done is defined: the shared Definition of Done applies automatically, while the planner drafts per-card acceptance criteria for your approval. Review the plan, annotate or comment on it, or **Edit inputs** to change the objective/constraints/material and re-plan; approved cards appear on the Kanvas board and the runner executes them one by one.
4. Follow progress in the Goal bar above the board: **Review plan**, **Pause/Resume**, **Retry blocked**, **Stop**, **Dismiss**.

The same flow is available from the CLI:

```sh
bb orchestrate goal "Add CSV export to reports" --doneWhen "npm test" --planInput "Reuse the reports exporter" --attachment notes.md
bb orchestrate goal-status
bb orchestrate goal-approve --planVersion <planVersion> --generation <planGeneration>
```

## How a workflow runs

Work enters the plugin two ways, sharing the same roles, stage bindings and Kanvas board:

- **Thread-origin delivery (`/orchestrate`)** — the thread running the bundled skill chooses a topology (preflight advice or one `run-config` decision-model call, with hard triggers and explicit human choices winning): **direct** (implement and check in the thread, no Run), **lite** (one read-only shape + plan workflow, deterministic plan lint) or **full** (shape → plan with an independent critic → one human question round → optional interface proposals and pick → plan-review gate). For lite/full the thread creates a planning Run, submits its plan with the current `planGeneration`/lane via `orchestrate_run_plan` (server lint rejects stale generations, lane mismatch and `auto` plans without commands), then waits for human approval in the Run bar. The plugin runner then owns workers, verification commands, board sync, retries, acceptance pauses and final checks; the orchestrator no longer spawns workers or edits `kanvas.json`. Lane changes while planning replan and bump `planGeneration`; once running the lane is locked. Read-only planning, interface, plan-review and review agents still run as BB Workflows; worker prompts carry the shared Definition of Done. Thread-origin Runs use `reviewPolicy: "lenses"` (worker records review evidence with `orchestrate_run_review`; missing/invalid evidence blocks after one retry; guarded protected files are restored before every spawn and after every settle) while board-origin Goals stay `commands-only`; approval checks the current `planVersion` + `planGeneration`, replacing a terminal Run marks old non-done cards `Superseded`, and terminal Runs are read-only. The Run bar shows lane, autonomy, planVersion, awaiting-review Accept/Reject (judged acceptance needs a citation comment) and `boardError`; provenance records whether config came from model advice, human override or defaults.
- **Board-origin Goal mode (same verified runner)** — one objective is decomposed by a `plan`-stage planner into Kanvas cards and checks (defaults: `lane: full`, `autonomy: auto`, `origin: board`; thread Runs and board Goals share one active-Run limit and record shape). The goal snapshots the shared Definition of Done at creation and appends it to the planner and worker prompts; the planner adds task-specific acceptance checks. `orchestrate_goal_packet` is a compact input adapter: it is converted through `normalizeRunPlan` into the same canonical `RunPlan` at submission and stored only as `plan` (`packet` stays nullable for legacy migration and is always written `null`). Submission (lint, `auto`→`supervised` downgrade, protected-path validation, `proposed` draft cards, markdown) and approval (strict CAS on the current `planVersion` + `planGeneration` for both origins, draft promotion or single materialization, snapshot, final checks from `plan`) run one shared pipeline; board Goals and thread Runs also share the worker brief (task contract, criteria, protected paths, previous-attempt feedback) and review enforcement is driven only by `reviewPolicy` (`lenses` enforced regardless of origin; board Goals default to `commands-only`). You review the plan in the plan dialog: annotate passages, leave a general comment, **Edit inputs** to change the outcome/constraints/starting material, request changes or approve. Request changes (with annotations, comment or edited inputs) marks old drafts `Superseded`, keeps the previous plan and sends the updated inputs to a fresh board planner or notifies a thread Run's origin with `plannerFeedback`, `previousPlanMarkdown` and the changed fields; saving a plan shows `proposed` draft cards on Kanvas, and approval promotes those cards, snapshots protected files and starts the verified runner. Ready cards run one at a time in worker threads. After each worker, the runner checks protected files, the card's `doneWhen` and every already-green card's `doneWhen`, retries the same worker once on failure, blocks after a second failure while independent cards continue, and runs final checks when all cards are green. Pause, resume, retry blocked, stop and dismiss are available from the Goal bar and CLI.

```mermaid
flowchart TB
  subgraph delivery ["Thread-origin Run (/orchestrate)"]
    Task([Task request]) --> Topology{"Preflight topology"}
    Topology -->|direct| Direct(["Implement and check in this thread"])
    Topology -->|lite| LitePlan["Read-only shape + plan workflow"] --> Submit
    Topology -->|full| Shape["Shape workflow"] --> Plan["Plan + independent critic workflow"] --> Ask["One human question round"]
    Ask --> Iface{"New interface direction?"}
    Iface -->|no| Gate
    Iface -->|yes| Pick["Interface options / human pick"] --> Gate
    Gate["Plan review gate<br/>lint always; fresh reviewer when risky"] -->|approved| Submit["orchestrate_run_plan<br/>normalize + lint -> RunPlan<br/>proposed drafts"]
    Gate -->|blocked| Fix["Fix or re-plan once"] --> Gate
  end

  subgraph goal ["Board Goal mode"]
    Objective([Goal objective + starting plan/spec/files]) --> Planner["Plan-stage planner"]
    Planner --> Packet["orchestrate_goal_packet<br/>adapter -> RunPlan"] --> SubmitGoal["Shared submit pipeline<br/>normalize + lint -> RunPlan<br/>proposed drafts"]
    Packet -->|request changes with annotations/comment/edited inputs| Planner
  end

  Submit --> Approve
  SubmitGoal --> Approve
  Approve["Human approves current planVersion<br/>+ planGeneration (strict CAS)"] --> Runner["Unified runner<br/>protected snapshot; promote or materialize cards"]
  Runner --> Worker["Worker per ready task<br/>plan contract brief + retry feedback"]
  Worker --> Checks{"Protected files intact?<br/>task + regression commands pass?<br/>review evidence when reviewPolicy=lenses?"}
  Checks -->|fail once: retry same worker| Worker
  Checks -->|fail twice: block card| Blocked["Card blocked<br/>independent cards continue"]
  Blocked --> Runner
  Checks -->|pass: card green| Accept{"supervised or judged?"}
  Accept -->|no| Runner
  Accept -->|yes| Review["Awaiting review in bar<br/>Accept needs citation when judged"] --> Runner
  Runner -->|all cards green| Final{"Final checks pass?"}
  Final -->|yes| Complete(["Run/Goal complete"])
  Final -->|no| Blocked
```

The interactive **plan review form** (`orchestrate_plan_review`, `bb orchestrate plan-review`) renders Markdown with Mermaid through [pele.run](https://pele.run) and returns a human verdict of approved, changes requested with comments/annotations, or cancelled; the Goal plan dialog embeds the same annotated reviewer and response controls with its own Close/Edit inputs/Approve & run actions. The delivery workflow's own plan gate is separate: deterministic `plan-lint.sh` always runs, and a fresh read-only plan-review workflow runs when the change is risky, large or interface-changing.

The Kanvas page can also start a ready card directly with **Run card**; it spawns a `worker`-stage thread with the Kanvas card brief, outside the Goal runner's deterministic verification loop.

Roles are reusable profiles, not steps. Stage bindings choose which role runs at each stage:

| Stage | Purpose |
|---|---|
| `shape` | Read-only shaping of scope, blocking questions, assumptions, criteria and interface brief. |
| `plan` | Read-only task map and plan, with an independent critic in the full workflow. |
| `interface` | Only when needed: interface direction options for the human to pick. |
| `plan-review` | Deterministic lint, plus a fresh plan reviewer for risky/large/interface changes. |
| `worker` | Spawned implementation thread; runs checks and starts review. |
| `review` | Fresh review lenses on the worker's change, with finding verification and acceptance checks. |
| `verify` | Confirm evidence and close the task. |

A role marked **inherit** uses the orchestrating thread's provider, model and reasoning at spawn time. Roles, stage bindings and watched threads are edited in **Settings → Plugins → Orchestrate → Flow**; they are saved in plugin storage. The bundled `orchestrate` skill is the single `/orchestrate` command and documents the full delivery workflow and its lite lane; typing `/orchestrate` in the composer attaches the skill command mention (providers with deferred skills such as Pi expand it as `/skill:orchestrate` instead of sending raw text). `references/plugin.md` in that skill holds the direct plugin/CLI reference.

## Goal mode

Goal mode is the fastest path from a one-line objective to verified work:

- A `plan`-stage thread reads the project and calls `orchestrate_goal_packet` with cards (`key`, `title`, `desc`, `deps`, `doneWhen`), `protectedPaths`, optional `verifyDone` checks and notes. New goals may carry a starting plan/spec and text attachments; the planner receives them in its prompt as material to verify and refine against the repo (preserving stated requirements and noting conflicts or gaps), not as an approved plan. The shared Definition of Done is appended automatically; its snapshot lives on the goal so later settings edits do not change a running goal.
- When the packet is saved, draft cards appear immediately in `kanvas.json` under a `Goal: <objective>` group in `proposed` state (never runnable, never `yolo`) so the human can inspect the plan on the board before execution; requesting changes marks old drafts `Superseded` (with a note) and spawns a fresh planner with your annotations, general comment, any edited inputs and the previous plan.
- Approval promotes the same draft card IDs to `todo`, maps dependencies, marks leaf cards `yolo: true` (board origin) and starts the runner; it re-verifies each draft card still exists instead of materializing duplicates. Goal state lives in plugin storage keyed by Run id under `runs` (legacy `goals` records migrate on load with malformed data preserved in `runs_backup` (and `goals_backup` when both keys are corrupt)).
- Ready cards run sequentially as `worker`-stage threads. After each worker finishes, the runner checks protected files, runs the card's `doneWhen` command and reruns the `doneWhen` of every already-green card (regression), all from the project root via BB's host terminal API.
- A failed attempt retries the same worker once. A second failure marks the card blocked with the failure note and a question; independent cards continue. **Retry blocked** resets blocked cards and resumes; marking a blocked card Done on the Kanvas board accepts the fix, turns the card green and resumes a blocked goal through final checks.
- Once every card is green, final checks (`doneWhen` plus `verifyDone`) run. **Pause** stops the current worker and returns the card to pending; **Resume** starts a fresh attempt; **Stop** cancels the goal; **Dismiss** clears a finished/failed/cancelled goal.
- After a plugin restart, a running worker becomes paused (the stale thread is stopped) and can be resumed. A planner that never started is respawned; an idle, errored, archived or deleted planner fails fast instead of leaving the goal stuck in planning.

**Protected files** must be explicit regular files (no globs or directories) of at most 200 KB. `kanvas.json` itself cannot be protected. A modified protected file is restored to its approved baseline and fails the attempt; a protected path that did not exist at approval is removed if a worker creates it.

## Plan review

`orchestrate_plan_review({plan, title?})` opens a pending form in the thread composer. The human reads Markdown with Mermaid diagrams rendered locally by [pele.run](https://pele.run); diagrams are display-only and never anchorable.

Selecting text in the rendered plan with mouse or touch (or acting on an existing browser selection) opens an annotation composer beside the selection, clamped inside the visual viewport; saving the note highlights that range with a numbered marker (markers are numbered in annotation order, renumbered on removal, and carry accessible names). Selections shorter than 3 or longer than 1000 characters, outside the plan, inside a Mermaid diagram or crossing a diagram boundary are ignored. At most 20 annotations can be saved per review; a further save is refused with a visible message while existing annotations stay. Clicking a highlight, a numbered marker or a summary entry (or Enter/Space on a marker/entry) edits or removes that annotation; selecting an already-annotated exact range opens it instead of duplicating.

Once at least one annotation exists, a compact `Annotations (N)` count toggle appears; a fresh review has no annotation summary region. The collapsible summary opens on demand as an overlay over the plan and never reserves or narrows plan width. The optional **General comment** field sits in the bottom action area beside **Cancel**, **Request changes** and **Approve plan**; **Request changes** requires at least one annotation or a general comment. At compact widths the composer and editor stay clamped inside the visual viewport and the summary docks inside the plan area; saved annotations, markers, the summary, the general comment and verdict actions are fully keyboard operable with distinct accessible names, focus rings and non-colour numbered markers. **Maximize** opens a full-screen dialog; Esc closes the open inline editor first, then an open summary, then restores a maximized review, and any verdict closes the overlay and returns the result to the agent so work does not start without approval.

The submitted payload keeps the unchanged top-level shape `{verdict, annotations, comment}`: **Approve plan** submits `{verdict: "approved"}` and **Request changes** submits `{verdict: "changes_requested", annotations, comment?}`. Each annotation keeps `quote` and `note` and may carry an additive, optional, bounded locator — `occurrence` (non-negative index among identical occurrences of the quote in the flattened plan text) plus `prefix`/`suffix` context of at most 60 characters — so the planner can tell repeated quotes apart. The locator is advisory and never changes acceptance; legacy `{quote, note}` annotations remain valid, and client-only ids and ranges are never serialized. The 3-character minimum applies to composer selections; the wire accepts any non-empty `quote` up to 1000 characters, and an empty general comment is treated as absent.

The Goal plan dialog embeds the same annotated reviewer (`AnnotatedPlan`) and response controls (`PlanReviewResponse`): select text to annotate, add a general comment, or open **Edit inputs** to revise the objective, final verification command, constraints, starting plan/spec or attachments. Saving edited inputs re-plans and carries any existing annotations/comment (the edit panel says how many); **Request changes** sends annotations, comment and edited inputs back to a fresh planner for board Goals or to the origin thread for thread Runs, keeps the previous plan, and increments `planGeneration`; annotations/comment alone also work, and edited inputs alone work without a comment. Approving promotes the already-visible `proposed` draft cards and starts the runner. `bb orchestrate plan-review --plan <markdown>` exercises the same form from the CLI. The inline-comments marketplace plugin is neither required nor installed; the flow is in-house with no added dependency.

## Kanvas board

The **Kanvas** page serves the selected project's `kanvas.json` (or the folder set in `kanvasBoardPath`) through host-aware BB file routes. It long-polls a watcher that reports board changes instead of re-reading every second. The toolbar lists ready `todo` cards (unmet dependencies excluded); **Run card** spawns a `worker`-stage thread for that card and records its `kanvasCardId`.

When the project has no board, **Create Kanvas board** writes the standard template and installs `.agents/skills/kanvas/{kanvas.py,kanvas.html,SKILL.md}` plus `.claude/skills/kanvas/SKILL.md`; it creates `AGENTS.md` only when missing and never overwrites existing files. Commit `kanvas.json` and `.agents/` as [Kanvas](https://github.com/XMihura/Kanvas) recommends.

**Project scope:** the project selector also offers **All projects**, a read-only overview across every project's active Kanvas cards (Needs you, Ready, Running, Blocked). Its **Needs you** queue flattens every project's waiting items — proposed/review cards, Goal plans awaiting approval or acceptance review, and pending coordinator proposals — oldest first with waited time and project names, projecting the same queue on each project card; **Needs you** filters to that queue alone. From there, **Run** spawns a ready card in its own project; clicking a project/task or **Open board** switches back to single-project editing. Project-scoped toolbar actions (Digest, Coordinator, New goal/active status, Run card) appear only in single-project mode; Flow configuration is global and labeled as such. The Coordinator button shows the number of pending proposals (for example `Coordinator · 2`). The Orchestrate sidebar entry shows a badge counting the cross-project Needs you queue (amber while a plan or Goal awaits approval), and the thread whose plan awaits approval gets a **Plan approval** row in the thread list when metadata rows are enabled. Saving a plan that waits for approval also sends a bb notification on the channels enabled in the `push-notifications` plugin.

### Coordinator schedules

Orchestrate has no built-in timer or scheduler of its own; coordinator runs are on demand. Recurring check-ins use BB Automations (the single scheduler/CRUD UI), calling the existing CLI from a script automation. The Coordinator dialog manages these schedules inline: **Add check-in** edits the name, five-field cron, timezone and prompt (prefilled with `0 9 * * *` and the browser timezone), previews the human-readable cadence and exact automation script, and calls `bb automation create`; the stored record carries the automation id, name, cron, timezone and prompt per project. A project can have up to 10 check-ins (different cadences/prompts, each its own BB automation), and every check-in lists its schedule and prompt with **Exact script** visible in the dialog. **Edit** patches the existing automation through `bb automation update` (keeping its id), and **Remove** asks for a second confirming click and then deletes it through `bb automation delete`. A "not found" delete or update clears the stale local record and tells the user. All check-ins message the project's single coordinator thread. Each check-in carries an optional automation policy: **Auto-create Goals** (off by default) lets the coordinator create proposed Goals immediately instead of queueing them; **Auto-approve the planner's first plan** (requires auto-create) approves that Goal's first plan automatically so workers start without waiting for plan approval; and **Autonomy** (`auto` or `supervised`, default `auto`) controls acceptance of auto-created Goals. Cards always wait for human approval. The policy is passed to each check-in run as `bb orchestrate coordinator ... --autoCreateGoals [--autoApprovePlan] [--autonomy auto|supervised]`; the prompt carries a short-lived per-run policy token accepted only by `orchestrate_propose` for that project and coordinator thread; it is revoked when the next coordinator message starts, when the coordinator thread settles, or after 10 minutes. Approving a Goal proposal by hand allows picking `auto`/`supervised` autonomy.

The same automation can be created manually:

```sh
bb automation create --project <project-id> --name "Coordinator check-in" \
  --cron "0 9 * * 1-5" --timezone America/Sao_Paulo \
  --script 'bb orchestrate coordinator --project "$BB_PROJECT_ID" --message "Review project status and propose next steps."' \
  --interpreter bash --working-directory project --json
```

Each tick seeds the fresh digest/current state into the project coordinator thread (reusing it when available) and prints the thread id. Bind a role to the `coordinator` stage first; the Kanvas toolbar shows **Set up coordinator** and links to Flow when it is unbound. The automation script embeds the project id and the check-in's prompt (default `Review the project status and propose the next steps.`). An agent automation can alternatively re-prompt the stored coordinator thread directly, but the CLI path refreshes the project state and digest on every run.

## Team routing, escalation and follow-ups

- **Plan-time composition:** the plan prompts list the configured task kinds (and `bb orchestrate routes --json` exposes them), and the planner may set a task's `kind`; a kind with no configured route is rejected at plan submission. The runner spawns the card in the stage bound to that kind's route, so role, provider, model and reasoning come from the stage binding; the built-in `ui` lens runs per the route's `uiLens` policy (`auto` follows the task's `ui` flag, `always`/`never` override it; it also adds the UI interface brief), the route's `lenses` add custom review lenses beyond the baseline correctness + standards lenses, and optional `reviewStage`/`verifyStage`/`acceptanceStage` replace the `review`, `verify` and `acceptance` bindings for that kind's review workflow. A bound stage's role instructions are appended to the workflow prompts for review, verification and acceptance as well as worker spawns, so a custom stage can carry its own extra prompt guidance. Routes may point only at bound stages; unbinding a stage referenced by a route is rejected, and a route whose stage is missing at runtime blocks the card instead of silently spawning another role.
- **Failure-triggered escalation:** when a card fails verification and another attempt is allowed, the retry re-spawns as a fresh thread in the route's explicit `escalateStage` (bound; no implicit fallback stage) even when `freshWorkerContext` is off. The card records `teamEscalations` (`attempt`, `fromStage`, `toStage`, `trigger: "failed-verification"`) and an `attemptsLog` (up to 4 entries: attempt, stage/role/provider/model/reasoning, outcome `passed`/`failed`/`rejected`, duration and time).
- **Capability ledger:** each verified attempt records kind/stage/role/model/reasoning, pass/fail, human rejection, escalation and duration under plugin storage (`capability-ledger:v1`, capped at 200 rows). The **Capability ledger** panel in Settings → Plugins → Orchestrate → Flow shows pass/fail/rejection per kind/stage/role/model, escalations and average duration, and can be cleared; the Team tab shows the stage's observed summary beside each route. Token cost is not exposed by the provider gateway, so this is the cost proxy; it never changes routing automatically.
- **Human-gated follow-ups:** `bb orchestrate followups [<runId>]` (RPC `run_followups`) and the Run bar **Propose follow-ups** button turn review backlog findings, blocked cards and a blocked/failed run's error (when no card is blocked) into `proposed` cards in a `Follow-ups <runId>` Kanvas group. Descriptions carry a deterministic marker, so repeating discovery never duplicates; nothing runs until a human approves on the board.

## Watchdog

The watchdog is passive and event-driven. When a watched thread settles with no assistant output, it sends the configured `resumePrompt` up to `maxResumeAttempts`; at the cap it stops tracking and notifies the parent once. Tracked threads appear in the Flow settings tab and in `bb orchestrate watch`; `bb orchestrate watch-clear` clears tracking.

## Settings and prompts

Open **Settings → Plugins → Orchestrate**. The configuration screen is grouped into tabs instead of one long form:

- **General** — watchdog enable, max resume attempts and optional `kanvasBoardPath`.
- **Team** — task-kind routing rows (kind → worker stage, UI lens policy Auto/Always/Never, extra custom review lenses, escalation/review/verify/acceptance stages), each with the stage's observed ledger line and inline validation; plus a **Review lenses** section listing the built-in lenses (correctness + standards always run; ui follows the route policy; their prompts are editable in Prompts → Review) and a custom lens editor (name + prompt) whose lenses become selectable on routes. The tab also has the follow-up discovery toggle. Task kinds and routes are listed by `bb orchestrate routes`, custom lens definitions by `bb orchestrate lenses`. Extra stages such as `worker-ui` are added and bound in the **Flow** settings tab's **Custom stages** section (or with `bb orchestrate stage-set <stage> <role>`), then referenced by routes; a stage's role instructions shape the workflow step bound to it.
- **Flow** — the pipeline (both lanes in execution order, each stage with its bound role and inline role selector), the Roles editor (provider/model/reasoning, inherit checkbox, extra instructions), the capability ledger, Auto-follow (POC) policy and the Watchdog watched-thread list. Extra stages such as `worker-ui` are added and bound under **Custom stages** here.
- **Decision model** — endpoint, model, API key, confidence threshold, composer gate, lane/autonomy inference toggle (visible with the gate; editable when the model is configured), suggestion throttle and extra decision instructions, plus connection status and **Test decision model**.
- **Prompts** — subtabs for **Goal & Kanban**, **Workflow** and **Review**, with one editable textarea per prompt and a **Reset to default** button on each.

Every reset button asks for confirmation first. **Reset all** (confirmed) restores every setting and prompt to the built-in defaults and removes the stored Decision API key.

| Setting | Purpose |
|---|---|
| `watchdogEnabled` | Enable or disable silent-turn recovery. |
| `taskRoutes` | Task-kind routes: `{ kind, stage, lenses, uiLens, escalateStage, reviewStage, verifyStage, acceptanceStage }`; a matching kind spawns its worker in `stage`, runs the built-in `ui` lens per `uiLens` (`auto` follows the task's `ui` flag; `always`/`never` override; legacy `lenses: ["ui"]` migrates to `always`), adds the named custom review lenses beyond correctness + standards, retries in `escalateStage` after a failed verification, and runs review/verify/acceptance through the optional routed stages. Every referenced stage and custom lens must be configured. Advisory-only ledger never edits these. |
| `reviewLenses` | Custom review lenses available to routes: `[{ name, prompt }]` (lowercase slug max 32 chars, prompt 10–6000 chars, up to 8). Built-in correctness, standards and ui lenses ship installed and their prompts are editable under Prompts → Review; custom lens names may not reuse them. A custom lens runs as its own fresh reviewer and its verified findings follow the normal review verdict/backlog rules. |
| `discoverFollowUps` | When true, finished/blocked Runs propose follow-up cards for review backlog items, blocked cards and a run-level error (when no card is blocked) on Kanvas (`proposed`, human approves; default `false`). |
| `maxResumeAttempts` | Max times the watchdog nudges one thread (default `2`). |
| `resumePrompt` | Message sent to a thread whose turn ended with no output. |
| `kanvasBoardPath` | Optional folder holding `kanvas.json`; leave empty to use the selected project's source folder. |
| `definitionOfDone` | Shared Definition of Done baseline appended to Goal planner and Run/Goal worker prompts, Kanvas run-card prompts and read by `/orchestrate`. Leave empty to use the built-in default. |
| `decisionBaseUrl` | Optional System One endpoint base URL (default `https://api.typesafe.ai/v1`). |
| `decisionModel` | Decision model id (default `jev-latest`). |
| `decisionApiKey` | Secret bearer token; leave empty to disable all decision checks. |
| `decisionThreshold` | Confidence threshold for a decision to count as confident (default `0.7`). |
| `decisionDetectorEnabled` | Enable the composer detector: checks explicit `/orchestrate` prompts before sending and suggests Orchestrate on other drafts (default `true`; only runs when configured). |
| `decisionDebounceMs` | Pause after typing stops before a composer check (default `3000`; system minimum `150`, maximum `5000`). |
| `decisionSuggestionThrottleMs` | Minimum interval between suggested Orchestrate prompts in one composer (default `15000`; system minimum `3000`, maximum `120000`; at most one request in flight). |
| `decisionInstructions` | Extra instructions appended to every Orchestrate decision. |

Prompt placeholders are validated on save for the goal/Kanban templates; templates missing a required placeholder (or using an unknown one) are rejected:

- `goalPlannerPrompt` — board Goal planner: `{{objective}}`, `{{doneWhen}}`, `{{limits}}`, `{{projectRoot}}`, `{{goalId}}`, `{{feedback}}`
- `goalWorkerPrompt` — shared Run/Goal worker: `{{cardId}}`, `{{cardTitle}}`, `{{cardDesc}}`, `{{doneWhen}}`, `{{objective}}`, `{{projectRoot}}`, `{{protectedPaths}}`
- `goalRetryPrompt` — shared Run/Goal retry: `{{cardId}}`, `{{cardTitle}}`, `{{attempt}}`, `{{maxAttempts}}`, `{{failure}}`
- `kanvasCardPrompt` — `{{cardId}}`, `{{cardTitle}}`, `{{boardPath}}`, `{{kanvas}}`, `{{script}}`, `{{fallbackScript}}`
- `coordinatorPrompt` — static coordinator instructions (no placeholders); project id, board path, digest, current state (active goals, board counts, ready/in-progress/proposed/blocked cards, pending proposals) and the human direction are appended by the plugin

Workflow prompt settings are passed to the workflow scripts through `bb orchestrate prompts --json` on every invocation (the scripts fall back to their built-in defaults if the CLI is unavailable):

- **Workflow:** `shapePrompt`, `planPrompt`, `planCritiquePrompt`, `litePlanPrompt`, `interfaceProposalPrompt`, `interfaceHybridPrompt`, `interfaceContrastPrompt`, `planReviewPrompt`
- **Review:** `reviewCorrectnessPrompt`, `reviewStandardsPrompt`, `reviewUiPrompt`, `reviewVerifyPrompt`, `reviewAcceptancePrompt`

Role instructions stay with each role in the **Flow** settings tab and are saved in plugin storage; they are not duplicated as global settings. An empty prompt field falls back to its built-in default; use **Reset to default** to restore the field with confirmation.

## Optional decision model

Leave **Decision API key** empty (the default) and Orchestrate never contacts a decision endpoint. With a key configured, Orchestrate uses the same System One API and settings shape as Project Router and adds advisory checks:

- **Composer detector** (`decisionDetectorEnabled`, on by default): after a pause without typing (the composer toggle ring fills during the wait, then spins while the call is in flight, and the banner distinguishes waiting from awaiting the answer), checks explicit `/orchestrate` or clear orchestrate-intent prompts and drafts without a mention. Sending is never blocked while a check waits or runs; you can submit at any time. For explicit prompts, if the model confidently recommends a direct change, the banner says so and offers **Use Orchestrate anyway** (honored) or **Send directly** (removes the invocation from the draft); pressing send keeps the prompt as typed. Otherwise the prompt sends unchanged. A **Send without checking** button is available while a check is pending; errors never block sending. Drafts that do not mention Orchestrate (and do not start with another slash command) get an advisory **Use Orchestrate** (adds the invocation and sends) or **Send as is** card when the model is confident it fits; this never blocks sending and errors stay silent.
- **Composer toggle:** the Workflow icon in the composer action row shows whether the detector is on (configured model and detector enabled). Its ring fills over the waiting delay (debounce or suggestion throttle) and spins while the call is in flight. The tooltip separates the toggle state/action from a **Now** block describing the active wait, throttle cooldown or in-flight request. Clicking mutes or unmutes it for that composer only, in memory; it is disabled when the model is not set up or the detector is off in settings.
- **Goal dialogs:** the new-goal dialog shows a debounced `goal` / `orchestrate` / `direct` hint; the goal plan review shows `looks_ready` / `needs_attention`. Both are advisory only — Create and Approve & run are never blocked.
- **Skill, tool and CLI:** `bb orchestrate decide <invocation|preflight|plan-review|goal|goal-plan> <subject> [--context <text>] [--json]` and `orchestrate_decide` return choice, confidence, probabilities, model and latency; `bb orchestrate decide-check [--json]` tests the connection. In `/orchestrate`, preflight is a separate advisory call before topology is chosen; the plan-review call is only an extra trigger. Hard triggers and explicit human choices always win. Timing is configurable with `decisionDebounceMs` and `decisionSuggestionThrottleMs`; the system enforces minimums and the composer allows at most one proactive request in flight, trailing the latest text.
- **Errors:** API key rejected, quota/rate limit, timeout, unreachable endpoint, invalid response and setup problems map to plain-language titles and hints with Retry / Open settings. `status:"error"` (including `setup`) means continue without the model.

When configured with the detector on, advisory checks send the prompt, goal fields, or a plan excerpt to the configured endpoint. **Settings → Plugins → Orchestrate → Decision model** shows connection status and a **Test decision model** button; check the **Settings and prompts** table above for the keys. That tab explains why the endpoint/model/key are explicit: BB's provider/model picker configures agent execution models, not System One classifier endpoints, so **Test decision model** is what verifies the configured model is a decision model and gives friendly next steps when it is not.

## CLI and agent tools

CLI (`bb orchestrate <command>`):

```
roles, stages, stage-set, role-set, role-remove, spawn, watch, watch-clear,
routes, lenses, ledger, followups,
dod, prompts, topology, plan-review, goal, goal-status, goal-approve, goal-request-changes,
goal-pause, goal-resume, goal-stop, goal-retry-blocked, goal-clear,
coordinator, intake, digest,
run, preflight-advice, decide, decide-check
```

Goal commands accept `--project <id>` (overrides the invoking project) and most support `--json`; `goal` also accepts `--doneWhen <final verification command>` and `--limits <constraints / non-goals>`; `decide` accepts `--context <text>` and `--json`. `run create "<objective>" [--lane lite|full] [--autonomy supervised|auto] [--doneWhen <cmd>] [--limits <text>] [--provenance-file <json>]` starts a thread-origin Run from the CLI (the fallback when deferred plugin tools cannot be loaded) and `run submit <runId> --plan-file <json>` submits its plan. `dod` prints the shared Definition of Done; `topology [direct|lite|full]` reads or sets the current thread's header badge.

Agent tools: `orchestrate_roles`, `orchestrate_stage`, `orchestrate_spawn`, `orchestrate_watch`, `orchestrate_dod`, `orchestrate_topology`, `orchestrate_plan_review`, `orchestrate_decide`, `orchestrate_preflight_advice`, `orchestrate_run`, `orchestrate_run_plan`, `orchestrate_run_review`, `orchestrate_goal`, `orchestrate_goal_packet`, `orchestrate_coordinator`, `orchestrate_propose`, `orchestrate_intake`, `orchestrate_digest`.

## Development

```sh
npm install
./node_modules/.bin/tsc --noEmit
node --test test/*.test.mjs
bb plugin build
bb plugin reload orchestrate
```

`components/ui/` is vendored shadcn-style source owned by this plugin. React and BB-shimmed packages are provided by the BB app at runtime; keep shimmed packages in `devDependencies` and build-only runtime packages in `dependencies`. `bb plugin build` writes `dist/`; commit or publish the built artifacts for installs.

For the marketplace listing, run `bb plugin publish --check`; listing fields (`bb.description`, `bbMarketplace`, `keywords`, `PLUGIN_OVERVIEW.md`) are read from the release tag.
