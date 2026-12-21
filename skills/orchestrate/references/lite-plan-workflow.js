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
- questions: ONLY blocking decisions that change scope/outcome/data/identity/architecture. Everything else is an explicit default in assumptions (why it is safe); the human gets at most one batched question round;
- assumptions: explicit defaults for non-blocking ambiguities;
- criteria: one per observable behaviour, each with a concrete verify a stranger can run (command/method), adding to the shared Definition of Done without replacing it; return a shell `command` when it can exit 0 to prove it, omit only for judged criteria; user-facing behaviour needs an observable surface/state verify, never only 'looks right'; include accessibility where it reaches UI;
- tasks: ordered, self-contained delivery units with id (T1, T2...), title, description, files to edit (disjoint where possible), constraints, criteriaIds covering every criterion, ui=true exactly when it changes what a user sees or interacts with, optional kind (a slug from the configured task kinds appended to this prompt when one matches; its route chooses the worker stage), optional deps (earlier task ids) and protectedPaths. Keep the task map as small as possible;
- requiresInterfaceDecision: true ONLY when the work needs a new interface direction/comparison that is not an existing accepted pattern; do not pick a direction here;
- existingPattern: the existing accepted pattern when UI follows one, else empty string;
- interfaceReason: why requiresInterfaceDecision is true, else empty string;
- risks: what is most likely to break or be missed.
If a criterion cannot be met inside the request, say what is missing in scopeChallenge.`) + "\n\n" +
  "Request:\n" + args.request + "\n\n" +
  dodBlock +
  (typeof args.challenge === "string" && args.challenge.trim()
    ? "Challenge this pass must resolve:\n" + args.challenge + "\n\n"
    : "") +
  (humanAnswers.length
    ? "Human answers to fold in:\n" + JSON.stringify(humanAnswers) + "\n\n"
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
        questions: { type: "array", items: { type: "string" } },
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
