# Tech plan — Orchestrate coordination gaps (v1)

Date: 2026-12-29 · Repo: bb-plugin-orchestrate · Baseline: `npm run check` → typecheck OK, **442 tests pass** (2026-12-29)
Product spec: `spec-product_v1.md` (same dir)

## Verified anchors (read before authoring scopes)

| Concern | Where |
|---|---|
| Goal record, single worker slot | `lib/goal.ts:257` (`GoalRecord.currentWorkerThreadId`), `server.ts:4813` ("Goal's single worker slot") |
| Claim + spawn per card | `server.ts:7925` `startGoalCard`, `server.ts:7179` `spawnKanvasCardWorker` (calls `spawnRole` → **new thread per card**) |
| Fresh worker context already default on | `lib/config.ts:292` `freshWorkerContext: true`; used at `server.ts:6648`, `8657` |
| Cross-Goal overlap guard (declared files only, skips cards with none) | `server.ts:7871` `runningCardClaims`, `server.ts:7943` `firstClaimOverlap`; `lib/config.ts` `overlapGuardEnabled: true` |
| Git delivery, disabled when another Goal shares the checkout | `server.ts:7704` `prepareGoalGit`, `server.ts:7660` `settleGoalGitCheckout`, `server.ts:7581` `goalCheckoutKey`, `server.ts:7599` `activeGoalOnCheckout` |
| Coordinator wake queue (coalesce + hourly cap) | `server.ts:17360–17435` `scheduleCoordinatorWakeFlush` / `flushCoordinatorWakes` / `wakeCoordinatorWithBatch`; `lib/config.ts:235` `coordinatorWake*` (`false`, 5 min, 4/h) |
| Watchdog (event-driven only; no timer) | `server.ts:4550–4760` `registerWatch`, `handleSettled`; only timers in the plugin are around `17372`, `17508` |
| Escalation parking | `server.ts:6057` `escalateCard` (`card.status === "blocked"`, `lastError` "Waiting for the coordinator"/human) |
| Config surface + UI | `lib/config.ts:247` `CONFIG_DEFAULTS`, `components/orchestrate-config.tsx` |
| Kanvas board write path | `mutateGoalBoard`, `updateGoalBoard`, `boardTaskObject`; board is mutated under `enqueue` |
| Worktree support in bb SDK (unproven for plugins) | `node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts` — thread fields `environmentIsWorktree`, `environmentWorkspaceDisplayKind`; `bb.sdk.environments.experimental_create`, `experimental_environments` |

## ⚠️ dangers and uncertainties

| Risk | P / I | Avoid | Path | Key question |
|---|---|---|---|---|
| Nudge to a thread that just finished | M / M | sending without re-reading state | scan reads goals under `enqueue`, re-checks `card.status === "running"` and `workerThreadId` match before `sendText` | does bb queue a message to a settled thread without restarting it? |
| Sweep burns quota | M / H | sweep on fixed cadence regardless of board state | only when idle, cap proposals, skip at pending cap, reuse hourly wake cap | is 80/30 min right for this user base? |
| Scan timer drifts after HMR | M / L | new timer per registration | one `setInterval(...).unref()` guarded by a module flag, like `coordinatorWakeTimer` | — |
| `currentWorkerThreadId` is a single field used in ~6 places | H / H | big-bang refactor | slots>1 gated on isolation; keep the field as slot 1 until scope 4 lands | how many call sites after scope 4? (`rg currentWorkerThreadId`) |
| No plugin API for managed worktrees | M / H | assuming SDK exposes creation | spike scope 3 answers first | can a plugin create/link a worktree env for a spawned thread? |
| Two Goals, same checkout, git disabled for one | M / H | silent loss of commit policy | already visible in `git.notes`; surface in the Goal header (scope 1 housekeeping) | is it intended or a gap? |

---

## Scope 1 — `stall-monitor` (feature · executor: worker · low risk)

**Outcome.** A worker card that goes quiet, and a coordinator escalation that nobody answers, produce exactly one bounded nudge per window; nothing else is touched.

**target_files**: `lib/stall.ts` (new, pure), `server.ts`, `lib/config.ts`, `components/orchestrate-config.tsx`, `test/stall.test.mjs` (new), `PLUGIN_OVERVIEW.md`, `README.md`

### Tasks

