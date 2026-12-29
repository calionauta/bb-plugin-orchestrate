import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function boot() {
  const { bb, harness } = createFakePluginHost({ pluginId: "orchestrate" });
  harness.sdk.stub("threads.updatePluginMetadata", async (args) => ({
    metadata: args.set ?? {},
  }));
  await plugin(bb);
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await harness.behavior.callRpc("config_save", {
    values: {
      ...current,
      decisionBaseUrl: "https://decision.test/v1",
      decisionModel: "test-model",
      decisionThreshold: 0.7,
      executionDirectives: [
        {
          id: "modulator-build",
          label: "Modulator build",
          enabled: true,
          when: "Implementing a feature",
          action: { kind: "env", providerId: "pi", env: [{ name: "MODULATOR_ROLE", value: "build" }] },
          scopes: { plainThread: true, orchestrateExecution: false },
          threshold: null,
        },
      ],
    },
    apiKey: "test-key",
  });
  return harness;
}

function withDecisionAnswer(choice, run) {
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const answers = Object.fromEntries(
      Object.keys(body.questions).map((key) => [
        key,
        { type: "choice", choice, confidence: 0.9, probabilities: { [choice]: 0.9 } },
      ]),
    );
    return new Response(JSON.stringify({ answers }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return Promise.resolve()
    .then(run)
    .finally(() => {
      globalThis.fetch = original;
    });
}

test("plain directive metadata clears when a later message no longer matches", async () => {
  const harness = await boot();
  try {
    const dispatch = harness.registrations.hooks["message.dispatch"];
    const threadId = "thr_plain";
    const projectId = "project-1";

    await withDecisionAnswer("apply", async () => {
      const evaluated = await harness.behavior.callRpc("execution_directives_evaluate", {
        text: "implement the feature",
        threadId,
        projectId,
      });
      assert.deepEqual(
        evaluated.matches.map((match) => match.id),
        ["modulator-build"],
      );
      const result = await dispatch(
        makeMessageDispatchHookContext({
          initiator: "user",
          thread: { id: threadId },
          project: { id: projectId },
          input: { text: "implement the feature" },
        }),
      );
      assert.deepEqual(result, { action: "proceed" });
    });
    assert.deepEqual(harness.sdk.callsTo("threads.updatePluginMetadata")[0][0].set, {
      executionDirectiveIds: ["modulator-build"],
    });

    await withDecisionAnswer("skip", async () => {
      const evaluated = await harness.behavior.callRpc("execution_directives_evaluate", {
        text: "explain this code",
        threadId,
        projectId,
      });
      assert.equal(evaluated.status, "ok");
      assert.equal(evaluated.matches.length, 0);
      const result = await dispatch(
        makeMessageDispatchHookContext({
          initiator: "user",
          thread: { id: threadId },
          project: { id: projectId },
          input: { text: "explain this code" },
        }),
      );
      assert.deepEqual(result, { action: "proceed" });
    });
    const calls = harness.sdk.callsTo("threads.updatePluginMetadata");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1][0].set, { executionDirectiveIds: [] });
  } finally {
    await harness.lifecycle.dispose();
  }
});
