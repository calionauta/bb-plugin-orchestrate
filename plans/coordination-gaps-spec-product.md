# Shape Up proposal — Orchestrate coordination gaps (v1)

Date: 2026-12-29 · Repo: bb-plugin-orchestrate@0.23.7 · Input: Antigravity `/swarm` research (2026)

Evidence base:
- https://antigravity.google/docs/swarm/ (official docs, preview)
- https://cloud.google.com/blog/topics/developers-practitioners/run-swarm-and-orchestrator-in-antigravity-as-a-team (Dec 2026)
- https://github.com/kazunori279/agy-swarm-playbook — README + `references/principles.md` (12 h / 92-issue benchmark)

## 1. 🤔 unanswered questions and unexplored issues

- **Does the idle sweep have a product owner?** A sweep is a coordinator turn that proposes cards; every proposal still needs human approval. Who bounds the cost when the human does not answer for days (pending proposals pile up)? Proposed answer: sweep is skipped while pending proposals ≥ `idleSweepMaxProposals`; revisit if that is too strict.
- **Stall threshold per task kind.** 20 min is right for implementation cards; a test/verify card that runs a 15-min suite is not stalled. Should the threshold scale with the card's last known step or be a flat config? Proposed: flat config v1, measured before scaling.
- **Silence vs. legitimately long tool call.** The runner cannot see a worker's current tool call, only thread activity. A 25-min build looks identical to a dead agent. Proposed: one nudge only ("status?"), second window marks blocked for human; never auto-kill.
- **Do concurrent Goals actually happen on this server?** If users always run one Goal at a time, isolation (scope 3/4/5) is not worth building. Needs a check of goal records / usage; plan keeps it behind an opt-in.
- **Isolation mechanism is unproven.** bb exposes worktree environment fields and `bb.sdk.environments.experimental_create`, but no documented plugin path to create a managed worktree for a thread. That is why it is a spike, not a feature.

## 2. 🧭 strategic shaping alternatives

| Alt | Shape | Trade-off | Verdict |
|---|---|---|---|
| **A. Port the swarm** (named pool, shared append-only board, monitor, verifier as worker, per-worker worktrees) | Rebuild orchestrate's coordination in the swarm's image | Duplicates what already works better here: Kanvas is durable typed state, review lenses + acceptance with observed evidence already beat a single `@verifier`, and `spawnKanvasCardWorker` already gives every card a fresh context (`freshWorkerContext: true`). Costs an LLM coordinator in the hot path — the exact failure the playbook measured (103 min lost once). | **Rejected** |
| **B. Adopt only the measured failure-mode fixes** into existing code paths (runner, watchdog, coordinator wake queue, Kanvas board) | 4 small scopes, all opt-in config, code (not LLM) decides mechanics | Nothing new to learn; misses the "workers talk to each other" idea, which no evidence shows we need | **Adopted** |
| **C. Do nothing, nudge by hand** | Human notices stalls and empty boards | Playbook shows both failure modes cost hours and are invisible from the board | Rejected |

## 3. 🎯 problem

Barbell users of orchestrate hit three situations the current design does not see:

1. **Silent work.** A card is `doing`; its worker thread has not posted or finished for a long time. The existing watchdog only reacts when a thread *ends a turn with no output* (`handleSettled` path) — it has no notion of "everyone quiet while work remains". The same holds for a parked coordinator escalation nobody answers. Measured analogue: a swarm without a monitor lost **103 minutes** in one run.
2. **Empty board.** Once the ready cards are done, nothing asks what is missing. Auto-follow only reacts to a terminal Run that produced follow-up specs. Measured analogue: swarm-only run fell to 1–1.6 busy workers and filed 3 new issues; with a bounded sweep it filed 37.
3. **Two Goals in one checkout.** Two Goals can run at once in the same checkout: `runningCardClaims` only compares *declared* files (and skips cards with none), and `prepareGoalGit` disables git delivery for the second Goal ("another active Goal owns Git delivery"). Shared-checkout editing is a known way to lose work.

Single-thread, sequential, one-Goal execution is unaffected and must stay the default.

