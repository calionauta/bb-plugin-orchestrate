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
const tick = () => new Promise((resolve) => setImmediate(resolve));
const flushTicks = async (count = 8) => {
  for (let index = 0; index < count; index += 1) await tick();
};

async function waitFor(check, label = "condition", attempts = 2000) {
  for (let index = 0; index < attempts; index += 1) {
    const value = await check();
    if (value) return value;
    await tick();
  }
  throw new Error(`timed out waiting for ${label}`);
}

function git(repo, args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "orchestrate-sync-bench-"));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(
    join(repo, "kanvas.json"),
    JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [] }, null, 2) + "\n",
  );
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

function makeFakeScheduler(start = Date.now()) {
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

async function createEnv(options = {}) {
  const repo = makeRepo();
  const boardPath = join(repo, "kanvas.json");
  const boardText = JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [] }, null, 2) + "\n";
  const files = new Map([[boardPath, boardText]]);
  const sendCalls = [];
  const probeCalls = [];
  const fileReads = [];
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
          fileReads.push(path);
          const content = files.get(path);
          if (content === undefined) throw new Error(`HTTP 404: Path does not exist: ${path}`);
          return { content, contentEncoding: "utf8", sha256: sha(content), path, sizeBytes: content.length };
        },
        write: async ({ path, content, contentEncoding, expectedSha256 }) => {
          const text =
            contentEncoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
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
        models: async () => ({
          models: [{ model: "harness-coding", isDefault: true, defaultReasoningEffort: "medium" }],
        }),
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
    bb,
    harness,
    sendCalls,
    probeCalls,
    fileReads,
    runtime: getSyncGuardRuntimeForTests(),
    cleanup: () => {
      setSyncGuardProbeForTests(null);
      void harness.lifecycle.dispose().catch(() => {});
      try {
        getSyncGuardRuntimeForTests().closeBoardWatchersForTests();
      } catch {}
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

async function openGoalWithCards(
  env,
  cards = [{ key: "a", title: "Card A", desc: "Do A", deps: [], doneWhen: "check-a" }],
  extra = {},
) {
  const created = await env.harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Sync guard bench goal",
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

function syncFeed(env) {
  return env.runtime.readFeedEntries("p1").filter((entry) => String(entry.id).startsWith("sync:"));
}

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

async function flushPendingCheck(env, scheduler) {
  const before = env.probeCalls.length;
  await scheduler.advance(250);
  await waitFor(() => env.probeCalls.length >= before + 1, "pending coalesced check probe");
  await flushTicks(20);
}

test("idle installs no sync-guard timers and runs zero git checks", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    assert.equal(scheduler.active().length, 0);
    assert.equal(env.probeCalls.length, 0);
    const thread = makeThreadResponse({ id: "th_untracked", projectId: "p_untracked" });
    for (const event of ["thread.idle", "thread.failed", "thread.archived", "thread.deleted"]) {
      await env.harness.behavior.emitThreadEvent(event, { thread });
    }
    await env.harness.behavior.emitThreadEvent("turn.failed", { threadId: "th_untracked" });
    assert.equal(scheduler.active().length, 0, "untracked events install no sync timers");
    assert.equal(env.probeCalls.length, 0, "untracked events run no git probes");
    await scheduler.advance(120_000);
    assert.equal(env.probeCalls.length, 0, "idle clock advance runs no git probes");
    assert.equal(scheduler.active().length, 0);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("event burst triggers one check and one alert", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    await openGoalWithCards(env);
    const goal = await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    const sweepTimer = scheduler.active().find((timer) => timer.ms >= 60_000 && timer.ms <= 75_000);
    assert.ok(sweepTimer, "one sweep timer exists");
    assert.equal(sweepTimer.unrefCalled, true, "sweep timer is unref'd");
    const probesBefore = env.probeCalls.length;
    writeFileSync(join(env.repo, "src/burst.ts"), "export const burst = 1;\n");
    for (let index = 0; index < 15; index += 1) {
      await env.harness.behavior.emitThreadEvent("turn.failed", {
        threadId: goal.currentWorkerThreadId,
      });
    }
    assert.equal(
      scheduler.active().filter((timer) => timer.ms < 1000).length,
      1,
      "burst collapses to one coalesced project timer",
    );
    await scheduler.advance(250);
    await waitFor(() => env.probeCalls.length === probesBefore + 1, "single burst probe");
    await waitFor(() => env.sendCalls.length === 1, "single burst alert");
    assert.equal(env.probeCalls.length, probesBefore + 1, "burst runs exactly one git probe");
    assert.equal(env.sendCalls.length, 1, "burst sends exactly one alert");
    assert.equal(coordinatorEventCount(env), 1);
    assert.equal(syncFeed(env).length, 1);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("checks are single-flight and duplicate fingerprints write nothing", async () => {
  let held = null;
  let slowNext = false;
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) => {
      if (!slowNext) return runHealthyProbe(request);
      slowNext = false;
      return new Promise((resolve) => {
        held = () => resolve(runHealthyProbe(request));
      });
    },
  });
  try {
    const { goalId } = await openGoalWithCards(env);
    const goal = await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    writeFileSync(join(env.repo, "src/single.ts"), "export const single = 1;\n");
    const probesBefore = env.probeCalls.length;
    slowNext = true;
    const threadId = goal.currentWorkerThreadId;
    await env.harness.behavior.emitThreadEvent("turn.failed", { threadId });
    await scheduler.advance(250);
    await waitFor(() => held !== null, "slow probe started");
    assert.equal(env.probeCalls.length, probesBefore + 1);
    for (let index = 0; index < 5; index += 1) {
      await env.harness.behavior.emitThreadEvent("turn.failed", { threadId });
    }
    await scheduler.advance(250);
    assert.equal(
      env.probeCalls.length,
      probesBefore + 1,
      "events during an in-flight check do not start a second probe",
    );
    held();
    held = null;
    await waitFor(() => env.sendCalls.length === 1, "first alert");
    await waitFor(() => syncFeed(env).length === 1, "first feed entry");
    const recordAfterAlert = env.runtime.getRecord(goalId);
    const fingerprint = recordAfterAlert.lastFingerprint;
    await scheduler.advance(250);
    await waitFor(() => env.probeCalls.length >= probesBefore + 2, "follow-up duplicate check probe");
    await flushTicks(8);
    const snapshotBefore = JSON.stringify(env.runtime.getRecord(goalId));
    const db = env.bb.storage.database();
    db.exec("CREATE TABLE goal_sync_write_probe (n INTEGER)");
    db.exec(
      "CREATE TRIGGER goal_sync_write_probe_upd AFTER UPDATE ON goal_sync BEGIN INSERT INTO goal_sync_write_probe (n) VALUES (1); END",
    );
    const duplicate = await env.runtime.checkScope(goalId);
    assert.equal(duplicate.alert, null, "duplicate fingerprint alerts nothing");
    assert.equal(env.sendCalls.length, 1);
    assert.equal(coordinatorEventCount(env), 1);
    assert.equal(syncFeed(env).length, 1);
    assert.equal(env.runtime.getRecord(goalId).lastFingerprint, fingerprint);
    assert.equal(
      JSON.stringify(env.runtime.getRecord(goalId)),
      snapshotBefore,
      "duplicate check writes nothing",
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM goal_sync_write_probe").get().n,
      0,
      "duplicate check does not rewrite the goal_sync row",
    );
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("active sweep is bounded to one per 60s per project", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    writeFileSync(join(env.repo, "src/sweep.ts"), "export const sweep = 1;\n");
    const probesBefore = env.probeCalls.length;
    const base = scheduler.now();
    await env.runtime.runSweepForTests(base);
    await waitFor(() => env.probeCalls.length === probesBefore + 1, "first sweep probe");
    assert.equal(env.sendCalls.length, 1);
    await env.runtime.runSweepForTests(base + 30_000);
    await env.runtime.runSweepForTests(base + 59_999);
    assert.equal(env.probeCalls.length, probesBefore + 1, "no sweep probe inside the 60s window");
    await env.runtime.runSweepForTests(base + 60_000);
    await waitFor(() => env.probeCalls.length === probesBefore + 2, "second sweep probe after 60s");
    assert.equal(env.sendCalls.length, 1, "same fingerprint does not re-alert");
    assert.equal(env.runtime.getRecord(goalId).state, "drifted");
    const sweepTimers = scheduler.active().filter((timer) => timer.ms >= 60_000 && timer.ms <= 75_000);
    assert.equal(sweepTimers.length, 1, "one global sweep timer");
    assert.equal(sweepTimers[0].unrefCalled, true);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("goal_sync record contains no content or diffs and stores at most 50 paths", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(
        join(env.repo, `src/drift-${String(index).padStart(2, "0")}.ts`),
        `export const drift${index} = "SECRET_FILE_CONTENT";\n`,
      );
    }
    const checked = await env.runtime.checkScope(goalId);
    assert.ok(checked.alert);
    const record = env.runtime.getRecord(goalId);
    assert.equal(record.state, "drifted");
    assert.ok(record.entries.length <= 50);
    assert.equal(record.entries.length, 50);
    assert.equal(record.totalCount, 60);
    assert.equal(record.drift.paths.length, 50);
    assert.equal(record.drift.count, 60);
    const serialized = JSON.stringify(record);
    assert.doesNotMatch(serialized, /SECRET_FILE_CONTENT/);
    assert.equal(Object.hasOwn(record, "content"), false);
    assert.equal(Object.hasOwn(record, "diff"), false);
    assert.equal(/"diff"\s*:/.test(serialized), false);
    assert.ok(serialized.length < 30_000, `record stays compact (${serialized.length} bytes)`);
    const overridden = await env.runtime.applyOverride({
      goalId,
      reason: "r".repeat(900),
      mode: "ack",
      threadId: "th_board",
      paths: Array.from({ length: 60 }, (_, index) => `override-${index}.ts`),
    });
    assert.equal(overridden.outcome, "acked");
    const stored = env.runtime.getRecord(goalId).override;
    assert.ok(stored.reason.length <= 500);
    assert.ok(stored.paths.length <= 50);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("pruning removes cleared, archived and expired scopes", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const cleared = await openGoalWithCards(env);
    assert.ok(env.runtime.getRecord(cleared.goalId));
    await env.harness.behavior.callRpc("goal_stop", { projectId: "p1" });
    await env.harness.behavior.callRpc("goal_clear", { projectId: "p1" });
    assert.equal(env.runtime.getRecord(cleared.goalId), null);

    const archived = await openGoalWithCards(env);
    assert.ok(env.runtime.getRecord(archived.goalId));
    await env.harness.behavior.callRpc("goal_stop", { projectId: "p1" });
    await env.harness.behavior.callRpc("goal_archive", { projectId: "p1", runId: archived.goalId });
    assert.equal(env.runtime.getRecord(archived.goalId), null);

    const expired = await openGoalWithCards(env);
    assert.ok(env.runtime.getRecord(expired.goalId));
    env.runtime.setGoalStatusForTests(expired.goalId, "cancelled");
    await env.runtime.checkScope(expired.goalId);
    assert.ok(env.runtime.getRecord(expired.goalId).orphanedAt !== null);
    await env.runtime.runSweepForTests(scheduler.now() + 24 * 60 * 60 * 1000 + 60_000);
    assert.equal(env.runtime.getRecord(expired.goalId), null);
    await env.harness.behavior.callRpc("goal_clear", { projectId: "p1" });

    const completed = await openGoalWithCards(env);
    assert.ok(env.runtime.getRecord(completed.goalId));
    env.runtime.setGoalStatusForTests(completed.goalId, "complete");
    await env.runtime.runSweepForTests(scheduler.now() + 24 * 60 * 60 * 1000 + 120_000);
    assert.equal(env.runtime.getRecord(completed.goalId), null);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("each check issues one bounded git probe with a 2s timeout and no per-file reads", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(
        join(env.repo, `src/probe-${String(index).padStart(2, "0")}.ts`),
        `export const probe${index} = 1;\n`,
      );
    }
    env.probeCalls.length = 0;
    const readsBefore = env.fileReads.length;
    const startedAt = performance.now();
    await env.runtime.checkScope(goalId);
    const elapsed = performance.now() - startedAt;
    assert.equal(env.probeCalls.length, 1, "exactly one bounded git probe per check");
    assert.equal(env.fileReads.length, readsBefore, "no per-file reads during a check");
    const probe = env.probeCalls[0];
    assert.match(probe.command, /status --porcelain=v2 -z --untracked-files=normal/);
    assert.match(probe.command, /rev-parse HEAD/);
    assert.equal(probe.timeoutMs, 2000);
    assert.doesNotMatch(probe.command, /\bgit (diff|show|cat-file)\b/);
    assert.ok(elapsed < 2000, `in-process check overhead stays fast (${elapsed.toFixed(1)}ms)`);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("one project check probes once and alerts once across multiple scopes", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const first = await openGoalWithCards(env);
    const goal = await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Second tracked scope",
      originThreadId: "th_board",
    });
    const secondId = second.goal.id;
    env.runtime.setGoalStatusForTests(secondId, "planning");
    await flushPendingCheck(env, scheduler);
    writeFileSync(join(env.repo, "src/multi-scope.ts"), "export const multi = 1;\n");
    const probesBefore = env.probeCalls.length;
    for (let index = 0; index < 5; index += 1) {
      await env.harness.behavior.emitThreadEvent("turn.failed", {
        threadId: goal.currentWorkerThreadId,
      });
    }
    await scheduler.advance(250);
    await waitFor(() => env.probeCalls.length > probesBefore, "multi-scope project probe");
    await flushTicks(20);
    assert.equal(env.probeCalls.length, probesBefore + 1, "one git probe per project check");
    assert.equal(env.sendCalls.length, 1, "one alert per project check");
    assert.equal(coordinatorEventCount(env), 1);
    assert.equal(syncFeed(env).length, 1);
    assert.equal(env.runtime.getRecord(first.goalId).state, "drifted");
    assert.equal(env.runtime.getRecord(secondId).state, "drifted");
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("suppressed per-project alert stays silent and unwritten on the next sweep", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    await openGoalWithCards(env);
    const goal = await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    const second = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Second tracked scope",
      originThreadId: "th_board",
    });
    const secondId = second.goal.id;
    env.runtime.setGoalStatusForTests(secondId, "planning");
    await flushPendingCheck(env, scheduler);
    writeFileSync(join(env.repo, "src/suppressed.ts"), "export const suppressed = 1;\n");
    await env.harness.behavior.emitThreadEvent("turn.failed", {
      threadId: goal.currentWorkerThreadId,
    });
    await scheduler.advance(250);
    await waitFor(() => env.sendCalls.length === 1, "first project alert");
    await flushTicks(20);
    assert.equal(env.runtime.getRecord(secondId).state, "drifted");
    const recordBefore = JSON.stringify(env.runtime.getRecord(secondId));
    const probesBefore = env.probeCalls.length;
    const sweepAt = scheduler.now() + 60_000;
    await env.runtime.runSweepForTests(sweepAt);
    await waitFor(() => env.probeCalls.length > probesBefore, "sweep probe");
    await flushTicks(20);
    assert.equal(env.sendCalls.length, 1, "suppressed scope does not alert again on the same fingerprint");
    assert.equal(coordinatorEventCount(env), 1);
    assert.equal(syncFeed(env).length, 1);
    assert.equal(JSON.stringify(env.runtime.getRecord(secondId)), recordBefore, "duplicate fingerprint writes nothing");
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("sweep clears a pending event timer instead of probing twice", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    const { goalId } = await openGoalWithCards(env);
    const goal = await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    writeFileSync(join(env.repo, "src/sweep-race.ts"), "export const race = 1;\n");
    const probesBefore = env.probeCalls.length;
    await env.harness.behavior.emitThreadEvent("turn.failed", {
      threadId: goal.currentWorkerThreadId,
    });
    assert.equal(scheduler.active().filter((timer) => timer.ms < 1000).length, 1);
    await env.runtime.runSweepForTests(scheduler.now());
    assert.equal(env.probeCalls.length, probesBefore + 1, "sweep probes once");
    assert.equal(
      scheduler.active().filter((timer) => timer.ms < 1000).length,
      0,
      "pending event timer is cleared by the sweep check",
    );
    await scheduler.advance(250);
    await flushTicks(8);
    assert.equal(env.probeCalls.length, probesBefore + 1, "cleared timer does not probe again");
    assert.equal(env.sendCalls.length, 1);
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("pruning an expired scope stays pruned while another scope is active", async () => {
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv();
  try {
    await openGoalWithCards(env);
    await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    const created = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Expired orphan scope",
      originThreadId: "th_board",
    });
    const orphanId = created.goal.id;
    env.runtime.setGoalStatusForTests(orphanId, "cancelled");
    await env.runtime.checkScope(orphanId);
    assert.ok(env.runtime.getRecord(orphanId).orphanedAt !== null);
    await env.runtime.runSweepForTests(scheduler.now() + 24 * 60 * 60 * 1000 + 60_000);
    assert.equal(env.runtime.getRecord(orphanId), null, "expired scope is not recreated by the project check");
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});

test("pruning during an in-flight project check stays durable", async () => {
  let held = null;
  let slowNext = false;
  const scheduler = makeFakeScheduler();
  setSyncGuardSchedulerForTests(scheduler.hooks);
  const env = await createEnv({
    probe: (request) => {
      if (!slowNext) return runHealthyProbe(request);
      slowNext = false;
      return new Promise((resolve) => {
        held = () => resolve(runHealthyProbe(request));
      });
    },
  });
  try {
    await openGoalWithCards(env);
    await approveGoal(env);
    await flushPendingCheck(env, scheduler);
    const created = await env.harness.behavior.callRpc("goal_create", {
      projectId: "p1",
      objective: "Expired orphan during check",
      originThreadId: "th_board",
    });
    const orphanId = created.goal.id;
    env.runtime.setGoalStatusForTests(orphanId, "cancelled");
    await env.runtime.checkScope(orphanId);
    assert.ok(env.runtime.getRecord(orphanId).orphanedAt !== null);
    slowNext = true;
    const pendingCheck = env.runtime.checkProject("p1");
    await waitFor(() => held !== null, "held project probe");
    const sweep = env.runtime.runSweepForTests(scheduler.now() + 24 * 60 * 60 * 1000 + 60_000);
    await waitFor(() => env.runtime.getRecord(orphanId) === null, "orphan pruned while check in flight");
    held();
    held = null;
    await pendingCheck;
    await sweep;
    assert.equal(env.runtime.getRecord(orphanId), null, "pruned scope is not recreated after probe release");
  } finally {
    env.cleanup();
    setSyncGuardSchedulerForTests(null);
  }
});
