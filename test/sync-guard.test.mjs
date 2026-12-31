import test from "node:test";
import assert from "node:assert/strict";
import {
  parsePorcelainV2Z,
  fingerprint,
  classify,
  capPaths,
  createScope,
  applyObservation,
  applyOverride,
  resolveScope,
  markScopeOrphaned,
  pruneOrphanScopes,
  SYNC_MAX_PATHS,
  SYNC_MAX_REASON_LEN,
  SYNC_ORPHAN_WINDOW_MS,
  SYNC_REALERT_COOLDOWN_MS,
} from "../lib/sync-guard.ts";

const HOUR = 60 * 60 * 1000;
const T0 = 1_700_000_000_000;

const normal = (xy, path) => `1 ${xy} N... 000000 000000 000000 000000 000000 ${path}\u0000`;
const untracked = (path) => `? ${path}\u0000`;
const rename = (xy, path, orig) =>
  `2 ${xy} N... 000000 000000 000000 000000 000000 R100 ${path}\u0000${orig}\u0000`;
const unmerged = (xy, path) =>
  `u ${xy} N... 000000 000000 000000 000000 000000 000000 000000 ${path}\u0000`;

test("fingerprint is deterministic and order-independent", () => {
  const entries = [
    { path: "src/b.ts", status: "M." },
    { path: "src/a.ts", status: "M." },
    { path: "new file.txt", status: "??" },
  ];
  const reversed = [...entries].reverse();
  const duplicated = [...entries, ...entries];
  const fp = fingerprint("goal-1", "abc123", entries);

  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.equal(fingerprint("goal-1", "abc123", reversed), fp);
  assert.equal(fingerprint("goal-1", "abc123", duplicated), fp);

  // Any field change changes the fingerprint.
  assert.notEqual(fingerprint("goal-2", "abc123", entries), fp);
  assert.notEqual(fingerprint("goal-1", "def456", entries), fp);
  assert.notEqual(fingerprint("goal-1", "abc123", [{ path: "src/a.ts", status: "M." }]), fp);
  assert.notEqual(
    fingerprint("goal-1", "abc123", [{ path: "src/a.ts", status: "A." }, { path: "src/b.ts", status: "M." }, { path: "new file.txt", status: "??" }]),
    fp,
  );
});

test("parses porcelain v2 -z paths, statuses, renames and untracked entries", () => {
  const stdout =
    "# branch.oid abc123\u0000" +
    normal("M.", "lib/a file.ts") +
    normal("MM", "two  spaces.ts") +
    normal(".D", "deleted.ts") +
    normal("A.", "added.ts") +
    unmerged("UU", "conflict.ts") +
    rename("R.", "renamed new name.ts", "old name.ts") +
    untracked("notes/with space.md") +
    "1 M. broken-record-without-enough-fields\u0000" +
    "? \u0000" +
    "9 unknown malformed\u0000" +
    normal("M.", "after-malformed.ts");

  const entries = parsePorcelainV2Z(stdout);

  assert.deepEqual(entries, [
    { path: "added.ts", status: "A." },
    { path: "after-malformed.ts", status: "M." },
    { path: "conflict.ts", status: "UU" },
    { path: "deleted.ts", status: ".D" },
    { path: "lib/a file.ts", status: "M." },
    { path: "notes/with space.md", status: "??" },
    { path: "renamed new name.ts", status: "R." },
    { path: "two  spaces.ts", status: "MM" },
  ]);

  // Rename original path token was consumed, not emitted or misread as a record.
  assert.equal(entries.some((e) => e.path === "old name.ts"), false);
  // Malformed records rejected; later valid record still parsed.
  assert.ok(entries.some((e) => e.path === "after-malformed.ts"));

  // Table-driven status coverage for all fixture statuses.
  const cases = [
    ["M.", "a.ts", "M."],
    [".M", "a.ts", ".M"],
    ["??", "a.ts", "??"],
    ["R.", "a.ts", "R."],
    ["UU", "a.ts", "UU"],
  ];
  for (const [xy, path, status] of cases) {
    const record = xy === "??" ? untracked(path) : xy === "R." ? rename("R.", path, "orig.ts") : xy === "UU" ? unmerged("UU", path) : normal(xy, path);
    assert.deepEqual(parsePorcelainV2Z(record), [{ path, status }]);
  }

  // First parse call is stable.
  assert.deepEqual(parsePorcelainV2Z(stdout), entries);

  // Malformed type-1 and unmerged records (bad prefix or missing/blank XY) are rejected.
  assert.deepEqual(parsePorcelainV2Z("1x M. N... 000000 000000 000000 000000 000000 path.ts\u0000"), []);
  assert.deepEqual(parsePorcelainV2Z("1  N... 000000 000000 000000 000000 000000 path.ts\u0000"), []);
  assert.deepEqual(parsePorcelainV2Z("1 M N... 000000 000000 000000 000000 000000 path.ts\u0000"), []);
  assert.deepEqual(parsePorcelainV2Z("uX M. N... 000000 000000 000000 000000 000000 000000 000000 path.ts\u0000"), []);
  assert.deepEqual(parsePorcelainV2Z("u  N... 000000 000000 000000 000000 000000 000000 000000 path.ts\u0000"), []);
  assert.deepEqual(parsePorcelainV2Z("2  N... 000000 000000 000000 000000 000000 R100 p.ts\u0000o.ts\u0000"), []);

  // Malformed type-2 records still consume their trailing original-path token.
  assert.deepEqual(parsePorcelainV2Z("2 M. short\u0000? phantom.txt\u0000"), []);
  assert.deepEqual(
    parsePorcelainV2Z("2 M. N... 000000 000000 000000 000000 000000 R100 \u0000? phantom.txt\u0000"),
    [],
  );
});

