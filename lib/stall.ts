// Pure stall-monitor decisions: turns goal snapshots plus the previous state into
// worker nudges, parks and coordinator wakes. No I/O, no clocks.
import { isCoordinatorEscalationWait } from "./coordination.ts";

export type StallPolicy = { enabled: boolean; minutes: number; maxNudges: number };

export const STALL_MIN_MINUTES = 1;
export const STALL_MAX_MINUTES = 240;
export const STALL_MAX_NUDGES_CAP = 5;

export type StallObservation = {
  key: string;
  goalId: string;
  projectId: string;
  goalLabel: string;
  cardId: string;
  cardKey: string;
  cardTitle: string;
  goalStatus: string;
  cardStatus: string;
  lastError: string | null;
  threadId: string | null;
  lastActivityAt: number | null;
};

export type StallPhase = "running" | "blocked";

export type StallEntry = {
  since: number;
  nudges: number;
  woke?: boolean;
  threadId?: string | null;
  phase?: StallPhase;
  escalation?: string;
};
export type StallState = Record<string, StallEntry>;

export type StallActionKind = "nudge-worker" | "park-worker" | "wake-coordinator";

export type StallAction = {
  kind: StallActionKind;
  key: string;
  goalId: string;
  projectId: string;
  goalLabel: string;
  cardId: string;
  cardKey: string;
  cardTitle: string;
  threadId: string | null;
  escalation: string | null;
  minutes: number;
  note: string;
};

export function normalizeStallState(raw: unknown): StallState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const state: StallState = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    const since = entry.since;
    const nudges = entry.nudges;
    if (typeof since !== "number" || !Number.isFinite(since)) continue;
    if (typeof nudges !== "number" || !Number.isFinite(nudges)) continue;
    state[key] = {
      since,
      nudges: Math.max(0, Math.round(nudges)),
      ...(entry.woke === true ? { woke: true } : {}),
      ...(typeof entry.threadId === "string" || entry.threadId === null
        ? { threadId: entry.threadId as string | null }
        : {}),
      ...(entry.phase === "running" || entry.phase === "blocked" ? { phase: entry.phase } : {}),
      ...(typeof entry.escalation === "string" ? { escalation: entry.escalation } : {}),
    };
  }
  return state;
}

/** Re-check right before a nudge is sent: the same card must still be running on the same thread. */
export function nudgeStillValid(
  action: StallAction,
  now: { goalStatus: string; cardStatus: string; threadId: string | null },
): boolean {
  return action.threadId !== null && now.goalStatus === "running" && now.cardStatus === "running" && now.threadId === action.threadId;
}

/** Re-check right before a coordinator wake: the same card must still be parked on the same escalation. */
export function wakeStillValid(
  action: StallAction,
  now: { goalStatus: string; cardStatus: string; lastError: string | null },
): boolean {
  return (
    now.goalStatus === "running" &&
    now.cardStatus === "blocked" &&
    isCoordinatorEscalationWait(now.lastError) &&
    now.lastError === action.escalation
  );
}

/**
 * One scan: a running card with a live worker thread silent past the window is nudged
 * (bounded), then parked; a coordinator escalation on a running Goal unanswered past the
 * window wakes the coordinator once. Each phase keeps its own clock: entering the blocked
 * phase (or a different escalation text) starts a fresh window, and a card that no longer
 * matches drops its state (pause, human escalation, finished card).
 */
export function stallScan(args: {
  now: number;
  policy: StallPolicy;
  observations: readonly StallObservation[];
  state: StallState;
}): { actions: StallAction[]; state: StallState } {
  if (!args.policy.enabled) return { actions: [], state: {} };
  const windowMs = Math.max(STALL_MIN_MINUTES, Math.round(args.policy.minutes)) * 60_000;
  const maxNudges = Math.max(0, Math.min(STALL_MAX_NUDGES_CAP, Math.round(args.policy.maxNudges)));
  const nextState: StallState = {};
  const actions: StallAction[] = [];

  const base = (obs: StallObservation) => ({
    key: obs.key,
    goalId: obs.goalId,
    projectId: obs.projectId,
    goalLabel: obs.goalLabel,
    cardId: obs.cardId,
    cardKey: obs.cardKey,
    cardTitle: obs.cardTitle,
    minutes: Math.round(args.policy.minutes),
  });

  for (const obs of args.observations) {
    const prev = args.state[obs.key];

    if (obs.goalStatus === "running" && obs.cardStatus === "running" && obs.threadId !== null) {
      const samePhase = prev !== undefined && (prev.phase ?? "running") === "running";
      const sameThread = samePhase && (prev.threadId ?? null) === obs.threadId;
      const priorNudges = sameThread ? prev.nudges : 0;
      const priorSince = sameThread ? prev.since : 0;
      const since =
        obs.lastActivityAt !== null
          ? Math.max(obs.lastActivityAt, priorSince)
          : priorSince > 0
            ? priorSince
            : args.now;
      if (args.now - since < windowMs) {
        nextState[obs.key] = { since, nudges: priorNudges, threadId: obs.threadId, phase: "running" };
        continue;
      }
      if (priorNudges < maxNudges) {
        nextState[obs.key] = { since: args.now, nudges: priorNudges + 1, threadId: obs.threadId, phase: "running" };
        actions.push({
          ...base(obs),
          kind: "nudge-worker",
          threadId: obs.threadId,
          escalation: null,
          note:
            `Stall check: no worker activity for ${Math.round(args.policy.minutes)} min on card ${obs.cardId} "${obs.cardTitle}". ` +
            `Post a one-line status on the card (kanvas note ${obs.cardId}) and continue; if blocked, escalate.`,
        });
      } else {
        actions.push({
          ...base(obs),
          kind: "park-worker",
          threadId: obs.threadId,
          escalation: null,
          note: `Stalled: no worker activity for ${Math.round(args.policy.minutes)} min (stall monitor). Card parked.`,
        });
      }
      continue;
    }

    if (
      obs.goalStatus === "running" &&
      obs.cardStatus === "blocked" &&
      isCoordinatorEscalationWait(obs.lastError)
    ) {
      const escalation = obs.lastError ?? "";
      const samePhase = prev !== undefined && prev.phase === "blocked" && prev.escalation === escalation;
      if (samePhase && prev.woke === true) {
        nextState[obs.key] = prev;
        continue;
      }
      // A fresh escalation starts its own window; a running-card timestamp never shortens it.
      const since = samePhase ? prev.since : args.now;
      if (args.now - since < windowMs) {
        nextState[obs.key] = { since, nudges: 0, phase: "blocked", escalation, threadId: null };
        continue;
      }
      actions.push({
        ...base(obs),
        kind: "wake-coordinator",
        threadId: null,
        escalation,
        note: `Escalation to the coordinator unanswered for ${Math.round(args.policy.minutes)} min on card ${obs.cardId} "${obs.cardTitle}".`,
      });
      nextState[obs.key] = { since, nudges: 0, woke: true, phase: "blocked", escalation, threadId: null };
    }
    // Otherwise the card moved on, the goal paused, or a human escalation is parked: drop the entry.
  }

  return { actions, state: nextState };
}
