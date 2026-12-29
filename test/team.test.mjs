import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeReviewLenses,
  normalizeTaskKind,
  normalizeTaskRoutes,
  resolveAcceptanceStage,
  resolveReviewStage,
  resolveVerifyStage,
  resolveWorkerStage,
  routeLensSummary,
  routeStageProblem,
  taskRouteFor,
  taskUsesUiLens,
  withStageInstructions,
} from "../lib/team.ts";
import { followUpSpecCurrent, followUpSpecs } from "../lib/goal.ts";
import { ledgerRecord, ledgerReject, ledgerSummaries, normalizeLedger } from "../lib/ledger.ts";

test("task kinds normalize to routed slugs and generic lenses are preserved", () => {
  assert.equal(normalizeTaskKind(" UI "), "ui");
  assert.equal(normalizeTaskKind("Data_Migration"), "data-migration");
  assert.equal(normalizeTaskKind("!!!"), "");
  const routes = normalizeTaskRoutes([
    { kind: "ui", description: "  Visible UI changes  ", stage: "worker-ui", lenses: ["ui", "security", "security"], escalateStage: "worker-escalated" },
    { kind: "UI", stage: "ignored", ui: false, escalateStage: "" },
    { kind: "", stage: "worker", ui: false, escalateStage: "" },
    { kind: "data", stage: "", ui: false, escalateStage: "" },
    { kind: "docs", stage: "worker-docs", ui: true, escalateStage: "" },
    { kind: "migration", stage: "worker-data", lenses: [], verifyStage: "verify-data", acceptanceStage: "accept-data" },
  ]);
  assert.equal(routes.length, 4, "duplicate kinds stay visible to validation; invalid tasks are dropped");
  assert.deepEqual(routes[0], {
    kind: "ui",
    description: "Visible UI changes",
    stage: "worker-ui",
    lenses: ["security"],
    uiLens: "always",
    escalateStage: "worker-escalated",
    reviewStage: "",
    verifyStage: "",
    acceptanceStage: "",
  });
  assert.equal(routes[1].kind, "ui");
  assert.equal(routes[1].stage, "ignored");
  assert.equal(routes[1].uiLens, "auto");
  assert.deepEqual(routes[2], { kind: "docs", description: "", stage: "worker-docs", lenses: [], uiLens: "always", escalateStage: "", reviewStage: "", verifyStage: "", acceptanceStage: "" });
  assert.deepEqual(routes[3].lenses, []);
  assert.equal(routes[3].uiLens, "auto");
  assert.equal(taskUsesUiLens({ ui: true, kind: "ui" }, routes[1]), true, "auto follows task.ui");
  assert.equal(taskUsesUiLens({ ui: false, kind: "ui" }, routes[0]), true, "legacy ui lens forces the ui lens");
  assert.equal(taskUsesUiLens({ ui: true, kind: "ui" }, { ...routes[0], uiLens: "never" }), false, "never suppresses the ui lens");
  assert.equal(taskUsesUiLens({ ui: false }, undefined), false);
  assert.equal(routeLensSummary(routes[0]), " (+ review lenses: security; ui lens: always)");
  assert.equal(routeLensSummary(routes[3]), "");
  assert.equal(withStageInstructions("base prompt", "  "), "base prompt");
  assert.equal(
    withStageInstructions("base prompt", " Focus on authz. "),
    "base prompt\n\nStage role instructions (apply to this step):\nFocus on authz.",
  );
  assert.equal(normalizeTaskRoutes([{ kind: "x", stage: "worker", uiLens: "never" }])[0].uiLens, "never");
  assert.equal(taskRouteFor(routes, "UI")?.stage, "worker-ui");
  assert.equal(taskRouteFor(routes, "missing"), undefined);
  assert.equal(normalizeTaskKind(42), "");
  assert.deepEqual(
    normalizeReviewLenses([{ name: " Security ", prompt: " check authz " }, { name: "security", prompt: "duplicate kept for validation" }]),
    [{ name: "security", prompt: "check authz" }, { name: "security", prompt: "duplicate kept for validation" }],
  );
});

