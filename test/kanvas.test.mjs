import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { buildKanvasHtml } from "../lib/kanvas-html.ts";
import { ALL_PROJECTS, headerProjectId, kanvasLanding } from "../lib/kanvas-landing.ts";
import { boardTasks, kanvasTaskOpenQuestion, kanvasTaskWaitingSince, kanvasTaskWorkerThread, parseBoard, planKanvasChain } from "../lib/kanvas.ts";

const upstream = readFileSync(fileURLToPath(new URL("../assets/kanvas.html", import.meta.url)), "utf8");

test("buildKanvasHtml injects the bb store and keeps the Kanvas boot", () => {
  const html = buildKanvasHtml(upstream);
  assert.match(html, /await open\(bbStore\(\)\)/);
  assert.match(html, /function bbStore\(\)/);
  assert.ok(!html.includes('await open(serverStore())'));
  assert.match(html, /projectId/);
  assert.match(html, /orchestrate:kanvas-changed/);
  // Only the store is swapped; the rest of upstream stays intact.
  assert.equal(html.length - upstream.length > 0, true);
});

test("buildKanvasHtml fails fast when an anchor is missing or repeated", () => {
  assert.throws(
    () => buildKanvasHtml('<html><script>async function boot() {}</script></html>'),
    /anchor not unique or missing/,
  );
  const bootAnchor = 'if (location.protocol.startsWith("http")) await open(serverStore());';
  assert.throws(
    () => buildKanvasHtml(`${upstream}\n${bootAnchor}`),
    /anchor not unique or missing/,
  );
});

test("parseBoard validates the board shape and boardTasks normalizes tasks", () => {
  assert.throws(() => parseBoard("{nope"), /not valid JSON/);
  assert.throws(() => parseBoard(JSON.stringify({ tasks: [] })), /does not look like a Kanvas board/);
  const board = parseBoard(
    JSON.stringify({
      tasks: [
        { id: "G-01", title: "Do work", state: "todo", group: "ship" },
        { id: "G-02", title: "Later", state: "doing" },
        { ignored: true },
      ],
      groups: [],
    }),
  );
  assert.deepEqual(boardTasks(board), [
    { id: "G-01", title: "Do work", state: "todo", group: "ship", deps: [] },
    { id: "G-02", title: "Later", state: "doing", deps: [] },
  ]);
});

test("kanvasTaskWorkerThread reads the worker recorded on a started card", () => {
  const board = {
    tasks: [
      {
        id: "A-01",
        title: "Working",
        state: "doing",
        started: { at: "2026-01-01T00:00:00.000Z", by: "orchestrate", threadId: " th_worker " },
      },
      { id: "A-02", title: "Manual", state: "doing", started: { at: "2026-01-01T00:00:00.000Z", by: "agent" } },
    ],
    groups: [],
  };
  assert.equal(kanvasTaskWorkerThread(board, "a-01"), "th_worker");
  assert.equal(kanvasTaskWorkerThread(board, "A-02"), null);
  assert.equal(kanvasTaskWorkerThread(board, "MISSING"), null);
  assert.equal(kanvasTaskOpenQuestion(board.tasks[1]), false);
  assert.equal(
    kanvasTaskOpenQuestion({
      state: "doing",
      notes: [{ by: "agent", text: "Question: Which option?" }],
    }),
    true,
  );
  assert.equal(
    kanvasTaskOpenQuestion({
      state: "doing",
      notes: [
        { by: "agent", text: "Question: Which option?" },
        { by: "human", text: "Option A" },
      ],
    }),
    false,
  );
});

async function setup(board, extraFiles = {}, projectDefs) {
  const spawnCalls = [];
  const stopCalls = [];
  const files = new Map(Object.entries(extraFiles));
  if (board !== null) files.set("/repo/kanvas.json", JSON.stringify(board));
  const defs = projectDefs ?? [{ id: "p1", name: "Repo", path: "/repo" }];
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    settings: { watchdogEnabled: true, maxResumeAttempts: 2, resumePrompt: "Continue." },
    sdk: {
      projects: {
        list: async () => defs.map(({ id, name }) => ({ id, name })),
        get: async ({ projectId }) => {
          const def = defs.find((item) => item.id === projectId);
          if (def === undefined) throw new Error(`Unknown project ${projectId}`);
          return {
            id: def.id,
            name: def.name,
            sources: [{ hostId: "h1", path: def.path, isDefault: true }],
          };
        },
      },
      files: {
        read: async ({ path }) => {
          const content = files.get(path);
          if (content === undefined) throw new Error(`HTTP 404: Path does not exist: ${path}`);
          return {
            content,
            contentEncoding: "utf8",
            sha256: createHash("sha256").update(content).digest("hex"),
            path,
            sizeBytes: content.length,
          };
        },
        write: async ({ path, content, contentEncoding }) => {
          const text =
            contentEncoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
          files.set(path, text);
          return { outcome: "written", sha256: createHash("sha256").update(text).digest("hex"), sizeBytes: text.length };
        },
      },
      threads: {
        spawn: async (args) => {
          spawnCalls.push(args);
          return makeThreadResponse({ id: "th_child" });
        },
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        stop: async (args) => {
          stopCalls.push(args);
          return makeThreadResponse({ id: args.threadId, providerId: "pi" });
        },
      },
      providers: {
        list: async () => [{ id: "pi" }],
        models: async () => ({
          models: [{ model: "harness-coding", isDefault: true, defaultReasoningEffort: "medium" }],
        }),
      },
    },
  });
  await plugin(bb);
  await harness.behavior.callRpc("roles_save", {
    roles: [
      {
        name: "worker",
        providerId: "pi",
        model: "harness-coding",
        reasoningLevel: "medium",
        instructions: "Run the card.",
      },
    ],
  });
  await harness.behavior.callRpc("stages_save", {
    bindings: [{ stage: "worker", role: "worker" }],
  });
  const settle = (threadId, outcome = "completed", extra = {}) =>
    harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome,
      thread: makeThreadResponse({ id: threadId }),
      ...extra,
    });
  return { harness, spawnCalls, stopCalls, files, settle };
}

