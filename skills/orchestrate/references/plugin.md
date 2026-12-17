# Orchestrate plugin reference

Roles, stages, watchdog, Goal mode, settings, Kanban board and plan review for the Orchestrate plugin.

The plugin keeps a list of roles. Each role is one provider / model / reasoning
level (plus optional extra instructions) selected through BB's own picker in the
**Orchestrate** sidebar page, or from the shell.

## CLI

| Command | Effect |
| --- | --- |
| `bb orchestrate roles [--json]` | List configured roles. |
| `bb orchestrate role-set <name> --provider <id> --model <model> --reasoning <level> [--instructions <text>] [--json]` | Create or update a role. |
| `bb orchestrate role-set <name> --inherit [--instructions <text>]` | Role uses the spawning thread's provider/model/reasoning at spawn time (e.g. a plan review that matches the orchestrator). |
| `bb orchestrate role-remove <name> [--json]` | Remove a role. |
| `bb orchestrate stages [--json]` | List stages with their bound role and resolved provider/model/reasoning tuple. |
| `bb orchestrate stage-set <stage> <role> [--json]` | Bind an orchestration stage to a role (`none` unbinds). |
| `bb orchestrate spawn --stage <stage> --prompt <text> [--title <t>] [--project <id>] [--json]` | Spawn a stage, or `bb orchestrate spawn <role> --prompt <text>`. |
| `bb orchestrate spawn <role> --prompt <text> [--title <t>] [--project <id>] [--json]` | Spawn a child thread with the role's provider/model/reasoning; registered with the watchdog when a parent thread context is present. |
| `bb orchestrate watch [--json]` | List threads tracked by the watchdog with resume attempt counts. |
| `bb orchestrate watch-clear [--json]` | Stop watching every tracked thread. |
| `bb orchestrate plan-review --plan <markdown> [--title <t>]` | Open the plan review form in this thread and print the submitted verdict. |
| `bb orchestrate goal <objective> [--doneWhen <cmd>] [--limits <text>] [--project <id>] [--json]` | Start a Goal: a `plan`-stage thread decomposes it into Kanvas cards and waits for approval. |
| `bb orchestrate goal-status [--project <id>] [--json]` | Show the project's goal (status, progress, cards, plan). |
| `bb orchestrate goal-approve [--project <id>] [--json]` | Approve the pending goal plan: materialize Kanvas cards and start the verified runner. |
| `bb orchestrate goal-request-changes <comment> [--project <id>] [--json]` | Send the plan back to a fresh planner with feedback. |
| `bb orchestrate goal-pause` / `goal-resume` / `goal-stop` / `goal-retry-blocked` / `goal-clear` | Control the project's goal (`goal-clear` only after it is complete, failed or cancelled). |
| `bb orchestrate decide <invocation\|preflight\|plan-review\|goal\|goal-plan> <subject> [--context <text>] [--json]` | Ask the optional decision model for an advisory classification (prints confidence, probabilities and a hint on error). |
| `bb orchestrate decide-check [--json]` | Test the configured decision endpoint, model and API key. |

Agent tools (preferred inside a thread — they get the thread/project from context):
`orchestrate_roles`, `orchestrate_spawn({role|stage, prompt, title?, projectId?})`,
`orchestrate_stage({stage})`, `orchestrate_watch`, `orchestrate_plan_review({plan, title?})`,
`orchestrate_decide({kind, subject, context?})` (optional advisory decision),
`orchestrate_goal({objective, doneWhen?, limits?, projectId?})`,
`orchestrate_goal_packet({goalId, cards, protectedPaths?, verifyDone?, notes?})` (planner only).

## Watchdog

An event handler on `experimental_thread.settled` nudges a tracked child (and a
tracked orchestrator parent) whose turn ended `completed` with no
`lastAssistantText`, up to `maxResumeAttempts` (Settings → Plugins → Orchestrate).
On the cap it stops tracking and tells the parent thread once. Successful
completions, failures, archives and deletions drop the record immediately. No
timer or background service runs: with zero watched threads the handler is a
single map lookup.

## Goals (goal mode)

A goal is one objective run to completion without a human in the loop per card. Start it from
the **Goal** button on the Kanvas toolbar or `bb orchestrate goal <objective>` (project needs or
gets Kanvas initialized automatically).