| # | Task | Components | Risk | Done criterion | Order rationale |
|---|---|---|---|---|---|
| 1.1 | `lib/stall.ts`: `stallDue({now, cards, escalations, nudges, policy}) → StallAction[]` (`nudge-worker`, `park-blocked-worker`, `wake-coordinator`, `none`) | pure logic | LOW | unit tests cover: fresh activity, silence under threshold, nudge once, park after `stallMaxNudges`, paused goal skipped, human escalation skipped, coordinator escalation wakes once per window | P2: pure decision before I/O |
| 1.2 | Config keys `stallScanEnabled=false`, `stallMinutes=20`, `stallMaxNudges=2` in `CONFIG_DEFAULTS` + zod schema + UI toggles | config | LOW | `CONFIG_KEYS` round-trip test, UI renders the three fields | P2: config is the enabler for 1.3 |
| 1.3 | Wire scan in `server.ts`: one unref'd `setInterval` (60 s tick) started with the plugin; each tick collects running cards (last activity = thread `updatedAt`/last message per `handleWorkerThreadActivity`) and parked coordinator escalations, calls `stallDue`, executes actions (`sendText` to worker, `enqueueCoordinatorWake`, block card with board note) | runner wiring | HIGH (4) | disabled → tick no-ops; enabled → one nudge reaches the thread, second window parks the card and writes a Kanvas note; escalation wakes coordinator through the existing queue and respects `coordinatorWakeMaxPerHour` | P3: high-risk wiring after pure logic + config |
| 1.4 | Nudge/escalation state persisted in kv `stall-state:v1` (per card+attempt window, cleared when the card changes status) | state | MEDIUM | restart mid-window does not double-nudge | P1: needs the shape from 1.3 |
| 1.5 | Docs: `PLUGIN_OVERVIEW.md` config table + `README.md` section | docs | LOW | doc mentions the three keys and defaults | P6 |

### Acceptance criteria (observable)
1. With `stallScanEnabled` true and a running card silent past `stallMinutes`, its worker thread receives exactly one nudge message.
2. A second silent window on the same card marks it blocked and appends a Kanvas note naming the silence; the thread is not stopped.
3. A card in a `paused` Goal, a card with activity inside the window, and an escalation parked for the human produce zero actions.
4. An escalation parked for the coordinator wakes the coordinator at most once per window and obeys `coordinatorWakeMaxPerHour`.

### Contract (`scopes/scope-1.json`)
```json
{
  "acceptance_criteria": [
    "A running card silent past stallMinutes gets exactly one nudge on its worker thread",
    "A second silent window parks the card as blocked with a Kanvas note and does not stop the thread",
    "Paused goals, fresh activity and human-parked escalations produce no action",
    "A coordinator escalation wakes the coordinator at most once per window under the hourly wake cap"
  ],
  "verify_commands": ["npm run typecheck", "node --test test/stall.test.mjs", "npm test"],
  "target_files": ["lib/stall.ts", "server.ts", "lib/config.ts", "components/orchestrate-config.tsx"],
  "test_map": {
    "test/stall.test.mjs": ["A running card silent past stallMinutes gets exactly one nudge on its worker thread", "A second silent window parks the card as blocked with a Kanvas note and does not stop the thread", "Paused goals, fresh activity and human-parked escalations produce no action", "A coordinator escalation wakes the coordinator at most once per window under the hourly wake cap"]
  }
}
```

---

## Scope 2 — `idle-sweep` (feature · executor: worker · medium risk on cost)

**Outcome.** An idle board asks the coordinator once, under caps, what is missing; a board with ready work is never swept.

**target_files**: `lib/sweep.ts` (new, pure), `server.ts`, `lib/config.ts`, `components/orchestrate-config.tsx`, `test/sweep.test.mjs` (new), `PLUGIN_OVERVIEW.md`, `README.md`

### Tasks

| # | Task | Components | Risk | Done criterion | Order rationale |
|---|---|---|---|---|---|
| 2.1 | `lib/sweep.ts`: `sweepDue({boardCounts, activeGoalCount, pendingProposals, lastSweep, policy}, now) → {due, reason}` | pure logic | LOW | tests: ready>0 → not due; active goal → not due; pending at cap → not due; interval 80 min after a sweep that proposed, 30 min after one that proposed nothing; disabled → never | P2: pure policy first |
| 2.2 | Config `idleSweepEnabled=false`, `idleSweepEveryMinutes=80`, `idleSweepIdleMinutes=30`, `idleSweepMaxProposals=5` + UI | config | LOW | schema round-trip; UI shows them only when enabled | P2 |
| 2.3 | Prompt: `renderSweepPrompt(counts, caps)` — asks for evidence-backed proposals only, at most `maxProposals`, no code edits; routed through `wakeCoordinatorWithBatch` as a `kind: "sweep"` batch so coalescing and `coordinatorWakeMaxPerHour` apply | coordinator | MEDIUM (3) | coordinator receives a sweep prompt distinguishable from a digest wake; kill switch `coordinatorWakeEnabled=false` silences it too | P3 |
| 2.4 | Wire `sweepDue` into the existing wake tick (`scheduleCoordinatorWakeFlush`) using a new state kv `sweep-state:v1`; record proposals added per sweep from the coordinator's proposal count delta | runner wiring | MEDIUM (3) | unit test with injected clock proves: one sweep only when idle, none when a card is ready, cap respected | P1 |
| 2.5 | Docs | docs | LOW | keys documented | P6 |

