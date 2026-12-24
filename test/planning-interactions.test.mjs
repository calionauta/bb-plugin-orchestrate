import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPlanningAction,
  createGoalPlanningAdapter,
  createThreadPlanningAdapter,
  planApprovalInteraction,
  planChangesInteraction,
  planningActionRpc,
  planningInteractionOf,
  planningInteractionReceipts,
  validatePlanningAction,
} from "../lib/planning-interactions.ts";

const criteria = [
  { id: "c-1", criterion: "Export produces a CSV file", verify: "npm test", command: "npm test" },
];

function bareSession(overrides = {}) {
  const receipt = {
    id: "rec_1",
    kind: "answers",
    generation: 1,
    version: 1,
    at: 2,
    payload: { answers: ["Toolbar"], route: "questions" },
  };
  return {
    id: "plan_1",
    projectId: "p1",
    projectRoot: "/repo",
    origin: { kind: "thread", threadId: "th_origin" },
    targetId: null,
    mode: "structured",
    lane: "full",
    autonomy: "auto",
    status: "waiting",
    stage: "questions",
    waitingFor: "questions",
    generation: 1,
    version: 2,
    request: "Add export",
    doneWhen: "",
    limits: "",
    planInput: "",
    attachments: [],
    definitionOfDone: "",
    prompts: {},
    challenge: "",
    answers: [],
    shape: {
      scope: "Add export",
      questions: [],
      assumptions: [],
      criteria,
      interface: {
        required: true,
        reason: "Adds a visible control",
        surfaces: ["reports page"],
        workPattern: "Operate",
        decisionQuestion: "Where should export live?",
        comparisonRequired: true,
        existingPattern: "",
        constraints: [],
        missingEvidence: [],
        reactionPrompt: "What is your first reaction?",
      },
      risks: [],
      scopeChallenge: "",
    },
    plan: { questions: ["Where should the export live?"], interface: null },
    interfaceOutput: null,
    interfaceSelection: null,
    interfaceReuse: null,
    interfaceRepair: null,
    firstReaction: null,
    lint: null,
    planReview: null,
    planVersion: null,
    runPlan: null,
    receipts: [receipt],
    stageRecords: [],
    inFlight: null,
    error: null,
    replanned: false,
    createdAt: 1,
    updatedAt: 3,
    ...overrides,
  };
}

const interfaceOutput = {
  proposals: [
    { id: "A", title: "Toolbar", tradeoff: "Less discoverable", scopeCoverage: {} },
    { id: "B", title: "Row menu", tradeoff: "Extra click", scopeCoverage: {} },
  ],
  hybrid: null,
  contrast: {
    route: "human-decision-required",
    routeReason: "Needs a product call",
    challenge: "Which surface owns export?",
    recommendation: "",
    repairIds: ["A", "B"],
  },
};

function fakeRunner(session) {
  let current = session;
  const calls = [];
  const updated = (patch) => {
    current = { ...current, ...patch, version: current.version + 1 };
    return current;
  };
  return {
    calls,
    get current() {
      return current;
    },
    get: () => current,
    async answerQuestions(id, args) {
      calls.push(["answerQuestions", id, args]);
      return updated({ waitingFor: "first-reaction", stage: "first-reaction", status: "waiting" });
    },
    async recordFirstReaction(id, args) {
      calls.push(["recordFirstReaction", id, args]);
      return updated({ waitingFor: "interface-pick", stage: "interface", status: "waiting" });
    },
    async chooseInterface(id, args) {
      calls.push(["chooseInterface", id, args]);
      return updated({ status: "complete", waitingFor: null, stage: "lint" });
    },
    async resolveInterface(id, args) {
      calls.push(["resolveInterface", id, args]);
      return updated({ status: "running", waitingFor: null, stage: "interface" });
    },
    async challengeInterfacePick(id, args) {
      calls.push(["challengeInterfacePick", id, args]);
      return updated({ status: "running", waitingFor: null, stage: "interface" });
    },
    async revise(id, args) {
      calls.push(["revise", id, args]);
      return updated({ status: "running", waitingFor: null, stage: args.stage ?? "plan" });
    },
  };
}