## 4. 💡 solution

**Capability 1 — Stall monitor** (`stallScanEnabled`, off by default)
A periodic scan over active Goals and cards that emits at most one of two actions per silence window:
- a running card whose worker is silent for `stallMinutes` → one nudge on that worker's own thread; after `stallMaxNudges` silent windows → card blocked with a board note naming the silence;
- an escalation parked for the coordinator, unanswered for `stallMinutes` → coordinator woken through the existing coalesced wake queue (hourly cap applies).
Paused Goals, `awaiting_approval`, and escalations parked for the **human** are never touched. The scan never kills a thread.

**Capability 2 — Idle sweep** (`idleSweepEnabled`, off by default)
When a board has no ready card and no active Goal, the coordinator is woken through the same wake queue with a sweep request. Bounded: at most `idleSweepMaxProposals` new proposals per sweep, skipped while pending proposals are at that cap, interval `idleSweepEveryMinutes` between sweeps that proposed something and `idleSweepIdleMinutes` after a sweep that proposed nothing. Proposals keep today's approval flow — the sweep never starts work.

**Capability 3 — Isolated checkout per Goal** (spike → feature, opt-in)
Answer whether a Goal can run in its own bb worktree environment. If yes, a Goal's workers and git delivery run there, so two Goals no longer disable each other's git policy and edits cannot collide outside declared files.

**Capability 4 — Parallel worker slots per Goal** (depends on 3)
`goalWorkerSlots` 1–3 (default 1). The runner starts the next ready card in a free slot as soon as one frees, provided declared files do not overlap any running card of the same checkout. Self-claim stays deterministic runner code, not an LLM coordinator.

**Capability 5 — Post-land re-check** (spike)
Whether a merged base is re-verified after a Goal lands. Measured analogue: a clean-looking rebase broke production for 58 min. We do not rebase in the checkout today, so this is measured before it is built.

**Out of scope:** a shared chat board between workers, `@monitor`/`@verifier` as worker agents, worker-to-worker mentions, model-per-worker switching, Lean spec checks, retiring workers after N cards (already fresh per card via `freshWorkerContext`), and anything that changes the human-approval gate on Kanvas proposals.

## 5. ⚠️ dangers and uncertainties

- **Quota/cost.** Every sweep and nudge spends a coordinator/worker turn. All caps are hard-coded config with conservative defaults; all features default off.
- **Nudge loops.** A genuinely long build could look stalled and get nudged, then blocked. Mitigated by `stallMaxNudges` and by never killing.
- **Race with the worker's own settle.** A nudge sent just as the worker finishes goes to a settled thread (bb queues a message); the scan must re-read state before acting and no-op when the card changed.
- **Worktree path is unknown.** If the spike says no, capabilities 3/4 die and the shared-checkout guard stays as is; capability 5 is measured first.
- **Config surface growth.** 7 new config keys for 2 features; every one needs a UI toggle and docs, or it is dead code.

## 6. 🏁 definition of done (product level)

- With stall scan enabled and a card silent past the window, exactly one nudge reaches its worker thread; a second silent window parks the card as blocked with the reason on the Kanvas card.
- A coordinator escalation left unanswered wakes the coordinator at most once per window and respects the hourly wake cap.
- Paused Goals, human escalations and cards with fresh activity produce zero actions.
- With idle sweep enabled and a board with no ready card, the coordinator receives one sweep request within the configured interval; a board with a ready card receives none; proposals per sweep never exceed the cap.
- With slots at 1 (default), the runner behaves exactly as today: 442 existing tests pass unchanged.

## 7. 🎯 scope fit

| Capability | Shape | Risk | Notes |
|---|---|---|---|
| 1 stall monitor | 🥯 small | low | pure decision function + one interval |
| 2 idle sweep | 🥯 small | medium (cost) | reuses wake queue caps |
| 3 isolation spike | 🥔 spike | high | kills or unblocks 4 |
| 4 parallel slots | 🍰 medium | high | single-slot invariant touched in ~6 places |
| 5 post-land re-check | 🥔 spike | low | measure first |
