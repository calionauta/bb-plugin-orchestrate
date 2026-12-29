// Bounded auto-follow. A terminal Run/Goal with follow-up items may start ONE
// follow-up Goal under a human-configured policy; its plan is auto-approved only when it
// stays inside the policy (card cap, kind allowlist, attempts/time budget, no dropped
// protected paths, no chains).

export type AutoFollowPolicy = {
  enabled: boolean;
  /** Allowlisted project ids; empty refuses every project. */
  projects: string[];
  /** Allowlisted low-risk task kinds for auto-approved cards; empty means any kind. */
  kinds: string[];
  maxCards: number;
  maxPerRun: number;
  /** Max failed verification attempts before a card blocks (1 or 2). */
  maxAttempts: number;
  /** Wall-clock budget from follow-up Goal creation until auto-approval and execution complete. */
  maxMinutes: number;
};

export type AutoFollowPolicySnapshot = {
  kinds: string[];
  maxCards: number;
  maxPerRun: number;
  maxAttempts: number;
  maxMinutes: number;
};

export const AUTO_FOLLOW_MAX_CARDS = 5;
export const AUTO_FOLLOW_MAX_PER_RUN = 3;
export const AUTO_FOLLOW_MAX_ATTEMPTS = 2;
export const AUTO_FOLLOW_MIN_MINUTES = 0.01;
export const AUTO_FOLLOW_MAX_MINUTES = 1440;
export const AUTO_FOLLOW_DEFAULT_MAX_CARDS = 2;
export const AUTO_FOLLOW_DEFAULT_MAX_MINUTES = 30;

export function defaultAutoFollowPolicy(): AutoFollowPolicy {
  return {
    enabled: false,
    projects: [],
    kinds: [],
    maxCards: AUTO_FOLLOW_DEFAULT_MAX_CARDS,
    maxPerRun: 1,
    maxAttempts: 1,
    maxMinutes: AUTO_FOLLOW_DEFAULT_MAX_MINUTES,
  };
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, number));
};

const clampMinutes = (value: unknown, fallback: number): number => {
  const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(AUTO_FOLLOW_MAX_MINUTES, Math.max(AUTO_FOLLOW_MIN_MINUTES, number));
};

const normalizeKinds = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const kinds: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const kind = item.trim().toLowerCase().slice(0, 64);
    if (kind !== "" && !kinds.includes(kind)) kinds.push(kind);
    if (kinds.length >= 50) break;
  }
  return kinds;
};

const normalizeProjects = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const projects: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const project = item.trim();
    if (project !== "" && !projects.includes(project)) projects.push(project);
    if (projects.length >= 50) break;
  }
  return projects;
};

export function normalizeAutoFollowPolicy(raw: unknown): AutoFollowPolicy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaultAutoFollowPolicy();
  const value = raw as Record<string, unknown>;
  return {
    enabled: value.enabled === true,
    projects: normalizeProjects(value.projects),
    kinds: normalizeKinds(value.kinds),
    maxCards: clampInt(value.maxCards, AUTO_FOLLOW_DEFAULT_MAX_CARDS, 1, AUTO_FOLLOW_MAX_CARDS),
    maxPerRun: clampInt(value.maxPerRun, 1, 1, AUTO_FOLLOW_MAX_PER_RUN),
    maxAttempts: clampInt(value.maxAttempts, 1, 1, AUTO_FOLLOW_MAX_ATTEMPTS),
    maxMinutes: clampMinutes(value.maxMinutes, AUTO_FOLLOW_DEFAULT_MAX_MINUTES),
  };
}

export function autoFollowPolicySnapshot(policy: AutoFollowPolicy): AutoFollowPolicySnapshot {
  return {
    kinds: [...policy.kinds],
    maxCards: policy.maxCards,
    maxPerRun: policy.maxPerRun,
    maxAttempts: policy.maxAttempts,
    maxMinutes: policy.maxMinutes,
  };
}

export function normalizeAutoFollowSnapshot(raw: unknown): AutoFollowPolicySnapshot | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    kinds: normalizeKinds(value.kinds),
    maxCards: clampInt(value.maxCards, AUTO_FOLLOW_DEFAULT_MAX_CARDS, 1, AUTO_FOLLOW_MAX_CARDS),
    maxPerRun: clampInt(value.maxPerRun, 1, 1, AUTO_FOLLOW_MAX_PER_RUN),
    maxAttempts: clampInt(value.maxAttempts, 1, 1, AUTO_FOLLOW_MAX_ATTEMPTS),
    maxMinutes: clampMinutes(value.maxMinutes, AUTO_FOLLOW_DEFAULT_MAX_MINUTES),
  };
}

