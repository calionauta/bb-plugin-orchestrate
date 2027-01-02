import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ProtectedFileError, guardProtectedFiles, runVerification, snapshotProtectedFiles, tailText } from "../lib/verify.ts";
import {
  buildRunPlanMarkdown,
  canonicalTasksJson,
  canReplan,
  declaredTaskFiles,
  fileOverlap,
  finalChecksFrom,
  goalPacketToPlan,
  laneLockedReason,
  lintRunPlan,
  normalizeRunPlan,
  planVersionOf,
  planningReset,
  regressionCommands,
  requestHashOf,
  stalePlanMessage,
  taskProof,
} from "../lib/run.ts";

const task = (overrides = {}) => ({
  id: "T1",
  title: "Change one file",
  description: "Update the module",
  files: ["src/a.ts"],
  constraints: "No new deps",
  criteriaIds: ["C1"],
  ui: false,
  deps: [],
  protectedPaths: [],
  ...overrides,
});

const criterion = (overrides = {}) => ({
  id: "C1",
  criterion: "the module returns ok",
  verify: "test the module",
  command: "check-a",
  ...overrides,
});

test("Run plans normalize, lint auto only with commands, and version canonically", () => {
  const raw = {
    planGeneration: 2,
    tasks: [task()],
    criteria: [criterion()],
    verifyDone: ["npm test"],
    protectedPaths: ["./checks/a.test.ts", "checks/a.test.ts"],
  };
  const plan = normalizeRunPlan(raw, { planGeneration: 2 });
  assert.deepEqual(plan.protectedPaths, ["checks/a.test.ts"]);
  assert.equal(lintRunPlan(plan, { autonomy: "auto" }).length, 0);
  assert.equal(plan.planGeneration, 2);
  assert.equal(planVersionOf(plan.tasks), planVersionOf([task()]));
  assert.equal(canonicalTasksJson(plan.tasks), canonicalTasksJson([task()]));
  const aliased = normalizeRunPlan(
    { tasks: [task({ criteriaIds: ["C1"] })], criteria: [criterion({ id: "C1-fence-stale" })] },
    { planGeneration: 1 },
  );
  assert.deepEqual(aliased.tasks[0].criteriaIds, ["C1-fence-stale"]);

  const judged = normalizeRunPlan(
    { tasks: [task()], criteria: [criterion({ command: "", verify: "human reads it" })] },
    { planGeneration: 1 },
  );
  assert.equal(lintRunPlan(judged, { autonomy: "supervised" }).length, 0);
  assert.ok(
    lintRunPlan(judged, { autonomy: "auto" }).some((issue) => issue.code === "auto_without_command"),
  );
});

test("Run plan lint rejects a task that lists its own protected path in files", () => {
  const plan = normalizeRunPlan(
    {
      tasks: [task({ files: ["src/a.ts", "././checks/a.test.ts"], protectedPaths: ["checks/a.test.ts"] })],
      criteria: [criterion()],
    },
    { planGeneration: 1 },
  );
  assert.deepEqual(
    lintRunPlan(plan, { autonomy: "supervised" }).map((issue) => issue.code),
    ["task_protected_overlap"],
  );
  assert.match(lintRunPlan(plan, { autonomy: "supervised" })[0].message, /this task protects it/);
});

test("Run plan lint treats protected paths as plan-wide and names the protecting task", () => {
  const plan = normalizeRunPlan(
    {
      tasks: [
        task({ id: "T1", files: ["tests/group.test.mjs"], criteriaIds: ["C1"] }),
        task({
          id: "T2",
          files: ["src/b.ts"],
          criteriaIds: ["C1"],
          protectedPaths: ["tests/group.test.mjs", "checks/"],
        }),
      ],
      criteria: [criterion()],
    },
    { planGeneration: 1 },
  );
  assert.deepEqual(plan.protectedPaths, ["tests/group.test.mjs", "checks"]);
  const issues = lintRunPlan(plan, { autonomy: "supervised" });
  assert.deepEqual(issues.map((issue) => issue.code), ["task_protected_overlap"]);
  assert.match(issues[0].message, /task T1 lists protected path "tests\/group\.test\.mjs" in files \(protected by task T2\)/);
  assert.match(issues[0].message, /plan-wide/);
});

