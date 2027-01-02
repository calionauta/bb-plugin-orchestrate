export const meta = {
  name: "orchestrate-shape",
  description: "Draft the scope, blocking questions, assumptions, acceptance criteria and interface brief whose single independent critique happens after planning",
  phases: [
    { title: "Shape", detail: "Scope, open questions, assumptions, acceptance criteria, interface discovery" },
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

if (typeof args.request !== "string" || args.request.trim() === "") {
  throw new Error("orchestrate-shape requires args.request: the user's request text");
}

const dod = typeof args.definitionOfDone === "string" ? args.definitionOfDone.trim() : "";
const dodBlock = dod
  ? "Shared Definition of Done (baseline quality bar for every task; add task-specific criteria on top):\n" + dod + "\n\n"
  : "";
const doneWhen = typeof args.doneWhen === "string" ? args.doneWhen.trim() : "";
const limits = typeof args.limits === "string" ? args.limits.trim() : "";
const planInput = typeof args.planInput === "string" ? args.planInput.trim() : "";
const attachments = Array.isArray(args.attachments) ? args.attachments : [];
const specBlock =
  (doneWhen ? "Final verification command (whole task): " + doneWhen + "\n\n" : "") +
  (limits ? "Constraints / non-goals: " + limits + "\n\n" : "") +
  (planInput ? "Extra planning input:\n" + planInput + "\n\n" : "") +
  (attachments.length
    ? "Attachments:\n" +
      attachments.map((item) => `--- ${item?.name ?? "attachment"} ---\n${item?.content ?? ""}`).join("\n\n") +
      "\n\n"
    : "");

const shaped = await agent(
  (typeof args.prompts?.shape === "string" && args.prompts.shape.trim() !== ""
    ? args.prompts.shape
    : `You are shaping a software request before any planning or code is written. Do not edit files.
Inspect the repository read-only at the current checkout. Return:
- scope: what is in scope and what is explicitly out;
- questions: ONLY decisions that truly block the plan or change scope/outcome/data/identity/architecture. When in doubt, do NOT ask: record an explicit default assumption instead. The human gets one batched question round; return each question as { id, question, options (2-4 concrete objects { label, description?, preview? }, distinct labels), recommended (exact label of one option, shown first and marked Recommended), multiSelect? }. Never return bare strings or fewer than 2 options; treat settled grill decisions as fixed and do not re-ask them;
- assumptions: every non-blocking ambiguity as an explicit default assumption with the chosen default and why it is safe; the human reviews these in the plan instead of being asked;
- criteria: one per observable behaviour, each checkable by a stranger with a concrete verify command or method; return a shell \`command\` when it can exit 0 to prove the criterion (required when autonomy is auto), and omit \`command\` only for judged verification; they add to the shared Definition of Done and must not replace it. For anything a user sees or interacts with, name the observable surface/state and a verify a stranger can run (route/DOM check, command, or screenshot method) — never a criterion that only says it 'looks right' or 'is consistent'. For interface work include observable accessibility where the change reaches it (keyboard path/focus, labels, contrast) and any empty/loading/error state the behaviour can reach. Each criterion's shell \`command\` must exit on its own in bounded time — never a foreground server, dev/serve or watch process (keep manual server/browser steps in \`verify\` and point the command at a bounded scripted check) — and may reference only files that already exist or that the task itself or a transitive \`deps\` task creates; a criterion whose command needs another task's file belongs to a task that depends on it;
- interface: whether this work changes what a user sees or interacts with (screens, components, flows, layouts, affordances, copy). Apply the compact UI checklist (work patterns/design smells, interaction states, accessibility floor, rendered-evidence expectations) when filling the brief; consult __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md only when a specific rule is unclear; carry the applicable checklist constraints into criteria/missingEvidence, and if either file is missing, say so in missingEvidence.
  * required=true when it does. surfaces: the concrete screens/components/flows touched. workPattern: one of Monitor / Operate / Compare / Configure / Learn / Decide / Explore. decisionQuestion: the one interface-direction decision the human owns, stated as a question. comparisonRequired=false when the work follows an existing accepted interface pattern and no new direction is at stake (name that pattern in existingPattern); otherwise true. constraints: everything fixed before alternatives are generated (platform, existing design system, non-negotiables). missingEvidence: what nobody has checked yet that could change the choice. reactionPrompt: a question asking the decision-maker for their FIRST REACTION to the current interface or the approach so far — it is asked BEFORE any proposal is shown, so it must not mention options that do not exist yet. When comparisonRequired=false the reactionPrompt and decisionQuestion may be empty strings.
  * required=false only for work that touches no user-facing surface (backend-only, ops, docs); then reason says why and the other fields are empty strings / empty arrays.
- risks: what is most likely to break or be missed.

Contract table and negative constraints (mandatory): when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, include a compact contract table with one row per item: producer -> transport/read path -> consumer/UI -> persistence/writer, naming exact files/functions for every hop and stating none where a hop does not exist or the item is never persisted. Verify every hop and every load-bearing assumption by reading the code, never by guessing. For any negative constraint of the form "X is never written/stored" (for example a file such as kanvas.json or a database column), list every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and show why this change cannot reach any of them; if a read-path overlay could be serialized back, add an explicit safeguard or keep it off that path. Missing or unverified contract hops and unproved negative constraints are plan issues, not implementation details.

Verification command rule: when several criteria are proven by the same test file/suite, reuse ONE shared table-driven test command for all of them (for example node --test test/area.test.js or npm test); do not invent a separate inline or --test-name-pattern command per criterion. The shared test must contain a distinct named assertion or table row for every criterion it covers, and each such criterion's verify must name that distinct case; use distinct commands only for genuinely independent suites.

Semantics rule: never invent an unstated exclusion or override (for example denying a stated benefit when another condition is false). If the request leaves a branch ambiguous, use the literal reading, record it as an explicit assumption, and cover that branch in criteria.`) + "\n\n" + "Request:\n" + args.request + "\n\n" + specBlock + dodBlock + grillBlock +
  (typeof args.challenge === "string" && args.challenge.trim()
    ? "Prior challenge this pass must resolve (from plan/interface/contrast):\n" + args.challenge + "\n\n"
    : "")
,
  {
    label: "shape",
    phase: "Shape",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: ["scope", "questions", "assumptions", "criteria", "interface", "risks"],
      properties: {
        scope: { type: "string" },
        questions: { type: "array", items: questionSchema },
        assumptions: { type: "array", items: { type: "string" } },
        criteria: criteriaSchema,
        interface: interfaceSchema,
        risks: { type: "array", items: { type: "string" } },
      },
    },
  },
);

return shaped;
