import test from "node:test";
import assert from "node:assert/strict";
import {
  COORDINATOR_WAKE_MAX_PENDING,
  bumpCoordinationMetric,
  emptyCoordinationMetrics,
  emptyCoordinatorWakeQueue,
  enqueueCoordinatorWake,
  escalationAnswerFromNotes,
  escalationLastError,
  escalationNoteText,
  firstClaimOverlap,
  isEscalationWait,
  nextCoordinatorWakeAt,
  normalizeCoordinationMetrics,
  normalizeCoordinatorWakeQueue,
  normalizeEscalation,
  renderCoordinatorWakePrompt,
  takeDueCoordinatorWakes,
} from "../lib/coordination.ts";
import { declaredFilesForTask } from "../lib/run.ts";

const event = (overrides = {}) => ({
  at: 1_000,
  projectId: "proj",
  goalId: "g1",
  goalLabel: "Goal",
  cardId: "OTR-01",
  cardKey: "T1",
  cardTitle: "Do the thing",
  kind: "scope-decision",
  text: "Which file should own this?",
  ...overrides,
});

test("normalizeEscalation accepts known kind/target and trims the text", () => {
  const escalation = normalizeEscalation({
    kind: "question",
    target: "human",
    text: "  Which module owns the gate?\r\n  ",
  });
  assert.deepEqual(escalation, {
    kind: "question",
    target: "human",
    text: "Which module owns the gate?",
  });
});

test("normalizeEscalation rejects unknown kind, unknown target, empty and overlong text", () => {
  assert.throws(() => normalizeEscalation({ kind: "chat", target: "human", text: "x" }), /kind must be one of/);
  assert.throws(() => normalizeEscalation({ kind: "question", target: "agent", text: "x" }), /target must be one of/);
  assert.throws(() => normalizeEscalation({ kind: "question", target: "human", text: "   " }), /must not be empty/);
  assert.throws(
    () => normalizeEscalation({ kind: "question", target: "human", text: "x".repeat(2001) }),
    /too long/,
  );
});

test("escalationNoteText keeps the Kanvas Question prefix only for the human target", () => {
  const human = normalizeEscalation({ kind: "conflict", target: "human", text: "Card T2 edits the same file." });
  assert.equal(escalationNoteText(human), "Question: conflict: Card T2 edits the same file.");
  assert.equal(escalationLastError(human), "Waiting for a human answer (conflict): Card T2 edits the same file.");

  const coordinator = normalizeEscalation({
    kind: "scope-decision",
    target: "coordinator",
    text: "Split this card?",
  });
  assert.equal(
    escalationNoteText(coordinator),
    "Escalation to coordinator (scope-decision): Split this card?",
  );
  assert.equal(
    escalationLastError(coordinator),
    "Waiting for the coordinator (scope-decision): Split this card?",
  );
});

