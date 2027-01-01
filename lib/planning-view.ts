// Read-only view model for structured planning sessions. Pure derivation over a
// PlanningSession: step progress, the waiting gate (questions / first reaction /
// interface pick / interface decision) and the payloads the UI submits back, so
// item identity and state transitions stay testable without React or RPC.
import type { PlanningMode } from "./config.ts";
import type {
  PlanningInterfaceBrief,
  PlanningSession,
  PlanningStageName,
  PlanningStageRecord,
  PlanningWaitingFor,
} from "./planning.ts";

/** Human copy for the planning strategy choice, shared by settings and the Goal dialog. */
export const PLANNING_STRATEGIES: Record<
  PlanningMode,
  { label: string; short: string; explanation: string }
> = {
  "one-shot": {
    label: "One-shot",
    short: "single pass, no checkpoints",
    explanation:
      "One-shot runs the planner once, keeps its self-audit and lints the plan. It asks no questions and compares no interface options — fastest for small, well-understood changes.",
  },
  structured: {
    label: "Structured",
    short: "staged, asks you to decide",
    explanation:
      "Structured runs staged shape, plan + critic, questions, interface comparison, lint and conditional plan review, pausing for your answers, first reaction and interface pick.",
  },
};

export const DEFAULT_REACTION_PROMPT =
  "What is your first reaction to the current interface, before you see any options?";

export type PlanningStepState = "done" | "current" | "waiting" | "failed" | "skipped" | "pending";

export type PlanningStep = {
  /** Explicit, stable identity of the step: the runner stage name. */
  id: PlanningStageName;
  label: string;
  state: PlanningStepState;
  attempt: number | null;
  note: string | null;
};

const STEP_LABELS: Partial<Record<PlanningStageName, string>> = {
  "one-shot": "One-shot plan + self-audit",
  shape: "Shape",
  plan: "Plan",
  critique: "Critic",
  "lite-plan": "Lite plan",
  questions: "Questions",
  interface: "Interface",
  lint: "Lint",
  "plan-review": "Plan review",
};

/** The stages a session of this strategy and lane can pass through, in order. */
export function planningStepOrder(
  mode: PlanningMode,
  lane: PlanningSession["lane"],
): PlanningStageName[] {
  if (mode === "one-shot") return ["one-shot", "lint"];
  if (lane === "lite") return ["lite-plan", "questions", "lint"];
  return ["shape", "plan", "critique", "questions", "interface", "lint", "plan-review"];
}

function gateStage(waitingFor: PlanningWaitingFor): PlanningStageName | null {
  switch (waitingFor) {
    case "questions":
      return "questions";
    case "first-reaction":
    case "interface-pick":
    case "interface-decision":
      return "interface";
    default:
      return null;
  }
}

function currentRecords(session: PlanningSession): Map<PlanningStageName, PlanningStageRecord> {
  const map = new Map<PlanningStageName, PlanningStageRecord>();
  for (const record of session.stageRecords) {
    if (record.generation !== session.generation) continue;
    const existing = map.get(record.stage);
    if (existing === undefined || record.attempt >= existing.attempt) map.set(record.stage, record);
  }
  return map;
}

const RECORD_STATES: Record<PlanningStageRecord["status"], PlanningStepState> = {
  running: "current",
  waiting: "waiting",
  succeeded: "done",
  failed: "failed",
  cancelled: "skipped",
  stale: "skipped",
  skipped: "skipped",
};

export function planningSteps(session: PlanningSession): PlanningStep[] {
  const order = planningStepOrder(session.mode, session.lane);
  const records = currentRecords(session);
  const gate = gateStage(session.waitingFor);
  const stageIndex = order.indexOf(session.stage);
  const terminal =
    session.status === "complete" || session.status === "failed" || session.status === "cancelled";
  return order.map((id, index) => {
    const record = records.get(id);
    let state: PlanningStepState;
    let note: string | null = null;
    if (record !== undefined) {
      state = RECORD_STATES[record.status];
      if (record.status === "waiting") note = "waiting for you";
      if (record.status === "failed" && record.error !== null) note = record.error;
    } else if (session.status === "running" && (session.inFlight?.stage === id || session.stage === id)) {
      state = "current";
    } else if (session.status === "waiting" && gate === id) {
      state = "waiting";
      note = "waiting for you";
    } else if (session.status === "failed" && session.stage === id) {
      state = "failed";
      note = session.error;
    } else if ((stageIndex >= 0 && index < stageIndex) || terminal) {
      state = "skipped";
    } else {
      state = "pending";
    }
    return { id, label: STEP_LABELS[id] ?? id, state, attempt: record?.attempt ?? null, note };
  });
}

export type PlanningQuestionItem = {
  id: string;
  text: string;
  options: Array<{ label: string; description?: string; preview?: string }>;
  recommended: string | null;
  multiSelect: boolean;
};

