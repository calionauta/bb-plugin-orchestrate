import test from "node:test";
import assert from "node:assert/strict";
import {
  affectedLenses,
  buildReviewDigest,
  escalateReasoning,
  parseWorktreeSnapshot,
  planReviewRound,
  requiredLenses,
  resolveReasoningPlan,
  worktreeSnapshotCommand,
} from "../lib/review.ts";

const snapshotOutput = [
  "@@ORCH_SNAPSHOT_BEGIN@@",
  "@@HEAD@@",
  "deadbeefcafe",
  "@@FILES@@",
  "src/b.ts",
  "src/a.ts",
  "@@DIFFSTAT@@",
  " 2 files changed, 3 insertions(+)",
  "@@DIFF@@",
  "+const a = 1;",
  "@@UNTRACKED@@",
  "--- docs/new.md",
  "# Notes",
  "@@ORCH_SNAPSHOT_END@@",
].join("\n");

test("worktree snapshot command and parser produce a stable bounded tree hash", () => {
  const command = worktreeSnapshotCommand();
  assert.match(command, /@@ORCH_SNAPSHOT_BEGIN:[0-9a-f]+@@/);
  assert.match(command, /git diff --binary HEAD/);
  assert.match(command, /git hash-object --stdin/);
  assert.match(command, /git diff --no-color HEAD/);
  assert.match(command, /--exclude-standard/);
  const parsed = parseWorktreeSnapshot(snapshotOutput);
  assert.equal(parsed.available, true);
  assert.equal(parsed.head, "deadbeefcafe");
  assert.deepEqual(parsed.files, ["src/a.ts", "src/b.ts"]);
  assert.match(parsed.diffStat, /2 files changed/);
  assert.match(parsed.diff, /const a = 1/);
  assert.match(parsed.untracked, /docs\/new\.md/);
  assert.match(parsed.treeHash, /^git:[0-9a-f]{64}$/);
  assert.equal(parseWorktreeSnapshot(snapshotOutput).treeHash, parsed.treeHash);
  assert.notEqual(parseWorktreeSnapshot(snapshotOutput.replace("const a = 1", "const a = 2")).treeHash, parsed.treeHash);
  const fallback = parseWorktreeSnapshot("ok");
  assert.equal(fallback.available, false);
  assert.match(fallback.treeHash, /^nogit:/);
});

test("review digest carries bounded diff, changed files and authoritative runner command proof", () => {
  const snapshot = parseWorktreeSnapshot(snapshotOutput);
  const digest = buildReviewDigest({
    snapshot,
    commands: [
      { criterionId: "C1", command: "check-a", exitCode: 0, outputTail: "all good" },
      { command: "check-b", exitCode: 1, outputTail: "boom" },
    ],
    criteria: [
      { id: "C1", criterion: "works", verify: "run", command: "check-a" },
      { id: "C2", criterion: "feels right", verify: "judge" },
    ],
    maxChars: 16000,
  });
  assert.match(digest, new RegExp(snapshot.treeHash));
  assert.match(digest, /Changed files \(2\): src\/a\.ts, src\/b\.ts/);
  assert.match(digest, /\[criterion C1\] `check-a` — exit 0/);
  assert.match(digest, /check-b` — exit 1/);
  assert.match(digest, /Command-backed criteria/);
  assert.match(digest, /\[C1\] works/);
  assert.match(digest, /```diff/);
  const tiny = buildReviewDigest({
    snapshot,
    commands: [{ command: "check-a", exitCode: 0, outputTail: "good" }],
    criteria: [],
    maxChars: 200,
  });
  assert.ok(tiny.length <= 200);
  assert.match(tiny, /truncated/);
});

test("localized affected lenses follow changed files and task UI flag", () => {
  assert.deepEqual(affectedLenses([], false), ["correctness", "standards"]);
  assert.deepEqual(affectedLenses([], true), ["correctness", "standards", "ui"]);
  assert.deepEqual(affectedLenses(["styles.css"], true), ["ui"]);
  assert.deepEqual(affectedLenses(["src/button.tsx"], true), ["correctness", "standards", "ui"]);
  assert.deepEqual(affectedLenses(["src/button.tsx"], false), ["correctness", "standards"]);
  assert.deepEqual(affectedLenses(["src/index.ts"], false), ["correctness", "standards"]);
  assert.deepEqual(affectedLenses(["README.md"], false), ["standards"]);
});

