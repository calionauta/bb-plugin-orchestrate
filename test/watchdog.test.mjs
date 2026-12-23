import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function setup(settings = {}) {
  const spawnCalls = [];
  const sendCalls = [];
  const fixture = {
    watchdogEnabled: true,
    maxResumeAttempts: 2,
    resumePrompt: "Continue from where you stopped.",
    ...settings,
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    sdk: {
      projects: {
        get: async ({ projectId }) => ({
          id: projectId,
          name: "Repo",
          sources: [{ hostId: "h1", path: "/repo", isDefault: true }],
        }),
      },
      threads: {
        spawn: async (args) => {
          spawnCalls.push(args);
          return makeThreadResponse({ id: "th_child" });
        },
        send: async (args) => {
          sendCalls.push(args);
          return {};
        },
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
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
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await harness.behavior.callRpc("config_save", { values: { ...current, ...fixture } });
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
  return { harness, spawnCalls, sendCalls };
}

async function spawnWorker(harness) {
  await harness.behavior.callAgentTool(
    "orchestrate_spawn",
    { role: "worker", prompt: "Do the task", title: "Worker" },
    { threadId: "th_parent", projectId: "p1", signal: new AbortController().signal },
  );
}

function settled(harness, id, outcome, extra = {}) {
  return harness.behavior.emitThreadEvent("experimental_thread.settled", {
    outcome,
    thread: makeThreadResponse({ id }),
    ...extra,
  });
}

test("orchestrate_spawn uses the role's tuple explicitly and registers a watcher", async () => {
  const { harness, spawnCalls, sendCalls } = await setup();
  await spawnWorker(harness);

  assert.equal(spawnCalls.length, 1);
  const spawn = spawnCalls[0];
  assert.equal(spawn.providerId, "pi");
  assert.equal(spawn.model, "harness-coding");
  assert.equal(spawn.reasoningLevel, "medium");
  assert.deepEqual(spawn.executionInputSources, {
    providerId: "explicit",
    model: "explicit",
    reasoningLevel: "explicit",
  });
  assert.equal(spawn.projectId, "p1");
  assert.equal(spawn.parentThreadId, "th_parent");
  assert.equal(spawn.prompt, "Be brief.\n\nDo the task");
  assert.deepEqual(spawn.environment, {
    type: "host",
    hostId: "h1",
    workspace: { type: "unmanaged", path: "/repo" },
  });

  const watch = await harness.behavior.callRpc("watch_list", null);
  assert.equal(watch.watched.length, 1);
  assert.equal(watch.watched[0].threadId, "th_child");
  assert.equal(watch.watched[0].attempts, 0);
  assert.equal(watch.orchestrators.length, 1);

  // Passive: no timers/services registered.
  const registrations = harness.registrations ?? harness.inspection.registrations;
  assert.equal((registrations.services ?? []).length, 0);
  assert.equal((registrations.schedules ?? []).length, 0);
  assert.equal(sendCalls.length, 0);
  await harness.lifecycle.dispose();
});

test("silent stop is resumed up to the cap, then the parent is told and tracking stops", async () => {
  const { harness, sendCalls } = await setup();
  await spawnWorker(harness);

  await settled(harness, "th_child", "completed", { lastAssistantText: null });
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].threadId, "th_child");
  assert.equal(sendCalls[0].input[0].text, "Continue from where you stopped.");

  await settled(harness, "th_child", "completed", { lastAssistantText: "   " });
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls[1].threadId, "th_child");

  await settled(harness, "th_child", "completed", { lastAssistantText: null });
  assert.equal(sendCalls.length, 3, "no third resume to the child");
  assert.equal(sendCalls[2].threadId, "th_parent");
  assert.match(sendCalls[2].input[0].text, /th_child/);

  const watch = await harness.behavior.callRpc("watch_list", null);
  assert.equal(watch.watched.length, 0);
  assert.equal(watch.orchestrators.length, 0);
  await harness.lifecycle.dispose();
});

test("a normal completion drops the watcher without sending anything", async () => {
  const { harness, sendCalls } = await setup();
  await spawnWorker(harness);

  await settled(harness, "th_child", "completed", { lastAssistantText: "Done. Evidence: ..." });
  assert.equal(sendCalls.length, 0);
  const watch = await harness.behavior.callRpc("watch_list", null);
  assert.equal(watch.watched.length, 0);
  assert.equal(watch.orchestrators.length, 0);
  await harness.lifecycle.dispose();
});

test("failed, archived and disabled runs drop or keep state without nudging", async () => {
  const { harness, sendCalls } = await setup({ watchdogEnabled: false });
  await spawnWorker(harness);

  await settled(harness, "th_child", "completed", { lastAssistantText: null });
  assert.equal(sendCalls.length, 0, "disabled watchdog sends nothing");
  assert.equal((await harness.behavior.callRpc("watch_list", null)).watched.length, 1);

  await settled(harness, "th_child", "failed", { error: "boom" });
  assert.equal(sendCalls.length, 0);
  assert.equal((await harness.behavior.callRpc("watch_list", null)).watched.length, 0);

  await harness.lifecycle.dispose();
});