test("interaction contract derives every gate and validates batched answers, repair bounds, plan changes and approval", () => {
  const questions = planningInteractionOf(bareSession());
  assert.equal(questions?.kind, "questions");
  assert.equal(questions.key, "plan_1:g1:v2:questions");
  assert.deepEqual(questions.receiptIds, ["rec_1"]);
  assert.equal(
    validatePlanningAction(questions, { kind: "questions", answers: [{ id: "q1", answer: " " }] }),
    "Answer every question before sending — still empty: q1.",
  );
  assert.equal(
    validatePlanningAction(questions, { kind: "questions", answers: [{ id: "q1", answer: "Toolbar" }] }),
    null,
  );
  assert.match(
    validatePlanningAction(questions, {
      kind: "questions",
      gateKey: "old-key",
      answers: [{ id: "q1", answer: "Toolbar" }],
    }),
    /changed/,
  );

  const firstReaction = planningInteractionOf(
    bareSession({
      waitingFor: "first-reaction",
      stage: "first-reaction",
      plan: null,
      shape: {
        ...bareSession().shape,
        interface: { ...bareSession().shape.interface, reactionPrompt: "First look?" },
      },
    }),
  );
  assert.equal(firstReaction?.kind, "first-reaction");
  assert.equal(firstReaction.prompt, "First look?");
  assert.notEqual(validatePlanningAction(firstReaction, { kind: "first-reaction", text: "" }), null);
  assert.equal(validatePlanningAction(firstReaction, { kind: "first-reaction", text: "Busy page" }), null);

  const pick = planningInteractionOf(
    bareSession({
      waitingFor: "interface-pick",
      stage: "interface",
      interfaceOutput,
      firstReaction: { text: "Busy page", at: 2 },
      receipts: [
        { id: "rec_1", kind: "first-reaction", generation: 1, version: 2, at: 2, payload: {} },
        { id: "rec_2", kind: "interface-challenge", generation: 1, version: 2, at: 3, payload: {} },
      ],
    }),
  );
  assert.equal(pick?.kind, "interface-pick");
  assert.equal(pick.challenges, 1);
  assert.equal(
    validatePlanningAction(pick, { kind: "interface-pick", optionId: "missing" }),
    "Interface option missing is not available.",
  );
  assert.equal(validatePlanningAction(pick, { kind: "interface-pick", optionId: "A" }), null);

  const decision = bareSession({
    waitingFor: "interface-decision",
    stage: "interface",
    plan: { questions: [], interface: { decisionQuestion: "Where?", reason: "Two options" } },
    interfaceOutput,
  });
  const decisionGate = planningInteractionOf(decision);
  assert.equal(decisionGate?.kind, "interface-decision");
  assert.deepEqual(decisionGate.repair, { used: false, canRepair: true, repairIds: ["A", "B"] });
  assert.equal(
    validatePlanningAction(decisionGate, {
      kind: "interface-decision",
      action: "repair",
      repairIds: ["A"],
      challenge: "Try a slimmer toolbar",
    }),
    null,
  );
  assert.equal(
    validatePlanningAction(decisionGate, {
      kind: "interface-decision",
      action: "repair",
      repairIds: ["Z"],
      challenge: "Nope",
    }),
    "Not repairable options: Z.",
  );
  const repaired = planningInteractionOf({ ...decision, interfaceRepair: { count: 1 } });
  assert.deepEqual(repaired.repair, { used: true, canRepair: false, repairIds: ["A", "B"] });
  assert.equal(
    validatePlanningAction(repaired, {
      kind: "interface-decision",
      action: "repair",
      repairIds: ["A"],
      challenge: "Again",
    }),
    "The interface repair loop is limited to one pass.",
  );

  const changes = planChangesInteraction(bareSession({ status: "failed", waitingFor: null, error: "lint failed" }));
  assert.equal(changes.kind, "plan-changes");
  assert.equal(changes.reason, "lint failed");
  assert.equal(validatePlanningAction(changes, { kind: "plan-changes", feedback: " " }), "Describe what should change in the plan.");
  assert.equal(validatePlanningAction(changes, { kind: "plan-changes", feedback: "Split the export task" }), null);

  const approval = planApprovalInteraction({
    target: "goal",
    targetId: "goal_1",
    objective: "Add export",
    planMarkdown: "# Plan",
    planVersion: "pv_2",
    planGeneration: 3,
    origin: "board",
    threadId: null,
  });
  assert.equal(approval.key, "goal:goal_1:pv_2:3");
  assert.equal(validatePlanningAction(approval, { kind: "plan-approval", verdict: "approved" }), null);
  assert.equal(
    validatePlanningAction(approval, { kind: "plan-approval", verdict: "changes_requested" }),
    "Add an annotation, a comment, or edit the inputs before requesting changes.",
  );
  assert.equal(
    validatePlanningAction(approval, {
      kind: "plan-approval",
      verdict: "changes_requested",
      annotations: [{ quote: "Toolbar", note: "Prefer row menu" }],
    }),
    null,
  );
  assert.equal(
    validatePlanningAction(approval, {
      kind: "plan-approval",
      verdict: "changes_requested",
      inputs: { objective: "Add CSV export to reports" },
    }),
    null,
  );
});

