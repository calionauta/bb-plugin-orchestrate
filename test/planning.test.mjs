import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { setPlanningPollIntervalForTests } from "../server.ts";
import { setBbCliRunnerForTests } from "../lib/bb-cli.ts";

const criteria = [
  { id: "c-1", criterion: "Export produces a CSV file", verify: "npm test", command: "npm test" },
];
const tasks = [
  {
    id: "T-1",
    title: "Add export",
    description: "Add the CSV export button and endpoint",
    files: ["src/export.ts"],
    deps: [],
    criteriaIds: ["c-1"],
  },
];
const noInterface = {
  required: false,
  reason: "",
  surfaces: [],
  workPattern: "",
  decisionQuestion: "",
  comparisonRequired: false,
  existingPattern: "",
  constraints: [],
  missingEvidence: [],
  reactionPrompt: "",
};
const shapeResult = {
  scope: "Add CSV export",
  questions: [],
  assumptions: ["Existing reports page"],
  criteria,
  interface: noInterface,
  risks: [],
  scopeChallenge: "",
};
const critiqueResult = {
  issues: ["Clarify criteria"],
  scope: "Add CSV export",
  questions: ["Where should the export live?"],
  assumptions: ["Existing reports page"],
  criteria,
  interface: {
    required: true,
    reason: "Adds a visible export control",
    surfaces: ["reports page"],
    workPattern: "Operate",
    decisionQuestion: "Where should export live?",
    comparisonRequired: true,
    existingPattern: "",
    constraints: ["Existing design system"],
    missingEvidence: [],
    reactionPrompt: "What is your first reaction to the reports page today?",
  },
  risks: ["Large export files"],
  tasks,
  scopeChallenge: "",
  notes: "Plan ready",
};
const interfaceOutput = {
  breadth: 2,
  proposals: [
    { id: "A", title: "Toolbar button", tradeoff: "Less discoverable", scopeCoverage: {} },
    { id: "B", title: "Row menu", tradeoff: "Extra click", scopeCoverage: {} },
  ],
  hybrid: { id: "AB", title: "Toolbar plus row menu", tradeoff: "More code", scopeCoverage: {} },
  contrast: { route: "pick-ready", provenance: "deterministic-cap" },
};

async function waitFor(fn, label, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(10);
  }
}

function installWorkflowFake() {
  const runs = new Map();
  const calls = [];
  let sequence = 0;
  const fake = async (args, timeoutMs, cwd) => {
    calls.push({ args, timeoutMs, cwd });
    if (args[0] === "workflows" && args[1] === "run") {
      const runId = `wfr_${++sequence}`;
      runs.set(runId, {
        status: "running",
        result: null,
        error: null,
        script: args[args.indexOf("--script") + 1],
        args: JSON.parse(args[args.indexOf("--args") + 1]),
      });
      return { stdout: JSON.stringify({ runId, name: "test", status: "queued" }), stderr: "" };
    }
    if (args[0] === "workflows" && args[1] === "status") {
      const run = runs.get(args[2]);
      if (run === undefined) throw new Error(`unknown workflow run ${args[2]}`);
      return {
        stdout: JSON.stringify({
          runId: args[2],
          status: run.status,
          result: run.result,
          error: run.error,
        }),
        stderr: "",
      };
    }
    if (args[0] === "workflows" && args[1] === "stop") {
      const run = runs.get(args[2]);
      if (run !== undefined && run.status === "running") run.status = "cancelled";
      return { stdout: "{}", stderr: "" };
    }
    throw new Error(`unexpected bb CLI call: ${args.slice(0, 2).join(" ")}`);
  };
  setBbCliRunnerForTests(fake);
  return { runs, calls };
}

function accept(run) {
  run.status = "succeeded";
  run.result = run.result ?? {};
}

