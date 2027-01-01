import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, { setPlanningPollIntervalForTests } from "../server.ts";
import { setBbCliRunnerForTests } from "../lib/bb-cli.ts";
import { buildStageDescriptor, createPlanningSession, fitStageArgs, grillDecisionsPromptBlock, lintPlanWithDowngrade, MAX_WORKFLOW_ARGS_BYTES, normalizePlanningGrill, normalizePlanningQuestions, PlanningError, PlanningRunner, planReviewTriggers } from "../lib/planning.ts";
import { normalizeRunPlan } from "../lib/run.ts";

const criteria = [
  { id: "c-1", criterion: "Export produces a CSV file", verify: "npm test", command: "npm test" },
];

test("lintPlanWithDowngrade lowers auto to supervised for judged criteria instead of failing the session", () => {
  const plan = normalizeRunPlan(
    {
      tasks: [{ id: "T-1", title: "Add docs", description: "Document it", files: ["README.md"], deps: [], criteriaIds: ["c-1"] }],
      criteria: [{ id: "c-1", criterion: "README documents it", verify: "human reads README", command: "" }],
    },
    { planGeneration: 1 },
  );
  const linted = lintPlanWithDowngrade(plan, "auto");
  assert.equal(linted.downgraded, true);
  assert.equal(linted.autonomy, "supervised");
  assert.deepEqual(linted.issues, []);
  const okay = normalizeRunPlan(
    {
      tasks: [{ id: "T-1", title: "Add docs", description: "Document it", files: ["README.md"], deps: [], criteriaIds: ["c-1"] }],
      criteria: [{ id: "c-1", criterion: "README documents it", verify: "grep", command: "rg README.md" }],
    },
    { planGeneration: 1 },
  );
  assert.equal(lintPlanWithDowngrade(okay, "auto").downgraded, false);
});

test("runLint drops stale snapshots after an async repo scan instead of overwriting cancel or revision", async () => {
  const makeSession = () => {
    const session = createPlanningSession(
      {
        projectId: "p1",
        projectRoot: "/repo",
        origin: { kind: "thread", threadId: "th_1" },
        mode: "one-shot",
        lane: "lite",
        autonomy: "supervised",
        request: "Do X",
      },
      1000,
    );
    session.stage = "lint";
    session.plan = {
      tasks: [{ id: "T1", title: "A", description: "Do A", files: ["lib/a.ts"], deps: [], criteriaIds: ["c1"], ui: false }],
      criteria: [{ id: "c1", criterion: "Works", verify: "node --test a.test.mjs 'alpha'", command: "node --test a.test.mjs 'alpha'" }],
      questions: [],
      interface: null,
    };
    return session;
  };
  for (const mutate of [
    (session) => {
      session.status = "cancelled";
      session.version += 1;
    },
    (session) => {
      session.generation += 1;
      session.version += 1;
    },
  ]) {
    const initial = makeSession();
    const rows = new Map([[initial.id, JSON.stringify(initial)]]);
    const store = {
      get: (id) => (rows.has(id) ? JSON.parse(rows.get(id)) : null),
      save: (session) => rows.set(session.id, JSON.stringify(session)),
      list: () => [...rows.values()].map((raw) => JSON.parse(raw)),
    };
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const runner = new PlanningRunner({
      store,
      executor: {},
      repoFiles: async () => {
        await gate;
        return new Map([["lib/a.ts", 5]]);
      },
    });
    const snapshot = store.get(initial.id);
    const pending = runner["runLint"](snapshot);
    const concurrent = store.get(initial.id);
    mutate(concurrent);
    store.save(concurrent);
    const expected = JSON.stringify(concurrent);
    release();
    await pending;
    assert.equal(JSON.stringify(store.get(initial.id)), expected, "concurrent mutation must survive the repo scan");
  }
});