test("review round plan caps rounds, localizes deltas and allows one confirmation only for blocking findings", () => {
  const round1 = planReviewRound({
    roundCap: 2,
    taskUi: true,
    files: ["styles.css"],
    priorRounds: 0,
    lastReview: null,
  });
  assert.deepEqual(round1, {
    ok: true,
    round: 1,
    lenses: ["correctness", "standards", "ui"],
    confirm: false,
  });
  assert.deepEqual(
    planReviewRound({
      roundCap: 2,
      taskUi: false,
      extraLenses: ["security"],
      files: ["src/a.ts"],
      priorRounds: 0,
      lastReview: null,
    }),
    { ok: true, round: 1, lenses: ["correctness", "standards", "security"], confirm: false },
  );
  const localized = planReviewRound({
    roundCap: 2,
    taskUi: true,
    files: ["styles.css"],
    priorRounds: 1,
    lastReview: {
      verdict: "fixed",
      lenses: [
        { lens: "correctness", findings: 2 },
        { lens: "standards", findings: 1 },
        { lens: "ui", findings: 1, blocking: 0 },
      ],
    },
  });
  assert.equal(localized.ok, true);
  if (localized.ok) {
    assert.equal(localized.round, 2);
    assert.deepEqual(localized.lenses, ["ui"]);
    assert.equal(localized.confirm, false);
  }
  const confirm = planReviewRound({
    roundCap: 2,
    taskUi: true,
    files: ["styles.css"],
    priorRounds: 2,
    lastReview: {
      verdict: "fixed",
      lenses: [{ lens: "ui", findings: 1, blocking: 1 }],
    },
  });
  assert.equal(confirm.ok, true);
  if (confirm.ok) {
    assert.equal(confirm.round, 3);
    assert.deepEqual(confirm.lenses, ["ui"]);
    assert.equal(confirm.confirm, true);
  }
  const noBlockingConfirm = planReviewRound({
    roundCap: 2,
    taskUi: false,
    files: ["src/a.ts"],
    priorRounds: 2,
    lastReview: {
      verdict: "fixed",
      lenses: [{ lens: "correctness", findings: 1, blocking: 0 }],
    },
  });
  assert.equal(noBlockingConfirm.ok, false);
  const pastConfirm = planReviewRound({
    roundCap: 2,
    taskUi: false,
    files: ["src/a.ts"],
    priorRounds: 3,
    lastReview: {
      verdict: "fixed",
      lenses: [{ lens: "correctness", findings: 1, blocking: 1 }],
    },
  });
  assert.equal(pastConfirm.ok, false);
});