test("classifies clean, expected, drift, orphan and degraded", () => {
  const baseline = {
    goalId: "g1",
    head: "abc",
    entries: [{ path: "lib/dirty.ts", status: "M." }],
    fingerprint: "x",
    at: T0,
  };
  const driftEntries = [
    { path: "lib/unexpected.ts", status: "M." },
    { path: "kanvas.json", status: "M." },
  ];

  const cases = [
    {
      name: "clean: no repo delta",
      input: { goalId: "g1", status: "running", head: "abc", entries: [] },
      kind: "clean",
      alert: false,
    },
    {
      name: "expected: baseline dirty path",
      input: { goalId: "g1", status: "running", head: "abc", entries: [{ path: "lib/dirty.ts", status: "M." }], baseline },
      kind: "expected",
      alert: false,
    },
    {
      name: "expected: journal path",
      input: { goalId: "g1", status: "running", head: "abc", entries: [{ path: "docs/x.md", status: "M." }], journal: ["docs/x.md"] },
      kind: "expected",
      alert: false,
    },
    {
      name: "expected: plugin-owned kanvas.json only",
      input: { goalId: "g1", status: "planning", head: "abc", entries: [{ path: "kanvas.json", status: "M." }] },
      kind: "expected",
      alert: false,
    },
    {
      name: "drift: unexpected path on running scope",
      input: { goalId: "g1", status: "running", head: "abc", entries: driftEntries },
      kind: "drift",
      alert: true,
      totalCount: 1,
    },
    {
      name: "drift: unexpected path on planning scope",
      input: { goalId: "g1", status: "planning", head: "abc", entries: driftEntries },
      kind: "drift",
      alert: true,
      totalCount: 1,
    },
    {
      name: "orphan: cancelled scope with pending non-green cards plus repo change",
      input: { goalId: "g1", status: "cancelled", head: "abc", entries: driftEntries, pendingNonGreenCards: 2 },
      kind: "drift",
      alert: true,
      totalCount: 1,
    },
    {
      name: "orphan: paused scope with pending cards",
      input: { goalId: "g1", status: "paused", head: "abc", entries: driftEntries, pendingNonGreenCards: 1 },
      kind: "drift",
      alert: true,
      totalCount: 1,
    },
    {
      name: "expected: orphan scope without pending cards",
      input: { goalId: "g1", status: "failed", head: "abc", entries: driftEntries, pendingNonGreenCards: 0 },
      kind: "expected",
      alert: false,
    },
    {
      name: "degraded: probe timeout never alerts",
      input: { goalId: "g1", status: "running", head: "abc", entries: driftEntries, probe: { timedOut: true } },
      kind: "degraded",
      alert: false,
    },
    {
      name: "degraded: probe failure never alerts",
      input: { goalId: "g1", status: "running", head: "abc", entries: [], probe: { ok: false, error: "git status failed" } },
      kind: "degraded",
      alert: false,
    },
  ];

  for (const c of cases) {
    const result = classify(c.input);
    assert.equal(result.kind, c.kind, c.name);
    assert.equal(result.alert, c.alert, c.name);
    if (c.totalCount !== undefined) assert.equal(result.totalCount, c.totalCount, c.name);
    // JSON-serializable compact result.
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result, c.name);
  }

  // Drift only reports the unexpected path, not baseline/plugin-owned noise.
  const drift = classify({ goalId: "g1", status: "running", head: "abc", entries: driftEntries, baseline });
  assert.deepEqual(drift.paths, [{ path: "lib/unexpected.ts", status: "M." }]);
  assert.ok(drift.summary.includes("unexpected.ts"));
});