export function autoFollowEnabledFor(policy: AutoFollowPolicy, projectId: string): boolean {
  return policy.enabled && policy.projects.includes(projectId);
}

export function effectiveAutoFollowKinds(
  snapshotKinds: readonly string[],
  currentKinds: readonly string[],
): string[] | null {
  if (snapshotKinds.length === 0) return [...currentKinds];
  if (currentKinds.length === 0) return [...snapshotKinds];
  const out = snapshotKinds.filter((kind) => currentKinds.includes(kind));
  return out.length === 0 ? null : out;
}

export function effectiveAutoFollowBudget(
  snapshot: AutoFollowPolicySnapshot,
  current: Pick<AutoFollowPolicy, "maxAttempts" | "maxMinutes">,
): { maxAttempts: number; maxMinutes: number } {
  return {
    maxAttempts: Math.min(snapshot.maxAttempts, current.maxAttempts),
    maxMinutes: Math.min(snapshot.maxMinutes, current.maxMinutes),
  };
}

export function autoFollowDeadlineExceeded(
  deadlineAt: number | null | undefined,
  now: number = Date.now(),
): boolean {
  return typeof deadlineAt === "number" && Number.isFinite(deadlineAt) && now >= deadlineAt;
}

export type AutoFollowSkipReason =
  | "policy-disabled"
  | "project-not-allowed"
  | "no-followups"
  | "chain"
  | "max-per-run"
  | "active-run";

export type AutoFollowStartDecision =
  | { ok: true }
  | { ok: false; reason: AutoFollowSkipReason };

export function autoFollowStartDecision(args: {
  policy: AutoFollowPolicy;
  projectId: string;
  parent: { id: string; isFollowUp: boolean };
  specs: number;
  priorCreated: number;
  hasActiveRun: boolean;
}): AutoFollowStartDecision {
  const { policy, projectId, parent } = args;
  if (!policy.enabled) return { ok: false, reason: "policy-disabled" };
  if (!policy.projects.includes(projectId)) return { ok: false, reason: "project-not-allowed" };
  if (args.specs <= 0) return { ok: false, reason: "no-followups" };
  if (parent.isFollowUp) return { ok: false, reason: "chain" };
  if (args.priorCreated >= policy.maxPerRun) return { ok: false, reason: "max-per-run" };
  if (args.hasActiveRun) return { ok: false, reason: "active-run" };
  return { ok: true };
}

const flatten = (value: string): string => value.replace(/\s+/g, " ").trim();
const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

export function buildAutoFollowObjective(parent: { id: string }, items: readonly string[]): string {
  const head = `Follow-up for ${parent.id}`;
  const body = items
    .map((item) => flatten(item))
    .filter((item) => item !== "")
    .slice(0, 3)
    .join("; ");
  return clip(body === "" ? head : `${head}: ${body}`, 600);
}

export function buildAutoFollowLimits(parentId: string, policy: AutoFollowPolicy): string {
  const kinds = policy.kinds.length === 0 ? "any kind" : `kinds ${policy.kinds.join(", ")}`;
  return `Auto-follow for ${parentId}: revalidate and fix only the listed follow-up items (drop stale ones); at most ${policy.maxCards} card(s), ${kinds}, max ${policy.maxAttempts} attempt(s), budget ${policy.maxMinutes} minute(s) and the parent's protected paths; no unrelated work.`;
}

export type AutoFollowPlanIssue = "max-cards" | "kinds" | "protected-path";

export function autoFollowPlanCheck(args: {
  policy: Pick<AutoFollowPolicy, "maxCards" | "kinds">;
  tasks: ReadonlyArray<{ kind?: string | null }>;
  parentProtected: readonly string[];
  planProtected: readonly string[];
}): { ok: true } | { ok: false; reason: AutoFollowPlanIssue } {
  if (args.tasks.length <= 0 || args.tasks.length > args.policy.maxCards) {
    return { ok: false, reason: "max-cards" };
  }
  if (args.policy.kinds.length > 0) {
    const allowed = new Set(args.policy.kinds);
    const everyAllowed = args.tasks.every((task) => {
      const kind = typeof task.kind === "string" ? task.kind.trim().toLowerCase() : "";
      return kind !== "" && allowed.has(kind);
    });
    if (!everyAllowed) return { ok: false, reason: "kinds" };
  }
  const planProtected = new Set(args.planProtected);
  if (args.parentProtected.some((path) => !planProtected.has(path))) {
    return { ok: false, reason: "protected-path" };
  }
  return { ok: true };
}
