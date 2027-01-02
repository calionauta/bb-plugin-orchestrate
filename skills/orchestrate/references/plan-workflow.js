export const meta = {
  name: "orchestrate-plan",
  description: "Break a shaped request into ordered delivery tasks (scopes) with declared edit surfaces and acceptance coverage",
  phases: [
    { title: "Plan", detail: "Tasks, files, constraints, criteria coverage" },
    { title: "Critique", detail: "One adversarial critique of shaping (scope, criteria, interface, assumptions, questions) and the plan" },
  ],
};

if (typeof args.scope !== "string" || args.scope.trim() === "") {
  throw new Error("orchestrate-plan requires args.scope");
}
if (!Array.isArray(args.criteria) || args.criteria.length === 0) {
  throw new Error("orchestrate-plan requires args.criteria: a non-empty list of {id, criterion, verify}");
}

const shapeAssumptions = Array.isArray(args.assumptions) ? args.assumptions : [];
const shapeQuestions = Array.isArray(args.questions) ? args.questions : [];
const shapeRisks = Array.isArray(args.risks) ? args.risks : [];
const humanAnswers = Array.isArray(args.answers) ? args.answers : [];
const dod = typeof args.definitionOfDone === "string" ? args.definitionOfDone.trim() : "";
const dodBlock = dod
  ? "Shared Definition of Done (baseline quality bar for every task; task-specific criteria add to it):\n" + dod + "\n\n"
  : "";
const doneWhen = typeof args.doneWhen === "string" ? args.doneWhen.trim() : "";
const limits = typeof args.limits === "string" ? args.limits.trim() : "";
const planInput = typeof args.planInput === "string" ? args.planInput.trim() : "";
const contractDigest = typeof args.contractDigest === "string" ? args.contractDigest.trim() : "";
const attachments = Array.isArray(args.attachments) ? args.attachments : [];
const specBlock =
  (doneWhen ? "Final verification command (whole task): " + doneWhen + "\n\n" : "") +
  (limits ? "Constraints / non-goals: " + limits + "\n\n" : "") +
  (planInput ? "Extra planning input:\n" + planInput + "\n\n" : "") +
  (contractDigest
    ? "Repository contract digest (deterministic, path:line -> declaration; a starting point, not proof):\n" + contractDigest + "\n\n"
    : "") +
  (attachments.length
    ? "Attachments:\n" +
      attachments.map((item) => `--- ${item?.name ?? "attachment"} ---\n${item?.content ?? ""}`).join("\n\n") +
      "\n\n"
    : "");

const questionOptionSchema = {
  type: "object",
  required: ["label"],
  properties: {
    label: { type: "string" },
    description: { type: "string" },
    preview: { type: "string" },
  },
};
const questionSchema = {
  type: "object",
  required: ["id", "question", "options"],
  properties: {
    id: { type: "string" },
    question: { type: "string" },
    options: { type: "array", items: questionOptionSchema },
    recommended: { type: "string" },
    multiSelect: { type: "boolean" },
  },
};
const grillBlock =
  Array.isArray(args.grill?.rounds) && args.grill.rounds.length
    ? "Settled human decisions (grill) — treat every answer below as a fixed decision; do not re-ask it:\n" +
      args.grill.rounds
        .flatMap((round) =>
          (Array.isArray(round?.answers) ? round.answers : []).map(
            (answer) =>
              `- ${typeof answer?.id === "string" && answer.id !== "" ? `[${answer.id}] ` : ""}${answer?.question ?? ""}\n  Answer: ${answer?.answer ?? ""}`,
          ),
        )
        .join("\n") +
      "\n\n"
    : "";

const criteriaSchema = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "criterion", "verify"],
    properties: {
      id: { type: "string" },
      criterion: { type: "string" },
      verify: { type: "string" },
      command: { type: "string" },
    },
  },
};

const interfaceSchema = {
  type: "object",
  required: [
    "required",
    "reason",
    "surfaces",
    "workPattern",
    "decisionQuestion",
    "comparisonRequired",
    "existingPattern",
    "constraints",
    "missingEvidence",
    "reactionPrompt",
  ],
  properties: {
    required: { type: "boolean" },
    reason: { type: "string" },
    surfaces: { type: "array", items: { type: "string" } },
    workPattern: { type: "string" },
    decisionQuestion: { type: "string" },
    comparisonRequired: { type: "boolean" },
    existingPattern: { type: "string" },
    constraints: { type: "array", items: { type: "string" } },
    missingEvidence: { type: "array", items: { type: "string" } },
    reactionPrompt: { type: "string" },
  },
};

const tasksSchema = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "title", "description", "files", "constraints", "criteriaIds", "ui"],
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
      files: { type: "array", items: { type: "string" } },
      constraints: { type: "string" },
      criteriaIds: { type: "array", items: { type: "string" } },
      ui: { type: "boolean" },
      kind: { type: "string" },
      deps: { type: "array", items: { type: "string" } },
      protectedPaths: { type: "array", items: { type: "string" } },
    },
  },
};