test("caps stored paths at 50 while keeping total count", () => {
  const entries = Array.from({ length: 73 }, (_, i) => ({
    path: `src/file-${String(i).padStart(3, "0")}.ts`,
    status: "M.",
  }));

  const capped = capPaths(entries);
  assert.equal(capped.paths.length, SYNC_MAX_PATHS);
  assert.equal(capped.totalCount, 73);
  assert.equal(capped.truncated, true);
  assert.equal(capped.paths[0].path, "src/file-000.ts");
  assert.equal(capped.paths[49].path, "src/file-049.ts");

  // Deterministic regardless of input order.
  const cappedReverse = capPaths([...entries].reverse());
  assert.deepEqual(cappedReverse, capped);

  const classification = classify({ goalId: "g1", status: "running", head: "abc", entries });
  assert.equal(classification.paths.length, 50);
  assert.equal(classification.totalCount, 73);
  assert.ok(classification.summary.length <= 200);
  assert.ok(classification.summary.includes("73 changes"));
  assert.ok(classification.summary.includes("src/file-000.ts"));

  const obs = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "abc",
    entries,
  }, T0);
  assert.ok(obs.alert);
  assert.equal(obs.scope.entries.length, 50);
  assert.equal(obs.scope.totalCount, 73);
  assert.equal(obs.alert.paths.length, 50);
  assert.equal(obs.alert.totalCount, 73);
  assert.ok(obs.alert.summary.length <= 200);

  // Bounded path length and reason length in stored drift.
  const longPath = `deep/${"x".repeat(900)}.ts`;
  const longReason = classify({
    goalId: "g1",
    status: "running",
    head: "abc",
    entries: [{ path: longPath, status: "M." }],
    probe: { ok: false, error: "e".repeat(800) },
  });
  assert.equal(longReason.kind, "degraded");
  assert.equal(SYNC_MAX_REASON_LEN, 500);
  assert.ok(longReason.reason.length <= SYNC_MAX_REASON_LEN);

  const longObs = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "abc",
    entries: [{ path: longPath, status: "M." }],
  }, T0);
  assert.ok(longObs.scope.entries[0].path.length <= 512);
});

