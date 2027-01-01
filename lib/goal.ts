// Pure goal helpers shared by the Orchestrate goal runner, RPCs, CLI and tests.

import { createHash } from "node:crypto";
import { defaultPlanningMode, type PlanningMode } from "./config.ts";
import type { EscalationRecord } from "./review.ts";
import type { CardFeedDraft } from "./feed.ts";
import type { GoalAttachment } from "./goal-inputs.ts";
import type { GoalGitState } from "./git-policy.ts";
import {
  canReplan,
  laneLockedReason,
  normalizeProtectedPath,
  type RunApproval,
  type RunPlan,
  type RunProvenance,
} from "./run.ts";

export { normalizeProtectedPath } from "./run.ts";

export type ReviewPolicy = "lenses" | "commands-only";
export type RunCardReviewLens = string;
export type ReviewBacklogItem = {
  lens: RunCardReviewLens;
  severity: "medium" | "low";
  file?: string;
  summary: string;
  evidence?: string;
};
export type ReviewTelemetry = {
  reviewerAgents: number;
  verifierAgents: number;
  acceptanceAgents: number;
  verificationCandidates: number;
  skippedBacklogVerifications: number;
};
export type RunCardReview = {
  policy: "lenses";
  at: number;
  verdict: "passed" | "fixed" | "failed";
  summary: string;
  citations: string[];
  lenses: Array<{ lens: RunCardReviewLens; findings: number; blocking?: number; unverified: string[] }>;
  treeHash?: string | null;
  round?: number;
  acceptanceFailed?: boolean;
  telemetry?: ReviewTelemetry;
  backlog?: ReviewBacklogItem[];
  via?: "handoff" | "direct";
  scopeFiles?: string[];
  scopeHashes?: Record<string, string>;
  changedFiles?: string[];
  head?: string;
};

export type CardPendingReview = {
  treeHash: string;
  round: number;
  lenses: RunCardReviewLens[];
  confirm: boolean;
  at: number;
  awaitingSettles: number;
  restarts: number;
  scopeFiles?: string[];
  scopeHashes?: Record<string, string>;
  changedFiles?: string[];
  head?: string;
};

export type CardVerification = {
  treeHash: string;
  commands: string[];
  at: number;
  evidence: string | null;
  results: Array<{ command: string; exitCode: number; outputTail: string }>;
};

export type ReasoningEscalation = {
  stage: string;
  lens?: string;
  from: string;
  to: string;
  trigger: string;
  round?: number;
  evidenceRef?: string;
  at?: number;
};

export type GoalStartMode = "queue" | "parallel";

/** Existing Kanvas cards adopted as a chain: roots selected by the human and every card included. */
export type GoalAdoptedChain = {
  roots: string[];
  cards: string[];
};

export type GoalStatus =
  | "queued"
  | "planning"
  | "awaiting_approval"
  | "running"
  | "paused"
  | "awaiting_review"
  | "awaiting_acceptance"
  | "blocked"
  | "complete"
  | "failed"
  | "cancelled";

export type GoalCardStatus = "pending" | "running" | "green" | "blocked" | "awaiting_review";

export type GoalCardSpec = {
  key: string;
  title: string;
  desc: string;
  deps: string[];
  doneWhen: string;
  kind?: string;
  ui?: boolean;
};

export type CardAssignment = {
  kind?: string;
  stage: string;
  role: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
};

export type TeamEscalation = {
  at: number;
  attempt: number;
  fromStage: string;
  toStage: string;
  trigger: "failed-verification";
};

export type GoalPacket = {
  notes: string;
  cards: GoalCardSpec[];
  protectedPaths: string[];
  verifyDone: string[];
};

export type CardAttempt = {
  attempt: number;
  stage: string;
  role: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  outcome: "passed" | "failed" | "rejected";
  durationMs: number;
  at: number;
  /** Coarse deterministic class of the failure (see lib/telemetry.ts). */
  failureClass?: string;
  failureNote?: string;
};

