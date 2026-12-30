export const meta = {
  name: "orchestrate-review",
  description: "Fresh heterogeneous review lenses over a worker's change, batched adversarial verification of findings, and one batched observed-evidence check for all acceptance criteria",
  phases: [
    { title: "Review", detail: "Fresh requested-lens reviewers (correctness and standards baseline, plus UI or custom lenses)" },
    { title: "Verify", detail: "Refute each lens's findings in one batched verifier" },
    { title: "Acceptance", detail: "Check acceptance criteria and Definition of Done from runner evidence or observed commands" },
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
const evidence = args.evidence && typeof args.evidence === "object" ? args.evidence : null;
const digest = evidence && typeof evidence.digest === "string" ? evidence.digest.trim() : "";
const mode = digest === "" ? "full" : "digest";
const digestBlock =
  digest === ""
    ? ""
    : "\n\n" +
      "Runner evidence digest (authoritative for this exact tree): use it first; review only the changed files/diff in it; do NOT rerun runner verification commands, do NOT scan unrelated files, and run at most 2 commands only when a concrete defect cannot be decided from it.\n\n" +
      digest +
      "\n";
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

const blockingRule = [
  "Finding severity policy (mandatory):",
  "- critical/high = blocking ONLY for a verified concrete reachable correctness bug, regression, security/data-loss issue, public-contract/DoD violation, failing test/build on this change, or a fake/tautological/mock-only test used to satisfy an acceptance criterion; include the concrete trigger/evidence.",
  "- medium/low = non-blocking follow-up (standards, maintainability, style, hypothetical edge case, UI polish without a demonstrated blocking failure, or a low-value test not used as proof); report it as backlog, do not force another fix round.",
  "- pre-existing or unverified findings never block; put them in unverified instead.",
].join("\n");
const taskBlock =
  "Task:\n" + (args.task || "") + "\n\n" +
  "Acceptance criteria:\n" + JSON.stringify(criteria) + "\n\n" +
  dodBlock + blockingRule + "\n\n";

const promptText = (value, fallback) =>
  typeof value === "string" && value.trim() !== "" ? value : fallback;
const correctnessPrompt = promptText(args.prompts?.reviewCorrectness, "You did not write this change. Review it critically for correctness; do not edit files.\nInspect the change in the current checkout (git status, git diff, the files it touched), check the worker's claims by running the commands you need, and list only real defects (wrong logic, regressions, missing callers/test/doc updates, unsupported claims). Return an empty findings list if the work is sound.");
const standardsPrompt = promptText(args.prompts?.reviewStandards, "You did not write this change. Review it against the repo's coding standards; do not edit files.\nFirst read __SKILL_DIR__/references/coding-standards.md in full.\nInspect the change in the current checkout (git status, git diff, the files it touched). Report only real defects of the changed code with the principle they violate (KISS, DRY, SOLID, SoC for backend, LoB for frontend, Convention over Configuration, Fail Fast, YAGNI), a pointable file and evidence. Do not ask for refactors outside the diff; size limits are the repo linter's job. Return an empty findings list if the code is sound.");
const uiPrompt = promptText(args.prompts?.reviewUi, "You did not write this change. You are the UI review lens; do not edit files.\nFirst read __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md in full. (If ~/.agents/workflow-ui.md is missing, do not invent its vocabulary \u2014 list the vocabulary gap in `unverified`.)\nIf a chosen interface direction is given in the context, check the implementation against that direction: the wireframe's regions/placement, the flow/diagram kind when present, the covered states and any accepted smell. Report divergence with a pointable location and the element it violates.\nInspect the change in the current checkout (git status, git diff, the changed components/templates/styles) and any rendered evidence the worker provided (screenshot path, DOM snapshot, route + viewport). Apply the checklist's applicability filter: a principle/smell/state applies only to a surface with the element it governs. Report a finding only when it names its source (principle, smell or state) and a pointable location (file:line, component/selector, route/DOM state, or screenshot path) with evidence. Anything you could not observe goes in `unverified` naming what was missing \u2014 never in findings, and never claim you saw it. Return an empty findings list if the user-facing result is sound.");
const verifyPrompt = promptText(args.prompts?.reviewVerify, "Try to REFUTE every review finding below in the current checkout. Read the code and run what you need; do not edit files.\nReturn one verdict per finding index: isReal=true only when the defect survives your attempt to refute it; isReal=false when the evidence does not hold. Never drop an index.");
const acceptancePrompt = promptText(args.prompts?.reviewAcceptance, "You did not write this change. Decide whether EACH acceptance criterion below is met with OBSERVED evidence; do not edit files.\nFor every criterion, run its verify command or method yourself in the current checkout and read the output. met is true only if you observed it passing; quote the observed output in evidence. Return exactly one entry per criterion, with its own id; do not skip or merge criteria.\nIf a shared Definition of Done is given in the context, also judge it with observed evidence (run the relevant checks) and return definitionOfDone {met, evidence}.");

const requested = Array.isArray(args.lenses) && args.lenses.length
  ? new Set(args.lenses.map(String))
  : null;
const lenses = [
  {
    key: "correctness",
    prompt: correctnessPrompt + "\n\n" + taskBlock + digestBlock,
  },
  {
    key: "standards",
    prompt: standardsPrompt + "\n\n" + taskBlock + digestBlock,
  },
];
if (args.ui === true || (requested !== null && requested.has("ui"))) {
  const iface = args.interface && typeof args.interface === "object" ? args.interface : null;
  lenses.push({
    key: "ui",
    prompt:
      uiPrompt + "\n\n" + taskBlock +
      (iface
        ? "Chosen interface direction (the human pick this change must implement, do not substitute another direction):\n" +
          JSON.stringify(iface) + "\n\n"
        : "") + digestBlock,
  });
}
for (const raw of Array.isArray(args.customLenses) ? args.customLenses : []) {
  if (!raw || typeof raw !== "object") continue;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const text = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || text === "" || lenses.some((lens) => lens.key === name)) continue;
  lenses.push({
    key: name,
    prompt:
      "You did not write this change. Apply the custom \"" + name + "\" review lens below; do not edit files.\n" +
      text + "\n\n" + taskBlock + digestBlock,
  });
}
if (requested !== null) {
  const missing = [...requested].filter((key) => !lenses.some((lens) => lens.key === key));
  if (missing.length > 0) {
    throw new Error("orchestrate-review args.lenses names unknown lens(es): " + missing.join(", "));
  }
}
const activeLenses = requested ? lenses.filter((lens) => requested.has(lens.key)) : lenses;
if (activeLenses.length === 0) {
  throw new Error("orchestrate-review args.lenses selected no active lens");
}

const runReviewAgent = (lens) => {
  if (lens.key === "correctness") {
    return agent(lens.prompt, {
      label: "review:correctness",
      phase: "Review",
      provider: "__PROVIDER__",
      model: "__MODEL__",
      reasoningLevel: "__REASONING_CORRECTNESS__",
      schema: findingsSchema,
    });
  }
  if (lens.key === "standards") {
    return agent(lens.prompt, {
      label: "review:standards",
      phase: "Review",
      provider: "__PROVIDER__",
      model: "__MODEL__",
      reasoningLevel: "__REASONING_STANDARDS__",
      schema: findingsSchema,
    });
  }
  if (lens.key === "ui") {
    return agent(lens.prompt, {
      label: "review:ui",
      phase: "Review",
      provider: "__PROVIDER__",
      model: "__MODEL__",
      reasoningLevel: "__REASONING_UI__",
      schema: findingsSchema,
    });
  }
  return agent(lens.prompt, {
    label: "review:" + lens.key,
    phase: "Review",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: findingsSchema,
  });
};

const results = await pipeline(
  activeLenses,
  (lens) => runReviewAgent(lens),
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
      verifyPrompt + digestBlock,
      {
        label: "verify:" + lens.key,
        phase: "Verify",
        provider: "__VERIFY_PROVIDER__",
        model: "__VERIFY_MODEL__",
        reasoningLevel: "__VERIFY_REASONING__",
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

const confirmedFindings = results.filter(Boolean).flatMap((r) => r.findings);
const blockingFindings = [];
const backlogFindings = [];
for (const finding of confirmedFindings) {
  const severity = String(finding.severity || "medium").toLowerCase();
  if (severity === "critical" || severity === "high") blockingFindings.push(finding);
  else {
    backlogFindings.push({
      lens: finding.lens,
      severity,
      file: String(finding.file ?? "").trim().slice(0, 1000),
      summary: (String(finding.summary ?? "").trim() || "(no summary)").slice(0, 1200),
      evidence: String(finding.evidence ?? "").trim().slice(0, 2000),
    });
  }
}
const findings = blockingFindings;
const backlog = backlogFindings.slice(0, 30);
const unverified = results.filter(Boolean).flatMap((r) => r.unverified);

// In digest mode, command-backed criteria are proven by the runner's exit codes;
// the acceptance agent only judges criteria without a command and the shared DoD.
const evidenceCommands =
  evidence && Array.isArray(evidence.commands)
    ? evidence.commands.filter((entry) => entry && typeof entry.command === "string")
    : null;
const digestProofMode = mode === "digest" && evidenceCommands !== null;
const deterministicAcceptance = [];
const judgedCriteria = [];
if (digestProofMode) {
  for (const criterion of criteria) {
    const command = typeof criterion.command === "string" ? criterion.command.trim() : "";
    if (command === "") {
      judgedCriteria.push(criterion);
      continue;
    }
    const match = evidenceCommands.find((entry) => String(entry.command).trim() === command);
    if (!match) {
      deterministicAcceptance.push({
        id: criterion.id,
        met: false,
        evidence: "Runner did not report command `" + command + "`; criterion cannot be proven.",
      });
      continue;
    }
    const exitCode = Number(match.exitCode);
    const tail = typeof match.outputTail === "string" ? match.outputTail.trim() : "";
    deterministicAcceptance.push({
      id: criterion.id,
      met: exitCode === 0,
      evidence:
        "Runner ran `" + command + "` on this tree: exit " + exitCode + "." +
        (tail === "" ? "" : " Observed: " + tail.slice(0, 500)),
    });
  }
} else {
  judgedCriteria.push(...criteria);
}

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

let acceptanceOut = null;
if (judgedCriteria.length > 0 || dod !== "") {
  const provenBlock =
    digestProofMode && deterministicAcceptance.length > 0
      ? "Command-backed criteria already proven by the runner (authoritative, do not re-judge):\n" +
        JSON.stringify(deterministicAcceptance) + "\n\n"
      : "";
  const digestAcceptanceRule =
    digestProofMode
      ? "\n\nDo NOT run commands or inspect files: use ONLY the evidence digest above. Judge only the criteria listed for your judgment and the shared Definition of Done. Treat the runner commands in the digest as the complete configured check set for this tree: do NOT mark the shared DoD false merely because a check not listed there (for example lint, typecheck or build with no configured task command) has no separate result; mark a DoD item met=false only when the digest shows a failed command, missing requested behavior/tests, or contradictory changed files. When the digest cannot prove a judged criterion or requested behavior, mark it met=false and name what is missing."
      : "";
  acceptanceOut = await agent(
    acceptancePrompt + "\n\n" +
    provenBlock +
    (judgedCriteria.length > 0
      ? "Criteria needing your judgment:\n" + JSON.stringify(judgedCriteria) + "\n\n"
      : "No judged criteria remain; judge only the shared Definition of Done from the evidence digest.\n\n") +
    dodBlock +
    (dod
      ? "A shared Definition of Done is included above: judge it with the allowed evidence and return definitionOfDone {met, evidence}."
      : "") +
    digestAcceptanceRule + digestBlock,
    {
      label: "accept:all",
      phase: "Acceptance",
      provider: "__ACCEPTANCE_PROVIDER__",
      model: "__ACCEPTANCE_MODEL__",
      reasoningLevel: "__ACCEPTANCE_REASONING__",
      schema: {
        type: "object",
        required: [
          ...(judgedCriteria.length > 0 ? ["acceptance"] : []),
          ...(dod ? ["definitionOfDone"] : []),
        ],
        properties: acceptanceProperties,
      },
    },
  );
}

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
  const deterministic = deterministicAcceptance.find((entry) => entry.id === id);
  if (deterministic) return deterministic;
  const match = rawAcceptance.find((a) => a && a.id === id);
  return match
    ? { ...match, id }
    : { id, met: false, evidence: "no acceptance verdict observed for this criterion" };
});

const deterministicIds = new Set(deterministicAcceptance.map((entry) => entry.id));
const commandFailed = deterministicAcceptance.some((entry) => entry.met !== true);
const acceptanceFailed =
  acceptanceList.some((entry) => entry.met !== true && !deterministicIds.has(entry.id)) ||
  (definitionOfDone !== null && definitionOfDone.met !== true);

return {
  reviewed: true,
  mode,
  treeHash: evidence ? evidence.treeHash ?? null : null,
  lenses: activeLenses.map((lens) => lens.key),
  findings,
  backlog,
  unverified,
  acceptance: acceptanceList,
  definitionOfDone,
  commandFailed,
  acceptanceFailed,
  allMet:
    findings.length === 0 &&
    acceptanceList.length === criteria.length &&
    acceptanceList.every((a) => a.met) &&
    (definitionOfDone === null || definitionOfDone.met),
};