test("override suppresses only matching fingerprint", () => {
  const scope0 = createScope("g1", T0);
  const obsA = applyObservation(scope0, {
    goalId: "g1",
    status: "running",
    head: "headA",
    entries: [{ path: "a.ts", status: "M." }],
  }, T0);
  assert.ok(obsA.alert);
  const fpA = obsA.scope.fingerprint;

  const acked = applyOverride(obsA.scope, {
    reason: "planned edit",
    threadId: "th_1",
    fingerprint: fpA,
    mode: "ack",
  }, T0 + 1000);
  assert.equal(acked.record.outcome, "acked");
  assert.equal(acked.scope.state, "ack");
  assert.equal(acked.scope.drift !== null, true);

  // Same observation / matching fingerprint produces no alert, even past cooldown.
  const same = applyObservation(acked.scope, {
    goalId: "g1",
    status: "running",
    head: "headA",
    entries: [{ path: "a.ts", status: "M." }],
  }, T0 + SYNC_REALERT_COOLDOWN_MS + 5000);
  assert.equal(same.alert, null);
  assert.equal(same.scope.state, "ack");

  // Different fingerprint is new drift and alerts.
  const different = applyObservation(acked.scope, {
    goalId: "g1",
    status: "running",
    head: "headB",
    entries: [{ path: "b.ts", status: "M." }],
  }, T0 + 2000);
  assert.ok(different.alert);
  assert.equal(different.scope.state, "drifted");
  assert.notEqual(different.scope.fingerprint, fpA);
  // The ack was consumed by the different fingerprint: returning to fpA alerts again.
  assert.equal(different.scope.ackedFingerprint, null);
  const backToA = applyObservation(different.scope, {
    goalId: "g1",
    status: "running",
    head: "headA",
    entries: [{ path: "a.ts", status: "M." }],
  }, T0 + 2500);
  assert.ok(backToA.alert);
  assert.equal(backToA.scope.fingerprint, fpA);
  assert.equal(backToA.scope.state, "drifted");

  // An override carrying a non-matching fingerprint is a noop and writes nothing.
  const stale = applyOverride(different.scope, {
    reason: "stale ack",
    threadId: "th_1",
    fingerprint: fpA,
    mode: "ack",
  }, T0 + 3000);
  assert.equal(stale.record.outcome, "noop");
  assert.equal(stale.scope, different.scope);
  assert.equal(stale.scope.overrides.length, 1);

  // A clean scope has no drift to ack: noop, no state write, no audit record.
  const cleanScope = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "headA",
    entries: [],
  }, T0);
  assert.equal(cleanScope.scope.state, "synced");
  const cleanAck = applyOverride(cleanScope.scope, {
    reason: "nothing to ack",
    threadId: "th_1",
    fingerprint: cleanScope.scope.fingerprint,
    mode: "ack",
  }, T0 + 500);
  assert.equal(cleanAck.record.outcome, "noop");
  assert.equal(cleanAck.scope, cleanScope.scope);
  assert.equal(cleanAck.scope.state, "synced");
  assert.equal(cleanAck.scope.overrides.length, 0);

  // Audit record is compact and bounded: reason, paths (max 50), at, threadId, fingerprint, mode, outcome.
  assert.equal(acked.scope.overrides.length, 1);
  const audit = acked.scope.overrides[0];
  assert.deepEqual(Object.keys(audit).sort(), [
    "at", "cleared", "fingerprint", "mode", "outcome", "paths", "reason", "stopped", "threadId",
  ]);
  assert.equal(audit.threadId, "th_1");
  assert.equal(audit.mode, "ack");
  assert.equal(audit.at, T0 + 1000);
  assert.equal(audit.fingerprint, fpA);
  assert.equal(stale.record.at, T0 + 3000);
  assert.equal(stale.record.reason, "stale ack");
  assert.equal(audit.stopped, false);
  assert.equal(audit.cleared, false);

  // Override audit path list capped at 50.
  const many = applyOverride(different.scope, {
    reason: "bulk",
    threadId: "th_1",
    fingerprint: different.scope.fingerprint,
    paths: Array.from({ length: 80 }, (_, i) => `p${i}.ts`),
    mode: "ack",
  }, T0 + 4000);
  assert.equal(many.record.outcome, "acked");
  assert.equal(many.record.paths.length, 50);
  // Long override reasons are bounded to 500 characters.
  const longReason = applyOverride(different.scope, {
    reason: "r".repeat(800),
    threadId: "th_1",
    fingerprint: different.scope.fingerprint,
    mode: "ack",
  }, T0 + 4100);
  assert.equal(longReason.record.reason.length, SYNC_MAX_REASON_LEN);
  let capped = different.scope;
  for (let i = 0; i < 60; i += 1) {
    capped = applyOverride(capped, {
      reason: `bulk-${i}`,
      threadId: "th_1",
      fingerprint: different.scope.fingerprint,
      paths: [`p${i}.ts`],
      mode: "ack",
    }, T0 + 5000 + i).scope;
  }
  assert.equal(capped.overrides.length, 50);
  assert.equal(capped.overrides[0].reason, "bulk-10");
  assert.equal(capped.overrides[49].reason, "bulk-59");
});

