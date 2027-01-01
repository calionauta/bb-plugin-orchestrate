import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin, { setPlanningPollIntervalForTests } from "../server.ts";
import { setBbCliRunnerForTests } from "../lib/bb-cli.ts";
import {
  missingPlanningAnswers,
  planningAnswerRecords,
  planningAnswersPayload,
  planningGate,
  planningGateLabel,
  planningGoalNeed,
  planningGoalSession,
  planningTargetSession,
  planningInterfaceOptions,
  planningSteps,
} from "../lib/planning-view.ts";

const criteria = [
  { id: "c-1", criterion: "Export produces a CSV file", verify: "npm test", command: "npm test" },
];

test("planningGoalNeed surfaces a planning Goal stuck on a human gate as a plan need", () => {
  const goal = { id: "goal-1", projectId: "p1", objective: "Ship it", updatedAt: 100 };
  const base = {
    id: "pln_1",
    targetId: "goal-1",
    origin: { kind: "board" },
    mode: "structured",
    lane: "full",
    status: "waiting",
    stage: "interface",
    generation: 1,
    version: 7,
    updatedAt: 200,
  };
  const waiting = { ...base, waitingFor: "first-reaction" };
  const need = planningGoalNeed(goal, "Alpha", waiting);
  assert.equal(need.key, "goal:goal-1");
  assert.equal(need.source, "goal");
  assert.equal(need.label, "Share your first reaction");
  assert.equal(need.planGate, true);
  assert.equal(need.waitingSince, 200);
  assert.equal(planningGoalNeed(goal, "Alpha", { ...base, status: "running", waitingFor: null }), null);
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
  let sequence = 0;
  const fake = async (args) => {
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
  return { runs };
}

function accept(run) {
  run.status = "succeeded";
  run.result = run.result ?? {};
}

async function setup() {
  setPlanningPollIntervalForTests(10);
  const files = new Map([
    [
      "/repo/kanvas.json",
      JSON.stringify({ kanvas: 1, title: "Repo", groups: [], tasks: [] }, null, 2) + "\n",
    ],
  ]);
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  let spawned = 0;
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
        spawn: async () => makeThreadResponse({ id: `th_${++spawned}`, providerId: "pi" }),
        send: async () => ({}),
        stop: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        get: async ({ threadId }) => makeThreadResponse({ id: threadId, providerId: "pi" }),
        getPluginMetadata: async () => ({}),
        updatePluginMetadata: async () => ({}),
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
  await harness.behavior.callRpc("roles_save", {
    roles: [
      { name: "coordinator", providerId: "pi", model: "harness-coding", reasoningLevel: "medium", instructions: "Host questions." },
    ],
  });
  await harness.behavior.callRpc("stages_save", { bindings: [{ stage: "coordinator", role: "coordinator" }] });
  return { bb, harness, files };
}

async function waitSession(harness, sessionId, predicate, label) {
  return waitFor(async () => {
    const session = (await harness.behavior.callRpc("planning_get", { sessionId })).session;
    return session && predicate(session) ? session : null;
  }, label);
}

test("plan dialog view model tracks stages, explicit item identity and gates through structured planning", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const call = (name, args) => env.harness.behavior.callRpc(name, args);

  const started = await call("planning_start", {
    projectId: "p1",
    originKind: "board",
    targetId: "goal_1",
    mode: "structured",
    request: "Add CSV export to reports",
    doneWhen: "npm test",
  });
  const sessionId = started.session.id;

  // Goal plan dialog finds its session through planning_list by target id.
  const listed = await call("planning_list", { projectId: "p1" });
  assert.equal(planningGoalSession(listed.sessions, "goal_1").id, sessionId);
  assert.equal(planningGoalSession(listed.sessions, "goal_other"), null);

  assert.deepEqual(
    planningSteps(started.session).map((step) => [step.id, step.state]),
    [
      ["shape", "current"],
      ["plan", "pending"],
      ["critique", "pending"],
      ["questions", "pending"],
      ["interface", "pending"],
      ["lint", "pending"],
      ["plan-review", "pending"],
    ],
  );
  assert.equal(planningGate(started.session), null);
  assert.equal(planningGateLabel(started.session), null);

  workflows.runs.get(started.session.inFlight.workflowRunId).result = shapeResult;
  accept(workflows.runs.get(started.session.inFlight.workflowRunId));
  const atPlan = await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "plan" && session.inFlight?.workflowRunId !== null,
    "plan workflow started",
  );
  assert.deepEqual(
    planningSteps(atPlan).map((step) => [step.id, step.state]),
    [
      ["shape", "done"],
      ["plan", "current"],
      ["critique", "pending"],
      ["questions", "pending"],
      ["interface", "pending"],
      ["lint", "pending"],
      ["plan-review", "pending"],
    ],
  );

  workflows.runs.get(atPlan.inFlight.workflowRunId).result = critiqueResult;
  accept(workflows.runs.get(atPlan.inFlight.workflowRunId));
  const waitingQuestions = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "waiting" && session.waitingFor === "questions",
    "questions gate",
  );
  assert.deepEqual(
    planningSteps(waitingQuestions).map((step) => [step.id, step.state]),
    [
      ["shape", "done"],
      ["plan", "done"],
      ["critique", "done"],
      ["questions", "waiting"],
      ["interface", "pending"],
      ["lint", "pending"],
      ["plan-review", "pending"],
    ],
  );
  const questionsGate = planningGate(waitingQuestions);
  assert.equal(questionsGate.kind, "questions");
  assert.deepEqual(questionsGate.items, [
    {
      id: "q1",
      text: "Where should the export live?",
      options: [],
      recommended: null,
      multiSelect: false,
    },
  ]);
  assert.deepEqual(questionsGate.answered, []);
  assert.equal(
    planningGateLabel(waitingQuestions),
    `Waiting for answers to 1 planning question in the coordinator thread (${waitingQuestions.questionHostThreadId})`,
  );

  // Empty drafts are reported by item id, and submitted answers carry that id.
  assert.deepEqual(missingPlanningAnswers(questionsGate.items, {}), ["q1"]);
  assert.deepEqual(missingPlanningAnswers(questionsGate.items, { q1: "   " }), ["q1"]);
  const drafts = { q1: "Reports toolbar" };
  assert.deepEqual(missingPlanningAnswers(questionsGate.items, drafts), []);
  const answersPayload = planningAnswersPayload(questionsGate.items, drafts);
  assert.deepEqual(answersPayload, [
    { id: "q1", question: "Where should the export live?", answer: "Reports toolbar" },
  ]);
  const answered = await call("planning_answer_questions", {
    sessionId,
    generation: waitingQuestions.generation,
    version: waitingQuestions.version,
    answers: answersPayload,
  });
  assert.deepEqual(planningAnswerRecords(answered.session), [
    { id: "q1", question: "Where should the export live?", answer: "Reports toolbar" },
  ]);

  const reactionGate = planningGate(answered.session);
  assert.equal(reactionGate.kind, "first-reaction");
  assert.equal(reactionGate.prompt, "What is your first reaction to the reports page today?");
  assert.equal(planningGateLabel(answered.session), "Share your first reaction");
  const stepsAtReaction = planningSteps(answered.session);
  assert.equal(stepsAtReaction.find((step) => step.id === "questions").state, "done");
  assert.equal(stepsAtReaction.find((step) => step.id === "interface").state, "waiting");

  const reacted = await call("planning_first_reaction", {
    sessionId,
    generation: answered.session.generation,
    version: answered.session.version,
    text: "The page is busy; one primary export action is enough.",
  });
  workflows.runs.get(reacted.session.inFlight.workflowRunId).result = interfaceOutput;
  accept(workflows.runs.get(reacted.session.inFlight.workflowRunId));
  const waitingPick = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "waiting" && session.waitingFor === "interface-pick",
    "interface pick gate",
  );
  const pickGate = planningGate(waitingPick);
  assert.equal(pickGate.kind, "interface-pick");
  assert.equal(pickGate.firstReaction, "The page is busy; one primary export action is enough.");
  assert.deepEqual(
    pickGate.options.map((option) => [option.id, option.hybrid, option.picked, option.rejected]),
    [
      ["A", false, false, false],
      ["B", false, false, false],
      ["AB", true, false, false],
    ],
  );
  assert.equal(pickGate.options.find((option) => option.id === "A").acceptedSacrifice, "Less discoverable");
  assert.equal(pickGate.options.find((option) => option.id === "AB").acceptedSacrifice, "More code");
  assert.equal(pickGate.contrast.route, "pick-ready");
  assert.equal(planningGateLabel(waitingPick), "Pick an interface direction");

  const picked = await call("planning_interface_pick", {
    sessionId,
    generation: waitingPick.generation,
    version: waitingPick.version,
    optionId: pickGate.options[0].id,
    agreementNote: "Matches first reaction",
  });
  const reviewing = await waitSession(
    env.harness,
    sessionId,
    (session) => session.stage === "plan-review" && session.inFlight?.workflowRunId !== null,
    "plan review started",
  );
  assert.equal(reviewing.interfaceSelection.selected.id, "A");
  workflows.runs.get(reviewing.inFlight.workflowRunId).result = {
    verdict: "approved",
    notes: ["Scope matches criteria"],
    blocking: [],
  };
  accept(workflows.runs.get(reviewing.inFlight.workflowRunId));
  const complete = await waitSession(
    env.harness,
    sessionId,
    (session) => session.status === "complete",
    "planning complete",
  );
  assert.deepEqual(
    planningSteps(complete).map((step) => step.state),
    ["done", "done", "done", "done", "done", "done", "done"],
  );
  assert.equal(planningGate(complete), null);
  const finalOptions = planningInterfaceOptions(complete);
  assert.equal(finalOptions.find((option) => option.id === "A").picked, true);
  assert.deepEqual(
    finalOptions.filter((option) => option.rejected).map((option) => option.id),
    ["B", "AB"],
  );
});