export type GoalCardState = GoalCardSpec & {
  id: string;
  status: GoalCardStatus;
  attempts: number;
  threadId: string | null;
  /** Last worker thread spawned for this card; kept after the card finishes so resumed turns can reopen it. */
  workerThreadId?: string | null;
  /** Set when that worker thread woke while another card held the Goal's worker slot. */
  workerResumedAt?: number | null;
  lastError: string | null;
  evidence: string | null;
  everStarted?: boolean;
  commands?: string[];
  criteriaIds?: string[];
  proof?: "observed" | "judged";
  review?: RunCardReview | null;
  reviewRounds?: number;
  reviewHistory?: RunCardReview[];
  pendingReview?: CardPendingReview | null;
  /** Finish-time feed note written by the worker agent; cleared when the card starts a new attempt. */
  feed?: CardFeedDraft | null;
  verification?: CardVerification | null;
  reasoningEscalations?: ReasoningEscalation[];
  kind?: string;
  assignment?: CardAssignment | null;
  teamEscalations?: TeamEscalation[];
  startedAt?: number | null;
  durationMs?: number | null;
  attemptsLog?: CardAttempt[];
};

export type GoalProtectedFile = {
  path: string;
  sha256: string | null;
  content: string | null;
  contentEncoding: "utf8" | "base64" | null;
};

export type GoalLocation = {
  hostId: string | null;
  rootPath: string;
  path: string;
};

export type GoalWorkspace = {
  type: "managed-worktree";
  hostId: string | null;
  rootPath: string;
  branch: string;
  environmentId: string;
  baseHead: string | null;
  protectedFiles: GoalProtectedFile[];
};

export type GoalWorkspaceState = "none" | "preparing" | "ready" | "failed";

export type GoalAutoFollow = {
  parentRunId: string;
  maxCards: number;
  items: string[];
  /** False when this follow-up Goal waits for human plan approval instead of auto-approval. */
  autoApprove?: boolean;
  /** Policy snapshot captured when the follow-up Goal was created (creation-time provenance). */
  policy?: {
    kinds: string[];
    maxCards: number;
    maxPerRun: number;
    maxAttempts: number;
    maxMinutes: number;
  };
  /** Creation-time wall-clock deadline derived from policy.maxMinutes. */
  deadlineAt?: number | null;
  /** When the auto-follow time cap blocked this goal. */
  timedOutAt?: number | null;
  approved?: {
    at: number;
    cards: number;
    source: string;
    policy?: {
      kinds: string[];
      maxCards: number;
      maxPerRun: number;
      maxAttempts: number;
      maxMinutes: number;
    };
  } | null;
};

export type GoalBlockedKind = "card" | "final_check" | "protected_file" | "unreachable";

export type GoalGrillAnswer = {
  id?: string;
  question: string;
  answer: string;
};

export type GoalGrillRound = {
  index: number;
  answers: GoalGrillAnswer[];
};

export type GoalGrillState = {
  status: "waiting" | "answered" | "failed";
  threadId: string | null;
  deadlineAt: number | null;
  rounds: GoalGrillRound[];
  answeredAt?: number | null;
  error?: string | null;
};

export type FinalCheckAttempt = {
  at: number;
  ok: boolean;
  durationMs: number;
  command: string | null;
  exitCode: number | null;
  summary: string;
  location: string | null;
  output: string;
  looksFlaky: boolean;
};

export type BaselineRefreshNotice = {
  at: number;
  paths: string[];
};

export type GoalFixThread = {
  threadId: string;
  at: number;
};

export type GoalAcceptance = {
  state: "pending" | "accepted" | "changes_requested" | "superseded";
  requestedAt: number;
  decidedAt: number | null;
  comment: string | null;
  /** `at` of the passing final check attempt this decision covers (stale once it changes). */
  finalCheckAt: number;
  reasons: string[];
};

