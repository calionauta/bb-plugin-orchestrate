import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, { getSyncGuardRuntimeForTests, setSyncGuardProbeForTests } from "../server.ts";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label = "condition", timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function git(repo, args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "orchestrate-sync-guard-"));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "kanvas.json"), JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [] }, null, 2) + "\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "init"]);
  return repo;
}

function packet(goalId, cards, extra = {}) {
  return { goalId, cards: cards.map((card) => ({ ui: false, ...card })), ...extra };
}

async function createEnv() {
  const repo = makeRepo();
  const boardPath = join(repo, "kanvas.json");
  const boardText = JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [] }, null, 2) + "\n";
  const files = new Map([[boardPath, boardText]]);
  const sendCalls = [];
  const probeCalls = [];
  const threadMetadata = new Map();
  const terminals = new Map();
  let nextThread = 0;

  setSyncGuardProbeForTests((request) => {
    probeCalls.push(request);
    const result = spawnSync("sh", ["-c", request.command], {
      cwd: request.cwd,
      encoding: "utf8",
      timeout: request.timeoutMs,
    });
    return {
      ok: result.status === 0,
      exitCode: result.status ?? 1,
      output: result.stdout ?? "",
      timedOut: result.error?.code === "ETIMEDOUT",
      error: result.status === 0 ? null : result.error?.message ?? result.stderr ?? "probe failed",
    };
  });

  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    settings: { watchdogEnabled: true, maxResumeAttempts: 2, resumePrompt: "Continue." },
    sdk: {
      projects: {
        list: async () => [{ id: "p1", name: "Repo" }],
        get: async ({ projectId }) => ({
          id: projectId,
          name: `Repo ${projectId}`,
          sources: [{ hostId: "h1", path: repo, isDefault: true }],
        }),
      },
      files: {
        read: async ({ path }) => {
          const content = files.get(path);
          if (content === undefined) throw new Error(`HTTP 404: Path does not exist: ${path}`);
          return { content, contentEncoding: "utf8", sha256: sha(content), path, sizeBytes: content.length };
        },
        write: async ({ path, content, contentEncoding, expectedSha256 }) => {
          const text = contentEncoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
          const current = files.get(path);
          if (expectedSha256 !== undefined && (current === undefined || sha(current) !== expectedSha256)) {
            return { outcome: "conflict" };
          }
          files.set(path, text);
          return { outcome: "written", sha256: sha(text), sizeBytes: text.length };
        },
        remove: async ({ path }) => {
          files.delete(path);
          return { outcome: "removed", path };
        },
        list: async ({ path, limit }) => {
          const prefix = path.endsWith("/") ? path : `${path}/`;
          const all = [...files.keys()]
            .filter((file) => file.startsWith(prefix))
            .sort()
            .map((file) => {
              const nested = file.slice(prefix.length);
              return { name: nested.slice(nested.lastIndexOf("/") + 1), path: nested };
            });
          return { files: all.slice(0, limit ?? all.length), truncated: all.length > (limit ?? all.length) };
        },
      },
      threads: {
        list: async () => [{ id: "th_board" }],
        spawn: async (args) => {
          const id = `th_${++nextThread}`;
          if (args.pluginMetadata !== undefined) threadMetadata.set(id, { ...args.pluginMetadata });
          return makeThreadResponse({ id, providerId: "pi" });
        },
        send: async (args) => {
          sendCalls.push(args);
          return {};
        },
        stop: async (args) => makeThreadResponse({ id: args.threadId, providerId: "pi" }),
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        getPluginMetadata: async ({ threadId }) => threadMetadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }) => {
          const next = { ...(threadMetadata.get(threadId) ?? {}), ...(set ?? {}) };
          threadMetadata.set(threadId, next);
          return next;
        },
      },
      providers: {
        list: async () => [{ id: "pi" }],
        models: async () => ({ models: [{ model: "harness-coding", isDefault: true, defaultReasoningEffort: "medium" }] }),
      },
      system: { config: async () => ({ primaryHostId: "h1" }) },
      terminals: {
        create: async ({ start, scope, title }) => {
          const session = {
            id: `term_${terminals.size + 1}`,
            status: "exited",
            exitCode: 0,
            closeReason: "process-exit",
            cols: 200,
            rows: 50,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            hostId: scope.hostId,
            initialCwd: scope.cwd,
            threadId: null,
            environmentId: null,
            lastUserInputAt: null,
            title: title ?? "",
          };
          terminals.set(session.id, { session, command: start.command });
          return session;
        },
        get: async ({ terminalId }) => terminals.get(terminalId).session,
        output: async ({ terminalId }) => {
          const entry = terminals.get(terminalId);
          return {
            chunks: [{ seq: 1, dataBase64: Buffer.from("ok").toString("base64") }],
            nextSeq: 2,
            status: entry.session.status,
            exitCode: entry.session.exitCode,
            closeReason: entry.session.closeReason,
            truncated: false,
          };
        },
        close: async ({ terminalId }) => {
          terminals.delete(terminalId);
          return {};
        },
      },
    },
  });
  await plugin(bb);
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await harness.behavior.callRpc("config_save", {
    values: {
      ...current,
      reviewMode: "full",
      freshWorkerContext: false,
      goalReviewPolicy: "commands-only",
      coordinatorWakeEnabled: true,
      coordinatorWakeCoalesceMinutes: 0,
    },
  });
  await harness.behavior.callRpc("roles_save", {
    roles: [
      { name: "plan", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Plan it." },
      { name: "worker", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Work it." },
    ],
  });
  await harness.behavior.callRpc("stages_save", {
    bindings: [
      { stage: "plan", role: "plan" },
      { stage: "worker", role: "worker" },
    ],
  });
  return {
    repo,
    boardPath,
    files,
    harness,
    sendCalls,
    probeCalls,
    runtime: getSyncGuardRuntimeForTests(),
    cleanup: () => {
      setSyncGuardProbeForTests(null);
      try {
        getSyncGuardRuntimeForTests().closeBoardWatchersForTests();
      } catch {}
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

async function openGoalWithCards(env, cards = [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }], extra = {}) {
  const created = await env.harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Sync guard runtime goal",
    originThreadId: "th_board",
  });
  const goalId = created.goal.id;
  const planner = created.goal.plannerThreadId;
  await env.harness.behavior.callAgentTool(
    "orchestrate_goal_packet",
    packet(goalId, cards, extra),
    { threadId: planner, projectId: "p1", signal: new AbortController().signal },
  );
  return { goalId, planner };
}

async function approveGoal(env) {
  const current = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
  await env.harness.behavior.callRpc("goal_approve", {
    projectId: "p1",
    planVersion: current.planVersion,
    planGeneration: current.planGeneration,
  });
  await waitFor(async () => {
    const goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    return (
      goal?.cards.some((card) => card.status === "running") &&
      typeof goal?.currentWorkerThreadId === "string" &&
      !goal.currentWorkerThreadId.startsWith("starting:")
    );
  }, "worker card running");
  return (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
}

test("manual edit on active goal alerts once (message, coordinator, feed)", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");

    const stale = await env.runtime.applyOverride({
      goalId,
      reason: "stale fingerprint attempt",
      mode: "ack",
      threadId: "th_board",
      fingerprint: "stale-fingerprint",
    });
    assert.equal(stale.outcome, "noop");

    const first = await env.runtime.checkScope(goalId);
    assert.equal(first.state, "drifted");
    assert.ok(first.alert, "first check alerts");
    assert.equal(env.sendCalls.length, 1);
    assert.match(env.sendCalls[0].input[0].text, /run Goal/);
    assert.match(env.sendCalls[0].input[0].text, /bb orchestrate goal-clear/);
    assert.match(env.sendCalls[0].input[0].text, /orchestrate_manual_override/);
    assert.match(env.sendCalls[0].input[0].text, /src\/manual\.ts/);
    assert.match(env.sendCalls[0].threadId, /^th_/);

    const wakeQueue = env.runtime.getCoordinatorWakeQueue();
    assert.equal(wakeQueue.pending.p1.events.length, 1);
    assert.equal(wakeQueue.pending.p1.events[0].kind, "drift_detected");

    const feed = env.runtime.readFeedEntries("p1");
    const syncEntries = feed.filter((entry) => String(entry.id).startsWith(`sync:${goalId}:`));
    assert.equal(syncEntries.length, 1);
    assert.equal(syncEntries[0].kind, "card");
    assert.equal(syncEntries[0].runId, goalId);
    assert.equal(syncEntries[0].hasScreenshot, false);
    assert.match(syncEntries[0].sentence, /src\/manual\.ts/);

    const again = await env.runtime.checkScope(goalId);
    assert.equal(again.alert, null);
    assert.equal(env.sendCalls.length, 1);
    assert.equal((await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length, 1);
    assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 1);
    assert.equal(env.runtime.listRecords("p1").length, 1);
  } finally {
    env.cleanup();
  }
});

