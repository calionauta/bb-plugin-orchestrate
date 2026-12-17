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
  "Acceptance criteria:\n" + JSON.stringify(criteria) + "\n\n";

const lenses = [
  {
    key: "correctness",
    prompt:
      "You did not write this change. Review it critically for correctness; do not edit files.\n\n" +
      taskBlock +
      "Inspect the change in the current checkout (git status, git diff, the files it touched), " +
      "check the worker's claims by running the commands you need, and list only real defects " +
      "(wrong logic, regressions, missing callers/test/doc updates, unsupported claims). " +
      "Return an empty findings list if the work is sound.",
  },
  {
    key: "standards",
    prompt:
      "You did not write this change. Review it against the repo's coding standards; do not edit files.\n" +
      "First read __SKILL_DIR__/references/coding-standards.md in full.\n\n" +
      taskBlock +
      "Inspect the change in the current checkout (git status, git diff, the files it touched). " +
      "Report only real defects of the changed code with the principle they violate " +
      "(KISS, DRY, SOLID, SoC for backend, LoB for frontend, Convention over Configuration, Fail Fast, YAGNI), " +
      "a pointable file and evidence. Do not ask for refactors outside the diff; size limits are the repo linter's job. " +
      "Return an empty findings list if the code is sound.",
  },
];

if (args.ui === true) {
  const iface = args.interface && typeof args.interface === "object" ? args.interface : null;
  lenses.push({
    key: "ui",
    prompt:
      "You did not write this change. You are the UI review lens; do not edit files.\n" +
      "First read __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md in full. (If ~/.agents/workflow-ui.md is missing, do not invent its vocabulary — list the vocabulary gap in `unverified`.)\n\n" +
      taskBlock +
      (iface
        ? "Chosen interface direction (the human pick this change must implement, do not substitute another direction):\n" +
          JSON.stringify(iface) + "\n\n" +
          "Check the implementation against that direction: the wireframe's regions/placement, the flow/diagram kind when present, " +
          "the covered states and any accepted smell. Report divergence with a pointable location and the element it violates.\n\n"
        : "") +
      "Inspect the change in the current checkout (git status, git diff, the changed components/templates/styles) " +
      "and any rendered evidence the worker provided (screenshot path, DOM snapshot, route + viewport). " +
      "Apply the checklist's applicability filter: a principle/smell/state applies only to a surface with the element it governs. " +
      "Report a finding only when it names its source (principle, smell or state) and a pointable location " +
      "(file:line, component/selector, route/DOM state, or screenshot path) with evidence. " +
      "Anything you could not observe goes in `unverified` naming what was missing — never in findings, and never claim you saw it. " +
      "Return an empty findings list if the user-facing result is sound.",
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
      "Try to REFUTE every review finding below in the current checkout. Read the code and run what you need; do not edit files.\n" +
      "Lens: " + lens.key + "\n" +
      "Findings (JSON, each with an index):\n" + JSON.stringify(numbered) + "\n\n" +
      "Return one verdict per finding index: isReal=true only when the defect survives your attempt to refute it; " +
      "isReal=false when the evidence does not hold. Never drop an index.",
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

const acceptanceOut = await agent(
  "You did not write this change. Decide whether EACH acceptance criterion below is met with OBSERVED evidence; do not edit files.\n\n" +
  "Criteria:\n" + JSON.stringify(criteria) + "\n\n" +
  "For every criterion, run its verify command or method yourself in the current checkout and read the output. " +
  "met is true only if you observed it passing; quote the observed output in evidence. " +
  "Return exactly one entry per criterion, with its own id; do not skip or merge criteria.",
  {
    label: "accept:all",
    phase: "Acceptance",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: ["acceptance"],
      properties: {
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
      },
    },
  },
);

const rawAcceptance =
  acceptanceOut && Array.isArray(acceptanceOut.acceptance) ? acceptanceOut.acceptance : [];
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
  allMet:
    findings.length === 0 &&
    acceptanceList.length === criteria.length &&
    acceptanceList.every((a) => a.met),
};