export type GoalRecord = {
  id: string;
  projectId: string;
  location: GoalLocation;
  objective: string;
  doneWhen: string;
  limits: string;
  planInput: string;
  attachments: GoalAttachment[];
  definitionOfDone: string;
  status: GoalStatus;
  startMode: GoalStartMode;
  error: string | null;
  blockedKind?: GoalBlockedKind | null;
  /** Opt-in pre-planning grill interview state (thread/board question host). */
  grill?: GoalGrillState | null;
  finalCheckAttempts?: FinalCheckAttempt[];
  baselineRefreshNotice?: BaselineRefreshNotice | null;
  fixThreads?: GoalFixThread[];
  acceptance?: GoalAcceptance | null;
  acceptanceHistory?: GoalAcceptance[];
  createdAt: number;
  updatedAt: number;
  originThreadId: string | null;
  plannerThreadId: string | null;
  plannerFeedback: string | null;
  packet: GoalPacket | null;
  planMarkdown: string | null;
  previousPlanMarkdown?: string | null;
  cards: GoalCardState[];
  protectedFiles: GoalProtectedFile[];
  /** Commit whose protected-path contents the baseline matches; null when git is unavailable. */
  protectedBaseHead?: string | null;
  finalChecks: string[];
  verificationCache?: CardVerification[];
  currentWorkerThreadId: string | null;
  origin: { kind: "board" } | { kind: "thread"; threadId: string };
  reviewPolicy: ReviewPolicy;
  lane: "lite" | "full";
  autonomy: "supervised" | "auto";
  /** Absent only on records stored before planningMode existed; readers fall back to the origin default. */
  planningMode?: PlanningMode;
  planGeneration: number;
  plan: RunPlan | null;
  planVersion: string | null;
  approval: RunApproval | null;
  provenance: RunProvenance;
  boardError: string | null;
  /** Present only on auto-follow Goals: parent run, cap and whether the plan was auto-approved. */
  autoFollow?: GoalAutoFollow | null;
  /** Auto-follow: ids of follow-up Goals created from this parent. */
  autoFollowChildren?: string[];
  /** Coordinator check-in policy: approve the planner's first plan automatically, once. */
  autoApprovePlan?: boolean;
  /** Present on Goals created by adopting an existing Kanvas chain (cards reused, no planner). */
  adoptedChain?: GoalAdoptedChain | null;
  /** Opt-in git delivery policy resolved at creation (absent/off = no git side effects). */
  git?: GoalGitState | null;
  /** Visibility note recorded on stop/finish when the working tree still has uncommitted files. */
  worktreeNote?: string | null;
  /** Isolated execution workspace; null means legacy/canonical checkout. */
  workspace?: GoalWorkspace | null;
  workspaceState?: GoalWorkspaceState;
  workspaceError?: string | null;
};

export type GoalCardView = {
  key: string;
  id: string;
  title: string;
  status: GoalCardStatus;
  attempts: number;
  lastError: string | null;
  proof?: "observed" | "judged";
  everStarted?: boolean;
  review?: RunCardReview | null;
  reviewRounds?: number;
  pendingReview?: { round: number; treeHash: string; lenses: string[]; at: number } | null;
  reasoningEscalations?: EscalationRecord[];
  threadId?: string | null;
  workerThreadId?: string | null;
  evidence?: string | null;
  kind?: string;
  assignment?: CardAssignment | null;
  teamEscalations?: TeamEscalation[];
  durationMs?: number | null;
  attemptsLog?: CardAttempt[];
};

