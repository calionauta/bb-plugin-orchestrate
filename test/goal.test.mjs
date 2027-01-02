import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { setBbCliRunnerForTests } from "../lib/bb-cli.ts";
import plugin, { setPlanningPollIntervalForTests } from "../server.ts";
import {
  DEFAULT_DEFINITION_OF_DONE,
  DEFAULT_GOAL_PLANNER_PROMPT,
  DEFAULT_GOAL_RETRY_PROMPT,
  DEFAULT_GOAL_WORKER_PROMPT,
  DEFAULT_KANVAS_CARD_PROMPT,
  GOAL_PLANNER_PLACEHOLDERS,
  GOAL_RETRY_PLACEHOLDERS,
  GOAL_WORKER_PLACEHOLDERS,
  KANVAS_CARD_PLACEHOLDERS,
  promptTemplateIssues,
  renderPromptTemplate,
} from "../lib/prompts.ts";
import { CONFIG_DEFAULTS, configWithDefaults } from "../lib/config.ts";
import {
  goalAcceptanceIsStale,
  goalAcceptanceReasons,
  goalIsWorking,
  goalReadyCard,
  goalSummary,
  goalView,
  mergeReviewBacklog,
  normalizeProtectedPath,
  serializeBoard,
} from "../lib/goal.ts";
import {
  parseWorktreeSnapshot,
  worktreeSnapshotCommand,
} from "../lib/review.ts";
import { buildRunPlanMarkdown, goalPacketToPlan } from "../lib/run.ts";
import {
  GIT_BASELINE_COMMAND,
  GIT_CURRENT_BRANCH_COMMAND,
  GIT_STATUS_COMMAND,
  GIT_STATUS_MARKER,
  gitBranchAheadCommand,
  gitBranchChangedPathsCommand,
  gitBranchCommand,
  gitBranchName,
  gitCheckoutCommand,
  gitCommitCommand,
  gitCommitMessage,
  gitDeleteBranchCommand,
  gitPathsMatchRefCommand,
  gitPushCommand,
  gitRemoteDefaultBranchCommand,
  shellQuote,
} from "../lib/git-policy.ts";
import { worktreeNodeModulesLinkCommand } from "../lib/goal-workspace.ts";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label = "condition", timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function packet(goalId, cards, extra = {}) {
  return { goalId, cards: cards.map((card) => ({ ui: false, ...card })), ...extra };
}

async function approveGoalRpc(harness, projectId = "p1") {
  const current = (await harness.behavior.callRpc("goal_get", { projectId })).goal;
  return harness.behavior.callRpc("goal_approve", {
    projectId,
    planVersion: current.planVersion,
    planGeneration: current.planGeneration,
  });
}

async function approveRun(harness, runId) {
  const current = (await harness.behavior.callRpc("run_get", { runId })).run;
  return harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: current.planVersion,
    planGeneration: current.planGeneration,
  });
}

async function submitPacket(env, plannerThreadId, goalId, cards, extra = {}) {
  const res = await env.harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, cards, extra),
    { threadId: plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  return JSON.parse(res);
}

async function waitForWorker(harness, runId, threadId) {
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return (
      res.run.currentWorkerThreadId === threadId &&
      res.run.cards.some((card) => card.status === "running")
    );
  }, `worker ${threadId} bound`);
}

async function recordRunReview(harness, ctx, runId, threadId, taskKey = "T1", extra = {}) {
  const raw = await harness.behavior.callAgentTool(
    "orchestrate_run_review",
    {
      runId,
      taskKey,
      verdict: "passed",
      summary: "Fresh review passed.",
      citations: ["src/a.ts:1"],
      lenses: [
        { lens: "correctness", findings: 0, unverified: [] },
        { lens: "standards", findings: 0, unverified: [] },
        ...(extra.ui === true ? [{ lens: "ui", findings: 0, unverified: [] }] : []),
      ],
      ...extra,
    },
    { ...ctx, threadId },
  );
  return JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
}

async function patchConfig(harness, patch) {
  const resets = Object.entries(patch).filter(([, value]) => value === null).map(([key]) => key);
  const values = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null));
  if (resets.length > 0) await harness.behavior.callRpc("config_reset", { keys: resets });
  if (Object.keys(values).length === 0) return;
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  return harness.behavior.callRpc("config_save", { values: { ...current, ...values } });
}

test("goal packets project into the unified RunPlan and validate like Runs", () => {
  assert.throws(() => normalizeProtectedPath("/etc/passwd"), /relative to the project root/);
  assert.throws(() => normalizeProtectedPath("../secret"), /must not leave the project root/);
  assert.throws(() => normalizeProtectedPath("tests/*.py"), /explicit path/);
  assert.equal(normalizeProtectedPath("tests/"), "tests", "a trailing slash on a directory is normalized away");
  assert.throws(() => normalizeProtectedPath("tests//a.py"), /normalized file path/);
  assert.throws(() => normalizeProtectedPath("tests/./a.py"), /normalized file path/);
  assert.equal(normalizeProtectedPath("./tests/test_a.py"), "tests/test_a.py");

  const minimal = {
    key: "a",
    title: "A",
    desc: "Do A",
    deps: [],
    doneWhen: "check-a",
  };
  const project = (packet) =>
    goalPacketToPlan({ packet, doneWhen: "", planGeneration: 1 });
  assert.throws(
    () => project({ notes: "", cards: [minimal, { ...minimal, deps: ["a"] }], protectedPaths: [], verifyDone: [] }),
    /duplicate task id/,
  );
  assert.throws(
    () =>
      project({
        notes: "",
        cards: [
          { ...minimal, key: "a", deps: ["b"] },
          { ...minimal, key: "b", title: "B", deps: ["a"], doneWhen: "check-b" },
        ],
        protectedPaths: [],
        verifyDone: [],
      }),
    /dependency cycle/,
  );
  assert.throws(
    () =>
      project({
        notes: "",
        cards: [{ ...minimal, deps: ["ghost"] }],
        protectedPaths: [],
        verifyDone: [],
      }),
    /depends on unknown task "ghost"/,
  );
  assert.throws(
    () => project({ notes: "", cards: [{ ...minimal, doneWhen: "  " }], protectedPaths: [], verifyDone: [] }),
    /no Done when command/,
  );
  assert.deepEqual(
    project({ notes: "", cards: [minimal], protectedPaths: ["tests/"], verifyDone: [] }).protectedPaths,
    ["tests"],
    "a trailing slash on a protected directory is normalized away",
  );
  assert.throws(
    () => project({ notes: "", cards: [minimal], protectedPaths: ["../escape"], verifyDone: [] }),
    /must not leave the project root/,
  );

  const plan = goalPacketToPlan({
    packet: {
      notes: " be careful ",
      cards: [
        minimal,
        { ...minimal, key: "b", title: "B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
      ],
      protectedPaths: ["./tests/test_a.py", "tests/test_a.py"],
      verifyDone: ["check-final"],
    },
    doneWhen: "check-done",
    planGeneration: 1,
  });
  assert.deepEqual(plan.protectedPaths, ["tests/test_a.py"]);
  assert.deepEqual(plan.criteria.map((c) => [c.id, c.command]), [["c-a", "check-a"], ["c-b", "check-b"]]);
  assert.equal(plan.tasks[0].criteriaIds[0], "c-a");
  assert.deepEqual(plan.finalChecks, ["check-done", "check-final"]);
  const markdown = buildRunPlanMarkdown({
    objective: "Ship it",
    doneWhen: "",
    limits: "No new deps",
    definitionOfDone: DEFAULT_DEFINITION_OF_DONE,
    plan,
    reviewPolicy: "commands-only",
    label: "Goal",
  });
  assert.match(markdown, /# Goal: Ship it/);
  assert.match(markdown, /\*\*Review policy:\*\* commands-only/);
  assert.match(markdown, /```mermaid[\s\S]*flowchart/);
  assert.match(markdown, /check-b/);
  assert.match(markdown, /No new deps/);

  const cards = plan.tasks.map((task, index) => ({
    key: task.id,
    title: task.title,
    desc: task.description,
    deps: [...task.deps],
    doneWhen: index === 0 ? "check-a" : "check-b",
    id: `SI-0${index + 1}`,
    status: "pending",
    attempts: 0,
    threadId: null,
    lastError: null,
    evidence: null,
    commands: [index === 0 ? "check-a" : "check-b"],
    criteriaIds: [...task.criteriaIds],
    proof: "observed",
  }));
  const goal = {
    id: "goal-1",
    projectId: "p1",
    location: { hostId: "h1", rootPath: "/repo", path: "/repo/kanvas.json" },
    objective: "Ship it",
    doneWhen: "check-done",
    limits: "",
    definitionOfDone: DEFAULT_DEFINITION_OF_DONE,
    status: "running",
    error: null,
    createdAt: 1,
    updatedAt: 1,
    originThreadId: null,
    plannerThreadId: null,
    plannerFeedback: null,
    packet: null,
    planMarkdown: markdown,
    plan,
    cards,
    protectedFiles: [],
    finalChecks: ["check-done", "check-final"],
    currentWorkerThreadId: null,
    origin: { kind: "board" },
    reviewPolicy: "commands-only",
    lane: "full",
    autonomy: "auto",
    planGeneration: 1,
    planVersion: null,
    approval: null,
    provenance: { config: { source: "default" } },
    boardError: null,
  };
  assert.deepEqual(goalAcceptanceReasons(goal), []);
  assert.equal(goalReadyCard(goal).key, "a");
  assert.deepEqual(goalView(goal).progress, { total: 2, pending: 2, running: 0, green: 0, blocked: 0 });
});

test("goalAcceptanceReasons gates only auto Goals with residual risk and stale acceptance fails closed", () => {
  const base = {
    id: "goal-1",
    projectId: "p1",
    objective: "Ship",
    doneWhen: "",
    limits: "",
    definitionOfDone: "d",
    status: "awaiting_acceptance",
    error: null,
    plannerThreadId: null,
    planMarkdown: null,
    plan: null,
    previousPlanMarkdown: null,
    plannerFeedback: null,
    packet: null,
    cards: [],
    protectedFiles: [],
    finalChecks: [],
    finalCheckAttempts: [],
    baselineRefreshNotice: null,
    fixThreads: [],
    currentWorkerThreadId: null,
    origin: { kind: "board" },
    reviewPolicy: "lenses",
    lane: "full",
    autonomy: "auto",
    planGeneration: 1,
    planVersion: null,
    approval: null,
    provenance: { config: { source: "default" } },
    boardError: null,
  };
  assert.deepEqual(goalAcceptanceReasons(base), [], "clean lenses without findings complete directly");
  const finding = { lens: "ui", severity: "medium", file: "src/a.ts", summary: "Spacing polish" };
  const gated = { ...base, cards: [{ review: { backlog: [finding] } }] };
  assert.deepEqual(goalAcceptanceReasons(gated), [
    "Independent review lenses left 1 non-blocking finding pending your decision",
  ]);
  assert.deepEqual(goalAcceptanceReasons({ ...gated, autonomy: "supervised" }), [], "supervised gates per card");
  assert.deepEqual(goalAcceptanceReasons({ ...base, reviewPolicy: "commands-only", baselineRefreshNotice: { at: 1, files: ["a"] } }), [
    "Protected baseline files changed during the run",
  ]);
  assert.deepEqual(
    goalAcceptanceReasons({
      ...base,
      acceptance: { state: "changes_requested", requestedAt: 1, decidedAt: 2, comment: "fix", finalCheckAt: 5, reasons: [] },
    }),
    ["You sent this result back for changes"],
  );
  const pending = { state: "pending", requestedAt: 1, decidedAt: null, comment: null, finalCheckAt: 10, reasons: [] };
  assert.equal(
    goalAcceptanceIsStale({ finalCheckAttempts: [{ at: 9, ok: false }, { at: 10, ok: true }] }, pending),
    false,
  );
  assert.equal(
    goalAcceptanceIsStale({ finalCheckAttempts: [{ at: 10, ok: true }, { at: 11, ok: true }] }, pending),
    true,
  );
  assert.equal(goalAcceptanceIsStale({ finalCheckAttempts: [] }, pending), true);
});

test("goalSummary reports blocked cards only while the run is actionable", () => {
  const base = {
    id: "goal-1",
    projectId: "p1",
    objective: "Ship",
    doneWhen: "",
    limits: "",
    definitionOfDone: "d",
    status: "blocked",
    error: null,
    plannerThreadId: null,
    planMarkdown: null,
    plan: null,
    origin: { kind: "board" },
    createdAt: 1,
    updatedAt: 1,
    cards: [
      {
        key: "a",
        title: "Card A",
        desc: "Do A",
        deps: [],
        doneWhen: "check-a",
        id: "S-01",
        status: "blocked",
        attempts: 2,
        threadId: null,
        lastError: "check-a failed",
        evidence: null,
      },
    ],
  };
  assert.match(goalSummary(base), /1 blocked/);
  assert.doesNotMatch(goalSummary({ ...base, status: "cancelled" }), /blocked/);
  assert.doesNotMatch(goalSummary({ ...base, status: "complete" }), /blocked/);
});

test("goalIsWorking is true only while running or a worker card runs", () => {
  const card = (status) => ({ status });
  assert.equal(goalIsWorking({ status: "queued", cards: [] }), false);
  assert.equal(goalIsWorking({ status: "planning", cards: [] }), false);
  assert.equal(goalIsWorking({ status: "running", cards: [card("pending")] }), true);
  assert.equal(goalIsWorking({ status: "awaiting_review", cards: [card("running")] }), true);
  assert.equal(goalIsWorking({ status: "awaiting_approval", cards: [card("awaiting_review")] }), false);
  assert.equal(goalIsWorking({ status: "paused", cards: [card("pending")] }), false);
});

test("serializeBoard follows the canonical Kanvas format", () => {
  const board = {
    kanvas: 99,
    title: "Demo",
    groups: [{ id: "G", name: "Group", note: "" }],
    tasks: [
      {
        id: "G-01",
        title: "Task",
        state: "todo",
        group: "G",
        deps: ["G-00", "G-02"],
        yolo: undefined,
        at: "2026-01-01T00:00:00Z",
        by: "human",
        desc: "Check",
        notes: [{ at: "2026-01-01T00:00:00Z", by: "agent", text: "ok", edited: "" }],
      },
    ],
    custom: "kept",
  };
  const text = serializeBoard(board);
  assert.match(text, /"deps": \["G-00", "G-02"\],/);
  assert.match(text, /"notes": \[\s*\{/);
  assert.match(text, /"kanvas": 1/);
  assert.match(text, /"custom": "kept"/);
  assert.doesNotMatch(text, /"yolo"/);
  assert.doesNotMatch(text, /"edited"/);
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed.groups, [{ id: "G", name: "Group", note: "" }]);
  assert.equal(parsed.tasks[0].notes[0].text, "ok");
  assert.equal(parsed.tasks[0].notes[0].edited, undefined);

  const compact = {
    kanvas: 1,
    title: "Demo",
    groups: [],
    tasks: [
      { id: "X-1", title: "X", state: "todo", deps: [], group: "X", at: "t", by: "human", desc: "d", notes: [] },
    ],
  };
  const compactText = serializeBoard(compact);
  assert.doesNotMatch(compactText, /"deps"/, "empty optional arrays are omitted");
  assert.doesNotMatch(compactText, /"notes"/, "empty optional arrays are omitted");
  assert.ok(compactText.endsWith("\n"));
});

async function setup({
  board = { kanvas: 1, title: "Repo", groups: [], tasks: [] },
  files: initialFiles = {},
  settings: extraSettings = {},
  rootPath = "/repo",
  workspacePath = rootPath,
  workspacePaths = null,
  workspaceCreateError = null,
} = {}) {
  const spawnCalls = [];
  const sendCalls = [];
  const stopCalls = [];
  const threadArchives = [];
  const commands = [];
  const commandQueues = new Map();
  const threadMetadata = new Map();
  const files = new Map(Object.entries(initialFiles));
  const hooks = {
    beforeSpawn: null,
    failSpawn: null,
    beforeSend: null,
    beforeTerminalCommand: null,
    stopStuck: null,
    threadStates: new Map(),
    readFailures: new Map(),
    boardWriteConflicts: 0,
    removeFailures: new Set(),
    workspaceThreads: [],
  };
  if (board !== null) files.set(`${rootPath}/kanvas.json`, JSON.stringify(board, null, 2) + "\n");
  let nextThread = 0;
  let nextEnvironment = 0;
  const environmentCalls = [];
  const environmentDeletes = [];
  const terminals = new Map();

  const queueCommand = (command, ...results) => {
    const queue = commandQueues.get(command) ?? [];
    queue.push(...results);
    commandQueues.set(command, queue);
  };

  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    settings: {
      watchdogEnabled: true,
      maxResumeAttempts: 2,
      resumePrompt: "Continue.",
      ...extraSettings,
    },
    sdk: {
      projects: {
        list: async () => [{ id: "p1", name: "Repo" }],
        get: async ({ projectId }) => ({
          id: projectId,
          name: `Repo ${projectId}`,
          sources: [{ hostId: "h1", path: rootPath, isDefault: true }],
        }),
      },
      files: {
        read: async ({ path }) => {
          if (hooks.readFailures.has(path)) throw new Error(hooks.readFailures.get(path));
          const prefix = path.endsWith("/") ? path : `${path}/`;
          if ([...files.keys()].some((file) => file.startsWith(prefix))) {
            throw new Error(`HTTP 400: Path is a directory, not a file: ${path}`);
          }
          const content = files.get(path);
          if (content === undefined) throw new Error(`HTTP 404: Path does not exist: ${path}`);
          return {
            content,
            contentEncoding: "utf8",
            sha256: sha(content),
            path,
            sizeBytes: content.length,
          };
        },
        write: async ({ path, content, contentEncoding, expectedSha256 }) => {
          const text =
            contentEncoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
          if (path.endsWith("/kanvas.json") && hooks.boardWriteConflicts > 0) {
            hooks.boardWriteConflicts -= 1;
            return { outcome: "conflict" };
          }
          const current = files.get(path);
          if (expectedSha256 !== undefined && (current === undefined || sha(current) !== expectedSha256)) {
            return { outcome: "conflict" };
          }
          files.set(path, text);
          return { outcome: "written", sha256: sha(text), sizeBytes: text.length };
        },
        remove: async ({ path }) => {
          if (hooks.removeFailures.has(path)) throw new Error(`cannot remove ${path}`);
          if (!files.has(path)) throw new Error(`HTTP 404: Path does not exist: ${path}`);
          files.delete(path);
          return { outcome: "removed", path };
        },
        list: async ({ path, limit }) => {
          const prefix = path.endsWith("/") ? path : `${path}/`;
          const all = [...files.keys()]
            .filter((file) => file.startsWith(prefix))
            .sort()
            .map((file) => {
              const nested = file.slice(prefix.length);
              return { name: nested.slice(nested.lastIndexOf("/") + 1), path: nested };
            });
          return { files: all.slice(0, limit ?? all.length), truncated: all.length > (limit ?? all.length) };
        },
      },
      threads: {
        list: async (args) => (args?.environmentId ? hooks.workspaceThreads : [{ id: "th_board" }]),
        archive: async (args) => {
          threadArchives.push(args);
          return {};
        },
        spawn: async (args) => {
          spawnCalls.push(args);
          const id = `th_${++nextThread}`;
          if (hooks.beforeSpawn !== null) await hooks.beforeSpawn({ args, id });
          if (hooks.failSpawn !== null && hooks.failSpawn(args)) throw new Error("spawn refused by test hook");
          if (args.pluginMetadata !== undefined) threadMetadata.set(id, { ...args.pluginMetadata });
          return makeThreadResponse({ id, providerId: "pi" });
        },
        send: async (args) => {
          if (hooks.beforeSend !== null) await hooks.beforeSend(args);
          sendCalls.push(args);
          return {};
        },
        stop: async (args) => {
          stopCalls.push(args);
          if (hooks.stopStuck !== null) await hooks.stopStuck(args);
          return makeThreadResponse({ id: args.threadId, providerId: "pi" });
        },
        get: async ({ threadId }) => {
          const override = hooks.threadStates.get(threadId);
          if (override === "throw") throw new Error("thread not found");
          return makeThreadResponse({ id: threadId, providerId: "pi", ...(override ?? {}) });
        },
        getPluginMetadata: async ({ threadId }) => {
          return threadMetadata.get(threadId) ?? {};
        },
        updatePluginMetadata: async ({ threadId, set }) => {
          const next = { ...(threadMetadata.get(threadId) ?? {}), ...(set ?? {}) };
          threadMetadata.set(threadId, next);
          return next;
        },
      },
      environments: {
        experimental_create: async (args) => {
          environmentCalls.push(args);
          if (workspaceCreateError !== null) throw new Error(workspaceCreateError);
          const envPath = workspacePaths?.[nextEnvironment] ?? workspacePath;
          return {
            id: `env_${++nextEnvironment}`,
            projectId: args.projectId,
            hostId: args.hostId ?? "h1",
            path: envPath,
            branchName: `bb/test-${nextEnvironment}`,
            status: "ready",
            heldBy: "user",
          };
        },
        delete: async (args) => {
          environmentDeletes.push(args);
          return {};
        },
      },
      providers: {
        list: async () => [{ id: "pi" }],
        models: async () => ({
          models: [{ model: "harness-coding", isDefault: true, defaultReasoningEffort: "medium" }],
        }),
      },
      system: {
        config: async () => ({ primaryHostId: "h1" }),
      },
      terminals: {
        create: async ({ start, scope, title }) => {
          if (hooks.beforeTerminalCommand !== null) {
            await hooks.beforeTerminalCommand({ command: start.command, cwd: scope.cwd, hostId: scope.hostId });
          }
          commands.push({ command: start.command, cwd: scope.cwd, hostId: scope.hostId, title });
          const queue = commandQueues.get(start.command) ?? [];
          const result = queue.length > 0 ? queue.shift() : { exitCode: 0, output: "ok" };
          const session = {
            id: `term_${terminals.size + 1}`,
            status: "exited",
            exitCode: result.exitCode,
            closeReason: "process-exit",
            cols: 200,
            rows: 50,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            hostId: scope.hostId,
            initialCwd: scope.cwd,
            threadId: null,
            environmentId: null,
            lastUserInputAt: null,
            title: title ?? "",
          };
          terminals.set(session.id, { session, output: result.output });
          return session;
        },
        get: async ({ terminalId }) => terminals.get(terminalId).session,
        output: async ({ terminalId }) => {
          const entry = terminals.get(terminalId);
          return {
            chunks: [{ seq: 1, dataBase64: Buffer.from(entry.output).toString("base64") }],
            nextSeq: 2,
            status: entry.session.status,
            exitCode: entry.session.exitCode,
            closeReason: entry.session.closeReason,
            truncated: false,
          };
        },
        close: async ({ terminalId }) => {
          terminals.delete(terminalId);
          return {};
        },
      },
    },
  });
  await plugin(bb);
  {
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    const { decisionApiKey, ...values } = extraSettings ?? {};
    await harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        freshWorkerContext: false,
        // Integration tests exercise the pre-routing two-round workflow unless overridden.
        reviewRoundCap: 2,
        // Most integration tests exercise card execution without the review handoff;
        // the review workflow suites opt into runReviewPolicy: "lenses" explicitly.
        goalReviewPolicy: "commands-only",
        runReviewPolicy: "commands-only",
        ...values,
      },
      ...(decisionApiKey === undefined ? {} : { apiKey: decisionApiKey }),
    });
  }
  await harness.behavior.callRpc("roles_save", {
    roles: [
      {
        name: "plan",
        providerId: "pi",
        model: "harness-coding",
        reasoningLevel: "medium",
        instructions: "Plan it.",
      },
      {
        name: "worker",
        providerId: "pi",
        model: "harness-coding",
        reasoningLevel: "medium",
        instructions: "Work it.",
      },
      ...(extraSettings?.freshWorkerContext === true
        ? [
            {
              name: "review",
              providerId: "pi",
              model: "harness-coding",
              reasoningLevel: "medium",
              instructions: "Review it.",
            },
          ]
        : []),
    ],
  });
  await harness.behavior.callRpc("stages_save", {
    bindings: [
      { stage: "plan", role: "plan" },
      { stage: "worker", role: "worker" },
      { stage: "coordinator", role: "worker" },
      ...(extraSettings?.freshWorkerContext === true ? [{ stage: "review", role: "review" }] : []),
    ],
  });
  const settle = (threadId, outcome = "completed", extra = {}) =>
    harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome,
      thread: makeThreadResponse({ id: threadId }),
      ...extra,
    });
  const boardTasks = () => JSON.parse(files.get(`${rootPath}/kanvas.json`)).tasks;
  const boardGroups = () => JSON.parse(files.get(`${rootPath}/kanvas.json`)).groups;
  return {
    harness,
    api: bb,
    files,
    hooks,
    environmentCalls,
    environmentDeletes,
    spawnCalls,
    sendCalls,
    stopCalls,
    threadArchives,
    commands,
    queueCommand,
    settle,
    boardTasks,
    boardGroups,
  };
}

async function openGoalWithPacket(env, { objective = "Goal", doneWhen, cards, protectedPaths, verifyDone } = {}) {
  const created = await env.harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective,
    ...(doneWhen === undefined ? {} : { doneWhen }),
  });
  const goalId = created.goal.id;
  const planner = created.goal.plannerThreadId;
  const extra = {};
  if (protectedPaths !== undefined) extra.protectedPaths = protectedPaths;
  if (verifyDone !== undefined) extra.verifyDone = verifyDone;
  const res = await env.harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, cards ?? [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }], extra),
    { threadId: planner, projectId: "p1", signal: new AbortController().signal },
  );
  return { goalId, planner, created, submitted: JSON.parse(res) };
}

test("orchestrate_run resolves a project name to the project id and rejects unknown projects with the known list", async () => {
  const { harness } = await setup();
  const ctx = { threadId: "thr_name", projectId: "p1", signal: new AbortController().signal };
  const raw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Resolve project by name", lane: "lite", autonomy: "supervised", projectId: "Repo" },
    ctx,
  );
  const created = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  assert.equal(created.run.projectId, "p1");

  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_run",
      { objective: "Unknown project", lane: "lite", autonomy: "supervised", projectId: "no-such-project" },
      ctx,
    ),
    /Project no-such-project was not found\. Known projects: Repo \(p1\)/,
  );
  await harness.lifecycle.dispose();
});

test("goal happy path: plan, approve, sequential verified cards, regression check, final check", async () => {
  const env = await setup({ files: { "/repo/tests/test_a.py": "baseline a\n" } });
  const { harness, spawnCalls, commands, queueCommand, settle, boardTasks, boardGroups } = env;
  await patchConfig(harness, { goalWorktreeEnabled: true });

  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Ship feature X",
    doneWhen: "check-final",
  });
  const goalId = created.goal.id;
  assert.equal(created.goal.status, "planning");
  assert.equal((await harness.behavior.callRpc("needs_badge", { fresh: true })).working, false);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].pluginMetadata.orchestrateRole, "plan");
  assert.equal(spawnCalls[0].pluginMetadata.orchestrateGoalId, goalId);
  assert.match(spawnCalls[0].prompt, /orchestrate_goal_packet/);
  assert.match(spawnCalls[0].prompt, /Ship feature X/);
  assert.match(spawnCalls[0].prompt, /references\/ui-review\.md/);
  assert.doesNotMatch(spawnCalls[0].prompt, /__SKILL_DIR__/);
  assert.deepEqual(spawnCalls[0].environment, {
    type: "host",
    hostId: "h1",
    workspace: { type: "unmanaged", path: "/repo" },
  });
  const plannerId = created.goal.plannerThreadId;
  assert.equal(plannerId, "th_1");

  const queuedSecond = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Another",
  });
  assert.equal(queuedSecond.goal.status, "queued");
  assert.equal(spawnCalls.length, 1);
  const withQueue = await harness.behavior.callRpc("run_get", { projectId: "p1" });
  assert.equal(withQueue.run.id, goalId);
  assert.deepEqual(withQueue.queued.map((item) => item.id), [queuedSecond.goal.id]);
  await harness.behavior.callRpc("run_clear", { runId: queuedSecond.goal.id });
  assert.equal((await harness.behavior.callRpc("run_get", { projectId: "p1" })).queued.length, 0);

  const submitted = await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(
      goalId,
      [
        { key: "a", title: "Add A", desc: "Implement A", deps: [], doneWhen: "check-a" },
        { key: "b", title: "Add B", desc: "Implement B", deps: ["a"], doneWhen: "check-b" },
      ],
      {
        notes: "Assumed no new deps",
        protectedPaths: ["tests/test_a.py"],
        verifyDone: ["check-extra"],
      },
    ),
    { threadId: plannerId, projectId: "p1", signal: new AbortController().signal },
  );
  assert.equal(JSON.parse(submitted).saved, true);

  const awaiting = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.equal(awaiting.goal.status, "awaiting_approval");
  assert.equal((await harness.behavior.callRpc("needs_badge", { fresh: true })).working, false);
  assert.match(awaiting.goal.planMarkdown, /# Goal: Ship feature X/);
  assert.match(awaiting.goal.planMarkdown, /```mermaid/);
  assert.equal(awaiting.goal.progress.total, 2);
  assert.equal(awaiting.goal.cards.length, 2);
  assert.deepEqual(boardTasks().map((task) => task.state), ["proposed", "proposed"]);
  assert.equal(boardTasks().some((task) => task.yolo === true), false, "drafts never carry yolo");

  // The planner finishing its turn after submitting the packet must not fail the goal.
  await settle(plannerId, "completed", { lastAssistantText: "Plan submitted." });
  await sleep(30);
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_approval");

  const approved = await approveGoalRpc(harness, "p1");
  assert.equal(approved.goal.status, "running");
  assert.equal((await harness.behavior.callRpc("needs_badge", { fresh: true })).working, true);
  assert.equal(approved.goal.reviewPolicy, "commands-only");
  assert.equal(approved.goal.cards.length, 2);
  const [cardA, cardB] = approved.goal.cards;
  assert.equal(cardA.id, "SFX-01");
  assert.equal(cardB.id, "SFX-02");
  assert.equal(boardGroups()[0].name, "Ship feature X");
  const boardA = boardTasks().find((task) => task.id === cardA.id);
  const boardB = boardTasks().find((task) => task.id === cardB.id);
  assert.ok(["todo", "doing"].includes(boardA.state));
  assert.equal(boardA.yolo, undefined);
  assert.equal(boardB.yolo, true);
  assert.deepEqual(boardB.deps, [cardA.id]);
  assert.equal(boardB.group, "SFX");

  await waitFor(() => spawnCalls.length === 2, "worker A spawn");
  assert.equal(boardTasks().find((task) => task.id === cardA.id).state, "doing");
  const workerA = spawnCalls[1];
  assert.equal(workerA.pluginMetadata.orchestrateRole, "worker");
  assert.equal(workerA.pluginMetadata.orchestrateGoalCard, "a");
  assert.match(workerA.prompt, /check-a/);
  assert.match(workerA.prompt, /tests\/test_a\.py/);
  assert.deepEqual(workerA.environment, {
    type: "reuse",
    environmentId: "env_1",
  });
  assert.doesNotMatch(workerA.prompt, /Review lens obligation/);
  const workerAId = "th_2";

  await settle(workerAId, "completed", { lastAssistantText: "A done" });
  await waitFor(() => commands.some((entry) => entry.command === "check-a"), "check-a command");
  assert.equal(commands[0].cwd, "/repo");
  assert.equal(commands[0].hostId, "h1");
  await waitFor(() => boardTasks().find((task) => task.id === cardA.id)?.state === "done", "board A done");
  await waitFor(() => spawnCalls.length === 3, "worker B spawn");
  const workerB = spawnCalls[2];
  assert.equal(workerB.pluginMetadata.orchestrateGoalCard, "b");
  assert.match(workerB.prompt, /check-b/);
  assert.match(workerB.prompt, /tests\/test_a\.py/);
  const workerBId = "th_3";

  await settle(workerBId, "completed", { lastAssistantText: "B done" });
  await waitFor(
    () => commands.filter((entry) => entry.command === "check-b").length === 1,
    "check-b command",
  );
  await waitFor(() => commands.some((entry) => entry.command === "check-extra"), "final check");
  assert.deepEqual(
    commands
      .map((entry) => entry.command)
      .filter((command) => command !== GIT_STATUS_COMMAND && !command.startsWith("git ") && !command.includes("@@ORCH_SNAPSHOT_BEGIN:")),
    ["check-a", "check-b", "check-a", "check-final", "check-extra"],
  );
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete");
  assert.equal(done.progress.green, 2);
  assert.equal(done.progress.total, 2);
  assert.equal(done.cards[0].status, "green");
  assert.equal(done.cards[1].status, "green");
  const finalA = boardTasks().find((task) => task.id === cardA.id);
  const finalB = boardTasks().find((task) => task.id === cardB.id);
  assert.equal(finalA.state, "done");
  assert.equal(finalB.state, "done");
  assert.match(finalB.notes.at(-1).text, /Goal verification passed/);
  assert.match(finalB.notes.at(-1).text, /check-b/);

  // Complete goal can be dismissed and a new one started.
  assert.deepEqual(await harness.behavior.callRpc("goal_clear", { projectId: "p1" }), { cleared: true });
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal, null);
  await harness.lifecycle.dispose();
});

test("goal protects files, retries twice, blocks, continues independent cards, and retries blocked", async () => {
  const env = await setup({ files: { "/repo/tests/guard.txt": "guard\n" } });
  const { harness, spawnCalls, sendCalls, commands, queueCommand, settle, files, boardTasks } = env;

  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Two independent cards",
  });
  const goalId = created.goal.id;
  const plannerId = created.goal.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      { key: "c", title: "Card C", desc: "Do C", deps: [], doneWhen: "check-c" },
      { key: "d", title: "Card D", desc: "Do D", deps: [], doneWhen: "check-d" },
    ], { protectedPaths: ["tests/guard.txt"] }),
    { threadId: plannerId, projectId: "p1", signal: new AbortController().signal },
  );
  const approved = await approveGoalRpc(harness, "p1");
  const [cardC, cardD] = approved.goal.cards;

  await waitFor(() => spawnCalls.length === 2, "worker C spawn");
  const workerC = "th_2";
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateGoalCard, "c");

  // Worker edits a protected test file: guard fails the attempt and restores the baseline.
  files.set("/repo/tests/guard.txt", "tampered\n");
  await settle(workerC, "completed", { lastAssistantText: "C claims done" });
  await waitFor(() => sendCalls.some((call) => call.threadId === workerC), "worker C retry");
  assert.equal(files.get("/repo/tests/guard.txt"), "guard\n");
  assert.equal(
    commands.filter(
      (entry) =>
        !entry.command.startsWith("git ") &&
        entry.command !== worktreeNodeModulesLinkCommand("/repo") &&
        !entry.command.includes("@@ORCH_SNAPSHOT_BEGIN:"),
    ).length,
    0,
  );
  assert.match(sendCalls.find((call) => call.threadId === workerC).input[0].text, /restored its approved baseline/);
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.cards[0].attempts, 1);

  // Second failure blocks C; the independent card D still runs.
  queueCommand("check-c", { exitCode: 1, output: "assertion failed: C" });
  await settle(workerC, "completed", { lastAssistantText: "Still not done" });
  await waitFor(() => spawnCalls.length === 3, "worker D spawn");
  assert.equal(spawnCalls[2].pluginMetadata.orchestrateGoalCard, "d");
  const workerD = "th_3";
  const afterBlock = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.equal(afterBlock.goal.cards[0].status, "blocked");
  assert.equal(afterBlock.goal.cards[0].attempts, 2);
  assert.match(afterBlock.goal.cards[0].lastError, /check-c.*exited 1/);
  const blockedAttempts = afterBlock.goal.cards[0].attemptsLog ?? [];
  assert.equal(blockedAttempts.length, 2);
  for (const attempt of blockedAttempts) assert.equal(typeof attempt.failureClass, "string");
  assert.match(blockedAttempts.at(-1).failureNote ?? "", /check-c/);
  const blockedBoardC = boardTasks().find((task) => task.id === cardC.id);
  assert.equal(blockedBoardC.state, "todo");
  assert.match(blockedBoardC.notes.at(-1).text, /Question:/);

  await settle(workerD, "completed", { lastAssistantText: "D done" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "blocked",
    "goal blocked after independent card",
  );
  assert.equal(boardTasks().find((task) => task.id === cardD.id).state, "done");
  const blockedGoal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.match(blockedGoal.error, /Card .* is blocked/);

  // Retry blocked spawns a fresh worker for C; check passes and the goal completes.
  queueCommand("check-c", { exitCode: 0, output: "C green" });
  const retried = await harness.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  assert.equal(retried.goal.status, "running");
  assert.ok(["pending", "running"].includes(retried.goal.cards[0].status));
  assert.equal(retried.goal.cards[0].attempts, 0);
  assert.deepEqual(retried.goal.cards[0].attemptsLog ?? [], []);
  assert.deepEqual(retried.goal.cards[0].teamEscalations ?? [], []);
  await waitFor(() => spawnCalls.length === 4, "worker C retry spawn");
  assert.equal(spawnCalls[3].pluginMetadata.orchestrateGoalCard, "c");
  assert.match(spawnCalls[3].prompt, /## Task contract \(runner-owned\)/);
  assert.match(spawnCalls[3].prompt, /Previous attempt\/review feedback/);
  assert.match(spawnCalls[3].prompt, /assertion failed: C/);
  const workerCRetry = "th_4";
  await settle(workerCRetry, "completed", { lastAssistantText: "C fixed" });
  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete after retry");
  assert.equal(complete.progress.green, 2);
  const retryCard = complete.cards.find((card) => card.key === "c");
  assert.equal(retryCard.attemptsLog?.length, 1);
  assert.equal(retryCard.attemptsLog?.[0]?.attempt, 1);
  assert.equal(retryCard.attemptsLog?.[0]?.outcome, "passed");
  assert.equal(boardTasks().find((task) => task.id === cardC.id).state, "done");
  assert.ok(commands.some((entry) => entry.command === "check-d"));
  await harness.lifecycle.dispose();
});

test("human marking a blocked Run card Done on Kanvas unblocks it and resumes the Run", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, queueCommand, settle, boardTasks, files } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Fix it" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const approved = await approveGoalRpc(harness, "p1");
  const cardId = approved.goal.cards[0].id;
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  const worker = "th_2";
  queueCommand("check-a", { exitCode: 1, output: "fail 1" });
  await settle(worker, "completed", { lastAssistantText: "attempt 1" });
  await waitFor(() => sendCalls.some((call) => call.threadId === worker), "retry prompt");
  queueCommand("check-a", { exitCode: 1, output: "fail 2" });
  await settle(worker, "completed", { lastAssistantText: "attempt 2" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "run blocked");
  assert.equal(blocked.cards[0].status, "blocked");

  const before = files.get("/repo/kanvas.json");
  const board = JSON.parse(before);
  const task = board.tasks.find((item) => item.id === cardId);
  assert.equal(task.state, "todo");
  task.state = "done";
  const response = await harness.fetchHttp("PUT", "/board?projectId=p1", {
    headers: { "content-type": "application/json", "if-match": sha(before) },
    body: JSON.stringify(board, null, 2) + "\n",
  });
  assert.equal(response.status, 200);

  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "run complete after board Done");
  assert.equal(complete.cards[0].status, "green");
  assert.equal(complete.progress.green, 1);
  assert.match(complete.cards[0].evidence ?? "", /Kanvas board/);
  assert.equal(boardTasks().find((item) => item.id === cardId).state, "done");
  await harness.lifecycle.dispose();
});

test("goal pause stops the worker, resume starts a fresh card attempt, stop cancels", async () => {
  const env = await setup();
  const { harness, spawnCalls, stopCalls, settle, boardTasks } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Pause me",
  });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "e", title: "Card E", desc: "Do E", deps: [], doneWhen: "check-e" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const approved = await approveGoalRpc(harness, "p1");
  const cardE = approved.goal.cards[0];
  await waitFor(() => spawnCalls.length === 2, "worker E spawn");
  const workerE = "th_2";

  const paused = await harness.behavior.callRpc("goal_pause", { projectId: "p1" });
  assert.equal(paused.goal.status, "paused");
  assert.equal(paused.goal.cards[0].status, "pending");
  assert.deepEqual(stopCalls.map((call) => call.threadId), [workerE]);
  await waitFor(() => boardTasks().find((task) => task.id === cardE.id)?.state === "todo", "board reset");

  // A late settle from the stopped worker is ignored while paused.
  await settle(workerE, "completed", { lastAssistantText: "stale" });
  await sleep(30);
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "paused");

  const resumed = await harness.behavior.callRpc("goal_resume", { projectId: "p1" });
  assert.equal(resumed.goal.status, "running");
  await waitFor(() => spawnCalls.length === 3, "worker E respawn");
  const workerE2 = "th_3";
  assert.notEqual(workerE2, workerE);
  await settle(workerE2, "completed", { lastAssistantText: "E done" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after resume",
  );

  // A blocked goal's stop + clear flow.
  const next = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Cancel me" });
  const stopped = await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  assert.equal(stopped.goal.status, "cancelled");
  assert.deepEqual(await harness.behavior.callRpc("goal_clear", { projectId: "p1" }), { cleared: true });
  assert.equal(next.goal.status, "planning");
  await harness.lifecycle.dispose();
});

test("queued Goals wait for the current Goal's setup, not for its task execution", async () => {
  const env = await setup();
  const { harness, spawnCalls, settle, boardTasks } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);

  const first = await rpc("goal_create", { projectId: "p1", objective: "First goal" });
  const second = await rpc("goal_create", { projectId: "p1", objective: "Second goal" });
  assert.equal(first.goal.status, "planning");
  assert.equal(second.goal.status, "queued", "queue mode waits while the first plan is in setup");
  assert.equal(second.goal.plannerThreadId, null);
  assert.equal(spawnCalls.length, 1);
  assert.equal((await rpc("goal_get", { projectId: "p1" })).goal.id, first.goal.id);

  const third = await rpc("goal_create", { projectId: "p1", objective: "Third goal" });
  assert.equal(third.goal.status, "queued");
  const state = await rpc("run_get", { projectId: "p1" });
  assert.deepEqual(state.queued.map((item) => item.objective), ["Second goal", "Third goal"]);

  await rpc("run_clear", { runId: third.goal.id });
  assert.deepEqual(
    (await rpc("run_get", { projectId: "p1" })).queued.map((item) => item.objective),
    ["Second goal"],
  );

  // First submits its plan: setup is still open (awaiting approval), so Second stays queued.
  await submitPacket(env, first.goal.plannerThreadId, first.goal.id, [
    { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
  ]);
  assert.equal((await rpc("run_get", { runId: second.goal.id })).run.status, "queued");
  assert.equal(spawnCalls.length, 1);

  // Approving First completes its setup: Second starts planning while First is still running its cards.
  await approveRun(harness, first.goal.id);
  await waitFor(
    async () => (await rpc("run_get", { runId: second.goal.id })).run.status === "planning",
    "queued goal promoted on approval",
  );
  assert.equal((await rpc("run_get", { runId: first.goal.id })).run.status, "running");
  assert.ok(
    spawnCalls.some(
      (call) =>
        call.pluginMetadata.orchestrateGoalId === second.goal.id &&
        call.pluginMetadata.orchestrateRole === "plan",
    ),
    "second goal planner spawned",
  );

  // A queue created while Second is in setup still waits behind it.
  const fourth = await rpc("goal_create", { projectId: "p1", objective: "Fourth goal" });
  assert.equal(fourth.goal.status, "queued");

  // Cancelling Second frees the setup slot; Fourth is promoted while First keeps running.
  await rpc("run_cancel", { runId: second.goal.id });
  await waitFor(
    async () => (await rpc("run_get", { runId: fourth.goal.id })).run.status === "planning",
    "next queued goal promoted",
  );
  assert.equal((await rpc("run_get", { runId: first.goal.id })).run.status, "running");
  assert.ok(boardTasks().every((task) => task.id !== undefined));
  const worker = await waitFor(
    async () => (await rpc("run_get", { runId: first.goal.id })).run.currentWorkerThreadId,
    "first goal worker spawned",
  );
  await settle(worker, "completed", { lastAssistantText: "A done" });
  await rpc("run_cancel", { runId: fourth.goal.id });
  await harness.lifecycle.dispose();
});

test("parallel Goals plan and approve together while cards execute one worker at a time", async () => {
  const env = await setup();
  const { harness, spawnCalls, settle } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);

  const first = await rpc("goal_create", {
    projectId: "p1",
    objective: "Parallel one",
    startMode: "parallel",
  });
  const second = await rpc("goal_create", {
    projectId: "p1",
    objective: "Parallel two",
    startMode: "parallel",
  });
  assert.equal(first.goal.status, "planning");
  assert.equal(second.goal.status, "planning");
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateGoalId, second.goal.id);

  const queued = await rpc("goal_create", { projectId: "p1", objective: "Queued behind both" });
  assert.equal(queued.goal.startMode, "queue");
  assert.equal(queued.goal.status, "queued", "queue waits for all goals still in setup");

  await submitPacket(env, first.goal.plannerThreadId, first.goal.id, [
    { key: "a", title: "A", desc: "Do A", deps: [], doneWhen: "check-a" },
  ], { verifyDone: ["check-final-one"] });
  await submitPacket(env, second.goal.plannerThreadId, second.goal.id, [
    { key: "b", title: "B", desc: "Do B", deps: [], doneWhen: "check-b" },
  ], { verifyDone: ["check-final-two"] });

  await approveRun(harness, first.goal.id);
  await approveRun(harness, second.goal.id);
  await waitFor(
    async () => (await rpc("run_get", { runId: queued.goal.id })).run.status === "planning",
    "queued goal starts planning once both setups are complete",
  );

  const activeRuns = (await rpc("run_get", { projectId: "p1" })).runs;
  assert.equal(activeRuns.filter((run) => run.id === first.goal.id || run.id === second.goal.id).length, 2);
  assert.equal(activeRuns.find((run) => run.id === queued.goal.id)?.status, "planning");

  // Both approved goals are running, but only one worker is ever in flight.
  const finished = new Set();
  const handled = new Set();
  await waitFor(async () => {
    for (const goalId of [first.goal.id, second.goal.id]) {
      const run = (await rpc("run_get", { runId: goalId })).run;
      if (run.status === "complete") finished.add(goalId);
      const worker = run.currentWorkerThreadId;
      if (
        run.status === "running" &&
        worker !== null &&
        worker !== undefined &&
        !worker.startsWith("starting:") &&
        !handled.has(`${goalId}:${worker}`)
      ) {
        const others = await Promise.all(
          [first.goal.id, second.goal.id]
            .filter((id) => id !== goalId)
            .map(async (id) => (await rpc("run_get", { runId: id })).run),
        );
        const inFlight = others.filter(
          (other) =>
            other.currentWorkerThreadId !== null &&
            other.currentWorkerThreadId !== undefined &&
            !other.currentWorkerThreadId.startsWith("starting:"),
        );
        assert.equal(inFlight.length, 0, "one worker at a time across goals");
        handled.add(`${goalId}:${worker}`);
        await settle(worker, "completed", { lastAssistantText: `${goalId} done` });
      }
    }
    return finished.size === 2;
  }, "both parallel goals complete sequentially", 8000);
  assert.equal(finished.size, 2);
  const after = await rpc("run_get", { projectId: "p1" });
  assert.deepEqual(
    new Set(after.finished.map((run) => run.id)),
    new Set([first.goal.id, second.goal.id]),
    "finished runs stay listed while the queued goal is still active",
  );
  assert.ok(after.runs.some((run) => run.id === queued.goal.id));
  await rpc("run_cancel", { runId: queued.goal.id });
  await harness.lifecycle.dispose();
});

test("goal request changes respawns the planner with feedback; planner failure fails fast", async () => {
  const env = await setup();
  const { harness, spawnCalls, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Rework the plan",
  });
  const goalId = created.goal.id;
  const firstPlanner = created.goal.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "a", title: "A", desc: "Do A", deps: [], doneWhen: "check-a" }]),
    { threadId: firstPlanner, projectId: "p1", signal: new AbortController().signal },
  );
  const requested = await harness.behavior.callRpc("goal_request_changes", {
    projectId: "p1",
    comment: "split card A into two cards",
  });
  assert.equal(requested.goal.status, "planning");
  assert.notEqual(requested.goal.plannerThreadId, firstPlanner);
  assert.equal(spawnCalls.length, 2);
  assert.match(spawnCalls[1].prompt, /split card A into two cards/);
  assert.match(spawnCalls[1].prompt, /Previous plan:/);
  assert.match(spawnCalls[1].prompt, /Do A/);

  // The old planner settling after request-changes must not affect the new planning attempt.
  await settle(firstPlanner, "completed", { lastAssistantText: "old done" });
  await sleep(20);
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "planning");

  const secondPlanner = requested.goal.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      { key: "a1", title: "A1", desc: "First half", deps: [], doneWhen: "check-a1" },
      { key: "a2", title: "A2", desc: "Second half", deps: ["a1"], doneWhen: "check-a2" },
    ]),
    { threadId: secondPlanner, projectId: "p1", signal: new AbortController().signal },
  );
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_approval");

  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });

  const failed = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Planner forgets the packet",
  });
  await settle(failed.goal.plannerThreadId, "completed", { lastAssistantText: "I have no tools" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "failed",
    "planner failure",
  );
  const failedGoal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.match(failedGoal.error, /without submitting a goal plan/);
  await harness.lifecycle.dispose();
});

test("goal create forwards starting plan text and attachments to the planner, and request changes accepts annotations and input edits", async () => {
  const env = await setup();
  const { harness, spawnCalls } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);

  await assert.rejects(
    rpc("goal_create", {
      projectId: "p1",
      objective: "Plan from spec",
      planInput: "x".repeat(20001),
    }),
  );
  await assert.rejects(
    rpc("goal_create", {
      projectId: "p1",
      objective: "Plan from spec",
      attachments: [{ name: "empty.md", content: "" }],
    }),
    /empty/i,
  );

  const planText = "# Pasted plan\n- Add the editor\n- Keep existing tests green";
  const attachment = { name: "brief.md", content: "Acceptance: inline annotations must persist." };
  const created = await rpc("goal_create", {
    projectId: "p1",
    objective: "Plan from spec",
    planInput: planText,
    attachments: [attachment],
  });
  assert.equal(created.goal.planInput, planText);
  assert.deepEqual(created.goal.attachments, [attachment]);
  assert.equal(spawnCalls.length, 1);
  assert.match(spawnCalls[0].prompt, /## Human-provided starting plan\/spec/);
  assert.match(spawnCalls[0].prompt, /- Add the editor/);
  assert.match(spawnCalls[0].prompt, /### Attached file: brief\.md/);
  assert.match(spawnCalls[0].prompt, /inline annotations must persist/);

  const goalId = created.goal.id;
  const firstPlanner = created.goal.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "a", title: "First plan step", desc: "Do A", deps: [], doneWhen: "check-a" }]),
    { threadId: firstPlanner, projectId: "p1", signal: new AbortController().signal },
  );
  const pending = (await rpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(pending.status, "awaiting_approval");
  assert.match(pending.planMarkdown, /First plan step/);

  const annotated = await rpc("goal_request_changes", {
    projectId: "p1",
    annotations: [{ quote: "First plan step", note: "split it in two" }],
  });
  assert.equal(annotated.goal.status, "planning");
  assert.notEqual(annotated.goal.plannerThreadId, firstPlanner);
  assert.match(annotated.goal.plannerFeedback, /split it in two/);
  assert.equal(spawnCalls.length, 2);
  assert.match(spawnCalls[1].prompt, /Annotations \(quoted text -> requested change\)/);
  assert.match(spawnCalls[1].prompt, /split it in two/);
  assert.match(spawnCalls[1].prompt, /Previous plan:/);
  assert.match(spawnCalls[1].prompt, /First plan step/);

  const secondPlanner = annotated.goal.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      { key: "a1", title: "Second plan part one", desc: "Do A1", deps: [], doneWhen: "check-a1" },
      { key: "a2", title: "Second plan part two", desc: "Do A2", deps: ["a1"], doneWhen: "check-a2" },
    ]),
    { threadId: secondPlanner, projectId: "p1", signal: new AbortController().signal },
  );
  await assert.rejects(
    rpc("goal_request_changes", { projectId: "p1", inputs: { objective: "x" } }),
  );
  assert.equal((await rpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_approval");

  const edited = await rpc("goal_request_changes", {
    projectId: "p1",
    inputs: {
      objective: "Reworked outcome",
      planInput: "Updated plan body",
      attachments: [{ name: "notes.txt", content: "New constraints" }],
    },
  });
  assert.equal(edited.goal.status, "planning");
  assert.equal(edited.goal.objective, "Reworked outcome");
  assert.equal(edited.goal.planInput, "Updated plan body");
  assert.deepEqual(edited.goal.attachments, [{ name: "notes.txt", content: "New constraints" }]);
  assert.match(edited.goal.plannerFeedback, /updated the Goal inputs/);
  assert.equal(spawnCalls.length, 3);
  assert.match(spawnCalls[2].prompt, /Reworked outcome/);
  assert.match(spawnCalls[2].prompt, /Updated plan body/);
  assert.match(spawnCalls[2].prompt, /### Attached file: notes\.txt/);
  assert.match(spawnCalls[2].prompt, /New constraints/);
  assert.match(spawnCalls[2].prompt, /Previous plan:/);
  assert.match(spawnCalls[2].prompt, /Second plan part one/);
  await harness.lifecycle.dispose();
});

test("goal CLI forwards --planInput and repeatable --attachment files to the planner", async () => {
  const env = await setup();
  const { harness, spawnCalls } = env;
  const dir = mkdtempSync(join(tmpdir(), "orch-goal-cli-"));
  const first = join(dir, "first.md");
  const second = join(dir, "second.md");
  writeFileSync(first, "First attached plan");
  writeFileSync(second, "Second attached plan");
  try {
    const created = await harness.behavior.runCli(
      [
        "goal",
        "CLI plan inputs",
        "--project",
        "p1",
        "--planInput",
        "Pasted starting text",
        "--attachment",
        first,
        "--attachment",
        second,
        "--json",
      ],
      { projectId: "p1" },
    );
    assert.equal(created.exitCode, 0, created.stderr);
    const view = JSON.parse(created.stdout);
    assert.equal(view.planInput, "Pasted starting text");
    assert.deepEqual(
      view.attachments.map((item) => item.name),
      ["first.md", "second.md"],
    );
    assert.match(spawnCalls[0].prompt, /Pasted starting text/);
    assert.match(spawnCalls[0].prompt, /First attached plan/);
    assert.match(spawnCalls[0].prompt, /Second attached plan/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await harness.lifecycle.dispose();
  }
});

test("thread-origin Run request changes sends annotations and input edits back to the origin thread", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const ctx = { threadId: "thr_origin", projectId: "p1", signal: new AbortController().signal };

  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    {
      objective: "Thread outcome",
      planInput: "Original starting plan",
      attachments: [{ name: "initial.md", content: "Initial brief" }],
      lane: "full",
      autonomy: "supervised",
    },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  assert.equal(created.run.planInput, "Original starting plan");
  assert.deepEqual(created.run.attachments, [{ name: "initial.md", content: "Initial brief" }]);

  const plan = {
    planGeneration: 1,
    lane: "full",
    tasks: [
      {
        id: "T1",
        title: "Verify only task",
        description: "Change the behavior",
        files: [],
        constraints: "keep it small",
        criteriaIds: ["C1"],
        ui: false,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Behavior works", verify: "run check-a", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
    notes: "first plan",
  };
  await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, ctx);
  assert.equal((await rpc("run_get", { runId })).run.status, "awaiting_approval");

  const annotated = await rpc("run_request_changes", {
    runId,
    annotations: [{ quote: "Verify only task", note: "split the task" }],
  });
  assert.equal(annotated.run.status, "planning");
  assert.equal(annotated.run.planGeneration, 2);
  assert.equal(annotated.run.planInput, "Original starting plan");
  assert.match(annotated.run.plannerFeedback, /split the task/);
  assert.match(annotated.run.previousPlanMarkdown, /Verify only task/);
  assert.equal(spawnCalls.length, 0);
  const notice1 = await waitFor(
    () =>
      sendCalls.find(
        (call) =>
          call.threadId === "thr_origin" &&
          call.input[0].text.includes("the human requested changes"),
      ),
    "annotation notice to origin thread",
  ).then((call) => call.input[0].text);
  assert.match(notice1, /plannerFeedback/);
  assert.match(notice1, /previousPlanMarkdown/);
  assert.match(notice1, /planGeneration 2/);
  assert.match(notice1, /split the task/);

  const plan2 = {
    ...plan,
    planGeneration: 2,
    tasks: [{ ...plan.tasks[0], title: "Second verify task" }],
    notes: "second plan",
  };
  await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan2 }, ctx);
  assert.equal((await rpc("run_get", { runId })).run.status, "awaiting_approval");

  await assert.rejects(
    rpc("run_request_changes", {
      runId,
      inputs: { planInput: "x".repeat(20001) },
    }),
  );
  await assert.rejects(rpc("run_request_changes", { runId, inputs: {} }));
  assert.equal((await rpc("run_get", { runId })).run.status, "awaiting_approval");

  const edited = await rpc("run_request_changes", {
    runId,
    inputs: {
      objective: "Edited thread outcome",
      planInput: "Revised starting plan",
      attachments: [{ name: "revision.md", content: "Updated spec" }],
    },
  });
  assert.equal(edited.run.status, "planning");
  assert.equal(edited.run.planGeneration, 3);
  assert.equal(edited.run.objective, "Edited thread outcome");
  assert.equal(edited.run.planInput, "Revised starting plan");
  assert.deepEqual(edited.run.attachments, [{ name: "revision.md", content: "Updated spec" }]);
  assert.match(edited.run.plannerFeedback, /updated the Run inputs/);
  assert.match(edited.run.previousPlanMarkdown, /Second verify task/);
  const notice2 = await waitFor(
    () =>
      sendCalls.find(
        (call) =>
          call.threadId === "thr_origin" &&
          call.input[0].text.includes("updated the Run inputs") &&
          call.input[0].text.includes("planGeneration 3"),
      ),
    "input edit notice to origin thread",
  ).then((call) => call.input[0].text);
  assert.match(notice2, /planInput\/attachments/);
  assert.equal(spawnCalls.length, 0);

  const plan3 = { ...plan, planGeneration: 3, notes: "third plan" };
  await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan3 }, ctx);
  const finalView = (await rpc("run_get", { runId })).run;
  assert.equal(finalView.status, "awaiting_approval");
  assert.equal(finalView.objective, "Edited thread outcome");
  await harness.lifecycle.dispose();
});

test("goal_run_card refuses unknown packet tools from non-planner threads and creates a board when missing", async () => {
  const env = await setup({ board: null });
  const { harness, files } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Fresh board goal",
  });
  assert.ok(files.get("/repo/kanvas.json"));
  assert.equal(JSON.parse(files.get("/repo/kanvas.json")).groups.length, 0);
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_goal_packet",
      packet(created.goal.id, [{ key: "a", title: "A", desc: "Do A", deps: [], doneWhen: "check-a" }]),
      { threadId: "th_other", projectId: "p1", signal: new AbortController().signal },
    ),
    /current planner thread/,
  );
  await harness.lifecycle.dispose();
});

test("goal reload recovery auto-resumes a running worker interrupted by the plugin restart", async () => {
  const env = await setup();
  const { harness, spawnCalls, stopCalls, settle, boardTasks } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Survive reload" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "r", title: "Card R", desc: "Do R", deps: [], doneWhen: "check-r" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const approved = await approveGoalRpc(harness, "p1");
  const cardId = approved.goal.cards[0].id;
  await waitFor(() => spawnCalls.length === 2, "worker spawn before reload");
  const staleWorker = "th_2";

  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  await waitFor(() => spawnCalls.length === 3, "worker respawns automatically after reload");
  const recovered = await reloaded.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.equal(recovered.goal.status, "running");
  assert.equal(recovered.goal.error, null);
  assert.ok(stopCalls.some((call) => call.threadId === staleWorker));
  await waitFor(
    () => boardTasks().find((task) => task.id === cardId).state === "doing",
    "replacement worker takes over the card",
  );
  await reloaded.behavior.emitThreadEvent("experimental_thread.settled", {
    outcome: "completed",
    thread: makeThreadResponse({ id: "th_3" }),
    lastAssistantText: "R done",
  });
  await waitFor(
    async () => (await reloaded.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after reload resume",
  );
  // Stale worker settle after reload is ignored.
  await settle(staleWorker, "completed", { lastAssistantText: "ghost" });
  assert.equal((await reloaded.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "complete");
  await reloaded.lifecycle.dispose();
});

test("plugin reload does not hang on a worker that will not stop: the goal pauses with a resume hint", async () => {
  const env = await setup();
  const { harness, spawnCalls, hooks } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Busy worker reload" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "r", title: "Card R", desc: "Do R", deps: [], doneWhen: "check-r" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn before reload");
  hooks.stopStuck = () => new Promise(() => {});

  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  const recovered = await reloaded.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.equal(recovered.goal.status, "paused");
  assert.match(recovered.goal.error, /still running after a plugin restart/);
  await reloaded.lifecycle.dispose();
});

async function startFreshReviewRun(env, objective) {
  const { harness, spawnCalls, queueCommand } = env;
  const snapshot = ["@@ORCH_SNAPSHOT_BEGIN@@", "@@HEAD@@", "head-fresh", "@@FILES@@", "src/a.ts", "@@DIFFSTAT@@", "1 file changed", "@@DIFF@@", "+const a = 1;", "@@UNTRACKED@@", "", "@@ORCH_SNAPSHOT_END@@"].join("\n");
  const treeHash = parseWorktreeSnapshot(snapshot).treeHash;
  queueCommand(worktreeSnapshotCommand(), ...Array.from({ length: 8 }, () => ({ exitCode: 0, output: snapshot })));
  queueCommand("check-a", ...Array.from({ length: 4 }, () => ({ exitCode: 0, output: "ok" })));
  const ctx = { threadId: "thr_reload_review_run", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool("orchestrate_run", { objective, lane: "lite", autonomy: "supervised" }, ctx);
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const submittedRaw = await harness.behavior.callAgentTool("orchestrate_run_plan", {
    runId,
    planGeneration: 1,
    lane: "lite",
    tasks: [{ id: "T1", title: "Fix", description: "Change control", files: ["src/a.ts"], constraints: "", criteriaIds: ["C1"], ui: false, deps: [] }],
    criteria: [{ id: "C1", criterion: "Control works", verify: "check-ui", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
  }, ctx);
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", { runId, planVersion: submitted.run.planVersion, planGeneration: 1 });
  await waitFor(() => spawnCalls.length === 1, "initial worker spawn");
  await waitForWorker(harness, runId, "th_1");
  await env.settle("th_1", "completed", { lastAssistantText: "Implemented" });
  await waitFor(() => spawnCalls.length === 2, "fresh review worker spawn");
  const reviewerThread = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    const card = res.run.cards[0];
    return card.pendingReview !== undefined && card.pendingReview !== null && card.threadId && card.threadId !== "th_1" ? card.threadId : null;
  }, "reviewer thread bound");
  return { runId, ctx, treeHash, reviewerThread };
}

test("plugin reload replays review evidence recorded just before the restart", async () => {
  const env = await setup({ settings: { freshWorkerContext: true, runReviewPolicy: "lenses" } });
  const { harness, spawnCalls } = env;
  const { runId, ctx, treeHash, reviewerThread } = await startFreshReviewRun(env, "Reload after review evidence");
  await recordRunReview(harness, ctx, runId, reviewerThread, "T1", { treeHash, round: 1 });
  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  const awaiting = await waitFor(async () => {
    const res = await reloaded.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "recorded review replayed on reload");
  assert.equal(awaiting.cards[0].review.verdict, "passed");
  assert.equal(spawnCalls.length, 2, "reload must not respawn after replaying review evidence");
  await reloaded.lifecycle.dispose();
});

test("plugin reload during a later review round does not replay the previous round's evidence", async () => {
  const env = await setup({ settings: { freshWorkerContext: true, runReviewPolicy: "lenses" } });
  const { harness, spawnCalls } = env;
  const { runId, ctx, treeHash, reviewerThread } = await startFreshReviewRun(env, "Reload during delta round");
  await recordRunReview(harness, ctx, runId, reviewerThread, "T1", {
    treeHash,
    round: 1,
    verdict: "fixed",
    lenses: [
      { lens: "correctness", findings: 1, blocking: 1, unverified: [] },
      { lens: "standards", findings: 0, blocking: 0, unverified: [] },
    ],
  });
  await env.settle(reviewerThread, "completed", { lastAssistantText: "Fixed blocking finding" });
  await waitFor(() => spawnCalls.length === 3, "delta review round spawns a new reviewer");
  const round2 = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    const card = res.run.cards[0];
    return card.pendingReview?.round === 2 && card.review == null && card.reviewRounds === 1 && card.threadId !== reviewerThread ? card : null;
  }, "round 2 pending with round 1 evidence kept");
  const round2Reviewer = round2.threadId;
  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  await waitFor(async () => {
    const res = await reloaded.behavior.callRpc("run_get", { runId });
    return res.run.status === "running" && res.run.cards[0].pendingReview?.round === 2 && res.run.cards[0].threadId === round2Reviewer ? res.run : null;
  }, "round 2 handoff preserved across reload");
  assert.equal(spawnCalls.length, 3, "reload must not replay round 1 into another round");
  await recordRunReview(reloaded, ctx, runId, round2Reviewer, "T1", {
    treeHash,
    round: 2,
    lenses: [{ lens: "correctness", findings: 0, blocking: 0, unverified: [] }],
  });
  await reloaded.behavior.emitThreadEvent("experimental_thread.settled", {
    outcome: "completed",
    thread: makeThreadResponse({ id: round2Reviewer }),
    lastAssistantText: "Round 2 clean",
  });
  const awaiting = await waitFor(async () => {
    const res = await reloaded.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "run awaits review after the delta round survived reload");
  assert.equal(awaiting.cards[0].review.round, 2);
  assert.equal(awaiting.cards[0].review.verdict, "passed");
  await reloaded.lifecycle.dispose();
});

test("goal final check failure blocks the goal and retry reruns final checks", async () => {
  const env = await setup();
  const { harness, spawnCalls, queueCommand, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Final check retry",
    doneWhen: "check-final",
  });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "f", title: "Card F", desc: "Do F", deps: [], doneWhen: "check-f" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker F spawn");
  queueCommand("check-final", {
    exitCode: 1,
    output:
      "\u001b[1mnot ok 1 - smoke\u001b[0m\n  location: '/repo/tests/e2e.test.mjs:942:5'\n\u001b[31mtimeout aguardando transição\u001b[0m",
  });
  await settle("th_2", "completed", { lastAssistantText: "F done" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "goal blocked on final check");
  assert.match(blocked.error, /Final check failed:.*check-final.*exited 1/s);
  assert.equal(blocked.progress.green, 1);
  assert.equal(blocked.cards[0].status, "green");
  assert.equal(blocked.blockedKind, "final_check");
  assert.equal(blocked.finalCheckAttempts.length, 1);
  assert.equal(blocked.finalCheckAttempts[0].ok, false);
  assert.equal(blocked.finalCheckAttempts[0].command, "check-final");
  assert.equal(blocked.finalCheckAttempts[0].exitCode, 1);
  assert.equal(blocked.finalCheckAttempts[0].summary, "smoke");
  assert.equal(blocked.finalCheckAttempts[0].location, "tests/e2e.test.mjs:942:5");
  assert.equal(blocked.finalCheckAttempts[0].looksFlaky, true);
  assert.match(blocked.finalCheckAttempts[0].output, /timeout aguardando/);
  assert.doesNotMatch(blocked.finalCheckAttempts[0].output, /\u001b/);
  assert.doesNotMatch(blocked.finalCheckAttempts[0].summary, /\u001b/);

  const fix = await harness.behavior.callRpc("run_request_fix", {
    runId: goalId,
    instruction: "fix the flaky transition",
  });
  assert.ok(fix.threadId.startsWith("th_"));
  assert.equal(fix.run.fixThreads.length, 1);
  assert.equal(fix.run.fixThreads[0].threadId, fix.threadId);

  queueCommand("check-final", { exitCode: 0, output: "final ok" });
  await harness.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  const completed = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete after final retry");
  assert.equal(spawnCalls.length, 3);
  assert.equal(completed.blockedKind, null);
  assert.equal(completed.finalCheckAttempts.length, 2);
  assert.equal(completed.finalCheckAttempts[1].ok, true);
  await harness.lifecycle.dispose();
});

test("goal removes a protected file that did not exist at approval and recovers on retry", async () => {
  const env = await setup();
  const { harness, files, spawnCalls, sendCalls, settle } = env;
  await openGoalWithPacket(env, {
    objective: "Absent guard",
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
    protectedPaths: ["tests/absent.txt"],
  });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker A spawn");
  files.set("/repo/tests/absent.txt", "created by worker\n");
  await settle("th_2", "completed", { lastAssistantText: "Done" });
  await waitFor(() => sendCalls.some((call) => call.input[0].text.includes("Verification failed")), "retry send");
  assert.equal(files.has("/repo/tests/absent.txt"), false, "created protected file is removed");
  assert.match(
    sendCalls.find((call) => call.input[0].text.includes("Verification failed")).input[0].text,
    /created during the card; removed it/,
  );
  const retried = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(retried.cards[0].status, "running");
  assert.equal(retried.cards[0].attempts, 1);
  assert.equal(env.boardTasks()[0].state, "doing");

  await settle("th_2", "completed", { lastAssistantText: "Fixed" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after protected retry",
  );
  assert.equal(files.has("/repo/tests/absent.txt"), false);
  await harness.lifecycle.dispose();
});

test("goal rejects unsafe protected paths and retries board write conflicts", async () => {
  const env = await setup({ files: { "/repo/tests/legit.txt": "ok\n", "/repo/big.txt": "x".repeat(5_000_001) } });
  const { harness, hooks } = env;
  const tryGoal = async (protectedPaths, approveError, packetError) => {
    const created = await harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Protected validation",
    });
    const call = harness.behavior.callAgentTool(
      "orchestrate_goal_packet",
      packet(
        created.goal.id,
        [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
        { protectedPaths },
      ),
      { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
    );
    if (packetError !== undefined) {
      await assert.rejects(call, packetError);
      const after = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      assert.equal(after.status, "planning", "rejected packet leaves the goal planning");
    } else {
      await call;
      await assert.rejects(
        approveGoalRpc(harness, "p1"),
        approveError,
      );
    }
    assert.ok(
      env.boardTasks().every((task) => task.state !== "todo" && task.yolo === undefined),
      "no runnable cards materialized on rejected approval",
    );
    await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
    await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  };

  await tryGoal(["kanvas.json"], undefined, /Kanvas board itself/);
  await tryGoal(["../outside"], undefined, /must not leave the project root/);
  hooks.readFailures.set("/repo/tests/dir", "EISDIR: illegal operation on a directory");
  await tryGoal(["tests/dir"], undefined, /empty directory/);
  hooks.readFailures.clear();
  await tryGoal(["big.txt"], undefined, /at most 5000000 bytes/);

  // A rejected protected path does not strand the Goal: correcting the packet lets approval proceed.
  const recovered = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Protected recovery",
  });
  const recoveredPacket = (protectedPaths) =>
    packet(
      recovered.goal.id,
      [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
      { protectedPaths },
    );
  const ctx = {
    threadId: recovered.goal.plannerThreadId,
    projectId: "p1",
    signal: new AbortController().signal,
  };
  await assert.rejects(
    harness.behavior.callAgentTool("orchestrate_goal_packet", recoveredPacket(["big.txt"]), ctx),
    /at most 5000000 bytes/,
  );
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "planning");
  await harness.behavior.callAgentTool("orchestrate_goal_packet", recoveredPacket(["tests/legit.txt"]), ctx);
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_approval");
  await approveGoalRpc(harness, "p1");
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "running");
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });

  // Five conflicts fail approval cleanly; a later approval retries and succeeds.
  const draft = await openGoalWithPacket(env, { objective: "Board conflicts", doneWhen: undefined });
  hooks.boardWriteConflicts = 5;
  await assert.rejects(
    approveGoalRpc(harness, "p1"),
    /concurrent writes kept conflicting/,
  );
  const conflictsGoal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(conflictsGoal.status, "awaiting_approval");
  const conflictTaskId = conflictsGoal.cards[0].id;
  assert.equal(env.boardTasks().find((task) => task.id === conflictTaskId).state, "proposed");
  hooks.boardWriteConflicts = 2;
  await approveGoalRpc(harness, "p1");
  assert.ok(["todo", "doing"].includes(env.boardTasks().find((task) => task.id === conflictTaskId).state));
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  await harness.lifecycle.dispose();
  assert.ok(draft.goalId);
});

test("goal approval snapshots every file under a protected directory", async () => {
  const env = await setup({
    files: {
      "/repo/tests/fixtures/a.html": "a\n",
      "/repo/tests/fixtures/nested/b.html": "b\n",
    },
  });
  const { harness } = env;
  await openGoalWithPacket(env, {
    objective: "Protect fixture directory",
    protectedPaths: ["tests/fixtures"],
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  });
  await approveGoalRpc(harness, "p1");
  const goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.status, "running");
  const stored = (await env.api.storage.kv.get("runs"))[goal.id];
  assert.deepEqual(
    stored.protectedFiles.map((file) => ({ path: file.path, content: file.content })).sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "tests/fixtures/a.html", content: null },
      { path: "tests/fixtures/nested/b.html", content: null },
    ],
  );
  const rows = env.api.storage
    .database()
    .prepare("SELECT path, content FROM protected_snapshots WHERE goal_id = ?")
    .all(goal.id);
  assert.deepEqual(
    rows.map((row) => ({ path: row.path, content: row.content })).sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "tests/fixtures/a.html", content: "a\n" },
      { path: "tests/fixtures/nested/b.html", content: "b\n" },
    ],
  );
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  await harness.lifecycle.dispose();
});

test("goal approval keeps protected snapshot contents out of kv", async () => {
  const big = "x".repeat(180_000);
  const env = await setup({
    files: {
      "/repo/tests/fixtures/a.html": big,
      "/repo/tests/fixtures/b.html": big,
    },
  });
  const { harness } = env;
  await openGoalWithPacket(env, {
    objective: "Large protected directory",
    protectedPaths: ["tests/fixtures"],
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  });
  await approveGoalRpc(harness, "p1");
  const goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.status, "running");
  const rows = env.api.storage
    .database()
    .prepare("SELECT path, content FROM protected_snapshots WHERE goal_id = ?")
    .all(goal.id);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.content === big));
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  assert.equal(
    env.api.storage.database().prepare("SELECT COUNT(*) AS n FROM protected_snapshots WHERE goal_id = ?").get(goal.id).n,
    0,
  );
  await harness.lifecycle.dispose();
});

test("large Goal state lives in SQLite instead of overflowing the kv limit and survives reload", async () => {
  const env = await setup();
  const cards = Array.from({ length: 25 }, (_, index) => ({
    key: `card-${index + 1}`,
    title: `Card ${index + 1}`,
    desc: "x".repeat(4000),
    deps: [],
    doneWhen: "check-a",
  }));
  const { goalId } = await openGoalWithPacket(env, { objective: "Large plan state", cards });
  const kv = await env.api.storage.kv.get("runs");
  assert.equal(kv.storedInSqlite, true);
  assert.ok(kv.bytes > 200000);
  const row = env.api.storage.database().prepare("SELECT payload FROM goal_runs WHERE id = 1").get();
  assert.ok(row.payload.length > 200000);
  assert.equal(JSON.parse(row.payload)[goalId].plan.tasks.length, 25);
  const { harness: restarted } = await env.harness.lifecycle.reload(plugin);
  const goal = await waitFor(async () => {
    const run = (await restarted.behavior.callRpc("run_get", { runId: goalId })).run;
    return run && run.status === "awaiting_approval" ? run : null;
  }, "large goal restored from SQLite");
  assert.equal(goal.plan.tasks.length, 25);
  await restarted.lifecycle.dispose();
});

test("startup promotes queued Goals when the active Goal is paused and no setup is running", async () => {
  const env = await setup();
  const first = await env.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Paused active goal" });
  const second = await env.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Queued behind active" });
  assert.equal(second.goal.status, "queued");
  const runs = await env.api.storage.kv.get("runs");
  runs[first.goal.id].status = "paused";
  runs[first.goal.id].error = "Goal interrupted by a plugin restart; resume to continue.";
  runs[first.goal.id].plannerThreadId = null;
  runs[first.goal.id].currentWorkerThreadId = null;
  await env.api.storage.kv.set("runs", runs);
  const { harness: restarted } = await env.harness.lifecycle.reload(plugin);
  const waiting = await waitFor(async () => {
    const run = (await restarted.behavior.callRpc("run_get", { runId: second.goal.id })).run;
    return run && run.status === "planning" ? run : null;
  }, "queued goal starts planning after reload");
  assert.equal(waiting.status, "planning");
  assert.ok(
    env.spawnCalls.some(
      (call) =>
        call.pluginMetadata.orchestrateGoalId === second.goal.id &&
        call.pluginMetadata.orchestrateRole === "plan",
    ),
  );
  const paused = (await restarted.behavior.callRpc("run_get", { runId: first.goal.id })).run;
  assert.equal(paused.status, "paused");
  assert.match(paused.error, /plugin restart/);
  await restarted.lifecycle.dispose();
});

test("goal approval restores draft card fields edited on Kanvas before approval", async () => {
  const env = await setup();
  const { harness, files, boardGroups, boardTasks, spawnCalls } = env;
  const opened = await openGoalWithPacket(env, {
    objective: "Restore edited drafts",
    cards: [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ],
  });
  const goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  const draftA = goal.cards.find((card) => card.key === "a");
  const draftB = goal.cards.find((card) => card.key === "b");
  const group = boardGroups().find((item) => item.name === "Restore edited drafts");
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  const taskA = board.tasks.find((task) => task.id === draftA.id);
  const taskB = board.tasks.find((task) => task.id === draftB.id);
  taskA.title = "Tampered title";
  taskA.desc = "Tampered description";
  taskA.group = "WF";
  taskA.deps = ["NOPE-99"];
  taskB.title = "Tampered B";
  taskB.desc = "Tampered B description";
  taskB.group = "WF";
  taskB.deps = [];
  files.set("/repo/kanvas.json", JSON.stringify(board, null, 2) + "\n");
  await approveGoalRpc(harness, "p1");
  const restoredA = boardTasks().find((task) => task.id === draftA.id);
  const restoredB = boardTasks().find((task) => task.id === draftB.id);
  assert.equal(restoredA.title, "Card A");
  assert.match(restoredA.desc, /Do A[\s\S]*Acceptance criteria:[\s\S]*Done when:\n- `check-a`/);
  assert.equal(restoredA.group, group.id);
  assert.deepEqual(restoredA.deps ?? [], []);
  assert.equal(restoredB.title, "Card B");
  assert.match(restoredB.desc, /Do B[\s\S]*Acceptance criteria:[\s\S]*Done when:\n- `check-b`/);
  assert.equal(restoredB.group, group.id);
  assert.deepEqual(restoredB.deps, [draftA.id]);
  await waitFor(() => spawnCalls.length === 2, "worker spawned after approval");
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.lifecycle.dispose();
});

test("goal pause during spawn or verification discards in-flight work", async () => {
  // Pause while the worker is being spawned.
  let env = await setup();
  let { harness, hooks, spawnCalls, stopCalls, boardTasks } = env;
  let releaseSpawn;
  let spawnStarted = false;
  hooks.beforeSpawn = async ({ args }) => {
    if (args.pluginMetadata?.orchestrateRole === "worker") {
      spawnStarted = true;
      await new Promise((resolve) => {
        releaseSpawn = resolve;
      });
    }
  };
  await openGoalWithPacket(env, { objective: "Pause during spawn" });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnStarted, "worker spawn blocked");
  await harness.behavior.callRpc("goal_pause", { projectId: "p1" });
  let goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.status, "paused");
  assert.equal(goal.cards[0].status, "pending");
  assert.equal(boardTasks()[0].state, "todo");
  releaseSpawn();
  await waitFor(() => stopCalls.some((call) => call.threadId === "th_2"), "late spawned thread stopped");
  await sleep(20);
  goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.status, "paused");
  assert.equal(goal.cards[0].status, "pending");
  assert.equal(boardTasks()[0].state, "todo");
  await harness.lifecycle.dispose();

  // Pause while verification command is running.
  env = await setup();
  ({ harness, hooks, spawnCalls, boardTasks } = env);
  await openGoalWithPacket(env, {
    objective: "Pause during verification",
    cards: [{ key: "v", title: "Card V", desc: "Do V", deps: [], doneWhen: "check-v" }],
  });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker V spawn");
  let releaseTerminal;
  let terminalStarted = false;
  hooks.beforeTerminalCommand = async ({ command }) => {
    if (command === "check-v") {
      terminalStarted = true;
      await new Promise((resolve) => {
        releaseTerminal = resolve;
      });
    }
  };
  const settlingV = env.settle("th_2", "completed", { lastAssistantText: "V done" });
  await waitFor(() => terminalStarted, "verification command blocked");
  await harness.behavior.callRpc("goal_pause", { projectId: "p1" });
  goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.status, "paused");
  assert.equal(goal.cards[0].status, "pending");
  assert.equal(boardTasks()[0].state, "todo");
  releaseTerminal();
  await settlingV;
  await sleep(40);
  goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.status, "paused");
  assert.equal(goal.cards[0].status, "pending");
  assert.equal(goal.cards[0].attempts, 0);
  assert.equal(goal.cards[0].lastError, null);
  assert.equal(env.sendCalls.some((call) => call.input[0].text.includes("Verification failed")), false);
  assert.equal(boardTasks()[0].state, "todo");

  hooks.beforeTerminalCommand = null;
  await harness.behavior.callRpc("goal_resume", { projectId: "p1" });
  await waitFor(() => spawnCalls.length === 3, "worker V respawn after pause");
  await env.settle("th_3", "completed", { lastAssistantText: "V done again" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after verification pause",
  );
  await harness.lifecycle.dispose();
});

test("goal resume waits for cancelled in-flight verification before spawning the replacement worker", async () => {
  const env = await setup();
  const { harness, hooks, spawnCalls, sendCalls, boardTasks, settle } = env;
  await openGoalWithPacket(env, {
    objective: "Resume waits for verification cancellation",
    cards: [{ key: "v", title: "Card V", desc: "Do V", deps: [], doneWhen: "check-v" }],
  });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker V spawn");
  let releaseTerminal;
  let terminalStarted = false;
  hooks.beforeTerminalCommand = async ({ command }) => {
    if (command === "check-v") {
      terminalStarted = true;
      await new Promise((resolve) => {
        releaseTerminal = resolve;
      });
    }
  };
  const settlingV = settle("th_2", "completed", { lastAssistantText: "V done" });
  await waitFor(() => terminalStarted, "verification command blocked");
  await harness.behavior.callRpc("goal_pause", { projectId: "p1" });
  const resumed = await harness.behavior.callRpc("goal_resume", { projectId: "p1" });
  assert.equal(resumed.goal.status, "running");
  await sleep(50);
  assert.equal(spawnCalls.length, 2, "no replacement worker spawns while the old verification is still in flight");
  hooks.beforeTerminalCommand = null;
  releaseTerminal();
  await settlingV;
  await waitFor(() => spawnCalls.length === 3, "worker V respawn after cancelled verification finishes");
  assert.equal(boardTasks()[0].state, "doing");
  await settle("th_3", "completed", { lastAssistantText: "V done again" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after resumed verification",
  );
  assert.equal(sendCalls.some((call) => call.input[0].text.includes("Verification failed")), false);
  await harness.lifecycle.dispose();
});

test("goal pause while a retry message is being sent stops the reactivated worker", async () => {
  const env = await setup();
  const { harness, hooks, spawnCalls, stopCalls, sendCalls, queueCommand, settle } = env;
  await openGoalWithPacket(env, {
    objective: "Retry send race",
    cards: [{ key: "r", title: "Card R", desc: "Do R", deps: [], doneWhen: "check-r" }],
  });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker R spawn");
  queueCommand("check-r", { exitCode: 1, output: "still broken" });
  let releaseSend;
  let sendStarted = false;
  hooks.beforeSend = async ({ input }) => {
    if (input[0].text.includes("Verification failed")) {
      sendStarted = true;
      await new Promise((resolve) => {
        releaseSend = resolve;
      });
    }
  };
  const settlingR = settle("th_2", "completed", { lastAssistantText: "R done" });
  await waitFor(() => sendStarted, "retry send blocked");
  await harness.behavior.callRpc("goal_pause", { projectId: "p1" });
  const paused = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(paused.status, "paused");
  assert.equal(paused.cards[0].status, "pending");
  assert.equal(paused.cards[0].attempts, 1);
  releaseSend();
  await settlingR;
  await waitFor(
    () => stopCalls.filter((call) => call.threadId === "th_2").length >= 2,
    "reactivated worker stopped after retry send",
  );
  await sleep(20);
  const after = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(after.status, "paused");
  assert.equal(after.cards[0].status, "pending");
  assert.ok(sendCalls.some((call) => call.input[0].text.includes("Verification failed")));
  await harness.lifecycle.dispose();
});

test("goal retry_blocked resets every blocked card; clear refuses active and terminal goals can be replaced", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, queueCommand, settle } = env;
  await openGoalWithPacket(env, {
    objective: "Multiple blocked cards",
    cards: [
      { key: "c", title: "Card C", desc: "Do C", deps: [], doneWhen: "check-c" },
      { key: "d", title: "Card D", desc: "Do D", deps: [], doneWhen: "check-d" },
    ],
  });
  queueCommand("check-c", { exitCode: 1, output: "c1" }, { exitCode: 1, output: "c2" });
  queueCommand("check-d", { exitCode: 1, output: "d1" }, { exitCode: 1, output: "d2" });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker C spawn");
  await settle("th_2", "completed");
  await waitFor(() => sendCalls.some((call) => call.threadId === "th_2"), "C retry send");
  await settle("th_2", "completed");
  await waitFor(() => spawnCalls.length === 3, "worker D spawn after C blocked");
  await settle("th_3", "completed");
  await waitFor(() => sendCalls.some((call) => call.threadId === "th_3"), "D retry send");
  await settle("th_3", "completed");
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "both cards blocked");
  assert.deepEqual(blocked.cards.map((card) => [card.status, card.attempts]), [["blocked", 2], ["blocked", 2]]);

  await harness.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  await waitFor(() => spawnCalls.length === 4, "worker C respawn after retry");
  await settle("th_4", "completed");
  await waitFor(() => spawnCalls.length === 5, "worker D respawn after retry");
  await settle("th_5", "completed");
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after multi-card retry",
  );

  const replaced = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Replacement goal",
  });
  assert.equal(replaced.goal.status, "planning");
  await assert.rejects(
    harness.behavior.callRpc("goal_clear", { projectId: "p1" }),
    /stop it before clearing/,
  );
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  assert.equal((await harness.behavior.callRpc("goal_clear", { projectId: "p1" })).cleared, true);
  await harness.lifecycle.dispose();
});

test("goal planner spawn failure fails fast and worker spawn failure blocks one card, then recovers", async () => {
  const env = await setup();
  const { harness, hooks } = env;
  hooks.failSpawn = (args) => args.pluginMetadata?.orchestrateRole === "plan";
  await assert.rejects(
    harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Planner fails" }),
    /spawn refused by test hook/,
  );
  const failed = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /Could not start the planner:.*spawn refused by test hook/s);
  hooks.failSpawn = null;
  const next = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Planner retry after failure",
  });
  assert.equal(next.goal.status, "planning");
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  await harness.lifecycle.dispose();

  const env2 = await setup();
  const { harness: h2, hooks: hooks2, spawnCalls, settle, boardTasks } = env2;
  let failedWorkerOnce = false;
  hooks2.failSpawn = (args) => {
    if (args.pluginMetadata?.orchestrateRole === "worker" && !failedWorkerOnce) {
      failedWorkerOnce = true;
      return true;
    }
    return false;
  };
  await openGoalWithPacket(env2, {
    objective: "Worker spawn failure",
    cards: [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: [], doneWhen: "check-b" },
    ],
  });
  await approveGoalRpc(h2, "p1");
  const afterApprove = await waitFor(async () => {
    const res = await h2.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.cards[0].status === "blocked" && res.goal.cards[1].status === "running"
      ? res.goal
      : null;
  }, "first card blocked, second card spawned");
  assert.match(afterApprove.cards[0].lastError, /Could not spawn worker:.*spawn refused/s);
  assert.equal(spawnCalls.length, 3);
  const blockedTask = boardTasks().find((task) => task.id === afterApprove.cards[0].id);
  assert.equal(blockedTask.state, "todo");
  assert.match(blockedTask.notes.at(-1).text, /Goal blocked: Could not spawn worker/);
  await settle("th_3", "completed", { lastAssistantText: "B done" });
  const blockedGoal = await waitFor(async () => {
    const res = await h2.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "goal blocked after second card");
  assert.equal(blockedGoal.progress.green, 1);

  await h2.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  await waitFor(() => spawnCalls.length === 4, "blocked card respawned");
  await settle("th_4", "completed", { lastAssistantText: "A done" });
  await waitFor(
    async () => (await h2.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after worker spawn recovery",
  );
  await h2.lifecycle.dispose();
});

test("goal reload fails an idle planner, keeps an active planner, and resumes a seeded running goal skipping invalid records", async () => {
  const env = await setup();
  const { harness, hooks } = env;
  const first = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Idle planner" });
  assert.equal(first.goal.plannerThreadId, "th_1");
  hooks.threadStates.set("th_1", { status: "idle" });
  const { harness: r1 } = await harness.lifecycle.reload(plugin);
  const idle = (await r1.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(idle.status, "failed");
  assert.match(idle.error, /stopped before submitting a plan/);
  await r1.behavior.callRpc("goal_clear", { projectId: "p1" });

  const archivedGoal = await r1.behavior.callRpc("goal_create", { projectId: "p1", objective: "Archived planner" });
  hooks.threadStates.set(archivedGoal.goal.plannerThreadId, { status: "active", archivedAt: Date.now() });
  const { harness: rArchived } = await r1.lifecycle.reload(plugin);
  const archived = (await rArchived.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(archived.status, "failed");
  assert.match(archived.error, /stopped before submitting a plan/);
  await rArchived.behavior.callRpc("goal_clear", { projectId: "p1" });

  const goneGoal = await rArchived.behavior.callRpc("goal_create", { projectId: "p1", objective: "Missing planner" });
  hooks.threadStates.set(goneGoal.goal.plannerThreadId, "throw");
  const { harness: rGone } = await rArchived.lifecycle.reload(plugin);
  const gone = (await rGone.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(gone.status, "failed");
  assert.match(gone.error, /no longer exists/);
  await rGone.behavior.callRpc("goal_clear", { projectId: "p1" });

  const second = await rGone.behavior.callRpc("goal_create", { projectId: "p1", objective: "Active planner" });
  const secondPlanner = second.goal.plannerThreadId;
  hooks.threadStates.set(secondPlanner, { status: "active" });
  const { harness: r2 } = await rGone.lifecycle.reload(plugin);
  const active = (await r2.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(active.status, "planning");
  assert.equal(active.plannerThreadId, secondPlanner);
  await r2.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(active.id, [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }]),
    { threadId: secondPlanner, projectId: "p1", signal: new AbortController().signal },
  );
  assert.equal((await r2.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_approval");
  await r2.behavior.callRpc("goal_stop", { projectId: "p1" });
  await r2.behavior.callRpc("goal_clear", { projectId: "p1" });
  await r2.lifecycle.dispose();

  // Seed a valid running goal with no worker plus one corrupt record; reload must keep valid and resume final checks.
  const env2 = await setup();
  const now = Date.now();
  const seeded = {
    id: "goal-seed",
    projectId: "p1",
    location: { hostId: "h1", rootPath: "/repo", path: "/repo/kanvas.json" },
    objective: "Seed resume",
    doneWhen: "check-resume",
    limits: "",
    status: "running",
    error: null,
    createdAt: now,
    updatedAt: now,
    originThreadId: null,
    plannerThreadId: null,
    plannerFeedback: null,
    packet: {
      notes: "",
      cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
      protectedPaths: [],
      verifyDone: [],
    },
    planMarkdown: "# Seeded",
    cards: [
      {
        key: "a",
        title: "Card A",
        desc: "Do A",
        deps: [],
        doneWhen: "check-a",
        id: "RES-01",
        status: "green",
        attempts: 0,
        threadId: null,
        lastError: null,
        evidence: "ok",
      },
    ],
    protectedFiles: [],
    finalChecks: ["check-resume"],
    currentWorkerThreadId: null,
  };
  await env2.api.storage.kv.set("goals", { p1: seeded, p2: { id: "broken" } });
  const { harness: r3 } = await env2.harness.lifecycle.reload(plugin);
  await waitFor(
    async () => (await r3.behavior.callRpc("goal_get", { projectId: "p1" })).goal?.status === "complete",
    "seeded running goal resumes final checks after reload",
  );
  assert.ok(env2.commands.some((entry) => entry.command === "check-resume"));
  await r3.lifecycle.dispose();

  // Corrupt non-object runs must back up raw data and fall back to valid legacy goals.
  const env3 = await setup();
  const legacyPaused = { ...seeded, id: "goal-legacy-paused", objective: "Legacy fallback", status: "paused", cards: [], finalChecks: [] };
  await env3.api.storage.kv.set("runs", "corrupt-runs-data");
  await env3.api.storage.kv.set("goals", { p1: legacyPaused });
  const { harness: r4, bb: api4 } = await env3.harness.lifecycle.reload(plugin);
  const legacy = (await r4.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(legacy.id, "goal-legacy-paused");
  assert.equal(legacy.status, "paused");
  const backup = await api4.storage.kv.get("runs_backup");
  assert.equal(backup.raw, "corrupt-runs-data");
  await r4.lifecycle.dispose();

  // A board planner stuck at the starting:planner placeholder is respawned, not failed, on reload.
  const env4 = await setup();
  const created = await env4.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Placeholder planner" });
  const runs = await env4.api.storage.kv.get("runs");
  runs[created.goal.id].plannerThreadId = "starting:planner";
  await env4.api.storage.kv.set("runs", runs);
  const { harness: r5 } = await env4.harness.lifecycle.reload(plugin);
  const recovered = await waitFor(async () => {
    const goal = (await r5.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    return goal !== null && goal.plannerThreadId !== null && goal.plannerThreadId !== "starting:planner" ? goal : null;
  }, "placeholder planner respawned on reload");
  assert.equal(recovered.status, "planning");
  assert.equal(env4.spawnCalls.length, 2);
  await r5.lifecycle.dispose();
});

test("goal CLI honors --project, validates input, notifies origin threads, and tool goals notify too", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, commands } = env;
  const cli = (argv, ctx) => harness.behavior.runCli(argv, ctx);
  const rpc = (name, input) => harness.behavior.callRpc(name, input);

  const tooShort = await cli(["goal", "x", "--project", "p2"], { projectId: "p1" });
  assert.notEqual(tooShort.exitCode, 0);
  assert.match(tooShort.stderr, /3\.\.600/);

  const created = await cli(
    ["goal", "CLI goal", "--project", "p2", "--doneWhen", "check-final", "--json"],
    { projectId: "p1", threadId: "thr_cli" },
  );
  assert.equal(created.exitCode, 0, created.stderr);
  const cliView = JSON.parse(created.stdout);
  assert.equal(cliView.projectId, "p2");
  assert.equal(spawnCalls[0].projectId, "p2");
  assert.equal((await rpc("goal_get", { projectId: "p1" })).goal, null);
  const cliPlanner = cliView.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(cliView.id, [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }]),
    { threadId: cliPlanner, projectId: "p2", signal: new AbortController().signal },
  );
  const blankComment = await cli(
    ["goal-request-changes", "   ", "--project", "p2"],
    { projectId: "p1" },
  );
  assert.notEqual(blankComment.exitCode, 0);
  assert.match(blankComment.stderr, /Request changes needs annotations, a general comment, or edited inputs/);
  const pending = (await rpc("goal_get", { projectId: "p2" })).goal;
  const missingFlags = await cli(["goal-approve", "--project", "p2"], { projectId: "p1" });
  assert.notEqual(missingFlags.exitCode, 0);
  assert.match(missingFlags.stderr, /--planVersion and --generation/);
  const approved = await cli(
    [
      "goal-approve",
      "--project",
      "p2",
      "--planVersion",
      pending.planVersion,
      "--generation",
      String(pending.planGeneration),
    ],
    { projectId: "p1" },
  );
  assert.equal(approved.exitCode, 0, approved.stderr);
  await waitFor(() => spawnCalls.length === 2, "CLI goal worker spawned");
  await env.settle("th_2", "completed", { lastAssistantText: "Done" });
  await waitFor(
    async () => (await rpc("goal_get", { projectId: "p2" })).goal?.status === "complete",
    "CLI goal complete",
  );
  await waitFor(
    () => sendCalls.some((call) => call.threadId === "thr_cli" && call.input[0].text.startsWith('Goal "CLI goal"')),
    "CLI goal origin notified",
  );
  const cleared = await cli(["goal-clear", "--project", "p2"], { projectId: "p1" });
  assert.equal(cleared.exitCode, 0, cleared.stderr);
  assert.equal((await rpc("goal_get", { projectId: "p2" })).goal, null);

  // Tool-created goals also notify the invoking thread.
  const toolGoal = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_goal",
      { objective: "Tool goal" },
      { threadId: "thr_tool", projectId: "p3", signal: new AbortController().signal },
    ),
  ).goal;
  assert.equal(toolGoal.projectId, "p3");
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(toolGoal.id, [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }]),
    { threadId: toolGoal.plannerThreadId, projectId: "p3", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p3");
  await waitFor(() => spawnCalls.length === 4, "tool goal worker spawned");
  await env.settle("th_4", "completed", { lastAssistantText: "Done" });
  await waitFor(
    async () => (await rpc("goal_get", { projectId: "p3" })).goal?.status === "complete",
    "tool goal complete",
  );
  await waitFor(
    () => sendCalls.some((call) => call.threadId === "thr_tool" && call.input[0].text.startsWith('Goal "Tool goal"')),
    "tool goal origin notified",
  );

  const spawned = await cli(
    ["spawn", "--stage", "worker", "--prompt", "hello", "--project", "p4", "--json"],
    { projectId: "p1" },
  );
  assert.equal(spawned.exitCode, 0, spawned.stderr);
  assert.equal(spawnCalls.at(-1).projectId, "p4");
  assert.ok(commands.some((entry) => entry.command === "check-a"));
  await harness.lifecycle.dispose();
});

test("shared Definition of Done is snapshotted into goals, appended to prompts and shown in the plan", async () => {
  const custom = "SHIP ONLY WHEN tests, lint and docs are verified.";
  const env = await setup({ settings: { definitionOfDone: custom } });
  const { harness, spawnCalls, queueCommand, settle } = env;

  const config = await harness.behavior.callRpc("definition_of_done", null);
  assert.deepEqual(config, { text: custom, isDefault: false });

  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Shared baseline goal",
    doneWhen: "check-final",
  });
  assert.equal(created.goal.definitionOfDone, custom);
  assert.match(spawnCalls[0].prompt, /Shared Definition of Done/);
  assert.match(spawnCalls[0].prompt, /SHIP ONLY WHEN tests, lint and docs are verified\./);

  // The goal keeps its DoD snapshot even if settings change before planning/execution.
  await patchConfig(harness, { definitionOfDone: "CHANGED LATER" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const planned = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.match(planned.planMarkdown, /## Definition of Done \(shared baseline\)/);
  assert.match(planned.planMarkdown, /SHIP ONLY WHEN tests, lint and docs are verified\./);
  assert.match(planned.planMarkdown, /## Tasks & acceptance criteria \(1\)/);
  assert.match(planned.planMarkdown, /Final verification command/);
  assert.doesNotMatch(planned.planMarkdown, /CHANGED LATER/);

  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "goal worker spawned for DoD test");
  assert.match(spawnCalls[1].prompt, /SHIP ONLY WHEN tests, lint and docs are verified\./);
  queueCommand("check-a");
  await settle("th_2", "completed", { lastAssistantText: "Done" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "shared DoD goal complete",
  );

  // Clearing the setting falls back to the built-in Definition of Done.
  await patchConfig(harness, { definitionOfDone: "" });
  const fallback = await harness.behavior.callRpc("definition_of_done", null);
  assert.deepEqual(fallback, { text: DEFAULT_DEFINITION_OF_DONE, isDefault: true });
  const toolDod = await harness.behavior.callAgentTool("orchestrate_dod", {});
  const toolDodText = typeof toolDod === "string" ? toolDod : JSON.stringify(toolDod);
  assert.match(toolDodText, /requested behavior is implemented/);
  await harness.lifecycle.dispose();
});

test("thread topology RPC, CLI and tool set the badge and notify the orchestrator when the human changes it", async () => {
  const env = await setup();
  const { harness, sendCalls } = env;

  const set = await harness.behavior.callRpc("thread_topology_set", {
    threadId: "thr_main",
    lane: "lite",
    notify: true,
  });
  assert.equal(set.lane, "lite");
  assert.equal(set.notified, true);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].threadId, "thr_main");
  assert.match(sendCalls[0].input[0].text, /topology to lite/);
  assert.match(sendCalls[0].input[0].text, /lite lane/);

  const got = await harness.behavior.callRpc("thread_topology_get", { threadId: "thr_main" });
  assert.equal(got.lane, "lite");
  assert.ok(got.updatedAt > 0);
  assert.equal((await harness.behavior.callRpc("thread_topology_get", { threadId: "thr_other" })).lane, null);

  const cli = await harness.behavior.runCli(["topology", "full", "--json"], { threadId: "thr_cli" });
  assert.equal(cli.exitCode, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).lane, "full");
  assert.equal(sendCalls.length, 1, "the orchestrator setting its own badge does not notify");

  const read = await harness.behavior.runCli(["topology", "--json"], { threadId: "thr_cli" });
  assert.equal(read.exitCode, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).lane, "full");

  const invalid = await harness.behavior.runCli(["topology", "banana"], { threadId: "thr_cli" });
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.stderr, /Unknown topology/);

  const toolRaw = await harness.behavior.callAgentTool(
    "orchestrate_topology",
    { lane: "direct" },
    { threadId: "thr_tool", projectId: "p1", signal: new AbortController().signal },
  );
  const tool = JSON.parse(typeof toolRaw === "string" ? toolRaw : JSON.stringify(toolRaw));
  assert.equal(tool.lane, "direct");
  assert.equal((await harness.behavior.callRpc("thread_topology_get", { threadId: "thr_tool" })).lane, "direct");
  await harness.lifecycle.dispose();
});

test("goal planner thread prompt carries the contract digest and the evidence rule", async () => {
  const root = mkdtempSync(join(tmpdir(), "orchestrate-goal-digest-"));
  try {
    mkdirSync(join(root, "lib"));
    writeFileSync(join(root, "server.ts"), 'bb.http.route("GET", "/feed", async () => {});\n');
    writeFileSync(join(root, "lib", "a.ts"), "export const A = 1;\n");
    const env = await setup({ rootPath: root });
    await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Digest goal",
    });
    const prompt = env.spawnCalls[0].prompt;
    assert.match(prompt, /Evidence rule: for every existing API/);
    assert.match(prompt, /Repository contract digest \(deterministic, path:line/);
    assert.match(prompt, /## server\.ts/);
    assert.match(prompt, /route GET \/feed/);
    assert.match(prompt, /## lib\/a\.ts\n1: export const A = 1;/);
    await env.harness.lifecycle.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prompt templates validate placeholders, runtime prompt settings override and reset to plugin defaults", async () => {
  const samples = [
    [DEFAULT_GOAL_PLANNER_PROMPT, GOAL_PLANNER_PLACEHOLDERS],
    [DEFAULT_GOAL_WORKER_PROMPT, GOAL_WORKER_PLACEHOLDERS],
    [DEFAULT_GOAL_RETRY_PROMPT, GOAL_RETRY_PLACEHOLDERS],
    [DEFAULT_KANVAS_CARD_PROMPT, KANVAS_CARD_PLACEHOLDERS],
  ];
  for (const [template, placeholders] of samples) {
    assert.deepEqual(promptTemplateIssues(template, placeholders), []);
  }
  assert.throws(
    () => renderPromptTemplate("No placeholders here", {}, GOAL_RETRY_PLACEHOLDERS),
    /missing required placeholder.*cardId/s,
  );
  assert.throws(
    () => renderPromptTemplate("{{cardId}} {{bogus}}", { cardId: "G-01" }, ["cardId"]),
    /unknown placeholder.*bogus/s,
  );
  assert.equal(
    renderPromptTemplate("Card {{cardId}} / {{cardTitle}}", { cardId: "G-01", cardTitle: "X" }, ["cardId", "cardTitle"]),
    "Card G-01 / X",
  );

  const customSettings = {
    goalPlannerPrompt:
      "CUSTOM PLAN {{goalId}} :: {{objective}} :: {{doneWhen}} :: {{limits}} :: {{projectRoot}} :: {{feedback}} :: orchestrate_goal_packet",
    goalWorkerPrompt:
      "CUSTOM WORK {{cardId}} :: {{cardTitle}} :: {{cardDesc}} :: {{doneWhen}} :: {{objective}} :: {{projectRoot}} :: {{protectedPaths}}",
    goalRetryPrompt: "CUSTOM RETRY {{cardId}} :: {{cardTitle}} :: {{attempt}}/{{maxAttempts}} :: {{failure}}",
    kanvasCardPrompt:
      "CUSTOM KANVAS {{cardId}} :: {{cardTitle}} :: {{boardPath}} :: {{kanvas}} :: {{script}} :: {{fallbackScript}}",
  };
  const env = await setup({ settings: customSettings });
  const { harness, spawnCalls, sendCalls, queueCommand, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Custom prompt goal",
  });
  assert.match(spawnCalls[0].prompt, /CUSTOM PLAN /);
  assert.match(spawnCalls[0].prompt, /Custom prompt goal :: all cards verified :: \(none\) :: \/repo ::  :: orchestrate_goal_packet/);
  assert.match(spawnCalls[0].prompt, /UI creation reference/);
  assert.match(spawnCalls[0].prompt, /references\/ui-review\.md/);
  assert.doesNotMatch(spawnCalls[0].prompt, /__SKILL_DIR__/);
  const planner = created.goal.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(
      created.goal.id,
      [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", ui: true }],
      { protectedPaths: ["tests/keep.py"] },
    ),
    { threadId: planner, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "custom prompt worker spawn");
  assert.match(spawnCalls[1].prompt, /CUSTOM WORK \S+ :: Card A :: Do A :: check-a :: Custom prompt goal :: \/repo :: `tests\/keep\.py`/);
  assert.match(spawnCalls[1].prompt, /UI creation brief \(this card changes a user-facing surface\)/);
  assert.match(spawnCalls[1].prompt, /references\/ui-review\.md/);
  queueCommand("check-a", { exitCode: 1, output: "bad" });
  await settle("th_2", "completed", { lastAssistantText: "Done" });
  await waitFor(() => sendCalls.some((call) => call.input[0].text.startsWith("CUSTOM RETRY")), "custom retry prompt");
  assert.match(
    sendCalls.find((call) => call.input[0].text.startsWith("CUSTOM RETRY")).input[0].text,
    /^CUSTOM RETRY \S+ :: Card A :: 1\/2 :: Command `check-a` exited 1\./,
  );
  await settle("th_2", "completed", { lastAssistantText: "Fixed" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "custom prompt goal complete",
  );

  // Settings validation rejects a template missing its required placeholders; null resets to plugin default.
  await assert.rejects(
    patchConfig(harness, { goalPlannerPrompt: "No placeholders at all" }),
    /placeholder/,
  );
  // Clearing the field (empty string) also falls back to the plugin default.
  await patchConfig(harness, { goalPlannerPrompt: "" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Empty prompt goal" });
  assert.match(spawnCalls.at(-1).prompt, /Decompose the goal .* orchestrate_goal_packet/);
  assert.match(spawnCalls.at(-1).prompt, /Goal: Empty prompt goal/);
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });

  await patchConfig(harness, { goalPlannerPrompt: null });
  await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Reset prompt goal" });
  assert.match(spawnCalls.at(-1).prompt, /Decompose the goal .* orchestrate_goal_packet/);
  assert.match(spawnCalls.at(-1).prompt, /Goal: Reset prompt goal/);
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  await harness.lifecycle.dispose();

  const envKanvas = await setup({
    settings: { kanvasCardPrompt: customSettings.kanvasCardPrompt },
    board: {
      kanvas: 1,
      title: "Repo",
      groups: [],
      tasks: [
        {
          id: "G-01",
          title: "Todo card",
          state: "todo",
          group: "G",
          deps: [],
          at: "2026-01-01T00:00:00Z",
          by: "human",
          desc: "Run the card.",
          notes: [],
        },
      ],
    },
  });
  await envKanvas.harness.behavior.callRpc("kanvas_run_card", { taskId: "G-01", projectId: "p1" });
  assert.match(envKanvas.spawnCalls[0].prompt, /CUSTOM KANVAS /);
  assert.match(
    envKanvas.spawnCalls[0].prompt,
    /G-01 :: Todo card :: \/repo\/kanvas\.json :: python3 \/repo\/\.agents\/skills\/kanvas\/kanvas\.py -b \/repo\/kanvas\.json :: \/repo\/\.agents\/skills\/kanvas\/kanvas\.py :: \/repo\/kanvas\.py/,
  );
  await envKanvas.harness.lifecycle.dispose();
});

test("task routes are injected into plan prompts and exposed through routes/ledger CLI", async () => {
  const env = await setup();
  const { harness } = env;
  await patchConfig(harness, {
    reviewLenses: [{ name: "security", prompt: "Review changed code for security defects and report each with file and evidence." }],
    taskRoutes: [{ kind: "ui", description: "Changes visible UI components or flows", stage: "worker", lenses: ["security"], uiLens: "always", escalateStage: "", reviewStage: "" }],
  });

  const prompts = await harness.behavior.runCli(["prompts", "--json"], {});
  assert.equal(prompts.exitCode, 0, prompts.stderr);
  const parsed = JSON.parse(prompts.stdout);
  assert.match(parsed.plan, /Configured task kinds/);
  assert.match(parsed.plan, /ui \(Changes visible UI components or flows\) -> stage worker \(\+ review lenses: security; ui lens: always\)/);
  assert.match(parsed.litePlan, /ui \(Changes visible UI components or flows\) -> stage worker \(\+ review lenses: security; ui lens: always\)/);

  const routes = await harness.behavior.runCli(["routes", "--json"], {});
  assert.equal(routes.exitCode, 0, routes.stderr);
  const parsedRoutes = JSON.parse(routes.stdout);
  assert.deepEqual(parsedRoutes, [
    { kind: "ui", description: "Changes visible UI components or flows", stage: "worker", lenses: ["security"], uiLens: "always", escalateStage: "", reviewStage: "", verifyStage: "", acceptanceStage: "" },
  ]);

  const lenses = await harness.behavior.runCli(["lenses", "--json"], {});
  assert.equal(lenses.exitCode, 0, lenses.stderr);
  assert.deepEqual(JSON.parse(lenses.stdout), [
    { name: "security", prompt: "Review changed code for security defects and report each with file and evidence." },
  ]);

  const ledger = await harness.behavior.runCli(["ledger", "--json"], {});
  assert.equal(ledger.exitCode, 0, ledger.stderr);
  assert.deepEqual(JSON.parse(ledger.stdout), []);

  const unknownFollowup = await harness.behavior.runCli(["followups", "nope"], { projectId: "p1" });
  assert.notEqual(unknownFollowup.exitCode, 0);

  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await assert.rejects(
    harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        taskRoutes: [{ kind: "ui", stage: "unbound-stage", lenses: [], escalateStage: "", reviewStage: "" }],
      },
    }),
    /not bound to a role/,
  );
  await assert.rejects(
    harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        taskRoutes: [{ kind: "ui", stage: "worker", lenses: ["missing-lens"], escalateStage: "", reviewStage: "" }],
      },
    }),
    /not configured for this kind/,
  );
  await assert.rejects(
    harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        taskRoutes: [
          { kind: "ui", stage: "worker", lenses: [], escalateStage: "", reviewStage: "" },
          { kind: "ui", stage: "worker", lenses: [], escalateStage: "", reviewStage: "" },
        ],
      },
    }),
    /not_bound|Duplicate task route kind|kind/i,
  );
  await assert.rejects(
    harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        reviewLenses: [
          { name: "security", prompt: "one valid prompt for review" },
          { name: "security", prompt: "another valid prompt for review" },
        ],
      },
    }),
    /Duplicate review lens name "security"/,
  );

  const currentStages = (await harness.behavior.callRpc("stages_list", null)).bindings;
  await assert.rejects(
    harness.behavior.callRpc("stages_save", {
      bindings: currentStages.filter((binding) => binding.stage !== "worker"),
    }),
    /Cannot unbind stage "worker"/,
  );

  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Kind guard" });
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_goal_packet",
      packet(created.goal.id, [
        { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", kind: "mystery" },
      ]),
      { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
    ),
    /no configured route/,
  );
  await harness.lifecycle.dispose();
});

test("config RPC saves, exposes to workflow CLI, and resets individual keys or all", async () => {
  const env = await setup();
  const { harness } = env;
  const initial = await harness.behavior.callRpc("config_get", null);
  assert.equal(initial.values.shapePrompt, initial.defaults.shapePrompt);
  assert.equal(initial.values.reviewUiPrompt, initial.defaults.reviewUiPrompt);
  assert.equal(initial.apiKeySet, false);

  const saved = await harness.behavior.callRpc("config_save", {
    values: {
      ...initial.values,
      shapePrompt: "CUSTOM SHAPE PROMPT",
      reviewUiPrompt: "CUSTOM REVIEW UI PROMPT",
      maxResumeAttempts: 7,
    },
    apiKey: "test-secret-key",
  });
  assert.equal(saved.values.shapePrompt, "CUSTOM SHAPE PROMPT");
  assert.equal(saved.apiKeySet, true);

  const prompts = await harness.behavior.runCli(["prompts", "--json"], {});
  assert.equal(prompts.exitCode, 0, prompts.stderr);
  const parsed = JSON.parse(prompts.stdout);
  assert.equal(parsed.shape, "CUSTOM SHAPE PROMPT");
  assert.match(parsed.reviewUi, /CUSTOM REVIEW UI PROMPT/);
  assert.match(parsed.reviewUi, /\/references\/ui-review\.md/);
  assert.match(parsed.reviewUi, /~\/\.agents\/workflow-ui\.md/);
  assert.doesNotMatch(parsed.reviewUi, /__SKILL_DIR__/);

  const resetKey = await harness.behavior.callRpc("config_reset", { keys: ["shapePrompt"] });
  assert.equal(resetKey.values.shapePrompt, initial.defaults.shapePrompt);
  assert.equal(resetKey.values.maxResumeAttempts, 7);
  assert.equal(resetKey.apiKeySet, true);

  await assert.rejects(
    harness.behavior.callRpc("config_save", {
      values: { ...resetKey.values, goalPlannerPrompt: "No placeholders at all" },
    }),
    /placeholder/,
  );

  const resetAll = await harness.behavior.callRpc("config_reset", { all: true, clearApiKey: true });
  assert.equal(resetAll.values.maxResumeAttempts, initial.defaults.maxResumeAttempts);
  assert.equal(resetAll.values.goalPlannerPrompt, initial.defaults.goalPlannerPrompt);
  assert.equal(resetAll.apiKeySet, false);
  await harness.lifecycle.dispose();
});

test("run CLI create starts a thread-origin Run for the invoking thread", async () => {
  const env = await setup();
  const { harness, spawnCalls } = env;
  const cli = (argv, ctx) => harness.behavior.runCli(argv, ctx);
  const created = await cli(
    [
      "run",
      "create",
      "CLI run objective",
      "--lane",
      "lite",
      "--autonomy",
      "supervised",
      "--doneWhen",
      "check-final",
      "--json",
    ],
    { projectId: "p1", threadId: "thr_cli_run" },
  );
  assert.equal(created.exitCode, 0, created.stderr);
  const run = JSON.parse(created.stdout).run;
  assert.equal(run.status, "planning");
  assert.deepEqual(run.origin, { kind: "thread", threadId: "thr_cli_run" });
  assert.equal(run.lane, "lite");
  assert.equal(run.autonomy, "supervised");
  assert.equal(run.doneWhen, "check-final");
  assert.equal(run.provenance.config.source, "default");
  assert.equal(spawnCalls.length, 0, "thread-origin Run must not spawn a planner");
  await harness.behavior.callRpc("run_cancel", { runId: run.id });
  await harness.behavior.callRpc("run_clear", { runId: run.id });

  const defaulted = await cli(["run", "create", "Default autonomy run", "--lane", "lite", "--json"], {
    projectId: "p1",
    threadId: "thr_cli_default",
  });
  assert.equal(defaulted.exitCode, 0, defaulted.stderr);
  assert.equal(JSON.parse(defaulted.stdout).run.autonomy, "auto", "thread Runs default to auto");

  const missingObjective = await cli(["run", "create", "--json"], {
    projectId: "p1",
    threadId: "thr_cli_other",
  });
  assert.notEqual(missingObjective.exitCode, 0);
  assert.match(missingObjective.stderr, /objective/i);
  await harness.lifecycle.dispose();
});

test("run_autonomy_set switches an active Run and rejects auto with judged criteria", async () => {
  const env = await setup();
  const { harness } = env;
  const ctx = { threadId: "thr_autonomy", projectId: "p1", signal: new AbortController().signal };
  const raw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Autonomy switch", lane: "full", autonomy: "supervised" },
    ctx,
  );
  const runId = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw)).run.id;
  const switched = await harness.behavior.callRpc("run_autonomy_set", { runId, autonomy: "auto" });
  assert.equal(switched.run.autonomy, "auto");
  const reversed = await harness.behavior.callRpc("run_autonomy_set", { runId, autonomy: "supervised" });
  assert.equal(reversed.run.autonomy, "supervised");

  await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    {
      runId,
      planGeneration: 1,
      lane: "full",
      tasks: [{ id: "T1", title: "Judge me", description: "Prose only", files: [], criteriaIds: ["C1"], deps: [] }],
      criteria: [{ id: "C1", criterion: "Looks right", verify: "human review" }],
      protectedPaths: [],
      verifyDone: [],
    },
    ctx,
  );
  await assert.rejects(
    harness.behavior.callRpc("run_autonomy_set", { runId, autonomy: "auto" }),
    /auto requires a shell command for every criterion/,
  );
  await harness.behavior.callRpc("run_cancel", { runId });
  await harness.behavior.callRpc("run_clear", { runId });
  await harness.lifecycle.dispose();
});

test("thread-origin Run lifecycle: gates, lint, runner execution, supervised acceptance and Kanvas ledger", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, queueCommand, settle, boardTasks, hooks } = env;
  const ctx = { threadId: "thr_run", projectId: "p1", signal: new AbortController().signal };

  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Unified run flow", lane: "full", autonomy: "supervised" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  assert.equal(created.run.status, "planning");
  assert.deepEqual(created.run.origin, { kind: "thread", threadId: "thr_run" });
  assert.equal(created.run.lane, "full");
  assert.equal(created.run.autonomy, "supervised");
  assert.equal(created.run.planGeneration, 1);
  assert.equal(created.run.reviewPolicy, "commands-only");
  assert.equal(created.run.provenance.config.source, "default");
  assert.equal(spawnCalls.length, 0, "thread-origin Run must not spawn a planner");
  const runId = created.run.id;

  await assert.rejects(
    () =>
      harness.behavior.callRpc("run_create", {
        projectId: "p1",
        objective: "Another run",
        lane: "full",
        autonomy: "supervised",
        originThreadId: "thr_run",
      }),
    /already planning for this project/,
  );

  await assert.rejects(
    () => harness.behavior.callRpc("run_clear", { runId }),
    /stop it before clearing/,
  );

  const plan = {
    planGeneration: 1,
    lane: "full",
    tasks: [
      {
        id: "T1",
        title: "Verify only task",
        description: "Change the behavior",
        files: [],
        constraints: "keep it small",
        criteriaIds: ["C1"],
        ui: false,
        deps: [],
      },
    ],
    criteria: [
      { id: "C1", criterion: "Behavior works", verify: "run check-a", command: "check-a" },
    ],
    protectedPaths: ["tests/keep.py"],
    verifyDone: [],
    notes: "runner-owned execution",
  };

  await assert.rejects(
    () =>
      harness.behavior.callAgentTool(
        "orchestrate_run_plan",
        { runId, ...plan, planGeneration: 2 },
        ctx,
      ),
    /planGeneration 2 is stale.*current 1/,
  );
  await assert.rejects(
    () => harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, { ...ctx, threadId: "thr_other" }),
    /Only this Run's origin thread/,
  );
  await assert.rejects(
    () => harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan, lane: "lite" }, ctx),
    /lane lite does not match the Run lane full/,
  );

  const submittedRaw = await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    { runId, ...plan },
    ctx,
  );
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  assert.equal(submitted.run.status, "awaiting_approval");
  assert.match(submitted.run.planVersion, /^[0-9a-f]{64}$/);
  assert.match(submitted.run.planMarkdown, /# Run: Unified run flow/);
  assert.match(submitted.run.planMarkdown, /verify-only \/ none declared/);
  assert.equal(spawnCalls.length, 0);

  await assert.rejects(
    () => harness.behavior.callRpc("run_approve", { runId }),
    /rpc input validation failed|required/i,
  );
  await assert.rejects(
    () => harness.behavior.callRpc("run_approve", { runId, planVersion: "wrong", planGeneration: 1 }),
    /planVersion wrong does not match/,
  );
  await assert.rejects(
    () => harness.behavior.callRpc("run_approve", { runId, planVersion: submitted.run.planVersion, planGeneration: 2 }),
    /planGeneration 2 does not match/,
  );
  const approved = await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
    source: "test",
  });
  assert.equal(approved.run.status, "running");
  assert.equal(approved.run.approval.planVersion, submitted.run.planVersion);
  assert.equal(approved.run.approval.planGeneration, 1);
  assert.equal(approved.run.approval.verdict, "approved");
  const group = env.boardGroups().find((item) => item.name === "Unified run flow");
  assert.ok(group, "Run group materialized on Kanvas");
  const runTask = boardTasks().find((task) => task.group === group.id);
  assert.ok(["todo", "doing"].includes(runTask.state));
  assert.equal(runTask.yolo, undefined, "thread-origin cards are not yolo");

  await waitFor(() => spawnCalls.length === 1, "runner spawns worker");
  assert.match(spawnCalls[0].prompt, /Task contract \(runner-owned\)/);
  assert.match(spawnCalls[0].prompt, /\[C1\] Behavior works — verify: run check-a \(command `check-a`\)/);
  assert.match(spawnCalls[0].prompt, /tests\/keep\.py/);
  await waitForWorker(harness, runId, "th_1");
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  const review = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "supervised run awaits human acceptance");
  assert.equal(review.progress.awaiting_review, 1);
  assert.ok(sendCalls.some((call) => call.threadId === "thr_run" && /awaits human acceptance/.test(call.input[0].text)));
  const reviewTask = boardTasks().find((task) => task.id === runTask.id);
  assert.equal(reviewTask.state, "review");
  assert.match(reviewTask.notes.at(-1).text, /Run verification passed \(1 check\(s\)\)/);

  const accepted = await harness.behavior.callRpc("run_accept", { runId });
  assert.equal(accepted.run.status, "running");
  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "complete" ? res.run : null;
  }, "run completes after acceptance");
  assert.equal(complete.cards[0].status, "green");
  assert.equal(complete.approval.planVersion, submitted.run.planVersion);

  await assert.rejects(
    () => harness.behavior.callRpc("run_cancel", { runId }),
    /terminal runs are read-only/,
  );
  const terminalTopo = await harness.behavior.callRpc("thread_topology_get", { threadId: "thr_run" });
  assert.equal(terminalTopo.runId, runId);
  assert.equal(terminalTopo.runStatus, "complete");
  assert.equal(terminalTopo.locked, true);
  const resetTopo = await harness.behavior.callRpc("thread_topology_set", {
    threadId: "thr_run",
    lane: "direct",
    notify: false,
  });
  assert.equal(resetTopo.lane, "direct");
  const directTopo = await harness.behavior.callRpc("thread_topology_get", { threadId: "thr_run" });
  assert.equal(directTopo.lane, "direct");
  assert.equal(directTopo.runId, null);
  assert.equal(directTopo.locked, false);
  // A Kanvas sync failure is visible on the Run view without blocking execution.
  await harness.behavior.callRpc("run_clear", { runId });
  const clearedTask = boardTasks().find((task) => task.id === runTask.id);
  assert.equal(clearedTask.state, "done", "accepted cards finish as done, not leaf review");
  const secondRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Board drift run", lane: "lite", autonomy: "auto" },
    ctx,
  );
  const second = JSON.parse(typeof secondRaw === "string" ? secondRaw : JSON.stringify(secondRaw));
  const secondPlan = {
    planGeneration: 1,
    lane: "lite",
    tasks: [
      {
        id: "T1",
        title: "Lite task",
        description: "Do it",
        files: ["src/a.ts"],
        constraints: "",
        criteriaIds: ["C1"],
        ui: false,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Works", verify: "check-b", command: "check-b" }],
    protectedPaths: [],
    verifyDone: [],
  };
  await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    { runId: second.run.id, ...secondPlan },
    ctx,
  );
  const secondState = (await harness.behavior.callRpc("run_get", { runId: second.run.id })).run;
  await harness.behavior.callRpc("run_approve", {
    runId: second.run.id,
    planVersion: secondState.planVersion,
    planGeneration: secondState.planGeneration,
  });
  await waitFor(() => spawnCalls.length === 2, "second run worker spawned");
  await waitForWorker(harness, second.run.id, "th_2");
  hooks.readFailures.set("/repo/kanvas.json", "simulated board read failure");
  queueCommand("check-b", { exitCode: 0, output: "fine" });
  await settle("th_2", "completed", { lastAssistantText: "Done" });
  const drifted = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId: second.run.id });
    return res.run.boardError !== null ? res.run : null;
  }, "board error propagated");
  assert.match(drifted.boardError, /Kanvas sync failed: simulated board read failure/);
  hooks.readFailures.delete("/repo/kanvas.json");
  const finished = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId: second.run.id });
    return res.run.status === "complete" ? res.run : null;
  }, "auto run completes despite board error");
  assert.equal(finished.boardError, "Kanvas sync failed: simulated board read failure");
  // Creating a newer Run while the previous terminal record still exists supersedes its old cards and reuses a same-named group.
  const thirdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Unified run flow", lane: "full", autonomy: "supervised" },
    ctx,
  );
  const third = JSON.parse(typeof thirdRaw === "string" ? thirdRaw : JSON.stringify(thirdRaw));
  assert.equal(third.run.reviewPolicy, "commands-only");
  const oldSecondTask = boardTasks().find((task) => task.title === "Lite task");
  assert.ok(
    oldSecondTask.notes.some((note) => /^Superseded:/.test(note.text)),
    "replacing a terminal Run supersedes its old non-done cards",
  );
  assert.equal(
    env.boardGroups().filter((group) => group.name === "Unified run flow").length,
    1,
    "materializing the same Run group name must not duplicate the group",
  );
});

test("failed draft board sync does not leak an auto downgrade into the planning Run", async () => {
  const env = await setup();
  const { harness, hooks } = env;
  const ctx = { threadId: "thr_auto_fail", projectId: "p1", signal: new AbortController().signal };
  const raw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Auto draft failure", lane: "full", autonomy: "auto" },
    ctx,
  );
  const created = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  const runId = created.run.id;
  const judgedPlan = {
    planGeneration: 1,
    lane: "full",
    tasks: [
      {
        id: "T1",
        title: "Judged task",
        description: "Do it",
        files: [],
        constraints: "",
        criteriaIds: ["C1"],
        ui: false,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Looks right", verify: "human review" }],
    protectedPaths: [],
    verifyDone: [],
  };
  hooks.boardWriteConflicts = 5;
  await assert.rejects(
    () => harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...judgedPlan }, ctx),
    /Kanvas draft sync failed/,
  );
  hooks.boardWriteConflicts = 0;
  const unchanged = (await harness.behavior.callRpc("run_get", { runId })).run;
  assert.equal(unchanged.status, "planning");
  assert.equal(unchanged.autonomy, "auto");
  assert.equal(unchanged.provenance.config.overriddenBy, undefined);
  assert.equal(unchanged.plan, null);
  await harness.behavior.callRpc("run_cancel", { runId });
  await harness.behavior.callRpc("run_clear", { runId });
  await harness.lifecycle.dispose();
});

test("Run lint downgrades auto without commands to supervised with a reason, lane/state locks hold, and judged criteria pause for review", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, settle, boardTasks, files } = env;
  const ctx = { threadId: "thr_lint", projectId: "p1", signal: new AbortController().signal };
  const judgedPlanFields = {
    tasks: [
      {
        id: "T1",
        title: "Judge me",
        description: "Prose criteria only",
        files: [],
        criteriaIds: ["C1"],
      },
    ],
    criteria: [{ id: "C1", criterion: "Looks right", verify: "human review" }],
    protectedPaths: [],
    verifyDone: [],
  };
  const autoRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Auto lint run", lane: "full", autonomy: "auto" },
    ctx,
  );
  const autoRun = JSON.parse(typeof autoRaw === "string" ? autoRaw : JSON.stringify(autoRaw));
  const downgradedRaw = await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    { runId: autoRun.run.id, ...judgedPlanFields, planGeneration: 1, lane: "full" },
    ctx,
  );
  const downgraded = JSON.parse(
    typeof downgradedRaw === "string" ? downgradedRaw : JSON.stringify(downgradedRaw),
  );
  assert.equal(downgraded.run.status, "awaiting_approval");
  assert.equal(downgraded.run.autonomy, "supervised");
  assert.match(downgraded.run.error, /Autonomy lowered to supervised: criteria C1 are judged/);
  assert.equal(downgraded.run.provenance.config.overriddenBy, "plan-lint:auto_without_command");
  await harness.behavior.callRpc("run_cancel", { runId: autoRun.run.id });
  await harness.behavior.callRpc("run_clear", { runId: autoRun.run.id });

  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Lane state run", lane: "full", autonomy: "supervised" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const judgedPlan = { ...judgedPlanFields, planGeneration: 1, lane: "full" };

  const topology = await harness.behavior.callRpc("thread_topology_set", {
    threadId: "thr_lint",
    lane: "lite",
    notify: true,
  });
  assert.equal(topology.lane, "lite");
  assert.equal(topology.notified, true);
  const topoMessage = sendCalls.find((call) =>
    /lane changed from full to lite \(planGeneration 2\)/.test(call.input[0].text),
  )?.input[0].text;
  assert.match(topoMessage ?? "", /lane changed from full to lite \(planGeneration 2\)/);
  const runAfterLane = (await harness.behavior.callRpc("run_get", { runId })).run;
  assert.equal(runAfterLane.lane, "lite");
  assert.equal(runAfterLane.planGeneration, 2);
  assert.equal(runAfterLane.status, "planning");
  const topoGet = await harness.behavior.callRpc("thread_topology_get", { threadId: "thr_lint" });
  assert.equal(topoGet.runId, runId);
  assert.equal(topoGet.locked, false);
  assert.equal(topoGet.planGeneration, 2);

  await assert.rejects(
    () => harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...judgedPlan }, ctx),
    /Plan rejected: lane full does not match the Run lane lite|planGeneration 1 is stale/,
  );

  const supervisedPlan = { ...judgedPlan, planGeneration: 2, lane: "lite" };
  await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...supervisedPlan }, ctx);
  // Replan on an unapproved plan increments the generation and drops the old plan.
  const replanned = await harness.behavior.callRpc("run_replan", { runId, reason: "scope changed" });
  assert.equal(replanned.run.status, "planning");
  assert.equal(replanned.run.planGeneration, 3);
  assert.equal(replanned.run.plan, null);
  assert.match(sendCalls.at(-1).input[0].text, /replan requested: scope changed.*planGeneration 3/);

  // Create a new supervised Run because the first is now at generation 3; submit the judged plan at generation 3.
  const judgedRaw = await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    { runId, ...judgedPlan, planGeneration: 3, lane: "lite" },
    ctx,
  );
  const judged = JSON.parse(typeof judgedRaw === "string" ? judgedRaw : JSON.stringify(judgedRaw));
  assert.equal(judged.run.status, "awaiting_approval");
  const approved = await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: judged.run.planVersion,
    planGeneration: 3,
  });
  assert.equal(approved.run.status, "running");
  await waitFor(() => spawnCalls.length === 1, "judged task worker spawned");
  await waitForWorker(harness, runId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  const review = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "judged criterion awaits review");
  const task = boardTasks().find((item) => item.id === approved.run.cards[0].id);
  assert.equal(task.state, "review");
  assert.match(task.notes.at(-1).text, /Judged criteria awaiting human acceptance/);
  assert.match(task.notes.at(-1).text, /\[C1\] Looks right/);

  // Inline Mark done cannot silently bypass a judged acceptance citation.
  await assert.rejects(
    harness.behavior.callRpc("kanvas_complete_tasks", { projectId: "p1", taskIds: [task.id] }),
    /judged criteria: mark it done by accepting with a citation/,
  );
  assert.equal(boardTasks().find((item) => item.id === task.id).state, "review");
  const beforeDirect = files.get("/repo/kanvas.json");
  const directBoard = JSON.parse(beforeDirect);
  directBoard.tasks.find((item) => item.id === task.id).state = "done";
  const directResponse = await harness.fetchHttp("PUT", "/board?projectId=p1", {
    headers: { "content-type": "application/json", "if-match": sha(beforeDirect) },
    body: JSON.stringify(directBoard, null, 2) + "\n",
  });
  assert.equal(directResponse.status, 200);
  assert.equal(boardTasks().find((item) => item.id === task.id).state, "review");
  assert.ok(
    boardTasks().find((item) => item.id === task.id).notes.some((note) => /Marked done without a citation/.test(note.text)),
  );

  await assert.rejects(
    () => harness.behavior.callRpc("thread_topology_set", { threadId: "thr_lint", lane: "full", notify: false }),
    /lane is locked while awaiting_review/,
  );
  await assert.rejects(
    () => harness.behavior.callRpc("run_lane_set", { runId, lane: "full" }),
    /lane is locked while awaiting_review/,
  );
  const rejected = await harness.behavior.callRpc("run_reject", { runId, comment: "not yet" });
  assert.equal(rejected.run.status, "blocked");
  assert.match(rejected.run.error, /rejected at review: not yet/);
  const rejectedAttempt = rejected.run.cards.flatMap((card) => card.attemptsLog ?? []).find((attempt) => attempt.outcome === "rejected");
  assert.equal(rejectedAttempt?.failureClass, "review");
  assert.match(rejectedAttempt?.failureNote ?? "", /not yet/);
  const rejectionLedger = await harness.behavior.callRpc("capability_ledger", null);
  assert.ok(
    rejectionLedger.entries.some((entry) => entry.stage === "worker" && entry.rejections === 1),
    "a human rejection is recorded separately in the capability ledger",
  );
  assert.ok(
    sendCalls.some((call) => /blocked: rejected at review/.test(call.input[0].text)),
    "rejecting an awaiting-review card notifies the origin thread",
  );
  const retried = await harness.behavior.callRpc("run_retry_blocked", { runId });
  assert.equal(retried.run.status, "running");
  await waitFor(() => spawnCalls.length === 2, "judged task retry spawn");
  assert.match(spawnCalls[1].prompt, /Previous attempt\/review feedback to address:[\s\S]*not yet/);
  await waitForWorker(harness, runId, "th_2");
  await settle("th_2", "completed", { lastAssistantText: "Done" });
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review";
  }, "judged retry awaits review");
  await assert.rejects(
    () => harness.behavior.callRpc("run_accept", { runId }),
    /requires a comment citing/,
  );
  const acceptedCli = await harness.behavior.runCli(
    [
      "run",
      "accept",
      runId,
      "--comment",
      "src/a.ts:12 verified and matches the expected behavior.",
      "--json",
    ],
    { projectId: "p1", threadId: "thr_lint" },
  );
  assert.equal(acceptedCli.exitCode, 0, acceptedCli.stderr);
  const acceptedJudged = JSON.parse(acceptedCli.stdout);
  assert.equal(acceptedJudged.run.cards.find((card) => card.key === "T1").status, "green");
  assert.match(acceptedJudged.run.cards.find((card) => card.key === "T1").lastError ?? "", /^$/);
  assert.equal(acceptedJudged.run.status, "running");
});

test("runner blocks a card that never records review evidence", async () => {
  const env = await setup({ settings: { runReviewPolicy: "lenses" } });
  const { harness, spawnCalls, sendCalls, settle } = env;
  const ctx = { threadId: "thr_missing_review", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Missing review run", lane: "lite", autonomy: "supervised" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const plan = {
    planGeneration: 1,
    lane: "lite",
    tasks: [
      {
        id: "T1",
        title: "No review",
        description: "Implement and forget review",
        files: [],
        constraints: "",
        criteriaIds: ["C1"],
        ui: false,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Works", verify: "check-a", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
  };
  const submittedRaw = await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, ctx);
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "worker spawned");
  await waitForWorker(harness, runId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done without review" });
  const handoff = await waitFor(
    () => sendCalls.find((call) => /Review round 1\/2 — runner-owned digest/.test(call.input[0].text)),
    "runner sends review digest handoff",
  );
  assert.match(handoff.input[0].text, /\/tmp\/orchestrate-review-.*\.json/);
  assert.equal(
    sendCalls.some((call) => /Review evidence missing for task T1/.test(call.input[0].text)),
    false,
    "first settle hands off the review digest instead of failing immediately",
  );
  await settle("th_1", "completed", { lastAssistantText: "Workflow started" });
  await settle("th_1", "completed", { lastAssistantText: "Still no review" });
  const retrySend = await waitFor(
    () => sendCalls.find((call) => /Review evidence missing for task T1/.test(call.input[0].text)),
    "retry send for missing review",
  );
  assert.match(retrySend.input[0].text, /Review evidence missing for task T1/);
  await settle("th_1", "completed", { lastAssistantText: "Still no review" });
  await waitFor(
    () => sendCalls.filter((call) => /Review round 1\/2 — runner-owned digest/.test(call.input[0].text)).length === 2,
    "second review handoff after retry",
  );
  await settle("th_1", "completed", { lastAssistantText: "Workflow started" });
  await settle("th_1", "completed", { lastAssistantText: "Never records review" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "blocked" ? res.run : null;
  }, "Run blocks without review evidence");
  assert.match(blocked.error, /Review evidence missing for task T1/);
  assert.equal(spawnCalls.length, 1, "the same worker gets only handoff/retry turns");
});


test("stage reasoning override and adaptive toggle control Run review workflow args", async () => {
  const env = await setup({ settings: { runReviewPolicy: "lenses" } });
  const { harness, commands, queueCommand, sendCalls, settle, spawnCalls, files } = env;
  const currentRoles = (await harness.behavior.callRpc("roles_list", null)).roles;
  await harness.behavior.callRpc("roles_save", {
    roles: [
      ...currentRoles,
      {
        name: "review",
        providerId: "pi",
        model: "harness-coding",
        reasoningLevel: "high",
        inherit: false,
        instructions: "Review it.",
      },
      {
        name: "review-special",
        providerId: "pi",
        model: "review-special-model",
        reasoningLevel: "high",
        inherit: false,
        instructions: "Special review.",
      },
      {
        name: "verify-special",
        providerId: "pi",
        model: "verify-special-model",
        reasoningLevel: "high",
        inherit: false,
        instructions: "Special verify.",
      },
      {
        name: "acceptance-special",
        providerId: "pi",
        model: "acceptance-special-model",
        reasoningLevel: "high",
        inherit: false,
        instructions: "Special acceptance.",
      },
    ],
  });
  const savedStages = await harness.behavior.callRpc("stages_save", {
    bindings: [
      { stage: "plan", role: "plan" },
      { stage: "worker", role: "worker" },
      { stage: "review", role: "review", reasoningLevel: "low" },
      { stage: "review-special", role: "review-special" },
      { stage: "verify-special", role: "verify-special" },
      { stage: "acceptance-special", role: "acceptance-special" },
    ],
  });
  assert.equal(savedStages.bindings.find((binding) => binding.stage === "review").reasoningLevel, "low");
  const currentConfig = (await harness.behavior.callRpc("config_get", null)).values;
  const savedConfig = await harness.behavior.callRpc("config_save", {
    values: {
      ...currentConfig,
      adaptiveReasoning: false,
      reviewRoundCap: 2,
      taskRoutes: [
        {
          kind: "ui",
          stage: "worker",
          lenses: [],
          uiLens: "always",
          escalateStage: "",
          reviewStage: "review-special",
          verifyStage: "verify-special",
          acceptanceStage: "acceptance-special",
        },
      ],
    },
  });
  assert.deepEqual(savedConfig.values.taskRoutes[0].lenses, []);
  assert.equal(savedConfig.values.taskRoutes[0].uiLens, "always");
  assert.equal(savedConfig.values.adaptiveReasoning, false);
  assert.equal(savedConfig.values.reviewRoundCap, 2);

  const snap = "@@ORCH_SNAPSHOT_BEGIN@@\n@@HEAD@@\nabc\n@@FILES@@\nsrc/a.ts\n@@DIFFSTAT@@\n 1 file changed\n@@DIFF@@\n+const a = 1;\n@@UNTRACKED@@\n\n@@ORCH_SNAPSHOT_END@@\n";
  queueCommand(worktreeSnapshotCommand(), ...[[snap], [snap]].map(([output]) => ({ exitCode: 0, output })));
  queueCommand("check-a", { exitCode: 0, output: "ok" });

  const ctx = { threadId: "thr_stage_config", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Stage reasoning run", lane: "lite", autonomy: "supervised" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const submittedRaw = await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    {
      runId,
      planGeneration: 1,
      lane: "lite",
      tasks: [
        {
          id: "T1",
          title: "Task",
          description: "Change src/a.ts",
          files: ["src/a.ts"],
          constraints: "",
          criteriaIds: ["C1"],
          ui: true,
          kind: "ui",
          deps: [],
        },
      ],
      criteria: [{ id: "C1", criterion: "Works", verify: "check-a", command: "check-a" }],
      protectedPaths: [],
      verifyDone: [],
    },
    ctx,
  );
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "stage config worker spawned");
  await waitForWorker(harness, runId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Implemented" });
  await waitFor(
    () => sendCalls.some((call) => /Review round 1\/2 — runner-owned digest/.test(call.input[0].text)),
    "stage config review handoff",
  );
  const argsPath = /\/tmp\/orchestrate-review-[^\s`]+\.json/.exec(
    sendCalls.find((call) => /Review round 1\/2 — runner-owned digest/.test(call.input[0].text)).input[0].text,
  )[0];
  const args = JSON.parse(files.get(argsPath));
  assert.equal(args.models, undefined);
  assert.equal(args.reasoningLevels, undefined);
  assert.match(args.prompts.reviewCorrectness, /Special review\./);
  assert.match(args.prompts.reviewStandards, /Special review\./);
  assert.match(args.prompts.reviewUi, /Special review\./);
  assert.match(args.prompts.reviewVerify, /Special verify\./);
  assert.match(args.prompts.reviewAcceptance, /Special acceptance\./);
  const stageHandoff = sendCalls.map((call) => call.input[0].text).join("\n");
  assert.match(stageHandoff, /s\|__MODEL__\|review-special-model\|g/);
  assert.match(stageHandoff, /s\|__VERIFY_MODEL__\|verify-special-model\|g/);
  assert.match(stageHandoff, /s\|__ACCEPTANCE_MODEL__\|acceptance-special-model\|g/);
  assert.match(stageHandoff, /s\|__REASONING__\|high\|g/);
  assert.match(stageHandoff, /s\|__VERIFY_REASONING__\|high\|g/);
  assert.match(stageHandoff, /s\|__ACCEPTANCE_REASONING__\|high\|g/);
  const stageRaw = await harness.behavior.callAgentTool("orchestrate_stage", { stage: "review" }, ctx);
  const stage = JSON.parse(typeof stageRaw === "string" ? stageRaw : JSON.stringify(stageRaw));
  assert.equal(stage.reasoningLevel, "low");
  const stagesCli = await harness.behavior.runCli(["stages", "--json"], {});
  assert.equal(stagesCli.exitCode, 0, stagesCli.stderr);
  const stageRow = JSON.parse(stagesCli.stdout).find((row) => row.stage === "review");
  assert.equal(stageRow.reasoningLevel, "low");
});

test("runner-owned digest rounds localize review, cap confirmation for blocking findings, reuse verification and escalate reasoning", async () => {
  const env = await setup({ settings: { runReviewPolicy: "lenses" } });
  const { harness, commands, queueCommand, sendCalls, settle, spawnCalls, files: envFiles } = env;
  const snapshotOutput = (files, diff) =>
    [
      "@@ORCH_SNAPSHOT_BEGIN@@",
      "@@HEAD@@",
      "head123",
      "@@FILES@@",
      ...files,
      "@@DIFFSTAT@@",
      " 1 file changed",
      "@@DIFF@@",
      diff,
      "@@UNTRACKED@@",
      "",
      "@@ORCH_SNAPSHOT_END@@",
    ].join("\n");
  const snapA = snapshotOutput(
    ["src/a.ts", "docs/huge.md"],
    [
      "diff --git a/docs/huge.md b/docs/huge.md",
      "--- a/docs/huge.md",
      "+++ b/docs/huge.md",
      "+unrelated dirty documentation",
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "+const a = 1;",
    ].join("\n"),
  );
  const snapB = snapshotOutput(["styles.css"], "+a { color: red; }");
  const snapC = snapshotOutput(["styles.css"], "+a { color: blue; }");
  const hashA = parseWorktreeSnapshot(snapA).treeHash;
  const hashB = parseWorktreeSnapshot(snapB).treeHash;
  const hashC = parseWorktreeSnapshot(snapC).treeHash;
  queueCommand(
    worktreeSnapshotCommand(),
    ...[[snapA], [snapA], [snapB], [snapB], [snapC], [snapC], [snapC]].map(([output]) => ({
      exitCode: 0,
      output,
    })),
  );
  queueCommand("check-a", { exitCode: 0, output: "ok" }, { exitCode: 0, output: "ok" }, { exitCode: 0, output: "ok" });

  const ctx = { threadId: "thr_digest_run", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Digest review run", lane: "lite", autonomy: "supervised" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const plan = {
    planGeneration: 1,
    lane: "lite",
    tasks: [
      {
        id: "T1",
        title: "UI fix",
        description: "Change the visible control",
        files: ["src/a.ts"],
        constraints: "",
        criteriaIds: ["C1"],
        ui: true,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Control works", verify: "check-ui", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
  };
  const submittedRaw = await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, ctx);
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "digest worker spawned");
  await waitForWorker(harness, runId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Implemented" });
  await waitFor(
    () => sendCalls.some((call) => /Review round 1\/2 — runner-owned digest \(correctness, standards, ui\)/.test(call.input[0].text)),
    "round 1 digest handoff",
  );
  const argsForRound = (round) => {
    const suffix = `-T1-r${round}.json`;
    const path = [...envFiles.keys()].find((key) => key.startsWith("/tmp/orchestrate-review-") && key.endsWith(suffix));
    assert.ok(path, `review args file written for round ${round}`);
    return JSON.parse(envFiles.get(path));
  };
  const round1Args = argsForRound(1);
  assert.equal(round1Args.reasoningLevels, undefined);
  assert.match(round1Args.risk, /^(low|normal|high)$/);
  const promptHandoff = (round) =>
    sendCalls.find((call) => new RegExp(`Review round ${round}/`).test(call.input[0].text)).input[0].text;
  const round1Prompt = promptHandoff(1);
  assert.match(round1Prompt, /s\|__REASONING__\|medium\|g/);
  assert.match(round1Prompt, /s\|__VERIFY_REASONING__\|low\|g/);
  assert.match(round1Prompt, /s\|__ACCEPTANCE_REASONING__\|low\|g/);
  assert.deepEqual(round1Args.lenses, ["correctness", "standards", "ui"]);
  assert.equal(round1Args.evidence.treeHash, hashA);
  assert.equal(round1Args.evidence.commands[0].criterionId, "C1");
  assert.equal(round1Args.evidence.commands[0].exitCode, 0);
  assert.match(round1Args.evidence.digest, /src\/a\.ts/);
  assert.doesNotMatch(round1Args.evidence.digest, /docs\/huge\.md|unrelated dirty documentation/);
  assert.match(round1Args.evidence.digest, /round 1 scoped to task files/);
  assert.match(round1Args.evidence.digest, /exit 0/);
  assert.match(round1Args.prompts.reviewCorrectness, /runner evidence digest/i);

  const reviewTool = async (payload) => {
    const raw = await harness.behavior.callAgentTool(
      "orchestrate_run_review",
      {
        runId,
        taskKey: "T1",
        summary: "Reviewed on the runner digest.",
        citations: ["src/a.ts:1"],
        ...payload,
      },
      { ...ctx, threadId: "th_1" },
    );
    return JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  };
  await reviewTool({
    treeHash: hashA,
    round: 1,
    verdict: "fixed",
    lenses: [
      { lens: "correctness", findings: 0, unverified: [] },
      { lens: "standards", findings: 0, unverified: [] },
      { lens: "ui", findings: 1, blocking: 0, unverified: [] },
    ],
  });

  await settle("th_1", "completed", { lastAssistantText: "Fixed UI finding" });
  await waitFor(
    () => sendCalls.some((call) => /Review round 2\/2 — runner-owned digest \(ui\)/.test(call.input[0].text)),
    "localized delta round",
  );
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.cards[0].reviewRounds === 1;
  }, "round 1 recorded");
  const round2Args = argsForRound(2);
  assert.deepEqual(round2Args.lenses, ["ui"]);
  assert.equal(round2Args.evidence.treeHash, hashB);
  assert.match(round2Args.evidence.digest, /styles\.css/);
  assert.match(promptHandoff(2), /s\|__REASONING__\|medium\|g/, "generalist runs at the escalated active focus level");
  const afterRound2 = await harness.behavior.callRpc("run_get", { runId });
  assert.equal(afterRound2.run.cards[0].pendingReview.round, 2);

  await reviewTool({
    treeHash: hashB,
    round: 2,
    verdict: "fixed",
    lenses: [{ lens: "ui", findings: 1, blocking: 1, unverified: [] }],
  });
  await settle("th_1", "completed", { lastAssistantText: "Fixed blocking UI finding" });
  const confirmSend = await waitFor(
    () => sendCalls.find((call) => /Review round 3\/2 — runner-owned digest \(ui\)[\s\S]*confirmation round for blocking findings/.test(call.input[0].text)),
    "blocking confirmation handoff",
  );
  assert.match(confirmSend.input[0].text, /pass confirm: true/);
  const round3Args = argsForRound(3);
  assert.deepEqual(round3Args.lenses, ["ui"]);
  assert.equal(round3Args.evidence.treeHash, hashC);
  assert.match(promptHandoff(3), /s\|__REASONING__\|medium\|g/, "confirmation generalist keeps the active focus level");

  await assert.rejects(
    () =>
      reviewTool({
        treeHash: hashC,
        round: 3,
        verdict: "passed",
        lenses: [{ lens: "ui", findings: 0, unverified: [] }],
      }),
    /confirmation round for blocking findings; pass confirm: true/,
  );
  await reviewTool({
    treeHash: hashC,
    round: 3,
    confirm: true,
    verdict: "passed",
    lenses: [{ lens: "ui", findings: 0, unverified: [] }],
  });

  // Verification commands ran once per changed tree (3), not again on the unchanged cache hit.
  assert.equal(commands.filter((entry) => entry.command === "check-a").length, 3);
  await settle("th_1", "completed", { lastAssistantText: "Confirmed clean" });
  const finished = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "Run awaits acceptance after clean confirmation");
  const card = finished.cards[0];
  assert.equal(card.reviewRounds, 3);
  assert.equal(card.review.round, 3);
  assert.equal(card.review.treeHash, hashC);
  assert.equal(card.review.verdict, "passed");
  assert.equal(card.pendingReview, undefined);
});


test("cap-blocked retry resumes with one localized confirmation, not a fresh full review, and filters infra prompt", async () => {
  const env = await setup({ settings: { runReviewPolicy: "lenses" } });
  const { harness, queueCommand, sendCalls, settle, spawnCalls, files: envFiles } = env;
  const snap = (label, fileHash) =>
    [
      "@@ORCH_SNAPSHOT_BEGIN@@",
      "@@HEAD@@",
      "head123",
      "@@HASH@@",
      `git-${label}`,
      "@@FILEHASH@@",
      `${fileHash}\tsrc/a.ts`,
      "@@FILES@@",
      "src/a.ts",
      "@@DIFFSTAT@@",
      " 1 file changed",
      "@@DIFF@@",
      `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n+const a = ${label};`,
      "@@UNTRACKED@@",
      "",
      "@@ORCH_SNAPSHOT_END@@",
    ].join("\n");
  const snapA = snap("a", "hashA");
  const snapB = snap("b", "hashB");
  const snapC = snap("c", "hashC");
  const snapD = snap("d", "hashD");
  const snapE = snap("e", "hashE");
  const hashOf = (out) => parseWorktreeSnapshot(out).treeHash;
  queueCommand(
    worktreeSnapshotCommand(),
    ...[
      ...[snapA, snapB, snapC, snapD].flatMap((out) => [out, out]),
      snapE,
      snapE,
      snapE,
      snapE,
    ].map((output) => ({ exitCode: 0, output })),
  );
  const ctx = { threadId: "thr_cap_retry", projectId: "p1", signal: new AbortController().signal };
  const created = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_run",
      { objective: "Cap retry run", lane: "lite", autonomy: "supervised" },
      ctx,
    ),
  );
  const runId = created.run.id;
  const plan = {
    planGeneration: 1,
    lane: "lite",
    tasks: [
      {
        id: "T1",
        title: "Work",
        description: "Change the file",
        files: ["src/a.ts"],
        constraints: "",
        criteriaIds: ["C1"],
        ui: true,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Works", verify: "check-ui", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
  };
  const submitted = JSON.parse(
    await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, ctx),
  );
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "first worker");
  await waitForWorker(harness, runId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  await waitFor(
    () => sendCalls.some((call) => /Review round 1\/2 — /.test(call.input[0].text)),
    "round 1 handoff",
  );
  const review = async (round, treeHash, verdict, confirm = false) =>
    harness.behavior.callAgentTool(
      "orchestrate_run_review",
      {
        runId,
        taskKey: "T1",
        treeHash,
        round,
        ...(confirm ? { confirm: true } : {}),
        verdict,
        summary: `Round ${round} ${verdict}`,
        citations: ["src/a.ts:1"],
        lenses:
          round === 1
            ? [
                { lens: "correctness", findings: 0, unverified: [] },
                { lens: "standards", findings: 1, blocking: 1, unverified: [] },
                { lens: "ui", findings: 0, unverified: [] },
              ]
            : [{ lens: "standards", findings: 1, blocking: 1, unverified: [] }],
      },
      { ...ctx, threadId: "th_1" },
    );

  await review(1, hashOf(snapA), "fixed");
  await settle("th_1", "completed", { lastAssistantText: "Fixed round 1" });
  await waitFor(
    () => sendCalls.some((call) => /Review round 2\/2 — .*\(standards\)/.test(call.input[0].text)),
    "round 2 localized handoff",
  );
  await review(2, hashOf(snapB), "fixed");
  await settle("th_1", "completed", { lastAssistantText: "Fixed round 2" });
  await waitFor(
    () => sendCalls.some((call) => /Review round 3\/2 — .*\(standards\)[\s\S]*confirmation round/.test(call.input[0].text)),
    "round 3 confirmation handoff",
  );
  await review(3, hashOf(snapC), "fixed", true);
  await settle("th_1", "completed", { lastAssistantText: "Fixed round 3" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "blocked" && /Review round cap reached/.test(res.run.cards[0].lastError ?? "")
      ? res.run
      : null;
  }, "cap blocked after confirmation fix");
  assert.equal(blocked.cards[0].reviewRounds, 3);

  await harness.behavior.callRpc("run_retry_blocked", { runId });
  await waitFor(() => spawnCalls.length === 2, "retry worker");
  const retryPrompt = spawnCalls[1].prompt;
  assert.doesNotMatch(retryPrompt, /Previous attempt\/review feedback to address:[\s\S]*Review round cap reached/);
  assert.match(retryPrompt, /run only the failing test once/i);
  await waitForWorker(harness, runId, "th_2");
  await settle("th_2", "completed", { lastAssistantText: "Retry done" });
  const localizedSend = await waitFor(
    () => sendCalls.find((call) => /Review round 3\/2 — .*\(standards\)[\s\S]*confirmation round/.test(call.input[0].text)),
    "cap retry localized confirmation handoff",
  );
  assert.match(localizedSend.input[0].text, /pass confirm: true/);
  assert.equal(sendCalls.filter((call) => /Review round 1\/2/.test(call.input[0].text)).length, 1);
  const argsPath = [...envFiles.keys()].find((key) => key.endsWith("-T1-r3.json"));
  const args = JSON.parse(envFiles.get(argsPath));
  assert.deepEqual(args.lenses, ["standards"]);
  assert.equal(args.round, 3);
  assert.match(localizedSend.input[0].text, /s\|__REASONING__\|medium\|g/);
  const afterRetry = await harness.behavior.callRpc("run_get", { runId });
  assert.equal(afterRetry.run.cards[0].reviewRounds, 2);
});

test("a passed review is reused when tree drift only changes unrelated files", async () => {
  const env = await setup({ settings: { runReviewPolicy: "lenses" } });
  const { harness, queueCommand, sendCalls, settle, spawnCalls } = env;
  const snap = (label, cssHash) =>
    [
      "@@ORCH_SNAPSHOT_BEGIN@@",
      "@@HEAD@@",
      "same-head",
      "@@HASH@@",
      `git-${label}`,
      "@@FILEHASH@@",
      "hashA\tsrc/a.ts",
      `${cssHash}\tstyles.css`,
      "@@FILES@@",
      "src/a.ts",
      "styles.css",
      "@@DIFFSTAT@@",
      " 2 files changed",
      "@@DIFF@@",
      `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n+const a = 1;`,
      `diff --git a/styles.css b/styles.css\n--- a/styles.css\n+++ b/styles.css\n+a { color: ${label}; }`,
      "@@UNTRACKED@@",
      "",
      "@@ORCH_SNAPSHOT_END@@",
    ].join("\n");
  const snapA = snap("red", "css1");
  const snapB = snap("blue", "css2");
  const hashA = parseWorktreeSnapshot(snapA).treeHash;
  queueCommand(
    worktreeSnapshotCommand(),
    ...[snapA, snapA, snapB, snapB, snapB, snapB].map((output) => ({ exitCode: 0, output })),
  );
  const ctx = { threadId: "thr_drift_reuse", projectId: "p1", signal: new AbortController().signal };
  const created = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_run",
      { objective: "Drift reuse run", lane: "lite", autonomy: "supervised" },
      ctx,
    ),
  );
  const runId = created.run.id;
  const plan = {
    planGeneration: 1,
    lane: "lite",
    tasks: [
      {
        id: "T1",
        title: "Task",
        description: "Change only src/a.ts",
        files: ["src/a.ts"],
        constraints: "",
        criteriaIds: ["C1"],
        ui: false,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Works", verify: "check", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
  };
  const submitted = JSON.parse(
    await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, ctx),
  );
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "worker spawn");
  await waitForWorker(harness, runId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  await waitFor(
    () => sendCalls.some((call) => /Review round 1\/2/.test(call.input[0].text)),
    "round 1 handoff",
  );
  await harness.behavior.callAgentTool(
    "orchestrate_run_review",
    {
      runId,
      taskKey: "T1",
      treeHash: hashA,
      round: 1,
      verdict: "passed",
      summary: "Passed on tree A",
      citations: ["src/a.ts:1"],
      lenses: [
        { lens: "correctness", findings: 0, unverified: [] },
        { lens: "standards", findings: 0, unverified: [] },
      ],
    },
    { ...ctx, threadId: "th_1" },
  );
  await settle("th_1", "completed", { lastAssistantText: "Still done" });
  const finished = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "passed review reused across unrelated drift");
  assert.equal(finished.cards[0].review.round, 1);
  assert.equal(finished.cards[0].review.treeHash, hashA);
  assert.match(finished.cards[0].evidence ?? "", /Review evidence reused/);
  assert.equal(sendCalls.some((call) => /Review round 2\/2/.test(call.input[0].text)), false);
});

test("runner blocks when the worktree changes after a passed review", async () => {
  const env = await setup({ settings: { runReviewPolicy: "lenses" } });
  const { harness, queueCommand, sendCalls, settle, spawnCalls } = env;
  const snap = (content, hash) =>
    [
      "@@ORCH_SNAPSHOT_BEGIN@@",
      "@@HEAD@@",
      "same-head",
      "@@HASH@@",
      `git-${hash}`,
      "@@FILEHASH@@",
      `${hash}\tsrc/a.ts`,
      "@@FILES@@",
      "src/a.ts",
      "@@DIFFSTAT@@",
      " 1 file changed",
      "@@DIFF@@",
      `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n+${content}`,
      "@@UNTRACKED@@",
      "",
      "@@ORCH_SNAPSHOT_END@@",
    ].join("\n");
  const snapA = snap("const a = 1;", "hashA");
  const snapB = snap("const a = 2;", "hashB");
  const hashA = parseWorktreeSnapshot(snapA).treeHash;
  queueCommand(worktreeSnapshotCommand(), ...[snapA, snapA, snapB, snapB, snapB, snapB].map((output) => ({ exitCode: 0, output })));
  const ctx = { threadId: "thr_post_pass_drift", projectId: "p1", signal: new AbortController().signal };
  const created = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_run",
      { objective: "Post-pass drift", lane: "lite", autonomy: "supervised" },
      ctx,
    ),
  );
  const runId = created.run.id;
  const submitted = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_run_plan",
      {
        runId,
        planGeneration: 1,
        lane: "lite",
        tasks: [
          {
            id: "T1",
            title: "Task",
            description: "Change src/a.ts",
            files: ["src/a.ts"],
            constraints: "",
            criteriaIds: ["C1"],
            ui: false,
            deps: [],
          },
        ],
        criteria: [{ id: "C1", criterion: "Works", verify: "check", command: "check-a" }],
        protectedPaths: [],
        verifyDone: [],
      },
      ctx,
    ),
  );
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "worker spawn");
  await waitForWorker(harness, runId, "th_1");
  queueCommand("check-a", { exitCode: 0, output: "ok" }, { exitCode: 0, output: "ok" });
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  await waitFor(() => sendCalls.some((call) => /Review round 1\/2/.test(call.input[0].text)), "round 1 handoff");
  await harness.behavior.callAgentTool(
    "orchestrate_run_review",
    {
      runId,
      taskKey: "T1",
      treeHash: hashA,
      round: 1,
      verdict: "passed",
      summary: "Passed on tree A",
      citations: ["src/a.ts:1"],
      lenses: [
        { lens: "correctness", findings: 0, unverified: [] },
        { lens: "standards", findings: 0, unverified: [] },
      ],
    },
    { ...ctx, threadId: "th_1" },
  );
  await settle("th_1", "completed", { lastAssistantText: "Edited after passing" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "blocked" ? res.run : null;
  }, "post-pass edit blocks the card");
  assert.match(blocked.cards[0].lastError, /Review tree changed after a passed verdict/);
  assert.equal(sendCalls.some((call) => /Review round 2\/2/.test(call.input[0].text)), false, "no extra review round is spent");
});

test("guard before spawn restores protected drift and blocks without spawning a worker", async () => {
  const env = await setup({ files: { "/repo/tests/keep.py": "keep" } });
  const { harness, files, spawnCalls, sendCalls, settle } = env;
  const ctx = { threadId: "thr_guard", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Guard before spawn", lane: "lite", autonomy: "supervised" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const plan = {
    planGeneration: 1,
    lane: "lite",
    tasks: [
      {
        id: "T1",
        title: "Protected drift",
        description: "Change behavior",
        files: [],
        constraints: "",
        criteriaIds: ["C1"],
        ui: false,
        deps: [],
      },
    ],
    criteria: [{ id: "C1", criterion: "Works", verify: "check-a", command: "check-a" }],
    protectedPaths: ["tests/keep.py"],
    verifyDone: [],
  };
  const submittedRaw = await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, ctx);
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "worker spawned");
  await waitForWorker(harness, runId, "th_1");
  env.queueCommand("check-a", { exitCode: 1, output: "boom" }, { exitCode: 1, output: "boom" });
  await settle("th_1", "completed", { lastAssistantText: "Broken" });
  const firstRetry = await waitFor(
    () => sendCalls.find((call) => /Verification failed|exited 1|boom/.test(call.input[0].text)),
    "first retry sent",
  );
  assert.match(firstRetry.input[0].text, /exited 1|boom/);
  await settle("th_1", "completed", { lastAssistantText: "Still broken" });
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "blocked";
  }, "card blocked after two failed verifications");
  files.set("/repo/tests/keep.py", "tampered");
  await harness.behavior.callRpc("run_retry_blocked", { runId });
  const blockedByGuard = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "blocked" && res.run.cards[0].lastError?.includes("restored its approved baseline")
      ? res.run
      : null;
  }, "guard blocks before spawn");
  assert.equal(files.get("/repo/tests/keep.py"), "keep");
  assert.equal(spawnCalls.length, 1, "no second worker spawned after guard failure");
  assert.match(blockedByGuard.cards[0].lastError, /restored its approved baseline/);
  assert.ok(env.boardTasks()[0].notes.some((note) => /blocked before spawn/.test(note.text)));
  // Stopping a blocked Goal releases the card so it does not remain "blocked" under a cancelled Run.
  const stopped = await harness.behavior.callRpc("run_cancel", { runId });
  assert.equal(stopped.run.status, "cancelled");
  assert.equal(stopped.run.cards[0].status, "pending");
  await assert.rejects(
    () => harness.behavior.callRpc("run_retry_blocked", { runId }),
    /not blocked/i,
  );
});

test("protected guard adopts committed changes when protected paths are clean in git", async () => {
  const env = await setup({ files: { "/repo/tests/keep.py": "old baseline\n" } });
  const { harness, spawnCalls, settle, files, queueCommand } = env;
  const statusCommand = `git status --porcelain --untracked-files=no -- ${shellQuote("tests/keep.py")}`;
  const diffCommand = `git diff --name-only ${shellQuote("head-1")} ${shellQuote("head-2")} -- ${shellQuote("tests/keep.py")}`;
  queueCommand(
    "git rev-parse HEAD",
    { exitCode: 0, output: "head-1\n" },
    { exitCode: 0, output: "head-1\n" },
    { exitCode: 0, output: "head-2\n" },
    { exitCode: 0, output: "head-2\n" },
  );
  queueCommand(statusCommand, { exitCode: 0, output: "" });
  queueCommand(diffCommand, { exitCode: 0, output: "tests/keep.py\n" });
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  await openGoalWithPacket(env, {
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
    protectedPaths: ["tests/keep.py"],
  });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  // Another session commits a new baseline for the protected file while this card runs.
  files.set("/repo/tests/keep.py", "new committed baseline\n");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" || res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "goal finishes with the committed protected baseline");
  assert.equal(done.progress.green, 1);
  assert.equal(files.get("/repo/tests/keep.py"), "new committed baseline\n");
  await harness.lifecycle.dispose();
});

test("T8: an 8-task / 11-criterion verify-only Run plans, reviews, verifies and materializes", async () => {
  const env = await setup();
  const { harness, spawnCalls, settle, boardTasks, boardGroups } = env;
  const ctx = { threadId: "thr_t8", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "T8 verify-only scale run", lane: "full", autonomy: "auto" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const criterionIds = (n) => {
    if (n === 1) return ["C1", "C2"];
    if (n === 2) return ["C3", "C4"];
    if (n === 3) return ["C5", "C6"];
    return [`C${n + 3}`];
  };
  const tasks = Array.from({ length: 8 }, (_, index) => {
    const n = index + 1;
    return {
      id: `T${n}`,
      title: `Task ${n}`,
      description: `Verify-only task ${n}`,
      ...(n % 2 === 0 ? { files: [] } : {}),
      constraints: "",
      criteriaIds: criterionIds(n),
      ui: false,
      deps: n === 1 ? [] : [`T${n - 1}`],
    };
  });
  const criteria = Array.from({ length: 11 }, (_, index) => {
    const n = index + 1;
    return {
      id: `C${n}`,
      criterion: `Criterion ${n}`,
      verify: `check-${n}`,
      command: `check-${n}`,
    };
  });
  const plan = {
    planGeneration: 1,
    lane: "full",
    tasks,
    criteria,
    protectedPaths: [],
    verifyDone: [],
    finalChecks: [],
  };
  const submittedRaw = await harness.behavior.callAgentTool("orchestrate_run_plan", { runId, ...plan }, ctx);
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  assert.equal(submitted.run.plan.tasks.length, 8);
  assert.equal(submitted.run.plan.criteria.length, 11);
  assert.ok(submitted.run.plan.tasks.every((task) => Array.isArray(task.files) && task.files.length === 0));
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  for (let n = 1; n <= 8; n += 1) {
    await waitFor(() => spawnCalls.length === n, `task ${n} worker spawned`);
    const threadId = `th_${n}`;
    await waitForWorker(harness, runId, threadId);
    await settle(threadId, "completed", { lastAssistantText: `Done ${n}` });
  }
  const completed = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "complete" ? res.run : null;
  }, "T8 Run completes");
  assert.equal(completed.progress.green, 8);
  assert.equal(completed.cards.length, 8);
  const group = boardGroups().find((item) => item.name === "T8 verify-only scale run");
  assert.ok(group);
  assert.equal(boardGroups().filter((item) => item.name === "T8 verify-only scale run").length, 1);
  const groupTasks = boardTasks().filter((task) => task.group === group.id);
  assert.equal(groupTasks.length, 8);
  assert.equal(groupTasks.find((task) => task.title === "Task 1").state, "done");
  assert.equal(groupTasks.find((task) => task.title === "Task 8").state, "done");
});

test("thread Run provenance keeps per-question choices and run_get exposes card threadId and evidence", async () => {
  const env = await setup();
  const { harness, spawnCalls, settle } = env;
  const ctx = { threadId: "thr_prov", projectId: "p1", signal: new AbortController().signal };
  const outcome = (question, choice) => ({
    question,
    choice,
    confidence: 0.92,
    confident: true,
    threshold: 0.7,
    probabilities: [{ label: choice, probability: 0.92 }],
    model: "judge-1",
    latencyMs: 42,
  });
  const raw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    {
      objective: "Provenance choices run",
      lane: "lite",
      autonomy: "supervised",
      provenance: {
        source: "model-advised",
        choices: {
          invocation: outcome("invocation", "orchestrate"),
          lane: outcome("lane", "lite"),
          autonomy: outcome("autonomy", "supervised"),
        },
        lane: outcome("lane", "lite"),
        autonomy: outcome("autonomy", "supervised"),
        model: "judge-1",
        latencyMs: 42,
        at: 123456,
      },
    },
    ctx,
  );
  const created = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  const provenance = created.run.provenance.config;
  assert.equal(provenance.source, "model-advised");
  assert.equal(provenance.choices.lane.choice, "lite");
  assert.equal(provenance.choices.invocation.choice, "orchestrate");
  assert.equal(provenance.choices.autonomy.choice, "supervised");
  assert.equal(provenance.choices.lane.confidence, 0.92);
  assert.equal(provenance.at, 123456);

  const runId = created.run.id;
  const plan = {
    planGeneration: 1,
    lane: "lite",
    tasks: [{ id: "T1", title: "Task", description: "Do task", criteriaIds: ["C1"] }],
    criteria: [{ id: "C1", criterion: "Command passes", verify: "exit 0", command: "check-a" }],
  };
  const submittedRaw = await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    { runId, ...plan },
    ctx,
  );
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
  });
  await waitFor(() => spawnCalls.length === 1, "provenance task spawned");
  await waitForWorker(harness, runId, "th_1");
  const running = (await harness.behavior.callRpc("run_get", { runId })).run;
  assert.equal(running.cards[0].threadId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  const awaiting = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "provenance task awaits review");
  assert.match(awaiting.cards[0].evidence ?? "", /check-a/);
  await harness.behavior.callRpc("run_cancel", { runId });
  await harness.behavior.callRpc("run_clear", { runId });
});

test("preflight advice is hashed, TTL-scoped and cleared mismatch; decision config exposes the infer toggle", async () => {
  const env = await setup();
  const { harness } = env;
  const set = await harness.behavior.callRpc("preflight_advice_set", {
    threadId: "thr_a",
    text: "  /orchestrate add X\n",
    lane: "full",
    autonomy: "auto",
    source: "model-advised",
    choices: {
      lane: { question: "lane", choice: "full", confidence: 0.9, confident: true, threshold: 0.7, probabilities: [], model: "jev", latencyMs: 10 },
      autonomy: { question: "autonomy", choice: "auto", confidence: 0.8, confident: true, threshold: 0.7, probabilities: [], model: "jev", latencyMs: 10 },
    },
  });
  assert.equal(set.advice.lane, "full");
  const hit = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_a",
    text: "/orchestrate add X",
  });
  assert.equal(hit.advice.lane, "full");
  assert.equal(hit.advice.autonomy, "auto");
  const consumed = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_a",
    text: "/orchestrate add X",
  });
  assert.equal(consumed.advice, null);
  const longRequest = "build a long request ".repeat(250);
  await harness.behavior.callRpc("preflight_advice_set", {
    projectId: "p1",
    text: longRequest,
    lane: "lite",
    autonomy: "supervised",
    source: "model-advised",
  });
  const longHit = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_new",
    projectId: "p1",
    text: longRequest,
  });
  assert.equal(longHit.advice.lane, "lite");
  const longAgain = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_other",
    projectId: "p1",
    text: longRequest,
  });
  assert.equal(longAgain.advice, null);
  const miss = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_a",
    text: "different request",
  });
  assert.equal(miss.advice, null);
  const otherThread = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_b",
    text: "/orchestrate add X",
  });
  assert.equal(otherThread.advice, null);
  await harness.behavior.callRpc("preflight_advice_set", {
    projectId: "p1",
    text: "/orchestrate add Y",
    lane: "lite",
    autonomy: "supervised",
    source: "human-chosen",
  });
  const newThread = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_brand_new",
    projectId: "p1",
    text: "add Y",
  });
  assert.equal(newThread.advice?.lane, "lite");
  assert.equal(newThread.advice?.autonomy, "supervised");
  const wrongProject = await harness.behavior.callRpc("preflight_advice_get", {
    threadId: "thr_brand_new",
    projectId: "p2",
    text: "add Y",
  });
  assert.equal(wrongProject.advice, null);

  const cfg = await harness.behavior.callRpc("decision_config", null);
  assert.equal(cfg.inferRunConfigEnabled, true);
  // Model is unconfigured in this harness, so effective inference stays off.
  assert.equal(cfg.inferRunConfigEffective, false);
});

test("goal approval enforces strict CAS and refuses orphan proposed drafts", async () => {
  const env = await setup();
  const { harness, files } = env;
  await openGoalWithPacket(env, {
    objective: "CAS goal",
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  });
  const pending = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(pending.status, "awaiting_approval");
  await assert.rejects(
    harness.behavior.callRpc("goal_approve", { projectId: "p1" }),
    /requires the current planVersion/,
  );
  await assert.rejects(
    harness.behavior.callRpc("goal_approve", {
      projectId: "p1",
      planVersion: "wrong",
      planGeneration: pending.planGeneration,
    }),
    /planVersion wrong does not match/,
  );
  await assert.rejects(
    harness.behavior.callRpc("goal_approve", {
      projectId: "p1",
      planVersion: pending.planVersion,
      planGeneration: pending.planGeneration + 1,
    }),
    /does not match the current plan generation/,
  );

  // Simulate a record without recorded cards whose draft group is still on Kanvas.
  const runs = await env.api.storage.kv.get("runs");
  const stored = Object.values(runs).find((item) => item.objective === "CAS goal");
  stored.cards = [];
  await env.api.storage.kv.set("runs", runs);
  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  await assert.rejects(
    approveGoalRpc(reloaded, "p1"),
    /already has proposed draft cards/,
  );
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  assert.deepEqual(
    board.tasks.map((task) => task.state),
    ["proposed"],
    "orphan approval leaves the board untouched",
  );
  await reloaded.lifecycle.dispose();
});

test("legacy goal packets migrate into RunPlan idempotently, keep draft IDs and materialize once", async () => {
  const now = Date.now();
  const legacyBase = {
    projectId: "p1",
    location: { hostId: "h1", rootPath: "/repo", path: "/repo/kanvas.json" },
    limits: "",
    definitionOfDone: DEFAULT_DEFINITION_OF_DONE,
    status: "awaiting_approval",
    error: null,
    createdAt: now,
    updatedAt: now,
    originThreadId: null,
    plannerThreadId: null,
    plannerFeedback: null,
    planMarkdown: "# Legacy plan",
    protectedFiles: [],
    finalChecks: [],
    currentWorkerThreadId: null,
    origin: { kind: "board" },
    reviewPolicy: "commands-only",
    lane: "full",
    autonomy: "auto",
    planGeneration: 1,
    plan: null,
    planVersion: null,
    approval: null,
    provenance: { config: { source: "default" } },
    boardError: null,
  };
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [{ id: "LB", name: "Goal: Legacy board" }],
    tasks: [
      {
        id: "LB-01",
        title: "Card A",
        state: "proposed",
        group: "LB",
        deps: [],
        at: "2026-01-01T00:00:00Z",
        by: "human",
        desc: "Do A\n\nDone when: `check-a`",
        notes: [],
      },
    ],
  };
  const env = await setup({
    board,
    files: { "/repo/tests/test_a.py": "ok\n" },
  });
  const legacy = {
    ...legacyBase,
    id: "goal-legacy",
    objective: "Legacy board",
    doneWhen: "check-final",
    packet: {
      notes: "old packet",
      cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
      protectedPaths: ["tests/test_a.py"],
      verifyDone: ["check-extra"],
    },
    cards: [
      {
        key: "a",
        title: "Card A",
        desc: "Do A",
        deps: [],
        doneWhen: "check-a",
        id: "LB-01",
        status: "pending",
        attempts: 0,
        threadId: null,
        lastError: null,
        evidence: null,
        everStarted: false,
        commands: ["check-a"],
        criteriaIds: ["a"],
        proof: "observed",
      },
    ],
  };
  const legacyNoDraft = {
    ...legacyBase,
    id: "goal-legacy-2",
    projectId: "p2",
    objective: "Legacy matrix",
    doneWhen: "check-b",
    packet: {
      notes: "",
      cards: [{ key: "b", title: "Card B", desc: "Do B", deps: [], doneWhen: "check-b" }],
      protectedPaths: [],
      verifyDone: [],
    },
    cards: [],
  };
  await env.api.storage.kv.set("runs", { [legacy.id]: legacy, [legacyNoDraft.id]: legacyNoDraft });
  const { harness: r1, bb: api1 } = await env.harness.lifecycle.reload(plugin);
  const migrated = (await r1.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(migrated.status, "awaiting_approval");
  assert.equal(migrated.plan.criteria[0].id, "c-a");
  assert.equal(migrated.plan.tasks[0].criteriaIds[0], "c-a");
  const storedRuns = await api1.storage.kv.get("runs");
  assert.equal(storedRuns["goal-legacy"].packet, null);
  assert.equal(storedRuns["goal-legacy"].plan.tasks[0].id, "a");
  assert.deepEqual(storedRuns["goal-legacy"].plan.finalChecks, ["check-final", "check-extra"]);
  assert.deepEqual(storedRuns["goal-legacy"].cards[0].criteriaIds, ["c-a"]);
  assert.match(storedRuns["goal-legacy"].planVersion, /^[0-9a-f]{64}$/);
  const backup = await api1.storage.kv.get("runs_backup");
  assert.ok(backup && backup.raw, "raw runs map backed up before migration");
  assert.equal(Object.values(backup.raw).find((item) => item.id === "goal-legacy").packet.cards[0].key, "a");

  // Second load is idempotent: same stored record and no duplicate drafts.
  const snapshot = JSON.stringify(storedRuns);
  const { harness: r2, bb: api2 } = await r1.lifecycle.reload(plugin);
  const again = await r2.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.equal(again.goal.status, "awaiting_approval");
  const storedAgain = await api2.storage.kv.get("runs");
  assert.equal(JSON.stringify(storedAgain), snapshot);
  assert.equal(JSON.parse(env.files.get("/repo/kanvas.json")).tasks.length, 1);

  // Approve the migrated record: same draft ID promoted, no duplicate card.
  const approved = await approveGoalRpc(r2, "p1");
  assert.equal(approved.goal.status, "running");
  assert.equal(approved.goal.cards[0].id, "LB-01");
  const boardState = JSON.parse(env.files.get("/repo/kanvas.json"));
  assert.deepEqual(boardState.tasks.map((task) => task.id), ["LB-01"]);
  assert.ok(["todo", "doing"].includes(boardState.tasks[0].state));
  assert.equal(boardState.tasks[0].yolo, true);

  // A legacy packet with no recorded drafts materializes once at approval.
  await r2.behavior.callRpc("goal_stop", { projectId: "p1" });
  const noDraftView = (await r2.behavior.callRpc("goal_get", { projectId: "p2" })).goal;
  assert.equal(noDraftView.status, "awaiting_approval");
  const approved2 = await r2.behavior.callRpc("goal_approve", {
    projectId: "p2",
    planVersion: noDraftView.planVersion,
    planGeneration: noDraftView.planGeneration,
  });
  assert.equal(approved2.goal.status, "running");
  const board2 = JSON.parse(env.files.get("/repo/kanvas.json"));
  const matrixGroup = board2.groups.find((group) => group.name === "Legacy matrix");
  assert.ok(matrixGroup);
  const matrixTasks = board2.tasks.filter((task) => task.group === matrixGroup.id);
  assert.equal(matrixTasks.length, 1);
  assert.ok(["todo", "doing"].includes(matrixTasks[0].state));
  await r2.behavior.callRpc("goal_stop", { projectId: "p2" });
  await r2.lifecycle.dispose();
});

test("goal plan packets require an explicit ui boolean on every card", async () => {
  const env = await setup();
  const created = (
    await env.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Needs ui flag" })
  ).goal;
  await waitFor(() => env.spawnCalls.length === 1, "planner spawn");
  await assert.rejects(
    env.harness.behavior.callAgentTool(
      "orchestrate_goal_packet",
      {
        goalId: created.id,
        cards: [{ key: "a", title: "Screen", desc: "Build screen", deps: [], doneWhen: "check-a" }],
      },
      { threadId: "th_1", projectId: "p1", signal: new AbortController().signal },
    ),
    /must set ui to true or false/,
  );
  await env.harness.lifecycle.dispose();
});

test("Goal creation applies config origin defaults and per-goal review/autonomy overrides", async () => {
  assert.equal(CONFIG_DEFAULTS.goalReviewPolicy, "lenses", "shipped goal default is reviewed");
  const env = await setup({ settings: { goalReviewPolicy: "lenses", goalAutonomy: "supervised" } });
  const created = (
    await env.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Uses config defaults" })
  ).goal;
  assert.equal(created.reviewPolicy, "lenses");
  assert.equal(created.autonomy, "supervised");
  const overridden = (
    await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Overrides defaults",
      startMode: "parallel",
      reviewPolicy: "commands-only",
      autonomy: "auto",
    })
  ).goal;
  assert.equal(overridden.reviewPolicy, "commands-only");
  assert.equal(overridden.autonomy, "auto");
  await env.harness.lifecycle.dispose();

  const threadEnv = await setup({ settings: { runReviewPolicy: "commands-only", runAutonomy: "auto" } });
  const run = (
    await threadEnv.harness.behavior.callRpc("run_create", {
      projectId: "p1",
      objective: "Thread run defaults",
      originThreadId: "th_owner",
    })
  ).run;
  assert.equal(run.reviewPolicy, "commands-only");
  assert.equal(run.autonomy, "auto");
  await threadEnv.harness.lifecycle.dispose();
});

test("board Goals with reviewPolicy lenses use the runner-owned digest handoff like thread Runs", async () => {
  const env = await setup({
    settings: { goalReviewPolicy: "lenses", freshWorkerContext: false },
  });
  const { harness, spawnCalls, sendCalls, queueCommand, settle } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const created = (
    await rpc("goal_create", { projectId: "p1", objective: "Digest board lenses" })
  ).goal;
  assert.equal(created.reviewPolicy, "lenses");
  await waitFor(() => spawnCalls.length === 1, "planner spawn");
  await submitPacket(env, "th_1", created.id, [
    { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
  ]);
  const pending = (await rpc("run_get", { runId: created.id })).run;
  await rpc("run_approve", {
    runId: created.id,
    planVersion: pending.planVersion,
    planGeneration: pending.planGeneration,
  });
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  const workerId = "th_2";
  assert.match(spawnCalls[1].prompt, /Review handoff \(runner-owned digest\)/);
  queueCommand("check-a");
  await settle(workerId, "completed", { lastAssistantText: "Done" });
  await waitFor(
    () => sendCalls.some((call) => call.threadId === workerId && /runner-owned digest/.test(call.input[0].text)),
    "digest handoff sent to board Goal worker",
  );
  const saved = await recordRunReview(harness, { projectId: "p1", signal: new AbortController().signal }, created.id, workerId, "a");
  assert.equal(saved.saved, true);
  queueCommand("check-a");
  await settle(workerId, "completed", { lastAssistantText: "Reviewed" });
  const done = await waitFor(async () => {
    const run = (await rpc("run_get", { runId: created.id })).run;
    return run.status === "complete" ? run : null;
  }, "board digest goal complete");
  assert.equal(done.cards[0].review.verdict, "passed");
  await harness.lifecycle.dispose();
});

test("startup derives plan-only migrations, normalizes legacy cards, and leaves malformed packets untouched", async () => {
  const now = Date.now();
  const base = {
    projectId: "p1",
    location: { hostId: "h1", rootPath: "/repo", path: "/repo/kanvas.json" },
    objective: "Plan only legacy",
    doneWhen: "check-final",
    limits: "",
    definitionOfDone: DEFAULT_DEFINITION_OF_DONE,
    status: "awaiting_approval",
    error: null,
    createdAt: now,
    updatedAt: now,
    originThreadId: null,
    plannerThreadId: null,
    plannerFeedback: null,
    planMarkdown: "# Legacy plan-only",
    protectedFiles: [],
    finalChecks: [],
    currentWorkerThreadId: null,
    origin: { kind: "board" },
    reviewPolicy: "commands-only",
    lane: "full",
    autonomy: "auto",
    planGeneration: 1,
    approval: null,
    provenance: { config: { source: "default" } },
    boardError: null,
  };
  const plan = goalPacketToPlan({
    packet: {
      notes: "",
      cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
      protectedPaths: [],
      verifyDone: ["check-extra"],
    },
    doneWhen: "check-final",
    planGeneration: 1,
  });
  plan.finalChecks = [];
  const planOnly = {
    ...base,
    id: "goal-plan-only",
    packet: null,
    plan,
    planVersion: null,
    cards: [
      {
        key: "a",
        title: "Card A",
        desc: "Do A",
        deps: [],
        doneWhen: "legacy",
        id: "PO-01",
        status: "pending",
        attempts: 0,
        threadId: null,
        lastError: null,
        evidence: null,
        everStarted: false,
        commands: ["legacy"],
        criteriaIds: ["a"],
        proof: "judged",
      },
    ],
  };
  const malformedPacket = {
    ...base,
    id: "goal-malformed",
    projectId: "p2",
    objective: "Bad legacy packet",
    doneWhen: "check-bad",
    packet: {
      notes: "",
      cards: [
        { key: "a", title: "A", desc: "Do A", deps: ["b"], doneWhen: "check-a" },
        { key: "b", title: "B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
      ],
      protectedPaths: [],
      verifyDone: [],
    },
    plan: null,
    planVersion: null,
    cards: [],
  };
  const env = await setup();
  await env.api.storage.kv.set("runs", {
    [planOnly.id]: planOnly,
    [malformedPacket.id]: malformedPacket,
  });
  const { harness: r1, bb: api1 } = await env.harness.lifecycle.reload(plugin);
  const stored = await api1.storage.kv.get("runs");
  const migrated = stored["goal-plan-only"];
  assert.equal(migrated.packet, null);
  assert.deepEqual(migrated.plan.finalChecks, ["check-final", "check-extra"]);
  assert.match(migrated.planVersion, /^[0-9a-f]{64}$/);
  assert.deepEqual(migrated.cards[0].commands, ["check-a"]);
  assert.deepEqual(migrated.cards[0].criteriaIds, ["c-a"]);
  assert.equal(migrated.cards[0].doneWhen, "check-a");
  assert.equal(migrated.cards[0].proof, "observed");
  assert.deepEqual(migrated.finalChecks, [], "awaiting approval keeps finalChecks unset until approval");
  const bad = stored["goal-malformed"];
  assert.equal(bad.plan, null, "malformed packet is not partially converted");
  assert.equal(bad.packet.cards.length, 2);
  assert.equal(bad.planVersion, null);
  const backup = await api1.storage.kv.get("runs_backup");
  assert.ok(backup && backup.raw);
  assert.deepEqual(backup.raw["goal-plan-only"].plan.finalChecks, []);
  assert.equal(backup.raw["goal-malformed"].packet.cards.length, 2);
  const snapshot = JSON.stringify(stored);
  const { bb: api2 } = await r1.lifecycle.reload(plugin);
  assert.equal(JSON.stringify(await api2.storage.kv.get("runs")), snapshot);
  await r1.lifecycle.dispose();
});

test("approval rejects a draft card set missing an approved plan task without touching the board", async () => {
  const env = await setup();
  const { goalId } = await openGoalWithPacket(env, {
    objective: "Incomplete drafts",
    cards: [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ],
  });
  const runs = await env.api.storage.kv.get("runs");
  runs[goalId].cards = runs[goalId].cards.filter((card) => card.key !== "b");
  await env.api.storage.kv.set("runs", runs);
  const { harness: r, bb: api } = await env.harness.lifecycle.reload(plugin);
  const pending = (await r.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  await assert.rejects(
    () =>
      r.behavior.callRpc("goal_approve", {
        projectId: "p1",
        planVersion: pending.planVersion,
        planGeneration: pending.planGeneration,
      }),
    /Kanvas draft cards are missing task b/,
  );
  const board = JSON.parse(env.files.get("/repo/kanvas.json"));
  assert.equal(board.tasks.length, 2);
  assert.ok(board.tasks.every((task) => task.state === "proposed"));
  const stored = await api.storage.kv.get("runs");
  assert.equal(stored[goalId].status, "awaiting_approval");
  await r.lifecycle.dispose();
});

test("final checks come from the approved plan: explicit wins and doneWhen + verifyDone is the fallback", async () => {
  const env = await setup();
  const ctx = { threadId: "thr_final", projectId: "p1", signal: new AbortController().signal };
  const task = {
    id: "T1",
    title: "Final task",
    description: "Do the work",
    files: [],
    constraints: "",
    criteriaIds: ["C1"],
    ui: false,
    deps: [],
  };
  const criterion = { id: "C1", criterion: "Works", verify: "run check-a", command: "check-a" };
  const createdRaw = await env.harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Fallback final checks", doneWhen: "check-final", lane: "full", autonomy: "auto" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const submittedRaw = await env.harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    {
      runId,
      planGeneration: 1,
      lane: "full",
      tasks: [task],
      criteria: [criterion],
      verifyDone: ["check-extra"],
    },
    ctx,
  );
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  let stored = await env.api.storage.kv.get("runs");
  assert.deepEqual(stored[runId].plan.finalChecks, ["check-final", "check-extra"]);
  const approved = await env.harness.behavior.callRpc("run_approve", {
    runId,
    planVersion: submitted.run.planVersion,
    planGeneration: 1,
    source: "test",
  });
  assert.equal(approved.run.status, "running");
  stored = await env.api.storage.kv.get("runs");
  assert.deepEqual(stored[runId].plan.finalChecks, ["check-final", "check-extra"]);
  assert.deepEqual(stored[runId].finalChecks, ["check-final", "check-extra"]);
  assert.deepEqual(stored[runId].cards[0].commands, ["check-a"]);
  await waitFor(() => env.spawnCalls.length === 1, "final checks worker spawn");
  await env.harness.behavior.callRpc("run_cancel", { runId });
  await env.harness.lifecycle.dispose();

  const env2 = await setup();
  const created2Raw = await env2.harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Explicit final checks", doneWhen: "check-final", lane: "full", autonomy: "auto" },
    ctx,
  );
  const created2 = JSON.parse(typeof created2Raw === "string" ? created2Raw : JSON.stringify(created2Raw));
  await env2.harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    {
      runId: created2.run.id,
      planGeneration: 1,
      lane: "full",
      tasks: [task],
      criteria: [criterion],
      verifyDone: ["check-extra"],
      finalChecks: ["check-explicit"],
    },
    ctx,
  );
  const stored2 = await env2.api.storage.kv.get("runs");
  assert.deepEqual(stored2[created2.run.id].plan.finalChecks, ["check-explicit"]);
  await env2.harness.lifecycle.dispose();
});

test("fresh worker context retries in a new thread with the structured failure brief", async () => {
  const env = await setup({ settings: { freshWorkerContext: true } });
  const { harness, spawnCalls, sendCalls, queueCommand, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Fresh retry" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "c", title: "Card C", desc: "Do C", deps: [], doneWhen: "check-c" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "initial worker spawn after planner");
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateGoalCard, "c");
  queueCommand("check-c", { exitCode: 1, output: "assertion failed: C" }, { exitCode: 0, output: "C green" });
  await settle("th_2", "completed", { lastAssistantText: "Claimed done without fix" });
  await waitFor(() => spawnCalls.length === 3, "fresh retry worker spawn");
  assert.match(spawnCalls[2].prompt, /Previous attempt\/review feedback to address/);
  assert.match(spawnCalls[2].prompt, /assertion failed: C/);
  assert.match(spawnCalls[2].prompt, /Test value \+ red proof: add only tests\/checks that prove an observable behaviour or a real regression risk/);
  assert.equal(sendCalls.filter((call) => /Previous attempt/.test(call.input[0].text)).length, 0, "legacy resume prompt not sent");
  const afterRetry = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const card = res.goal.cards[0];
    return card.threadId && card.threadId !== "th_2" ? card.threadId : null;
  }, "fresh retry thread id");
  await settle(afterRetry, "completed", { lastAssistantText: "Fixed C" });
  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal completed after fresh retry");
  assert.equal(complete.cards[0].review ?? null, null);
  await harness.lifecycle.dispose();
});

test("fresh review round spawns a new worker with structured context and keeps medium backlog unverified", async () => {
  const env = await setup({ settings: { freshWorkerContext: true, runReviewPolicy: "lenses" } });
  const { harness, spawnCalls, sendCalls, commands, queueCommand, settle, boardTasks } = env;
  const snapshot = ["@@ORCH_SNAPSHOT_BEGIN@@", "@@HEAD@@", "head-fresh", "@@FILES@@", "src/a.ts", "@@DIFFSTAT@@", "1 file changed", "@@DIFF@@", "+const a = 1;", "@@UNTRACKED@@", "", "@@ORCH_SNAPSHOT_END@@"].join("\n");
  const treeHash = parseWorktreeSnapshot(snapshot).treeHash;
  queueCommand(worktreeSnapshotCommand(), ...Array.from({ length: 4 }, () => ({ exitCode: 0, output: snapshot })));
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  const ctx = { threadId: "thr_fresh_review", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool("orchestrate_run", { objective: "Fresh review", lane: "lite", autonomy: "supervised" }, ctx);
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const submittedRaw = await harness.behavior.callAgentTool("orchestrate_run_plan", {
    runId,
    planGeneration: 1,
    lane: "lite",
    tasks: [{ id: "T1", title: "UI fix", description: "Change control", files: ["src/a.ts"], constraints: "", criteriaIds: ["C1"], ui: true, deps: [] }],
    criteria: [{ id: "C1", criterion: "Control works", verify: "check-ui", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
  }, ctx);
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", { runId, planVersion: submitted.run.planVersion, planGeneration: 1 });
  await waitFor(() => spawnCalls.length === 1, "initial worker spawn");
  await settle("th_1", "completed", { lastAssistantText: "Implemented" });
  await waitFor(() => spawnCalls.length === 2, "fresh review worker spawn");
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateRole, "review");
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateStage, "review");
  assert.match(spawnCalls[1].prompt, /Fresh worker context for review round 1/);
  assert.match(spawnCalls[1].prompt, /## Task contract \(runner-owned\)/);
  assert.match(spawnCalls[1].prompt, /Review round 1\/2 — runner-owned digest/);
  assert.match(spawnCalls[1].prompt, /Objective: Fresh review/);
  assert.match(spawnCalls[1].prompt, /Task description: Change control/);
  assert.match(spawnCalls[1].prompt, /Project root: \/repo/);
  assert.match(spawnCalls[1].prompt, /Shared Definition of Done:/);
  assert.equal(sendCalls.some((call) => /Review round/.test(call.input[0].text)), false, "no legacy handoff text to old worker");
  const reviewerThread = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.cards[0].threadId && res.run.cards[0].threadId !== "th_1" ? res.run.cards[0].threadId : null;
  }, "fresh reviewer thread id");
  const raw = await harness.behavior.callAgentTool("orchestrate_run_review", {
    runId,
    taskKey: "T1",
    verdict: "passed",
    summary: "Blocking findings are zero; one medium UI polish item is backlog.",
    citations: ["src/a.ts:1"],
    treeHash,
    round: 1,
    lenses: [
      { lens: "correctness", findings: 0, blocking: 0, unverified: [] },
      { lens: "standards", findings: 0, blocking: 0, unverified: [] },
      { lens: "ui", findings: 0, blocking: 0, unverified: [] },
    ],
    backlog: [{ lens: "ui", severity: "medium", file: "src/a.ts", summary: "Minor spacing polish", evidence: "line 1" }],
  }, { ...ctx, threadId: reviewerThread });
  const recorded = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  assert.equal(recorded.run.cards[0].review.backlog.length, 1);
  await settle(reviewerThread, "completed", { lastAssistantText: "Recorded passed review with backlog" });
  const awaiting = await waitFor(async () => {
    const res = await harness.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "awaiting acceptance after fresh review");
  assert.equal(awaiting.cards[0].review.backlog[0].summary, "Minor spacing polish");
  assert.match(boardTasks()[0].notes.at(-1).text, /Non-blocking follow-ups \(1, pending your decision\)/);
  assert.equal(commands.filter((entry) => entry.command === "check-a").length, 1, "verification result reused from the tree cache");
  await harness.behavior.callRpc("run_accept", { runId });
  const finalMessage = await waitFor(() => sendCalls.find((call) => /non-blocking follow-up/.test((call.input[0].text))), "goal summary includes backlog follow-up");
  assert.match(finalMessage.input[0].text, /Minor spacing polish/);
  await harness.lifecycle.dispose();
});

test("mergeReviewBacklog keeps prior follow-ups deduped and capped at 30", () => {
  const prior = Array.from({ length: 30 }, (_, index) => ({
    lens: "standards",
    severity: "low",
    file: "src/a.ts",
    summary: `repeat ${index}`,
  }));
  const incoming = [{ lens: "ui", severity: "medium", file: "src/a.ts", summary: "new follow-up" }];
  const merged = mergeReviewBacklog([...prior, prior[0], ...incoming]);
  assert.equal(merged.length, 30);
  assert.equal(merged.at(-1).summary, "new follow-up");
  assert.equal(new Set(merged.map((item) => item.summary)).size, 30);
});

test("run-level verification cache reuses a green command result across independent cards on the same tree", async () => {
  const env = await setup({ settings: {} });
  const { harness, spawnCalls, commands, queueCommand, settle } = env;
  const snapshot = ["@@ORCH_SNAPSHOT_BEGIN@@", "@@HEAD@@", "head-cache", "@@FILES@@", "", "@@DIFFSTAT@@", "", "@@DIFF@@", "", "@@UNTRACKED@@", "", "@@ORCH_SNAPSHOT_END@@"].join("\n");
  queueCommand(worktreeSnapshotCommand(), ...Array.from({ length: 4 }, () => ({ exitCode: 0, output: snapshot })));
  queueCommand("check-a", { exitCode: 0, output: "cache ok" });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Cache verification" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      { key: "c", title: "Card C", desc: "Do C", deps: [], doneWhen: "check-a" },
      { key: "d", title: "Card D", desc: "Do D", deps: [], doneWhen: "check-a" },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "two worker spawns");
  await settle("th_2", "completed", { lastAssistantText: "C done" });
  await waitFor(() => spawnCalls.length === 2, "D spawned after C");
  await settle("th_3", "completed", { lastAssistantText: "D done" });
  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete with cached verification");
  assert.equal(complete.progress.green, 2);
  assert.equal(commands.filter((entry) => entry.command === "check-a").length, 1, "same tree + command signature should hit the run-level cache");
  await harness.lifecycle.dispose();
});

test("task-kind routes spawn the bound worker stage, escalate after a failed verification, and fill the capability ledger", async () => {
  const env = await setup();
  const { harness, spawnCalls, queueCommand, settle } = env;
  await harness.behavior.callRpc("roles_save", {
    roles: [
      { name: "plan", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Plan it." },
      { name: "worker", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Work it." },
      { name: "worker-ui", providerId: "pi", model: "harness-coding", reasoningLevel: "high", instructions: "Work UI." },
      { name: "escalated", providerId: "pi", model: "harness-coding", reasoningLevel: "high", instructions: "Escalate." },
    ],
  });
  await harness.behavior.callRpc("stages_save", {
    bindings: [
      { stage: "plan", role: "plan" },
      { stage: "worker", role: "worker" },
      { stage: "worker-ui", role: "worker-ui" },
      { stage: "worker-escalated", role: "escalated" },
    ],
  });
  await patchConfig(harness, {
    taskRoutes: [{ kind: "ui", stage: "worker-ui", lenses: ["ui"], escalateStage: "worker-escalated", reviewStage: "" }],
    discoverFollowUps: false,
  });

  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Route a UI card" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      { key: "a", title: "UI card", desc: "Build the screen", deps: [], doneWhen: "check-a", kind: "ui" },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "routed worker spawn");
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateRole, "worker-ui");
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateGoalCard, "a");
  let goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.cards[0].kind, "ui");
  assert.equal(goal.cards[0].assignment.stage, "worker-ui");
  assert.equal(goal.cards[0].assignment.role, "worker-ui");
  assert.equal(typeof goal.cards[0].startedAt, "number");
  assert.equal(goal.cards[0].attemptsLog, undefined);

  queueCommand("check-a", { exitCode: 1, output: "assertion failed" });
  await settle("th_2", "completed", { lastAssistantText: "UI done?" });
  await waitFor(() => spawnCalls.length === 3, "escalated worker spawn");
  assert.equal(spawnCalls[2].pluginMetadata.orchestrateRole, "escalated");
  goal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(goal.cards[0].status, "running");
  assert.equal(goal.cards[0].attempts, 1);
  assert.equal(goal.cards[0].assignment.stage, "worker-escalated");
  assert.equal(goal.cards[0].teamEscalations.length, 1);
  assert.equal(goal.cards[0].teamEscalations[0].attempt, 2);
  assert.equal(goal.cards[0].teamEscalations[0].fromStage, "worker-ui");
  assert.equal(goal.cards[0].teamEscalations[0].toStage, "worker-escalated");
  assert.equal(goal.cards[0].attemptsLog.length, 1);
  assert.equal(goal.cards[0].attemptsLog[0].outcome, "failed");
  assert.equal(goal.cards[0].attemptsLog[0].attempt, 1);
  assert.equal(goal.cards[0].attemptsLog[0].stage, "worker-ui");
  assert.equal(goal.cards[0].attemptsLog[0].role, "worker-ui");
  const afterFailure = await harness.behavior.callRpc("capability_ledger", null);
  const failedRow = afterFailure.entries.find((entry) => entry.stage === "worker-ui");
  assert.equal(failedRow.kind, "ui");
  assert.equal(failedRow.failures, 1);
  assert.equal(failedRow.passes, 0);
  assert.equal(failedRow.escalations, 0);

  queueCommand("check-a", { exitCode: 0, output: "green" });
  await settle("th_3", "completed", { lastAssistantText: "Escalated fix done" });
  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete after escalation");
  assert.equal(complete.cards[0].status, "green");
  assert.equal(typeof complete.cards[0].durationMs, "number");
  assert.deepEqual(
    complete.cards[0].attemptsLog.map((entry) => [entry.attempt, entry.outcome, entry.stage, entry.role]),
    [
      [1, "failed", "worker-ui", "worker-ui"],
      [2, "passed", "worker-escalated", "escalated"],
    ],
  );
  const ledger = await harness.behavior.callRpc("capability_ledger", null);
  const escalatedRow = ledger.entries.find((entry) => entry.stage === "worker-escalated");
  assert.equal(escalatedRow.passes, 1);
  assert.equal(escalatedRow.failures, 0);
  assert.equal(escalatedRow.escalations, 1);
  assert.equal(escalatedRow.role, "escalated");
  const cleared = await harness.behavior.callRpc("capability_ledger_clear", null);
  assert.equal(cleared.cleared, 2);
  assert.deepEqual((await harness.behavior.callRpc("capability_ledger", null)).entries, []);

  const roles = (await harness.behavior.callRpc("roles_list", null)).roles;
  await assert.rejects(
    harness.behavior.callRpc("roles_save", { roles: roles.filter((role) => role.name !== "escalated") }),
    /Cannot unbind stage "worker-escalated".*task route "ui"/,
  );
  assert.ok((await harness.behavior.callRpc("roles_list", null)).roles.some((role) => role.name === "escalated"));
  const stages = (await harness.behavior.callRpc("stages_list", null)).bindings;
  await assert.rejects(
    harness.behavior.callRpc(
      "stages_save",
      { bindings: stages.filter((binding) => binding.stage !== "worker-ui") },
    ),
    /Cannot unbind stage "worker-ui".*task route "ui"/,
  );
  assert.ok((await harness.behavior.callRpc("stages_list", null)).bindings.some((binding) => binding.stage === "worker-ui"));
  await harness.lifecycle.dispose();
});

test("follow-up discovery proposes blocked cards on Kanvas once and stays human-gated", async () => {
  const env = await setup();
  const { harness, spawnCalls, queueCommand, settle, boardTasks, boardGroups } = env;
  await patchConfig(harness, { discoverFollowUps: true, followUpMode: "cards" });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Discover blockers" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "a", title: "Fragile card", desc: "Do A", deps: [], doneWhen: "check-a" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  queueCommand("check-a", { exitCode: 1, output: "first failure" });
  queueCommand("check-a", { exitCode: 1, output: "second failure" });
  await settle("th_2", "completed", { lastAssistantText: "Attempt 1" });
  await waitFor(() => env.sendCalls.some((call) => call.threadId === "th_2"), "retry nudge");
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.cards[0].attempts === 1 ? res.goal : null;
  }, "first attempt recorded");
  await sleep(20);
  const before = boardTasks().length;
  await settle("th_2", "completed", { lastAssistantText: "Attempt 2" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "goal blocked");
  assert.equal(blocked.cards[0].attempts, 2);
  const proposed = await waitFor(
    () => boardTasks().find((task) => task.title.startsWith("Unblock ") && task.title.includes("Fragile card")),
    "auto follow-up proposal",
  );
  assert.equal(proposed.state, "proposed");
  assert.equal(proposed.by, "agent");
  assert.ok(boardGroups().some((group) => group.name === `Follow-ups ${goalId}`));
  assert.match(proposed.desc, /first failure|last failure/i);
  assert.match(proposed.desc, /Attempt trail:\n- #1 failed in worker/);
  assert.equal(boardTasks().length, before + 1);

  const replay = await harness.behavior.callRpc("run_followups", { runId: goalId });
  assert.deepEqual(replay.created, []);
  assert.equal(replay.skipped, 1);
  assert.equal(boardTasks().length, before + 1);
  await harness.lifecycle.dispose();
});

async function createBlockedParent(env, objective = "Discover blockers", packetExtra = {}) {
  const { harness, spawnCalls, sendCalls, queueCommand, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(
      goalId,
      [{ key: "a", title: "Fragile card", desc: "Do A", deps: [], doneWhen: "check-a" }],
      packetExtra,
    ),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  queueCommand("check-a", { exitCode: 1, output: "first failure" });
  queueCommand("check-a", { exitCode: 1, output: "second failure" });
  await settle("th_2", "completed", { lastAssistantText: "Attempt 1" });
  await waitFor(() => sendCalls.some((call) => call.threadId === "th_2"), "retry nudge");
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.cards[0].attempts === 1,
    "first attempt recorded",
  );
  await sleep(20);
  await settle("th_2", "completed", { lastAssistantText: "Attempt 2" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "blocked",
    "goal blocked",
  );
  return { goalId };
}

test("auto-follow: blocked parent starts one follow-up goal and auto-approves a plan inside the policy", async () => {
  const env = await setup();
  const { harness, spawnCalls, boardTasks } = env;
  const set = await harness.behavior.callRpc("auto_follow_set", {
    enabled: true,
    projects: ["p1"],
    maxCards: 2,
    maxPerRun: 1,
  });
  assert.deepEqual(set.policy, {
    enabled: true,
    projects: ["p1"],
    kinds: [],
    maxCards: 2,
    maxPerRun: 1,
    maxAttempts: 1,
    maxMinutes: 30,
  });

  const { goalId } = await createBlockedParent(env);
  const followUp = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const goal = res.goal;
    return goal !== null &&
      goal.id !== goalId &&
      goal.objective.startsWith(`Follow-up for ${goalId}`) &&
      goal.plannerThreadId !== null
      ? goal
      : null;
  }, "auto-follow goal planning");
  assert.equal(followUp.status, "planning");
  assert.deepEqual(followUp.autoFollow.policy, {
    kinds: [],
    maxCards: 2,
    maxPerRun: 1,
    maxAttempts: 1,
    maxMinutes: 30,
  });
  assert.equal(typeof followUp.autoFollow.deadlineAt, "number");
  assert.equal(spawnCalls.at(-1).pluginMetadata.orchestrateRole, "plan");
  assert.match(spawnCalls.at(-1).prompt, /## Follow-up source \(policy cap: 2 card\(s\)\)/);
  assert.match(spawnCalls.at(-1).prompt, /Fragile card/);
  assert.match(spawnCalls.at(-1).prompt, /Revalidate each item against the current tree/);
  assert.ok(
    !boardTasks().some((task) => task.state === "proposed" && String(task.title ?? "").includes("Fragile card")),
    "grouped follow-up creates no duplicate proposed card",
  );
  let state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.ok(
    state.log.some(
      (entry) => entry.parentRunId === goalId && entry.outcome === "created" && entry.followUpRunId === followUp.id,
    ),
  );

  // A planner plan inside the policy (1 card <= maxCards 2) is auto-approved with provenance.
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(followUp.id, [
      { key: "fix", title: "Fix fragile check", desc: "Fix A", deps: [], doneWhen: "check-fix" },
    ]),
    { threadId: followUp.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const autoApproved = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "running" ? res.goal : null;
  }, "follow-up auto-approved");
  assert.equal(autoApproved.cards.length, 1);
  assert.equal(autoApproved.autoFollow.approved.source, "auto-follow");
  assert.deepEqual(autoApproved.autoFollow.approved.policy, autoApproved.autoFollow.policy);
  state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.equal(state.metrics.log.created, 1);
  assert.equal(state.metrics.log.approved, 1);
  assert.equal(state.metrics.goals.total, 1);
  assert.equal(state.metrics.goals.autoApproved, 1);
  assert.equal(state.metrics.goals.byStatus.running, 1);
  assert.ok(
    state.log.some(
      (entry) =>
        entry.followUpRunId === followUp.id && entry.outcome === "approved" && /auto-follow/.test(entry.detail),
    ),
  );
  await harness.lifecycle.dispose();
});

test("auto-follow: plan over the card cap stays for human approval and is logged", async () => {
  const env = await setup();
  const { harness } = env;
  await harness.behavior.callRpc("auto_follow_set", {
    enabled: true,
    projects: ["p1"],
    maxCards: 1,
    maxPerRun: 1,
  });
  const { goalId } = await createBlockedParent(env, "Cap parent");
  const followUp = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const goal = res.goal;
    return goal !== null &&
      goal.id !== goalId &&
      goal.objective.startsWith(`Follow-up for ${goalId}`) &&
      goal.plannerThreadId !== null
      ? goal
      : null;
  }, "auto-follow goal planning");
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(followUp.id, [
      { key: "fix1", title: "Fix one", desc: "Fix 1", deps: [], doneWhen: "check-1" },
      { key: "fix2", title: "Fix two", desc: "Fix 2", deps: [], doneWhen: "check-2" },
    ]),
    { threadId: followUp.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const pending = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "awaiting_approval" ? res.goal : null;
  }, "follow-up awaits human approval");
  assert.equal(pending.cards.length, 2);
  const state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.ok(
    state.log.some(
      (entry) =>
        entry.followUpRunId === followUp.id &&
        entry.outcome === "awaiting-human" &&
        entry.reason === "max-cards" &&
        /max-cards/.test(entry.detail),
    ),
  );
  await harness.lifecycle.dispose();
});


test("auto-follow: kind allowlist and single-attempt cap block on first failure with metrics", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, queueCommand, settle } = env;
  await patchConfig(harness, {
    taskRoutes: [{ kind: "bug", stage: "worker", lenses: [], escalateStage: "", reviewStage: "" }],
  });
  const set = await harness.behavior.callRpc("auto_follow_set", {
    enabled: true,
    projects: ["p1"],
    kinds: ["bug"],
    maxCards: 2,
    maxPerRun: 1,
    maxAttempts: 1,
    maxMinutes: 30,
  });
  assert.deepEqual(set.policy.kinds, ["bug"]);
  assert.equal(set.policy.maxAttempts, 1);

  const { goalId } = await createBlockedParent(env, "Kind parent");
  const followUp = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const goal = res.goal;
    return goal !== null &&
      goal.id !== goalId &&
      goal.objective.startsWith(`Follow-up for ${goalId}`) &&
      goal.plannerThreadId !== null
      ? goal
      : null;
  }, "auto-follow goal planning");
  assert.deepEqual(followUp.autoFollow.policy, {
    kinds: ["bug"],
    maxCards: 2,
    maxPerRun: 1,
    maxAttempts: 1,
    maxMinutes: 30,
  });
  assert.match(spawnCalls.at(-1).prompt, /Every card MUST set one of these kinds for auto-approval: bug/);
  assert.match(spawnCalls.at(-1).prompt, /max 1 failed verification attempt\(s\) per card/);

  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(followUp.id, [
      { key: "fix", title: "Fix fragile check", desc: "Fix A", deps: [], doneWhen: "check-fix", kind: "bug" },
    ]),
    { threadId: followUp.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const autoApproved = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "running" ? res.goal : null;
  }, "follow-up auto-approved with allowed kind");
  assert.equal(autoApproved.cards[0].kind, "bug");
  await waitFor(() => spawnCalls.length === 4, "follow-up worker spawn");

  queueCommand("check-fix", { exitCode: 1, output: "fails once" });
  await settle("th_4", "completed", { lastAssistantText: "attempted fix" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "blocked" ? res.goal : null;
  }, "single attempt cap blocks the card");
  assert.equal(blocked.cards[0].status, "blocked");
  assert.equal(blocked.cards[0].attempts, 1);
  assert.equal(
    sendCalls.filter((call) => call.threadId === "th_4").length,
    0,
    "maxAttempts=1 sends no retry nudge",
  );

  const state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.equal(state.metrics.log.created, 1);
  assert.equal(state.metrics.log.approved, 1);
  assert.equal(state.metrics.goals.total, 1);
  assert.equal(state.metrics.goals.autoApproved, 1);
  assert.equal(state.metrics.goals.byStatus.blocked, 1);
  assert.equal(state.metrics.goals.cards, 1);
  assert.equal(state.metrics.goals.attempts, 1);
  assert.equal(state.metrics.shadow.total, 0);
  assert.equal(state.metrics.shadow.proposed, 0);
  await harness.lifecycle.dispose();
});

test("manual follow-ups queue a Coordinator proposal, then create a human-gated follow-up goal on approval", async () => {
  const env = await setup();
  const { harness, spawnCalls, boardTasks } = env;
  const { goalId } = await createBlockedParent(env, "Manual grouped parent");
  await waitFor(() => spawnCalls.length >= 2, "parent worker spawns");
  const beforeProposed = boardTasks().filter((task) => task.state === "proposed").length;
  const beforeSpawns = spawnCalls.length;
  const result = await harness.behavior.callRpc("run_followups", { runId: goalId });
  assert.equal(result.created.length, 0);
  assert.ok(result.proposal?.id, "grouped follow-up Goal queued as Coordinator proposal");
  assert.equal(result.goal, undefined, "no Goal exists before proposal approval");
  assert.equal(spawnCalls.length, beforeSpawns, "no planner starts before approval");
  assert.equal(
    (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.id,
    goalId,
    "latest goal is still the parent before approval",
  );
  assert.equal(
    boardTasks().filter((task) => task.state === "proposed").length,
    beforeProposed,
    "no Kanvas card proposal is created in goal mode",
  );
  const state = await harness.behavior.callRpc("coordinator_state", { projectId: "p1" });
  const pending = state.proposals.find((proposal) => proposal.id === result.proposal.id);
  assert.ok(pending, "follow-up proposal is visible in Coordinator state");
  assert.match(pending.title, /Follow-up/);
  const replay = await harness.behavior.callRpc("run_followups", { runId: goalId });
  assert.equal(replay.proposal.id, result.proposal.id);
  assert.equal(replay.reason, "existing-proposal");
  assert.equal(spawnCalls.length, beforeSpawns, "replay starts no planner");
  const approved = await harness.behavior.callRpc("coordinator_proposal_decide", {
    projectId: "p1",
    id: result.proposal.id,
    action: "approve",
  });
  assert.ok(approved.goalId, "approval creates the grouped follow-up Goal");
  assert.equal(spawnCalls.length, beforeSpawns + 1, "approval starts the planner");
  const followUp = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(followUp.id, approved.goalId);
  assert.equal(followUp.autoFollow.parentRunId, goalId);
  assert.equal(followUp.autoFollow.autoApprove, false);
  assert.equal(followUp.status, "planning");
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(followUp.id, [
      { key: "fix", title: "Fix fragile check", desc: "Fix A", deps: [], doneWhen: "check-fix" },
    ]),
    { threadId: followUp.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "awaiting_approval" ? res.goal : null;
  }, "human-gated plan awaits approval");
  await harness.lifecycle.dispose();
});

test("per-project followUpMode override chooses mode and skips findings already proposed as cards", async () => {
  const env = await setup();
  const { harness, spawnCalls, boardTasks } = env;
  await patchConfig(harness, { followUpMode: "cards", followUpModeOverrides: { p1: "goal" } });
  const { goalId } = await createBlockedParent(env, "Override parent");
  await waitFor(() => spawnCalls.length >= 2, "parent worker spawns");
  const beforeProposed = boardTasks().filter((task) => task.state === "proposed").length;
  const proposedGoal = await harness.behavior.callRpc("run_followups", { runId: goalId });
  assert.ok(proposedGoal.proposal?.id, "override to goal queues a Coordinator proposal");
  assert.equal(proposedGoal.created.length, 0);
  await harness.behavior.callRpc("coordinator_proposal_decide", {
    projectId: "p1",
    id: proposedGoal.proposal.id,
    action: "dismiss",
  });
  await patchConfig(harness, { followUpModeOverrides: { p1: "cards" } });
  const cardResult = await harness.behavior.callRpc("run_followups", { runId: goalId });
  assert.equal(cardResult.created.length, 1, "override to cards proposes a Kanvas card");
  assert.equal(cardResult.proposal, undefined);
  assert.equal(boardTasks().filter((task) => task.state === "proposed").length, beforeProposed + 1);
  await patchConfig(harness, { followUpModeOverrides: { p1: "goal" } });
  const replayGoal = await harness.behavior.callRpc("run_followups", { runId: goalId });
  assert.equal(replayGoal.created.length, 0);
  assert.equal(replayGoal.proposal, undefined, "existing Kanvas follow-up marker suppresses duplicate goal proposal");
  assert.equal(replayGoal.reason, "existing");
  assert.equal(boardTasks().filter((task) => task.state === "proposed").length, beforeProposed + 1);
  await harness.lifecycle.dispose();
});

test("auto-follow: time budget stops an auto-approved run and logs time-budget", async () => {
  const env = await setup();
  const { harness, spawnCalls } = env;
  await harness.behavior.callRpc("auto_follow_set", {
    enabled: true,
    projects: ["p1"],
    maxCards: 2,
    maxPerRun: 1,
    maxAttempts: 1,
    maxMinutes: 0.02,
  });
  const { goalId } = await createBlockedParent(env, "Time cap parent");
  const followUp = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const goal = res.goal;
    return goal !== null &&
      goal.id !== goalId &&
      goal.objective.startsWith(`Follow-up for ${goalId}`) &&
      goal.plannerThreadId !== null
      ? goal
      : null;
  }, "auto-follow goal planning");
  assert.equal(followUp.autoFollow.policy.maxMinutes, 0.02);
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(followUp.id, [
      { key: "fix", title: "Fix fragile check", desc: "Fix A", deps: [], doneWhen: "check-fix" },
    ]),
    { threadId: followUp.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "running" ? res.goal : null;
  }, "follow-up auto-approved before deadline");
  await waitFor(() => spawnCalls.length === 4, "follow-up worker spawn");
  const timedOut = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "blocked" && /Auto-follow time cap reached/.test(res.goal.error ?? "")
      ? res.goal
      : null;
  }, "time cap blocks the auto-approved goal");
  assert.equal(timedOut.cards[0].status, "pending");
  const state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.ok(
    state.log.some(
      (entry) =>
        entry.followUpRunId === followUp.id &&
        entry.outcome === "awaiting-human" &&
        entry.reason === "time-budget",
    ),
  );
  assert.equal(state.metrics.log.timedOut, 1);
  assert.equal(state.metrics.goals.byStatus.blocked, 1);
  await harness.lifecycle.dispose();
});

test("auto-follow: time cap is armed during planning and lowered policy tightens it", async () => {
  const env = await setup();
  const { harness, stopCalls } = env;
  await harness.behavior.callRpc("auto_follow_set", {
    enabled: true,
    projects: ["p1"],
    maxCards: 2,
    maxPerRun: 1,
    maxMinutes: 30,
  });
  const { goalId } = await createBlockedParent(env, "Planning cap parent");
  const followUp = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const goal = res.goal;
    return goal !== null &&
      goal.id !== goalId &&
      goal.objective.startsWith(`Follow-up for ${goalId}`) &&
      goal.status === "planning"
      ? goal
      : null;
  }, "follow-up planning");
  const goalsBefore = await env.api.storage.kv.get("runs");
  const parentStored = Object.values(goalsBefore).find((goal) => goal?.id === goalId);
  assert.ok(parentStored.autoFollowChildren.includes(followUp.id));
  // Lowering the live policy must tighten the already-running planning deadline.
  await harness.behavior.callRpc("auto_follow_set", { maxMinutes: 0.01 });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id &&
      res.goal.status === "blocked" &&
      /Auto-follow time cap reached/.test(res.goal.error ?? "")
      ? res.goal
      : null;
  }, "planning deadline enforced after policy lowering");
  assert.equal(typeof blocked.autoFollow.timedOutAt, "number");
  assert.ok(
    stopCalls.some((call) => call.threadId === followUp.plannerThreadId),
    "planner thread stopped on timeout",
  );
  const state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.ok(state.metrics.log.timedOutRunning >= 1);
  assert.equal(state.metrics.log.timedOut, state.metrics.log.timedOutBeforeRun + state.metrics.log.timedOutRunning);
  await harness.lifecycle.dispose();
});

test("auto-follow: timeout is enforced on human gates and logs before-run caps separately", async () => {
  const env = await setup();
  const { harness } = env;
  await harness.behavior.callRpc("auto_follow_set", {
    enabled: true,
    projects: ["p1"],
    maxCards: 1,
    maxPerRun: 1,
    maxMinutes: 0.02,
  });
  const { goalId } = await createBlockedParent(env, "Gate cap parent");
  const followUp = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const goal = res.goal;
    return goal !== null &&
      goal.id !== goalId &&
      goal.objective.startsWith(`Follow-up for ${goalId}`) &&
      goal.plannerThreadId !== null
      ? goal
      : null;
  }, "gate follow-up planning");
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(followUp.id, [
      { key: "a", title: "Card A", desc: "A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "B", deps: [], doneWhen: "check-b" },
    ]),
    { threadId: followUp.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "awaiting_approval" ? res.goal : null;
  }, "over-cap plan awaits human");
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id &&
      res.goal.status === "blocked" &&
      /Auto-follow time cap reached/.test(res.goal.error ?? "")
      ? res.goal
      : null;
  }, "gate deadline blocks goal");
  assert.equal(typeof blocked.autoFollow.timedOutAt, "number");
  const state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.equal(state.metrics.goals.byStatus.blocked, 1);
  assert.ok(
    state.log.some(
      (entry) =>
        entry.followUpRunId === followUp.id &&
        entry.outcome === "awaiting-human" &&
        entry.reason === "time-budget" &&
        entry.timeoutKind === "running",
    ),
  );
  await harness.lifecycle.dispose();
});

test("auto-follow: protected paths fail closed when the follow-up plan omits them", async () => {
  const env = await setup();
  const { harness } = env;
  await harness.behavior.callRpc("auto_follow_set", {
    enabled: true,
    projects: ["p1"],
    maxCards: 2,
    maxPerRun: 1,
    maxMinutes: 30,
  });
  const { goalId } = await createBlockedParent(env, "Protected parent", {
    protectedPaths: ["src/locked.ts"],
  });
  const followUp = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const goal = res.goal;
    return goal !== null &&
      goal.id !== goalId &&
      goal.objective.startsWith(`Follow-up for ${goalId}`) &&
      goal.plannerThreadId !== null
      ? goal
      : null;
  }, "protected follow-up planning");
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(followUp.id, [
      { key: "fix", title: "Fix fragile check", desc: "Fix A", deps: [], doneWhen: "check-fix" },
    ]),
    { threadId: followUp.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.id === followUp.id && res.goal.status === "awaiting_approval" ? res.goal : null;
  }, "follow-up stays awaiting approval");
  const state = await harness.behavior.callRpc("auto_follow_get", null);
  assert.ok(
    state.log.some(
      (entry) =>
        entry.followUpRunId === followUp.id &&
        entry.outcome === "awaiting-human" &&
        entry.reason === "protected-path",
    ),
  );
  await harness.lifecycle.dispose();
});

test("auto-follow CLI exposes policy fields and metrics JSON", async () => {
  const env = await setup();
  const { harness } = env;
  const result = await harness.behavior.runCli(
    [
      "auto-follow",
      "--enable",
      "--projects",
      "p1,p2",
      "--kinds",
      "bug,docs",
      "--max-cards",
      "3",
      "--max-per-run",
      "2",
      "--max-attempts",
      "2",
      "--max-minutes",
      "15",
      "--json",
    ],
    {},
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.policy, {
    enabled: true,
    projects: ["p1", "p2"],
    kinds: ["bug", "docs"],
    maxCards: 3,
    maxPerRun: 2,
    maxAttempts: 2,
    maxMinutes: 15,
  });
  assert.ok(parsed.metrics.shadow);
  assert.ok(parsed.metrics.goals);
  assert.ok(parsed.metrics.log);
  const stats = await harness.behavior.runCli(["auto-follow", "--stats"], {});
  assert.equal(stats.exitCode, 0, stats.stderr);
  assert.equal(JSON.parse(stats.stdout).metrics.goals.total, 0);
  await harness.lifecycle.dispose();
});

test("plugin reload during a fresh review handoff keeps the pending review and its thread", async () => {
  const env = await setup({ settings: { freshWorkerContext: true, runReviewPolicy: "lenses" } });
  const { harness, spawnCalls, stopCalls, queueCommand, settle } = env;
  const snapshot = ["@@ORCH_SNAPSHOT_BEGIN@@", "@@HEAD@@", "head-reload-review", "@@FILES@@", "src/a.ts", "@@DIFFSTAT@@", "1 file changed", "@@DIFF@@", "+const a = 1;", "@@UNTRACKED@@", "", "@@ORCH_SNAPSHOT_END@@"].join("\n");
  const treeHash = parseWorktreeSnapshot(snapshot).treeHash;
  queueCommand(worktreeSnapshotCommand(), ...Array.from({ length: 8 }, () => ({ exitCode: 0, output: snapshot })));
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  const ctx = { threadId: "thr_reload_review", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool("orchestrate_run", { objective: "Reload review", lane: "lite", autonomy: "supervised" }, ctx);
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  const submittedRaw = await harness.behavior.callAgentTool("orchestrate_run_plan", {
    runId,
    planGeneration: 1,
    lane: "lite",
    tasks: [{ id: "T1", title: "UI fix", description: "Change control", files: ["src/a.ts"], constraints: "", criteriaIds: ["C1"], ui: true, deps: [] }],
    criteria: [{ id: "C1", criterion: "Control works", verify: "check-ui", command: "check-a" }],
    protectedPaths: [],
    verifyDone: [],
  }, ctx);
  const submitted = JSON.parse(typeof submittedRaw === "string" ? submittedRaw : JSON.stringify(submittedRaw));
  await harness.behavior.callRpc("run_approve", { runId, planVersion: submitted.run.planVersion, planGeneration: 1 });
  await waitFor(() => spawnCalls.length === 1, "initial worker spawn");
  await settle("th_1", "completed", { lastAssistantText: "Implemented" });
  await waitFor(() => spawnCalls.length === 2, "fresh reviewer spawn before reload");
  const beforeReload = await harness.behavior.callRpc("run_get", { runId });
  assert.equal(beforeReload.run.cards[0].pendingReview.round, 1);
  assert.equal(beforeReload.run.cards[0].threadId, "th_2");

  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  await waitFor(async () => {
    const res = await reloaded.behavior.callRpc("run_get", { runId });
    return res.run.cards[0].pendingReview?.round === 1 && res.run.cards[0].threadId === "th_2" && res.run.currentWorkerThreadId === "th_2" ? res.run : null;
  }, "pending review handoff preserved after reload");
  assert.equal(spawnCalls.length, 2, "reload does not spawn a duplicate worker or reviewer");
  assert.equal(stopCalls.some((call) => call.threadId === "th_2"), false, "the review thread is not stopped");
  const raw = await reloaded.behavior.callAgentTool("orchestrate_run_review", {
    runId,
    taskKey: "T1",
    verdict: "passed",
    summary: "No blocking findings after reload.",
    citations: ["src/a.ts:1"],
    treeHash,
    round: 1,
    lenses: [
      { lens: "correctness", findings: 0, blocking: 0, unverified: [] },
      { lens: "standards", findings: 0, blocking: 0, unverified: [] },
      { lens: "ui", findings: 0, blocking: 0, unverified: [] },
    ],
  }, { ...ctx, threadId: "th_2" });
  assert.equal(JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw)).run.cards[0].review.verdict, "passed");
  await reloaded.behavior.emitThreadEvent("experimental_thread.settled", {
    outcome: "completed",
    thread: makeThreadResponse({ id: "th_2" }),
    lastAssistantText: "Review recorded",
  });
  await waitFor(async () => {
    const res = await reloaded.behavior.callRpc("run_get", { runId });
    return res.run.status === "awaiting_review" ? res.run : null;
  }, "Run awaits acceptance after the review handoff survives reload");
  await reloaded.lifecycle.dispose();
});

test("auto Goal with review backlog finishes cards done and awaits Goal-level acceptance", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, queueCommand, settle, boardTasks } = env;
  const ctx = { projectId: "p1", signal: new AbortController().signal };
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Lenses with follow-up finding",
    reviewPolicy: "lenses",
    autonomy: "auto",
  });
  const goalId = created.goal.id;
  await submitPacket(
    env,
    created.goal.plannerThreadId,
    goalId,
    [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  );
  assert.equal((await approveGoalRpc(harness, "p1")).goal.status, "running");
  await waitFor(() => spawnCalls.length === 2, "lenses worker spawn");
  const workerId = "th_2";
  queueCommand("check-a");
  await settle(workerId, "completed", { lastAssistantText: "Done with finding noted" });
  await waitFor(
    () => sendCalls.some((call) => call.threadId === workerId && /runner-owned digest/.test(call.input[0].text)),
    "digest handoff sent to auto Goal worker",
  );
  const saved = await recordRunReview(harness, ctx, goalId, workerId, "a", {
    backlog: [{ lens: "standards", severity: "medium", file: "src/a.ts", summary: "Naming polish" }],
  });
  assert.equal(saved.saved, true);
  await settle(workerId, "completed", { lastAssistantText: "Reviewed with finding noted" });

  const awaiting = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "goal awaits acceptance");
  assert.equal(awaiting.acceptance.state, "pending");
  assert.deepEqual(awaiting.acceptance.reasons, [
    "Independent review lenses left 1 non-blocking finding pending your decision",
  ]);
  assert.equal(awaiting.acceptance.finalCheckAt, awaiting.finalCheckAttempts.at(-1).at);
  assert.equal(boardTasks()[0].state, "done", "verified card is done, not leaf review");
  const overview = await harness.behavior.callRpc("kanvas_overview", null);
  const need = overview.needs.find((item) => item.key === `goal:${goalId}`);
  assert.equal(need.label, "Goal awaiting acceptance");
  assert.equal(need.taskId, null);

  const accepted = await harness.behavior.callRpc("run_accept_result", { runId: goalId, comment: "Looks good" });
  assert.equal(accepted.run.status, "complete");
  assert.equal(accepted.run.acceptance.state, "accepted");
  assert.equal(accepted.run.acceptance.comment, "Looks good");
  assert.ok(accepted.run.acceptanceHistory.some((entry) => entry.state === "accepted"));
  await assert.rejects(
    harness.behavior.callRpc("run_accept_result", { runId: goalId }),
    /not awaiting acceptance/,
  );
  await harness.lifecycle.dispose();
});

test("Send back on a completed Goal requires feedback, records it, and reopens planning for a revised plan", async () => {
  const env = await setup();
  const { harness, spawnCalls, queueCommand, settle, boardTasks } = env;
  const { goalId } = await openGoalWithPacket(env, {
    objective: "Ship the fixed flow",
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "initial worker spawn");
  queueCommand("check-a");
  await waitForWorker(harness, goalId, "th_2");
  await settle("th_2", "completed", { lastAssistantText: "Done" });
  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal completes without a gate");
  assert.equal(complete.acceptance, null);
  assert.equal(boardTasks()[0].state, "done");

  await assert.rejects(
    harness.behavior.callRpc("run_send_back", { runId: goalId, comment: "   " }),
    /Send back needs feedback/,
  );
  const sent = await harness.behavior.callRpc("run_send_back", {
    runId: goalId,
    comment: "Edge case X still breaks",
  });
  assert.equal(sent.run.status, "planning");
  assert.equal(sent.run.planGeneration, 2);
  assert.equal(sent.run.acceptance.state, "changes_requested");
  assert.equal(sent.run.acceptance.comment, "Edge case X still breaks");
  assert.ok(sent.run.acceptanceHistory.some((entry) => entry.state === "changes_requested"));
  assert.match(sent.run.plannerFeedback, /Edge case X still breaks/);
  assert.match(sent.run.previousPlanMarkdown, /Card A/);
  assert.equal(spawnCalls.length, 3);
  assert.match(spawnCalls[2].prompt, /Edge case X still breaks/);
  assert.match(spawnCalls[2].prompt, /Previous plan:/);

  const replanPlanner = sent.run.plannerThreadId;
  await submitPacket(env, replanPlanner, goalId, [
    { key: "b", title: "Fix edge case X", desc: "Fix edge case X", deps: [], doneWhen: "check-a" },
  ]);
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 4, "revised worker spawn");
  queueCommand("check-a");
  await waitForWorker(harness, goalId, "th_4");
  await settle("th_4", "completed", { lastAssistantText: "Edge case fixed" });
  const reAwaiting = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "sent-back goal awaits acceptance again");
  assert.deepEqual(reAwaiting.acceptance.reasons, ["You sent this result back for changes"]);
  assert.ok(boardTasks().every((task) => task.state === "done"));
  const accepted = await harness.behavior.callRpc("run_accept_result", { runId: goalId });
  assert.equal(accepted.run.status, "complete");
  assert.equal(accepted.run.acceptance.state, "accepted");
  assert.equal(accepted.run.acceptance.comment, null);
  await harness.lifecycle.dispose();
});

test("inline Mark done from Kanvas accepts an awaiting_review card and resumes the Goal", async () => {
  const env = await setup();
  const { harness, spawnCalls, queueCommand, settle, boardTasks } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Supervised card accepted on the board",
    autonomy: "supervised",
  });
  const goalId = created.goal.id;
  await submitPacket(env, created.goal.plannerThreadId, goalId, [
    { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
  ]);
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "supervised worker spawn");
  queueCommand("check-a");
  await waitForWorker(harness, goalId, "th_2");
  await settle("th_2", "completed", { lastAssistantText: "Done" });
  const review = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_review" ? res.goal : null;
  }, "goal awaits card review");
  assert.equal(review.cards[0].status, "awaiting_review");
  assert.equal(boardTasks()[0].state, "review");

  const cardId = review.cards[0].id;
  await harness.behavior.callRpc("kanvas_complete_tasks", { projectId: "p1", taskIds: [cardId] });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "board Mark done accepts the card and completes the Goal");
  assert.equal(done.cards[0].status, "green");
  assert.equal(boardTasks()[0].state, "done");
  await harness.lifecycle.dispose();
});

test("adopting a Kanvas chain runs existing cards as a self-verified Goal with cited acceptance and a real final check", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [
      { id: "KA", name: "Feature chain" },
      { id: "ZZ", name: "Other" },
    ],
    tasks: [
      { id: "KA-01", title: "Root card", desc: "Implement parser", state: "todo", group: "KA", deps: [], notes: [] },
      { id: "KA-02", title: "Wire parser", desc: "Wire it", state: "todo", group: "KA", deps: ["KA-01"], notes: [] },
      { id: "KA-03", title: "Already done", desc: "Done", state: "done", group: "KA", deps: ["KA-02"], notes: [] },
      { id: "KA-04", title: "Use parser", desc: "Use it", state: "todo", group: "KA", deps: ["KA-03", "KA-00"], notes: [] },
      { id: "KA-00", title: "Finished dep", desc: "Done dep", state: "done", group: "KA", deps: [], notes: [] },
      { id: "ZZ-01", title: "Unrelated doing", desc: "", state: "doing", group: "ZZ", deps: [], notes: [] },
    ],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, commands, settle, boardTasks, boardGroups, files } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);

  const preview = await rpc("kanvas_chain_preview", { projectId: "p1", taskIds: ["KA-01"] });
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.roots, ["KA-01"]);
  assert.deepEqual(preview.cards.map((card) => card.id), ["KA-01", "KA-02", "KA-04"]);
  assert.deepEqual(preview.cards.map((card) => card.chainDeps), [[], ["KA-01"], []]);
  assert.deepEqual(preview.skippedDone, ["KA-03"]);

  const groupsBefore = JSON.stringify(boardGroups());
  const adopted = await rpc("kanvas_adopt_chain", {
    projectId: "p1",
    taskIds: ["KA-01"],
    finalCheck: "check-final",
  });
  const goalId = adopted.goal.id;
  assert.equal(adopted.goal.status, "running");
  assert.deepEqual(adopted.goal.adoptedChain, {
    roots: ["KA-01"],
    cards: ["KA-01", "KA-02", "KA-04"],
  });
  assert.deepEqual(adopted.goal.cards.map((card) => card.id), ["KA-01", "KA-02", "KA-04"]);
  assert.ok(adopted.goal.cards.every((card) => card.proof === "judged"));
  assert.equal(adopted.goal.cards[1].title, "Wire parser");
  assert.equal(adopted.goal.plan.tasks[1].deps.join(","), "KA-01");
  assert.ok(adopted.goal.plan.tasks.every((task) => task.criteriaIds.length === 1));
  assert.deepEqual(
    adopted.goal.plan.criteria.map((criterion) => criterion.command ?? null),
    [null, null, null],
  );
  // Existing cards, ids, descriptions, deps and groups stay untouched; nothing was materialized.
  assert.equal(JSON.stringify(boardGroups()), groupsBefore);
  assert.equal(boardTasks().length, 6);
  assert.equal(boardTasks().find((task) => task.id === "KA-01").desc, "Implement parser");
  assert.deepEqual(boardTasks().find((task) => task.id === "KA-02").deps, ["KA-01"]);
  assert.equal(boardTasks().find((task) => task.id === "KA-01").state, "todo");
  assert.deepEqual((await rpc("run_list", { projectId: "p1" })).runs.map((run) => run.id), [goalId]);

  // Conflicting adoption of the same chain is rejected while the Goal owns the cards.
  await assert.rejects(
    rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["KA-01"] }),
    /conflicts with active Goal/,
  );

  // Only a worker spawns; no planner thread runs for an adopted chain.
  await waitFor(() => spawnCalls.length === 1, "chain worker spawn");
  assert.equal(spawnCalls[0].pluginMetadata.orchestrateRole, "worker");
  await waitForWorker(harness, goalId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Root done" });
  // The first card advances automatically with worker self-verification; no per-card human gate.
  await waitFor(() => spawnCalls.length === 2, "second chain worker spawn");
  const firstGreen = await rpc("goal_get", { projectId: "p1" });
  assert.equal(firstGreen.goal.status, "running");
  assert.equal(firstGreen.goal.cards[0].status, "green");
  assert.match(firstGreen.goal.cards[0].evidence ?? "", /Self-reported by worker; no shell command configured/);
  const firstDone = boardTasks().find((task) => task.id === "KA-01");
  assert.equal(firstDone.state, "done");
  assert.ok(firstDone.notes.some((note) => /Adopted Kanvas chain card self-verified/.test(note.text)));
  await waitForWorker(harness, goalId, "th_2");
  await settle("th_2", "completed", { lastAssistantText: "Wire done" });
  await waitFor(() => spawnCalls.length === 3, "third chain worker spawn");
  await waitForWorker(harness, goalId, "th_3");
  await settle("th_3", "completed", { lastAssistantText: "Use done" });

  // All cards run automatically; the Goal stops once for result acceptance.
  const awaiting = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "chain Goal awaits one result acceptance");
  assert.ok(awaiting.cards.every((card) => card.status === "green"));
  assert.match(awaiting.acceptance.reasons.join(" "), /Adopted Kanvas chain cards were self-verified/);
  assert.ok(commands.some((entry) => entry.command === "check-final"));
  assert.equal(awaiting.finalCheckAttempts.at(-1).ok, true);
  assert.equal(awaiting.finalCheckAttempts.at(-1).summary, "Final checks passed");
  assert.equal(boardTasks().find((task) => task.id === "KA-04").state, "done");
  assert.equal(boardTasks().find((task) => task.id === "KA-03").state, "done");
  assert.equal(boardTasks().find((task) => task.id === "ZZ-01").state, "doing");
  assert.equal(boardTasks().find((task) => task.id === "KA-00").state, "done");

  const accepted = await rpc("run_accept_result", { runId: goalId, comment: "Chain result checked" });
  assert.equal(accepted.run.status, "complete");
  assert.equal(accepted.run.adoptedChain.cards.length, 3);

  // Sending an adopted chain back reruns the same cards with feedback, without a planner.
  const sentBack = await rpc("run_send_back", { runId: goalId, comment: "Please tighten KA-02 checks" });
  assert.equal(sentBack.run.status, "running");
  assert.ok(sentBack.run.cards.every((card) => card.status === "pending"));
  await waitFor(() => spawnCalls.length === 4, "adopted chain rerun worker spawn");
  assert.match(spawnCalls[3].prompt, /Please tighten KA-02 checks/);
  assert.equal(boardTasks().find((task) => task.id === "KA-01").state, "doing");
  await waitForWorker(harness, goalId, "th_4");
  await settle("th_4", "completed", { lastAssistantText: "Rerun root done" });
  await waitFor(() => spawnCalls.length === 5, "rerun second worker spawn");
  await waitForWorker(harness, goalId, "th_5");
  await settle("th_5", "completed", { lastAssistantText: "Rerun second done" });
  await waitFor(() => spawnCalls.length === 6, "rerun third worker spawn");
  await waitForWorker(harness, goalId, "th_6");
  await settle("th_6", "completed", { lastAssistantText: "Rerun third done" });
  const awaitingAgain = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "rerun chain awaits result acceptance");
  assert.equal(awaitingAgain.acceptance.state, "pending");
  assert.equal(awaitingAgain.acceptanceHistory.some((entry) => entry.state === "changes_requested"), true);
  assert.equal(spawnCalls.length, 6, "no planner thread spawns for adopted chain send-back");
  await rpc("run_accept_result", { runId: goalId });
  await harness.lifecycle.dispose();
});

test("a verified card reopens when its worker thread starts a new turn and re-verifies on settle", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [{ id: "KA", name: "Chain" }],
    tasks: [
      { id: "KA-01", title: "Card one", desc: "Do it", state: "todo", group: "KA", deps: [], notes: [] },
    ],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, commands, settle, boardTasks } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const adopted = await rpc("kanvas_adopt_chain", {
    projectId: "p1",
    taskIds: ["KA-01"],
    finalCheck: "check-final",
  });
  const goalId = adopted.goal.id;
  await waitFor(() => spawnCalls.length === 1, "worker spawn");
  await waitForWorker(harness, goalId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Card done" });
  const awaiting = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "goal awaits acceptance");
  assert.equal(awaiting.cards[0].workerThreadId, "th_1");
  assert.equal(boardTasks()[0].state, "done");
  const finalChecksBefore = commands.filter((entry) => entry.command === "check-final").length;

  // An idle-thread event does not reopen anything.
  await harness.behavior.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({
      id: "th_1",
      status: "idle",
      runtime: { displayStatus: "idle", failure: null },
    }),
    sequence: 10,
  });
  await sleep(20);
  assert.equal((await rpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_acceptance");

  // A new turn in the card's worker thread reopens the card and Goal.
  await harness.behavior.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({
      id: "th_1",
      status: "active",
      runtime: { displayStatus: "active", failure: null },
    }),
    sequence: 11,
  });
  const reopened = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "running" && res.goal.cards[0].status === "running" ? res.goal : null;
  }, "goal reopens card on resumed worker thread");
  assert.equal(reopened.currentWorkerThreadId, "th_1");
  assert.equal(reopened.cards[0].threadId, "th_1");
  assert.equal(boardTasks()[0].state, "doing");
  assert.equal(spawnCalls.length, 1, "no second worker is spawned");

  await settle("th_1", "completed", { lastAssistantText: "Follow-up done" });
  await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "re-verified result awaits acceptance again");
  assert.equal(boardTasks()[0].state, "done");
  assert.equal(
    commands.filter((entry) => entry.command === "check-final").length,
    finalChecksBefore + 1,
    "final check runs again after the resumed turn",
  );

  // An accepted result is reopened too if its worker thread starts working again.
  await rpc("run_accept_result", { runId: goalId });
  await harness.behavior.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({
      id: "th_1",
      status: "active",
      runtime: { displayStatus: "active", failure: null },
    }),
    sequence: 12,
  });
  const reopenedAccepted = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "running" ? res.goal : null;
  }, "accepted goal reopens on worker activity");
  assert.equal(reopenedAccepted.acceptance, null);
  assert.ok(
    (reopenedAccepted.acceptanceHistory ?? []).some((entry) => entry.state === "superseded"),
    "the invalidated acceptance is kept in history as superseded",
  );
  assert.equal(boardTasks()[0].state, "doing");
  await settle("th_1", "completed", { lastAssistantText: "More fixes" });
  await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "reopened accepted goal re-verifies");
  await rpc("run_accept_result", { runId: goalId });
  await harness.lifecycle.dispose();
});

test("a worker thread that resumes while another card runs reopens its card once the slot frees", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [{ id: "KA", name: "Chain" }],
    tasks: [
      { id: "KA-01", title: "Card one", desc: "Do one", state: "todo", group: "KA", deps: [], notes: [] },
      { id: "KA-02", title: "Card two", desc: "Do two", state: "todo", group: "KA", deps: [], notes: [] },
    ],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, settle, boardTasks, hooks } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const adopted = await rpc("kanvas_adopt_chain", {
    projectId: "p1",
    taskIds: ["KA-01", "KA-02"],
    finalCheck: "check-final",
  });
  const goalId = adopted.goal.id;
  await waitFor(() => spawnCalls.length === 1, "first card worker spawn");
  await waitForWorker(harness, goalId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Card one done" });
  await waitFor(() => spawnCalls.length === 2, "second card worker spawn");
  await waitForWorker(harness, goalId, "th_2");

  // The finished card's worker wakes while the second card holds the Goal's worker slot.
  hooks.threadStates.set("th_1", { status: "active" });
  await harness.behavior.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({
      id: "th_1",
      status: "active",
      runtime: { displayStatus: "active", failure: null },
    }),
    sequence: 20,
  });
  await sleep(20);
  const whileBusy = (await rpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(whileBusy.cards.find((card) => card.key === "KA-01").status, "green");
  assert.equal(whileBusy.currentWorkerThreadId, "th_2");
  const slotStats = JSON.parse(
    (await harness.behavior.runCli(["coordination-stats", "--project", "p1", "--json"], { projectId: "p1" })).stdout,
  );
  assert.ok(slotStats.counters.slotBlocked >= 1, "resumed worker deferred by the busy slot is counted");
  assert.equal(slotStats.slot.active[0].threadId, "th_2");

  // When the second card settles, the deferred card is reopened on its own thread.
  await settle("th_2", "completed", { lastAssistantText: "Card two done" });
  const resumed = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    const card = res.goal.cards.find((item) => item.key === "KA-01");
    return res.goal.currentWorkerThreadId === "th_1" && card?.status === "running" ? res.goal : null;
  }, "deferred card reopens once the slot is free");
  assert.equal(resumed.cards.find((card) => card.key === "KA-02").status, "green");
  assert.equal(boardTasks().find((task) => task.id === "KA-01").state, "doing");
  assert.equal(spawnCalls.length, 2, "the resumed card reuses its own worker thread");

  // The resumed thread settles: the card re-verifies and the Goal reaches acceptance.
  hooks.threadStates.set("th_1", { status: "idle" });
  await settle("th_1", "completed", { lastAssistantText: "Follow-up done" });
  await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "goal reaches acceptance after the resumed card re-verifies");
  assert.ok(boardTasks().every((task) => task.state === "done"));
  await harness.lifecycle.dispose();
});

test("a blocked card reopens when its worker thread resumes and re-verifies on settle", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, queueCommand, settle, boardTasks } = env;
  const { goalId } = await openGoalWithPacket(env, {
    objective: "Blocked card resumes",
    cards: [{ key: "v", title: "Card V", desc: "Do V", deps: [], doneWhen: "check-v" }],
  });
  await approveGoalRpc(harness, "p1");
  await waitForWorker(harness, goalId, "th_2");
  queueCommand("check-v", { exitCode: 1, output: "boom" }, { exitCode: 1, output: "boom" });
  await settle("th_2", "completed", { lastAssistantText: "Broken" });
  await waitFor(
    () => sendCalls.some((call) => /Verification failed|exited 1|boom/.test(call.input[0].text)),
    "first verification retry sent",
  );
  await settle("th_2", "completed", { lastAssistantText: "Still broken" });
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "goal blocks after two failed verifications");

  await harness.behavior.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({
      id: "th_2",
      status: "active",
      runtime: { displayStatus: "active", failure: null },
    }),
    sequence: 30,
  });
  const reopened = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "running" && res.goal.cards[0].status === "running" ? res.goal : null;
  }, "blocked card reopens on worker activity");
  assert.equal(reopened.currentWorkerThreadId, "th_2");
  assert.equal(boardTasks()[0].state, "doing");
  assert.equal(spawnCalls.length, 2, "no replacement worker spawned for the resumed card");

  queueCommand("check-v", { exitCode: 0, output: "ok" });
  await settle("th_2", "completed", { lastAssistantText: "Fixed" });
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal completes after the resumed card re-verifies");
  assert.equal(boardTasks()[0].state, "done");
  await harness.lifecycle.dispose();
});

test("a deferred worker that ends in error blocks its card instead of verifying it green", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [{ id: "KA", name: "Chain" }],
    tasks: [
      { id: "KA-01", title: "Card one", desc: "Do one", state: "todo", group: "KA", deps: [], notes: [] },
      { id: "KA-02", title: "Card two", desc: "Do two", state: "todo", group: "KA", deps: [], notes: [] },
    ],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, settle, boardTasks, hooks } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const adopted = await rpc("kanvas_adopt_chain", {
    projectId: "p1",
    taskIds: ["KA-01", "KA-02"],
    finalCheck: "check-final",
  });
  const goalId = adopted.goal.id;
  await waitForWorker(harness, goalId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Card one done" });
  await waitFor(() => spawnCalls.length === 2, "second card worker spawn");
  await waitForWorker(harness, goalId, "th_2");

  hooks.threadStates.set("th_1", { status: "active" });
  await harness.behavior.emitThreadEvent("experimental_thread.events", {
    thread: makeThreadResponse({
      id: "th_1",
      status: "active",
      runtime: { displayStatus: "active", failure: null },
    }),
    sequence: 40,
  });
  await sleep(20);
  // While deferred, the resumed worker fails.
  hooks.threadStates.set("th_1", { status: "error" });
  await settle("th_2", "completed", { lastAssistantText: "Card two done" });

  const blocked = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    const card = res.goal.cards.find((item) => item.key === "KA-01");
    return res.goal.status === "blocked" && card?.status === "blocked" ? res.goal : null;
  }, "goal blocks when the deferred worker errored");
  const cardOne = blocked.cards.find((card) => card.key === "KA-01");
  assert.match(cardOne.lastError ?? "", /Worker thread ended with outcome failed/);
  assert.equal(boardTasks().find((task) => task.id === "KA-01").state, "todo");
  assert.equal(spawnCalls.length, 2, "no replacement worker spawned for the errored deferred card");
  await harness.lifecycle.dispose();
});

test("active single-card workers and active Goal ownership block duplicate chain/card work", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [
      { id: "A-01", title: "Root", desc: "Implement root", state: "todo", group: "A", deps: [], notes: [] },
      { id: "A-02", title: "Next", desc: "Depends on root", state: "todo", group: "A", deps: ["A-01"], notes: [] },
    ],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, settle } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);

  const run = await rpc("kanvas_run_card", { projectId: "p1", taskId: "A-01" });
  assert.equal(run.threadId, "th_1");
  assert.equal(env.boardTasks().find((task) => task.id === "A-01").started.threadId, "th_1");
  const blockedPreview = await rpc("kanvas_chain_preview", { projectId: "p1", taskIds: ["A-01"] });
  assert.equal(blockedPreview.ok, false);
  assert.ok(blockedPreview.issues.some((item) => item.code === "card_active_worker"));
  await assert.rejects(
    rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["A-01"] }),
    /active card worker/,
  );

  // Settling the single-card worker clears its worker claim; the same card can now be adopted.
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  await waitFor(() => env.boardTasks().find((task) => task.id === "A-01").started === undefined, "single-card claim release");
  const readyPreview = await rpc("kanvas_chain_preview", { projectId: "p1", taskIds: ["A-01"] });
  assert.equal(readyPreview.ok, true);
  const adopted = await rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["A-01"] });
  await waitFor(() => spawnCalls.length === 2, "adopted chain worker spawn");
  await assert.rejects(
    rpc("kanvas_run_card", { projectId: "p1", taskId: "A-01" }),
    /owned by active Goal/,
  );
  await assert.rejects(
    rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["A-01"] }),
    /conflicts with active Goal/,
  );
  const conflictPreview = await rpc("kanvas_chain_preview", { projectId: "p1", taskIds: ["A-01"] });
  assert.equal(conflictPreview.ok, false);
  assert.ok(conflictPreview.issues.some((item) => item.code === "chain_conflict"));
  assert.equal(adopted.goal.adoptedChain.cards.length, 2);
  const ownedOverview = await rpc("kanvas_overview", { projectId: "p1" });
  const ownedCard = ownedOverview.projects[0].tasks.find((task) => task.id === "A-02");
  assert.equal(ownedCard.ownerRunId, adopted.goal.id);
  assert.equal(ownedCard.ownerRunStatus, adopted.goal.status);
  await assert.rejects(
    rpc("kanvas_delete_cards", { projectId: "p1", taskIds: ["A-02"] }),
    /owned by active .*A-02|owned by active/, 
  );
  await assert.rejects(
    rpc("kanvas_pause_cards", { projectId: "p1", taskIds: ["A-01"] }),
    /belongs to active|not doing/,
  );
  await rpc("goal_stop", { projectId: "p1" });
  await harness.lifecycle.dispose();
});

test("adopting a chain without a final check records no-shell-check evidence honestly", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [{ id: "S-01", title: "Solo root", desc: "Prose only", state: "todo", deps: [], notes: [] }],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, settle, boardTasks, commands } = env;
  const admitted = await harness.behavior.callRpc("kanvas_adopt_chain", {
    projectId: "p1",
    taskIds: ["s-01"],
  });
  const goalId = admitted.goal.id;
  assert.equal(admitted.goal.doneWhen, "");
  assert.deepEqual(admitted.goal.plan.finalChecks, []);
  assert.match(admitted.goal.planMarkdown, /Every adopted Kanvas card completes and the Goal result is accepted/);
  assert.deepEqual(admitted.goal.finalCheckAttempts, []);
  await waitFor(() => spawnCalls.length === 1, "worker spawn");
  await waitForWorker(harness, goalId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  const awaiting = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "solo chain awaits one result acceptance");
  assert.equal(
    awaiting.finalCheckAttempts.at(-1).summary,
    "No shell final check configured (adopted cards self-verified; awaiting human acceptance)",
  );
  assert.equal(awaiting.finalCheckAttempts.at(-1).exitCode, null);
  assert.equal(awaiting.doneWhen, "");
  assert.ok(!commands.some((entry) => entry.command.trim() === "Every adopted Kanvas card completes and the Goal result is accepted"));
  assert.equal(boardTasks().find((task) => task.id === "S-01").state, "done");
  const accepted = await harness.behavior.callRpc("run_accept_result", { runId: goalId });
  assert.equal(accepted.run.status, "complete");
  await harness.lifecycle.dispose();
});

test("adopting a chain with an explicit final check runs it and blocks when it fails", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [{ id: "F-01", title: "Final fail root", desc: "Check failure", state: "todo", deps: [], notes: [] }],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, settle, queueCommand, commands } = env;
  const admitted = await harness.behavior.callRpc("kanvas_adopt_chain", {
    projectId: "p1",
    taskIds: ["f-01"],
    finalCheck: "check-adopt-final",
  });
  const goalId = admitted.goal.id;
  assert.equal(admitted.goal.doneWhen, "check-adopt-final");
  queueCommand("check-adopt-final", { exitCode: 1, output: "adopted final failed" });
  await waitFor(() => spawnCalls.length === 1, "worker spawn");
  await waitForWorker(harness, goalId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "adopted chain blocked on explicit final check");
  assert.equal(blocked.blockedKind, "final_check");
  assert.match(blocked.error, /check-adopt-final/);
  assert.ok(commands.some((entry) => entry.command === "check-adopt-final"));
  assert.equal(blocked.finalCheckAttempts.at(-1).command, "check-adopt-final");
  assert.equal(blocked.finalCheckAttempts.at(-1).exitCode, 1);
  await harness.lifecycle.dispose();
});

test("legacy adopted-chain prose doneWhen is migrated and retry clears the block without running it", async () => {
  const legacyDoneWhen = "Every adopted Kanvas card completes and the Goal result is accepted";
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [{ id: "L-01", title: "Legacy root", desc: "Legacy prose", state: "todo", deps: [], notes: [] }],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, settle } = env;
  const admitted = await harness.behavior.callRpc("kanvas_adopt_chain", {
    projectId: "p1",
    taskIds: ["l-01"],
  });
  const goalId = admitted.goal.id;
  await waitFor(() => spawnCalls.length === 1, "worker spawn");
  await waitForWorker(harness, goalId, "th_1");
  await settle("th_1", "completed", { lastAssistantText: "Done" });
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "chain awaits acceptance before legacy mutation");

  const runs = await env.api.storage.kv.get("runs");
  const legacy = runs[goalId];
  legacy.status = "blocked";
  legacy.blockedKind = "final_check";
  legacy.error = `Final check failed: ${legacyDoneWhen} exited 127`;
  legacy.doneWhen = legacyDoneWhen;
  legacy.finalChecks = [legacyDoneWhen];
  legacy.plan.finalChecks = [legacyDoneWhen];
  legacy.planMarkdown = legacy.planMarkdown.replace(
    "**Planner notes:**",
    `**Final verification command:** \`${legacyDoneWhen}\`\n\n**Planner notes:**`,
  );
  await env.api.storage.kv.set("runs", runs);

  const { harness: restarted, bb: api } = await env.harness.lifecycle.reload(plugin);
  const migrated = (await api.storage.kv.get("runs"))[goalId];
  assert.equal(migrated.doneWhen, "");
  assert.deepEqual(migrated.finalChecks, []);
  assert.deepEqual(migrated.plan.finalChecks, []);
  assert.ok(!migrated.planMarkdown.includes(`**Final verification command:** \`${legacyDoneWhen}\``));
  assert.match(migrated.planMarkdown, /\*\*Done when:\*\* Every adopted Kanvas card completes/);
  await restarted.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  const recovered = await waitFor(async () => {
    const res = await restarted.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "awaiting_acceptance" ? res.goal : null;
  }, "legacy blocked chain retried to acceptance gate");
  assert.match(recovered.finalCheckAttempts.at(-1).summary, /No shell final check configured/);
  assert.ok(!recovered.finalCheckAttempts.some((attempt) => attempt.command === legacyDoneWhen));
  await restarted.lifecycle.dispose();
});

test("chain adoption rejects invalid chains with clear errors and changes nothing", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [
      { id: "A-01", title: "Proposed", state: "proposed" },
      { id: "A-02", title: "Doing", state: "doing" },
      { id: "A-03", title: "Blocked root", state: "todo", deps: ["A-02"] },
      { id: "A-04", title: "Good root", state: "todo" },
      { id: "A-05", title: "Review dependent", state: "review", deps: ["A-04"] },
      { id: "A-06", title: "Active worker root", state: "todo", started: { at: "2026-01-01T00:00:00.000Z" } },
      { id: "B-01", title: "Ready root", state: "todo" },
      { id: "B-02", title: "External dep", state: "todo", deps: ["B-01", "B-07"] },
      { id: "B-07", title: "Todo external", state: "todo" },
      { id: "C-01", title: "Cycle root", state: "todo" },
      { id: "C-02", title: "Cycle A", state: "todo", deps: ["C-01", "C-03"] },
      { id: "C-03", title: "Cycle B", state: "todo", deps: ["C-02"] },
      { id: "V-01", title: "Valid root", state: "todo" },
    ],
  };
  const env = await setup({ board });
  const { harness, files } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const before = files.get("/repo/kanvas.json");

  const issuesFor = async (taskIds) =>
    (await rpc("kanvas_chain_preview", { projectId: "p1", taskIds })).issues.map((issue) => issue.code);
  assert.ok((await rpc("kanvas_chain_preview", { projectId: "p1", taskIds: ["A-01"] })).issues.some((issue) => /proposed/.test(issue.message)));
  assert.ok((await issuesFor(["A-02"])).includes("card_not_ready"));
  assert.ok((await issuesFor(["A-03"])).includes("root_unmet_deps"));
  assert.ok((await issuesFor(["A-04"])).includes("dependent_not_ready"));
  assert.ok((await issuesFor(["A-06"])).includes("card_active_worker"));
  assert.ok((await issuesFor(["B-01"])).includes("external_dep_unmet"));
  assert.ok((await issuesFor(["C-01"])).includes("dependency_cycle"));
  assert.ok((await issuesFor(["MISSING"])).includes("card_not_found"));

  await assert.rejects(
    rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["A-01"] }),
    /cannot be adopted.*proposed/,
  );
  await assert.rejects(
    rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["A-02"] }),
    /cannot be adopted.*doing/,
  );
  assert.equal((await rpc("goal_get", { projectId: "p1" })).goal, null);
  assert.equal(files.get("/repo/kanvas.json"), before);

  const adopted = await rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["V-01"] });
  assert.equal(adopted.goal.status, "running");
  await assert.rejects(
    rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["V-01"] }),
    /conflicts with active Goal/,
  );
  await rpc("run_cancel", { runId: adopted.goal.id });
  await harness.lifecycle.dispose();
});

test("an adopted chain queues behind Goal setup, starts without a planner, and survives a reload", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [
      { id: "CH-01", title: "Chain root", desc: "Root", state: "todo", deps: [] },
      { id: "CH-02", title: "Chain child", desc: "Child", state: "todo", deps: ["CH-01"] },
    ],
  };
  const env = await setup({ board });
  const { harness, spawnCalls } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);

  const first = await rpc("goal_create", { projectId: "p1", objective: "Setup goal first" });
  assert.equal(first.goal.status, "planning");
  assert.equal(spawnCalls.length, 1);

  const adopted = await rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["CH-01"] });
  const chainId = adopted.goal.id;
  assert.equal(adopted.goal.status, "queued");
  assert.equal(adopted.goal.plannerThreadId, null);
  assert.equal(spawnCalls.length, 1, "no planner spawns for a queued adopted chain");
  assert.deepEqual(adopted.goal.adoptedChain, { roots: ["CH-01"], cards: ["CH-01", "CH-02"] });

  await rpc("run_cancel", { runId: first.goal.id });
  await waitFor(async () => {
    const res = await rpc("run_get", { runId: chainId });
    return res.run && res.run.status === "running" ? res.run : null;
  }, "queued chain promoted to running");
  assert.equal(
    spawnCalls.filter((call) => call.pluginMetadata?.orchestrateRole === "plan").length,
    1,
    "the adopted chain never spawns a planner",
  );
  await waitFor(
    () =>
      spawnCalls.some(
        (call) =>
          call.pluginMetadata?.orchestrateGoalId === chainId &&
          call.pluginMetadata?.orchestrateRole === "worker",
      ),
    "chain worker spawn",
  );
  await waitForWorker(harness, chainId, "th_2");

  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  await waitFor(() => spawnCalls.length === 3, "worker respawns automatically after reload");
  const recovered = (await reloaded.behavior.callRpc("run_get", { runId: chainId })).run;
  assert.equal(recovered.status, "running");
  assert.deepEqual(recovered.adoptedChain, { roots: ["CH-01"], cards: ["CH-01", "CH-02"] });
  await waitForWorker(reloaded, chainId, "th_3");
  await reloaded.behavior.callRpc("run_cancel", { runId: chainId });
  await reloaded.lifecycle.dispose();
});

test("a queued adopted chain blocks instead of running when the board chain changed", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [
      { id: "Q-01", title: "Chain root", desc: "Root", state: "todo", deps: [] },
      { id: "Q-02", title: "Chain child", desc: "Child", state: "todo", deps: ["Q-01"] },
    ],
  };
  const env = await setup({ board });
  const { harness, files } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const first = await rpc("goal_create", { projectId: "p1", objective: "Setup goal first" });
  const adopted = await rpc("kanvas_adopt_chain", { projectId: "p1", taskIds: ["Q-01"] });
  assert.equal(adopted.goal.status, "queued");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const later = await rpc("goal_create", { projectId: "p1", objective: "Later queued goal" });
  assert.equal(later.goal.status, "queued");

  const before = files.get("/repo/kanvas.json");
  const changed = JSON.parse(before);
  changed.tasks.find((task) => task.id === "Q-02").state = "doing";
  const response = await harness.fetchHttp("PUT", "/board?projectId=p1", {
    headers: { "content-type": "application/json", "if-match": sha(before) },
    body: JSON.stringify(changed, null, 2) + "\n",
  });
  assert.equal(response.status, 200);

  await rpc("run_cancel", { runId: first.goal.id });
  const blocked = await waitFor(async () => {
    const res = await rpc("run_get", { runId: adopted.goal.id });
    return res.run && res.run.status === "blocked" ? res.run : null;
  }, "queued chain blocks when the board changed");
  assert.match(blocked.error, /Adopted Kanvas chain cannot start/);
  assert.equal(blocked.blockedKind, "card");
  assert.equal(JSON.parse(files.get("/repo/kanvas.json")).tasks.find((task) => task.id === "Q-01").state, "todo");
  const promoted = await waitFor(async () => {
    const res = await rpc("run_get", { runId: later.goal.id });
    return res.run && res.run.status === "planning" ? res.run : null;
  }, "next queued goal is promoted after the blocked chain");
  assert.equal(promoted.id, later.goal.id);
  await harness.lifecycle.dispose();
});

test("finished Goals and done cards archive durably, are listed for history, and restore", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [{ id: "D", name: "Done stuff" }],
    tasks: [
      { id: "D-01", title: "Old done card", desc: "Old", state: "done", group: "D", deps: [], notes: [] },
      { id: "D-02", title: "Todo card", desc: "Todo", state: "todo", group: "D", deps: [], notes: [] },
    ],
  };
  const env = await setup({ board });
  const { harness, spawnCalls, settle, files } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const boardTasks = () => JSON.parse(files.get("/repo/kanvas.json")).tasks;

  const created = await rpc("goal_create", { projectId: "p1", objective: "Archive me" });
  const goalId = created.goal.id;
  await assert.rejects(
    rpc("goal_archive", { projectId: "p1", runId: goalId }),
    /only finished Goals/,
  );
  await submitPacket(env, created.goal.plannerThreadId, goalId, [
    { key: "z", title: "Card Z", desc: "Do Z", deps: [], doneWhen: "check-z" },
  ]);
  const approved = await approveGoalRpc(harness, "p1");
  const cardId = approved.goal.cards[0].id;
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  await waitForWorker(harness, goalId, "th_2");
  await settle("th_2", "completed", { lastAssistantText: "Z done" });
  await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal completes");
  assert.equal(boardTasks().find((task) => task.id === cardId).state, "done");

  const listed = await rpc("run_list", { projectId: "p1" });
  assert.ok(listed.runs.some((run) => run.id === goalId && run.status === "complete"));

  assert.deepEqual(await rpc("kanvas_archive_cards", { projectId: "p1", taskIds: ["D-01"] }), { archived: 1 });
  await assert.rejects(
    rpc("kanvas_archive_cards", { projectId: "p1", taskIds: ["D-02"] }),
    /is todo, not done/,
  );
  assert.equal(boardTasks().some((task) => task.id === "D-01"), false);
  const archiveAfterCard = await rpc("archive_list", { projectId: "p1" });
  assert.equal(archiveAfterCard.cards.length, 1);
  assert.equal(archiveAfterCard.cards[0].cardId, "D-01");
  const standaloneArchivedId = archiveAfterCard.cards[0].archivedId;

  const archived = await rpc("goal_archive", { projectId: "p1", runId: goalId });
  assert.deepEqual(archived, { archived: true, cards: 1, boardMissing: false });
  assert.equal(boardTasks().some((task) => task.id === cardId), false);
  assert.equal((await rpc("run_list", { projectId: "p1" })).runs.length, 0);
  const archiveAfterGoal = await rpc("archive_list", { projectId: "p1" });
  assert.equal(archiveAfterGoal.goals.length, 1);
  assert.equal(archiveAfterGoal.goals[0].goal.id, goalId);
  assert.equal(archiveAfterGoal.goals[0].goal.status, "complete");
  assert.equal(archiveAfterGoal.goals[0].cards.length, 1);

  // Archive survives a plugin reload (SQLite-backed).
  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  const durable = await reloaded.behavior.callRpc("archive_list", { projectId: "p1" });
  assert.equal(durable.goals.length, 1);
  assert.equal(durable.cards.length, 2);

  const restoredGoal = await reloaded.behavior.callRpc("archive_restore", {
    projectId: "p1",
    kind: "goal",
    archivedId: goalId,
  });
  assert.equal(restoredGoal.restored, true);
  assert.equal(restoredGoal.cards, 1);
  assert.equal(restoredGoal.goal.status, "complete");
  assert.equal(boardTasks().find((task) => task.id === cardId).state, "done");
  assert.ok(
    (await reloaded.behavior.callRpc("run_list", { projectId: "p1" })).runs.some((run) => run.id === goalId),
  );

  const restoredCard = await reloaded.behavior.callRpc("archive_restore", {
    projectId: "p1",
    kind: "card",
    archivedId: standaloneArchivedId,
  });
  assert.equal(restoredCard.restored, true);
  assert.equal(restoredCard.cards, 1);
  assert.equal(restoredCard.goal, null);
  assert.equal(boardTasks().find((task) => task.id === "D-01").state, "done");
  assert.equal((await reloaded.behavior.callRpc("archive_list", { projectId: "p1" })).cards.length, 0);

  // A cancelled (empty) Goal can be archived and restored even when the board file is missing.
  const cancelled = await reloaded.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Cancelled setup",
  });
  await reloaded.behavior.callRpc("run_cancel", { runId: cancelled.goal.id });
  // Archive a done card again so the missing-board restore rejection has a real archived card.
  await reloaded.behavior.callRpc("kanvas_archive_cards", { projectId: "p1", taskIds: ["D-01"] });
  files.delete("/repo/kanvas.json");
  await assert.rejects(
    reloaded.behavior.callRpc("kanvas_archive_cards", { projectId: "p1", taskIds: ["D-02"] }),
    /No kanvas\.json|Kanvas board not found/,
  );
  const missingBoard = await reloaded.behavior.callRpc("goal_archive", {
    projectId: "p1",
    runId: cancelled.goal.id,
  });
  assert.deepEqual(missingBoard, { archived: true, cards: 0, boardMissing: true });
  const restoredEmptyGoal = await reloaded.behavior.callRpc("archive_restore", {
    projectId: "p1",
    kind: "goal",
    archivedId: cancelled.goal.id,
  });
  assert.equal(restoredEmptyGoal.restored, true);
  assert.equal(restoredEmptyGoal.cards, 0);
  assert.equal(restoredEmptyGoal.goal.status, "cancelled");
  const archivedCardRow = (await reloaded.behavior.callRpc("archive_list", { projectId: "p1" })).cards.find(
    (card) => card.cardId === "D-01",
  );
  assert.ok(archivedCardRow);
  await assert.rejects(
    reloaded.behavior.callRpc("archive_restore", {
      projectId: "p1",
      kind: "card",
      archivedId: archivedCardRow.archivedId,
    }),
    /Kanvas board not found/,
  );
  assert.ok(
    (await reloaded.behavior.callRpc("archive_list", { projectId: "p1" })).cards.some(
      (card) => card.archivedId === archivedCardRow.archivedId,
    ),
    "failed restore keeps the archived card record",
  );
  await reloaded.lifecycle.dispose();
});

test("archiving a cancelled Goal archives only its done cards and leaves non-done cards on the board", async () => {
  const board = { kanvas: 1, title: "Repo", groups: [{ id: "ARC", name: "Archive" }], tasks: [] };
  const env = await setup({ board });
  const { harness, spawnCalls, settle, boardTasks } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const created = await rpc("goal_create", { projectId: "p1", objective: "Stopped goal" });
  const goalId = created.goal.id;
  await submitPacket(env, created.goal.plannerThreadId, goalId, [
    { key: "one", title: "First done", desc: "First", deps: [], doneWhen: "check-one" },
    { key: "two", title: "Second todo", desc: "Second", deps: ["one"], doneWhen: "check-two" },
  ]);
  const approved = await approveGoalRpc(harness, "p1");
  const [firstId, secondId] = approved.goal.cards.map((card) => card.id);
  await waitFor(() => spawnCalls.length === 2, "first worker spawn");
  await waitForWorker(harness, goalId, "th_2");
  await settle("th_2", "completed", { lastAssistantText: "First done" });
  await waitFor(() => spawnCalls.length === 3, "second worker spawn");
  await waitForWorker(harness, goalId, "th_3");
  assert.equal(boardTasks().find((task) => task.id === firstId).state, "done");
  assert.equal(boardTasks().find((task) => task.id === secondId).state, "doing");
  await assert.rejects(
    rpc("kanvas_archive_cards", { projectId: "p1", taskIds: [firstId] }),
    /still owned by an active Goal/,
  );
  const stopped = await rpc("goal_stop", { projectId: "p1" });
  assert.equal(stopped.goal.status, "cancelled");
  assert.equal(boardTasks().find((task) => task.id === firstId).state, "done");
  assert.equal(boardTasks().find((task) => task.id === secondId).state, "todo");

  const archived = await rpc("goal_archive", { projectId: "p1", runId: goalId });
  assert.deepEqual(archived, { archived: true, cards: 1, boardMissing: false });
  assert.equal(boardTasks().some((task) => task.id === firstId), false);
  const remainingSecond = boardTasks().find((task) => task.id === secondId);
  assert.equal(remainingSecond.state, "todo");
  assert.deepEqual(remainingSecond.deps ?? [], []);
  assert.ok(
    remainingSecond.notes.some((note) =>
      note.text.includes(`Archived completed dependency ${firstId} (treated as satisfied).`),
    ),
  );
  const listed = await rpc("archive_list", { projectId: "p1" });
  assert.equal(listed.goals.length, 1);
  assert.deepEqual(listed.goals[0].cards.map((card) => card.cardId), [firstId]);

  const restored = await rpc("archive_restore", { projectId: "p1", kind: "goal", archivedId: goalId });
  assert.equal(restored.restored, true);
  assert.equal(restored.cards, 1);
  assert.equal(restored.goal.status, "cancelled");
  assert.equal(boardTasks().find((task) => task.id === firstId).state, "done");
  assert.equal(boardTasks().find((task) => task.id === secondId).state, "todo");
  assert.deepEqual(boardTasks().find((task) => task.id === secondId).deps, [firstId]);
  await harness.lifecycle.dispose();
});

test("needs badge and thread plan badges follow plans awaiting approval", async () => {
  const env = await setup();
  const { harness } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const ctx = { threadId: "thr_origin", projectId: "p1", signal: new AbortController().signal };
  const createdRaw = await harness.behavior.callAgentTool(
    "orchestrate_run",
    { objective: "Thread outcome", planInput: "Plan", lane: "full", autonomy: "supervised" },
    ctx,
  );
  const created = JSON.parse(typeof createdRaw === "string" ? createdRaw : JSON.stringify(createdRaw));
  const runId = created.run.id;
  await harness.behavior.callAgentTool(
    "orchestrate_run_plan",
    {
      runId,
      planGeneration: 1,
      lane: "full",
      tasks: [
        {
          id: "T1",
          title: "Task one",
          description: "Change the behavior",
          files: [],
          constraints: "",
          criteriaIds: ["C1"],
          ui: false,
          deps: [],
        },
      ],
      criteria: [{ id: "C1", criterion: "Works", verify: "run check-a", command: "check-a" }],
      protectedPaths: [],
      verifyDone: [],
      notes: "",
    },
    ctx,
  );
  const badge = await rpc("needs_badge", null);
  assert.equal(badge.plans, 1);
  assert.ok(badge.count >= 1);
  assert.equal(badge.first?.label, "Plan awaiting approval");
  assert.ok((badge.first?.title ?? "").length > 0);
  assert.deepEqual(badge.projects, [{ id: "p1", name: "Repo" }]);
  assert.deepEqual(await rpc("thread_plan_badges", { keys: ["thr_origin", "thr_other"] }), {
    thr_origin: { awaitingApproval: true },
    thr_other: { awaitingApproval: false },
  });
  const current = (await rpc("run_get", { runId })).run;
  await rpc("run_approve", {
    runId,
    planVersion: current.planVersion,
    planGeneration: current.planGeneration,
  });
  const after = await rpc("needs_badge", { fresh: true });
  assert.equal(after.plans, 0);
  assert.equal(after.first, null);
  assert.deepEqual(after.projects, []);
  await harness.lifecycle.dispose();
});

test("goal_create rejects invalid shell syntax before starting a planner", async () => {
  const env = await setup();
  await assert.rejects(
    () =>
      env.harness.behavior.callRpc("goal_create", {
        projectId: "p1",
        objective: "Ship feature",
        doneWhen: "npm test verde e: (1) criterion; (2) another",
      }),
    /not a valid shell command/,
  );
  assert.equal(env.spawnCalls.length, 0);
  await env.harness.lifecycle.dispose();
});

test("goal packet rejects a prose card check before plan approval", async () => {
  const env = await setup();
  const created = await env.harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Ship feature",
  });
  await assert.rejects(
    () =>
      env.harness.behavior.callAgentTool(
        "orchestrate_goal_packet",
        packet(created.goal.id, [
          { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "run tests (1) verde" },
        ]),
        { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
      ),
    /not a valid shell command/,
  );
  await assert.rejects(
    () =>
      env.harness.behavior.callAgentTool(
        "orchestrate_goal_packet",
        packet(
          created.goal.id,
          [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "npm test" }],
          { verifyDone: ["all tests green: (1) works"] },
        ),
        { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
      ),
    /not a valid shell command/,
  );
  const current = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(current.status, "planning");
  await env.harness.lifecycle.dispose();
});

test("git delivery is off by default and goal_create rejects push without a Goal branch", async () => {
  const env = await setup({ files: { "/repo/src/a.ts": "a\n" } });
  const { harness, spawnCalls, commands, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Off by default" });
  assert.equal(created.goal.git, undefined);
  await assert.rejects(
    () =>
      harness.behavior.callRpc("goal_create", {
        projectId: "p1",
        objective: "Push without branch",
        gitPush: "branch",
      }),
    /requires a branch per Goal\/Run/,
  );
  await assert.rejects(
    () =>
      harness.behavior.callRpc("goal_create", {
        projectId: "p1",
        objective: "PR without commits",
        gitBranch: "goal",
        gitPush: "pr",
      }),
    /requires commits/,
  );
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete");
  assert.equal(done.git, undefined);
  assert.deepEqual(
    commands.filter((entry) => entry.command.startsWith("git ") && entry.command !== GIT_STATUS_COMMAND),
    [],
  );
  await harness.lifecycle.dispose();
});

test("config git settings opt in per-card commits and Goal branch, skipping pre-existing dirty paths", async () => {
  const env = await setup({ files: { "/repo/src/a.ts": "a\n", "/repo/src/dirty.ts": "dirty\n" } });
  const { harness, spawnCalls, commands, queueCommand, settle } = env;
  await patchConfig(harness, { goalGitCommit: "per-card", goalGitBranch: "goal" });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Commit cards" });
  const goalId = created.goal.id;
  assert.deepEqual(created.goal.git.policy, { commit: "per-card", branch: "goal", push: "off" });
  const baselineOutput = `abc1234\n${GIT_STATUS_MARKER}\n M src/dirty.ts\n`;
  queueCommand(GIT_BASELINE_COMMAND, { exitCode: 0, output: baselineOutput });
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: "main\n" });
  const branch = gitBranchName(goalId);
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: `${branch}\n` });
  queueCommand(gitBranchCommand(branch), { exitCode: 0, output: "Switched to a new branch" });
  queueCommand(gitBranchAheadCommand("main", branch), { exitCode: 0, output: "1\n" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      {
        key: "a",
        title: "Card A",
        desc: "Do A",
        deps: [],
        doneWhen: "check-a",
        files: ["src/a.ts", "src/dirty.ts"],
      },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  queueCommand(GIT_STATUS_COMMAND, { exitCode: 0, output: " M src/a.ts\n M src/dirty.ts\n M kanvas.json\n" });
  const commitCommand = gitCommitCommand(
    ["src/a.ts", "kanvas.json"],
    gitCommitMessage({ goalId, cardKey: "a", title: "Card A" }),
  );
  queueCommand(commitCommand, { exitCode: 0, output: "[orchestrate/goal-x abc1234] msg\n\nabc1234\n" });
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete");
  assert.equal(done.git.branch, branch);
  assert.equal(done.git.baseline.head, "abc1234");
  assert.deepEqual(done.git.baseline.dirty, ["src/dirty.ts"]);
  assert.equal(done.git.commits.length, 1);
  assert.equal(done.git.commits[0].sha, "abc1234");
  assert.equal(done.git.commits[0].cardKey, "a");
  assert.deepEqual(done.plan.tasks[0].files, ["src/a.ts", "src/dirty.ts"]);
  assert.ok(done.git.notes.includes("git: skipped pre-existing dirty path src/dirty.ts"));
  assert.equal(done.git.baseBranch, "main");
  assert.ok(done.git.notes.includes("git: back on main"), "the checkout returns to the starting branch");
  assert.ok(commands.some((entry) => entry.command === gitCheckoutCommand("main")));
  assert.ok(!commands.some((entry) => entry.command === gitDeleteBranchCommand(branch)), "a branch with commits is kept");
  assert.ok(done.git.notes.includes(`git: kept branch ${branch} (1 commit(s) ahead of main)`));
  assert.ok(commands.some((entry) => entry.command === commitCommand));
  assert.ok(commands.some((entry) => entry.command === gitBranchCommand(branch)));
  assert.ok(commands.some((entry) => entry.command === GIT_BASELINE_COMMAND));
  await harness.lifecycle.dispose();
});

test("per-goal pr push skips without a duplicate PR when the changes are already on origin", async () => {
  const env = await setup({ files: { "/repo/src/a.ts": "a\n" } });
  const { harness, spawnCalls, commands, queueCommand, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Already published elsewhere",
    gitCommit: "per-goal",
    gitBranch: "goal",
    gitPush: "pr",
  });
  const goalId = created.goal.id;
  queueCommand(GIT_BASELINE_COMMAND, { exitCode: 0, output: `def5678\n${GIT_STATUS_MARKER}\n` });
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: "main\n" });
  const branch = gitBranchName(goalId);
  queueCommand(gitBranchCommand(branch), { exitCode: 0, output: "Switched to a new branch" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  queueCommand(GIT_STATUS_COMMAND, { exitCode: 0, output: " M src/a.ts\n" });
  const commitCommand = gitCommitCommand(
    ["src/a.ts"],
    gitCommitMessage({ goalId, objective: "Already published elsewhere" }),
  );
  queueCommand(commitCommand, { exitCode: 0, output: "[goal abc1234] msg\n\nabc1234\n" });
  queueCommand(gitBranchChangedPathsCommand("main", branch), { exitCode: 0, output: "src/a.ts\n" });
  queueCommand(gitRemoteDefaultBranchCommand(), { exitCode: 0, output: "origin/master\n" });
  queueCommand(gitPathsMatchRefCommand("origin/master", branch, ["src/a.ts"]), { exitCode: 0, output: "" });
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: `${branch}\n` });
  queueCommand(gitCheckoutCommand("main"), { exitCode: 0, output: "Switched to branch main" });
  queueCommand(gitBranchAheadCommand("main", branch), { exitCode: 0, output: "1\n" });
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete");
  assert.equal(done.git.pushed, null);
  assert.ok(done.git.notes.includes("git: skipped push and PR — changes already present on origin/master"));
  assert.ok(!commands.some((entry) => entry.command === gitPushCommand(branch, "pr")));
  assert.ok(done.git.notes.some((note) => note.includes(`git: kept branch ${branch}`)));
  await harness.lifecycle.dispose();
});

test("per-goal git override commits once at finish and pushes the Goal branch; failures are recorded and do not block", async () => {
  const env = await setup({ files: { "/repo/src/a.ts": "a\n", "/repo/src/b.ts": "b\n" } });
  const { harness, spawnCalls, commands, queueCommand, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Commit once and push",
    gitCommit: "per-goal",
    gitBranch: "goal",
    gitPush: "branch",
  });
  const goalId = created.goal.id;
  const baselineOutput = `def5678\n${GIT_STATUS_MARKER}\n`;
  queueCommand(GIT_BASELINE_COMMAND, { exitCode: 0, output: baselineOutput });
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: "main\n" });
  const branch = gitBranchName(goalId);
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: `${branch}\n` });
  queueCommand(gitBranchCommand(branch), { exitCode: 0, output: "Switched to a new branch" });
  queueCommand(gitBranchAheadCommand("main", branch), { exitCode: 0, output: "0\n" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b", files: ["src/b.ts"] },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  queueCommand(GIT_STATUS_COMMAND, { exitCode: 0, output: " M src/a.ts\n M src/b.ts\n M kanvas.json\n" });
  const commitCommand = gitCommitCommand(
    ["src/a.ts", "src/b.ts", "kanvas.json"],
    gitCommitMessage({ goalId, objective: "Commit once and push" }),
  );
  queueCommand(commitCommand, { exitCode: 1, output: "fatal: unable to write commit" });
  queueCommand(gitPushCommand(branch, "branch"), { exitCode: 1, output: "fatal: no remote" });
  queueCommand("git rev-parse HEAD", { exitCode: 0, output: "def5678\n" });
  await waitFor(() => spawnCalls.length === 2, "worker A spawn");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  await waitFor(() => spawnCalls.length === 3, "worker B spawn");
  await settle("th_3", "completed", { lastAssistantText: "B done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete despite git failures");
  // Per-goal policy: no per-card commits, one goal-level commit attempt + push attempt.
  assert.equal(done.git.commits.length, 0);
  assert.equal(done.git.pushed, null);
  assert.ok(done.git.notes.some((note) => note.includes("git: commit failed (exit 1)")));
  assert.ok(done.git.notes.some((note) => note.includes("git: push failed (exit 1)")));
  assert.equal(commands.filter((entry) => entry.command.includes("git commit")).length, 1);
  assert.ok(commands.some((entry) => entry.command === gitPushCommand(branch, "branch")));
  assert.ok(done.git.notes.includes("git: back on main"));
  assert.ok(done.git.notes.some((note) => note.includes(`git: removed branch ${branch} (no commits)`)));
  assert.ok(commands.some((entry) => entry.command === gitDeleteBranchCommand(branch)));
  // Per-goal override can also turn a configured policy off.
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  await patchConfig(harness, { goalGitCommit: "per-card" });
  const off = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "No git here",
    gitCommit: "off",
  });
  assert.equal(off.goal.git, undefined);
  await harness.lifecycle.dispose();
});

test("thread Runs inherit the git delivery settings like Goals", async () => {
  const env = await setup();
  const { harness } = env;
  await patchConfig(harness, {
    goalGitCommit: "per-goal",
    goalGitBranch: "goal",
    goalGitPush: "pr",
  });
  const created = await harness.behavior.callRpc("run_create", {
    projectId: "p1",
    objective: "Commit at the end",
    originThreadId: "thr_origin",
  });
  assert.deepEqual(created.run.git.policy, { commit: "per-goal", branch: "goal", push: "pr" });
  await harness.lifecycle.dispose();
});

test("planningMode contract: per-origin defaults, migration defaults and stored-value validation", () => {
  const migrated = configWithDefaults({});
  assert.equal(migrated.runPlanningMode, "structured");
  assert.equal(migrated.goalPlanningMode, "one-shot");
  assert.equal(configWithDefaults({ runPlanningMode: "one-shot" }).runPlanningMode, "one-shot");
  assert.equal(
    configWithDefaults({ goalPlanningMode: "bogus", runPlanningMode: "bogus" }).goalPlanningMode,
    "one-shot",
  );
  assert.equal(
    configWithDefaults({ goalPlanningMode: "bogus", runPlanningMode: "bogus" }).runPlanningMode,
    "structured",
  );

  // Records stored before planningMode existed read as their origin default.
  const legacy = {
    id: "goal-legacy",
    projectId: "p1",
    objective: "Legacy record",
    doneWhen: "",
    limits: "",
    definitionOfDone: "d",
    status: "complete",
    error: null,
    createdAt: 1,
    updatedAt: 1,
    cards: [],
    plannerThreadId: null,
    planMarkdown: null,
    plan: null,
    reviewPolicy: "commands-only",
    lane: "full",
    autonomy: "auto",
    planGeneration: 1,
  };
  assert.equal(goalView({ ...legacy, origin: { kind: "board" } }).planningMode, "one-shot");
  assert.equal(
    goalView({ ...legacy, origin: { kind: "thread", threadId: "t1" } }).planningMode,
    "structured",
  );
  assert.equal(
    goalView({ ...legacy, origin: { kind: "board" }, planningMode: "structured" }).planningMode,
    "structured",
  );
});

test("planningMode plumbing: config defaults, per-Goal/per-Run overrides and CLI", async (t) => {
  const env = await setup();
  const { harness } = env;
  // Structured board Goals plan through the shared planning runner, which starts bb workflows.
  let planningWorkflow = 0;
  setBbCliRunnerForTests(async (args) => {
    if (args[0] === "workflows" && args[1] === "run") {
      return { stdout: JSON.stringify({ runId: `wfr_${++planningWorkflow}`, status: "queued" }), stderr: "" };
    }
    if (args[0] === "workflows" && args[1] === "status") {
      return { stdout: JSON.stringify({ runId: args[2], status: "running", result: null, error: null }), stderr: "" };
    }
    if (args[0] === "workflows" && args[1] === "stop") return { stdout: "{}", stderr: "" };
    throw new Error(`unexpected bb CLI call: ${args.slice(0, 2).join(" ")}`);
  });
  t.after(() => setBbCliRunnerForTests(null));
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const cli = (argv, ctx) => harness.behavior.runCli(argv, ctx);

  const initial = await rpc("config_get", null);
  assert.equal(initial.values.runPlanningMode, "structured");
  assert.equal(initial.values.goalPlanningMode, "one-shot");
  await assert.rejects(
    rpc("config_save", { values: { ...initial.values, goalPlanningMode: "multi-pass" } }),
  );

  const saved = await rpc("config_save", {
    values: { ...initial.values, runPlanningMode: "one-shot", goalPlanningMode: "structured" },
  });
  assert.equal(saved.values.runPlanningMode, "one-shot");
  assert.equal(saved.values.goalPlanningMode, "structured");

  // Board Goal takes goalPlanningMode; a per-Goal override wins.
  const goal = await rpc("goal_create", { projectId: "p1", objective: "Configured goal mode" });
  assert.equal(goal.goal.planningMode, "structured");
  await rpc("goal_stop", { projectId: "p1" });
  const overridden = await rpc("goal_create", {
    projectId: "p1",
    objective: "Overridden goal mode",
    planningMode: "one-shot",
  });
  assert.equal(overridden.goal.planningMode, "one-shot");
  await rpc("goal_stop", { projectId: "p1" });

  // orchestrate_goal forwards the override.
  const toolGoal = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_goal",
      { objective: "Tool goal mode", planningMode: "structured" },
      { threadId: "thr_mode", projectId: "p1", signal: new AbortController().signal },
    ),
  );
  assert.equal(toolGoal.goal.planningMode, "structured");
  await rpc("goal_stop", { projectId: "p1" });

  // CLI goal forwards --planningMode and rejects unknown values.
  const badGoalCli = await cli(["goal", "CLI bad mode", "--planningMode", "multi-pass"], {
    projectId: "p1",
  });
  assert.notEqual(badGoalCli.exitCode, 0);
  assert.match(badGoalCli.stderr, /one-shot or structured/);
  const goalCli = await cli(
    ["goal", "CLI goal mode", "--planningMode", "one-shot", "--json"],
    { projectId: "p1", threadId: "thr_cli_mode" },
  );
  assert.equal(goalCli.exitCode, 0, goalCli.stderr);
  assert.equal(JSON.parse(goalCli.stdout).planningMode, "one-shot");
  await rpc("goal_stop", { projectId: "p1" });

  // Thread Run takes runPlanningMode; run_create and orchestrate_run overrides win.
  const run = await rpc("run_create", {
    projectId: "p1",
    objective: "Run default mode",
    originThreadId: "thr_mode_run",
  });
  assert.equal(run.run.planningMode, "one-shot");
  await rpc("run_cancel", { runId: run.run.id });
  const overriddenRun = await rpc("run_create", {
    projectId: "p1",
    objective: "Run override mode",
    originThreadId: "thr_mode_run",
    planningMode: "structured",
  });
  assert.equal(overriddenRun.run.planningMode, "structured");
  await rpc("run_cancel", { runId: overriddenRun.run.id });

  const toolRun = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_run",
      { objective: "Tool run mode", planningMode: "one-shot" },
      { threadId: "thr_mode_run2", projectId: "p1", signal: new AbortController().signal },
    ),
  );
  assert.equal(toolRun.run.planningMode, "one-shot");
  await rpc("run_cancel", { runId: toolRun.run.id });

  const badRunCli = await cli(
    ["run", "create", "CLI bad run mode", "--planningMode", "multi-pass"],
    { projectId: "p1", threadId: "thr_cli_mode_run" },
  );
  assert.notEqual(badRunCli.exitCode, 0);
  assert.match(badRunCli.stderr, /one-shot or structured/);
  const runCli = await cli(
    ["run", "create", "CLI run mode", "--planningMode", "structured", "--json"],
    { projectId: "p1", threadId: "thr_cli_mode_run" },
  );
  assert.equal(runCli.exitCode, 0, runCli.stderr);
  assert.equal(JSON.parse(runCli.stdout).run.planningMode, "structured");
  await harness.lifecycle.dispose();
});

test("plan approval rejects declared files that overlap another active Goal", async () => {
  const env = await setup();
  const { harness, spawnCalls } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Goal one" });
  const goal1 = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goal1, [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/shared.ts"] }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker A spawn");

  const second = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Goal two" });
  const goal2 = second.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goal2, [{ key: "b", title: "Card B", desc: "Do B", deps: [], doneWhen: "check-b", files: ["./src/shared.ts"] }]),
    { threadId: second.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await assert.rejects(
    () => approveGoalRpc(harness, "p1"),
    /Declared files overlap active Goal .* on src\/shared\.ts/,
  );
  await harness.lifecycle.dispose();
});


test("Goal finish and stop record a worktree note when uncommitted files remain", async () => {
  const first = await setup({ files: { "/repo/src/a.ts": "a\n" } });
  const a = await first.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Note on finish" });
  await first.harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(a.goal.id, [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] }]),
    { threadId: a.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(first.harness, "p1");
  await waitFor(() => first.spawnCalls.length === 2, "worker spawn");
  first.queueCommand(GIT_STATUS_COMMAND, { exitCode: 0, output: " M src/a.ts\n?? notes.md\n" });
  await first.settle("th_2", "completed", { lastAssistantText: "A done" });
  const done = await waitFor(async () => {
    const res = await first.harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete");
  assert.match(done.worktreeNote ?? "", /Working tree still has 1 uncommitted file\(s\)/);
  assert.match(done.worktreeNote ?? "", /src\/a\.ts/);
  assert.doesNotMatch(done.worktreeNote ?? "", /notes\.md/, "undeclared files from other runs are not attributed to this Goal");
  await first.harness.lifecycle.dispose();

  const second = await setup({ files: { "/repo/src/b.ts": "b\n" } });
  const b = await second.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Note on stop" });
  await second.harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(b.goal.id, [{ key: "b", title: "Card B", desc: "Do B", deps: [], doneWhen: "check-b", files: ["src/b.ts"] }]),
    { threadId: b.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(second.harness, "p1");
  await waitFor(() => second.spawnCalls.length === 2, "worker spawn");
  second.queueCommand(GIT_STATUS_COMMAND, { exitCode: 0, output: " M src/b.ts\n" });
  await second.harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  const stopped = await second.harness.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.match(stopped.goal.worktreeNote ?? "", /Working tree still has 1 uncommitted file\(s\): src\/b\.ts/);
  await second.harness.lifecycle.dispose();

  const third = await setup({ files: { "/repo/src/c.ts": "c\n" } });
  const c = await third.harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Note undeclared" });
  await third.harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(c.goal.id, [{ key: "c", title: "Card C", desc: "Do C", deps: [], doneWhen: "check-c", files: ["src/c.ts"] }]),
    { threadId: c.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(third.harness, "p1");
  await waitFor(() => third.spawnCalls.length === 2, "worker spawn");
  third.queueCommand(GIT_STATUS_COMMAND, { exitCode: 0, output: " M src/x.ts\n" });
  await third.harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  const undeclared = await third.harness.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.match(
    undeclared.goal.worktreeNote ?? "",
    /Working tree still has 1 uncommitted file\(s\), none declared by this Goal: src\/x\.ts/,
  );
  await third.harness.lifecycle.dispose();
});

test("stopping a Goal returns the checkout to its branch and drops the empty Goal branch", async () => {
  const env = await setup({ files: { "/repo/src/a.ts": "a\n" } });
  const { harness, spawnCalls, commands, queueCommand } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Cancel the delivery",
    gitCommit: "per-goal",
    gitBranch: "goal",
  });
  const goalId = created.goal.id;
  queueCommand(GIT_BASELINE_COMMAND, { exitCode: 0, output: `abc1234\n${GIT_STATUS_MARKER}\n` });
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: "main\n" });
  const branch = gitBranchName(goalId);
  queueCommand(GIT_CURRENT_BRANCH_COMMAND, { exitCode: 0, output: `${branch}\n` });
  queueCommand(gitBranchAheadCommand("main", branch), { exitCode: 0, output: "0\n" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  const stopped = (await harness.behavior.callRpc("goal_stop", { projectId: "p1" })).goal;
  assert.equal(stopped.status, "cancelled");
  assert.ok(commands.some((entry) => entry.command === gitCheckoutCommand("main")));
  assert.ok(commands.some((entry) => entry.command === gitDeleteBranchCommand(branch)));
  assert.ok(stopped.git.notes.includes("git: back on main"));
  assert.ok(stopped.git.notes.some((note) => note.includes(`git: removed branch ${branch}`)));
  await harness.lifecycle.dispose();
});

test("planningMode auto lets the decision model pick the strategy, with override, threshold and fallback", async () => {
  const env = await setup();
  const { harness } = env;
  // Board Goals whose mode comes out "structured" start the shared planning runner.
  setBbCliRunnerForTests(async (args) => {
    if (args[0] === "workflows" && args[1] === "run") {
      return { stdout: JSON.stringify({ runId: `wfr_auto_${Date.now()}`, status: "queued" }), stderr: "" };
    }
    if (args[0] === "workflows" && args[1] === "status") {
      return { stdout: JSON.stringify({ runId: args[2], status: "running", result: null, error: null }), stderr: "" };
    }
    if (args[0] === "workflows" && args[1] === "stop") return { stdout: "{}", stderr: "" };
    throw new Error(`unexpected bb CLI call: ${args.slice(0, 2).join(" ")}`);
  });
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const originalFetch = globalThis.fetch;
  const calls = [];
  let respond = () => new Response("{}", { status: 500 });
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    return respond(body);
  };
  const okAnswer = (choice, confidence) =>
    new Response(
      JSON.stringify({
        answers: {
          decision: { type: "choice", choice, confidence, probabilities: { [choice]: confidence } },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  try {
    const initial = await rpc("config_get", null);
    assert.equal(initial.values.planningModeAuto, false);
    assert.equal(initial.values.planningModeThreshold, undefined);
    await assert.rejects(
      rpc("config_save", { values: { ...initial.values, decisionThreshold: 2 } }),
    );

    await rpc("config_save", {
      values: {
        ...initial.values,
        decisionBaseUrl: "https://decision.test/v1",
        decisionModel: "test-model",
        planningModeAuto: true,
        decisionThreshold: 0.6,
        goalPlanningMode: "one-shot",
        runPlanningMode: "structured",
      },
      apiKey: "secret-key",
    });

    // Confident model pick beats the configured origin default (goalPlanningMode is one-shot).
    respond = () => okAnswer("structured", 0.85);
    const picked = await rpc("goal_create", { projectId: "p1", objective: "Migrate the billing storage layer" });
    assert.equal(picked.goal.planningMode, "structured");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.questions.decision.type, "choice");
    assert.ok(calls[0].body.questions.decision.criteria["one-shot"]);
    assert.ok(calls[0].body.questions.decision.criteria.structured);
    assert.match(calls[0].body.questions.decision.instructions, /one-shot or structured/i);
    assert.match(calls[0].body.state.request, /billing storage layer/);
    assert.match(calls[0].body.state.observed_signals, /board Goal/);
    await rpc("goal_stop", { projectId: "p1" });

    // An explicit per-Goal override still wins and never asks the model.
    const before = calls.length;
    const overridden = await rpc("goal_create", {
      projectId: "p1",
      objective: "Add a small badge",
      planningMode: "one-shot",
    });
    assert.equal(overridden.goal.planningMode, "one-shot");
    assert.equal(calls.length, before);
    await rpc("goal_stop", { projectId: "p1" });

    // Any structured answer applies even below the threshold (structured is the safer superset).
    respond = () => okAnswer("structured", 0.4);
    const leaning = await rpc("goal_create", { projectId: "p1", objective: "Maybe structured?" });
    assert.equal(leaning.goal.planningMode, "structured");
    assert.equal(calls.length, before + 1);
    await rpc("goal_stop", { projectId: "p1" });

    // A low-confidence one-shot answer never downgrades: it falls back to the origin default.
    const beforeDowngrade = (await rpc("config_get", null)).values;
    await rpc("config_save", { values: { ...beforeDowngrade, goalPlanningMode: "structured" } });
    respond = () => okAnswer("one-shot", 0.4);
    const unsure = await rpc("goal_create", { projectId: "p1", objective: "Unsure small change" });
    assert.equal(unsure.goal.planningMode, "structured");
    await rpc("goal_stop", { projectId: "p1" });

    // A confident one-shot answer at or above the threshold overrides a structured default.
    respond = () => okAnswer("one-shot", 0.85);
    const downgraded = await rpc("goal_create", { projectId: "p1", objective: "Rename one label in one file" });
    assert.equal(downgraded.goal.planningMode, "one-shot");
    await rpc("goal_stop", { projectId: "p1" });
    const restoreDefaults = (await rpc("config_get", null)).values;
    await rpc("config_save", { values: { ...restoreDefaults, goalPlanningMode: "one-shot" } });

    // An unreachable decision model degrades to the origin default and keeps the Goal usable.
    respond = () => {
      throw new TypeError("fetch failed");
    };
    const offline = await rpc("goal_create", { projectId: "p1", objective: "Offline decision model" });
    assert.equal(offline.goal.planningMode, "one-shot");
    await rpc("goal_stop", { projectId: "p1" });

    // Toggle off: the model is never called and the configured default applies.
    const current = (await rpc("config_get", null)).values;
    await rpc("config_save", { values: { ...current, planningModeAuto: false } });
    const offCount = calls.length;
    respond = () => okAnswer("structured", 0.99);
    const disabled = await rpc("goal_create", { projectId: "p1", objective: "Auto disabled goal" });
    assert.equal(disabled.goal.planningMode, "one-shot");
    assert.equal(calls.length, offCount);
    await rpc("goal_stop", { projectId: "p1" });
  } finally {
    globalThis.fetch = originalFetch;
    setBbCliRunnerForTests(null);
    await harness.lifecycle.dispose();
  }
});

test("chain adoption resolves the planning mode from settings, auto decision and --planningMode", async () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [{ id: "S-01", title: "Solo root", desc: "Prose only", state: "todo", deps: [], notes: [] }],
  };
  // Settings default (structured) is used instead of the old static one-shot default.
  {
    const env = await setup({ board });
    const saved = await env.harness.behavior.callRpc("config_get", null);
    await env.harness.behavior.callRpc("config_save", {
      values: { ...saved.values, goalPlanningMode: "structured" },
    });
    setBbCliRunnerForTests(async (args) => {
      if (args[0] === "workflows" && args[1] === "run") {
        return { stdout: JSON.stringify({ runId: `wfr_adopt_${Date.now()}`, status: "queued" }), stderr: "" };
      }
      if (args[0] === "workflows" && args[1] === "status") {
        return { stdout: JSON.stringify({ runId: args[2], status: "running", result: null, error: null }), stderr: "" };
      }
      if (args[0] === "workflows" && args[1] === "stop") return { stdout: "{}", stderr: "" };
      throw new Error(`unexpected bb CLI call: ${args.slice(0, 2).join(" ")}`);
    });
    const adopted = await env.harness.behavior.callRpc("kanvas_adopt_chain", {
      projectId: "p1",
      taskIds: ["s-01"],
    });
    assert.equal(adopted.goal.planningMode, "structured");
    await env.harness.lifecycle.dispose();
  }
  // Auto decision wins over the origin default for chain adoption too.
  {
    const env = await setup({ board });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      assert.deepEqual(
        Object.keys(body.state).sort(),
        ["observed_signals", "request"],
      );
      assert.match(body.state.observed_signals, /origin: board Goal/);
      return new Response(
        JSON.stringify({
          answers: {
            decision: { type: "choice", choice: "one-shot", confidence: 0.9, probabilities: { "one-shot": 0.9 } },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    try {
      const saved = await env.harness.behavior.callRpc("config_get", null);
      await env.harness.behavior.callRpc("config_save", {
        values: {
          ...saved.values,
          goalPlanningMode: "structured",
          planningModeAuto: true,
          decisionBaseUrl: "https://decision.example/v1",
          decisionModel: "jev-latest",
        },
        apiKey: "decision-key",
      });
      const adopted = await env.harness.behavior.callRpc("kanvas_adopt_chain", {
        projectId: "p1",
        taskIds: ["s-01"],
      });
      assert.equal(adopted.goal.planningMode, "one-shot");
    } finally {
      globalThis.fetch = originalFetch;
      await env.harness.lifecycle.dispose();
    }
  }
  // Explicit --planningMode override wins; invalid values are rejected.
  {
    const env = await setup({ board });
    const bad = await env.harness.behavior.runCli(
      ["chain-adopt", "--card", "s-01", "--planningMode", "banana"],
      { projectId: "p1" },
    );
    assert.equal(bad.exitCode, 1);
    assert.match(bad.stderr, /Unknown --planningMode/);
    const adopted = await env.harness.behavior.runCli(
      ["chain-adopt", "--card", "s-01", "--planningMode", "one-shot", "--json"],
      { projectId: "p1" },
    );
    assert.equal(adopted.exitCode, 0, adopted.stderr);
    assert.equal(JSON.parse(adopted.stdout).planningMode, "one-shot");
    await env.harness.lifecycle.dispose();
  }
});

test("decide CLI applies decisionThreshold to planning-mode and invocation decisions", async () => {
  const env = await setup();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const kind = body?.questions?.decision?.instructions?.includes("planning strategy") ? "planning-mode" : "other";
    const choice = kind === "planning-mode" ? "structured" : "orchestrate";
    return new Response(
      JSON.stringify({
        answers: {
          decision: { type: "choice", choice, confidence: 0.7, probabilities: { [choice]: 0.7 } },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const saved = await env.harness.behavior.callRpc("config_get", null);
    await env.harness.behavior.callRpc("config_save", {
      values: {
        ...saved.values,
        decisionBaseUrl: "https://decision.example/v1",
        decisionModel: "jev-latest",
        decisionThreshold: 0.95,
      },
      apiKey: "decision-key",
    });
    const planning = await env.harness.behavior.runCli(["decide", "planning-mode", "Add a status badge", "--json"], {
      projectId: "p1",
    });
    const planningOut = JSON.parse(planning.stdout);
    assert.equal(planningOut.decision.threshold, 0.95);
    assert.equal(planningOut.decision.confident, false);
    const invocation = await env.harness.behavior.runCli(["decide", "invocation", "Add a status badge", "--json"], {
      projectId: "p1",
    });
    const invocationOut = JSON.parse(invocation.stdout);
    assert.equal(invocationOut.decision.threshold, 0.95);
    assert.equal(invocationOut.decision.confident, false);
  } finally {
    globalThis.fetch = originalFetch;
    await env.harness.lifecycle.dispose();
  }
});

test("finished Goal cards write one feed entry from the worker's sentence, type and screenshot, and stay readable after archive", async () => {
  const env = await setup({
    files: { "/repo/screenshots/after.gif": "GIF89a-like-image-bytes" },
  });
  const { harness, spawnCalls, queueCommand, settle, boardTasks } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const { goalId } = await openGoalWithPacket(env, {
    objective: "Ship the feed",
    cards: [{ key: "a", title: "Feed entries", desc: "Write them", deps: [], doneWhen: "check-a" }],
  });
  const approved = await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  const worker = "th_2";
  await waitForWorker(harness, goalId, worker);
  assert.match(spawnCalls[1].prompt, /orchestrate_feed_entry/);

  const ctx = { projectId: "p1", signal: new AbortController().signal };
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_feed_entry",
      { runId: goalId, taskKey: "a", sentence: "Changed for the user.", type: "fix", screenshot: "../escape.png" },
      { ...ctx, threadId: worker },
    ),
    /repo-relative/,
  );
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_feed_entry",
      { runId: goalId, taskKey: "a", sentence: "Changed for the user.", type: "fix" },
      { ...ctx, threadId: "th_1" },
    ),
    /worker thread/,
  );

  const savedRaw = await harness.behavior.callAgentTool(
    "orchestrate_feed_entry",
    {
      runId: goalId,
      taskKey: "a",
      sentence: "Adds a feed that shows what each finished card changed for the user.",
      type: "fix",
      screenshot: "screenshots/after.gif",
    },
    { ...ctx, threadId: worker },
  );
  assert.equal(JSON.parse(savedRaw).saved, true);

  queueCommand("check-a", { exitCode: 0, output: "ok" });
  await settle(worker, "completed", { lastAssistantText: "Implemented the feed.\nMore detail." });
  const complete = await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete");
  assert.equal(complete.progress.green, 1);
  const cardId = approved.goal.cards[0].id;

  const feedResponse = await harness.fetchHttp("GET", "/feed?projectId=p1");
  assert.equal(feedResponse.status, 200);
  const { entries } = await feedResponse.json();
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.kind, "goal");
  assert.equal(entry.cardCount, 1);
  assert.equal(entry.projectId, "p1");
  assert.equal(entry.cardId, cardId);
  assert.equal(entry.cardTitle, "Ship the feed");
  assert.equal(entry.runId, goalId);
  assert.equal(entry.runLabel, "Goal");
  assert.equal(entry.sentence, "Adds a feed that shows what each finished card changed for the user.");
  assert.equal(entry.type, "fix");
  assert.equal(entry.threadId, null);
  assert.equal(typeof entry.at, "number");
  assert.equal(entry.hasScreenshot, true);
  assert.equal(entry.screenshotId, `${goalId}:a`);
  assert.match(entry.screenshotUrl, /\/api\/v1\/plugins\/orchestrate\/http\/feed-image\?projectId=p1&id=/);

  const imageResponse = await harness.fetchHttp(
    "GET",
    `/feed-image?projectId=p1&id=${encodeURIComponent(entry.screenshotId)}`,
  );
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get("content-type"), "image/gif");
  assert.match(await imageResponse.text(), /^GIF89a/);

  assert.deepEqual((await harness.fetchHttp("GET", "/feed?projectId=other")).status, 200);
  assert.deepEqual((await (await harness.fetchHttp("GET", "/feed?projectId=other")).json()).entries, []);

  const archived = await rpc("goal_archive", { projectId: "p1", runId: goalId });
  assert.equal(archived.archived, true);
  assert.equal(boardTasks().some((task) => task.id === cardId), false);
  const afterArchive = await (await harness.fetchHttp("GET", "/feed?projectId=p1")).json();
  assert.equal(afterArchive.entries.length, 1);
  assert.equal(afterArchive.entries[0].sentence, entry.sentence);
  assert.equal(afterArchive.entries[0].cardTitle, "Ship the feed");
  assert.equal(afterArchive.entries[0].hasScreenshot, true);
  const imageAfterArchive = await harness.fetchHttp(
    "GET",
    `/feed-image?projectId=p1&id=${encodeURIComponent(entry.screenshotId)}`,
  );
  assert.equal(imageAfterArchive.status, 200);
  await harness.lifecycle.dispose();
});

test("a finished card without a feed tool call still writes an entry at finish time from the worker's last message", async () => {
  const env = await setup();
  const { harness, spawnCalls, queueCommand, settle } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const { goalId } = await openGoalWithPacket(env, {
    objective: "Quiet worker",
    cards: [{ key: "a", title: "Quiet card", desc: "Do A", deps: [], doneWhen: "check-a" }],
  });
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  await waitForWorker(harness, goalId, "th_2");
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  await settle("th_2", "completed", { lastAssistantText: "Fixes the login redirect\nExtra details." });
  await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete");
  const { entries } = await (await harness.fetchHttp("GET", "/feed?projectId=p1")).json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sentence, "Fixes the login redirect");
  assert.equal(entries[0].type, "new");
  assert.equal(entries[0].hasScreenshot, false);
  assert.equal(entries[0].screenshotUrl, null);
  await harness.lifecycle.dispose();
});

test("orchestrate_escalate parks the running card for the human and respects the escalation setting", async () => {
  const env = await setup();
  const { harness } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const { goalId } = await openGoalWithPacket(env, {
    objective: "Escalate me",
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  });
  await approveGoalRpc(harness, "p1");
  await waitForWorker(harness, goalId, "th_2");

  // Only the card's own worker (or a thread-less CLI caller) may park a running card.
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_escalate",
      { cardKey: "a", kind: "question", target: "human", text: "Not mine" },
      { threadId: "th_99", projectId: "p1", signal: new AbortController().signal },
    ),
    /worked by another thread/,
  );
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_escalate",
      { kind: "question", target: "human", text: "Which card?" },
      { threadId: "th_1", projectId: "p1", signal: new AbortController().signal },
    ),
    /pass cardKey/,
  );

  const raw = await harness.behavior.callAgentTool(
    "orchestrate_escalate",
    { kind: "question", target: "human", text: "  Which module owns the gate?  " },
    { threadId: "th_2", projectId: "p1", signal: new AbortController().signal },
  );
  const result = JSON.parse(raw);
  assert.equal(result.parked, true);
  assert.equal(result.kind, "question");
  assert.equal(result.target, "human");
  assert.equal(result.coordinatorWake, "not_applicable");

  await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "goal blocked after escalation");
  const state = await rpc("goal_get", { projectId: "p1" });
  const card = state.goal.cards.find((item) => item.key === "a");
  assert.equal(card.status, "blocked");
  assert.match(card.lastError, /Waiting for a human answer \(question\): Which module owns the gate\?/);
  const task = env.boardTasks().find((item) => item.id === card.id);
  assert.equal(task.state, "todo");
  assert.equal(task.started, undefined);
  assert.equal(task.notes.at(-1).text, "Question: question: Which module owns the gate?");

  // The human answers on the board; Retry blocked hands that answer to the fresh worker.
  const board = JSON.parse(env.files.get("/repo/kanvas.json"));
  const boardTask = board.tasks.find((item) => item.id === card.id);
  boardTask.notes.push({ at: "2026-01-01T00:00:00Z", by: "human", text: "Use lib/gates.ts." });
  env.files.set("/repo/kanvas.json", JSON.stringify(board, null, 2) + "\n");
  await harness.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  await waitFor(
    () => env.spawnCalls.some((call) => /Answer: Use lib\/gates\.ts\./.test(call.prompt ?? "")),
    "retry brief carries the human answer",
  );

  await patchConfig(harness, { escalationEnabled: false });
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_escalate",
      { cardKey: card.id, kind: "question", target: "human", text: "Another?" },
      { threadId: "th_2", projectId: "p1", signal: new AbortController().signal },
    ),
    /Escalations are disabled/,
  );
  await harness.lifecycle.dispose();
});

test("a coordinator escalation wakes the coordinator thread with the digest and persists in-flight enqueues", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls, hooks } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  await patchConfig(harness, { coordinatorWakeEnabled: true, coordinatorWakeCoalesceMinutes: 0 });
  await rpc("roles_save", {
    roles: [
      { name: "plan", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Plan." },
      { name: "worker", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Work." },
      { name: "coord", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Coordinate." },
    ],
  });
  await rpc("stages_save", {
    bindings: [
      { stage: "plan", role: "plan" },
      { stage: "worker", role: "worker" },
      { stage: "coordinator", role: "coord" },
    ],
  });
  const { goalId } = await openGoalWithPacket(env, {
    objective: "Coordinate me",
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  });
  const coordinator = await rpc("coordinator", { projectId: "p1", message: "Watch the board." });
  const sendsBefore = sendCalls.length;
  const spawnsBefore = spawnCalls.length;
  let releaseSend = () => {};
  const sendGate = new Promise((resolve) => {
    releaseSend = resolve;
  });
  let sendStarted = false;
  hooks.beforeSend = async () => {
    sendStarted = true;
    await sendGate;
  };

  const raw = await harness.behavior.callAgentTool(
    "orchestrate_escalate",
    { cardKey: "a", kind: "scope-decision", target: "coordinator", text: "Split this card?" },
    { threadId: null, projectId: "p1", signal: new AbortController().signal },
  );
  const result = JSON.parse(raw);
  assert.equal(result.parked, false);
  assert.equal(result.coordinatorWake, "queued");
  assert.equal(result.goalId, goalId);

  await waitFor(() => sendStarted, "coordinator wake send started");
  const inFlight = await env.api.storage.kv.get("coordinator-wake-queue:v1");
  assert.ok(inFlight.pending.p1, "in-flight batch stays in the persisted queue until delivery finishes");
  const secondRaw = await harness.behavior.callAgentTool(
    "orchestrate_escalate",
    { cardKey: "a", kind: "scope-decision", target: "coordinator", text: "Also this?" },
    { threadId: null, projectId: "p1", signal: new AbortController().signal },
  );
  assert.equal(JSON.parse(secondRaw).coordinatorWake, "queued");
  const merged = await waitFor(async () => {
    const stored = await env.api.storage.kv.get("coordinator-wake-queue:v1");
    const entry = stored.pending?.p1;
    return entry !== undefined && entry.events.length === 2 ? entry : null;
  }, "in-flight and newly enqueued events both persist");
  const mergedText = merged.events.map((event) => event.text).join(" ");
  assert.match(mergedText, /Split this card\?/);
  assert.match(mergedText, /Also this\?/);
  releaseSend();
  const wake = await waitFor(() => {
    const calls = sendCalls.slice(sendsBefore);
    return calls.find((call) => /Events since the last check-in/.test(call.input[0].text)) ?? null;
  }, "coordinator wake send");
  assert.equal(wake.threadId, coordinator.threadId);
  assert.match(wake.input[0].text, /## Events since the last check-in/);
  assert.match(wake.input[0].text, /\[scope-decision\].*"Card A": Split this card\?/);
  assert.match(wake.input[0].text, /stay with the human/);
  assert.equal(spawnCalls.length, spawnsBefore, "a wake must not spawn a new coordinator thread");
  await waitFor(async () => {
    const stored = await env.api.storage.kv.get("coordinator-wake-queue:v1");
    return stored.pending.p1 === undefined ? true : null;
  }, "persisted wake queue drained");
  await harness.lifecycle.dispose();
});

test("two projects sharing one checkout run one worker at a time and re-kick the waiter", async () => {
  const env = await setup();
  const { harness, spawnCalls, settle } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const first = await openGoalWithPacket(env, {
    objective: "First goal",
    cards: [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/shared.ts"] }],
  });
  await approveGoalRpc(harness, "p1");
  await waitForWorker(harness, first.goalId, "th_2");

  // Same /repo checkout under another project: one worker per workspaceKey.
  const createdSecond = await rpc("goal_create", { projectId: "p2", objective: "Second goal" });
  const second = createdSecond.goal;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(second.id, [
      { key: "b", title: "Card B", desc: "Do B", deps: [], doneWhen: "check-b", files: ["./src/shared.ts"] },
    ]),
    { threadId: second.plannerThreadId, projectId: "p2", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p2");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(spawnCalls.length, 3, "planner p1, worker p1, planner p2; no second worker yet");
  await waitFor(async () => {
    const stats = JSON.parse(
      (await harness.behavior.runCli(["coordination-stats", "--project", "p2", "--json"], { projectId: "p2" })).stdout,
    );
    return stats.counters.overlapBlocked >= 1 && stats.counters.goalCollision >= 1 ? stats : null;
  }, "serialized workspace wait counted in coordination stats");
  await waitFor(async () => {
    const stored = await env.api.storage.kv.get("coordination-metrics:v1");
    return stored?.p2?.overlapBlocked >= 1 && stored?.p2?.goalCollision >= 1 ? stored : null;
  }, "coordination metrics persisted after the write-behind debounce");

  await settle("th_2", "completed", { lastAssistantText: "p1 done" });
  await waitFor(() => spawnCalls.length === 4, "p2 worker spawn once p1 releases the checkout");
  await settle("th_4", "completed", { lastAssistantText: "p2 done" });
  await waitFor(async () => {
    const res = await rpc("goal_get", { projectId: "p2" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "second goal completes after first releases checkout");
  await harness.lifecycle.dispose();
});

test("kanvas_overview exposes the worker thread of a running Goal card", async () => {
  const env = await setup();
  const { harness } = env;
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Track worker",
  });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  const running = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const card = res.goal.cards.find((item) => item.key === "a");
    return res.goal.status === "running" &&
      card?.status === "running" &&
      typeof card.workerThreadId === "string"
      ? res.goal
      : null;
  }, "goal worker bound");
  const card = running.cards.find((item) => item.key === "a");
  const boardTask = env.boardTasks().find((item) => item.id === card.id);
  assert.equal(boardTask.state, "doing");
  const overview = await harness.behavior.callRpc("kanvas_overview", { projectId: "p1" });
  const task = overview.projects[0].tasks.find((item) => item.id === card.id);
  assert.equal(task.threadId, card.workerThreadId);
  await harness.lifecycle.dispose();
});

test("goal_clear with runId removes a queued Goal while another Goal is active", async () => {
  const { harness } = await setup();
  const first = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Active goal" });
  const second = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Queued duplicate" });
  assert.equal(second.goal.status, "queued");
  await assert.rejects(
    harness.behavior.callRpc("goal_clear", { projectId: "p1" }),
    /stop it before clearing/,
  );
  assert.deepEqual(
    await harness.behavior.callRpc("goal_clear", { projectId: "p1", runId: second.goal.id }),
    { cleared: true },
  );
  const current = await harness.behavior.callRpc("run_get", { projectId: "p1" });
  assert.equal(current.run.id, first.goal.id);
  assert.equal(current.queued.length, 0);
  await harness.lifecycle.dispose();
});

test("failed card attempts keep failureClass and failureNote after plugin reload", async () => {
  const env = await setup();
  const { harness, spawnCalls, queueCommand, settle } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Attempt telemetry" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "t", title: "Card T", desc: "Do T", deps: [], doneWhen: "check-t" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker T spawn");
  queueCommand("check-t", { exitCode: 1, output: "assertion failed: T" });
  await settle("th_2", "completed", { lastAssistantText: "T done" });
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return (res.goal.cards[0].attemptsLog ?? []).some((attempt) => attempt.outcome === "failed");
  }, "first failed attempt recorded");
  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  const afterReload = await reloaded.behavior.callRpc("goal_get", { projectId: "p1" });
  const attempts = afterReload.goal.cards[0].attemptsLog ?? [];
  assert.ok(attempts.length >= 1);
  assert.equal(attempts[0].outcome, "failed");
  assert.equal(typeof attempts[0].failureClass, "string");
  assert.match(attempts[0].failureNote ?? "", /assertion failed|check-t/);
  await reloaded.lifecycle.dispose();
});

test("Goal workers share one isolated workspace per Goal and clean it up on completion", async () => {
  const env = await setup({
    workspacePath: "/worktree",
    files: { "/worktree/src/a.ts": "a\n", "/worktree/src/b.ts": "b\n" },
  });
  const { harness, spawnCalls, commands, environmentCalls, environmentDeletes, settle, queueCommand, boardTasks, files, hooks, threadArchives } = env;
  hooks.workspaceThreads = [
    { id: "th_hidden_idle", visibility: "hidden", archivedAt: null },
    { id: "th_hidden_done", visibility: "hidden", archivedAt: 123 },
    { id: "th_visible", visibility: "visible", archivedAt: null },
  ];
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  queueCommand("check-b", { exitCode: 0, output: "ok" });
  await patchConfig(harness, { goalWorktreeEnabled: true });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Isolated Goal" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b", files: ["src/b.ts"] },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "first worker spawn");
  assert.equal(environmentCalls.length, 1);
  assert.equal(environmentCalls[0].provider.id, "git-worktree");
  const linkCommand = commands.find((entry) => entry.command === worktreeNodeModulesLinkCommand("/repo"));
  assert.equal(linkCommand?.cwd, "/worktree");
  assert.match(spawnCalls[1].prompt, /Do not rewrite git history/);
  assert.equal(environmentCalls[0].hold, "user");
  assert.equal(environmentCalls[0].wait, true);
  assert.deepEqual(spawnCalls[1].environment, { type: "reuse", environmentId: "env_1" });
  assert.match(spawnCalls[1].prompt, /Goal workspace root: \/worktree/);
  assert.match(spawnCalls[1].prompt, /never edit the canonical checkout/);
  const running = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.workspaceState === "ready" && res.goal.workspace ? res.goal : null;
  }, "workspace ready in Goal view");
  assert.equal(running.workspace.rootPath, "/worktree");
  assert.equal(running.workspace.branch, "bb/test-1");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  await waitFor(() => commands.some((entry) => entry.command === "check-a"), "check-a command");
  assert.equal(commands.find((entry) => entry.command === "check-a").cwd, "/worktree");
  await waitFor(() => spawnCalls.length === 3, "second worker spawn");
  assert.deepEqual(spawnCalls[2].environment, { type: "reuse", environmentId: "env_1" });
  assert.equal(environmentCalls.length, 1, "second card reuses the Goal environment");
  await settle("th_3", "completed", { lastAssistantText: "B done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "Goal completes");
  assert.equal(done.workspaceState, "none");
  assert.equal(done.workspace, undefined);
  assert.deepEqual(threadArchives, [{ threadId: "th_hidden_idle" }]);
  assert.deepEqual(environmentDeletes, [{ environmentId: "env_1" }]);
  assert.equal(boardTasks().find((task) => task.id === done.cards[0].id).state, "done");
  assert.ok(files.get("/repo/kanvas.json").includes('"state": "done"'));
  await harness.lifecycle.dispose();
});

test("Goal completion preserves a dirty isolated worktree and keeps its environment", async () => {
  const env = await setup({
    workspacePath: "/worktree",
    files: { "/worktree/src/a.ts": "a\n" },
  });
  const { harness, spawnCalls, environmentDeletes, settle, queueCommand } = env;
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  queueCommand(
    GIT_STATUS_COMMAND,
    ...Array.from({ length: 6 }, () => ({ exitCode: 0, output: "?? src/a.ts\n" })),
  );
  await patchConfig(harness, { goalWorktreeEnabled: true });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Dirty Goal" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "Goal completes with dirty workspace");
  assert.equal(done.workspaceState, "ready");
  assert.equal(done.workspace.rootPath, "/worktree");
  assert.match(done.worktreeNote ?? "", /Worktree preserved/);
  assert.deepEqual(environmentDeletes, []);
  await harness.lifecycle.dispose();
});

test("Goal workspace setup failure blocks the card with the provisioning error", async () => {
  const env = await setup({ workspacePath: "/worktree", workspaceCreateError: "git worktree setup failed" });
  const { harness, spawnCalls } = env;
  await patchConfig(harness, { goalWorktreeEnabled: true });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Broken workspace" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    const card = res.goal.cards.find((item) => item.key === "a");
    return card?.status === "blocked" ? res.goal : null;
  }, "card blocked before spawn");
  assert.equal(spawnCalls.length, 1, "no worker spawned without a workspace");
  assert.match(blocked.cards[0].lastError ?? "", /Goal workspace unavailable: git worktree setup failed/);
  assert.equal(blocked.workspaceState, "failed");
  assert.match(blocked.workspaceError ?? "", /git worktree setup failed/);
  await harness.lifecycle.dispose();
});

test("protected guard runs against the isolated workspace snapshot, not the canonical board checkout", async () => {
  const env = await setup({
    workspacePath: "/worktree",
    files: {
      "/repo/tests/keep.py": "board baseline\n",
      "/worktree/tests/keep.py": "worktree baseline\n",
      "/worktree/src/a.ts": "a\n",
    },
  });
  const { harness, spawnCalls, sendCalls, commands, settle, files, queueCommand } = env;
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  await patchConfig(harness, { goalWorktreeEnabled: true });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Protected workspace" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(
      created.goal.id,
      [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] }],
      { protectedPaths: ["tests/keep.py"] },
    ),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  files.set("/worktree/tests/keep.py", "hacked in workspace\n");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  await waitFor(() => sendCalls.some((call) => call.input[0].text.includes("Verification failed")), "retry send");
  assert.match(
    sendCalls.find((call) => call.input[0].text.includes("Verification failed")).input[0].text,
    /protected/i,
  );
  assert.equal(files.get("/worktree/tests/keep.py"), "worktree baseline\n");
  assert.equal(files.get("/repo/tests/keep.py"), "board baseline\n");
  assert.equal(commands.filter((entry) => entry.command === "check-a").length, 0);
  await harness.lifecycle.dispose();
});

test("Goal worktrees are opt-in: off keeps workers and delivery in the canonical checkout", async () => {
  assert.equal(configWithDefaults({}).goalWorktreeEnabled, false);
  const env = await setup({ files: { "/repo/src/a.ts": "a\n" } });
  const { harness, spawnCalls, environmentCalls, environmentDeletes, settle, queueCommand, commands } = env;
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Legacy Goal" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  assert.equal(environmentCalls.length, 0);
  assert.equal(spawnCalls[1].environment.type, "host");
  assert.equal(spawnCalls[1].environment.workspace.path, "/repo");
  assert.match(spawnCalls[1].prompt, /Goal workspace root: \/repo/);
  const running = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.equal(running.goal.workspaceState, "none");
  assert.equal(running.goal.workspace, undefined);
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  await waitFor(() => commands.some((entry) => entry.command === "check-a"), "check-a command");
  assert.equal(commands.find((entry) => entry.command === "check-a").cwd, "/repo");
  await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "Goal completes");
  assert.deepEqual(environmentDeletes, []);
  await harness.lifecycle.dispose();
});

test("workspace git delivery commits from the worktree and omits kanvas.json", async () => {
  const env = await setup({
    workspacePath: "/worktree",
    files: { "/worktree/src/a.ts": "a\n" },
  });
  const { harness, spawnCalls, commands, queueCommand, settle } = env;
  await patchConfig(harness, { goalWorktreeEnabled: true });
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  queueCommand(GIT_BASELINE_COMMAND, { exitCode: 0, output: `def5678\n${GIT_STATUS_MARKER}\n` });
  queueCommand(GIT_STATUS_COMMAND, { exitCode: 0, output: " M src/a.ts\n M kanvas.json\n" });
  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Workspace commit",
    gitCommit: "per-card",
  });
  const commitCommand = gitCommitCommand(
    ["src/a.ts"],
    gitCommitMessage({ goalId: created.goal.id, cardKey: "a", title: "Card A" }),
  );
  queueCommand(commitCommand, { exitCode: 0, output: "abc123\n" });
  queueCommand("git rev-parse HEAD", { exitCode: 0, output: "def5678\n" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(created.goal.id, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/a.ts"] },
    ]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  await approveGoalRpc(harness, "p1");
  await waitFor(() => spawnCalls.length === 2, "worker spawn");
  await settle("th_2", "completed", { lastAssistantText: "A done" });
  const done = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "Goal completes");
  assert.equal(commands.find((entry) => entry.command === GIT_BASELINE_COMMAND).cwd, "/worktree");
  assert.equal(commands.find((entry) => entry.command === GIT_STATUS_COMMAND).cwd, "/worktree");
  const commit = commands.find((entry) => entry.command.includes("git commit"));
  assert.equal(commit.cwd, "/worktree");
  assert.equal(commit.command, commitCommand);
  assert.doesNotMatch(commit.command, /kanvas\.json/);
  assert.ok(done.git.notes.includes("git: branch policy off — worktree stays on bb/test-1"));
  await harness.lifecycle.dispose();
});

test("parallel Goals in distinct worktrees run workers concurrently and can share declared files", async () => {
  const env = await setup({
    workspacePaths: ["/worktree-1", "/worktree-2"],
    files: { "/worktree-1/src/shared.ts": "a\n", "/worktree-2/src/shared.ts": "b\n" },
  });
  const { harness, spawnCalls, environmentCalls, settle, queueCommand, commands } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  await patchConfig(harness, { goalWorktreeEnabled: true });
  queueCommand("check-a", { exitCode: 0, output: "ok" });
  queueCommand("check-b", { exitCode: 0, output: "ok" });
  const first = await rpc("goal_create", { projectId: "p1", objective: "Parallel worktree one", startMode: "parallel" });
  const second = await rpc("goal_create", { projectId: "p1", objective: "Parallel worktree two", startMode: "parallel" });
  await Promise.all([
    submitPacket(env, first.goal.plannerThreadId, first.goal.id, [
      { key: "a", title: "A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/shared.ts"] },
    ]),
    submitPacket(env, second.goal.plannerThreadId, second.goal.id, [
      { key: "b", title: "B", desc: "Do B", deps: [], doneWhen: "check-b", files: ["src/shared.ts"] },
    ]),
  ]);
  await approveRun(harness, first.goal.id);
  await waitFor(() => spawnCalls.length === 3, "first worker spawn");
  await approveRun(harness, second.goal.id);
  await waitFor(() => spawnCalls.length === 4, "second worker spawn");
  assert.equal(environmentCalls.length, 2);
  const bothRunning = await waitFor(async () => {
    const res = await rpc("run_get", { projectId: "p1" });
    const runs = [first.goal.id, second.goal.id].map((id) => res.runs.find((item) => item.id === id));
    return runs.every((run) => run && run.status === "running" && run.currentWorkerThreadId !== null)
      ? runs
      : null;
  }, "two concurrent workers");
  assert.deepEqual(
    new Set(bothRunning.map((run) => run.workspace.rootPath)),
    new Set(["/worktree-1", "/worktree-2"]),
  );
  await Promise.all([
    settle("th_3", "completed", { lastAssistantText: "A done" }),
    settle("th_4", "completed", { lastAssistantText: "B done" }),
  ]);
  await waitFor(async () => {
    const runs = await Promise.all(
      [first.goal.id, second.goal.id].map(async (id) => (await rpc("run_get", { runId: id })).run),
    );
    return runs.every((run) => run?.status === "complete") ? runs : null;
  }, "both Goals complete");
  assert.equal(commands.find((entry) => entry.command === "check-a").cwd, "/worktree-1");
  assert.equal(commands.find((entry) => entry.command === "check-b").cwd, "/worktree-2");
  assert.equal(env.boardTasks().filter((task) => task.state === "done").length, 2);
  await harness.lifecycle.dispose();
});

test("two projects sharing one canonical checkout stay serialized and both are re-kicked", async () => {
  const env = await setup({ files: { "/repo/src/shared.ts": "x\n" } });
  const { harness, spawnCalls, settle, queueCommand } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  queueCommand("check-p1", { exitCode: 0, output: "ok" });
  queueCommand("check-p2", { exitCode: 0, output: "ok" });
  const first = await rpc("goal_create", { projectId: "p1", objective: "Shared root p1", startMode: "parallel" });
  await submitPacket(env, first.goal.plannerThreadId, first.goal.id, [
    { key: "a", title: "A", desc: "Do A", deps: [], doneWhen: "check-p1", files: ["src/shared.ts"] },
  ]);
  await approveRun(harness, first.goal.id);
  await waitFor(() => spawnCalls.length === 2, "p1 worker spawn");
  const second = await rpc("goal_create", { projectId: "p2", objective: "Shared root p2", startMode: "parallel" });
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(second.goal.id, [
      { key: "b", title: "B", desc: "Do B", deps: [], doneWhen: "check-p2", files: ["src/shared.ts"] },
    ]),
    { threadId: second.goal.plannerThreadId, projectId: "p2", signal: new AbortController().signal },
  );
  await approveRun(harness, second.goal.id);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(spawnCalls.length, 3, "p2 worker waits for the shared checkout");
  await settle("th_2", "completed", { lastAssistantText: "p1 done" });
  await waitFor(() => spawnCalls.length === 4, "p2 worker spawn after p1 releases");
  await settle("th_4", "completed", { lastAssistantText: "p2 done" });
  await waitFor(async () => {
    const res = await rpc("run_get", { runId: second.goal.id });
    return res.run.status === "complete" ? res.run : null;
  }, "p2 Goal completes");
  await harness.lifecycle.dispose();
});

test("grill on a board Goal waits for its question host and injects the answers into planning", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const created = await rpc("goal_create", {
    projectId: "p1",
    objective: "Ship grilled feature",
    planningMode: "one-shot",
    grill: true,
  });
  assert.equal(created.goal.status, "planning");
  assert.equal(created.goal.grill?.status, "waiting");
  const hostThread = created.goal.grill?.threadId;
  assert.ok(hostThread);
  assert.equal(spawnCalls.length, 1, "only the question host starts before planner");
  assert.match(spawnCalls[0].prompt, /AskUserQuestion/);
  assert.match(spawnCalls[0].prompt, /Call AskUserQuestion with exactly \{ questions: \[\{ header, question, options: \[\{ label, description\? \}\], multiSelect\? \}\] \}/);
  assert.match(spawnCalls[0].prompt, /dismissed, timed out or got no response is a failure, not an answer/);
  assert.match(spawnCalls[0].prompt, /orchestrate_goal_grill_record/);
  const rounds = [
    {
      index: 1,
      answers: [{ id: "q1", question: "Where should the button live?", answer: "Toolbar" }],
    },
  ];
  await assert.rejects(
    () =>
      harness.behavior.callAgentTool(
        "orchestrate_goal_grill_record",
        { goalId: created.goal.id, status: "answered", rounds },
        { threadId: "th_intruder", projectId: "p1" },
      ),
    /question host/i,
  );
  const recorded = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_goal_grill_record",
      { goalId: created.goal.id, status: "answered", rounds },
      { threadId: hostThread, projectId: "p1" },
    ),
  );
  assert.equal(recorded.goal.grill.status, "answered");
  assert.deepEqual(recorded.goal.grill.rounds, rounds);
  await waitFor(() => spawnCalls.length === 2, "planner spawn after grill answers");
  assert.match(spawnCalls[1].prompt, /Settled human decisions \(grill\)/);
  assert.match(spawnCalls[1].prompt, /Where should the button live\?/);
  assert.match(spawnCalls[1].prompt, /Toolbar/);
  assert.equal(sendCalls.length, 0);
  await harness.lifecycle.dispose();
});

test("grill host failure blocks the Goal and retry re-prompts the host", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const created = await rpc("goal_create", {
    projectId: "p1",
    objective: "Ship grilled feature",
    planningMode: "one-shot",
    grill: true,
  });
  const goalId = created.goal.id;
  const hostThread = created.goal.grill?.threadId;
  assert.ok(hostThread);
  await assert.rejects(
    () =>
      harness.behavior.callAgentTool(
        "orchestrate_goal_grill_record",
        { goalId: created.goal.id, status: "failed" },
        { threadId: hostThread, projectId: "p1" },
      ),
    /error reason/i,
  );
  const failed = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_goal_grill_record",
      { goalId, status: "failed", error: "AskUserQuestion timed out" },
      { threadId: hostThread, projectId: "p1" },
    ),
  );
  assert.equal(failed.goal.status, "blocked");
  assert.equal(failed.goal.blockedKind, "unreachable");
  assert.match(failed.goal.error, /grill_failed: AskUserQuestion timed out/);
  assert.equal(failed.goal.grill.status, "failed");
  const retried = await rpc("goal_retry_blocked", { projectId: "p1" });
  assert.equal(retried.goal.status, "planning");
  assert.equal(retried.goal.grill.status, "waiting");
  assert.ok(retried.goal.grill.threadId);
  assert.ok(sendCalls.some((call) => /orchestrate_goal_grill_record/.test(call.input?.[0]?.text ?? "")));
  assert.equal(spawnCalls.length, 1, "retry reuses the coordinator host instead of spawning a planner");
  await harness.lifecycle.dispose();
});

test("structured Goal asks questions through the coordinator host, rejects other threads, blocks on host failure and rearms on retry", async (t) => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls } = env;
  const runs = new Map();
  let sequence = 0;
  setPlanningPollIntervalForTests(10);
  setBbCliRunnerForTests(async (args) => {
    if (args[0] === "workflows" && args[1] === "run") {
      const runId = `wfr_goal_${++sequence}`;
      runs.set(runId, { status: "running", result: null, error: null });
      return { stdout: JSON.stringify({ runId, name: "test", status: "queued" }), stderr: "" };
    }
    if (args[0] === "workflows" && args[1] === "status") {
      const run = runs.get(args[2]);
      if (run === undefined) throw new Error(`unknown workflow run ${args[2]}`);
      return { stdout: JSON.stringify({ runId: args[2], ...run }), stderr: "" };
    }
    if (args[0] === "workflows" && args[1] === "stop") {
      const run = runs.get(args[2]);
      if (run !== undefined) run.status = "cancelled";
      return { stdout: "{}", stderr: "" };
    }
    throw new Error(`unexpected bb CLI call: ${args.slice(0, 2).join(" ")}`);
  });
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await harness.lifecycle.dispose();
  });
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const accept = (runId) => {
    const run = runs.get(runId);
    run.status = "succeeded";
  };
  const noInterface = {
    required: false,
    reason: "",
    surfaces: [],
    workPattern: "",
    decisionQuestion: "",
    comparisonRequired: false,
    existingPattern: "",
    constraints: [],
    missingEvidence: [],
    reactionPrompt: "",
  };
  const criteria = [{ id: "c-1", criterion: "It works", verify: "npm test", command: "npm test" }];
  const created = await rpc("goal_create", {
    projectId: "p1",
    objective: "Structured goal with host questions",
    planningMode: "structured",
  });
  assert.equal(created.goal.status, "planning");
  const goalId = created.goal.id;
  const session = await waitFor(
    async () => (await rpc("planning_list", { projectId: "p1" })).sessions.find((item) => item.targetId === goalId),
    "Goal planning session starts",
  );
  const sessionId = session.id;
  await waitFor(
    async () => {
      const current = (await rpc("planning_get", { sessionId })).session;
      return current.inFlight?.workflowRunId ? current : null;
    },
    "shape workflow starts",
  );
  const shapeSession = (await rpc("planning_get", { sessionId })).session;
  runs.get(shapeSession.inFlight.workflowRunId).result = {
    scope: "Do it",
    questions: [],
    assumptions: [],
    criteria,
    interface: noInterface,
    risks: [],
    scopeChallenge: "",
  };
  accept(shapeSession.inFlight.workflowRunId);
  const planSession = await waitFor(async () => {
    const current = (await rpc("planning_get", { sessionId })).session;
    return current.stage === "plan" && current.inFlight?.workflowRunId ? current : null;
  }, "plan workflow starts");
  runs.get(planSession.inFlight.workflowRunId).result = {
    issues: [],
    scope: "Do it",
    questions: [
      {
        id: "q1",
        question: "Where should it live?",
        options: [{ label: "Toolbar" }, { label: "Menu" }],
        recommended: "Toolbar",
      },
    ],
    assumptions: [],
    criteria,
    interface: noInterface,
    risks: [],
    tasks: [{ id: "T-1", title: "Do it", description: "Do it", files: [], deps: [], criteriaIds: ["c-1"] }],
    scopeChallenge: "",
    notes: "",
  };
  accept(planSession.inFlight.workflowRunId);
  const waiting = await waitFor(async () => {
    const current = (await rpc("planning_get", { sessionId })).session;
    return current.status === "waiting" && current.waitingFor === "questions" && current.questionHostThreadId
      ? current
      : null;
  }, "questions gate waits with a host thread");
  assert.ok(waiting.questionHostThreadId);
  assert.ok(spawnCalls.some((call) => /Questions JSON/.test(call.prompt ?? "")));
  assert.ok(spawnCalls.some((call) => /Call AskUserQuestion with exactly \{ questions: \[\{ header, question, options: \[\{ label, description\? \}\], multiSelect\? \}\] \}/.test(call.prompt ?? "")));
  assert.ok(spawnCalls.some((call) => /Never send stored id\/recommended fields/.test(call.prompt ?? "")));
  assert.ok(spawnCalls.some((call) => /dismissed, timed out or got no response/.test(call.prompt ?? "")));
  const answer = [{ id: "q1", question: "Where should it live?", answer: "Toolbar" }];
  await assert.rejects(
    () =>
      harness.behavior.callAgentTool(
        "orchestrate_planning_answer_questions",
        { sessionId, generation: waiting.generation, version: waiting.version, answers: answer },
        { threadId: "th_intruder", projectId: "p1" },
      ),
    /question.host/i,
  );
  const beforeRetrySend = sendCalls.length;
  const failed = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_planning_questions_fail",
      { sessionId, generation: waiting.generation, version: waiting.version, reason: "AskUserQuestion failed" },
      { threadId: waiting.questionHostThreadId, projectId: "p1" },
    ),
  );
  assert.equal(failed.session.status, "failed");
  const blocked = (await rpc("goal_get", { projectId: "p1" })).goal;
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.error, /questions_host_failed: AskUserQuestion failed/);
  const retried = await rpc("goal_retry_blocked", { projectId: "p1" });
  assert.equal(retried.goal.status, "planning");
  const rearmed = await waitFor(async () => {
    const current = (await rpc("planning_get", { sessionId })).session;
    return current.status === "waiting" && current.waitingFor === "questions" && current.questionHostThreadId
      ? current
      : null;
  }, "questions gate rearms after retry");
  assert.ok(rearmed.version > waiting.version);
  assert.ok(sendCalls.length > beforeRetrySend, "retry re-sends the question prompt to the host");
  assert.equal(failed.session.receipts.length, 0);
  const answered = JSON.parse(
    await harness.behavior.callAgentTool(
      "orchestrate_planning_answer_questions",
      {
        sessionId,
        generation: rearmed.generation,
        version: rearmed.version,
        answers: [{ id: "q1", question: "Where should it live?", answer: "Toolbar" }],
      },
      { threadId: rearmed.questionHostThreadId, projectId: "p1" },
    ),
  );
  assert.equal(answered.session.answers[0].answer, "Toolbar");
  const ready = await waitFor(async () => {
    const goal = (await rpc("goal_get", { projectId: "p1" })).goal;
    return goal.status === "awaiting_approval" && goal.planMarkdown ? goal : null;
  }, "Goal stores the plan draft after the host answers");
  assert.equal(ready.grill ?? null, null);
});

test("board Goal creation accepts already-settled grillRounds and starts planning with them", async () => {
  const env = await setup();
  const { harness, spawnCalls, sendCalls } = env;
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const rounds = [
    {
      index: 1,
      answers: [{ id: "q1", question: "Where should it live?", answer: "Toolbar" }],
    },
  ];
  try {
    const created = await rpc("goal_create", {
      projectId: "p1",
      objective: "Pre-grilled board Goal",
      planningMode: "one-shot",
      grill: true,
      grillRounds: rounds,
    });
    assert.equal(created.goal.status, "planning");
    assert.equal(created.goal.grill?.status, "answered");
    assert.equal(created.goal.grill?.rounds[0]?.answers[0]?.answer, "Toolbar");
    const planner = await waitFor(
      () => spawnCalls.find((call) => /Settled human decisions \(grill\)/.test(call.prompt ?? "")) ?? null,
      "planner prompt carries settled grill decisions",
    );
    assert.match(planner.prompt, /Where should it live\?/);
    assert.equal(sendCalls.length, 0);
    assert.equal(spawnCalls.length, 1);
    await assert.rejects(
      () =>
        rpc("goal_create", {
          projectId: "p1",
          objective: "Duplicate grill round indexes",
          planningMode: "one-shot",
          grill: true,
          grillRounds: [rounds[0], rounds[0]],
        }),
      /rpc input validation failed/,
    );
    await assert.rejects(
      () =>
        rpc("goal_create", {
          projectId: "p1",
          objective: "Missing grill flag",
          planningMode: "one-shot",
          grillRounds: rounds,
        }),
      /grillRounds requires grill: true/,
    );
  } finally {
    await env.harness.lifecycle.dispose();
  }
});