test("expected worker or plugin-owned write does not alert", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    const suspended = await approveGoal(env);
    const workerThread = suspended.currentWorkerThreadId;
    writeFileSync(join(env.repo, "src/worker.ts"), "export const w = 1;\n");
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: workerThread }),
    });
    await waitFor(async () => {
      const goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return goal.cards[0].status === "green" && goal.cards[1].status === "running";
    }, "card a green and card b running");
    const record = env.runtime.getRecord(goalId);
    assert.ok(record.journal.includes("src/worker.ts"));

    writeFileSync(join(env.repo, "kanvas.json"), JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [{ id: "X-1" }] }) + "\n");
    const check = await env.runtime.checkScope(goalId);
    assert.equal(check.alert, null);
    assert.equal(env.sendCalls.filter((call) => /Sync Guard/i.test(call.input?.[0]?.text ?? "")).length, 0);
    assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 0);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1?.events?.length ?? 0, 0);
  } finally {
    env.cleanup();
  }
});

test("orphan goal with pending cards alerts once", async () => {
  for (const status of ["cancelled", "failed", "blocked", "paused"]) {
    const env = await createEnv();
    try {
      const { goalId } = await openGoalWithCards(env);
      await approveGoal(env);
      env.runtime.setGoalStatusForTests(goalId, status);
      writeFileSync(join(env.repo, "src/orphan.ts"), `export const ${status} = 1;\n`);

      const first = await env.runtime.checkScope(goalId);
      assert.equal(first.state, "drifted", `${status} classifies drift`);
      assert.ok(first.alert, `${status} alerts once`);
      assert.equal(env.sendCalls.length, 1, `${status} sends one message`);
      assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 1);

      const second = await env.runtime.checkScope(goalId);
      assert.equal(second.alert, null, `${status} repeated fingerprint writes nothing`);
      assert.equal(env.sendCalls.length, 1, `${status} no duplicate message`);
      assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 1);
    } finally {
      env.cleanup();
    }
  }
});

