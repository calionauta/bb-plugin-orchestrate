import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function setup({ threads = [], projects = [], metadata = {} } = {}) {
  const spawnCalls = [];
  const listCalls = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    sdk: {
      projects: {
        get: async ({ projectId }) => ({
          id: projectId,
          name: "Repo",
          sources: [{ hostId: "h1", path: "/repo", isDefault: true }],
        }),
        list: async () => projects,
      },
      threads: {
        spawn: async (args) => {
          spawnCalls.push(args);
          return makeThreadResponse({ id: "th_child" });
        },
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        list: async (args) => {
          listCalls.push(args);
          return threads;
        },
        getPluginMetadata: async ({ threadId }) => metadata[threadId] ?? {},
        defaultExecutionOptions: async () => ({
          model: "parent-model",
          reasoningLevel: "high",
          permissionMode: "full",
          serviceTier: "default",
          source: "client/turn/requested",
        }),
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
        instructions: "Be brief.",
      },
    ],
  });
  return { harness, spawnCalls, listCalls };
}

async function spawnWorker(harness) {
  await harness.behavior.callAgentTool(
    "orchestrate_spawn",
    { role: "worker", prompt: "Do the task", title: "Worker" },
    { threadId: "th_parent", projectId: "p1", signal: new AbortController().signal },
  );
}

test("work threads spawn hidden by default; hideWorkerThreads off brings them back to the sidebar", async () => {
  const { harness, spawnCalls } = await setup();
  await spawnWorker(harness);
  assert.equal(spawnCalls[0].visibility, "hidden");

  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await harness.behavior.callRpc("config_save", {
    values: { ...current, hideWorkerThreads: false },
  });
  await spawnWorker(harness);
  assert.equal(spawnCalls[1].visibility, "visible");
});

test("needs_badge working tracks active Orchestrate threads and ignores other work", async () => {
  const running = await setup({
    threads: [
      { id: "orch", status: "active", visibility: "hidden", updatedAt: 10, projectId: "p1", originPluginId: "orchestrate" },
      { id: "other", status: "active", visibility: "visible", updatedAt: 20, projectId: "p1", originPluginId: "other" },
    ],
  });
  const active = await running.harness.behavior.callRpc("needs_badge", { fresh: true });
  assert.equal(active.working, true);

  const idle = await setup({
    threads: [
      { id: "orch", status: "idle", visibility: "hidden", updatedAt: 10, projectId: "p1", originPluginId: "orchestrate" },
      { id: "other", status: "active", visibility: "visible", updatedAt: 20, projectId: "p1", originPluginId: "other" },
    ],
  });
  const quiet = await idle.harness.behavior.callRpc("needs_badge", { fresh: true });
  assert.equal(quiet.working, false);
});

test("GET /running lists working threads newest first, hidden included, roles only for plugin threads", async () => {
  const threads = [
    { id: "t1", title: "Card worker", status: "active", visibility: "hidden", updatedAt: 100, projectId: "p1", environmentName: "env-a", originPluginId: "orchestrate", titleFallback: null },
    { id: "t2", title: "User chat", status: "idle", visibility: "visible", updatedAt: 400, projectId: "p1", environmentName: null, originPluginId: null, titleFallback: null },
    { id: "t3", title: "Planner", status: "starting", visibility: "hidden", updatedAt: 200, projectId: "p2", environmentName: "env-b", originPluginId: "orchestrate", titleFallback: null },
    { id: "t4", title: "Other plugin thread", status: "stopping", visibility: "visible", updatedAt: 150, projectId: "p2", environmentName: null, originPluginId: "other", titleFallback: null },
  ];
  const { harness, listCalls } = await setup({
    threads,
    projects: [
      { id: "p1", name: "Alpha" },
      { id: "p2", name: "Beta" },
    ],
    metadata: {
      t1: { metadata: { orchestrateRole: "worker", orchestrateStage: "worker" } },
      t3: { metadata: { orchestrateRole: "planner" } },
    },
  });
  const all = await harness.behavior.fetchHttp("GET", "/running");
  assert.equal(all.status, 200);
  const body = await all.json();
  assert.deepEqual(body.threads.map((thread) => thread.id), ["t3", "t4", "t1"]);
  assert.equal(listCalls[0].includeHidden, true);
  assert.equal(listCalls[0].projectId, undefined);
  const [planner, other, worker] = body.threads;
  assert.equal(planner.role, "planner");
  assert.equal(planner.projectName, "Beta");
  assert.equal(planner.visibility, "hidden");
  assert.equal(other.role, null);
  assert.equal(worker.role, "worker");
  assert.equal(worker.projectName, "Alpha");
  assert.equal(worker.environmentName, "env-a");

  const scoped = await harness.behavior.fetchHttp("GET", "/running?projectId=p1");
  assert.equal(scoped.status, 200);
  assert.equal(listCalls[1].projectId, "p1");
});
