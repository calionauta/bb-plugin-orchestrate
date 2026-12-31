import test from "node:test";
import assert from "node:assert/strict";
import {
  blockedFacts,
  cardAwaitingCitation,
  cardStatusText,
  deliveryFacts,
  finalCheckFacts,
  findingCounts,
  findingsSummaryText,
  groupFindings,
  lineActions,
  lineModel,
  queueNotice,
  replacesDisplayedRun,
  runsNeedingHuman,
  reviewFindings,
  runDetailRows,
  stackModel,
} from "../lib/run-surface.ts";

const attempt = (overrides = {}) => ({
  at: 1000,
  ok: false,
  durationMs: 4200,
  command: "npm test",
  exitCode: 1,
  summary: "1 test failed",
  location: "test/a.test.mjs:4",
  output: "not ok 1 - thing",
  looksFlaky: false,
  ...overrides,
});

const card = (overrides = {}) => ({
  key: "C-01",
  id: "C-01",
  title: "Card one",
  status: "green",
  attempts: 1,
  lastError: null,
  proof: "observed",
  evidence: "verified with command",
  threadId: null,
  ...overrides,
});

const goal = (overrides = {}) => ({
  id: "run-1",
  projectId: "proj",
  objective: "Ship the thing",
  doneWhen: "",
  limits: "",
  planInput: "",
  attachments: [],
  definitionOfDone: "Done means verified",
  status: "running",
  startMode: "queue",
  error: null,
  blockedKind: null,
  finalCheckAttempts: [],
  baselineRefreshNotice: null,
  fixThreads: [],
  acceptance: null,
  acceptanceHistory: [],
  planMarkdown: null,
  plannerFeedback: null,
  previousPlanMarkdown: null,
  progress: { total: 1, pending: 0, running: 0, green: 1, blocked: 0 },
  cards: [card()],
  plannerThreadId: null,
  createdAt: 1000,
  updatedAt: 2000,
  origin: { kind: "board" },
  reviewPolicy: "commands-only",
  lane: "full",
  autonomy: "auto",
  planningMode: "one-shot",
  planGeneration: 1,
  planVersion: "abcdef0123456789",
  approval: null,
  provenance: { config: { source: "default" } },
  boardError: null,
  plan: { tasks: [], criteria: [] },
  currentWorkerThreadId: null,
  canReplan: false,
  replanLockedReason: null,
  git: null,
  worktreeNote: null,
  ...overrides,
});

// ------------------------------------------------------------------ stack

test("stackModel is empty with no runs and no queue", () => {
  const model = stackModel({ runs: [], focused: null, queued: [] });
  assert.deepEqual(model.groups, []);
  assert.equal(model.single, false);
  assert.equal(model.queue.count, 0);
});

test("stackModel collapses one healthy run to a single line", () => {
  const model = stackModel({
    runs: [goal({ status: "running" })],
    focused: goal({ status: "running" }),
    queued: [],
  });
  assert.equal(model.single, true);
  assert.deepEqual(model.groups.map((g) => g.kind), ["inflight"]);
});

test("stackModel keeps a single line even when it needs the human", () => {
  const model = stackModel({
    runs: [goal({ status: "awaiting_approval" })],
    focused: goal({ status: "awaiting_approval" }),
    queued: [],
  });
  assert.equal(model.single, true);
  assert.deepEqual(model.groups.map((g) => g.kind), ["needs"]);
});

test("stackModel groups the queue holders first and names what holds the queue", () => {
  const acceptance = goal({ id: "run-a", objective: "Accept me", status: "awaiting_acceptance" });
  const plan = goal({ id: "run-c", objective: "Approve me", status: "awaiting_approval" });
  const blocked = goal({ id: "run-b", objective: "Retry me", status: "blocked", blockedKind: "final_check" });
  const running = goal({ id: "run-e", objective: "Working", status: "running" });
  const model = stackModel({
    runs: [acceptance, plan, blocked, running],
    focused: acceptance,
    queued: [
      { id: "run-f", objective: "Queued one" },
      { id: "run-g", objective: "Queued two" },
    ],
  });
  assert.equal(model.single, false);
  assert.deepEqual(
    model.groups.map((g) => [g.kind, g.items.map((i) => i.id)]),
    [
      ["blockers", ["run-a", "run-c"]],
      ["needs", ["run-b"]],
      ["inflight", ["run-e"]],
    ],
  );
  assert.equal(model.queue.count, 2);
  assert.equal(model.queue.heldBy?.id, "run-a");
  assert.match(queueNotice(model.queue) ?? "", /2 queued — waiting on "Accept me" \(Awaiting acceptance\)/);
});

