# Orchestrate

Orchestrate multi-stage work in BB with configurable roles, stage bindings, human-reviewed plans, a Kanvas board and a goal runner that proves every card with real checks before moving on.

## Capabilities

- **Roles and stage bindings** — reusable role profiles (provider, model, reasoning, instructions) bound to `shape`, `plan`, `interface`, `plan-review`, `worker`, `review` and `verify` (or custom stages); an `inherit` role follows the orchestrating thread's model tuple.
- **End-to-end delivery workflow** — one plugin skill, `/orchestrate`, covers direct plugin work and the full delivery loop: topology choice (direct / lite / full), shape, plan, one human question round, interface direction, plan review, delegated workers, fresh review and evidence-based verification.
- **Plan review with comments and approval** — an in-thread form with Markdown and Mermaid via `pele.run`; select text for contextual annotations or leave a general comment, then **Approve plan**, **Request changes** or **Cancel**. Maximize the dialog; any verdict closes it and returns the result to the agent.
- **Goal mode with verified runner** — one objective becomes a planner-produced, human-approved plan and Kanvas cards that run in dependency order; each card is verified by shell checks on the project host, regressions are rechecked, protected files are guarded, failures retry once and block honestly, and independent cards continue. Pause, resume, retry blocked, stop and dismiss from the Goal bar.
- **Kanvas board** — view the project's `kanvas.json`, create a board when missing, see ready cards and **Run card** with one click; Goal cards and notes are written back in Kanvas's canonical format.
- **Watchdog** — passively resumes watched threads that stop silently, stops tracking at the cap and notifies the parent.
- **Configurable prompts** — goal planner, worker, retry and Kanvas card prompts plus watchdog `resumePrompt` are settings with validated placeholders, saved by BB and resettable to plugin defaults. Role instructions stay per role.
- **CLI and agent tools** — the full flow is scriptable and available to other agents through `bb orchestrate ...` and the `orchestrate_*` tools.

## Integrations