test("kanvas_todo reads the project's default source board", async () => {
  const { harness } = await setup({
    tasks: [
      { id: "G-01", title: "Todo card", state: "todo" },
      { id: "G-02", title: "Doing card", state: "doing" },
      { id: "G-03", title: "Proposal card", state: "proposed" },
    ],
    groups: [],
  });
  const result = await harness.behavior.callRpc("kanvas_todo", { projectId: "p1" });
  assert.equal(result.initialized, true);
  assert.equal(result.boardPath, "/repo/kanvas.json");
  assert.deepEqual(result.tasks, [{ id: "G-01", title: "Todo card" }]);
  assert.deepEqual(result.proposed, [{ id: "G-03", title: "Proposal card" }]);
  await harness.lifecycle.dispose();
});

test("kanvas_approve_tasks approves proposals and refuses non-proposals", async () => {
  const { harness, files } = await setup({
    tasks: [
      { id: "G-01", title: "Proposal", state: "proposed" },
      { id: "G-02", title: "Doing card", state: "doing" },
      { id: "G-03", title: "Second proposal", state: "proposed" },
    ],
    groups: [],
  });
  await assert.rejects(
    harness.behavior.callRpc("kanvas_approve_tasks", {
      projectId: "p1",
      taskIds: ["G-01", "G-02"],
    }),
    /not proposed — cannot approve/,
  );
  assert.equal(
    JSON.parse(files.get("/repo/kanvas.json")).tasks.find((task) => task.id === "G-01").state,
    "proposed",
  );
  const result = await harness.behavior.callRpc("kanvas_approve_tasks", {
    projectId: "p1",
    taskIds: ["G-01", "G-03"],
  });
  assert.equal(result.approved, 2);
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  assert.equal(board.tasks.find((task) => task.id === "G-01").state, "todo");
  assert.equal(board.tasks.find((task) => task.id === "G-03").state, "todo");
  const again = await harness.behavior.callRpc("kanvas_approve_tasks", {
    projectId: "p1",
    taskIds: ["G-01"],
  });
  assert.equal(again.approved, 0);
  await assert.rejects(
    harness.behavior.callRpc("kanvas_approve_tasks", { projectId: "p1", taskIds: ["G-02"] }),
    /not proposed — cannot approve/,
  );
  await assert.rejects(
    harness.behavior.callRpc("kanvas_approve_tasks", { projectId: "p1", taskIds: ["MISSING"] }),
    /was not found/,
  );
  await harness.lifecycle.dispose();
});

test("kanvas_run_card spawns at the worker stage once and refuses a repeat", async () => {
  const { harness, spawnCalls } = await setup({
    tasks: [{ id: "G-01", title: "Todo card", state: "todo" }],
    groups: [],
  });
  const result = await harness.behavior.callRpc("kanvas_run_card", {
    taskId: "g-01",
    projectId: "p1",
  });
  assert.equal(result.threadId, "th_child");
  assert.equal(result.title, "G-01 Todo card");
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].pluginMetadata.orchestrateRole, "worker");
  assert.equal(spawnCalls[0].pluginMetadata.kanvasCardId, "G-01");
  assert.match(spawnCalls[0].prompt, /Run the card\./);
  assert.match(spawnCalls[0].prompt, /\/repo\/kanvas\.json/);
  assert.match(spawnCalls[0].prompt, /\/repo\/\.agents\/skills\/kanvas\/kanvas\.py -b \/repo\/kanvas\.json start G-01/);
  assert.match(spawnCalls[0].prompt, /finish G-01 -m /);
  assert.match(spawnCalls[0].prompt, /ask G-01/);

  await assert.rejects(
    harness.behavior.callRpc("kanvas_run_card", { taskId: "G-01", projectId: "p1" }),
    /refusing to spawn a second one/,
  );
  await harness.lifecycle.dispose();
});

test("a finished standalone card worker writes one Card feed row", async () => {
  const { harness, files, settle } = await setup(
    {
      tasks: [{ id: "G-01", title: "Run me", state: "todo" }],
      groups: [],
    },
    { "/repo/screenshots/after.gif": "GIF89a-like-image-bytes" },
  );
  const spawned = await harness.behavior.callRpc("kanvas_run_card", {
    taskId: "G-01",
    projectId: "p1",
  });
  assert.equal(spawned.threadId, "th_child");
  const ctx = { projectId: "p1", signal: new AbortController().signal, threadId: "th_child" };
  await assert.rejects(
    harness.behavior.callAgentTool(
      "orchestrate_feed_entry",
      { taskKey: "OTHER", sentence: "Not this card.", type: "new" },
      ctx,
    ),
    /not the Kanvas card/,
  );
  const saved = await harness.behavior.callAgentTool(
    "orchestrate_feed_entry",
    {
      taskKey: "G-01",
      sentence: "Adds the login form.",
      type: "fix",
      screenshot: "screenshots/after.gif",
    },
    ctx,
  );
  assert.equal(JSON.parse(saved).saved, true);
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  board.tasks[0].state = "review";
  board.tasks[0].notes = [{ at: "2026-01-01T00:00:00.000Z", by: "agent", text: "Finished the card." }];
  files.set("/repo/kanvas.json", JSON.stringify(board));
  await settle("th_child", "completed", { lastAssistantText: "Done.\nDetails." });
  const { entries } = await (await harness.fetchHttp("GET", "/feed?projectId=p1")).json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "card");
  assert.equal(entries[0].runLabel, "Card");
  assert.equal(entries[0].cardTitle, "Run me");
  assert.equal(entries[0].sentence, "Adds the login form.");
  assert.equal(entries[0].type, "fix");
  assert.equal(entries[0].threadId, "th_child");
  assert.equal(entries[0].hasScreenshot, true);
  assert.match(entries[0].screenshotUrl, /\/feed-image\?projectId=p1&id=/);
  const image = await harness.fetchHttp(
    "GET",
    entries[0].screenshotUrl.slice(entries[0].screenshotUrl.indexOf("/feed-image")),
  );
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/gif");
  const after = JSON.parse(files.get("/repo/kanvas.json")).tasks[0];
  assert.equal(after.state, "review");
  assert.equal(after.started, undefined);
  await harness.lifecycle.dispose();
});

