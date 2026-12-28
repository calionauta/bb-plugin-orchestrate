import test from "node:test";
import assert from "node:assert/strict";
import { needsBadgePresentation } from "../lib/needs-badge-view.ts";
import { planningSessionIsWorking } from "../lib/planning.ts";

const base = {
  count: 0,
  plans: 0,
  working: false,
  first: null,
  projects: [],
};

test("needsBadgePresentation is null when nothing waits and nothing works", () => {
  assert.equal(needsBadgePresentation(base), null);
});

test("needsBadgePresentation shows only the working dot without a count", () => {
  assert.deepEqual(needsBadgePresentation({ ...base, working: true }), {
    tone: "neutral",
    label: "Orchestrate is working",
  });
});

test("needsBadgePresentation keeps count and working independently", () => {
  const countOnly = needsBadgePresentation({ ...base, count: 1 });
  assert.equal(countOnly.count, 1);
  assert.equal(countOnly.tone, "neutral");
  assert.equal(countOnly.label, "1 item awaiting you");

  const both = needsBadgePresentation({
    ...base,
    count: 3,
    plans: 1,
    working: true,
    first: { projectName: "Alpha", label: "Plan awaiting approval", title: "Ship it" },
  });
  assert.equal(both.count, 3);
  assert.equal(both.tone, "neutral");
  assert.match(both.label, /3 items awaiting you · 1 plan to approve/);
  assert.match(both.label, /Alpha: Ship it/);
  assert.match(both.label, /Orchestrate is working/);
});

test("planningSessionIsWorking counts only running sessions, not human waits", () => {
  assert.equal(planningSessionIsWorking({ status: "running" }), true);
  assert.equal(planningSessionIsWorking({ status: "waiting" }), false);
  assert.equal(planningSessionIsWorking({ status: "complete" }), false);
});
