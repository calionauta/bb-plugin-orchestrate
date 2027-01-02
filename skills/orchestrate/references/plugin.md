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
| `bb orchestrate stage-set <stage> <role> [--reasoning <level>] [--json]` | Bind an orchestration stage to a role (`none` unbinds), optionally overriding the role's reasoning level for that stage (empty clears the override). |
| `bb orchestrate spawn --stage <stage> --prompt <text> [--title <t>] [--project <id>] [--json]` | Spawn a stage, or `bb orchestrate spawn <role> --prompt <text>`. |
| `bb orchestrate spawn <role> --prompt <text> [--title <t>] [--project <id>] [--json]` | Spawn a child thread with the role's provider/model/reasoning; registered with the watchdog when a parent thread context is present. |
| `bb orchestrate watch [--json]` | List threads tracked by the watchdog with resume attempt counts. |
| `bb orchestrate watch-clear [--json]` | Stop watching every tracked thread. |
| `bb orchestrate dod [--json]` | Print the shared Definition of Done (settings value, fallback to built-in default). |
| `bb orchestrate topology [direct\|lite\|full] [--json]` | Read or set this thread's header topology badge; omit the lane to read it. |
| `bb orchestrate plan-review --plan <markdown> [--title <t>]` | Open the plan review form in this thread and print the submitted verdict. |
| `bb orchestrate goal <objective> [--doneWhen <cmd>] [--limits <text>] [--planInput <text>] [--attachment <path>...] [--project <id>] [--json]` | Start a Goal: a `plan`-stage thread decomposes the concise outcome plus any starting plan/spec text (<=20,000 chars) and text attachments (repeatable; max 5 files, 64 KB each, 128 KB total) into Kanvas cards and waits for approval. Starting material is refined against the repo, never approved as-is. |
| `bb orchestrate proposals [--project <id>] [--all] [--json]` | List coordinator proposals awaiting the human (`--all` includes approved and dismissed history). |
| `bb orchestrate proposal-update <id> [--title <t>] [--text <t> | --textFile <path>] [--objective <t>] [--doneWhen <t>] [--limits <t>] [--project <id>] [--json]` | Rewrite a pending coordinator proposal in place (id, creator and age kept; duplicate pending content refused). Never approves or starts work. |
| `bb orchestrate proposal-dismiss <id> [--project <id>] [--json]` | Dismiss a pending coordinator proposal so a superseded card leaves the queue. Approving stays with the human (`proposal-approve` from a human thread or the Coordinator dialog); a coordinator thread may only edit or dismiss its own queue entries. |
| `bb orchestrate proposal-approve <id> [--autonomy auto|supervised] [--project <id>] [--json]` | Approve a pending proposal: a card proposal creates its Kanvas card, a goal proposal creates the Goal and starts its planner. Human gate - refused in the coordinator thread. |
| `bb orchestrate proposal-request-changes <id> [--comment <text> | --commentFile <path>] [--project <id>] [--json]` | Dismiss a pending proposal and send the feedback to the coordinator thread for revision. Human gate. |
| `bb orchestrate coordinator-state [--project <id>] [--json]` | Coordinator thread, last coordinator run outcome/summary (`lastRun`), pending proposals, check-ins and setup gaps. |
| `bb orchestrate checkin-create --cron <cron> --timezone <tz> [--name <n>] [--message <m>] [--autoCreateGoals] [--autoCreateCards] [--autoStartCards] [--autoApprovePlan] [--autonomy auto|supervised] [--freshThread] [--project <id>] [--json]` | Schedule a recurring coordinator check-in (BB automation). Human gate. |
| `bb orchestrate checkin-update <automationId> --cron <cron> --timezone <tz> [--name <n>] [--message <m>] [--autoCreateGoals] [--autoCreateCards] [--autoStartCards] [--autoApprovePlan] [--autonomy auto|supervised] [--freshThread] [--project <id>] [--json]` | Change an existing check-in. Human gate. |
| `bb orchestrate checkin-delete <automationId> [--project <id>] [--json]` | Delete a check-in. Human gate. |
| `bb orchestrate cards [--project <id>] [--json]` | Kanvas board overview (cards by state, blocked, needs). |
| `bb orchestrate card-approve --card <id> [--card <id>...] [--project <id>] [--json]` | Approve proposed Kanvas cards (proposed -> todo). Human gate. |
| `bb orchestrate card-complete --card <id> [--card <id>...] [--project <id>] [--json]` | Mark review cards done (judged criteria still need the acceptance citation). Human gate. |
| `bb orchestrate card-archive --card <id> [--card <id>...] [--project <id>] [--json]` | Archive Kanvas cards off the board. Human gate. |
| `bb orchestrate card-run <id> [--project <id>] [--json]` | Spawn a worker for one todo card. Starts work - refused in the coordinator thread. |
| `bb orchestrate goal-status [--project <id>] [--json]` | Show the active Run/Goal (status, progress, cards, plan); legacy alias over the unified record. |
| `bb orchestrate coordination-stats [--project <id>] [--json]` | Show persisted coordinator counters (`slotBlocked`, `overlapBlocked`, `goalCollision`, planning-auto choices), active worker-slot holders and blocked human escalations for the project. |
| `bb orchestrate goal-approve --planVersion <v> --generation <n> [--project <id>] [--json]` | Approve the active Run/Goal plan with its current planVersion/planGeneration (strict CAS): promote the `proposed` draft Kanvas cards to `todo` and start the verified runner. |
| `bb orchestrate goal-request-changes <comment> [--project <id>] [--json]` | Send the active Run/Goal plan back for changes (fresh planner for board Goals, origin thread notification for thread Runs). |
| `bb orchestrate goal-pause` / `goal-resume` / `goal-stop` / `goal-retry-blocked` / `goal-clear` | Control the active Run/Goal through legacy aliases (`goal-clear` only after it is complete, failed or cancelled). A board Goal whose structured planning ends `failed` is terminal (`canReplan: false`, `replanLockedReason: "goal_origin"`, and revising its planning session does not revive it): fix the inputs (spec/limits) and `goal-clear` + recreate the Goal. |
| `bb orchestrate decide <invocation\|preflight\|plan-review\|goal\|goal-plan\|planning-mode\|run-config> <subject> [--context <text>] [--with-invocation] [--json]` | Ask the optional decision model for an advisory classification (or lane + autonomy config; prints confidence, probabilities and a hint on error). |
| `bb orchestrate run <create\|list\|get\|submit\|approve\|request-changes\|pause\|resume\|cancel\|retry-blocked\|clear\|lane\|replan\|accept\|reject> ... [--json]` | Operate a thread-origin Run: `create "<objective>" [--lane <lite\|full>] [--autonomy <supervised\|auto>] [--doneWhen <cmd>] [--limits <text>] [--planInput <text>] [--attachment <path>...] [--provenance-file <json>] [--grill]` starts the Run for this thread (CLI fallback for `orchestrate_run`), list/get status, submit a plan file with `--plan-file --generation --lane`, approve with `--planVersion --generation`, change lane/replan, accept/reject a card awaiting review (`accept --comment <citation>` for judged criteria), pause/resume/cancel/retry/clear. `get` with `--thread` or `--project` resolves the active Run. |
| `bb orchestrate preflight-advice [--thread <id>] [--request <text>\|--request-file <path>] [--json]` | Read and consume the pending composer preflight advice (lane + autonomy + provenance) for that thread and project/request hash; a second read returns null (absent, expired or text-mismatched). |
| `bb orchestrate decide-check [--json]` | Test the configured decision endpoint, model and API key. |
| `bb orchestrate escalate [--card <id\|key>] [--kind question\|scope-decision\|conflict] [--target human\|coordinator] --message <text> [--project <id>] [--json]` | Park an active card with an escalation note for the human or the project coordinator; same behavior as `orchestrate_escalate`. |
| `bb orchestrate coordinator --message <text> [--title <t>] [--project <id>] [--autoCreateGoals] [--autoCreateCards] [--autoStartCards] [--autoApprovePlan] [--autonomy auto|supervised] [--freshThread] [--json]` | Spawn or resume a persistent project coordinator thread (bound to the `coordinator` stage) seeded with the project digest, current state (active goals, board counts, ready/in-progress/proposed/blocked cards, pending proposals), board path and your direction. `--freshThread` starts a new hidden run thread and leaves the stored coordinator thread untouched. Returns `reused` and `replacedStale` alongside the thread tuple. Automation-ready: the Coordinator dialog manages up to 10 check-ins per project through its **Check-ins** tab (**New check-in** form with its own prompt (up to 8000 characters), a schedule builder (Every day / Weekdays / Specific weekdays / Monthly / Custom cron, time, timezone) emitting the five-field cron, and name plus policy under **Check-in options**; defaults `0 9 * * *` and the browser timezone), creating/updating/deleting the BB automation through `bb automation create/update/delete` and showing each schedule, prompt and exact script. All check-ins message the project's single coordinator thread; the CLI can also be scheduled manually with `bb orchestrate coordinator --project "$BB_PROJECT_ID" --message "..."`. There is no separate Orchestrate scheduler. |
| `bb orchestrate intake --text <text> [--title <t>] [--kind <k>] [--deps <ids>] [--project <id>] [--json]` | Record free-form feedback as one `proposed` `Intake` Kanvas card (idempotent marker; `kind` must match a configured route; `deps` is a comma-separated list of existing Kanvas card ids the card waits for). |
| `bb orchestrate digest [--clear] [--project <id>] [--json]` | Show or clear the plugin-owned project digest (newest 12 terminal Run/Goal outcomes, capped at 1400 chars, injected into planner prompts and the coordinator). |
| `bb orchestrate prompts-export [--file <path>]` | Export customized prompt overrides as JSON (stdout by default). |
| `bb orchestrate prompts-import --file <path> [--json]` | Apply prompt overrides exported by `prompts-export` (prompt keys only, validated). |
| `bb orchestrate rules [--project <id>] [--json]` | List this project's typed policy rules (constraints and checks). |
| `bb orchestrate rule-add --type constraint\|check (--text <text> \| --command <cmd>) [--label <l>] [--scope always\|kind:<slug>\|files:<prefix>] [--disabled] [--project <id>] [--json]` | Add a project rule (max 30 per project). Constraints are injected into matching planner/worker prompts; checks run with verification. |
| `bb orchestrate rule-remove <id> [--project <id>] [--json]` | Remove a project rule. |
| `bb orchestrate rules-export [--project <id>] [--file <path>]` | Export this project's typed policy rules as JSON (stdout by default) for a versioned repo view. |
| `bb orchestrate rules-import --file <path> [--project <id>] [--json]` | Replace this project's rules from a JSON file exported by `rules-export` (validated; max 30). |