test("a standalone card worker without a feed draft falls back to its last message", async () => {
  const { harness, files, settle } = await setup({
    tasks: [{ id: "G-02", title: "Quiet run", state: "todo" }],
    groups: [],
  });
  const spawned = await harness.behavior.callRpc("kanvas_run_card", {
    taskId: "G-02",
    projectId: "p1",
  });
  assert.equal(spawned.threadId, "th_child");
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  board.tasks[0].state = "review";
  files.set("/repo/kanvas.json", JSON.stringify(board));
  await settle("th_child", "completed", { lastAssistantText: "Fixes the redirect.\nDetails." });
  const { entries } = await (await harness.fetchHttp("GET", "/feed?projectId=p1")).json();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "card");
  assert.equal(entries[0].sentence, "Fixes the redirect.");
  assert.equal(entries[0].type, "new");
  assert.equal(entries[0].hasScreenshot, false);
  await harness.lifecycle.dispose();
});

test("a board Start (doing by human) is adopted into a real worker thread", async () => {
  const { harness, spawnCalls, files } = await setup({
    tasks: [{ id: "B-01", title: "Board start", state: "todo", deps: [] }],
    groups: [],
  });
  const before = files.get("/repo/kanvas.json");
  const board = JSON.parse(before);
  board.tasks[0].state = "doing";
  board.tasks[0].started = { at: "2026-01-01T00:00:00.000Z", by: "human" };
  const response = await harness.fetchHttp("PUT", "/board?projectId=p1", {
    headers: {
      "content-type": "application/json",
      "if-match": createHash("sha256").update(before).digest("hex"),
    },
    body: JSON.stringify(board, null, 2) + "\n",
  });
  assert.equal(response.status, 200);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].pluginMetadata.kanvasCardId, "B-01");
  assert.match(spawnCalls[0].prompt, /start B-01/);
  // Leave the human claim in place so the worker's own `kanvas start` takes over cleanly.
  const after = JSON.parse(files.get("/repo/kanvas.json"));
  assert.equal(after.tasks[0].state, "doing");
  assert.equal(after.tasks[0].started.by, "human");
  const overview = await harness.behavior.callRpc("kanvas_overview", { projectId: "p1" });
  assert.equal(overview.projects[0].tasks.find((task) => task.id === "B-01").threadId, "th_child");
  await harness.lifecycle.dispose();
});

test("a card worker waiting for a human keeps its doing card and thread link when its turn settles", async () => {
  const { harness, files, settle } = await setup({
    tasks: [{ id: "B-03", title: "Needs a decision", state: "todo", deps: [] }],
    groups: [],
  });
  const before = files.get("/repo/kanvas.json");
  const board = JSON.parse(before);
  board.tasks[0].state = "doing";
  board.tasks[0].started = { at: "2026-01-01T00:00:00.000Z", by: "human" };
  const response = await harness.fetchHttp("PUT", "/board?projectId=p1", {
    headers: {
      "content-type": "application/json",
      "if-match": createHash("sha256").update(before).digest("hex"),
    },
    body: JSON.stringify(board, null, 2) + "\n",
  });
  assert.equal(response.status, 200);
  const asked = JSON.parse(files.get("/repo/kanvas.json"));
  asked.tasks[0].started = { at: "2026-01-01T00:00:01.000Z", by: "agent" };
  asked.tasks[0].notes = [
    { at: "2026-01-01T00:00:00.000Z", by: "human", text: "Started in the board." },
    { at: "2026-01-01T00:00:02.000Z", by: "agent", text: "Question: Which option?" },
  ];
  files.set("/repo/kanvas.json", JSON.stringify(asked));
  await settle("th_child", "completed", { lastAssistantText: "Which option?" });
  const after = JSON.parse(files.get("/repo/kanvas.json")).tasks[0];
  assert.equal(after.state, "doing");
  assert.equal(after.notes.at(-1).text, "Question: Which option?");
  const overview = await harness.behavior.callRpc("kanvas_overview", { projectId: "p1" });
  assert.equal(overview.projects[0].tasks.find((task) => task.id === "B-03").threadId, "th_child");
  await harness.lifecycle.dispose();
});

test("an old card worker settling does not clobber a card restarted by a human", async () => {
  const { harness, files, settle } = await setup({
    tasks: [{ id: "B-04", title: "Restarted", state: "todo", deps: [] }],
    groups: [],
  });
  const before = files.get("/repo/kanvas.json");
  const board = JSON.parse(before);
  board.tasks[0].state = "doing";
  board.tasks[0].started = { at: "2026-01-01T00:00:00.000Z", by: "human" };
  await harness.fetchHttp("PUT", "/board?projectId=p1", {
    headers: {
      "content-type": "application/json",
      "if-match": createHash("sha256").update(before).digest("hex"),
    },
    body: JSON.stringify(board, null, 2) + "\n",
  });
  const restarted = JSON.parse(files.get("/repo/kanvas.json"));
  restarted.tasks[0].started = { at: "2026-01-01T00:00:05.000Z", by: "human" };
  files.set("/repo/kanvas.json", JSON.stringify(restarted));
  await settle("th_child", "completed", { lastAssistantText: "Done." });
  const after = JSON.parse(files.get("/repo/kanvas.json")).tasks[0];
  assert.equal(after.state, "doing");
  assert.equal(after.started.by, "human");
  await harness.lifecycle.dispose();
});

test("a board Start that cannot spawn a worker returns the card to todo with a note", async () => {
  const { harness, spawnCalls, files } = await setup({
    tasks: [{ id: "B-02", title: "Bad route", state: "todo", deps: [], kind: "mystery" }],
    groups: [],
  });
  const before = files.get("/repo/kanvas.json");
  const board = JSON.parse(before);
  board.tasks[0].state = "doing";
  board.tasks[0].started = { at: "2026-01-01T00:00:00.000Z", by: "human" };
  const response = await harness.fetchHttp("PUT", "/board?projectId=p1", {
    headers: {
      "content-type": "application/json",
      "if-match": createHash("sha256").update(before).digest("hex"),
    },
    body: JSON.stringify(board, null, 2) + "\n",
  });
  assert.equal(response.status, 200);
  assert.equal(spawnCalls.length, 0);
  const after = JSON.parse(files.get("/repo/kanvas.json")).tasks[0];
  assert.equal(after.state, "todo");
  assert.equal(after.started, undefined);
  assert.match(after.notes.at(-1).text, /Could not start a worker for this card:.*no configured route/);
  await harness.lifecycle.dispose();
});

