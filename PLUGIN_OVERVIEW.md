Orchestrate runs multi-stage work in BB and proves outcomes with checks, using [Kanvas](https://github.com/XMihura/Kanvas) for board cards and [pele.run](https://pele.run) for Mermaid rendering.

## What you get

- **Verified goal runner:** a planner turns an objective into Kanvas cards, adding goal-specific acceptance criteria on top of the shared Definition of Done. The goal dialog shows the DoD/acceptance split and uses clear Final verification command and Constraints fields. Comment on or approve the Mermaid plan; the runner runs ready cards, checks protected files, `doneWhen` and earlier green cards, retries once, blocks, and continues other cards. Goal bar: pause, resume, retry blocked or stop.
- **Roles and stages:** provider/model/reasoning/instructions profiles bound to shape, plan, interface, plan-review, worker, review and verify in Flow; inherit follows the thread tuple.
- **Plan approval:** `orchestrate_plan_review` opens a thread form with Markdown, Mermaid, annotations anchored to selected text (highlights + numbered markers, click a highlight or entry to edit/remove, 20-annotation cap), a comment, maximize and approve / request changes / cancel verdicts; Goal plans reuse the same Markdown/Mermaid renderer (PlanBody) as display-only, without inline annotation controls.
- **Kanvas board:** view the project's `kanvas.json`, create one when missing, run a ready card in a worker thread, or switch to **All projects** for a read-only cross-project overview grouped by urgency (Needs you, Ready, Running, Blocked) with per-card Run and Open board.
- **Project coordinator, digest and intake:** `coordinator` stage + `bb orchestrate coordinator --message ...` spawns or resumes a persistent project coordinator seeded with the plugin-owned project digest (terminal Run/Goal outcomes, no Engram dependency, no memory-plugin conflict), current state and board path, then works through existing tools while keeping human plan/acceptance gates; the toolbar blocks setup when the stage is unbound, and recurring check-ins can be scheduled with BB Automations calling that CLI. `bb orchestrate intake --text ...` turns feedback into an idempotent `proposed` `Intake` card; `Run card` routes a card `kind` to its bound stage.
- **Team routing, escalation and follow-ups:** optional task `kind` routes pick a bound worker stage (role/model/reasoning, optional extra review lenses including user-defined custom lenses) and optional review/escalation stages; failed verifications retry in the route's explicit escalation stage; an advisory capability ledger shows pass rates, rejections and durations per kind/stage/role/model in Flow; backlog/blocked/run-error follow-ups become `proposed` Kanvas cards for human approval.
- **Delivery skill:** `/orchestrate` runs direct, lite or full workflow (shape -> plan -> questions -> optional interface pick -> plan review -> workers -> fresh review -> verify). The lane is shown in a thread-header badge with expected steps, readable and changeable mid-run; the shared Definition of Done is passed to planning, workers and review. An optional System One decision model adds advisory preflight/composer/goal/review checks with configurable debounce and throttled suggestions, never blocking.
- **Watchdog and prompts:** resumes silent threads, stops at the attempt cap and notifies the parent; grouped Settings tabs edit goal/Kanban, workflow and review prompts with per-prompt reset confirmation, a confirmed Reset all, and validated placeholders for goal/Kanban templates.

## Requirements

BB >= 0.52, plugin SDK >= 0.6.255, Python 3 on the host for Kanvas CLI, and a board (create one in the plugin). Checks use BB's host terminal API; model usage is billed by your providers.

## Learn more

[GitHub repository](https://github.com/calionauta/bb-plugin-orchestrate)
