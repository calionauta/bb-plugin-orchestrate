// Shared plugin-owned planning runner: structured (shape -> plan+critic -> questions ->
// interface -> lint -> conditional plan-review) and one-shot planning over persisted sessions.
import { createHash } from "node:crypto";
import type { PlanningMode } from "./config.ts";
import { classifyFailure, failureNote } from "./telemetry.ts";
import {
  lintRunPlan,
  normalizeRunPlan,
  planVersionOf,
  type PlanIssue,
  type RunCriterion,
  type RunLane,
  type RunPlan,
} from "./run.ts";

export type PlanningOrigin = { kind: "board" | "thread"; threadId: string | null };
export type PlanningStageName =
  | "one-shot"
  | "shape"
  | "plan"
  | "critique"
  | "lite-plan"
  | "questions"
  | "interface"
  | "lint"
  | "plan-review"
  | "done";
export type PlanningSessionStatus = "running" | "waiting" | "complete" | "failed" | "cancelled";
/** True while the planning workflow itself is running; waiting is a human input pause. */
export function planningSessionIsWorking(session: Pick<PlanningSession, "status">): boolean {
  return session.status === "running";
}

export type PlanningWaitingFor =
  | "questions"
  | "first-reaction"
  | "interface-pick"
  | "interface-decision"
  | "plan-approval"
  | null;

export type PlanningInterfaceBrief = {
  required: boolean;
  reason: string;
  surfaces: string[];
  workPattern: string;
  decisionQuestion: string;
  comparisonRequired: boolean;
  existingPattern: string;
  constraints: string[];
  missingEvidence: string[];
  reactionPrompt: string;
};

export type PlanningQuestionOption = {
  label: string;
  description?: string;
  preview?: string;
};

export type PlanningQuestion = {
  id: string;
  question: string;
  options: PlanningQuestionOption[];
  recommended?: string;
  multiSelect?: boolean;
};

export type PlanningGrillAnswer = {
  id?: string;
  question: string;
  answer: string;
};

export type PlanningGrillRound = {
  index: number;
  answers: PlanningGrillAnswer[];
};

export type PlanningGrillRecord = {
  rounds: PlanningGrillRound[];
  answeredAt?: number | null;
  threadId?: string | null;
};

export type PlanningShape = {
  scope: string;
  questions: PlanningQuestion[];
  assumptions: string[];
  criteria: RunCriterion[];
  interface: PlanningInterfaceBrief | null;
  risks: string[];
  scopeChallenge: string;
};

export type PlanningPlanDraft = {
  scope: string;
  questions: PlanningQuestion[];
  assumptions: string[];
  criteria: RunCriterion[];
  interface: PlanningInterfaceBrief | null;
  risks: string[];
  tasks: Record<string, unknown>[];
  scopeChallenge: string;
  notes: string;
  issues: string[];
};

export type PlanningPromptSnapshot = {
  shape?: string;
  plan?: string;
  planCritique?: string;
  litePlan?: string;
  oneShot?: string;
  planReview?: string;
  interfaceProposal?: string;
  interfaceHybrid?: string;
  interfaceContrast?: string;
  taskKinds?: string;
};

export type PlanningStageRecord = {
  stage: PlanningStageName;
  generation: number;
  version: number;
  attempt: number;
  status: "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "stale" | "skipped";
  workflowRunId: string | null;
  output: unknown;
  receipt: unknown;
  error: string | null;
  /** Coarse deterministic class of a failed stage error (lib/telemetry.ts). */
  failureClass?: string;
  failureNote?: string;
  startedAt: number;
  finishedAt: number | null;
};

export type PlanningReceiptKind =
  | "answers"
  | "grill"
  | "first-reaction"
  | "interface-selection"
  | "interface-reuse"
  | "interface-repair"
  | "interface-challenge"
  | "lint"
  | "plan-review"
  | "plan-review-repair"
  | "plan-revision"
  | "cancel";

export type PlanningReceipt = {
  id: string;
  kind: PlanningReceiptKind;
  generation: number;
  version: number;
  at: number;
  payload: Record<string, unknown>;
};

export type PlanningInFlight = {
  stage: PlanningStageName;
  attempt: number;
  generation: number;
  version: number;
  workflowRunId: string | null;
  startedAt: number;
};

export type PlanningSession = {
  id: string;
  projectId: string;
  projectRoot: string;
  origin: PlanningOrigin;
  hostThreadId?: string | null;
  questionHostThreadId?: string | null;
  questionHostDeadlineAt?: number | null;
  questionHostKind?: "origin" | "coordinator" | null;
  targetId: string | null;
  mode: PlanningMode;
  lane: RunLane;
  autonomy: "supervised" | "auto";
  status: PlanningSessionStatus;
  stage: PlanningStageName;
  waitingFor: PlanningWaitingFor;
  generation: number;
  version: number;
  request: string;
  doneWhen: string;
  limits: string;
  planInput: string;
  attachments: Array<{ name: string; content: string }>;
  definitionOfDone: string;
  contractDigest: string;
  prompts: PlanningPromptSnapshot;
  challenge: string;
  answers: unknown[];
  grill: PlanningGrillRecord | null;
  shape: PlanningShape | null;
  plan: PlanningPlanDraft | null;
  interfaceOutput: Record<string, unknown> | null;
  interfaceSelection: Record<string, unknown> | null;
  interfaceReuse: Record<string, unknown> | null;
  interfaceRepair: { previous: unknown[]; repair: { challenge: string; ids: string[] }; count: number } | null;
  firstReaction: { text: string; at: number } | null;
  lint: { ok: boolean; issues: PlanIssue[]; at: number } | null;
  planReview: Record<string, unknown> | null;
  planVersion: string | null;
  runPlan: RunPlan | null;
  receipts: PlanningReceipt[];
  stageRecords: PlanningStageRecord[];
  inFlight: PlanningInFlight | null;
  error: string | null;
  replanned: boolean;
  createdAt: number;
  updatedAt: number;
};

export type PlanningStartInput = {
  projectId: string;
  projectRoot: string;
  origin: PlanningOrigin;
  targetId?: string | null;
  mode: PlanningMode;
  lane?: RunLane;
  autonomy?: "supervised" | "auto";
  request: string;
  doneWhen?: string;
  limits?: string;
  planInput?: string;
  attachments?: Array<{ name: string; content: string }>;
  definitionOfDone?: string;
  contractDigest?: string;
  prompts?: PlanningPromptSnapshot;
  grill?: PlanningGrillRecord | null;
};

export type PlanningStageDescriptor = {
  script: string;
  name: string;
  stageCandidates: string[];
  args: Record<string, unknown>;
};

export type PlanningWorkflowStatus = {
  status: string;
  result?: unknown;
  error?: string | null;
};

export type PlanningExecutor = {
  start(request: { session: PlanningSession; descriptor: PlanningStageDescriptor; attempt: number }): Promise<{
    runId: string;
  }>;
  status(runId: string, session: PlanningSession): Promise<PlanningWorkflowStatus>;
  stop?(runId: string, session: PlanningSession): Promise<void>;
  /** Pin or replace the workflow host thread for a board-origin session. */
  selectHostThread?(request: {
    session: PlanningSession;
    excludeThreadId?: string | null;
  }): Promise<string | null>;
};

export type PlanningStore = {
  get(id: string): PlanningSession | null;
  list(filter?: { projectId?: string }): PlanningSession[];
  save(session: PlanningSession): void;
};

export type StageOutputToken = {
  stage: PlanningStageName;
  generation: number;
  version: number;
  attempt: number;
  workflowRunId: string;
};

export class PlanningError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "PlanningError";
    this.code = code;
  }
}

export class PlanningStaleError extends PlanningError {
  constructor(message = "planning output is stale for the current session generation/attempt") {
    super("stale_output", message);
    this.name = "PlanningStaleError";
  }
}

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim())
    : [];

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const cloneSession = (session: PlanningSession): PlanningSession =>
  JSON.parse(JSON.stringify(session)) as PlanningSession;

export function normalizeInterfaceBrief(raw: unknown): PlanningInterfaceBrief {
  const value = asRecord(raw);
  const required = value.required === true;
  return {
    required,
    reason: asString(value.reason),
    surfaces: asStringArray(value.surfaces),
    workPattern: asString(value.workPattern),
    decisionQuestion: asString(value.decisionQuestion),
    comparisonRequired: value.comparisonRequired === true,
    existingPattern: asString(value.existingPattern),
    constraints: asStringArray(value.constraints),
    missingEvidence: asStringArray(value.missingEvidence),
    reactionPrompt: asString(value.reactionPrompt),
  };
}

function normalizeCriteria(raw: unknown): RunCriterion[] {
  if (!Array.isArray(raw)) return [];
  const criteria: RunCriterion[] = [];
  for (const item of raw) {
    const value = asRecord(item);
    const id = asString(value.id).trim();
    const criterion = asString(value.criterion ?? value.text ?? value.description).trim();
    const verify = asString(value.verify).trim();
    if (id === "" || criterion === "" || verify === "") continue;
    const command = asString(value.command).trim();
    criteria.push(command === "" ? { id, criterion, verify } : { id, criterion, verify, command });
  }
  return criteria;
}

function interfaceFromLiteOutput(raw: Record<string, unknown>): PlanningInterfaceBrief | null {
  const requiresDecision = raw.requiresInterfaceDecision === true;
  const existingPattern = asString(raw.existingPattern).trim();
  if (!requiresDecision && existingPattern === "") return null;
  return {
    required: true,
    reason: asString(raw.interfaceReason),
    surfaces: [],
    workPattern: "",
    decisionQuestion: "",
    comparisonRequired: requiresDecision,
    existingPattern,
    constraints: [],
    missingEvidence: [],
    reactionPrompt: "",
  };
}

