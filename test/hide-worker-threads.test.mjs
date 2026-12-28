import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function setup() {
  const spawnCalls = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    sdk: {
      projects: {
        get: async ({ projectId }) => ({
          id: projectId,
          name: "Repo",
          sources: [{ hostId: "h1", path: "/repo", isDefault: true }],
        }),
        list: async () => [],
      },
      threads: {
        spawn: async (args) => {
          spawnCalls.push(args);
          return makeThreadResponse({ id: "th_child" });
        },
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        list: async () => [],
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
  return { harness, spawnCalls };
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
