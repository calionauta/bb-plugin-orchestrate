import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, {
  getSyncGuardRuntimeForTests,
  setSyncGuardProbeForTests,
  setSyncGuardSchedulerForTests,
} from "../server.ts";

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

function runHealthyProbe(request) {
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
}

function packet(goalId, cards, extra = {}) {
  return { goalId, cards: cards.map((card) => ({ ui: false, ...card })), ...extra };
}

async function createEnv(options = {}) {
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
    return options.probe === undefined ? runHealthyProbe(request) : options.probe(request);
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
          if (options.writeGate !== undefined) {
            const gate = options.writeGate({ path });
            if (gate !== null && gate !== undefined) await gate;
          }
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
          if (options.sendGate !== undefined) {
            const gate = options.sendGate(args);
            if (gate !== null && gate !== undefined) await gate;
          }
          sendCalls.push(args);
          return {};
        },
        stop: async (args) => {
          if (options.threadsStop !== undefined) await options.threadsStop(args);
          return makeThreadResponse({ id: args.threadId, providerId: "pi" });
        },
        get: async ({ threadId }) => {
          const fallback = () => makeThreadResponse({ id: threadId, providerId: "pi" });
          if (options.threadsGet !== undefined) return options.threadsGet(threadId, fallback);
          return fallback();
        },
        getPluginMetadata: async ({ threadId }) => threadMetadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set }) => {
          const next = { ...(threadMetadata.get(threadId) ?? {}), ...(set ?? {}) };
          threadMetadata.set(threadId, next);
          return next;
        },
      },
      environments: {
        experimental_create: async (args) => ({
          id: "env_sync",
          projectId: args.projectId,
          hostId: args.hostId ?? "h1",
          path: repo,
          branchName: "bb/sync",
          status: "ready",
          heldBy: "user",
        }),
        delete: async () => ({}),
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
          if (options.terminalOutput !== undefined) {
            return options.terminalOutput({ terminalId, entry });
          }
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

test("clear override durably resolves drift across the next check", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");
    assert.ok((await env.runtime.checkScope(goalId)).alert);
    assert.equal(env.sendCalls.length, 1);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1.events.length, 1);

    const cleared = await env.runtime.applyOverride({
      goalId,
      reason: "discard local edit",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");

    const afterClear = await env.runtime.checkScope(goalId);
    assert.equal(afterClear.alert, null);
    assert.equal(afterClear.state, "synced");
    assert.equal(env.sendCalls.length, 1);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1.events.length, 1);
    assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 1);
  } finally {
    env.cleanup();
  }
});

test("clear override keeps the active goal scheduled for later drift alerts", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    const goal = await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/cleared.ts"), "export const cleared = 1;\n");
    assert.ok((await env.runtime.checkScope(goalId)).alert);
    const cleared = await env.runtime.applyOverride({
      goalId,
      reason: "clear existing drift",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");
    writeFileSync(join(env.repo, "src/after-clear.ts"), "export const afterClear = 1;\n");
    const probesBefore = env.probeCalls.length;
    env.harness.behavior.emitThreadEvent("turn.failed", { threadId: goal.currentWorkerThreadId });
    await scheduler.advance(250);
    await waitFor(() => env.probeCalls.length > probesBefore, "event check after clear override");
    await waitFor(() => env.sendCalls.length === 2, "new drift after clear alerts");
    assert.equal(env.runtime.getRecord(goalId).state, "drifted");
    assert.equal(env.sendCalls.length, 2);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("clear override during degraded probe does not re-alert once probe recovers", async () => {
  let probeHealthy = true;
  const env = await createEnv({
    probe: (request) =>
      probeHealthy
        ? runHealthyProbe(request)
        : { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe unavailable" },
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");
    assert.ok((await env.runtime.checkScope(goalId)).alert);
    assert.equal(env.sendCalls.length, 1);

    probeHealthy = false;
    const cleared = await env.runtime.applyOverride({
      goalId,
      reason: "discard while degraded",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");

    probeHealthy = true;
    const afterClear = await env.runtime.checkScope(goalId);
    assert.equal(afterClear.alert, null);
    assert.equal(env.sendCalls.length, 1);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1.events.length, 1);
    assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 1);
  } finally {
    env.cleanup();
  }
});

test("resolve with large drift covers all paths beyond the stored cap", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(join(env.repo, `src/drift-${String(index).padStart(3, "0")}.ts`), "export const drift = 1;\n");
    }
    const first = await env.runtime.checkScope(goalId);
    assert.ok(first.alert);
    assert.equal(first.record.drift.count, 60);
    assert.equal(first.record.drift.paths.length, 50);

    await env.runtime.resolve(goalId, "cleanup large drift");
    assert.equal(env.runtime.getRecord(goalId).state, "resolved");
    const afterResolve = await env.runtime.checkScope(goalId);
    assert.equal(afterResolve.alert, null);
    assert.equal(afterResolve.state, "synced");
  } finally {
    env.cleanup();
  }
});

test("clear override during a degraded probe covers large drift on recovery", async () => {
  let probeHealthy = true;
  const env = await createEnv({
    probe: (request) =>
      probeHealthy
        ? runHealthyProbe(request)
        : { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe unavailable" },
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(join(env.repo, `src/drift-${String(index).padStart(3, "0")}.ts`), "export const drift = 1;\n");
    }
    assert.ok((await env.runtime.checkScope(goalId)).alert);

    probeHealthy = false;
    const cleared = await env.runtime.applyOverride({
      goalId,
      reason: "discard large drift while degraded",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");

    probeHealthy = true;
    assert.equal((await env.runtime.checkScope(goalId)).alert, null);
  } finally {
    env.cleanup();
  }
});

test("clear override on a goal without a sync record does not re-alert", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await env.runtime.prune(goalId);
    assert.equal(env.runtime.getRecord(goalId), null);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");

    const cleared = await env.runtime.applyOverride({
      goalId,
      reason: "clear without prior record",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");

    const afterClear = await env.runtime.checkScope(goalId);
    assert.equal(afterClear.alert, null);
    assert.equal(env.sendCalls.length, 0);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1?.events?.length ?? 0, 0);
  } finally {
    env.cleanup();
  }
});

test("resolve seam durably resolves drift across the next check", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");
    assert.ok((await env.runtime.checkScope(goalId)).alert);
    assert.equal(env.sendCalls.length, 1);

    await env.runtime.resolve(goalId, "cleanup");
    assert.equal(env.runtime.getRecord(goalId).state, "resolved");

    const afterResolve = await env.runtime.checkScope(goalId);
    assert.equal(afterResolve.alert, null);
    assert.equal(afterResolve.state, "synced");
    assert.equal(env.sendCalls.length, 1);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1.events.length, 1);
    assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 1);
  } finally {
    env.cleanup();
  }
});

test("resolve seam during degraded probe still resolves drift", async () => {
  let probeHealthy = true;
  const env = await createEnv({
    probe: (request) =>
      probeHealthy
        ? runHealthyProbe(request)
        : { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe unavailable" },
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");
    assert.ok((await env.runtime.checkScope(goalId)).alert);
    assert.equal(env.sendCalls.length, 1);

    probeHealthy = false;
    await env.runtime.resolve(goalId, "cleanup during degraded probe");
    assert.equal(env.runtime.getRecord(goalId).state, "resolved");

    probeHealthy = true;
    const after = await env.runtime.checkScope(goalId);
    assert.equal(after.alert, null);
    assert.equal(after.state, "synced");
    assert.equal(env.sendCalls.length, 1);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1.events.length, 1);
  } finally {
    env.cleanup();
  }
});

test("resolve seam does not resurrect a record completed during the probe", async () => {
  let completeOnProbe = false;
  let env;
  env = await createEnv({
    probe: (request) => {
      if (completeOnProbe) {
        completeOnProbe = false;
        env.runtime.setGoalStatusForTests(goalId, "complete");
      }
      return runHealthyProbe(request);
    },
  });
  let goalId = "";
  try {
    ({ goalId } = await openGoalWithCards(env));
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");
    assert.ok((await env.runtime.checkScope(goalId)).alert);

    completeOnProbe = true;
    await env.runtime.resolve(goalId, "cleanup");
    assert.equal(env.runtime.getRecord(goalId), null);
  } finally {
    env.cleanup();
  }
});

test("merge baseline supersedes the expected journal so later manual edits alert", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/worker.ts"), "export const w = 1;\n");
    await env.runtime.recordCompletion(goalId, "worker-complete");
    assert.ok(env.runtime.getRecord(goalId).journal.includes("src/worker.ts"));
    git(env.repo, ["add", "src/worker.ts"]);
    git(env.repo, ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "worker"]);
    await env.runtime.captureBaseline(goalId, "merge");
    assert.deepEqual(env.runtime.getRecord(goalId).journal, []);

    writeFileSync(join(env.repo, "src/worker.ts"), "export const w = 2;\n");
    const check = await env.runtime.checkScope(goalId);
    assert.equal(check.state, "drifted");
    assert.ok(check.alert);
    assert.equal(env.sendCalls.length, 1);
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
    assert.ok(record.baseline.overflowPaths?.includes("bulk-200.txt"));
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
    const completed = env.runtime.getRecord(goalId);
    assert.ok(completed.journal.includes("src/worker-201.ts"));
    assert.ok(!completed.journal.some((path) => path.startsWith("bulk-")));
  } finally {
    env.cleanup();
  }
});

test("overflow baseline detects genuinely new drift", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    for (let index = 0; index < 201; index += 1) {
      writeFileSync(join(env.repo, `bulk-${String(index).padStart(3, "0")}.txt`), "bulk\n");
    }
    await env.runtime.captureBaseline(goalId, "overflow-drift");
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/new-drift.ts"), "export const drift = 1;\n");
    const check = await env.runtime.checkScope(goalId);
    assert.ok(check.alert);
    const record = env.runtime.getRecord(goalId);
    assert.ok(record.drift.paths.some((entry) => entry.path === "src/new-drift.ts"));
  } finally {
    env.cleanup();
  }
});