export type GoalView = {
  id: string;
  projectId: string;
  objective: string;
  doneWhen: string;
  limits: string;
  planInput: string;
  attachments: GoalAttachment[];
  definitionOfDone: string;
  status: GoalStatus;
  startMode: GoalStartMode;
  error: string | null;
  originThreadId?: string | null;
  grill?: GoalGrillState | null;
  blockedKind?: GoalBlockedKind | null;
  finalCheckAttempts?: FinalCheckAttempt[];
  baselineRefreshNotice?: BaselineRefreshNotice | null;
  fixThreads?: GoalFixThread[];
  acceptance?: GoalAcceptance | null;
  acceptanceHistory?: GoalAcceptance[];
  planMarkdown: string | null;
  plannerFeedback: string | null;
  previousPlanMarkdown: string | null;
  progress: {
    total: number;
    pending: number;
    running: number;
    green: number;
    blocked: number;
    awaiting_review?: number;
  };
  cards: GoalCardView[];
  plannerThreadId: string | null;
  createdAt: number;
  updatedAt: number;
  origin?: { kind: "board" } | { kind: "thread"; threadId: string };
  reviewPolicy?: ReviewPolicy;
  lane?: "lite" | "full";
  autonomy?: "supervised" | "auto";
  planningMode?: PlanningMode;
  planGeneration?: number;
  planVersion?: string | null;
  approval?: RunApproval | null;
  provenance?: RunProvenance;
  boardError?: string | null;
  plan?: RunPlan | null;
  currentWorkerThreadId?: string | null;
  canReplan: boolean;
  replanLockedReason: string | null;
  autoFollow?: GoalAutoFollow | null;
  adoptedChain?: GoalAdoptedChain | null;
  git?: GoalGitState | null;
  worktreeNote?: string | null;
  workspace?: Pick<GoalWorkspace, "type" | "hostId" | "rootPath" | "branch"> | null;
  workspaceState?: GoalWorkspaceState;
  workspaceError?: string | null;
};

export const TRAILING_ISO = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z");

const cleanLine = (value: string): string => value.replace(/\s+/g, " ").trim();

/** Reasons a verified Goal result still needs a human acceptance decision; empty means it can complete directly. */
export function goalAcceptanceReasons(goal: GoalRecord): string[] {
  const reasons: string[] = [];
  if (goal.adoptedChain !== null && goal.adoptedChain !== undefined) {
    reasons.push(
      "Adopted Kanvas chain cards were self-verified by workers without per-card shell commands",
    );
  }
  if ((goal.autonomy ?? "auto") !== "auto") return reasons;
  if ((goal.reviewPolicy ?? "commands-only") === "lenses") {
    const backlog = goal.cards.reduce((count, card) => count + (card.review?.backlog?.length ?? 0), 0);
    if (backlog > 0) {
      reasons.push(
        `Independent review lenses left ${backlog} non-blocking finding${backlog === 1 ? "" : "s"} pending your decision`,
      );
    }
  }
  if ((goal.baselineRefreshNotice ?? null) !== null) {
    reasons.push("Protected baseline files changed during the run");
  }
  if (goal.acceptance?.state === "changes_requested") {
    reasons.push("You sent this result back for changes");
  }
  return reasons;
}

/** A pending acceptance only covers the final check it was requested for. */
export function goalAcceptanceIsStale(
  goal: Pick<GoalRecord, "finalCheckAttempts">,
  acceptance: GoalAcceptance,
): boolean {
  const attempts = goal.finalCheckAttempts ?? [];
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const attempt = attempts[index];
    if (attempt !== undefined && attempt.ok) return attempt.at !== acceptance.finalCheckAt;
  }
  return true;
}

export function goalReadyCard(goal: GoalRecord): GoalCardState | null {
  const statusByKey = new Map(goal.cards.map((card) => [card.key, card.status]));
  return (
    goal.cards.find(
      (card) => card.status === "pending" && card.deps.every((dep) => statusByKey.get(dep) === "green"),
    ) ?? null
  );
}

/** Recorded planning mode, defaulting legacy records by origin. */
export function planningModeOf(
  goal: Pick<GoalRecord, "planningMode" | "origin">,
): PlanningMode {
  return goal.planningMode ?? defaultPlanningMode(goal.origin?.kind);
}

