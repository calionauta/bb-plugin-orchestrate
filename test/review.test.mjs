import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_REVIEW_ACCEPTANCE_PROMPT } from "../lib/config.ts";
import {
  affectedLenses,
  buildReviewDigest,
  canReusePassedReview,
  escalateReasoning,
  lastReviewForPlanning,
  parseWorktreeSnapshot,
  planReviewRound,
  requiredLenses,
  resolveReasoningPlan,
  retryReviewBudget,
  reviewFocusFiles,
  reviewRiskLevel,
  reviewRoundCapForRisk,
  workerBudgetForRisk,
  generalistReasoningLevel,
  reviewScopeFiles,
  scopeWorktreeSnapshot,
  snapshotScopeHashes,
  workerFeedbackError,
  worktreeSnapshotCommand,
} from "../lib/review.ts";
import { configWithDefaults } from "../lib/config.ts";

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
  assert.match(digest, /Diff stat \(tracked diffs and untracked files\)/);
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

test("worktree snapshot includes untracked files in diff stat", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-snapshot-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "tracked.txt"), "one\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
    writeFileSync(join(dir, "tracked.txt"), "one\ntwo\n");
    writeFileSync(join(dir, "new-file.ts"), "const x = 1;\n");
    const output = execFileSync("bash", ["-c", worktreeSnapshotCommand()], { cwd: dir, encoding: "utf8" });
    const parsed = parseWorktreeSnapshot(output);
    assert.deepEqual(parsed.files, ["new-file.ts", "tracked.txt"]);
    assert.match(parsed.diffStat, /tracked\.txt/);
    assert.match(parsed.diffStat, /new-file\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("digest acceptance prompt treats runner commands as the configured check set", () => {
  assert.match(DEFAULT_REVIEW_ACCEPTANCE_PROMPT, /complete configured check set/);
  assert.match(DEFAULT_REVIEW_ACCEPTANCE_PROMPT, /do NOT mark the shared DoD false/);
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
    correctness: "medium",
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
    confirm: true,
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
    confirm: true,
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
    confirm: true,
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


test("snapshot parser records per-file hashes and task-scoped review ignores unrelated WIP", () => {
  const snapshot = parseWorktreeSnapshot(
    [
      "@@ORCH_SNAPSHOT_BEGIN@@",
      "@@HEAD@@",
      "head1",
      "@@HASH@@",
      "git-hash-1",
      "@@FILEHASH@@",
      "hashA\tsrc/a.ts",
      "hashDocs\tdocs/huge.md",
      "@@FILES@@",
      "docs/huge.md",
      "src/a.ts",
      "@@DIFFSTAT@@",
      " 2 files changed",
      "@@DIFF@@",
      "diff --git a/docs/huge.md b/docs/huge.md",
      "--- a/docs/huge.md",
      "+++ b/docs/huge.md",
      "+" + "unrelated ".repeat(400),
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "+const a = 2;",
      "@@UNTRACKED@@",
      "--- docs/huge.md",
      "huge untracked body",
      "--- src/a.ts",
      "small untracked body",
      "@@ORCH_SNAPSHOT_END@@",
    ].join("\n"),
  );
  assert.equal(snapshot.fileHashesKnown, true);
  assert.equal(snapshot.fileHashes["src/a.ts"], "hashA");
  const focus = reviewFocusFiles({ taskFiles: ["src/a.ts"], snapshot, lastReview: null });
  assert.deepEqual(focus, ["src/a.ts"]);
  const scoped = scopeWorktreeSnapshot(snapshot, focus);
  const fullDigest = buildReviewDigest({ snapshot, commands: [], criteria: [], maxChars: 16000 });
  const scopedDigest = buildReviewDigest({
    snapshot: scoped,
    commands: [],
    criteria: [],
    maxChars: 16000,
    scopeLabel: "delta",
  });
  assert.match(scopedDigest, /src\/a\.ts/);
  assert.doesNotMatch(scopedDigest, /docs\/huge\.md|unrelated unrelated/);
  assert.ok(scopedDigest.length < fullDigest.length / 2, `${scopedDigest.length} vs ${fullDigest.length}`);
  const withStat = { ...snapshot, diffStat: " src/a.ts | 1 +\n docs/huge.md | 2 ++\n 2 files changed" };
  const scopedStat = scopeWorktreeSnapshot(withStat, focus);
  assert.equal(scopedStat.diffStat, " src/a.ts | 1 +");
  assert.equal(withStat.diffStat.includes("docs/huge.md"), true);
  assert.deepEqual(Object.keys(snapshotScopeHashes(snapshot, focus)), ["src/a.ts"]);
});

test("review focus carries prior scope and adds files changed since the last review", () => {
  const snapshot = {
    available: true,
    head: "h1",
    files: ["styles.css", "src/a.ts", "src/new.ts"],
    fileHashes: { styles: "h", src: "a" },
    fileHashesKnown: true,
    diffStat: "",
    diff: "",
    untracked: "",
    treeHash: "git:t1",
  };
  const focus = reviewFocusFiles({
    taskFiles: ["src/a.ts"],
    snapshot,
    lastReview: {
      verdict: "fixed",
      lenses: [],
      scopeFiles: ["styles.css", "src/old.ts"],
      changedFiles: ["src/a.ts", "styles.css"],
      citations: ["src/a.ts:3"],
      backlog: [{ file: "src/a.ts" }],
    },
  });
  assert.deepEqual(focus, ["src/a.ts", "src/new.ts", "src/old.ts", "styles.css"]);
});

test("delta focus with prior hashes keeps only files whose content changed since the last review", () => {
  const snapshot = {
    available: true,
    head: "h1",
    files: ["app.js", "timeline.js", "styles.css"],
    fileHashes: { "app.js": "newApp", "timeline.js": "sameTimeline", "styles.css": "newCss" },
    fileHashesKnown: true,
    diffStat: "",
    diff: "",
    untracked: "",
    treeHash: "git:t2",
  };
  const focus = reviewFocusFiles({
    taskFiles: ["app.js", "timeline.js"],
    snapshot,
    lastReview: {
      verdict: "fixed",
      lenses: [{ lens: "standards", findings: 1, blocking: 1 }],
      scopeFiles: ["app.js", "timeline.js"],
      scopeHashes: { "app.js": "oldApp", "timeline.js": "sameTimeline" },
      changedFiles: ["app.js", "timeline.js", "styles.css"],
    },
  });
  assert.deepEqual(focus, ["app.js"]);
});

test("passed review can be reused across unrelated tree drift when scope hashes stay identical", () => {
  const review = {
    verdict: "passed",
    treeHash: "git:old",
    head: "h1",
    scopeFiles: ["src/a.ts"],
    scopeHashes: { "src/a.ts": "hashA" },
    changedFiles: ["src/a.ts", "styles.css"],
  };
  const base = {
    available: true,
    head: "h1",
    files: ["src/a.ts", "styles.css"],
    fileHashes: { "src/a.ts": "hashA", "styles.css": "newCss" },
    fileHashesKnown: true,
    diffStat: "",
    diff: "",
    untracked: "",
    treeHash: "git:new",
  };
  assert.equal(canReusePassedReview(review, base), true);
  assert.equal(
    canReusePassedReview(review, { ...base, fileHashes: { "src/a.ts": "changed", "styles.css": "newCss" } }),
    false,
  );
  assert.equal(canReusePassedReview(review, { ...base, files: [...base.files, "docs/new.md"] }), false);
  assert.equal(canReusePassedReview(review, { ...base, head: "h2" }), false);
  assert.equal(canReusePassedReview(review, { ...base, fileHashesKnown: false, fileHashes: {} }), false);
});

test("fresh retry ignores old history and cap retry gets one localized confirmation budget", () => {
  const fixedWithBlocker = {
    verdict: "fixed",
    lenses: [{ lens: "standards", findings: 1, blocking: 1 }],
    citations: [],
  };
  assert.equal(lastReviewForPlanning(0, null, [fixedWithBlocker]), null);
  assert.equal(lastReviewForPlanning(2, null, [fixedWithBlocker]), fixedWithBlocker);
  assert.deepEqual(
    retryReviewBudget({
      lastError: "Review round cap reached (2 round(s) configured; requested round 4).",
      priorRounds: 3,
      roundCap: 2,
      lastReview: fixedWithBlocker,
    }),
    { localized: true, reviewRounds: 2 },
  );
  assert.deepEqual(
    retryReviewBudget({
      lastError: "assertion failed: C",
      priorRounds: 3,
      roundCap: 2,
      lastReview: fixedWithBlocker,
    }),
    { localized: false, reviewRounds: 0 },
  );
  assert.deepEqual(
    retryReviewBudget({
      lastError: "Review round cap reached (2 round(s) configured; requested round 4).",
      priorRounds: 3,
      roundCap: 2,
      lastReview: { verdict: "passed", lenses: [] },
    }),
    { localized: false, reviewRounds: 0 },
  );
});

test("confirmation rounds keep the repeated-failure escalation without lowering it", () => {
  const lastReview = {
    verdict: "fixed",
    lenses: [{ lens: "ui", findings: 1, blocking: 1 }],
  };
  const escalations = [{ stage: "review", lens: "ui", from: "low", to: "medium", trigger: "verified_finding" }];
  const withoutConfirm = resolveReasoningPlan({
    round: 3,
    lensKeys: ["ui"],
    adaptive: true,
    maxSteps: 2,
    lastReview,
    escalations,
  });
  const withConfirm = resolveReasoningPlan({
    round: 3,
    lensKeys: ["ui"],
    adaptive: true,
    maxSteps: 2,
    lastReview,
    escalations,
    confirm: true,
  });
  assert.equal(withoutConfirm.levels.ui, "high");
  assert.equal(withConfirm.levels.ui, "high");
});

test("runner infrastructure errors are kept off worker feedback while code failures remain", () => {
  assert.equal(workerFeedbackError("Review round cap reached (2 round(s) configured; requested round 4)."), null);
  assert.equal(
    workerFeedbackError("Review tree changed after a passed verdict for task T1 (round 1): the worktree differs from reviewed tree abc."),
    null,
  );
  assert.equal(workerFeedbackError("Could not prepare the review handoff: HTTP 400"), null);
  assert.equal(
    workerFeedbackError("Verification environment error: `blood test` exited 127 — the runner could not find the command in its PATH."),
    null,
  );
  assert.equal(workerFeedbackError("assertion failed: C"), "assertion failed: C");
  assert.equal(workerFeedbackError("Review evidence missing for round 2"), "Review evidence missing for round 2");
});


test("round-2 review scope stays cumulative so later drift in a round-1 file rejects reuse", () => {
  const round1Scope = ["app.js", "timeline.js"];
  const snapAfterFix = {
    available: true,
    head: "h1",
    files: ["app.js", "styles.css", "timeline.js"],
    fileHashes: { "app.js": "app2", "styles.css": "css1", "timeline.js": "tl1" },
    fileHashesKnown: true,
    diffStat: "",
    diff: "",
    untracked: "",
    treeHash: "git:t2",
  };
  const prior = {
    verdict: "fixed",
    lenses: [{ lens: "standards", findings: 1, blocking: 1 }],
    scopeFiles: round1Scope,
    scopeHashes: { "app.js": "app1", "timeline.js": "tl1" },
    changedFiles: ["app.js", "styles.css", "timeline.js"],
  };
  const focus = reviewFocusFiles({ taskFiles: round1Scope, snapshot: snapAfterFix, lastReview: prior });
  assert.deepEqual(focus, ["app.js"]);
  const scope = reviewScopeFiles({ taskFiles: round1Scope, snapshot: snapAfterFix, lastReview: prior, focusFiles: focus });
  assert.deepEqual(scope, round1Scope);
  const round2Review = {
    verdict: "passed",
    treeHash: "git:t2",
    head: "h1",
    scopeFiles: scope,
    scopeHashes: snapshotScopeHashes(snapAfterFix, scope),
    changedFiles: snapAfterFix.files,
  };
  const laterDrift = {
    ...snapAfterFix,
    treeHash: "git:t3",
    fileHashes: { "app.js": "app2", "timeline.js": "tl2" },
    files: ["app.js", "styles.css", "timeline.js"],
  };
  assert.equal(canReusePassedReview(round2Review, laterDrift), false);
  assert.equal(
    canReusePassedReview(round2Review, {
      ...snapAfterFix,
      treeHash: "git:t3",
      fileHashes: { "app.js": "app2", "styles.css": "css2", "timeline.js": "tl1" },
      files: ["app.js", "styles.css", "timeline.js"],
    }),
    true,
  );
});

test("review reuse is refused when snapshot listings could be truncated", () => {
  const review = {
    verdict: "passed",
    head: "h1",
    scopeFiles: ["a.js"],
    scopeHashes: { "a.js": "h" },
    changedFiles: ["a.js"],
  };
  const snapshot = {
    available: true,
    head: "h1",
    files: Array.from({ length: 80 }, (_, index) => `f${index}.js`),
    fileHashes: { "a.js": "h" },
    fileHashesKnown: true,
    diffStat: "",
    diff: "",
    untracked: "",
    treeHash: "git:t",
  };
  assert.equal(canReusePassedReview(review, snapshot), false);
  assert.equal(
    canReusePassedReview(review, {
      ...snapshot,
      files: ["a.js"],
      fileHashes: Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`f${index}.js`, "h"])),
    }),
    false,
  );
});