test("kanvas_todo skips cards blocked by unfinished dependencies", async () => {
  const { harness } = await setup({
    tasks: [
      { id: "G-01", title: "Blocked todo", state: "todo", deps: ["G-00"] },
      { id: "G-02", title: "Ready todo", state: "todo", deps: ["G-03"] },
      { id: "G-03", title: "Done dep", state: "done" },
      { id: "G-00", title: "Still open dep", state: "review" },
    ],
    groups: [],
  });
  const { tasks } = await harness.behavior.callRpc("kanvas_todo", { projectId: "p1" });
  assert.deepEqual(tasks, [{ id: "G-02", title: "Ready todo" }]);
  await harness.lifecycle.dispose();
});

test("kanvas_run_card refuses a card with unfinished dependencies", async () => {
  const { harness } = await setup({
    tasks: [
      { id: "G-01", title: "Blocked todo", state: "todo", deps: ["G-00"] },
      { id: "G-00", title: "Open dep", state: "doing" },
    ],
    groups: [],
  });
  await assert.rejects(
    harness.behavior.callRpc("kanvas_run_card", { taskId: "G-01", projectId: "p1" }),
    /blocked by unfinished dependencies \(G-00\) — refusing to spawn/,
  );
  await harness.lifecycle.dispose();
});

test("kanvas_run_card refuses a card that is not todo", async () => {
  const { harness } = await setup({
    tasks: [{ id: "G-02", title: "Doing card", state: "doing" }],
    groups: [],
  });
  await assert.rejects(
    harness.behavior.callRpc("kanvas_run_card", { taskId: "G-02", projectId: "p1" }),
    /not todo — refusing to spawn/,
  );
  await harness.lifecycle.dispose();
});

test("kanvas_todo reports an uninitialized project instead of failing", async () => {
  const { harness } = await setup(null);
  const result = await harness.behavior.callRpc("kanvas_todo", { projectId: "p1" });
  assert.deepEqual(result, {
    initialized: false,
    boardPath: "/repo/kanvas.json",
    activeRun: false,
    toolingOutdated: false,
    tasks: [],
    proposed: [],
    done: [],
  });
  await harness.lifecycle.dispose();
});

test("kanvas_overview aggregates active tasks across projects without failing on missing or bad boards", async () => {
  const defs = [
    { id: "p1", name: "Alpha", path: "/alpha" },
    { id: "p2", name: "Beta", path: "/beta" },
    { id: "p3", name: "Missing", path: "/missing" },
    { id: "p4", name: "Broken", path: "/broken" },
  ];
  const alpha = {
    kanvas: 1,
    title: "Alpha",
    groups: [],
    tasks: [
      { id: "A-01", title: "Ready", state: "todo" },
      { id: "A-02", title: "Blocked", state: "todo", deps: ["A-03"] },
      {
        id: "A-03",
        title: "Working",
        state: "doing",
        started: { at: "2026-01-01T00:00:00.000Z", by: "orchestrate", threadId: "th_worker_a03" },
      },
      { id: "A-04", title: "Proposed", state: "proposed" },
      { id: "A-07", title: "Blocked state", state: "blocked" },
      { id: "A-05", title: "Done", state: "done" },
      { id: "A-06", title: "Cancelled", state: "cancelled" },
    ],
  };
  const beta = {
    kanvas: 1,
    title: "Beta",
    groups: [{ id: "B", name: "Beta" }],
    tasks: [{ id: "B-01", title: "Needs review", state: "review", group: "B", kind: "bug" }],
  };
  const { harness } = await setup(null, {
    "/alpha/kanvas.json": JSON.stringify(alpha),
    "/beta/kanvas.json": JSON.stringify(beta),
    "/broken/kanvas.json": "{not json",
  }, defs);
  const result = await harness.behavior.callRpc("kanvas_overview", null);
  assert.equal(result.projects.length, 4);
  const byId = Object.fromEntries(result.projects.map((project) => [project.id, project]));
  assert.equal(byId.p1.initialized, true);
  assert.equal(byId.p1.activeRun, false);
  assert.equal(byId.p1.error, null);
  assert.deepEqual(byId.p1.tasks.map((task) => [task.id, task.state, task.ready, task.blocked]), [
    ["A-01", "todo", true, false],
    ["A-02", "todo", false, true],
    ["A-03", "doing", false, false],
    ["A-04", "proposed", false, false],
    ["A-07", "blocked", false, true],
  ]);
  assert.equal(byId.p1.tasks.find((task) => task.id === "A-03").threadId, "th_worker_a03");
  assert.equal(byId.p1.tasks.find((task) => task.id === "A-03").workerActive, true);
  assert.equal(byId.p1.tasks.find((task) => task.id === "A-01").threadId, undefined);
  assert.equal(byId.p1.tasks.find((task) => task.id === "A-01").workerActive, false);
  assert.equal(byId.p1.tasks.find((task) => task.id === "A-01").judged, false);
  assert.equal(byId.p2.initialized, true);
  assert.equal(byId.p2.tasks[0].kind, "bug");
  assert.equal(byId.p3.initialized, false);
  assert.equal(byId.p3.error, null);
  assert.equal(byId.p3.boardPath, "/missing/kanvas.json");
  assert.equal(byId.p4.initialized, true);
  assert.match(byId.p4.error, /not valid JSON/);
  assert.deepEqual(byId.p4.tasks, []);
  const filtered = await harness.behavior.callRpc("kanvas_overview", { projectId: "p2" });
  assert.deepEqual(filtered.projects.map((project) => project.id), ["p2"]);
  assert.deepEqual(filtered.needs.map((need) => need.id), ["B-01"]);
  const badge = await harness.behavior.callRpc("needs_badge", { fresh: true });
  assert.equal(badge.count, 2);
  assert.equal(badge.working, false);
  assert.deepEqual(badge.runningProjects, ["p1"]);
  assert.deepEqual(badge.projects, [
    { id: "p1", name: "Alpha" },
    { id: "p2", name: "Beta" },
  ]);
  await harness.lifecycle.dispose();
});

