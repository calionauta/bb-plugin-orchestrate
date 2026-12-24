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
2. If the tools cannot be loaded, use the CLI in bash instead — it needs no tool activation. `bb orchestrate run create "<objective>" --lane <lite|full> --autonomy <supervised|auto> [--doneWhen "<cmd>"] [--limits "<text>"] [--planInput "<text>"] [--attachment <path>] [--provenance-file <advice.json>] --json` creates the thread-origin Run for this thread (same result as `orchestrate_run`), and `bb orchestrate run submit <runId> --plan-file <plan.json> --json` submits the plan (same payload as `orchestrate_run_plan`). Keep the returned `run.id`, `run.planGeneration` and `run.lane`.
3. If both the tool and the CLI fail, report the blocker to the human and stop. Only the human's explicit `direct` choice lets this thread implement the request itself.
4. One active Run per project applies to thread Runs. A board Goal created while another Goal is in setup defaults to `queue` (FIFO) and starts planning when that plan is approved (tasks already running keep going); pass `--start parallel` to plan alongside other Goals, while cards still execute one worker at a time on the shared repo. `orchestrate_run` / `run create` still fails with `run_active` while any Run/Goal is active. If that happens, inspect `bb orchestrate run list --json` (id, status, origin thread) and report it to the human; never cancel or clear the active Run — especially another thread's — and never implement directly while waiting. Keep the topology badge set, create no plan and make no project edits until the human finishes/stops the blocking Run and tells you to continue.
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
- **Configure or operate the plugin directly** — roles, stage bindings, watchdog, human plan review, Kanvas board, Goal mode and settings. Read `references/plugin.md` for the full CLI, agent-tool, Goal-mode, protected-file and prompt-setting reference; the common commands are `bb orchestrate ...` and the `orchestrate_*` tools named in that file.

## Thread-origin Run — the default execution driver

When this skill runs inside a thread and the Orchestrate plugin is available, `/orchestrate` creates a **thread-origin Run** owned by this thread. The Run record is the single lifecycle and proof ledger: the plugin runner spawns workers, enforces protected paths, runs verification commands with one retry then blocks, updates the Kanvas cards under a `Run: <objective>` group, and pauses after a judged or supervised card for human acceptance (`awaiting_review`). This skill owns shaping, planning, human gates and the final report — not worker spawning or board edits.

