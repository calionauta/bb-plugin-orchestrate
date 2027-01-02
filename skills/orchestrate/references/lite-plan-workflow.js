export const meta = {
  name: "orchestrate-lite-plan",
  description: "One read-only agent shapes and plans a small bounded task (lite lane): scope, criteria, assumptions, tasks and interface-need check",
  phases: [
    { title: "Plan", detail: "Single-agent shape+plan for the lite lane" },
  ],
};

if (typeof args.request !== "string" || args.request.trim() === "") {
  throw new Error("orchestrate-lite-plan requires args.request: the user's request text");
}

const humanAnswers = Array.isArray(args.answers) ? args.answers : [];
const dod = typeof args.definitionOfDone === "string" ? args.definitionOfDone.trim() : "";
const dodBlock = dod
  ? "Shared Definition of Done (baseline quality bar for every task; add task-specific criteria on top):\n" + dod + "\n\n"
  : "";
const doneWhen = typeof args.doneWhen === "string" ? args.doneWhen.trim() : "";
const limits = typeof args.limits === "string" ? args.limits.trim() : "";
const planInput = typeof args.planInput === "string" ? args.planInput.trim() : "";
const attachments = Array.isArray(args.attachments) ? args.attachments : [];
const contractDigest = typeof args.contractDigest === "string" ? args.contractDigest.trim() : "";
const specBlock =
  (doneWhen ? "Final verification command (whole task): " + doneWhen + "\n\n" : "") +
  (limits ? "Constraints / non-goals: " + limits + "\n\n" : "") +
  (planInput ? "Extra planning input:\n" + planInput + "\n\n" : "") +
  (attachments.length
    ? "Attachments:\n" +
      attachments.map((item) => `--- ${item?.name ?? "attachment"} ---\n${item?.content ?? ""}`).join("\n\n") +
      "\n\n"
    : "");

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

const result = await agent(
  (typeof args.prompts?.litePlan === "string" && args.prompts.litePlan.trim() !== ""
    ? args.prompts.litePlan
    : `You are the single shaper+planner for a SMALL bounded task. Read the repository read-only; do not edit files.
Return:
- scope: what is in scope and explicitly out;
- questions: ONLY blocking decisions that change scope/outcome/data/identity/architecture. Everything else is an explicit default in assumptions (why it is safe); return each question as { id, question, options (2-4 concrete objects { label, description?, preview? }, distinct labels), recommended (exact label of one option, shown first), multiSelect? }. Never return bare strings or fewer than 2 options; treat settled grill decisions as fixed;
- assumptions: explicit defaults for non-blocking ambiguities;
- criteria: one per observable behaviour, each with a concrete verify a stranger can run (command/method), covering the error/empty paths the change touches and any docs or skill sentence the change makes false, and adding to the shared Definition of Done without replacing it; return a shell \`command\` when it can exit 0 to prove it, omit only for judged criteria; user-facing behaviour needs an observable surface/state verify, never only 'looks right'; include accessibility where it reaches UI;
- tasks: ordered, self-contained delivery units with id (T1, T2...), title, description, files to edit (disjoint where possible), constraints, criteriaIds listing the exact ids from criteria (never bare numbers or renamed ids) and covering every criterion, ui=true exactly when it changes what a user sees or interacts with (for ui=true tasks apply the compact UI checklist (interaction states, accessibility floor, rendered/observable evidence) to description/criteria; consult __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md only when a specific rule is unclear), optional kind (a slug from the configured task kinds appended to this prompt when one matches; its route chooses the worker stage), optional deps (earlier task ids) and protectedPaths (explicit existing checks/tests no task will edit; normalized relative paths without trailing slash or glob; the union across tasks is plan-wide; each file at most 5 MB, never generated or bundled artifacts). Keep the task map as small as possible;
- requiresInterfaceDecision: true ONLY when the work needs a new interface direction/comparison that is not an existing accepted pattern; do not pick a direction here;
- existingPattern: the existing accepted pattern when UI follows one, else empty string;
- interfaceReason: why requiresInterfaceDecision is true, else empty string;
- risks: what is most likely to break or be missed.

Contract table and negative constraints (mandatory): when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, include a compact contract table with one row per item: producer -> transport/read path -> consumer/UI -> persistence/writer, naming exact files/functions for every hop and stating none where a hop does not exist or the item is never persisted. Verify every hop and every load-bearing assumption by reading the code, never by guessing. For any negative constraint of the form "X is never written/stored" (for example a file such as kanvas.json or a database column), list every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and show why this change cannot reach any of them; if a read-path overlay could be serialized back, add an explicit safeguard or keep it off that path. Missing or unverified contract hops and unproved negative constraints are plan issues, not implementation details.

Set scopeChallenge to an empty string unless a criterion cannot be met inside the request; if so, say exactly what is missing there. Non-blocking notes belong in notes.

Task bundling rule: bundle implementation and its tests in the same delivery task. Never create a separate task whose main purpose is adding tests for another task; include the test files in the implementation task's files and the criteria they prove in its criteriaIds. Split into multiple tasks only for disjoint file domains that can proceed independently, genuinely parallel phases, work too large for one worker budget, or an ordered update when tasks would collide on a shared test file. Protected paths are plan-wide: the planner merges every task's protectedPaths, so no task's files may list any protected path — not only its own. Protect only existing tests/checks that no task edits and omit protectedPaths when unsure; when an existing check is protected, add new tests in another file. A small single-module feature belongs in one task.

Verification command rule: when several criteria are proven by the same test file/suite, reuse ONE shared table-driven test command for all of them (for example node --test test/area.test.js or npm test); do not invent a separate inline or --test-name-pattern command per criterion. The shared test must contain a distinct named assertion or table row for every criterion it covers, and each such criterion's verify must name that distinct case; use distinct commands only for genuinely independent suites. Bounded command rule: every criterion command must exit on its own in bounded time — never a foreground server, dev/serve or watch process (keep manual server/browser steps in verify and point the command at a bounded scripted check) — and may reference only files that already exist or that the task itself or a transitive deps task creates.

Semantics rule: never invent an unstated exclusion or override (for example denying a stated benefit when another condition is false). If the request leaves a branch ambiguous, use the literal reading, record it as an explicit assumption, and cover that branch in criteria. Evidence rule: for every existing API, helper, config key, schema field, status/enum value or route the plan relies on, cite the repository path and line (path/file.ts:123) that you read in the checkout; a provided repository contract digest is a starting point, not proof — never name a signature or value you did not read, and drop the dependency instead of guessing.`) + "\n\n" +
  "Request:\n" + args.request + "\n\n" +
  specBlock +
  dodBlock +
  grillBlock +
  (typeof args.challenge === "string" && args.challenge.trim()
    ? "Challenge this pass must resolve:\n" + args.challenge + "\n\n"
    : "") +
  (humanAnswers.length
    ? "Human answers to fold in:\n" + JSON.stringify(humanAnswers) + "\n\n"
    : "") +
  (contractDigest
    ? "Repository contract digest (deterministic, path:line; cite lines you rely on):\n" + contractDigest + "\n\n"
    : "") +
  "Inspect the repository read-only at the current checkout.",
  {
    label: "lite-plan",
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
      },
    },
  },
);

return result;
