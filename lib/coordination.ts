// Pure coordination helpers: worker escalations, running-card overlap claims and the
// coalesced coordinator event-wake queue. No I/O; the server owns timers and threads.
import { fileOverlap } from "./run.ts";
import { IDLE_SWEEP_KIND } from "./sweep.ts";

export const ESCALATION_KINDS = ["question", "scope-decision", "conflict"] as const;
export type EscalationKind = (typeof ESCALATION_KINDS)[number];
export const ESCALATION_TARGETS = ["human", "coordinator"] as const;
export type EscalationTarget = (typeof ESCALATION_TARGETS)[number];
export const ESCALATION_TEXT_MAX = 2000;
export const ESCALATION_HUMAN_PREFIX = "Question:";
export const ESCALATION_COORDINATOR_PREFIX = "Escalation to coordinator";

export type Escalation = { kind: EscalationKind; target: EscalationTarget; text: string };

export function normalizeEscalation(raw: { kind?: unknown; target?: unknown; text?: unknown }): Escalation {
  const kind = (ESCALATION_KINDS as readonly unknown[]).includes(raw.kind) ? (raw.kind as EscalationKind) : undefined;
  if (kind === undefined) {
    throw new Error(`Escalation kind must be one of: ${ESCALATION_KINDS.join(", ")}.`);
  }
  const target = (ESCALATION_TARGETS as readonly unknown[]).includes(raw.target)
    ? (raw.target as EscalationTarget)
    : undefined;
  if (target === undefined) {
    throw new Error(`Escalation target must be one of: ${ESCALATION_TARGETS.join(", ")}.`);
  }
  const text = typeof raw.text === "string" ? raw.text.replace(/\r\n/g, "\n").trim() : "";
  if (text === "") throw new Error("Escalation text must not be empty.");
  if (text.length > ESCALATION_TEXT_MAX) {
    throw new Error(`Escalation text is too long (max ${ESCALATION_TEXT_MAX} characters).`);
  }
  return { kind, target, text };
}

/** Board note for an escalation. Human escalations keep Kanvas' "Question:" prefix. */
export function escalationNoteText(escalation: Escalation): string {
  return escalation.target === "human"
    ? `${ESCALATION_HUMAN_PREFIX} ${escalation.kind}: ${escalation.text}`
    : `${ESCALATION_COORDINATOR_PREFIX} (${escalation.kind}): ${escalation.text}`;
}

export function escalationLastError(escalation: Escalation): string {
  return escalation.target === "human"
    ? `Waiting for a human answer (${escalation.kind}): ${escalation.text}`
    : `Waiting for the coordinator (${escalation.kind}): ${escalation.text}`;
}

const ESCALATION_WAIT_PREFIXES = ["Waiting for a human answer", "Waiting for the coordinator"] as const;

