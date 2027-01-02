---
name: orchestrate
version: 1.9.0
description: Orchestrate plugin skill — configure roles, stage bindings, watchdog, Kanvas board, plan review and verified Goal mode, or own a non-trivial task end to end (shape, plan, interface decision, plan review, delegate, review and verify) with fresh workers and observed evidence.
---

# Orchestrate

Use when the user wants THIS thread to own a task end to end: pick the right topology (direct, lite or full orchestrate), shape it, plan it, decide its interface direction (when it has one), review the plan, delegate the code to spawned `pi` worker threads, and call it done only when every acceptance criterion has observed evidence and a fresh review came back clean.

## First action — make the runner tools available (hard rule)

On providers with deferred tools (Pi included) the `orchestrate_*` tools do not start in the tool list. That is normal and is never a reason to skip the Run, switch to the manual fallback, or edit project files in this thread.

1. Call `bb_search_tools` (never `tool_search`: that index holds MCP/web tools and returns unrelated servers) with query `orchestrate` and limit `8`. The activated tools are available from your next call; if `orchestrate_run`, `orchestrate_run_plan` or `orchestrate_run_review` is still missing, call `bb_search_tools` again naming them exactly.
2. If the tools cannot be loaded, use the CLI in bash instead — it needs no tool activation. `bb orchestrate run create "<objective>" --lane <lite|full> --autonomy <supervised|auto> [--doneWhen "<cmd>"] [--limits "<text>"] [--planInput "<text>"] [--attachment <path>] [--provenance-file <advice.json>] [--grill] --json` creates the thread-origin Run for this thread (same result as `orchestrate_run`), and `bb orchestrate run submit <runId> --plan-file <plan.json> --json` submits the plan (same payload as `orchestrate_run_plan`). Keep the returned `run.id`, `run.planGeneration` and `run.lane`.
3. If both the tool and the CLI fail, report the blocker to the human and stop. Only the human's explicit `direct` choice lets this thread implement the request itself.
4. One active Run per project applies to thread Runs. A board Goal created while another Goal is in setup defaults to `queue` (FIFO) and starts planning when that plan is approved (tasks already running keep going); pass `--start parallel` to plan alongside other Goals, while cards still execute one worker at a time inside the Goal's managed worktree when `goalWorktreeEnabled` is on (default off; board and planning stay in the canonical checkout). `orchestrate_run` / `run create` still fails with `run_active` while any Run/Goal is active. If that happens, inspect `bb orchestrate run list --json` (id, status, origin thread) and report it to the human; never cancel or clear the active Run — especially another thread's — and never implement directly while waiting. Keep the topology badge set, create no plan and make no project edits until the human finishes/stops the blocking Run and tells you to continue.
5. Human requested changes or edited inputs: read `bb orchestrate run get <runId> --json` and use `plannerFeedback`, `previousPlanMarkdown`, `planGeneration` and the current `objective`/`doneWhen`/`limits`/`planInput`/`attachments`. Revise the plan against the repo with those annotations, comments and edited inputs, then resubmit with the current generation. Never resubmit the old plan ignoring feedback or ask the human to repeat changes already recorded.

## Skill files

