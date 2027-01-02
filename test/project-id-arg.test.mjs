import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

const PROJECTS = [
  { id: "proj_dz", name: "bb-plugin-orchestrate", kind: "standard" },
  { id: "proj_dupe1", name: "Docs", kind: "standard" },
  { id: "proj_dupe2", name: "docs", kind: "standard" },
];

async function setup(projects = PROJECTS) {
  const listArgs = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    sdk: {
      projects: {
        list: async (args) => {
          listArgs.push(args);
          return projects;
        },
      },
    },
  });
  await plugin(bb);
  listArgs.length = 0;
  return { harness, listArgs };
}

function callTool(harness, name, input, ctx = {}) {
  return harness.behavior.callAgentTool(name, input, {
    threadId: "thr_origin",
    projectId: "proj_ctx",
    signal: new AbortController().signal,
    ...ctx,
  });
}

function parseToolResult(result) {
  return JSON.parse(typeof result === "string" ? result : JSON.stringify(result));
}

test("agent tools accept a project name and resolve it to the project id", async () => {
  const { harness, listArgs } = await setup();
  const byName = parseToolResult(await callTool(harness, "orchestrate_digest", { projectId: "bb-plugin-orchestrate" }));
  assert.equal(byName.projectId, "proj_dz");
  assert.equal(listArgs[0].includePersonal, true);

  const byId = parseToolResult(await callTool(harness, "orchestrate_digest", { projectId: "proj_dz" }));
  assert.equal(byId.projectId, "proj_dz");
});

test("omitting projectId uses the thread's project without listing projects", async () => {
  const { harness, listArgs } = await setup();
  const result = parseToolResult(await callTool(harness, "orchestrate_digest", {}));
  assert.equal(result.projectId, "proj_ctx");
  assert.equal(listArgs.length, 0);
});

test("an unknown project name is rejected with the known projects instead of an SDK 404", async () => {
  const { harness } = await setup();
  await assert.rejects(callTool(harness, "orchestrate_digest", { projectId: "no-such-project" }), (error) => {
    assert.match(error.message, /Project no-such-project was not found/);
    assert.match(error.message, /bb-plugin-orchestrate \(proj_dz\)/);
    assert.match(error.hint ?? "", /omit projectId/);
    return true;
  });
  await assert.rejects(callTool(harness, "orchestrate_digest", { projectId: "no-such-project" }), (error) => {
    assert.equal(error.code, "project_not_found");
    return true;
  });
});

test("an ambiguous project name lists the matching ids and asks for the id", async () => {
  const { harness } = await setup();
  await assert.rejects(callTool(harness, "orchestrate_digest", { projectId: "docs" }), (error) => {
    assert.match(error.message, /matches 2 projects \(proj_dupe1, proj_dupe2\); pass the project id/);
    return true;
  });
});
