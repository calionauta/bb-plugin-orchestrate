import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { buildKanvasHtml } from "../lib/kanvas-html.ts";
import { boardTasks, kanvasTaskWaitingSince, parseBoard } from "../lib/kanvas.ts";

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

async function setup(board, extraFiles = {}, projectDefs) {
  const spawnCalls = [];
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
  return { harness, spawnCalls, files };
}

test("kanvas_todo reads the project's default source board", async () => {
  const { harness } = await setup({
    tasks: [
      { id: "G-01", title: "Todo card", state: "todo" },
      { id: "G-02", title: "Doing card", state: "doing" },
    ],
    groups: [],
  });
  const result = await harness.behavior.callRpc("kanvas_todo", { projectId: "p1" });
  assert.equal(result.initialized, true);
  assert.equal(result.boardPath, "/repo/kanvas.json");
  assert.deepEqual(result.tasks, [{ id: "G-01", title: "Todo card" }]);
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
  assert.deepEqual(result, { initialized: false, boardPath: "/repo/kanvas.json", tasks: [] });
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
      { id: "A-03", title: "Working", state: "doing" },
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
  assert.equal(byId.p1.error, null);
  assert.deepEqual(byId.p1.tasks.map((task) => [task.id, task.state, task.ready, task.blocked]), [
    ["A-01", "todo", true, false],
    ["A-02", "todo", false, true],
    ["A-03", "doing", false, false],
    ["A-04", "proposed", false, false],
    ["A-07", "blocked", false, true],
  ]);
  assert.equal(byId.p2.initialized, true);
  assert.equal(byId.p2.tasks[0].kind, "bug");
  assert.equal(byId.p3.initialized, false);
  assert.equal(byId.p3.error, null);
  assert.equal(byId.p3.boardPath, "/missing/kanvas.json");
  assert.equal(byId.p4.initialized, true);
  assert.match(byId.p4.error, /not valid JSON/);
  assert.deepEqual(byId.p4.tasks, []);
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
  assert.match(result.agentsHint, /Plan and track work on the Kanvas board/);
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