export function goalNeedsFinalChecks(goal: GoalRecord): boolean {
  return goal.cards.length > 0 && goal.cards.every((card) => card.status === "green");
}

export function goalView(goal: GoalRecord): GoalView {
  const progress: GoalView["progress"] = {
    total: goal.cards.length,
    pending: 0,
    running: 0,
    green: 0,
    blocked: 0,
  };
  let awaitingReview = 0;
  for (const card of goal.cards) {
    if (card.status === "awaiting_review") awaitingReview += 1;
    else progress[card.status] += 1;
  }
  if (awaitingReview > 0) progress.awaiting_review = awaitingReview;
  const canReplanGoal = goal.origin?.kind === "thread" && canReplan(goal);
  return {
    id: goal.id,
    projectId: goal.projectId,
    objective: goal.objective,
    doneWhen: goal.doneWhen,
    limits: goal.limits,
    planInput: goal.planInput ?? "",
    attachments: goal.attachments ?? [],
    definitionOfDone: goal.definitionOfDone,
    status: goal.status,
    startMode: goal.startMode ?? "queue",
    error: goal.error,
    originThreadId: goal.originThreadId ?? null,
    ...(goal.grill !== undefined && goal.grill !== null ? { grill: goal.grill } : {}),
    blockedKind: goal.blockedKind ?? null,
    finalCheckAttempts: goal.finalCheckAttempts ?? [],
    baselineRefreshNotice: goal.baselineRefreshNotice ?? null,
    fixThreads: goal.fixThreads ?? [],
    acceptance: goal.acceptance ?? null,
    acceptanceHistory: goal.acceptanceHistory ?? [],
    planMarkdown: goal.planMarkdown,
    plannerFeedback: goal.plannerFeedback ?? null,
    previousPlanMarkdown: goal.previousPlanMarkdown ?? null,
    ...(goal.git !== undefined && goal.git !== null ? { git: goal.git } : {}),
  ...(goal.worktreeNote !== undefined && goal.worktreeNote !== null ? { worktreeNote: goal.worktreeNote } : {}),
  workspaceState: goal.workspaceState ?? (goal.workspace ? "ready" : "none"),
  workspaceError: goal.workspaceError ?? null,
  ...(goal.workspace
    ? {
        workspace: {
          type: goal.workspace.type,
          hostId: goal.workspace.hostId,
          rootPath: goal.workspace.rootPath,
          branch: goal.workspace.branch,
        },
      }
    : {}),
    progress,
    cards: goal.cards.map((card) => ({
      key: card.key,
      id: card.id,
      title: card.title,
      status: card.status,
      attempts: card.attempts,
      lastError: card.lastError,
      ...(card.proof !== undefined ? { proof: card.proof } : {}),
      ...(card.everStarted !== undefined ? { everStarted: card.everStarted } : {}),
      ...(card.review !== undefined && card.review !== null ? { review: card.review } : {}),
      ...(card.reviewRounds !== undefined ? { reviewRounds: card.reviewRounds } : {}),
      ...(card.pendingReview !== undefined && card.pendingReview !== null
        ? {
            pendingReview: {
              round: card.pendingReview.round,
              treeHash: card.pendingReview.treeHash,
              lenses: card.pendingReview.lenses,
              at: card.pendingReview.at,
            },
          }
        : {}),
      ...(card.reasoningEscalations !== undefined && card.reasoningEscalations.length > 0
        ? { reasoningEscalations: card.reasoningEscalations }
        : {}),
      ...(card.kind !== undefined && card.kind !== "" ? { kind: card.kind } : {}),
      ...(card.assignment !== undefined && card.assignment !== null
        ? { assignment: card.assignment }
        : {}),
      ...(card.teamEscalations !== undefined && card.teamEscalations.length > 0
        ? { teamEscalations: card.teamEscalations }
        : {}),
      ...(card.startedAt !== undefined && card.startedAt !== null
        ? { startedAt: card.startedAt }
        : {}),
      ...(card.durationMs !== undefined && card.durationMs !== null
        ? { durationMs: card.durationMs }
        : {}),
      ...(card.attemptsLog !== undefined && card.attemptsLog.length > 0
        ? { attemptsLog: card.attemptsLog }
        : {}),
      threadId: card.threadId ?? null,
      ...(card.workerThreadId !== undefined && card.workerThreadId !== null
        ? { workerThreadId: card.workerThreadId }
        : {}),
      evidence: card.evidence ?? null,
    })),
    plannerThreadId: goal.plannerThreadId,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    origin: goal.origin ?? { kind: "board" },
    reviewPolicy: goal.reviewPolicy ?? "commands-only",
    lane: goal.lane ?? "full",
    autonomy: goal.autonomy ?? "auto",
    planningMode: planningModeOf(goal),
    planGeneration: goal.planGeneration ?? 1,
    planVersion: goal.planVersion ?? null,
    approval: goal.approval ?? null,
    provenance: goal.provenance ?? { config: { source: "default" } },
    boardError: goal.boardError ?? null,
    plan: goal.plan ?? null,
    currentWorkerThreadId: goal.currentWorkerThreadId ?? null,
    canReplan: canReplanGoal,
    replanLockedReason: canReplanGoal
      ? null
      : goal.origin?.kind !== "thread"
        ? "goal_origin"
        : laneLockedReason(goal.status) ??
          (goal.currentWorkerThreadId !== null ? "lane_locked" : "replan_requires_new_run"),
    ...(goal.autoFollow !== undefined && goal.autoFollow !== null
      ? { autoFollow: goal.autoFollow }
      : {}),
    adoptedChain: goal.adoptedChain ?? null,
  };
}

