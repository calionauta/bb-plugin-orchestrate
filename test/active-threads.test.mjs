import test from "node:test";
import assert from "node:assert/strict";
import {
  isWorkingOrchestrateThread,
  relativeTime,
  roleFromMetadata,
  selectRunningThreads,
} from "../lib/active-threads.ts";
import { configWithDefaults } from "../lib/config.ts";

test("selectRunningThreads keeps only working statuses, newest activity first", () => {
  const rows = selectRunningThreads([
    { id: "idle", status: "idle", updatedAt: 500 },
    { id: "older", status: "active", updatedAt: 100 },
    { id: "error", status: "error", updatedAt: 900 },
    { id: "newer", status: "active", updatedAt: 300 },
    { id: "starting", status: "starting", updatedAt: 200 },
    { id: "stopping", status: "stopping", updatedAt: 50 },
  ]);
  assert.deepEqual(
    rows.map((row) => row.id),
    ["newer", "starting", "older", "stopping"],
  );
});

test("isWorkingOrchestrateThread matches only active Orchestrate-owned or coordinator threads", () => {
  assert.equal(
    isWorkingOrchestrateThread({ id: "a", status: "active", originPluginId: "orchestrate" }, "orchestrate"),
    true,
  );
  assert.equal(
    isWorkingOrchestrateThread({ id: "c", status: "starting", originPluginId: null }, "orchestrate", new Set(["c"])),
    true,
  );
  assert.equal(
    isWorkingOrchestrateThread({ id: "b", status: "idle", originPluginId: "orchestrate" }, "orchestrate"),
    false,
  );
  assert.equal(
    isWorkingOrchestrateThread({ id: "o", status: "active", originPluginId: "other" }, "orchestrate"),
    false,
  );
});

test("roleFromMetadata reads both wrapped and bare metadata", () => {
  assert.deepEqual(roleFromMetadata({ metadata: { orchestrateRole: "worker", orchestrateStage: "solo" } }), {
    role: "worker",
    stage: "solo",
  });
  assert.deepEqual(roleFromMetadata({ orchestrateRole: "coordinator" }), {
    role: "coordinator",
    stage: null,
  });
  assert.deepEqual(roleFromMetadata(null), { role: null, stage: null });
  assert.deepEqual(roleFromMetadata({ orchestrateRole: "" }), { role: null, stage: null });
});

test("relativeTime labels recency in minutes and hours", () => {
  const now = 1_000_000_000;
  assert.equal(relativeTime(now - 20_000, now), "just now");
  assert.equal(relativeTime(now - 4 * 60_000, now), "4m ago");
  assert.equal(relativeTime(now - 3 * 3_600_000, now), "3h ago");
  assert.equal(relativeTime(now - 2 * 86_400_000, now), "2d ago");
});

test("hideWorkerThreads defaults on so Orchestrate work threads spawn hidden", () => {
  assert.equal(configWithDefaults(null).hideWorkerThreads, true);
  assert.equal(configWithDefaults({ hideWorkerThreads: false }).hideWorkerThreads, false);
});