function bareSession(overrides = {}) {
  return {
    id: "plan_1",
    projectId: "p1",
    projectRoot: "/repo",
    origin: { kind: "board", threadId: null },
    targetId: "goal_1",
    mode: "structured",
    lane: "full",
    autonomy: "auto",
    status: "running",
    stage: "shape",
    waitingFor: null,
    generation: 1,
    version: 1,
    request: "Add export",
    doneWhen: "",
    limits: "",
    planInput: "",
    attachments: [],
    definitionOfDone: "",
    prompts: {},
    challenge: "",
    answers: [],
    shape: null,
    plan: null,
    interfaceOutput: null,
    interfaceSelection: null,
    interfaceReuse: null,
    interfaceRepair: null,
    firstReaction: null,
    lint: null,
    planReview: null,
    planVersion: null,
    runPlan: null,
    receipts: [],
    stageRecords: [],
    inFlight: null,
    error: null,
    replanned: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test("planningTargetSession resolves board Goals and thread Runs by target id", () => {
  const old = bareSession({
    id: "plan_old",
    targetId: "run-1",
    origin: { kind: "thread", threadId: "th_1" },
    updatedAt: 10,
  });
  const newest = bareSession({
    id: "plan_new",
    targetId: "run-1",
    origin: { kind: "thread", threadId: "th_1" },
    updatedAt: 20,
  });
  const board = bareSession({ id: "plan_board", targetId: "goal-1", updatedAt: 30 });
  const unrelated = bareSession({ id: "plan_other", targetId: "run-2", updatedAt: 40 });
  const sessions = [old, newest, board, unrelated];
  assert.equal(planningTargetSession(sessions, "run-1").id, "plan_new");
  assert.equal(planningTargetSession(sessions, "goal-1").id, "plan_board");
  assert.equal(planningTargetSession(sessions, "missing"), null);
});

function record(stage, status, overrides = {}) {
  return {
    stage,
    generation: 1,
    version: 1,
    attempt: 1,
    status,
    workflowRunId: null,
    output: null,
    receipt: null,
    error: null,
    startedAt: 1,
    finishedAt: 2,
    ...overrides,
  };
}

test("planning view model skips unneeded stages, ignores stale-generation records and keys interface options by id", () => {
  // A second generation (re-plan) where shape/plan/critique ran and questions and
  // interface were skipped; a failed record from generation 1 must not leak in.
  const skipped = bareSession({
    generation: 2,
    stage: "lint",
    stageRecords: [
      record("plan", "failed", { generation: 1, error: "old failure" }),
      record("shape", "succeeded", { generation: 2 }),
      record("plan", "succeeded", { generation: 2 }),
      record("critique", "succeeded", { generation: 2 }),
    ],
  });
  assert.deepEqual(
    planningSteps(skipped).map((step) => [step.id, step.state]),
    [
      ["shape", "done"],
      ["plan", "done"],
      ["critique", "done"],
      ["questions", "skipped"],
      ["interface", "skipped"],
      ["lint", "current"],
      ["plan-review", "pending"],
    ],
  );

  // Waiting record identity: the questions step carries the waiting state, retries keep the latest attempt.
  const retried = bareSession({
    status: "waiting",
    waitingFor: "questions",
    stage: "questions",
    plan: { questions: ["Where?", "Which columns?"] },
    stageRecords: [
      record("shape", "succeeded"),
      record("plan", "succeeded"),
      record("critique", "succeeded"),
      record("questions", "stale", { attempt: 1 }),
      record("questions", "waiting", { attempt: 2, finishedAt: null }),
    ],
  });
  const retriedSteps = planningSteps(retried);
  const questionsStep = retriedSteps.find((step) => step.id === "questions");
  assert.equal(questionsStep.state, "waiting");
  assert.equal(questionsStep.attempt, 2);
  const gate = planningGate(retried);
  assert.deepEqual(gate.items.map((item) => item.id), ["q1", "q2"]);
  assert.deepEqual(missingPlanningAnswers(gate.items, { q1: "Toolbar" }), ["q2"]);
  assert.equal(planningGateLabel(retried), "Waiting for answers to 2 planning questions in the coordinator thread");

  // Interface options keep the runner's exact option ids, hybrid flag and object tradeoff.
  const decision = bareSession({
    status: "waiting",
    waitingFor: "interface-decision",
    stage: "interface",
    plan: { questions: [], interface: { decisionQuestion: "Where should export live?", reason: "Adds a control" } },
    interfaceOutput: {
      proposals: [
        {
          id: "A",
          title: "Toolbar button",
          summary: "One primary action",
          tradeoff: { acceptedSacrifice: "Drops keyboard reach" },
          scopeCoverage: {},
        },
      ],
      hybrid: { id: "hybrid", title: "Toolbar plus menu", tradeoff: { acceptedSacrifice: "More code" } },
      contrast: {
        route: "human-decision-required",
        routeReason: "Needs a product call",
        challenge: "Which surface owns export?",
        recommendation: "",
        repairIds: [],
      },
    },
  });
  const decisionGate = planningGate(decision);
  assert.equal(decisionGate.kind, "interface-decision");
  assert.equal(decisionGate.decisionQuestion, "Where should export live?");
  assert.equal(decisionGate.contrast.route, "human-decision-required");
  assert.deepEqual(
    planningInterfaceOptions(decision).map((option) => [option.id, option.hybrid, option.acceptedSacrifice]),
    [
      ["A", false, "Drops keyboard reach"],
      ["hybrid", true, "More code"],
    ],
  );
  assert.equal(
    planningSteps(decision).find((step) => step.id === "interface").state,
    "waiting",
  );
  assert.equal(planningGateLabel(decision), "Answer the interface question");

  // The Goal plan dialog only considers board sessions targeting the goal, newest first.
  const other = bareSession({ id: "plan_old", targetId: "goal_1", updatedAt: 10 });
  const newest = bareSession({ id: "plan_new", targetId: "goal_1", updatedAt: 20 });
  const threadSession = bareSession({
    id: "plan_thread",
    origin: { kind: "thread", threadId: "th_1" },
    targetId: "goal_1",
    updatedAt: 30,
  });
  const otherGoal = bareSession({ id: "plan_other", targetId: "goal_2", updatedAt: 40 });
  assert.equal(
    planningGoalSession([other, newest, threadSession, otherGoal], "goal_1").id,
    "plan_new",
  );
  assert.equal(planningGoalSession([other, otherGoal], "goal_missing"), null);
});

test("board Goal runs structured planning, persists answers and interface, and re-plans on request changes", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const call = (name, args) => env.harness.behavior.callRpc(name, args);
  const acceptStage = async (harness, stage, result) => {
    const session = await waitSession(
      harness,
      sessionId,
      (s) => s.stage === stage && s.inFlight?.workflowRunId !== null && s.inFlight.stage === stage,
      `${stage} workflow`,
    );
    const run = workflows.runs.get(session.inFlight.workflowRunId);
    run.result = result;
    accept(run);
    return session;
  };
  const awaitApproval = (generation) =>
    waitFor(async () => {
      const { goal } = await call("goal_get", { projectId: "p1" });
      return goal !== null && goal.status === "awaiting_approval" && goal.planGeneration === generation
        ? goal
        : null;
    }, `goal awaiting approval at generation ${generation}`);

  const created = await call("goal_create", {
    projectId: "p1",
    objective: "Add CSV export to reports",
    doneWhen: "npm test",
    planningMode: "structured",
  });
  const goalId = created.goal.id;
  assert.equal(created.goal.status, "planning");

  const listed = await call("planning_list", { projectId: "p1" });
  const session0 = planningGoalSession(listed.sessions, goalId);
  assert.ok(session0, "structured board Goal starts a board-origin session targeting the goal");
  assert.equal(session0.mode, "structured");
  assert.equal(session0.lane, "full");
  const sessionId = session0.id;

  // Full structured pass: shape -> plan+critic -> questions -> first reaction -> interface -> lint -> plan review.
  await acceptStage(env.harness, "shape", shapeResult);
  await acceptStage(env.harness, "plan", critiqueResult);
  const asking = await waitSession(
    env.harness,
    sessionId,
    (s) => s.status === "waiting" && s.waitingFor === "questions",
    "questions gate",
  );
  const answered = await call("planning_answer_questions", {
    sessionId,
    generation: asking.generation,
    version: asking.version,
    answers: [{ id: "q1", question: "Where should the export live?", answer: "Reports toolbar" }],
  });
  const reacting = await call("planning_first_reaction", {
    sessionId,
    generation: answered.session.generation,
    version: answered.session.version,
    text: "The page is busy; one primary export action is enough.",
  });
  const interfaceRun = workflows.runs.get(reacting.session.inFlight.workflowRunId);
  interfaceRun.result = interfaceOutput;
  accept(interfaceRun);
  const picking = await waitSession(
    env.harness,
    sessionId,
    (s) => s.status === "waiting" && s.waitingFor === "interface-pick",
    "interface pick gate",
  );
  await call("planning_interface_pick", {
    sessionId,
    generation: picking.generation,
    version: picking.version,
    optionId: "A",
    agreementNote: "Matches first reaction",
  });
  // gen 1 runs no plan review until after the interface decision; accept whichever stage workflow follows.
  const reviewGen1 = await waitSession(
    env.harness,
    sessionId,
    (s) => s.stage === "plan-review" && s.inFlight?.workflowRunId !== null,
    "plan review started",
  );
  const reviewRun = workflows.runs.get(reviewGen1.inFlight.workflowRunId);
  reviewRun.result = { verdict: "approved", notes: ["Scope matches criteria"], blocking: [] };
  accept(reviewRun);

  const firstPlan = await awaitApproval(1);
  const sessionComplete = await waitSession(
    env.harness,
    sessionId,
    (s) => s.status === "complete",
    "planning complete",
  );
  assert.equal(firstPlan.planVersion, sessionComplete.planVersion);
  assert.deepEqual(firstPlan.plan.answers, [
    { id: "q1", question: "Where should the export live?", answer: "Reports toolbar" },
  ]);
  assert.equal(firstPlan.plan.interface.selection.selected.id, "A");
  assert.ok(firstPlan.planMarkdown.includes("Add export"));
  const board = JSON.parse(env.files.get("/repo/kanvas.json"));
  assert.equal(board.tasks.filter((task) => task.state === "proposed").length, 1);

  // Request changes re-plans through the same session in the next generation.
  const changed = await call("goal_request_changes", {
    projectId: "p1",
    comment: "Use the row menu instead of a toolbar button",
  });
  assert.equal(changed.goal.status, "planning");
  assert.equal(changed.goal.planGeneration, 2);
  const replanning = await waitSession(
    env.harness,
    sessionId,
    (s) => s.generation === 2 && s.stage === "plan" && s.inFlight?.workflowRunId !== null,
    "generation 2 plan workflow",
  );
  assert.equal(replanning.replanned, true);
  const replanRun = workflows.runs.get(replanning.inFlight.workflowRunId);
  replanRun.result = critiqueResult;
  accept(replanRun);
  const askingAgain = await waitSession(
    env.harness,
    sessionId,
    (s) => s.generation === 2 && s.status === "waiting" && s.waitingFor === "questions",
    "generation 2 questions gate",
  );
  const answeredAgain = await call("planning_answer_questions", {
    sessionId,
    generation: askingAgain.generation,
    version: askingAgain.version,
    answers: [{ id: "q1", question: "Where should the export live?", answer: "Reports row menu" }],
  });
  const interfaceRun2 = workflows.runs.get(answeredAgain.session.inFlight.workflowRunId);
  assert.ok(interfaceRun2, "generation 2 runs the interface workflow");
  interfaceRun2.result = interfaceOutput;
  accept(interfaceRun2);
  const pickingAgain = await waitSession(
    env.harness,
    sessionId,
    (s) => s.generation === 2 && s.status === "waiting" && s.waitingFor === "interface-pick",
    "generation 2 interface pick gate",
  );
  await call("planning_interface_pick", {
    sessionId,
    generation: pickingAgain.generation,
    version: pickingAgain.version,
    optionId: "B",
  });
  const reviewGen2 = await waitSession(
    env.harness,
    sessionId,
    (s) => s.generation === 2 && s.stage === "plan-review" && s.inFlight?.workflowRunId !== null,
    "generation 2 plan review started",
  );
  const reviewRun2 = workflows.runs.get(reviewGen2.inFlight.workflowRunId);
  reviewRun2.result = { verdict: "approved", notes: [], blocking: [] };
  accept(reviewRun2);

  const secondPlan = await awaitApproval(2);
  assert.equal(secondPlan.planGeneration, 2);
  assert.equal(secondPlan.plan.interface.selection.selected.id, "B");
  // The session keeps the Q&A history across generations; the latest answer is the revised one.
  assert.deepEqual(secondPlan.plan.answers, [
    { id: "q1", question: "Where should the export live?", answer: "Reports toolbar" },
    { id: "q1", question: "Where should the export live?", answer: "Reports row menu" },
  ]);
});

test("structured board Goal planning survives a plugin restart and stop cancels its session", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const call = (harness) => (name, args) => harness.behavior.callRpc(name, args);
  const rpc = call(env.harness);

  const created = await rpc("goal_create", {
    projectId: "p1",
    objective: "Add CSV export to reports",
    planningMode: "structured",
  });
  const goalId = created.goal.id;
  const sessionId = planningGoalSession(
    (await rpc("planning_list", { projectId: "p1" })).sessions,
    goalId,
  ).id;
  const shapeRun = workflows.runs.get(
    planningGoalSession((await rpc("planning_list", { projectId: "p1" })).sessions, goalId)
      .inFlight.workflowRunId,
  );
  shapeRun.result = shapeResult;
  accept(shapeRun);
  const atPlan = await waitSession(
    env.harness,
    sessionId,
    (s) => s.stage === "plan" && s.inFlight?.workflowRunId !== null,
    "plan workflow started",
  );
  const planRun = workflows.runs.get(atPlan.inFlight.workflowRunId);
  planRun.result = critiqueResult;
  accept(planRun);
  await waitSession(
    env.harness,
    sessionId,
    (s) => s.status === "waiting" && s.waitingFor === "questions",
    "questions gate",
  );

  const runCount = workflows.runs.size;
  const { harness: restarted } = await env.harness.lifecycle.reload(plugin);
  const restartedRpc = call(restarted);
  const stillPlanning = await restartedRpc("goal_get", { projectId: "p1" });
  assert.equal(stillPlanning.goal.status, "planning");
  const sessions = (await restartedRpc("planning_list", { projectId: "p1" })).sessions;
  assert.equal(sessions.length, 1, "restart resumes the persisted session instead of starting another");
  assert.equal(sessions[0].status, "waiting");
  assert.equal(workflows.runs.size, runCount, "restart starts no duplicate workflow");

  const stopped = await restartedRpc("goal_stop", { projectId: "p1" });
  assert.equal(stopped.goal.status, "cancelled");
  const cancelled = await waitSession(
    restarted,
    sessionId,
    (s) => s.status === "cancelled",
    "planning session cancelled with the stopped Goal",
  );
  assert.equal(cancelled.error, null);
  await restarted.lifecycle.dispose();
});