test("stackModel without a queue folds awaiting approvals into Needs you", () => {
  const plan = goal({ id: "run-c", status: "awaiting_approval" });
  const model = stackModel({ runs: [plan], focused: plan, queued: [] });
  assert.deepEqual(model.groups.map((g) => g.kind), ["needs"]);
  assert.equal(queueNotice(model.queue), null);
});

test("stackModel shows planning gates as Needs you and keeps gated planning holding the queue", () => {
  const planning = goal({ id: "run-p", status: "planning" });
  const labels = { "run-p": "Answer 2 planning questions" };
  const withoutQueue = stackModel({ runs: [planning], focused: planning, queued: [], gateLabels: labels });
  assert.deepEqual(withoutQueue.groups.map((g) => g.kind), ["needs"]);

  const withQueue = stackModel({
    runs: [planning],
    focused: planning,
    queued: [{ id: "run-q", objective: "Waiting" }],
    gateLabels: labels,
  });
  assert.deepEqual(withQueue.groups.map((g) => g.kind), ["blockers"]);
});

test("stackModel keeps the finished focused run after it leaves the active list", () => {
  const done = goal({ id: "run-d", status: "complete" });
  const other = goal({ id: "run-e", status: "running" });
  const model = stackModel({ runs: [other], focused: done, queued: [] });
  assert.deepEqual(
    model.groups.map((g) => [g.kind, g.items.map((i) => i.id)]),
    [
      ["inflight", ["run-e"]],
      ["done", ["run-d"]],
    ],
  );
});

test("stackModel counts a queued run in runs even without the queued list", () => {
  const queued = goal({ id: "run-q", status: "queued" });
  const running = goal({ id: "run-r", status: "running" });
  const model = stackModel({ runs: [queued, running], focused: running, queued: [] });
  assert.equal(model.queue.count, 1);
  assert.deepEqual(model.groups.map((g) => g.kind), ["inflight"]);
});

// ----------------------------------------------------------------- state line

test("state line maps every status to a headline", () => {
  for (const status of [
    "planning",
    "awaiting_approval",
    "running",
    "paused",
    "awaiting_review",
    "awaiting_acceptance",
    "blocked",
    "complete",
    "failed",
    "cancelled",
  ]) {
    const model = lineModel(goal({ status }));
    assert.ok(model.headline.length > 0, `${status} has a headline`);
  }
});

test("state line does not leak internals and puts evidence caveats in the detail line", () => {
  const model = lineModel(
    goal({
      status: "complete",
      lane: "lite",
      autonomy: "supervised",
      planVersion: "abcdef0123456789",
      planGeneration: 4,
      provenance: { config: { source: "model" } },
      worktreeNote: "Working tree still has 1 uncommitted file(s): a.ts",
      cards: [
        card({
          review: {
            verdict: "passed",
            summary: "ok",
            citations: [],
            lenses: [],
            policy: "lenses",
            at: 1,
            backlog: [
              { lens: "ui", severity: "medium", file: "app.js", summary: "label", evidence: "line" },
              { lens: "correctness", severity: "low", file: "a.ts", summary: "naming" },
            ],
          },
        }),
      ],
    }),
  );
  assert.equal(model.headline, "Complete");
  assert.equal(model.primary, null);
  const text = [model.headline, model.reason ?? "", ...model.caveats].join(" ");
  assert.doesNotMatch(text, /abcdef|gen 4|generation|lite|supervised|model/);
  assert.ok(model.caveats.some((line) => /2 review findings \(1 medium, 1 low\)/.test(line)));
  assert.ok(model.caveats.some((line) => /uncommitted file/.test(line)));
  assert.deepEqual(model.more.map((a) => a.id), ["send-back", "follow-ups", "dismiss"]);
});

