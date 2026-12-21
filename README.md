# Orchestrate

Orchestrate multi-stage work in BB with configurable roles, stage bindings, human-reviewed plans, a Kanvas board and a goal runner that proves every card with real checks before moving on.

It integrates [Kanvas](https://github.com/XMihura/Kanvas) for the board and card workflow and [pele.run](https://pele.run) for local Mermaid rendering.

## Capabilities

- **Roles and stage bindings** — reusable role profiles (provider, model, reasoning, instructions) bound to `shape`, `plan`, `interface`, `plan-review`, `worker`, `review` and `verify` (or custom stages); an `inherit` role follows the orchestrating thread's model tuple.
- **End-to-end delivery workflow** — one plugin skill, `/orchestrate`, covers direct plugin work and the full delivery loop: topology choice (direct / lite / full), shape, plan, one human question round, interface direction, plan review, delegated workers, fresh review and evidence-based verification. The chosen topology shows as a badge in the thread header with its expected steps; the human can change it there and the orchestrator is notified. A configured decision model is consulted in a separate advisory preflight step.
- **Plan review with comments and approval** — an in-thread form with Markdown and Mermaid rendered locally by [pele.run](https://pele.run); Mermaid diagrams are display-only. Select text in the rendered plan, write a note in the composer beside the selection and save to get a highlighted range with a numbered marker (20-per-review cap; selections outside the plan, inside a Mermaid diagram or shorter than 3 characters create nothing). Click a highlight, a numbered marker or a summary entry (or Enter/Space on a marker/entry) to edit or remove that annotation. The annotation count toggle and collapsible summary appear only once annotations exist and open on demand as an overlay that never reserves plan width. Leave a general comment beside the verdict actions, then **Approve plan**, **Request changes** or **Cancel**. The form works at phone widths with the composer clamped to the visual viewport and every annotation control keyboard reachable with accessible names and focus rings. Maximize opens a full-screen dialog; Esc closes the open editor first, then the summary, then restores maximize; any verdict closes it and returns the result to the agent. No marketplace plugin or extra dependency is required (the inline-comments plugin is neither installed nor required), and the Goal plan dialog remains display-only.
- **Goal mode with verified runner** — one objective becomes a planner-produced, human-approved plan and Kanvas cards that run in dependency order; each card is verified by shell checks on the project host, regressions are rechecked, protected files are guarded, failures retry once and block honestly, and independent cards continue. Pause, resume, retry blocked, stop and dismiss from the Goal bar. Goals reuse the bound `plan`/`worker` stages and the same shared Definition of Done as `/orchestrate`; the planner adds goal-specific acceptance criteria on top.
- **Kanvas board** — view the project's `kanvas.json`, create a board when missing, see ready cards and **Run card** with one click; Goal cards and notes are written back in Kanvas's canonical format.
- **Watchdog** — passively resumes watched threads that stop silently, stops tracking at the cap and notifies the parent.
- **Shared Definition of Done and configurable prompts** — one project baseline (editable in settings, with a built-in default) applies to goal planning, goal workers, Kanvas run-card workers and `/orchestrate`; task-specific acceptance criteria add to it. Goal/Kanban prompts (validated placeholders), workflow and review-lens prompts, and the watchdog `resumePrompt` are grouped under **Settings → Plugins → Orchestrate → Orchestrate settings**, each resettable to its default with confirmation plus a confirmed **Reset all**. Role instructions stay per role.
- **CLI and agent tools** — the full flow is scriptable and available to other agents through `bb orchestrate ...` and the `orchestrate_*` tools.
- **Optional decision model** — connect the same System One decision endpoint Project Router uses to add advisory checks: the composer asks before sending a `/orchestrate` prompt that looks like a direct change, Goal dialogs show fit/plan hints, and `bb orchestrate decide` / `orchestrate_decide` expose preflight and plan-review signals. Composer checks use a configurable debounce (system minimum 150 ms); proactive suggestions add a configurable throttle (system minimum 3000 ms) and at most one request in flight. Without an API key Orchestrate behaves exactly as before; errors show Retry/Open settings and never block work.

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

1. Open **Orchestrate** in the sidebar and select a project.
2. In the **Flow** tab, create at least a `planning` and a `worker` role and bind them to the `plan` and `worker` stages. Roles inherit BB's provider/model picker.
3. Switch to **Kanvas**. If the project has no board yet, click **Create Kanvas board**; this writes `kanvas.json`, installs the Kanvas skill files and creates `AGENTS.md` when missing.
4. Click **New goal**, describe the outcome, optionally add a **Final verification command** and **Constraints / non-goals**. The dialog explains how done is defined: the shared Definition of Done applies automatically, while the planner drafts per-card acceptance criteria for your approval. Review the plan, comment or approve; approved cards appear on the Kanvas board and the runner executes them one by one.
5. Follow progress in the Goal bar above the board: **Review plan**, **Pause/Resume**, **Retry blocked**, **Stop**, **Dismiss**.

The same flow is available from the CLI:

```sh
bb orchestrate goal "Add CSV export to reports" --doneWhen "npm test"
bb orchestrate goal-status
bb orchestrate goal-approve
```

## How a workflow runs

Work enters the plugin two ways, sharing the same roles, stage bindings and Kanvas board:

- **Thread-owned delivery (`/orchestrate`)** — the thread running the bundled skill owns the task. Preflight picks a topology: **direct** (implement and check in the thread), **lite** (one read-only shape + plan workflow, deterministic plan lint, one worker, batched review) or **full** (shape → plan with an independent critic → one human question round → optional interface proposals and pick → plan-review gate → one worker per task → fresh review → verify and close). When a decision model is configured, preflight calls it once as a separate advisory step; hard triggers and explicit human choices still win. The chosen lane is published to the thread header badge, which shows the expected steps and lets the human switch lanes mid-run (the orchestrator receives a message). The shared Definition of Done is passed to planning, every worker brief and acceptance review, and task-specific criteria add to it. Read-only planning, interface, plan-review and review agents run as BB Workflows at the resolved stage tuple; workers are spawned BB threads at the `worker` stage. The orchestrator thread owns the human decisions and final evidence verification, and does not edit project files.
- **Goal mode (verified runner)** — one objective is decomposed by a `plan`-stage planner into Kanvas cards and checks. The goal snapshots the shared Definition of Done at creation and appends it to the planner and worker prompts; the planner adds task-specific acceptance checks. You comment on or approve the plan in the plan dialog; approval materializes the cards, snapshots protected files and starts the verified runner. Ready cards run one at a time in worker threads. After each worker, the runner checks protected files, the card's `doneWhen` and every already-green card's `doneWhen`, retries the same worker once on failure, blocks after a second failure while independent cards continue, and runs final checks when all cards are green. Pause, resume, retry blocked, stop and dismiss are available from the Goal bar and CLI.

```mermaid
flowchart TB
  subgraph delivery ["Thread-owned delivery (/orchestrate)"]
    Task([Task request]) --> Topology{"Preflight topology"}
    Topology -->|direct| Direct(["Implement and check in this thread"])
    Topology -->|lite| LitePlan["Read-only shape + plan workflow"] --> Lint["Deterministic plan lint"] --> Worker
    Topology -->|full| Shape["Shape workflow"] --> Plan["Plan + independent critic workflow"] --> Ask["One human question round"]
    Ask --> Iface{"New interface direction?"}
    Iface -->|no| Gate
    Iface -->|yes| Pick["Interface options / human pick"] --> Gate
    Gate["Plan review gate<br/>lint always; fresh reviewer when risky"] -->|approved| Worker["Worker thread per task"]
    Gate -->|blocked| Fix["Fix or re-plan once"] --> Gate
    Worker --> Review["Fresh review workflows in worker<br/>correctness / standards / UI"]
    Review -->|findings| Worker
    Review -->|clean| Close(["Orchestrator verifies evidence<br/>and closes"])
  end

  subgraph goal ["Goal mode (verified runner)"]
    Objective([Goal objective]) --> Planner["Plan-stage planner"]
    Planner --> GoalPlan["Goal plan dialog<br/>Mermaid rendered by pele.run<br/>comments / request changes / approve"]
    GoalPlan -->|request changes| Planner
    GoalPlan -->|approve and run| Cards["Materialize Kanvas cards<br/>snapshot protected files"]
    Cards --> Scheduler{"Runner picks next card"}
    Scheduler -->|ready card| CardWorker["Worker thread for one card"]
    Scheduler -->|no ready card, blocked card remains| GoalBlocked([Goal blocked])
    Scheduler -->|no ready card, all cards green| Final{"Final checks<br/>goal doneWhen + verifyDone pass?"}
    CardWorker --> Checks{"Protected files intact?<br/>doneWhen + regression checks pass?"}
    Checks -->|fail once: retry same worker| CardWorker
    Checks -->|fail twice: block card| Blocked["Block card<br/>independent cards continue"]
    Blocked --> Scheduler
    Checks -->|pass| Green["Card green"] --> Scheduler
    Final -->|yes| Complete([Goal complete])
    Final -->|no| GoalBlocked
    GoalBlocked -->|retry blocked| Scheduler
  end
```

The interactive **plan review form** (`orchestrate_plan_review`, `bb orchestrate plan-review`) renders Markdown with Mermaid through [pele.run](https://pele.run) and returns a human verdict of approved, changes requested with comments/annotations, or cancelled; the Goal plan dialog uses the same renderer for display only (no inline annotations). The delivery workflow's own plan gate is separate: deterministic `plan-lint.sh` always runs, and a fresh read-only plan-review workflow runs when the change is risky, large or interface-changing.

The Kanvas tab can also start a ready card directly with **Run card**; it spawns a `worker`-stage thread with the Kanvas card brief, outside the Goal runner's deterministic verification loop.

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

A role marked **inherit** uses the orchestrating thread's provider, model and reasoning at spawn time. Roles, stage bindings and watched threads are edited in the **Flow** tab; they are saved in plugin storage. The bundled `orchestrate` skill is the single `/orchestrate` command and documents the full delivery workflow and its lite lane; `references/plugin.md` in that skill holds the direct plugin/CLI reference.

## Goal mode

Goal mode is the fastest path from a one-line objective to verified work:

- A `plan`-stage thread reads the project and calls `orchestrate_goal_packet` with cards (`key`, `title`, `desc`, `deps`, `doneWhen`), `protectedPaths`, optional `verifyDone` checks and notes. The shared Definition of Done is appended automatically; its snapshot lives on the goal so later settings edits do not change a running goal.
- The plan opens in the review dialog (the same Markdown/Mermaid renderer as plan review), showing the shared Definition of Done baseline and the acceptance criteria/cards generated for this goal. Request changes spawns a fresh planner with your comment and the previous plan; approve starts the runner.
- Approval materializes cards into `kanvas.json` under a `Goal: <objective>` group, with dependencies mapped and leaf cards marked `yolo: true`. Goal state lives in plugin storage under `goals`.
- Ready cards run sequentially as `worker`-stage threads. After each worker finishes, the runner checks protected files, runs the card's `doneWhen` command and reruns the `doneWhen` of every already-green card (regression), all from the project root via BB's host terminal API.
- A failed attempt retries the same worker once. A second failure marks the card blocked with the failure note and a question; independent cards continue. **Retry blocked** resets blocked cards and resumes.
- Once every card is green, final checks (`doneWhen` plus `verifyDone`) run. **Pause** stops the current worker and returns the card to pending; **Resume** starts a fresh attempt; **Stop** cancels the goal; **Dismiss** clears a finished/failed/cancelled goal.
- After a plugin restart, a running worker becomes paused (the stale thread is stopped) and can be resumed. A planner that never started is respawned; an idle, errored, archived or deleted planner fails fast instead of leaving the goal stuck in planning.

**Protected files** must be explicit regular files (no globs or directories) of at most 200 KB. `kanvas.json` itself cannot be protected. A modified protected file is restored to its approved baseline and fails the attempt; a protected path that did not exist at approval is removed if a worker creates it.

## Plan review

`orchestrate_plan_review({plan, title?})` opens a pending form in the thread composer. The human reads Markdown with Mermaid diagrams rendered locally by [pele.run](https://pele.run); diagrams are display-only and never anchorable.

Selecting text in the rendered plan with mouse or touch (or acting on an existing browser selection) opens an annotation composer beside the selection, clamped inside the visual viewport; saving the note highlights that range with a numbered marker (markers are numbered in annotation order, renumbered on removal, and carry accessible names). Selections shorter than 3 or longer than 1000 characters, outside the plan, inside a Mermaid diagram or crossing a diagram boundary are ignored. At most 20 annotations can be saved per review; a further save is refused with a visible message while existing annotations stay. Clicking a highlight, a numbered marker or a summary entry (or Enter/Space on a marker/entry) edits or removes that annotation; selecting an already-annotated exact range opens it instead of duplicating.

Once at least one annotation exists, a compact `Annotations (N)` count toggle appears; a fresh review has no annotation summary region. The collapsible summary opens on demand as an overlay over the plan and never reserves or narrows plan width. The optional **General comment** field sits in the bottom action area beside **Cancel**, **Request changes** and **Approve plan**; **Request changes** requires at least one annotation or a general comment. At compact widths the composer and editor stay clamped inside the visual viewport and the summary docks inside the plan area; saved annotations, markers, the summary, the general comment and verdict actions are fully keyboard operable with distinct accessible names, focus rings and non-colour numbered markers. **Maximize** opens a full-screen dialog; Esc closes the open inline editor first, then an open summary, then restores a maximized review, and any verdict closes the overlay and returns the result to the agent so work does not start without approval.

The submitted payload keeps the unchanged top-level shape `{verdict, annotations, comment}`: **Approve plan** submits `{verdict: "approved"}` and **Request changes** submits `{verdict: "changes_requested", annotations, comment?}`. Each annotation keeps `quote` and `note` and may carry an additive, optional, bounded locator — `occurrence` (non-negative index among identical occurrences of the quote in the flattened plan text) plus `prefix`/`suffix` context of at most 60 characters — so the planner can tell repeated quotes apart. The locator is advisory and never changes acceptance; legacy `{quote, note}` annotations remain valid, and client-only ids and ranges are never serialized. The 3-character minimum applies to composer selections; the wire accepts any non-empty `quote` up to 1000 characters, and an empty general comment is treated as absent.

The Goal plan dialog uses the same Markdown/Mermaid renderer but stays display-only: its Request changes field sends the plan back to a fresh planner, while approving materializes the cards and starts the runner. `bb orchestrate plan-review --plan <markdown>` exercises the same form from the CLI. The inline-comments marketplace plugin is neither required nor installed; the flow is in-house with no added dependency.

## Kanvas board

The **Kanvas** tab serves the selected project's `kanvas.json` (or the folder set in `kanvasBoardPath`) through host-aware BB file routes. It long-polls a watcher that reports board changes instead of re-reading every second. The toolbar lists ready `todo` cards (unmet dependencies excluded); **Run card** spawns a `worker`-stage thread for that card and records its `kanvasCardId`.

When the project has no board, **Create Kanvas board** writes the standard template and installs `.agents/skills/kanvas/{kanvas.py,kanvas.html,SKILL.md}` plus `.claude/skills/kanvas/SKILL.md`; it creates `AGENTS.md` only when missing and never overwrites existing files. Commit `kanvas.json` and `.agents/` as [Kanvas](https://github.com/XMihura/Kanvas) recommends.

## Watchdog

The watchdog is passive and event-driven. When a watched thread settles with no assistant output, it sends the configured `resumePrompt` up to `maxResumeAttempts`; at the cap it stops tracking and notifies the parent once. Tracked threads appear in the Flow tab and in `bb orchestrate watch`; `bb orchestrate watch-clear` clears tracking.

## Settings and prompts

Open **Settings → Plugins → Orchestrate**. The configuration screen is grouped into tabs instead of one long form:

- **General** — watchdog enable, max resume attempts and optional `kanvasBoardPath`.
- **Decision model** — endpoint, model, API key, confidence threshold, composer gate, suggestion throttle and extra decision instructions, plus connection status and **Test decision model**.
- **Prompts** — subtabs for **Goal & Kanban**, **Workflow** and **Review**, with one editable textarea per prompt and a **Reset to default** button on each.

Every reset button asks for confirmation first. **Reset all** (confirmed) restores every setting and prompt to the built-in defaults and removes the stored Decision API key.

| Setting | Purpose |
|---|---|
| `watchdogEnabled` | Enable or disable silent-turn recovery. |
| `maxResumeAttempts` | Max times the watchdog nudges one thread (default `2`). |
| `resumePrompt` | Message sent to a thread whose turn ended with no output. |
| `kanvasBoardPath` | Optional folder holding `kanvas.json`; leave empty to use the selected project's source folder. |
| `definitionOfDone` | Shared Definition of Done baseline appended to goal planner/worker prompts, Kanvas run-card prompts and read by `/orchestrate`. Leave empty to use the built-in default. |
| `decisionBaseUrl` | Optional System One endpoint base URL (default `https://api.typesafe.ai/v1`). |
| `decisionModel` | Decision model id (default `jev-latest`). |
| `decisionApiKey` | Secret bearer token; leave empty to disable all decision checks. |
| `decisionThreshold` | Confidence threshold for a decision to count as confident (default `0.7`). |
| `decisionDetectorEnabled` | Enable the composer detector: checks explicit `/orchestrate` prompts before sending and suggests Orchestrate on other drafts (default `true`; only runs when configured). |
| `decisionDebounceMs` | Pause after typing stops before a composer check (default `3000`; system minimum `150`, maximum `5000`). |
| `decisionSuggestionThrottleMs` | Minimum interval between suggested Orchestrate prompts in one composer (default `15000`; system minimum `3000`, maximum `120000`; at most one request in flight). |
| `decisionInstructions` | Extra instructions appended to every Orchestrate decision. |

Prompt placeholders are validated on save for the goal/Kanban templates; templates missing a required placeholder (or using an unknown one) are rejected:

- `goalPlannerPrompt` — `{{objective}}`, `{{doneWhen}}`, `{{limits}}`, `{{projectRoot}}`, `{{goalId}}`, `{{feedback}}`
- `goalWorkerPrompt` — `{{cardId}}`, `{{cardTitle}}`, `{{cardDesc}}`, `{{doneWhen}}`, `{{objective}}`, `{{projectRoot}}`, `{{protectedPaths}}`
- `goalRetryPrompt` — `{{cardId}}`, `{{cardTitle}}`, `{{attempt}}`, `{{maxAttempts}}`, `{{failure}}`
- `kanvasCardPrompt` — `{{cardId}}`, `{{cardTitle}}`, `{{boardPath}}`, `{{kanvas}}`, `{{script}}`, `{{fallbackScript}}`

Workflow prompt settings are passed to the workflow scripts through `bb orchestrate prompts --json` on every invocation (the scripts fall back to their built-in defaults if the CLI is unavailable):

- **Workflow:** `shapePrompt`, `planPrompt`, `planCritiquePrompt`, `litePlanPrompt`, `interfaceProposalPrompt`, `interfaceHybridPrompt`, `interfaceContrastPrompt`, `planReviewPrompt`
- **Review:** `reviewCorrectnessPrompt`, `reviewStandardsPrompt`, `reviewUiPrompt`, `reviewVerifyPrompt`, `reviewAcceptancePrompt`

Role instructions stay with each role in the **Flow** tab and are saved in plugin storage; they are not duplicated as global settings. An empty prompt field falls back to its built-in default; use **Reset to default** to restore the field with confirmation.

## Optional decision model

Leave **Decision API key** empty (the default) and Orchestrate never contacts a decision endpoint. With a key configured, Orchestrate uses the same System One API and settings shape as Project Router and adds advisory checks:

- **Composer detector** (`decisionDetectorEnabled`, on by default): after a pause without typing (the composer toggle ring fills during the wait, then spins while the call is in flight, and the banner distinguishes waiting from awaiting the answer), checks explicit `/orchestrate` or clear orchestrate-intent prompts and drafts without a mention. For explicit prompts, if the model confidently recommends a direct change, sending is disabled (with the reason on the send button and banner) and offers **Use Orchestrate anyway** (honored) or **Send directly** (removes the invocation from the draft); otherwise the prompt sends unchanged. A **Send without checking** action is available while a check is pending; errors never block sending. Drafts that do not mention Orchestrate (and do not start with another slash command) get an advisory **Use Orchestrate** (adds the invocation and sends) or **Send as is** card when the model is confident it fits; this never blocks sending and errors stay silent.
- **Composer toggle:** the Workflow icon in the composer action row shows whether the detector is on (configured model and detector enabled). Its ring fills over the waiting delay (debounce or suggestion throttle) and spins while the call is in flight. The tooltip separates the toggle state/action from a **Now** block describing the active wait, throttle cooldown or in-flight request. Clicking mutes or unmutes it for that composer only, in memory; it is disabled when the model is not set up or the detector is off in settings.
- **Goal dialogs:** the new-goal dialog shows a debounced `goal` / `orchestrate` / `direct` hint; the goal plan review shows `looks_ready` / `needs_attention`. Both are advisory only — Create and Approve & run are never blocked.
- **Skill, tool and CLI:** `bb orchestrate decide <invocation|preflight|plan-review|goal|goal-plan> <subject> [--context <text>] [--json]` and `orchestrate_decide` return choice, confidence, probabilities, model and latency; `bb orchestrate decide-check [--json]` tests the connection. In `/orchestrate`, preflight is a separate advisory call before topology is chosen; the plan-review call is only an extra trigger. Hard triggers and explicit human choices always win. Timing is configurable with `decisionDebounceMs` and `decisionSuggestionThrottleMs`; the system enforces minimums and the composer allows at most one proactive request in flight, trailing the latest text.
- **Errors:** API key rejected, quota/rate limit, timeout, unreachable endpoint, invalid response and setup problems map to plain-language titles and hints with Retry / Open settings. `status:"error"` (including `setup`) means continue without the model.

When configured with the detector on, advisory checks send the prompt, goal fields, or a plan excerpt to the configured endpoint. **Settings → Plugins → Orchestrate → Decision model** shows connection status and a **Test decision model** button; check the **Settings and prompts** table above for the keys. That tab explains why the endpoint/model/key are explicit: BB's provider/model picker configures agent execution models, not System One classifier endpoints, so **Test decision model** is what verifies the configured model is a decision model and gives friendly next steps when it is not.

## CLI and agent tools

CLI (`bb orchestrate <command>`):

```
roles, stages, stage-set, role-set, role-remove, spawn, watch, watch-clear,
dod, prompts, topology, plan-review, goal, goal-status, goal-approve, goal-request-changes,
goal-pause, goal-resume, goal-stop, goal-retry-blocked, goal-clear,
decide, decide-check
```

Goal commands accept `--project <id>` (overrides the invoking project) and most support `--json`; `goal` also accepts `--doneWhen <final verification command>` and `--limits <constraints / non-goals>`; `decide` accepts `--context <text>` and `--json`. `dod` prints the shared Definition of Done; `topology [direct|lite|full]` reads or sets the current thread's header badge.

Agent tools: `orchestrate_roles`, `orchestrate_stage`, `orchestrate_spawn`, `orchestrate_watch`, `orchestrate_dod`, `orchestrate_topology`, `orchestrate_plan_review`, `orchestrate_decide`, `orchestrate_goal`, `orchestrate_goal_packet`.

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