### Acceptance criteria
1. With `idleSweepEnabled` and a board with zero `todo`/`doing` cards and no active Goal, the coordinator receives one sweep request no sooner than the configured interval and no more than the proposal cap.
2. A board with at least one ready (`todo`) card receives no sweep.
3. While pending proposals are at `idleSweepMaxProposals`, no sweep fires.
4. With `coordinatorWakeEnabled` false, no sweep fires regardless of `idleSweepEnabled`.

### Contract (`scopes/scope-2.json`)
```json
{
  "acceptance_criteria": [
    "An idle board produces at most one coordinator sweep per configured interval and never above the proposal cap",
    "A board with any ready card never triggers a sweep",
    "At the pending-proposal cap no sweep fires",
    "With coordinator wakes disabled no sweep fires"
  ],
  "verify_commands": ["npm run typecheck", "node --test test/sweep.test.mjs", "npm test"],
  "target_files": ["lib/sweep.ts", "server.ts", "lib/config.ts", "components/orchestrate-config.tsx"],
  "test_map": {
    "test/sweep.test.mjs": ["An idle board produces at most one coordinator sweep per configured interval and never above the proposal cap", "A board with any ready card never triggers a sweep", "At the pending-proposal cap no sweep fires", "With coordinator wakes disabled no sweep fires"]
  }
}
```

---

## Scope 3 — `goal-isolation-spike` (spike · executor: scout · ≤3 iterations)

**Question.** Can a plugin put a Goal's worker threads in a bb-managed git worktree so the Goal has its own checkout (branch, commits, files) instead of sharing the board checkout?

**Deliverable**: `docs/spikes/goal-isolation.md` answering:
1. Which SDK call creates a worktree-backed environment for a plugin-spawned thread (`bb.sdk.environments.experimental_create`? a thread spawn option? `experimental_environments`?) — with exact signature + a runnable snippet or the API gap.
2. Can a Goal's `location` be pointed at that worktree (all `runHostCommand(boardLocationOfGoal(goal))` and `spawnRole(location)` call sites)?
3. How does the Goal end: branch stays for human review, worktree removed or left (and who removes it)?
4. Cost: warm worktree reuse (`worktree` skill / warm pool) vs cold.

**Verify**: the doc names real symbols found in `bb-plugin-sdk.d.ts` and a minimal proof (a test or throwaway script under `test/` if the API exists). No production code changed in this scope.

**Exit**: yes → scope 4 (feature, `goal-worktree`); no → record gap, stop the isolation line, keep shared checkout.

---

## Scope 4 — `parallel-slots` (feature · depends on scope 3 = yes · high risk)

**Outcome.** A Goal with `goalWorkerSlots` 2–3 keeps that many cards running at once on disjoint declared files inside its own checkout; the next ready card starts as soon as a slot frees.

**target_files**: `server.ts`, `lib/goal.ts`, `lib/config.ts`, `components/orchestrate-config.tsx`, `test/goal-slots.test.mjs` (new), `test/goal.test.mjs`, `PLUGIN_OVERVIEW.md`

### Tasks

| # | Task | Components | Risk | Done criterion | Order rationale |
|---|---|---|---|---|---|
| 4.1 | Replace `currentWorkerThreadId: string \| null` with `workerSlots: Array<{cardKey, threadId} \| null>` in `GoalRecord` + reader shim for stored records (old single field → slot 0) | data model | HIGH (5) | `goal.test.mjs` still passes; migration test for a stored record | P3: riskiest invariant first, everything else depends on it |
| 4.2 | Slot-aware kick/dispatch: `kickGoal` starts up to `goalWorkerSlots` ready cards, skipping a card whose declared files overlap any running card or other Goal in the same checkout (`firstClaimOverlap` unchanged) | runner | HIGH (5) | test: slots=2 starts 2 disjoint cards; overlapping card waits; slot free → next card starts without human action | P3 |
| 4.3 | Slot-aware settle, review reopen, blocking, stop/kill, overview rows (`lib/run-surface.ts`) | runner/UI | HIGH (4) | blocking one card leaves the other running; stopping the Goal stops all slot threads | P1 |
| 4.4 | Config `goalWorkerSlots=1` (1–3) + refusal when `goalWorkerSlots>1` and isolation is not active | config | MEDIUM | creating/starting a Goal with slots>1 without isolation errors with a clear message | P2 |
| 4.5 | Docs + flow settings caption | docs | LOW | README explains the 1–3 range and isolation prerequisite | P6 |
| 4.6 | Regression suite + `npm run check` | test | MEDIUM | all existing 442 tests pass; new slot tests pass | P6 |