test("kanvas_overview marks cards in legacy Goal/Run groups", async () => {
  const { harness } = await setup({
    groups: [
      { id: "QCU", name: "Goal: Old plan" },
      { id: "TOP", name: "Topic" },
    ],
    tasks: [
      { id: "QCU-01", title: "Legacy ready", state: "todo", group: "QCU" },
      { id: "TOP-01", title: "Topic ready", state: "todo", group: "TOP" },
    ],
  });
  const overview = await harness.behavior.callRpc("kanvas_overview", { projectId: "p1" });
  const legacy = overview.projects[0].tasks.find((task) => task.id === "QCU-01");
  const topic = overview.projects[0].tasks.find((task) => task.id === "TOP-01");
  assert.equal(legacy.groupName, "Goal: Old plan");
  assert.equal(legacy.legacyGroup, true);
  assert.equal(topic.groupName, "Topic");
  assert.equal(topic.legacyGroup, undefined);
  await harness.lifecycle.dispose();
});

test("kanvas_complete_tasks marks review cards done and refuses other states atomically", async () => {
  const { harness, files } = await setup({
    tasks: [
      { id: "G-01", title: "Review card", state: "review" },
      { id: "G-02", title: "Proposal", state: "proposed" },
      { id: "G-03", title: "Second review", state: "review" },
    ],
    groups: [],
  });
  await assert.rejects(
    harness.behavior.callRpc("kanvas_complete_tasks", {
      projectId: "p1",
      taskIds: ["G-01", "G-02"],
    }),
    /not in review — cannot mark done/,
  );
  assert.equal(
    JSON.parse(files.get("/repo/kanvas.json")).tasks.find((task) => task.id === "G-01").state,
    "review",
  );
  const result = await harness.behavior.callRpc("kanvas_complete_tasks", {
    projectId: "p1",
    taskIds: ["G-01", "G-03"],
  });
  assert.equal(result.completed, 2);
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  assert.equal(board.tasks.find((task) => task.id === "G-01").state, "done");
  assert.equal(board.tasks.find((task) => task.id === "G-03").state, "done");
  const again = await harness.behavior.callRpc("kanvas_complete_tasks", {
    projectId: "p1",
    taskIds: ["G-01"],
  });
  assert.equal(again.completed, 0);
  await assert.rejects(
    harness.behavior.callRpc("kanvas_complete_tasks", { projectId: "p1", taskIds: ["G-02"] }),
    /not in review — cannot mark done/,
  );
  await harness.lifecycle.dispose();
});

test("kanvas_delete_cards deletes unprotected cards, strips deps and protects active workers", async () => {
  const { harness, files } = await setup({
    groups: [{ id: "G", name: "Group" }],
    tasks: [
      { id: "G-01", title: "Proposal", state: "proposed", group: "G", deps: [] },
      { id: "G-02", title: "Ready", state: "todo", group: "G", deps: ["G-01"] },
      { id: "G-03", title: "Review", state: "review", group: "G", deps: [] },
      { id: "G-04", title: "Blocked", state: "blocked", group: "G", deps: [] },
      { id: "G-05", title: "Doing", state: "doing", group: "G", deps: [] },
    ],
  });
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  await assert.rejects(rpc("kanvas_delete_cards", { projectId: "p1", taskIds: ["G-01", "G-05"] }), /only proposed/);
  assert.equal(JSON.parse(files.get("/repo/kanvas.json")).tasks.length, 5, "atomic failure");
  const deleted = await rpc("kanvas_delete_cards", { projectId: "p1", taskIds: ["G-01", "G-03", "G-04"] });
  assert.equal(deleted.deleted, 3);
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  assert.deepEqual(board.groups, [{ id: "G", name: "Group" }]);
  assert.deepEqual(board.tasks.map((task) => task.id), ["G-02", "G-05"]);
  assert.deepEqual(board.tasks[0].deps ?? [], []);
  assert.match(board.tasks[0].notes.at(-1).text, /Removed deleted dependency G-01/);
  await assert.rejects(rpc("kanvas_delete_cards", { projectId: "p1", taskIds: ["MISSING"] }), /was not found/);
  await rpc("kanvas_run_card", { projectId: "p1", taskId: "G-02" });
  await assert.rejects(rpc("kanvas_delete_cards", { projectId: "p1", taskIds: ["G-02"] }), /active worker claim/);
  await harness.lifecycle.dispose();
});

test("kanvas_pause_cards pauses standalone doing cards, stops their worker and rejects other states", async () => {
  const { harness, files, stopCalls } = await setup({
    tasks: [{ id: "P-01", title: "Doing standalone", state: "doing", started: { at: "2026-01-01T00:00:00.000Z", by: "orchestrate", threadId: "th_worker" } }],
    groups: [],
  });
  const rpc = (name, input) => harness.behavior.callRpc(name, input);
  const paused = await rpc("kanvas_pause_cards", { projectId: "p1", taskIds: ["P-01"] });
  assert.equal(paused.paused, 1);
  assert.ok(stopCalls.some((call) => call.threadId === "th_worker"));
  const task = JSON.parse(files.get("/repo/kanvas.json")).tasks[0];
  assert.equal(task.state, "todo");
  assert.equal(task.started, undefined);
  assert.match(task.notes.at(-1).text, /Paused by the human/);
  await assert.rejects(rpc("kanvas_pause_cards", { projectId: "p1", taskIds: ["P-01"] }), /not doing/);
  await assert.rejects(rpc("kanvas_pause_cards", { projectId: "p1", taskIds: ["MISSING"] }), /was not found/);
  await harness.lifecycle.dispose();
});

test("kanvas_init writes the Kanvas template, skill files and AGENTS.md on a fresh project", async () => {
  const { harness, files } = await setup(null);
  const result = await harness.behavior.callRpc("kanvas_init", { projectId: "p1" });
  assert.equal(result.created, true);
  assert.equal(result.agentsCreated, true);
  assert.equal(result.agentsHint, null);
  assert.equal(result.boardPath, "/repo/kanvas.json");
  assert.deepEqual(JSON.parse(files.get("/repo/kanvas.json")), {
    kanvas: 1,
    title: "repo",
    groups: [],
    tasks: [],
  });
  assert.equal(files.get("/repo/.agents/skills/kanvas/kanvas.py"), readFileSync(fileURLToPath(new URL("../assets/kanvas.py", import.meta.url)), "utf8"));
  assert.equal(files.get("/repo/.agents/skills/kanvas/kanvas.html"), upstream);
  assert.ok(!files.get("/repo/.agents/skills/kanvas/kanvas.html").includes("bbStore()"));
  assert.match(files.get("/repo/.agents/skills/kanvas/SKILL.md"), /Kanvas/);
  assert.equal(
    files.get("/repo/.claude/skills/kanvas/SKILL.md"),
    files.get("/repo/.agents/skills/kanvas/SKILL.md"),
  );
  assert.match(files.get("/repo/AGENTS.md"), /\.agents\/skills\/kanvas\/SKILL\.md/);
  await harness.lifecycle.dispose();
});

