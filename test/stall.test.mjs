import test from "node:test";
import assert from "node:assert/strict";
import { normalizeStallState, nudgeStillValid, stallScan, wakeStillValid } from "../lib/stall.ts";

const MIN = 60_000;
const policy = { enabled: true, minutes: 20, maxNudges: 2 };

function obs(overrides = {}) {
  return {
    key: "g1:a",
    goalId: "g1",
    projectId: "p1",
    goalLabel: "Goal",
    cardId: "GK-01",
    cardKey: "a",
    cardTitle: "Card A",
    goalStatus: "running",
    cardStatus: "running",
    lastError: null,
    threadId: "th_a",
    lastActivityAt: 0,
    ...overrides,
  };
}

const ESCALATION = "Waiting for the coordinator (question): which API?";
const blocked = obs({ cardStatus: "blocked", threadId: null, lastError: ESCALATION, lastActivityAt: null });

test("disabled policy returns no actions and drops state", () => {
  const result = stallScan({
    now: 10 * MIN,
    policy: { ...policy, enabled: false },
    observations: [obs({ lastActivityAt: 0 })],
    state: { "g1:a": { since: 0, nudges: 1, threadId: "th_a" } },
  });
  assert.deepEqual(result.actions, []);
  assert.deepEqual(result.state, {});
});

test("a fresh observation starts its window at the last activity and nothing fires inside it", () => {
  const result = stallScan({
    now: 19 * MIN,
    policy,
    observations: [obs({ lastActivityAt: MIN })],
    state: {},
  });
  assert.deepEqual(result.actions, []);
  assert.deepEqual(result.state["g1:a"], { since: MIN, nudges: 0, threadId: "th_a", phase: "running" });
});

test("silence past the window nudges up to the cap, then parks the card", () => {
  const t0 = 1 * MIN;
  const t1 = t0 + 20 * MIN;
  const t2 = t1 + 20 * MIN;
  const t3 = t2 + 20 * MIN;

  const first = stallScan({ now: t1, policy, observations: [obs({ lastActivityAt: t0 })], state: {} });
  assert.equal(first.actions.length, 1);
  assert.equal(first.actions[0].kind, "nudge-worker");
  assert.equal(first.actions[0].threadId, "th_a");
  assert.match(first.actions[0].note, /no worker activity for 20 min/);
  assert.equal(first.state["g1:a"].nudges, 1);

  const early = stallScan({ now: t1 + 19 * MIN, policy, observations: [obs({ lastActivityAt: t0 })], state: first.state });
  assert.deepEqual(early.actions, []);

  const second = stallScan({ now: t2, policy, observations: [obs({ lastActivityAt: t0 })], state: early.state });
  assert.equal(second.actions.length, 1);
  assert.equal(second.actions[0].kind, "nudge-worker");
  assert.equal(second.state["g1:a"].nudges, 2);

  const third = stallScan({ now: t3, policy, observations: [obs({ lastActivityAt: t0 })], state: second.state });
  assert.equal(third.actions.length, 1);
  assert.equal(third.actions[0].kind, "park-worker");
  assert.equal(third.state["g1:a"], undefined);
  assert.match(third.actions[0].note, /Stalled/);
});

test("new activity resets the silence window but keeps the nudge count", () => {
  const t0 = 0;
  const t1 = 20 * MIN;
  const first = stallScan({ now: t1, policy, observations: [obs({ lastActivityAt: t0 })], state: {} });
  assert.equal(first.actions[0].kind, "nudge-worker");

  const active = t1 + 5_000;
  const quietAgain = stallScan({ now: active + 19 * MIN, policy, observations: [obs({ lastActivityAt: active })], state: first.state });
  assert.deepEqual(quietAgain.actions, []);
  assert.equal(quietAgain.state["g1:a"].since, active);
  assert.equal(quietAgain.state["g1:a"].nudges, 1);

  const again = stallScan({ now: active + 20 * MIN, policy, observations: [obs({ lastActivityAt: active })], state: quietAgain.state });
  assert.equal(again.actions[0].kind, "nudge-worker");
  assert.equal(again.state["g1:a"].nudges, 2);
});