test("unrepresentable overflow baseline recovers once dirty paths shrink", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    for (let index = 0; index < 2205; index += 1) {
      writeFileSync(join(env.repo, `bulk-${String(index).padStart(4, "0")}.txt`), "bulk\n");
    }
    await env.runtime.captureBaseline(goalId, "overflow-too-large");
    const overflowed = env.runtime.getRecord(goalId);
    assert.equal(overflowed.baseline.overflowTooLarge, true);
    assert.equal(overflowed.state, "degraded");
    for (let index = 5; index < 2205; index += 1) {
      rmSync(join(env.repo, `bulk-${String(index).padStart(4, "0")}.txt`));
    }
    const check = await env.runtime.checkScope(goalId);
    const record = env.runtime.getRecord(goalId);
    assert.equal(check.alert, null);
    assert.equal(record.state, "synced", "representable baseline replaces the overflowed baseline");
    assert.equal(record.baseline.overflowTooLarge, false);
    assert.equal(record.baseline.dirtyPaths.length, 5);
    assert.equal(env.sendCalls.length, 0);
  } finally {
    env.cleanup();
  }
});

test("failed worker settle journals its edits without alerting", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    const suspended = await approveGoal(env);
    const workerThread = suspended.currentWorkerThreadId;
    writeFileSync(join(env.repo, "src/failed-worker.ts"), "export const failed = 1;\n");
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "failed",
      thread: makeThreadResponse({ id: workerThread }),
    });
    await waitFor(async () => {
      const goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return (
        goal.cards[0].status === "blocked" &&
        goal.currentWorkerThreadId === null &&
        (env.runtime.getRecord(goalId)?.journal.includes("src/failed-worker.ts") ?? false)
      );
    }, "card a blocked and failed worker edits journaled");
    const record = env.runtime.getRecord(goalId);
    assert.ok(record.journal.includes("src/failed-worker.ts"));
    const settled = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    const card = settled.cards[0];
    assert.equal(card.attempts, 1);
    const failedAttempt = card.attemptsLog?.at(-1);
    assert.equal(failedAttempt?.outcome, "failed");
    assert.equal(typeof failedAttempt?.failureClass, "string");
    assert.match(failedAttempt?.failureNote ?? "", /outcome failed/);
    const check = await env.runtime.checkScope(goalId);
    assert.equal(check.alert, null);
    assert.equal(env.sendCalls.length, 0);
  } finally {
    env.cleanup();
  }
});

test("truncated probe output degrades instead of parsing silently", async () => {
  const marker = "\u0000__ORCHESTRATE_SYNC_GUARD__\u0000";
  const truncatedOutput = `? src/truncated.ts\0${marker}${"a".repeat(40)}\n`;
  const env = await createEnv({
    terminalOutput: async () => ({
      chunks: [{ seq: 1, dataBase64: Buffer.from(truncatedOutput).toString("base64") }],
      nextSeq: 2,
      status: "exited",
      exitCode: 0,
      closeReason: "process-exit",
      truncated: true,
    }),
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    setSyncGuardProbeForTests(null);
    const check = await env.runtime.checkScope(goalId);
    assert.equal(check.state, "degraded");
    assert.match(env.runtime.getRecord(goalId).reason, /truncated/i);
    assert.equal(env.sendCalls.length, 0);
  } finally {
    env.cleanup();
  }
});

test("override on a complete goal does not recreate its sync record", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    assert.ok(env.runtime.getRecord(goalId));
    env.runtime.setGoalStatusForTests(goalId, "complete");
    await assert.rejects(
      env.runtime.applyOverride({ goalId, reason: "late ack", mode: "clear", threadId: "th_board" }),
      /was not found/,
    );
    assert.equal(env.runtime.getRecord(goalId), null);
  } finally {
    env.cleanup();
  }
});

function coordinatorEventCount(env) {
  const queue = env.runtime.getCoordinatorWakeQueue();
  const pending = Object.values(queue.pending ?? {}).reduce(
    (count, entry) => count + (entry?.events?.length ?? 0),
    0,
  );
  const sends = Object.values(queue.sends ?? {}).reduce(
    (count, entries) => count + (Array.isArray(entries) ? entries.length : 0),
    0,
  );
  return pending + sends;
}