Agent tools (preferred inside a thread — they get the thread/project from context; an explicit `projectId` accepts a project id `proj_…` or a unique project name, and an unknown/ambiguous one is rejected with the known projects):
`orchestrate_roles`, `orchestrate_spawn({role|stage, prompt, title?, projectId?})`,
`orchestrate_stage({stage})`, `orchestrate_watch`, `orchestrate_dod`,
`orchestrate_topology({lane})`, `orchestrate_plan_review({plan, title?})`,
`orchestrate_decide({kind, subject, context?, withInvocation?})` (optional advisory decision; kind `run-config` asks lane + autonomy, `planning-mode` asks one-shot vs structured using the shared `decisionThreshold`),
`orchestrate_preflight_advice({text})` (read pending composer advice),
`orchestrate_run({objective, doneWhen?, limits?, planInput?, attachments?, lane?, autonomy?, provenance?, projectId?, grill?, grillRounds?})` (thread-origin Run owner),
`orchestrate_run_plan({runId, planGeneration, lane, tasks, criteria, protectedPaths?, interface?, assumptions?, risks?, answers?, notes?, verifyDone?, finalChecks?})`,
`orchestrate_run_review({runId, taskKey, verdict, summary, citations, lenses})` (current worker thread only),
`orchestrate_goal({objective, doneWhen?, limits?, planInput?, attachments?, projectId?})`,
`orchestrate_goal_packet({goalId, cards, protectedPaths?, verifyDone?, notes?})` (planner only),
`orchestrate_coordinator({message, title?, projectId?})`,
`orchestrate_propose({kind: "goal"|"card", title?, objective?, doneWhen?, limits?, planInput?, text?, taskKind?, deps?, policyToken?, projectId?})` (queues a proposal for the human to review in the annotated proposal dialog opened from the Coordinator dialog; deduped while pending and against open Kanvas cards or unfinished Goals (`created:false` with `duplicateOf`), max 20 pending; nothing starts until approved. For `card`, `deps` lists existing Kanvas card ids this card must wait for — they are stored on the proposal and written as the card's `deps` when approved, so the card stays blocked until those cards are `done`. A check-in policy run's `policyToken` with `kind:"goal"` creates the Goal immediately and applies its auto-approve/autonomy policy),
`orchestrate_intake({text, title?, kind?, deps?, projectId?})`,
`orchestrate_digest({projectId?})`,
`orchestrate_escalate({cardKey?, kind: "question"|"scope-decision"|"conflict", target: "human"|"coordinator", text, projectId?})` (a worker parks its running card as blocked, moves the Kanvas card back to todo and appends a note — `Question: <kind>: ...` for the human, `Escalation to coordinator (<kind>): ...` for the coordinator — then ends its turn instead of guessing; with `target: "coordinator"` and `coordinatorWakeEnabled` it also queues a coalesced wake for the project's coordinator thread. Disabled by `escalationEnabled: false`.),
`orchestrate_manual_override({projectId, goalId?, reason, paths?, mode: "ack"|"cancel_goal_and_cards", stop?})` (audited Goal Sync Guard override; `reason` is required and bounded. `ack` probes git and accepts only the current drift fingerprint; `cancel_goal_and_cards` stops when active (requires `stop: true`) then clears the Goal and marks its cards superseded. Both write a bounded audit record, one feed entry and one coordinator event; CLI: `bb orchestrate sync-guard status|override`).
`orchestrate_planning_start({request, projectId?, originKind?, originThreadId?, targetId?, mode?, lane?, autonomy?, doneWhen?, limits?, planInput?, attachments?, definitionOfDone?})` (`mode` defaults to the configured origin default — `runPlanningMode` for thread origins, `goalPlanningMode` for board origins; the `planning_start` RPC resolves it the same way),
`orchestrate_planning_get({sessionId})`,
`orchestrate_planning_answer_questions({sessionId, generation, version, answers})`,
`orchestrate_planning_first_reaction({sessionId, generation, version, text})`,
`orchestrate_planning_interface_pick({sessionId, generation, version, optionId, agreementNote?, agreesWithFirstReaction?})`,
`orchestrate_planning_interface_resolve({sessionId, generation, version, action: "answer"|"repair", answer?, challenge?, repairIds?})`,
`orchestrate_planning_challenge_interface({sessionId, generation, version, reason})`,
`orchestrate_planning_revise({sessionId, generation, version, feedback, challenge?, stage?})`,
`orchestrate_planning_cancel({sessionId, generation?, version?})`.

### Planning runner (plugin-owned)

Planning sessions are plugin-owned state in SQLite (`planning_sessions`, `planning_stage_records` for workflow outputs/receipts/errors, `planning_receipts`), exposed by RPCs `planning_start`, `planning_get`, `planning_list`, `planning_answer_questions`, `planning_first_reaction`, `planning_interface_pick`, `planning_interface_resolve`, `planning_challenge_interface`, `planning_revise` and `planning_cancel` (and the `orchestrate_planning_*` tools above). The skill does not own a second copy of planning state.

Structured full sessions run `shape` → `plan` (plan-workflow.js also runs the critic, recorded as its own `critique` stage) → batched `questions` gate when questions remain → `interface` when required (`comparisonRequired: false` records a reuse receipt; `comparisonRequired: true` records the verbatim first reaction before proposals, then waits for a pick, one bounded repair or a written challenge) → deterministic lint (`normalizeRunPlan`, `lintRunPlan`, `planVersionOf`) → conditional `plan-review` workflow (triggered by irreversible/hard-trigger wording, >2 tasks, >8 criteria, a real interface pick (not a reuse receipt), or a re-plan/scope change; otherwise recorded as `deterministic-lint-only`). Structured lite runs `lite-plan` → questions → lint → complete. One-shot runs `one-shot-plan-workflow.js` (single pass with self-audit) → lint → complete, with no questions, interface or plan-review stage; if the planner declares a required new interface direction (`requiresInterfaceDecision`), the session fails with `one_shot_requires_structured` instead of dropping it.

Every gate mutation requires the current `generation` and `version`; workflow outputs are token-bound (stage, attempt, generation, workflow run id) so late outputs are rejected after cancel or revision. Cancel and revise stop the in-flight workflow run and increment generation. On plugin startup non-terminal sessions reload from SQLite: waiting gates stay waiting, in-flight workflow runs reattach by run id without starting duplicates, and attempts interrupted before a run id restart once. `planning_revise` records human plan changes or a blocked plan review and re-runs from `shape` or `plan` in a new generation.

One interaction contract (`lib/planning-interactions.ts`) models every human gate across channels: batched questions, first reaction, interface option pick/challenge plus the bounded one-pass repair loop, plan changes, and final plan approval. `orchestrate_planning_get` returns the session plus the contract `interaction` and receipt history; thread-origin sessions answer through `createThreadPlanningAdapter`, which only accepts answers from the session's origin thread and routes final approval to the thread-origin Run awaiting approval. The Goal plan dialog uses `createGoalPlanningAdapter` over Goal UI state for plan approval and request changes. The `/orchestrate` skill drives thread-origin sessions through the same tools: `orchestrate_planning_start` with `targetId = run.id`, `mode = planningMode` and the Run's `lane`/`autonomy`, each gate answered with the matching `orchestrate_planning_*` tool at the `generation`/`version` read from `orchestrate_planning_get`, and the completed session's plan submitted to the Run with `orchestrate_run_plan` (plan tasks/criteria, answers, and the interface brief carrying `interfaceSelection` or the reuse receipt). The skill never renders or runs the planning reference workflows in shell; `planningMode` selects `structured` (full: shape → plan+critic → questions → interface → lint → conditional plan review; lite: `lite-plan` → questions → lint) or `one-shot` (single self-audited pass → lint, no gates), independent of `lane`, `reviewPolicy` and `autonomy`.

Board Goals with `planningMode: structured` plan through the shared runner instead of a planner thread: Goal creation starts a board-origin session carrying `targetId = goal id`, request changes revise that session in the next generation with the human feedback and updated inputs, a completed session is submitted through the shared plan pipeline (same `RunPlan` schema, lint and `planVersion`, storing answers and interface selection on the plan), a failed session fails the Goal with its error, and stopping the Goal cancels the session. One-shot Goals keep the single-pass planner thread with self-audit. `grill: true` (opt-in on `orchestrate_run`, `bb orchestrate run create --grill`, `goal_create`/`bb orchestrate goal --grill`, the `orchestrate_goal` tool, or the New goal dialog **Grill first** toggle) postpones planning until the question host runs a short bb `AskUserQuestion` interview (≤2 rounds, ≤10 questions per call, 2–4 concrete options, recommended first): thread-origin Runs run it in the origin thread before `orchestrate_planning_start` and pass `grill`; board Goals record it with `orchestrate_goal_grill_record` and stay gated (`grill.status === "waiting"`) until answered. `goal_create`, `orchestrate_goal`, `run_create` and `orchestrate_run` also accept `grillRounds` together with `grill: true` for an already-settled standalone `/orchestrate-grill-me` interview: the Goal/Run stores `grill.status === "answered"` at creation and starts or inherits planning with those fixed decisions without spawning a question host or re-asking (`orchestrate_planning_start` uses the persisted answered grill when called without `grill`). The standalone `/orchestrate-grill-me` plugin skill runs only that interview in the current thread (never edits files or starts work), prints the settled decisions, assumptions and open risks, and asks the next step through `AskUserQuestion` (header `Next step`, English question, options Thread Run in this thread `(Recommended)`, Board Goal, Refine / ask more questions, Stop here); Refine can ask more frontier questions, revisit settled decisions or restart from scratch, updates the summary and re-offers the gate without creating anything unless Thread Run or Board Goal is explicitly chosen. Both creation paths pass the settled rounds via `grillRounds` with `grill: true`. The board question host is the Goal's usable origin thread, else the project coordinator thread; timeout, settled/archived/lost host, or a failed AskUserQuestion blocks the Goal with a reason (retry re-arms and re-prompts; `orchestrate_planning_questions_fail` covers the board `questions` gate). Board `questions` gates likewise ask via bb `AskUserQuestion` in that host thread (never an inline textarea in the Goal dialog; the dialog shows waiting plus a link to the host), use structured items (`{ id, question, options (2–4), recommended, multiSelect? }`; legacy/custom strings or optionless items are converted to 2–4 options with recommended first before asking), and record answers through `orchestrate_planning_answer_questions`. The Goal plan dialog resolves the session through `planning_list` and polls `planning_get` while the Goal is `planning`, rendering stage progress for the current generation plus the waiting gate, then the plan review once the Goal is `awaiting_approval`. Item identity is explicit in the UI (`lib/planning-view.ts`): questions are `q1…qN` in plan order and answers are submitted as `{id, question, answer}` into the `answers` receipt; interface options keep the runner's option ids (`A`, `B`, `hybrid`) with hybrid/tradeoff shown, the picked id becomes the selection and the other ids are recorded rejected. Settings → Origin defaults explains both planning strategies and the New goal dialog's Advanced options repeats the chosen strategy's explanation beside the per-Goal override; the dialog header shows the Goal's `planningMode`.

### Coordinator proposals and schedules

The coordinator thread cannot call `orchestrate_goal`, `orchestrate_run`, `orchestrate_spawn` or `orchestrate_intake`, nor start, approve, accept, cancel, pause, resume, retry, replan, clear or re-message the coordinator through the matching `bb orchestrate` CLI/tools; those fail with `coordinator_must_propose`, `coordinator_human_control` or `coordinator_loop`. It calls `orchestrate_propose` instead. The Coordinator dialog lists pending proposals as a compact queue (toolbar button shows the count); opening one shows the same large annotated review dialog used for Goal plans, with the full objective/text, Done when, Limits, starting material or card kind, a per-Goal `auto`/`supervised` autonomy selector, annotations and general comment, **Approve**, **Dismiss** and **Request changes**. Approving a `goal` creates the Goal through the planner with that autonomy, approving a `card` files a `proposed` Intake card carrying the proposal's `deps` (a duplicate card is reported, nothing duplicated), **Request changes** dismisses the proposal and sends the annotations plus comment to the coordinator thread to revise, and dismissing starts nothing. The review dialog shows a card proposal's `Waits for: <ids>` line and the coordinator prompt tells the agent to pass `deps` (the last card of the chain, e.g. the final docs/verification card) whenever the proposed card touches files of a card still in flight or not yet done. Decisions persist in plugin kv and are rejected if repeated.

Orchestrate does not schedule itself. The Coordinator dialog manages BB script automations (`Coordinator check-in` by default) per project: its **Coordinator** tab holds proposals, the message composer and setup, while its **Check-ins** tab (badge with the scheduled count, repeated as a clock chip on the toolbar button when at least one exists) holds the list and the create/edit form; the form carries a schedule builder (Every day / Weekdays / Specific weekdays / Monthly / Custom cron, time, timezone defaulting to browser timezone) that emits the five-field cron (default `0 9 * * *`), and **Check-in options** exposes name and automation policy. Creating calls `bb automation create` and stores the fields with its id; existing check-ins list schedule, prompt and script and support **Edit** (loads the prompt and options back into the Check-ins form under an **Editing <name>** heading, then `bb automation update`) and **Remove** (`bb automation delete`, two-click confirmation with an outlined button beside Edit, tolerating an already-deleted upstream automation); new check-ins are capped at 10. Each check-in has an optional policy (`autoCreateGoals` default off, `autoCreateCards` default off for the coordinator's Goal-vs-card decision, `autoStartCards` requiring auto-create cards to approve and start the created card, `autoApprovePlan` requiring auto-create Goals, `autonomy` `auto`|`supervised`) passed as `--autoCreateGoals] [--autoCreateCards] [--autoStartCards] [--autoApprovePlan] [--autonomy auto|supervised]`; it lets `orchestrate_propose` with the run's short-lived `policyToken` create Goals or cards immediately (Goals use the planner, which splits them into dependent cards) and optionally approve their first plan or start auto-created cards, while kinds the policy does not enable still wait. `freshThread` (off by default, `--freshThread`) runs each check-in on a new hidden coordinator thread instead of reusing the stored coordinator thread and its history. Manual automation creation and the CLI fallback are in README **Coordinator schedules**. The `coordinator` stage must be bound to a role first; the modal and setup dialog show setup status and warn when the plan stage or a configured task route's stage is unbound. The run's `policyToken` is accepted only by `orchestrate_propose` for that project and coordinator thread, and is revoked when the next coordinator message starts, when the coordinator thread settles, or after 10 minutes.

## Watchdog

An event handler on `experimental_thread.settled` nudges a tracked child (and a
tracked orchestrator parent) whose turn ended `completed` with no
`lastAssistantText`, up to `maxResumeAttempts` (Settings → Plugins → Orchestrate).
On the cap it stops tracking and tells the parent thread once. Successful
completions, failures, archives and deletions drop the record immediately. No
timer or background service runs: with zero watched threads the handler is a
single map lookup.

## Runs (unified driver) and Goals (board mode)

Every active objective is a **Run** record in plugin kv (record key = run id; legacy project-keyed `goals` records migrate on load, preserving unparseable data in `runs_backup`/`goals_backup`; history is retained until `clear`/`dismiss`). A Run has orthogonal axes: **origin** (`thread` from `/orchestrate` or `board` from the New goal button), **lane** (`lite` or `full`; `direct` creates no Run), **autonomy** (`supervised` or `auto`), **planningMode** (`one-shot` or `structured`), plus `planGeneration` and `planVersion`. Proof and lifecycle are shared: criteria carry a shell `command?` (exit 0 = observed) or a judged `verify`; `auto` requires a command on every criterion; submitting a plan with judged criteria to an `auto` Run downgrades it to `supervised` with reason `plan-lint:auto_without_command` recorded in `provenance.overriddenBy` and `run.error` (approval still re-lints and rejects impossible `auto` state); `supervised` pauses each green supervised/judged card at `awaiting_review` for human Accept/Reject. Thread-origin Runs use `reviewPolicy: "lenses"`: the worker must call `orchestrate_run_review` with correctness+standards lenses (plus ui when the task is UI), unique lens entries, non-empty citations, findings=0 for `passed` and findings>0 for `fixed`; missing or invalid review evidence fails the attempt and blocks after one retry, and accepting judged criteria requires a human comment citing evidence. Board-origin Goals default to `reviewPolicy: "commands-only"`; enforcement is driven only by `reviewPolicy`, so any record carrying `lenses` requires review evidence regardless of origin. `planningMode` records the planning strategy per Run/Goal: settings `runPlanningMode` (default `structured`) and `goalPlanningMode` (default `one-shot`) apply by origin, overridable per Goal on `goal_create`/`orchestrate_goal`/`bb orchestrate goal --planningMode` and per Run on `run_create`/`orchestrate_run`/`bb orchestrate run create --planningMode`; records stored before the field existed read as their origin default. One active Run per project is allowed for both origins (`run_active` / `goal_active`); terminal Runs are read-only.

Thread-origin Runs (`/orchestrate`):
1. The origin thread creates a Run with `orchestrate_run` after choosing lane/autonomy (CLI fallback: `bb orchestrate run create`; it does not spawn a planner). The Run bar and the thread header show `Run: <objective>`, planVersion/planGeneration and board errors; planning does not mutate Kanvas until a plan is submitted.
2. The origin thread shapes, plans and submits with `orchestrate_run_plan({runId, planGeneration, lane, tasks, criteria, ...})`. The server normalizes and lints the plan (verify-only tasks `files: []` or omitted, `deps`/cycles, task-level `protectedPaths`, optional `command`), computes the canonical `planVersion`, materializes draft Kanvas cards under a Kanvas group named after the objective in `proposed` state (never runnable, no `yolo`), and stores the cards on the Run for the preview; a stale planGeneration, mismatched lane or draft board sync failure is rejected deterministically (`stale_plan_generation` / `lane_mismatch` / `board_sync_failed`) without starting execution.
3. Human approval (`run_approve` with the current `planVersion` and `planGeneration`; the Run bar and CLI do this) snapshots protected files, re-verifies each draft card still exists in `kanvas.json`, promotes those same IDs from `proposed` to `todo` (`yolo:false`) and starts the runner, which notifies the origin thread. Request-changes/replan/cancel mark old `proposed` drafts `Superseded` with a note before clearing them; no other state or delete is required. Before every spawn the runner guards and restores all protected baselines (drift blocks the card without spawning); after each worker it guards again, requires valid review evidence when `reviewPolicy=lenses`, runs each card's commands plus regressions of green dependencies, retries the same worker once with failure/review feedback then blocks, and runs final checks.
4. Lane changes: while `planning` or `awaiting_approval`, `run_lane_set`/`run_replan` (or the topology badge) invalidates the pending plan and increments `planGeneration` with a deterministic message. `run_replan` is also allowed while `running`/`paused` only if no card has ever started (old `proposed` drafts are marked `Superseded` with a note, then cleared; post-materialization replan errors as `replan_requires_new_run`); once a card started, lane is locked (`lane_locked`) and a scope change requires a new Run. Terminal Runs are read-only (`run_terminal`); thread topology metadata may still be changed afterwards for the next task, and `direct` cancels the Run and leaves no active Run. A card that is awaiting review is accepted with `run_accept` (judged criteria require a comment citation) or rejected with `run_reject` (blocked with feedback in the card note; Retry blocked re-queues it).
5. Board drift or a failed CAS write sets `boardError` on the Run (shown in the Run bar) and stays until a later successful board write; the runner keeps Run state authoritative and never silently recomputes from the board. The old per-card **Run card** button (`kanvas_run_card`) remains a legacy manual single-card path outside Runs.
6. Board-origin Goals start from the **New goal** button on the Kanvas toolbar or `bb orchestrate goal <objective>` and default to `autonomy: auto`, `lane: full`, `origin: board`, `reviewPolicy: lenses`, `planningMode: one-shot`; their planner calls `orchestrate_goal_packet` with cards (`doneWhen` per card, optional `files` the card expects to change, + `verifyDone`). Goal creation also accepts `gitCommit` (`off`/`per-card`/`per-goal`), `gitBranch` (`off`/`goal`) and `gitPush` (`off`/`branch`/`pr`) overrides, defaulting to the `goalGitCommit`/`goalGitBranch`/`goalGitPush` settings (all `off` by default), which thread Runs also inherit (no per-Run override); `gitPush` other than `off` requires `gitBranch: goal`; `pr` reuses an existing open PR and skips push/PR when the branch changes already match the origin default branch. Goal and Run records carry the concise `objective` (3..600 chars), `doneWhen`/`limits` (<=1000 chars each), an optional starting `planInput` (<=20,000 chars) and up to 5 text `attachments` (64 KB each, 128 KB total); the planner prompt appends this material explicitly as human-provided starting input, not an approved contract, even for board Goals. Request changes accepts `{comment?, annotations?, inputs?}`: annotations + comment alone, edited inputs alone, or both; edited fields are persisted, the pending approval/drafts are cleared, the previous plan is kept for the next planner, and `goalGeneration`/`planGeneration` increments. For thread Runs the origin notification starts with the actionable next step and points to `bb orchestrate run get <id> --json` for full `plannerFeedback`, `previousPlanMarkdown` and updated inputs (the notice itself may truncate long feedback). The packet is a compact input adapter: the server converts it through `normalizeRunPlan` into the canonical `RunPlan` at submission and stores only `plan` (`packet` is kept nullable for legacy migration and written `null`). Both origins share one submission pipeline (lint, `auto`→`supervised` downgrade, protected-path validation before any board write, single markdown builder, `proposed` drafts under `Run:`/`Goal:` groups), one approval pipeline (strict CAS on `planVersion` + `planGeneration` for both origins, promote existing drafts or materialize once, no orphan adoption, snapshot, final checks from `plan`), one worker brief (task contract, criteria, protected paths, lastError on retry) and origin-neutral labels. Compatibility aliases `goal_*` operate on the project's active Run/Goal record. Pause/resume/stop/retry-blocked, reload handling, protected snapshots/guards before spawn and after settle, retries with feedback and final checks are shared by both origins; Run provenance (`provenance.config.source: model-advised|human-chosen|default`, per-question choices, `overriddenBy`, `invocationOverridden`) is stored on the record; when composer advice had no lane, the skill merges the second `run-config` decision outcomes into `choices.lane` and `choices.autonomy` (plus its `model`/`latencyMs` when needed) instead of leaving them null.


When `goalWorktreeEnabled` is enabled (default off), each Goal gets one managed worktree before its first card spawns (`git-worktree` environment, `hold: user`), reused by its workers/reviewers/fix threads; the Kanvas board stays in the canonical project checkout. A git-ignored `node_modules` in the canonical checkout is symlinked into the worktree for local tooling. The workspace is deleted after clean completion and preserved with a warning when dirty; a failed setup blocks the card with `workspaceError`. Goal state is stored in plugin kv keyed by Run id under `runs` (legacy `goals` migrate on load); cards and notes live in `kanvas.json`, with pre-approval drafts in `proposed`. The runner
never edits tests or checks. The board is written in Kanvas's canonical JSON layout.

## Thread topology badge

The `/orchestrate` skill chooses a lane (`direct`, `lite` or `full`) and calls
`bb orchestrate topology <lane>`; the thread header then shows a compact row with the lane label,
expected steps, Run status/autonomy and a **Change** action. Changing the lane in the header updates the thread's
plugin metadata, applies `run_lane_set` when a thread-origin Run is active, and sends the orchestrator a deterministic message so it follows the new lane from the next step. While a Run is planning or awaiting approval the change invalidates the pending plan (`planGeneration`++). Once a worker starts it is locked; terminal runs show no Change action. The badge is omitted on threads that never set one. The thread header also renders the Run bar (planVersion/planGeneration, boardError, Review plan/Re-plan and control actions).

## Optional decision model

The decision model is not required: with no API key, Orchestrate behaves exactly as before. When configured in **Settings → Plugins → Orchestrate → Decision model**, it speaks the same System One API as Project Router (`POST {decisionBaseUrl}/systemone`, `{model}`, `state`, one or more named `choice` questions with criteria) and returns per-question `status:"ok"` outcomes with `choice`, `confidence`, `confident`, `threshold`, `probabilities`, `model`, `latencyMs`, or `status:"error"` with `kind`/`message`. `run-config` asks `lane` + `autonomy` in one call (and `invocation` with the gate when the composer toggle `decisionInferRunConfigEnabled` is effective); each invalid/missing answer degrades that question alone (inconclusive), never the whole call.

- **Composer detector:** with `decisionDetectorEnabled` (default on), checks run after you stop typing (default `3000` ms debounce): the composer toggle ring fills during the wait, then spins while the request is in flight, and the banner states whether it is waiting for a typing pause or awaiting the decision model. Explicit `/orchestrate` or clear orchestrate intent in a new-thread/thread composer is checked once; when `decisionInferRunConfigEnabled` is effective the same System One call also asks `lane` and `autonomy` (criteria: lane lite/full, autonomy supervised/auto). If the model confidently says a direct change is enough, a card says so and offers **Use Orchestrate anyway** (honored) or **Send directly** (strips the invocation); sending is never blocked, and pressing send keeps the prompt as typed. On **Orchestrate looks appropriate** / **Use Orchestrate anyway** the card shows `Run: <lane> · <autonomy> [Change]` with visible lane/autonomy overrides (`decided at preflight` when lane is inconclusive; autonomy defaults `supervised`). Accepting writes pending preflight advice for the thread (`preflight_advice_set` keyed by request hash, short TTL) carrying provenance choices; **Use Orchestrate** on a suggestion also adds the invocation and sends. Sending is never blocked while a check waits or runs; a **Send without checking** button skips the wait, errors never block sending, and unconfigured detectors stay silent. Drafts that do not mention Orchestrate and do not start with another slash command are checked too; if the model is confident Orchestrate fits, a card offers **Use Orchestrate** (adds the invocation and sends) or **Send as is**. Suggestion sending is never blocked and errors stay silent. At most one request is in flight per composer; the latest text trails it.
- **Composer toggle:** the Workflow icon in the composer action row shows whether the detector is on. Its ring fills over the waiting delay (debounce or suggestion throttle) and spins while the request is in flight; the tooltip separates toggle state/action from a **Now** block for the active wait, throttle cooldown or request. Clicking mutes or unmutes it for that composer only, in memory; it is disabled when the model is not set up or the detector is off in settings.
- **Debounce and throttle:** composer checks debounce by `decisionDebounceMs` (default `3000`, system minimum `150` ms, maximum `5000`); suggestion request starts throttle by `decisionSuggestionThrottleMs` (default `15000`, system minimum `3000` ms, maximum `120000`). Settings values below the minimum are clamped by the server and the settings schema rejects them.
- **Goal dialogs:** the Goal create dialog shows a debounced advisory hint (`goal` / `orchestrate` / `direct`); the plan-review dialog shows `looks_ready` / `needs_attention`. Both are hints only and never block Create or Approve and run.
- **Skill/agent/CLI:** `orchestrate_decide` / `bb orchestrate decide` exposes `invocation`, `preflight`, `plan-review`, `goal`, `goal-plan`, `planning-mode` and `run-config` (lane + autonomy; `--with-invocation`). In `/orchestrate`, step 0 first reads `preflight-advice` for the thread and request hash; advice skips the lane question, otherwise `decide run-config` is one advisory call and only an inconclusive lane falls back to the single human question. Plan-review is only an extra trigger beyond deterministic lint. Hard triggers and explicit human choices always win. Errors are reported with plain-language title, hint and Retry/Open settings; `status:"error"` (including `setup`) means continue without the model.
- **Settings:** `decisionBaseUrl` (default `https://api.typesafe.ai/v1`), `decisionModel` (`jev-latest`), `decisionApiKey` (secret; empty disables), `decisionThreshold` (default `0.7`), `planningModeAuto` (default off: the decision model picks `one-shot`/`structured` for new Runs/Goals using `decisionThreshold` over `runPlanningMode`/`goalPlanningMode`; explicit per-Run/per-Goal/`--planningMode` overrides still win, low confidence or failure falls back to the origin default), `decisionDetectorEnabled` (default `true`), `decisionInferRunConfigEnabled` (default `true`; the checkbox is editable only while the detector is on and the decision model is configured), `decisionDebounceMs` (default `3000`), `decisionSuggestionThrottleMs` (default `15000`), `decisionInstructions` (extra prompt text). `decide-check` tests connectivity; the Decision model tab shows Connection status and friendly verification notes. The API key is per plugin and never returned to the UI.

## Settings

Open **Settings → Plugins → Orchestrate** for the grouped **Orchestrate settings** screen:

- **General:** `hideWorkerThreads` (default on: Orchestrate work threads spawn with `visibility: hidden` so they stay out of the BB sidebar, the coordinator thread stays visible, and the setting applies to threads spawned after saving), watchdog enable, max resume attempts, optional Kanvas board path, and **Coordination**: `overlapGuardEnabled` (block a card before spawn when its declared files overlap a card running in the same checkout under another project), `escalationEnabled` (workers may call `orchestrate_escalate`), `coordinatorWakeEnabled` with `coordinatorWakeCoalesceMinutes` (window for one digest turn; 0 wakes on the next tick) and `coordinatorWakeMaxPerHour` (turns per project per hour; over the cap batches are dropped and logged). Review policy: `reviewRoundCap` (default 1; normal tasks get one targeted repair/confirmation round after failed acceptance or blocking findings, high-risk tasks get at least 2 localized rounds plus confirmation), `freshWorkerContext` (default on: retry attempts and review rounds get a new worker thread with a structured brief/digest instead of an ever-growing resumed conversation; `false` keeps same-thread resume), `adaptiveReasoning` (default on: start at the configured stage/role level and escalate by evidence), `maxReasoningSteps` (default 1; escalation only after repeated failure/confirmation), and the worker budget (`workerTurnBudget` default 60, `workerTimeBudgetMinutes` default 45, tiered by risk: low 12/8, normal 30/20, high uses configured values). Low-risk docs/config-text/test-only tasks skip LLM review; each review round uses one fresh generalist reviewer (two independent passes on high-risk tasks, deduped before verification) plus one global verifier for critical/high candidates only; medium/low go to backlog unverified; deterministic command criteria skip the acceptance agent; `review.telemetry` records reviewerAgents, verifierAgents, acceptanceAgents, verificationCandidates and skippedBacklogVerifications.
- **Flow:** the pipeline (both lanes in execution order, each stage with its bound role, the prompts it uses and an inline role selector), the Roles editor (provider/model/reasoning, inherit checkbox, extra instructions), the capability ledger, Auto-follow policy and the Watchdog watched-thread list; extra stages such as `worker-ui` are added and bound under **Custom stages**.
- **Team:** task-kind routing rows (kind → worker stage, lenses, UI lens policy, escalation/review/verify/acceptance stages) with inline validation, **Review lenses** (built-in lenses plus custom lens editor) and the follow-ups section: grouped-Goal vs cards mode (`followUpMode`), per-project overrides (`followUpModeOverrides`, `projectId=mode` pairs), the effective-behavior preview and the discovery toggle (`discoverFollowUps`).
- **Decision model:** System One endpoint/model/API key, threshold, detector toggle, the lane/autonomy inference toggle (visible with the detector and editable when the model is configured), debounce/throttle settings, extra instructions, connection status and **Test decision model**.
- **Prompts:** subtabs **Goal & Kanban**, **Workflow** and **Review**, each prompt with a confirmed **Reset to default**; **Reset all** is confirmed too and restores every setting/prompt plus removes the stored API key.

BB's provider/model picker configures agent execution models, not System One decision endpoints, so this configuration stays explicit instead of reusing the execution picker. Use **Test decision model** to verify the configured endpoint/model actually answers as a decision model; errors explain what to fix.

Settings keys: `watchdogEnabled`, `maxResumeAttempts`, `resumePrompt`, `kanvasBoardPath`, `definitionOfDone`, `reviewRoundCap`, `freshWorkerContext`, `adaptiveReasoning`, `maxReasoningSteps`, `workerTurnBudget`, `workerTimeBudgetMinutes`, `decisionBaseUrl`, `decisionModel`, `decisionApiKey`, `decisionThreshold`, `decisionDetectorEnabled`, `decisionInferRunConfigEnabled`, `decisionDebounceMs`, `decisionSuggestionThrottleMs`, `planningModeAuto`, `runPlanningMode`, `goalPlanningMode`, `decisionInstructions`, `goalGitPush`, `discoverFollowUps`, `followUpMode`, `followUpModeOverrides`, `overlapGuardEnabled`, `escalationEnabled`, `coordinatorWakeEnabled`, `coordinatorWakeCoalesceMinutes`, `coordinatorWakeMaxPerHour`, plus the prompt keys below.

`definitionOfDone` is the shared Definition of Done baseline; an empty value falls back to the built-in default. It is appended automatically to board Goal planner prompts, shared Run/Goal worker prompts and Kanvas run-card prompts, and read by `/orchestrate` through `bb orchestrate dod`. Goals snapshot it at creation.

Goal/Kanban prompt templates are validated on save against their placeholder sets (empty falls back to the default):

- `goalPlannerPrompt`: `{{objective}}`, `{{doneWhen}}`, `{{limits}}`, `{{projectRoot}}`, `{{goalId}}`, `{{feedback}}`
- `goalWorkerPrompt`: `{{cardId}}`, `{{cardTitle}}`, `{{cardDesc}}`, `{{doneWhen}}`, `{{objective}}`, `{{projectRoot}}`, `{{protectedPaths}}`
- `goalRetryPrompt`: `{{cardId}}`, `{{cardTitle}}`, `{{attempt}}`, `{{maxAttempts}}`, `{{failure}}`
- `kanvasCardPrompt`: `{{cardId}}`, `{{cardTitle}}`, `{{boardPath}}`, `{{kanvas}}`, `{{script}}`, `{{fallbackScript}}`

Workflow prompt settings are read through `bb orchestrate prompts --json` and added to workflow args by `/orchestrate`; scripts fall back to defaults if unavailable:

- **Workflow:** `shapePrompt`, `planPrompt`, `planCritiquePrompt`, `litePlanPrompt`, `interfaceProposalPrompt`, `interfaceHybridPrompt`, `interfaceContrastPrompt`, `planReviewPrompt`
- **Review:** `reviewCorrectnessPrompt`, `reviewStandardsPrompt`, `reviewUiPrompt`, `reviewVerifyPrompt`, `reviewAcceptancePrompt`

Per-role **instructions** remain the stage-prompt mechanism: edit them in **Settings → Plugins → Orchestrate → Flow** (stored in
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

- **Workflow agents** (`shape`, `plan` including the lite-plan and one-shot workflows,
  `interface`, `review`, and `plan-review` when its conditional gate runs): the
  planning runner resolves the stage's tuple, substitutes it into `__PROVIDER__` /
  `__MODEL__` / `__REASONING__` and validates and runs the script; only the manual
  fallback (worker review workflow) still resolves tuples in the skill shell.
- **Pre-implementation plan review:** deterministic lint always (`lintRunPlan` in
  the planning runner, `plan-lint.sh` in the skill's manual fallback); when
  judgment is warranted, `plan-review-workflow.js` runs one fresh workflow agent
  at the `plan-review` stage tuple reading the session's linted plan (planning
  runner) or the packet from `$BB_THREAD_STORAGE/orchestrate-plan.json` by path
  (skill manual fallback).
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

Recommended bindings shipped by experience: `shape -> shape`, `plan` (including
lite) -> `plan`, `interface -> interface` and `plan-review -> plan-review` at
medium reasoning; `worker -> worker` at medium (raise to high for risky code);
`review -> review`: generalist medium; confirmation/delta
uses `review-delta` when bound or the review binding; `verify` and `acceptance`
default to low. A stage binding's `--reasoning` override beats the role level,
which beats the medium default; `adaptiveReasoning` escalates one rung only
after repeated failure/confirmation or a failed runner command (capped by
`maxReasoningSteps`). Setting `adaptiveReasoning: false` keeps configured
reasoning levels static.

Review findings follow a blocking rubric: a **verified** critical/high finding
(concrete reachable bug, regression, security/data-loss issue, contract/DoD
violation or failing test/build) blocks and starts a fix round. Medium/low findings (standards polish, maintainability, hypothetical edge cases, UI polish without a demonstrated failure) go directly to non-blocking backlog without a verifier agent or another cycle; they are listed in the Kanvas board review note and final
Run summary (`non-blocking follow-up(s) pending your decision`) so the human can
decide whether to address them. Pre-existing or unverified findings never block.
The runner reuses verification results for an identical tree hash + command
signature across cards in the same Digest Run (`verificationCache`). Round 1 of
a digest is scoped to the task's declared files (unrelated dirty files in the
workspace are excluded); later rounds send only the delta. A recorded
`passed` verdict locks the worktree: if the tree changes in reviewed scope
afterward, the runner blocks the card for human inspection instead of spending
another review round.

`commands-only` is the delegation contract for an external gate or human
review: every acceptance criterion and the Definition of Done must be proven by
runner commands (`auto` requires a command per criterion; judged-only criteria
block under `auto`). No LLM review lenses, verify pass or acceptance round runs;
the runner's command results are the review evidence. External hooks/gates own
any further judgment and must fail a command or report back to the card.

## Stage -> role bindings

Stages (`shape`, `plan`, `plan-review`, `interface`, `worker`, `review`, `verify`
plus custom names) can be bound to a role in the Orchestrate page ("Stages -> roles")
or with `bb orchestrate stage-set <stage> <role>` (role `none` unbinds).
`bb orchestrate stages --json` returns the bound role per stage, with the
resolved tuple (an `inherit` role resolves against the current thread context
when one exists; a threadless CLI call prints empty values).

Task-kind routes (`taskRoutes` in config) choose the built-in `ui` lens policy
(`uiLens: auto|always|never`; `auto` follows the task's `ui` flag), and may add
custom review lenses (`lenses: ["security", ...]`) beyond the baseline
`correctness` + `standards`. Custom lenses are defined in settings as
`reviewLenses: [{ name, prompt }]` (lowercase slug names, not
`correctness`/`standards`/`ui`), are exposed by `bb orchestrate lenses --json`,
and the review workflow receives their selected definitions through
`args.customLenses`; each becomes an additional focus checklist in the single generalist review. A stage's bound role
instructions are prepended to worker spawns and appended to the review,
verify and acceptance workflow prompts when that stage is routed.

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
locally by [pele.run](https://pele.run); Mermaid diagrams are display-only and
never anchorable. Selecting text in the rendered plan with mouse or touch (or
acting on an existing browser selection) opens an annotation composer beside
the selection, clamped inside the visual viewport. Saving the note
highlights that range with a numbered marker (numbered in annotation order and
renumbered on removal). Selections shorter than 3 or longer than 1000
characters, outside the plan container, inside a Mermaid diagram or crossing a
diagram boundary are ignored and create no annotation. At most 20 annotations
can be saved per review; a further save is refused with a visible message and
existing annotations stay. Clicking a highlight, a numbered marker or a summary
entry (or Enter/Space on a marker/entry) edits or removes that annotation;
selecting an already-annotated exact range opens it instead of duplicating.

A fresh review has no annotation region: the compact `Annotations (N)` count
toggle appears only once at least one annotation exists. It opens and closes the
collapsible annotation summary on demand as an overlay over the plan that never
reserves or narrows plan width; collapsing or closing it keeps in-plan
highlights visible. The optional labelled **General comment** field sits in the
bottom action area with **Cancel**, **Request changes** and **Approve plan**.
At compact widths the composer and editor stay clamped inside the visual
viewport and the summary docks inside the plan area; saved annotations,
markers, the summary, the general comment and verdict actions are fully
keyboard operable with distinct accessible names, visible focus rings and
numbered non-colour markers. **Request changes** needs at least one annotation
or a general comment. **Maximize** opens a full-screen dialog with focus kept
inside; Esc closes the open inline editor first, then an open summary, then
restores a maximized review, and any verdict closes it. The tool returns the
verdict as text — approved with optional notes, changes requested with the
annotations, or an error when cancelled or malformed — so the agent must not
implement the plan without approval.

The submitted payload keeps the unchanged top-level shape
`{verdict, annotations, comment}`: **Approve plan** submits
`{verdict: "approved"}` and **Request changes** submits
`{verdict: "changes_requested", annotations, comment?}`. Each annotation keeps
`quote` and `note` (note at most 1000; the composer requires a 3..1000 character
selection, while the wire accepts any non-empty quote up to 1000) and may carry an
additive, optional, bounded locator — `occurrence` (non-negative integer index
among identical occurrences of the quote in the flattened plan text) plus
`prefix`/`suffix` context of at most 60 characters — so the planner can tell
repeated quotes apart. The locator is advisory and never changes the verdict
contract; legacy `{quote, note}` annotations remain valid and the server
accepts at most 30 annotations. An empty general comment normalizes to absent,
and changes requested needs at least one annotation or a non-blank comment.
Client-only ids and ranges are never serialized.

The Goal plan dialog reuses the same annotated reviewer (`AnnotatedPlan`):
it supports selecting text for inline annotations, the collapsible summary, a
general comment, and its own **Edit inputs** panel for the objective, final
verification command, constraints, starting plan/spec and attachments. Saving
edited inputs or requesting changes sends annotations, comment and the changed
inputs to a fresh planner (board Goals) or wakes the origin thread (thread Runs)
with feedback in `plannerFeedback`, the prior plan in `previousPlanMarkdown` and
the updated fields; annotations/comment alone and input edits alone are both
valid. Approving promotes the already-visible `proposed` draft cards and starts
the runner. The inline-comments marketplace plugin is neither required nor
installed — the flow is implemented in-house with no added dependency.

`bb orchestrate plan-review --plan ...` exercises the same form from the CLI
(prints the submitted value).

## Kanvas board

The Orchestrate page is the [Kanvas](https://github.com/XMihura/Kanvas) board
(roles and stage bindings live in **Settings → Plugins → Orchestrate → Flow**) and opens
`kanvas.json` from the selected project's
default source folder (override with `kanvasBoardPath` in
**Settings → Plugins → Orchestrate → General**; empty means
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
`.claude/skills/kanvas/`), and creates `AGENTS.md` only if the project has none; the one legacy
line earlier versions wrote there (`Plan and track work on the Kanvas board; follow .agents/skills/kanvas/SKILL.md.`)
is rewritten in place to the scoped Kanvas line (use the board when the user mentions it or a
Goal/Run drives the thread), and when `AGENTS.md` lacks the skill line the toast shows the line to
add; the rest of existing `kanvas.json` and `AGENTS.md` is never overwritten. Kanvas recommends
committing `kanvas.json` and `.agents/` with the project.

Cards keep a `history` list of state moves (`at`, `by`, `from`, `to`, and `thread` when the CLI ran
in a BB thread): board clicks and Overview approve/complete record `human`, runner moves record
`agent`. Goal/Run draft cards materialize under a neutral group named after the objective; legacy
`Goal: ...`/`Run: ...` groups still match, and the Kanvas CLI warns when a proposal targets a legacy
or all-done group. The Overview marks approved-unstarted cards **Ready · not started** (nothing runs
until a Run card, chain/Goal or agent starts one), and the approve dialog warns when an unfinished
Goal/Run could pick the approved cards up right away.

The **Flow** settings tab shows the pipeline (both lanes in execution order, each stage with its bound
role and inline role selector), the Roles editor (provider/model/reasoning, inherit checkbox,
extra instructions), the capability ledger, Auto-follow policy and the Watchdog list.

Queue conventions for cards the Run card hands out (from the queue-engineering
loop): one behavior per card, edge cases in the description, and a `Done when:`
command that exits 0. The worker works one card at a time, reruns existing
checks so a card cannot break finished work, and never edits tests to make them
pass. A card that contradicts finished work or cannot be done honestly is not
faked: record the conflict and options with `kanvas.py note`, ask the human
with `kanvas.py ask`, and `kanvas.py pause` it back to `todo`.