test("a new worker thread starts with a fresh nudge count", () => {
  const state = { "g1:a": { since: 0, nudges: 2, threadId: "th_old", phase: "running" } };
  const result = stallScan({
    now: 25 * MIN,
    policy,
    observations: [obs({ threadId: "th_new", lastActivityAt: 0 })],
    state,
  });
  assert.equal(result.actions[0].kind, "nudge-worker");
  assert.equal(result.state["g1:a"].nudges, 1);
  assert.equal(result.state["g1:a"].threadId, "th_new");
});

test("paused goals, human escalations, non-running cards and cards without a thread are ignored and drop state", () => {
  const now = 100 * MIN;
  const cases = [
    obs({ goalStatus: "paused" }),
    obs({ cardStatus: "blocked", lastError: "Waiting for a human answer (question): can I drop the table?" }),
    obs({ cardStatus: "green" }),
    obs({ threadId: null }),
  ];
  for (const observation of cases) {
    const result = stallScan({
      now,
      policy,
      observations: [observation],
      state: { [observation.key]: { since: 0, nudges: 1, threadId: observation.threadId, phase: "running" } },
    });
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.state, {});
  }
});

test("a paused Goal with a parked coordinator escalation never wakes the coordinator", () => {
  const paused = { ...blocked, goalStatus: "paused" };
  const first = stallScan({ now: 0, policy, observations: [paused], state: {} });
  assert.deepEqual(first.actions, []);
  assert.deepEqual(first.state, {});
  const later = stallScan({
    now: 60 * MIN,
    policy,
    observations: [paused],
    state: { "g1:a": { since: 0, nudges: 0, phase: "blocked", escalation: ESCALATION } },
  });
  assert.deepEqual(later.actions, []);
  assert.deepEqual(later.state, {}, "the paused entry is dropped so un-pausing starts a fresh window");
});

test("a parked coordinator escalation wakes the coordinator once after the window", () => {
  const start = stallScan({ now: 0, policy, observations: [blocked], state: {} });
  assert.deepEqual(start.actions, []);
  assert.equal(start.state["g1:a"].since, 0);

  const early = stallScan({ now: 19 * MIN, policy, observations: [blocked], state: start.state });
  assert.deepEqual(early.actions, []);

  const wake = stallScan({ now: 20 * MIN, policy, observations: [blocked], state: early.state });
  assert.equal(wake.actions.length, 1);
  assert.equal(wake.actions[0].kind, "wake-coordinator");
  assert.equal(wake.actions[0].threadId, null);
  assert.equal(wake.actions[0].escalation, ESCALATION);
  assert.equal(wake.state["g1:a"].woke, true);

  const later = stallScan({ now: 90 * MIN, policy, observations: [blocked], state: wake.state });
  assert.deepEqual(later.actions, [], "the same escalation is woken once");

  const answered = stallScan({ now: 91 * MIN, policy, observations: [], state: wake.state });
  assert.deepEqual(answered.state, {}, "resolution clears the entry");
});

test("a fresh escalation after a running card starts its own window instead of inheriting the running clock", () => {
  // The card was silent as a running worker and gets nudged twice, then escalates.
  const t0 = 0;
  const t1 = 20 * MIN;
  const first = stallScan({ now: t1, policy, observations: [obs({ lastActivityAt: t0 })], state: {} });
  const t2 = t1 + 20 * MIN;
  const second = stallScan({ now: t2, policy, observations: [obs({ lastActivityAt: t0 })], state: first.state });
  assert.equal(second.actions[0].kind, "nudge-worker");

  // Right after the worker escalates, the ticket is parked for the coordinator.
  const parked = stallScan({ now: t2 + 1_000, policy, observations: [blocked], state: second.state });
  assert.deepEqual(parked.actions, [], "entering the blocked phase starts a fresh window");
  assert.equal(parked.state["g1:a"].since, t2 + 1_000);
  assert.equal(parked.state["g1:a"].phase, "blocked");
  assert.equal(parked.state["g1:a"].nudges, 0);

  const tooEarly = stallScan({ now: t2 + 19 * MIN, policy, observations: [blocked], state: parked.state });
  assert.deepEqual(tooEarly.actions, []);
  const wake = stallScan({ now: t2 + 21 * MIN, policy, observations: [blocked], state: tooEarly.state });
  assert.equal(wake.actions[0].kind, "wake-coordinator");
});