test("session actions map to the shared runner and RPC calls with current tokens", async () => {
  const session = bareSession();
  const runner = fakeRunner(session);
  const action = { kind: "questions", gateKey: "plan_1:g1:v2:questions", answers: [{ id: "q1", answer: "Toolbar" }] };
  const next = await applyPlanningAction(runner, session, action);
  assert.equal(next.waitingFor, "first-reaction");
  assert.deepEqual(runner.calls[0], [
    "answerQuestions",
    "plan_1",
    { generation: 1, version: 2, answers: [{ id: "q1", answer: "Toolbar" }] },
  ]);
  assert.deepEqual(planningActionRpc(session, action), {
    method: "planning_answer_questions",
    args: { sessionId: "plan_1", generation: 1, version: 2, answers: [{ id: "q1", answer: "Toolbar" }] },
  });
  assert.deepEqual(
    planningActionRpc(session, { kind: "plan-changes", feedback: "Narrow scope", stage: "plan" }),
    {
      method: "planning_revise",
      args: { sessionId: "plan_1", generation: 1, version: 2, feedback: "Narrow scope", stage: "plan" },
    },
  );
  await assert.rejects(
    applyPlanningAction(runner, session, { kind: "plan-approval", verdict: "approved" }),
    /Goal\/Run adapter/,
  );
});

test("thread-origin adapter enforces the origin thread, carries receipts and routes changes and final approval", async () => {
  const session = bareSession();
  const runner = fakeRunner(session);
  const otherThread = createThreadPlanningAdapter({
    runner,
    sessionId: "plan_1",
    threadId: "th_other",
  });
  assert.equal(otherThread.interaction(), null);
  assert.deepEqual(otherThread.receipts(), []);
  await assert.rejects(
    otherThread.answer({ kind: "questions", answers: [{ id: "q1", answer: "Toolbar" }] }),
    /origin thread/,
  );

  const adapter = createThreadPlanningAdapter({
    runner,
    sessionId: "plan_1",
    threadId: "th_origin",
  });
  assert.equal(adapter.interaction().kind, "questions");
  assert.deepEqual(planningInteractionReceipts(session).map((item) => item.receiptId), ["rec_1"]);
  const answered = await adapter.answer({
    kind: "questions",
    gateKey: adapter.interaction().key,
    answers: [{ id: "q1", answer: "Toolbar" }],
  });
  assert.equal(answered.interaction.kind, "first-reaction");
  assert.equal(answered.session.waitingFor, "first-reaction");
  assert.equal(runner.calls[0][0], "answerQuestions");

  // Plan changes interrupt any wait through the same adapter.
  const revised = await adapter.answer({ kind: "plan-changes", feedback: "Keep scope to CSV only" });
  assert.equal(runner.calls.at(-1)[0], "revise");
  assert.equal(revised.interaction, null);
  assert.equal(revised.session.status, "running");

  // Final approval goes to the thread-origin Run awaiting approval.
  const complete = bareSession({ status: "complete", waitingFor: null, stage: "lint" });
  const completeRunner = fakeRunner(complete);
  let approved = null;
  let changes = null;
  const run = {
    id: "run_1",
    status: "awaiting_approval",
    objective: "Add export",
    origin: "thread",
    threadId: "th_origin",
    planMarkdown: "# Plan",
    planVersion: "pv_4",
    planGeneration: 2,
    async approve(args) {
      approved = args;
    },
    async requestChanges(change) {
      changes = change;
    },
  };
  const approving = createThreadPlanningAdapter({
    runner: completeRunner,
    sessionId: "plan_1",
    threadId: "th_origin",
    run: () => run,
  });
  const approvalGate = approving.interaction();
  assert.equal(approvalGate.kind, "plan-approval");
  assert.equal(approvalGate.planVersion, "pv_4");
  await approving.answer({ kind: "plan-approval", verdict: "approved" });
  assert.deepEqual(approved, { planVersion: "pv_4", planGeneration: 2 });
  await approving.answer({
    kind: "plan-approval",
    verdict: "changes_requested",
    comment: "Trim task 3",
  });
  assert.deepEqual(changes, { comment: "Trim task 3" });
  assert.equal(
    createThreadPlanningAdapter({
      runner: completeRunner,
      sessionId: "plan_1",
      threadId: "th_origin",
      run: () => ({ ...run, origin: "board", threadId: null }),
    }).interaction().kind,
    "plan-changes",
  );
});

