import test from "node:test";
import assert from "node:assert/strict";
import {
  autoFollowDeadlineExceeded,
  autoFollowEnabledFor,
  autoFollowPlanCheck,
  autoFollowPolicySnapshot,
  autoFollowStartDecision,
  effectiveAutoFollowBudget,
  buildAutoFollowLimits,
  buildAutoFollowObjective,
  defaultAutoFollowPolicy,
  effectiveAutoFollowKinds,
  normalizeAutoFollowPolicy,
  normalizeAutoFollowSnapshot,
} from "../lib/autofollow.ts";

test("normalizeAutoFollowPolicy clamps caps/kinds/budgets and fails closed", () => {
  assert.deepEqual(normalizeAutoFollowPolicy(undefined), defaultAutoFollowPolicy());
  assert.deepEqual(normalizeAutoFollowPolicy("nope"), defaultAutoFollowPolicy());
  const policy = normalizeAutoFollowPolicy({
    enabled: true,
    projects: [" p1 ", "p1", "", 7, "p2"],
    kinds: [" bug ", "BUG", "", 7, "docs"],
    maxCards: 99,
    maxPerRun: 0,
    maxAttempts: 9,
    maxMinutes: 99999,
  });
  assert.deepEqual(policy, {
    enabled: true,
    projects: ["p1", "p2"],
    kinds: ["bug", "docs"],
    maxCards: 5,
    maxPerRun: 1,
    maxAttempts: 2,
    maxMinutes: 1440,
  });
  assert.equal(normalizeAutoFollowPolicy({ enabled: true, projects: ["p1"], maxCards: 0 }).maxCards, 1);
  assert.equal(normalizeAutoFollowPolicy({ enabled: true, projects: ["p1"], maxPerRun: 9 }).maxPerRun, 3);
  assert.equal(normalizeAutoFollowPolicy({ enabled: true, projects: ["p1"], maxAttempts: 0 }).maxAttempts, 1);
  assert.equal(normalizeAutoFollowPolicy({ enabled: true, projects: ["p1"], maxMinutes: 0 }).maxMinutes, 0.01);
  assert.equal(autoFollowEnabledFor(defaultAutoFollowPolicy(), "p1"), false);
  assert.equal(autoFollowEnabledFor({ ...defaultAutoFollowPolicy(), enabled: true, projects: ["p1"] }, "p2"), false);
  assert.equal(autoFollowEnabledFor({ ...defaultAutoFollowPolicy(), enabled: true, projects: ["p1"] }, "p1"), true);
});

test("autoFollowStartDecision gates on policy, allowlist, follow-ups, chains, cap and active run", () => {
  const policy = {
    enabled: true,
    projects: ["p1"],
    kinds: [],
    maxCards: 2,
    maxPerRun: 1,
    maxAttempts: 1,
    maxMinutes: 30,
  };
  const base = {
    policy,
    projectId: "p1",
    parent: { id: "g1", isFollowUp: false },
    specs: 1,
    priorCreated: 0,
    hasActiveRun: false,
  };
  assert.deepEqual(autoFollowStartDecision(base), { ok: true });
  assert.equal(autoFollowStartDecision({ ...base, policy: { ...policy, enabled: false } }).reason, "policy-disabled");
  assert.equal(autoFollowStartDecision({ ...base, projectId: "p2" }).reason, "project-not-allowed");
  assert.equal(autoFollowStartDecision({ ...base, specs: 0 }).reason, "no-followups");
  assert.equal(autoFollowStartDecision({ ...base, parent: { id: "g2", isFollowUp: true } }).reason, "chain");
  assert.equal(autoFollowStartDecision({ ...base, priorCreated: 1 }).reason, "max-per-run");
  assert.equal(autoFollowStartDecision({ ...base, hasActiveRun: true }).reason, "active-run");
});