test("verify-only plans allow files undefined and surface check parking without blocking tasks", () => {
  const plan = normalizeRunPlan({
    tasks: [{ id: "T1", title: "Check", description: "Inspect layout", criteriaIds: ["C1"] }],
    criteria: [criterion({ command: "check-layout", verify: "layout verified" })],
    verifyDone: ["check-all"],
  });
  assert.deepEqual(plan.tasks[0].files, []);
  assert.deepEqual(plan.finalChecks, []);
  assert.deepEqual(finalChecksFrom("", plan.verifyDone), ["check-all"]);
  assert.deepEqual(
    finalChecksFrom("Every adopted Kanvas card completes and the Goal result is accepted", []),
    [],
    "legacy adopted-chain prose is never a final check",
  );
  assert.equal(taskProof(plan, "T1"), "observed");
  assert.equal(taskProof(plan, "missing"), "observed");
  assert.equal(taskProof(judgedPlanFixture(), "T1"), "judged");
});

function judgedPlanFixture() {
  return normalizeRunPlan(
    { tasks: [task()], criteria: [criterion({ command: "", verify: "human reads it" })] },
    { planGeneration: 1 },
  );
}

test("Goal packets project into Run plans preserving per-card, verifyDone and final commands", () => {
  const packet = {
    notes: "keep scope",
    cards: [
      { key: "a", title: "A", desc: "first", deps: [], doneWhen: "check-a", ui: true },
      { key: "b", title: "B", desc: "second", deps: ["a"], doneWhen: "check-b" },
    ],
    protectedPaths: ["src/shared.ts"],
    verifyDone: ["npm run test"],
  };
  const plan = goalPacketToPlan({ packet, doneWhen: "npm run e2e", planGeneration: 1 });
  assert.deepEqual(
    plan.tasks.map((item) => [item.id, item.deps, item.criteriaIds]),
    [
      ["a", [], ["c-a"]],
      ["b", ["a"], ["c-b"]],
    ],
  );
  assert.deepEqual(
    plan.criteria.map((item) => [item.id, item.command]),
    [
      ["c-a", "check-a"],
      ["c-b", "check-b"],
    ],
  );
  assert.deepEqual(
    plan.tasks.map((item) => [item.id, item.ui]),
    [
      ["a", true],
      ["b", false],
    ],
  );
  assert.deepEqual(plan.verifyDone, ["npm run test"]);
  assert.deepEqual(plan.finalChecks, ["npm run e2e", "npm run test"]);
  assert.ok(
    buildRunPlanMarkdown({
      objective: "Ship A and B",
      doneWhen: "npm run e2e",
      limits: "keep scope",
      definitionOfDone: "tests pass",
      plan,
      label: "Goal",
    }).includes("### 1. a"),
  );
  assert.match(
    buildRunPlanMarkdown({
      objective: "Ship A and B",
      doneWhen: "",
      limits: "",
      definitionOfDone: "",
      plan,
      label: "Goal",
    }),
    /^# Goal: Ship A and B/,
  );
});

test("regression commands cover the card, already-green dependencies and final checks", () => {
  const plan = normalizeRunPlan({
    tasks: [
      task(),
      task({ id: "T2", deps: ["T1"], criteriaIds: ["C2"] }),
    ],
    criteria: [criterion(), criterion({ id: "C2", command: "check-b" })],
    verifyDone: ["check-all"],
  });
  const run = {
    id: "run-1",
    status: "running",
    lane: "full",
    autonomy: "supervised",
    planGeneration: 1,
    planVersion: planVersionOf(plan.tasks),
    plan,
    approval: null,
    originThreadId: "thr_1",
    currentWorkerThreadId: "thr_worker",
    cards: [
      {
        key: "T1",
        id: "T1",
        status: "green",
        attempts: 1,
        commands: ["check-a"],
        deps: [],
        criteriaIds: ["C1"],
      },
      {
        key: "T2",
        id: "T2",
        status: "running",
        attempts: 1,
        commands: ["check-b"],
        deps: ["T1"],
        criteriaIds: ["C2"],
      },
    ],
  };
  assert.deepEqual(regressionCommands(run, "T2"), ["check-b", "check-a"]);
  assert.equal(laneLockedReason("running"), "lane_locked");
  assert.equal(laneLockedReason("complete"), "run_terminal");
  assert.equal(laneLockedReason("planning"), null);
  assert.equal(canReplan(run), false);
  assert.equal(
    canReplan({ status: "planning", currentWorkerThreadId: null, cards: [] }),
    true,
  );
  assert.equal(
    canReplan({
      status: "paused",
      currentWorkerThreadId: null,
      cards: [{ status: "pending", everStarted: false }],
    }),
    true,
  );
  assert.equal(
    canReplan({
      status: "paused",
      currentWorkerThreadId: null,
      cards: [{ status: "pending", everStarted: true }],
    }),
    false,
  );
  assert.equal(
    normalizeRunPlan({
      planGeneration: 7,
      tasks: [task()],
      criteria: [criterion()],
    }).planGeneration,
    7,
  );
  const reset = planningReset(run, "lite");
  assert.equal(reset.planGeneration, 2);
  assert.equal(reset.lane, "lite");
  assert.match(reset.message, /lane changed/);
  assert.match(stalePlanMessage({ got: 1, current: 2, lane: "lite" }), /planGeneration 1 is stale.*current 2/);
  assert.equal(requestHashOf(" a   b "), requestHashOf("a b"));
});