### Acceptance criteria
1. `goalWorkerSlots=1` reproduces today's behaviour exactly (existing suite green, one card at a time).
2. With isolation active and slots=2, two cards with disjoint declared files run concurrently and a third starts when one settles.
3. A card whose declared files overlap a running card of the same checkout stays pending until the overlap clears.
4. Stopping a Goal terminates every slot thread and marks each running card accordingly.
5. Slots>1 without active isolation is refused before any thread spawns.

### Contract (`scopes/scope-4.json`)
```json
{
  "acceptance_criteria": [
    "slots=1 preserves current single-slot behaviour with the existing suite green",
    "slots=2 runs two disjoint-file cards concurrently and starts the next when a slot frees",
    "A card overlapping a running card's declared files stays pending until the overlap clears",
    "Stopping a Goal terminates all slot threads and updates their cards",
    "slots>1 without active checkout isolation is refused before spawning"
  ],
  "verify_commands": ["npm run typecheck", "node --test test/goal-slots.test.mjs test/goal.test.mjs", "npm test"],
  "target_files": ["server.ts", "lib/goal.ts", "lib/config.ts", "components/orchestrate-config.tsx", "lib/run-surface.ts"],
  "test_map": {
    "test/goal-slots.test.mjs": ["slots=1 preserves current single-slot behaviour with the existing suite green", "slots=2 runs two disjoint-file cards concurrently and starts the next when a slot frees", "A card overlapping a running card's declared files stays pending until the overlap clears", "Stopping a Goal terminates all slot threads and updates their cards", "slots>1 without active checkout isolation is refused before spawning"]
  }
}
```

---

## Scope 5 — `post-land-recheck-spike` (spike · executor: scout · ≤2 iterations)

**Question.** When a Goal's branch lands on the base branch (human merge or `git push pr`), does anything verify the base afterwards? Playbook evidence: a clean-looking rebase dropped an import and broke production for 58 min while lint + unit tests passed.

**Deliverable**: `docs/spikes/post-land-recheck.md`:
1. Where a Goal's work can change the base tree (commit per card on the Goal branch, push/pr, `settleGoalGitCheckout` back to base) and whether any check runs on base afterwards.
2. Whether the failure mode is reachable here at all (no rebase in a single-worktree checkout; concurrent Goals disabled git).
3. Decision: build (hook a `finalCheck` on base after `pr` push/merge webhook) or drop, with the measurement that justifies it.

**Verify**: doc cites `server.ts` symbols and one recorded observation (or "not reachable" argument). No production code.

---

## Sequencing

1. **scope-1 stall-monitor** — no dependencies, smallest, addresses the costliest measured failure (103 min).
2. **scope-2 idle-sweep** — builds on the wake queue; independent of scope 1, can run in parallel after scope 1 lands (both touch `lib/config.ts`/`server.ts`; avoid concurrent edits).
3. **scope-3 goal-isolation-spike** — gates 4.
4. **scope-4 parallel-slots** — only if scope 3 says yes.
5. **scope-5 post-land-recheck-spike** — anytime, no dependency.

**Rollout**: every feature ships opt-in (default off) and documented; no migration beyond the `GoalRecord` reader shim in 4.1.

## Closed without a scope

- **Retire worker after N cards.** `spawnKanvasCardWorker` → `spawnRole` yields a fresh thread per card, and `freshWorkerContext` defaults to `true`. The swarm's 28-compaction drift is already prevented; add a regression test asserting one new thread per card only if scope 4 touches spawning.
- **Self-claim by workers.** Assignment here is deterministic runner code (`startGoalCard`), not an LLM coordinator, so the playbook's "coordinator went quiet" failure does not apply. What it bought (parallel throughput) is scope 4, still runner-driven.
- **Swarm shared message board / `@verifier` worker / model switching / Lean spec check.** Duplicates Kanvas, review lenses + acceptance evidence, and Task Routes; no evidence they beat what exists.
