export const meta = {
  name: "orchestrate-review",
  description: "One fresh generalist review pass over the selected focus checklists, one batched verifier for blocking findings only, and deterministic-first acceptance (LLM only for residual judged criteria)",
  phases: [
    { title: "Review", detail: "One fresh generalist reviewer covering the requested focus areas with compact checklists" },
    { title: "Verify", detail: "Refute only critical/high findings in one batched verifier" },
    { title: "Acceptance", detail: "Runner-proven command criteria are skipped; an LLM judges only residual criteria/DoD" },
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
if (digest === "") throw new Error("orchestrate-review requires args.evidence.digest: the runner-owned changed-file digest");
const digestBlock =
  "\n\n" +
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
          lens: { type: "string" },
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
const correctnessPrompt = promptText(args.prompts?.reviewCorrectness, "You did not write this change. Review it critically for correctness; do not edit files.\nWhen a runner evidence digest is provided, review only the changed files and diff in it; do NOT rerun runner verification commands, do NOT scan unrelated files, and run at most 2 commands only if a concrete defect cannot be decided from the digest. Report only real defects of the changed code: wrong logic, regressions, missing callers/test/doc updates, unsupported claims, with a pointable file and evidence. Return an empty findings list if the work is sound.");
const standardsPrompt = promptText(args.prompts?.reviewStandards, "You did not write this change. Review it against the repo's coding standards; do not edit files.\nUse the compact checklist (no reference file read needed unless a specific rule is unclear): KISS, DRY, SOLID, SoC for backend, LoB for frontend, Convention over Configuration, Fail Fast, YAGNI. Inspect only the diff and changed files in the digest when one is provided; never scan unrelated files. Report only real defects of the changed code with the principle they violate, a pointable file and evidence. Do not ask for refactors outside the diff; size limits are the repo linter's job. Return an empty findings list if the code is sound.");
const uiPrompt = promptText(args.prompts?.reviewUi, "You did not write this change. Review the user-facing change; do not edit files.\nUse the compact UI checklist (no reference file read needed unless a specific rule is unclear): chosen direction's regions/placement and flow; reachable states (idle, hover, active, focus, disabled, loading, empty, error, overflow); accessibility floor (contrast, labels/names, keyboard path/focus, touch targets, reduced motion); design smells only with a named accepted reason. Inspect only the changed UI files/diff in the digest and rendered evidence mentioned there when one is provided; never scan unrelated files. Report a finding only when it names its source (principle, smell or state) and a pointable location (file:line, component/selector, route/DOM state, or screenshot path) with evidence. Anything unobservable goes in `unverified`, never in findings. Return an empty findings list if the user-facing result is sound.");
const verifyPrompt = promptText(args.prompts?.reviewVerify, "Try to REFUTE each blocking candidate (critical/high only; medium/low stay in backlog) below using the runner evidence digest first; do not edit files.\nThe digest is authoritative for runner command results; do not rerun verification commands, and run at most 2 commands only when a finding needs a concrete check the digest cannot settle.\nReturn one verdict per finding index: isReal=true only when the defect survives your attempt to refute it; isReal=false when the evidence does not hold. Never drop an index.");
const acceptancePrompt = promptText(args.prompts?.reviewAcceptance, "You did not write this change. Decide whether EACH acceptance criterion listed for judgment is met with OBSERVED evidence; do not edit files.\nCommand-backed criteria were already decided by the runner. Do NOT run commands or inspect files: use ONLY the runner evidence digest, quote its output in evidence, and judge ONLY the remaining judged criteria and the shared Definition of Done. Treat the runner commands in the digest as the complete configured check set for this tree: do NOT mark the shared DoD false merely because a check not listed there has no separate result; mark a DoD item met=false only when the digest shows a failed command, missing requested behavior/tests, or contradictory changed files. Return exactly one entry per criterion, with its own id; do not skip or merge criteria.\nIf a shared Definition of Done is given in the context, also judge it with observed evidence and return definitionOfDone {met, evidence}.");

const requested = Array.isArray(args.lenses) && args.lenses.length
  ? new Set(args.lenses.map(String))
  : null;
const lenses = [
  { key: "correctness", prompt: correctnessPrompt },
  { key: "standards", prompt: standardsPrompt },
];
if (args.ui === true || (requested !== null && requested.has("ui"))) {
  const iface = args.interface && typeof args.interface === "object" ? args.interface : null;
  lenses.push({
    key: "ui",
    prompt:
      uiPrompt +
      (iface
        ? "\n\nChosen interface direction (the human pick this change must implement, do not substitute another direction):\n" +
          JSON.stringify(iface)
        : ""),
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
      "Apply the custom \"" + name + "\" review lens below; do not edit files.\n" + text,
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
const focusKeys = activeLenses.map((lens) => lens.key);
const generalistPrompt =
  "You did not write this change. Perform ONE coherent fresh generalist review covering every focus area below; do not edit files.\n" +
  "Tag each finding with the focus key in `lens` that best matches it (" + focusKeys.join(", ") + "). Report each defect once even when it spans areas; do not repeat the same finding under multiple lenses.\n\n" +
  taskBlock +
  "Focus areas and compact checklists (apply only those relevant to this diff):\n\n" +
  activeLenses.map((lens) => "### Focus: " + lens.key + "\n" + lens.prompt).join("\n\n") +
  "\n\n" + digestBlock;

const lensForFinding = (finding) => {
  const raw = String(finding?.lens ?? "").trim();
  return focusKeys.includes(raw) ? raw : focusKeys[0] ?? "correctness";
};
const normalizeSeverity = (finding) => String(finding?.severity ?? "medium").toLowerCase();
const isBlockingSeverity = (finding) => {
  const severity = normalizeSeverity(finding);
  return severity === "critical" || severity === "high";
};
const dedupeFindings = (findings) => {
  const seen = new Set();
  const out = [];
  for (const finding of findings) {
    const key = [String(finding.file ?? "").trim().toLowerCase(), String(finding.summary ?? "").trim().toLowerCase()].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out;
};
const reviewPasses = [{ label: "review:generalist", prompt: generalistPrompt }];
if (args.risk === "high") {
  reviewPasses.push({
    label: "review:generalist:2",
    prompt:
      generalistPrompt +
      "\n\nIndependent second pass: re-read the same diff from scratch and look for defects the first pass could miss — contract/data-loss/security edges, missing states, accessibility failures, regression paths, and test gaps. Report only pointable defects; do not repeat style preferences.",
  });
}
const reviewFindings = [];
const reviewUnverified = [];
for (const pass of reviewPasses) {
  const review = await agent(pass.prompt, {
    label: pass.label,
    phase: "Review",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: findingsSchema,
  });
  if (review && Array.isArray(review.findings)) reviewFindings.push(...review.findings);
  if (review && Array.isArray(review.unverified)) {
    reviewUnverified.push(...review.unverified.map((item) => ({ lens: "generalist", item })));
  }
}
const dedupedFindings = dedupeFindings(reviewFindings);
const blockingCandidates = dedupedFindings.filter(isBlockingSeverity);
const nonBlocking = dedupedFindings.filter((finding) => !isBlockingSeverity(finding));

let confirmedFindings = [];
if (blockingCandidates.length > 0) {
  const numbered = blockingCandidates.map((finding, index) => ({
    ...finding,
    index,
    lens: lensForFinding(finding),
  }));
  const verifyOut = await agent(
    "Focus areas: " + focusKeys.join(", ") + "\n" +
    "Blocking findings only (JSON, each with an index):\n" + JSON.stringify(numbered) + "\n\n" +
    verifyPrompt + digestBlock,
    {
      label: "verify:findings",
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
  );
  const verdicts = verifyOut && Array.isArray(verifyOut.verdicts) ? verifyOut.verdicts : [];
  const byIndex = new Map(verdicts.map((verdict) => [verdict.index, verdict]));
  for (let i = 0; i < numbered.length; i++) {
    const finding = numbered[i];
    const verdict = byIndex.get(i);
    if (!verdict || typeof verdict.isReal !== "boolean") {
      reviewUnverified.push({
        lens: lensForFinding(finding),
        item: "unverified blocking finding (no verifier verdict): " + finding.summary + " [" + finding.file + "]",
      });
      continue;
    }
    if (verdict.isReal) {
      confirmedFindings.push({ ...finding, verdict });
    }
  }
}

const findings = confirmedFindings.filter(isBlockingSeverity);
const backlog = nonBlocking
  .map((finding) => ({
    lens: lensForFinding(finding),
    severity: normalizeSeverity(finding) === "low" ? "low" : "medium",
    file: String(finding.file ?? "").trim().slice(0, 1000),
    summary: (String(finding.summary ?? "").trim() || "(no summary)").slice(0, 1200),
    evidence: String(finding.evidence ?? "").trim().slice(0, 2000),
  }))
  .slice(0, 30);
const unverified = reviewUnverified;

const evidenceCommands = Array.isArray(evidence.commands)
  ? evidence.commands.filter((entry) => entry && typeof entry.command === "string")
  : [];
const deterministicAcceptance = [];
const judgedCriteria = [];
if (evidenceCommands.length > 0) {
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
      properties: { id: { type: "string" }, met: { type: "boolean" }, evidence: { type: "string" } },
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

const skipAcceptance = judgedCriteria.length === 0;
let acceptanceOut = null;
if (!skipAcceptance && (judgedCriteria.length > 0 || dod !== "")) {
  const provenBlock =
    deterministicAcceptance.length > 0
      ? "Command-backed criteria already proven by the runner (authoritative, do not re-judge):\n" +
        JSON.stringify(deterministicAcceptance) + "\n\n"
      : "";
  const digestAcceptanceRule =
    "\n\nDo NOT run commands or inspect files: use ONLY the evidence digest above. Judge only the criteria listed for your judgment and the shared Definition of Done. Treat the runner commands in the digest as the complete configured check set for this tree: do NOT mark the shared DoD false merely because a check not listed there has no separate result; mark a DoD item met=false only when the digest shows a failed command, missing requested behavior/tests, or contradictory changed files. When the digest cannot prove a judged criterion or requested behavior, mark it met=false and name what is missing.";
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
const allDeterministicMet = deterministicAcceptance.every((entry) => entry.met === true);
const definitionOfDone = dod
  ? skipAcceptance
    ? {
        met: allDeterministicMet && findings.length === 0 && unverified.length === 0,
        evidence:
          "All criteria were runner-proven on this tree; the shared DoD is covered by those checks and the generalist review (no residual LLM acceptance call).",
      }
    : acceptanceOut && acceptanceOut.definitionOfDone && typeof acceptanceOut.definitionOfDone === "object"
      ? {
          met: acceptanceOut.definitionOfDone.met === true,
          evidence: String(acceptanceOut.definitionOfDone.evidence || "no Definition of Done evidence observed"),
        }
      : { met: false, evidence: "no Definition of Done verdict observed" }
  : null;
const acceptanceList = criteria.map((criterion, index) => {
  const id = criterion.id || String(index);
  const deterministic = deterministicAcceptance.find((entry) => entry.id === id);
  if (deterministic) return deterministic;
  const match = rawAcceptance.find((entry) => entry && entry.id === id);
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
    unverified.length === 0 &&
    acceptanceList.length === criteria.length &&
    acceptanceList.every((a) => a.met) &&
    (definitionOfDone === null || definitionOfDone.met),
  telemetry: {
    reviewerAgents: reviewPasses.length,
    verifierAgents: blockingCandidates.length > 0 ? 1 : 0,
    acceptanceAgents: skipAcceptance ? 0 : acceptanceOut === null ? 0 : 1,
    verificationCandidates: blockingCandidates.length,
    skippedBacklogVerifications: nonBlocking.length,
  },
};