test("kanvas_init keeps an existing board and AGENTS.md, and hints the missing line", async () => {
  const existingBoard = JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [{ id: "X-1", title: "T", state: "todo" }] });
  const existingAgents = "# Repo rules\n\n- keep me\n";
  const { harness, files } = await setup(null, {
    "/repo/kanvas.json": existingBoard,
    "/repo/AGENTS.md": existingAgents,
  });
  const result = await harness.behavior.callRpc("kanvas_init", { projectId: "p1" });
  assert.equal(result.created, false);
  assert.equal(result.agentsCreated, false);
  assert.match(result.agentsHint, /Use the Kanvas board \(\.agents\/skills\/kanvas\/SKILL\.md\)/);
  assert.equal(result.agentsUpdated, false);
  assert.equal(files.get("/repo/kanvas.json"), existingBoard);
  assert.equal(files.get("/repo/AGENTS.md"), existingAgents);
  await harness.lifecycle.dispose();
});

test("kanvas_init stays quiet when AGENTS.md already points at the skill", async () => {
  const { harness } = await setup(
    { tasks: [], groups: [] },
    { "/repo/AGENTS.md": "# Rules\n\nFollow .agents/skills/kanvas/SKILL.md.\n" },
  );
  const result = await harness.behavior.callRpc("kanvas_init", { projectId: "p1" });
  assert.equal(result.created, false);
  assert.equal(result.agentsCreated, false);
  assert.equal(result.agentsHint, null);
  await harness.lifecycle.dispose();
});

test("kanvas_init rewrites the legacy unconditional AGENTS.md line in place", async () => {
  const legacy = "# Repo rules\n\nPlan and track work on the Kanvas board; follow .agents/skills/kanvas/SKILL.md.\n\n- keep me\n";
  const { harness, files } = await setup({ tasks: [], groups: [] }, { "/repo/AGENTS.md": legacy });
  const result = await harness.behavior.callRpc("kanvas_init", { projectId: "p1" });
  assert.equal(result.agentsUpdated, true);
  assert.equal(result.agentsCreated, false);
  assert.equal(result.agentsHint, null);
  const updated = files.get("/repo/AGENTS.md");
  assert.match(updated, /Use the Kanvas board \(\.agents\/skills\/kanvas\/SKILL\.md\)/);
  assert.ok(!updated.includes("Plan and track work on the Kanvas board"));
  assert.match(updated, /- keep me/);
  await harness.lifecycle.dispose();
});

test("kanvas_todo flags outdated tooling and kanvas_init refreshes it without touching the board", async () => {
  const legacy = "# Repo rules\n\nPlan and track work on the Kanvas board; follow .agents/skills/kanvas/SKILL.md.\n";
  const board = { kanvas: 1, title: "Repo", groups: [], tasks: [{ id: "X-1", title: "Keep", state: "todo" }] };
  const existingBoard = JSON.stringify(board);
  const { harness, files } = await setup(null, {
    "/repo/kanvas.json": existingBoard,
    "/repo/AGENTS.md": legacy,
  });
  const before = await harness.behavior.callRpc("kanvas_todo", { projectId: "p1" });
  assert.equal(before.toolingOutdated, true);
  const result = await harness.behavior.callRpc("kanvas_init", { projectId: "p1" });
  assert.equal(result.created, false);
  assert.equal(result.agentsUpdated, true);
  assert.equal(files.get("/repo/kanvas.json"), existingBoard);
  assert.match(files.get("/repo/AGENTS.md"), /Use the Kanvas board \(\.agents\/skills\/kanvas\/SKILL\.md\)/);
  assert.ok(files.get("/repo/.agents/skills/kanvas/.tooling-version")?.trim().length > 0);
  const after = await harness.behavior.callRpc("kanvas_todo", { projectId: "p1" });
  assert.equal(after.toolingOutdated, false);
  await harness.lifecycle.dispose();
});

test("kanvas state moves record audit history with ordered keys", async () => {
  const { harness, files } = await setup({
    groups: [],
    tasks: [
      { id: "G-01", title: "Proposal", state: "proposed" },
      { id: "G-02", title: "Review", state: "review" },
    ],
  });
  await harness.behavior.callRpc("kanvas_approve_tasks", { projectId: "p1", taskIds: ["G-01"] });
  await harness.behavior.callRpc("kanvas_complete_tasks", { projectId: "p1", taskIds: ["G-02"] });
  const board = JSON.parse(files.get("/repo/kanvas.json"));
  const approved = board.tasks.find((task) => task.id === "G-01");
  assert.deepEqual(Object.keys(approved.history[0]), ["at", "by", "from", "to"]);
  assert.deepEqual(
    { by: approved.history[0].by, from: approved.history[0].from, to: approved.history[0].to },
    { by: "human", from: "proposed", to: "todo" },
  );
  const done = board.tasks.find((task) => task.id === "G-02");
  assert.deepEqual(
    { by: done.history.at(-1).by, from: done.history.at(-1).from, to: done.history.at(-1).to },
    { by: "human", from: "review", to: "done" },
  );
  await harness.lifecycle.dispose();
});