test("cleanup resolves drift state", () => {
  for (const event of ["cleanup", "clear", "archive", "completed"]) {
    const obs = applyObservation(createScope("g1", T0), {
      goalId: "g1",
      status: "running",
      head: "h",
      entries: [{ path: "x.ts", status: "M." }],
    }, T0);
    assert.equal(obs.scope.state, "drifted");
    const resolved = resolveScope(obs.scope, event, T0 + 1000);
    assert.equal(resolved.state, "resolved", event);
    assert.equal(resolved.drift, null, event);
    assert.equal(resolved.fingerprint, null, event);
    assert.equal(resolved.entries.length, 0, event);
    assert.equal(resolved.totalCount, 0, event);

    // New drift after resolution alerts fresh.
    const again = applyObservation(resolved, {
      goalId: "g1",
      status: "running",
      head: "h2",
      entries: [{ path: "y.ts", status: "M." }],
    }, T0 + 2000);
    assert.ok(again.alert, event);
    assert.equal(again.scope.state, "drifted", event);
  }

  // clear override also resolves and clears drift.
  const obs = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
  }, T0);
  const cleared = applyOverride(obs.scope, { reason: "done", threadId: "th", fingerprint: obs.scope.fingerprint, mode: "clear" }, T0 + 500);
  assert.equal(cleared.scope.state, "resolved");
  assert.equal(cleared.scope.drift, null);
  assert.equal(cleared.record.cleared, true);
  assert.equal(cleared.record.outcome, "cleared");
});

test("orphan window is 24h and expired scopes are pruned", () => {
  assert.equal(SYNC_ORPHAN_WINDOW_MS, 24 * 60 * 60 * 1000);

  const old = markScopeOrphaned(createScope("old", T0), T0);
  const fresh = markScopeOrphaned(createScope("fresh", T0), T0 + 23 * HOUR);
  const active = createScope("active", T0 + 23 * HOUR);

  // Before 24h: nothing pruned.
  const before = pruneOrphanScopes([old, fresh, active], T0 + 23 * HOUR + 1);
  assert.deepEqual(before.pruned, []);
  assert.equal(before.scopes.length, 3);

  // At/after 24h: expired orphan pruned, fresh orphan and active kept.
  const at = pruneOrphanScopes([old, fresh, active], T0 + 24 * HOUR);
  assert.deepEqual(at.pruned, ["old"]);
  assert.deepEqual(at.scopes.map((s) => s.goalId), ["fresh", "active"]);

  // Pure: inputs untouched, deterministic.
  assert.equal(old.orphanedAt, T0);
  assert.equal(pruneOrphanScopes([old, fresh, active], T0 + 25 * HOUR).pruned.includes("fresh"), false);
  assert.equal(pruneOrphanScopes([old, fresh, active], T0 + 23 * HOUR + SYNC_ORPHAN_WINDOW_MS).pruned.includes("fresh"), true);

  // Orphan observation marks orphanedAt once and keeps existing timestamp.
  const first = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "cancelled",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
    pendingNonGreenCards: 1,
  }, T0);
  assert.ok(first.alert);
  assert.equal(first.alert.kind, "orphan");
  assert.equal(first.scope.orphanedAt, T0);
  const later = applyObservation(first.scope, {
    goalId: "g1",
    status: "cancelled",
    head: "h2",
    entries: [{ path: "y.ts", status: "M." }],
    pendingNonGreenCards: 1,
  }, T0 + HOUR);
  assert.equal(later.scope.orphanedAt, T0);
});