- Start the Run after step 0 decides lane/autonomy (unless lane is `direct`): call `orchestrate_run({ objective, lane, autonomy, provenance, doneWhen?, limits?, planInput?, attachments?, projectId? })` from this thread and keep `run.id`, `run.planGeneration`, `run.lane`, `run.autonomy`. If the human already supplied a detailed plan/spec (message text or text files), treat it as starting material, not an approved plan: keep `objective` to the concise outcome (3..600 chars), pass the plan/spec as `planInput` (<=20,000 chars) and/or up to 5 text `attachments` (<=64 KB each, <=128 KB total), then validate and refine it against the repository while preserving stated requirements and recording gaps or conflicts as assumptions. Never paste it as an opaque plan or skip shaping, lint and human approval. It spawns no planner; do not spawn one yourself. If it rejects because another Run/Goal is active, give the human that message and stop.
- At the end of step 6 (or the lite lane), submit the plan with `orchestrate_run_plan({ runId, planGeneration, lane, tasks, criteria, protectedPaths?, interface?, assumptions?, risks?, answers?, notes?, verifyDone?, finalChecks? })` (task fields include `kind?` — a configured task-route slug from `bb orchestrate routes --json` that routes the card to that kind's worker stage and optional UI lens — `deps` and `protectedPaths?`; use `files: []` or omit files for verify-only tasks). Read `planGeneration` and `lane` from the current Run (or the latest deterministic lane-change message). A stale generation or mismatched lane is rejected — discard old workflow results, never stop an in-flight workflow. When `autonomy` is `auto`, aim for a shell `command` on every criterion. If a criterion is judged, the server downgrades the Run to `supervised` with the reason in `run.error` and `provenance.overriddenBy: "plan-lint:auto_without_command"`; report the downgrade to the human at approval. `verify` stays the human-readable description/method; omit `command` only for judged criteria (which require `supervised`).
- When the tool returns `saved: true`, the Run is `awaiting_approval` in the Run bar. End your turn if waiting for the human; approval is `run_approve` with the current `planVersion` and `planGeneration` (the bar and CLI do this). After approval the runner notifies this thread with the planVersion — do not spawn workers or write `kanvas.json`.
- The runner owns execution and notifications: it wakes this thread only for actionable transitions (`awaiting_review`, blocked, complete, failed, paused, or a human replan request); progress transitions stay silent. Notices carry ids and point to `bb orchestrate goal-status --project <id> --json` for evidence instead of pasting reports. Do not reply to informational notices; act only on the actionable notice. Thread-origin Runs use `reviewPolicy: "lenses"`: the spawned worker must call `orchestrate_run_review` with correctness+standards (+ui for UI tasks), citations and verdict before finishing; missing review evidence fails the attempt and blocks after one retry, and only the task's current worker thread can record it (never fake it from this thread). On `awaiting_review`, the human accepts/rejects in the Run bar (`run_accept`/`run_reject`); accepting judged criteria requires a comment citing the evidence checked. A rejected card is blocked with its feedback note and the human may Retry blocked. Board-origin Goals default to `reviewPolicy: "commands-only"` and `autonomy: "auto"` (configurable in settings via `goalReviewPolicy`/`goalAutonomy`, or overridden per Goal in the create dialog / `--reviewPolicy` / `--autonomy`; planning strategy is `goalPlanningMode`/`runPlanningMode`, overridable per Goal or Run with `planningMode` / `--planningMode`). Git delivery is opt-in (`goalGitCommit`/`goalGitBranch`/`goalGitPush`, default off; per-Goal override via dialog/`goal_create`/`--gitCommit`/`--gitBranch`/`--gitPush`): commit per card or at Goal end, branch per Goal, then push branch or PR; Git notes live on the Goal view's `git.notes` and never block completion. If a Goal carries `lenses`, the runner enforces the same fresh review workflow and worker handoff as a thread Run. `goalWorkerPrompt`/`goalRetryPrompt` configure workers for both origins, and `goal_*` commands/tools/RPCs are compatibility aliases over the active Run/Goal record. Read status with `bb orchestrate goal-status [--project <id>] --json` (it shows the active Run view) when a human asks; never claim checks you did not see in the runner's result/notes.
- Lane changes: in `planning`/`awaiting_approval` the badge/`run_lane_set`/`run_replan` invalidates the pending plan and increments `planGeneration` with a fixed message; use the new generation and lane. After approval (running/paused/blocked with started cards) the lane is locked (`lane_locked`) and `run_replan` requires a new Run where applicable; terminal runs are read-only (`run_terminal`).
- Kanvas is the runner's ledger: it edits `kanvas.json`, never this skill. `boardError` or a removed/edited card is reported by the Run bar; surface it to the human, do not hand-edit the board.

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
- **Planning agents (workflows):** one shape draft, then one independent critic that reviews the shaping **and** the plan (or one lite shape+plan agent), plus the interface proposals/contrast; they read the repo read-only and never edit files.
- **Plan reviewer (one fresh workflow agent at the `plan-review` stage):** reads the plan-review packet by path and returns `approved` or `blocked` with evidence; only runs when the plan triggers judgment (see step 6).
- **Worker (spawned `pi` thread at the `worker` stage):** implements one task (or the whole lite scope), runs the checks, runs the review workflow at the `review` stage tuple, fixes verified findings and unmet criteria.
- **Reviewer (fresh agents spawned by the review workflow at the `review` stage tuple):** did not write the change; heterogeneous lenses review it, one batched verifier per lens refutes findings, one batched acceptance agent checks every criterion for observed evidence.

Provider/model/reasoning for each stage comes from the **Orchestrate plugin stage bindings** (`bb orchestrate stages --json`), not from this thread's tuple. An `inherit` role resolves to this thread's tuple at spawn time. When the plugin is unavailable or a stage is unbound, fall back to this thread's captured tuple.

## Workflow obligations (apply to every task in this skill)

- **Shared Definition of Done first:** read the project baseline once with `bb orchestrate dod` (falls back to the built-in default). It applies to shape/plan, every worker brief, and acceptance review; task-specific acceptance criteria add to it and never replace it. The workflow scripts and worker brief below pass it as `definitionOfDone`.
- **Topology is visible:** set the thread header badge with `bb orchestrate topology <direct|lite|full>` as soon as the lane is chosen (and again whenever it changes). The badge shows the expected steps; the human can change it from the header, which sends you a message — honor their choice from the next step and confirm it. Check `bb orchestrate topology` before each major phase (after plan review, before delegation) so a mid-run human change is not missed. If work turns out simpler than planned (for example plan shows one trivial task), you may drop to `direct`/`lite` by updating the badge and saying why.
- Acceptance criteria first: one per observable behaviour, each with a check a stranger could run.
- Read the code before editing; fix the root cause once in the shared code.
- **Test value + red proof:** a new test/check earns its place only by proving an observable behaviour or a real regression risk; skip tests that only restate implementation details, assert mocks, or duplicate an existing proof. See it fail first for the expected assertion (red — not import/setup/syntax error), then pass (green).
- Evidence is observed output, never the author's claim; the author is never their own evidence.
- **Deterministic checks stay in the shell:** `rg`, tests, build, lint and every `verify` command run directly in the orchestrator/worker shell. Never spawn a subagent or workflow agent to do a search or check a script can answer.
- Re-run the checks after the change; doc/test/fixture updates are part of the change.
- Anything left unverified is named as such; never invented.
- **Questions are blocking-only, in one round.** Run shape → plan before asking the human. Every non-blocking ambiguity becomes an explicit assumption with its default in the plan, visible for human review. Ask only what changes scope, data, identity, architecture or interface direction, batched in one structured question round (plus at most one follow-up, then report blocked). Never re-shape/re-plan for every answer.
- **Keep large payloads in files, not prompts:** the plan packet lives at `$BB_THREAD_STORAGE/orchestrate-plan.json`; pass its path/hash to the plan reviewer and only the task's own slice to each worker.
- **Interface work names its pattern** and self-audits design smells before generating (`~/.agents/workflow-ui.md`); layout follows the work pattern. The decision-maker's **first reaction is recorded before any synthesis is shown**; a settled pick lives in a selection receipt and is overturned only by a written challenge — never quietly rewritten in place.
- **Coding standards are a review lens of their own** (KISS, DRY, SOLID, SoC for backend, Locality of Behavior for frontend, Convention over Configuration, Fail Fast — `references/coding-standards.md`), never the same reviewer as UI.
- **UI is a review lens of its own** when a change reaches what a user sees or interacts with (`references/ui-review.md`), unless the task's route sets `uiLens: "never"`; `uiLens: "always"` forces it. A principle/smell/state with no pointable location is not a finding.

These are a working digest of `~/.agents/workflow.md` and `~/.agents/workflow-ui.md` — do not depend on reading them; `references/` carries the obligations and review rules to the workers and reviewers. The one host file a reviewer still reads is `~/.agents/workflow-ui.md` (the UI vocabulary); where it is absent, the UI lens reports the vocabulary gap in `unverified` instead of guessing.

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
| **lite** | bounded feature/bug in one module, reversible, ≤2 tasks and no new interface direction (existing pattern allowed), checks exist, no hard trigger | one read-only shape+plan workflow agent, deterministic lint, one worker, batched review; no interface round, no LLM plan review |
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

**Start the Run and set the badge now:** after the lane/autonomy are chosen, call `bb orchestrate topology <direct|lite|full>`. When the lane is not `direct`, also create the Run from this thread with the agent tool `orchestrate_run({ objective: req.slice(0, 600), doneWhen, limits, lane, autonomy, provenance })` and keep its `id`, `planGeneration`, `lane` and `autonomy`. Provenance from the advice is `{ source, invocationOverridden?, overriddenBy?, choices: { invocation: advice.choices?.invocation ?? null, lane: effectiveLaneOutcome, autonomy: effectiveAutonomyOutcome }, lane: effectiveLaneOutcome, autonomy: effectiveAutonomyOutcome, model: effectiveModel, latencyMs: effectiveLatencyMs, at }`, where `effective*` comes from `advice` and, whenever its lane is null or omitted, falls back to the second `decide run-config` outcome (`second.lane`/`second.autonomy`/`second.model`/`second.latencyMs`) — never leave those provenance choices null when a second config decision informed the Run; a lane forced by a hard trigger records `overriddenBy: "orchestrator:hard-trigger"`. Without advice, pass `{ source: "human-chosen" }` when the human chose lane or autonomy, omit provenance when using only defaults (server records `source: "default"`), or pass `{ source: "model-advised", choices: { lane: second.lane, autonomy: second.autonomy }, lane: second.lane, autonomy: second.autonomy, model: second.model, latencyMs: second.latencyMs, at }` when the advisory `run-config` call informed defaults. If the tool and the CLI fallback in First action both fail, report the blocker instead of silently implementing or spawning workers manually.

If the human explicitly picks **direct**, implement directly without the rest of this skill. If they pick **lite**, jump to [Lite lane](#lite-lane) (after resolving stage tuples in step 1). Otherwise continue with the full lane.

### 1. Resolve the stage tuples and shared Definition of Done

```sh
dod="$(bb orchestrate dod)"
```
Keep `dod` for every workflow call and worker brief below (substitute it wherever `<dod>` appears). When the configured prompt changes mid-run, re-read it; otherwise the snapshot taken here is the run's baseline.

```sh
stage_tuple() {
  bb orchestrate stages --json \
    | jq -r --arg s "$1" '.[] | select(.stage==$s) | "\(.providerId) \(.model) \(.reasoningLevel)"'
}
read -r SHAPE_P SHAPE_M SHAPE_R < <(stage_tuple shape)
read -r PLAN_P PLAN_M PLAN_R < <(stage_tuple plan)
read -r IFACE_P IFACE_M IFACE_R < <(stage_tuple interface)
read -r REVIEW_P REVIEW_M REVIEW_R < <(stage_tuple review)
read -r PLANREVIEW_P PLANREVIEW_M PLANREVIEW_R < <(stage_tuple plan-review)
read -r WORKER_P WORKER_M WORKER_R < <(stage_tuple worker)
```

`inherit` roles already resolve to this thread's tuple; an unbound stage prints empty values. **Fallback:** for every empty tuple (or if `bb orchestrate` is unavailable), capture this thread's tuple:

```sh
bb thread show "$BB_THREAD_ID" --json \
  | jq -r '"\(.thread.providerId) \(.executionOptions.model) \(.executionOptions.reasoningLevel)"'
```

Substitute the stage tuple into each workflow script with the three placeholders (`__PROVIDER__`, `__MODEL__`, `__REASONING__`); never leave an empty or unresolved value. Adjust a stage's tuple in the Orchestrate UI/CLI (`bb orchestrate stage-set <stage> <role>`) rather than editing the scripts. Workflow scripts are validated **after** substitution.

Agents fanned out in one stage share that stage's model/effort (never mix models inside one fan-out) so the provider can reuse their shared prefix; when this host exposes cache/token metrics, record hit/miss or token spend per stage in the final report before tuning further. Read-only review agents carry only the lens references they need (coding standards for the standards lens, UI references for the UI lens), not extra project skills.

### 2. Shape (bb workflow, at the `shape` stage tuple)

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
src=$(mktemp)
sed -e "s|__PROVIDER__|$SHAPE_P|" -e "s|__MODEL__|$SHAPE_M|" -e "s|__REASONING__|$SHAPE_R|" -e "s|__SKILL_DIR__|$SKILL_DIR|g" \
  "$SKILL_DIR/references/shape-workflow.js" > "$src"
bb workflows validate --script "$(cat "$src")"
req=$(mktemp); cat > "$req" <<'REQ'
<the user's request, verbatim>
REQ
challenge="<empty, or the single challenge this re-shape must resolve>"
dod="$(bb orchestrate dod)"
pf=$(mktemp); bb orchestrate prompts --json > "$pf" 2>/dev/null || echo '{}' > "$pf"
args=$(mktemp); jq -n --rawfile request "$req" --arg challenge "$challenge" --arg definitionOfDone "$dod" --slurpfile prompts "$pf" \
  '{request: $request, challenge: $challenge, definitionOfDone: $definitionOfDone, prompts: $prompts[0]}' > "$args"
bb workflows run --script "$(cat "$src")" --args "$(cat "$args")" --json
```

End your turn after starting it; BB wakes you with the shape **draft**: `{scope, questions[], assumptions[], criteria[], interface{...}, risks[]}`. There is no separate shape critic: the one independent critic runs inside step 3 and reviews both this shaping and the plan. Do not question the human yet. On a re-shape after a challenge, pass `challenge` in the args.

### 3. Plan — tasks + the single independent critique (at the `plan` stage tuple)

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
src=$(mktemp)
sed -e "s|__PROVIDER__|$PLAN_P|" -e "s|__MODEL__|$PLAN_M|" -e "s|__REASONING__|$PLAN_R|" -e "s|__SKILL_DIR__|$SKILL_DIR|g" \
  "$SKILL_DIR/references/plan-workflow.js" > "$src"
bb workflows validate --script "$(cat "$src")"
scope=$(mktemp); cat > "$scope" <<'SCOPE'
<the shape scope>
SCOPE
critf=$(mktemp); cat > "$critf" <<'CRIT'
<shape criteria JSON>
CRIT
ifacef=$(mktemp); cat > "$ifacef" <<'IFACE'
<shape interface JSON>
IFACE
assumptionsf=$(mktemp); cat > "$assumptionsf" <<'ASSUME'
<shape assumptions JSON array>
ASSUME
questionsf=$(mktemp); cat > "$questionsf" <<'Q'
<shape questions JSON array>
Q
risksf=$(mktemp); cat > "$risksf" <<'R'
<shape risks JSON array>
R
answersf=$(mktemp); echo '[]' > "$answersf"
req=$(mktemp); cat > "$req" <<'REQ'
<the user's request, verbatim>
REQ
dod="$(bb orchestrate dod)"
pf=$(mktemp); bb orchestrate prompts --json > "$pf" 2>/dev/null || echo '{}' > "$pf"
args=$(mktemp)
challenge="<empty, or the scope challenge this re-plan must resolve>"
jq -n --rawfile request "$req" --rawfile scope "$scope" --slurpfile criteria "$critf" --slurpfile interface "$ifacef" \
  --slurpfile assumptions "$assumptionsf" --slurpfile questions "$questionsf" --slurpfile risks "$risksf" \
  --slurpfile answers "$answersf" --arg challenge "$challenge" --arg definitionOfDone "$dod" --slurpfile prompts "$pf" \
  '{request:$request, scope:$scope, criteria:$criteria[0], interface:$interface[0], assumptions:$assumptions[0], questions:$questions[0], risks:$risks[0], answers:$answers[0], challenge:$challenge, definitionOfDone:$definitionOfDone, prompts:$prompts[0]}' > "$args"
bb workflows run --script "$(cat "$src")" --args "$(cat "$args")" --json
```

BB wakes you with `{issues[], scope, questions[], assumptions[], criteria[], interface{...}, risks[], tasks[{id, title, description, files[], constraints, criteriaIds[], ui, kind?}], scopeChallenge}`. This is the **approved shaping** (the critic may have corrected scope/criteria/interface/questions) and the **scope map** the interface coverage is grounded in; use these fields — not the step-2 draft — downstream.

- `scopeChallenge` non-empty: do not widen the scope silently and do not proceed. Put the challenge to the human (this can be the one blocking follow-up), fold it into one shape pass (pass it as `challenge`), then re-plan once with the resolved challenge. **At most one shape→plan challenge cycle per task**; if it still does not resolve, report blocked with what is missing.
- Write the **plan packet** to `$BB_THREAD_STORAGE/orchestrate-plan.json` with keys `request, scope, questions, assumptions, criteria, interface, risks, tasks, answers, definitionOfDone` (the shared baseline snapshot). Do **not** compute a local `planVersion`: the server computes the canonical hash when the plan is submitted and returns `run.planVersion`; use that returned value in reports and receipts.

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
packet="$BB_THREAD_STORAGE/orchestrate-plan.json"
dod="$(bb orchestrate dod)"
jq --arg definitionOfDone "$dod" '.definitionOfDone = $definitionOfDone' "$packet" > "$packet.tmp" && mv "$packet.tmp" "$packet"
bash "$SKILL_DIR/references/plan-lint.sh" "$packet"
```

`plan-lint.sh` is the deterministic gate (every criterion has non-empty `verify`, is covered by a task, task ids/criterion refs valid). Fix a lint failure by re-planning or correcting the packet and re-running it — never paste the whole plan into prompts later; pass the path and the server-returned `planVersion`.

### 4. One human question round — blocking questions, assumptions, approval

Shape and plan have already run; this is the **single** structured question round (bb: ask-user-question), not one round per answer:

- Batch every remaining blocking question from the approved `questions[]` (from step 3); only scope/data/identity/architecture/interface-changing decisions belong here. Defaults that do not change scope stay in `assumptions[]` and are shown for acceptance, not re-asked.
- When `interface.required` and `interface.comparisonRequired`, include the `reactionPrompt` in this same round; record the decision-maker's **first reaction verbatim before showing any proposal or synthesis**. If the reaction prompt does not fit what they react to, ask what they are reacting to first.
- Show the scope, the shared Definition of Done baseline, acceptance criteria (with `verify`), interface brief (including `existingPattern` when `comparisonRequired` is false), the explicit assumptions, the task map, and the planned `breadth` (default **2 proposals + hybrid**; 1 only for a trivial change), and wait for approval unless the user already authorized execution. If `questions` is empty, no reactionPrompt is required and the user already authorized execution, skip the ask and proceed.

After the answers:

- Update `.answers` in the plan packet. If they change scope, tasks or criteria: re-plan **at most once** with `answers` (and updated `assumptions`, plus `challenge` naming the scope change), update the packet (`scope/questions/assumptions/criteria/interface/risks/tasks/answers`), run `plan-lint.sh` (the server assigns `planVersion` on submit; do not compute one locally). If that re-plan returns a scopeChallenge, or a genuinely new blocking ambiguity appears, make **at most one** follow-up question and then either finalize the plan or report blocked — never start another full shape/plan cascade for the same task.
- Otherwise the plan stands; proceed once approved. Do not ask again for every later step.

### 5. Interface direction (only when `interface.required` is true)

If `interface.comparisonRequired` is false, the work follows an existing accepted pattern (`interface.existingPattern`): skip alternatives, write a **reuse receipt** (`rationale: "existing-interface-no-comparison"`, pattern, plan version, constraints), add `interfaceSelection: {"rationale":"existing-interface-no-comparison","existingPattern":"<pattern>"}` to the plan packet, and go to step 6, carrying `existingPattern` + constraints as the chosen direction in each UI task's brief. UI criteria and the UI review lens still apply.

Otherwise alternatives are generated **after** the scope map exists and **before** any worker is spawned: each proposal names which task ids it serves, which it creates friction for, and any scope it would need beyond the map. The decision question + fixed constraints + missing evidence (`interface`) and the recorded first reaction frame the options; 1–5 archetype proposals (3–5 options total incl. hybrid) each declare pattern, smell audit, states, give something up and differ in ≥2 dimensions; contrast on accepted sacrifice, scope coverage, trade-off, missing evidence and an optional comparison diagram (`quadrantChart` or `radar-beta`). The agent recommends, the human picks; a receipt records the pick and a challenge is required to overturn it.

Run `references/interface-workflow.js` at the `interface` stage tuple:

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
src=$(mktemp)
sed -e "s|__PROVIDER__|$IFACE_P|" -e "s|__MODEL__|$IFACE_M|" -e "s|__REASONING__|$IFACE_R|" -e "s|__SKILL_DIR__|$SKILL_DIR|g" \
  "$SKILL_DIR/references/interface-workflow.js" > "$src"
bb workflows validate --script "$(cat "$src")"
req=$(mktemp); cat > "$req" <<'REQ'
<the user's request, verbatim>
REQ
scopef=$(mktemp); cat > "$scopef" <<'SCOPE'
<the approved scope>
SCOPE
critf=$(mktemp); cat > "$critf" <<'CRIT'
<approved criteria JSON>
CRIT
tasksf=$(mktemp); cat > "$tasksf" <<'TASKS'
<the tasks array from step 3, verbatim>
TASKS
ifacef=$(mktemp); cat > "$ifacef" <<'IFACE'
<the approved interface object from step 3, verbatim>
IFACE
ansf=$(mktemp); cat > "$ansf" <<'ANS'
<human answers JSON array>
ANS
prevf=$(mktemp); echo '[]' > "$prevf"
repairf=$(mktemp); echo 'null' > "$repairf"
challenge="<empty, or the challenge this pass must resolve>"
pf=$(mktemp); bb orchestrate prompts --json > "$pf" 2>/dev/null || echo '{}' > "$pf"
args=$(mktemp)
jq -n --rawfile request "$req" --rawfile scope "$scopef" --slurpfile criteria "$critf" --slurpfile tasks "$tasksf" \
  --slurpfile interface "$ifacef" --slurpfile answers "$ansf" --slurpfile previous "$prevf" --slurpfile repair "$repairf" \
  --argjson breadth 2 --arg challenge "$challenge" --slurpfile prompts "$pf" \
  '{request:$request, scope:$scope, criteria:$criteria[0], tasks:$tasks[0], interface:$interface[0], answers:$answers[0], previous:$previous[0], repair:$repair[0], breadth:$breadth, challenge:$challenge, prompts:$prompts[0]}' > "$args"
bb workflows run --script "$(cat "$src")" --args "$(cat "$args")" --json
```

It returns `{breadth, archetypes, proposals[], hybrid, contrast}`: one fresh proposal per selected archetype (breadth 2 picks A,D; 1 is one best-fit archetype, 3 A,D,E, 4 A,B,D,E, 5 A–E), a hybrid with its own composed wireframe when more than one proposal exists, and a contrast brief `{options[], tradeoffs, comparisonKind, comparisonDiagram, missingEvidence, recommendation, provenance, route, routeReason, repairIds, challenge}`. Each proposal carries `wireframe` (ASCII), `flowKind` + `flow` (one Mermaid diagram or none), `breadboard` (places and affordances), `smellAudit`, `states`, `scopeCoverage`, `distinctOn` and `evidence`. The first reaction is NOT passed to the generators — you hold it, so the options are not anchored to it.

Handle `contrast.route` before showing anything — **at most one follow-up/repair loop per task** (one `human-decision-required` ask, one `repair-brief` pass, one challenge cycle); if the same route repeats, report blocked with what is missing:

| route | what the orchestrator does |
|---|---|
| `pick-ready` | present the options to the human (below). |
| `human-decision-required` | ask the human the `challenge` question, add the answer to `answers`, re-run this step. |
| `research-needed` | check the repo/docs read-only for the named evidence; record real findings (never invent), add them to `answers`/`missingEvidence` and re-run. If it still cannot be resolved, stop and report blocked. |
| `repair-brief` | **partial repair, not a fresh round:** save the previous output's options (`[proposals..., hybrid]` without nulls) to `prevf` and set `repairf` to `{"challenge":"<contrast.challenge>","ids":<contrast.repairIds>}`, then re-run once. The workflow reuses the kept options and regenerates only the ids in `repairIds` (and the hybrid when proposals changed). If the same gap repeats (or `repairIds` is empty), report blocked with what is missing. |
| `shape-required` | the decision is a product commitment or scope change: route back to step 2 (shape) with the challenge in its args, then re-plan (step 3) and re-run this step. Counts toward the one shape→plan cycle; never widen scope silently. |
| `scope-map-challenge` | viable options need task ids outside the map: route back to step 3 (plan) with the challenge, then re-run this step so coverage is grounded in the new plan version. Counts as the one scope re-plan; never mutate the approved map in place. |

**Presenting the options** — use the structured question tool, one option per entry:

- Resolve each `contrast.options[].id` back to its full record in `proposals[]` (or `hybrid`) — the contrast option only carries the readiness flags, sacrifice and scope coverage, not the wireframe/flow/states text.
- **Layout / places / affordances → the option's ASCII `wireframe` verbatim** (a text wireframe, kept in a monospace block).
- **One diagram per option, chosen by `flowKind`** (not both ASCII flow and Mermaid): emit the option's `flow` as ONE fenced ```` ```mermaid ```` block when `flowKind` is not `none`. The workflow allows only these kinds, the Mermaid diagram types that answer a UI decision (bb's own viewer renders a fenced mermaid block; if one of the beta kinds does not render in the current preview, the wireframe/breadboard still carries the option): `flowchart` LR/TB (places/navigation/breadboard or order waves; places as `subgraph`), `mindmap` (information architecture / navigation hierarchy), `swimlane-beta LR` (multi-actor handoff), `sequenceDiagram` (time-ordered interaction and error paths), `stateDiagram-v2` (states / lifecycle), `journey` (multi-step experience trade-off). A bb question preview (or the stelow artifact viewer) renders the first fenced mermaid block as a diagram. When `flowKind` is `none`, show the wireframe alone.
- If the contrast returned `comparisonKind` not `none`, show its `comparisonDiagram` once (fenced ```` ```mermaid ```` — `quadrantChart` or `radar-beta`) in the question text/description before the options, with a sentence saying which criteria/axes it plots and that positions are judgment from the recorded criteria. Do not repeat it in every option.
- Put the summary, accepted sacrifice, scope coverage (served / friction / new scope) and the contrast's trade-off and missing evidence in the option description or alongside the question. Show the recorded first reaction beside the options, show provenance, never hide missing evidence, and never present the agent's `recommendation` as approval.

**After the human answers:**

- **Pick:** write the selection receipt durably in this thread's storage (`$BB_THREAD_STORAGE/interface-selection.json`; include it in the final report path) with this shape, and paste the chosen option's wireframe/flow/states into the brief at step 7. Also record `interfaceSelection` (the receipt path plus the selected option summary) in the plan packet:

```json
{
  "rationale": "human-pick",
  "selected": {"id": "<A|B|C|D|E|hybrid>", "title": "<title>", "acceptedSacrifice": "<text>"},
  "rejected": ["<id>"],
  "scopeCoverage": {"served": ["T1"], "friction": ["T2"], "newScope": []},
  "planVersion": "<Run.planVersion returned by orchestrate_run_plan; never invent locally>",
  "shapeVersion": "<scope sha256 or step-3 verdict>",
  "breadth": 2,
  "constraints": ["<fixed constraint>"],
  "firstReaction": "<verbatim>",
  "agreesWithFirstReaction": true,
  "agreementNote": "<if false, the reason the human gave; if no reason, say so>",
  "provenance": "<contrast.provenance>",
  "challenges": []
}
```

The human owns the pick; an agent receipt is not approval. If the pick departs from the recorded first reaction, ask the human for the one-line reason and put it in `agreementNote`; if they give none, say so rather than inventing one.

- **Challenge to a settled pick** (the human overturns a previous pick or a later finding invalidates the direction): append `{reason, planVersion, shapeVersion, raisedBy, resolution}` to `challenges`, route back to this step with the challenge in the args, and resolve it there. Never quietly rewrite a receipt in place.
- **Pick needs new scope** (`contrast.options` names `newScope` ids for the picked option): route to step 3 with the scope challenge (`challenge` arg), re-plan, then re-run this step to re-ground coverage before delegating. Record the map version change; counts as the one scope re-plan.
- `interface.required` false: skip this step and record the one-line reason in the final report.

### 6. Plan review gate — deterministic lint always, LLM judge only when it matters

After step 4/5 the plan packet holds the final `answers` and `interfaceSelection` (receipt path/picked option or reuse receipt). First run the deterministic gate (no LLM); the server assigns `planVersion` from the canonical plan on submission, so no local hash is computed:

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
packet="$BB_THREAD_STORAGE/orchestrate-plan.json"
bash "$SKILL_DIR/references/plan-lint.sh" "$packet"
```

Run the fresh **plan-review workflow** only when judgment is warranted: any irreversible/hard trigger (migration, data deletion, auth/security, money, public contract), `tasks.length > 2`, `criteria.length > 3`, an interface pick was made (comparison or reuse), the scope changed after answers/re-plan, or a `scopeChallenge` had to be resolved. Otherwise, if a decision model is configured, you may ask it once as an extra trigger: `bb orchestrate decide plan-review "<short plan summary>" --context "tasks=<n>; criteria=<n>; interface=<...>; triggers=none" --json`. Run the fresh review only when the result is `status:"ok"`, `choice:"review_required"`, and `confident:true` (record `plan-review: model-advised`); any other result — including error or setup — keeps `plan-review: deterministic-lint-only`. Never use the model to waive a deterministic trigger. Otherwise record `plan-review: deterministic-lint-only` in the final report and go to step 7.

When it runs, use one fresh workflow agent at the **`plan-review` stage** (its default role is `inherit`: same provider/model/reasoning as this orchestrator) and pass only the **packet path**:

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
src=$(mktemp)
sed -e "s|__PROVIDER__|$PLANREVIEW_P|" -e "s|__MODEL__|$PLANREVIEW_M|" -e "s|__REASONING__|$PLANREVIEW_R|" -e "s|__SKILL_DIR__|$SKILL_DIR|g" \
  "$SKILL_DIR/references/plan-review-workflow.js" > "$src"
bb workflows validate --script "$(cat "$src")"
pf=$(mktemp); bb orchestrate prompts --json > "$pf" 2>/dev/null || echo '{}' > "$pf"
args=$(mktemp); jq -n --arg planPath "$BB_THREAD_STORAGE/orchestrate-plan.json" --slurpfile prompts "$pf" '{planPath:$planPath, prompts:$prompts[0]}' > "$args"
bb workflows run --script "$(cat "$src")" --args "$(cat "$args")" --json
```

End your turn; BB wakes you with `{verdict: "approved"|"blocked", blocking[{id, summary, evidence, suggestedFix}], notes[]}`.

- `approved` (or only non-blocking `notes`) → fold notes into the plan briefs and go to the Run handoff below (or step 7 only when no Run driver is available).
- `blocked` → fix the plan (fold fixes directly or re-plan once within the step-4 cap), update the packet, run `plan-lint.sh`, then review once more (the server assigns `planVersion` on submit). **At most one re-review**; if still blocked, report blocked with the reviewer's evidence.

### 6b. Run handoff — submit to the runner (thread-origin Run)

When a Run was created in step 0, this is the end of your execution ownership:

1. Turn the final packet into the Run plan payload: `tasks` (id, title, description, files, constraints, criteriaIds, ui, kind?, deps, protectedPaths?; use `[]` for verify-only tasks with no declared edit files), `criteria` (`id`, `criterion`, `verify`, and `command` when a shell command proves it; every criterion needs `command` for `auto`), `protectedPaths` (explicit existing files or directories of tests/fixtures/check scripts, each file at most 5 MB; never generated or bundled artifacts — an unapprovable path is rejected at submit), `interface`, `assumptions`, `risks`, `answers`, `notes` and `verifyDone` (final commands; the Run create `doneWhen`, if any, is also checked). Keep the shared Definition of Done snapshot in the report; the worker prompt already appends it.
2. Call `orchestrate_run_plan({ runId, planGeneration: run.planGeneration, lane: run.lane, ...payload })`. The server normalizes and lints it (generation, lane, verify-only files, deps/cycles, protectedPaths, optional commands); an `auto` plan with judged criteria is downgraded to `supervised` with the reason recorded, and `planVersion` is saved. It returns `saved: true` and `run.status: "awaiting_approval"` — read `run.autonomy` and `run.error` and tell the human if autonomy changed.
3. Report the plan summary and the `planVersion`, then wait for human approval in the Run bar (approval requires the current `planVersion` and `planGeneration`). If the human requests changes or edits inputs, follow First action item 5: read the full feedback and previous plan with `run get`, revise, and submit the same Run with the incremented `planGeneration`. Once approved the runner snapshots protected baselines, spawns workers itself and blocks any card whose protected baseline drifted before spawn; you do not spawn workers, run `plan-review` again, edit `kanvas.json` or call `orchestrate_spawn` for cards. End your turn while the runner works and let its notifications wake you; on resume or compaction write a compact `$BB_THREAD_STORAGE/run-state.md` (run id, plan generation, status, next action) instead of replaying history.
4. The worker must record fresh-review evidence via `orchestrate_run_review` (correctness+standards, plus ui when applicable; citations; `passed` only with zero blocking findings, `fixed` with blocking findings resolved; verified medium/low findings go in `backlog` for human follow-up instead of another fix round); the runner blocks after one retry when evidence is missing or invalid. On `awaiting_review`, the human accepts (citing evidence when criteria are judged) or rejects in the bar. On `blocked`, report the card note and let the human Retry blocked; only re-plan if the human asks and the Run state allows it (after any card left `todo`, a new Run is required). On `complete`, report the outcome from the runner's evidence and notes; name anything the runner could not prove as unverified.

If no Run exists (plugin unavailable/manual fallback), continue with steps 7–8.

**Never use the manual fallback when the orchestrate runner tools are available.** If `orchestrate_run` / `orchestrate_run_plan` / `orchestrate_run_review` exist in this session, a thread-origin Run must go through step 6b and runner-owned worker/review handoffs — do not spawn ad-hoc child workers or copy `review-workflow.js` into `/tmp` to run your own review loop. Threads that predate the runner must finish with bounded deterministic checks or start a fresh Run rather than continuing manual review cycles. Never reuse a cached copy of `review-workflow.js` from an earlier attempt: always resolve `$SKILL_DIR` fresh from `bb skill list`.

### 7. Delegate — manual fallback only (no Run driver)

Write each worker brief to a temp file and spawn it at the **`worker` stage** with the plugin tool `orchestrate_spawn({stage: "worker", title: "<task title>", prompt: <brief content>})` — the stage resolves the worker role's provider/model/reasoning and registers the thread with the watchdog. Use only the task's own slice of the packet: its task, its criteria (those in `criteriaIds`), the plan-review notes, relevant assumptions, and the chosen interface direction only when `ui=true`. Never paste the whole plan or unseen criteria. Fallback raw spawn when plugin/stage unavailable (parallel only for tasks touching disjoint files; use `--new-environment worktree` when concurrent workers edit the same repository, otherwise run sequentially):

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
- See a new test/check fail for the right reason, then pass.
- Run deterministic checks (rg, builds, lint, verify commands) directly in the shell; never spawn agents for them.
- Evidence is observed command output, never an assertion; the author is not their own evidence.
- Re-run the checks after the change; update docs/tests/fixtures the change touches; name anything unverified.
- Budget: aim to finish within the configured worker time/turn budget (`bb orchestrate config --json` exposes it); run expensive build/test/render checks at most once after your last code change, reuse observed output, and do not re-render screenshots when UI files did not change. Long outputs go under `$BB_THREAD_STORAGE` by path, not pasted.
- If the same check fails twice with the same error, stop and report blocked with the output and hypotheses; at most one extension only with verified progress.
- Coding standards: KISS, DRY, SOLID, SoC (backend), Locality of Behavior (frontend), Convention over Configuration, Fail Fast — see $SKILL_DIR/references/coding-standards.md.
<if ui=true> - UI: the chosen direction's work pattern, design smells it accepts and the interaction states it covers; any state you implement must match the option's wireframe/flow, and include rendered evidence (screenshot path, DOM snapshot, route + viewport) in your report.</if ui=true>

After the work and its checks pass, review it with fresh agents inside this thread at the review stage tuple:
REVIEW_PROVIDER=<REVIEW_P from step 1>
REVIEW_MODEL=<REVIEW_M from step 1>
REVIEW_REASONING=<REVIEW_R from step 1>

src=$(mktemp)
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
sed -e "s|__PROVIDER__|$REVIEW_PROVIDER|g" -e "s|__MODEL__|$REVIEW_MODEL|g" -e "s|__REASONING__|$REVIEW_REASONING|g" \
  -e "s|__REASONING_CORRECTNESS__|$REVIEW_REASONING|g" -e "s|__REASONING_STANDARDS__|$REVIEW_REASONING|g" -e "s|__REASONING_UI__|$REVIEW_REASONING|g" \
  -e "s|__VERIFY_PROVIDER__|$REVIEW_PROVIDER|g" -e "s|__VERIFY_MODEL__|$REVIEW_MODEL|g" -e "s|__VERIFY_REASONING__|$REVIEW_REASONING|g" \
  -e "s|__ACCEPTANCE_PROVIDER__|$REVIEW_PROVIDER|g" -e "s|__ACCEPTANCE_MODEL__|$REVIEW_MODEL|g" -e "s|__ACCEPTANCE_REASONING__|$REVIEW_REASONING|g" \
  -e "s|__SKILL_DIR__|$SKILL_DIR|g" \
  "$SKILL_DIR/references/review-workflow.js" > "$src"
bb workflows validate --script "$(cat "$src")"
taskf=$(mktemp); cat > "$taskf" <<'TASK'
<one-paragraph task summary>
TASK
critf=$(mktemp); cat > "$critf" <<'CRIT'
<the criteria JSON for this task>
CRIT
ui=false   # set true only when this task changes what a user sees or interacts with
ifacef=$(mktemp); cat > "$ifacef" <<'IFACE'
null
IFACE
# for ui=true, replace "null" above with the chosen direction object:
# {"id":"<id>","title":"<title>","wireframe":"<ASCII>","flowKind":"<kind>","flow":"<mermaid or empty>","breadboard":"<places and affordances>","states":[...],"smellAudit":[...],"scopeCoverage":{...}}
if [ "$ui" = true ]; then lenses='["correctness","standards","ui"]'; else lenses='["correctness","standards"]'; fi
# route-selected lenses: resolve the task kind's route from `bb orchestrate routes --json`;
# uiLens always -> ui=true, never -> ui=false, auto -> the task's ui flag; then append the
# route's custom `lenses` (never "ui") to $lenses; custom prompt definitions come from
# `bb orchestrate lenses --json` (filtered to the selected custom names below).
# Routed review/verify/acceptance stages bound to roles with instructions: append those
# instructions to prompts.reviewCorrectness/reviewStandards/reviewUi, prompts.reviewVerify
# and prompts.reviewAcceptance (the runner-owned digest path already does this).
customLenses=$(bb orchestrate lenses --json 2>/dev/null | jq --argjson lenses "$lenses" '[.[] | select(.name as $n | $lenses | index($n))]' 2>/dev/null || echo '[]')
dod="$(bb orchestrate dod)"
pf=$(mktemp); bb orchestrate prompts --json > "$pf" 2>/dev/null || echo '{}' > "$pf"
args=$(mktemp)
jq -n --rawfile task "$taskf" --slurpfile criteria "$critf" --argjson ui "$ui" --slurpfile interface "$ifacef" --argjson lenses "$lenses" --argjson customLenses "$customLenses" --arg definitionOfDone "$dod" --slurpfile prompts "$pf" \
  '{task:$task, criteria:$criteria[0], ui:$ui, interface: $interface[0], lenses:$lenses, customLenses:$customLenses, definitionOfDone:$definitionOfDone, prompts:$prompts[0]}' > "$args"
bb workflows run --script "$(cat "$src")" --args "$(cat "$args")" --json

End your turn after starting the review workflow; BB wakes you with {lenses, findings, unverified, acceptance, definitionOfDone, allMet}. The review runs fresh correctness, coding-standards, UI (when ui=true) and any route-selected custom lenses (with `args.customLenses` prompt definitions), refutes all findings of a lens in one batched verifier, checks all criteria in one batched acceptance agent, and checks the shared Definition of Done; allMet is true only when findings are empty, every criterion is met and the shared Definition of Done is met. At most 2 full review rounds; after a localized fix, re-run only the affected lens(es) plus acceptance by setting lenses to that subset (e.g. ["ui"] after a UI-only fix), never all lenses by habit. A third full round is allowed only to confirm a blocking verified finding from round 2 after its localized fix — name it before starting. Report: what changed, the commands you ran with their observed output, rendered evidence for UI tasks, the final review result. If a literal selection above is rejected as unavailable in this environment, say so instead of substituting another model. With a runner evidence digest (the normal Run handoff), command-backed criteria are proven by runner exit codes and hashes; acceptance judges only judged criteria and the subjective Definition of Done from the digest and never reruns commands. Without a digest (manual fallback), the legacy full mode checks every criterion. The server caps review rounds at 2 (plus one confirmation round only for blocking findings) and escalation/reset follows the configured reasoning policy.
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

Use when preflight (or the human) chose **lite**: bounded, reversible work in one module, no hard trigger, no new interface direction. It replaces steps 2–6 with one workflow agent, deterministic lint, at most one question round and one worker.

1. Resolve the stage tuples (step 1). Run `references/lite-plan-workflow.js` at the **`plan` stage tuple**:

```sh
f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty')"
[ -n "$f" ] && SKILL_DIR="$(dirname "$f")" || { echo "orchestrate plugin skill not found (is the Orchestrate plugin installed?)" >&2; exit 1; }
src=$(mktemp)
sed -e "s|__PROVIDER__|$PLAN_P|" -e "s|__MODEL__|$PLAN_M|" -e "s|__REASONING__|$PLAN_R|" -e "s|__SKILL_DIR__|$SKILL_DIR|g" \
  "$SKILL_DIR/references/lite-plan-workflow.js" > "$src"
bb workflows validate --script "$(cat "$src")"
req=$(mktemp); cat > "$req" <<'REQ'
<the user's request, verbatim>
REQ
ansf=$(mktemp); echo '[]' > "$ansf"
challenge="<empty, or the challenge this single re-plan must resolve>"
dod="$(bb orchestrate dod)"
pf=$(mktemp); bb orchestrate prompts --json > "$pf" 2>/dev/null || echo '{}' > "$pf"
args=$(mktemp); jq -n --rawfile request "$req" --slurpfile answers "$ansf" --arg challenge "$challenge" --arg definitionOfDone "$dod" --slurpfile prompts "$pf" \
  '{request:$request, answers:$answers[0], challenge:$challenge, definitionOfDone:$definitionOfDone, prompts:$prompts[0]}' > "$args"
bb workflows run --script "$(cat "$src")" --args "$(cat "$args")" --json
```

BB wakes you with `{scope, questions[], assumptions[], criteria[], tasks[], requiresInterfaceDecision, existingPattern, interfaceReason, risks[], scopeChallenge}`.

- `scopeChallenge` non-empty: put it to the human once; if still unresolved, report blocked.
- `requiresInterfaceDecision` true: lite is the wrong topology — run the full lane from step 2 with this output as context (never invent an interface direction here).
- Write the plan packet to `$BB_THREAD_STORAGE/orchestrate-plan.json` (keys `request, scope, questions, assumptions, criteria, interface:null, risks, tasks, answers, existingPattern, definitionOfDone`; omit `planVersion` because the server assigns it on submit and returns `run.planVersion`), and run `plan-lint.sh` on it (resolve `SKILL_DIR` in the same shell as in “Skill files”, then `bash "$SKILL_DIR/references/plan-lint.sh" "$packet"`). Fix and re-lint before continuing.
- If `questions` is non-empty, ask the one batched question round (same rules as step 4, including the first-reaction rule is not needed — no interface direction); fold answers, and if they change scope/tasks/criteria re-run lite-plan-workflow **once** with `answers` and a `challenge` naming the change, rewrite the packet and re-lint. At most one re-plan; then proceed or report blocked. Otherwise no human round is needed when the user already authorized execution: record the assumptions in the final report.
- No interface comparison, no LLM plan review: the deterministic lint is the gate. Record `plan-review: deterministic-lint-only`.
- If a thread-origin Run exists, submit this lite plan through `orchestrate_run_plan` (step 6b: include `planGeneration`, `lane`, tasks, criteria with `command` where deterministic, protectedPaths, interface:null, assumptions, risks, answers, notes, verifyDone) and stop — the runner owns the single worker, verified commands, board sync and final checks. Make sure the lite task count stays ≤2 and auto only when every criterion has a `command`.
- Manual fallback only (no Run): spawn **one** worker at the `worker` stage for the whole lite scope: write a single brief with all tasks/criteria (same template as step 7; set `ui=true` if any task is `ui`, include `existingPattern` when present), spawn with `orchestrate_spawn({stage:"worker", ...})`, let it implement and run the same review workflow (lightweight by batching and the 2-round cap), then verify and close per step 8.