1. A `plan`-stage thread reads the repo and calls `orchestrate_goal_packet` with cards
   (`key`, `title`, `desc`, `deps`, `doneWhen`) plus `protectedPaths` and optional `verifyDone`.
2. The Goal bar opens the plan-review dialog (same Mermaid renderer as plan review). Approve or
   request changes; requesting changes respawns a fresh planner with the previous plan and your
   comment.
3. Approval writes the cards into `kanvas.json` under a `Goal: <objective>` group (leaves get
   `yolo: true`), snapshots protected files, and runs ready cards one at a time as `worker`
   stage threads (not registered in the watchdog). The runner updates board states
   (`todo -> doing -> done` for non-leaf, `review` for leaves; `todo` with notes when blocked).
4. Verification after each worker settles: protected files unchanged (otherwise restored or,
   for a protected path absent at approval, removed, and the attempt fails), then the card's
   `doneWhen` plus the `doneWhen` of every green card (to catch regressions), run from the project
   root through `bb.sdk.terminals`. Protected paths must be explicit regular files (no globs,
   directories or `kanvas.json`) of at most 200 KB. A failed attempt is sent back to the same
   worker; a second failure blocks the card with a note/question and the runner continues other
   independent cards. When all cards are green, final checks (`doneWhen` passed to goal create
   plus `verifyDone`) run; a failure blocks the goal.
5. Retry blocked re-queues blocked cards and re-runs final checks. Pause stops the current
   worker and resumes with a fresh worker. A plugin reload pauses a running goal (stopping the
   stale worker) so it can be resumed; a planner that never started is respawned, and an idle,
   errored or archived planner fails fast instead of leaving the goal stuck in planning.

Goal state is stored in plugin kv (`goals`); cards and notes live in `kanvas.json`. The runner
never edits tests or checks. The board is written in Kanvas's canonical JSON layout.

## Optional decision model

The decision model is not required: with no API key, Orchestrate behaves exactly as before. When configured (Settings → Orchestrate or `bb plugin config`), it speaks the same System One API as Project Router (`POST {decisionBaseUrl}/systemone`, `{model}`, `state`, one `choice` question with criteria) and returns `status:"ok"` with `choice`, `confidence`, `confident`, `threshold`, `probabilities`, `model`, `latencyMs`, or `status:"error"` with `kind`/`message`.

- **Composer gate:** with `decisionGateEnabled`, `/orchestrate` or clear orchestrate intent in a new-thread/thread composer is checked once. If the model confidently says a direct change is enough, sending waits and a card offers **Use Orchestrate anyway** (honored) or **Send directly** (strips the invocation); otherwise the prompt sends normally. A **Send without checking** button bypasses the wait; errors never block sending, and unconfigured gates stay silent.
- **Proactive suggestion:** with `decisionSuggestEnabled` (default off), settled drafts that do not mention Orchestrate and do not start with another slash command are checked; if the model is confident Orchestrate fits, a card offers **Use Orchestrate** (adds the invocation and sends) or **Send as is**. Sending is never blocked and errors stay silent.
- **Goal dialogs:** the Goal create dialog shows a debounced advisory hint (`goal` / `orchestrate` / `direct`); the plan-review dialog shows `looks_ready` / `needs_attention`. Both are hints only and never block Create or Approve and run.
- **Skill/agent/CLI:** `orchestrate_decide` / `bb orchestrate decide` exposes `invocation`, `preflight`, `plan-review`, `goal` and `goal-plan`; the skill uses preflight and plan-review only as advisory extra signals. Errors are reported with plain-language title, hint and Retry/Open settings; `status:"error"` (including `setup`) means continue without the model.
- **Settings:** `decisionBaseUrl` (default `https://api.typesafe.ai/v1`), `decisionModel` (`jev-latest`), `decisionApiKey` (secret; empty disables), `decisionThreshold` (default `0.7`), `decisionGateEnabled` (default `true`), `decisionSuggestEnabled` (default `false`), `decisionInstructions` (extra prompt text). `decide-check` tests connectivity; Settings shows Connection status. The API key is per plugin and never returned to the UI.

## Settings