test("state line for a judged awaiting-review card exposes the citation need", () => {
  const g = goal({
    status: "awaiting_review",
    cards: [
      card({
        status: "awaiting_review",
        proof: "judged",
        plan: undefined,
      }),
    ],
  });
  g.plan = {
    tasks: [{ id: "C-01", criteriaIds: ["c1"] }],
    criteria: [{ id: "c1", text: "feels right" }],
  };
  const model = lineModel(g);
  assert.equal(model.headline, "Card C-01 needs review");
  assert.equal(model.primary?.id, "accept");
  assert.equal(cardAwaitingCitation(g)?.id, "C-01");
});

test("state line explains how a blocked final check failed", () => {
  const flaky = lineModel(
    goal({
      status: "blocked",
      blockedKind: "final_check",
      finalCheckAttempts: [attempt({ ok: true, at: 1 }), attempt({ looksFlaky: true, summary: "timeout after 30s", at: 2 })],
    }),
  );
  assert.equal(flaky.headline, "Final check failed — looks flaky");
  assert.equal(flaky.reason, "timeout after 30s");
  assert.equal(flaky.primary?.label, "Run final check again");

  const repeated = lineModel(
    goal({
      status: "blocked",
      blockedKind: "final_check",
      finalCheckAttempts: [attempt({ at: 1 }), attempt({ at: 2 })],
    }),
  );
  assert.equal(repeated.headline, "Final check failed 2x at the same point");

  const timeout = lineModel(
    goal({
      status: "blocked",
      blockedKind: "final_check",
      finalCheckAttempts: [attempt({ summary: "command timed out after 5m" })],
    }),
  );
  assert.equal(timeout.headline, "Final check timed out");
});

test("state line covers the other blocked kinds and retry labels", () => {
  const cardCtx = goal({
    status: "blocked",
    cards: [card({ status: "blocked", lastError: "tests failed" }), card({ key: "C-02", id: "C-02", status: "pending" })],
  });
  assert.equal(lineModel(cardCtx).headline, "Card C-01 blocked");
  assert.equal(lineModel(cardCtx).reason, "tests failed");
  assert.equal(blockedFacts(cardCtx).retryLabel, "Retry blocked card");

  const protectedCtx = lineModel(
    goal({ status: "blocked", blockedKind: "protected_file", error: "protected-path.ts changed" }),
  );
  assert.equal(protectedCtx.headline, "Protected files changed");
  assert.equal(protectedCtx.primary?.label, "Run final check again");

  const unreachable = lineModel(goal({ status: "blocked", blockedKind: "unreachable", error: "host gone" }));
  assert.equal(unreachable.headline, "Run unreachable");
  assert.equal(unreachable.reason, "host gone");
  assert.equal(unreachable.primary?.label, "Retry blocked goal");
});

test("state line shows the acceptance reason and keeps destructive actions out of the primary slot", () => {
  const model = lineModel(
    goal({
      status: "awaiting_acceptance",
      acceptance: {
        state: "pending",
        requestedAt: 1,
        decidedAt: null,
        comment: null,
        finalCheckAt: 1,
        reasons: ["Independent review lenses left 3 non-blocking findings"],
      },
    }),
  );
  assert.equal(model.primary?.id, "review-result");
  assert.equal(model.reason, "Independent review lenses left 3 non-blocking findings");
  const destructive = model.more.filter((a) => a.id === "send-back" || a.id === "dismiss");
  assert.equal(destructive.length, 2);
  assert.notEqual(model.primary?.id, "send-back");
  assert.notEqual(model.primary?.id, "dismiss");
});

test("lineActions puts Pause and Stop in the menu while running", () => {
  const actions = lineActions(goal({ status: "running" }));
  assert.equal(actions.primary, null);
  assert.deepEqual(actions.more.map((a) => a.id), ["pause", "stop"]);
});

test("lineActions commits judged acceptance down the accept action only", () => {
  assert.deepEqual(lineActions(goal({ status: "awaiting_review" })).primary, {
    id: "accept",
    label: "Accept card",
  });
});

// --------------------------------------------------------------- findings

