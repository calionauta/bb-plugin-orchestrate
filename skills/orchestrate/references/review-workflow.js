export const meta = {
  name: "orchestrate-review",
  description: "Fresh heterogeneous review lenses over a worker's change, batched adversarial verification of findings, and one batched observed-evidence check for all acceptance criteria",
  phases: [
    { title: "Review", detail: "Fresh correctness, coding-standards and UI (when requested) reviewers" },
    { title: "Verify", detail: "Refute each lens's findings in one batched verifier" },
    { title: "Acceptance", detail: "Check all acceptance criteria in one batched verifier" },
  ],
};

const criteria = Array.isArray(args.criteria) ? args.criteria : [];
if (criteria.length === 0) {
  throw new Error("orchestrate-review requires args.criteria: a non-empty list of {id, criterion, verify}");
}
const dod = typeof args.definitionOfDone === "string" ? args.definitionOfDone.trim() : "";
const dodBlock = dod
  ? "Shared Definition of Done (baseline quality bar; check it in addition to the task-specific criteria):\n" + dod + "\n\n"
  : "";

const findingsSchema = {
  type: "object",
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["severity", "file", "summary", "evidence"],
        properties: {
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          file: { type: "string" },
          summary: { type: "string" },
          evidence: { type: "string" },
          principle: { type: "string" },
        },
      },
    },
    unverified: { type: "array", items: { type: "string" } },
  },
};

const taskBlock =
  "Task:\n" + (args.task || "") + "\n\n" +
  "Acceptance criteria:\n" + JSON.stringify(criteria) + "\n\n" +
  dodBlock;

const promptText = (value, fallback) =>
  typeof value === "string" && value.trim() !== "" ? value : fallback;
const correctnessPrompt = promptText(args.prompts?.reviewCorrectness, "You did not write this change. Review it critically for correctness; do not edit files.\nInspect the change in the current checkout (git status, git diff, the files it touched), check the worker's claims by running the commands you need, and list only real defects (wrong logic, regressions, missing callers/test/doc updates, unsupported claims). Return an empty findings list if the work is sound.");
const standardsPrompt = promptText(args.prompts?.reviewStandards, "You did not write this change. Review it against the repo's coding standards; do not edit files.\nFirst read __SKILL_DIR__/references/coding-standards.md in full.\nInspect the change in the current checkout (git status, git diff, the files it touched). Report only real defects of the changed code with the principle they violate (KISS, DRY, SOLID, SoC for backend, LoB for frontend, Convention over Configuration, Fail Fast, YAGNI), a pointable file and evidence. Do not ask for refactors outside the diff; size limits are the repo linter's job. Return an empty findings list if the code is sound.");
const uiPrompt = promptText(args.prompts?.reviewUi, "You did not write this change. You are the UI review lens; do not edit files.\nFirst read __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md in full. (If ~/.agents/workflow-ui.md is missing, do not invent its vocabulary \u2014 list the vocabulary gap in `unverified`.)\nIf a chosen interface direction is given in the context, check the implementation against that direction: the wireframe's regions/placement, the flow/diagram kind when present, the covered states and any accepted smell. Report divergence with a pointable location and the element it violates.\nInspect the change in the current checkout (git status, git diff, the changed components/templates/styles) and any rendered evidence the worker provided (screenshot path, DOM snapshot, route + viewport). Apply the checklist's applicability filter: a principle/smell/state applies only to a surface with the element it governs. Report a finding only when it names its source (principle, smell or state) and a pointable location (file:line, component/selector, route/DOM state, or screenshot path) with evidence. Anything you could not observe goes in `unverified` naming what was missing \u2014 never in findings, and never claim you saw it. Return an empty findings list if the user-facing result is sound.");
const verifyPrompt = promptText(args.prompts?.reviewVerify, "Try to REFUTE every review finding below in the current checkout. Read the code and run what you need; do not edit files.\nReturn one verdict per finding index: isReal=true only when the defect survives your attempt to refute it; isReal=false when the evidence does not hold. Never drop an index.");
const acceptancePrompt = promptText(args.prompts?.reviewAcceptance, "You did not write this change. Decide whether EACH acceptance criterion below is met with OBSERVED evidence; do not edit files.\nFor every criterion, run its verify command or method yourself in the current checkout and read the output. met is true only if you observed it passing; quote the observed output in evidence. Return exactly one entry per criterion, with its own id; do not skip or merge criteria.\nIf a shared Definition of Done is given in the context, also judge it with observed evidence (run the relevant checks) and return definitionOfDone {met, evidence}.");

const lenses = [
  {
    key: "correctness",
    prompt: correctnessPrompt + "\n\n" + taskBlock,
  },
  {
    key: "standards",
    prompt: standardsPrompt + "\n\n" + taskBlock,
  },
];
if (args.ui === true) {
  const iface = args.interface && typeof args.interface === "object" ? args.interface : null;
  lenses.push({
    key: "ui",
    prompt:
      uiPrompt + "\n\n" + taskBlock +
      (iface
        ? "Chosen interface direction (the human pick this change must implement, do not substitute another direction):\n" +
          JSON.stringify(iface) + "\n\n"
        : ""),
  });
}