`bb plugin config orchestrate set watchdogEnabled false` | `maxResumeAttempts 2` |
`resumePrompt "<text>"` | `kanvasBoardPath "<dir>"` |
`decisionBaseUrl "<url>"` | `decisionModel jev-latest` | `decisionApiKey "<key>"` |
`decisionThreshold 0.7` | `decisionGateEnabled true` | `decisionSuggestEnabled false` | `decisionInstructions "<text>"` |

Runtime prompts are settings stored in BB's settings DB with plugin defaults; each is validated on
save against its placeholder set and resettable by clearing the field or with
`bb plugin config orchestrate unset <key>`:

- `goalPlannerPrompt`: `{{objective}}`, `{{doneWhen}}`, `{{limits}}`, `{{projectRoot}}`, `{{goalId}}`, `{{feedback}}`
- `goalWorkerPrompt`: `{{cardId}}`, `{{cardTitle}}`, `{{cardDesc}}`, `{{doneWhen}}`, `{{objective}}`, `{{projectRoot}}`, `{{protectedPaths}}`
- `goalRetryPrompt`: `{{cardId}}`, `{{cardTitle}}`, `{{attempt}}`, `{{maxAttempts}}`, `{{failure}}`
- `kanvasCardPrompt`: `{{cardId}}`, `{{cardTitle}}`, `{{boardPath}}`, `{{kanvas}}`, `{{script}}`, `{{fallbackScript}}`

Per-role **instructions** remain the stage-prompt mechanism: edit them in the Flow tab (stored in
plugin kv), not as global settings.

## Rules

- Change roles only through the page, CLI or tools above; do not edit plugin storage.
- A role spawn sets `providerId`, `model` and `reasoningLevel` as explicit execution inputs — after editing a role, new spawns use the new tuple; already-running threads keep theirs.

## Execution order (stage -> role)

Full lane: `shape` -> `plan` -> `interface` (when required) -> `plan-review` (conditional; lint always) -> `worker` -> `review` -> `verify` (reserved). `shape`, `plan`, `interface`, `plan-review` and `review` run as read-only workflow agents; `worker` is a spawned pi thread that implements and then runs the review workflow. Planning and plan review work against the plan; worker and review work against the worker's output. The lite lane uses one planning agent, deterministic lint only, one worker and the same batched review.

## Where a role name enters the workflow (important)

A role is a spawn profile keyed by name; the delivery workflow consumes
**stage bindings**, so switching a stage's role changes the next run without
editing the skill:

- **Workflow agents** (`shape`, `plan` including the lite-plan workflow, `interface`, `review`, and `plan-review` when its conditional gate runs): the skill runs
  `bb orchestrate stages --json`, takes the stage's resolved tuple and substitutes
  it into `__PROVIDER__` / `__MODEL__` / `__REASONING__` before validating and
  running the script.
- **Pre-implementation plan review:** deterministic `plan-lint.sh` always; when
  judgment is warranted, `plan-review-workflow.js` runs one fresh workflow agent at
  the `plan-review` stage tuple reading `$BB_THREAD_STORAGE/orchestrate-plan.json`
  by path (no full spawned thread).
- **Implementation workers:** `orchestrate_spawn({stage: "worker", prompt})` —
  spawned with the bound role's tuple/instructions and registered with the watchdog.
- `orchestrate_spawn({role: "<name>", prompt})` / `bb orchestrate spawn <name>`
  still works for ad-hoc roles outside the stage flow; `review-*` names remain
  available for reviewers if bound to `review` can carry them.

`inherit: true` roles have no fixed tuple: at spawn time the plugin reads the
spawning (parent) thread's provider, model and reasoning via the bb SDK and
spawns with exactly that tuple (`executionInputSources` explicit), so a
`plan-review` role can run with the same provider/model as the orchestrator
without duplicating the config. Calling such a role with no parent thread
errors with `inherit_no_thread`.

Recommended bindings shipped by experience: `shape/plan/interface -> planning`
(medium reasoning), `worker -> worker` (medium), `plan-review -> plan-review`
(inherit), `review/verify -> review` (inherit, same provider/model/reasoning as
the orchestrator).

## Stage -> role bindings

Stages (`shape`, `plan`, `plan-review`, `interface`, `worker`, `review`, `verify`
plus custom names) can be bound to a role in the Orchestrate page ("Stages -> roles")
or with `bb orchestrate stage-set <stage> <role>` (role `none` unbinds).
`bb orchestrate stages --json` returns the bound role per stage, with the
resolved tuple (an `inherit` role resolves against the current thread context
when one exists; a threadless CLI call prints empty values).