async function setup() {
  setPlanningPollIntervalForTests(10);
  const { bb, harness } = createFakePluginHost({
    pluginId: "orchestrate",
    settings: { watchdogEnabled: false },
    sdk: {
      projects: {
        list: async () => [{ id: "p1", name: "Repo" }],
        get: async ({ projectId }) => ({
          id: projectId,
          name: "Repo",
          sources: [{ hostId: "h1", path: "/repo", isDefault: true }],
        }),
      },
      providers: {
        list: async () => [{ id: "pi" }],
        models: async () => ({
          models: [{ model: "harness-coding", isDefault: true, defaultReasoningEffort: "medium" }],
        }),
      },
      system: { config: async () => ({ primaryHostId: "h1" }) },
    },
  });
  await plugin(bb);
  return { bb, harness };
}

async function getSession(harness, sessionId) {
  return (await harness.behavior.callRpc("planning_get", { sessionId })).session;
}

async function waitSession(harness, sessionId, predicate, label) {
  return waitFor(async () => {
    const session = await getSession(harness, sessionId);
    return session && predicate(session) ? session : null;
  }, label);
}

test("structured planning runs shape, plan+critic, questions, interface pick, lint and conditional plan review with persisted state", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });

  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    request: "Add CSV export to reports",
    doneWhen: "npm test",
  });
  const sessionId = started.session.id;
  assert.equal(started.session.stage, "shape");
  assert.equal(started.session.inFlight.workflowRunId, "wfr_1");

  workflows.runs.get("wfr_1").result = shapeResult;
  accept(workflows.runs.get("wfr_1"));
  const atPlan = await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "plan" && session.inFlight?.workflowRunId === "wfr_2",
    "plan workflow started",
  );
  assert.equal(atPlan.generation, 1);
  assert.equal(atPlan.stageRecords.find((record) => record.stage === "shape")?.status, "succeeded");

  workflows.runs.get("wfr_2").result = critiqueResult;
  accept(workflows.runs.get("wfr_2"));
  const waitingQuestions = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "waiting" && session.waitingFor === "questions",
    "questions gate",
  );
  assert.deepEqual(waitingQuestions.plan.issues, ["Clarify criteria"]);
  assert.ok(
    waitingQuestions.stageRecords.some((record) => record.stage === "critique" && record.status === "succeeded"),
    "critic output is recorded as its own durable stage",
  );

  const answered = await env.harness.behavior.callRpc("planning_answer_questions", {
    sessionId,
    generation: waitingQuestions.generation,
    version: waitingQuestions.version,
    answers: [{ question: "Where should the export live?", answer: "Reports toolbar" }],
  });
  assert.equal(answered.session.status, "waiting");
  assert.equal(answered.session.waitingFor, "first-reaction");
  assert.equal(answerReceiptCount(answered.session), 1);

  const reacted = await env.harness.behavior.callRpc("planning_first_reaction", {
    sessionId,
    generation: answered.session.generation,
    version: answered.session.version,
    text: "The page is busy; one primary export action is enough.",
  });
  assert.equal(reacted.session.inFlight?.workflowRunId, "wfr_3");

  workflows.runs.get("wfr_3").result = interfaceOutput;
  accept(workflows.runs.get("wfr_3"));
  const waitingPick = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "waiting" && session.waitingFor === "interface-pick",
    "interface pick gate",
  );
  assert.equal(waitingPick.firstReaction.text, "The page is busy; one primary export action is enough.");

  const picked = await env.harness.behavior.callRpc("planning_interface_pick", {
    sessionId,
    generation: waitingPick.generation,
    version: waitingPick.version,
    optionId: "A",
    agreementNote: "Matches first reaction",
  });
  assert.equal(picked.session.stage, "plan-review");
  const reviewing = await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "plan-review" && session.inFlight?.workflowRunId === "wfr_4",
    "conditional plan review started",
  );
  assert.match(reviewing.planVersion, /^[0-9a-f]{12,}$/);
  assert.equal(reviewing.interfaceSelection.selected.id, "A");
  assert.deepEqual(reviewing.interfaceSelection.rejected, ["B", "AB"]);

  workflows.runs.get("wfr_4").result = { verdict: "approved", notes: ["Scope matches criteria"], blocking: [] };
  accept(workflows.runs.get("wfr_4"));
  const complete = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "complete",
    "planning complete",
  );
  assert.equal(complete.stage, "done");
  assert.equal(complete.planReview.source, "workflow");
  assert.equal(complete.planReview.verdict, "approved");
  const stages = complete.stageRecords.map((record) => record.stage);
  for (const stage of ["shape", "plan", "critique", "questions", "interface", "lint", "plan-review"]) {
    assert.ok(stages.includes(stage), `stage ${stage} persisted`);
  }
  const kinds = complete.receipts.map((receipt) => receipt.kind);
  for (const kind of ["answers", "first-reaction", "interface-selection", "lint", "plan-review"]) {
    assert.ok(kinds.includes(kind), `receipt ${kind} persisted`);
  }
  const selectionReceipt = complete.receipts.find((receipt) => receipt.kind === "interface-selection");
  assert.equal(selectionReceipt.payload.planVersion, complete.planVersion);

  const db = env.bb.storage.database();
  const row = db.prepare("SELECT payload, generation, version FROM planning_sessions WHERE id = ?").get(sessionId);
  assert.equal(JSON.parse(row.payload).stage, "done");
  assert.ok(row.generation >= 1 && row.version >= 1);
  const recordRows = db.prepare("SELECT COUNT(*) AS n FROM planning_stage_records WHERE session_id = ?").get(sessionId);
  assert.equal(recordRows.n, complete.stageRecords.length);
  const receiptRows = db.prepare("SELECT COUNT(*) AS n FROM planning_receipts WHERE session_id = ?").get(sessionId);
  assert.equal(receiptRows.n, complete.receipts.length);
  const shapeRow = db
    .prepare("SELECT output FROM planning_stage_records WHERE session_id = ? AND stage = 'shape'")
    .get(sessionId);
  assert.equal(JSON.parse(shapeRow.output).scope, "Add CSV export");
});

