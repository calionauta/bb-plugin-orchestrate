import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

function seededGoal(id, status, originThreadId) {
  const now = Date.now();
  return {
    id,
    projectId: "p1",
    location: { hostId: "h1", rootPath: "/repo", path: "/repo/kanvas.json" },
    objective: "Seeded goal",
    doneWhen: "check-done",
    limits: "",
    status,
    error: null,
    createdAt: now,
    updatedAt: now,
    originThreadId,
    plannerThreadId: null,
    plannerFeedback: null,
    planMarkdown: null,
    cards: [],
    protectedFiles: [],
    finalChecks: [],
    currentWorkerThreadId: null,
    origin: { kind: "thread", threadId: originThreadId },
  };
}

async function boot({ seedRuns } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "orchestrate" });
  harness.sdk.stub("threads.updatePluginMetadata", async (args) => ({
    metadata: args.set ?? {},
  }));
  if (seedRuns !== undefined) await bb.storage.kv.set("runs", seedRuns);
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
          id: "style-guide",
          label: "Style guide",
          enabled: true,
          when: "Implementing a feature",
          action: { kind: "prompt", text: "Follow the build rules." },
          mode: "alternative",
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
        ["style-guide"],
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
      executionDirectiveIds: ["style-guide"],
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

test("isolatedWorkspaceOnly env directive waits for a worktree environment", async () => {
  const harness = await boot();
  try {
    let threadState = "shared";
    harness.sdk.stub("threads.getPluginMetadata", async () => ({}));
    harness.sdk.stub("threads.list", async (args) => {
      if (threadState === "error") throw new Error("thread unavailable");
      return [{ id: args.threadIds[0], environmentIsWorktree: threadState === "worktree" }];
    });
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    await harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        executionDirectives: [
          {
            id: "isolated-env",
            label: "Isolated env",
            enabled: true,
            when: "",
            action: { kind: "env", providerId: "pi", env: [{ name: "MODE", value: "build" }] },
            mode: "alternative",
            threshold: null,
            isolatedWorkspaceOnly: true,
          },
        ],
      },
    });
    assert.deepEqual(
      await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_shared" }),
      [],
    );
    threadState = "worktree";
    assert.deepEqual(
      (await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_worktree" })).map(
        (entry) => [entry.name, entry.value],
      ),
      [["MODE", "build"]],
    );
    threadState = "error";
    assert.deepEqual(
      await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_error" }),
      [],
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("alternative env directive applies at plain launch and skips Orchestrate and gate stages", async () => {
  const harness = await boot();
  try {
    harness.sdk.stub("threads.getPluginMetadata", async (args) => {
      if (args.threadId === "thr_error") throw new Error("metadata unavailable");
      return {
        orchestrateStage:
          args.threadId === "thr_worker"
            ? "worker"
            : args.threadId === "thr_plan"
              ? "plan"
              : undefined,
        orchestrateRole: args.threadId === "thr_coord" ? "coordinator" : undefined,
      };
    });
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    await harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        executionDirectives: [
          {
            id: "modulator-build",
            label: "Modulator build",
            enabled: true,
            when: "",
            action: { kind: "env", providerId: "pi", env: [{ name: "MODULATOR_ROLE", value: "build" }] },
            mode: "alternative",
            threshold: null,
          },
        ],
      },
    });
    const plain = await harness.resolveProviderEnv("pi", {
      providerId: "pi",
      threadId: "thr_plain",
    });
    assert.deepEqual(
      plain.map((entry) => [entry.name, entry.value]),
      [["MODULATOR_ROLE", "build"]],
    );
    assert.deepEqual(
      await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_worker" }),
      [],
    );
    assert.deepEqual(
      await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_plan" }),
      [],
    );
    assert.deepEqual(
      await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_coord" }),
      [],
      "role-only Orchestrate threads are not plain threads",
    );
    assert.deepEqual(
      await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_error" }),
      [],
      "metadata failures fail closed",
    );
    const evaluated = await harness.behavior.callRpc("execution_directives_evaluate", {
      text: "implement the feature",
      threadId: "thr_plain",
    });
    assert.equal(evaluated.status, "skipped");
    assert.equal(evaluated.reason, "no-directives");
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("alternative env skips origin threads with active Goals including awaiting acceptance, but not terminal Goals", async () => {
  const harness = await boot({
    seedRuns: {
      "goal-awaiting": seededGoal("goal-awaiting", "awaiting_acceptance", "thr_origin_active"),
      "goal-done": seededGoal("goal-done", "complete", "thr_origin_done"),
    },
  });
  try {
    harness.sdk.stub("threads.getPluginMetadata", async () => ({}));
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    await harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        executionDirectives: [
          {
            id: "modulator-build",
            label: "Modulator build",
            enabled: true,
            when: "",
            action: { kind: "env", providerId: "pi", env: [{ name: "MODULATOR_ROLE", value: "build" }] },
            mode: "alternative",
            threshold: null,
          },
        ],
      },
    });
    assert.deepEqual(
      await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_origin_active" }),
      [],
      "awaiting acceptance is still an active Goal",
    );
    assert.deepEqual(
      (await harness.resolveProviderEnv("pi", { providerId: "pi", threadId: "thr_origin_done" })).map(
        (entry) => [entry.name, entry.value],
      ),
      [["MODULATOR_ROLE", "build"]],
      "terminal Goal origin behaves like a plain thread",
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});
