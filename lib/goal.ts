// Pure goal helpers shared by the Orchestrate goal runner, RPCs, CLI and tests.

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
export type RunCardReviewLens = "correctness" | "standards" | "ui";
export type RunCardReview = {
  policy: "lenses";
  at: number;
  verdict: "passed" | "fixed";
  summary: string;
  citations: string[];
  lenses: Array<{ lens: RunCardReviewLens; findings: number; unverified: string[] }>;
};

export type GoalStatus =
  | "planning"
  | "awaiting_approval"
  | "running"
  | "paused"
  | "awaiting_review"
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
};

export type GoalPacket = {
  notes: string;
  cards: GoalCardSpec[];
  protectedPaths: string[];
  verifyDone: string[];
};

export type GoalCardState = GoalCardSpec & {
  id: string;
  status: GoalCardStatus;
  attempts: number;
  threadId: string | null;
  lastError: string | null;
  evidence: string | null;
  everStarted?: boolean;
  commands?: string[];
  criteriaIds?: string[];
  proof?: "observed" | "judged";
  review?: RunCardReview | null;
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

export type GoalRecord = {
  id: string;
  projectId: string;
  location: GoalLocation;
  objective: string;
  doneWhen: string;
  limits: string;
  definitionOfDone: string;
  status: GoalStatus;
  error: string | null;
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
  finalChecks: string[];
  currentWorkerThreadId: string | null;
  origin: { kind: "board" } | { kind: "thread"; threadId: string };
  reviewPolicy: ReviewPolicy;
  lane: "lite" | "full";
  autonomy: "supervised" | "auto";
  planGeneration: number;
  plan: RunPlan | null;
  planVersion: string | null;
  approval: RunApproval | null;
  provenance: RunProvenance;
  boardError: string | null;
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
  threadId?: string | null;
  evidence?: string | null;
};

export type GoalView = {
  id: string;
  projectId: string;
  objective: string;
  doneWhen: string;
  limits: string;
  definitionOfDone: string;
  status: GoalStatus;
  error: string | null;
  planMarkdown: string | null;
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
  planGeneration?: number;
  planVersion?: string | null;
  approval?: RunApproval | null;
  provenance?: RunProvenance;
  boardError?: string | null;
  plan?: RunPlan | null;
  currentWorkerThreadId?: string | null;
  canReplan: boolean;
  replanLockedReason: string | null;
};

export const TRAILING_ISO = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z");

const cleanLine = (value: string): string => value.replace(/\s+/g, " ").trim();

export function goalCardIsLeaf(goal: GoalRecord, key: string): boolean {
  return !goal.cards.some((card) => card.deps.includes(key));
}

export function goalReadyCard(goal: GoalRecord): GoalCardState | null {
  const statusByKey = new Map(goal.cards.map((card) => [card.key, card.status]));
  return (
    goal.cards.find(
      (card) => card.status === "pending" && card.deps.every((dep) => statusByKey.get(dep) === "green"),
    ) ?? null
  );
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
    definitionOfDone: goal.definitionOfDone,
    status: goal.status,
    error: goal.error,
    planMarkdown: goal.planMarkdown,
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
      threadId: card.threadId ?? null,
      evidence: card.evidence ?? null,
    })),
    plannerThreadId: goal.plannerThreadId,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    origin: goal.origin ?? { kind: "board" },
    reviewPolicy: goal.reviewPolicy ?? "commands-only",
    lane: goal.lane ?? "full",
    autonomy: goal.autonomy ?? "auto",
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
  };
}

export function runLabel(run: { origin?: { kind: "board" } | { kind: "thread"; threadId: string } }): "Run" | "Goal" {
  return run.origin?.kind === "thread" ? "Run" : "Goal";
}

export function goalSummary(goal: GoalRecord): string {
  const view = goalView(goal);
  const blocked = view.progress.blocked > 0 ? `, ${view.progress.blocked} blocked` : "";
  const label = runLabel(goal);
  return `${label} "${cleanLine(goal.objective).slice(0, 80)}" — ${goal.status} (${view.progress.green}/${view.progress.total} verified${blocked})${goal.error ? `: ${goal.error}` : ""}`;
}


export { serializeBoard } from "./kanvas.ts";
