// One human-gate contract for structured planning: batched questions, first
// reaction, interface pick/challenge and the bounded repair loop, plan changes
// and final plan approval. Channels implement this contract with their own
// adapter: thread chat over the origin thread and receipts, the Goal dialog
// over Goal UI state. Pure module — no Node or React imports.
import type { PlanningSession, PlanningReceipt } from "./planning.ts";
import {
  planningGate,
  type PlanningAnswerRecord,
  type PlanningInterfaceContrast,
  type PlanningInterfaceOption,
  type PlanningQuestionItem,
} from "./planning-view.ts";

export type PlanningInteractionKind =
  | "questions"
  | "first-reaction"
  | "interface-pick"
  | "interface-decision"
  | "plan-changes"
  | "plan-approval";

export type PlanningInteractionBase = {
  /** Identity of this wait; a stale gate key rejects an answer typed against an older wait. */
  key: string;
  sessionId: string | null;
  generation: number | null;
  version: number | null;
  /** Receipt ids recorded for the gate's generation, so channels can show what was already decided. */
  receiptIds: string[];
};

export type QuestionsInteraction = PlanningInteractionBase & {
  kind: "questions";
  items: PlanningQuestionItem[];
  answered: PlanningAnswerRecord[];
};

export type FirstReactionInteraction = PlanningInteractionBase & {
  kind: "first-reaction";
  prompt: string;
  shapeScope: string;
};

export type InterfacePickInteraction = PlanningInteractionBase & {
  kind: "interface-pick";
  options: PlanningInterfaceOption[];
  contrast: PlanningInterfaceContrast | null;
  firstReaction: string | null;
  /** Number of written challenges already recorded against an earlier pick. */
  challenges: number;
};

export type InterfaceRepairState = {
  used: boolean;
  canRepair: boolean;
  repairIds: string[];
};

export type InterfaceDecisionInteraction = PlanningInteractionBase & {
  kind: "interface-decision";
  contrast: PlanningInterfaceContrast | null;
  decisionQuestion: string;
  briefReason: string;
  repair: InterfaceRepairState;
};

export type PlanChangesInteraction = PlanningInteractionBase & {
  kind: "plan-changes";
  reason: string;
  /** Stage used when the channel does not pass one; null means the runner default. */
  defaultStage: "shape" | "plan" | null;
  allowStage: boolean;
};

export type PlanApprovalInteraction = PlanningInteractionBase & {
  kind: "plan-approval";
  target: "goal" | "run";
  targetId: string;
  objective: string;
  planMarkdown: string;
  planVersion: string;
  planGeneration: number;
  origin: "board" | "thread";
  threadId: string | null;
};

export type PlanningInteraction =
  | QuestionsInteraction
  | FirstReactionInteraction
  | InterfacePickInteraction
  | InterfaceDecisionInteraction
  | PlanChangesInteraction
  | PlanApprovalInteraction;

export type PlanAnnotation = {
  quote: string;
  note: string;
  occurrence?: number | undefined;
  prefix?: string | undefined;
  suffix?: string | undefined;
};

export type PlanChangeFeedback = {
  comment?: string | undefined;
  annotations?: PlanAnnotation[] | undefined;
  inputs?: Record<string, unknown> | undefined;
};

type ActionBase = {
  /** Current gate key the answer was composed against; mismatched input is stale. */
  gateKey?: string | undefined;
};

export type PlanningInteractionAction =
  | (ActionBase & {
      kind: "questions";
      answers: Array<string | { id?: string; question?: string; answer: string }>;
    })
  | (ActionBase & { kind: "first-reaction"; text: string })
  | (ActionBase & {
      kind: "interface-pick";
      optionId: string;
      agreementNote?: string | undefined;
      agreesWithFirstReaction?: boolean | undefined;
    })
  | (ActionBase & {
      kind: "interface-decision";
      action: "answer";
      answer: string;
      challenge?: string | undefined;
    })
  | (ActionBase & {
      kind: "interface-decision";
      action: "repair";
      repairIds: string[];
      challenge?: string | undefined;
    })
  | (ActionBase & { kind: "interface-challenge"; reason: string })
  | (ActionBase & {
      kind: "plan-changes";
      feedback: string;
      challenge?: string | undefined;
      stage?: "shape" | "plan" | "lint" | undefined;
    })
  | (ActionBase & { kind: "plan-approval"; verdict: "approved" })
  | (ActionBase & { kind: "plan-approval"; verdict: "changes_requested" } & PlanChangeFeedback);