This skill ships inside the Orchestrate bb plugin. Its reference files sit beside this SKILL.md, and bash calls do not share shell state, so every command block below starts with the same resolution lines:

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
```

When `bb skill list` reports no plugin-scoped `orchestrate`, the resolution exits 1 — report that blocked instead of guessing a path.

## Plugin surface

This skill is the single entry point for the Orchestrate plugin. It covers two modes:

- **Run a task end to end in this thread** — follow the delivery workflow below (topology, shape, plan, interface decision, plan review, delegated workers, fresh review and verification).
- **Configure or operate the plugin directly** — roles, stage bindings, watchdog, human plan review, Kanvas board, Goal mode and settings. A coordinator thread only proposes work: `orchestrate_propose` with `kind: "card"` accepts `deps` (existing Kanvas card ids this card waits for — pass the last card of a chain when the work overlaps cards still in flight, e.g. `deps: ["DDC-08"]`). Read `references/plugin.md` for the full CLI, agent-tool, Goal-mode, protected-file and prompt-setting reference; the common commands are `bb orchestrate ...` and the `orchestrate_*` tools named in that file.

## Thread-origin Run — the default execution driver

When this skill runs inside a thread and the Orchestrate plugin is available, `/orchestrate` creates a **thread-origin Run** owned by this thread. The Run record is the single lifecycle and proof ledger: the plugin runner spawns workers, enforces protected paths, runs verification commands with one retry then blocks, updates the Kanvas cards under a Kanvas group named after the objective, and pauses after a judged or supervised card for human acceptance (`awaiting_review`). This skill owns the human gates, the plan handoff and the final report — not stage orchestration, worker spawning or board edits: planning runs through the shared plugin planning runner (`orchestrate_planning_*`, steps 2–6), which owns stage workflows, outputs, receipts and gates.

- Start the Run after step 0 decides lane/autonomy (unless lane is `direct`): call `orchestrate_run({ objective, lane, autonomy, provenance, doneWhen?, limits?, planInput?, attachments?, projectId? })` from this thread and keep `run.id`, `run.planGeneration`, `run.lane`, `run.autonomy`. If the human already supplied a detailed plan/spec (message text or text files), treat it as starting material, not an approved plan: keep `objective` to the concise outcome (3..600 chars), pass the plan/spec as `planInput` (<=20,000 chars) and/or up to 5 text `attachments` (<=64 KB each, <=128 KB total), then validate and refine it against the repository while preserving stated requirements and recording gaps or conflicts as assumptions. Never paste it as an opaque plan or skip shaping, lint and human approval. It spawns no planner; do not spawn one yourself. If it rejects because another Run/Goal is active, give the human that message and stop.
- At the end of step 6 (or the lite lane), submit the plan produced by the completed planning session with `orchestrate_run_plan({ runId, planGeneration, lane, tasks, criteria, protectedPaths?, interface?, assumptions?, risks?, answers?, notes?, verifyDone?, finalChecks? })` (task fields include `kind?` — a configured task-route slug from `bb orchestrate routes --json` that routes the card to that kind's worker stage and optional UI lens — `deps` and `protectedPaths?`; use `files: []` or omit files for verify-only tasks). Read `planGeneration` and `lane` from the current Run (or the latest deterministic lane-change message). A stale generation or mismatched lane is rejected — discard old workflow results, never stop an in-flight workflow. When `autonomy` is `auto`, aim for a shell `command` on every criterion. If a criterion is judged, the server downgrades the Run to `supervised` with the reason in `run.error` and `provenance.overriddenBy: "plan-lint:auto_without_command"`; report the downgrade to the human at approval. `verify` stays the human-readable description/method; omit `command` only for judged criteria (which require `supervised`).
- When the tool returns `saved: true`, the Run is `awaiting_approval` in the Run bar. End your turn if waiting for the human; approval is `run_approve` with the current `planVersion` and `planGeneration` (the bar and CLI do this). After approval the runner notifies this thread with the planVersion — do not spawn workers or write `kanvas.json`.
- The runner owns execution and notifications: it wakes this thread only for actionable transitions (`awaiting_review`, blocked, complete, failed, paused, or a human replan request); progress transitions stay silent. Notices carry ids and point to `bb orchestrate goal-status --project <id> --json` for evidence instead of pasting reports. Do not reply to informational notices; act only on the actionable notice. Thread-origin Runs use `reviewPolicy: "lenses"`: the spawned worker must call `orchestrate_run_review` with correctness+standards (+ui for UI tasks), citations and verdict before finishing; missing review evidence fails the attempt and blocks after one retry, and only the task's current worker thread can record it (never fake it from this thread). On `awaiting_review`, the human accepts/rejects in the Run bar (`run_accept`/`run_reject`); accepting judged criteria requires a comment citing the evidence checked. A rejected card is blocked with its feedback note and the human may Retry blocked. Board-origin Goals default to `reviewPolicy: "lenses"` and `autonomy: "auto"` (configurable in settings via `goalReviewPolicy`/`goalAutonomy`, or overridden per Goal in the create dialog / `--reviewPolicy` / `--autonomy`; planning strategy is `goalPlanningMode`/`runPlanningMode`, overridable per Goal or Run with `planningMode` / `--planningMode`, independent of `lane`, `reviewPolicy` and `autonomy`). Git delivery is opt-in (`goalGitCommit`/`goalGitBranch`/`goalGitPush`, default off; Goals and thread Runs both inherit it, and Goals can override it via dialog/`goal_create`/`--gitCommit`/`--gitBranch`/`--gitPush`): commit per card or at Goal/Run end, branch per Goal/Run, then push branch or PR; Git notes live on the Goal view's `git.notes` and never block completion. When a Goal uses `lenses` (the default), the runner enforces the same fresh review workflow and worker handoff as a thread Run. `goalWorkerPrompt`/`goalRetryPrompt` configure workers for both origins, and `goal_*` commands/tools/RPCs are compatibility aliases over the active Run/Goal record. Read status with `bb orchestrate goal-status [--project <id>] --json` (it shows the active Run view) when a human asks; never claim checks you did not see in the runner's result/notes.
- Lane changes: in `planning`/`awaiting_approval` the badge/`run_lane_set`/`run_replan` invalidates the pending plan and increments `planGeneration` with a fixed message; use the new generation and lane. After approval (running/paused/blocked with started cards) the lane is locked (`lane_locked`) and `run_replan` requires a new Run where applicable; terminal runs are read-only (`run_terminal`).
- Kanvas is the runner's ledger in the canonical checkout (when `goalWorktreeEnabled` is on, Goal work executes in its managed worktree): it edits `kanvas.json`, never this skill. `boardError` or a removed/edited card is reported by the Run bar; surface it to the human, do not hand-edit the board.

## Ultra goal

The task is **not done** until all hold:

1. every acceptance criterion is implemented;
2. each criterion has **observed** evidence (a command run, its output quoted) — not an assertion by the author;
3. for interface work, the human picked the direction and the selection receipt records the pick, rejected options and accepted sacrifice;
4. when the plan-review gate runs, it came back `approved` before implementation started (or the plan passed the deterministic lint in the lite lane);
5. the fresh review of each worker's change has **no open verified finding** across its lenses (correctness, coding standards, and UI when the change reaches a user-facing surface) and every criterion marked met;
6. anything that could not be observed is named as unproven, never dropped.

Never trade an unmet criterion for a shorter turn or an earlier summary. If a criterion cannot be met, report it as blocked with what is missing. Loop — shape, plan, interface, plan review, delegate, review, re-brief — until the checklist is green.

## Roles

- **Orchestrator (this thread):** picks the topology, shapes, plans, owns the human decision loop, resolves stage tuples, spawns workers, verifies their evidence, writes the final report. Never edits project files.
- **Planning agents (workflows started by the planning runner):** one shape draft, then one independent critic that reviews the shaping **and** the plan (or one lite shape+plan or one-shot self-audited pass), plus the interface proposals/contrast; they read the repo read-only and never edit files.
- **Plan reviewer (one fresh workflow agent at the `plan-review` stage):** reads the plan-review packet by path and returns `approved` or `blocked` with evidence; only runs when the plan triggers judgment (see step 6). Blocking findings are fed back to the plan stage for up to two automatic repair rounds before planning fails.
- **Worker (spawned `pi` thread at the `worker` stage):** implements one task (or the whole lite scope), runs the checks, runs the review workflow at the `review` stage tuple, fixes verified findings and unmet criteria.
- **Reviewer (one fresh generalist agent spawned by the review workflow at the `review` stage tuple):** did not write the change; it applies every focus checklist (correctness, standards, UI when routed, custom lenses) in one pass, one global verifier refutes only blocking critical/high candidates, medium/low go unverified to backlog, and acceptance runs only for residual judged criteria/DoD (deterministic command criteria skip the acceptance agent).

Provider/model/reasoning for each stage comes from the **Orchestrate plugin stage bindings** (`bb orchestrate stages --json`), not from this thread's tuple. An `inherit` role resolves to this thread's tuple at spawn time. When the plugin is unavailable or a stage is unbound, fall back to this thread's captured tuple.

## Workflow obligations (apply to every task in this skill)

- **Shared Definition of Done first:** read the project baseline once with `bb orchestrate dod` (falls back to the built-in default). It applies to shape/plan, every worker brief, and acceptance review; task-specific acceptance criteria add to it and never replace it. The workflow scripts and worker brief below pass it as `definitionOfDone`.
- **Topology is visible:** set the thread header badge with `bb orchestrate topology <direct|lite|full>` as soon as the lane is chosen (and again whenever it changes). The badge shows the expected steps; the human can change it from the header, which sends you a message — honor their choice from the next step and confirm it. Check `bb orchestrate topology` before each major phase (after plan review, before delegation) so a mid-run human change is not missed. If work turns out simpler than planned (for example plan shows one trivial task), you may drop to `direct`/`lite` by updating the badge and saying why.
- Acceptance criteria first: one per observable behaviour, each with a check a stranger could run.
- Read the code before editing; fix the root cause once in the shared code.
- **Worktree isolation never lives under `~/tmp`, and cleanup protects EVERY thread's environment:** to isolate from a busy checkout, use bb's worktree environment (`bb thread spawn --new-environment worktree`, provider `git-worktree`) instead of a hand-made `git worktree add` in `~/tmp` (ephemeral). Before removing or pruning any worktree or branch (`git worktree remove`, `git branch -D`, `git worktree prune`, `rm -rf`), run `bb environment list --json` and protect the `path`, `additionalPaths` and `branchName` of EVERY environment in any project or status, not only ready/active or your own; remove only worktrees/branches you created and confirmed unused, move your own thread back to the project checkout first (`update_environment_directory`), then clean up — otherwise every later turn in that thread fails with `Folder does not exist`.
- **Test value + red proof:** a new test/check earns its place only by proving an observable behaviour or a real regression risk; skip tests that only restate implementation details, assert mocks, or duplicate an existing proof. See it fail first for the expected assertion (red — not import/setup/syntax error), then pass (green).
- Evidence is observed output, never the author's claim; the author is never their own evidence.
- **Deterministic checks stay in the shell:** `rg`, tests, build, lint and every `verify` command run directly in the orchestrator/worker shell. Never spawn a subagent or workflow agent to do a search or check a script can answer.
- Re-run the checks after the change; doc/test/fixture updates are part of the change.
- Anything left unverified is named as such; never invented.
- **Questions are blocking-only, in one round.** Run shape → plan before asking the human. Every non-blocking ambiguity becomes an explicit assumption with its default in the plan, visible for human review. Ask only what changes scope, data, identity, architecture or interface direction, batched in one structured question round (plus at most one follow-up, then report blocked). Never re-shape/re-plan for every answer.
- **Keep large payloads out of prompts:** in the runner flow the plan lives in the persisted planning session (`orchestrate_planning_get`), and the Run carries the submitted plan; in the manual fallback the packet lives at `$BB_THREAD_STORAGE/orchestrate-plan.json`. Pass only the task's own slice to each worker.
- **Interface work names its pattern** and self-audits design smells before generating (`~/.agents/workflow-ui.md`); layout follows the work pattern. The decision-maker's **first reaction is recorded before any synthesis is shown**; a settled pick lives in a selection receipt and is overturned only by a written challenge — never quietly rewritten in place.
- **Coding standards are a focus checklist inside the generalist review** (KISS, DRY, SOLID, SoC for backend, Locality of Behavior for frontend, Convention over Configuration, Fail Fast — `references/coding-standards.md`); mechanical lint/format/typecheck checks stay runner-owned, not separate LLM agents.
- **UI is a focus checklist inside the generalist review** when a change reaches what a user sees or interacts with (`references/ui-review.md`), unless the task's route sets `uiLens: "never"`; `uiLens: "always"` forces it. A principle/smell/state with no pointable location is not a finding. The same compact checklist is a **creation reference** in structured shape/plan/interface prompts, UI goal cards and UI worker briefs so interaction states, accessibility floor and rendered/observable evidence are built in; references are consulted only when a specific rule is unclear.

These are a working digest of `~/.agents/workflow.md` and `~/.agents/workflow-ui.md` — do not depend on reading them; `references/` carries the obligations to planners, workers and reviewers, with `__SKILL_DIR__` resolved to the plugin skill path in creation prompts and review args. Creation prompts for UI work and the UI focus carry the compact UI vocabulary and consult `~/.agents/workflow-ui.md` only when a specific rule is unclear; where it is absent, the planner/worker notes it and review reports the vocabulary gap in `unverified` instead of guessing.

## Waiting on a run — never stop it yourself

A workflow run is your slowest tool: a worker inside one long reasoning turn
yields nothing for many minutes, and that is normal (observed: a critique call
alive and issuing commands at 12:58:29 was read as stuck and stopped).

- **Never run `bb workflows stop <run-id>`** — not on a run you started, not on
  one you are waiting on. Stopping is the human's call: `bb` cannot tell an
  agent's stop from a person's, so the run is recorded as cancelled manually
  and the worker's in-flight work is archived. If a run looks wedged, report the
  evidence (below) to the human and wait for their decision.
- **Do not wait inside your turn.** After `bb workflows run`, end the turn; BB
  wakes you with the result. If something else wakes you while a run is still
  in flight, finish what woke you and end the turn again — never poll the run in
  a bash sleep loop, never treat a quiet run as failed. `totalRunTimeoutMs`
  (default 24 h) bounds a genuinely dead run.
- **A planning session's stage workflow is the runner's, not yours.** Read the
  session with `orchestrate_planning_get` (stage, `inFlight.workflowRunId`,
  status); never start, copy, poll or stop that workflow yourself and never
  treat a long `running` stage as failed.
- **`lastActivityAt` in `bb workflows history` is not a liveness signal.** The
  workflows plugin only advances it at attach, retry, repair and result, so a
  worker reasoning for 15 minutes reads as 15 minutes idle (measured: call
  `startedAt` 12:43:11, `lastActivityAt` 12:43:11, worker's last event
  12:58:29).
- **Read the worker thread's own state instead.** Fields live under `.thread`; a
  top-level `jq '{status}'` prints `{"status":null}` — null means the wrong
  path, not a missing thread. And `bb thread log --json` without `--all` prints
  the OLDEST `--limit` events (100), so `tail -1` on it is not the newest event:

  ```sh
  child=$(bb workflows history "$run" --json | jq -r 'select(.type=="call") | .childThreadId' | tail -1)
  bb thread show "$child" --json | jq -r '.thread.status'
  bb thread log "$child" --json --all | jq -r '.[-1] | "seq=\(.seq) at=\(.createdAt) type=\(.type)"'
  ```

  `running` with a recent last event is alive — reasoning text deltas count — so
  end the turn and let BB wake you. Only a worker stuck at `running` with no
  event for 30+ minutes is worth reporting as suspicious, and even then the
  human decides whether to stop it.

## Sequence

### 0. Preflight — choose the topology before spending it

Collect **objective signals** (facts, not guesses):

- **Radius:** how many files/modules/layers/user-facing surfaces does the request touch? (`rg`, `git ls-files`, the repo layout)
- **Irreversibility / hard triggers:** migrations, data deletion, auth/security, money, public contracts, published content.
- **Ambiguity:** how many decisions genuinely need the human (scope, identity, architecture, interface direction)?
- **Safety net:** do tests/checks exist and is there a way to prove each behaviour?

Three lanes:

| lane | when | cost |
|---|---|---|
| **direct** | one file/function/config/docs change, reversible, checks exist, no hard trigger, no interface or architecture decision | single thread; no workflow |
| **lite** | bounded feature/bug in one module, reversible, ≤2 tasks and no new interface direction (existing pattern allowed), checks exist, no hard trigger | one read-only shape+plan workflow agent, deterministic lint, one worker, generalist review; no interface round, no LLM plan review |
| **full** | any hard trigger, >2 modules/layers or >2 tasks, a new interface direction/comparison, genuine scope/architecture ambiguity, or uncertain | shape → plan → one question round → interface (if required) → plan review (conditional) → workers |

**Step 0 config — preflight advice first (one call, advisory):** use the request text (`req`, the user's request without the `/orchestrate` invocation) and read pending composer advice before asking anything:

```sh
advice_json="$(bb orchestrate preflight-advice --thread "$BB_THREAD_ID" --request "$req" --json 2>/dev/null || true)"
```

If `advice` is non-null (hash/TTL matched; the read consumes the pending advice, so do not call it twice):
- use its `lane` when non-null and its `autonomy` (values were shown to the human in the composer gate); do not ask for lane again. Record `source` and `choices` as provenance;
- if lane is null, run `bb orchestrate decide run-config "$req" --context "<observed signals>" --json 2>/dev/null || true`; if `status:"ok"` and lane is confident `full` or `lite`, use it; if lane is still inconclusive/error, apply hard-trigger rules and ask once with the structured question tool (`full` recommended when unsure). Keep the second call's outcome (`lane`, `autonomy`, `model`, `latencyMs`) and record the effective lane/autonomy outcome objects under `provenance.config.choices` instead of `null`, plus its `model`/`latencyMs` when the advice omitted them;
- hard triggers observed in the repo always force `full`; record `overriddenBy: "orchestrator:hard-trigger"` when overriding advice;
- autonomy `auto` from the advice is used as advised; without advice, any `auto` advisory is only a suggestion — default `supervised` unless the human explicitly chose `auto` (an `auto` Run is only valid when every criterion has a `command`).

If there is no advice (detector/toggle off, no model, expired, error): skip the preflight question when the human explicitly named a lane or a hard trigger forces `full`; otherwise ask the advisory `run-config` call above (lane + autonomy in one call), then ask the one lane question only if still inconclusive. Never let advisory errors block. The same rule applies to the lite lane (step 0 still picks the lane before jumping). An inconclusive `run-config` answer (`confident: false` or below threshold) never selects `direct` by itself: ask the one lane question, or default to `full` when the human cannot answer, then create the Run.

**Start the Run and set the badge now:** after the lane/autonomy are chosen, call `bb orchestrate topology <direct|lite|full>`. When the lane is not `direct`, also create the Run from this thread with the agent tool `orchestrate_run({ objective: req.slice(0, 600), doneWhen, limits, lane, autonomy, provenance, ...(humanPickedPlanningMode ? { planningMode: humanPickedPlanningMode } : {}), ...(humanRequestedGrill ? { grill: true } : {}) })` and keep its `id`, `planGeneration`, `lane`, `autonomy` and `planningMode`. Omit `planningMode` unless the human explicitly chose one for this Run: the runner resolves it (explicit override → auto decision when `planningModeAuto` is on → settings default `runPlanningMode`) and stores the result on the Run; planning strategy never changes lane, reviewPolicy or autonomy. Provenance from the advice is `{ source, invocationOverridden?, overriddenBy?, choices: { invocation: advice.choices?.invocation ?? null, lane: effectiveLaneOutcome, autonomy: effectiveAutonomyOutcome }, lane: effectiveLaneOutcome, autonomy: effectiveAutonomyOutcome, model: effectiveModel, latencyMs: effectiveLatencyMs, at }`, where `effective*` comes from `advice` and, whenever its lane is null or omitted, falls back to the second `decide run-config` outcome (`second.lane`/`second.autonomy`/`second.model`/`second.latencyMs`) — never leave those provenance choices null when a second config decision informed the Run; a lane forced by a hard trigger records `overriddenBy: "orchestrator:hard-trigger"`. Without advice, pass `{ source: "human-chosen" }` when the human chose lane or autonomy, omit provenance when using only defaults (server records `source: "default"`), or pass `{ source: "model-advised", choices: { lane: second.lane, autonomy: second.autonomy }, lane: second.lane, autonomy: second.autonomy, model: second.model, latencyMs: second.latencyMs, at }` when the advisory `run-config` call informed defaults. If the tool and the CLI fallback in First action both fail, report the blocker instead of silently implementing or spawning workers manually.

If the human explicitly picks **direct**, implement directly without the rest of this skill. If they pick **lite**, jump to [Lite lane](#lite-lane) (after the shared Definition of Done in step 1). Otherwise continue with the full lane.

### 1. Shared Definition of Done and stage tuples

```sh
dod="$(bb orchestrate dod)"
```
Keep `dod` for the planning session, worker briefs and acceptance review below (substitute it wherever `<dod>` appears). When the configured prompt changes mid-run, re-read it; otherwise the snapshot taken here is the run's baseline.

The shared planning runner resolves the `shape`, `plan`, `interface` and `plan-review` stage tuples itself (an `inherit` role resolves to the tuple of the thread that owns the session; an unbound stage falls back to that thread's tuple) and substitutes them into the reference workflows before validating them, so this skill never renders or runs those scripts itself. Adjust a stage's tuple in the Orchestrate UI/CLI (`bb orchestrate stage-set <stage> <role>`) rather than editing the reference files. Resolve tuples in shell only for the manual fallback (steps 7–8):

```sh
stage_tuple() {
  bb orchestrate stages --json \
    | jq -r --arg s "$1" '.[] | select(.stage==$s) | "\(.providerId) \(.model) \(.reasoningLevel)"'
}
read -r REVIEW_P REVIEW_M REVIEW_R < <(stage_tuple review)
read -r WORKER_P WORKER_M WORKER_R < <(stage_tuple worker)
```

**Fallback:** for every empty tuple (or if `bb orchestrate` is unavailable), capture this thread's tuple:

```sh
bb thread show "$BB_THREAD_ID" --json \
  | jq -r '"\(.thread.providerId) \(.executionOptions.model) \(.executionOptions.reasoningLevel)"'