export function normalizePlanningQuestions(raw: unknown): PlanningQuestion[] {
  if (!Array.isArray(raw)) return [];
  const questions: PlanningQuestion[] = [];
  for (const [index, item] of raw.entries()) {
    const isLegacyString = typeof item === "string";
    if (item === null || (typeof item !== "object" && !isLegacyString)) {
      throw new PlanningError("invalid_output", `Planning question ${index + 1} must be an object or string.`);
    }
    const value = isLegacyString ? {} : asRecord(item);
    const question = isLegacyString ? (item as string).trim() : asString(value.question ?? value.text).trim();
    if (question === "") {
      throw new PlanningError("invalid_output", `Planning question ${index + 1} needs a question string.`);
    }
    const options: PlanningQuestionOption[] = [];
    if (Array.isArray(value.options)) {
      for (const rawOption of value.options) {
        if (rawOption === null || (typeof rawOption !== "string" && typeof rawOption !== "object")) {
          throw new PlanningError("invalid_output", `Planning question ${index + 1} has an invalid option.`);
        }
        const option = asRecord(rawOption);
        const label = asString(typeof rawOption === "string" ? rawOption : option.label ?? option.value).trim();
        if (label === "") {
          throw new PlanningError("invalid_output", `Planning question ${index + 1} has an option without a label.`);
        }
        const description = asString(option.description).trim();
        const preview = asString(option.preview).trim();
        if (!isLegacyString && options.some((existing) => existing.label.toLowerCase() === label.toLowerCase())) {
          throw new PlanningError("invalid_output", `Planning question ${index + 1} repeats option "${label}".`);
        }
        options.push({
          label,
          ...(description === "" ? {} : { description }),
          ...(preview === "" ? {} : { preview }),
        });
      }
    }
    if (!isLegacyString) {
      if (options.length < 2 || options.length > 4) {
        throw new PlanningError(
          "invalid_output",
          `Planning question ${index + 1} needs 2-4 concrete options (got ${options.length}).`,
        );
      }
    }
    const id = asString(value.id).trim();
    if (!isLegacyString && id === "") {
      throw new PlanningError("invalid_output", `Planning question ${index + 1} needs a stable id.`);
    }
    const recommendedRaw = asString(value.recommended ?? value.recommendedOption).trim();
    let recommended: string | undefined;
    if (recommendedRaw !== "") {
      if (options.length === 0) {
        recommended = recommendedRaw;
      } else {
        const match = options.find((option) => option.label.toLowerCase() === recommendedRaw.toLowerCase());
        if (match === undefined) {
          throw new PlanningError(
            "invalid_output",
            `Planning question ${index + 1} marks recommended option "${recommendedRaw}", which is not one of its options.`,
          );
        }
        recommended = match.label;
      }
    }
    if (value.multiSelect !== undefined && typeof value.multiSelect !== "boolean") {
      throw new PlanningError("invalid_output", `Planning question ${index + 1} has a non-boolean multiSelect.`);
    }
    questions.push({
      id: id === "" ? `q${questions.length + 1}` : id,
      question,
      options,
      ...(recommended === undefined ? {} : { recommended }),
      ...(value.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return questions;
}

export function normalizePlanningGrill(raw: unknown): PlanningGrillRecord | null {
  const value = asRecord(raw);
  const roundsRaw = Array.isArray(value.rounds) ? value.rounds : [];
  const rounds: PlanningGrillRound[] = [];
  for (const [index, rawRound] of roundsRaw.entries()) {
    const round = asRecord(rawRound);
    const answersRaw = Array.isArray(round.answers) ? round.answers : [];
    const answers: PlanningGrillAnswer[] = [];
    for (const rawAnswer of answersRaw) {
      const answer = asRecord(rawAnswer);
      const question = asString(answer.question).trim();
      const text = asString(answer.answer).trim();
      if (question === "" || text === "") continue;
      const id = asString(answer.id).trim();
      answers.push({ ...(id === "" ? {} : { id }), question, answer: text });
    }
    if (answers.length === 0) continue;
    const roundIndex =
      typeof round.index === "number" && Number.isFinite(round.index) ? Math.max(1, Math.floor(round.index)) : index + 1;
    rounds.push({ index: roundIndex, answers });
  }
  rounds.sort((a, b) => a.index - b.index);
  if (rounds.length === 0) return null;
  return {
    rounds: rounds.slice(0, 2),
    ...(typeof value.answeredAt === "number" && Number.isFinite(value.answeredAt)
      ? { answeredAt: value.answeredAt }
      : {}),
    ...(typeof value.threadId === "string" && value.threadId.trim() !== ""
      ? { threadId: value.threadId.trim() }
      : {}),
  };
}

export function grillDecisionsPromptBlock(grill: PlanningGrillRecord | null | undefined): string {
  if (grill === null || grill === undefined || grill.rounds.length === 0) return "";
  const lines: string[] = [
    "Settled human decisions (grill) — treat every answer below as a fixed decision; do not re-ask it:",
  ];
  for (const round of grill.rounds) {
    for (const answer of round.answers) {
      lines.push(`- ${answer.id ? `[${answer.id}] ` : ""}${answer.question}\n  Answer: ${answer.answer}`);
    }
  }
  return lines.join("\n");
}

export function normalizePlanningShape(raw: unknown): PlanningShape {
  const value = asRecord(raw);
  return {
    scope: asString(value.scope),
    questions: normalizePlanningQuestions(value.questions),
    assumptions: asStringArray(value.assumptions),
    criteria: normalizeCriteria(value.criteria),
    interface: value.interface === null || value.interface === undefined ? null : normalizeInterfaceBrief(value.interface),
    risks: asStringArray(value.risks),
    scopeChallenge: asString(value.scopeChallenge),
  };
}

export function normalizePlanningPlan(raw: unknown, fallbackShape: PlanningShape | null): PlanningPlanDraft {
  const value = asRecord(raw);
  const hasInterface = value.interface !== null && value.interface !== undefined;
  const shape = fallbackShape;
  const tasksRaw = Array.isArray(value.tasks) ? value.tasks : [];
  return {
    scope: asString(value.scope, shape?.scope ?? ""),
    questions: Array.isArray(value.questions) ? normalizePlanningQuestions(value.questions) : (shape?.questions ?? []),
    assumptions: Array.isArray(value.assumptions) ? asStringArray(value.assumptions) : (shape?.assumptions ?? []),
    criteria: value.criteria !== undefined ? normalizeCriteria(value.criteria) : (shape?.criteria ?? []),
    interface: hasInterface
      ? normalizeInterfaceBrief(value.interface)
      : (shape?.interface ?? null),
    risks: Array.isArray(value.risks) ? asStringArray(value.risks) : (shape?.risks ?? []),
    tasks: tasksRaw
      .map((item) => asRecord(item))
      .filter((item) => Object.keys(item).length > 0),
    scopeChallenge: asString(value.scopeChallenge),
    notes: asString(value.notes),
    issues: asStringArray(value.issues),
  };
}

function planFromLiteOutput(raw: unknown): PlanningPlanDraft {
  const value = asRecord(raw);
  const shape: PlanningShape = {
    scope: asString(value.scope),
    questions: normalizePlanningQuestions(value.questions),
    assumptions: asStringArray(value.assumptions),
    criteria: normalizeCriteria(value.criteria),
    interface: interfaceFromLiteOutput(value),
    risks: asStringArray(value.risks),
    scopeChallenge: asString(value.scopeChallenge),
  };
  const plan = normalizePlanningPlan(raw, shape);
  plan.interface = shape.interface;
  plan.issues = [];
  return plan;
}

export function initialPlanningStage(mode: PlanningMode, lane: RunLane): PlanningStageName {
  if (mode === "one-shot") return "one-shot";
  return lane === "lite" ? "lite-plan" : "shape";
}

const WORKFLOW_STAGE_SCRIPTS: Partial<
  Record<PlanningStageName, { script: string; name: string; stageCandidates: string[] }>
> = {
  shape: { script: "shape-workflow.js", name: "orchestrate-shape", stageCandidates: ["shape"] },
  plan: { script: "plan-workflow.js", name: "orchestrate-plan", stageCandidates: ["plan"] },
  "lite-plan": { script: "lite-plan-workflow.js", name: "orchestrate-lite-plan", stageCandidates: ["plan"] },
  "one-shot": { script: "one-shot-plan-workflow.js", name: "orchestrate-one-shot-plan", stageCandidates: ["plan"] },
  interface: { script: "interface-workflow.js", name: "orchestrate-interface", stageCandidates: ["interface"] },
  "plan-review": {
    script: "plan-review-workflow.js",
    name: "orchestrate-plan-review",
    stageCandidates: ["plan-review"],
  },
};

export function isWorkflowStage(stage: PlanningStageName): boolean {
  return WORKFLOW_STAGE_SCRIPTS[stage] !== undefined;
}

export function buildStageDescriptor(
  session: PlanningSession,
  stage: PlanningStageName,
): PlanningStageDescriptor {
  const meta = WORKFLOW_STAGE_SCRIPTS[stage];
  if (meta === undefined) {
    throw new PlanningError("not_workflow_stage", `stage ${stage} does not run a workflow`);
  }
  const prompts = session.prompts;
  let args: Record<string, unknown>;
  switch (stage) {
    case "shape":
      args = {
        request: session.request,
        doneWhen: session.doneWhen,
        limits: session.limits,
        planInput: session.planInput,
        attachments: session.attachments,
        definitionOfDone: session.definitionOfDone,
        challenge: session.challenge,
        grill: session.grill,
        prompts: pickStagePrompts(prompts, ["shape"]),
      };
      break;
    case "plan": {
      const shape = session.shape;
      if (shape === null) throw new PlanningError("missing_shape", "plan stage requires a shape");
      args = {
        request: session.request,
        doneWhen: session.doneWhen,
        limits: session.limits,
        planInput: session.planInput,
        attachments: session.attachments,
        definitionOfDone: session.definitionOfDone,
        contractDigest: session.contractDigest,
        scope: shape.scope,
        criteria: shape.criteria,
        questions: shape.questions,
        assumptions: shape.assumptions,
        interface: shape.interface,
        risks: shape.risks,
        answers: session.answers,
        challenge: session.challenge,
        grill: session.grill,
        prompts: pickStagePrompts(prompts, ["plan", "planCritique"]),
      };
      break;
    }
    case "lite-plan":
      args = {
        request: session.request,
        doneWhen: session.doneWhen,
        limits: session.limits,
        planInput: session.planInput,
        attachments: session.attachments,
        definitionOfDone: session.definitionOfDone,
        answers: session.answers,
        challenge: session.challenge,
        contractDigest: session.contractDigest,
        grill: session.grill,
        prompts: pickStagePrompts(prompts, ["litePlan"]),
      };
      break;
    case "one-shot":
      args = {
        request: session.request,
        doneWhen: session.doneWhen,
        limits: session.limits,
        planInput: session.planInput,
        attachments: session.attachments,
        definitionOfDone: session.definitionOfDone,
        challenge: session.challenge,
        contractDigest: session.contractDigest,
        grill: session.grill,
        prompts: pickStagePrompts(prompts, ["oneShot", "taskKinds"]),
      };
      break;
    case "interface": {
      const shape = session.shape;
      const plan = session.plan;
      if (shape === null || plan === null) {
        throw new PlanningError("missing_plan", "interface stage requires a shape and plan");
      }
      args = {
        request: session.request,
        scope: plan.scope || shape.scope,
        criteria: plan.criteria,
        tasks: plan.tasks,
        interface: plan.interface ?? shape.interface,
        answers: session.answers,
        previous: session.interfaceRepair?.previous ?? [],
        repair: session.interfaceRepair?.repair ?? null,
        breadth: 2,
        challenge: session.challenge,
        // interface workflow only reads these three; other stage prompts are dead weight
        prompts: pickStagePrompts(prompts, [
          "interfaceProposal",
          "interfaceHybrid",
          "interfaceContrast",
        ]),
      };
      break;
    }
    case "plan-review":
      args = { packet: planningPacket(session), prompts: pickStagePrompts(prompts, ["planReview"]) };
      break;
    default:
      throw new PlanningError("not_workflow_stage", `stage ${stage} does not run a workflow`);
  }
  return { ...meta, args };
}

/** Only the prompts this stage's workflow actually reads (the rest are dead weight on argv). */
function pickStagePrompts(
  prompts: PlanningPromptSnapshot,
  keys: Array<keyof PlanningPromptSnapshot>,
): Partial<PlanningPromptSnapshot> {
  const picked: Partial<PlanningPromptSnapshot> = {};
  for (const key of keys) {
    const value = prompts[key];
    if (typeof value === "string" && value.trim() !== "") picked[key] = value;
  }
  return picked;
}

/** Linux caps a single argv string at 128 KiB; keep `bb workflows run --args` well under it. */
export const MAX_WORKFLOW_ARGS_BYTES = 120_000;

// Optional payloads dropped in order when the serialized args exceed the argv limit.
// Every stage workflow falls back to its embedded defaults when `prompts` is absent.
const STAGE_ARGS_DROP_ORDER = ["prompts", "previous", "attachments", "planInput", "notes", "contractDigest"] as const;

export function fitStageArgs(
  stage: PlanningStageName,
  args: Record<string, unknown>,
  limitBytes: number = MAX_WORKFLOW_ARGS_BYTES,
): { args: Record<string, unknown>; dropped: string[] } {
  const next: Record<string, unknown> = { ...args };
  const dropped: string[] = [];
  const size = (): number => JSON.stringify(next).length;
  for (const key of STAGE_ARGS_DROP_ORDER) {
    if (size() <= limitBytes) break;
    const value = next[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    delete next[key];
    dropped.push(key);
  }
  if (size() > limitBytes) {
    throw new PlanningError(
      "stage_args_too_large",
      `${stage} args are ${size()} bytes after dropping optional fields (${dropped.join(", ") || "none"}); limit is ${limitBytes}`,
    );
  }
  return { args: next, dropped };
}

export function planningPacket(session: PlanningSession): Record<string, unknown> {
  const plan = session.plan;
  const shape = session.shape;
  const interfaceSelection = session.interfaceSelection ?? session.interfaceReuse;
  const interfaceValue =
    plan?.interface ?? shape?.interface ?? null;
  return {
    request: session.request,
    doneWhen: session.doneWhen,
    limits: session.limits,
    planInput: session.planInput,
    attachments: session.attachments,
    scope: plan?.scope ?? shape?.scope ?? "",
    questions: plan?.questions ?? shape?.questions ?? [],
    assumptions: plan?.assumptions ?? shape?.assumptions ?? [],
    criteria: plan?.criteria ?? shape?.criteria ?? [],
    interface: interfaceValue,
    interfaceSelection,
    risks: plan?.risks ?? shape?.risks ?? [],
    tasks: plan?.tasks ?? [],
    answers: session.answers,
    definitionOfDone: session.definitionOfDone,
    notes: plan?.notes ?? "",
    scopeChallenge: plan?.scopeChallenge ?? shape?.scopeChallenge ?? "",
    existingPattern: interfaceValue?.existingPattern ?? "",
    planGeneration: session.generation,
    ...(session.planVersion === null ? {} : { planVersion: session.planVersion }),
  };
}

const MAX_PLAN_REVIEW_REPAIRS = 2;

function planReviewBlockingFeedback(blocking: unknown[]): string {
  const lines = blocking.map((item, index) => {
    const record = asRecord(item);
    const id = asString(record.id).trim() || `blocker-${index + 1}`;
    const summary = asString(record.summary).trim() || "Plan review blocker";
    const evidence = asString(record.evidence).trim();
    const fix = asString(record.suggestedFix).trim();
    return `- [${id}] ${summary}${evidence ? `\n  Evidence: ${evidence}` : ""}${fix ? `\n  Required fix: ${fix}` : ""}`;
  });
  return [
    "Plan review blocked the previous plan. Revise the plan, tasks and declared files to resolve EVERY blocking finding below without widening scope. Preserve approved human answers and the selected interface direction; do not introduce new questions. If a promised surface cannot be implemented by the assigned files, either remove that surface from the plan/task text or assign the real owning files to the task.",
    "For every Required fix below, verify the fix itself against the code before applying it. If a suggested fix would introduce a new contradiction with a constraint (for example writing, persisting or round-tripping a read-path overlay that must stay read-only), choose a safe alternative, state why, and make the contract table and negative-constraint proof explicit. Reviewer advisory notes are intentionally not part of this repair and never block.",
    ...lines,
  ].join("\n");
}

export function planReviewTriggers(session: PlanningSession): string[] {
  const triggers: string[] = [];
  const plan = session.plan;
  const shape = session.shape;
  const text = [
    session.request,
    session.limits,
    plan?.scope ?? "",
    shape?.scope ?? "",
    ...(plan?.tasks ?? []).map((task) => `${asString(task.title)} ${asString(task.description)}`),
  ]
    .join("\n")
    .toLowerCase();
  if (/\b(migration|migrate|delete|drop table|auth|authenticat|authoriz|security|payment|billing|money|public contract|api contract)\b/.test(text)) {
    triggers.push("irreversible-or-hard-trigger");
  }
  if ((plan?.tasks.length ?? 0) > 2) triggers.push("more-than-two-tasks");
  if ((plan?.criteria.length ?? 0) > 8) triggers.push("more-than-eight-criteria");
  if (session.interfaceSelection !== null) triggers.push("interface-decision");
  if (session.replanned) triggers.push("scope-changed-after-answers-or-replan");
  if (
    session.answers.length > 0 &&
    (plan?.scopeChallenge !== "" || (shape?.scopeChallenge ?? "") !== "")
  ) {
    triggers.push("scope-challenge-resolved");
  }
  return triggers;
}

export function shapeVersionOf(session: PlanningSession): string {
  const plan = session.plan;
  const shape = session.shape;
  return createHash("sha256")
    .update(
      JSON.stringify({
        scope: plan?.scope ?? shape?.scope ?? "",
        criteria: plan?.criteria ?? shape?.criteria ?? [],
        tasks: plan?.tasks ?? [],
        interface: plan?.interface ?? shape?.interface ?? null,
      }),
    )
    .digest("hex");
}

export function createPlanningSession(input: PlanningStartInput, now = Date.now()): PlanningSession {
  const request = input.request.trim();
  if (request === "") throw new PlanningError("invalid_input", "request must not be empty");
  if (input.mode !== "one-shot" && input.mode !== "structured") {
    throw new PlanningError("invalid_input", "planning mode must be one-shot or structured");
  }
  if (input.projectId.trim() === "") throw new PlanningError("invalid_input", "projectId is required");
  const lane: RunLane = input.lane ?? "full";
  const stage = initialPlanningStage(input.mode, lane);
  const session: PlanningSession = {
    id: `pln_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    projectId: input.projectId.trim(),
    projectRoot: input.projectRoot,
    origin: input.origin,
    hostThreadId: null,
    questionHostThreadId: null,
    questionHostDeadlineAt: null,
    questionHostKind: null,
    targetId: input.targetId ?? null,
    mode: input.mode,
    lane,
    autonomy: input.autonomy ?? "supervised",
    status: "running",
    stage,
    waitingFor: null,
    generation: 1,
    version: 1,
    request,
    doneWhen: (input.doneWhen ?? "").trim(),
    limits: (input.limits ?? "").trim(),
    planInput: input.planInput ?? "",
    attachments: (input.attachments ?? []).map((item) => ({ name: item.name, content: item.content })),
    definitionOfDone: (input.definitionOfDone ?? "").trim(),
    contractDigest: (input.contractDigest ?? "").trim(),
    prompts: input.prompts ?? {},
    challenge: "",
    answers: [],
    grill: normalizePlanningGrill(input.grill),
    shape: null,
    plan: null,
    interfaceOutput: null,
    interfaceSelection: null,
    interfaceReuse: null,
    interfaceRepair: null,
    firstReaction: null,
    lint: null,
    planReview: null,
    planVersion: null,
    runPlan: null,
    receipts: [],
    stageRecords: [],
    inFlight: null,
    error: null,
    replanned: false,
    createdAt: now,
    updatedAt: now,
  };
  if (session.grill !== null) {
    addReceipt(session, "grill", { rounds: session.grill.rounds }, now);
  }
  return session;
}

export function planningSessionView(session: PlanningSession): PlanningSession {
  return cloneSession(session);
}

export function runPlanFromSession(session: PlanningSession): RunPlan {
  const plan = session.plan;
  if (plan === null) throw new PlanningError("missing_plan", "no plan is available to lint");
  const shapeInterface = session.plan?.interface ?? session.shape?.interface ?? null;
  const selected = session.interfaceSelection ?? session.interfaceReuse;
  const interfaceValue =
    selected !== null
      ? { ...(shapeInterface ?? {}), selection: selected }
      : shapeInterface?.required
        ? shapeInterface
        : null;
  return normalizeRunPlan(
    {
      planGeneration: session.generation,
      tasks: plan.tasks,
      criteria: plan.criteria,
      protectedPaths: [],
      interface: interfaceValue,
      assumptions: plan.assumptions,
      risks: plan.risks,
      answers: session.answers,
      notes: plan.notes,
      verifyDone: [],
      finalChecks: [],
    },
    { planGeneration: session.generation },
  );
}

function addStageRecord(
  session: PlanningSession,
  record: Omit<PlanningStageRecord, "generation" | "version"> & {
    generation?: number;
    version?: number;
  },
): void {
  const index = session.stageRecords.findIndex(
    (candidate) =>
      candidate.stage === record.stage &&
      candidate.generation === (record.generation ?? session.generation) &&
      candidate.attempt === record.attempt,
  );
  const { failureClass: _failureClass, failureNote: _failureNote, ...base } = record;
  const failureText =
    record.status === "failed" && typeof record.error === "string" ? record.error.trim() : "";
  const full: PlanningStageRecord = {
    ...base,
    generation: record.generation ?? session.generation,
    version: record.version ?? session.version,
    ...(failureText === ""
      ? {}
      : {
          failureClass: record.failureClass ?? classifyFailure(failureText),
          failureNote: record.failureNote ?? failureNote(failureText),
        }),
  };
  if (index >= 0) session.stageRecords[index] = full;
  else session.stageRecords.push(full);
}

function addReceipt(
  session: PlanningSession,
  kind: PlanningReceiptKind,
  payload: Record<string, unknown>,
  now: number,
): PlanningReceipt {
  const receipt: PlanningReceipt = {
    id: `${kind}:g${session.generation}:${session.receipts.filter((item) => item.kind === kind && item.generation === session.generation).length + 1}`,
    kind,
    generation: session.generation,
    version: session.version,
    at: now,
    payload,
  };
  session.receipts.push(receipt);
  return receipt;
}

function receiptForGeneration(
  session: PlanningSession,
  kind: PlanningReceiptKind,
): PlanningReceipt | undefined {
  return [...session.receipts]
    .reverse()
    .find((item) => item.kind === kind && item.generation === session.generation);
}

export function isHostThreadRecoveryError(message: string): boolean {
  return /workflow_cancelled|cancel(?:l)?ed|origin.*(?:thread|invalid|missing|not found|archived|deleted)|thread.*(?:invalid|missing|not found|archived|deleted|gone)|no live thread|no thread to run/i.test(
    message,
  );
}

function isTransientWorkflowFailure(status: string, detail: string, elapsedMs: number): boolean {
  const normalized = status.toLowerCase();
  if ((normalized === "cancelled" || normalized === "canceled") && elapsedMs <= 5000) return true;
  return /workflow_cancelled|^cancel(?:l)?ed$|origin\b.*\b(?:invalid|missing|not found|archived|deleted)\b|thread\b.*\b(?:invalid|missing|not found|archived|deleted|gone)\b/i.test(
    detail,
  );
}

export function isTokenStale(session: PlanningSession, token: StageOutputToken): boolean {
  if (session.status !== "running") return true;
  const inFlight = session.inFlight;
  if (inFlight === null) return true;
  if (session.generation !== token.generation) return true;
  if (inFlight.generation !== token.generation) return true;
  if (inFlight.stage !== token.stage) return true;
  if (inFlight.attempt !== token.attempt) return true;
  if (inFlight.workflowRunId !== token.workflowRunId) return true;
  return false;
}

function nextAttempt(session: PlanningSession, stage: PlanningStageName): number {
  const previous = session.stageRecords
    .filter((record) => record.stage === stage && record.generation === session.generation)
    .map((record) => record.attempt);
  if (session.inFlight?.stage === stage && session.inFlight.generation === session.generation) {
    previous.push(session.inFlight.attempt);
  }
  return previous.length === 0 ? 1 : Math.max(...previous) + 1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export type PlanningRunnerOptions = {
  store: PlanningStore;
  executor: PlanningExecutor;
  now?: () => number;
  pollIntervalMs?: number;
  log?: (message: string) => void;
  /** Called once each time a session saves in a terminal state (complete or failed). */
  onSettled?: (session: PlanningSession) => void;
  /** Called after a session revision opens a new generation, before the next stage starts. */
  onRevision?: (session: PlanningSession) => void;
  /** Called once each time a session enters an unanswered human gate. */
  onWaiting?: (session: PlanningSession) => void;
  /** Relative path -> line count for deterministic file/citation lint; omitted disables those checks. */
  repoFiles?: (root: string) => Promise<Map<string, number>>;
};

/**
 * The single owner of planning session transitions. State lives only in the store
 * (SQLite in the plugin); workflow execution is behind PlanningExecutor.
 */
/** Lint a plan and, for autonomy auto, downgrade to supervised when only judged criteria lack commands (same rule as storePlanDraft). */
export function lintPlanWithDowngrade(
  plan: RunPlan,
  autonomy: "supervised" | "auto",
  knownFiles?: ReadonlyMap<string, number>,
): { issues: PlanIssue[]; autonomy: "supervised" | "auto"; downgraded: boolean } {
  const issues = lintRunPlan(plan, { autonomy, knownFiles });
  if (autonomy === "auto" && issues.length > 0 && issues.every((issue) => issue.code === "auto_without_command")) {
    return { issues: lintRunPlan(plan, { autonomy: "supervised", knownFiles }), autonomy: "supervised", downgraded: true };
  }
  return { issues, autonomy, downgraded: false };
}

export class PlanningRunner {
  private readonly store: PlanningStore;
  private readonly executor: PlanningExecutor;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly log: (message: string) => void;
  private readonly onSettled: ((session: PlanningSession) => void) | undefined;
  private readonly onRevision: ((session: PlanningSession) => void) | undefined;
  private readonly onWaiting: ((session: PlanningSession) => void) | undefined;
  private readonly notifiedWaiting = new Set<string>();
  private readonly repoFiles: ((root: string) => Promise<Map<string, number>>) | undefined;
  private readonly activeLoops = new Set<string>();
  private readonly hostRecoveries = new Set<string>();
  private disposed = false;

  constructor(options: PlanningRunnerOptions) {
    this.store = options.store;
    this.executor = options.executor;
    this.now = options.now ?? (() => Date.now());
    this.pollIntervalMs = options.pollIntervalMs ?? 1500;
    this.log = options.log ?? (() => undefined);
    this.onSettled = options.onSettled;
    this.onRevision = options.onRevision;
    this.onWaiting = options.onWaiting;
    this.repoFiles = options.repoFiles;
  }

  /** Stop background polling without changing persisted session state (plugin dispose/reload). */
  dispose(): void {
    this.disposed = true;
    this.activeLoops.clear();
  }

  get(id: string): PlanningSession | null {
    const session = this.store.get(id);
    return session === null ? null : planningSessionView(session);
  }

  list(projectId?: string): PlanningSession[] {
    return this.store
      .list(projectId === undefined ? undefined : { projectId })
      .map(planningSessionView);
  }

  private save(session: PlanningSession): void {
    session.updatedAt = this.now();
    this.store.save(session);
    if (session.status === "waiting" && session.waitingFor !== null) {
      const key = `${session.id}:${session.generation}:${session.waitingFor}:${session.stage}`;
      if (!this.notifiedWaiting.has(key)) {
        this.notifiedWaiting.add(key);
        try {
          this.onWaiting?.(planningSessionView(session));
        } catch (error) {
          this.log(`planning waiting hook failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (session.status !== "complete" && session.status !== "failed") return;
    try {
      this.onSettled?.(planningSessionView(session));
    } catch (error) {
      this.log(`planning settled hook failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async start(input: PlanningStartInput): Promise<PlanningSession> {
    const session = createPlanningSession(input, this.now());
    this.save(session);
    await this.advance(session.id);
    return this.get(session.id) ?? session;
  }

  private fail(session: PlanningSession, code: string, message: string, stage = session.stage): void {
    session.status = "failed";
    session.waitingFor = null;
    session.error = `${code}: ${message}`;
    if (session.inFlight !== null) {
      addStageRecord(session, {
        stage: session.inFlight.stage,
        attempt: session.inFlight.attempt,
        status: "failed",
        workflowRunId: session.inFlight.workflowRunId,
        output: null,
        receipt: null,
        error: session.error,
        startedAt: session.inFlight.startedAt,
        finishedAt: this.now(),
        generation: session.inFlight.generation,
        version: session.inFlight.version,
      });
      session.inFlight = null;
    }
    session.stage = stage === "done" ? session.stage : session.stage;
    session.version += 1;
    this.save(session);
  }

  private async advance(sessionId: string): Promise<void> {
    for (;;) {
      if (this.disposed) return;
      const session = this.store.get(sessionId);
      if (session === null) return;
      if (session.status !== "running") return;
      if (session.inFlight !== null) {
        if (session.inFlight.workflowRunId !== null) this.ensurePolling(session);
        return;
      }
      if (session.stage === "lint") {
        await this.runLint(session);
        return;
      }
      if (session.stage === "interface") {
        const brief = session.shape?.interface ?? session.plan?.interface ?? null;
        if (brief === null || !brief.required) {
          session.stage = "lint";
          session.version += 1;
          this.save(session);
          continue;
        }
        if (!brief.comparisonRequired) {
          const receiptPayload = {
            rationale: "existing-interface-no-comparison",
            existingPattern: brief.existingPattern,
            constraints: brief.constraints,
            generation: session.generation,
          };
          session.interfaceReuse = receiptPayload;
          addReceipt(session, "interface-reuse", receiptPayload, this.now());
          const attempt = nextAttempt(session, "interface");
          addStageRecord(session, {
            stage: "interface",
            attempt,
            status: "skipped",
            workflowRunId: null,
            output: null,
            receipt: receiptPayload,
            error: null,
            startedAt: this.now(),
            finishedAt: this.now(),
          });
          session.stage = "lint";
          session.version += 1;
          this.save(session);
          continue;
        }
        if (session.firstReaction === null) {
          session.status = "waiting";
          session.waitingFor = "first-reaction";
          session.version += 1;
          this.save(session);
          return;
        }
      }
      if (isWorkflowStage(session.stage)) {
        await this.startWorkflowStage(session.id);
        return;
      }
      return;
    }
  }

  private async tryRecoverHost(
    session: PlanningSession,
    failedRunId: string | null,
    code: string,
    message: string,
  ): Promise<boolean> {
    if (
      this.executor.selectHostThread === undefined ||
      (session.origin.kind === "thread" && session.origin.threadId !== null && session.origin.threadId !== "")
    ) {
      return false;
    }
    const key = `${session.id}:${session.generation}:${session.stage}`;
    if (this.hostRecoveries.has(key)) return false;
    const failedHost = session.hostThreadId ?? null;
    let hostId: string | null = null;
    try {
      hostId = await this.executor.selectHostThread({ session, excludeThreadId: failedHost });
    } catch (error) {
      this.log(`planning ${session.id}: could not choose a replacement host thread: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (hostId === null || hostId === "" || hostId === failedHost) return false;
    this.hostRecoveries.add(key);
    const inFlight = session.inFlight;
    if (inFlight !== null) {
      addStageRecord(session, {
        stage: inFlight.stage,
        attempt: inFlight.attempt,
        status: code === "workflow_cancelled" ? "cancelled" : "failed",
        workflowRunId: inFlight.workflowRunId ?? failedRunId,
        output: null,
        receipt: null,
        error: `${code}: ${message}`,
        startedAt: inFlight.startedAt,
        finishedAt: this.now(),
        generation: inFlight.generation,
        version: inFlight.version,
      });
    }
    session.inFlight = null;
    session.hostThreadId = hostId;
    session.version += 1;
    this.save(session);
    this.log(`planning ${session.id}: retrying ${session.stage} on replacement host thread ${hostId} after ${code}`);
    void this.advance(session.id);
    return true;
  }

  private async startWorkflowStage(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const loaded = this.store.get(sessionId);
    if (loaded === null || loaded.status !== "running" || loaded.inFlight !== null) return;
    const stage = loaded.stage;
    const attempt = nextAttempt(loaded, stage);
    loaded.version += 1;
    loaded.inFlight = {
      stage,
      attempt,
      generation: loaded.generation,
      version: loaded.version,
      workflowRunId: null,
      startedAt: this.now(),
    };
    this.save(loaded);
    let runId: string;
    try {
      if (this.executor.selectHostThread !== undefined) {
        const hostId = await this.executor.selectHostThread({ session: loaded, excludeThreadId: null });
        if (hostId === null || hostId === "") {
          throw new Error(`Project ${loaded.projectId} has no live thread to run the planning workflow in`);
        }
        loaded.hostThreadId = hostId;
        this.save(loaded);
      }
      const descriptor = buildStageDescriptor(loaded, stage);
      const started = await this.executor.start({ session: loaded, descriptor, attempt });
      runId = started.runId;
    } catch (error) {
      if (this.disposed) return;
      const current = this.store.get(sessionId);
      if (current === null) return;
      if (current.inFlight?.stage !== stage || current.inFlight.attempt !== attempt) return;
      const message = error instanceof Error ? error.message : String(error);
      if (
        isHostThreadRecoveryError(message) &&
        (await this.tryRecoverHost(current, null, "workflow_start_failed", message))
      ) {
        return;
      }
      this.fail(current, "workflow_start_failed", message);
      return;
    }
    if (this.disposed) {
      try {
        await this.executor.stop?.(runId, loaded);
      } catch {
        // The plugin is disposing; the workflow remains for restart recovery.
      }
      return;
    }
    const current = this.store.get(sessionId);
    if (current === null) return;
    // Cancel/revise while start was in flight: stop the orphaned workflow and reject its output as stale.
    if (
      current.status !== "running" ||
      current.inFlight === null ||
      current.inFlight.stage !== stage ||
      current.inFlight.attempt !== attempt ||
      current.inFlight.generation !== loaded.generation
    ) {
      try {
        await this.executor.stop?.(runId, current);
      } catch (error) {
        this.log(`could not stop stale planning workflow ${runId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    current.inFlight.workflowRunId = runId;
    this.save(current);
    this.ensurePolling(current);
  }

  private ensurePolling(session: PlanningSession): void {
    if (this.disposed) return;
    const inFlight = session.inFlight;
    if (inFlight === null || inFlight.workflowRunId === null) return;
    const runId = inFlight.workflowRunId;
    const key = `${session.id}:${inFlight.generation}:${inFlight.attempt}:${runId}`;
    if (this.activeLoops.has(key)) return;
    this.activeLoops.add(key);
    const token: StageOutputToken = {
      stage: inFlight.stage,
      generation: inFlight.generation,
      version: inFlight.version,
      attempt: inFlight.attempt,
      workflowRunId: runId,
    };
    void this.pollLoop(session.id, key, token).finally(() => {
      this.activeLoops.delete(key);
    });
  }

  private async pollLoop(sessionId: string, _key: string, token: StageOutputToken): Promise<void> {
    let consecutiveErrors = 0;
    for (;;) {
      if (this.disposed) return;
      const session = this.store.get(sessionId);
      if (session === null) return;
      if (session.status === "cancelled" || session.status === "complete" || session.status === "failed") return;
      if (isTokenStale(session, token)) return;
      let outcome: PlanningWorkflowStatus;
      try {
        outcome = await this.executor.status(token.workflowRunId, session);
        consecutiveErrors = 0;
      } catch (error) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          if (this.disposed) return;
          const latest = this.store.get(sessionId);
          if (latest !== null && !isTokenStale(latest, token)) {
            this.fail(latest, "workflow_status_failed", error instanceof Error ? error.message : String(error));
          }
          return;
        }
        await sleep(this.pollIntervalMs);
        if (this.disposed) return;
        continue;
      }
      if (this.disposed) return;
      const afterPoll = this.store.get(sessionId);
      if (afterPoll === null) return;
      if (afterPoll.status === "cancelled" || afterPoll.status === "complete" || afterPoll.status === "failed") return;
      // A cancel/revise during the status call makes this result stale; drop it without touching state.
      if (isTokenStale(afterPoll, token)) return;
      const status = (outcome.status ?? "").toLowerCase();
      if (status === "succeeded" || status === "complete" || status === "completed") {
        try {
          await this.handleStageSuccess(sessionId, token, outcome.result);
        } catch (error) {
          if (error instanceof PlanningStaleError) {
            this.log(`rejected stale planning output for ${sessionId}: ${error.message}`);
            return;
          }
          const latest = this.store.get(sessionId);
          if (latest !== null && !isTokenStale(latest, token)) {
            this.fail(latest, "stage_output_invalid", error instanceof Error ? error.message : String(error));
          }
          return;
        }
        return;
      }
      if (status === "failed" || status === "cancelled" || status === "canceled") {
        const latest = this.store.get(sessionId);
        if (latest !== null && !isTokenStale(latest, token)) {
          const detail = outcome.error ?? (status === "cancelled" || status === "canceled" ? "workflow was cancelled" : "workflow failed");
          const code = status === "failed" ? "workflow_failed" : "workflow_cancelled";
          const startedAt = latest.inFlight?.startedAt ?? this.now();
          if (
            isTransientWorkflowFailure(status, detail, Math.max(0, this.now() - startedAt)) &&
            (await this.tryRecoverHost(latest, token.workflowRunId, code, detail))
          ) {
            return;
          }
          this.fail(latest, code, detail);
        }
        return;
      }
      await sleep(this.pollIntervalMs);
    }
  }

  private async handleStageSuccess(
    sessionId: string,
    token: StageOutputToken,
    rawResult: unknown,
  ): Promise<void> {
    const loaded = this.store.get(sessionId);
    if (loaded === null) return;
    if (isTokenStale(loaded, token)) throw new PlanningStaleError();
    const session = cloneSession(loaded);
    const inFlight = session.inFlight!;
    session.inFlight = null;
    session.version += 1;
    const now = this.now();
    const finished = {
      generation: inFlight.generation,
      version: inFlight.version,
      attempt: inFlight.attempt,
      workflowRunId: token.workflowRunId,
      startedAt: inFlight.startedAt,
      finishedAt: now,
    };
    try {
      switch (token.stage) {
        case "shape": {
          const shape = normalizePlanningShape(rawResult);
          session.shape = shape;
          addStageRecord(session, {
            stage: "shape",
            ...finished,
            status: "succeeded",
            output: rawResult,
            receipt: null,
            error: null,
          });
          session.stage = "plan";
          this.save(session);
          break;
        }
        case "plan": {
          const shape = session.shape;
          const plan = normalizePlanningPlan(rawResult, shape);
          const correctedShape: PlanningShape = {
            scope: plan.scope,
            questions: plan.questions,
            assumptions: plan.assumptions,
            criteria: plan.criteria,
            interface: plan.interface,
            risks: plan.risks,
            scopeChallenge: plan.scopeChallenge,
          };
          session.shape = correctedShape;
          session.plan = plan;
          addStageRecord(session, {
            stage: "plan",
            ...finished,
            status: "succeeded",
            output: rawResult,
            receipt: null,
            error: null,
          });
          // The plan workflow runs the independent critic in the same pass; record its verdict durably.
          const critiqueOutput = {
            issues: plan.issues,
            scopeChallenge: plan.scopeChallenge,
            questions: plan.questions,
            assumptions: plan.assumptions,
          };
          addStageRecord(session, {
            stage: "critique",
            ...finished,
            status: "succeeded",
            output: critiqueOutput,
            receipt: null,
            error: null,
          });
          this.save(session);
          if (plan.scopeChallenge.trim() !== "") {
            this.fail(session, "scope_challenge", plan.scopeChallenge);
            return;
          }
          this.routeAfterPlanning(session);
          this.save(session);
          break;
        }
        case "lite-plan": {
          const raw = asRecord(rawResult);
          if (raw.requiresInterfaceDecision === true) {
            addStageRecord(session, {
              stage: "lite-plan",
              ...finished,
              status: "failed",
              output: rawResult,
              receipt: null,
              error: "lite_requires_full: lite plan requires an interface direction; use the full lane",
            });
            this.fail(session, "lite_requires_full", "the lite plan requires an interface direction; use the full lane");
            return;
          }
          const plan = planFromLiteOutput(rawResult);
          session.shape = {
            scope: plan.scope,
            questions: plan.questions,
            assumptions: plan.assumptions,
            criteria: plan.criteria,
            interface: plan.interface,
            risks: plan.risks,
            scopeChallenge: plan.scopeChallenge,
          };
          session.plan = plan;
          addStageRecord(session, {
            stage: "lite-plan",
            ...finished,
            status: "succeeded",
            output: rawResult,
            receipt: null,
            error: null,
          });
          this.save(session);
          if (plan.scopeChallenge.trim() !== "") {
            this.fail(session, "scope_challenge", plan.scopeChallenge);
            return;
          }
          this.routeAfterPlanning(session);
          this.save(session);
          break;
        }
        case "one-shot": {
          const plan = planFromLiteOutput(rawResult);
          if (plan.interface?.comparisonRequired === true) {
            const message = "one_shot_requires_structured: the one-shot planner declared a new interface direction; use structured planning or decide the UI direction first";
            addStageRecord(session, {
              stage: "one-shot",
              ...finished,
              status: "failed",
              output: rawResult,
              receipt: null,
              error: message,
            });
            this.fail(session, "one_shot_requires_structured", message);
            return;
          }
          session.shape = {
            scope: plan.scope,
            questions: plan.questions,
            assumptions: plan.assumptions,
            criteria: plan.criteria,
            interface: plan.interface,
            risks: plan.risks,
            scopeChallenge: plan.scopeChallenge,
          };
          session.plan = plan;
          addStageRecord(session, {
            stage: "one-shot",
            ...finished,
            status: "succeeded",
            output: rawResult,
            receipt: null,
            error: null,
          });
          if (plan.scopeChallenge.trim() !== "") {
            addReceipt(session, "plan-review", { skipped: true, reason: "scope_challenge" }, now);
            this.save(session);
            this.fail(session, "scope_challenge", plan.scopeChallenge);
            return;
          }
          session.stage = "lint";
          this.save(session);
          break;
        }
        case "interface": {
          const output = asRecord(rawResult);
          session.interfaceOutput = output;
          addStageRecord(session, {
            stage: "interface",
            ...finished,
            status: "succeeded",
            output: rawResult,
            receipt: null,
            error: null,
          });
          const contrast = asRecord(output.contrast);
          const route = asString(contrast.route).trim() || "pick-ready";
          session.challenge = asString(contrast.challenge) || session.challenge;
          if (route === "pick-ready") {
            session.status = "waiting";
            session.waitingFor = "interface-pick";
            session.stage = "interface";
            this.save(session);
            return;
          }
          if (route === "repair-brief") {
            const repairIds = asStringArray(contrast.repairIds);
            if (repairIds.length === 0 || (session.interfaceRepair?.count ?? 0) >= 1) {
              this.save(session);
              this.fail(session, "interface_repair_unresolved", asString(contrast.routeReason) || "interface repair did not resolve the gap");
              return;
            }
            const proposals = Array.isArray(output.proposals) ? output.proposals : [];
            const previous = [...proposals, ...(output.hybrid ? [output.hybrid] : [])].filter(Boolean);
            const previousRepair = session.interfaceRepair;
            session.interfaceRepair = {
              previous,
              repair: { challenge: asString(contrast.challenge), ids: repairIds },
              count: (previousRepair?.count ?? 0) + 1,
            };
            addReceipt(
              session,
              "interface-repair",
              { challenge: asString(contrast.challenge), ids: repairIds, count: session.interfaceRepair.count },
              now,
            );
            session.stage = "interface";
            this.save(session);
            break;
          }
          if (route === "shape-required") {
            if (session.replanned) {
              this.save(session);
              this.fail(session, "interface_shape_required", asString(contrast.routeReason) || "interface requires a scope change after re-shaping");
              return;
            }
            session.replanned = true;
            session.challenge = asString(contrast.challenge) || asString(contrast.routeReason) || "interface requires a scope change";
            session.plan = null;
            session.interfaceOutput = null;
            session.interfaceSelection = null;
            session.interfaceReuse = null;
            session.firstReaction = null;
            session.shape = null;
            session.stage = "shape";
            this.save(session);
            break;
          }
          // human-decision-required / research-needed / unknown route wait for a human answer.
          session.status = "waiting";
          session.waitingFor = "interface-decision";
          session.stage = "interface";
          this.save(session);
          return;
        }
        case "plan-review": {
          const output = asRecord(rawResult);
          const blocking = Array.isArray(output.blocking) ? output.blocking : [];
          const notes = asStringArray(output.notes);
          const declaredApproved = asString(output.verdict).trim() === "approved";
          const verdict = declaredApproved && blocking.length === 0 ? "approved" : "blocked";
          const review = {
            verdict,
            blocking,
            notes,
            source: "workflow",
            workflowRunId: token.workflowRunId,
            at: now,
          };
          session.planReview = review;
          addReceipt(session, "plan-review", review, now);
          addStageRecord(session, {
            stage: "plan-review",
            ...finished,
            status: "succeeded",
            output: rawResult,
            receipt: review,
            error: null,
          });
          if (verdict === "approved") {
            session.status = "complete";
            session.stage = "done";
            session.waitingFor = null;
            this.save(session);
            return;
          }
          if (blocking.length === 0) {
            this.save(session);
            this.fail(
              session,
              "plan_review_invalid",
              "plan reviewer returned blocked without blocking findings; non-blocking notes are advisory and never block",
            );
            return;
          }
          const summary = blocking
            .map((item) => asString(asRecord(item).summary))
            .filter((item) => item !== "")
            .join("; ");
          const repairAttempts = session.receipts.filter(
            (receipt) => receipt.kind === "plan-review-repair" && receipt.generation === session.generation,
          ).length;
          if (repairAttempts < MAX_PLAN_REVIEW_REPAIRS) {
            addReceipt(
              session,
              "plan-review-repair",
              { blockers: blocking, summary, attempt: repairAttempts + 1 },
              now,
            );
            session.planReview = null;
            session.lint = null;
            session.runPlan = null;
            session.planVersion = null;
            session.plan = null;
            session.challenge = planReviewBlockingFeedback(blocking);
            session.stage = "plan";
            session.status = "running";
            session.waitingFor = null;
            this.save(session);
            break;
          }
          this.save(session);
          this.fail(
            session,
            "plan_review_blocked",
            `${summary || "plan reviewer blocked the plan"} (after ${repairAttempts} automatic plan repair attempts)`,
          );
          return;
        }
        default:
          throw new PlanningError("unexpected_stage", `unexpected workflow stage ${token.stage}`);
      }
    } catch (error) {
      if (error instanceof PlanningStaleError) throw error;
      if (this.disposed) return;
      this.fail(session, "stage_output_invalid", error instanceof Error ? error.message : String(error));
      return;
    }
    if (this.disposed) return;
    await this.advance(sessionId);
  }

  private routeAfterPlanning(session: PlanningSession): void {
    const plan = session.plan;
    if (plan === null) return;
    const mode = session.mode;
    const lane = session.lane;
    if (mode === "structured" && lane === "full") {
      const hasAnswers = receiptForGeneration(session, "answers") !== undefined;
      if (plan.questions.length > 0 && !hasAnswers) {
        const attempt = nextAttempt(session, "questions");
        addStageRecord(session, {
          stage: "questions",
          attempt,
          status: "waiting",
          workflowRunId: null,
          output: { questions: plan.questions },
          receipt: null,
          error: null,
          startedAt: this.now(),
          finishedAt: null,
        });
        session.stage = "questions";
        session.status = "waiting";
        session.waitingFor = "questions";
        return;
      }
      const brief = plan.interface;
      const interfaceDecided = session.interfaceSelection !== null || session.interfaceReuse !== null;
      if (brief?.required === true && !interfaceDecided) {
        session.stage = "interface";
        session.status = "running";
        session.waitingFor = null;
        return;
      }
      session.stage = "lint";
      session.status = "running";
      session.waitingFor = null;
      return;
    }
    if (mode === "structured" && lane === "lite") {
      const hasAnswers = receiptForGeneration(session, "answers") !== undefined;
      if (plan.questions.length > 0 && !hasAnswers) {
        const attempt = nextAttempt(session, "questions");
        addStageRecord(session, {
          stage: "questions",
          attempt,
          status: "waiting",
          workflowRunId: null,
          output: { questions: plan.questions },
          receipt: null,
          error: null,
          startedAt: this.now(),
          finishedAt: null,
        });
        session.stage = "questions";
        session.status = "waiting";
        session.waitingFor = "questions";
        return;
      }
    }
    session.stage = "lint";
    session.status = "running";
    session.waitingFor = null;
  }

  private async runLint(session: PlanningSession): Promise<void> {
    const knownFiles = this.repoFiles === undefined
      ? undefined
      : await this.repoFiles(session.projectRoot).catch(() => undefined);
    if (this.disposed) return;
    const current = this.store.get(session.id);
    if (
      current === null ||
      current.status !== "running" ||
      current.stage !== "lint" ||
      current.generation !== session.generation ||
      current.version !== session.version
    ) {
      return;
    }
    session = current;
    const now = this.now();
    const attempt = nextAttempt(session, "lint");
    let runPlan: RunPlan;
    try {
      runPlan = runPlanFromSession(session);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addStageRecord(session, {
        stage: "lint",
        attempt,
        status: "failed",
        workflowRunId: null,
        output: null,
        receipt: null,
        error: message,
        startedAt: now,
        finishedAt: now,
      });
      this.fail(session, "plan_invalid", message);
      return;
    }
    const linted = lintPlanWithDowngrade(runPlan, session.autonomy, knownFiles);
    const issues = linted.issues;
    if (linted.downgraded) session.autonomy = linted.autonomy;
    session.runPlan = runPlan;
    session.planVersion = planVersionOf(runPlan.tasks);
    session.lint = { ok: issues.length === 0, issues, at: now };
    const receiptPayload = {
      ok: issues.length === 0,
      issues,
      planVersion: session.planVersion,
    };
    addReceipt(session, "lint", receiptPayload, now);
    if (session.interfaceSelection !== null) {
      session.interfaceSelection = { ...session.interfaceSelection, planVersion: session.planVersion };
      const selectionReceipt = session.receipts.find(
        (item) => item.kind === "interface-selection" && item.generation === session.generation,
      );
      if (selectionReceipt !== undefined) {
        selectionReceipt.payload = { ...selectionReceipt.payload, planVersion: session.planVersion };
      }
    }
    addStageRecord(session, {
      stage: "lint",
      attempt,
      status: issues.length === 0 ? "succeeded" : "failed",
      workflowRunId: null,
      output: { issues },
      receipt: receiptPayload,
      error: issues.length === 0 ? null : "plan lint failed",
      startedAt: now,
      finishedAt: now,
    });
    if (issues.length > 0) {
      session.status = "failed";
      session.error = `plan_lint_failed: ${issues.map((issue) => `${issue.code}${issue.message ? ` (${issue.message})` : ""}`).join("; ")}`;
      session.waitingFor = null;
      session.version += 1;
      this.save(session);
      return;
    }
    const needsReview =
      session.mode === "structured" &&
      session.lane === "full" &&
      planReviewTriggers(session).length > 0;
    if (needsReview) {
      session.stage = "plan-review";
      session.status = "running";
      session.waitingFor = null;
      session.version += 1;
      this.save(session);
      void this.advance(session.id);
      return;
    }
    if (session.mode === "structured" && session.lane === "full") {
      const review = {
        verdict: "approved",
        blocking: [],
        notes: [],
        source: "deterministic-lint-only",
        triggers: [],
        at: now,
      };
      session.planReview = review;
      addReceipt(session, "plan-review", review, now);
      addStageRecord(session, {
        stage: "plan-review",
        attempt: nextAttempt(session, "plan-review"),
        status: "skipped",
        workflowRunId: null,
        output: { skipped: true, reason: "deterministic-lint-only" },
        receipt: review,
        error: null,
        startedAt: now,
        finishedAt: now,
      });
    } else if (session.mode === "structured" && session.lane === "lite") {
      const review = {
        verdict: "approved",
        blocking: [],
        notes: [],
        source: "deterministic-lint-only",
        triggers: [],
        at: now,
      };
      session.planReview = review;
      addReceipt(session, "plan-review", review, now);
    }
    session.status = "complete";
    session.stage = "done";
    session.waitingFor = null;
    session.version += 1;
    this.save(session);
  }

  private requireSession(id: string): PlanningSession {
    const session = this.store.get(id);
    if (session === null) throw new PlanningError("not_found", `planning session ${id} was not found`);
    return cloneSession(session);
  }

  private checkConcurrency(
    session: PlanningSession,
    args: { generation?: number; version?: number },
    allowTerminal = false,
  ): void {
    if (session.status === "cancelled") {
      throw new PlanningError("cancelled", `planning session ${session.id} was cancelled`);
    }
    if (!allowTerminal && (session.status === "complete" || session.status === "failed")) {
      throw new PlanningError("terminal", `planning session ${session.id} is already ${session.status}`);
    }
    if (args.generation !== undefined && args.generation !== session.generation) {
      throw new PlanningStaleError(
        `generation ${args.generation} does not match current generation ${session.generation}`,
      );
    }
    if (args.version !== undefined && args.version !== session.version) {
      throw new PlanningError(
        "version_conflict",
        `version ${args.version} does not match current version ${session.version}`,
      );
    }
  }

  async answerQuestions(
    id: string,
    args: { generation: number; version: number; answers: unknown[] },
  ): Promise<PlanningSession> {
    const session = this.requireSession(id);
    this.checkConcurrency(session, args);
    if (session.status !== "waiting" || session.waitingFor !== "questions") {
      throw new PlanningError("not_waiting", "planning session is not waiting for questions");
    }
    if (!Array.isArray(args.answers)) {
      throw new PlanningError("invalid_input", "answers must be an array");
    }
    const now = this.now();
    session.answers = [...session.answers, ...args.answers];
    addReceipt(
      session,
      "answers",
      { questions: session.plan?.questions ?? [], answers: args.answers },
      now,
    );
    const attempt = session.stageRecords
      .filter((record) => record.stage === "questions" && record.generation === session.generation)
      .reduce((max, record) => Math.max(max, record.attempt), 0);
    const index = session.stageRecords.findIndex(
      (record) =>
        record.stage === "questions" &&
        record.generation === session.generation &&
        record.attempt === Math.max(1, attempt),
    );
    const waitingRecord = index >= 0 ? session.stageRecords[index] : null;
    if (waitingRecord !== null) {
      waitingRecord.status = "succeeded";
      waitingRecord.receipt = { questions: session.plan?.questions ?? [], answers: args.answers };
      waitingRecord.finishedAt = now;
    }
    session.waitingFor = null;
    session.questionHostThreadId = null;
    session.questionHostDeadlineAt = null;
    session.questionHostKind = null;
    session.status = "running";
    session.version += 1;
    const brief = session.plan?.interface ?? session.shape?.interface ?? null;
    if (session.mode === "structured" && session.lane === "full" && brief?.required === true) {
      session.stage = "interface";
    } else {
      session.stage = "lint";
    }
    this.save(session);
    await this.advance(id);
    return this.get(id) ?? session;
  }

  async attachQuestionHost(
    id: string,
    args: { threadId: string; deadlineAt: number; kind: "origin" | "coordinator" },
  ): Promise<PlanningSession> {
    const session = this.requireSession(id);
    if (session.status !== "waiting" || session.waitingFor !== "questions") {
      throw new PlanningError("not_waiting", "planning session is not waiting for questions");
    }
    session.questionHostThreadId = args.threadId;
    session.questionHostDeadlineAt = args.deadlineAt;
    session.questionHostKind = args.kind;
    this.save(session);
    return this.get(id) ?? session;
  }

  async failQuestionHost(id: string, reason: string): Promise<PlanningSession> {
    const session = this.requireSession(id);
    if (session.status !== "waiting" || session.waitingFor !== "questions") {
      return this.get(id) ?? session;
    }
    const now = this.now();
    session.questionHostThreadId = null;
    session.questionHostDeadlineAt = null;
    session.questionHostKind = null;
    session.status = "failed";
    session.waitingFor = null;
    session.error = `questions_host_failed: ${reason}`;
    const waiting = session.stageRecords.find(
      (record) =>
        record.stage === "questions" &&
        record.generation === session.generation &&
        record.status === "waiting",
    );
    if (waiting !== undefined) {
      waiting.status = "failed";
      waiting.error = session.error;
      waiting.finishedAt = now;
    }
    session.version += 1;
    this.save(session);
    return this.get(id) ?? session;
  }

  async rearmQuestions(id: string): Promise<PlanningSession> {
    const session = this.requireSession(id);
    if (session.status !== "failed" || !(session.error ?? "").startsWith("questions_host_failed:")) {
      throw new PlanningError("not_rearmable", "planning session did not fail in the question-host gate");
    }
    const waiting = session.stageRecords.find(
      (record) =>
        record.stage === "questions" &&
        record.generation === session.generation &&
        record.status === "failed" &&
        (record.error ?? "").startsWith("questions_host_failed:"),
    );
    session.status = "waiting";
    session.waitingFor = "questions";
    session.error = null;
    session.questionHostThreadId = null;
    session.questionHostDeadlineAt = null;
    session.questionHostKind = null;
    session.version += 1;
    if (waiting !== undefined) {
      waiting.status = "waiting";
      waiting.error = null;
      waiting.finishedAt = null;
    }
    this.save(session);
    return this.get(id) ?? session;
  }

  async recordFirstReaction(
    id: string,
    args: { generation: number; version: number; text: string },
  ): Promise<PlanningSession> {
    const session = this.requireSession(id);
    this.checkConcurrency(session, args);
    if (session.status !== "waiting" || session.waitingFor !== "first-reaction") {
      throw new PlanningError("not_waiting", "planning session is not waiting for a first reaction");
    }
    const text = args.text.trim();
    if (text === "") throw new PlanningError("invalid_input", "first reaction must not be empty");
    const now = this.now();
    session.firstReaction = { text, at: now };
    addReceipt(
      session,
      "first-reaction",
      { text, prompt: session.shape?.interface?.reactionPrompt ?? "" },
      now,
    );
    session.status = "running";
    session.waitingFor = null;
    session.stage = "interface";
    session.version += 1;
    this.save(session);
    await this.advance(id);
    return this.get(id) ?? session;
  }

  async chooseInterface(
    id: string,
    args: {
      generation: number;
      version: number;
      optionId: string;
      agreementNote?: string;
      agreesWithFirstReaction?: boolean;
    },
  ): Promise<PlanningSession> {
    const session = this.requireSession(id);
    this.checkConcurrency(session, args);
    if (session.status !== "waiting" || session.waitingFor !== "interface-pick") {
      throw new PlanningError("not_waiting", "planning session is not waiting for an interface pick");
    }
    const output = session.interfaceOutput ?? {};
    const options = [...(Array.isArray(output.proposals) ? output.proposals : []), ...(output.hybrid ? [output.hybrid] : [])]
      .map((item) => asRecord(item))
      .filter((item) => asString(item.id) !== "");
    const option = options.find((item) => asString(item.id) === args.optionId);
    if (option === undefined) {
      throw new PlanningError("unknown_option", `interface option ${args.optionId} is not available`);
    }
    const now = this.now();
    const selected = {
      id: asString(option.id),
      title: asString(option.title),
      acceptedSacrifice: asString(option.tradeoff ?? option.acceptedSacrifice),
    };
    const contrast = asRecord(output.contrast);
    const selection = {
      rationale: "human-pick",
      selected,
      rejected: options.map((item) => asString(item.id)).filter((item) => item !== selected.id),
      scopeCoverage: asRecord(option.scopeCoverage),
      planVersion: session.planVersion,
      shapeVersion: shapeVersionOf(session),
      breadth: typeof output.breadth === "number" ? output.breadth : 2,
      constraints: session.shape?.interface?.constraints ?? [],
      firstReaction: session.firstReaction?.text ?? null,
      agreesWithFirstReaction: args.agreesWithFirstReaction !== false,
      agreementNote: args.agreementNote ?? null,
      provenance: asString(contrast.provenance),
      challenges: [] as unknown[],
    };
    const scopeCoverage = asRecord(option.scopeCoverage);
    const newScope = asStringArray(scopeCoverage.newScope);
    if (newScope.length > 0) {
      if (session.replanned) {
        throw new PlanningError("interface_new_scope", `picked option ${selected.id} needs new scope: ${newScope.join(", ")}`);
      }
      session.replanned = true;
      session.generation += 1;
      session.challenge = `Picked interface option ${selected.id} requires scope: ${newScope.join(", ")}`;
      session.interfaceOutput = null;
      session.interfaceSelection = null;
      session.interfaceReuse = null;
      session.stage = "plan";
      session.status = "running";
      session.waitingFor = null;
      session.version += 1;
      addReceipt(session, "interface-selection", { ...selection, pendingScopeChange: newScope }, now);
      this.save(session);
      await this.advance(id);
      return this.get(id) ?? session;
    }
    session.interfaceSelection = selection;
    addReceipt(session, "interface-selection", selection, now);
    const attempt = nextAttempt(session, "interface");
    addStageRecord(session, {
      stage: "interface",
      attempt,
      status: "succeeded",
      workflowRunId: null,
      output: { selected },
      receipt: selection,
      error: null,
      startedAt: now,
      finishedAt: now,
    });
    session.status = "running";
    session.waitingFor = null;
    session.stage = "lint";
    session.version += 1;
    this.save(session);
    await this.advance(id);
    return this.get(id) ?? session;
  }

  async resolveInterface(
    id: string,
    args: {
      generation: number;
      version: number;
      action: "answer" | "repair";
      answer?: string;
      challenge?: string;
      repairIds?: string[];
    },
  ): Promise<PlanningSession> {
    const session = this.requireSession(id);
    this.checkConcurrency(session, args);
    if (session.status !== "waiting" || session.waitingFor !== "interface-decision") {
      throw new PlanningError("not_waiting", "planning session is not waiting for an interface decision");
    }
    const now = this.now();
    if (args.action === "answer") {
      const answer = (args.answer ?? "").trim();
      if (answer === "") throw new PlanningError("invalid_input", "interface answer must not be empty");
      session.answers = [...session.answers, answer];
      addReceipt(session, "answers", { answers: [answer], route: "interface-decision" }, now);
      session.challenge = (args.challenge ?? session.challenge).trim();
    } else {
      const repairIds = asStringArray(args.repairIds);
      if (repairIds.length === 0) {
        throw new PlanningError("invalid_input", "interface repair requires repairIds");
      }
      if ((session.interfaceRepair?.count ?? 0) >= 1) {
        throw new PlanningError("interface_repair_unresolved", "interface repair loop is limited to one pass");
      }
      const output = session.interfaceOutput ?? {};
      const proposals = Array.isArray(output.proposals) ? output.proposals : [];
      session.interfaceRepair = {
        previous: [...proposals, ...(output.hybrid ? [output.hybrid] : [])].filter(Boolean),
        repair: { challenge: (args.challenge ?? "").trim(), ids: repairIds },
        count: (session.interfaceRepair?.count ?? 0) + 1,
      };
      addReceipt(
        session,
        "interface-repair",
        { challenge: session.interfaceRepair.repair.challenge, ids: repairIds },
        now,
      );
      session.challenge = (args.challenge ?? session.challenge).trim();
    }
    session.status = "running";
    session.waitingFor = null;
    session.stage = "interface";
    session.version += 1;
    this.save(session);
    await this.advance(id);
    return this.get(id) ?? session;
  }

  async challengeInterfacePick(
    id: string,
    args: { generation: number; version: number; reason: string },
  ): Promise<PlanningSession> {
    const session = this.requireSession(id);
    this.checkConcurrency(session, args, true);
    const reason = args.reason.trim();
    if (reason === "") throw new PlanningError("invalid_input", "challenge reason must not be empty");
    if (session.interfaceSelection === null) {
      throw new PlanningError("not_selected", "no interface selection exists to challenge");
    }
    const now = this.now();
    const prior = session.interfaceSelection;
    const challenges = Array.isArray(prior.challenges) ? [...prior.challenges] : [];
    challenges.push({
      reason,
      planVersion: session.planVersion,
      shapeVersion: shapeVersionOf(session),
      raisedBy: session.origin.kind === "board" ? "board" : "thread",
      resolution: null,
    });
    // Keep the previous receipt in history and open a new generation that must re-run the interface step.
    const history = session.interfaceSelection;
    addReceipt(
      session,
      "interface-challenge",
      { ...history, challenges, reason },
      now,
    );
    session.generation += 1;
    session.replanned = true;
    session.challenge = reason;
    session.interfaceSelection = null;
    session.interfaceReuse = null;
    session.interfaceOutput = null;
    session.interfaceRepair = null;
    session.planReview = null;
    session.lint = null;
    session.inFlight = null;
    session.status = "running";
    session.waitingFor = null;
    session.stage = session.plan === null ? "shape" : "interface";
    session.version += 1;
    this.save(session);
    this.onRevision?.(session);
    await this.advance(id);
    return this.get(id) ?? session;
  }

  async revise(
    id: string,
    args: {
      generation: number;
      version: number;
      feedback: string;
      challenge?: string;
      stage?: "shape" | "plan" | "lint";
      /** Updated request inputs when the human edited them before asking for a revision. */
      inputs?: {
        request?: string;
        doneWhen?: string;
        limits?: string;
        planInput?: string;
        attachments?: Array<{ name: string; content: string }>;
        grill?: PlanningGrillRecord | null;
      };
    },
  ): Promise<PlanningSession> {
    const session = this.requireSession(id);
    this.checkConcurrency(session, args, true);
    const feedback = args.feedback.trim();
    if (feedback === "") throw new PlanningError("invalid_input", "feedback must not be empty");
    const now = this.now();
    if (args.inputs !== undefined) {
      const next = args.inputs;
      if (next.request !== undefined) {
        const request = next.request.trim();
        if (request === "") throw new PlanningError("invalid_input", "request must not be empty");
        session.request = request;
      }
      if (next.doneWhen !== undefined) session.doneWhen = next.doneWhen.trim();
      if (next.limits !== undefined) session.limits = next.limits.trim();
      if (next.planInput !== undefined) session.planInput = next.planInput;
      if (next.attachments !== undefined) {
        session.attachments = next.attachments.map((item) => ({ name: item.name, content: item.content }));
      }
      if (next.grill !== undefined) {
        session.grill = normalizePlanningGrill(next.grill);
        if (session.grill !== null) addReceipt(session, "grill", { rounds: session.grill.rounds }, now);
      }
    }
    const stopRunId = session.inFlight?.workflowRunId ?? null;
    if (stopRunId !== null) {
      try {
        await this.executor.stop?.(stopRunId, session);
      } catch (error) {
        this.log(`could not stop planning workflow ${stopRunId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (session.inFlight !== null) {
      addStageRecord(session, {
        stage: session.inFlight.stage,
        attempt: session.inFlight.attempt,
        status: "stale",
        workflowRunId: session.inFlight.workflowRunId,
        output: null,
        receipt: null,
        error: "superseded by plan revision",
        startedAt: session.inFlight.startedAt,
        finishedAt: now,
        generation: session.inFlight.generation,
        version: session.inFlight.version,
      });
    }
    session.inFlight = null;
    session.generation += 1;
    session.version += 1;
    session.replanned = true;
    session.challenge = (args.challenge ?? feedback).trim();
    session.error = null;
    session.waitingFor = null;
    session.status = "running";
    session.planReview = null;
    session.lint = null;
    const nextStage: PlanningStageName =
      args.stage ?? (session.mode === "one-shot"
        ? "one-shot"
        : session.lane === "lite"
          ? "lite-plan"
          : session.shape === null
            ? "shape"
            : "plan");
    if (nextStage === "shape") {
      session.shape = null;
      session.plan = null;
      session.interfaceOutput = null;
      session.interfaceSelection = null;
      session.interfaceReuse = null;
      session.interfaceRepair = null;
      session.firstReaction = null;
    } else if (nextStage === "plan") {
      session.plan = null;
      session.interfaceSelection = null;
      session.interfaceReuse = null;
      session.interfaceRepair = null;
    }
    session.stage = nextStage;
    addReceipt(session, "plan-revision", { feedback, challenge: session.challenge, stage: nextStage }, now);
    this.save(session);
    this.onRevision?.(session);
    await this.advance(id);
    return this.get(id) ?? session;
  }

  async cancel(id: string, args: { generation?: number; version?: number } = {}): Promise<PlanningSession> {
    const session = this.requireSession(id);
    if (session.status === "cancelled") return planningSessionView(session);
    if (session.status === "complete" || session.status === "failed") {
      throw new PlanningError("terminal", `planning session ${session.id} is already ${session.status}`);
    }
    if (args.generation !== undefined && args.generation !== session.generation) {
      throw new PlanningStaleError(
        `generation ${args.generation} does not match current generation ${session.generation}`,
      );
    }
    if (args.version !== undefined && args.version !== session.version) {
      throw new PlanningError(
        "version_conflict",
        `version ${args.version} does not match current version ${session.version}`,
      );
    }
    const now = this.now();
    const inFlight = session.inFlight;
    if (inFlight !== null) {
      addStageRecord(session, {
        stage: inFlight.stage,
        attempt: inFlight.attempt,
        status: "cancelled",
        workflowRunId: inFlight.workflowRunId,
        output: null,
        receipt: null,
        error: "cancelled",
        startedAt: inFlight.startedAt,
        finishedAt: now,
        generation: inFlight.generation,
        version: inFlight.version,
      });
    }
    session.inFlight = null;
    // Advance generation so any workflow output still in flight is rejected as stale.
    session.generation += 1;
    session.version += 1;
    session.status = "cancelled";
    session.waitingFor = null;
    session.questionHostThreadId = null;
    session.questionHostDeadlineAt = null;
    session.questionHostKind = null;
    addReceipt(session, "cancel", { stage: session.stage, workflowRunId: inFlight?.workflowRunId ?? null }, now);
    this.save(session);
    if (inFlight?.workflowRunId !== null && inFlight?.workflowRunId !== undefined) {
      try {
        await this.executor.stop?.(inFlight.workflowRunId, session);
      } catch (error) {
        this.log(
          `could not stop cancelled planning workflow ${inFlight.workflowRunId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return planningSessionView(session);
  }

  /** Resume non-terminal sessions after a plugin restart; persisted state is the only source. */
  async recover(): Promise<void> {
    for (const session of this.store.list()) {
      if (session.status === "waiting" || session.status === "complete" || session.status === "failed" || session.status === "cancelled") {
        continue;
      }
      if (session.inFlight?.workflowRunId !== null && session.inFlight?.workflowRunId !== undefined) {
        this.ensurePolling(session);
        continue;
      }
      if (session.inFlight !== null) {
        const current = cloneSession(session);
        addStageRecord(current, {
          stage: current.inFlight!.stage,
          attempt: current.inFlight!.attempt,
          status: "stale",
          workflowRunId: null,
          output: null,
          receipt: null,
          error: "interrupted before workflow start",
          startedAt: current.inFlight!.startedAt,
          finishedAt: this.now(),
          generation: current.inFlight!.generation,
          version: current.inFlight!.version,
        });
        current.inFlight = null;
        current.version += 1;
        this.save(current);
      }
      await this.advance(session.id);
    }
  }
}
