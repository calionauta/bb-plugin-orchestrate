Turn one objective into reviewed Kanvas cards that run to verified completion. Orchestrate brings multi-stage roles, commented plan review, a deterministic goal runner and a watchdog to BB, integrating [Kanvas](https://github.com/XMihura/Kanvas) for the board and card workflow and [pele.run](https://pele.run) for local Mermaid rendering.

## What you get

- **Goal mode with verified runner.** Start from the Goal button or `bb orchestrate goal`. A planner decomposes the objective into Kanvas cards; you approve or comment in a Markdown/Mermaid plan dialog. The runner executes workers in dependency order and verifies each card with shell checks, reruns finished cards' checks for regressions, guards protected files, retries once, blocks honestly and continues independent cards. Control progress from the Goal bar.
- **Roles and stages.** Roles carry provider, model, reasoning and instructions from BB; bind them to shape, plan, interface, plan-review, worker, review and verify stages in the Flow tab. An inherit role follows the orchestrating thread's model tuple.
- **Plan review with comments and approval.** `orchestrate_plan_review` opens an in-thread form with Markdown, Mermaid rendered locally by [pele.run](https://pele.run), contextual annotations, a general comment, maximize, and approve/request-changes/cancel verdicts. The same dialog reviews goal plans.
- **Kanvas board.** Browse the project's `kanvas.json`, create a board when missing, see ready cards and spawn a worker for a card. Goal cards, states and notes are written in [Kanvas](https://github.com/XMihura/Kanvas)'s canonical format; board scripts come from the same upstream project.
- **Delivery skill.** The bundled `/orchestrate` skill runs the full direct/lite/full delivery workflow (shape → plan → questions → optional interface pick → plan review → workers → fresh review → verify) and exposes direct plugin controls.
- **Watchdog.** Passively resumes watched threads that stop silently, stops tracking at the attempt cap and notifies the parent.
- **Tunable prompts.** Goal planner, worker, retry and Kanvas prompts are settings with validated placeholders, stored by BB and resettable to plugin defaults. Role instructions stay on each role.

## Requirements

Requires BB >= 0.52 with plugin SDK >= 0.6.255, Python 3 on the project host for the Kanvas CLI, and a Kanvas board (the plugin can create one). Goal checks use BB's host terminal API. Model usage is billed by your configured providers.

## Learn more

https://github.com/calionauta/bb-plugin-orchestrate