function makeFakeSyncScheduler(start = Date.now()) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  const flush = async () => {
    for (let index = 0; index < 8; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const hooks = {
    now: () => now,
    random: () => 0.5,
    setTimer: (fn, ms) => {
      const id = nextId++;
      const entry = { id, at: now + ms, ms, fn, unrefCalled: false };
      timers.set(id, entry);
      return {
        id,
        unref() {
          entry.unrefCalled = true;
        },
      };
    },
    clearTimer: (handle) => {
      if (handle && typeof handle.id === "number") timers.delete(handle.id);
    },
  };
  return {
    hooks,
    timers,
    now: () => now,
    active: () => [...timers.values()],
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.values()]
          .filter((timer) => timer.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (due === undefined) break;
        timers.delete(due.id);
        now = due.at;
        due.fn();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

test("git failure or timeout degrades without alerting", async () => {
  let mode = "healthy";
  const env = await createEnv({
    probe: (request) => {
      if (mode === "healthy") return runHealthyProbe(request);
      if (mode === "throw") throw new Error("probe exploded");
      if (mode === "timeout") {
        return { ok: false, exitCode: 1, output: "", timedOut: true, error: "timed out" };
      }
      return { ok: false, exitCode: 2, output: "", timedOut: false, error: "non-zero exit" };
    },
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/failure-drift.ts"), "export const drift = 1;\n");
    for (const next of ["throw", "timeout", "nonzero"]) {
      mode = next;
      const checked = await env.runtime.checkScope(goalId);
      assert.ok(checked, `check result for ${next}`);
      assert.equal(checked.state, "degraded");
      assert.equal(checked.alert, null);
      assert.equal(env.runtime.getRecord(goalId).state, "degraded");
    }
    assert.equal(env.sendCalls.length, 0);
    const wake = env.runtime.getCoordinatorWakeQueue();
    assert.equal(wake.pending.p1?.events.length ?? 0, 0);
    const syncFeed = env.runtime
      .readFeedEntries("p1")
      .filter((entry) => String(entry.id).startsWith("sync:"));
    assert.equal(syncFeed.length, 0);
  } finally {
    env.cleanup();
  }
});

test("startup reconcile detects pre-existing drift once", async () => {
  const env = await createEnv();
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/preexisting-drift.ts"), "export const pre = 1;\n");
    const firstReload = await env.harness.lifecycle.reload(plugin);
    reloaded = firstReload.harness;
    await waitFor(() => env.sendCalls.length === 1, "startup drift alert");
    assert.match(env.sendCalls[0].input[0].text, /src\/preexisting-drift\.ts/);
    const runtime = getSyncGuardRuntimeForTests();
    assert.equal(runtime.getRecord(goalId).state, "drifted");
    assert.equal(
      runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith(`sync:${goalId}:`)).length,
      1,
    );
    assert.equal(coordinatorEventCount({ runtime }), 1);
    const secondReload = await firstReload.harness.lifecycle.reload(plugin);
    reloaded = secondReload.harness;
    assert.equal(env.sendCalls.length, 1, "second startup reconcile does not duplicate the alert");
    assert.equal(getSyncGuardRuntimeForTests().getRecord(goalId).state, "drifted");
    assert.equal(
      getSyncGuardRuntimeForTests()
        .readFeedEntries("p1")
        .filter((entry) => String(entry.id).startsWith(`sync:${goalId}:`)).length,
      1,
    );
  } finally {
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("reload does not duplicate timers or subscriptions", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  let reloaded = null;
  try {
    await openGoalWithCards(env);
    await approveGoal(env);
    const timersBefore = scheduler.active().length;
    const handlersBefore = env.harness.registrations.threadEventHandlers;
    assert.ok(timersBefore >= 1 && timersBefore <= 2, `sync timers before reload: ${timersBefore}`);
    const reload = await env.harness.lifecycle.reload(plugin);
    reloaded = reload.harness;
    assert.equal(
      scheduler.active().length,
      timersBefore,
      "reload replaces timers instead of stacking new ones",
    );
    assert.deepEqual(reload.harness.registrations.threadEventHandlers, handlersBefore);
    assert.equal(reload.harness.registrations.threadEventHandlers["thread.idle"], 1);
    assert.equal(reload.harness.registrations.threadEventHandlers["turn.failed"], 1);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("thread idle during a slow worker settle waits for the completion journal", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let gate = null;
  let gateHit = false;
  const env = await createEnv({
    writeGate: () => {
      if (gate === null) return null;
      gateHit = true;
      return gate;
    },
  });
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    const goal = await approveGoal(env);
    const workerThread = goal.currentWorkerThreadId;
    writeFileSync(join(env.repo, "src/slow-worker.ts"), "export const slow = 1;\n");
    let release = () => {};
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const emitted = env.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: workerThread, status: "idle" }),
    });
    await waitFor(() => gateHit, "settled completion write gated");
    const probesBefore = env.probeCalls.length;
    await scheduler.advance(250);
    assert.equal(
      env.probeCalls.length,
      probesBefore,
      "no git probe while the worker completion journal is still pending",
    );
    gate = null;
    release();
    await emitted;
    await scheduler.advance(250);
    await waitFor(async () => {
      const current = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return current.cards[0].status === "green";
    }, "card a green");
    assert.equal(env.runtime.getRecord(goalId).state, "synced");
    assert.ok(env.runtime.getRecord(goalId).journal.includes("src/slow-worker.ts"));
    assert.equal(env.sendCalls.length, 0, "no drift alert for legitimate worker edits");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("pausing a goal journals worker edits before the scheduled sync check", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/paused-worker.ts"), "export const paused = 1;\n");
    const before = env.probeCalls.length;
    await env.harness.behavior.callRpc("goal_pause", { projectId: "p1" });
    await scheduler.advance(250);
    await waitFor(() => env.probeCalls.length > before, "scheduled check after pause");
    await waitFor(async () => env.runtime.getRecord(goalId) !== null, "sync record after pause check");
    assert.ok(
      env.runtime.getRecord(goalId).journal.includes("src/paused-worker.ts"),
      "paused worker edits are journaled before the check",
    );
    assert.equal(env.sendCalls.length, 0, "no drift alert on pause");
    assert.equal(env.runtime.getRecord(goalId).state, "synced");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("pausing a goal waits for the worker stop before journaling edits", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let stopGate = null;
  let stopHit = false;
  let releaseStop = () => {};
  const env = await createEnv({
    threadsStop: async () => {
      if (stopGate === null) return;
      const gate = stopGate;
      stopGate = null;
      stopHit = true;
      await gate;
    },
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/paused-gated.ts"), "export const pausedGated = 1;\n");
    const before = env.probeCalls.length;
    stopGate = new Promise((resolve) => {
      releaseStop = resolve;
    });
    const paused = env.harness.behavior.callRpc("goal_pause", { projectId: "p1" });
    await waitFor(() => stopHit, "pause waiting for worker stop");
    await sleep(50);
    assert.equal(env.probeCalls.length, before, "no git probe while pause worker stop is pending");
    releaseStop();
    await paused;
    await scheduler.advance(250);
    await waitFor(() => {
      const record = env.runtime.getRecord(goalId);
      return record !== null && record.journal.includes("src/paused-gated.ts");
    }, "paused worker edits journalled after stop");
    assert.equal(env.sendCalls.length, 0, "no drift alert on pause");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("reload during an in-flight sync probe lets only the new instance alert", async () => {
  let hold = false;
  let held = 0;
  let releaseFirst = () => {};
  let releaseSecond = () => {};
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      return new Promise((resolve) => {
        held += 1;
        const release = () => resolve(runHealthyProbe(request));
        if (held === 1) releaseFirst = release;
        else if (held === 2) releaseSecond = release;
        else release();
      });
    },
  });
  let reloaded = null;
  try {
    await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/reload-drift.ts"), "export const reload = 1;\n");
    hold = true;
    const oldCheck = env.runtime.checkProject("p1");
    await waitFor(() => held === 1, "old instance probe in flight");
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(30);
    releaseFirst();
    await oldCheck;
    await waitFor(() => held === 2, "new instance startup probe");
    assert.equal(env.sendCalls.length, 0, "disposed instance does not alert after its probe resolves");
    releaseSecond();
    const reload = await reloadPromise;
    reloaded = reload.harness;
    await waitFor(() => env.sendCalls.length === 1, "single startup alert");
    assert.equal(env.sendCalls.length, 1);
  } finally {
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("plugin-owned writes do not re-trigger drift", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    const goal = await approveGoal(env);
    await scheduler.advance(250);
    const probesBefore = env.probeCalls.length;
    writeFileSync(
      join(env.repo, "kanvas.json"),
      JSON.stringify({ kanvas: 1, title: "Plugin Owned", groups: [], tasks: [] }, null, 2) + "\n",
    );
    await env.harness.behavior.emitThreadEvent("turn.failed", {
      threadId: goal.currentWorkerThreadId,
    });
    assert.equal(scheduler.active().filter((timer) => timer.ms < 1000).length, 1);
    await scheduler.advance(250);
    await waitFor(() => env.probeCalls.length > probesBefore, "scheduled plugin-owned check");
    await waitFor(() => env.runtime.getRecord(goalId).state !== "degraded", "scheduled check recorded");
    assert.equal(env.sendCalls.length, 0);
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1?.events.length ?? 0, 0);
    assert.equal(
      env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length,
      0,
    );
    assert.equal(env.runtime.getRecord(goalId).state, "synced");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("failed completion probe recovers and absorbs worker edits when healthy", async () => {
  let failing = false;
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/worker-recovery.ts"), "export const recovery = 1;\n");
    failing = true;
    await env.runtime.recordCompletion(goalId, "worker-complete");
    const degraded = env.runtime.getRecord(goalId);
    assert.equal(degraded.state, "degraded");
    assert.equal(degraded.baselineRefreshPending, true);
    failing = false;
    const recovered = await env.runtime.checkScope(goalId);
    assert.equal(recovered.alert, null);
    assert.equal(recovered.state, "synced");
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.baselineRefreshPending, false);
    assert.ok(record.baseline.dirtyPaths.includes("src/worker-recovery.ts"));
    assert.equal(env.sendCalls.length, 0);
  } finally {
    env.cleanup();
  }
});

test("plugin-owned write keeps an active drift fingerprint and ack stable", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/manual.ts"), "export const manual = 1;\n");
    const first = await env.runtime.checkScope(goalId);
    assert.ok(first.alert, "drift alerts");
    const fp = first.fingerprint;
    assert.equal(env.sendCalls.length, 1);

    writeFileSync(
      join(env.repo, "kanvas.json"),
      JSON.stringify({ kanvas: 1, title: "Plugin Owned", groups: [], tasks: [] }, null, 2) + "\n",
    );
    const active = await env.runtime.checkScope(goalId);
    assert.equal(active.alert, null, "plugin-owned write does not re-alert an active drift");
    assert.equal(active.fingerprint, fp, "fingerprint ignores plugin-owned entries");
    assert.equal(env.sendCalls.length, 1);
    assert.equal(env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length, 1);

    const acked = await env.runtime.applyOverride({
      goalId,
      reason: "accepted intentional edit",
      mode: "ack",
      threadId: "th_board",
      fingerprint: fp,
    });
    assert.equal(acked.outcome, "acked");
    writeFileSync(
      join(env.repo, "kanvas.json"),
      JSON.stringify({ kanvas: 1, title: "Plugin Owned Again", groups: [], tasks: [] }, null, 2) + "\n",
    );
    const stillAcked = await env.runtime.checkScope(goalId);
    assert.equal(stillAcked.alert, null, "plugin-owned write does not consume the ack");
    assert.equal(stillAcked.state, "ack");
    assert.equal(env.sendCalls.length, 1);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("reload during alert dispatch still delivers the drift alert once", async () => {
  let gateArmed = false;
  let gateHit = false;
  let releaseGate = () => {};
  const env = await createEnv({
    threadsGet: async (threadId, fallback) => {
      if (!gateArmed) return fallback();
      gateArmed = false;
      gateHit = true;
      await new Promise((resolve) => {
        releaseGate = resolve;
      });
      return makeThreadResponse({ id: threadId, providerId: "pi" });
    },
  });
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await env.runtime.checkScope(goalId);
    gateArmed = true;
    writeFileSync(join(env.repo, "src/reload-alert-drift.ts"), "export const reloadAlert = 1;\n");
    const oldCheck = env.runtime.checkScope(goalId);
    await waitFor(() => gateHit, "alert dispatch waiting for alert thread");
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(30);
    releaseGate();
    await oldCheck;
    const reload = await reloadPromise;
    reloaded = reload.harness;
    await waitFor(() => env.sendCalls.length === 1, "replacement instance delivers the drift alert");
    assert.equal(env.sendCalls.length, 1);
  } finally {
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("sweep defers while a worker thread is actively editing", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let workerThreadId = null;
  const env = await createEnv({
    threadsGet: async (threadId, fallback) =>
      threadId === workerThreadId
        ? makeThreadResponse({ id: threadId, providerId: "pi", status: "active" })
        : fallback(),
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    const goal = await approveGoal(env);
    workerThreadId = goal.currentWorkerThreadId;
    await scheduler.advance(250);
    const probesBefore = env.probeCalls.length;
    writeFileSync(join(env.repo, "src/long-worker.ts"), "export const longWorker = 1;\n");
    await env.runtime.runSweepForTests(scheduler.now() + 61000);
    assert.equal(env.probeCalls.length, probesBefore, "sweep skips an actively edited worker project");
    assert.equal(env.sendCalls.length, 0, "no false drift alert while the worker is active");
    assert.equal(env.runtime.getRecord(goalId).state, "synced");
    workerThreadId = null;
    await env.runtime.runSweepForTests(scheduler.now() + 122000);
    await waitFor(() => env.sendCalls.length === 1, "sweep alerts once the worker is idle");
    assert.equal(env.runtime.getRecord(goalId).state, "drifted");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("event and internal transitions defer checks while a worker is active", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let workerThreadId = null;
  const env = await createEnv({
    threadsGet: async (threadId, fallback) =>
      threadId === workerThreadId
        ? makeThreadResponse({ id: threadId, providerId: "pi", status: "active" })
        : fallback(),
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    const goal = await approveGoal(env);
    workerThreadId = goal.currentWorkerThreadId;
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/event-worker.ts"), "export const eventWorker = 1;\n");
    await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Second sync guard runtime goal",
      originThreadId: "th_board",
    });
    await scheduler.advance(250);
    assert.equal(env.sendCalls.length, 0, "internal transition does not false-alert an active worker");
    assert.equal(env.runtime.getRecord(goalId).state, "synced");
    env.harness.behavior.emitThreadEvent("turn.failed", { threadId: workerThreadId });
    await scheduler.advance(250);
    assert.equal(env.sendCalls.length, 0, "thread event does not false-alert an active worker");
    workerThreadId = null;
    await env.runtime.checkProject("p1");
    await waitFor(() => env.sendCalls.length === 1, "idle worker project check alerts once");
    assert.equal(env.runtime.getRecord(goalId).state, "drifted");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("reload while alert message is in flight does not duplicate the alert", async () => {
  let gateArmed = false;
  let gateHit = false;
  let releaseGate = () => {};
  const env = await createEnv({
    sendGate: () => {
      if (!gateArmed) return null;
      gateArmed = false;
      gateHit = true;
      return new Promise((resolve) => {
        releaseGate = resolve;
      });
    },
  });
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await env.runtime.checkScope(goalId);
    const probesBefore = env.probeCalls.length;
    gateArmed = true;
    writeFileSync(join(env.repo, "src/reload-send-drift.ts"), "export const reloadSend = 1;\n");
    const oldCheck = env.runtime.checkScope(goalId);
    await waitFor(() => gateHit, "alert message waiting in send");
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(30);
    releaseGate();
    await oldCheck;
    const reload = await reloadPromise;
    reloaded = reload.harness;
    await waitFor(() => env.probeCalls.length > probesBefore, "replacement startup probe");
    await sleep(100);
    assert.equal(env.sendCalls.length, 1, "replacement instance does not duplicate the delivered alert");
  } finally {
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("sibling scope in same checkout is deferred while a worker is active", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let workerThreadId = null;
  const env = await createEnv({
    threadsGet: async (threadId, fallback) =>
      threadId === workerThreadId
        ? makeThreadResponse({ id: threadId, providerId: "pi", status: "active" })
        : fallback(),
  });
  try {
    const { goalId: busyGoalId } = await openGoalWithCards(env);
    const running = await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling checkout scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    assert.ok(env.runtime.getRecord(siblingId), "sibling scope tracked before worker edit");
    workerThreadId = running.currentWorkerThreadId;
    writeFileSync(join(env.repo, "src/sibling-active.ts"), "export const siblingActive = 1;\n");
    const probesBefore = env.probeCalls.length;
    env.harness.behavior.emitThreadEvent("turn.failed", { threadId: workerThreadId });
    await scheduler.advance(250);
    assert.equal(env.probeCalls.length, probesBefore, "busy checkout defers every project scope");
    assert.equal(env.sendCalls.length, 0, "sibling scope does not alert on active worker edits");
    assert.equal(env.runtime.getRecord(busyGoalId).state, "synced");
    assert.equal(env.runtime.getRecord(siblingId).state, "synced");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("cross-project scope in same checkout is deferred while another project's worker is active", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let workerThreadId = null;
  const env = await createEnv({
    threadsGet: async (threadId, fallback) =>
      threadId === workerThreadId
        ? makeThreadResponse({ id: threadId, providerId: "pi", status: "active" })
        : fallback(),
  });
  try {
    await openGoalWithCards(env);
    const running = await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p2",
      objective: "Cross-project active worker sibling scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    assert.ok(env.runtime.getRecord(siblingId), "cross-project scope tracked before worker edit");
    workerThreadId = running.currentWorkerThreadId;
    writeFileSync(join(env.repo, "src/cross-project-active.ts"), "export const crossProjectActive = 1;\n");
    const probesBefore = env.probeCalls.length;
    await env.runtime.runSweepForTests(scheduler.now() + 61000);
    assert.equal(env.probeCalls.length, probesBefore, "cross-project busy checkout defers probe");
    assert.equal(env.sendCalls.length, 0, "cross-project sibling does not alert on active worker edits");
    assert.equal(env.runtime.getRecord(siblingId).state, "synced");
    workerThreadId = null;
    await env.runtime.runSweepForTests(scheduler.now() + 122000);
    await waitFor(() => env.sendCalls.length >= 1, "cross-project sibling alerts once worker is idle");
    assert.equal(env.runtime.getRecord(siblingId).state, "drifted");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("in-flight project check does not alert on a pre-merge probe after sibling journal clear", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let hold = false;
  let held = 0;
  let releaseHeld = () => {};
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      hold = false;
      held += 1;
      const stale = runHealthyProbe(request);
      return new Promise((resolve) => {
        releaseHeld = () => resolve(stale);
      });
    },
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    const created = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p2",
      objective: "Sibling awaiting merge clear",
      originThreadId: "th_board",
    });
    const siblingId = created.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await env.runtime.checkProject("p2");
    writeFileSync(
      join(env.repo, "src/sibling-merge-inflight.ts"),
      "export const mergeInflight = 1;\n",
    );
    hold = true;
    const inflight = env.runtime.checkProject("p2");
    await waitFor(() => held === 1, "p2 project check probe in flight");
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    git(env.repo, ["add", "src/sibling-merge-inflight.ts"]);
    git(env.repo, ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "worker"]);
    await env.runtime.captureBaseline(sourceId, "merge");
    assert.equal(
      env.runtime.getRecord(siblingId).journal.includes("src/sibling-merge-inflight.ts"),
      false,
    );
    releaseHeld();
    const results = await inflight;
    assert.equal(env.sendCalls.length, 0, "stale pre-merge probe does not alert");
    assert.equal(env.runtime.getRecord(siblingId).state, "synced");
    assert.equal(results[0].alerted, false);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("sibling scope in same checkout absorbs worker edits on completion", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId: busyGoalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling completion scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/sibling-complete.ts"), "export const siblingComplete = 1;\n");
    await env.runtime.recordCompletion(busyGoalId, "worker-complete");
    await scheduler.advance(250);
    assert.ok(env.runtime.getRecord(siblingId).journal.includes("src/sibling-complete.ts"));
    assert.equal(env.runtime.getRecord(siblingId).state, "synced");
    assert.equal(env.sendCalls.length, 0, "sibling scope does not alert on settled worker edits");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("merge baseline clears sibling journal so later manual edits alert", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling merge scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/sibling-merge.ts"), "export const siblingMerge = 1;\n");
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    assert.ok(env.runtime.getRecord(siblingId).journal.includes("src/sibling-merge.ts"));
    git(env.repo, ["add", "src/sibling-merge.ts"]);
    git(env.repo, ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "worker"]);
    await env.runtime.captureBaseline(sourceId, "merge");
    assert.ok(!env.runtime.getRecord(siblingId).journal.includes("src/sibling-merge.ts"));
    writeFileSync(join(env.repo, "src/sibling-merge.ts"), "export const siblingMerge = 2;\n");
    const check = await env.runtime.checkScope(siblingId);
    assert.equal(check.state, "drifted");
    assert.ok(check.alert);
    assert.equal(env.sendCalls.length, 1);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("failed completion probe propagates worker edits to siblings on recovery", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling recovery scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/sibling-recovery.ts"), "export const siblingRecovery = 1;\n");
    failing = true;
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    const degraded = env.runtime.getRecord(sourceId);
    assert.equal(degraded.state, "degraded");
    assert.equal(degraded.baselineRefreshPending, true);
    failing = false;
    await env.runtime.checkProject("p1");
    assert.equal(env.sendCalls.length, 0, "sibling scope does not alert on recovered worker edits");
    const source = env.runtime.getRecord(sourceId);
    assert.equal(source.baselineRefreshPending, false);
    assert.equal(source.state, "synced");
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "synced");
    assert.ok(sibling.journal.includes("src/sibling-recovery.ts"));
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("completed goal with failed completion probe survives prune and propagates worker edits on recovery", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling completed-source scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(
      join(env.repo, "src/sibling-completed-source.ts"),
      "export const siblingCompletedSource = 1;\n",
    );
    failing = true;
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    assert.equal(env.runtime.getRecord(sourceId).pendingSiblingPropagation, true);
    env.runtime.setGoalStatusForTests(sourceId, "complete");
    await env.runtime.prune(sourceId);
    assert.equal(env.runtime.getRecord(sourceId)?.pendingSiblingPropagation, true);
    failing = false;
    await env.runtime.checkProject("p1");
    assert.equal(env.sendCalls.length, 0, "sibling scope does not alert on recovered worker edits");
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "synced");
    assert.ok(sibling.journal.includes("src/sibling-completed-source.ts"));
    assert.equal(env.runtime.getRecord(sourceId), null, "recovered complete scope is pruned");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("clear override after a failed completion still propagates worker edits to siblings", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling clear recovery scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/sibling-clear-recovery.ts"), "export const siblingClearRecovery = 1;\n");
    failing = true;
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    failing = false;
    const cleared = await env.runtime.applyOverride({
      goalId: sourceId,
      reason: "clear degraded drift",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");
    await env.runtime.checkProject("p1");
    assert.equal(env.sendCalls.length, 0, "sibling scope does not alert on cleared worker edits");
    const source = env.runtime.getRecord(sourceId);
    assert.equal(source.pendingSiblingPropagation, false);
    assert.equal(source.baselineRefreshPending, false);
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "synced");
    assert.ok(sibling.journal.includes("src/sibling-clear-recovery.ts"));
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("clear override after failed completion does not propagate previously cleared drift to siblings", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling cleared drift scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/preexisting-cleared-drift.ts"), "export const preexisting = 1;\n");
    assert.ok((await env.runtime.checkScope(sourceId)).alert, "source scope alerts on pre-existing drift");
    writeFileSync(join(env.repo, "src/worker-after-drift.ts"), "export const workerAfterDrift = 1;\n");
    failing = true;
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    assert.equal(env.runtime.getRecord(sourceId).pendingSiblingPropagation, true);
    failing = false;
    const cleared = await env.runtime.applyOverride({
      goalId: sourceId,
      reason: "clear pre-existing drift",
      mode: "clear",
      threadId: "th_board",
    });
    assert.equal(cleared.state, "resolved");
    await env.runtime.checkProject("p1");
    const source = env.runtime.getRecord(sourceId);
    assert.equal(source.pendingSiblingPropagation, false);
    const sibling = env.runtime.getRecord(siblingId);
    assert.ok(sibling.journal.includes("src/worker-after-drift.ts"));
    assert.ok(!sibling.journal.includes("src/preexisting-cleared-drift.ts"));
    assert.equal(sibling.state, "drifted");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("stop override after failed completion still propagates worker edits to siblings", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling stop recovery scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/sibling-stop-recovery.ts"), "export const siblingStopRecovery = 1;\n");
    failing = true;
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    assert.equal(env.runtime.getRecord(sourceId).pendingSiblingPropagation, true);
    failing = false;
    const stopped = await env.runtime.applyOverride({
      goalId: sourceId,
      reason: "stop after failed completion",
      mode: "stop",
      threadId: "th_board",
    });
    assert.equal(stopped.outcome, "stopped");
    await env.runtime.checkProject("p1");
    const source = env.runtime.getRecord(sourceId);
    assert.equal(source.pendingSiblingPropagation, false);
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "synced");
    assert.ok(sibling.journal.includes("src/sibling-stop-recovery.ts"));
    assert.equal(env.sendCalls.length, 0);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("degraded ack scope absorbs worker edits on recovery without alerting a sibling", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/existing-drift.ts"), "export const existingDrift = 1;\n");
    const initial = await env.runtime.checkScope(sourceId);
    assert.ok(initial.alert);
    const acked = await env.runtime.applyOverride({
      goalId: sourceId,
      reason: "accept existing drift",
      mode: "ack",
      threadId: "th_board",
    });
    assert.equal(acked.state, "ack");
    const alertsBefore = env.sendCalls.length;
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling ack recovery scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/worker-while-acked.ts"), "export const workerWhileAcked = 1;\n");
    failing = true;
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    assert.equal(env.runtime.getRecord(sourceId).state, "degraded");
    failing = false;
    await env.runtime.checkProject("p1");
    assert.equal(env.sendCalls.length, alertsBefore, "recovery does not re-alert or consume the ack");
    const source = env.runtime.getRecord(sourceId);
    assert.equal(source.state, "ack");
    assert.equal(source.ackedFingerprint, acked.fingerprint);
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "synced");
    assert.ok(sibling.journal.includes("src/worker-while-acked.ts"));
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("degraded drifted scope recovery preserves the drift fingerprint and sibling journal", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/existing-drifted.ts"), "export const existingDrifted = 1;\n");
    const initial = await env.runtime.checkScope(sourceId);
    assert.ok(initial.alert);
    const fingerprintBefore = env.runtime.getRecord(sourceId).lastFingerprint;
    const alertsBefore = env.sendCalls.length;
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling drifted recovery scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/worker-while-drifted.ts"), "export const workerWhileDrifted = 1;\n");
    failing = true;
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    assert.equal(env.runtime.getRecord(sourceId).state, "degraded");
    failing = false;
    await env.runtime.checkProject("p1");
    assert.equal(env.sendCalls.length, alertsBefore);
    const source = env.runtime.getRecord(sourceId);
    assert.equal(source.state, "drifted");
    assert.equal(source.lastFingerprint, fingerprintBefore);
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "synced");
    assert.ok(sibling.journal.includes("src/worker-while-drifted.ts"));
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("reload during an in-flight completion probe preserves the worker journal", async () => {
  let hold = false;
  let held = 0;
  let releaseProbe = () => {};
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      return new Promise((resolve) => {
        held += 1;
        releaseProbe = () => resolve(runHealthyProbe(request));
      });
    },
  });
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/reload-complete.ts"), "export const reloadComplete = 1;\n");
    hold = true;
    const completion = env.runtime.recordCompletion(goalId, "worker-complete");
    await waitFor(() => held === 1, "old completion probe in flight");
    hold = false;
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(30);
    releaseProbe();
    await completion;
    const reload = await reloadPromise;
    reloaded = reload.harness;
    const checked = await getSyncGuardRuntimeForTests().checkScope(goalId);
    assert.equal(checked.alert, null);
    assert.equal(env.sendCalls.length, 0);
    assert.ok(getSyncGuardRuntimeForTests().getRecord(goalId).journal.includes("src/reload-complete.ts"));
  } finally {
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("reload during an in-flight baseline capture defers sibling scopes in the same checkout", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let hold = false;
  let held = 0;
  let releaseHeld = () => {};
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      held += 1;
      return new Promise((resolve) => {
        releaseHeld = () => resolve(runHealthyProbe(request));
      });
    },
  });
  let reloaded = null;
  try {
    const sibling = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling reload scope",
      originThreadId: "th_board",
    });
    const siblingId = sibling.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    assert.ok(env.runtime.getRecord(siblingId), "sibling scope tracked before worker edit");
    writeFileSync(join(env.repo, "src/inflight-baseline.ts"), "export const inflightBaseline = 1;\n");
    hold = true;
    const sourceCreation = env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Source baseline scope",
      originThreadId: "th_board",
    });
    await waitFor(() => held === 1, "old baseline probe in flight");
    const probesBeforeReload = env.probeCalls.length;
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(400);
    assert.equal(env.probeCalls.length, probesBeforeReload, "reloaded instance defers probes for the busy checkout");
    assert.equal(env.sendCalls.length, 0, "no drift alert while the old baseline capture is in flight");
    hold = false;
    releaseHeld();
    await sourceCreation.catch(() => {});
    const reload = await reloadPromise;
    reloaded = reload.harness;
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("successful completion preserves an active ack and sibling drift", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/source-drift.ts"), "export const sourceDrift = 1;\n");
    const first = await env.runtime.checkScope(sourceId);
    assert.ok(first.alert);
    const acked = await env.runtime.applyOverride({
      goalId: sourceId,
      reason: "accept source drift",
      mode: "ack",
      threadId: "th_board",
    });
    assert.equal(acked.state, "ack");
    const sourceFp = env.runtime.getRecord(sourceId).lastFingerprint;
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling drift scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/sibling-drift.ts"), "export const siblingDrift = 1;\n");
    const siblingFirst = await env.runtime.checkScope(siblingId);
    assert.ok(siblingFirst.alert);
    const siblingFp = env.runtime.getRecord(siblingId).lastFingerprint;
    const alertsBefore = env.sendCalls.length;
    writeFileSync(join(env.repo, "src/worker-complete.ts"), "export const workerComplete = 1;\n");
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    const source = env.runtime.getRecord(sourceId);
    assert.equal(source.state, "ack");
    assert.equal(source.lastFingerprint, sourceFp);
    assert.equal(source.ackedFingerprint, sourceFp);
    assert.ok(!source.journal.includes("src/source-drift.ts"));
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "drifted");
    assert.equal(sibling.lastFingerprint, siblingFp);
    assert.ok(!sibling.journal.includes("src/sibling-drift.ts"));
    assert.ok(sibling.journal.includes("src/worker-complete.ts"));
    assert.equal(env.sendCalls.length, alertsBefore, "completion does not emit a new alert for active drift");
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("large drift stays intact when a failed completion probe recovers", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    for (let index = 0; index < 60; index += 1) {
      const name = String(index).padStart(2, "0");
      writeFileSync(join(env.repo, `src/large-drift-${name}.ts`), `export const drift${name} = 1;\n`);
    }
    const initial = await env.runtime.checkScope(goalId);
    assert.ok(initial.alert);
    const before = env.runtime.getRecord(goalId);
    assert.equal(before.totalCount, 60);
    assert.equal(before.entries.length, 50);
    const fingerprintBefore = before.lastFingerprint;
    const alertsBefore = env.sendCalls.length;
    failing = true;
    await env.runtime.recordCompletion(goalId, "worker-complete");
    assert.equal(env.runtime.getRecord(goalId).state, "degraded");
    failing = false;
    const recovered = await env.runtime.checkScope(goalId);
    assert.equal(recovered.alert, null);
    const after = env.runtime.getRecord(goalId);
    assert.equal(after.state, "drifted");
    assert.equal(after.totalCount, 60);
    assert.equal(after.lastFingerprint, fingerprintBefore);
    assert.equal(env.sendCalls.length, alertsBefore);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("stopping a goal journals worker edits before a sweep can alert", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  let gate = null;
  let stopGateHit = false;
  const env = await createEnv({
    threadsStop: async () => {
      if (gate === null) return;
      stopGateHit = true;
      await gate;
    },
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/stopped-worker.ts"), "export const stoppedWorker = 1;\n");
    let releaseGate = () => {};
    gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const stopPromise = env.harness.behavior.callRpc("goal_stop", { projectId: "p1" });
    await waitFor(() => stopGateHit, "stop waiting for worker thread stop");
    await env.runtime.runSweepForTests(scheduler.now() + 120000);
    assert.equal(env.sendCalls.length, 0, "sweep during stop does not alert on worker edits");
    gate = null;
    releaseGate();
    await stopPromise;
    await scheduler.advance(500);
    assert.equal(env.sendCalls.length, 0, "no drift alert after the stop check");
    assert.ok(env.runtime.getRecord(goalId).journal.includes("src/stopped-worker.ts"));
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("large acked drift stays acked when a worker completes", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    for (let index = 0; index < 60; index += 1) {
      const name = String(index).padStart(2, "0");
      writeFileSync(join(env.repo, `src/large-ack-source-${name}.ts`), `export const ack${name} = 1;\n`);
    }
    const initial = await env.runtime.checkScope(goalId);
    assert.ok(initial.alert);
    const acked = await env.runtime.applyOverride({
      goalId,
      reason: "accept large source drift",
      mode: "ack",
      threadId: "th_board",
    });
    assert.equal(acked.state, "ack");
    const before = env.runtime.getRecord(goalId);
    const fp = before.lastFingerprint;
    const alertsBefore = env.sendCalls.length;
    const feedBefore = env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length;
    const coordBefore = env.runtime.getCoordinatorWakeQueue().pending.p1?.events?.length ?? 0;
    writeFileSync(join(env.repo, "src/worker-large-source.ts"), "export const workerLargeSource = 1;\n");
    await env.runtime.recordCompletion(goalId, "worker-complete");
    const checked = await env.runtime.checkScope(goalId);
    assert.equal(checked.alert, null);
    const after = env.runtime.getRecord(goalId);
    assert.equal(after.state, "ack");
    assert.equal(after.lastFingerprint, fp);
    assert.equal(after.ackedFingerprint, fp);
    assert.equal(after.totalCount, 60);
    assert.ok(after.journal.includes("src/worker-large-source.ts"));
    assert.equal(env.sendCalls.length, alertsBefore);
    assert.equal(
      env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length,
      feedBefore,
    );
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1?.events?.length ?? 0, coordBefore);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("sibling large acked drift absorbs propagated worker edits", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling large ack scope",
      originThreadId: "th_board",
    });
    const siblingId = second.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    for (let index = 0; index < 60; index += 1) {
      const name = String(index).padStart(2, "0");
      writeFileSync(join(env.repo, `src/shared-large-${name}.ts`), `export const shared${name} = 1;\n`);
    }
    assert.ok((await env.runtime.checkScope(sourceId)).alert);
    await env.runtime.applyOverride({
      goalId: sourceId,
      reason: "accept shared source drift",
      mode: "ack",
      threadId: "th_board",
    });
    assert.ok((await env.runtime.checkScope(siblingId)).alert);
    await env.runtime.applyOverride({
      goalId: siblingId,
      reason: "accept shared sibling drift",
      mode: "ack",
      threadId: "th_board",
    });
    const siblingFp = env.runtime.getRecord(siblingId).lastFingerprint;
    const alertsBefore = env.sendCalls.length;
    const feedBefore = env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length;
    const coordBefore = env.runtime.getCoordinatorWakeQueue().pending.p1?.events?.length ?? 0;
    writeFileSync(join(env.repo, "src/worker-shared-large.ts"), "export const workerSharedLarge = 1;\n");
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    const checked = await env.runtime.checkScope(siblingId);
    assert.equal(checked.alert, null);
    const sibling = env.runtime.getRecord(siblingId);
    assert.equal(sibling.state, "ack");
    assert.equal(sibling.lastFingerprint, siblingFp);
    assert.equal(sibling.ackedFingerprint, siblingFp);
    assert.equal(sibling.totalCount, 60);
    assert.ok(sibling.journal.includes("src/worker-shared-large.ts"));
    assert.equal(env.sendCalls.length, alertsBefore);
    assert.equal(
      env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:")).length,
      feedBefore,
    );
    assert.equal(env.runtime.getCoordinatorWakeQueue().pending.p1?.events?.length ?? 0, coordBefore);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("manual override agent tool records an audited ack", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/tool-drift.ts"), "export const drifted = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    const raw = await env.harness.behavior.callAgentTool(
      "orchestrate_manual_override",
      {
        projectId: "p1",
        goalId,
        mode: "ack",
        reason: "accepted intentional edit",
        paths: ["src/tool-drift.ts"],
      },
      { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
    );
    const result = JSON.parse(raw);
    assert.equal(result.saved, true);
    assert.equal(result.outcome, "acked");
    assert.equal(result.state, "ack");
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "ack");
    assert.equal(record.override.reason, "accepted intentional edit");
    assert.equal(record.override.threadId, "th_board");
    assert.deepEqual(record.override.paths, ["src/tool-drift.ts"]);
    assert.equal(record.override.outcome, "acked");
  } finally {
    env.cleanup();
  }
});

test("per-goal finalize refreshes the sync baseline after committing", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    terminalOutput: async ({ entry }) => {
      const command = entry.command;
      let exitCode = 0;
      let stdout = "ok\n";
      if (command.includes("git ")) {
        const result = spawnSync("sh", ["-c", command], {
          cwd: entry.session.initialCwd,
          encoding: "utf8",
        });
        exitCode = result.status ?? 1;
        stdout = result.stdout ?? "";
      }
      entry.session.exitCode = exitCode;
      return {
        chunks: stdout === "" ? [] : [{ seq: 1, dataBase64: Buffer.from(stdout).toString("base64") }],
        nextSeq: 2,
        status: "exited",
        exitCode,
        closeReason: "process-exit",
        truncated: false,
      };
    },
  });
  try {
    const created = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Per-goal commit refresh",
      originThreadId: "th_board",
      reviewPolicy: "lenses",
      autonomy: "auto",
      gitCommit: "per-goal",
    });
    const goalId = created.goal.id;
    await env.harness.behavior.callAgentTool(
      "orchestrate_goal_packet",
      packet(goalId, [
        { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/worker.ts"] },
      ]),
      { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
    );
    const running = await approveGoal(env);
    const workerId = running.currentWorkerThreadId;
    writeFileSync(join(env.repo, "src/worker.ts"), "export const worker = 1;\n");
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: workerId }),
    });
    await waitFor(async () => {
      const run = (await env.harness.behavior.callRpc("run_get", { runId: goalId })).run;
      return run.cards.some((card) => card.pendingReview !== null && card.pendingReview !== undefined) ? run : null;
    }, "goal review handoff ready");
    const raw = await env.harness.behavior.callAgentTool(
      "orchestrate_run_review",
      {
        runId: goalId,
        taskKey: "a",
        verdict: "passed",
        summary: "Passed.",
        citations: ["src/worker.ts:1"],
        lenses: [
          { lens: "correctness", findings: 0, unverified: [] },
          { lens: "standards", findings: 0, unverified: [] },
        ],
        backlog: [{ lens: "standards", severity: "medium", file: "src/worker.ts", summary: "Follow-up" }],
      },
      { threadId: workerId, projectId: "p1", signal: new AbortController().signal },
    );
    assert.equal(JSON.parse(raw).saved, true);
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: workerId }),
    });
    await waitFor(async () => {
      const goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
      return goal?.status === "awaiting_acceptance" && (goal.git?.commits?.length ?? 0) > 0 ? goal : null;
    }, "goal finalized after per-goal commit");
    await scheduler.advance(0);
    await sleep(20);
    const head = git(env.repo, ["rev-parse", "HEAD"]).trim();
    const record = env.runtime.getRecord(goalId);
    assert.ok(record);
    assert.equal(record.baseline.head, head, "baseline captures the final per-goal commit HEAD");
    assert.equal(record.baseline.dirtyPaths.includes("src/worker.ts"), false);
    assert.equal(record.journal.includes("src/worker.ts"), false);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("reload during an in-flight baseline capture preserves the drift alert", async () => {
  let hold = false;
  let held = 0;
  let releaseFirst = () => {};
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      held += 1;
      if (held === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve(runHealthyProbe(request));
        });
      }
      return runHealthyProbe(request);
    },
  });
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/reload-baseline-a.ts"), "export const reloadBaselineA = 1;\n");
    const first = await env.runtime.checkScope(goalId);
    assert.ok(first.alert, "initial drift alerts");
    writeFileSync(join(env.repo, "src/reload-baseline-b.ts"), "export const reloadBaselineB = 1;\n");
    hold = true;
    const oldBaseline = env.runtime.captureBaseline(goalId, "test");
    await waitFor(() => held === 1, "old baseline probe in flight");
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(30);
    releaseFirst();
    await oldBaseline;
    const reload = await reloadPromise;
    reloaded = reload.harness;
    await getSyncGuardRuntimeForTests().checkProject("p1");
    assert.equal(env.sendCalls.length, 2, "replacement instance alerts for the new drift");
  } finally {
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});


test("reload during an in-flight override persists the ack for the new instance", async () => {
  let hold = false;
  let held = 0;
  let releaseFirst = () => {};
  let releaseSecond = () => {};
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      return new Promise((resolve) => {
        held += 1;
        const release = () => resolve(runHealthyProbe(request));
        if (held === 1) releaseFirst = release;
        else if (held === 2) releaseSecond = release;
        else release();
      });
    },
  });
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/reload-override-drift.ts"), "export const reloadOverride = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    hold = true;
    const overridePromise = env.runtime.applyOverride({
      goalId,
      reason: "persist ack across reload",
      mode: "ack",
      threadId: "th_board",
    });
    await waitFor(() => held === 1, "old override probe in flight");
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(30);
    releaseFirst();
    await overridePromise;
    await waitFor(() => held === 2, "new instance startup probe");
    releaseSecond();
    const reload = await reloadPromise;
    reloaded = reload.harness;
    const record = getSyncGuardRuntimeForTests().getRecord(goalId);
    assert.equal(record.state, "ack");
    assert.equal(record.override.reason, "persist ack across reload");
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("reload during an in-flight resolve persists the resolution for the new instance", async () => {
  let hold = false;
  let held = 0;
  let releaseFirst = () => {};
  let releaseSecond = () => {};
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      return new Promise((resolve) => {
        held += 1;
        const release = () => resolve(runHealthyProbe(request));
        if (held === 1) releaseFirst = release;
        else if (held === 2) releaseSecond = release;
        else release();
      });
    },
  });
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    writeFileSync(join(env.repo, "src/reload-resolve-drift.ts"), "export const reloadResolve = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    hold = true;
    const resolvePromise = env.runtime.resolve(goalId, "cleanup");
    await waitFor(() => held === 1, "old resolve probe in flight");
    const reloadPromise = env.harness.lifecycle.reload(plugin);
    await sleep(30);
    releaseFirst();
    await resolvePromise;
    await waitFor(() => held === 2, "new instance startup probe");
    releaseSecond();
    const reload = await reloadPromise;
    reloaded = reload.harness;
    const record = getSyncGuardRuntimeForTests().getRecord(goalId);
    assert.equal(record.state, "synced");
    assert.equal(record.drift, null);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("sibling in another project on the same checkout absorbs worker edits and clears merged journal", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId: sourceId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    const created = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p2",
      objective: "Cross-project sibling scope",
      originThreadId: "th_board",
    });
    const siblingId = created.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    assert.ok(env.runtime.getRecord(siblingId), "cross-project scope is tracked");
    writeFileSync(join(env.repo, "src/cross-project-sibling.ts"), "export const crossProject = 1;\n");
    await env.runtime.recordCompletion(sourceId, "worker-complete");
    await scheduler.advance(250);
    assert.ok(
      env.runtime.getRecord(siblingId).journal.includes("src/cross-project-sibling.ts"),
      "cross-project sibling records the worker path",
    );
    git(env.repo, ["add", "src/cross-project-sibling.ts"]);
    git(env.repo, ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "worker"]);
    await env.runtime.captureBaseline(sourceId, "merge");
    assert.ok(
      !env.runtime.getRecord(siblingId).journal.includes("src/cross-project-sibling.ts"),
      "merge clears the cross-project sibling journal",
    );
    writeFileSync(join(env.repo, "src/cross-project-sibling.ts"), "export const crossProject = 2;\n");
    const check = await env.runtime.checkScope(siblingId);
    assert.equal(check.state, "drifted");
    assert.ok(check.alert);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("reload during an in-flight baseline retries a new scope after checkout release", async () => {
  let hold = true;
  let held = 0;
  let releaseHeld = () => {};
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) => {
      if (!hold) return runHealthyProbe(request);
      held += 1;
      return new Promise((resolve) => {
        releaseHeld = () => resolve(runHealthyProbe(request));
      });
    },
  });
  let reloaded = null;
  try {
    const oldCreate = env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Old in-flight baseline scope",
      originThreadId: "th_board",
    });
    await waitFor(() => held === 1, "old baseline probe in flight");
    const reload = await env.harness.lifecycle.reload(plugin);
    reloaded = reload.harness;
    const created = await reload.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "New scope during busy checkout",
      originThreadId: "th_board",
    });
    const newId = created.goal.id;
    hold = false;
    releaseHeld();
    await oldCreate.catch(() => {});
    await waitFor(
      () => getSyncGuardRuntimeForTests().getRecord(newId) !== null,
      "new scope baseline retried after checkout release",
    );
    assert.equal(getSyncGuardRuntimeForTests().getRecord(newId).state, "synced");
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("complete per-goal commit clears the sibling journal so later edits alert", async () => {
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    terminalOutput: async ({ entry }) => {
      const command = entry.command;
      let exitCode = 0;
      let stdout = "ok\n";
      if (/(^|\s)git /.test(command)) {
        const result = spawnSync("sh", ["-c", command], {
          cwd: entry.session.initialCwd,
          encoding: "utf8",
        });
        exitCode = result.status ?? 1;
        stdout = result.stdout ?? "";
      }
      entry.session.exitCode = exitCode;
      return {
        chunks: stdout === "" ? [] : [{ seq: 1, dataBase64: Buffer.from(stdout).toString("base64") }],
        nextSeq: 2,
        status: "exited",
        exitCode,
        closeReason: "process-exit",
        truncated: false,
      };
    },
  });
  try {
    const initialHead = git(env.repo, ["rev-parse", "HEAD"]).trim();
    const created = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Complete per-goal commit",
      originThreadId: "th_board",
      gitCommit: "per-goal",
    });
    const goalId = created.goal.id;
    await env.harness.behavior.callAgentTool(
      "orchestrate_goal_packet",
      packet(goalId, [
        { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a", files: ["src/worker.ts"] },
      ]),
      { threadId: created.goal.plannerThreadId, projectId: "p1", signal: new AbortController().signal },
    );
    const running = await approveGoal(env);
    const workerId = running.currentWorkerThreadId;
    await scheduler.advance(250);
    const siblingCreated = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Sibling scope for completed checkout",
      originThreadId: "th_board",
    });
    const siblingId = siblingCreated.goal.id;
    env.runtime.setGoalStatusForTests(siblingId, "planning");
    await scheduler.advance(250);
    assert.ok(env.runtime.getRecord(siblingId), "sibling scope tracked");
    writeFileSync(join(env.repo, "src/worker.ts"), "export const worker = 1;\n");
    env.harness.behavior.emitThreadEvent("experimental_thread.settled", {
      outcome: "completed",
      thread: makeThreadResponse({ id: workerId }),
    });
    await waitFor(async () => {
      if (env.runtime.getRecord(goalId) !== null) return false;
      return git(env.repo, ["rev-parse", "HEAD"]).trim() !== initialHead;
    }, "goal complete after per-goal commit");
    assert.equal(env.runtime.getRecord(goalId), null, "completed scope is pruned");
    assert.equal(
      env.runtime.getRecord(siblingId).journal.includes("src/worker.ts"),
      false,
      "committed worker path is cleared from the sibling journal",
    );
    writeFileSync(join(env.repo, "src/worker.ts"), "export const worker = 2;\n");
    const siblingCheck = await env.runtime.checkScope(siblingId);
    assert.equal(siblingCheck.state, "drifted");
    assert.ok(siblingCheck.alert, "later manual edit of the committed path alerts");
    assert.equal(env.sendCalls.length, 1);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
  }
});

