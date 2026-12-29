import test from "node:test";
import assert from "node:assert/strict";
import {
  IDLE_SWEEP_KIND,
  idleSweepDue,
  normalizeIdleSweepState,
  renderIdleSweepRequest,
  sweepBudgetExhausted,
  sweepEntryFor,
} from "../lib/sweep.ts";
import { renderCoordinatorWakePrompt } from "../lib/coordination.ts";
import { addProposal } from "../lib/coordinator.ts";

const MIN = 60_000;
const policy = { enabled: true, everyMinutes: 80, idleMinutes: 30, maxProposals: 5 };

function project(overrides = {}) {
  return { projectId: "p1", idle: true, pendingProposals: 0, lastProposalAt: 0, ...overrides };
}

test("disabled policy never sweeps", () => {
  assert.deepEqual(idleSweepDue({ now: 10 * MIN, policy: { ...policy, enabled: false }, state: {}, projects: [project()] }).due, []);
});

test("a board that is not idle, or has the proposal cap pending, never sweeps", () => {
  const due = idleSweepDue({
    now: 10 * MIN,
    policy,
    state: {},
    projects: [
      project({ projectId: "busy", idle: false }),
      project({ projectId: "capped", pendingProposals: 5 }),
    ],
  });
  assert.deepEqual(due.due, []);
});

test("first sweep is due immediately; the next waits on the cooldown that matches the last outcome", () => {
  const first = idleSweepDue({ now: 0, policy, state: {}, projects: [project()] });
  assert.deepEqual(first.due, ["p1"]);

  const state = { p1: { lastAt: 0, delivered: true } };
  // Empty sweep (no proposal since lastAt): cooldown is idleMinutes (30).
  const emptyEarly = idleSweepDue({ now: 29 * MIN, policy, state, projects: [project({ lastProposalAt: 0 })] });
  assert.deepEqual(emptyEarly.due, []);
  const emptyDue = idleSweepDue({ now: 30 * MIN, policy, state, projects: [project({ lastProposalAt: 0 })] });
  assert.deepEqual(emptyDue.due, ["p1"]);

  // Productive sweep (a proposal was created after lastAt): cooldown is everyMinutes (80).
  const busyEarly = idleSweepDue({ now: 79 * MIN, policy, state, projects: [project({ lastProposalAt: 1 })] });
  assert.deepEqual(busyEarly.due, []);
  const busyDue = idleSweepDue({ now: 80 * MIN, policy, state, projects: [project({ lastProposalAt: 1 })] });
  assert.deepEqual(busyDue.due, ["p1"]);
});

test("the sweep request states the cap and forbids doing the work", () => {
  const text = renderIdleSweepRequest(4);
  assert.match(text, /at most 4/);
  assert.match(text, /Do not edit files or start work/);
});

test("a wake batch with an idle-sweep event renders it as a board sweep, not a card event", () => {
  const prompt = renderCoordinatorWakePrompt({
    projectId: "p1",
    events: [
      {
        projectId: "p1",
        goalId: "",
        goalLabel: "board",
        cardId: "",
        cardKey: "",
        cardTitle: "Idle board",
        kind: IDLE_SWEEP_KIND,
        text: renderIdleSweepRequest(5),
        at: 1,
      },
    ],
  });
  assert.match(prompt, /- \[idle-sweep\] p1: Board is idle/);
  assert.match(prompt, /For an idle-sweep event/);
  assert.match(prompt, /do not edit files or start work/);
});

test("normalizeIdleSweepState keeps valid entries and drops malformed ones", () => {
  const state = normalizeIdleSweepState({
    p1: { lastAt: 7, budgetMax: 5, lastAdded: 2, delivered: true },
    p2: { lastAt: "x" },
    p3: null,
  });
  assert.deepEqual(state, { p1: { lastAt: 7, budgetMax: 5, lastAdded: 2, delivered: true } });
  assert.deepEqual(normalizeIdleSweepState([]), {});
});

test("a sweep records its own budget and how many proposals arrived since the previous sweep", () => {
  const first = sweepEntryFor({ now: 1_000, previous: undefined, proposalCreatedAt: [], maxProposals: 5 });
  assert.deepEqual(first, { lastAt: 1_000, budgetMax: 5, lastAdded: 0, delivered: false });

  const second = sweepEntryFor({
    now: 9_000,
    previous: first,
    proposalCreatedAt: [500, 2_000, 3_000, 4_000, 5_000],
    maxProposals: 3,
  });
  assert.deepEqual(second, { lastAt: 9_000, budgetMax: 3, lastAdded: 4, delivered: false });
});