const planPrompt =
  typeof args.prompts?.plan === "string" && args.prompts.plan.trim() !== ""
    ? args.prompts.plan
    : `You are the technical planner for a shaped request. Do not edit files.\nInspect the repository read-only at the current checkout. Return:
- tasks: ordered, self-contained delivery units for separate worker threads. Each has an id (T1, T2, ...), a title, a description with the goal and constraints, the files it may edit (declared edit surface; disjoint across tasks where possible, and note required order when two tasks share a file), which criteria ids it satisfies, ui=true exactly when the task changes what a user sees or interacts with (for ui=true tasks apply the compact UI checklist (interaction states, accessibility floor, rendered/observable evidence); consult __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md only when a specific rule is unclear), optional kind (a slug from the configured task kinds appended to this prompt when one matches; its route chooses the worker stage), optional deps (earlier task ids; required order when tasks share files or depend on output) and protectedPaths (explicit existing checks/tests the worker must not edit; relative explicit files or directories, each file at most 5 MB, never generated or bundled artifacts). Every criterion id must be covered by at least one task;
- assumptions: every non-blocking ambiguity as an explicit default with why it is safe;
- scopeChallenge: empty string when the scope can absorb every criterion. If a criterion cannot be met inside the approved scope, or a correct implementation needs scope the shape excluded, say exactly what is missing here — do NOT expand the scope silently.\n\nVerification command rule: every criterion command must exit on its own in bounded time — never a foreground server, dev/serve or watch process (keep manual server/browser steps in verify and point the command at a bounded scripted check) — and may reference only files that already exist or that the task itself or a transitive deps task creates; a criterion whose command needs another task's file belongs to a task that depends on it.\n\nTask bundling rule: bundle implementation and its tests in the same delivery task. Never create a separate task whose main purpose is adding tests for another task; include the test files in the implementation task's files and the criteria they prove in its criteriaIds. Split into multiple tasks only for disjoint file domains that can proceed independently, genuinely parallel phases, work too large for one worker budget, or an ordered update when tasks would collide on a shared test file. Protected paths are plan-wide: the planner merges every task's protectedPaths, so no task's files may list any protected path — not only its own. Protect only existing tests/checks that no task edits and omit protectedPaths when unsure; when an existing check is protected, add new tests in another file. A small single-module feature belongs in one task. Evidence rule: for every existing API, helper, config key, schema field, status/enum value or route the plan relies on, cite the repository path and line (path/file.ts:123) that you read in the checkout; a provided repository contract digest is a starting point, not proof — never name a signature or value you did not read, and drop the dependency instead of guessing.

Contract table and negative constraints (mandatory): when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, include a compact contract table with one row per item: producer -> transport/read path -> consumer/UI -> persistence/writer, naming exact files/functions for every hop and stating none where a hop does not exist or the item is never persisted. Verify every hop and every load-bearing assumption by reading the code, never by guessing. For any negative constraint of the form "X is never written/stored" (for example a file such as kanvas.json or a database column), list every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and show why this change cannot reach any of them; if a read-path overlay could be serialized back, add an explicit safeguard or keep it off that path. Missing or unverified contract hops and unproved negative constraints are plan issues, not implementation details.`;
const critiquePrompt =
  typeof args.prompts?.planCritique === "string" && args.prompts.planCritique.trim() !== ""
    ? args.prompts.planCritique
    : `One independent critic reviews BOTH the shaping draft and the delivery plan adversarially; do not edit files.
Shaping checks: look for ambiguity, criteria that cannot be verified or miss behaviour in the request, scope creep, wrong assumptions about the code, and non-blocking ambiguities left as questions instead of explicit assumptions (a blocking decision hidden in assumptions without a safe default is also an issue; move it to questions). Criteria that add an unstated exclusion or override instead of using the literal reading or recording an assumption are also an issue; make them cover both branches.
Interface brief checks: required=false while the request changes anything a user sees or interacts with is an issue; required=true with no concrete surfaces is an issue; comparisonRequired=true with no decisionQuestion or no reactionPrompt is an issue; comparisonRequired=false without a named existingPattern is an issue; a user-facing criterion without an observable verify is an issue; interface work missing an observable accessibility criterion where it reaches it is an issue; a reactionPrompt that names or implies generated options is an issue (reaction comes first). User-visible text surfaces — thread messages, feed entries, CLI or tool output, notifications and status lines — count as things a user sees: an interface brief that says required=false while the request or plan creates any of them is an issue.
Plan checks: tasks too large or overlapping, ambiguous order/ownership, uncovered criteria, scope creep, wrong assumptions, missing doc/test/fixture updates, missing coverage of the shared Definition of Done baseline, unique task ids, ui=true exactly when the task changes what a user sees or interacts with. A separate task whose main purpose is adding tests for another task is an issue — combine it with the implementation task (split only disjoint/independent work, work too large for one worker, or an ordered update for a shared test file). A task listing any protected path in files — its own or another task's, since protectedPaths merge plan-wide — is an issue; keep the protected check untouched, add new tests in another file, and protect only existing checks no task edits (normalized relative paths, no trailing slash or glob). Criteria proven by the same test file/suite with separate inline or --test-name-pattern commands are an issue — assign them one shared table-driven test command with a distinct named assertion or table row for every criterion it covers, and require each criterion's verify to name its case. Criteria that share a command without a distinct named assertion for each criterion are also an issue. Every repository API, helper, config key, schema field, status value or route the plan names must carry a path:line citation that exists in the checkout and matches the code; an invented or uncited integration point is an issue — replace it with the real one or remove it. Criteria whose command starts a long-running server, dev/serve or watch process, or references a file created only by a task the criterion's task does not depend on, are an issue — make the command bounded and move the criterion to a task after its tooling exists (or add the dependency). Contract table checks: when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, require a contract table mapping producer -> transport/read path -> consumer/UI -> persistence/writer with exact files/functions (or none) verified against the cited code; a missing or wrong hop, or a load-bearing assumption contradicted by the code, is an issue. For any negative constraint ("X is never written/stored"), require the plan to name every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and why the change cannot reach them; an unproved negative constraint is an issue. Include the verified contract table in the corrected plan
Do not add tasks or widen scope silently. Return the corrected shaping (scope, questions, assumptions, criteria, interface, risks) and the corrected plan; every criterion stays verifiable by a stranger and covered by at least one task. If a criterion cannot be met inside the approved scope, say what is missing in scopeChallenge.
Return the issues, the corrected shaping and the corrected plan (scopeChallenge stays an empty string unless a criterion cannot be met inside the request — say what is missing there, put non-blocking notes in notes, and never widen the scope silently). Return each question as { id, question, options (2-4 concrete options with distinct labels, optional description/preview), recommended (exact label of one option, shown first), multiSelect? }; never bare strings; do not re-ask settled grill decisions.`;