test("startup probe failure does not alert on resumed worker edits", async () => {
  let failing = false;
  const scheduler = makeFakeSyncScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) =>
      failing
        ? { ok: false, exitCode: 1, output: "", timedOut: false, error: "probe failed" }
        : runHealthyProbe(request),
  });
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await scheduler.advance(250);
    failing = true;
    const reload = await env.harness.lifecycle.reload(plugin);
    reloaded = reload.harness;
    const runtime = getSyncGuardRuntimeForTests();
    const degraded = runtime.getRecord(goalId);
    assert.equal(degraded.state, "degraded");
    assert.equal(degraded.baselineRefreshPending, true, "failed startup check leaves a baseline refresh pending");
    failing = false;
    writeFileSync(join(env.repo, "src/resumed-worker.ts"), "export const resumed = 1;\n");
    const checked = await runtime.checkScope(goalId);
    assert.equal(checked.alert, null, "resumed worker edits do not alert");
    assert.equal(runtime.getRecord(goalId).state, "synced");
    assert.equal(env.sendCalls.length, 0);
  } finally {
    setSyncGuardSchedulerForTests(null);
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("override validates reason, project, goal and thread context", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/validate-drift.ts"), "export const validated = 1;\n");
    const drift = await env.runtime.checkScope(goalId);
    assert.equal(drift.state, "drifted");
    const before = env.runtime.getRecord(goalId);
    const ctx = { threadId: "th_board", projectId: "p1", signal: new AbortController().signal };

    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", goalId, reason: "   ", mode: "ack" },
        ctx,
      ),
      /reason|Too small|expected/i,
    );
    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", goalId, mode: "ack" },
        ctx,
      ),
      /reason|Invalid|expected|required/i,
    );
    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p404", goalId, reason: "missing project", mode: "ack" },
        ctx,
      ),
      /Project p404 was not found/,
    );
    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", goalId: "goal-missing", reason: "missing goal", mode: "ack" },
        ctx,
      ),
      /Goal goal-missing was not found/,
    );
    const other = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p2",
      objective: "Other project goal",
    });
    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", goalId: other.goal.id, reason: "wrong project", mode: "ack" },
        ctx,
      ),
      /belongs to project p2/,
    );
    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", goalId, reason: "no thread", mode: "ack" },
        { ...ctx, threadId: "" },
      ),
      /inside a thread/,
    );
    const noThread = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Goal without thread context",
    });
    const unresolved = await env.harness.behavior.runCli(
      [
        "sync-guard",
        "override",
        "--project",
        "p1",
        "--goal",
        noThread.goal.id,
        "--reason",
        "needs a thread",
        "--mode",
        "ack",
        "--json",
      ],
      {},
    );
    assert.notEqual(unresolved.exitCode, 0);
    assert.match(unresolved.stderr, /thread/i);

    const after = env.runtime.getRecord(goalId);
    assert.equal(after.state, "drifted");
    assert.equal(after.override, null);
    assert.equal(after.overrides.length, 0);
    assert.deepEqual(after.drift, before.drift);
    assert.equal(
      env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).includes(":override:")).length,
      0,
    );
    assert.equal(
      (await env.runtime.getCoordinatorWakeQueue()).pending.p1?.events?.filter(
        (event) => event.kind === "manual_override",
      ).length ?? 0,
      0,
    );
  } finally {
    env.cleanup();
  }
});