export class PlanningInteractionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PlanningInteractionError";
    this.code = code;
  }
}

function receiptIdsFor(session: PlanningSession): string[] {
  return session.receipts
    .filter((receipt) => receipt.generation === session.generation)
    .map((receipt) => receipt.id);
}

function sessionBase(session: PlanningSession, suffix: string): PlanningInteractionBase {
  return {
    key: `${session.id}:g${session.generation}:v${session.version}:${suffix}`,
    sessionId: session.id,
    generation: session.generation,
    version: session.version,
    receiptIds: receiptIdsFor(session),
  };
}

/** The waiting session gate in the shared contract, including the repair-loop bounds. */
export function planningInteractionOf(session: PlanningSession): PlanningInteraction | null {
  const gate = planningGate(session);
  if (gate === null) return null;
  switch (gate.kind) {
    case "questions":
      return { ...sessionBase(session, "questions"), ...gate };
    case "first-reaction":
      return { ...sessionBase(session, "first-reaction"), ...gate };
    case "interface-pick": {
      const challenges = session.receipts.filter(
        (receipt) => receipt.kind === "interface-challenge",
      ).length;
      return { ...sessionBase(session, "interface-pick"), ...gate, challenges };
    }
    case "interface-decision": {
      const repairIds = gate.contrast?.repairIds ?? [];
      const used = (session.interfaceRepair?.count ?? 0) >= 1;
      return {
        ...sessionBase(session, "interface-decision"),
        ...gate,
        repair: { used, canRepair: !used && repairIds.length > 0, repairIds },
      };
    }
  }
}

/** Plan revision gate for a failed or standalone completed session. */
export function planChangesInteraction(session: PlanningSession): PlanChangesInteraction {
  const review = session.planReview;
  const blocked =
    review !== null && typeof review === "object" && (review as { verdict?: unknown }).verdict === "blocked";
  return {
    ...sessionBase(session, "plan-changes"),
    kind: "plan-changes",
    reason: session.error ?? (blocked ? "plan review blocked the plan" : ""),
    defaultStage:
      session.mode !== "structured" || session.lane !== "full"
        ? null
        : session.shape === null
          ? "shape"
          : "plan",
    allowStage: session.mode === "structured" && session.lane === "full",
  };
}

export function planApprovalInteraction(input: {
  target: "goal" | "run";
  targetId: string;
  objective: string;
  planMarkdown: string;
  planVersion: string;
  planGeneration: number;
  origin: "board" | "thread";
  threadId: string | null;
  receiptIds?: string[] | undefined;
}): PlanApprovalInteraction {
  return {
    kind: "plan-approval",
    key: `${input.target}:${input.targetId}:${input.planVersion}:${input.planGeneration}`,
    sessionId: null,
    generation: input.planGeneration,
    version: null,
    receiptIds: input.receiptIds ?? [],
    target: input.target,
    targetId: input.targetId,
    objective: input.objective,
    planMarkdown: input.planMarkdown,
    planVersion: input.planVersion,
    planGeneration: input.planGeneration,
    origin: input.origin,
    threadId: input.threadId,
  };
}

/** Receipts recorded for the current session generation, in order. */
export function planningInteractionReceipts(
  session: PlanningSession | null,
): Array<PlanningReceipt & { receiptId: string }> {
  if (session === null) return [];
  return session.receipts.map((receipt) => ({ ...receipt, receiptId: receipt.id }));
}

function hasChanges(change: PlanChangeFeedback): boolean {
  return (
    (change.comment ?? "").trim() !== "" ||
    (change.annotations ?? []).some(
      (annotation) => annotation.quote.trim() !== "" && annotation.note.trim() !== "",
    ) ||
    Object.keys(change.inputs ?? {}).length > 0
  );
}

