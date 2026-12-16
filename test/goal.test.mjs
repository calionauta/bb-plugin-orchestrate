import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import {
  buildPlanMarkdown,
  goalCardIsLeaf,
  goalReadyCard,
  goalView,
  materializeGoalCards,
  normalizeGoalPacket,
  normalizeProtectedPath,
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

test("goal helpers validate packets, derive plans and materialize Kanvas cards", () => {
  assert.throws(() => normalizeProtectedPath("/etc/passwd"), /relative to the project root/);
  assert.throws(() => normalizeProtectedPath("../secret"), /must not leave the project root/);
  assert.throws(() => normalizeProtectedPath("tests/*.py"), /explicit file/);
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

async function setup({ board = { kanvas: 1, title: "Repo", groups: [], tasks: [] }, files: initialFiles = {} } = {}) {
  const spawnCalls = [];
  const sendCalls = [];
  const stopCalls = [];
  const commands = [];
  const commandQueues = new Map();
  const files = new Map(Object.entries(initialFiles));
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
    settings: { watchdogEnabled: true, maxResumeAttempts: 2, resumePrompt: "Continue." },
    sdk: {
      projects: {
        list: async () => [{ id: "p1", name: "Repo" }],
        get: async () => ({
          id: "p1",
          name: "Repo",
          sources: [{ hostId: "h1", path: "/repo", isDefault: true }],
        }),
      },
      files: {
        read: async ({ path }) => {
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
          const current = files.get(path);
          if (expectedSha256 !== undefined && (current === undefined || sha(current) !== expectedSha256)) {
            return { outcome: "conflict" };
          }
          files.set(path, text);
          return { outcome: "written", sha256: sha(text), sizeBytes: text.length };
        },
      },
      threads: {
        spawn: async (args) => {
          spawnCalls.push(args);
          const id = `th_${++nextThread}`;
          return makeThreadResponse({ id, providerId: "pi" });
        },
        send: async (args) => {
          sendCalls.push(args);
          return {};
        },
        stop: async (args) => {
          stopCalls.push(args);
          return makeThreadResponse({ id: args.threadId, providerId: "pi" });
        },
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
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
  return { harness, files, spawnCalls, sendCalls, stopCalls, commands, queueCommand, settle, boardTasks, boardGroups };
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
  assert.equal(boardA.state, "todo");
  assert.equal(boardA.yolo, undefined);
  assert.equal(boardB.yolo, true);
  assert.deepEqual(boardB.deps, [cardA.id]);
  assert.equal(boardB.group, "SFX");

  await waitFor(() => spawnCalls.length === 2, "worker A spawn");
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