export function runLabel(run: { origin?: { kind: "board" } | { kind: "thread"; threadId: string } }): "Run" | "Goal" {
  return run.origin?.kind === "thread" ? "Run" : "Goal";
}

export function mergeReviewBacklog(items: ReviewBacklogItem[]): ReviewBacklogItem[] {
  const byKey = new Map<string, ReviewBacklogItem>();
  for (const item of items) {
    const key = `${item.lens}|${(item.file ?? "").trim().toLowerCase()}|${item.summary.trim().toLowerCase()}`;
    byKey.set(key, item);
  }
  return [...byKey.values()].slice(-30);
}

const normalizeFollowUpText = (value: string): string =>
  value.toLowerCase().replace(/\s+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export type GoalFollowUpFinding = ReviewBacklogItem & {
  cardKey: string;
  reviewedAt?: number;
  /** git blob hash of the finding's file at review time, when the review captured it. */
  scopeHash?: string;
  /** Worktree snapshot hash at review time, used when the finding has no single file to anchor. */
  reviewTreeHash?: string;
};

export function goalFollowUps(goal: GoalRecord): GoalFollowUpFinding[] {
  const byKey = new Map<string, GoalFollowUpFinding>();
  for (const card of goal.cards) {
    const reviews = [...(card.reviewHistory ?? []), ...(card.review ? [card.review] : [])];
    for (const review of reviews) {
      for (const item of review.backlog ?? []) {
        const rawFile = (item.file ?? "").trim();
        const file = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
        const cleanFile = file.replace(/:\d+(?::\d+)?$/, "");
        const scopeHash =
          cleanFile === ""
            ? undefined
            : review.scopeHashes?.[rawFile] ?? review.scopeHashes?.[file] ?? review.scopeHashes?.[cleanFile];
        const usableHash =
          scopeHash !== undefined && scopeHash !== "HEAD" && scopeHash !== "unknown" && scopeHash !== "deleted"
            ? scopeHash
            : undefined;
        const reviewTreeHash =
          usableHash === undefined && typeof review.treeHash === "string" && review.treeHash !== ""
            ? review.treeHash
            : undefined;
        const finding: GoalFollowUpFinding = {
          ...item,
          cardKey: card.key,
          ...(typeof review.at === "number" && Number.isFinite(review.at) ? { reviewedAt: review.at } : {}),
          ...(usableHash === undefined ? {} : { scopeHash: usableHash }),
          ...(reviewTreeHash === undefined ? {} : { reviewTreeHash }),
        };
        // Collapse the same finding reported by different lenses/rounds; keep the higher severity.
        const key = `${card.key}|${file.toLowerCase()}|${normalizeFollowUpText(item.summary)}`;
        const existing = byKey.get(key);
        if (
          existing === undefined ||
          (existing.severity === "low" && item.severity === "medium") ||
          (existing.scopeHash === undefined && finding.scopeHash !== undefined)
        ) {
          byKey.set(key, finding);
        }
      }
    }
  }
  return [...byKey.values()];
}

export type FollowUpSpec = {
  key: string;
  marker: string;
  title: string;
  desc: string;
  kind?: "review" | "unblock" | "error";
  cardId?: string;
  file?: string;
  reviewedAt?: number;
  scopeHash?: string;
  reviewTreeHash?: string;
};

/** Check a finding against its file hash (preferred) or review snapshot tree hash. */
export function followUpSpecCurrent(
  spec: Pick<FollowUpSpec, "file" | "scopeHash" | "reviewTreeHash">,
  currentHash: (file: string) => string | null,
  currentTreeHash?: () => string | null,
): boolean {
  if (spec.scopeHash !== undefined && spec.file !== undefined) {
    const file = spec.file.replace(/:\d+(?::\d+)?$/, "").trim();
    if (file !== "" && !file.startsWith("~") && !file.startsWith("/") && !/^[a-z]+:\/\//i.test(file)) {
      try {
        return currentHash(file) === spec.scopeHash;
      } catch {
        return false;
      }
    }
  }
  if (spec.reviewTreeHash !== undefined && currentTreeHash !== undefined) {
    try {
      return currentTreeHash() === spec.reviewTreeHash;
    } catch {
      return false;
    }
  }
  return true;
}

const followUpClip = (value: string, max: number): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/**
 * Follow-up cards derived from a Run: non-blocking review backlog items, blocked cards and a
 * blocked/failed Run error without a blocked card (e.g. a failed final check).
 * Each description carries a deterministic marker so re-running discovery never duplicates.
 */
function cardAttemptsTrail(log: CardAttempt[] | undefined): string {
  if (log === undefined || log.length === 0) return "";
  return log
    .map(
      (entry) =>
        `- #${entry.attempt} ${entry.outcome} in ${entry.stage} (${entry.role}, ${entry.providerId}/${entry.model}, reasoning ${entry.reasoningLevel}) ${entry.durationMs} ms`,
    )
    .join("\n");
}

export function followUpSpecs(goal: GoalRecord): FollowUpSpec[] {
  const specs: FollowUpSpec[] = [];
  const seen = new Set<string>();
  const push = (
    source: string,
    title: string,
    body: string,
    extra: Pick<FollowUpSpec, "kind" | "cardId" | "file" | "reviewedAt" | "scopeHash" | "reviewTreeHash"> = {},
  ): void => {
    const digest = createHash("sha256").update(`${goal.id}|${source}`).digest("hex").slice(0, 12);
    const marker = `[orchestrate-followup:${digest}]`;
    if (seen.has(marker)) return;
    seen.add(marker);
    specs.push({ key: `fu-${digest}`, marker, title: followUpClip(title, 140), desc: `${marker}\n${body}`.slice(0, 3800), ...extra });
  };

  const cardsByKey = new Map(goal.cards.map((card) => [card.key, card]));
  for (const item of goalFollowUps(goal)) {
    const card = cardsByKey.get(item.cardKey);
    const where = [item.file, item.evidence].filter((part): part is string => part !== undefined && part !== "");
    push(
      `review|${item.cardKey}|${(item.file ?? "").trim().toLowerCase()}|${normalizeFollowUpText(item.summary)}`,
      `Follow up (${item.severity} ${item.lens}): ${item.summary}`,
      [
        `Review backlog (${item.severity} ${item.lens}) from card ${card?.id ?? item.cardKey} in Run ${goal.id}.`,
        ...where.map((part, index) => (index === 0 && item.file !== undefined ? `File: ${part}` : `Evidence: ${part}`)),
        `Finding: ${item.summary}`,
        "Non-blocking follow-up proposed for human triage. Revalidate against the current tree; drop it if already fixed.",
      ].join("\n"),
      {
        kind: "review",
        ...(item.file === undefined ? {} : { file: item.file }),
        ...(item.reviewedAt === undefined ? {} : { reviewedAt: item.reviewedAt }),
        ...(item.scopeHash === undefined ? {} : { scopeHash: item.scopeHash }),
        ...(item.reviewTreeHash === undefined ? {} : { reviewTreeHash: item.reviewTreeHash }),
      },
    );
  }

  const blocked = goal.cards.filter((card) => card.status === "blocked");
  for (const card of blocked) {
    const trail = cardAttemptsTrail(card.attemptsLog);
    push(
      `blocked|${card.key}`,
      `Unblock ${card.id}: ${card.title}`,
      [
        `Blocked card ${card.id} in Run ${goal.id} (${card.attempts} attempt${card.attempts === 1 ? "" : "s"}).`,
        ...(trail === "" ? [] : [`Attempt trail:\n${trail}`]),
        ...(card.lastError !== null && card.lastError !== "" ? [`Last failure: ${followUpClip(card.lastError, 1200)}`] : []),
        "Proposed follow-up so the blocker can be scoped as its own card. Nothing is scheduled until approved.",
      ].join("\n"),
      { kind: "unblock", cardId: card.id },
    );
  }

  const error = typeof goal.error === "string" ? goal.error.trim() : "";
  if (blocked.length === 0 && error !== "" && (goal.status === "blocked" || goal.status === "failed")) {
    push(
      `run-error|${error}`,
      `Investigate ${goal.status} run: ${goal.objective}`,
      [
        `Run ${goal.id} ended ${goal.status} without a blocked card.`,
        `Error: ${followUpClip(error, 1200)}`,
        "Proposed follow-up so the failure can be scoped as its own card. Nothing is scheduled until approved.",
      ].join("\n"),
      { kind: "error" },
    );
  }
  return specs;
}

/** True while a planner or worker is actively working on this Goal/Run. */
export function goalIsWorking(goal: Pick<GoalRecord, "status" | "cards">): boolean {
  return (
    goal.status === "running" ||
    goal.cards.some((card) => card.status === "running")
  );
}

export function goalSummary(goal: GoalRecord): string {
  const view = goalView(goal);
  const blocked = view.status === "blocked" && view.progress.blocked > 0 ? `, ${view.progress.blocked} blocked` : "";
  const label = runLabel(goal);
  const followUps = goalFollowUps(goal);
  const followUpNote =
    followUps.length === 0
      ? ""
      : `; ${followUps.length} non-blocking follow-up(s) pending your decision: ${followUps
          .slice(0, 3)
          .map((item) => `[${item.cardKey}/${item.lens}/${item.severity}] ${cleanLine(item.summary).slice(0, 100)}`)
          .join(" | ")}${followUps.length > 3 ? " | …" : ""}`;
  return `${label} "${cleanLine(goal.objective).slice(0, 80)}" — ${goal.status} (${view.progress.green}/${view.progress.total} verified${blocked})${goal.error ? `: ${goal.error}` : ""}${followUpNote}`;
}


export { serializeBoard } from "./kanvas.ts";