test("fitStageArgs keeps bb workflows run args under the Linux argv limit", () => {
  const big = "x".repeat(60_000);
  const fitted = fitStageArgs("interface", {
    request: "r",
    previous: [big],
    prompts: { interfaceProposal: big },
  });
  assert.ok(JSON.stringify(fitted.args).length <= MAX_WORKFLOW_ARGS_BYTES);
  assert.deepEqual(fitted.dropped, ["prompts"]);
  assert.equal(fitted.args.prompts, undefined);
  assert.equal(fitted.args.previous.length, 1);
  assert.throws(
    () => fitStageArgs("plan", { request: "r".repeat(MAX_WORKFLOW_ARGS_BYTES + 1) }),
    /stage_args_too_large/,
  );
});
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
  const fake = async (args, timeoutMs, cwd, env) => {
    calls.push({ args, timeoutMs, cwd, env });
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
      const omitted = run.result !== null && JSON.stringify(run.result).length > 512;
      return {
        stdout: JSON.stringify({
          runId: args[2],
          status: run.status,
          result: omitted ? null : run.result,
          resultAvailable: run.result !== null,
          error: run.error,
        }),
        stderr: "",
      };
    }
    if (args[0] === "workflows" && args[1] === "history") {
      const run = runs.get(args[2]);
      if (run === undefined) throw new Error(`unknown workflow run ${args[2]}`);
      return {
        stdout: `${JSON.stringify({ type: "run", id: args[2], status: run.status, result: run.result })}\n`,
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

async function setup({ threads: threadOverrides = {} } = {}) {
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
      files: {
        read: async ({ path }) => {
          const content = JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [] }, null, 2) + "\n";
          return { content, contentEncoding: "utf8", sha256: "0", path, sizeBytes: content.length };
        },
        write: async ({ content, contentEncoding }) => {
          const text = contentEncoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
          return { outcome: "written", sha256: "0", sizeBytes: text.length };
        },
        remove: async ({ path }) => ({ outcome: "removed", path }),
        list: async () => ({ files: [], truncated: false }),
      },
      providers: {
        list: async () => [{ id: "pi" }],
        models: async () => ({
          models: [{ model: "harness-coding", isDefault: true, defaultReasoningEffort: "medium" }],
        }),
      },
      threads: {
        list: async ({ projectId }) => (projectId === "p1" ? [{ id: "th_board" }] : []),
        spawn: async (args) =>
          makeThreadResponse({ id: `th_question_host_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, providerId: "pi", title: args.title ?? "" }),
        send: async () => ({}),
        get: async ({ threadId }) => ({
          id: threadId,
          title: threadId,
          status: "idle",
          visibility: "visible",
          archivedAt: null,
          deletedAt: null,
          originPluginId: null,
          updatedAt: 1,
        }),
        getPluginMetadata: async () => ({}),
        ...threadOverrides,
      },
      system: { config: async () => ({ primaryHostId: "h1" }) },
    },
  });
  await plugin(bb);
  await harness.behavior.callRpc("roles_save", {
    roles: [
      { name: "coordinator", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Host questions." },
    ],
  });
  await harness.behavior.callRpc("stages_save", { bindings: [{ stage: "coordinator", role: "coordinator" }] });
  return { bb, harness };
}

test("structured planning questions require 2-4 options and a recommended option while legacy strings normalize with no options", () => {
  assert.deepEqual(
    normalizePlanningQuestions([
      {
        id: "q1",
        question: "Where should it live?",
        options: [{ label: "Toolbar", description: "Top bar" }, { label: "Row menu" }],
        recommended: "Toolbar",
      },
    ]),
    [
      {
        id: "q1",
        question: "Where should it live?",
        options: [{ label: "Toolbar", description: "Top bar" }, { label: "Row menu" }],
        recommended: "Toolbar",
      },
    ],
  );
  assert.throws(
    () =>
      normalizePlanningQuestions([
        { id: "q1", question: "Where?", options: [{ label: "Only one" }], recommended: "Only one" },
      ]),
    (error) => error instanceof PlanningError && /2-4 concrete options/.test(error.message),
  );
  assert.throws(
    () =>
      normalizePlanningQuestions([
        {
          id: "q1",
          question: "Where?",
          options: [{ label: "Toolbar" }, { label: "Menu" }],
          recommended: "Sidebar",
        },
      ]),
    (error) => error instanceof PlanningError && /not one of its options/.test(error.message),
  );
  assert.deepEqual(normalizePlanningQuestions(["Where?"]), [
    { id: "q1", question: "Where?", options: [] },
  ]);
});

test("grill decisions are injected as fixed decisions into every planner, critic, lite and one-shot prompt", async () => {
  const grill = normalizePlanningGrill({
    rounds: [
      {
        index: 1,
        answers: [{ id: "q1", question: "Where should it live?", answer: "Toolbar" }],
      },
    ],
    answeredAt: 5,
  });
  assert.ok(grill);
  assert.match(grillDecisionsPromptBlock(grill), /Where should it live\?/);
  const session = createPlanningSession(
    {
      projectId: "p1",
      projectRoot: "/repo",
      origin: { kind: "thread", threadId: "th_origin" },
      mode: "structured",
      request: "Do work",
      grill,
    },
    1000,
  );
  session.shape = {
    scope: "Do work",
    questions: [],
    assumptions: [],
    criteria,
    interface: noInterface,
    risks: [],
    scopeChallenge: "",
  };
  for (const [script, stage] of [
    ["shape-workflow.js", "shape"],
    ["plan-workflow.js", "plan"],
    ["lite-plan-workflow.js", "lite-plan"],
    ["one-shot-plan-workflow.js", "one-shot"],
  ]) {
    const prompts = await renderWorkflowPrompts(script, buildStageDescriptor(session, stage).args);
    assert.ok(prompts.length > 0, `${script} built prompts`);
    for (const prompt of prompts) {
      assert.match(prompt, /Settled human decisions \(grill\)/);
      assert.match(prompt, /Where should it live\?/);
      assert.match(prompt, /Answer: Toolbar/);
    }
  }
});

test("thread-origin grill gates planning_start until the origin thread passes AskUserQuestion answers", async (t) => {
  const env = await setup();
  installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, input) => env.harness.behavior.callRpc(name, input);
  const created = await rpc("run_create", {
    projectId: "p1",
    objective: "Ship grilled run",
    originThreadId: "th_origin",
    planningMode: "structured",
    grill: true,
  });
  assert.equal(created.run.grill.status, "waiting");
  await assert.rejects(
    () =>
      rpc("planning_start", {
        projectId: "p1",
        originKind: "thread",
        originThreadId: "th_origin",
        targetId: created.run.id,
        mode: "structured",
        request: "Ship grilled run",
      }),
    /grill/i,
  );
  const started = await rpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    targetId: created.run.id,
    mode: "structured",
    request: "Ship grilled run",
    grill: {
      rounds: [
        { index: 1, answers: [{ id: "q1", question: "Where should it deploy?", answer: "Staging" }] },
      ],
      answeredAt: 42,
    },
  });
  assert.equal(started.session.grill.rounds[0].answers[0].answer, "Staging");
  const after = await rpc("run_get", { runId: created.run.id });
  assert.equal(after.run.grill.status, "answered");
  assert.equal(after.run.grill.rounds[0].answers[0].question, "Where should it deploy?");
  assert.equal(after.run.grill.threadId, "th_origin");
});

test("thread-origin Run creation accepts settled grillRounds and planning_start inherits the grill without re-asking", async (t) => {
  const env = await setup();
  installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, input) => env.harness.behavior.callRpc(name, input);
  const rounds = [
    { index: 1, answers: [{ id: "q1", question: "Where should it deploy?", answer: "Staging" }] },
  ];
  const created = await rpc("run_create", {
    projectId: "p1",
    objective: "Ship pre-grilled run",
    originThreadId: "th_origin",
    planningMode: "structured",
    grill: true,
    grillRounds: rounds,
  });
  assert.equal(created.run.grill.status, "answered");
  assert.equal(created.run.grill.rounds[0].answers[0].answer, "Staging");
  const started = await rpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    targetId: created.run.id,
    mode: "structured",
    request: "Ship pre-grilled run",
  });
  assert.equal(started.session.grill.rounds[0].answers[0].answer, "Staging");
  const after = await rpc("run_get", { runId: created.run.id });
  assert.equal(after.run.grill.status, "answered");
  assert.equal(after.run.grill.rounds[0].answers[0].question, "Where should it deploy?");
  await assert.rejects(
    () =>
      rpc("run_create", {
        projectId: "p1",
        objective: "Missing grill flag",
        originThreadId: "th_origin",
        grillRounds: rounds,
      }),
    /grillRounds requires grill: true/,
  );
});

async function getSession(harness, sessionId) {
  return (await harness.behavior.callRpc("planning_get", { sessionId })).session;
}

async function waitSession(harness, sessionId, predicate, label) {
  return waitFor(async () => {
    const session = await getSession(harness, sessionId);
    return session && predicate(session) ? session : null;
  }, label);
}

test("contract digest reaches planner args, prompts and is droppable under the argv budget", async () => {
  const digest = "## lib/a.ts\n1: export const A = 1;";
  const session = createPlanningSession(
    {
      projectId: "p1",
      projectRoot: "/repo",
      origin: { kind: "thread", threadId: "th_origin" },
      mode: "structured",
      request: "Do work",
      contractDigest: digest,
    },
    1000,
  );
  session.shape = {
    scope: "Do work",
    questions: [],
    assumptions: [],
    criteria,
    interface: noInterface,
    risks: [],
    scopeChallenge: "",
  };
  for (const stage of ["plan", "lite-plan", "one-shot"]) {
    const descriptor = buildStageDescriptor(session, stage);
    assert.equal(descriptor.args.contractDigest, digest, `${stage} args carry the contract digest`);
  }
  const prompts = await renderWorkflowPrompts("plan-workflow.js", buildStageDescriptor(session, "plan").args);
  assert.equal(prompts.length, 2, "plan workflow runs the planner and the critic");
  for (const prompt of prompts) assert.match(prompt, /## lib\/a\.ts\n1: export const A = 1;/);
  for (const [script, stage] of [["lite-plan-workflow.js", "lite-plan"], ["one-shot-plan-workflow.js", "one-shot"]]) {
    const stagePrompts = await renderWorkflowPrompts(script, buildStageDescriptor(session, stage).args);
    assert.equal(stagePrompts.length, 1, `${script} builds one prompt`);
    assert.match(stagePrompts[0], /Repository contract digest/);
    assert.match(stagePrompts[0], /## lib\/a\.ts\n1: export const A = 1;/);
  }
  const fitted = fitStageArgs("plan", { request: "r", contractDigest: "x".repeat(MAX_WORKFLOW_ARGS_BYTES + 10) });
  assert.deepEqual(fitted.dropped, ["contractDigest"]);
  assert.equal(fitted.args.contractDigest, undefined);
});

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

test("one-shot planning fails clearly when the planner requires a new interface direction", async (t) => {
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
    mode: "one-shot",
    request: "Design a new onboarding flow",
  });
  const run = workflows.runs.get(started.session.inFlight.workflowRunId);
  run.result = {
    scope: "Design a new onboarding flow",
    questions: [],
    assumptions: [],
    criteria,
    tasks,
    existingPattern: "",
    requiresInterfaceDecision: true,
    interfaceReason: "new screens",
    risks: [],
    scopeChallenge: "",
    notes: "",
  };
  accept(run);
  const failed = await waitSession(
    env.harness,
    started.session.id,
    (session) => session.status === "failed" || session.status === "complete",
    "one-shot planning fails on required interface",
  );
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /one_shot_requires_structured/);
  assert.equal(failed.stageRecords.at(-1).status, "failed");
  assert.equal(typeof failed.stageRecords.at(-1).failureClass, "string");
  assert.match(failed.stageRecords.at(-1).failureNote ?? "", /one_shot_requires_structured/);
  const failedRow = env.bb.storage
    .database()
    .prepare("SELECT failure_class, failure_note FROM planning_stage_records WHERE session_id = ? AND status = 'failed'")
    .get(started.session.id);
  assert.equal(typeof failedRow.failure_class, "string");
  assert.match(failedRow.failure_note ?? "", /one_shot_requires_structured/);
  const { harness: restarted } = await env.harness.lifecycle.reload(plugin);
  const reloadedSession = (await restarted.behavior.callRpc("planning_get", { sessionId: started.session.id })).session;
  const reloadedFailure = reloadedSession.stageRecords.find((record) => record.status === "failed");
  assert.equal(reloadedFailure.failureClass, failed.stageRecords.at(-1).failureClass);
  assert.match(reloadedFailure.failureNote ?? "", /one_shot_requires_structured/);
  await restarted.lifecycle.dispose();
  assert.equal(workflows.runs.size, 1, "one-shot does not start the interface workflow");
});

test("custom planning prompts receive the resolved UI creation reference", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });

  const current = (await env.harness.behavior.callRpc("config_get", null)).values;
  await env.harness.behavior.callRpc("config_save", {
    values: { ...current, shapePrompt: "CUSTOM SHAPE PROMPT" },
  });
  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    request: "Add a status badge",
  });
  assert.equal(started.session.stage, "shape");
  const shapePrompt = workflows.runs.get(started.session.inFlight.workflowRunId).args.prompts.shape;
  assert.match(shapePrompt, /CUSTOM SHAPE PROMPT/);
  assert.match(shapePrompt, /references\/ui-review\.md/);
  assert.match(shapePrompt, /~\/\.agents\/workflow-ui\.md/);
  assert.doesNotMatch(shapePrompt, /__SKILL_DIR__/);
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
    mode: "structured",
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
  assert.ok(stillCancelled.stageRecords.some((record) => record.status === "cancelled"));
  assert.ok(
    stillCancelled.stageRecords
      .filter((record) => record.status === "cancelled" || record.status === "stale")
      .every((record) => record.failureClass === undefined && record.failureNote === undefined),
  );

  const second = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    mode: "structured",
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
  assert.ok(
    movedOn.stageRecords
      .filter((record) => record.status === "stale")
      .every((record) => record.failureClass === undefined && record.failureNote === undefined),
  );
});

test("stale tokens, cancel and revision hold parity for both origins and both strategies", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  const oneShotResult = {
    scope: "Add CSV export",
    questions: [],
    assumptions: [],
    criteria,
    tasks,
    existingPattern: "",
    requiresInterfaceDecision: false,
    interfaceReason: "",
    risks: [],
    scopeChallenge: "",
    notes: "",
  };
  const cases = [
    { originKind: "thread", mode: "one-shot" },
    { originKind: "board", mode: "one-shot" },
    { originKind: "thread", mode: "structured" },
    { originKind: "board", mode: "structured" },
  ];
  for (const item of cases) {
    const label = `${item.originKind}/${item.mode}`;
    const start = async (request) =>
      (
        await rpc("planning_start", {
          projectId: "p1",
          originKind: item.originKind,
          originThreadId: item.originKind === "thread" ? "th_origin" : undefined,
          mode: item.mode,
          lane: "full",
          request,
        })
      ).session;

    const started = await start(`Cancel parity ${label}`);
    const runId = started.inFlight.workflowRunId;
    await assert.rejects(
      () => rpc("planning_cancel", { sessionId: started.id, generation: 99, version: started.version }),
      /stale_output/,
      `${label} rejects a stale cancel token`,
    );
    const cancelled = await rpc("planning_cancel", {
      sessionId: started.id,
      generation: started.generation,
      version: started.version,
    });
    assert.equal(cancelled.session.status, "cancelled", `${label} cancels`);
    assert.equal(workflows.runs.get(runId).status, "cancelled", `${label} stops the in-flight workflow`);
    workflows.runs.get(runId).result =
      item.mode === "one-shot" ? { ...oneShotResult, scope: "LATE OUTPUT" } : { ...shapeResult, scope: "LATE OUTPUT" };
    workflows.runs.get(runId).status = "succeeded";
    await delay(50);
    const stillCancelled = await getSession(env.harness, started.id);
    assert.equal(stillCancelled.status, "cancelled", `${label} late output does not revive the session`);
    assert.equal(stillCancelled.shape, null, `${label} drops late shape output`);
    assert.equal(stillCancelled.plan, null, `${label} drops late plan output`);
    assert.equal(
      stillCancelled.stageRecords.filter((record) => record.status === "succeeded").length,
      0,
      `${label} records no succeeded stage after cancel`,
    );

    const second = await start(`Revise parity ${label}`);
    const staleRunId = second.inFlight.workflowRunId;
    const revised = await rpc("planning_revise", {
      sessionId: second.id,
      generation: second.generation,
      version: second.version,
      feedback: "Narrow the scope",
    });
    assert.equal(revised.session.generation, second.generation + 1, `${label} revision bumps generation`);
    const nextRunId = revised.session.inFlight.workflowRunId;
    assert.notEqual(nextRunId, staleRunId, `${label} revision starts a fresh workflow`);
    assert.equal(workflows.runs.get(staleRunId).status, "cancelled", `${label} revision stops the old workflow`);
    workflows.runs.get(staleRunId).result =
      item.mode === "one-shot" ? { ...oneShotResult, scope: "STALE OUTPUT" } : { ...shapeResult, scope: "STALE OUTPUT" };
    workflows.runs.get(staleRunId).status = "succeeded";
    workflows.runs.get(nextRunId).result =
      item.mode === "one-shot" ? { ...oneShotResult, scope: "Narrowed scope" } : { ...shapeResult, scope: "Narrowed scope" };
    accept(workflows.runs.get(nextRunId));
    if (item.mode === "one-shot") {
      const complete = await waitSession(
        env.harness,
        second.id,
        (session) => session.status === "complete",
        `${label} revised one-shot complete`,
      );
      assert.equal(complete.plan.scope, "Narrowed scope", `${label} keeps the revised plan`);
      assert.ok(
        complete.stageRecords.some((record) => record.status === "stale" && record.error === "superseded by plan revision"),
        `${label} marks the superseded one-shot stage stale`,
      );
    } else {
      const movedOn = await waitSession(
        env.harness,
        second.id,
        (session) => session.stage === "plan" && typeof session.inFlight?.workflowRunId === "string",
        `${label} revised structured reaches plan`,
      );
      assert.equal(movedOn.shape.scope, "Narrowed scope", `${label} ignores stale shape output`);
      assert.ok(
        movedOn.stageRecords.some((record) => record.error === "superseded by plan revision"),
        `${label} marks the superseded shape stage stale`,
      );
      await rpc("planning_cancel", {
        sessionId: second.id,
        generation: movedOn.generation,
        version: movedOn.version,
      });
    }
  }
});

test("restart recovery reattaches in-flight planning for both origins and both strategies", async (t) => {
  t.after(() => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
  });
  const oneShotResult = {
    scope: "Add CSV export",
    questions: [],
    assumptions: [],
    criteria,
    tasks,
    existingPattern: "",
    requiresInterfaceDecision: false,
    interfaceReason: "",
    risks: [],
    scopeChallenge: "",
    notes: "",
  };
  const cases = [
    { originKind: "thread", mode: "one-shot" },
    { originKind: "board", mode: "one-shot" },
    { originKind: "thread", mode: "structured" },
    { originKind: "board", mode: "structured" },
  ];
  for (const item of cases) {
    const label = `${item.originKind}/${item.mode}`;
    const env = await setup();
    const workflows = installWorkflowFake();
    const started = (
      await env.harness.behavior.callRpc("planning_start", {
        projectId: "p1",
        originKind: item.originKind,
        originThreadId: item.originKind === "thread" ? "th_origin" : undefined,
        mode: item.mode,
        lane: "full",
        request: `Restart parity ${label}`,
      })
    ).session;
    const runId = started.inFlight.workflowRunId;
    assert.equal(workflows.runs.size, 1, `${label} starts one workflow`);
    const { harness: restarted } = await env.harness.lifecycle.reload(plugin);
    const recovered = await waitSession(
      restarted,
      started.id,
      (session) => session.stage === started.stage && session.inFlight?.workflowRunId === runId,
      `${label} recovered in-flight stage`,
    );
    assert.equal(recovered.generation, 1, `${label} recovered generation`);
    assert.equal(workflows.runs.size, 1, `${label} recovery reattaches without a duplicate workflow`);
    workflows.runs.get(runId).result =
      item.mode === "one-shot" ? oneShotResult : { ...shapeResult, scope: "Add CSV export" };
    accept(workflows.runs.get(runId));
    if (item.mode === "one-shot") {
      const complete = await waitSession(
        restarted,
        started.id,
        (session) => session.status === "complete",
        `${label} recovered one-shot complete`,
      );
      assert.equal(complete.receipts.filter((receipt) => receipt.kind === "lint").length, 1, `${label} lints once`);
      assert.equal(workflows.runs.size, 1, `${label} one-shot starts no second workflow`);
    } else {
      const atPlan = await waitSession(
        restarted,
        started.id,
        (session) => session.stage === "plan" && typeof session.inFlight?.workflowRunId === "string",
        `${label} recovered structured continues to plan`,
      );
      assert.equal(atPlan.stageRecords.filter((record) => record.stage === "shape").length, 1, `${label} shape runs once`);
      assert.equal(
        atPlan.stageRecords.filter((record) => record.stage === "shape" && record.status === "succeeded").length,
        1,
        `${label} shape succeeds once after restart`,
      );
      await restarted.behavior.callRpc("planning_cancel", {
        sessionId: started.id,
        generation: atPlan.generation,
        version: atPlan.version,
      });
    }
    await restarted.lifecycle.dispose();
  }
});

test("structured full planning records an interface reuse receipt and stays lint-only for both origins", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  const reuseInterface = {
    ...noInterface,
    required: true,
    comparisonRequired: false,
    existingPattern: "Shared reports toolbar",
    constraints: ["Use existing toolbar pattern"],
  };
  for (const originKind of ["thread", "board"]) {
    const label = `${originKind} reuse`;
    const started = (
      await rpc("planning_start", {
        projectId: "p1",
        originKind,
        originThreadId: originKind === "thread" ? "th_origin" : undefined,
        mode: "structured",
        lane: "full",
        request: "Add CSV export with existing toolbar",
        doneWhen: "npm test",
      })
    ).session;
    const runsBefore = workflows.runs.size;
    const shapeRun = workflows.runs.get(started.inFlight.workflowRunId);
    shapeRun.result = shapeResult;
    accept(shapeRun);
    const atPlan = await waitSession(
      env.harness,
      started.id,
      (session) => session.stage === "plan" && typeof session.inFlight?.workflowRunId === "string",
      `${label} plan stage`,
    );
    const planRun = workflows.runs.get(atPlan.inFlight.workflowRunId);
    planRun.result = {
      ...critiqueResult,
      issues: [],
      questions: [],
      interface: reuseInterface,
      risks: [],
      tasks: [{ ...tasks[0], ui: false, kind: "ui", constraints: "Use existing toolbar" }],
    };
    accept(planRun);
    const complete = await waitSession(
      env.harness,
      started.id,
      (session) => session.status === "complete",
      `${label} completed without plan review`,
    );
    assert.equal(workflows.runs.size, runsBefore + 1, `${label} runs only the plan workflow, skipping interface and plan-review`);
    assert.equal(complete.interfaceReuse?.existingPattern, "Shared reports toolbar", `${label} keeps the reuse receipt`);
    const reuseReceipt = complete.receipts.find((receipt) => receipt.kind === "interface-reuse");
    assert.equal(reuseReceipt?.payload?.rationale, "existing-interface-no-comparison", `${label} records the reuse rationale`);
    assert.deepEqual(reuseReceipt?.payload?.constraints, ["Use existing toolbar pattern"], `${label} records reuse constraints`);
    assert.equal(
      complete.stageRecords.find((record) => record.stage === "interface")?.status,
      "skipped",
      `${label} skips the interface stage record`,
    );
    assert.equal(complete.planReview?.source, "deterministic-lint-only", `${label} reuse receipt stays lint-only`);
    assert.equal(complete.runPlan.interface.selection.rationale, "existing-interface-no-comparison", `${label} carries reuse into the run plan`);
    assert.ok(complete.lint.ok, `${label} lint passes`);
  }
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
    mode: "structured",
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

test("planning_start applies the configured origin defaults through both the RPC and the agent tool", async (t) => {
  const env = await setup();
  installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  const startTool = async (input) => {
    const raw = await env.harness.behavior.callAgentTool("orchestrate_planning_start", input, {
      threadId: "th_origin",
      projectId: "p1",
      signal: new AbortController().signal,
    });
    return JSON.parse(raw).session;
  };

  // Shipped defaults: thread Runs plan structured, board Goals plan one-shot.
  const boardDefault = (await rpc("planning_start", { projectId: "p1", originKind: "board", request: "Board default" })).session;
  assert.equal(boardDefault.mode, "one-shot");
  assert.equal(boardDefault.stage, "one-shot");
  const threadDefault = (await rpc("planning_start", { projectId: "p1", originKind: "thread", request: "Thread default" })).session;
  assert.equal(threadDefault.mode, "structured");
  assert.equal(threadDefault.stage, "shape");

  // Settings move both origins, and the tool follows the same defaults as the RPC.
  const current = (await rpc("config_get", null)).values;
  await rpc("config_save", { values: { ...current, runPlanningMode: "one-shot", goalPlanningMode: "structured" } });
  const boardConfigured = (await rpc("planning_start", { projectId: "p1", originKind: "board", request: "Board configured" })).session;
  assert.equal(boardConfigured.mode, "structured");
  const threadConfigured = (await rpc("planning_start", { projectId: "p1", originKind: "thread", request: "Thread configured" })).session;
  assert.equal(threadConfigured.mode, "one-shot");
  assert.equal(threadConfigured.stage, "one-shot");
  const toolBoard = await startTool({ projectId: "p1", originKind: "board", request: "Tool board" });
  assert.equal(toolBoard.mode, "structured");
  const toolThread = await startTool({ projectId: "p1", originKind: "thread", request: "Tool thread" });
  assert.equal(toolThread.mode, "one-shot");
});

test("planning start stages match mode, lane and origin for every combination", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const cases = [
    { originKind: "thread", mode: "one-shot", lane: "full", stage: "one-shot", script: /orchestrate-one-shot-plan/ },
    { originKind: "board", mode: "one-shot", lane: "full", stage: "one-shot", script: /orchestrate-one-shot-plan/ },
    { originKind: "thread", mode: "structured", lane: "full", stage: "shape", script: /orchestrate-shape/ },
    { originKind: "board", mode: "structured", lane: "full", stage: "shape", script: /orchestrate-shape/ },
    { originKind: "thread", mode: "structured", lane: "lite", stage: "lite-plan", script: /orchestrate-lite-plan/ },
    { originKind: "board", mode: "structured", lane: "lite", stage: "lite-plan", script: /orchestrate-lite-plan/ },
  ];
  for (const [index, item] of cases.entries()) {
    const started = await env.harness.behavior.callRpc("planning_start", {
      projectId: "p1",
      originKind: item.originKind,
      originThreadId: item.originKind === "thread" ? "th_origin" : undefined,
      mode: item.mode,
      lane: item.lane,
      request: `Parity case ${index}`,
    });
    const session = started.session;
    assert.equal(session.mode, item.mode, JSON.stringify(item));
    assert.equal(session.lane, item.lane, JSON.stringify(item));
    assert.equal(session.stage, item.stage, JSON.stringify(item));
    assert.equal(session.status, "running", JSON.stringify(item));
    const run = workflows.runs.get(session.inFlight?.workflowRunId);
    assert.match(run.script, item.script, JSON.stringify(item));
    const cliCall = workflows.calls.filter((call) => call.args[0] === "workflows" && call.args[1] === "run").at(-1);
    assert.equal(
      cliCall.env?.BB_THREAD_ID,
      item.originKind === "thread" ? "th_origin" : "th_board",
      `planning workflows run inside a project thread context: ${JSON.stringify(item)}`,
    );
    assert.equal(cliCall.env?.BB_PROJECT_ID, "p1");
    const cancelled = await env.harness.behavior.callRpc("planning_cancel", {
      sessionId: session.id,
      generation: session.generation,
      version: session.version,
    });
    assert.equal(cancelled.session.status, "cancelled", JSON.stringify(item));
  }
});

test("structured lite planning asks its batched questions and lints without an interface round or LLM plan review", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  for (const originKind of ["thread", "board"]) {
    const started = await env.harness.behavior.callRpc("planning_start", {
      projectId: "p1",
      originKind,
      originThreadId: originKind === "thread" ? "th_origin" : undefined,
      mode: "structured",
      lane: "lite",
      request: "Add a status badge",
    });
    const sessionId = started.session.id;
    const runId = started.session.inFlight.workflowRunId;
    workflows.runs.get(runId).result = {
      scope: "Add a status badge",
      questions: ["Where should the badge live?"],
      assumptions: [],
      criteria,
      tasks,
      existingPattern: "Existing badge component",
      requiresInterfaceDecision: false,
      interfaceReason: "",
      risks: [],
      scopeChallenge: "",
    };
    accept(workflows.runs.get(runId));
    const asking = await waitSession(
      env.harness,
      sessionId,
      (session) =>
        session.status === "waiting" &&
        session.waitingFor === "questions" &&
        (originKind === "thread" || session.questionHostThreadId !== null),
      `${originKind} lite questions gate`,
    );
    const answers = [{ id: "q1", question: "Where should the badge live?", answer: "Run header" }];
    const answered =
      originKind === "thread"
        ? await env.harness.behavior.callRpc("planning_answer_questions", {
            sessionId,
            generation: asking.generation,
            version: asking.version,
            answers,
          })
        : JSON.parse(
            await env.harness.behavior.callAgentTool(
              "orchestrate_planning_answer_questions",
              { sessionId, generation: asking.generation, version: asking.version, answers },
              { threadId: asking.questionHostThreadId, projectId: "p1" },
            ),
          );
    assert.deepEqual(
      answered.session.receipts.filter((receipt) => receipt.kind === "answers").map((receipt) => receipt.payload),
      [
        {
          questions: [{ id: "q1", question: "Where should the badge live?", options: [] }],
          answers: [{ id: "q1", question: "Where should the badge live?", answer: "Run header" }],
        },
      ],
      `${originKind} records one batched answers receipt`,
    );
    const complete = await waitSession(
      env.harness,
      sessionId,
      (session) => session.status === "complete",
      `${originKind} lite planning complete`,
    );
    assert.deepEqual(
      complete.stageRecords.filter((record) => record.status === "succeeded").map((record) => record.stage),
      ["lite-plan", "questions", "lint"],
      `${originKind} lite stage order`,
    );
    assert.equal(complete.planReview.source, "deterministic-lint-only");
    assert.equal(complete.interfaceSelection, null);
  }
  assert.equal(workflows.runs.size, 2, "one workflow per origin, no interface or plan-review workflow");
});

test("plan review triggers cover hard triggers, size thresholds, interface decisions and replans", () => {
  const base = createPlanningSession({
    projectId: "p1",
    origin: { kind: "thread", threadId: "th_origin" },
    mode: "structured",
    lane: "full",
    request: "Add a status badge",
  });
  const task = (id) => ({ id, title: `Task ${id}`, description: "Do the work", files: ["src/a.ts"], deps: [], criteriaIds: ["c-1"] });
  const criterion = (id) => ({ id, criterion: `Criterion ${id}`, verify: "npm test", command: "npm test" });
  const withPlan = (overrides = {}) => ({
    ...base,
    plan: {
      scope: "Add a status badge",
      questions: [],
      assumptions: [],
      criteria,
      tasks: [task("T-1"), task("T-2")],
      interface: { ...noInterface },
      risks: [],
      scopeChallenge: "",
      notes: "",
      ...overrides,
    },
  });
  assert.deepEqual(planReviewTriggers(withPlan()), [], "two tasks and one criterion stay lint-only");
  assert.deepEqual(planReviewTriggers(withPlan({ tasks: [task("T-1"), task("T-2"), task("T-3")] })), ["more-than-two-tasks"]);
  assert.deepEqual(
    planReviewTriggers(withPlan({ criteria: ["c-1", "c-2", "c-3", "c-4", "c-5", "c-6", "c-7", "c-8"].map(criterion) })),
    [],
    "eight routine criteria stay lint-only",
  );
  assert.deepEqual(
    planReviewTriggers(withPlan({ criteria: ["c-1", "c-2", "c-3", "c-4", "c-5", "c-6", "c-7", "c-8", "c-9"].map(criterion) })),
    ["more-than-eight-criteria"],
  );
  assert.deepEqual(
    planReviewTriggers({ ...withPlan(), request: "Migrate the billing tables to Postgres" }),
    ["irreversible-or-hard-trigger"],
  );
  assert.deepEqual(
    planReviewTriggers({ ...withPlan(), interfaceSelection: { selected: { id: "A" }, planVersion: "v1", generation: 1, agreementNote: "", agreesWithFirstReaction: null, at: 1 } }),
    ["interface-decision"],
  );
  assert.deepEqual(
    planReviewTriggers({ ...withPlan(), interfaceReuse: { rationale: "existing-interface-no-comparison" } }),
    [],
    "an existing-pattern reuse receipt stays lint-only",
  );
  assert.deepEqual(planReviewTriggers({ ...withPlan(), replanned: true }), ["scope-changed-after-answers-or-replan"]);
  assert.deepEqual(
    planReviewTriggers({
      ...withPlan({ scopeChallenge: "Too broad" }),
      answers: [{ id: "q1", question: "Q", answer: "A" }],
    }),
    ["scope-challenge-resolved"],
  );
  // One-shot and lite lanes never hand the plan to an LLM review even when triggers fire.
  assert.equal(
    createPlanningSession({
      projectId: "p1",
      origin: { kind: "board", threadId: null },
      mode: "one-shot",
      request: "Drop table payments",
    }).mode,
    "one-shot",
  );
});

test("one-shot planning keeps the plan when the workflow status summary omits a large result", async (t) => {
  const { harness } = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await harness.lifecycle.dispose();
  });

  const rpcCall = (name, args) => harness.behavior.callRpc(name, args);
  const started = (await rpcCall("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    mode: "one-shot",
    request: "Add a status badge",
  })).session;
  const longPlan = {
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
    notes: "x".repeat(2000),
  };
  assert.ok(JSON.stringify(longPlan).length > 512);
  const run = workflows.runs.get(started.inFlight.workflowRunId);
  run.result = longPlan;
  accept(run);

  const complete = await waitSession(
    harness,
    started.id,
    (session) => session.status === "complete" || session.status === "failed",
    "one-shot planning complete",
  );
  assert.equal(complete.status, "complete", `${complete.error} / stages ${JSON.stringify(complete.stageRecords.map((r) => [r.stage, r.status, r.error]))}`);
  assert.equal(complete.plan.tasks.length, 1);
  assert.equal(complete.plan.tasks[0].id, "T-1");
  assert.equal(complete.plan.notes.length, 2000);
  assert.equal(complete.planReview, null);
  const historyCall = workflows.calls.find((call) => call.args[0] === "workflows" && call.args[1] === "history");
  assert.ok(historyCall !== undefined, "the plugin reads the run record when the status summary omits the result");
});

test("planning_start without a mode asks the decision model when auto planning is on", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  const originalFetch = globalThis.fetch;
  const calls = [];
  let choice = "one-shot";
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    return new Response(
      JSON.stringify({
        answers: { decision: { type: "choice", choice, confidence: 0.9, probabilities: { [choice]: 0.9 } } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  t.after(async () => {
    globalThis.fetch = originalFetch;
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  const current = (await rpc("config_get", null)).values;
  await rpc("config_save", {
    values: {
      ...current,
      decisionBaseUrl: "https://decision.test/v1",
      decisionModel: "test-model",
      planningModeAuto: true,
      runPlanningMode: "structured",
      goalPlanningMode: "structured",
    },
    apiKey: "secret-key",
  });

  // No mode on the request: the model picks one-shot even though the origin default is structured.
  const auto = await rpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "thr_decide",
    request: "Rename one label in one file",
  });
  assert.equal(auto.session.mode, "one-shot");
  assert.equal(auto.session.stage, "one-shot");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.state.request, "Rename one label in one file");
  assert.ok(calls[0].body.questions.decision.criteria["one-shot"]);
  assert.ok(calls[0].body.questions.decision.criteria.structured);
  await rpc("planning_cancel", {
    sessionId: auto.session.id,
    generation: auto.session.generation,
    version: auto.session.version,
  });

  // An explicit mode wins and skips the model entirely.
  choice = "one-shot";
  const explicit = await rpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "thr_decide",
    mode: "structured",
    request: "Explicit structured request",
  });
  assert.equal(explicit.session.mode, "structured");
  assert.equal(calls.length, 1);
  await rpc("planning_cancel", {
    sessionId: explicit.session.id,
    generation: explicit.session.generation,
    version: explicit.session.version,
  });

  // Model pick of structured overrides a one-shot origin default too.
  choice = "structured";
  const current2 = (await rpc("config_get", null)).values;
  await rpc("config_save", {
    values: { ...current2, runPlanningMode: "one-shot", goalPlanningMode: "one-shot" },
  });
  const autoStructured = await rpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    request: "Rework the planning runner and its gates",
  });
  assert.equal(autoStructured.session.mode, "structured");
  assert.equal(autoStructured.session.stage, "shape");
  assert.equal(calls.length, 2);
  await rpc("planning_cancel", {
    sessionId: autoStructured.session.id,
    generation: autoStructured.session.generation,
    version: autoStructured.session.version,
  });
  assert.equal(workflows.runs.size, 3);
});

test("configured task routes reach planner prompts for both origins and strategies", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  await rpc("roles_save", {
    roles: [
      { name: "worker", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Work it." },
    ],
  });
  await rpc("stages_save", { bindings: [{ stage: "worker", role: "worker" }] });
  const current = (await rpc("config_get", null)).values;
  await rpc("config_save", {
    values: {
      ...current,
      taskRoutes: [
        {
          kind: "ui",
          description: "Changes visible UI components or flows",
          stage: "worker",
          lenses: [],
          uiLens: "auto",
          escalateStage: "",
          reviewStage: "",
        },
      ],
    },
  });
  const cases = [
    { originKind: "thread", mode: "one-shot", lane: "full", promptKey: "taskKinds" },
    { originKind: "board", mode: "one-shot", lane: "full", promptKey: "taskKinds" },
    { originKind: "thread", mode: "structured", lane: "lite", promptKey: "litePlan" },
    { originKind: "board", mode: "structured", lane: "lite", promptKey: "litePlan" },
    { originKind: "thread", mode: "structured", lane: "full", promptKey: "plan" },
    { originKind: "board", mode: "structured", lane: "full", promptKey: "plan" },
  ];
  for (const [index, item] of cases.entries()) {
    let started = (
      await rpc("planning_start", {
        projectId: "p1",
        originKind: item.originKind,
        originThreadId: item.originKind === "thread" ? "th_origin" : undefined,
        mode: item.mode,
        lane: item.lane,
        request: `Route parity case ${index}`,
      })
    ).session;
    if (item.promptKey === "plan") {
      const shapeRun = workflows.runs.get(started.inFlight.workflowRunId);
      shapeRun.result = shapeResult;
      accept(shapeRun);
      started = await waitSession(
        env.harness,
        started.id,
        (session) => session.stage === "plan" && typeof session.inFlight?.workflowRunId === "string",
        "plan stage started",
      );
    }
    const run = workflows.runs.get(started.inFlight.workflowRunId);
    const prompt = run.args.prompts[item.promptKey];
    assert.match(prompt ?? "", /Configured task kinds/, `${item.originKind}/${item.mode}/${item.lane} carries the configured kinds`);
    assert.match(
      prompt ?? "",
      /ui \(Changes visible UI components or flows\) -> stage worker/,
      `${item.originKind}/${item.mode}/${item.lane} matches the kind description`,
    );
    await rpc("planning_cancel", {
      sessionId: started.id,
      generation: started.generation,
      version: started.version,
    });
  }
});

// Runs a workflow reference script with a fake agent so the prompt it really builds is observable.
async function renderWorkflowPrompts(scriptName, args) {
  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  const source = await readFile(new URL(scriptName, refs), "utf8");
  const body = source.replace(/^export\s+/m, "");
  const prompts = [];
  const agent = async (prompt) => {
    prompts.push(prompt);
    return {};
  };
  const run = new Function("args", "agent", `return (async () => {\n${body}\n})()`);
  await run(args, agent);
  return prompts;
}

async function configureUiRoute(rpc) {
  await rpc("roles_save", {
    roles: [
      { name: "worker", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Work it." },
    ],
  });
  await rpc("stages_save", { bindings: [{ stage: "worker", role: "worker" }] });
  const current = (await rpc("config_get", null)).values;
  await rpc("config_save", {
    values: {
      ...current,
      taskRoutes: [
        {
          kind: "ui",
          description: "Changes visible UI components or flows",
          stage: "worker",
          lenses: [],
          uiLens: "auto",
          escalateStage: "",
          reviewStage: "",
        },
      ],
    },
  });
}

const specFields = {
  request: "Add CSV export to reports",
  doneWhen: "npm test",
  limits: "No new dependencies",
  planInput: "Keep the toolbar simple",
  attachments: [{ name: "spec.txt", content: "Attachment body" }],
};

const specPromptExpectations = [
  [/Final verification command \(whole task\): npm test/, "final verification command"],
  [/Constraints \/ non-goals: No new dependencies/, "constraints / non-goals"],
  [/Extra planning input:\nKeep the toolbar simple/, "extra planning input"],
  [/--- spec\.txt ---\nAttachment body/, "attachment content"],
  [/Structured parity DoD sentinel/, "shared Definition of Done"],
  [/Add CSV export to reports/, "request"],
];

test("the same spec reaches every planner prompt for both origins and strategies", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  await configureUiRoute(rpc);
  const cases = [
    { originKind: "thread", mode: "one-shot", lane: "full" },
    { originKind: "board", mode: "one-shot", lane: "full" },
    { originKind: "thread", mode: "structured", lane: "lite" },
    { originKind: "board", mode: "structured", lane: "lite" },
    { originKind: "thread", mode: "structured", lane: "full" },
    { originKind: "board", mode: "structured", lane: "full" },
  ];
  for (const item of cases) {
    const label = `${item.originKind}/${item.mode}/${item.lane}`;
    let started = (
      await rpc("planning_start", {
        projectId: "p1",
        originKind: item.originKind,
        originThreadId: item.originKind === "thread" ? "th_origin" : undefined,
        mode: item.mode,
        lane: item.lane,
        ...specFields,
        definitionOfDone: "Structured parity DoD sentinel",
      })
    ).session;
    const firstRun = workflows.runs.get(started.inFlight.workflowRunId);
    assert.equal(firstRun.args.doneWhen, specFields.doneWhen, `${label} stage args carry doneWhen`);
    assert.equal(firstRun.args.limits, specFields.limits, `${label} stage args carry limits`);
    assert.equal(firstRun.args.planInput, specFields.planInput, `${label} stage args carry planInput`);
    assert.deepEqual(firstRun.args.attachments, specFields.attachments, `${label} stage args carry attachments`);
    assert.equal(firstRun.args.definitionOfDone, "Structured parity DoD sentinel", `${label} stage args carry the DoD`);
    const firstScript =
      item.mode === "one-shot"
        ? "one-shot-plan-workflow.js"
        : item.lane === "lite"
          ? "lite-plan-workflow.js"
          : "shape-workflow.js";
    const firstPrompts = await renderWorkflowPrompts(firstScript, firstRun.args);
    for (const [pattern, what] of specPromptExpectations) {
      assert.match(firstPrompts[0] ?? "", pattern, `${label} ${firstScript} prompt carries the ${what}`);
    }
    if (item.mode === "structured" && item.lane === "full") {
      firstRun.result = shapeResult;
      accept(firstRun);
      started = await waitSession(
        env.harness,
        started.id,
        (session) => session.stage === "plan" && typeof session.inFlight?.workflowRunId === "string",
        `${label} plan stage started`,
      );
      const planRun = workflows.runs.get(started.inFlight.workflowRunId);
      assert.equal(planRun.args.doneWhen, specFields.doneWhen, `${label} plan args carry doneWhen`);
      assert.equal(planRun.args.limits, specFields.limits, `${label} plan args carry limits`);
      assert.equal(planRun.args.planInput, specFields.planInput, `${label} plan args carry planInput`);
      assert.deepEqual(planRun.args.attachments, specFields.attachments, `${label} plan args carry attachments`);
      const planPrompts = await renderWorkflowPrompts("plan-workflow.js", planRun.args);
      assert.equal(planPrompts.length, 2, `${label} plan workflow runs the planner and the critic`);
      for (const prompt of planPrompts) {
        for (const [pattern, what] of specPromptExpectations) {
          assert.match(prompt ?? "", pattern, `${label} plan-workflow prompt carries the ${what}`);
        }
      }
      assert.match(
        planPrompts[0] ?? "",
        /ui \(Changes visible UI components or flows\) -> stage worker/,
        `${label} plan prompt carries the route description`,
      );
    } else {
      assert.match(
        firstPrompts[0] ?? "",
        /ui \(Changes visible UI components or flows\) -> stage worker/,
        `${label} ${firstScript} prompt carries the configured route description`,
      );
    }
    await rpc("planning_cancel", {
      sessionId: started.id,
      generation: started.generation,
      version: started.version,
    });
  }
});

test("one-shot and structured planning normalize the same spec output into the same linted plan", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  await configureUiRoute(rpc);
  const output = {
    scope: "Add CSV export to reports",
    questions: [],
    assumptions: ["Existing reports page"],
    criteria,
    tasks: [{ ...tasks[0], ui: false, kind: "ui", constraints: "No new dependencies" }],
    existingPattern: "",
    requiresInterfaceDecision: false,
    interfaceReason: "",
    risks: [],
    scopeChallenge: "",
    notes: "Same plan body",
  };
  const cases = [
    { originKind: "thread", mode: "one-shot", lane: "full" },
    { originKind: "board", mode: "one-shot", lane: "full" },
    { originKind: "thread", mode: "structured", lane: "lite" },
    { originKind: "board", mode: "structured", lane: "lite" },
    { originKind: "thread", mode: "structured", lane: "full" },
    { originKind: "board", mode: "structured", lane: "full" },
  ];
  const completed = [];
  for (const item of cases) {
    const label = `${item.originKind}/${item.mode}/${item.lane}`;
    const started = (
      await rpc("planning_start", {
        projectId: "p1",
        originKind: item.originKind,
        originThreadId: item.originKind === "thread" ? "th_origin" : undefined,
        mode: item.mode,
        lane: item.lane,
        ...specFields,
      })
    ).session;
    if (item.mode === "structured" && item.lane === "full") {
      const shapeRun = workflows.runs.get(started.inFlight.workflowRunId);
      shapeRun.result = {
        ...shapeResult,
        scope: output.scope,
        questions: [],
        assumptions: output.assumptions,
        criteria,
        interface: null,
      };
      accept(shapeRun);
      const atPlan = await waitSession(
        env.harness,
        started.id,
        (session) => session.stage === "plan" && typeof session.inFlight?.workflowRunId === "string",
        `${label} plan workflow started`,
      );
      const planRun = workflows.runs.get(atPlan.inFlight.workflowRunId);
      planRun.result = {
        ...critiqueResult,
        issues: [],
        scope: output.scope,
        questions: [],
        assumptions: output.assumptions,
        criteria,
        interface: null,
        risks: [],
        tasks: output.tasks,
        scopeChallenge: "",
        notes: output.notes,
      };
      accept(planRun);
    } else {
      const run = workflows.runs.get(started.inFlight.workflowRunId);
      run.result = output;
      accept(run);
    }
    const complete = await waitSession(
      env.harness,
      started.id,
      (session) => session.status === "complete" || session.status === "failed",
      `${label} planning finished`,
    );
    assert.equal(
      complete.status,
      "complete",
      `${label} completed: ${complete.error ?? ""} ${JSON.stringify(complete.stageRecords.map((r) => [r.stage, r.status, r.error]))}`,
    );
    assert.equal(complete.planReview?.source ?? null, item.mode === "structured" ? "deterministic-lint-only" : null, `${label} runs no LLM plan review`);
    assert.deepEqual(
      complete.receipts.map((receipt) => receipt.kind),
      item.mode === "structured" ? ["lint", "plan-review"] : ["lint"],
      `${label} records only lint (plus the deterministic review) and no human gate receipts`,
    );
    completed.push({ label, complete });
  }
  const baseline = completed[0];
  for (const item of completed.slice(1)) {
    assert.deepEqual(item.complete.plan, baseline.complete.plan, `${item.label} normalizes to the same plan`);
    assert.deepEqual(item.complete.runPlan, baseline.complete.runPlan, `${item.label} yields the same linted RunPlan`);
    assert.equal(item.complete.planVersion, baseline.complete.planVersion, `${item.label} derives the same planVersion`);
    assert.equal(item.complete.lint.ok, true, `${item.label} lint passes`);
    assert.deepEqual(item.complete.lint.issues, baseline.complete.lint.issues, `${item.label} produces the same lint issues`);
    assert.equal(item.complete.plan.tasks[0].kind, "ui", `${item.label} keeps the routed task kind`);
  }
});

test("board planning pins one live non-workflow host thread across stages", async (t) => {
  let listed = [
    { id: "th_archived", visibility: "visible", archivedAt: 1, deletedAt: null, originPluginId: null, updatedAt: 900 },
    { id: "th_workflow", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: "workflows", updatedAt: 800 },
    { id: "th_agent", visibility: "hidden", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 700 },
    { id: "th_real", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 600 },
    { id: "th_hidden_real", visibility: "hidden", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 500 },
  ];
  const env = await setup({
    threads: {
      list: async () => listed,
      get: async ({ threadId }) => {
        const thread = listed.find((item) => item.id === threadId);
        if (thread === undefined) throw new Error(`unknown thread ${threadId}`);
        return thread;
      },
      getPluginMetadata: async ({ threadId }) => (threadId === "th_agent" ? { orchestrateStage: "shape" } : {}),
    },
  });
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    mode: "structured",
    request: "Add a status badge",
  });
  const sessionId = started.session.id;
  assert.equal(started.session.hostThreadId, "th_real");
  assert.equal(workflows.calls.filter((call) => call.args[1] === "run")[0].env.BB_THREAD_ID, "th_real");
  listed = [
    { id: "th_newer", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 1000 },
    ...listed,
  ];
  workflows.runs.get("wfr_1").result = shapeResult;
  accept(workflows.runs.get("wfr_1"));
  const atPlan = await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "plan" && session.inFlight?.workflowRunId === "wfr_2",
    "plan workflow started",
  );
  assert.equal(atPlan.hostThreadId, "th_real");
  const runs = workflows.calls.filter((call) => call.args[1] === "run");
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((call) => call.env.BB_THREAD_ID), ["th_real", "th_real"]);
});

test("board planning replaces an archived host and retries a transient cancellation once", async (t) => {
  const listed = [
    { id: "th_old", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 2 },
    { id: "th_new", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 1 },
  ];
  const env = await setup({
    threads: {
      list: async () => listed,
      get: async ({ threadId }) => {
        const thread = listed.find((item) => item.id === threadId);
        if (thread === undefined) throw new Error(`unknown thread ${threadId}`);
        return thread;
      },
      getPluginMetadata: async () => ({}),
    },
  });
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "board",
    mode: "structured",
    request: "Add a status badge",
  });
  const sessionId = started.session.id;
  assert.equal(started.session.hostThreadId, "th_old");
  listed[0].archivedAt = 99;
  const first = workflows.runs.get("wfr_1");
  first.status = "cancelled";
  first.error = "Cancelled";
  const recovered = await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "shape" && session.inFlight?.workflowRunId === "wfr_2",
    "shape retried on replacement host",
  );
  assert.equal(recovered.hostThreadId, "th_new");
  assert.equal(recovered.stageRecords.some((record) => record.stage === "shape" && record.status === "cancelled" && record.attempt === 1), true);
  const runs = workflows.calls.filter((call) => call.args[1] === "run");
  assert.equal(runs.length, 2);
  assert.equal(runs[1].env.BB_THREAD_ID, "th_new");
  workflows.runs.get("wfr_2").result = shapeResult;
  accept(workflows.runs.get("wfr_2"));
  const atPlan = await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "plan" && session.inFlight?.workflowRunId === "wfr_3",
    "plan workflow started",
  );
  assert.equal(atPlan.hostThreadId, "th_new");
  assert.equal(workflows.calls.filter((call) => call.args[1] === "run")[2].env.BB_THREAD_ID, "th_new");
});

test("host recovery retries a cancelled workflow only once per stage", async (t) => {
  const listed = [
    { id: "th_a", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 2 },
    { id: "th_b", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 1 },
  ];
  const env = await setup({
    threads: {
      list: async () => listed,
      get: async ({ threadId }) => listed.find((item) => item.id === threadId),
      getPluginMetadata: async () => ({}),
    },
  });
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
  workflows.runs.get("wfr_1").status = "cancelled";
  workflows.runs.get("wfr_1").error = "Cancelled";
  await waitSession(
    env.harness,
    started.session.id,
    (session) => session.inFlight?.workflowRunId === "wfr_2",
    "first retry started",
  );
  workflows.runs.get("wfr_2").status = "cancelled";
  workflows.runs.get("wfr_2").error = "Cancelled";
  const failed = await waitSession(
    env.harness,
    started.session.id,
    (session) => session.status === "failed",
    "planning failed after one retry",
  );
  assert.match(failed.error, /workflow_cancelled: Cancelled/);
  assert.equal(failed.hostThreadId, "th_b");
  assert.equal(workflows.calls.filter((call) => call.args[1] === "run").length, 2);
});

test("a board Goal planning failure enters the Goal feed and does not retry non-transient errors", async (t) => {
  const listed = [
    { id: "th_only", visibility: "visible", archivedAt: null, deletedAt: null, originPluginId: null, updatedAt: 1 },
  ];
  const env = await setup({
    threads: {
      list: async () => listed,
      get: async ({ threadId }) => listed.find((item) => item.id === threadId),
      getPluginMetadata: async () => ({}),
    },
  });
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  await env.harness.behavior.callRpc("goal_create", {
    projectId: "p1",
    objective: "Implement the status badge",
    planningMode: "structured",
    startMode: "parallel",
  });
  const deadline = Date.now() + 5000;
  while (!workflows.runs.has("wfr_1")) {
    if (Date.now() > deadline) throw new Error("timed out waiting for goal planning workflow");
    await delay(10);
  }
  workflows.runs.get("wfr_1").status = "failed";
  workflows.runs.get("wfr_1").error = "TypeError: boom";
  let goal = null;
  while (Date.now() < deadline) {
    goal = (await env.harness.behavior.callRpc("goal_get", { projectId: "p1" })).goal;
    if (goal?.status === "failed") break;
    await delay(10);
  }
  assert.equal(goal?.status, "failed");
  assert.match(goal.error, /Structured planning failed: workflow_failed: TypeError: boom/);
  assert.equal(workflows.calls.filter((call) => call.args[1] === "run").length, 1);
  const feed = await (await env.harness.fetchHttp("GET", "/feed?projectId=p1")).json();
  const entries = feed.entries;
  assert.ok(entries.some((entry) => /Planning failed:.*Structured planning failed/.test(entry.sentence)));
});

test("plan review blocked findings feed back into a bounded automatic plan repair", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const migratePlan = {
    ...critiqueResult,
    scope: "Migrate billing tables",
    questions: [],
    interface: noInterface,
    tasks,
  };
  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    request: "Migrate billing tables",
    doneWhen: "npm test",
  });
  const sessionId = started.session.id;
  workflows.runs.get("wfr_1").result = { ...shapeResult, scope: "Migrate billing tables" };
  accept(workflows.runs.get("wfr_1"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan" && s.inFlight?.workflowRunId === "wfr_2", "plan started");
  workflows.runs.get("wfr_2").result = migratePlan;
  accept(workflows.runs.get("wfr_2"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan-review" && s.inFlight?.workflowRunId === "wfr_3", "plan review started");
  workflows.runs.get("wfr_3").result = {
    verdict: "blocked",
    notes: ["Advisory: add more tests"],
    blocking: [{
      id: "B1",
      summary: "Nav badge has no server source",
      evidence: "components/nav.tsx:1",
      suggestedFix: "Remove nav badge from scope or assign server.ts to the task",
    }],
  };
  accept(workflows.runs.get("wfr_3"));
  const repaired = await waitSession(
    env.harness,
    sessionId,
    (s) => s.stage === "plan" && s.inFlight?.workflowRunId === "wfr_4",
    "plan repair started",
  );
  assert.equal(repaired.status, "running");
  assert.equal(repaired.planReview, null);
  assert.match(repaired.challenge, /Nav badge has no server source/);
  assert.match(repaired.challenge, /Remove nav badge from scope/);
  assert.match(repaired.challenge, /verify the fix itself against the code/);
  assert.doesNotMatch(repaired.challenge, /Advisory: add more tests/);
  assert.equal(repaired.receipts.filter((r) => r.kind === "plan-review-repair").length, 1);
  assert.match(workflows.runs.get("wfr_4").args.challenge, /assign server\.ts to the task/);

  workflows.runs.get("wfr_4").result = migratePlan;
  accept(workflows.runs.get("wfr_4"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan-review" && s.inFlight?.workflowRunId === "wfr_5", "second review started");
  workflows.runs.get("wfr_5").result = { verdict: "approved", notes: [], blocking: [] };
  accept(workflows.runs.get("wfr_5"));
  const complete = await waitSession(env.harness, sessionId, (s) => s.status === "complete", "completed after repair");
  assert.equal(complete.planReview.verdict, "approved");
  assert.equal(complete.receipts.filter((r) => r.kind === "plan-review-repair").length, 1);
  assert.equal(complete.stageRecords.filter((r) => r.stage === "plan-review").length, 2);
});

test("plan review repair loop is bounded and fails clearly after repeated blockers", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const migratePlan = {
    ...critiqueResult,
    scope: "Migrate billing tables",
    questions: [],
    interface: noInterface,
    tasks,
  };
  const blockedReview = {
    verdict: "blocked",
    notes: [],
    blocking: [{
      id: "B1",
      summary: "Plan still promises an unowned surface",
      evidence: "plan task map",
      suggestedFix: "Remove the surface or assign its real owning files",
    }],
  };
  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    request: "Migrate billing tables",
    doneWhen: "npm test",
  });
  const sessionId = started.session.id;
  workflows.runs.get("wfr_1").result = { ...shapeResult, scope: "Migrate billing tables" };
  accept(workflows.runs.get("wfr_1"));
  for (const [planRun, reviewRun, nextPlanRun] of [
    ["wfr_2", "wfr_3", "wfr_4"],
    ["wfr_4", "wfr_5", "wfr_6"],
    ["wfr_6", "wfr_7", null],
  ]) {
    await waitSession(env.harness, sessionId, (s) => s.stage === "plan" && s.inFlight?.workflowRunId === planRun, `${planRun} started`);
    workflows.runs.get(planRun).result = migratePlan;
    accept(workflows.runs.get(planRun));
    await waitSession(env.harness, sessionId, (s) => s.stage === "plan-review" && s.inFlight?.workflowRunId === reviewRun, `${reviewRun} started`);
    workflows.runs.get(reviewRun).result = blockedReview;
    accept(workflows.runs.get(reviewRun));
    if (nextPlanRun !== null) {
      await waitSession(env.harness, sessionId, (s) => s.stage === "plan" && s.inFlight?.workflowRunId === nextPlanRun, `${nextPlanRun} started`);
    }
  }
  const failed = await waitSession(env.harness, sessionId, (s) => s.status === "failed", "failed after repair cap");
  assert.match(failed.error, /plan_review_blocked: Plan still promises an unowned surface \(after 2 automatic plan repair attempts\)/);
  assert.equal(failed.receipts.filter((r) => r.kind === "plan-review-repair").length, 2);
  assert.equal(workflows.calls.filter((c) => c.args[1] === "run").length, 7);
});

test("plan review blocked without blocking findings fails fast and keeps notes advisory", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const migratePlan = { ...critiqueResult, scope: "Migrate billing tables", questions: [], interface: noInterface, tasks };
  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    request: "Migrate billing tables",
    doneWhen: "npm test",
  });
  const sessionId = started.session.id;
  workflows.runs.get("wfr_1").result = { ...shapeResult, scope: "Migrate billing tables" };
  accept(workflows.runs.get("wfr_1"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan" && s.inFlight?.workflowRunId === "wfr_2", "plan started");
  workflows.runs.get("wfr_2").result = migratePlan;
  accept(workflows.runs.get("wfr_2"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan-review" && s.inFlight?.workflowRunId === "wfr_3", "plan review started");
  workflows.runs.get("wfr_3").result = { verdict: "blocked", notes: ["Advisory only"], blocking: [] };
  accept(workflows.runs.get("wfr_3"));
  const failed = await waitSession(env.harness, sessionId, (s) => s.status === "failed", "failed without repair");
  assert.match(failed.error, /plan_review_invalid/);
  assert.match(failed.error, /notes are advisory/);
  assert.equal(failed.receipts.filter((r) => r.kind === "plan-review-repair").length, 0);
  assert.equal(workflows.calls.filter((c) => c.args[1] === "run").length, 3);
  assert.deepEqual(failed.planReview.notes, ["Advisory only"]);
});

test("plan review treats non-empty blocking as blocking even when the verdict says approved", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const migratePlan = { ...critiqueResult, scope: "Migrate billing tables", questions: [], interface: noInterface, tasks };
  const started = await env.harness.behavior.callRpc("planning_start", {
    projectId: "p1",
    originKind: "thread",
    originThreadId: "th_origin",
    request: "Migrate billing tables",
    doneWhen: "npm test",
  });
  const sessionId = started.session.id;
  workflows.runs.get("wfr_1").result = { ...shapeResult, scope: "Migrate billing tables" };
  accept(workflows.runs.get("wfr_1"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan" && s.inFlight?.workflowRunId === "wfr_2", "plan started");
  workflows.runs.get("wfr_2").result = migratePlan;
  accept(workflows.runs.get("wfr_2"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan-review" && s.inFlight?.workflowRunId === "wfr_3", "plan review started");
  workflows.runs.get("wfr_3").result = {
    verdict: "approved",
    notes: [],
    blocking: [{ id: "B1", summary: "Missing contract table", evidence: "plan", suggestedFix: "Add the table" }],
  };
  accept(workflows.runs.get("wfr_3"));
  const repaired = await waitSession(env.harness, sessionId, (s) => s.stage === "plan" && s.inFlight?.workflowRunId === "wfr_4", "repair started");
  assert.match(repaired.challenge, /Missing contract table/);
  workflows.runs.get("wfr_4").result = migratePlan;
  accept(workflows.runs.get("wfr_4"));
  await waitSession(env.harness, sessionId, (s) => s.stage === "plan-review" && s.inFlight?.workflowRunId === "wfr_5", "second review started");
  workflows.runs.get("wfr_5").result = { verdict: "approved", notes: [], blocking: [] };
  accept(workflows.runs.get("wfr_5"));
  const complete = await waitSession(env.harness, sessionId, (s) => s.status === "complete", "completed after repair");
  assert.equal(complete.planReview.verdict, "approved");
});