```

Substitute the stage tuple into each manual-fallback workflow script with the three placeholders (`__PROVIDER__`, `__MODEL__`, `__REASONING__`); never leave an empty or unresolved value.

Agents fanned out in one stage share that stage's model/effort (never mix models inside one fan-out) so the provider can reuse their shared prefix; when this host exposes cache/token metrics, record hit/miss or token spend per stage in the final report before tuning further. Read-only review agents carry only the lens references they need (coding standards for the standards lens, UI references for the UI lens), not extra project skills.

### 2. Plan through the shared planning runner

The runner owns stage orchestration: it renders and validates each reference workflow, substitutes the stage tuple, runs it, polls it to completion, records the output, receipt and error per stage in SQLite, and routes the session to its next stage or gate. When the checkout is readable it also builds a deterministic contract digest (`server.ts` + `lib/*.ts`: CLI registrations, HTTP routes and registered tools, CONFIG_DEFAULTS/schema/RPC-contract keys, then exported union declarations with their whole body kept atomic (status/enum-like unions first), then remaining exported declarations round-robin per file, each with `path:line`, ~8KB cap and a truncation marker when anything is left out; `server.ts` is reserved before the lib file cap) and passes it to the plan workflow as `args.contractDigest` (lite/one-shot included); the planner and critic prompts require a `path:line` citation for every existing API, config key, schema field, status value or route the plan relies on. Never duplicate that in shell when the runner tools are available: do not `bb workflows validate`/`run` `shape-workflow.js`, `plan-workflow.js`, `lite-plan-workflow.js`, `one-shot-plan-workflow.js`, `interface-workflow.js` or `plan-review-workflow.js` yourself, and never `bb workflows stop` the runner's in-flight run.

**Planning strategy** (`planningMode`, orthogonal to `lane`, `reviewPolicy` and `autonomy` — choosing one never changes the others):

| mode | what the runner runs |
|---|---|
| `structured` (default for thread Runs) | full lane: `shape` → `plan` (the workflow also runs the single independent critic, recorded as its own `critique` stage) → batched `questions` gate when questions remain → `interface` when `interface.required` (`comparisonRequired: false` records a reuse receipt and skips the round; otherwise first reaction → proposals → pick) → deterministic lint (`normalizeRunPlan`/`lintRunPlan`, server-assigned `planVersion`) → conditional `plan-review` workflow (hard trigger, >2 tasks, >8 criteria, a real interface pick (not a reuse receipt), or a re-plan/scope change; otherwise `deterministic-lint-only`) → `complete`. Lite lane: `lite-plan` → `questions` gate → lint → `complete`, no interface round and no LLM plan review. |
| `one-shot` | one `one-shot-plan-workflow.js` pass with self-audit → lint → `complete`. No questions, interface or plan-review gate; the plan is still linted and approved by the human. Fails with `one_shot_requires_structured` when the planner requires a new interface direction. |

Take the strategy from the Run's `planningMode`: the runner resolves it at creation in this order — explicit human override (Run create `planningMode` / `--planningMode`, or the human's choice in this thread), then — when `planningModeAuto` is on — the decision model's `planning-mode` answer (structured always applies; one-shot only at confidence ≥ `decisionThreshold`), then the origin setting (`runPlanningMode`; `goalPlanningMode` for board Goals). Pass that resolved mode; omit `mode` only when there is no Run record and you want the runner to resolve it. When a one-shot plan comes back with open questions, `interface.required` or `scopeChallenge`, report that to the human and revise (or start a `structured` session if they chose one) instead of answering or inventing the missing direction yourself.

If the Run has `grill: true` (the human opted in with `grill: true` on `orchestrate_run` or `--grill` on `bb orchestrate run create`), run the grill interview in this origin thread with bb `AskUserQuestion` before starting the session (for the interview alone in any thread without creating a Run/Goal, use the standalone `/orchestrate-grill-me` skill):

- Build a design tree; ask only frontier decisions, in at most 2 rounds, at most 10 questions per `AskUserQuestion` call. Call `AskUserQuestion` with exactly `{ questions: [{ header, question, options: [{ label, description? }], multiSelect? }] }` (unique question texts ending in `?` and unique option labels; short `header` ≤12 chars; 2-4 concrete options with descriptions; put the recommended option first with `(Recommended)` appended to its label; never send extra `id`/`recommended` fields; `Other` free text is always available). The result's `answers` map is keyed by exact question text with string values (`multiSelect` labels already joined with `, `; combined `Other` appended as `; text`). When mapping the answers for `grill`, assign `id` `q1…qN` in question order and keep `{ id, question, answer }`.
- Facts belong to the agent (read repo files read-only); decisions belong to the human. Never answer for the human. If `AskUserQuestion` fails, times out, is dismissed, or the human cannot answer (including a no-response/dismissed result message), report the blocker and do not call `orchestrate_planning_start`; never record that message as an answer.
- Pass the final answers to `orchestrate_planning_start` as `grill: { rounds: [{ index, answers: [{ id?, question, answer }] }], answeredAt }`. These settled decisions are injected into shape/plan prompts and must not be re-asked. Make `AskUserQuestion` your final action in a turn and do not add a separate waiting message or repeat the question in prose.

Start the session for the Run created in step 0:

```
orchestrate_planning_start({
  request: req,                        // the user's request; on a re-shape include the challenge
  projectId, targetId: run.id,
  mode: planningMode, lane: run.lane, autonomy: run.autonomy,
  doneWhen, limits, planInput, attachments,
  definitionOfDone: dod,
  ...(grill ? { grill } : {}),
})
```

`originKind`/`originThreadId` default to `thread` and this thread. Keep the returned `session.id`. These tools have no CLI fallback: when `bb_search_tools` cannot load the `orchestrate_planning_*` tools, report the blocker instead of falling back to shell workflow steps.

### 3. Drive the session — read state, answer gates

Read it with `orchestrate_planning_get({ sessionId })`. It returns `{ session, interaction, receipts }`: `session` carries `status`, `stage`, `generation`, `version`, `inFlight.workflowRunId`, `stageRecords` (per-stage output/receipt/error), `plan`, `lint`, `planReview`, `interfaceOutput`, `interfaceSelection`/`interfaceReuse`, `answers` and `error`; `interaction` is the waiting gate in the shared contract; `receipts` is this generation's history.

- `status: "running"` — the runner has the stage workflow in flight (`inFlight.workflowRunId`) and polls it itself. Do not start, copy, poll or stop that workflow: end the turn and re-read with `orchestrate_planning_get` when this thread is next woken or the human asks for status (then report `stage`, `generation` and the in-flight run id). A quiet or long run is not a failure; `totalRunTimeoutMs` bounds a dead one.
- `status: "waiting"` — answer the gate with the matching tool, always passing the `generation` and `version` you just read. A stale value is rejected (`generation`/`version_conflict`): re-read and retry, never guess.

| `interaction.kind` | tool |
|---|---|
| `questions` | Ask in this origin thread with bb `AskUserQuestion` using `interaction.items` (structured options; recommended option first; batches of at most 10 per call; if an item has fewer than 2 options derive 2–4 concrete options and a recommended label first), then record all answers once with `orchestrate_planning_answer_questions({ sessionId, generation, version, answers: [{ id, question, answer }] })`. Board-origin Questions are asked by the question host (origin thread if usable, else coordinator); never answer from another thread. |
| `first-reaction` | `orchestrate_planning_first_reaction({ sessionId, generation, version, text })` |
| `interface-pick` | `orchestrate_planning_interface_pick({ sessionId, generation, version, optionId, agreementNote?, agreesWithFirstReaction? })` |
| `interface-decision` | `orchestrate_planning_interface_resolve({ sessionId, generation, version, action: "answer", answer, challenge? })` or `action: "repair"` with `repairIds` |
| `plan-approval` | the human approves or requests changes in the Run bar (`run_approve` with the current `planVersion` and `planGeneration`); the thread adapter routes that action to the Run |
| `plan-changes` | `orchestrate_planning_revise({ sessionId, generation, version, feedback, challenge?, stage? })` |

- `status: "complete"` — submit the plan to the Run (step 6b).
- `status: "failed"` — report `session.error` and the failed `stageRecords` entry; revise with `orchestrate_planning_revise` only when the cause is fixable input, plan feedback or a blocked plan review.
- `status: "cancelled"` — read-only; start a new session only if planning is still needed.

Other session tools: `orchestrate_planning_challenge_interface({ sessionId, generation, version, reason })` overturns a settled pick (opens a new generation that re-runs the interface step); `orchestrate_planning_cancel({ sessionId, generation?, version? })` stops a session whose Run is gone, cancelled, re-laned or turned `direct` — never leave one running and never start a second session for the same Run generation.

### 4. One human question round — blocking questions, assumptions, approval

The `questions` gate is the single structured question round; every question is `{ id, question, options (2–4 concrete options), recommended (one option label), multiSelect? }`. The runner paused after shape + plan (or `lite-plan`) with the batch in `session.plan.questions` (legacy/custom prompts without options are normalized for display; derive 2–4 concrete options before asking, never fall back to free text):

- Ask every question in the batch with bb `AskUserQuestion` in this origin thread (batches of at most 10 per call; recommended option first; answers may use Other free text); only scope/data/identity/architecture/interface-changing decisions belong there. If AskUserQuestion fails or times out, report blocked and do not call answer_questions. Defaults that do not change scope stay in `assumptions[]` and are shown for acceptance, not re-asked. Record all answers in one call with `orchestrate_planning_answer_questions` — the runner folds them into `session.answers[]` and continues to the interface or lint stage.
- When `interface.required` and `interface.comparisonRequired`, include the `reactionPrompt` in this same round and record the decision-maker's **first reaction verbatim before showing any proposal or synthesis** (the `first-reaction` gate). If the reaction prompt does not fit what they react to, ask what they are reacting to first.
- Show the scope, the shared Definition of Done baseline, acceptance criteria (with `verify`), interface brief (including `existingPattern` when `comparisonRequired` is false), the explicit assumptions, the task map and the planned `breadth` (default **2 proposals + hybrid**; 1 only for a trivial change), and wait for approval unless the user already authorized execution. If `questions` is empty, no `reactionPrompt` is required and the user already authorized execution, skip the round and proceed.
- If the answers change scope, tasks or criteria, revise once: `orchestrate_planning_revise({ sessionId, generation, version, feedback, challenge })` re-runs the session from `shape` (full structured) or `plan` in a new generation with the feedback and challenge. **At most one shape→plan challenge cycle per task**; if the new generation comes back with a `scopeChallenge` or a genuinely new blocking ambiguity, make at most one follow-up question and then finalize or report blocked — never start another full shape/plan cascade. Do not widen scope silently.

### 5. Interface direction (only when `interface.required` is true)

If `interface.comparisonRequired` is false, the work follows an existing accepted pattern (`interface.existingPattern`): the runner records the reuse receipt (`session.interfaceReuse`, rationale `existing-interface-no-comparison`, pattern, constraints, generation), records the `interface` stage as skipped and goes to lint — carry `existingPattern` + constraints as the chosen direction in each UI task's brief. UI criteria and the UI review lens still apply.

Otherwise alternatives are generated **after** the scope map exists and **before** any worker is spawned. After the recorded first reaction the runner runs `interface-workflow.js` at the `interface` stage tuple and writes `session.interfaceOutput`: `{ breadth, archetypes, proposals[], hybrid, contrast }` — one fresh proposal per selected archetype (breadth 2 picks A,D; 1 is one best-fit archetype, 3 A,D,E, 4 A,B,D,E, 5 A–E), a hybrid with its own composed wireframe when more than one proposal exists, and a contrast brief `{ options[], tradeoffs, comparisonKind, comparisonDiagram, missingEvidence, recommendation, provenance, route, routeReason, repairIds, challenge }`. Each proposal carries `wireframe` (ASCII), `flowKind` + `flow` (one Mermaid diagram or none), `breadboard` (places and affordances), `smellAudit`, `states`, `scopeCoverage`, `distinctOn` and `evidence`. The first reaction is NOT passed to the generators — you hold it, so the options are not anchored to it.

The runner routes on `contrast.route` itself before the gate appears; you never re-run stages by hand:

| route | what the runner does (and what you do) |
|---|---|
| `pick-ready` | waits at the `interface-pick` gate. Present the options (below) and record the answer with `orchestrate_planning_interface_pick`. |
| `human-decision-required` / `research-needed` | waits at the `interface-decision` gate with the `challenge` question. Ask the human, or check the repo/docs read-only for the named evidence and record real findings (never invent), then `orchestrate_planning_interface_resolve({ action: "answer", answer, challenge })`. One follow-up/repair loop per task; if the same gap repeats, report blocked with what is missing. |
| `repair-brief` | waits at the `interface-decision` gate with `interaction.repair` (`used`, `canRepair`, `repairIds`): call `orchestrate_planning_interface_resolve({ action: "repair", repairIds, challenge })` once — the runner keeps the previous options and regenerates only those ids (and the hybrid when proposals changed). If `canRepair` is false or the same gap repeats, report blocked with what is missing. |
| `shape-required` | the decision is a product commitment or scope change: the runner opens a new generation and routes back to `shape`/`plan` with the challenge, then re-runs the interface step. Counts toward the one shape→plan cycle; never widen scope silently. |
| `scope-map-challenge` | viable options need task ids outside the map: the runner re-plans with the challenge (the one scope re-plan) and re-runs the interface step so coverage is grounded in the new plan version. Never mutate the approved map in place. |

**Presenting the options** — use the structured question tool, one option per entry:

- Resolve each `contrast.options[].id` back to its full record in `proposals[]` (or `hybrid`) — the contrast option only carries the readiness flags, sacrifice and scope coverage, not the wireframe/flow/states text.
- **Layout / places / affordances → the option's ASCII `wireframe` verbatim** (a text wireframe, kept in a monospace block).
- **One diagram per option, chosen by `flowKind`** (not both ASCII flow and Mermaid): emit the option's `flow` as ONE fenced ```` ```mermaid ```` block when `flowKind` is not `none`. The workflow allows only these kinds, the Mermaid diagram types that answer a UI decision (bb's own viewer renders a fenced mermaid block; if one of the beta kinds does not render in the current preview, the wireframe/breadboard still carries the option): `flowchart` LR/TB (places/navigation/breadboard or order waves; places as `subgraph`), `mindmap` (information architecture / navigation hierarchy), `swimlane-beta LR` (multi-actor handoff), `sequenceDiagram` (time-ordered interaction and error paths), `stateDiagram-v2` (states / lifecycle), `journey` (multi-step experience trade-off). A bb question preview (or the stelow artifact viewer) renders the first fenced mermaid block as a diagram. When `flowKind` is `none`, show the wireframe alone.
- If the contrast returned `comparisonKind` not `none`, show its `comparisonDiagram` once (fenced ```` ```mermaid ```` — `quadrantChart` or `radar-beta`) in the question text/description before the options, with a sentence saying which criteria/axes it plots and that positions are judgment from the recorded criteria. Do not repeat it in every option.
- Put the summary, accepted sacrifice, scope coverage (served / friction / new scope) and the contrast's trade-off and missing evidence in the option description or alongside the question. Show the recorded first reaction beside the options, show provenance, never hide missing evidence, and never present the agent's `recommendation` as approval.

**After the human answers:** the runner records the selection receipt itself (`session.interfaceSelection` plus the `interface-selection` receipt with `rationale: "human-pick"`, `selected`, `rejected`, `scopeCoverage`, `planVersion`, `shapeVersion`, `breadth`, `constraints`, `firstReaction`, `agreesWithFirstReaction`, `agreementNote`, `provenance`, `challenges`); `orchestrate_planning_get` returns it with the receipts, and you paste the chosen option's wireframe/flow/states into the worker briefs. The human owns the pick; an agent receipt is not approval. If the pick departs from the recorded first reaction, ask the human for the one-line reason and pass it as `agreementNote`; if they give none, say so rather than inventing one.

- **Challenge to a settled pick** (the human overturns a previous pick or a later finding invalidates the direction): `orchestrate_planning_challenge_interface({ sessionId, generation, version, reason })` appends `{reason, planVersion, shapeVersion, raisedBy, resolution}` to `challenges` and re-runs the interface step in a new generation. Never quietly rewrite a receipt in place.
- **Pick needs new scope** (`scopeCoverage.newScope` non-empty): the runner re-plans once with the scope challenge and re-runs the interface step to re-ground coverage before delegating (counts as the one scope re-plan).
- `interface.required` false: skip this step and record the one-line reason in the final report. User-visible text surfaces — thread messages, feed entries, CLI or tool output, notifications and status lines — count as interface: the critic flags `required=false` when the request or plan creates any of them.

### 6. Plan review gate — the runner lints, and reviews only when it matters

The runner runs the deterministic gate itself after answers and interface selection (`session.lint`: every criterion has non-empty `verify`, is covered by a task, task ids/criterion refs valid; tasks whose files touch UI paths `components/`, `assets/`, `.tsx`/`.jsx` must be `ui=true`; two criteria must not name the same quoted test case; every criterion shell `command` must exit on its own in bounded time (no foreground server, dev/serve or watch process) and may reference only files that already exist or are created by the task itself or a transitive dependency) and assigns `planVersion` from the canonical plan — no local hash and no `plan-lint.sh` run is needed for a runner session. It then runs the fresh `plan-review` workflow (one fresh read-only reviewer at the `plan-review` stage) only when judgment is warranted: any irreversible/hard trigger (migration, data deletion, auth/security, money, public contract), `tasks.length > 2`, `criteria.length > 8`, an interface pick was made (a reuse receipt does not trigger), or the scope changed after answers/re-plan. Otherwise it records `planReview.source: "deterministic-lint-only"` and completes; `one-shot` completes with no plan review (`planReview: null`, record `plan-review: deterministic-lint-only` in the final report).

Read `session.lint` and `session.planReview` from `orchestrate_planning_get`:

- lint ok and `planReview.verdict: "approved"` (or only non-blocking `notes`) → fold the notes into the worker briefs and go to step 6b.
- lint failed (`session.status: "failed"`, `session.error` starting `plan_lint_failed`) or `planReview.verdict: "blocked"` (`plan_review_blocked` with the blocking summaries) → the session surfaces a `plan-changes` interaction: fold the fixes or the human's feedback into the plan with `orchestrate_planning_revise({ sessionId, generation, version, feedback, challenge })`, wait for the new generation to complete, and review once more. **At most one re-review**; if it is still blocked, report blocked with the reviewer's evidence. Never edit the plan packet by hand to dodge lint.
- any other failed stage (`status: "failed"` with a stage error) → report `session.error` and the failed `stageRecords` entry to the human; revise only when the cause is fixable input, otherwise report blocked.

### 6b. Run handoff — submit to the runner (thread-origin Run)

When a Run was created in step 0, this is the end of your execution ownership:

1. Build the Run plan payload from the completed session (`orchestrate_planning_get`), using the same mapping as `runPlanFromSession` in `lib/planning.ts`: `tasks` (id, title, description, files, constraints, criteriaIds, ui, kind?, deps, protectedPaths?; use `[]` for verify-only tasks with no declared edit files) and `criteria` (`id`, `criterion`, `verify`, and `command` when a shell command proves it; every criterion needs `command` for `auto`) from `session.plan`, `assumptions`/`risks`/`notes` from `session.plan`, `answers` from `session.answers`, and `interface` = the plan's interface brief with `selection: session.interfaceSelection ?? session.interfaceReuse` (omit or `null` when the plan has no interface direction). Add `protectedPaths` (explicit existing files or directories of tests/fixtures/check scripts, normalized relative paths with no trailing slash or glob, each file at most 5 MB; never generated or bundled artifacts — an unapprovable path is rejected at submit; the list is plan-wide, the union of every task's `protectedPaths`, so no task's `files` may contain one — protect only checks no task edits and omit when unsure) and `verifyDone` (final commands; the Run create `doneWhen`, if any, is also checked). Keep the shared Definition of Done snapshot in the report; the worker prompt already appends it.
2. Call `orchestrate_run_plan({ runId, planGeneration: run.planGeneration, lane: run.lane, ...payload })` — the generation and lane come from the Run, not from `session.generation`. The server normalizes and lints it (generation, lane, verify-only files, deps/cycles, protectedPaths, optional commands); an `auto` plan with judged criteria is downgraded to `supervised` with the reason recorded, and `planVersion` is saved. It returns `saved: true` and `run.status: "awaiting_approval"` — read `run.autonomy` and `run.error` and tell the human if autonomy changed.
3. Report the plan summary and the `planVersion`, then wait at the `plan-approval` interaction: the human approves or requests changes in the Run bar (approval requires the current `planVersion` and `planGeneration`). If the human requests changes or edits inputs, read the feedback with `bb orchestrate run get <runId> --json` (First action item 5), revise the planning session in a new generation with `orchestrate_planning_revise({ sessionId, generation, version, feedback, challenge })` folding their edits into `feedback`, then submit the revised plan to the Run at its incremented `planGeneration`. Once approved the runner snapshots protected baselines, spawns workers itself and blocks any card whose protected baseline drifted before spawn; you do not spawn workers, run `plan-review` again, edit `kanvas.json` or call `orchestrate_spawn` for cards. End your turn while the runner works and let its notifications wake you; on resume or compaction write a compact `$BB_THREAD_STORAGE/run-state.md` (run id, plan generation, status, next action) instead of replaying history.
4. The worker must record fresh-review evidence via `orchestrate_run_review` (correctness+standards, plus ui when applicable; citations; `passed` only with zero blocking findings and no unverified items, `fixed` with blocking findings resolved; medium/low findings go in `backlog` unverified for human follow-up instead of another fix round); the runner blocks after one retry when evidence is missing or invalid. On `awaiting_review`, the human accepts (citing evidence when criteria are judged) or rejects in the bar. On `blocked`, report the card note and let the human Retry blocked; only re-plan if the human asks and the Run state allows it (after any card left `todo`, a new Run is required). On `complete`, report the outcome from the runner's evidence and notes; name anything the runner could not prove as unverified.

If no Run exists (plugin unavailable/manual fallback), continue with steps 7–8.

**Never use the manual fallback when the orchestrate runner tools are available.** If `orchestrate_run` / `orchestrate_run_plan` / `orchestrate_run_review` exist in this session, a thread-origin Run must go through step 6b and runner-owned worker/review handoffs — do not spawn ad-hoc child workers or copy `review-workflow.js` into `/tmp` to run your own review loop. Threads that predate the runner must finish with bounded deterministic checks or start a fresh Run rather than continuing manual review cycles. Never reuse a cached copy of `review-workflow.js` from an earlier attempt: always resolve `$SKILL_DIR` fresh from `bb skill list`.

### 7. Delegate — manual fallback only (no Run driver)

Write each worker brief to a temp file and spawn it at the **`worker` stage** with the plugin tool `orchestrate_spawn({stage: "worker", title: "<task title>", prompt: <brief content>})` — the stage resolves the worker role's provider/model/reasoning and registers the thread with the watchdog. Use only the task's own slice of the packet: its task, its criteria (those in `criteriaIds`), the plan-review notes, relevant assumptions, and the chosen interface direction only when `ui=true`. Never paste the whole plan or unseen criteria. Fallback raw spawn when plugin/stage unavailable (parallel only for tasks touching disjoint files; use `--new-environment worktree` when concurrent workers edit the same repository, otherwise run sequentially). These manual fallback workers run in the canonical checkout; the per-Goal workspace applies only to threads spawned by the runner:

```sh
bb thread spawn --parent-self \
  --provider "$WORKER_P" --model "$WORKER_M" --reasoning-level "$WORKER_R" \
  --permission-mode full --parent-notifications auto \
  --title "<task title>" --prompt-file "$brief" --json
```

Worker brief template — fill the placeholders:

```sh
brief=$(mktemp)
cat > "$brief" <<'BRIEF'
Resolve the skill directory in every shell call that uses a `$SKILL_DIR` path (bash calls do not share state):
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }

Task <id>: <title>
<description: goal, files, constraints>

Acceptance criteria this task must satisfy:
<only the criteria whose ids this task covers, with id, criterion and verify>

Shared Definition of Done (project baseline; task criteria add to it, never replace it):
<dod>

Plan-review notes:
<"deterministic-lint-only" or the reviewer notes from step 6; say none if empty>

Explicit assumptions this task relies on:
<only the assumptions that affect this task — default + why>

<selected interface direction — include only when this task has ui=true>
Chosen interface (human pick, do not substitute another direction):
- option: <id> — <title>; accepted sacrifice: <acceptedSacrifice>  (or existing pattern: <existingPattern> when reuse)
- wireframe:
<the option's ASCII wireframe verbatim>
- diagram (flowKind <kind>, if flowKind is not none):
<the option's mermaid flow verbatim, unchanged>
- states covered / gaps: <from the option's states table>
- scope coverage: served <ids>; friction <ids>; newScope <ids>
If the chosen direction turns out infeasible in this codebase, or needs a scope outside this task, STOP and report it to me instead of silently switching direction or widening scope.
</selected interface direction>

Obligations:
- Read the code before editing; fix the root cause once in shared code.
- Never create a worktree under `~/tmp` and never delete the folder any thread's environment points at: before removing or pruning any worktree or branch (`git worktree remove`, `git branch -D`, `git worktree prune`, `rm -rf`), run `bb environment list --json` and protect the `path`, `additionalPaths` and `branchName` of EVERY environment in any project or status, not only ready/active or your own; isolate with bb's worktree environment (`bb thread spawn --new-environment worktree`), and move your thread back to the project checkout (`update_environment_directory`) before any cleanup.
- See a new test/check fail for the right reason, then pass.
- Run deterministic checks (rg, builds, lint, verify commands) directly in the shell; never spawn agents for them.
- Evidence is observed command output, never an assertion; the author is not their own evidence.
- Re-run the checks after the change; update docs/tests/fixtures the change touches; name anything unverified.
- Budget: aim to finish within the configured worker time/turn budget (`bb orchestrate config --json` exposes it); run expensive build/test/render checks at most once after your last code change, reuse observed output, and do not re-render screenshots when UI files did not change. Long outputs go under `$BB_THREAD_STORAGE` by path, not pasted.
- If the same check fails twice with the same error, stop and report blocked with the output and hypotheses; at most one extension only with verified progress.
- Coding standards: KISS, DRY, SOLID, SoC (backend), Locality of Behavior (frontend), Convention over Configuration, Fail Fast — see $SKILL_DIR/references/coding-standards.md.
<if ui=true> - UI: the chosen direction's work pattern, design smells it accepts and the interaction states it covers; any state you implement must match the option's wireframe/flow, and include rendered evidence (screenshot path, DOM snapshot, route + viewport) in your report.</if ui=true>

After the work and its checks pass, review the diff with one fresh generalist agent covering every active focus checklist (correctness, coding-standards, UI when `ui=true`, and route-selected custom lenses), using the review stage tuple from step 1 (`<REVIEW_P>`, `<REVIEW_M>`, `<REVIEW_R>`). High-risk tasks add a second independent generalist pass and dedupe findings before verification. The runner-owned handoff supplies the required evidence digest (`args.evidence.digest`); the review workflow does not run without it. Report: what changed, the commands you ran with their observed output, rendered evidence for UI tasks, and the final review result.
End your turn after starting the review workflow; BB wakes you with {lenses, findings, unverified, acceptance, definitionOfDone, allMet, telemetry}. One fresh generalist reviewer applies all active focus checklists (correctness, coding-standards, UI when ui=true, and any route-selected custom lenses with `args.customLenses` prompts); high-risk tasks run a second independent pass and dedupe findings before verification. One batched verifier refutes only critical/high candidates across them, and medium/low go to backlog unverified. An acceptance agent runs only for judged criteria or residual Definition of Done; allMet is true only when findings and unverified are empty, every criterion is met, and the shared Definition of Done is met. The server caps rounds by risk (default cap 1 plus a targeted repair/confirmation round after failed acceptance or blocking findings; high-risk gets at least 2 localized rounds). After a localized fix, re-run only the affected focus checklists plus acceptance by setting lenses to that subset (e.g. ["ui"] after a UI-only fix), never all lenses by habit. Report: what changed, the commands you ran with their observed output, rendered evidence for UI tasks, and the final review result. If a literal selection above is rejected as unavailable in this environment, say so instead of substituting another model. With a runner evidence digest (the normal Run handoff), command-backed criteria are proven by runner exit codes and hashes; acceptance judges only judged criteria and the residual Definition of Done from the digest and never reruns commands.
BRIEF
```

The review workflow's model selection is filled from the resolved `review` stage tuple (the orchestrator substitutes those literals into the brief it hands the worker); never let a worker invent its own reviewer model.

### 8. Verify and close — manual fallback only (no Run driver)

When BB wakes you with a worker's report:

1. Read its evidence, inspect the diff, and run (or confirm by running) each `verify` command yourself — the author is not the evidence. For a UI task, inspect the rendered evidence the worker named (screenshot path / DOM snapshot / route+viewport); if none is available, mark the visual criteria unverified rather than assuming.
2. The final review result must show `allMet: true` (criteria met, `definitionOfDone.met: true`, and `findings` empty across every lens), and any `unverified` item addressed or named in the report. If not, re-brief the same worker with `bb thread tell <child-id> --message-file <fix-brief>` and wait again.
3. If a verified UI finding is a defect of implementation, re-brief the worker. If it shows the settled direction itself is wrong, write a challenge against the selection receipt (step 5) and route it back — the worker never picks another direction.
4. When several tasks have `ui=true`, check the combined result against the chosen option before closing (same wireframe/flow direction, states, accepted smells) — per-task reviews each see one slice.
5. Only after every task is green write the final report: a table mapping each acceptance criterion to its observed evidence and review status (correctness / standards / ui), the shared Definition of Done result (`definitionOfDone.met` plus the observed checks), the selection receipt path when there was interface work, the plan-review verdict (`approved`, `model-advised`, or `deterministic-lint-only`), and any unverified item named as blocked, not as done.

## Lite lane

Use when preflight (or the human) chose **lite**: bounded, reversible work in one module, no hard trigger, no new interface direction. Lite runs through the same shared planning runner with `lane: "lite"` (default `planningMode: "structured"`, `one-shot` when chosen): the runner runs `lite-plan` (one read-only shape + plan agent), pauses at the batched `questions` gate when questions remain, runs the deterministic lint and completes — no interface round, no LLM plan review (`planReview.source: "deterministic-lint-only"`).

1. Start the session at step 2 with `lane: run.lane` (`"lite"`), `mode: planningMode`, `autonomy: run.autonomy` and the same request inputs — never run `lite-plan-workflow.js` yourself.
2. Drive it exactly as in steps 3–6: `orchestrate_planning_get` for state, answer the structured `questions` gate once with bb `AskUserQuestion` in this origin thread (batches of at most 10 per call; options 2-4 with recommended first; derive 2-4 concrete options for legacy items), then record all answers with `orchestrate_planning_answer_questions`, and revise once with `orchestrate_planning_revise` (a `challenge` naming the change) only when the answers change scope/tasks/criteria or lint failed. At most one re-plan; then proceed or report blocked with `session.error`.
3. If the lite plan comes back needing an interface direction (`interface.required` true, or a one-shot plan naming one), lite is the wrong topology: cancel the session with `orchestrate_planning_cancel` and start a structured full-lane session from step 2 with the same inputs and a challenge naming the interface need (never invent an interface direction here). A `one-shot` session stays one-shot: report the open questions or interface need to the human instead.
4. Keep lite to ≤2 tasks, and `autonomy: "auto"` only when every criterion has a `command`.
5. Submit the completed lite plan through `orchestrate_run_plan` (step 6b: `planGeneration`, `lane`, tasks, criteria, `interface: null`, assumptions, risks, answers, notes, `verifyDone`) and stop — the runner owns the single worker, verified commands, board sync and final checks.
6. Manual fallback only (no Run): spawn **one** worker at the `worker` stage for the whole lite scope: write a single brief with all tasks/criteria (same template as step 7; set `ui=true` if any task is `ui`, include `existingPattern` when present), spawn with `orchestrate_spawn({stage:"worker", ...})`, let it implement and run the same review workflow (lightweight by batching and the risk-based runner cap), then verify and close per step 8.
