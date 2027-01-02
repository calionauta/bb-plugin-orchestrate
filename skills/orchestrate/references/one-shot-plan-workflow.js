export const meta = {
  name: "orchestrate-one-shot-plan",
  description: "Single-pass goal/run planner with self-audit: returns a complete plan packet for deterministic lint and human approval",
  phases: [
    { title: "Plan", detail: "One planner drafts and self-audits the plan in a single pass" },
  ],
};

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

if (typeof args.request !== "string" || args.request.trim() === "") {
  throw new Error("orchestrate-one-shot-plan requires args.request: the user's request text");
}

const dod = typeof args.definitionOfDone === "string" ? args.definitionOfDone.trim() : "";
const dodBlock = dod
  ? "Shared Definition of Done (baseline quality bar for every task; add task-specific criteria on top):\n" + dod + "\n\n"
  : "";
const attachments = Array.isArray(args.attachments) ? args.attachments : [];
const attachmentBlock = attachments.length
  ? "Attachments:\n" +
    attachments
      .map((item) => `--- ${item?.name ?? "attachment"} ---\n${item?.content ?? ""}`)
      .join("\n\n") +
    "\n\n"
  : "";

const contractDigest = typeof args.contractDigest === "string" ? args.contractDigest.trim() : "";
const taskKinds = typeof args.prompts?.taskKinds === "string" ? args.prompts.taskKinds.trim() : "";

const result = await agent(
  (typeof args.prompts?.oneShot === "string" && args.prompts.oneShot.trim() !== ""
    ? args.prompts.oneShot
    : `You are planning an Orchestrate task in one pass. Inspect the repository read-only; do not edit files and do not ask the human questions — record non-blocking ambiguities as explicit assumptions.
Return:
- scope: what is in scope and explicitly out;
- questions: [] (or structured { id, question, options (2-4 concrete options with distinct labels), recommended (exact label of one option), multiSelect? } only if a decision truly blocks the plan; never bare strings; do NOT re-ask settled grill decisions);
- criteria: one per observable behaviour, each verifiable by a stranger with a concrete verify method and a shell command when it can exit 0; cover the error/empty paths the change touches and any docs or skill sentence the change makes false; goals keep one acceptance command per card when the work has cards; every criterion's shell command must exit on its own in bounded time — never a foreground server, dev/serve or watch process (keep manual server/browser steps in verify and point the command at a bounded scripted check) — and may reference only files that already exist or that the task itself or a transitive deps task creates;
- tasks: ordered self-contained delivery units with id (T1, T2, ...), title, description (goal, edge cases, constraints), files to edit (disjoint where possible), constraints, criteriaIds listing the exact ids from criteria (never bare numbers or renamed ids) and covering every criterion, ui=true exactly when it changes what a user sees or interacts with (false only for backend/ops/docs; for ui=true tasks apply the compact UI checklist (interaction states, accessibility floor, rendered/observable evidence); consult __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md only when a specific rule is unclear), optional kind, deps (earlier task ids), protectedPaths (explicit existing checks/tests no task will edit; normalized relative paths, no trailing slash or glob; the union across tasks is plan-wide);
- assumptions: explicit defaults for non-blocking ambiguities;
- risks: what is most likely to break or be missed;
- notes: assumptions and anything the human should know;
- protectedPaths: explicit existing tests/fixtures/check scripts relative to the project root that no task will edit; normalized relative paths without trailing slash or glob; the union across tasks is plan-wide, so no task's files may list one;
- verifyDone: optional final check commands for the whole task.
Task bundling rule: bundle implementation and its tests in the same delivery task; never create a separate task whose main purpose is adding tests for another task; split only for disjoint file domains, genuine parallel phases, work too large for one worker budget, or an ordered update for a shared test file.
Semantics rule: never invent an unstated exclusion or override; if the request leaves a branch ambiguous, use the literal reading, record it as an explicit assumption, and cover that branch in criteria.
Set scopeChallenge to an empty string unless a criterion cannot be met inside the request; non-blocking notes belong in notes, not scopeChallenge.
Contract table and negative constraints (mandatory): when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, include a compact contract table with one row per item: producer -> transport/read path -> consumer/UI -> persistence/writer, naming exact files/functions for every hop and stating none where a hop does not exist or the item is never persisted. Verify every hop and every load-bearing assumption by reading the code, never by guessing. For any negative constraint of the form "X is never written/stored" (for example a file such as kanvas.json or a database column), list every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and show why this change cannot reach any of them; if a read-path overlay could be serialized back, add an explicit safeguard or keep it off that path. Missing or unverified contract hops and unproved negative constraints are plan issues, not implementation details.
Before returning, self-audit your plan: every card that changes a visible or interactive surface sets ui=true, every criterion is observable and covered by a task, no task's files list any protected path (the union is plan-wide), deps are acyclic and minimal, tasks are concrete enough for a worker without guessing, and scope stays within the request. If a criterion cannot be met inside the request, say what is missing in scopeChallenge. Evidence rule: for every existing API, helper, config key, schema field, status/enum value or route the plan relies on, cite the repository path and line (path/file.ts:123) that you read in the checkout; a provided repository contract digest is a starting point, not proof — never name a signature or value you did not read, and drop the dependency instead of guessing.`) +
  (taskKinds === "" ? "" : "\n\n" + taskKinds) +
  "\n\n" +
  "Request:\n" + args.request + "\n\n" +
  (typeof args.doneWhen === "string" && args.doneWhen.trim()
    ? "Final verification command (whole task): " + args.doneWhen.trim() + "\n\n"
    : "") +
  (typeof args.limits === "string" && args.limits.trim()
    ? "Constraints / non-goals: " + args.limits.trim() + "\n\n"
    : "") +
  (typeof args.planInput === "string" && args.planInput.trim()
    ? "Extra planning input:\n" + args.planInput.trim() + "\n\n"
    : "") +
  attachmentBlock +
  dodBlock +
  grillBlock +
  (typeof args.challenge === "string" && args.challenge.trim()
    ? "Challenge this pass must resolve:\n" + args.challenge.trim() + "\n\n"
    : "") +
  (contractDigest
    ? "Repository contract digest (deterministic, path:line; cite lines you rely on):\n" + contractDigest + "\n\n"
    : "") +
  "Inspect the repository read-only at the current checkout.",
  {
    label: "one-shot-plan",
    phase: "Plan",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: [
        "scope",
        "questions",
        "assumptions",
        "criteria",
        "tasks",
        "requiresInterfaceDecision",
        "existingPattern",
        "interfaceReason",
        "risks",
        "scopeChallenge",
        "notes",
      ],
      properties: {
        scope: { type: "string" },
        questions: { type: "array", items: questionSchema },
        assumptions: { type: "array", items: { type: "string" } },
        criteria: criteriaSchema,
        tasks: tasksSchema,
        requiresInterfaceDecision: { type: "boolean" },
        existingPattern: { type: "string" },
        interfaceReason: { type: "string" },
        risks: { type: "array", items: { type: "string" } },
        scopeChallenge: { type: "string" },
        notes: { type: "string" },
        protectedPaths: { type: "array", items: { type: "string" } },
        verifyDone: { type: "array", items: { type: "string" } },
      },
    },
  },
);

return result;