test("verify helpers snapshot, restore and remove protected baselines through injected IO", async () => {
  const files = new Map([["tests/keep.py", "original"]]);
  const io = {
    read: async (path) => {
      const content = files.get(path);
      return content === undefined ? null : { content, contentEncoding: "utf8" };
    },
    write: async (path, content) => {
      files.set(path, content);
    },
    remove: async (path) => {
      files.delete(path);
    },
  };
  const snapshots = await snapshotProtectedFiles(io, ["tests/keep.py", "tests/missing.py"], 1000);
  assert.equal(snapshots[0].sha256?.length, 64);
  assert.equal(snapshots[1].sha256, null);
  assert.equal(await guardProtectedFiles(io, snapshots), null);
  files.set("tests/keep.py", "tampered");
  files.set("tests/missing.py", "created");
  const failure = await guardProtectedFiles(io, snapshots);
  assert.match(failure, /restored its approved baseline/);
  assert.match(failure, /another commit\/branch/);
  assert.equal(files.get("tests/keep.py"), "original");
  assert.equal(files.has("tests/missing.py"), false);
  const dirFiles = new Map([["tests/fixtures/a.html", "original"]]);
  const dirIo = {
    read: async (path) => {
      if (path === "tests/fixtures") throw new Error("EISDIR: directory");
      const content = dirFiles.get(path);
      return content === undefined ? null : { content, contentEncoding: "utf8" };
    },
    write: async (path, content) => {
      dirFiles.set(path, content);
    },
    remove: async (path) => {
      dirFiles.delete(path);
    },
    list: async () => ({ files: ["tests/fixtures/a.html", "tests/fixtures/new.html"], truncated: false }),
  };
  const dirSnapshots = await snapshotProtectedFiles(
    { ...dirIo, list: async () => ({ files: ["tests/fixtures/a.html"], truncated: false }) },
    ["tests/fixtures"],
    1000,
  );
  dirFiles.set("tests/fixtures/new.html", "created");
  const dirFailure = await guardProtectedFiles(dirIo, dirSnapshots, ["tests/fixtures"]);
  assert.match(dirFailure, /created inside protected directory tests\/fixtures/);
  assert.equal(dirFiles.has("tests/fixtures/new.html"), false);
  assert.equal(dirFiles.get("tests/fixtures/a.html"), "original");
  files.set("tests/big.txt", "too large");
  await assert.rejects(
    () => snapshotProtectedFiles(io, ["tests/big.txt"], 2),
    (error) => error instanceof ProtectedFileError && error.code === "goal_protected_too_large",
  );
});

