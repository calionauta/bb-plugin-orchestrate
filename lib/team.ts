// Team composition helpers: task-kind routing, optional review lenses and review/verify/acceptance stages.

export type TaskRoute = {
  kind: string;
  stage: string;
  /** Extra review lenses beyond the baseline correctness+standards (e.g. "ui" or a configured custom lens). */
  lenses: string[];
  escalateStage: string;
  reviewStage: string;
  verifyStage: string;
  acceptanceStage: string;
};

export type ReviewLensDef = { name: string; prompt: string };

export const TASK_ROUTE_KIND = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const REVIEW_LENS_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const BUILTIN_REVIEW_LENSES = ["correctness", "standards", "ui"] as const;
export const MAX_TASK_ROUTES = 20;
export const MAX_ROUTE_LENSES = 12;
export const MAX_CUSTOM_LENSES = 8;

const routeStage = (value: unknown): string =>
  typeof value === "string" ? value.trim().slice(0, 64) : "";

const routeLenses = (item: Record<string, unknown>): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  const raw = Array.isArray(item.lenses) ? item.lenses : [];
  for (const value of raw) {
    if (out.length >= MAX_ROUTE_LENSES) break;
    const lens = normalizeTaskKind(value);
    if (lens === "" || !REVIEW_LENS_NAME.test(lens) || seen.has(lens)) continue;
    seen.add(lens);
    out.push(lens);
  }
  // Legacy route shape from before generic lenses: ui:true selected the UI lens.
  if (item.ui === true && !seen.has("ui") && out.length < MAX_ROUTE_LENSES) out.push("ui");
  return out;
};

/** Normalize custom review lens definitions; validation reports duplicates/reserved names/prompts. */
export function normalizeReviewLenses(value: unknown): ReviewLensDef[] {
  if (!Array.isArray(value)) return [];
  const out: ReviewLensDef[] = [];
  for (const raw of value) {
    if (out.length >= MAX_CUSTOM_LENSES) break;
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name.trim().toLowerCase().slice(0, 32) : "";
    const prompt = typeof item.prompt === "string" ? item.prompt.trim().slice(0, 6000) : "";
    if (name === "" && prompt === "") continue;
    out.push({ name, prompt });
  }
  return out;
}

/** Lowercase slug used as the task's routing key; empty when nothing usable remains. */
export function normalizeTaskKind(value: unknown): string {
  if (typeof value !== "string") return "";
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return TASK_ROUTE_KIND.test(slug) ? slug : "";
}

export function normalizeTaskRoutes(value: unknown): TaskRoute[] {
  if (!Array.isArray(value)) return [];
  const out: TaskRoute[] = [];
  for (const raw of value) {
    if (out.length >= MAX_TASK_ROUTES) break;
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const kind = normalizeTaskKind(item.kind);
    const stage = routeStage(item.stage);
    // Keep duplicate kinds so config validation can reject them instead of silently dropping one.
    if (kind === "" || stage === "") continue;
    out.push({
      kind,
      stage,
      lenses: routeLenses(item),
      escalateStage: routeStage(item.escalateStage),
      reviewStage: routeStage(item.reviewStage),
      verifyStage: routeStage(item.verifyStage),
      acceptanceStage: routeStage(item.acceptanceStage),
    });
  }
  return out;
}

export function taskRouteFor(routes: readonly TaskRoute[], kind: string | undefined): TaskRoute | undefined {
  const wanted = normalizeTaskKind(kind);
  if (wanted === "") return undefined;
  return routes.find((route) => route.kind === wanted);
}

const ROUTE_STAGE_FIELDS = [
  ["stage", "worker"],
  ["escalateStage", "escalation"],
  ["reviewStage", "review"],
  ["verifyStage", "verification"],
  ["acceptanceStage", "acceptance"],
] as const;

/** First stage referenced by a route that is not bound to a role; null when all references resolve. */
export function routeStageProblem(args: {
  route: TaskRoute | undefined;
  task: string;
  boundStages: readonly string[];
}): string | null {
  const route = args.route;
  if (route === undefined) return null;
  const bound = new Set(args.boundStages);
  for (const [field, label] of ROUTE_STAGE_FIELDS) {
    const stage = route[field];
    if (stage === "" || bound.has(stage)) continue;
    return `Task ${args.task} uses kind "${route.kind}" whose ${label} stage "${stage}" is unbound. Bind it in the Orchestrate Stages panel (or remove the route) and retry.`;
  }
  return null;
}

/**
 * Stage that spawns a card's worker. A configured kind route picks an alternate stage
 * (role/model/reasoning come from that stage binding); after a failed verification the
 * route's explicit escalation stage takes over when bound.
 */
export function resolveWorkerStage(args: {
  route: TaskRoute | undefined;
  boundStages: readonly string[];
  escalated: boolean;
}): string {
  const bound = new Set(args.boundStages);
  const base = args.route !== undefined && bound.has(args.route.stage) ? args.route.stage : "worker";
  if (!args.escalated) return base;
  const escalation = args.route?.escalateStage ?? "";
  return escalation !== "" && escalation !== base && bound.has(escalation) ? escalation : base;
}

/** Review-workflow stage for a task kind; defaults to the `review` binding. */
export function resolveReviewStage(args: {
  route: TaskRoute | undefined;
  boundStages: readonly string[];
}): string {
  const stage = args.route?.reviewStage ?? "";
  return stage !== "" && args.boundStages.includes(stage) ? stage : "review";
}

/** Verification-workflow stage for a task kind; defaults to the `verify` binding. */
export function resolveVerifyStage(args: {
  route: TaskRoute | undefined;
  boundStages: readonly string[];
}): string {
  const stage = args.route?.verifyStage ?? "";
  return stage !== "" && args.boundStages.includes(stage) ? stage : "verify";
}

/** Acceptance-workflow stage for a task kind; defaults to the `acceptance` binding. */
export function resolveAcceptanceStage(args: {
  route: TaskRoute | undefined;
  boundStages: readonly string[];
}): string {
  const stage = args.route?.acceptanceStage ?? "";
  return stage !== "" && args.boundStages.includes(stage) ? stage : "acceptance";
}