Consumption points:

- `orchestrate_spawn({stage: "worker", prompt, title?})` — resolves the bound
  role, prepends its instructions and spawns with its tuple (an `inherit` role
  resolves the spawning thread's provider/model/reasoning at spawn time).
- `orchestrate_stage({stage: "plan-review"})` — returns
  `{stage, role, inherit, providerId, model, reasoningLevel, instructions}` for
  workflow scripts (`shape/plan/interface/review/plan-review`) or any other caller
  that needs the numbers.
- CLI: `bb orchestrate stages --json`, `bb orchestrate spawn --stage worker --prompt ...`.
- `plan-review` is resolved as a stage tuple for its conditional workflow; the
  `spawn --stage plan-review` path remains for ad-hoc threads but the delivery
  skill no longer spawns a thread for plan review.

The workflow still has to name the stage (not the role): rename or swap a role in
the binding and the next run follows the new role without editing the skill.

## Plan review form (human approval)

`orchestrate_plan_review({plan, title?})` opens a pending interaction in the
thread composer: the plan renders as Markdown with Mermaid fences rendered
locally by [pele.run](https://pele.run), selecting text adds a contextual annotation, and the human answers **Approve
plan**, **Request changes** (needs at least one annotation or a general
comment) or **Cancel**. Maximize opens a full-screen dialog; Esc or any verdict
closes it. The tool returns the verdict as text — approved with optional notes,
changes requested with the annotations, or an error when cancelled or
malformed — so the agent must not implement the plan without approval.

`bb orchestrate plan-review --plan ...` exercises the same form from the CLI
(prints the submitted value).

## Kanvas board

The Orchestrate page's default **Kanvas** tab (the **Flow** tab holds this
guide, roles and bindings) opens the [Kanvas](https://github.com/XMihura/Kanvas)
`kanvas.json` from the selected project's
default source folder (override with
`bb plugin config orchestrate set kanvasBoardPath <dir>`; empty means
project-resolved) and serves it through the plugin's own routes and
`bb.sdk.files` (host-aware). The board store long-polls `/watch` instead of
re-reading the file every second: a local file watcher wakes the request when
`kanvas.json` changes (PUT or disk), and hosts that cannot be watched locally
fall back to a short re-check.

The toolbar above the board lists **ready** `todo` cards (cards with unmet
dependencies are hidden) and a **Run card** button: it spawns a child at the
**`worker` stage** (bound role tuple + instructions, registered with the
watchdog) with the Kanvas start/show/finish commands for that card and records
`kanvasCardId` in the thread metadata. A card that is not `todo`, is blocked by
unfinished dependencies, or one that already has a spawned thread, is refused.
Projects need Kanvas initialized (`kanvas.json` plus
`.agents/skills/kanvas/kanvas.py`). When the selected project has no `kanvas.json`, the tab
shows **Create Kanvas board** instead of the board: it writes the `kanvas init` template
(`kanvas.json` with `{kanvas:1, title:<folder>, groups:[], tasks:[]}`), installs the vendored
`kanvas.py`/`kanvas.html`/`SKILL.md` under `.agents/skills/kanvas/` (and `SKILL.md` under
`.claude/skills/kanvas/`), and creates `AGENTS.md` only if the project has none; existing
`kanvas.json` and `AGENTS.md` are never overwritten (when `AGENTS.md` lacks the skill line the
toast shows the line to add). Kanvas recommends committing `kanvas.json` and `.agents/` with the
project.

The **Flow** tab shows the pipeline (both lanes in execution order, each stage with its bound
role and inline role selector), the Roles editor (provider/model/reasoning, inherit checkbox,
extra instructions) and the Watchdog list.

Queue conventions for cards the Run card hands out (from the queue-engineering
loop): one behavior per card, edge cases in the description, and a `Done when:`
command that exits 0. The worker works one card at a time, reruns existing
checks so a card cannot break finished work, and never edits tests to make them
pass. A card that contradicts finished work or cannot be done honestly is not
faked: record the conflict and options with `kanvas.py note`, ask the human
with `kanvas.py ask`, and `kanvas.py pause` it back to `todo`.
