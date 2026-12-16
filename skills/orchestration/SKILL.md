---
name: orchestration
description: Configure orchestration roles (provider/model/reasoning per role) and spawn child threads with them through the Orchestrate plugin — `bb orchestrate` CLI, `orchestrate_spawn` / `orchestrate_roles` / `orchestrate_watch` agent tools, and the Orchestrate sidebar page. Use when spawning worker or review threads that should use a configured provider/model/reasoning instead of the hardcoded default, or when checking the silent-turn watchdog.
---

# Orchestration roles and watchdog (experiment)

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
| `bb orchestrate spawn <role> --prompt <text> [--title <t>] [--project <id>] [--json]` | Spawn a child thread with the role's provider/model/reasoning; registered with the watchdog when a parent thread context is present. |
| `bb orchestrate watch [--json]` | List threads tracked by the watchdog with resume attempt counts. |
| `bb orchestrate watch-clear [--json]` | Stop watching every tracked thread. |

Agent tools (preferred inside a thread — they get the thread/project from context):
`orchestrate_roles`, `orchestrate_spawn({role, prompt, title?, projectId?})`,
`orchestrate_watch`.

## Watchdog

An event handler on `experimental_thread.settled` nudges a tracked child (and a
tracked orchestrator parent) whose turn ended `completed` with no
`lastAssistantText`, up to `maxResumeAttempts` (Settings → Plugins → Orchestrate).
On the cap it stops tracking and tells the parent thread once. Successful
completions, failures, archives and deletions drop the record immediately. No
timer or background service runs: with zero watched threads the handler is a
single map lookup.

## Settings

`bb plugin config orchestrate set watchdogEnabled false` | `maxResumeAttempts 2` | `resumePrompt "<text>"`

## Rules

- Change roles only through the page, CLI or tools above; do not edit plugin storage.
- A role spawn sets `providerId`, `model` and `reasoningLevel` as explicit execution inputs — after editing a role, new spawns use the new tuple; already-running threads keep theirs.

## Where a role name enters the workflow (important)

A role is only a spawn profile keyed by name; nothing consumes it automatically.
The orchestration skill is what references the name:

- **Spawned threads:** `orchestrate_spawn({role: "<name>", prompt})` (or
  `bb orchestrate spawn <name> --prompt …`) — replace raw `bb thread spawn`
  calls with the role name (convention: `worker` for implementation threads,
  `plan-review` for the pre-implementation plan review, `review-*` for review
  lenses).
- **Workflow agents** (`shape/plan/interface/review` scripts): they take their
  provider/model/reasoning as literals; read them from a role with
  `bb orchestrate roles --json` (`jq -r '.[] | select(.name=="worker") | "\(.providerId)\n\(.model)\n\(.reasoningLevel)"'`)
  and substitute them into the script the same way the skill currently
  substitutes this thread's tuple.

`inherit: true` roles have no fixed tuple: at spawn time the plugin reads the
spawning (parent) thread's provider, model and reasoning via the bb SDK and
spawns with exactly that tuple (`executionInputSources` explicit), so a
`plan-review` role can run with the same provider/model as the orchestrator
without duplicating the config. Calling such a role with no parent thread
errors with `inherit_no_thread`.

Current gap: the `orchestrate-delivery` skill still uses raw `bb thread spawn`
and this thread's captured tuple; wiring it means naming the roles in that
skill's delegation and plan-review steps.

## Stage -> role bindings

Stages (`shape`, `plan`, `plan-review`, `interface`, `worker`, `review`, `verify`
plus custom names) can be bound to a role in the Orchestrate page ("Stages -> roles")
or with `bb orchestrate stage-set <stage> <role>` (role `none` unbinds).
`bb orchestrate stages --json` returns the bound role per stage, with the resolved tuple
for non-inherit roles.

Consumption points:

- `orchestrate_spawn({stage: "worker", prompt, title?})` — resolves the bound
  role, prepends its instructions and spawns with its tuple (an `inherit` role
  resolves the spawning thread's provider/model/reasoning at spawn time).
- `orchestrate_stage({stage: "plan-review"})` — returns
  `{stage, role, inherit, providerId, model, reasoningLevel, instructions}` for
  workflow scripts (`shape/plan/interface/review`) or any other caller that
  needs the numbers.
- CLI: `bb orchestrate stages --json`, `bb orchestrate spawn --stage plan-review --prompt ...`.

The workflow still has to name the stage (not the role): rename or swap a role in
the binding and the next run follows the new role without editing the skill.
