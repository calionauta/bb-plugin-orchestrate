// Pure goal helpers shared by the Orchestrate goal runner, RPCs, CLI and tests.

import { materializeCards } from "./kanvas.ts";
import type { EscalationRecord } from "./review.ts";
import { canReplan, laneLockedReason, type RunApproval, type RunPlan, type RunProvenance } from "./run.ts";

export type ReviewPolicy = "lenses" | "commands-only";
export type RunCardReviewLens = "correctness" | "standards" | "ui";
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
  via?: "handoff" | "direct";
};

export type CardPendingReview = {
  treeHash: string;
  round: number;
  lenses: RunCardReviewLens[];
  confirm: boolean;
  at: number;
  awaitingSettles: number;
  restarts: number;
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
  reviewRounds?: number;
  reviewHistory?: RunCardReview[];
  pendingReview?: CardPendingReview | null;
  verification?: CardVerification | null;
  reasoningEscalations?: ReasoningEscalation[];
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
  reviewRounds?: number;
  pendingReview?: { round: number; treeHash: string; lenses: string[]; at: number } | null;
  reasoningEscalations?: EscalationRecord[];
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

export function normalizeProtectedPath(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  if (path === "") throw new Error("a protected path is empty");
  if (path.startsWith("/") || /^[A-Za-z]:\//.test(path)) {
    throw new Error(`protected path "${raw}" must be relative to the project root`);
  }
  const segments = path.split("/");
  if (segments.includes("..")) {
    throw new Error(`protected path "${raw}" must not leave the project root`);
  }
  if (segments.some((segment) => segment === "" || segment === ".")) {
    throw new Error(`protected path "${raw}" must be a normalized file path`);
  }
  if (/[*?[\]{}]/.test(path)) {
    throw new Error(`protected path "${raw}" must be an explicit file, not a glob`);
  }
  return path;
}

/** Semantic validation: unique keys, known acyclic deps, normalized protected paths. */
export function normalizeGoalPacket(packet: GoalPacket): GoalPacket {
  const cards = packet.cards.map((card) => ({
    key: card.key.trim(),
    title: cleanLine(card.title),
    desc: card.desc.trim(),
    deps: card.deps.map((dep) => dep.trim()),
    doneWhen: card.doneWhen.trim(),
  }));
  if (cards.length === 0) throw new Error("the packet needs at least one card");
  if (cards.length > 40) throw new Error("the packet has more than 40 cards");
  const keys = new Set<string>();
  for (const card of cards) {
    if (keys.has(card.key)) throw new Error(`duplicate card key "${card.key}"`);
    keys.add(card.key);
    if (card.title === "") throw new Error(`card ${card.key} has no title`);
    if (card.desc === "") throw new Error(`card ${card.key} has no description`);
    if (card.doneWhen === "") throw new Error(`card ${card.key} has no Done when command`);
    if (new Set(card.deps).size !== card.deps.length) {
      throw new Error(`card ${card.key} repeats a dependency`);
    }
  }
  for (const card of cards) {
    for (const dep of card.deps) {
      if (dep === card.key) throw new Error(`card ${card.key} depends on itself`);
      if (!keys.has(dep)) throw new Error(`card ${card.key} depends on unknown card "${dep}"`);
    }
  }
  // Cycle detection with DFS colors.
  const byKey = new Map(cards.map((card) => [card.key, card]));
  const state = new Map<string, 1 | 2>();
  const visit = (key: string, trail: string[]): void => {
    const current = state.get(key);
    if (current === 2) return;
    if (current === 1) throw new Error(`dependency cycle: ${[...trail, key].join(" -> ")}`);
    state.set(key, 1);
    for (const dep of byKey.get(key)?.deps ?? []) visit(dep, [...trail, key]);
    state.set(key, 2);
  };
  for (const card of cards) visit(card.key, []);

  const protectedPaths: string[] = [];
  for (const raw of packet.protectedPaths) {
    const normalized = normalizeProtectedPath(raw);
    if (!protectedPaths.includes(normalized)) protectedPaths.push(normalized);
  }
  const verifyDone = packet.verifyDone.map((cmd) => cmd.trim()).filter((cmd) => cmd !== "");
  return { notes: packet.notes.trim(), cards, protectedPaths, verifyDone };
}

export function buildPlanMarkdown(args: {
  objective: string;
  doneWhen: string;
  limits: string;
  definitionOfDone?: string;
  packet: GoalPacket;
}): string {
  const { packet } = args;
  const lines: string[] = [`# Goal: ${cleanLine(args.objective)}`, ""];
  if (args.doneWhen !== "") lines.push(`**Final verification command:** \`${cleanLine(args.doneWhen)}\``, "");
  if (args.limits !== "") lines.push(`**Constraints / non-goals:** ${args.limits.trim()}`, "");
  if (packet.notes !== "") lines.push("**Planner notes:**", "", packet.notes, "");
  if (args.definitionOfDone?.trim()) {
    lines.push("## Definition of Done (shared baseline)", "", args.definitionOfDone.trim(), "");
  }

  lines.push(`## Acceptance criteria & cards (${packet.cards.length})`, "");
  packet.cards.forEach((card, index) => {
    const deps = card.deps.length === 0 ? "none" : card.deps.join(", ");
    lines.push(
      `### ${index + 1}. ${card.key}: ${card.title}`,
      "",
      card.desc,
      "",
      `- Depends on: ${deps}`,
      `- Done when: \`${card.doneWhen.replace(/`/g, "\\`")}\``,
      "",
    );
  });

  lines.push("## Dependency graph", "", "```mermaid", "flowchart TD");
  const safeLabel = (card: GoalCardSpec): string =>
    `${card.key}: ${card.title}`.replace(/["\n]/g, " ").slice(0, 48);
  for (const card of packet.cards) {
    lines.push(`  ${card.key}["${safeLabel(card)}"]`);
  }
  for (const card of packet.cards) {
    for (const dep of card.deps) lines.push(`  ${dep} --> ${card.key}`);
  }
  lines.push("```", "");

  if (packet.protectedPaths.length > 0) {
    lines.push("## Protected paths (workers must not edit)", "");
    for (const path of packet.protectedPaths) lines.push(`- \`${path}\``);
    lines.push("");
  }
  const finalChecks = finalChecksFor(args.doneWhen, packet);
  if (finalChecks.length > 0) {
    lines.push("## Final checks", "");
    for (const cmd of finalChecks) lines.push(`- \`${cmd.replace(/`/g, "\\`")}\``);
    lines.push("");
  }
  lines.push(
    "## How it runs",
    "",
    "Approving starts the goal runner: each ready card runs in a fresh worker thread, then the runner guards protected paths and runs the card's Done when command plus every already-green card's command. Two failed verifications block that card (the runner continues with independent cards), and verified cards call `kanvas` nothing themselves — the runner records evidence and moves the board card.",
    "",
  );
  return lines.join("\n");
}

