import test from "node:test";
import assert from "node:assert/strict";
import { buildRunPlanMarkdown, lintRunPlan, normalizeRunPlan } from "../lib/run.ts";

const task = (overrides = {}) => ({
  id: "T1",
  title: "Change one file",
  description: "Update the module",
  files: ["src/a.ts"],
  constraints: "",
  criteriaIds: ["C1"],
  ui: false,
  deps: [],
  protectedPaths: [],
  ...overrides,
});

const criterion = (overrides = {}) => ({
  id: "C1",
  criterion: "the module returns ok",
  verify: "router check",
  command: "node --test test/a.test.mjs",
  ...overrides,
});

test("plan lint flags trivial verification commands", () => {
  for (const command of ["true", ":", "exit 0", "echo ok"]) {
    const plan = normalizeRunPlan({
      tasks: [task()],
      criteria: [criterion({ command })],
      protectedPaths: [],
      verifyDone: [],
      finalChecks: [],
    });
    assert.ok(
      lintRunPlan(plan, { autonomy: "supervised" }).some((issue) => issue.code === "trivial_verify_command"),
      command,
    );
  }
  const real = normalizeRunPlan({
    tasks: [task()],
    criteria: [criterion({ command: "node --test test/a.test.mjs" })],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(real, { autonomy: "supervised" }), []);
});

test("plan lint flags verification against protected artifact directories but not protected test directories", () => {
  const artifact = normalizeRunPlan({
    tasks: [task({ criteriaIds: ["C1"] })],
    criteria: [criterion({ command: "node dist/index.js" })],
    protectedPaths: ["dist"],
    verifyDone: [],
    finalChecks: [],
  });
  const issues = lintRunPlan(artifact, { autonomy: "supervised" });
  assert.deepEqual(issues.map((issue) => issue.code), ["verify_uses_protected_artifact"]);

  const testDir = normalizeRunPlan({
    tasks: [task({ criteriaIds: ["C1"] })],
    criteria: [criterion({ command: "pytest tests" })],
    protectedPaths: ["tests"],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(testDir, { autonomy: "supervised" }), []);

  const protectedTestFile = normalizeRunPlan({
    tasks: [task({ criteriaIds: ["C1"] })],
    criteria: [criterion({ command: "node --test tests/group.test.mjs" })],
    protectedPaths: ["tests/group.test.mjs"],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(protectedTestFile, { autonomy: "supervised" }), []);
});

test("plan lint ignores build script targets and source paths with artifact-like segments", () => {
  for (const command of ["npm run build", "pnpm build", "yarn build", "make build", "cargo build"]) {
    const plan = normalizeRunPlan({
      tasks: [task()],
      criteria: [criterion()],
      protectedPaths: ["build"],
      verifyDone: [],
      finalChecks: [command],
    });
    assert.deepEqual(lintRunPlan(plan, { autonomy: "supervised" }), [], command);
  }
  const sourcePath = normalizeRunPlan({
    tasks: [task({ criteriaIds: ["C1"] })],
    criteria: [criterion({ command: "node src/bin/cli.ts" })],
    protectedPaths: ["src/bin/cli.ts"],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(sourcePath, { autonomy: "supervised" }), []);

  const chained = normalizeRunPlan({
    tasks: [task()],
    criteria: [criterion()],
    protectedPaths: ["dist"],
    verifyDone: [],
    finalChecks: ["npm run build && node dist/index.js"],
  });
  const issues = lintRunPlan(chained, { autonomy: "supervised" });
  assert.ok(issues.some((issue) => issue.code === "verify_uses_protected_artifact"));
  assert.match(issues[0].message, /remove the artifact reference/);
});

test("plan lint covers final checks and common artifact directories", () => {
  const trivialFinal = normalizeRunPlan({
    tasks: [task()],
    criteria: [criterion()],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: ["echo ok"],
  });
  assert.ok(
    lintRunPlan(trivialFinal, { autonomy: "supervised" }).some(
      (issue) => issue.code === "trivial_verify_command" && /final check/.test(issue.message),
    ),
  );

  for (const dir of ["dist", "build", "bin", "out", "target", "obj", "release"]) {
    const protectedFinal = normalizeRunPlan({
      tasks: [task()],
      criteria: [criterion()],
      protectedPaths: [dir],
      verifyDone: [],
      finalChecks: [`node ${dir}/index.js`],
    });
    assert.ok(
      lintRunPlan(protectedFinal, { autonomy: "supervised" }).some(
        (issue) => issue.code === "verify_uses_protected_artifact" && /final check/.test(issue.message),
      ),
      dir,
    );
  }
});

test("plan lint flags verification commands referencing files outside all task files", () => {
  const outside = normalizeRunPlan({
    tasks: [task()],
    criteria: [criterion({ command: "node src/b.ts" })],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  });
  assert.ok(
    lintRunPlan(outside, { autonomy: "supervised" }).some(
      (issue) => issue.code === "verify_file_outside_task_files" && issue.message.includes("src/b.ts"),
    ),
  );
  const covered = normalizeRunPlan({
    tasks: [task({ files: ["src/"] })],
    criteria: [criterion({ command: "node src/b.ts" })],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(covered, { autonomy: "supervised" }), []);
  const testPath = normalizeRunPlan({
    tasks: [task()],
    criteria: [criterion({ command: "node --test tests/group.test.mjs" })],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(testPath, { autonomy: "supervised" }), []);
  const configOnly = normalizeRunPlan({
    tasks: [task()],
    criteria: [criterion({ command: "tsc -p tsconfig.json" })],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(configOnly, { autonomy: "supervised" }), []);
  const noDeclaredFiles = normalizeRunPlan({
    tasks: [task({ files: [] })],
    criteria: [criterion({ command: "node scripts/verify.mjs" })],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  });
  assert.deepEqual(lintRunPlan(noDeclaredFiles, { autonomy: "supervised" }), []);
});

test("plan markdown renders project rules when provided", () => {
  const plan = normalizeRunPlan({
    tasks: [task()],
    criteria: [criterion()],
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  });
  const markdown = buildRunPlanMarkdown({
    objective: "Do it",
    doneWhen: "",
    limits: "",
    definitionOfDone: "",
    plan,
    projectRules: [
      {
        id: "r1",
        type: "constraint",
        label: "Docs",
        text: "Update README when flags change",
        scope: { kind: "always" },
        enabled: true,
        createdAt: 1,
      },
      {
        id: "r2",
        type: "check",
        label: "Types",
        command: "npm run typecheck",
        scope: { kind: "always" },
        enabled: true,
        createdAt: 1,
      },
    ],
  });
  assert.match(markdown, /## Project rules/);
  assert.match(markdown, /Update README when flags change/);
  assert.match(markdown, /check: `npm run typecheck`/);
});
