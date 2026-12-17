Turn one objective into reviewed Kanvas cards that run to verified completion. Orchestrate adds multi-stage roles, plan review and a deterministic goal runner to BB.

## What you get

- **Goal mode.** Start from the Goal button or `bb orchestrate goal`. A planner decomposes the objective into Kanvas cards; you approve or comment in a Markdown/Mermaid plan dialog. The runner executes workers in dependency order and verifies each card with shell checks, reruns finished cards' checks for regressions, guards protected files, retries once, blocks honestly and continues independent cards. Control progress from the Goal bar.
- **Roles and stages.** Roles carry provider, model, reasoning and instructions from BB; bind them to shape, plan, interface, plan-review, worker, review and verify stages in the Flow tab. An inherit role follows the orchestrating thread's model tuple.
- **Plan review.** `orchestrate_plan_review` opens an in-thread form with Markdown, Mermaid diagrams, contextual annotations and approve/request-changes/cancel verdicts.
- **Kanvas board.** Browse the project's `kanvas.json`, see ready cards and spawn a worker for a card.
- **Watchdog.** Passively resumes watched threads that stop silently, stops tracking at the attempt cap and notifies the parent.
- **Tunable prompts.** Goal planner, worker, retry and Kanvas prompts are settings with validated placeholders, stored by BB and resettable to plugin defaults. Role instructions stay on each role.

## Requirements

BB >= 0.52 with plugin SDK >= 0.6.255, Python 3 on the project host for the Kanvas CLI, and a Kanvas board (the plugin can create one). Goal checks use BB's host terminal API. Model usage is billed by your configured providers.

## Learn more

https://github.com/calionauta/bb-plugin-orchestrate