test("cleanup or override resolves drift", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");
    assert.ok((await env.runtime.checkScope(goalId)).alert);

    const acked = await env.runtime.applyOverride({
      goalId,
      reason: "known local edit",
      mode: "ack",
      threadId: "th_board",
    });
    assert.equal(acked.outcome, "acked");
    assert.equal(acked.state, "ack");
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);
    assert.equal(env.sendCalls.length, 1);

    await assert.rejects(
      env.runtime.applyOverride({ goalId, reason: "bad", mode: "ack", threadId: "x".repeat(129) }),
      /at most 128 characters/,
    );
    await assert.rejects(
      env.runtime.applyOverride({ goalId, reason: "bad", mode: "ack", threadId: "th_board", fingerprint: "f".repeat(129) }),
      /at most 128 characters/,
    );

    const cleared = await env.runtime.applyOverride({
      goalId,
      reason: "discard local edit",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");
    assert.equal(cleared.sync.drift, null);
    assert.equal(env.runtime.getRecord(goalId).journal.length, 0);

    await env.harness.behavior.callRpc("goal_stop", { projectId: "p1" });
    await env.harness.behavior.callRpc("goal_clear", { projectId: "p1" });
    assert.equal(env.runtime.getRecord(goalId), null);
  } finally {
    env.cleanup();
  }
});

test("internal goal and card transitions capture baseline and trigger a check", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    const createdRecord = env.runtime.getRecord(goalId);
    assert.equal(createdRecord.baseline.head, git(env.repo, ["rev-parse", "HEAD"]).trim());
    assert.match(env.probeCalls[0].command, /^GIT_OPTIONAL_LOCKS=0 git status --porcelain=v2 -z --untracked-files=normal && /);
    assert.match(env.probeCalls[0].command, /git rev-parse HEAD$/);
    assert.equal(env.probeCalls[0].timeoutMs, 2000);
    assert.deepEqual(createdRecord.baseline.dirtyPaths, []);

    writeFileSync(join(env.repo, "pre-existing.txt"), "before approval\n");
    const goal = await approveGoal(env);
    const startRecord = env.runtime.getRecord(goalId);
    assert.ok(startRecord.baseline.dirtyPaths.includes("pre-existing.txt"));
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);

    writeFileSync(join(env.repo, "src/card.ts"), "export const card = 1;\n");
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: goal.currentWorkerThreadId }),
    });
    await waitFor(async () => {
      const current = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return current.cards[0].status === "green" && current.cards[1].status === "running";
    }, "card a complete and card b running");
    const completionRecord = env.runtime.getRecord(goalId);
    assert.ok(completionRecord.journal.includes("src/card.ts"));
    assert.ok(completionRecord.baseline.dirtyPaths.includes("src/card.ts"));

    writeFileSync(join(env.repo, "src/after.ts"), "export const after = 1;\n");
    const checked = await env.runtime.checkScope(goalId);
    assert.ok(checked.alert);
    assert.equal(env.sendCalls.length, 1);

    setSyncGuardProbeForTests(() => ({ ok: false, timedOut: true, error: "timeout" }));
    await env.runtime.captureBaseline(goalId, "probe-failure");
    const degraded = env.runtime.getRecord(goalId);
    assert.equal(degraded.state, "degraded");
    assert.match(degraded.reason, /probe/i);
  } finally {
    env.cleanup();
  }
});