function answerForQuestion(
  answers: Array<string | { id?: string; question?: string; answer: string }>,
  item: PlanningQuestionItem,
  index: number,
): string | null {
  for (const [answerIndex, raw] of answers.entries()) {
    if (typeof raw === "string") {
      if (answerIndex === index && raw.trim() !== "") return raw.trim();
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id : "";
    const question = typeof raw.question === "string" ? raw.question : "";
    const matches =
      id !== "" ? id === item.id : question !== "" ? question === item.text : answerIndex === index;
    if (matches && typeof raw.answer === "string" && raw.answer.trim() !== "") return raw.answer.trim();
  }
  return null;
}

function staleCheck(interaction: PlanningInteraction, action: PlanningInteractionAction): string | null {
  if (action.gateKey !== undefined && action.gateKey !== interaction.key) {
    return "This planning question has changed; reload the gate and answer it again.";
  }
  return null;
}

/**
 * Validate a human answer against the current gate. Returns a human-readable
 * problem or null when the action can be applied. Plan changes and interface
 * challenges are allowed outside a matching gate (they interrupt any wait).
 */
export function validatePlanningAction(
  interaction: PlanningInteraction | null,
  action: PlanningInteractionAction,
): string | null {
  if (action.kind === "plan-changes") {
    if (action.feedback.trim() === "") return "Describe what should change in the plan.";
    return null;
  }
  if (action.kind === "interface-challenge") {
    if (action.reason.trim() === "") return "A challenge needs a written reason.";
    if (interaction !== null && interaction.kind !== "interface-pick") {
      return null;
    }
    return null;
  }
  if (interaction === null) return "No planning gate is waiting for an answer.";
  const stale = staleCheck(interaction, action);
  if (stale !== null) return stale;
  if (action.kind !== interaction.kind) {
    return `The waiting gate is ${interaction.kind}; received ${action.kind}.`;
  }
  switch (interaction.kind) {
    case "questions": {
      if (action.kind !== "questions") return "Expected batched answers.";
      if (action.answers.length === 0) return "Answer every question before sending.";
      const missing = interaction.items
        .filter((item, index) => answerForQuestion(action.answers, item, index) === null)
        .map((item) => item.id);
      return missing.length === 0
        ? null
        : `Answer every question before sending — still empty: ${missing.join(", ")}.`;
    }
    case "first-reaction":
      if (action.kind !== "first-reaction") return "Expected a first reaction.";
      return action.text.trim() === "" ? "Write your first reaction before sending." : null;
    case "interface-pick": {
      if (action.kind !== "interface-pick") return "Expected an interface option pick.";
      const option = interaction.options.find((item) => item.id === action.optionId);
      if (option === undefined) return `Interface option ${action.optionId} is not available.`;
      if (option.rejected) return `Interface option ${action.optionId} was already rejected.`;
      return null;
    }
    case "interface-decision": {
      if (action.kind !== "interface-decision") return "Expected an interface decision answer.";
      if (action.action === "answer") {
        return action.answer.trim() === "" ? "Answer the interface question before sending." : null;
      }
      if (action.repairIds.length === 0) return "Choose at least one option to repair.";
      if (interaction.repair.used || !interaction.repair.canRepair) {
        return "The interface repair loop is limited to one pass.";
      }
      const known = new Set(interaction.repair.repairIds);
      const unknown = action.repairIds.filter((id) => known.size > 0 && !known.has(id));
      if (unknown.length > 0) return `Not repairable options: ${unknown.join(", ")}.`;
      return null;
    }
    case "plan-approval": {
      if (action.kind !== "plan-approval") return "Expected a plan approval verdict.";
      if (action.verdict === "approved") return null;
      return hasChanges(action) ? null : "Add an annotation, a comment, or edit the inputs before requesting changes.";
    }
    default:
      return "This planning gate is not accepting that action.";
  }
}

export type PlanningRunnerLike = {
  get(id: string): PlanningSession | null;
  answerQuestions(
    id: string,
    args: { generation: number; version: number; answers: unknown[] },
  ): Promise<PlanningSession>;
  recordFirstReaction(
    id: string,
    args: { generation: number; version: number; text: string },
  ): Promise<PlanningSession>;
  chooseInterface(
    id: string,
    args: {
      generation: number;
      version: number;
      optionId: string;
      agreementNote?: string;
      agreesWithFirstReaction?: boolean;
    },
  ): Promise<PlanningSession>;
  resolveInterface(
    id: string,
    args: {
      generation: number;
      version: number;
      action: "answer" | "repair";
      answer?: string;
      challenge?: string;
      repairIds?: string[];
    },
  ): Promise<PlanningSession>;
  challengeInterfacePick(
    id: string,
    args: { generation: number; version: number; reason: string },
  ): Promise<PlanningSession>;
  revise(
    id: string,
    args: {
      generation: number;
      version: number;
      feedback: string;
      challenge?: string;
      stage?: "shape" | "plan" | "lint";
    },
  ): Promise<PlanningSession>;
};

/** Apply one session action to the planning runner with the session's current tokens. */
export async function applyPlanningAction(
  runner: PlanningRunnerLike,
  session: PlanningSession,
  action: PlanningInteractionAction,
): Promise<PlanningSession> {
  const current = planningInteractionOf(session);
  if (action.kind === "plan-approval") {
    throw new PlanningInteractionError(
      "approval_not_session",
      "Plan approval belongs to the Goal/Run adapter, not the planning runner.",
    );
  }
  if (action.kind === "interface-challenge") {
    if (action.reason.trim() === "") throw new PlanningInteractionError("invalid_input", "A challenge needs a written reason.");
    if (session.interfaceSelection === null) {
      throw new PlanningInteractionError("not_selected", "No interface selection exists to challenge.");
    }
    return runner.challengeInterfacePick(session.id, {
      generation: session.generation,
      version: session.version,
      reason: action.reason.trim(),
    });
  }
  if (action.kind === "plan-changes") {
    const invalid = validatePlanningAction(planChangesInteraction(session), action);
    if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
    if (action.stage !== undefined && session.mode !== "structured") {
      throw new PlanningInteractionError("invalid_input", "One-shot planning has no shape/plan stage.");
    }
    return runner.revise(session.id, {
      generation: session.generation,
      version: session.version,
      feedback: action.feedback.trim(),
      ...(action.challenge === undefined ? {} : { challenge: action.challenge }),
      ...(action.stage === undefined ? {} : { stage: action.stage }),
    });
  }
  const invalid = validatePlanningAction(current, action);
  if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
  switch (action.kind) {
    case "questions":
      return runner.answerQuestions(session.id, {
        generation: session.generation,
        version: session.version,
        answers: action.answers,
      });
    case "first-reaction":
      return runner.recordFirstReaction(session.id, {
        generation: session.generation,
        version: session.version,
        text: action.text.trim(),
      });
    case "interface-pick":
      return runner.chooseInterface(session.id, {
        generation: session.generation,
        version: session.version,
        optionId: action.optionId,
        ...(action.agreementNote === undefined ? {} : { agreementNote: action.agreementNote }),
        ...(action.agreesWithFirstReaction === undefined
          ? {}
          : { agreesWithFirstReaction: action.agreesWithFirstReaction }),
      });
    case "interface-decision":
      return runner.resolveInterface(session.id, {
        generation: session.generation,
        version: session.version,
        action: action.action,
        ...(action.action === "answer"
          ? {
              answer: action.answer.trim(),
              ...(action.challenge === undefined ? {} : { challenge: action.challenge }),
            }
          : {
              repairIds: action.repairIds,
              ...(action.challenge === undefined ? {} : { challenge: action.challenge }),
            }),
      });
    default:
      throw new PlanningInteractionError("invalid_input", "Unsupported planning action.");
  }
}

export type PlanningActionRpc =
  | {
      method: "planning_answer_questions";
      args: { sessionId: string; generation: number; version: number; answers: unknown[] };
    }
  | {
      method: "planning_first_reaction";
      args: { sessionId: string; generation: number; version: number; text: string };
    }
  | {
      method: "planning_interface_pick";
      args: {
        sessionId: string;
        generation: number;
        version: number;
        optionId: string;
        agreementNote?: string;
        agreesWithFirstReaction?: boolean;
      };
    }
  | {
      method: "planning_interface_resolve";
      args: {
        sessionId: string;
        generation: number;
        version: number;
        action: "answer" | "repair";
        answer?: string;
        challenge?: string;
        repairIds?: string[];
      };
    }
  | {
      method: "planning_challenge_interface";
      args: { sessionId: string; generation: number; version: number; reason: string };
    }
  | {
      method: "planning_revise";
      args: {
        sessionId: string;
        generation: number;
        version: number;
        feedback: string;
        challenge?: string;
        stage?: "shape" | "plan" | "lint";
      };
    };

/** RPC call for a session action, shared by the Goal dialog and any browser channel. */
export function planningActionRpc(
  session: PlanningSession,
  action: PlanningInteractionAction,
): PlanningActionRpc {
  const tokens = { sessionId: session.id, generation: session.generation, version: session.version };
  switch (action.kind) {
    case "questions":
      return { method: "planning_answer_questions", args: { ...tokens, answers: action.answers } };
    case "first-reaction":
      return { method: "planning_first_reaction", args: { ...tokens, text: action.text.trim() } };
    case "interface-pick":
      return {
        method: "planning_interface_pick",
        args: {
          ...tokens,
          optionId: action.optionId,
          ...(action.agreementNote === undefined ? {} : { agreementNote: action.agreementNote }),
          ...(action.agreesWithFirstReaction === undefined
            ? {}
            : { agreesWithFirstReaction: action.agreesWithFirstReaction }),
        },
      };
    case "interface-decision":
      return {
        method: "planning_interface_resolve",
        args:
          action.action === "answer"
            ? {
                ...tokens,
                action: "answer",
                answer: action.answer.trim(),
                ...(action.challenge === undefined ? {} : { challenge: action.challenge }),
              }
            : {
                ...tokens,
                action: "repair",
                repairIds: action.repairIds,
                ...(action.challenge === undefined ? {} : { challenge: action.challenge }),
              },
      };
    case "interface-challenge":
      return {
        method: "planning_challenge_interface",
        args: { ...tokens, reason: action.reason.trim() },
      };
    case "plan-changes":
      return {
        method: "planning_revise",
        args: {
          ...tokens,
          feedback: action.feedback.trim(),
          ...(action.challenge === undefined ? {} : { challenge: action.challenge }),
          ...(action.stage === undefined ? {} : { stage: action.stage }),
        },
      };
    case "plan-approval":
      throw new PlanningInteractionError(
        "approval_not_session",
        "Plan approval belongs to the Goal/Run adapter, not a planning session RPC.",
      );
  }
}

export type PlanningInteractionOutcome = {
  interaction: PlanningInteraction | null;
  session: PlanningSession | null;
};

export type PlanningInteractionAdapter = {
  interaction(): PlanningInteraction | null;
  answer(action: PlanningInteractionAction): Promise<PlanningInteractionOutcome>;
  receipts(): Array<PlanningReceipt & { receiptId: string }>;
};

export type ThreadRunApproval = {
  id: string;
  status: string;
  objective: string;
  origin: "board" | "thread";
  threadId: string | null;
  planMarkdown: string | null;
  planVersion: string | null;
  planGeneration: number | null;
  approve: (args: { planVersion: string; planGeneration: number }) => Promise<unknown>;
  requestChanges: (change: PlanChangeFeedback) => Promise<unknown>;
};

/**
 * Thread-chat adapter: only the session's origin thread sees or answers its
 * gates; receipts carry the decision history and final approval goes to the
 * thread-origin Run awaiting approval.
 */
export function createThreadPlanningAdapter(options: {
  runner: PlanningRunnerLike;
  sessionId: string;
  threadId: string;
  run?: () => ThreadRunApproval | null;
}): PlanningInteractionAdapter {
  const originSession = (): PlanningSession | null => {
    const session = options.runner.get(options.sessionId);
    if (session === null) return null;
    if (session.origin.kind !== "thread" || session.origin.threadId !== options.threadId) return null;
    return session;
  };
  const approvalGate = (session: PlanningSession | null): PlanningInteraction | null => {
    const run = options.run?.() ?? null;
    if (session !== null && session.status !== "complete") return null;
    if (
      run === null ||
      run.status !== "awaiting_approval" ||
      run.planMarkdown === null ||
      run.planMarkdown.trim() === "" ||
      run.planVersion === null ||
      run.planGeneration === null
    ) {
      return null;
    }
    if (run.origin !== "thread" || run.threadId !== options.threadId) return null;
    return planApprovalInteraction({
      target: "run",
      targetId: run.id,
      objective: run.objective,
      planMarkdown: run.planMarkdown,
      planVersion: run.planVersion,
      planGeneration: run.planGeneration,
      origin: "thread",
      threadId: options.threadId,
      receiptIds: session === null ? [] : receiptIdsFor(session),
    });
  };
  const currentInteraction = (): PlanningInteraction | null => {
    const session = originSession();
    const approval = approvalGate(session);
    if (approval !== null) return approval;
    if (session === null) return null;
    if (session.status === "waiting") return planningInteractionOf(session);
    if (session.status === "failed" || session.status === "complete") {
      return planChangesInteraction(session);
    }
    return null;
  };
  return {
    interaction: currentInteraction,
    receipts: () => planningInteractionReceipts(originSession()),
    async answer(action) {
      const session = options.runner.get(options.sessionId);
      if (session === null) {
        throw new PlanningInteractionError("not_found", `planning session ${options.sessionId} was not found`);
      }
      if (session.origin.kind !== "thread" || session.origin.threadId !== options.threadId) {
        throw new PlanningInteractionError(
          "not_origin_thread",
          "Only the planning session's origin thread may answer its gates.",
        );
      }
      const current = currentInteraction();
      if (action.kind === "plan-approval") {
        if (current === null || current.kind !== "plan-approval") {
          throw new PlanningInteractionError("not_waiting", "No plan awaits approval in this thread.");
        }
        const invalid = validatePlanningAction(current, action);
        if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
        const run = options.run?.() ?? null;
        if (run === null) throw new PlanningInteractionError("not_found", "Thread Run no longer exists.");
        if (action.verdict === "approved") {
          await run.approve({ planVersion: current.planVersion, planGeneration: current.planGeneration });
        } else {
          await run.requestChanges({
            ...(action.comment === undefined ? {} : { comment: action.comment }),
            ...(action.annotations === undefined ? {} : { annotations: action.annotations }),
            ...(action.inputs === undefined ? {} : { inputs: action.inputs }),
          });
        }
        return { interaction: currentInteraction(), session: options.runner.get(options.sessionId) };
      }
      // Plan changes and written challenges can interrupt any wait.
      if (action.kind === "plan-changes" || action.kind === "interface-challenge") {
        const updated = await applyPlanningAction(options.runner, session, action);
        return { interaction: currentInteraction(), session: updated };
      }
      if (current === null) {
        throw new PlanningInteractionError("not_waiting", "No planning gate is waiting in this thread.");
      }
      const invalid = validatePlanningAction(current, action);
      if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
      const updated = await applyPlanningAction(options.runner, session, action);
      return { interaction: currentInteraction(), session: updated };
    },
  };
}

export type GoalRunSnapshot = {
  id: string;
  target: "goal" | "run";
  objective: string;
  status: string;
  origin: "board" | "thread";
  threadId: string | null;
  planMarkdown: string | null;
  planVersion: string | null;
  planGeneration: number | null;
};

export type GoalPlanningAdapterOptions = {
  run: GoalRunSnapshot | null;
  session: PlanningSession | null;
  answerSession: (
    action: PlanningInteractionAction,
    session: PlanningSession,
  ) => Promise<PlanningSession>;
  approve: (
    run: GoalRunSnapshot,
    planVersion: string,
    planGeneration: number,
  ) => Promise<string | null>;
  requestChanges: (run: GoalRunSnapshot, change: PlanChangeFeedback) => Promise<string | null>;
};

/**
 * Goal-dialog adapter over Goal UI state: a structured planning session owns
 * the intermediate gates and the Goal/Run record owns final plan approval and
 * request changes.
 */
export function createGoalPlanningAdapter(options: GoalPlanningAdapterOptions): PlanningInteractionAdapter {
  const approvalGate = (session: PlanningSession | null): PlanningInteraction | null => {
    const run = options.run;
    if (
      run === null ||
      run.status !== "awaiting_approval" ||
      run.planMarkdown === null ||
      run.planMarkdown.trim() === "" ||
      run.planVersion === null ||
      run.planGeneration === null
    ) {
      return null;
    }
    return planApprovalInteraction({
      target: run.target,
      targetId: run.id,
      objective: run.objective,
      planMarkdown: run.planMarkdown,
      planVersion: run.planVersion,
      planGeneration: run.planGeneration,
      origin: run.origin,
      threadId: run.threadId,
      receiptIds: session === null ? [] : receiptIdsFor(session),
    });
  };
  const sessionInteraction = (session: PlanningSession | null): PlanningInteraction | null => {
    if (session === null) return null;
    if (session.status === "waiting") return planningInteractionOf(session);
    if (session.status === "failed") return planChangesInteraction(session);
    return null;
  };
  const currentInteraction = (session: PlanningSession | null = options.session): PlanningInteraction | null =>
    approvalGate(session) ?? sessionInteraction(session);
  return {
    interaction: () => currentInteraction(options.session),
    receipts: () => planningInteractionReceipts(options.session),
    async answer(action) {
      const session = options.session;
      const current = currentInteraction(session);
      if (action.kind === "plan-approval") {
        if (current === null || current.kind !== "plan-approval") {
          throw new PlanningInteractionError("not_waiting", "No plan awaits approval for this Goal.");
        }
        const invalid = validatePlanningAction(current, action);
        if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
        const run = options.run;
        if (run === null) throw new PlanningInteractionError("not_found", "Goal/Run no longer exists.");
        if (action.verdict === "approved") {
          const failure = await options.approve(run, current.planVersion, current.planGeneration);
          if (failure !== null) throw new PlanningInteractionError("approval_failed", failure);
        } else {
          const failure = await options.requestChanges(run, {
            ...(action.comment === undefined ? {} : { comment: action.comment }),
            ...(action.annotations === undefined ? {} : { annotations: action.annotations }),
            ...(action.inputs === undefined ? {} : { inputs: action.inputs }),
          });
          if (failure !== null) throw new PlanningInteractionError("changes_failed", failure);
        }
        return { interaction: null, session };
      }
      if (action.kind === "plan-changes" || action.kind === "interface-challenge") {
        if (session === null) {
          throw new PlanningInteractionError("not_found", "No planning session exists for this Goal.");
        }
        if (action.kind === "plan-changes") {
          const invalid = validatePlanningAction(planChangesInteraction(session), action);
          if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
        } else {
          const invalid = validatePlanningAction(current, action);
          if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
          if (session.interfaceSelection === null) {
            throw new PlanningInteractionError("not_selected", "No interface selection exists to challenge.");
          }
        }
        const updated = await options.answerSession(action, session);
        return { interaction: currentInteraction(updated), session: updated };
      }
      if (current === null) {
        throw new PlanningInteractionError("not_waiting", "No planning gate is waiting for this Goal.");
      }
      const invalid = validatePlanningAction(current, action);
      if (invalid !== null) throw new PlanningInteractionError("invalid_input", invalid);
      if (session === null) {
        throw new PlanningInteractionError("not_found", "No planning session exists for this Goal.");
      }
      const updated = await options.answerSession(action, session);
      return { interaction: currentInteraction(updated), session: updated };
    },
  };
}
