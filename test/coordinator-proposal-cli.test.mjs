import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { addProposal, dismissProposal, updateProposal } from "../lib/coordinator.ts";

const sha = (text) => createHash("sha256").update(text).digest("hex");

async function boot() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    sdk: {
      projects: {
        list: async () => [{ id: "p1", name: "Repo" }],
        get: async ({ projectId }) => ({
          id: projectId,
          name: "Repo",
          sources: [{ hostId: "h1", path: "/repo", isDefault: true }],
        }),
      },
      files: {
        read: async ({ path }) => {
          const content = JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [] });
          return { content, contentEncoding: "utf8", sha256: sha(content), path, sizeBytes: content.length };
        },
        write: async ({ path, content }) => ({
          outcome: "written",
          sha256: sha(content),
          sizeBytes: content.length,
        }),
      },
      threads: {
        spawn: async () => makeThreadResponse({ id: "th_coord" }),
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        send: async () => ({}),
        stop: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        getPluginMetadata: async () => ({}),
        updatePluginMetadata: async () => ({}),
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
      { name: "coord", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Coordinate." },
    ],
  });
  await harness.behavior.callRpc("stages_save", { bindings: [{ stage: "coordinator", role: "coord" }] });
  return { harness };
}

test("updateProposal rewrites a pending proposal in place and refuses duplicates or decided ones", () => {
  const now = 1_800_000_000_000;
  const first = addProposal({}, { projectId: "p1", threadId: "th_1", kind: "card", text: "Old text", now });
  const second = addProposal(first.store, { projectId: "p1", threadId: "th_1", kind: "card", text: "Other text", now });
  const edited = updateProposal(second.store, { projectId: "p1", id: first.proposal.id, text: "New text" });
  assert.equal(edited.proposal.id, first.proposal.id);
  assert.equal(edited.proposal.createdAt, first.proposal.createdAt);
  assert.equal(edited.proposal.threadId, "th_1");
  assert.equal(edited.proposal.status, "pending");
  assert.match(edited.proposal.text, /New text/);
  assert.notEqual(edited.proposal.fingerprint, first.proposal.fingerprint);
  assert.throws(
    () => updateProposal(edited.store, { projectId: "p1", id: first.proposal.id, text: "Other text" }),
    /already pending|already matches/,
  );
  const gone = dismissProposal(edited.store, { projectId: "p1", id: first.proposal.id, now: now + 1 });
  assert.equal(gone.proposal.status, "dismissed");
  assert.equal(gone.proposal.decidedAt, now + 1);
  assert.equal(gone.store.p1.filter((item) => item.status === "pending").length, 1);
  assert.throws(() => dismissProposal(gone.store, { projectId: "p1", id: first.proposal.id }), /already dismissed/);
  assert.throws(() => updateProposal(gone.store, { projectId: "p1", id: first.proposal.id, text: "Again" }), /already dismissed/);
  assert.throws(() => dismissProposal(gone.store, { projectId: "p1", id: "cp_missing" }), /was not found/);
});

test("coordinator CLI lists, updates and dismisses its own pending proposals", async () => {
  const { harness } = await boot();
  try {
    const spawned = await harness.behavior.callRpc("coordinator", { projectId: "p1", message: "Check in" });
    const coordCtx = { projectId: "p1", threadId: spawned.threadId, signal: new AbortController().signal };
    const proposed = JSON.parse(
      await harness.behavior.callAgentTool(
        "orchestrate_propose",
        { kind: "card", text: "Old scope", projectId: "p1" },
        coordCtx,
      ),
    );
    const id = proposed.proposal.id;

    const listed = await harness.behavior.runCli(["proposals", "--project", "p1", "--json"], coordCtx);
    assert.equal(listed.exitCode, 0);
    assert.equal(JSON.parse(listed.stdout).length, 1);

    const updated = await harness.behavior.runCli(
      ["proposal-update", id, "--project", "p1", "--title", "New title", "--text", "New scope", "--json"],
      coordCtx,
    );
    assert.equal(updated.exitCode, 0, updated.stderr);
    const edited = JSON.parse(updated.stdout).proposal;
    assert.equal(edited.title, "New title");
    assert.match(edited.text, /New scope/);

    const dismissed = await harness.behavior.runCli(
      ["proposal-dismiss", id, "--project", "p1", "--json"],
      coordCtx,
    );
    assert.equal(dismissed.exitCode, 0, dismissed.stderr);
    assert.equal(JSON.parse(dismissed.stdout).proposal.status, "dismissed");
    const pending = JSON.parse((await harness.behavior.runCli(["proposals", "--project", "p1", "--json"], coordCtx)).stdout);
    assert.equal(pending.length, 0);
    const all = JSON.parse(
      (await harness.behavior.runCli(["proposals", "--project", "p1", "--all", "--json"], coordCtx)).stdout,
    );
    assert.equal(all.length, 1);
    assert.equal(all[0].status, "dismissed");

    const again = await harness.behavior.runCli(["proposal-dismiss", id, "--project", "p1"], coordCtx);
    assert.notEqual(again.exitCode, 0);
    assert.match(again.stderr, /already dismissed/);
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("coordinator CLI still has no way to approve or start work from the coordinator thread", async () => {
  const { harness } = await boot();
  try {
    const spawned = await harness.behavior.callRpc("coordinator", { projectId: "p1", message: "Check in" });
    const coordCtx = { projectId: "p1", threadId: spawned.threadId };
    const approve = await harness.behavior.runCli(["goal-approve", "--project", "p1"], coordCtx);
    assert.notEqual(approve.exitCode, 0);
    assert.match(`${approve.stdout}${approve.stderr}`, /coordinator_human_control|human decision/);
    const proposalApprove = await harness.behavior.runCli(["proposal-approve", "cp_x", "--project", "p1"], coordCtx);
    assert.notEqual(proposalApprove.exitCode, 0, "no CLI subcommand may approve a proposal");
    const goalCreate = await harness.behavior.runCli(["goal", "--project", "p1", "objective"], coordCtx);
    assert.notEqual(goalCreate.exitCode, 0, "the coordinator thread must not start a Goal from the CLI");
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("coordinator_proposal_decide RPC dismiss (the Coordinator dialog path) still succeeds", async () => {
  const { harness } = await boot();
  try {
    const proposed = JSON.parse(
      await harness.behavior.callAgentTool(
        "orchestrate_propose",
        { kind: "card", text: "Old scope", projectId: "p1" },
        { threadId: "th_human", projectId: "p1", signal: new AbortController().signal },
      ),
    );
    const decided = await harness.behavior.callRpc("coordinator_proposal_decide", {
      projectId: "p1",
      id: proposed.proposal.id,
      action: "dismiss",
    });
    assert.equal(decided.proposal.status, "dismissed");
    assert.equal(decided.proposal.resultId, null);
    const all = JSON.parse(
      (await harness.behavior.runCli(["proposals", "--project", "p1", "--all", "--json"], { projectId: "p1" })).stdout,
    );
    assert.equal(all.length, 1);
    assert.equal(all[0].status, "dismissed");
  } finally {
    await harness.lifecycle.dispose();
  }
});