test("review risk routes docs and test-only work low, sensitive or broad work high", () => {
  assert.equal(reviewRiskLevel({ kind: "docs", files: ["README.md"], task: "document setup" }), "low");
  assert.equal(reviewRiskLevel({ kind: "chore", files: ["src/server.ts"] }), "normal");
  assert.equal(reviewRiskLevel({ files: ["a.json"] }), "low");
  assert.equal(reviewRiskLevel({ files: ["a.md", "b.md", "c.md", "d.md", "e.md"] }), "low");
  assert.equal(reviewRiskLevel({ kind: "ui", files: ["src/ui.tsx"], ui: true, task: "role selector" }), "normal");
  assert.equal(reviewRiskLevel({ files: ["test/a.test.mjs"], task: "add regression test" }), "low");
  assert.equal(reviewRiskLevel({ files: ["src/a.ts"], task: "add helper" }), "normal");
  assert.equal(reviewRiskLevel({ files: ["src/a.ts"], task: "update role selector" }), "normal");
  assert.equal(reviewRiskLevel({ files: ["src/a.ts"], task: "change auth token flow" }), "high");
  assert.equal(reviewRiskLevel({ files: ["db/migrations/001.sql"] }), "high");
  assert.equal(reviewRiskLevel({ files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"] }), "high");
  assert.equal(reviewRiskLevel({ files: ["src/ui.tsx"], ui: true }), "normal");
  assert.equal(reviewRiskLevel({ files: ["src/ui.tsx"], ui: true, task: "change auth token flow" }), "high");
});

test("review risk caps rounds and tiers worker budgets", () => {
  assert.equal(reviewRoundCapForRisk(1, "normal"), 1);
  assert.equal(reviewRoundCapForRisk(1, "high"), 2);
  assert.equal(reviewRoundCapForRisk(3, "high"), 3);
  assert.deepEqual(workerBudgetForRisk("low", { turns: 60, minutes: 45 }), { turns: 12, minutes: 8 });
  assert.deepEqual(workerBudgetForRisk("normal", { turns: 60, minutes: 45 }), { turns: 30, minutes: 20 });
  assert.deepEqual(workerBudgetForRisk("high", { turns: 60, minutes: 45 }), { turns: 60, minutes: 45 });
  assert.deepEqual(workerBudgetForRisk("normal", { turns: 10, minutes: 6 }), { turns: 10, minutes: 6 });
});


test("failed acceptance verdicts get one repair round and confirmation still works", () => {
  const required = requiredLenses(false, []);
  const failed = planReviewRound({
    roundCap: 1,
    taskUi: false,
    files: ["src/a.ts"],
    priorRounds: 1,
    lastReview: { verdict: "failed", lenses: [], acceptanceFailed: true },
  });
  assert.equal(failed.ok, true);
  if (failed.ok) {
    assert.equal(failed.round, 2);
    assert.equal(failed.confirm, false);
    assert.deepEqual(failed.lenses, required);
  }
  const exhausted = planReviewRound({
    roundCap: 1,
    taskUi: false,
    files: ["src/a.ts"],
    priorRounds: 2,
    lastReview: { verdict: "failed", lenses: [], acceptanceFailed: true },
  });
  assert.equal(exhausted.ok, false);
});

test("the generalist takes the highest active focus reasoning level", () => {
  const level = generalistReasoningLevel({ correctness: "medium", ui: "high", standards: "low" }, ["correctness", "standards", "ui"], "low");
  assert.equal(level, "high");
  assert.equal(generalistReasoningLevel({}, ["correctness"], "medium"), "medium");
});


test("default review config is the lean generalist contract", () => {
  const cfg = configWithDefaults({});
  assert.equal(cfg.reviewRoundCap, 1);
  assert.equal(cfg.maxReasoningSteps, 1);
  assert.equal(cfg.adaptiveReasoning, true);
  assert.match(cfg.reviewUiPrompt, /compact checklist/i);
  assert.doesNotMatch(cfg.reviewUiPrompt, /read .*in full/i);
});

test("acceptance reasoning escalates on a repeated failed round without waiting for confirmation", () => {
  const plan = resolveReasoningPlan({
    round: 2,
    lensKeys: ["ui"],
    adaptive: true,
    maxSteps: 1,
    lastReview: { verdict: "failed", lenses: [], acceptanceFailed: true },
  });
  assert.equal(plan.levels.acceptance, "medium");
});
