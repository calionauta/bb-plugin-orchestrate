import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function setup(settings = {}) {
  const sendCalls = [];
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
        spawn: async () => makeThreadResponse({ id: "th_child" }),
        send: async (args) => {
          sendCalls.push(args);
          return {};
        },
        get: async ({ threadId }) => makeThreadResponse({ id: threadId }),
        defaultExecutionOptions: async () => ({
          model: "parent-model",
          reasoningLevel: "high",
          permissionMode: "full",
          serviceTier: "default",
          source: "client/turn/requested",
        }),
      },
      providers: { list: async () => [{ id: "pi" }], models: async () => ({ models: [] }) },
    },
  });
  await plugin(bb);
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await harness.behavior.callRpc("config_save", { values: { ...current, ...settings } });
  return { harness, sendCalls };
}

test("new coordination settings round-trip through config_save and reject out-of-range values", async () => {
  const { harness } = await setup();
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  assert.equal(current.stallScanEnabled, false);
  assert.equal(current.stallMinutes, 20);
  assert.equal(current.stallMaxNudges, 2);
  assert.equal(current.idleSweepEnabled, false);
  assert.equal(current.idleSweepEveryMinutes, 80);
  assert.equal(current.idleSweepIdleMinutes, 30);
  assert.equal(current.idleSweepMaxProposals, 5);

  const saved = await harness.behavior.callRpc("config_save", {
    values: { ...current, stallScanEnabled: true, stallMinutes: 15, idleSweepMaxProposals: 4 },
  });
  assert.equal(saved.values.stallScanEnabled, true);
  assert.equal(saved.values.stallMinutes, 15);
  assert.equal(saved.values.idleSweepMaxProposals, 4);

  await assert.rejects(
    harness.behavior.callRpc("config_save", { values: { ...saved.values, stallMinutes: 0 } }),
  );
  await assert.rejects(
    harness.behavior.callRpc("config_save", { values: { ...saved.values, idleSweepMaxProposals: 21 } }),
  );
  await harness.lifecycle.dispose();
});

test("coordination_tick does nothing while both settings are off and stays empty on a bare host", async () => {
  const { harness, sendCalls } = await setup();
  const tick = await harness.behavior.callRpc("coordination_tick", { now: 1_000_000 });
  assert.deepEqual(tick, { stall: { actions: [] }, sweep: { due: [] } });
  assert.equal(sendCalls.length, 0);

  // Enabled with nothing to watch: still no actions, and the tick is idempotent.
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await harness.behavior.callRpc("config_save", {
    values: { ...current, stallScanEnabled: true, idleSweepEnabled: true },
  });
  const enabled = await harness.behavior.callRpc("coordination_tick", { now: 2_000_000 });
  assert.deepEqual(enabled, { stall: { actions: [] }, sweep: { due: [] } });
  await harness.lifecycle.dispose();
});