test("declaredFilesForTask returns the normalized files of one card only", () => {
  const plan = {
    tasks: [
      { id: "T1", files: ["./src/a.ts", "src/b.ts", "src/a.ts"] },
      { id: "T2", files: ["src/c.ts"] },
    ],
  };
  assert.deepEqual(declaredFilesForTask(plan, "T1"), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(declaredFilesForTask(plan, "T2"), ["src/c.ts"]);
  assert.deepEqual(declaredFilesForTask(plan, "T3"), []);
  assert.deepEqual(declaredFilesForTask(null, "T1"), []);
});

test("firstClaimOverlap reports the first running claim sharing a declared file", () => {
  const claims = [
    { goalId: "g2", label: "Goal", cardKey: "T1", cardId: "UPR-02", files: ["src/x.ts"] },
    { goalId: "g3", label: "Run", cardKey: "T2", cardId: "UPR-03", files: ["src/shared.ts", "src/other.ts"] },
  ];
  const overlap = firstClaimOverlap(["./src/shared.ts"], claims);
  assert.equal(overlap?.claim.goalId, "g3");
  assert.deepEqual(overlap?.files, ["src/shared.ts"]);
  assert.equal(firstClaimOverlap(["src/unrelated.ts"], claims), null);
  assert.equal(firstClaimOverlap([], claims), null);
});

test("coordinator wake queue coalesces one batch per project window and dedupes events", () => {
  let queue = emptyCoordinatorWakeQueue();
  queue = enqueueCoordinatorWake(queue, event({ at: 1_000 }));
  queue = enqueueCoordinatorWake(queue, event({ at: 1_500, cardId: "OTR-02", cardKey: "T2", text: "Second?" }));
  queue = enqueueCoordinatorWake(queue, event({ at: 1_500 }));
  assert.equal(queue.pending.proj.events.length, 2);
  assert.equal(queue.pending.proj.firstAt, 1_000);
  assert.equal(nextCoordinatorWakeAt(queue, 60_000), 61_000);

  const early = takeDueCoordinatorWakes(queue, 60_999, { coalesceMs: 60_000, maxPerHour: 4 });
  assert.equal(early.due.length, 0);
  assert.equal(early.queue.pending.proj.events.length, 2);

  const taken = takeDueCoordinatorWakes(queue, 61_000, { coalesceMs: 60_000, maxPerHour: 4 });
  assert.equal(taken.due.length, 1);
  assert.equal(taken.due[0].events.length, 2);
  assert.equal(taken.queue.pending.proj, undefined);
  assert.deepEqual(taken.queue.sends.proj, [61_000]);
});

test("coordinator wake queue caps pending events and drops batches over the hourly cap", () => {
  let queue = emptyCoordinatorWakeQueue();
  for (let index = 0; index < COORDINATOR_WAKE_MAX_PENDING + 3; index += 1) {
    queue = enqueueCoordinatorWake(queue, event({ at: 1_000, text: `event ${index}` }));
  }
  assert.equal(queue.pending.proj.events.length, COORDINATOR_WAKE_MAX_PENDING);
  assert.equal(queue.pending.proj.events[0].text, "event 3");

  let capped = emptyCoordinatorWakeQueue();
  capped = enqueueCoordinatorWake(capped, event({ at: 1_000 }));
  const first = takeDueCoordinatorWakes(capped, 61_000, { coalesceMs: 60_000, maxPerHour: 1 });
  assert.equal(first.due.length, 1);

  capped = enqueueCoordinatorWake(first.queue, event({ at: 70_000, text: "second batch" }));
  const second = takeDueCoordinatorWakes(capped, 131_000, { coalesceMs: 60_000, maxPerHour: 1 });
  assert.equal(second.due.length, 0);
  assert.equal(second.dropped.length, 1);
  assert.equal(second.dropped[0].events[0].text, "second batch");

  // After an hour the cap frees up again.
  capped = enqueueCoordinatorWake(second.queue, event({ at: 4_000_000, text: "next hour" }));
  const third = takeDueCoordinatorWakes(capped, 4_100_000, { coalesceMs: 60_000, maxPerHour: 1 });
  assert.equal(third.due.length, 1);
});

test("escalation answers are read from the board notes written after the escalation note", () => {
  assert.equal(isEscalationWait("Waiting for a human answer (question): Which gate?"), true);
  assert.equal(isEscalationWait("Waiting for the coordinator (conflict): Split?"), true);
  assert.equal(isEscalationWait("Card OTR-01 failed verification"), false);
  assert.equal(isEscalationWait(null), false);

  const notes = [
    { by: "agent", text: "Goal blocked before spawn: something" },
    { by: "agent", text: "Question: question: Which module owns the gate?" },
    { by: "human", text: "Use lib/gates.ts." },
    { by: "human", text: "And keep the old reader." },
  ];
  assert.deepEqual(escalationAnswerFromNotes(notes), {
    question: "Question: question: Which module owns the gate?",
    answer: "And keep the old reader.",
  });
  assert.deepEqual(escalationAnswerFromNotes([{ text: "Question: question: Anything?" }]), {
    question: "Question: question: Anything?",
    answer: "",
  });
  assert.deepEqual(
    escalationAnswerFromNotes([
      { text: "Escalation to coordinator (scope-decision): Split?" },
      { text: "Keep one card for now." },
    ]),
    { question: "Escalation to coordinator (scope-decision): Split?", answer: "Keep one card for now." },
  );
  assert.equal(escalationAnswerFromNotes([{ text: "no escalation here" }]), null);
  assert.equal(escalationAnswerFromNotes(undefined), null);
});

test("coordinator wake batches are independent per project", () => {
  let queue = emptyCoordinatorWakeQueue();
  queue = enqueueCoordinatorWake(queue, event({ at: 1_000, projectId: "a" }));
  queue = enqueueCoordinatorWake(queue, event({ at: 50_000, projectId: "b" }));
  const taken = takeDueCoordinatorWakes(queue, 61_000, { coalesceMs: 60_000, maxPerHour: 4 });
  assert.equal(taken.due.length, 1);
  assert.equal(taken.due[0].projectId, "a");
  assert.ok(taken.queue.pending.b !== undefined);
  assert.equal(nextCoordinatorWakeAt(taken.queue, 60_000), 110_000);
});

test("renderCoordinatorWakePrompt lists each event with its card and keeps the approval boundary", () => {
  const prompt = renderCoordinatorWakePrompt({
    projectId: "proj",
    events: [
      event({ kind: "scope-decision", text: "Split this card?" }),
      event({
        cardId: "OTR-03",
        cardKey: "T3",
        cardTitle: "Blocked thing",
        kind: "goal-blocked",
        text: "Card OTR-03 is blocked: tests failed",
      }),
      event({ cardId: "", cardKey: "", cardTitle: "Unreachable goal", kind: "goal-blocked", text: "No runnable card" }),
    ],
  });
  assert.match(prompt, /Events since the last check-in \(3\)/);
  assert.match(prompt, /\[scope-decision\] Goal g1, card OTR-01 \(T1\) "Do the thing": Split this card\?/);
  assert.match(prompt, /\[goal-blocked\] Goal g1, card OTR-03 \(T3\) "Blocked thing": Card OTR-03 is blocked/);
  assert.match(prompt, /\[goal-blocked\] Goal g1, "Unreachable goal": No runnable card/);
  assert.doesNotMatch(prompt, /card  \(/);
  assert.match(prompt, /stay with the human/);
  assert.match(prompt, /kanvas\.py note/);
});

test("normalizeCoordinatorWakeQueue keeps valid persisted events and drops malformed state", () => {
  const queue = normalizeCoordinatorWakeQueue({
    pending: {
      a: { firstAt: 1000, events: [event({ at: 1000 }), { at: "bad" }, null] },
      empty: { firstAt: 1, events: [{ at: 1 }] },
      capped: {
        firstAt: "nope",
        events: Array.from({ length: COORDINATOR_WAKE_MAX_PENDING + 4 }, (_, index) =>
          event({ projectId: "capped", at: 1000 + index }),
        ),
      },
    },
    sends: { a: [100, "x", Infinity, 200], bad: "nope" },
  });
  assert.deepEqual(Object.keys(queue.pending).sort(), ["a", "capped"]);
  assert.equal(queue.pending.a.events.length, 1);
  assert.equal(queue.pending.a.events[0].projectId, "a");
  assert.equal(queue.pending.capped.events.length, COORDINATOR_WAKE_MAX_PENDING);
  assert.equal(queue.pending.capped.firstAt, 1004, "missing firstAt falls back to the first kept event");
  assert.deepEqual(queue.sends.a, [100, 200]);
  assert.equal(queue.sends.bad, undefined);
  assert.deepEqual(normalizeCoordinatorWakeQueue("nope"), emptyCoordinatorWakeQueue());
});

test("coordination metrics counters normalize and bump per project", () => {
  const bumped = bumpCoordinationMetric(bumpCoordinationMetric({}, "p1", "slotBlocked"), "p1", "overlapBlocked");
  assert.equal(bumped.p1.slotBlocked, 1);
  assert.equal(bumped.p1.overlapBlocked, 1);
  assert.equal(bumped.p1.goalCollision, 0);
  assert.equal(emptyCoordinationMetrics().slotBlocked, 0);
  const restored = normalizeCoordinationMetrics({
    p1: { slotBlocked: 2.9, overlapBlocked: -1, goalCollision: "x", planningAutoOneShot: Infinity, planningAutoStructured: 3 },
    bad: null,
  });
  assert.equal(restored.p1.slotBlocked, 2);
  assert.equal(restored.p1.planningAutoStructured, 3);
  assert.equal(restored.p1.overlapBlocked, 0);
  assert.equal(restored.bad, undefined);
});