test("worker stage resolves routed stage, escalation ceiling and bound fallbacks", () => {
  const route = { kind: "ui", stage: "worker-ui", ui: true, escalateStage: "escalated" };
  const bound = ["worker", "worker-ui", "escalated"];
  assert.equal(resolveWorkerStage({ route, boundStages: bound, escalated: false }), "worker-ui");
  assert.equal(resolveWorkerStage({ route, boundStages: bound, escalated: true }), "escalated");
  assert.equal(
    resolveWorkerStage({ route: { ...route, escalateStage: "unbound" }, boundStages: bound, escalated: true }),
    "worker-ui",
    "unbound escalateStage falls back to the base route stage",
  );
  assert.equal(
    resolveWorkerStage({ route, boundStages: ["worker", "worker-ui", "worker-escalated"], escalated: true }),
    "worker-ui",
    "an unconfigured escalation stage never silently picks another stage",
  );
  assert.equal(
    resolveWorkerStage({ route: { ...route, stage: "unbound" }, boundStages: bound, escalated: false }),
    "worker",
  );
  assert.equal(resolveWorkerStage({ boundStages: ["worker"], escalated: false }), "worker");
  assert.equal(resolveWorkerStage({ boundStages: ["worker"], escalated: true }), "worker");
  assert.equal(resolveReviewStage({ route: { ...route, reviewStage: "review-ui" }, boundStages: ["review", "review-ui"] }), "review-ui");
  assert.equal(resolveReviewStage({ route, boundStages: ["review"] }), "review");
  assert.equal(resolveReviewStage({ route: undefined, boundStages: [] }), "review");
  assert.equal(resolveVerifyStage({ route: { ...route, verifyStage: "verify-data" }, boundStages: ["verify", "verify-data"] }), "verify-data");
  assert.equal(resolveVerifyStage({ route: { ...route, verifyStage: "unbound" }, boundStages: ["verify"] }), "verify");
  assert.equal(resolveAcceptanceStage({ route: { ...route, acceptanceStage: "accept-data" }, boundStages: ["acceptance", "accept-data"] }), "accept-data");
  assert.equal(resolveAcceptanceStage({ route: undefined, boundStages: [] }), "acceptance");
  const fullRoute = {
    kind: "ui",
    stage: "worker-ui",
    ui: true,
    escalateStage: "worker-escalated",
    reviewStage: "review-ui",
    verifyStage: "verify-ui",
    acceptanceStage: "accept-ui",
  };
  assert.equal(routeStageProblem({ route: fullRoute, task: "T1", boundStages: ["worker-ui", "worker-escalated", "review-ui", "verify-ui", "accept-ui"] }), null);
  assert.match(
    routeStageProblem({ route: fullRoute, task: "T1", boundStages: ["worker-ui", "worker-escalated", "review-ui", "accept-ui"] }) ?? "",
    /T1.*verification stage "verify-ui" is unbound/,
  );
});