test("reasoning levels start at stage/role/delta defaults and escalate one rung per verified finding", () => {
  assert.equal(escalateReasoning("low", 1), "medium");
  assert.equal(escalateReasoning("medium", 2), "xhigh");
  assert.equal(escalateReasoning("xhigh", 3), "max");
  assert.equal(escalateReasoning("custom", 1), "custom");
  assert.equal(escalateReasoning("high", 0), "high");

  const base = resolveReasoningPlan({
    round: 1,
    lensKeys: ["correctness", "standards", "ui"],
    adaptive: true,
    maxSteps: 2,
    lastReview: null,
  });
  assert.deepEqual(base.levels, {
    correctness: "high",
    standards: "medium",
    ui: "medium",
    verify: "low",
    acceptance: "low",
  });
  assert.equal(base.escalations.length, 0);

  const configured = resolveReasoningPlan({
    round: 1,
    lensKeys: ["correctness", "standards"],
    reviewOverride: "medium",
    roleReasoning: "high",
    verifyOverride: "low",
    adaptive: true,
    maxSteps: 2,
    lastReview: null,
  });
  assert.equal(configured.levels.correctness, "medium", "stage override beats role reasoning");
  assert.equal(configured.levels.standards, "medium");
  assert.equal(configured.levels.verify, "low");

  const escalated = resolveReasoningPlan({
    round: 2,
    lensKeys: ["correctness", "ui"],
    adaptive: true,
    maxSteps: 2,
    lastReview: {
      verdict: "fixed",
      lenses: [
        { lens: "correctness", findings: 1 },
        { lens: "ui", findings: 0 },
      ],
      acceptanceFailed: true,
    },
    escalations: [],
  });
  assert.equal(escalated.levels.correctness, "high");
  assert.equal(escalated.levels.ui, "low");
  assert.equal(escalated.levels.acceptance, "medium");
  assert.deepEqual(
    escalated.escalations.map((entry) => [entry.stage, entry.lens ?? "", entry.from, entry.to, entry.trigger]),
    [
      ["review-delta", "correctness", "medium", "high", "verified_finding"],
      ["acceptance", "", "low", "medium", "acceptance_failed"],
    ],
  );

  const second = resolveReasoningPlan({
    round: 3,
    lensKeys: ["correctness"],
    adaptive: true,
    maxSteps: 2,
    lastReview: { verdict: "fixed", lenses: [{ lens: "correctness", findings: 1, blocking: 1 }] },
    escalations: escalated.escalations,
  });
  assert.equal(second.levels.correctness, "xhigh");

  const staticPolicy = resolveReasoningPlan({
    round: 2,
    lensKeys: ["correctness"],
    adaptive: false,
    maxSteps: 2,
    lastReview: { verdict: "fixed", lenses: [{ lens: "correctness", findings: 1 }] },
    escalations: [],
  });
  assert.equal(staticPolicy.levels.correctness, "medium");
  assert.equal(staticPolicy.levels.acceptance, "low");
  assert.equal(staticPolicy.escalations.length, 0);
});

test("role reasoning is the user-configured baseline and is capped by maxSteps", () => {
  const plan = resolveReasoningPlan({
    round: 2,
    lensKeys: ["correctness"],
    roleReasoning: "high",
    adaptive: true,
    maxSteps: 1,
    lastReview: { verdict: "fixed", lenses: [{ lens: "correctness", findings: 1 }] },
    escalations: [],
  });
  assert.equal(plan.levels.correctness, "xhigh");
  const capped = resolveReasoningPlan({
    round: 2,
    lensKeys: ["correctness"],
    roleReasoning: "high",
    adaptive: true,
    maxSteps: 0,
    lastReview: { verdict: "fixed", lenses: [{ lens: "correctness", findings: 1 }] },
    escalations: [],
  });
  assert.equal(capped.levels.correctness, "high");
  assert.equal(capped.escalations.length, 0);
});

test("a failed review verdict escalates correctness for the next round", () => {
  const plan = resolveReasoningPlan({
    round: 2,
    lensKeys: ["correctness"],
    adaptive: true,
    maxSteps: 2,
    lastReview: { verdict: "failed", lenses: [] },
    escalations: [],
  });
  assert.equal(plan.levels.correctness, "high");
  assert.deepEqual(plan.escalations, [
    {
      stage: "review-delta",
      lens: "correctness",
      from: "medium",
      to: "high",
      trigger: "runner_command_failed",
    },
  ]);
});

test("snapshot uses the host full-tree hash and ignores marker-like diff content", () => {
  const nonce = "deadbeef01";
  const raw = [
    `@@ORCH_SNAPSHOT_BEGIN:${nonce}@@`,
    `@@HEAD:${nonce}@@`,
    "abc123",
    `@@HASH:${nonce}@@`,
    "full-tree-sha",
    `@@FILES:${nonce}@@`,
    "src/a.ts",
    `@@DIFFSTAT:${nonce}@@`,
    "1 file changed",
    `@@DIFF:${nonce}@@`,
    "@@FILES@@",
    "+const changed = true;",
    `@@UNTRACKED:${nonce}@@`,
    "--- new.ts",
    "+export const n = 1;",
    `@@ORCH_SNAPSHOT_END:${nonce}@@`,
  ].join("\n");
  const parsed = parseWorktreeSnapshot(raw);
  assert.equal(parsed.treeHash, "git:full-tree-sha");
  assert.deepEqual(parsed.files, ["src/a.ts"], "marker-like diff line must stay inside the diff section");
  assert.match(parsed.diff, /@@FILES@@/);
});