- **Kanvas** — board format, CLI scripts and skill vendored from [XMihura/Kanvas](https://github.com/XMihura/Kanvas); Goal cards materialize into the same `kanvas.json` and card workers use `kanvas.py`. Kanvas's own CLI/HTML remain compatible.
- **pele.run** — Mermaid diagrams in plan review and goal plan dialogs render locally through the `pele` renderer (flowchart, sequence, class, state, ER, Gantt, pie, journey, mindmap, timeline, quadrant, XY, git and kanban diagrams), with no external rendering service.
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
4. Click **Goal**, describe the outcome, optionally add a whole-goal check (`doneWhen`) and limits. The planner proposes cards; review the plan, comment or approve. Approved cards appear on the Kanvas board and the runner executes them one by one.
5. Follow progress in the Goal bar above the board: **Review plan**, **Pause/Resume**, **Retry blocked**, **Stop**, **Dismiss**.

The same flow is available from the CLI:

```sh
bb orchestrate goal "Add CSV export to reports" --doneWhen "npm test"
bb orchestrate goal-status
bb orchestrate goal-approve
```

## How orchestration works

Roles are reusable profiles, not steps. Stage bindings choose which role runs at each stop:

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

- A `plan`-stage thread reads the project and calls `orchestrate_goal_packet` with cards (`key`, `title`, `desc`, `deps`, `doneWhen`), `protectedPaths`, optional `verifyDone` checks and notes.
- The plan opens in the review dialog (the same Markdown/Mermaid renderer as plan review). Request changes spawns a fresh planner with your comment and the previous plan; approve starts the runner.
- Approval materializes cards into `kanvas.json` under a `Goal: <objective>` group, with dependencies mapped and leaf cards marked `yolo: true`. Goal state lives in plugin storage under `goals`.
- Ready cards run sequentially as `worker`-stage threads. After each worker finishes, the runner checks protected files, runs the card's `doneWhen` command and reruns the `doneWhen` of every already-green card (regression), all from the project root via BB's host terminal API.
- A failed attempt retries the same worker once. A second failure marks the card blocked with the failure note and a question; independent cards continue. **Retry blocked** resets blocked cards and resumes.
- Once every card is green, final checks (`doneWhen` plus `verifyDone`) run. **Pause** stops the current worker and returns the card to pending; **Resume** starts a fresh attempt; **Stop** cancels the goal; **Dismiss** clears a finished/failed/cancelled goal.
- After a plugin restart, a running worker becomes paused (the stale thread is stopped) and can be resumed. A planner that never started is respawned; an idle, errored, archived or deleted planner fails fast instead of leaving the goal stuck in planning.

**Protected files** must be explicit regular files (no globs or directories) of at most 200 KB. `kanvas.json` itself cannot be protected. A modified protected file is restored to its approved baseline and fails the attempt; a protected path that did not exist at approval is removed if a worker creates it.

## Plan review

`orchestrate_plan_review({plan, title?})` opens a pending form in the thread composer. The human reads Markdown with Mermaid diagrams rendered locally by `pele.run`, selects text to add contextual annotations or leaves a general comment, can maximize the form and restore it with `Esc`, then chooses **Approve plan**, **Request changes** (requires at least one annotation or a general comment) or **Cancel**. Any verdict closes the overlay and returns the result to the agent so work does not start without approval. The Goal plan dialog uses the same renderer: commenting sends the plan back to a fresh planner, while approving materializes the cards and starts the runner. `bb orchestrate plan-review --plan <markdown>` exercises the same form from the CLI.

## Kanvas board

The **Kanvas** tab serves the selected project's `kanvas.json` (or the folder set in `kanvasBoardPath`) through host-aware BB file routes. It long-polls a watcher that reports board changes instead of re-reading every second. The toolbar lists ready `todo` cards (unmet dependencies excluded); **Run card** spawns a `worker`-stage thread for that card and records its `kanvasCardId`.

When the project has no board, **Create Kanvas board** writes the standard template and installs `.agents/skills/kanvas/{kanvas.py,kanvas.html,SKILL.md}` plus `.claude/skills/kanvas/SKILL.md`; it creates `AGENTS.md` only when missing and never overwrites existing files. Commit `kanvas.json` and `.agents/` as Kanvas recommends.

## Watchdog

The watchdog is passive and event-driven. When a watched thread settles with no assistant output, it sends the configured `resumePrompt` up to `maxResumeAttempts`; at the cap it stops tracking and notifies the parent once. Tracked threads appear in the Flow tab and in `bb orchestrate watch`; `bb orchestrate watch-clear` clears tracking.

## Settings and prompts

Open **Settings → Plugins → Orchestrate** for scalar settings (or use `bb plugin config orchestrate`):

| Setting | Purpose |
|---|---|
| `watchdogEnabled` | Enable or disable silent-turn recovery. |
| `maxResumeAttempts` | Max times the watchdog nudges one thread (default `2`). |
| `resumePrompt` | Message sent to a thread whose turn ended with no output. |
| `kanvasBoardPath` | Optional folder holding `kanvas.json`; leave empty to use the selected project's source folder. |
| `goalPlannerPrompt` | Prompt for the goal planning thread. |
| `goalWorkerPrompt` | Prompt for a card worker. |
| `goalRetryPrompt` | Prompt sent after a failed verification attempt. |
| `kanvasCardPrompt` | Prompt for **Run card** workers. |

Prompt placeholders are validated on save; templates missing a required placeholder (or using an unknown one) are rejected:

- `goalPlannerPrompt` — `{{objective}}`, `{{doneWhen}}`, `{{limits}}`, `{{projectRoot}}`, `{{goalId}}`, `{{feedback}}`
- `goalWorkerPrompt` — `{{cardId}}`, `{{cardTitle}}`, `{{cardDesc}}`, `{{doneWhen}}`, `{{objective}}`, `{{projectRoot}}`, `{{protectedPaths}}`
- `goalRetryPrompt` — `{{cardId}}`, `{{cardTitle}}`, `{{attempt}}`, `{{maxAttempts}}`, `{{failure}}`
- `kanvasCardPrompt` — `{{cardId}}`, `{{cardTitle}}`, `{{boardPath}}`, `{{kanvas}}`, `{{script}}`, `{{fallbackScript}}`

Reset a prompt to the plugin default by clearing the field (empty string means the built-in default) or with `bb plugin config orchestrate unset <key>`. Role instructions stay with each role in the Flow tab and are saved in plugin storage; they are not duplicated as global settings.

## CLI and agent tools

CLI (`bb orchestrate <command>`):

```
roles, stages, stage-set, role-set, role-remove, spawn, watch, watch-clear,
plan-review, goal, goal-status, goal-approve, goal-request-changes, goal-pause,
goal-resume, goal-stop, goal-retry-blocked, goal-clear
```

Goal commands accept `--project <id>` (overrides the invoking project) and most support `--json`; `goal` also accepts `--doneWhen <command>` and `--limits <text>`.

Agent tools: `orchestrate_roles`, `orchestrate_stage`, `orchestrate_spawn`, `orchestrate_watch`, `orchestrate_plan_review`, `orchestrate_goal`, `orchestrate_goal_packet`.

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