test("a different escalation text resets the window and the one-wake mark", () => {
  const state = { "g1:a": { since: 0, nudges: 0, woke: true, phase: "blocked", escalation: ESCALATION, threadId: null } };
  const other = obs({
    cardStatus: "blocked",
    threadId: null,
    lastError: "Waiting for the coordinator (blocker): reverting the migration needs approval",
    lastActivityAt: null,
  });
  const start = stallScan({ now: 100 * MIN, policy, observations: [other], state });
  assert.deepEqual(start.actions, [], "new escalation text starts a fresh window");
  assert.equal(start.state["g1:a"].since, 100 * MIN);
  assert.equal(start.state["g1:a"].woke, undefined);
  const wake = stallScan({ now: 121 * MIN, policy, observations: [other], state: start.state });
  assert.equal(wake.actions[0].kind, "wake-coordinator");
});

test("zero nudges parks as soon as the window passes", () => {
  const result = stallScan({
    now: 20 * MIN,
    policy: { ...policy, maxNudges: 0 },
    observations: [obs({ lastActivityAt: 0 })],
    state: {},
  });
  assert.equal(result.actions[0].kind, "park-worker");
});

test("re-check predicates reject an action whose card moved on while scanning", () => {
  const nudge = { kind: "nudge-worker", threadId: "th_a" };
  assert.equal(nudgeStillValid(nudge, { goalStatus: "running", cardStatus: "running", threadId: "th_a" }), true);
  assert.equal(nudgeStillValid(nudge, { goalStatus: "paused", cardStatus: "running", threadId: "th_a" }), false);
  assert.equal(nudgeStillValid(nudge, { goalStatus: "running", cardStatus: "done", threadId: "th_a" }), false);
  assert.equal(nudgeStillValid(nudge, { goalStatus: "running", cardStatus: "running", threadId: "th_other" }), false);

  const wake = { kind: "wake-coordinator", escalation: ESCALATION };
  const parked = { goalStatus: "running", cardStatus: "blocked", lastError: ESCALATION };
  assert.equal(wakeStillValid(wake, parked), true);
  assert.equal(wakeStillValid(wake, { ...parked, goalStatus: "paused" }), false);
  assert.equal(wakeStillValid(wake, { ...parked, cardStatus: "running" }), false);
  assert.equal(wakeStillValid(wake, { ...parked, lastError: "Waiting for a human answer (question): x" }), false);
  assert.equal(wakeStillValid(wake, { ...parked, lastError: "Waiting for the coordinator (blocker): other" }), false);
});

test("normalizeStallState keeps valid entries and drops malformed ones", () => {
  const state = normalizeStallState({
    "g1:a": { since: 5, nudges: 2, threadId: "th_a", phase: "running" },
    "g1:b": { since: 5, nudges: 1, woke: true, phase: "blocked", escalation: ESCALATION, threadId: null },
    "g1:c": { since: 5, nudges: 1, phase: "nonsense" },
    bad: { since: "soon", nudges: 1 },
    alsoBad: null,
  });
  assert.deepEqual(state, {
    "g1:a": { since: 5, nudges: 2, threadId: "th_a", phase: "running" },
    "g1:b": {
      since: 5,
      nudges: 1,
      woke: true,
      phase: "blocked",
      escalation: ESCALATION,
      threadId: null,
    },
    "g1:c": { since: 5, nudges: 1 },
  });
  assert.deepEqual(normalizeStallState("nope"), {});
});