test("verification classifies a missing runner command as an environment failure", async () => {
  const missing = await runVerification({
    commands: ["blood test"],
    guard: async () => null,
    runCommand: async () => ({ exitCode: 127, output: "bash: line 1: blood: command not found" }),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.failureKind, "environment");
  assert.match(missing.failure ?? "", /Verification environment error/);
  assert.match(missing.failure ?? "", /could not find the command in its PATH/);
  assert.match(missing.failure ?? "", /~\/\.local\/bin/);
  assert.match(missing.failure ?? "", /command not found/);

  const failedTest = await runVerification({
    commands: ["blood test"],
    guard: async () => null,
    runCommand: async () => ({ exitCode: 1, output: "1 test failed" }),
  });
  assert.equal(failedTest.ok, false);
  assert.equal(failedTest.failureKind, "card");
  assert.match(failedTest.failure ?? "", /exited 1/);

  const passed = await runVerification({
    commands: ["blood test"],
    guard: async () => null,
    runCommand: async () => ({ exitCode: 0, output: "ok" }),
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.failureKind, null);
  assert.match(passed.evidence ?? "", /exit 0/);
});

test("plan-lint.sh accepts verify-only tasks and rejects unknown dependencies and cycles", () => {
  const script = fileURLToPath(new URL("../skills/orchestrate/references/plan-lint.sh", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "plan-lint-"));
  try {
    const valid = join(dir, "valid.json");
    writeFileSync(valid, JSON.stringify({
      planVersion: "v1",
      tasks: [
        { id: "T1", title: "One", description: "Do one", files: [], constraints: "", criteriaIds: ["C1"], ui: false, deps: [], protectedPaths: ["tests/keep.py"] },
        { id: "T2", title: "Two", description: "Do two", constraints: "", criteriaIds: ["C2"], ui: false, deps: ["T1"] },
      ],
      criteria: [
        { id: "C1", criterion: "One works", verify: "check-one" },
        { id: "C2", criterion: "Two works", verify: "check-two", command: "check-two" },
      ],
      protectedPaths: ["tests/keep.py"],
    }));
    const okRun = spawnSync("bash", [script, valid], { encoding: "utf8" });
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /plan-lint: ok/);
    const unknown = join(dir, "unknown.json");
    writeFileSync(unknown, JSON.stringify({
      planVersion: "v1",
      tasks: [{ id: "T1", title: "One", description: "Do one", files: [], criteriaIds: ["C1"], deps: ["T9"] }],
      criteria: [{ id: "C1", criterion: "One", verify: "check-one" }],
    }));
    const badDep = spawnSync("bash", [script, unknown], { encoding: "utf8" });
    assert.notEqual(badDep.status, 0);
    assert.match(badDep.stderr, /unknown task id/);
    const cycle = join(dir, "cycle.json");
    writeFileSync(cycle, JSON.stringify({
      planVersion: "v1",
      tasks: [
        { id: "T1", title: "One", description: "Do one", files: [], criteriaIds: ["C1"], deps: ["T2"] },
        { id: "T2", title: "Two", description: "Do two", files: [], criteriaIds: ["C2"], deps: ["T1"] },
      ],
      criteria: [
        { id: "C1", criterion: "One", verify: "check-one" },
        { id: "C2", criterion: "Two", verify: "check-two" },
      ],
    }));
    const cyclic = spawnSync("bash", [script, cycle], { encoding: "utf8" });
    assert.notEqual(cyclic.status, 0);
    assert.match(cyclic.stderr, /dependency cycle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tailText drops npm spinner rewrites and keeps the real failure output", () => {
  const raw = [
    "not ok 1 - E2E smoke",
    "Error: limite mínimo do Bastidor inválido",
    "\u001b[1G\u001b[0K⠋\u001b[1G\u001b[0K⠙\u001b[1G\u001b[0K⠹",
    "progress 10%\r\u001b[1G\u001b[0K⠸\r\u001b[1G\u001b[0K⠙",
  ].join("\n");
  const tail = tailText(raw, 1400);
  assert.match(tail, /limite mínimo do Bastidor inválido/);
  assert.match(tail, /not ok 1 - E2E smoke/);
  assert.doesNotMatch(tail, /⠙|\u001b\[/);
});

test("declared task files normalize paths and report overlap across plans", () => {
  const plan = goalPacketToPlan({
    packet: {
      cards: [
        { key: "a", title: "A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["./src/a.ts", "src/shared.ts", "src/shared.ts"] },
        { key: "b", title: "B", desc: "Do B", deps: [], doneWhen: "check-b", files: ["src\\b.ts"] },
      ],
      verifyDone: [],
    },
    doneWhen: "check-final",
    planGeneration: 1,
  });
  const other = goalPacketToPlan({
    packet: {
      cards: [
        { key: "x", title: "X", desc: "Do X", deps: [], doneWhen: "check-x", files: ["src/shared.ts", "docs/x.md"] },
      ],
      verifyDone: [],
    },
    doneWhen: "check-x",
    planGeneration: 1,
  });
  assert.deepEqual(declaredTaskFiles(plan), ["src/a.ts", "src/shared.ts", "src/b.ts"]);
  assert.deepEqual(fileOverlap(declaredTaskFiles(plan), declaredTaskFiles(other)), ["src/shared.ts"]);
  assert.deepEqual(declaredTaskFiles(null), []);
  assert.deepEqual(fileOverlap([], declaredTaskFiles(other)), []);
});

test("plan lint rejects task files that leave the project root or are absolute", () => {
  const plan = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "a", title: "A", description: "Do A", files: ["../outside.ts", "/etc/passwd"], criteriaIds: ["c-a"], deps: [] },
    ],
    criteria: [{ id: "c-a", criterion: "Do A", verify: "`check-a` exits 0", command: "check-a" }],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  const issues = lintRunPlan(plan, { autonomy: "auto" });
  assert.equal(issues.filter((issue) => issue.code === "task_file_path").length, 2);
});
test("plan lint flags ui=false tasks editing UI files and criteria sharing a test case name", () => {
  const plan = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "Panel", description: "Add panel", files: ["components/panel.tsx"], criteriaIds: ["C1"], deps: [] },
      { id: "T2", title: "Helper", description: "Add helper", files: ["lib/helper.ts"], criteriaIds: ["C2"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "Panel renders", verify: "node --test test/panel.test.mjs — case 'panel renders'" },
      { id: "C2", criterion: "Helper works", verify: "node --test test/helper.test.mjs — case 'panel renders'" },
    ],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  const issues = lintRunPlan(plan, { autonomy: "supervised" });
  assert.ok(issues.some((issue) => issue.code === "task_ui_flag"), JSON.stringify(issues));
  assert.ok(issues.some((issue) => issue.code === "criterion_shared_case"), JSON.stringify(issues));
  const clean = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "Panel", description: "Add panel", files: ["components/panel.tsx"], ui: true, criteriaIds: ["C1"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "Panel renders", verify: "node --test test/panel.test.mjs — case 'panel renders'" },
    ],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(clean, { autonomy: "supervised" }), []);
  const sharedCommand = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "A", description: "Do A", files: ["lib/a.ts"], criteriaIds: ["C1"], deps: [] },
      { id: "T2", title: "B", description: "Do B", files: ["lib/b.ts"], criteriaIds: ["C2"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "A works", verify: "'npm run check' exits 0 — case 'alpha case'" },
      { id: "C2", criterion: "B works", verify: "'npm run check' exits 0 — case 'beta case'" },
    ],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(sharedCommand, { autonomy: "supervised" }), []);
  const sharedNaturalCase = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "A", description: "Do A", files: ["lib/a.ts"], criteriaIds: ["C1"], deps: [] },
      { id: "T2", title: "B", description: "Do B", files: ["lib/b.ts"], criteriaIds: ["C2"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "Endpoint works", verify: "node --test test/api.test.mjs — case 'GET /api/export rejects empty body'" },
      { id: "C2", criterion: "Endpoint variant works", verify: "node --test test/api.test.mjs — case 'GET /api/export rejects empty body'" },
    ],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  assert.ok(
    lintRunPlan(sharedNaturalCase, { autonomy: "supervised" }).some((issue) => issue.code === "criterion_shared_case"),
    "slash-containing case names must still be treated as case names",
  );
  const sharedOtherCommands = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "A", description: "Do A", files: ["lib/a.ts"], criteriaIds: ["C1"], deps: [] },
      { id: "T2", title: "B", description: "Do B", files: ["lib/b.ts"], criteriaIds: ["C2"], deps: [] },
      { id: "T3", title: "C", description: "Do C", files: ["lib/c.ts"], criteriaIds: ["C3"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "Typechecks", verify: "'tsc --noEmit' exits 0 — case 'alpha case'" },
      { id: "C2", criterion: "Typechecks again", verify: "'tsc --noEmit' exits 0 — case 'beta case'" },
      { id: "C3", criterion: "Env command", verify: "'FOO=1 npm test' exits 0 — case 'gamma case'" },
    ],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(sharedOtherCommands, { autonomy: "supervised" }), []);
});