const findingCard = (id, backlog) =>
  card({
    key: id,
    id,
    title: `Card ${id}`,
    review: {
      policy: "lenses",
      at: 1,
      verdict: "passed",
      summary: "ok",
      citations: [],
      lenses: [],
      backlog,
    },
  });

test("findings summary and counts match the backlog", () => {
  const g = goal({
    cards: [
      findingCard("A-01", [
        { lens: "ui", severity: "medium", file: "app.js", summary: "label mismatch" },
        { lens: "correctness", severity: "low", file: "app.js", summary: "naming" },
      ]),
      findingCard("A-02", [{ lens: "ui", severity: "low", summary: "no file" }]),
    ],
  });
  const rows = reviewFindings(g);
  assert.equal(rows.length, 3);
  assert.deepEqual(findingCounts(rows), { total: 3, medium: 1, low: 2 });
  assert.equal(findingsSummaryText(rows), "3 review findings (1 medium, 2 low)");
  assert.equal(findingsSummaryText([]), null);
});

test("groupFindings sorts by severity, groups by file and filters", () => {
  const g = goal({
    cards: [
      findingCard("A-01", [
        { lens: "ui", severity: "low", file: "z.js", summary: "low z" },
        { lens: "ui", severity: "medium", file: "b.js", summary: "medium b" },
        { lens: "correctness", severity: "medium", file: "a.js", summary: "medium a" },
        { lens: "ui", severity: "medium", file: "a.js", summary: "medium a2" },
      ]),
    ],
  });
  const rows = reviewFindings(g);
  const groups = groupFindings(rows);
  assert.deepEqual(groups.map((h) => h.severity), ["medium", "low"]);
  assert.deepEqual(groups[0].files.map((f) => [f.file, f.items.length]), [
    ["a.js", 2],
    ["b.js", 1],
  ]);
  assert.deepEqual(groups[1].files.map((f) => [f.file, f.items.length]), [["z.js", 1]]);
  assert.deepEqual(groupFindings(rows, { severity: "low" }).map((h) => h.severity), ["low"]);
  assert.equal(groupFindings(rows, { cardId: "missing" }).length, 0);
  assert.equal(groupFindings(rows, { cardId: "A-01", severity: "medium" })[0].items.length, 3);
});

// -------------------------------------------------------------- final check

test("finalCheckFacts reports repeat, flaky, passed-before and fix thread", () => {
  const facts = finalCheckFacts(
    goal({
      finalCheckAttempts: [
        attempt({ ok: true, at: 1, summary: "ok" }),
        attempt({ at: 2, looksFlaky: true, summary: "timed out" }),
        attempt({ at: 3, looksFlaky: true, summary: "timed out" }),
      ],
      fixThreads: [{ threadId: "thr-fix", at: 4 }],
    }),
  );
  assert.equal(facts.attempts.length, 3);
  assert.equal(facts.latestFailure?.at, 3);
  assert.equal(facts.latestPassing?.at, 1);
  assert.equal(facts.failureCountSame, 2);
  assert.equal(facts.passedBefore, true);
  assert.equal(facts.looksFlaky, true);
  assert.equal(facts.timedOut, true);
  assert.equal(facts.latestFixThread?.threadId, "thr-fix");
});

// ------------------------------------------------------------ room details

test("runDetailRows carries the internals that the state line dropped", () => {
  const rows = runDetailRows(
    goal({
      lane: "lite",
      autonomy: "supervised",
      planVersion: "abcdef0123456789",
      planGeneration: 4,
      provenance: { config: { source: "model", overriddenBy: "human" } },
      git: { policy: { commit: "per-card", branch: "goal", push: "off" }, baseline: null, branch: null, commits: [], pushed: null, notes: [] },
    }),
  );
  const byLabel = Object.fromEntries(rows.map((row) => [row.label, row.value]));
  assert.equal(byLabel.Plan, "abcdef0123 · generation 4");
  assert.equal(byLabel.Lane, "lite");
  assert.equal(byLabel.Autonomy, "supervised");
  assert.equal(byLabel.Config, "model · human");
  assert.equal(byLabel["Git delivery"], "commit per-card · branch goal · push off");
});

