import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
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
import {
  buildPlanMarkdown,
  goalCardIsLeaf,
  goalReadyCard,
  goalView,
  materializeGoalCards,
  normalizeGoalPacket,
  normalizeProtectedPath,
  serializeBoard,
} from "../lib/goal.ts";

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
  return { goalId, cards, ...extra };
}

async function patchConfig(harness, patch) {
  const resets = Object.entries(patch).filter(([, value]) => value === null).map(([key]) => key);
  const values = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null));
  if (resets.length > 0) await harness.behavior.callRpc("config_reset", { keys: resets });
  if (Object.keys(values).length === 0) return;
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  return harness.behavior.callRpc("config_save", { values: { ...current, ...values } });
}

test("goal helpers validate packets, derive plans and materialize Kanvas cards", () => {
  assert.throws(() => normalizeProtectedPath("/etc/passwd"), /relative to the project root/);
  assert.throws(() => normalizeProtectedPath("../secret"), /must not leave the project root/);
  assert.throws(() => normalizeProtectedPath("tests/*.py"), /explicit file/);
  assert.throws(() => normalizeProtectedPath("tests/"), /normalized file path/);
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
  assert.throws(
    () => normalizeGoalPacket({ notes: "", cards: [minimal, { ...minimal, deps: ["a"] }], protectedPaths: [], verifyDone: [] }),
    /duplicate card key/,
  );
  assert.throws(
    () =>
      normalizeGoalPacket({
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
      normalizeGoalPacket({
        notes: "",
        cards: [{ ...minimal, deps: ["ghost"] }],
        protectedPaths: [],
        verifyDone: [],
      }),
    /unknown card/,
  );

  const normalized = normalizeGoalPacket({
    notes: " be careful ",
    cards: [
      minimal,
      { ...minimal, key: "b", title: "B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ],
    protectedPaths: ["./tests/test_a.py", "tests/test_a.py"],
    verifyDone: ["check-final"],
  });
  assert.deepEqual(normalized.protectedPaths, ["tests/test_a.py"]);
  const markdown = buildPlanMarkdown({
    objective: "Ship it",
    doneWhen: "",
    limits: "No new deps",
    packet: normalized,
  });
  assert.match(markdown, /# Goal: Ship it/);
  assert.match(markdown, /```mermaid[\s\S]*flowchart/);
  assert.match(markdown, /check-b/);
  assert.match(markdown, /No new deps/);

  const board = { kanvas: 1, title: "Board", groups: [], tasks: [{ id: "X-1", title: "Old", state: "todo" }] };
  const cards = materializeGoalCards(board, { objective: "Ship it", packet: normalized, now: "2026-01-01T00:00:00Z" });
  assert.equal(cards.length, 2);
  assert.equal(cards[0].status, "pending");
  assert.deepEqual(board.tasks.map((task) => task.id), ["X-1", cards[0].id, cards[1].id]);
  assert.equal(cards[0].id, "SI-01");
  assert.equal(board.tasks[1].yolo, undefined);
  assert.equal(board.tasks[2].yolo, true);
  assert.deepEqual(board.tasks[2].deps, [cards[0].id]);
  assert.equal(board.groups[0].name, "Goal: Ship it");

  const goal = {
    id: "goal-1",
    projectId: "p1",
    location: { hostId: "h1", rootPath: "/repo", path: "/repo/kanvas.json" },
    objective: "Ship it",
    doneWhen: "",
    limits: "",
    definitionOfDone: DEFAULT_DEFINITION_OF_DONE,
    status: "running",
    error: null,
    createdAt: 1,
    updatedAt: 1,
    originThreadId: null,
    plannerThreadId: null,
    plannerFeedback: null,
    packet: normalized,
    planMarkdown: markdown,
    cards,
    protectedFiles: [],
    finalChecks: ["check-final"],
    currentWorkerThreadId: null,
  };
  assert.equal(goalCardIsLeaf(goal, "a"), false);
  assert.equal(goalCardIsLeaf(goal, "b"), true);
  assert.equal(goalReadyCard(goal).key, "a");
  assert.deepEqual(goalView(goal).progress, { total: 2, pending: 2, running: 0, green: 0, blocked: 0 });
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
} = {}) {
  const spawnCalls = [];
  const sendCalls = [];
  const stopCalls = [];
  const commands = [];
  const commandQueues = new Map();
  const threadMetadata = new Map();
  const files = new Map(Object.entries(initialFiles));
  const hooks = {
    beforeSpawn: null,
    failSpawn: null,
    beforeSend: null,
    beforeTerminalCommand: null,
    threadStates: new Map(),
    readFailures: new Map(),
    boardWriteConflicts: 0,
    removeFailures: new Set(),
  };
  if (board !== null) files.set("/repo/kanvas.json", JSON.stringify(board, null, 2) + "\n");
  let nextThread = 0;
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
          sources: [{ hostId: "h1", path: "/repo", isDefault: true }],
        }),
      },
      files: {
        read: async ({ path }) => {
          if (hooks.readFailures.has(path)) throw new Error(hooks.readFailures.get(path));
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
      },
      threads: {
        spawn: async (args) => {
          spawnCalls.push(args);
          const id = `th_${++nextThread}`;
          if (hooks.beforeSpawn !== null) await hooks.beforeSpawn({ args, id });
          if (hooks.failSpawn !== null && hooks.failSpawn(args)) throw new Error("spawn refused by test hook");
          return makeThreadResponse({ id, providerId: "pi" });
        },
        send: async (args) => {
          if (hooks.beforeSend !== null) await hooks.beforeSend(args);
          sendCalls.push(args);
          return {};
        },
        stop: async (args) => {
          stopCalls.push(args);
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
  if (Object.keys(extraSettings).length > 0) {
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    const { decisionApiKey, ...values } = extraSettings;
    await harness.behavior.callRpc("config_save", {
      values: { ...current, ...values },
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
    ],
  });
  await harness.behavior.callRpc("stages_save", {
    bindings: [
      { stage: "plan", role: "plan" },
      { stage: "worker", role: "worker" },
    ],
  });
  const settle = (threadId, outcome = "completed", extra = {}) =>
    harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome,
      thread: makeThreadResponse({ id: threadId }),
      ...extra,
    });
  const boardTasks = () => JSON.parse(files.get("/repo/kanvas.json")).tasks;
  const boardGroups = () => JSON.parse(files.get("/repo/kanvas.json")).groups;
  return {
    harness,
    api: bb,
    files,
    hooks,
    spawnCalls,
    sendCalls,
    stopCalls,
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

test("goal happy path: plan, approve, sequential verified cards, regression check, final check", async () => {
  const env = await setup({ files: { "/repo/tests/test_a.py": "baseline a\n" } });
  const { harness, spawnCalls, commands, queueCommand, settle, boardTasks, boardGroups } = env;

  const created = await harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Ship feature X",
    doneWhen: "check-final",
  });
  const goalId = created.goal.id;
  assert.equal(created.goal.status, "planning");
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].pluginMetadata.orchestrateRole, "plan");
  assert.equal(spawnCalls[0].pluginMetadata.orchestrateGoalId, goalId);
  assert.match(spawnCalls[0].prompt, /orchestrate_goal_packet/);
  assert.match(spawnCalls[0].prompt, /Ship feature X/);
  const plannerId = created.goal.plannerThreadId;
  assert.equal(plannerId, "th_1");

  await assert.rejects(
    harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Another" }),
    /already planning/,
  );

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
  assert.match(awaiting.goal.planMarkdown, /# Goal: Ship feature X/);
  assert.match(awaiting.goal.planMarkdown, /```mermaid/);
  assert.equal(awaiting.goal.progress.total, 0);

  // The planner finishing its turn after submitting the packet must not fail the goal.
  await settle(plannerId, "completed", { lastAssistantText: "Plan submitted." });
  await sleep(30);
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_approval");

  const approved = await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
  assert.equal(approved.goal.status, "running");
  assert.equal(approved.goal.cards.length, 2);
  const [cardA, cardB] = approved.goal.cards;
  assert.equal(cardA.id, "SFX-01");
  assert.equal(cardB.id, "SFX-02");
  assert.equal(boardGroups()[0].name, "Goal: Ship feature X");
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
    commands.map((entry) => entry.command),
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
  assert.equal(finalB.state, "review");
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
  const approved = await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
  const [cardC, cardD] = approved.goal.cards;

  await waitFor(() => spawnCalls.length === 2, "worker C spawn");
  const workerC = "th_2";
  assert.equal(spawnCalls[1].pluginMetadata.orchestrateGoalCard, "c");

  // Worker edits a protected test file: guard fails the attempt and restores the baseline.
  files.set("/repo/tests/guard.txt", "tampered\n");
  await settle(workerC, "completed", { lastAssistantText: "C claims done" });
  await waitFor(() => sendCalls.some((call) => call.threadId === workerC), "worker C retry");
  assert.equal(files.get("/repo/tests/guard.txt"), "guard\n");
  assert.equal(commands.length, 0);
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
  const blockedBoardC = boardTasks().find((task) => task.id === cardC.id);
  assert.equal(blockedBoardC.state, "todo");
  assert.match(blockedBoardC.notes.at(-1).text, /Question:/);

  await settle(workerD, "completed", { lastAssistantText: "D done" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "blocked",
    "goal blocked after independent card",
  );
  assert.equal(boardTasks().find((task) => task.id === cardD.id).state, "review");
  const blockedGoal = (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  assert.match(blockedGoal.error, /Card .* is blocked/);

  // Retry blocked spawns a fresh worker for C; check passes and the goal completes.
  queueCommand("check-c", { exitCode: 0, output: "C green" });
  const retried = await harness.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  assert.equal(retried.goal.status, "running");
  assert.ok(["pending", "running"].includes(retried.goal.cards[0].status));
  assert.equal(retried.goal.cards[0].attempts, 0);
  await waitFor(() => spawnCalls.length === 4, "worker C retry spawn");
  assert.equal(spawnCalls[3].pluginMetadata.orchestrateGoalCard, "c");
  const workerCRetry = "th_4";
  await settle(workerCRetry, "completed", { lastAssistantText: "C fixed" });
  const complete = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "complete" ? res.goal : null;
  }, "goal complete after retry");
  assert.equal(complete.progress.green, 2);
  assert.equal(boardTasks().find((task) => task.id === cardC.id).state, "review");
  assert.ok(commands.some((entry) => entry.command === "check-d"));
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
  const approved = await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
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

test("goal reload recovery pauses a running worker and resume finishes the goal", async () => {
  const env = await setup();
  const { harness, spawnCalls, stopCalls, settle, boardTasks } = env;
  const created = await harness.behavior.callRpc("goal_create", { projectId: "p1", objective: "Survive reload" });
  const goalId = created.goal.id;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, [{ key: "r", title: "Card R", desc: "Do R", deps: [], doneWhen: "check-r" }]),
    { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
  );
  const approved = await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
  const cardId = approved.goal.cards[0].id;
  await waitFor(() => spawnCalls.length === 2, "worker spawn before reload");
  const staleWorker = "th_2";

  const { harness: reloaded } = await harness.lifecycle.reload(plugin);
  const recovered = await reloaded.behavior.callRpc("goal_get", { projectId: "p1" });
  assert.equal(recovered.goal.status, "paused");
  assert.match(recovered.goal.error, /plugin restart/);
  assert.equal(recovered.goal.cards[0].status, "pending");
  assert.ok(stopCalls.some((call) => call.threadId === staleWorker));
  assert.equal(boardTasks().find((task) => task.id === cardId).state, "todo");

  await reloaded.behavior.callRpc("goal_resume", { projectId: "p1" });
  await waitFor(() => spawnCalls.length === 3, "worker respawn after reload");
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
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
  await waitFor(() => spawnCalls.length === 2, "worker F spawn");
  queueCommand("check-final", { exitCode: 1, output: "final failed" });
  await settle("th_2", "completed", { lastAssistantText: "F done" });
  const blocked = await waitFor(async () => {
    const res = await harness.behavior.callRpc("goal_get", { projectId: "p1" });
    return res.goal.status === "blocked" ? res.goal : null;
  }, "goal blocked on final check");
  assert.match(blocked.error, /Final check failed:.*check-final.*exited 1/s);
  assert.equal(blocked.progress.green, 1);
  assert.equal(blocked.cards[0].status, "green");

  queueCommand("check-final", { exitCode: 0, output: "final ok" });
  await harness.behavior.callRpc("goal_retry_blocked", { projectId: "p1" });
  await waitFor(
    async () => (await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status === "complete",
    "goal complete after final retry",
  );
  assert.equal(spawnCalls.length, 2);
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
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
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
  const env = await setup({ files: { "/repo/tests/legit.txt": "ok\n", "/repo/big.txt": "x".repeat(200001) } });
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
    } else {
      await call;
      await assert.rejects(
        harness.behavior.callRpc("goal_approve", { projectId: "p1" }),
        approveError,
      );
    }
    assert.equal(env.boardTasks().length, 0, "no goal cards materialized on rejected approval");
    await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
    await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  };

  await tryGoal(["kanvas.json"], /Kanvas board itself/);
  await tryGoal(["tests/"], undefined, /normalized file path/);
  hooks.readFailures.set("/repo/tests/dir", "EISDIR: illegal operation on a directory");
  await tryGoal(["tests/dir"], /could not be read as a regular file/);
  hooks.readFailures.clear();
  await tryGoal(["big.txt"], /at most 200000 bytes/);

  // Five conflicts fail approval cleanly; a later approval retries and succeeds.
  const draft = await openGoalWithPacket(env, { objective: "Board conflicts", doneWhen: undefined });
  hooks.boardWriteConflicts = 5;
  await assert.rejects(
    harness.behavior.callRpc("goal_approve", { projectId: "p1" }),
    /concurrent writes kept conflicting/,
  );
  assert.equal((await harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal.status, "awaiting_approval");
  assert.equal(env.boardTasks().length, 0);
  hooks.boardWriteConflicts = 2;
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
  assert.equal(env.boardTasks().length, 1);
  await harness.behavior.callRpc("goal_stop", { projectId: "p1" });
  await harness.behavior.callRpc("goal_clear", { projectId: "p1" });
  await harness.lifecycle.dispose();
  assert.ok(draft.goalId);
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
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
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
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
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

test("goal pause while a retry message is being sent stops the reactivated worker", async () => {
  const env = await setup();
  const { harness, hooks, spawnCalls, stopCalls, sendCalls, queueCommand, settle } = env;
  await openGoalWithPacket(env, {
    objective: "Retry send race",
    cards: [{ key: "r", title: "Card R", desc: "Do R", deps: [], doneWhen: "check-r" }],
  });
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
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
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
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
  await h2.behavior.callRpc("goal_approve", { projectId: "p1" });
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
  assert.match(blankComment.stderr, /1\.\.2000/);
  const approved = await cli(["goal-approve", "--project", "p2"], { projectId: "p1" });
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
  await rpc("goal_approve", { projectId: "p3" });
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
  assert.match(planned.planMarkdown, /## Acceptance criteria & cards \(1\)/);
  assert.match(planned.planMarkdown, /Final verification command/);
  assert.doesNotMatch(planned.planMarkdown, /CHANGED LATER/);

  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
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
  const planner = created.goal.plannerThreadId;
  await harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(
      created.goal.id,
      [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
      { protectedPaths: ["tests/keep.py"] },
    ),
    { threadId: planner, projectId: "p1", signal: new AbortController().signal },
  );
  await harness.behavior.callRpc("goal_approve", { projectId: "p1" });
  await waitFor(() => spawnCalls.length === 2, "custom prompt worker spawn");
  assert.match(spawnCalls[1].prompt, /CUSTOM WORK \S+ :: Card A :: Do A :: check-a :: Custom prompt goal :: \/repo :: `tests\/keep\.py`/);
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

test("config RPC saves, exposes to workflow CLI, and resets individual keys or all", async () => {
  const env = await setup();
  const { harness } = env;
  const initial = await harness.behavior.callRpc("config_get", null);
  assert.equal(initial.values.shapePrompt, initial.defaults.shapePrompt);
  assert.equal(initial.values.reviewUiPrompt, initial.defaults.reviewUiPrompt);
  assert.equal(initial.apiKeySet, false);

  const saved = await harness.behavior.callRpc("config_save", {
    values: { ...initial.values, shapePrompt: "CUSTOM SHAPE PROMPT", maxResumeAttempts: 7 },
    apiKey: "test-secret-key",
  });
  assert.equal(saved.values.shapePrompt, "CUSTOM SHAPE PROMPT");
  assert.equal(saved.apiKeySet, true);

  const prompts = await harness.behavior.runCli(["prompts", "--json"], {});
  assert.equal(prompts.exitCode, 0, prompts.stderr);
  const parsed = JSON.parse(prompts.stdout);
  assert.equal(parsed.shape, "CUSTOM SHAPE PROMPT");
  assert.equal(parsed.reviewUi, initial.defaults.reviewUiPrompt);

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