test("case-name flags without the word case and double-quoted names still catch duplicate cases", () => {
  const make = (verify) => normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "A", description: "Do A", files: ["lib/a.ts"], criteriaIds: ["C1"], deps: [] },
      { id: "T2", title: "B", description: "Do B", files: ["lib/b.ts"], criteriaIds: ["C2"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "Endpoint works", verify },
      { id: "C2", criterion: "Endpoint variant works", verify },
    ],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  const singleQuoted = make("node --test test/api.test.mjs --test-name-pattern 'GET /api/export rejects empty body'");
  assert.ok(
    lintRunPlan(singleQuoted, { autonomy: "supervised" }).some((issue) => issue.code === "criterion_shared_case"),
    "--test-name-pattern value must be treated as a case name",
  );
  const doubleQuoted = make('node --test test/api.test.mjs --test-name-pattern "shared double quoted name"');
  assert.ok(
    lintRunPlan(doubleQuoted, { autonomy: "supervised" }).some((issue) => issue.code === "criterion_shared_case"),
    "double-quoted flag case names must be detected",
  );
});

test("lint allows new task files, validates cited lines and protected paths when a file index is provided", () => {
  const knownFiles = new Map([
    ["lib/a.ts", 3],
    ["server.ts", 10],
    ["tests", 0],
  ]);
  const plan = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "A", description: "Do A", files: ["lib/a.ts"], ui: false, criteriaIds: ["C1"], deps: [] },
      { id: "T2", title: "B", description: "Do B", files: ["lib/new.ts"], ui: false, criteriaIds: ["C2"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "Cites a real line and a bad line", verify: "node --test a.test.mjs 'alpha' lib/a.ts:2 lib/a.ts:99" },
      { id: "C2", criterion: "Cites a missing file", verify: "node --test b.test.mjs 'beta' lib/missing.ts:1" },
    ],
    protectedPaths: ["tests", "lib/gone.ts"],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  const issues = lintRunPlan(plan, { autonomy: "supervised", knownFiles });
  assert.ok(!issues.some((issue) => issue.code === "task_file_missing"), "task files may be newly created");
  assert.ok(!issues.some((issue) => issue.message.includes("lib/new.ts")), "a new task file is allowed");
  assert.ok(issues.some((issue) => issue.code === "criterion_citation_missing" && issue.message.includes("lib/missing.ts:1")), JSON.stringify(issues));
  assert.ok(issues.some((issue) => issue.code === "criterion_citation_line" && issue.message.includes("lib/a.ts:99")), JSON.stringify(issues));
  assert.ok(!issues.some((issue) => issue.message.includes("lib/a.ts:2")), "a valid citation must pass");
  assert.ok(issues.some((issue) => issue.code === "protected_path_missing" && issue.message.includes("lib/gone.ts")), JSON.stringify(issues));
  assert.ok(!issues.some((issue) => issue.message.includes('"tests"')), "an existing protected directory passes");
});