const plan = await agent(
  "You are the technical planner for a shaped request. Do not edit files.\n\n" +
  "Request:\n" + (args.request || "") + "\n\n" +
  specBlock +
  grillBlock +
  "Approved scope:\n" + args.scope + "\n\n" +
  "Acceptance criteria:\n" + JSON.stringify(args.criteria) + "\n\n" +
  dodBlock +
  (typeof args.challenge === "string" && args.challenge.trim()
    ? "Scope/plan challenge this pass must resolve (from interface contrast or a prior plan):\n" + args.challenge + "\n\n"
    : "") +
  (shapeAssumptions.length
    ? "Assumptions from shaping (keep them explicit or replace with safer defaults; never silently widen scope):\n" +
      JSON.stringify(shapeAssumptions) + "\n\n"
    : "") +
  (humanAnswers.length
    ? "Human answers to blocking questions (fold into tasks/assumptions):\n" +
      JSON.stringify(humanAnswers) + "\n\n"
    : "") +
  (args.interface && args.interface.required
    ? "Interface surfaces this work touches: " + JSON.stringify(args.interface.surfaces || []) + "\n" +
      "Do not pick an interface direction here; the tasks must be decomposable under any direction the " +
      "interface decision produces, and each task's files are its declared edit surface.\n\n"
    : "") +
  planPrompt,
  {
    label: "plan",
    phase: "Plan",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: ["tasks", "scopeChallenge", "assumptions"],
      properties: {
        tasks: tasksSchema,
        scopeChallenge: { type: "string" },
        assumptions: { type: "array", items: { type: "string" } },
      },
    },
  },
);

const critique = await agent(
  "Request:\n" + (args.request || "") + "\n\n" +
  specBlock +
  dodBlock +
  grillBlock +
  "Shaping draft to review/correct:\n" +
  JSON.stringify({
    scope: args.scope,
    questions: shapeQuestions,
    assumptions: shapeAssumptions,
    criteria: args.criteria,
    interface: args.interface || null,
    risks: shapeRisks,
  }, null, 2) + "\n\n" +
  (typeof args.challenge === "string" && args.challenge.trim()
    ? "Scope/plan challenge this pass must resolve (from interface contrast or a prior plan):\n" + args.challenge + "\n\n"
    : "") +
  (humanAnswers.length
    ? "Human answers to blocking questions (fold into tasks/assumptions):\n" + JSON.stringify(humanAnswers) + "\n\n"
    : "") +
  "Plan draft to review/correct:\n" + JSON.stringify(plan) + "\n\n" +
  critiquePrompt,
  {
    label: "plan:critique",
    phase: "Critique",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: ["issues", "scope", "questions", "assumptions", "criteria", "interface", "risks", "tasks", "scopeChallenge"],
      properties: {
        issues: { type: "array", items: { type: "string" } },
        scope: { type: "string" },
        questions: { type: "array", items: questionSchema },
        assumptions: { type: "array", items: { type: "string" } },
        criteria: criteriaSchema,
        interface: interfaceSchema,
        risks: { type: "array", items: { type: "string" } },
        tasks: tasksSchema,
        scopeChallenge: { type: "string" },
      },
    },
  },
);

return critique;