/** True when a card's lastError is an escalation parked by orchestrate_escalate. */
export function isEscalationWait(lastError: string | null | undefined): boolean {
  const text = (lastError ?? "").trim();
  return ESCALATION_WAIT_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** True when a card's lastError is an escalation parked for the coordinator. */
export function isCoordinatorEscalationWait(lastError: string | null | undefined): boolean {
  return (lastError ?? "").trim().startsWith(ESCALATION_WAIT_PREFIXES[1]);
}

/** The escalation note and the last Kanvas note written after it (the human/coordinator answer). */
export function escalationAnswerFromNotes(notes: unknown): { question: string; answer: string } | null {
  if (!Array.isArray(notes)) return null;
  const texts = notes.map((note) => {
    const text = note !== null && typeof note === "object" ? (note as { text?: unknown }).text : undefined;
    return typeof text === "string" ? text.trim() : "";
  });
  let index = -1;
  for (let cursor = texts.length - 1; cursor >= 0; cursor -= 1) {
    if (
      texts[cursor].startsWith(ESCALATION_HUMAN_PREFIX) ||
      texts[cursor].startsWith(ESCALATION_COORDINATOR_PREFIX)
    ) {
      index = cursor;
      break;
    }
  }
  if (index === -1) return null;
  const answer = texts.slice(index + 1).filter((text) => text !== "").at(-1) ?? "";
  return { question: texts[index], answer };
}

export type RunningCardClaim = {
  goalId: string;
  label: string;
  cardKey: string;
  cardId: string;
  files: readonly string[];
};

/** First running card in the same checkout whose declared files overlap `files`. */
export function firstClaimOverlap(
  files: readonly string[],
  claims: readonly RunningCardClaim[],
): { claim: RunningCardClaim; files: string[] } | null {
  if (files.length === 0) return null;
  for (const claim of claims) {
    const overlap = fileOverlap([...files], [...claim.files]);
    if (overlap.length > 0) return { claim, files: overlap };
  }
  return null;
}

export type CoordinatorWakeEvent = {
  at: number;
  projectId: string;
  goalId: string;
  goalLabel: string;
  cardId: string;
  cardKey: string;
  cardTitle: string;
  kind: string;
  text: string;
};

export type CoordinatorWakeQueue = {
  pending: Record<string, { firstAt: number; events: CoordinatorWakeEvent[] }>;
  sends: Record<string, number[]>;
};

export type CoordinatorWakeBatch = { projectId: string; events: CoordinatorWakeEvent[] };

export const COORDINATOR_WAKE_MAX_PENDING = 12;
export const COORDINATOR_WAKE_HOUR_MS = 60 * 60 * 1000;

export function emptyCoordinatorWakeQueue(): CoordinatorWakeQueue {
  return { pending: {}, sends: {} };
}

/** Queue one event for its project's next coalesced wake; duplicates and overflow drop old events. */
export function enqueueCoordinatorWake(
  queue: CoordinatorWakeQueue,
  event: CoordinatorWakeEvent,
): CoordinatorWakeQueue {
  const current = queue.pending[event.projectId];
  const events = current?.events ?? [];
  const duplicate = events.some(
    (item) =>
      item.goalId === event.goalId &&
      item.cardKey === event.cardKey &&
      item.kind === event.kind &&
      item.text === event.text,
  );
  if (duplicate) return queue;
  const nextEvents = [...events, event].slice(-COORDINATOR_WAKE_MAX_PENDING);
  return {
    ...queue,
    pending: {
      ...queue.pending,
      [event.projectId]: { firstAt: current?.firstAt ?? event.at, events: nextEvents },
    },
  };
}

/** Earliest moment a coalesced batch becomes due, or null when nothing is pending. */
export function nextCoordinatorWakeAt(queue: CoordinatorWakeQueue, coalesceMs: number): number | null {
  const due = Object.values(queue.pending).map((entry) => entry.firstAt + coalesceMs);
  return due.length === 0 ? null : Math.min(...due);
}

/** Take every batch whose coalesce window elapsed; batches over the hourly cap are dropped. */
export function takeDueCoordinatorWakes(
  queue: CoordinatorWakeQueue,
  now: number,
  opts: { coalesceMs: number; maxPerHour: number },
): { due: CoordinatorWakeBatch[]; dropped: CoordinatorWakeBatch[]; queue: CoordinatorWakeQueue } {
  const pending = { ...queue.pending };
  const sends = { ...queue.sends };
  const due: CoordinatorWakeBatch[] = [];
  const dropped: CoordinatorWakeBatch[] = [];
  for (const [projectId, entry] of Object.entries(queue.pending)) {
    if (entry.firstAt + opts.coalesceMs > now) continue;
    delete pending[projectId];
    const kept = (sends[projectId] ?? []).filter((at) => now - at < COORDINATOR_WAKE_HOUR_MS);
    if (kept.length >= opts.maxPerHour) {
      dropped.push({ projectId, events: entry.events });
      sends[projectId] = kept;
      continue;
    }
    due.push({ projectId, events: entry.events });
    sends[projectId] = [...kept, now];
  }
  return { due, dropped, queue: { pending, sends } };
}

/** Rebuild a persisted wake queue; malformed entries are dropped instead of trusted. */
export function normalizeCoordinatorWakeQueue(raw: unknown): CoordinatorWakeQueue {
  const out = emptyCoordinatorWakeQueue();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  const record = raw as Record<string, unknown>;
  const pending = record.pending;
  if (typeof pending === "object" && pending !== null && !Array.isArray(pending)) {
    for (const [projectId, entry] of Object.entries(pending as Record<string, unknown>)) {
      if (projectId === "" || typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const value = entry as Record<string, unknown>;
      if (!Array.isArray(value.events)) continue;
      const events: CoordinatorWakeEvent[] = [];
      for (const item of value.events) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
        const event = item as Record<string, unknown>;
        if (typeof event.at !== "number" || !Number.isFinite(event.at)) continue;
        const textFields = ["goalId", "goalLabel", "cardId", "cardKey", "cardTitle", "kind", "text"] as const;
        if (!textFields.every((field) => typeof event[field] === "string")) continue;
        events.push({
          at: event.at,
          projectId,
          goalId: event.goalId as string,
          goalLabel: event.goalLabel as string,
          cardId: event.cardId as string,
          cardKey: event.cardKey as string,
          cardTitle: event.cardTitle as string,
          kind: event.kind as string,
          text: event.text as string,
        });
      }
      const kept = events.slice(-COORDINATOR_WAKE_MAX_PENDING);
      if (kept.length === 0) continue;
      const firstAt =
        typeof value.firstAt === "number" && Number.isFinite(value.firstAt) ? value.firstAt : kept[0].at;
      out.pending[projectId] = { firstAt, events: kept };
    }
  }
  const sends = record.sends;
  if (typeof sends === "object" && sends !== null && !Array.isArray(sends)) {
    for (const [projectId, list] of Object.entries(sends as Record<string, unknown>)) {
      if (projectId === "" || !Array.isArray(list)) continue;
      const times = list.filter((at): at is number => typeof at === "number" && Number.isFinite(at));
      if (times.length > 0) out.sends[projectId] = times.slice(-200);
    }
  }
  return out;
}

export type CoordinationMetricField =
  | "slotBlocked"
  | "overlapBlocked"
  | "goalCollision"
  | "planningAutoStructured"
  | "planningAutoOneShot";

export type CoordinationMetrics = Record<CoordinationMetricField, number>;

export type CoordinationMetricsStore = Record<string, CoordinationMetrics>;

export function emptyCoordinationMetrics(): CoordinationMetrics {
  return {
    slotBlocked: 0,
    overlapBlocked: 0,
    goalCollision: 0,
    planningAutoStructured: 0,
    planningAutoOneShot: 0,
  };
}

export function normalizeCoordinationMetrics(raw: unknown): CoordinationMetricsStore {
  const out: CoordinationMetricsStore = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [projectId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (projectId === "" || typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const metrics = emptyCoordinationMetrics();
    for (const field of Object.keys(metrics) as CoordinationMetricField[]) {
      const count = record[field];
      if (typeof count === "number" && Number.isFinite(count) && count > 0) metrics[field] = Math.floor(count);
    }
    out[projectId] = metrics;
  }
  return out;
}

export function bumpCoordinationMetric(
  store: CoordinationMetricsStore,
  projectId: string,
  field: CoordinationMetricField,
): CoordinationMetricsStore {
  const current = store[projectId] ?? emptyCoordinationMetrics();
  return { ...store, [projectId]: { ...current, [field]: current[field] + 1 } };
}

const oneLine = (value: string, max: number): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/** Message body sent to the coordinator thread for one coalesced batch. */
export function renderCoordinatorWakePrompt(batch: CoordinatorWakeBatch): string {
  const lines = batch.events.map((event) => {
    if (event.kind === IDLE_SWEEP_KIND) {
      return `- [${IDLE_SWEEP_KIND}] ${event.projectId}: ${oneLine(event.text, 500)}`;
    }
    const target =
      event.cardId !== ""
        ? `card ${event.cardId} (${event.cardKey}) "${event.cardTitle}"`
        : `"${event.cardTitle}"`;
    return `- [${event.kind}] ${event.goalLabel} ${event.goalId}, ${target}: ${oneLine(event.text, 500)}`;
  });
  const sweepLine = batch.events.some((event) => event.kind === IDLE_SWEEP_KIND)
    ? [
        "For an idle-sweep event: inspect the project and propose new cards with orchestrate_propose, at most the stated number; do not edit files or start work.",
      ]
    : [];
  return [
    `Events since the last check-in (${batch.events.length}):`,
    ...lines,
    "Answer each card with a Kanvas note (`python .agents/skills/kanvas/kanvas.py note <ID> -m \"...\"`) or propose follow-up work with orchestrate_propose. Plan approval, starting work and accepting results stay with the human.",
    ...sweepLine,
  ].join("\n");
}