test("cancel_goal_and_cards requires stop true while running", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    const running = await approveGoal(env);
    writeFileSync(join(env.repo, "src/needs-stop.ts"), "export const stopped = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    const before = env.runtime.getRecord(goalId);
    const feedBefore = env.runtime.readFeedEntries("p1").length;
    const eventsBefore = (await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length;

    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", goalId, reason: "cancel without stop", mode: "cancel_goal_and_cards" },
        { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
      ),
      /stop:true/i,
    );
    const cli = await env.harness.behavior.runCli(
      [
        "sync-guard",
        "override",
        "--project",
        "p1",
        "--goal",
        goalId,
        "--reason",
        "cancel without stop",
        "--mode",
        "cancel_goal_and_cards",
        "--json",
      ],
      { threadId: "th_board" },
    );
    assert.notEqual(cli.exitCode, 0);
    assert.match(cli.stderr, /stop:true/i);

    const after = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    assert.equal(after.id, goalId);
    assert.equal(after.status, running.status);
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "drifted");
    assert.deepEqual(record.drift, before.drift);
    assert.equal(record.override, before.override);
    assert.equal(record.overrides.length, before.overrides.length);
    assert.equal(env.runtime.readFeedEntries("p1").length, feedBefore);
    assert.equal((await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length, eventsBefore);
  } finally {
    env.cleanup();
  }
});