test("Goal adapter drives plan approval and request changes from Goal UI state and keeps session gates", async () => {
  const session = bareSession({ origin: { kind: "board", threadId: null } });
  const calls = [];
  const run = {
    id: "goal_1",
    target: "goal",
    objective: "Add export",
    status: "awaiting_approval",
    origin: "board",
    threadId: null,
    planMarkdown: "# Plan",
    planVersion: "pv_1",
    planGeneration: 1,
  };
  const adapter = createGoalPlanningAdapter({
    run,
    session: { ...session, status: "complete", waitingFor: null },
    answerSession: async (action, current) => {
      calls.push(["answerSession", action, current.id]);
      return { ...current, version: current.version + 1 };
    },
    approve: async (target, planVersion, planGeneration) => {
      calls.push(["approve", target.id, planVersion, planGeneration]);
      return null;
    },
    requestChanges: async (target, change) => {
      calls.push(["requestChanges", target.id, change]);
      return null;
    },
  });
  assert.equal(adapter.interaction().kind, "plan-approval");
  assert.equal(adapter.interaction().planVersion, "pv_1");
  await assert.rejects(
    adapter.answer({ kind: "plan-approval", verdict: "changes_requested" }),
    /Add an annotation/,
  );
  await adapter.answer({ kind: "plan-approval", verdict: "approved" });
  await adapter.answer({
    kind: "plan-approval",
    verdict: "changes_requested",
    annotations: [{ quote: "Toolbar", note: "Use row menu" }],
  });
  assert.deepEqual(calls, [
    ["approve", "goal_1", "pv_1", 1],
    [
      "requestChanges",
      "goal_1",
      { annotations: [{ quote: "Toolbar", note: "Use row menu" }] },
    ],
  ]);

  // A waiting planning session owns the dialog gate and dispatches through answerSession.
  const waiting = createGoalPlanningAdapter({
    run: null,
    session,
    answerSession: async (action, current) => {
      calls.push(["session", action.kind, current.id]);
      return { ...current, waitingFor: "first-reaction", version: current.version + 1 };
    },
    approve: async () => null,
    requestChanges: async () => null,
  });
  assert.equal(waiting.interaction().kind, "questions");
  const outcome = await waiting.answer({
    kind: "questions",
    answers: [{ id: "q1", answer: "Toolbar" }],
  });
  assert.equal(outcome.interaction.kind, "first-reaction");
  assert.equal(calls.at(-1)[0], "session");

  // Failed sessions expose the plan-changes gate; approval failures surface.
  const failed = createGoalPlanningAdapter({
    run: { ...run, status: "failed" },
    session: { ...session, status: "failed", waitingFor: null, error: "lint blocked" },
    answerSession: async (action, current) => {
      calls.push(["revision", action.feedback, current.id]);
      return { ...current, status: "running", error: null };
    },
    approve: async () => null,
    requestChanges: async () => null,
  });
  assert.equal(failed.interaction().kind, "plan-changes");
  const revised = await failed.answer({ kind: "plan-changes", feedback: "Split export task" });
  assert.equal(calls.at(-1)[1], "Split export task");
  assert.equal(revised.interaction, null);

  const denied = createGoalPlanningAdapter({
    run,
    session: { ...session, status: "complete", waitingFor: null },
    answerSession: async () => session,
    approve: async () => "Goal changed; reload and review the new plan.",
    requestChanges: async () => null,
  });
  await assert.rejects(
    denied.answer({ kind: "plan-approval", verdict: "approved" }),
    /Goal changed/,
  );
});