test("the orchestrator parent is nudged when it dies silently with open children", async () => {
  const { harness, sendCalls } = await setup();
  await spawnWorker(harness);

  await settled(harness, "th_parent", "completed", { lastAssistantText: null });
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].threadId, "th_parent");

  // A normal parent reply resets the parent's counter.
  await settled(harness, "th_parent", "completed", { lastAssistantText: "Still here." });
  await settled(harness, "th_parent", "completed", { lastAssistantText: null });
  assert.equal(sendCalls.length, 2);

  await settled(harness, "th_child", "completed", { lastAssistantText: "Done." });
  const watch = await harness.behavior.callRpc("watch_list", null);
  assert.equal(watch.orchestrators.length, 0, "parent dropped once no child is watched");
  await harness.lifecycle.dispose();
});

test("an inherit role spawns with the spawning thread's provider/model/reasoning", async () => {
  const { harness, spawnCalls, sendCalls } = await setup();
  const saved = await harness.behavior.callRpc("roles_save", {
    roles: [
      {
        name: "worker",
        providerId: "pi",
        model: "harness-coding",
        reasoningLevel: "medium",
        instructions: "",
      },
      {
        name: "plan-review",
        providerId: "",
        model: "",
        reasoningLevel: "",
        instructions: "Review the plan before implementation.",
        inherit: true,
      },
    ],
  });
  const reviewRole = saved.roles.find((role) => role.name === "plan-review");
  assert.equal(reviewRole.inherit, true);
  assert.equal(reviewRole.providerId, "");

  const result = await harness.behavior.callAgentTool(
    "orchestrate_spawn",
    { role: "plan-review", prompt: "Review this plan" },
    { threadId: "th_parent", projectId: "p1", signal: new AbortController().signal },
  );
  assert.match(result, /"providerId":"pi"/);
  assert.match(result, /"model":"parent-model"/);
  assert.match(result, /"reasoningLevel":"high"/);

  assert.equal(spawnCalls.length, 1);
  const spawn = spawnCalls[0];
  assert.equal(spawn.providerId, "pi");
  assert.equal(spawn.model, "parent-model");
  assert.equal(spawn.reasoningLevel, "high");
  assert.equal(
    spawn.prompt,
    "Review the plan before implementation.\n\nReview this plan",
  );
  assert.equal(sendCalls.length, 0);
  await harness.lifecycle.dispose();
});

test("stage bindings: resolve the bound role (inherit included) and spawn by stage", async () => {
  const { harness, spawnCalls, sendCalls } = await setup();
  await harness.behavior.callRpc("roles_save", {
    roles: [
      { name: "worker", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "" },
      { name: "plan-review", providerId: "", model: "", reasoningLevel: "", instructions: "Review plan", inherit: true },
    ],
  });
  const saved = await harness.behavior.callRpc("stages_save", {
    bindings: [
      { stage: "worker", role: "worker" },
      { stage: "plan-review", role: "plan-review" },
    ],
  });
  assert.equal(saved.bindings.find((b) => b.stage === "plan-review").role, "plan-review");
  assert.equal(saved.bindings.find((b) => b.stage === "plan").role, "");

  const ctx = { threadId: "th_parent", projectId: "p1", signal: new AbortController().signal };
  const stage = JSON.parse(await harness.behavior.callAgentTool("orchestrate_stage", { stage: "plan-review" }, ctx));
  assert.equal(stage.role, "plan-review");
  assert.equal(stage.inherit, true);
  assert.equal(stage.providerId, "pi");
  assert.equal(stage.model, "parent-model");
  assert.equal(stage.reasoningLevel, "high");

  await harness.behavior.callAgentTool("orchestrate_spawn", { stage: "worker", prompt: "Do it" }, ctx);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].model, "harness-coding");
  assert.equal(spawnCalls[0].reasoningLevel, "medium");

  await assert.rejects(
    harness.behavior.callAgentTool("orchestrate_spawn", { stage: "review", prompt: "x" }, ctx),
    /No role bound/,
  );
  assert.equal(sendCalls.length, 0);
  await harness.lifecycle.dispose();
});

test("orchestrate_config exposes the effective watchdog settings to the Flow settings tab", async () => {
  const { harness } = await setup({ watchdogEnabled: false, maxResumeAttempts: 5 });
  const config = await harness.behavior.callRpc("orchestrate_config");
  assert.deepEqual(config, { watchdogEnabled: false, maxResumeAttempts: 5 });
  await harness.lifecycle.dispose();
});