test("cancel_goal_and_cards requires stop true for an awaiting acceptance goal", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/acceptance-drift.ts"), "export const pending = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    env.runtime.setGoalStatusForTests(goalId, "awaiting_acceptance");
    const before = env.runtime.getRecord(goalId);
    const feedBefore = env.runtime.readFeedEntries("p1").length;
    const eventsBefore = (await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length;

    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", goalId, reason: "cancel awaiting acceptance", mode: "cancel_goal_and_cards" },
        { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
      ),
      /stop:true/i,
    );
    const kept = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    assert.equal(kept.id, goalId);
    assert.equal(kept.status, "awaiting_acceptance");
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "drifted");
    assert.deepEqual(record.drift, before.drift);
    assert.equal(record.overrides.length, before.overrides.length);
    assert.equal(env.runtime.readFeedEntries("p1").length, feedBefore);
    assert.equal((await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length, eventsBefore);

    const raw = await env.harness.behavior.callAgentTool(
      "orchestrate_manual_override",
      {
        projectId: "p1",
        goalId,
        reason: "cancel awaiting acceptance",
        mode: "cancel_goal_and_cards",
        stop: true,
      },
      { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
    );
    const result = JSON.parse(raw);
    assert.equal(result.saved, true);
    assert.equal(result.state, "resolved");
    assert.equal(result.stopped, false);
    assert.equal(result.cleared, true);
    assert.equal(result.outcome, "cleared");
    assert.equal((await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal, null);
    const cleared = env.runtime.getRecord(goalId);
    assert.equal(cleared.state, "resolved");
    assert.equal(cleared.override.stopped, false);
    assert.equal(cleared.override.cleared, true);
  } finally {
    env.cleanup();
  }
});