test("an in-flight sweep is not re-dispatched while coalescing and its budget applies once delivered", () => {
  const dispatched = sweepEntryFor({ now: 1_000, previous: undefined, proposalCreatedAt: [], maxProposals: 2 });
  assert.equal(dispatched.delivered, false);
  // coalesce 60 min > idle cooldown 30 min: the tick at +40 min must not re-dispatch the pending sweep.
  const pending = { p1: dispatched };
  assert.deepEqual(
    idleSweepDue({ now: 1_000 + 40 * MIN, policy, state: pending, projects: [project({ lastProposalAt: 0 })] }).due,
    [],
  );
  assert.deepEqual(
    idleSweepDue({ now: 1_000 + 200 * MIN, policy, state: pending, projects: [project({ lastProposalAt: 0 })] }).due,
    [],
    "still in flight until confirmed or rolled back",
  );

  // Confirmed delivery: the sweep's own budget blocks past maxProposals inside the window.
  const delivered = { p1: { ...dispatched, delivered: true } };
  assert.equal(
    sweepBudgetExhausted({ state: delivered, projectId: "p1", now: 1_000 + 60 * MIN, enabled: true, everyMinutes: 80, createdSinceSweep: 2 }),
    true,
  );
  // Cooldown now runs from the delivered sweep, and a later sweep is due again.
  assert.deepEqual(
    idleSweepDue({ now: 1_000 + 40 * MIN, policy, state: delivered, projects: [project({ lastProposalAt: 1_500 })] }).due,
    [],
  );
  assert.deepEqual(
    idleSweepDue({ now: 1_000 + 80 * MIN, policy, state: delivered, projects: [project({ lastProposalAt: 1_500 })] }).due,
    ["p1"],
  );
});

test("the sweep budget is window-scoped: only delivered, inside the cooldown, and never when disabled", () => {
  const state = { p1: { lastAt: 0, budgetMax: 2, lastAdded: 0, delivered: true } };
  const base = { state, projectId: "p1", now: 10 * MIN, enabled: true, everyMinutes: 80, createdSinceSweep: 1 };
  assert.equal(sweepBudgetExhausted(base), false, "still under budget");
  assert.equal(sweepBudgetExhausted({ ...base, createdSinceSweep: 2 }), true, "budget spent inside the window");
  assert.equal(sweepBudgetExhausted({ ...base, createdSinceSweep: 2, enabled: false }), false, "feature off never blocks");
  assert.equal(sweepBudgetExhausted({ ...base, createdSinceSweep: 2, now: 80 * MIN }), false, "window expired");
  assert.equal(
    sweepBudgetExhausted({ ...base, createdSinceSweep: 2, state: { p1: { lastAt: 0, budgetMax: 2, delivered: false } } }),
    false,
    "an undelivered dispatch holds no budget",
  );
  assert.equal(sweepBudgetExhausted({ ...base, createdSinceSweep: 2, state: {} }), false, "no sweep entry");
});

test("addProposal enforces an explicit pending ceiling but stays idempotent and keeps the global cap", () => {
  const input = (text, now) => ({ projectId: "p1", threadId: "th_1", kind: "card", title: text, text, now });
  let store = addProposal({}, input("one", 1_001), { pendingCeiling: 2 }).store;
  store = addProposal(store, input("two", 1_002), { pendingCeiling: 2 }).store;
  assert.throws(() => addProposal(store, input("three", 1_003), { pendingCeiling: 2 }), /Idle sweep proposed-card budget/);

  // Duplicates stay idempotent and do not spend budget.
  assert.equal(addProposal(store, input("one", 1_004), { pendingCeiling: 2 }).created, false);

  // Once a pending proposal is decided, the ceiling no longer blocks.
  const decided = { p1: store.p1.map((item, index) => (index === 0 ? { ...item, status: "dismissed" } : item)) };
  assert.equal(addProposal(decided, input("three", 1_005), { pendingCeiling: 2 }).created, true);

  // No ceiling passed: the global pending cap message is unchanged.
  let full = {};
  for (let index = 0; index < 20; index += 1) full = addProposal(full, input(`card-${index}`, 2_000 + index)).store;
  assert.throws(() => addProposal(full, input("overflow", 9_999)), /Too many pending coordinator proposals/);
});
