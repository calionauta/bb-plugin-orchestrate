# Orchestrate

Turns an outcome into approved Kanvas cards and verified work: roles, stages, plan review, Mermaid, Definition of Done, card-proving runner.

## Planning strategies
Planning strategy (`planningMode`) is orthogonal to lane, policy, autonomy:
- `structured` (default, thread Runs): SQLite stages, gates and receipts; full lane: shape → plan + critic → questions → interface (reuse/pick/challenge/repair) → lint → conditional plan review; lite: lite-plan → questions → lint.
- `one-shot` (default, board Goals): one self-audited planner pass → lint → approval, no gates.

The runner passes a deterministic contract digest of the checkout (`server.ts` + `lib/*.ts`: CLI registrations, HTTP routes and registered tools, CONFIG_DEFAULTS/schema/RPC-contract keys, exported declarations with union types kept whole and prioritized, `path:line`, ~8KB cap with a truncation marker; server.ts is always included) to the plan workflow, and the planner/critic prompts require a `path:line` citation for every existing API, config key, schema field, status value or route the plan names; deterministic lint also flags a `ui=false` task whose files touch UI paths or whose description creates a user-visible text surface, two criteria that name the same quoted test case, and (when the checkout is readable) a listed file that does not exist or a cited `path:line` outside the file. User-visible text surfaces (thread messages, feed entries, CLI/tool output, notifications, status lines) count as interface for the `interface.required` brief.

Both normalize to one linted RunPlan; origin defaults live in Settings and override per Run/Goal; `planningModeAuto` picks one-shot at ≥ `decisionThreshold`. Board-origin sessions pin one project thread (skipping archived/deleted/workflow-agent threads), replace it when missing, retry a transient cancelled start once, and record failures in the Goal feed.

## Delivery and runner
- Thread Runs and board Goals share record, lifecycle and proof model. Board Goals default to `queue` (FIFO) or `--start parallel`; approved ones share one worker slot.
- When `goalWorktreeEnabled` is on (default off), each approved Goal executes in its own managed worktree (board and planning stay in the canonical checkout); a git-ignored canonical `node_modules` is symlinked into the worktree for local tooling, and the runner restores protected files from the workspace baseline, runs `doneWhen`, rechecks green cards, retries once, blocks while others continue, then final checks; auto continues past command-verified cards (plans with judged criteria downgrade to supervised); supervised/judged pauses for Accept/Reject with citations. Clean completion deletes the worktree environment (archiving hidden worker threads first); dirty worktrees are preserved with a warning. Chain adoption runs `todo` cards in order; without `--finalCheck` no shell check runs. Git delivery reuses an existing open PR and skips push/PR when the branch changes already match the origin default branch.
- History archives in SQLite and restores with dependencies; Runs/Goals keep evidence.
- Feed `GET /feed?projectId=<id>`: Goal/Run summaries + individual cards; day-grouped tab with "Since you last looked".

## Planning and board
- Standalone grill-me: `/orchestrate-grill-me` runs only the `AskUserQuestion` interview in the current thread (≤2 rounds, ≤10 real `header/question/options` questions per call, 2–4 options, recommended first marked `(Recommended)`, `Other` free text), returns settled decisions/assumptions/open risks and never edits or starts work. Its next-step gate is also `AskUserQuestion` with Thread Run in this thread `(Recommended)`, Board Goal, Refine / ask more questions (extra frontier questions, revisit a decision, or restart from scratch) and Stop here; only Thread Run/Board Goal creates work with `grillRounds` and `grill: true`, so planning inherits the fixed decisions without re-interviewing.
- Annotated review: Markdown + Mermaid, highlights, comments, Approve / Request changes, 20 annotations; Goal dialog adds Edit inputs.
- Kanvas board: view/create `kanvas.json` in the canonical project checkout, ready cards; board Start adopts a card into a worker thread. Project Overview (All projects or one project): Needs you/Ready/Running/Blocked filters, multi-select batch actions (Approve, Run, Mark done, Pause, Stop, Delete with confirmation; `kanvas_delete_cards` / `kanvas_pause_cards`), chain Goal, archive.
- Cards tie to their worker thread; a new turn reopens and rechecks it. State lines carry progress, one primary action and a menu without selecting first. Run room shows cards, findings, final check, delivery and details in tabs.
- Sidebar badge counts Needs you and shows a pulsing green dot while a Run/Goal, planning workflow or Orchestrate thread is active.

## Goal Sync Guard
- Event-driven drift detection for active Runs/Goals on `thread.idle`, `experimental_thread.settled`, thread failure/archival/deletion and turn-failed events, internal Goal/card transitions and startup reconciliation; checks coalesce per project and defer while the checkout is busy.
- Sweeps run only when scopes are tracked: every 60 seconds with jitter (up to 15 seconds), zero polling when nothing is tracked. Expected changes recorded in the journal and plugin-owned `kanvas.json` are excluded; probe failure or overflow degrades without alert.
- Alerts go to the Goal thread, feed and coordinator event, deduplicated by fingerprint with a 24-hour re-alert cooldown; explicit ack suppresses only the matching fingerprint; orphaned scopes are kept 24 hours from `orphanedAt` before pruning.
- `goalView` and `goal-status --json` expose a compact `sync` summary (state, lastFingerprint, drift with kind/paths/count/summary, latest override, updatedAt). `orchestrate_manual_override({projectId, goalId?, reason, paths?, mode: "ack"|"cancel_goal_and_cards", stop?})` requires a bounded reason and `stop: true` while the Goal is active, then records an audited override, feed entry and coordinator event; `bb orchestrate sync-guard status|override` is the matching CLI with a flat action positional and `--project`, `--goal`, `--reason`, repeatable `--path`, `--mode`, `--stop` and `--json` flags.

## Roles, routing, coordination
- Roles (provider/model/reasoning/instructions) bind shape, plan, interface, plan-review, worker, review, verify, coordinator and custom stages; task-kind routes pick worker stage/lenses and escalate failed verification.
- Follow-ups turn review backlog, blocked cards and errors into a Coordinator proposal for one grouped follow-up Goal by default (no planner before approval unless Auto-follow allows) or proposed cards; effective mode supports per-project overrides. Stale findings are filtered by review file hash. Coordinator proposes Goals/cards from digest and direction, woken by check-ins or coalesced digests.
- Workers escalate with `orchestrate_escalate` (parks the card for human or coordinator); overlap guard blocks colliding declared files in one checkout.
- Stall monitor (opt-in): nudges silent workers, parks after the cap, wakes the coordinator once on unanswered escalation. Idle sweep (opt-in): with nothing ready and no active Goal, one bounded coordinator wake asks for new card proposals. Terminal outcomes also append digest lines; allowlisted projects auto-follow within caps.

## Settings and integrations
- Settings: Definition of Done, prompts, roles, planning defaults, decision model, watchdog, coordination, Git, archive.
- Execution directives: user-authored prompt preludes or env vars per provider, with complement / alternative / always modes (empty on fresh install); env rules can require isolated git worktrees and overlapping env assignments are rejected; CLI args/setup gated until bb launch hooks.
- Optional decision model: composer gates, lane/autonomy inference, Goal fit/plan hints and advisory decision endpoints.
- CLI/tools: `bb orchestrate ...`, `orchestrate_*`; Kanvas, Mermaid, BB Workflows, host routes.