test("override with stop cleans up, writes audit, feed and coordinator event", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env, [
      { key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" },
      { key: "b", title: "Card B", desc: "Do B", deps: ["a"], doneWhen: "check-b" },
    ]);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/stop-drift.ts"), "export const cancelled = 1;\n");
    const drift = await env.runtime.checkScope(goalId);
    assert.equal(drift.state, "drifted");
    const before = env.runtime.getRecord(goalId);
    const fingerprintBefore = before.drift.fingerprint;
    const feedBefore = env.runtime.readFeedEntries("p1").length;
    const eventsBefore = (await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length;

    const raw = await env.harness.behavior.callAgentTool(
      "orchestrate_manual_override",
      {
        projectId: "p1",
        goalId,
        reason: "cancel drifted goal",
        paths: ["src/stop-drift.ts"],
        mode: "cancel_goal_and_cards",
        stop: true,
      },
      { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
    );
    const result = JSON.parse(raw);
    assert.equal(result.saved, true);
    assert.equal(result.mode, "cancel_goal_and_cards");
    assert.equal(result.state, "resolved");
    assert.equal(result.stopped, true);
    assert.equal(result.cleared, true);
    assert.equal(result.outcome, "stopped");
    assert.equal(result.fingerprint, fingerprintBefore);
    assert.equal((await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal, null);

    const record = env.runtime.getRecord(goalId);
    assert.ok(record, "audit record persists after clear");
    assert.equal(record.state, "resolved");
    assert.equal(record.override.mode, "cancel_goal_and_cards");
    assert.equal(record.override.outcome, "stopped");
    assert.equal(record.override.stopped, true);
    assert.equal(record.override.cleared, true);
    assert.equal(record.override.threadId, "th_board");
    assert.equal(record.override.reason, "cancel drifted goal");
    assert.deepEqual(record.override.paths, ["src/stop-drift.ts"]);
    assert.equal(record.override.fingerprint, fingerprintBefore);
    assert.equal(typeof record.override.at, "number");

    const feed = env.runtime.readFeedEntries("p1");
    assert.equal(feed.length, feedBefore + 1);
    const overrideFeed = feed.find((entry) => String(entry.id).includes(":override:"));
    assert.ok(overrideFeed);
    assert.equal(overrideFeed.kind, "card");
    assert.equal(overrideFeed.runId, goalId);
    assert.match(overrideFeed.sentence, /cancel drifted goal/);

    const events = (await env.runtime.getCoordinatorWakeQueue()).pending.p1.events;
    assert.equal(events.length, eventsBefore + 1);
    const overrideEvent = events.find((event) => event.kind === "manual_override");
    assert.ok(overrideEvent);
    assert.equal(overrideEvent.goalId, goalId);
    assert.match(overrideEvent.text, /cancel drifted goal/);
  } finally {
    env.cleanup();
  }
});

test("override tool requires projectId even with thread project context", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/require-project.ts"), "export const required = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    const before = env.runtime.getRecord(goalId);
    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { goalId, reason: "missing project", mode: "ack" },
        { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
      ),
      /projectId|required|invalid/i,
    );
    const after = env.runtime.getRecord(goalId);
    assert.equal(after.state, "drifted");
    assert.equal(after.override, null);
    assert.deepEqual(after.drift, before.drift);
  } finally {
    env.cleanup();
  }
});