const requested = Array.isArray(args.lenses) && args.lenses.length
  ? new Set(args.lenses.map(String))
  : null;
const activeLenses = requested ? lenses.filter((lens) => requested.has(lens.key)) : lenses;
if (activeLenses.length === 0) {
  throw new Error("orchestrate-review args.lenses selected no active lens");
}

const results = await pipeline(
  activeLenses,
  (lens) =>
    agent(lens.prompt, {
      label: "review:" + lens.key,
      phase: "Review",
      provider: "__PROVIDER__",
      model: "__MODEL__",
      reasoningLevel: "__REASONING__",
      schema: findingsSchema,
    }),
  (review, lens) => {
    if (!review) return null;
    const list = Array.isArray(review.findings) ? review.findings : [];
    const reviewUnverified = (review.unverified || []).map((item) => ({ lens: lens.key, item }));
    const finish = (confirmed, missing) => ({
      findings: confirmed,
      unverified: [
        ...reviewUnverified,
        ...missing.map((f) => ({
          lens: lens.key,
          item: "unverified finding (no verifier verdict): " + f.summary + " [" + f.file + "]",
        })),
      ],
    });
    if (list.length === 0) return Promise.resolve(finish([], []));
    const numbered = list.map((f, index) => ({ index, ...f }));
    return agent(
      "Lens: " + lens.key + "\n" +
      "Findings (JSON, each with an index):\n" + JSON.stringify(numbered) + "\n\n" +
      verifyPrompt,
      {
        label: "verify:" + lens.key,
        phase: "Verify",
        provider: "__PROVIDER__",
        model: "__MODEL__",
        reasoningLevel: "__REASONING__",
        schema: {
          type: "object",
          required: ["verdicts"],
          properties: {
            verdicts: {
              type: "array",
              items: {
                type: "object",
                required: ["index", "isReal"],
                properties: {
                  index: { type: "number" },
                  isReal: { type: "boolean" },
                  reason: { type: "string" },
                },
              },
            },
          },
        },
      },
    ).then((out) => {
      const verdicts = out && Array.isArray(out.verdicts) ? out.verdicts : [];
      const byIndex = new Map(verdicts.map((v) => [v.index, v]));
      const confirmed = [];
      const missing = [];
      for (let i = 0; i < list.length; i++) {
        const verdict = byIndex.get(i);
        if (!verdict || typeof verdict.isReal !== "boolean") {
          missing.push(list[i]);
        } else if (verdict.isReal) {
          confirmed.push({ ...list[i], lens: lens.key, verdict });
        }
      }
      return finish(confirmed, missing);
    });
  },
);

const findings = results.filter(Boolean).flatMap((r) => r.findings);
const unverified = results.filter(Boolean).flatMap((r) => r.unverified);

const acceptanceProperties = {
  acceptance: {
    type: "array",
    items: {
      type: "object",
      required: ["id", "met", "evidence"],
      properties: {
        id: { type: "string" },
        met: { type: "boolean" },
        evidence: { type: "string" },
      },
    },
  },
};
if (dod) {
  acceptanceProperties.definitionOfDone = {
    type: "object",
    required: ["met", "evidence"],
    properties: { met: { type: "boolean" }, evidence: { type: "string" } },
  };
}
const acceptanceOut = await agent(
  acceptancePrompt + "\n\n" +
  "Criteria:\n" + JSON.stringify(criteria) + "\n\n" +
  dodBlock +
  (dod
    ? "A shared Definition of Done is included above: also judge it with observed evidence and return definitionOfDone {met, evidence}."
    : ""),
  {
    label: "accept:all",
    phase: "Acceptance",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: dod ? ["acceptance", "definitionOfDone"] : ["acceptance"],
      properties: acceptanceProperties,
    },
  },
);

const rawAcceptance =
  acceptanceOut && Array.isArray(acceptanceOut.acceptance) ? acceptanceOut.acceptance : [];
const definitionOfDone = dod
  ? acceptanceOut && acceptanceOut.definitionOfDone && typeof acceptanceOut.definitionOfDone === "object"
    ? {
        met: acceptanceOut.definitionOfDone.met === true,
        evidence: String(acceptanceOut.definitionOfDone.evidence || "no Definition of Done evidence observed"),
      }
    : { met: false, evidence: "no Definition of Done verdict observed" }
  : null;
const acceptanceList = criteria.map((c, i) => {
  const id = c.id || String(i);
  const match = rawAcceptance.find((a) => a && a.id === id);
  return match
    ? { ...match, id }
    : { id, met: false, evidence: "no acceptance verdict observed for this criterion" };
});

return {
  reviewed: true,
  lenses: activeLenses.map((lens) => lens.key),
  findings,
  unverified,
  acceptance: acceptanceList,
  definitionOfDone,
  allMet:
    findings.length === 0 &&
    acceptanceList.length === criteria.length &&
    acceptanceList.every((a) => a.met) &&
    (definitionOfDone === null || definitionOfDone.met),
};