test("baseline and expected journal cover over 50 paths up to 200", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    for (let index = 0; index < 50; index += 1) {
      writeFileSync(join(env.repo, `preexisting-${String(index).padStart(3, "0")}.txt`), "pre\n");
    }
    await env.runtime.captureBaseline(goalId, "boundary-50");
    assert.equal(env.runtime.getRecord(goalId).baseline.dirtyPaths.length, 50);
    writeFileSync(join(env.repo, "preexisting-050.txt"), "pre\n");
    await env.runtime.captureBaseline(goalId, "boundary-51");
    assert.equal(env.runtime.getRecord(goalId).baseline.dirtyPaths.length, 51);

    await approveGoal(env);
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);

    const workerPaths = [];
    for (let index = 0; index < 200; index += 1) {
      const path = `worker-${String(index).padStart(3, "0")}.txt`;
      workerPaths.push(path);
      writeFileSync(join(env.repo, path), "worker\n");
    }
    const goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: goal.currentWorkerThreadId }),
    });
    await waitFor(async () => {
      const current = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return current.cards[0].status === "green" && current.cards[1].status === "running";
    }, "card a green for journal boundary");
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.journal.length, 200);
    for (const path of workerPaths) assert.ok(record.journal.includes(path), `journal includes ${path}`);
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);
  } finally {
    env.cleanup();
  }
});

test("long repo paths match baseline and journal", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    const dirs = ["d".repeat(150), "e".repeat(150), "f".repeat(150), "j".repeat(150)];
    const longRel = `${dirs.join("/")}/baseline.txt`;
    mkdirSync(join(env.repo, ...dirs), { recursive: true });
    writeFileSync(join(env.repo, longRel), "long\n");
    git(env.repo, ["add", longRel]);
    git(env.repo, ["commit", "-qm", "track long path"]);
    writeFileSync(join(env.repo, longRel), "long changed\n");
    await approveGoal(env);
    const record = env.runtime.getRecord(goalId);
    assert.ok(record.baseline.dirtyPaths.includes(longRel.slice(0, 512)), JSON.stringify(record.baseline));
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);

    const workerDirs = [`g`.repeat(150), `h`.repeat(150), `i`.repeat(150), `k`.repeat(150)];
    const workerRel = `${workerDirs.join("/")}/worker.txt`;
    mkdirSync(join(env.repo, ...workerDirs), { recursive: true });
    writeFileSync(join(env.repo, workerRel), "worker\n");
    git(env.repo, ["add", workerRel]);
    git(env.repo, ["commit", "-qm", "track worker long path"]);
    writeFileSync(join(env.repo, workerRel), "worker changed\n");
    const goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: goal.currentWorkerThreadId }),
    });
    await waitFor(async () => {
      const current = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return current.cards[0].status === "green" && current.cards[1].status === "running";
    }, "card green for long path journal");
    const completed = env.runtime.getRecord(goalId);
    assert.ok(completed.journal.includes(workerRel.slice(0, 512)));
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);
  } finally {
    env.cleanup();
  }
});

test("internal goal and card transitions trigger a check without manual checkScope", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "synced");
    assert.ok(record.lastFingerprint !== null, "start transition observed and persisted fingerprint");
    assert.ok(record.baseline !== null, "start transition captured baseline");
  } finally {
    env.cleanup();
  }
});

test("planning goal without origin alerts its planner thread", async () => {
  const env = await createEnv();
  try {
    const created = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Planning goal alerts before approval",
    });
    const goalId = created.goal.id;
    const goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    assert.equal(goal.status, "planning");
    assert.ok(goal.plannerThreadId);
    writeFileSync(join(env.repo, "src/manual-planning.ts"), "export const manual = 1;\n");
    const check = await env.runtime.checkScope(goalId);
    assert.ok(check.alert, "planning goal drift alerts");
    assert.equal(env.sendCalls.length, 1);
    assert.equal(env.sendCalls[0].threadId, goal.plannerThreadId);
    assert.match(env.sendCalls[0].input[0].text, /src\/manual-planning\.ts/);
  } finally {
    env.cleanup();
  }
});

test("201 baseline dirty paths do not false-alert", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    for (let index = 0; index < 201; index += 1) {
      writeFileSync(join(env.repo, `bulk-${String(index).padStart(3, "0")}.txt`), "bulk\n");
    }
    await env.runtime.captureBaseline(goalId, "boundary-201");
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.baseline.dirtyPaths.length, 200);
    assert.ok(record.baseline.overflowFilter !== null);
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);

    const goal = await approveGoal(env);
    writeFileSync(join(env.repo, "src/worker-201.ts"), "export const w = 1;\n");
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: goal.currentWorkerThreadId }),
    });
    await waitFor(async () => {
      const current = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return current.cards[0].status === "green";
    }, "card green with 201 baseline paths");
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);
    assert.equal(env.sendCalls.length, 0);
  } finally {
    env.cleanup();
  }
});