test("deliveryFacts exposes workspace state and worktree baseline notes", () => {
  const facts = deliveryFacts(
    goal({
      workspace: { type: "managed-worktree", hostId: "h1", rootPath: "/work/goal", branch: "bb/goal" },
      workspaceState: "ready",
      workspaceError: null,
      worktreeNote: "Working tree still has 1 uncommitted file(s): a.ts",
      baselineRefreshNotice: { at: 1, paths: ["a.ts", "b.ts"] },
      boardError: "offline",
      git: { policy: { commit: "off", branch: "off", push: "off" }, baseline: null, branch: null, commits: [], pushed: null, notes: ["skipped"] },
    }),
  );
  assert.match(facts.worktreeNote ?? "", /uncommitted/);
  assert.deepEqual(facts.workspace, { rootPath: "/work/goal", branch: "bb/goal", hostId: "h1" });
  assert.equal(facts.workspaceState, "ready");
  assert.equal(facts.workspaceError, null);
  assert.match(facts.baseline ?? "", /Protected baseline refreshed \(2 files\).*a\.ts, b\.ts/);
  assert.deepEqual(facts.gitNotes, ["skipped"]);
  assert.equal(facts.boardError, "offline");
});

test("finalCheckFacts treats the last attempt as latest even when an earlier one failed", () => {
  const facts = finalCheckFacts(
    goal({
      finalCheckAttempts: [
        attempt({ at: 1, ok: false, summary: "old failure", looksFlaky: true }),
        attempt({ at: 2, ok: true, exitCode: 0, summary: "all green" }),
      ],
    }),
  );
  assert.equal(facts.latest?.at, 2);
  assert.equal(facts.latest?.ok, true);
  assert.equal(facts.passedBefore, false);
  assert.equal(facts.failureCountSame, 0);
  assert.equal(facts.looksFlaky, false);
  assert.equal(facts.timedOut, false);
  assert.equal(facts.latestFailure?.at, 1);
});

test("lineActions only offers Re-plan when the run reports canReplan", () => {
  const threadPlanning = goal({
    status: "planning",
    origin: { kind: "thread", threadId: "thr-1" },
    canReplan: true,
  });
  assert.deepEqual(lineActions(threadPlanning).more.map((a) => a.id), ["replan", "stop"]);
  assert.deepEqual(
    lineActions({ ...threadPlanning, status: "paused" }).more.map((a) => a.id),
    ["replan", "stop"],
  );
  assert.deepEqual(
    lineActions({ ...threadPlanning, status: "running" }).more.map((a) => a.id),
    ["pause", "replan", "stop"],
  );
  assert.deepEqual(
    lineActions(goal({ status: "awaiting_approval", canReplan: false })).more.map((a) => a.id),
    ["stop"],
  );
  assert.deepEqual(
    lineActions(goal({ status: "awaiting_acceptance", canReplan: false })).more.map((a) => a.id),
    ["send-back", "follow-ups", "dismiss"],
  );
  assert.deepEqual(
    lineActions(goal({ status: "complete", canReplan: false })).more.map((a) => a.id),
    ["send-back", "follow-ups", "dismiss"],
  );
});

test("lineModel surfaces a run error unless the reason already shows it", () => {
  const planning = lineModel(goal({ status: "planning", error: "planner thread missing" }));
  assert.ok(planning.caveats.includes("planner thread missing"));
  const blocked = lineModel(
    goal({
      status: "blocked",
      blockedKind: "final_check",
      error: "same failure",
      finalCheckAttempts: [attempt({ summary: "same failure" })],
    }),
  );
  assert.equal(blocked.reason, "same failure");
  assert.equal(blocked.caveats.includes("same failure"), false);
});