test("kanvas.py records state moves with the BB thread and warns on legacy Goal groups", (t) => {
  if (spawnSync("python3", ["--version"]).error) {
    t.skip("python3 is not installed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "kanvas-history-"));
  const boardPath = join(dir, "kanvas.json");
  writeFileSync(
    boardPath,
    JSON.stringify({
      kanvas: 1,
      title: "T",
      groups: [{ id: "LB", name: "Goal: Legacy" }],
      tasks: [{ id: "LB-01", title: "Do", state: "todo", group: "LB" }],
    }),
  );
  const script = fileURLToPath(new URL("../assets/kanvas.py", import.meta.url));
  const env = { ...process.env, BB_THREAD_ID: "thr_test", KANVAS_AGENT: "pi" };
  const run = (args) => spawnSync("python3", [script, ...args], { cwd: dir, encoding: "utf8", env });
  assert.equal(run(["start", "LB-01"]).status, 0);
  const finished = run(["finish", "LB-01", "-m", "done"]);
  assert.equal(finished.status, 0, finished.stderr);
  const board = JSON.parse(readFileSync(boardPath, "utf8"));
  assert.deepEqual(
    board.tasks[0].history.map((entry) => [entry.at !== undefined, entry.by, entry.from, entry.to, entry.thread]),
    [
      [true, "pi", "todo", "doing", "thr_test"],
      [true, "pi", "doing", "review", "thr_test"],
    ],
  );
  const proposed = run(["propose", "LB", "Another"]);
  assert.equal(proposed.status, 0, proposed.stderr);
  assert.match(proposed.stderr, /is an earlier Orchestrate Goal\/Run plan/);
});

test("kanvasTaskWaitingSince picks proposal creation time and last review activity", () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [
      {
        id: "NV-1",
        title: "Proposed",
        state: "proposed",
        at: "2026-01-02T00:00:00.000Z",
        notes: [{ at: "2026-01-03T00:00:00.000Z", text: "later note" }],
      },
      {
        id: "NV-2",
        title: "Review",
        state: "review",
        at: "2026-01-01T00:00:00.000Z",
        started: { at: "2026-01-04T00:00:00.000Z" },
        notes: [{ at: "not-a-date", text: "bad" }, { at: "2026-01-05T00:00:00.000Z", text: "ok" }],
      },
      { id: "NV-3", title: "No dates", state: "review" },
    ],
  };
  assert.equal(kanvasTaskWaitingSince(board, "nv-1"), Date.parse("2026-01-02T00:00:00.000Z"));
  assert.equal(kanvasTaskWaitingSince(board, "NV-2"), Date.parse("2026-01-05T00:00:00.000Z"));
  assert.equal(kanvasTaskWaitingSince(board, "NV-3"), null);
  assert.equal(kanvasTaskWaitingSince(board, "missing"), null);
});

test("planKanvasChain reuses a ready root plus transitive dependents and skips done dependents", () => {
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [{ id: "KA", name: "Feature" }],
    tasks: [
      { id: "KA-01", title: "Root", state: "todo", deps: [] },
      { id: "KA-02", title: "Dependent", state: "todo", deps: ["KA-01"] },
      { id: "KA-03", title: "Done dependent", state: "done", deps: ["KA-02"] },
      { id: "KA-04", title: "After done", state: "todo", deps: ["KA-03", "KA-00"] },
      { id: "KA-00", title: "Done external", state: "done", deps: [] },
      { id: "ZZ-01", title: "Unrelated doing", state: "doing", deps: [] },
    ],
  };
  const result = planKanvasChain(board, ["ka-01"]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.roots, ["KA-01"]);
  assert.deepEqual(result.cards.map((card) => card.id), ["KA-01", "KA-02", "KA-04"]);
  assert.deepEqual(result.cards.map((card) => card.chainDeps), [[], ["KA-01"], []]);
  assert.deepEqual(result.skippedDone, ["KA-03"]);

  const twoRoots = planKanvasChain(board, ["KA-01", "KA-04"]);
  assert.equal(twoRoots.ok, true);
  assert.deepEqual(twoRoots.cards.map((card) => card.id).sort(), ["KA-01", "KA-02", "KA-04"]);
  const order = twoRoots.cards.map((card) => card.id);
  assert.ok(order.indexOf("KA-01") < order.indexOf("KA-02"), "dependency order is preserved");
});

test("planKanvasChain rejects invalid chains with specific issues", () => {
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
      { id: "B-02", title: "Unmet external dep", state: "todo", deps: ["B-01", "B-07"] },
      { id: "B-07", title: "Todo external", state: "todo" },
      { id: "C-01", title: "Cycle root", state: "todo" },
      { id: "C-02", title: "Cycle A", state: "todo", deps: ["C-01", "C-03"] },
      { id: "C-03", title: "Cycle B", state: "todo", deps: ["C-02"] },
    ],
  };
  const codes = (ids) => planKanvasChain(board, ids).issues.map((issue) => issue.code);
  assert.ok(codes(["A-01"]).includes("card_not_ready"));
  assert.ok(codes(["A-02"]).includes("card_not_ready"));
  assert.ok(codes(["A-03"]).includes("root_unmet_deps"));
  assert.ok(codes(["A-04"]).includes("dependent_not_ready"));
  assert.ok(codes(["A-06"]).includes("card_active_worker"));
  assert.ok(codes(["MISSING"]).includes("card_not_found"));
  assert.ok(codes(["B-01"]).includes("external_dep_unmet"));
  const cycle = planKanvasChain(board, ["C-01"]);
  assert.equal(cycle.ok, false);
  assert.ok(cycle.issues.some((issue) => issue.code === "dependency_cycle"));
  assert.equal(planKanvasChain(board, []).ok, false);
});

test("UI wiring exposes chain adoption, Goals history, archive and cited Mark done", () => {
  const kanvasPage = readFileSync(fileURLToPath(new URL("../components/kanvas-page.tsx", import.meta.url)), "utf8");
  const goalUi = readFileSync(fileURLToPath(new URL("../components/goal-ui.tsx", import.meta.url)), "utf8");
  for (const needle of [
    "ChainAdoptDialog",
    "kanvas_chain_preview",
    "kanvas_adopt_chain",
    "Run chain as Goal",
    "ArchiveDoneDialog",
    "kanvas_archive_cards",
    "archive_restore",
    "Mark done with a citation",
    "Accept with citation",
    'rpc.call("run_accept"',
    "need.judged === true",
    "BatchConfirmDialog",
    "kanvas_delete_cards",
    "kanvas_pause_cards",
    "Select all visible",
    'aria-label="Batch actions"',
    "batchCardKey",
    "sortProjectsByName(overview)",
    "const projectPool = singleProject ? sorted : sorted.filter((project) => project.tasks.length > 0);",
  ]) {
    assert.ok(kanvasPage.includes(needle), `kanvas-page.tsx is missing ${needle}`);
  }
  for (const needle of ["GoalsHistoryDialog", "goal_archive", "archive_restore", "Goals history", "History"]) {
    assert.ok(goalUi.includes(needle), `goal-ui.tsx is missing ${needle}`);
  }
});