test("follow-up specs cover review backlog and blocked cards idempotently", () => {
  const goal = {
    id: "run_1",
    objective: "Ship",
    origin: { kind: "thread", threadId: "t1", projectId: "p1" },
    projectId: "p1",
    plan: {
      tasks: [],
    },
    cards: [
      {
        key: "a",
        id: "SHP-01",
        title: "Card A",
        status: "blocked",
        attempts: 2,
        lastError: "check-a exited 1: nope",
        attemptsLog: [
          {
            attempt: 1,
            stage: "worker-ui",
            role: "worker-ui",
            providerId: "pi",
            model: "harness-coding",
            reasoningLevel: "high",
            outcome: "failed",
            durationMs: 1200,
            at: 1,
          },
        ],
        review: {
          policy: "lenses",
          at: 123,
          verdict: "passed_with_findings",
          summary: "ok",
          citations: ["src/a.ts:1"],
          lenses: [{ lens: "correctness", findings: 0, unverified: [] }],
          backlog: [
            { lens: "ui", severity: "medium", file: "src/a.ts", summary: "tighten spacing" },
            { lens: "correctness", severity: "low", file: "src/a.ts", summary: "tighten spacing" },
          ],
          scopeFiles: ["src/a.ts"],
          scopeHashes: { "src/a.ts": "a".repeat(40) },
          round: 1,
        },
      },
      { key: "b", id: "SHP-02", title: "Card B", status: "green", attempts: 0 },
    ],
  };
  const specs = followUpSpecs(goal);
  assert.equal(specs.length, 2);
  assert.ok(specs.every((spec) => spec.desc.startsWith(spec.marker)));
  assert.ok(specs.every((spec) => /^fu-[0-9a-f]{12}$/.test(spec.key)));
  assert.equal(new Set(specs.map((spec) => spec.key)).size, 2);
  assert.equal(new Set(specs.map((spec) => spec.marker)).size, 2);
  assert.match(specs[0].desc, /src\/a\.ts/);
  assert.match(specs[0].desc, /medium ui/);
  assert.doesNotMatch(specs[0].desc, /low correctness/);
  assert.equal(specs[0].scopeHash, "a".repeat(40));
  assert.equal(specs[0].reviewedAt, 123);
  assert.equal(followUpSpecCurrent(specs[0], (file) => (file === "src/a.ts" ? "a".repeat(40) : null)), true);
  assert.equal(followUpSpecCurrent(specs[0], () => "b".repeat(40)), false);
  assert.equal(followUpSpecCurrent(specs[0], () => null), false);
  assert.equal(followUpSpecCurrent({ file: "src/a.ts:12", scopeHash: "x" }, () => "x"), true);
  assert.equal(followUpSpecCurrent({ file: "src/a.ts" }, () => null), true);
  assert.equal(followUpSpecCurrent({ file: "src/a.ts", reviewTreeHash: "t1" }, () => null, () => "t2"), false);
  assert.equal(followUpSpecCurrent({ file: "src/a.ts", reviewTreeHash: "t1" }, () => null, () => "t1"), true);
  assert.equal(followUpSpecCurrent({ reviewTreeHash: "t1" }, () => null, () => "t1"), true);
  assert.equal(followUpSpecCurrent({ file: "src/a.ts" }, () => null, () => "t1"), true);
  assert.ok(specs.some((spec) => spec.title.includes("Unblock SHP-01: Card A")));
  assert.match(specs.find((spec) => spec.title.includes("Unblock"))?.desc ?? "", /check-a exited 1/);
  assert.match(specs.find((spec) => spec.title.includes("Unblock"))?.desc ?? "", /Attempt trail:\n- #1 failed in worker-ui \(worker-ui, pi\/harness-coding, reasoning high\) 1200 ms/);
  const again = followUpSpecs(goal);
  assert.deepEqual(again.map((spec) => spec.key), specs.map((spec) => spec.key));

  const failedRun = followUpSpecs({
    id: "run_2",
    objective: "Green but final check fails",
    status: "blocked",
    error: "final-check exited 1",
    cards: [{ key: "a", id: "R2-01", title: "Done", status: "green", attempts: 0 }],
  });
  assert.equal(failedRun.length, 1);
  assert.ok(failedRun[0].title.includes("Investigate blocked run"));
  assert.match(failedRun[0].desc, /final-check exited 1/);
});

test("capability ledger aggregates outcomes per stage/role/model and caps growth", () => {
  const assignment = {
    kind: "ui",
    stage: "worker",
    role: "worker",
    providerId: "pi",
    model: "harness-coding",
    reasoningLevel: "medium",
  };
  let ledger = ledgerRecord({}, { ...assignment, ok: true, durationMs: 1000 });
  ledger = ledgerRecord(ledger, { ...assignment, ok: false, durationMs: 3000, escalated: true });
  ledger = ledgerRecord(ledger, { ...assignment, ok: true, durationMs: 2000, escalated: true });
  const [row] = ledgerSummaries(ledger);
  assert.equal(row.passes, 2);
  assert.equal(row.failures, 1);
  assert.equal(row.escalations, 2);
  assert.equal(row.attempts, 3);
  assert.equal(row.totalMs, 6000);
  assert.equal(row.avgMs, 2000);
  assert.ok(Math.abs(row.passRate - 2 / 3) < 1e-9);

  ledger = ledgerRecord(ledger, { ...assignment, role: "other", ok: false, at: 10 });
  assert.equal(ledgerSummaries(ledger).length, 2);
  ledger = ledgerRecord(ledger, { ...assignment, kind: "data", ok: true, at: 11 });
  assert.equal(ledgerSummaries(ledger).length, 3, "task kind separates otherwise identical tuples");
  ledger = ledgerReject(ledger, assignment, 12);
  const rejectedRow = ledgerSummaries(ledger).find((row) => row.kind === "ui" && row.role === "worker");
  assert.equal(rejectedRow.rejections, 1);
  assert.equal(rejectedRow.passes, 2, "a rejection never rewrites verified passes");

  const dirty = normalizeLedger({ a: { ...assignment, passes: 2, failures: -1, lastAt: 5 }, b: "nope" });
  assert.equal(Object.keys(dirty).length, 1);
  assert.equal(ledgerSummaries(dirty)[0].failures, 0);

  let capped = {};
  for (let index = 0; index < 250; index += 1) {
    capped = ledgerRecord(capped, { ...assignment, role: `role-${index}`, ok: true, at: 1000 + index });
  }
  assert.equal(Object.keys(capped).length, 200);
  assert.ok(!Object.values(capped).some((entry) => entry.role === "role-0"));
});

test("capability ledger normalizes kind keys and merges normalized collisions", () => {
  const assignment = {
    kind: "UI",
    stage: "worker",
    role: "worker",
    providerId: "pi",
    model: "harness-coding",
    reasoningLevel: "medium",
  };
  let ledger = ledgerRecord({}, { ...assignment, ok: true, at: 1 });
  ledger = ledgerRecord(ledger, { ...assignment, kind: " ui ", ok: true, at: 2 });
  ledger = ledgerReject(ledger, { ...assignment, kind: "UI" }, 3);
  assert.equal(Object.keys(ledger).length, 1);
  const [row] = ledgerSummaries(ledger);
  assert.equal(row.kind, "ui");
  assert.equal(row.passes, 2);
  assert.equal(row.rejections, 1);
  assert.equal(row.lastAt, 3);

  const merged = normalizeLedger({
    older: { ...assignment, kind: "UI", passes: 1, lastAt: 5 },
    newer: { ...assignment, kind: "ui", passes: 2, lastAt: 9 },
  });
  assert.equal(Object.keys(merged).length, 1);
  assert.equal(Object.values(merged)[0].passes, 3);
  assert.equal(Object.values(merged)[0].lastAt, 9);
});