test("orphan transition inside re-alert cooldown records orphanedAt and refreshes drift", () => {
  const active = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
  }, T0);
  assert.ok(active.alert);

  const orphanObs = {
    goalId: "g1",
    status: "cancelled",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
    pendingNonGreenCards: 1,
  };
  const orphaned = applyObservation(active.scope, orphanObs, T0 + 1000);
  assert.equal(orphaned.alert, null);
  assert.equal(orphaned.scope.state, "drifted");
  assert.equal(orphaned.scope.lastAlertAt, T0);
  assert.equal(orphaned.scope.fingerprint, active.scope.fingerprint);
  assert.equal(orphaned.scope.orphanedAt, T0 + 1000);
  assert.equal(orphaned.scope.drift.kind, "orphan");
  assert.deepEqual(orphaned.scope.drift.paths, [{ path: "x.ts", status: "M." }]);

  // Repeating the same orphan observation inside the cooldown changes nothing.
  const repeat = applyObservation(orphaned.scope, orphanObs, T0 + 2000);
  assert.equal(repeat.alert, null);
  assert.equal(repeat.scope, orphaned.scope);
  assert.equal(repeat.scope.orphanedAt, T0 + 1000);

  // The orphan window now starts at the transition, so 24h later it is pruned.
  assert.deepEqual(pruneOrphanScopes([orphaned.scope], T0 + 1000 + SYNC_ORPHAN_WINDOW_MS).pruned, ["g1"]);

  // Orphan-status clean observation starts the orphan window without alerting.
  const quiet = applyObservation(createScope("g2", T0), {
    goalId: "g2",
    status: "failed",
    head: "h",
    entries: [],
    pendingNonGreenCards: 0,
  }, T0 + 500);
  assert.equal(quiet.alert, null);
  assert.equal(quiet.scope.orphanedAt, T0 + 500);
  assert.equal(pruneOrphanScopes([quiet.scope], T0 + 500 + SYNC_ORPHAN_WINDOW_MS).pruned.includes("g2"), true);
});

test("optional head defaults to stored scope head without false drift", () => {
  const base = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "h1",
    entries: [{ path: "x.ts", status: "M." }],
  }, T0);
  assert.ok(base.alert);

  const noHead = applyObservation(base.scope, {
    goalId: "g1",
    status: "running",
    entries: [{ path: "x.ts", status: "M." }],
  }, T0 + 1000);
  assert.equal(noHead.alert, null);
  assert.equal(noHead.scope.head, "h1");
  assert.equal(noHead.scope.fingerprint, base.scope.fingerprint);
});

test("degraded observations update orphan window without alerting", () => {
  const base = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
  }, T0);
  assert.ok(base.alert);

  const deg = applyObservation(base.scope, {
    goalId: "g1",
    status: "cancelled",
    head: "h",
    entries: [],
    pendingNonGreenCards: 1,
    probe: { timedOut: true },
  }, T0 + 1000);
  assert.equal(deg.alert, null);
  assert.equal(deg.scope.state, "degraded");
  assert.equal(deg.scope.orphanedAt, T0 + 1000);
  assert.equal(deg.scope.lastAlertAt, T0);

  const back = applyObservation(deg.scope, {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [],
    probe: { ok: false, error: "boom" },
  }, T0 + 2000);
  assert.equal(back.alert, null);
  assert.equal(back.scope.state, "degraded");
  assert.equal(back.scope.orphanedAt, null);
});

test("cooldown refreshes stored drift paths when baseline coverage changes", () => {
  const entries = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map((path) => ({ path, status: "M." }));
  const baselineE = { goalId: "g1", head: "h", entries: [{ path: "e.ts", status: "M." }], fingerprint: "x", at: T0 };
  const baselineD = { goalId: "g1", head: "h", entries: [{ path: "d.ts", status: "M." }], fingerprint: "x", at: T0 };
  const first = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "h",
    entries,
    baseline: baselineE,
  }, T0);
  assert.ok(first.alert);
  assert.deepEqual(first.scope.drift.paths.map((p) => p.path), ["a.ts", "b.ts", "c.ts", "d.ts"]);

  const second = applyObservation(first.scope, {
    goalId: "g1",
    status: "running",
    head: "h",
    entries,
    baseline: baselineD,
  }, T0 + 1000);
  assert.equal(second.alert, null);
  assert.equal(second.scope.fingerprint, first.scope.fingerprint);
  assert.deepEqual(second.scope.entries.map((p) => p.path), ["a.ts", "b.ts", "c.ts", "e.ts"]);
  assert.deepEqual(second.scope.drift.paths.map((p) => p.path), ["a.ts", "b.ts", "c.ts", "e.ts"]);
});

