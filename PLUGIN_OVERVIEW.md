Keep multi-stage orchestration configurable and quiet. This plugin gives BB role profiles with its own provider/model picker, stage bindings that wire those roles into an orchestrated delivery flow, role-based thread spawning, a passive silent-turn watchdog, a plan review form for human approval and a Kanvas board page.

## What you get

- One **Orchestrate** page in the sidebar with two tabs: **Kanvas** (the board, default) and **Flow** (the execution guide, roles, stage bindings and watched threads).
- **Goal mode**: a Goal button on the Kanvas toolbar (and `bb orchestrate goal` / `orchestrate_goal`) takes one objective, has a `plan`-stage thread decompose it into cards through `orchestrate_goal_packet`, shows the plan in a review dialog (Mermaid, approve or request changes), then runs cards sequentially with deterministic verification via `bb.sdk.terminals` (card check + regression checks of finished cards + protected-file guard, one retry, blocked cards, independent cards continue, final checks). A Goal bar above the board shows progress and pause/resume/retry/stop; state is stored in plugin kv.
- **Settings -> Plugins -> Orchestrate** holds the plugin's scalar config (`watchdogEnabled`, `maxResumeAttempts`, `resumePrompt`, `kanvasBoardPath`) and the editable runtime prompts (`goalPlannerPrompt`, `goalWorkerPrompt`, `goalRetryPrompt`, `kanvasCardPrompt`), each saved in BB's settings DB with a validated placeholder contract and resettable to the plugin default by clearing the field or via `bb plugin config orchestrate unset <key>`. Roles, stage bindings and watched threads are edited only in the Flow tab, so nothing is duplicated.
- Named roles carrying provider, model, reasoning level and optional instructions; a role marked **inherit** follows the orchestrating thread's tuple at spawn time.
- Stage bindings for **shape, plan, interface, plan-review, worker, review and verify**. Change the role bound to a stage and the next orchestrated run uses it without editing the skill.
- Role-based spawns from agent tools (`orchestrate_spawn`, `orchestrate_stage`, `orchestrate_roles`, `orchestrate_watch`) and from the `bb orchestrate` CLI.
- A passive, event-driven watchdog: it resumes watched threads that settle silently, up to the configured attempt limit, then notifies the parent once. No timers or extra services.
- **Plan review**: the `orchestrate_plan_review` tool opens a form in the thread composer showing the plan as Markdown with Mermaid diagrams. The human can annotate selected text or leave a general comment, maximize the form (Esc restores), then approve, request changes or cancel; any verdict closes it and returns the result to the agent.
- **Kanvas board**: the Kanvas tab reads `kanvas.json` from the selected project's default source folder (or a configured folder override). The board store long-polls a watch route instead of re-reading every second, and a **Run card** button spawns a `worker`-stage thread for a ready `todo` card, registered with the watchdog, with instructions to work one card honestly and pause with a conflict instead of faking a pass.

## How the orchestration flow works

Roles are reusable profiles; stages are the stops in the flow. In a full run, the planning role works through shape, plan and interface direction before implementation. Plan review then runs deterministic lint always and a fresh workflow reviewer only when the plan is risky, large or changes interface or scope. The worker role spawns a pi thread that implements and checks the work; the review role runs fresh workflow lenses on that worker output (correctness, coding standards and UI when relevant) with batched finding verification and acceptance checks.

The planning role and plan review work against the plan; the worker and review roles work against the worker's implementation. A bounded lite lane skips the interface round and LLM plan review and uses one planning agent, deterministic lint and one worker. Roles can also be called directly for ad-hoc spawns.

## The watchdog

The watchdog stays passive until a thread it spawned ends a turn with no assistant output. It resumes the child or its orchestrating parent up to the configured attempts, then stops and tells the parent once. Inspect or clear tracked threads on the Orchestrate page or with `bb orchestrate watch` and `bb orchestrate watch-clear`.

See the project repository for setup, CLI details and the bundled orchestration skill: https://github.com/calionauta/bb-plugin-orchestrate