test("two structured Goals with pending plans approve independently through their own planning session", async (t) => {
  const env = await setup();
  const workflows = installWorkflowFake();
  t.after(async () => {
    setBbCliRunnerForTests(null);
    setPlanningPollIntervalForTests(null);
    await env.harness.lifecycle.dispose();
  });
  const rpc = (name, args) => env.harness.behavior.callRpc(name, args);
  const cleanPlan = { ...critiqueResult, questions: [], interface: noInterface, issues: [] };
  const pdfPlan = {
    ...cleanPlan,
    scope: "Add PDF export",
    tasks: [{ ...tasks[0], id: "T-2", title: "Add PDF export", files: ["src/pdf-export.ts"] }],
  };

  const first = (await rpc("goal_create", {
    projectId: "p1",
    objective: "Add CSV export to reports",
    planningMode: "structured",
    startMode: "parallel",
  })).goal;
  const second = (await rpc("goal_create", {
    projectId: "p1",
    objective: "Add PDF export to reports",
    planningMode: "structured",
    startMode: "parallel",
  })).goal;

  const driveToApproval = async (goalId, planResult) => {
    const session = planningGoalSession(
      (await rpc("planning_list", { projectId: "p1" })).sessions,
      goalId,
    );
    assert.ok(session, `goal ${goalId} has a board planning session`);
    const acceptStage = async (stage, result) => {
      const at = await waitSession(
        env.harness,
        session.id,
        (s) => s.generation === 1 && s.stage === stage && typeof s.inFlight?.workflowRunId === "string",
        `${stage} workflow for ${goalId}`,
      );
      const run = workflows.runs.get(at.inFlight.workflowRunId);
      run.result = result;
      accept(run);
    };
    await acceptStage("shape", shapeResult);
    await acceptStage("plan", planResult);
    const goal = await waitFor(async () => {
      const current = (await rpc("run_get", { runId: goalId })).run;
      return current !== null && current.status === "awaiting_approval" && current.planGeneration === 1 ? current : null;
    }, `goal ${goalId} awaiting approval`);
    return { sessionId: session.id, goal };
  };

  const firstPlan = await driveToApproval(first.id, cleanPlan);
  const secondPlan = await driveToApproval(second.id, pdfPlan);
  assert.notEqual(firstPlan.sessionId, secondPlan.sessionId);

  // The Goal dialog resolves each pending plan to its own Goal's session.
  const listed = (await rpc("planning_list", { projectId: "p1" })).sessions;
  assert.equal(planningGoalSession(listed, first.id).id, firstPlan.sessionId);
  assert.equal(planningGoalSession(listed, second.id).id, secondPlan.sessionId);

  const approvedFirst = await rpc("run_approve", {
    runId: first.id,
    planVersion: firstPlan.goal.planVersion,
    planGeneration: firstPlan.goal.planGeneration,
  });
  assert.notEqual(approvedFirst.run.status, "awaiting_approval");
  const stillPending = (await rpc("run_get", { runId: second.id })).run;
  assert.equal(stillPending.status, "awaiting_approval", "approving one Goal leaves the other pending");
  assert.equal(stillPending.planVersion, secondPlan.goal.planVersion);

  const approvedSecond = await rpc("run_approve", {
    runId: second.id,
    planVersion: secondPlan.goal.planVersion,
    planGeneration: secondPlan.goal.planGeneration,
  });
  assert.notEqual(approvedSecond.run.status, "awaiting_approval");
  assert.equal(approvedSecond.run.planGeneration, 1);
});