test("unchanged fingerprint yields no new alert", () => {
  const obs = {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
  };
  const first = applyObservation(createScope("g1", T0), obs, T0);
  assert.ok(first.alert);
  const firstFp = first.scope.fingerprint;

  for (const delta of [0, 1, 1000, 23 * HOUR]) {
    const next = applyObservation(first.scope, obs, T0 + delta);
    assert.equal(next.alert, null, `delta=${delta}`);
    assert.equal(next.scope, first.scope, `unchanged scope reference at delta=${delta}`);
    assert.equal(next.scope.fingerprint, firstFp);
    assert.equal(next.scope.state, "drifted");
  }

  // JSON round-trip keeps the same semantics.
  const roundTrip = JSON.parse(JSON.stringify(first.scope));
  const afterRoundTrip = applyObservation(roundTrip, obs, T0 + 1000);
  assert.equal(afterRoundTrip.alert, null);
  assert.deepEqual(roundTrip, first.scope);

  // Repeated identical clean observations return the same scope reference (no state churn).
  const clean = applyObservation(createScope("g1", T0), {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [],
  }, T0);
  assert.equal(clean.scope.state, "synced");
  const cleanAgain = applyObservation(clean.scope, {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [],
  }, T0 + 1000);
  assert.equal(cleanAgain.scope, clean.scope);
  assert.equal(cleanAgain.alert, null);

  // Repeated identical acked observations return the same scope reference too.
  const acked = applyOverride(first.scope, {
    reason: "known",
    threadId: "th_1",
    fingerprint: first.scope.fingerprint,
    mode: "ack",
  }, T0 + 500).scope;
  const ackedAgain = applyObservation(acked, obs, T0 + 2000);
  assert.equal(ackedAgain.alert, null);
  assert.equal(ackedAgain.scope, acked);

  // Repeated identical degraded observations return the same scope reference.
  const degradedOnce = applyObservation(first.scope, { ...obs, probe: { timedOut: true } }, T0 + 3000);
  assert.equal(degradedOnce.scope.state, "degraded");
  const degradedAgain = applyObservation(degradedOnce.scope, { ...obs, probe: { timedOut: true } }, T0 + 4000);
  assert.equal(degradedAgain.scope, degradedOnce.scope);
});

test("unacked drift re-alerts only after the 24h cooldown", () => {
  const obs = {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
  };
  const first = applyObservation(createScope("g1", T0), obs, T0);
  assert.ok(first.alert);
  assert.equal(first.scope.lastAlertAt, T0);

  const justBefore = applyObservation(first.scope, obs, T0 + SYNC_REALERT_COOLDOWN_MS - 1);
  assert.equal(justBefore.alert, null);
  assert.equal(justBefore.scope.lastAlertAt, T0);

  const atCooldown = applyObservation(first.scope, obs, T0 + SYNC_REALERT_COOLDOWN_MS);
  assert.ok(atCooldown.alert);
  assert.equal(atCooldown.scope.lastAlertAt, T0 + SYNC_REALERT_COOLDOWN_MS);
  assert.equal(atCooldown.scope.fingerprint, first.scope.fingerprint);

  // Next re-alert waits another 24h.
  const secondBefore = applyObservation(atCooldown.scope, obs, T0 + SYNC_REALERT_COOLDOWN_MS + 1000);
  assert.equal(secondBefore.alert, null);

  // Degraded observation never alerts; recovery inside the cooldown restores drift without a duplicate alert.
  const degraded = applyObservation(first.scope, { ...obs, probe: { timedOut: true } }, T0 + 5000);
  assert.equal(degraded.alert, null);
  assert.equal(degraded.scope.state, "degraded");
  const recovered = applyObservation(degraded.scope, { ...obs, probe: { ok: true } }, T0 + 6000);
  assert.equal(recovered.alert, null);
  assert.equal(recovered.scope.state, "drifted");
  assert.equal(recovered.scope.fingerprint, first.scope.fingerprint);
  assert.equal(recovered.scope.lastAlertAt, T0);
  // Recovery at or past the cooldown re-alerts the still-unacked drift.
  const degradedLate = applyObservation(first.scope, { ...obs, probe: { timedOut: true } }, T0 + SYNC_REALERT_COOLDOWN_MS - 1000);
  const recoveredLate = applyObservation(degradedLate.scope, { ...obs, probe: { ok: true } }, T0 + SYNC_REALERT_COOLDOWN_MS);
  assert.ok(recoveredLate.alert);
  assert.equal(recoveredLate.scope.state, "drifted");
});