function answerReceiptCount(session) {
  return session.receipts.filter((receipt) => receipt.kind === "answers").length;
}

test("one-shot planning path runs the single-pass planner with lint and skips questions/interface/plan-review", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });

  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    mode: "one-shot",
    request: "Add a status badge",
  });
  const sessionId = started.session.id;
  assert.equal(started.session.stage, "one-shot");
  assert.equal(workflows.runs.size, 1);
  assert.match(workflows.runs.get("wfr_1").script, /one-shot|single-pass/i);

  workflows.runs.get("wfr_1").result = {
    scope: "Add a status badge",
    questions: [],
    assumptions: [],
    criteria,
    tasks,
    existingPattern: "Existing badge component",
    requiresInterfaceDecision: false,
    interfaceReason: "",
    risks: [],
    scopeChallenge: "",
    notes: "Single-pass plan",
  };
  accept(workflows.runs.get("wfr_1"));
  const complete = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "complete",
    "one-shot planning complete",
  );
  assert.equal(complete.stage, "done");
  assert.equal(complete.planReview, null);
  assert.ok(complete.planVersion);
  assert.deepEqual(
    complete.stageRecords.filter((record) => record.status === "succeeded").map((record) => record.stage),
    ["one-shot", "lint"],
  );
  assert.equal(workflows.runs.size, 1, "one-shot does not start interface or plan-review workflows");
});

test("structured full planning skips plan review when deterministic lint and triggers are clean", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });

  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    request: "Add a status badge",
  });
  const sessionId = started.session.id;
  workflows.runs.get("wfr_1").result = shapeResult;
  accept(workflows.runs.get("wfr_1"));
  await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "plan" && session.inFlight?.workflowRunId === "wfr_2",
    "plan workflow started",
  );
  workflows.runs.get("wfr_2").result = {
    ...critiqueResult,
    questions: [],
    interface: noInterface,
    issues: [],
    tasks: [{ ...tasks[0], description: "Toggle the status badge" }],
  };
  accept(workflows.runs.get("wfr_2"));
  const complete = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "complete",
    "lint-only complete",
  );
  assert.equal(complete.planReview.source, "deterministic-lint-only");
  assert.equal(workflows.runs.size, 2, "no plan-review workflow was started");
  assert.ok(complete.stageRecords.some((record) => record.stage === "plan-review" && record.status === "skipped"));
});