test("cancel override audit survives startup reconcile after clear", async () => {
  const env = await createEnv();
  let reloaded = null;
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/cancel-audit.ts"), "export const audit = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    const raw = await env.harness.behavior.callAgentTool(
      "orchestrate_manual_override",
      { projectId: "p1", goalId, reason: "keep cancel audit", mode: "cancel_goal_and_cards", stop: true },
      { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
    );
    assert.equal(JSON.parse(raw).cleared, true);
    const reload = await env.harness.lifecycle.reload(plugin);
    reloaded = reload.harness;
    const record = getSyncGuardRuntimeForTests().getRecord(goalId);
    assert.ok(record, "audit record survives startup reconcile");
    assert.equal(record.override.mode, "cancel_goal_and_cards");
    assert.equal(record.override.reason, "keep cancel audit");
    assert.equal(record.override.stopped, true);
  } finally {
    env.cleanup();
    if (reloaded !== null) await reloaded.lifecycle.dispose().catch(() => {});
  }
});

test("ack override without goalId ignores kept cancel audit records", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/cancel-audit-resolve.ts"), "export const audit = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    const raw = await env.harness.behavior.callAgentTool(
      "orchestrate_manual_override",
      { projectId: "p1", goalId, reason: "keep cancel audit", mode: "cancel_goal_and_cards", stop: true },
      { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
    );
    assert.equal(JSON.parse(raw).cleared, true);
    const recordBefore = env.runtime.getRecord(goalId);
    const feedBefore = env.runtime.readFeedEntries("p1").length;
    const eventsBefore = (await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length;
    writeFileSync(join(env.repo, "src/later-drift.ts"), "export const later = 1;\n");

    await assert.rejects(
      env.harness.behavior.callAgentTool(
        "orchestrate_manual_override",
        { projectId: "p1", reason: "ack with no goal", mode: "ack" },
        { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
      ),
      /No Goal or tracked sync scope was found/,
    );

    const after = env.runtime.getRecord(goalId);
    assert.equal(after.override.mode, "cancel_goal_and_cards");
    assert.equal(after.override.reason, recordBefore.override.reason);
    assert.equal(env.runtime.readFeedEntries("p1").length, feedBefore);
    assert.equal((await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length, eventsBefore);
  } finally {
    env.cleanup();
  }
});

test("sync-guard override CLI matches tool validation and audit", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/cli-drift.ts"), "export const cli = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    const before = env.runtime.getRecord(goalId);
    const ctx = { threadId: "th_cli", projectId: "p1" };

    const blank = await env.harness.behavior.runCli(
      ["sync-guard", "override", "--project", "p1", "--goal", goalId, "--reason", "   ", "--mode", "ack", "--json"],
      ctx,
    );
    assert.notEqual(blank.exitCode, 0);
    assert.match(blank.stderr, /reason/i);
    const unknown = await env.harness.behavior.runCli(
      ["sync-guard", "override", "--project", "p404", "--goal", goalId, "--reason", "why", "--mode", "ack", "--json"],
      ctx,
    );
    assert.notEqual(unknown.exitCode, 0);
    assert.match(unknown.stderr, /not found/i);
    const noStop = await env.harness.behavior.runCli(
      [
        "sync-guard",
        "override",
        "--project",
        "p1",
        "--goal",
        goalId,
        "--reason",
        "cancel without stop",
        "--mode",
        "cancel_goal_and_cards",
        "--json",
      ],
      ctx,
    );
    assert.notEqual(noStop.exitCode, 0);
    assert.match(noStop.stderr, /stop:true/i);
    assert.equal(env.runtime.getRecord(goalId).state, "drifted");
    assert.equal(env.runtime.getRecord(goalId).override, null);

    const feedBefore = env.runtime.readFeedEntries("p1").length;
    const eventsBefore = (await env.runtime.getCoordinatorWakeQueue()).pending.p1.events.length;
    const cliAck = await env.harness.behavior.runCli(
      [
        "sync-guard",
        "override",
        "--project",
        "p1",
        "--goal",
        goalId,
        "--reason",
        "cli accepted",
        "--path",
        "src/cli-drift.ts",
        "--mode",
        "ack",
        "--json",
      ],
      ctx,
    );
    assert.equal(cliAck.exitCode, 0, cliAck.stderr);
    const cliResult = JSON.parse(cliAck.stdout);
    assert.equal(cliResult.saved, true);
    assert.equal(cliResult.mode, "ack");
    assert.equal(cliResult.outcome, "acked");
    assert.equal(cliResult.state, "ack");
    let record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "ack");
    assert.equal(record.override.mode, "ack");
    assert.equal(record.override.outcome, "acked");
    assert.equal(record.override.threadId, "th_cli");
    assert.equal(record.override.reason, "cli accepted");
    assert.deepEqual(record.override.paths, ["src/cli-drift.ts"]);
    assert.equal(record.override.fingerprint, before.drift.fingerprint);
    assert.equal(env.runtime.readFeedEntries("p1").length, feedBefore + 1);
    const eventsAfterCli = (await env.runtime.getCoordinatorWakeQueue()).pending.p1.events;
    assert.equal(eventsAfterCli.length, eventsBefore + 1);
    assert.equal(eventsAfterCli.filter((event) => event.kind === "manual_override").length, 1);

    writeFileSync(join(env.repo, "src/cli-later.ts"), "export const later = 1;\n");
    const later = await env.runtime.checkScope(goalId);
    assert.equal(later.state, "drifted");
    assert.ok(later.alert, "a different later fingerprint alerts again after ack");
    const laterFingerprint = env.runtime.getRecord(goalId).drift.fingerprint;
    assert.notEqual(laterFingerprint, before.drift.fingerprint);

    const toolRaw = await env.harness.behavior.callAgentTool(
      "orchestrate_manual_override",
      { projectId: "p1", goalId, reason: "tool accepted later", mode: "ack" },
      { threadId: "th_tool", projectId: "p1", signal: new AbortController().signal },
    );
    const toolResult = JSON.parse(toolRaw);
    assert.equal(toolResult.saved, true);
    assert.equal(toolResult.mode, "ack");
    assert.equal(toolResult.outcome, "acked");
    assert.equal(toolResult.state, "ack");
    record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "ack");
    assert.equal(record.override.threadId, "th_tool");
    assert.equal(record.override.reason, "tool accepted later");
    assert.equal(record.override.mode, "ack");
    assert.equal(record.override.outcome, "acked");
    assert.equal(record.override.fingerprint, laterFingerprint);

    writeFileSync(join(env.repo, "src/cli-fallback.ts"), "export const fallback = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    const fallbackFingerprint = env.runtime.getRecord(goalId).drift.fingerprint;
    const cliFallback = await env.harness.behavior.runCli(
      ["sync-guard", "override", "--project", "p1", "--reason", "cli fallback ack", "--mode", "ack", "--json"],
      {},
    );
    assert.equal(cliFallback.exitCode, 0, cliFallback.stderr);
    record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "ack");
    assert.equal(record.override.fingerprint, fallbackFingerprint);
    assert.ok(typeof record.override.threadId === "string" && record.override.threadId.length > 0);
  } finally {
    env.cleanup();
  }
});

test("sync-guard status --json and goal-status --json expose sync state", async () => {
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    writeFileSync(join(env.repo, "src/status-drift.ts"), "export const status = 1;\n");
    assert.equal((await env.runtime.checkScope(goalId)).state, "drifted");
    await env.harness.behavior.callAgentTool(
      "orchestrate_manual_override",
      {
        projectId: "p1",
        goalId,
        reason: "status check",
        paths: ["src/status-drift.ts"],
        mode: "ack",
      },
      { threadId: "th_board", projectId: "p1", signal: new AbortController().signal },
    );

    const statusRun = await env.harness.behavior.runCli(
      ["sync-guard", "status", "--project", "p1", "--goal", goalId, "--json"],
      {},
    );
    assert.equal(statusRun.exitCode, 0, statusRun.stderr);
    const summary = JSON.parse(statusRun.stdout);
    assert.equal(summary.state, "ack");
    assert.equal(typeof summary.lastFingerprint, "string");
    assert.ok(summary.lastFingerprint.length > 0);
    assert.ok(summary.drift.paths.includes("src/status-drift.ts"));
    assert.ok(summary.drift.count >= 1);
    assert.equal(typeof summary.drift.detectedAt, "number");
    assert.equal(summary.override.mode, "ack");
    assert.equal(summary.override.reason, "status check");
    assert.ok(summary.override.paths.length <= 50);
    assert.equal(typeof summary.updatedAt, "number");

    const goalStatus = await env.harness.behavior.runCli(["goal-status", "--project", "p1", "--json"], {});
    assert.equal(goalStatus.exitCode, 0, goalStatus.stderr);
    const goalView = JSON.parse(goalStatus.stdout);
    assert.deepEqual(goalView.sync, summary);

    const listRun = await env.harness.behavior.runCli(
      ["sync-guard", "status", "--project", "p1", "--json"],
      {},
    );
    assert.equal(listRun.exitCode, 0, listRun.stderr);
    const list = JSON.parse(listRun.stdout);
    assert.ok(Array.isArray(list));
    const item = list.find((entry) => entry.goalId === goalId);
    assert.ok(item);
    assert.equal(item.state, summary.state);
    assert.equal(item.lastFingerprint, summary.lastFingerprint);
    assert.equal(item.updatedAt, summary.updatedAt);

    const badAction = await env.harness.behavior.runCli(["sync-guard", "bogus", "--project", "p1"], {});
    assert.notEqual(badAction.exitCode, 0);
  } finally {
    env.cleanup();
  }
});