export function finalChecksFor(doneWhen: string, packet: GoalPacket): string[] {
  const seen = new Set<string>();
  const checks: string[] = [];
  for (const cmd of [doneWhen.trim(), ...packet.verifyDone]) {
    if (cmd === "" || seen.has(cmd)) continue;
    seen.add(cmd);
    checks.push(cmd);
  }
  return checks;
}

/** Materialize packet cards into a Kanvas board object as approved todo cards. Mutates `board`. */
export function materializeGoalCards(
  board: Record<string, unknown>,
  args: { objective: string; packet: GoalPacket; now?: string; state?: "todo" | "proposed" },
): GoalCardState[] {
  const groupName = `Goal: ${cleanLine(args.objective).slice(0, 48)}`;
  const state = args.state ?? "todo";
  const materialized = materializeCards(board, {
    groupName,
    yoloLeaves: true,
    state,
    ...(args.now === undefined ? {} : { now: args.now }),
    cards: args.packet.cards.map((card) => ({
      key: card.key,
      title: card.title,
      desc: `${card.desc}\n\nDone when: \`${card.doneWhen}\``,
      deps: card.deps,
    })),
  });
  return args.packet.cards.map((card) => ({
    ...card,
    id: materialized.ids[card.key] as string,
    status: "pending",
    attempts: 0,
    threadId: null,
    lastError: null,
    evidence: null,
    everStarted: false,
    commands: [card.doneWhen],
    criteriaIds: [card.key],
    proof: "observed",
  }));
}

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
      threadId: card.threadId ?? null,
      evidence: card.evidence ?? null,
    })),
    plannerThreadId: goal.plannerThreadId,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    origin: goal.origin ?? { kind: "board" },
    reviewPolicy: goal.reviewPolicy ?? (goal.origin?.kind === "thread" ? "lenses" : "commands-only"),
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

export function goalSummary(goal: GoalRecord): string {
  const view = goalView(goal);
  const blocked = view.progress.blocked > 0 ? `, ${view.progress.blocked} blocked` : "";
  const label = goal.origin?.kind === "thread" ? "Run" : "Goal";
  return `${label} "${cleanLine(goal.objective).slice(0, 80)}" — ${goal.status} (${view.progress.green}/${view.progress.total} verified${blocked})${goal.error ? `: ${goal.error}` : ""}`;
}


export { serializeBoard } from "./kanvas.ts";