export function planningQuestionHostThreadId(session: PlanningSession): string | null {
  if (session.origin.kind === "thread" && session.origin.threadId !== null) {
    return session.origin.threadId;
  }
  return session.questionHostThreadId ?? null;
}

export function planningQuestionHostKind(session: PlanningSession): "origin" | "coordinator" {
  if (session.origin.kind === "thread") return "origin";
  return session.questionHostKind === "origin" ? "origin" : "coordinator";
}

/** Questions of the current plan, each with the identity sent back with its answer. */
export function planningQuestionItems(session: PlanningSession): PlanningQuestionItem[] {
  const questions: unknown[] = session.plan?.questions ?? session.shape?.questions ?? [];
  return questions.map((raw, index) => {
    if (typeof raw === "string") {
      return { id: `q${index + 1}`, text: raw, options: [], recommended: null, multiSelect: false };
    }
    const value = asRecord(raw);
    const optionsRaw = Array.isArray(value.options) ? value.options : [];
    const options = optionsRaw
      .map((option) => {
        const item = asRecord(option);
        const label = asString(typeof option === "string" ? option : item.label).trim();
        if (label === "") return null;
        const description = asString(item.description).trim();
        const preview = asString(item.preview).trim();
        return {
          label,
          ...(description === "" ? {} : { description }),
          ...(preview === "" ? {} : { preview }),
        };
      })
      .filter((option): option is NonNullable<typeof option> => option !== null)
      .slice(0, 4);
    const recommended = asString(value.recommended).trim();
    return {
      id: asString(value.id).trim() || `q${index + 1}`,
      text: asString(value.question ?? value.text).trim(),
      options,
      recommended: recommended === "" ? null : recommended,
      multiSelect: value.multiSelect === true,
    };
  });
}

export type PlanningAnswerRecord = { id: string | null; question: string | null; answer: string };

/** Answers already recorded on the session, oldest first. */
export function planningAnswerRecords(session: PlanningSession): PlanningAnswerRecord[] {
  const records: PlanningAnswerRecord[] = [];
  for (const receipt of session.receipts) {
    if (receipt.kind !== "answers") continue;
    const answers = Array.isArray(receipt.payload.answers) ? receipt.payload.answers : [];
    for (const raw of answers) {
      if (typeof raw === "string") {
        records.push({ id: null, question: null, answer: raw });
        continue;
      }
      const value = asRecord(raw);
      const answer = asString(value.answer);
      if (answer === "") continue;
      records.push({
        id: asString(value.id) || null,
        question: asString(value.question) || null,
        answer,
      });
    }
  }
  return records;
}

/** Ids of questions that still have no answer draft, in question order. */
export function missingPlanningAnswers(
  items: PlanningQuestionItem[],
  drafts: Record<string, string>,
): string[] {
  return items.filter((item) => (drafts[item.id] ?? "").trim() === "").map((item) => item.id);
}

export function planningAnswersPayload(
  items: PlanningQuestionItem[],
  drafts: Record<string, string>,
): Array<{ id: string; question: string; answer: string }> {
  return items.map((item) => ({
    id: item.id,
    question: item.text,
    answer: (drafts[item.id] ?? "").trim(),
  }));
}

export type PlanningInterfaceOption = {
  id: string;
  title: string;
  summary: string;
  acceptedSacrifice: string;
  hybrid: boolean;
  picked: boolean;
  rejected: boolean;
};

/** Interface options of the current pass, keyed by the option id the human picks. */
export function planningInterfaceOptions(session: PlanningSession): PlanningInterfaceOption[] {
  const output = asRecord(session.interfaceOutput);
  const proposals = Array.isArray(output.proposals) ? output.proposals : [];
  const hybrid = output.hybrid ? asRecord(output.hybrid) : null;
  const hybridId = hybrid === null ? "" : asString(hybrid.id) || "hybrid";
  const selection = asRecord(session.interfaceSelection);
  const pickedId = asString(asRecord(selection.selected).id);
  const rejected = new Set(
    (Array.isArray(selection.rejected) ? selection.rejected : []).map((entry) => asString(entry)),
  );
  const seen = new Set<string>();
  const options: PlanningInterfaceOption[] = [];
  for (const entry of [...proposals, ...(hybrid === null ? [] : [hybrid])]) {
    const value = asRecord(entry);
    const id = asString(value.id) || (hybrid !== null && value === hybrid ? hybridId : "");
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const tradeoff = value.tradeoff;
    options.push({
      id,
      title: asString(value.title) || id,
      summary: asString(value.summary),
      acceptedSacrifice:
        typeof tradeoff === "string" ? tradeoff : asString(asRecord(tradeoff).acceptedSacrifice),
      hybrid: id === hybridId,
      picked: id === pickedId,
      rejected: rejected.has(id),
    });
  }
  return options;
}

export type PlanningInterfaceContrast = {
  route: string;
  routeReason: string;
  challenge: string;
  recommendation: string;
  repairIds: string[];
};

