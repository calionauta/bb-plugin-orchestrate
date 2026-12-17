Orchestrate runs multi-stage agent work in BB and proves outcomes with real checks, integrating [Kanvas](https://github.com/XMihura/Kanvas) for board cards and [pele.run](https://pele.run) for Mermaid rendering.

## What you get

- **Goal mode with verified runner:** a planner turns an objective into Kanvas cards. You comment on or approve the Mermaid plan, then the runner runs ready cards in order, checks protected files, `doneWhen` and earlier green cards, retries once, blocks and continues independent cards. Goal bar: pause, resume, retry blocked or stop.
- **Roles and stages:** provider/model/reasoning/instructions profiles bound to shape, plan, interface, plan-review, worker, review and verify in Flow; inherit follows the thread tuple.
- **Commented plan approval:** `orchestrate_plan_review` opens a thread form with Markdown, Mermaid, annotations, a comment, maximize and approve / request changes / cancel verdicts; Goal plans use it too.
- **Kanvas board:** view the project's `kanvas.json`, create one when missing, see ready cards and run one in a worker thread.
- **Delivery skill:** `/orchestrate` runs direct, lite or full workflow (shape -> plan -> questions -> optional interface pick -> plan review -> workers -> fresh review -> verify) and exposes plugin controls.
- **Watchdog and prompts:** resumes silent stopped threads, stops at the attempt cap and notifies the parent; goal planner, worker, retry and Kanvas prompts are settings with validated placeholders and defaults.

## Requirements

BB >= 0.52, plugin SDK >= 0.6.255, Python 3 on the host for Kanvas CLI, and a board (create one in the plugin). Checks use BB's host terminal API; model usage is billed by your providers.

## Learn more

[GitHub repository](https://github.com/calionauta/bb-plugin-orchestrate)