test("plan lint allows a criterion command reading a pre-existing file another task modifies", () => {
  const plan = normalizeRunPlan(
    {
      planGeneration: 1,
      tasks: [
        { id: "T1", title: "Check", description: "Verify version", files: ["docs/page.html"], ui: false, criteriaIds: ["C1"], deps: [] },
        { id: "T2", title: "Bump", description: "Update package.json", files: ["package.json"], ui: false, criteriaIds: ["C2"], deps: ["T1"] },
      ],
      criteria: [
        { id: "C1", criterion: "Version reads", verify: "node reads package.json", command: "node package.json --check" },
        { id: "C2", criterion: "Manifest valid", verify: "parse package.json", command: "node package.json --check" },
      ],
      protectedPaths: [],
      notes: "",
      finalChecks: [],
    },
    { autonomy: "supervised" },
  );
  const issues = lintRunPlan(plan, { autonomy: "supervised", knownFiles: new Map([["package.json", 30]]) });
  assert.ok(!issues.some((issue) => issue.code === "criterion_command_unavailable"), JSON.stringify(issues));
});

test("plan lint rejects start/dev server starters as criterion commands", () => {
  for (const command of ["npm start", "pnpm run dev", "deno task serve", "python3 -m SimpleHTTPServer 8000"]) {
    const plan = normalizeRunPlan(
      {
        planGeneration: 1,
        tasks: [{ id: "T1", title: "Demo", description: "Serve demo", files: ["docs/index.html"], ui: false, criteriaIds: ["C1"], deps: [] }],
        criteria: [{ id: "C1", criterion: "Demo serves", verify: "serve manually", command }],
        protectedPaths: [],
        notes: "",
        finalChecks: [],
      },
      { autonomy: "supervised" },
    );
    const issues = lintRunPlan(plan, { autonomy: "supervised" });
    assert.ok(issues.some((issue) => issue.code === "verify_command_long_running"), `${command}: ${JSON.stringify(issues)}`);
  }
});

