import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function boot() {
  const { bb, harness } = createFakePluginHost({ pluginId: "orchestrate" });
  await plugin(bb);
  return harness;
}

async function saveDirectiveAction(harness, action) {
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  const directive = current.executionDirectives[0] ?? {
    id: "env-check",
    label: "Env check",
    enabled: true,
    when: "build tasks",
    action: { kind: "prompt", text: "start" },
    mode: "complement",
    threshold: null,
  };
  return harness.behavior.callRpc("config_save", {
    values: {
      ...current,
      executionDirectives: [{ ...directive, action }],
    },
  });
}

test("config_save accepts multiple env vars and rejects invalid or unsupported directive actions", async () => {
  const harness = await boot();
  try {
    const action = {
      kind: "env",
      providerId: "pi",
      env: [
        { name: "MODULATOR_ROLE", value: "build" },
        { name: "MODULATOR_MODE", value: "strict" },
      ],
    };
    const saved = await saveDirectiveAction(harness, action);
    assert.deepEqual(saved.values.executionDirectives[0].action, action);

    await assert.rejects(
      saveDirectiveAction(harness, {
        kind: "env",
        providerId: "pi",
        env: [{ name: "", value: "build" }],
      }),
      /environment name must be uppercase/,
    );
    await assert.rejects(
      saveDirectiveAction(harness, {
        kind: "env",
        providerId: "pi",
        env: [
          { name: "MODULATOR_ROLE", value: "build" },
          { name: "MODULATOR_ROLE", value: "strict" },
        ],
      }),
      /duplicate environment variable "MODULATOR_ROLE"/,
    );
    await assert.rejects(
      saveDirectiveAction(harness, {
        kind: "args",
        providerId: "pi",
        args: ["--modulator-role=build"],
      }),
      /requires bb support/,
    );
    await assert.rejects(
      saveDirectiveAction(harness, {
        kind: "setup",
        command: "source .venv/bin/activate",
      }),
      /requires bb support/,
    );
    const after = (await harness.behavior.callRpc("config_get", null)).values;
    assert.deepEqual(after.executionDirectives[0].action, action);
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("mode is required and env actions can omit the prompt match condition", async () => {
  const harness = await boot();
  try {
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    const base = {
      id: "plain-env",
      label: "Plain env",
      enabled: true,
      when: "",
      action: { kind: "env", providerId: "pi", env: [{ name: "MODE", value: "build" }] },
      threshold: null,
    };
    const saved = await harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        executionDirectives: [{ ...base, mode: "alternative" }],
      },
    });
    assert.equal(saved.values.executionDirectives[0].mode, "alternative");
    assert.equal(saved.values.executionDirectives[0].when, "");
    await assert.rejects(
      harness.behavior.callRpc("config_save", {
        values: { ...current, executionDirectives: [{ ...base, mode: "bogus" }] },
      }),
      /rpc input validation failed/i,
    );
    await assert.rejects(
      harness.behavior.callRpc("config_save", {
        values: {
          ...current,
          executionDirectives: [
            {
              id: "prompt",
              label: "Prompt",
              enabled: true,
              when: " ",
              action: { kind: "prompt", text: "Do it." },
              mode: "always",
              threshold: null,
            },
          ],
        },
      }),
      /match condition cannot be empty/,
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("env directives reject overlapping duplicates and non-env isolated restrictions", async () => {
  const harness = await boot();
  try {
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    const env = (id, mode, isolatedWorkspaceOnly = false) => ({
      id,
      label: `Env ${id}`,
      enabled: true,
      when: "",
      action: { kind: "env", providerId: "pi", env: [{ name: "MODE", value: "build" }] },
      mode,
      threshold: null,
      isolatedWorkspaceOnly,
    });
    const split = await harness.behavior.callRpc("config_save", {
      values: { ...current, executionDirectives: [env("plain", "alternative"), env("worker", "complement")] },
    });
    assert.equal(split.values.executionDirectives.length, 2);
    await assert.rejects(
      harness.behavior.callRpc("config_save", {
        values: { ...current, executionDirectives: [env("both", "always"), env("plain", "alternative")] },
      }),
      /overlapping modes/,
    );
    await assert.rejects(
      harness.behavior.callRpc("config_save", {
        values: {
          ...current,
          executionDirectives: [
            {
              id: "prompt",
              label: "Prompt",
              enabled: true,
              when: "edits",
              action: { kind: "prompt", text: "Do it." },
              mode: "always",
              threshold: null,
              isolatedWorkspaceOnly: true,
            },
          ],
        },
      }),
      /applies only to environment directives/,
    );
    const switched = await harness.behavior.callRpc("config_save", {
      values: {
        ...current,
        executionDirectives: [
          {
            id: "prompt",
            label: "Prompt",
            enabled: true,
            when: "edits",
            action: { kind: "prompt", text: "Do it." },
            mode: "always",
            threshold: null,
            isolatedWorkspaceOnly: false,
          },
        ],
      },
    });
    assert.equal(switched.values.executionDirectives[0].isolatedWorkspaceOnly, undefined);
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
    const view = await harness.behavior.callRpc("execution_directives_config", null);
    assert.equal(view.plainThread[0].isolatedWorkspaceOnly, true);
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("prompt prelude action saves and normalizes legacy text", async () => {
  const harness = await boot();
  try {
    const saved = await saveDirectiveAction(harness, {
      kind: "prompt",
      text: "Write a failing test before changing code.",
    });
    assert.deepEqual(saved.values.executionDirectives[0].action, {
      kind: "prompt",
      text: "Write a failing test before changing code.",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});