test("autoFollowPlanCheck enforces card cap, kind allowlist and parent protected paths", () => {
  const policy = { maxCards: 2, kinds: [] };
  assert.deepEqual(
    autoFollowPlanCheck({
      policy,
      tasks: [{}, {}],
      parentProtected: ["a.ts"],
      planProtected: ["a.ts", "b.ts"],
    }),
    { ok: true },
  );
  assert.equal(
    autoFollowPlanCheck({ policy, tasks: [{}, {}, {}], parentProtected: [], planProtected: [] }).reason,
    "max-cards",
  );
  assert.equal(
    autoFollowPlanCheck({ policy, tasks: [], parentProtected: [], planProtected: [] }).reason,
    "max-cards",
  );
  assert.equal(
    autoFollowPlanCheck({
      policy,
      tasks: [{ kind: "bug" }],
      parentProtected: ["a.ts"],
      planProtected: [],
    }).reason,
    "protected-path",
  );
  const withKinds = { maxCards: 2, kinds: ["bug", "docs"] };
  assert.deepEqual(
    autoFollowPlanCheck({
      policy: withKinds,
      tasks: [{ kind: "bug" }, { kind: "docs" }],
      parentProtected: [],
      planProtected: [],
    }),
    { ok: true },
  );
  assert.equal(
    autoFollowPlanCheck({
      policy: withKinds,
      tasks: [{ kind: "bug" }, {}],
      parentProtected: [],
      planProtected: [],
    }).reason,
    "kinds",
  );
  assert.equal(
    autoFollowPlanCheck({
      policy: withKinds,
      tasks: [{ kind: "feature" }],
      parentProtected: [],
      planProtected: [],
    }).reason,
    "kinds",
  );
});

test("policy snapshot, effective kinds and deadline helpers are deterministic", () => {
  const policy = normalizeAutoFollowPolicy({
    enabled: true,
    projects: ["p1"],
    kinds: ["bug"],
    maxCards: 3,
    maxPerRun: 2,
    maxAttempts: 2,
    maxMinutes: 15,
  });
  const snapshot = autoFollowPolicySnapshot(policy);
  assert.deepEqual(snapshot, {
    kinds: ["bug"],
    maxCards: 3,
    maxPerRun: 2,
    maxAttempts: 2,
    maxMinutes: 15,
  });
  assert.deepEqual(normalizeAutoFollowSnapshot(snapshot), snapshot);
  assert.equal(normalizeAutoFollowSnapshot("bad"), null);
  assert.deepEqual(effectiveAutoFollowKinds([], []), []);
  assert.deepEqual(effectiveAutoFollowKinds([], ["docs"]), ["docs"]);
  assert.deepEqual(effectiveAutoFollowKinds(["bug"], []), ["bug"]);
  assert.deepEqual(effectiveAutoFollowKinds(["bug", "docs"], ["docs", "test"]), ["docs"]);
  assert.equal(effectiveAutoFollowKinds(["bug"], ["docs"]), null);
  assert.equal(autoFollowDeadlineExceeded(null), false);
  assert.equal(autoFollowDeadlineExceeded(1000, 999), false);
  assert.equal(autoFollowDeadlineExceeded(1000, 1000), true);
  assert.equal(autoFollowDeadlineExceeded(Number.NaN, 1000), false);
  assert.deepEqual(
    effectiveAutoFollowBudget(
      { kinds: [], maxCards: 2, maxPerRun: 1, maxAttempts: 2, maxMinutes: 30 },
      { maxAttempts: 1, maxMinutes: 10 },
    ),
    { maxAttempts: 1, maxMinutes: 10 },
  );
  assert.deepEqual(
    effectiveAutoFollowBudget(
      { kinds: [], maxCards: 2, maxPerRun: 1, maxAttempts: 1, maxMinutes: 5 },
      { maxAttempts: 2, maxMinutes: 30 },
    ),
    { maxAttempts: 1, maxMinutes: 5 },
  );
});

test("auto-follow objective and limits stay compact and deterministic", () => {
  const parent = { id: "goal-abc" };
  const objective = buildAutoFollowObjective(parent, ["Unblock Fragile card", "  Follow up (low correctness): typo  "]);
  assert.match(objective, /^Follow-up for goal-abc: Unblock Fragile card; Follow up \(low correctness\): typo/);
  assert.ok(objective.length <= 600);
  const policy = normalizeAutoFollowPolicy({
    enabled: true,
    projects: ["p1"],
    kinds: ["bug"],
    maxCards: 2,
    maxAttempts: 1,
    maxMinutes: 20,
  });
  const limits = buildAutoFollowLimits("goal-abc", policy);
  assert.ok(limits.includes("at most 2 card(s)"));
  assert.ok(limits.includes("kinds bug"));
  assert.ok(limits.includes("max 1 attempt(s)"));
  assert.ok(limits.includes("budget 20 minute(s)"));
  assert.ok(buildAutoFollowObjective(parent, []).startsWith("Follow-up for goal-abc"));
});