test("planning cancel and revision reject stale workflow output and stop orphaned runs", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });

  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    request: "Add CSV export",
  });
  const sessionId = started.session.id;
  await assert.rejects(
    () =>
      env.harness.behavior.callRpc("planning_cancel", {
        sessionId,
        generation: 99,
        version: started.session.version,
      }),
    /stale_output/,
  );
  const cancelled = await env.harness.behavior.callRpc("planning_cancel", {
    sessionId,
    generation: started.session.generation,
    version: started.session.version,
  });
  assert.equal(cancelled.session.status, "cancelled");
  assert.equal(workflows.runs.get("wfr_1").status, "cancelled", "cancel stops the in-flight workflow");
  workflows.runs.get("wfr_1").result = shapeResult;
  workflows.runs.get("wfr_1").status = "succeeded";
  await delay(50);
  const stillCancelled = await getSession(env.harness, sessionId);
  assert.equal(stillCancelled.status, "cancelled");
  assert.equal(stillCancelled.shape, null, "late workflow output is dropped");
  assert.equal(
    stillCancelled.stageRecords.filter((record) => record.stage === "shape" && record.status === "succeeded").length,
    0,
  );

  const second = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    request: "Add another export",
  });
  const revised = await env.harness.behavior.callRpc("planning_revise", {
    sessionId: second.session.id,
    generation: second.session.generation,
    version: second.session.version,
    feedback: "Narrow the scope first",
  });
  assert.equal(revised.session.generation, second.session.generation + 1);
  assert.equal(revised.session.inFlight.workflowRunId, "wfr_3");
  const staleRunId = second.session.inFlight.workflowRunId;
  assert.equal(workflows.runs.get(staleRunId).status, "cancelled");
  workflows.runs.get(staleRunId).result = { ...shapeResult, scope: "STALE OUTPUT" };
  workflows.runs.get(staleRunId).status = "succeeded";
  workflows.runs.get("wfr_3").result = { ...shapeResult, scope: "Narrowed scope" };
  accept(workflows.runs.get("wfr_3"));
  const movedOn = await waitSession(
    env.harness,
    second.session.id,
    (session) => session.stage === "plan" && session.inFlight?.workflowRunId === "wfr_4",
    "new generation plan started",
  );
  assert.equal(movedOn.shape.scope, "Narrowed scope");
  assert.equal(
    movedOn.stageRecords.some((record) => record.error === "superseded by plan revision"),
    true,
  );
});

test("planning sessions recover after a plugin restart without duplicating persisted outputs", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });

  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    request: "Add CSV export",
  });
  const sessionId = started.session.id;
  const runId = started.session.inFlight.workflowRunId;
  assert.equal(workflows.runs.size, 1, JSON.stringify(workflows.calls.map((c) => c.args.slice(0, 2))));

  const { harness: restarted } = await env.harness.lifecycle.reload(plugin);
  const recovered = await waitSession(
    restarted,
    sessionId,
    (session) => session.stage === "shape" && session.inFlight?.workflowRunId === runId,
    "recovered in-flight stage",
  );
  assert.equal(recovered.generation, 1);
  assert.equal(workflows.runs.size, 1, "recovery reattaches instead of starting a duplicate workflow");

  workflows.runs.get(runId).result = shapeResult;
  accept(workflows.runs.get(runId));
  const atPlan = await waitSession(
    restarted,
    sessionId,
    (session) => session.stage === "plan" && session.inFlight?.workflowRunId === "wfr_2",
    "continued after restart",
  );
  assert.equal(atPlan.stageRecords.filter((record) => record.stage === "shape").length, 1);
  assert.equal(
    atPlan.stageRecords.filter((record) => record.stage === "shape" && record.status === "succeeded").length,
    1,
  );
  await restarted.lifecycle.dispose();
});
