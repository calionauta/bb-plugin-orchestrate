// Pure idle-sweep decisions: when a project's board has nothing ready and no Goal is
// active, decide whether the coordinator should be asked to look for new work.
// No I/O, no clocks.

export const IDLE_SWEEP_KIND = "idle-sweep";

export type IdleSweepPolicy = {
  enabled: boolean;
  /** Cooldown after a sweep that proposed something (the board is busy again). */
  everyMinutes: number;
  /** Cooldown after a sweep that proposed nothing (try again sooner). */
  idleMinutes: number;
  /** Skip the sweep while this many proposals still await a human decision. */
  maxProposals: number;
};

export type IdleSweepEntry = {
  lastAt: number;
  /** Proposals one sweep may create (captured at dispatch; resets on the next sweep). */
  budgetMax?: number;
  /** Proposals created since the previous sweep, recorded when a new sweep fires. */
  lastAdded?: number;
  /** True only after the wake actually reached the coordinator thread. */
  delivered?: boolean;
};
export type IdleSweepState = Record<string, IdleSweepEntry>;

export type IdleSweepProject = {
  projectId: string;
  idle: boolean;
  pendingProposals: number;
  /** createdAt of the newest coordinator proposal for this project, 0 when none. */
  lastProposalAt: number;
};

export function normalizeIdleSweepState(raw: unknown): IdleSweepState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const state: IdleSweepState = {};
  for (const [projectId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.lastAt !== "number" || !Number.isFinite(entry.lastAt)) continue;
    state[projectId] = {
      lastAt: entry.lastAt,
      ...(typeof entry.budgetMax === "number" && Number.isFinite(entry.budgetMax)
        ? { budgetMax: Math.max(0, Math.round(entry.budgetMax)) }
        : {}),
      ...(typeof entry.lastAdded === "number" && Number.isFinite(entry.lastAdded)
        ? { lastAdded: Math.max(0, Math.round(entry.lastAdded)) }
        : {}),
      ...(entry.delivered === true ? { delivered: true } : {}),
    };
  }
  return state;
}

/**
 * True while a delivered sweep's own budget is spent: inside the sweep window
 * (idleSweepEveryMinutes after dispatch) at most budgetMax proposals may be created.
 * Disabled feature, undelivered dispatch, expired window or no entry never blocks;
 * outside the window only the global pending cap applies.
 */
export function sweepBudgetExhausted(args: {
  state: IdleSweepState;
  projectId: string;
  now: number;
  enabled: boolean;
  everyMinutes: number;
  createdSinceSweep: number;
}): boolean {
  if (!args.enabled) return false;
  const entry = args.state[args.projectId];
  if (entry === undefined || entry.delivered !== true || entry.budgetMax === undefined) return false;
  const windowMs = Math.max(1, args.everyMinutes) * 60_000;
  if (args.now - entry.lastAt >= windowMs) return false;
  return args.createdSinceSweep >= entry.budgetMax;
}

/** Entry recorded when a sweep is dispatched: budget plus how many proposals arrived since the previous sweep. */
export function sweepEntryFor(args: {
  now: number;
  previous: IdleSweepEntry | undefined;
  proposalCreatedAt: readonly number[];
  maxProposals: number;
}): IdleSweepEntry {
  const previous = args.previous;
  const lastAdded =
    previous === undefined
      ? 0
      : args.proposalCreatedAt.filter((createdAt) => createdAt > previous.lastAt).length;
  return {
    lastAt: args.now,
    budgetMax: Math.max(0, Math.round(args.maxProposals)),
    lastAdded,
    delivered: false,
  };
}

export function idleSweepDue(args: {
  now: number;
  policy: IdleSweepPolicy;
  state: IdleSweepState;
  projects: readonly IdleSweepProject[];
}): { due: string[] } {
  if (!args.policy.enabled) return { due: [] };
  const everyMs = Math.max(1, args.policy.everyMinutes) * 60_000;
  const retryMs = Math.max(1, args.policy.idleMinutes) * 60_000;
  const pendingCap = Math.max(0, args.policy.maxProposals);
  const due: string[] = [];
  for (const project of args.projects) {
    if (!project.idle) continue;
    if (project.pendingProposals >= pendingCap) continue;
    const entry = args.state[project.projectId];
    if (entry !== undefined) {
      // A dispatched sweep stays in flight until the wake is confirmed or rolled back;
      // never dispatch a second one while the first is still coalescing.
      if (entry.delivered !== true) continue;
      const productive = project.lastProposalAt > entry.lastAt;
      const cooldown = productive ? everyMs : retryMs;
      if (args.now - entry.lastAt < cooldown) continue;
    }
    due.push(project.projectId);
  }
  return { due };
}

/** One event text for the coordinator wake batch: bounded, evidence-first, no work. */
export function renderIdleSweepRequest(maxProposals: number): string {
  return (
    "Board is idle: no ready card and no active Goal. " +
    "Inspect the project (code, app, board) and propose new Kanvas cards with evidence, " +
    `at most ${Math.max(1, Math.round(maxProposals))}. Do not edit files or start work.`
  );
}
