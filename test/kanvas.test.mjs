import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { buildKanvasHtml } from "../lib/kanvas-html.ts";
import { boardTasks, parseBoard } from "../lib/kanvas.ts";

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

async function setup(board) {
  const spawnCalls = [];
  const files = new Map([["/repo/kanvas.json", JSON.stringify(board)]]);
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
          if (content === undefined) throw new Error(`no file at ${path}`);
          return {
            content,
            contentEncoding: "utf8",
            sha256: createHash("sha256").update(content).digest("hex"),
            path,
            sizeBytes: content.length,
          };
        },
        write: async () => ({ outcome: "written", sha256: "x", sizeBytes: 0 }),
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
  return { harness, spawnCalls };
}

test("kanvas_todo reads the project's default source board", async () => {
  const { harness } = await setup({
    tasks: [
      { id: "G-01", title: "Todo card", state: "todo" },
      { id: "G-02", title: "Doing card", state: "doing" },
    ],
    groups: [],
  });
  const { tasks } = await harness.behavior.callRpc("kanvas_todo", { projectId: "p1" });
  assert.deepEqual(tasks, [{ id: "G-01", title: "Todo card" }]);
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
