import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function boot() {
  const { bb, harness } = createFakePluginHost({ pluginId: "orchestrate" });
  await plugin(bb);
  return harness;
}

test("rules_save persists typed project rules per project and rejects invalid input", async () => {
  const harness = await boot();
  try {
    assert.deepEqual((await harness.behavior.callRpc("rules_get", { projectId: "p1" })).rules, []);
    const constraint = {
      id: "r1",
      type: "constraint",
      label: "Docs",
      text: "Update README when flags change",
      scope: { kind: "always" },
      enabled: true,
      createdAt: 1,
    };
    const check = {
      id: "r2",
      type: "check",
      label: "Types",
      command: "npm run typecheck",
      scope: { kind: "files", prefix: "src" },
      enabled: true,
      createdAt: 2,
    };
    const saved = await harness.behavior.callRpc("rules_save", { projectId: "p1", rules: [constraint, check] });
    assert.equal(saved.rules.length, 2);
    const got = await harness.behavior.callRpc("rules_get", { projectId: "p1" });
    assert.deepEqual(got.rules, saved.rules);
    assert.deepEqual((await harness.behavior.callRpc("rules_get", { projectId: "p2" })).rules, []);

    await assert.rejects(
      harness.behavior.callRpc("rules_save", { projectId: "p1", rules: [{ ...constraint, text: "" }] }),
      /Constraint text/,
    );
    await assert.rejects(
      harness.behavior.callRpc("rules_save", {
        projectId: "p1",
        rules: [constraint, { ...constraint }],
      }),
      /Duplicate rule id/,
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("prompts_export and prompts_import round-trip customized prompt overrides", async () => {
  const harness = await boot();
  try {
    const current = (await harness.behavior.callRpc("config_get", null)).values;
    assert.deepEqual((await harness.behavior.callRpc("prompts_export", null)).overrides, {});

    await harness.behavior.callRpc("config_save", {
      values: { ...current, planPrompt: "custom plan", definitionOfDone: "custom dod" },
    });
    const exported = await harness.behavior.callRpc("prompts_export", null);
    assert.deepEqual(exported.overrides, { definitionOfDone: "custom dod", planPrompt: "custom plan" });

    const imported = await harness.behavior.callRpc("prompts_import", {
      overrides: { shapePrompt: "custom shape" },
    });
    assert.equal(imported.applied, 1);
    const after = (await harness.behavior.callRpc("config_get", null)).values;
    assert.equal(after.shapePrompt, "custom shape");
    assert.equal(after.planPrompt, "custom plan");

    await assert.rejects(
      harness.behavior.callRpc("prompts_import", { overrides: { notAKey: "x" } }),
      /Unknown prompt key/,
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("rules-export and rules-import round-trip rules through a JSON file", async () => {
  const harness = await boot();
  const dir = mkdtempSync(join(tmpdir(), "orchestrate-rules-"));
  const file = join(dir, "rules.json");
  try {
    const rules = [
      {
        id: "r1",
        type: "constraint",
        label: "Docs",
        text: "Update README when flags change",
        scope: { kind: "always" },
        enabled: true,
        createdAt: 1,
      },
      {
        id: "r2",
        type: "check",
        label: "Types",
        command: "npm run typecheck",
        scope: { kind: "files", prefix: "src" },
        enabled: true,
        createdAt: 2,
      },
    ];
    await harness.behavior.callRpc("rules_save", { projectId: "p1", rules });
    const exported = await harness.behavior.runCli(["rules-export", "--project", "p1", "--file", file]);
    assert.equal(exported.exitCode, 0, exported.stderr);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).rules.length, 2);

    await harness.behavior.callRpc("rules_save", { projectId: "p1", rules: [] });
    const imported = await harness.behavior.runCli(["rules-import", "--project", "p1", "--file", file, "--json"]);
    assert.equal(imported.exitCode, 0, imported.stderr);
    assert.equal(JSON.parse(imported.stdout).rules.length, 2);
    const after = (await harness.behavior.callRpc("rules_get", { projectId: "p1" })).rules;
    assert.equal(after.length, 2);
    assert.equal(after[0].text, "Update README when flags change");
    assert.equal(after[1].command, "npm run typecheck");

    writeFileSync(file, JSON.stringify({ rules: [rules[0], rules[0]] }), "utf8");
    const duplicate = await harness.behavior.runCli(["rules-import", "--project", "p1", "--file", file]);
    assert.equal(duplicate.exitCode, 1);
    assert.match(duplicate.stderr, /Duplicate rule id/);

    writeFileSync(file, "not json", "utf8");
    const invalid = await harness.behavior.runCli(["rules-import", "--project", "p1", "--file", file]);
    assert.equal(invalid.exitCode, 1);
    assert.match(invalid.stderr, /not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await harness.lifecycle.dispose();
  }
});

test("rules CLI commands add, list and remove rules", async () => {
  const harness = await boot();
  try {
    const added = await harness.behavior.runCli([
      "rule-add",
      "--type",
      "constraint",
      "--label",
      "Docs",
      "--text",
      "Update README",
      "--project",
      "p1",
      "--json",
    ]);
    assert.equal(added.exitCode, 0, added.stderr);
    const addedJson = JSON.parse(added.stdout);
    assert.equal(addedJson.type, "constraint");
    const id = addedJson.id;

    const listed = await harness.behavior.runCli(["rules", "--project", "p1", "--json"]);
    assert.equal(listed.exitCode, 0, listed.stderr);
    assert.equal(JSON.parse(listed.stdout).rules[0].text, "Update README");

    const removed = await harness.behavior.runCli(["rule-remove", id, "--project", "p1", "--json"]);
    assert.equal(removed.exitCode, 0, removed.stderr);
    assert.deepEqual(JSON.parse(removed.stdout), { removed: id, rules: 0 });
  } finally {
    await harness.lifecycle.dispose();
  }
});