export function planningInterfaceContrast(
  session: PlanningSession,
): PlanningInterfaceContrast | null {
  const contrast = asRecord(asRecord(session.interfaceOutput).contrast);
  if (Object.keys(contrast).length === 0) return null;
  return {
    route: asString(contrast.route) || "pick-ready",
    routeReason: asString(contrast.routeReason),
    challenge: asString(contrast.challenge),
    recommendation: asString(contrast.recommendation),
    repairIds: asStringArray(contrast.repairIds),
  };
}

export type PlanningGate =
  | {
      kind: "questions";
      items: PlanningQuestionItem[];
      answered: PlanningAnswerRecord[];
      hostThreadId: string | null;
      hostKind: "origin" | "coordinator";
    }
  | { kind: "first-reaction"; prompt: string; shapeScope: string }
  | {
      kind: "interface-pick";
      options: PlanningInterfaceOption[];
      contrast: PlanningInterfaceContrast | null;
      firstReaction: string | null;
    }
  | {
      kind: "interface-decision";
      contrast: PlanningInterfaceContrast | null;
      decisionQuestion: string;
      briefReason: string;
    };

function interfaceBriefOf(session: PlanningSession): PlanningInterfaceBrief | null {
  return session.plan?.interface ?? session.shape?.interface ?? null;
}

/** The checkpoint the session is waiting at, or null while it runs or is settled. */
export function planningGate(session: PlanningSession): PlanningGate | null {
  if (session.status !== "waiting") return null;
  const brief = interfaceBriefOf(session);
  switch (session.waitingFor) {
    case "questions":
      return {
        kind: "questions",
        items: planningQuestionItems(session),
        answered: planningAnswerRecords(session),
        hostThreadId: planningQuestionHostThreadId(session),
        hostKind: planningQuestionHostKind(session),
      };
    case "first-reaction":
      return {
        kind: "first-reaction",
        prompt: brief?.reactionPrompt || DEFAULT_REACTION_PROMPT,
        shapeScope: session.shape?.scope ?? "",
      };
    case "interface-pick":
      return {
        kind: "interface-pick",
        options: planningInterfaceOptions(session),
        contrast: planningInterfaceContrast(session),
        firstReaction: session.firstReaction?.text ?? null,
      };
    case "interface-decision":
      return {
        kind: "interface-decision",
        contrast: planningInterfaceContrast(session),
        decisionQuestion: brief?.decisionQuestion ?? "",
        briefReason: brief?.reason ?? "",
      };
    default:
      return null;
  }
}

/** Short next-step label for the button that opens the plan dialog at a waiting gate. */
export function planningGateLabel(session: PlanningSession | null): string | null {
  const gate = session === null ? null : planningGate(session);
  if (gate === null || session === null) return null;
  switch (gate.kind) {
    case "questions": {
      const count = gate.items.length;
      const host = gate.hostKind;
      const thread = gate.hostThreadId === null ? "" : ` (${gate.hostThreadId})`;
      return `Waiting for answers to ${count} planning question${count === 1 ? "" : "s"} in the ${host} thread${thread}`;
    }
    case "first-reaction":
      return "Share your first reaction";
    case "interface-pick":
      return "Pick an interface direction";
    case "interface-decision":
      return "Answer the interface question";
  }
}

/** Overview need for a Goal whose structured planning waits on a human gate. */
export function planningGoalNeed(
  goal: { id: string; projectId: string; objective: string; updatedAt: number },
  projectName: string,
  session: PlanningSession | null,
): {
  key: string;
  source: "goal";
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  label: string;
  taskId: null;
  waitingSince: number;
  judged: false;
  goalId: string;
  planGate: true;
} | null {
  const label = planningGateLabel(session);
  if (label === null) return null;
  return {
    key: `goal:${goal.id}`,
    source: "goal",
    id: goal.id,
    projectId: goal.projectId,
    projectName,
    title: goal.objective,
    label,
    taskId: null,
    waitingSince: session === null ? goal.updatedAt : session.updatedAt,
    judged: false,
    goalId: goal.id,
    planGate: true,
  };
}

/** Newest board-origin planning session started for this Goal (targetId = goal id). */
export function planningGoalSession(
  sessions: PlanningSession[],
  goalId: string,
): PlanningSession | null {
  let match: PlanningSession | null = null;
  for (const session of sessions) {
    if (session.origin.kind !== "board" || session.targetId !== goalId) continue;
    if (match === null || session.updatedAt >= match.updatedAt) match = session;
  }
  return match;
}

/** Newest planning session started for a Goal or Run id, board Goal or thread Run. */
export function planningTargetSession(
  sessions: PlanningSession[],
  targetId: string,
): PlanningSession | null {
  let match: PlanningSession | null = null;
  for (const session of sessions) {
    if (session.targetId !== targetId) continue;
    if (match === null || session.updatedAt >= match.updatedAt) match = session;
  }
  return match;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((entry) => asString(entry).trim()).filter((entry) => entry !== "")
    : [];
}