test("stop override persists across resolve events", () => {
  const obs = {
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "x.ts", status: "M." }],
  };
  const first = applyObservation(createScope("g1", T0), obs, T0);
  assert.ok(first.alert);
  const stopped = applyOverride(first.scope, { reason: "freeze", threadId: "th", mode: "stop" }, T0 + 1000);
  assert.equal(stopped.scope.stopped, true);
  assert.equal(stopped.record.outcome, "stopped");

  for (const event of ["cleanup", "clear", "archive", "completed"]) {
    const resolved = resolveScope(stopped.scope, event, T0 + 2000);
    assert.equal(resolved.stopped, true, event);
    assert.equal(resolved.state, "resolved", event);
    const after = applyObservation(resolved, {
      ...obs,
      head: "h2",
      entries: [{ path: "y.ts", status: "M." }],
    }, T0 + 3000);
    assert.equal(after.alert, null, event);
    assert.equal(after.scope.stopped, true, event);
  }
});

test("overflow baseline paths are matched exactly and novel paths still drift", () => {
  const overflowPaths = Array.from({ length: 5000 }, (_, index) => `alias-${index}.ts`);
  const baseline = { goalId: "g1", head: "h", entries: [{ path: "base.ts", status: "" }], fingerprint: "", at: T0, overflowPaths };
  const covered = classify({
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "alias-4999.ts", status: "??" }],
    baseline,
  });
  assert.equal(covered.kind, "expected");
  const novel = classify({
    goalId: "g1",
    status: "running",
    head: "h",
    entries: [{ path: "alias-4999.ts", status: "??" }, { path: "new-drift.ts", status: "??" }],
    baseline,
  });
  assert.equal(novel.kind, "drift");
  assert.deepEqual(novel.paths.map((entry) => entry.path), ["new-drift.ts"]);
});

test("unrepresentable overflow baseline degrades instead of suppressing drift", () => {
  const legacy = { goalId: "g1", head: "h", entries: [], fingerprint: "", at: T0, overflowFilter: { bits: "", k: 4 } };
  assert.equal(
    classify({ goalId: "g1", status: "running", head: "h", entries: [{ path: "new.ts", status: "??" }], baseline: legacy }).kind,
    "degraded",
  );
  const tooLarge = { ...legacy, overflowPaths: ["a.ts"], overflowTooLarge: true };
  assert.equal(
    classify({ goalId: "g1", status: "running", head: "h", entries: [{ path: "new.ts", status: "??" }], baseline: tooLarge }).kind,
    "degraded",
  );
});

test("module is pure: no Date.now, fs, child_process or SDK imports", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../lib/sync-guard.ts", import.meta.url), "utf8");
  assert.equal(/\bDate\.now\s*\(/.test(source), false);
  assert.equal(/from\s+["']node:(fs|child_process)["']/.test(source), false);
  assert.equal(/from\s+["'][^"']*server[^"']*["']/.test(source), false);
  assert.ok(source.includes('from "node:crypto"'));
});