test("kanvasLanding opens from the notification scope and otherwise All projects", () => {
  const projects = [{ id: "p1" }, { id: "p2" }];
  assert.deepEqual(
    kanvasLanding(projects, { count: 2, projects: [{ id: "p2" }] }),
    { projectId: "p2", filter: "needs" },
  );
  assert.deepEqual(
    kanvasLanding(projects, { count: 4, projects: [{ id: "p1" }, { id: "p2" }] }),
    { projectId: ALL_PROJECTS, filter: "needs" },
  );
  assert.deepEqual(kanvasLanding(projects, { count: 0, projects: [] }), {
    projectId: ALL_PROJECTS,
    filter: "all",
  });
  assert.deepEqual(kanvasLanding(projects, null), {
    projectId: ALL_PROJECTS,
    filter: "all",
  });
  // A need whose project is no longer listed falls through to the current project.
  assert.deepEqual(
    kanvasLanding(projects, { count: 1, projects: [{ id: "gone" }] }),
    { projectId: ALL_PROJECTS, filter: "needs" },
  );
  // With no notification the plugin opens the thread's project, else All projects.
  assert.deepEqual(kanvasLanding(projects, { count: 0, projects: [] }, "p1"), {
    projectId: "p1",
    filter: "all",
  });
  assert.deepEqual(kanvasLanding(projects, null, "not-listed"), {
    projectId: ALL_PROJECTS,
    filter: "all",
  });
  assert.deepEqual(kanvasLanding(projects, null, null), {
    projectId: ALL_PROJECTS,
    filter: "all",
  });
  // A single notified project still wins over the thread's project.
  assert.deepEqual(
    kanvasLanding(projects, { count: 1, projects: [{ id: "p2" }] }, "p1"),
    { projectId: "p2", filter: "needs" },
  );
  // Without needs, running projects land on Running; otherwise All.
  assert.deepEqual(
    kanvasLanding(projects, { count: 0, runningProjects: ["p1", "p2"], projects: [] }),
    { projectId: ALL_PROJECTS, filter: "running" },
  );
  // Running only selects the tab when the landed scope has the running card.
  assert.deepEqual(
    kanvasLanding(projects, { count: 0, runningProjects: ["p2"], projects: [] }, "p1"),
    { projectId: "p1", filter: "all" },
  );
  assert.deepEqual(
    kanvasLanding(projects, { count: 0, runningProjects: ["p1"], projects: [] }, "p1"),
    { projectId: "p1", filter: "running" },
  );
  // A nonzero global needs count does not select Needs you for a scope without them.
  assert.deepEqual(
    kanvasLanding(
      [...projects, { id: "p3" }],
      { count: 2, projects: [{ id: "p1" }, { id: "p2" }] },
      "p3",
    ),
    { projectId: "p3", filter: "all" },
  );
});

test("headerProjectId targets the scoped project, or the thread's project in All projects", () => {
  const projects = [{ id: "p1" }, { id: "p2" }];
  assert.equal(headerProjectId("p2", projects, "p1"), "p2");
  assert.equal(headerProjectId(ALL_PROJECTS, projects, "p1"), "p1");
  assert.equal(headerProjectId(ALL_PROJECTS, projects, null), "");
  assert.equal(headerProjectId(ALL_PROJECTS, projects, "gone"), "");
});


test("kanvas landing runs once on mount instead of following host context changes", () => {
  const page = readFileSync(fileURLToPath(new URL("../components/kanvas-page.tsx", import.meta.url)), "utf8");
  const landing = page.indexOf("const landing = kanvasLanding(");
  assert.ok(landing > 0, "kanvas-page.tsx should initialize from kanvasLanding");
  const start = page.lastIndexOf("useEffect(() => {", landing);
  const end = page.indexOf("}, []);", landing);
  assert.ok(start >= 0 && end > landing, "landing should be a mount-only effect");
  const effect = page.slice(start, end);
  assert.ok(effect.includes("contextProjectIdRef.current"));
  assert.ok(effect.includes("rpcRef.current.call(\"kanvas_projects\""));
  assert.ok(!effect.includes("context.projectId"));
});


test("host context changes refresh the project list without re-landing", () => {
  const page = readFileSync(fileURLToPath(new URL("../components/kanvas-page.tsx", import.meta.url)), "utf8");
  const marker = "if (previousContextProjectRef.current === next) return;";
  const idx = page.indexOf(marker);
  assert.ok(idx > 0);
  const start = page.lastIndexOf("useEffect(() => {", idx);
  const end = page.indexOf("}, [context.projectId]);", idx);
  assert.ok(start >= 0 && end > idx);
  const refresh = page.slice(start, end);
  assert.ok(refresh.includes("kanvas_projects"));
  assert.ok(!refresh.includes("kanvasLanding"));
  assert.ok(!refresh.includes("setProjectId"));
  assert.ok(!refresh.includes("setOverviewFilter"));
});

test("kanvas.json writes publish orchestrate-changed so open board pages refresh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kanvas-realtime-"));
  const boardPath = join(dir, "kanvas.json");
  const board = {
    kanvas: 1,
    title: "Repo",
    groups: [],
    tasks: [{ id: "G-01", title: "Todo card", state: "todo", deps: [] }],
  };
  writeFileSync(boardPath, JSON.stringify(board));
  const { harness, files } = await setup(
    null,
    { [boardPath]: JSON.stringify(board) },
    [{ id: "p1", name: "Repo", path: dir }],
  );
  await harness.behavior.callRpc("kanvas_run_card", { taskId: "G-01", projectId: "p1" });
  assert.ok(
    harness.realtimeSignals.some((signal) => signal.channel === "orchestrate-changed"),
    "card claim write should publish an orchestrate-changed signal",
  );
  const before = harness.realtimeSignals.length;
  const updated = { ...board, tasks: [{ ...board.tasks[0], state: "doing" }] };
  files.set(boardPath, JSON.stringify(updated));
  writeFileSync(boardPath, JSON.stringify(updated));
  const deadline = Date.now() + 1500;
  while (
    Date.now() < deadline &&
    !harness.realtimeSignals
      .slice(before)
      .some((signal) => signal.channel === "orchestrate-changed")
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(
    harness.realtimeSignals
      .slice(before)
      .some((signal) => signal.channel === "orchestrate-changed"),
    "external kanvas.json write should publish an orchestrate-changed signal",
  );
  await harness.lifecycle.dispose();
});