test("stackModel shows recent finished runs beside active work", () => {
  const complete = goal({ id: "run-d", status: "complete" });
  const failed = goal({ id: "run-f", status: "failed" });
  const running = goal({ id: "run-r", status: "running" });
  const model = stackModel({
    runs: [running],
    finished: [failed, complete],
    focused: running,
    queued: [],
  });
  assert.deepEqual(
    model.groups.map((g) => [g.kind, g.items.map((i) => i.id)]),
    [
      ["inflight", ["run-r"]],
      ["done", ["run-f", "run-d"]],
    ],
  );
  assert.equal(model.single, false);
  const deduped = stackModel({
    runs: [],
    finished: [complete],
    focused: complete,
    queued: [],
  });
  assert.deepEqual(deduped.groups.map((g) => g.items.map((i) => i.id)), [["run-d"]]);
  assert.equal(deduped.single, true);
  const idle = stackModel({
    runs: [],
    finished: [failed, complete],
    focused: failed,
    queued: [],
  });
  assert.deepEqual(idle.groups.map((g) => g.items.map((i) => i.id)), [["run-f"]]);
  assert.equal(idle.single, true);
});

test("deliveryFacts exposes Git delivery writes alongside notes", () => {
  const facts = deliveryFacts(
    goal({
      git: {
        policy: { commit: "per-card", branch: "goal", push: "branch" },
        disabled: true,
        prepared: true,
        baseline: { head: "1234567890abcdef", dirty: ["a.ts"] },
        branch: "goal/run-1",
        commits: [
          { at: 5, cardKey: "C-01", sha: "abcdef1234567890", message: "orchestrate card C-01" },
        ],
        pushed: "branch",
        notes: ["push skipped"],
      },
    }),
  );
  assert.deepEqual(facts.git, {
    disabled: true,
    branch: "goal/run-1",
    pushed: "branch",
    baseline: "1234567890ab · 1 dirty file",
    commits: [
      { sha: "abcdef1234567890", cardKey: "C-01", message: "orchestrate card C-01" },
    ],
  });
  assert.deepEqual(facts.gitNotes, ["push skipped"]);
});

test("runDetailRows includes the auto-follow parent run", () => {
  const rows = runDetailRows(
    goal({
      autoFollow: {
        parentRunId: "run-parent",
        maxCards: 3,
        items: ["one", "two"],
      },
    }),
  );
  const byLabel = Object.fromEntries(rows.map((row) => [row.label, row.value]));
  assert.equal(byLabel["Auto-follow parent"], "run-parent");
});

test("runDetailRows keeps the acceptance decision reachable from the run room", () => {
  const rows = runDetailRows(
    goal({
      status: "complete",
      acceptance: {
        state: "accepted",
        requestedAt: 1,
        decidedAt: 2,
        comment: "evidence checks out",
        finalCheckAt: 1,
        reasons: ["review findings in the backlog"],
      },
    }),
  );
  const byLabel = Object.fromEntries(rows.map((row) => [row.label, row.value]));
  assert.equal(
    byLabel["Acceptance"],
    "accepted — evidence checks out — (review findings in the backlog)",
  );
});

test("cardStatusText names both the card status and its proof kind", () => {
  assert.equal(cardStatusText(card({ status: "green", proof: "observed" })), "verified · observed proof");
  assert.equal(cardStatusText(card({ status: "green", proof: "judged" })), "verified · judged proof");
  assert.equal(
    cardStatusText(card({ status: "awaiting_review", proof: "judged" })),
    "needs review · judged proof",
  );
  assert.equal(cardStatusText(card({ status: "blocked", proof: "observed" })), "blocked · observed proof");
});

test("runsNeedingHuman lists active runs waiting on a human, never queued or finished", () => {
  const runs = [
    goal({ id: "run-await", status: "awaiting_acceptance" }),
    goal({ id: "run-running", status: "running" }),
    goal({ id: "run-queued", status: "queued" }),
    goal({ id: "run-done", status: "complete" }),
    goal({ id: "run-failed", status: "failed" }),
    goal({ id: "run-planning", status: "planning" }),
    goal({ id: "run-paused", status: "paused" }),
  ];
  const selected = runsNeedingHuman(runs, { "run-planning": "Answer 1 planning question" });
  assert.deepEqual(
    selected.map((run) => run.id),
    ["run-await", "run-planning", "run-paused"],
  );
});

test("a run update only replaces the displayed run when it is that run", () => {
  assert.equal(replacesDisplayedRun("run-a", "run-a"), true);
  assert.equal(replacesDisplayedRun("run-a", "run-b"), false);
  assert.equal(replacesDisplayedRun(null, "run-b"), false);
});