test("plan lint rejects long-running server commands and criteria that need a later task's file", () => {
  const plan = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "Page", description: "Build the page", files: ["docs/index.html"], ui: true, criteriaIds: ["C1", "C2"], deps: [] },
      { id: "T2", title: "Checker", description: "Write the checker", files: ["docs/site-check.mjs"], ui: false, criteriaIds: ["C3"], deps: ["T1"] },
    ],
    criteria: [
      { id: "C1", criterion: "Demos work", verify: "Serve docs and click the demos", command: "python3 -m http.server 4173 --directory docs" },
      { id: "C2", criterion: "Checker passes", verify: "node docs/site-check.mjs --case=static exits 0", command: "node docs/site-check.mjs --case=static" },
      { id: "C3", criterion: "Checker runs", verify: "node docs/site-check.mjs --case=all exits 0", command: "node docs/site-check.mjs --case=all" },
    ],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  const issues = lintRunPlan(plan, { autonomy: "supervised" });
  assert.ok(issues.some((issue) => issue.code === "verify_command_long_running" && issue.message.includes("C1")), JSON.stringify(issues));
  assert.ok(
    issues.some((issue) => issue.code === "criterion_command_unavailable" && issue.message.includes("C2") && issue.message.includes("T2")),
    JSON.stringify(issues),
  );
  assert.ok(!issues.some((issue) => issue.code === "criterion_command_unavailable" && issue.message.includes("C3")));
});
test("lint accepts unique citation suffixes, binary protected paths and internal table names", () => {
  const knownFiles = new Map([
    ["components/coordinator-dialogs.tsx", 20],
    ["screenshots/board.jpg", -1],
    ["server.ts", 40],
  ]);
  const plan = normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title: "Docs checker", description: "Write site-check verifying feed_entries coverage", files: ["docs/site-check.mjs"], ui: false, criteriaIds: ["C1"], deps: [] },
    ],
    criteria: [
      { id: "C1", criterion: "Tabs match", verify: "The Coordinator dialog has 2 tabs (coordinator-dialogs.tsx:3)", command: "node docs/site-check.mjs --case=tabs" },
    ],
    protectedPaths: ["screenshots"],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  const issues = lintRunPlan(plan, { autonomy: "supervised", knownFiles });
  assert.ok(!issues.some((issue) => issue.code === "criterion_citation_missing"), JSON.stringify(issues));
  assert.ok(!issues.some((issue) => issue.code === "criterion_citation_line"), JSON.stringify(issues));
  assert.ok(!issues.some((issue) => issue.code === "protected_path_missing"), JSON.stringify(issues));
  assert.ok(!issues.some((issue) => issue.code === "task_ui_flag"), JSON.stringify(issues));
});
test("lint flags ui=false on normalized UI directories and user-visible text surfaces", () => {
  const make = ({ files, title, description }) => normalizeRunPlan({
    planGeneration: 1,
    tasks: [
      { id: "T1", title, description, files, ui: false, criteriaIds: ["C1"], deps: [] },
    ],
    criteria: [{ id: "C1", criterion: "Works", verify: "node --test one.test.mjs 'alpha'" }],
    protectedPaths: [],
    notes: "",
    verifyDone: [],
    finalChecks: [],
  });
  const uiDir = make({ files: ["components/"], title: "Panel", description: "Add panel" });
  assert.ok(
    lintRunPlan(uiDir, { autonomy: "supervised" }).some((issue) => issue.code === "task_ui_flag"),
    "normalized directory path must still match as UI",
  );
  const textSurface = make({
    files: ["server.ts"],
    title: "Drift notice",
    description: "Sends a thread message when the goal drifts",
  });
  assert.ok(
    lintRunPlan(textSurface, { autonomy: "supervised" }).some((issue) => issue.code === "task_ui_flag"),
    "thread message output is a user-visible surface",
  );
});
