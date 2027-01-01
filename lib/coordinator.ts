// Pure coordinator helpers: proposal queue rules and BB automation specs.
import { createHash } from "node:crypto";
import type { AutoFollowPolicySnapshot } from "./autofollow.ts";
import { GOAL_PLAN_INPUT_MAX } from "./goal-inputs.ts";
import { intakeSpec } from "./intake.ts";
import { normalizeTaskKind } from "./team.ts";
import { COORDINATOR_CHECKIN_MAX_MESSAGE } from "./checkin-schedule.ts";

export { COORDINATOR_CHECKIN_MAX_MESSAGE };

export type CoordinatorProposalKind = "goal" | "card";
export type CoordinatorProposalStatus = "pending" | "approved" | "dismissed";

export type CoordinatorFollowUpMeta = {
  parentRunId: string;
  items: string[];
  maxCards: number;
  policy: AutoFollowPolicySnapshot;
  deadlineAt: number;
  maxPerRun: number;
};

export type CoordinatorProposal = {
  id: string;
  projectId: string;
  threadId: string | null;
  kind: CoordinatorProposalKind;
  title: string;
  objective?: string;
  doneWhen?: string;
  limits?: string;
  planInput?: string;
  text?: string;
  taskKind?: string;
  /** Kanvas card ids a proposed card waits for; applied as `deps` when the card is approved. */
  deps?: string[];
  /** Present for follow-up Goal proposals: links and caps applied when approved. */
  followUp?: CoordinatorFollowUpMeta;
  fingerprint: string;
  status: CoordinatorProposalStatus;
  createdAt: number;
  decidedAt?: number;
  resultId: string | null;
};

export type CoordinatorProposalStore = Record<string, CoordinatorProposal[]>;

export const COORDINATOR_PROPOSAL_MAX_PENDING = 20;
export const COORDINATOR_PROPOSAL_MAX_STORED = 40;
export const COORDINATOR_GOAL_OBJECTIVE_MAX = 600;
export const COORDINATOR_GOAL_TEXT_MAX = 1000;
export const COORDINATOR_MESSAGE_MAX = 280;
export const COORDINATOR_CARD_DEPS_MAX = 20;
const CARD_ID_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/** Trim, uppercase and dedupe Kanvas card ids; rejects malformed ids. */
export function normalizeCardDeps(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new Error("Card deps must be Kanvas card ids.");
    const id = item.trim().toUpperCase();
    if (id === "") continue;
    if (!CARD_ID_RE.test(id)) {
      throw new Error(`Card dep "${item.trim()}" is not a Kanvas card id (expected e.g. "DDC-08").`);
    }
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > COORDINATOR_CARD_DEPS_MAX) {
    throw new Error(`Too many card deps (${out.length} > ${COORDINATOR_CARD_DEPS_MAX}).`);
  }
  return out;
}
export const COORDINATOR_CHECKIN_DEFAULT_CRON = "0 9 * * *";
export const COORDINATOR_CHECKIN_DEFAULT_NAME = "Coordinator check-in";
export const COORDINATOR_CHECKIN_DEFAULT_MESSAGE = "Review the project status and propose the next steps.";
export const COORDINATOR_CHECKIN_MAX_NAME = 120;
export const COORDINATOR_CHECKIN_MAX_COUNT = 10;

export const COORDINATOR_AUTONOMIES = ["auto", "supervised"] as const;
export type CoordinatorRunAutonomy = (typeof COORDINATOR_AUTONOMIES)[number];

export type CoordinatorRunPolicy = {
  autoCreateGoals: boolean;
  autoCreateCards: boolean;
  autoStartCards: boolean;
  autoApprovePlan: boolean;
  autonomy: CoordinatorRunAutonomy;
};

export type CoordinatorCheckin = CoordinatorRunPolicy & {
  automationId: string;
  name: string;
  cron: string;
  timezone: string;
  message: string;
  createdAt: number;
  /** Each run gets a new hidden coordinator thread instead of reusing the stored history. */
  freshThread: boolean;
};

export type CoordinatorCheckinStore = Record<string, CoordinatorCheckin[]>;

const clean = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const oneLine = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const fingerprintOf = (parts: readonly string[]): string =>
  createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 12);

function isKind(value: unknown): value is CoordinatorProposalKind {
  return value === "goal" || value === "card";
}

function isStatus(value: unknown): value is CoordinatorProposalStatus {
  return value === "pending" || value === "approved" || value === "dismissed";
}

export type ProposalInput = {
  projectId: string;
  threadId: string | null;
  kind: CoordinatorProposalKind;
  title?: string;
  objective?: string;
  doneWhen?: string;
  limits?: string;
  planInput?: string;
  text?: string;
  taskKind?: string;
  deps?: string[];
  followUp?: CoordinatorFollowUpMeta;
  now?: number;
};

export function buildProposal(input: ProposalInput): CoordinatorProposal {
  const projectId = clean(input.projectId);
  if (projectId === "") throw new Error("Proposal project id must not be empty.");
  const now = input.now ?? Date.now();
  if (input.kind === "goal" && normalizeCardDeps(input.deps).length > 0) {
    throw new Error('Proposal deps only apply to kind "card".');
  }
  if (input.kind === "goal") {
    const objective = clean(input.objective);
    if (objective.length < 3) throw new Error("Proposal objective must be at least 3 characters.");
    if (objective.length > COORDINATOR_GOAL_OBJECTIVE_MAX) {
      throw new Error(`Proposal objective is too long (max ${COORDINATOR_GOAL_OBJECTIVE_MAX} characters).`);
    }
    const doneWhen = clean(input.doneWhen);
    if (doneWhen.length > COORDINATOR_GOAL_TEXT_MAX) {
      throw new Error(`Proposal doneWhen is too long (max ${COORDINATOR_GOAL_TEXT_MAX} characters).`);
    }
    const limits = clean(input.limits);
    if (limits.length > COORDINATOR_GOAL_TEXT_MAX) {
      throw new Error(`Proposal limits is too long (max ${COORDINATOR_GOAL_TEXT_MAX} characters).`);
    }
    const planInput =
      typeof input.planInput === "string" ? input.planInput.replace(/\r\n/g, "\n").trim() : "";
    if (planInput.length > GOAL_PLAN_INPUT_MAX) {
      throw new Error(`Proposal planInput is too long (max ${GOAL_PLAN_INPUT_MAX} characters).`);
    }
    const title = oneLine(clean(input.title) || objective, 140);
    const followUp = input.followUp;
    const fingerprint = fingerprintOf([
      "goal",
      objective,
      doneWhen,
      limits,
      planInput,
      ...(followUp === undefined
        ? []
        : ["followup", followUp.parentRunId, followUp.maxCards.toString(), ...followUp.items]),
    ]);
    return {
      id: `cp_${fingerprint.slice(0, 8)}_${Math.floor(now / 1000).toString(36)}`,
      projectId,
      threadId: input.threadId,
      kind: "goal",
      title,
      objective,
      ...(doneWhen === "" ? {} : { doneWhen }),
      ...(limits === "" ? {} : { limits }),
      ...(planInput === "" ? {} : { planInput }),
      ...(followUp === undefined ? {} : { followUp }),
      fingerprint,
      status: "pending",
      createdAt: now,
      resultId: null,
    };
  }
  const rawText = typeof input.text === "string" ? input.text.replace(/\r\n/g, "\n").trim() : "";
  const spec = intakeSpec({
    text: rawText,
    ...(clean(input.title) === "" ? {} : { title: clean(input.title) }),
  });
  const taskKind = normalizeTaskKind(input.taskKind);
  const deps = normalizeCardDeps(input.deps);
  const fingerprint = fingerprintOf(["card", spec.marker, taskKind, [...deps].sort().join(",")]);
  return {
    id: `cp_${fingerprint.slice(0, 8)}_${Math.floor(now / 1000).toString(36)}`,
    projectId,
    threadId: input.threadId,
    kind: "card",
    title: spec.title,
    text: rawText,
    ...(taskKind === "" ? {} : { taskKind }),
    ...(deps.length === 0 ? {} : { deps }),
    fingerprint,
    status: "pending",
    createdAt: now,
    resultId: null,
  };
}

export function normalizeProposals(raw: unknown): CoordinatorProposalStore {
  const out: CoordinatorProposalStore = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [projectId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (projectId === "" || !Array.isArray(value)) continue;
    const list: CoordinatorProposal[] = [];
    for (const item of value) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const v = item as Record<string, unknown>;
      if (
        typeof v.id !== "string" ||
        v.id === "" ||
        !isKind(v.kind) ||
        !isStatus(v.status) ||
        typeof v.title !== "string" ||
        v.title === "" ||
        typeof v.createdAt !== "number" ||
        !Number.isFinite(v.createdAt) ||
        typeof v.fingerprint !== "string" ||
        v.fingerprint === ""
      ) {
        continue;
      }
      const objective = clean(v.objective);
      const text = typeof v.text === "string" ? v.text.replace(/\r\n/g, "\n").trim() : "";
      if (v.kind === "goal" && objective === "") continue;
      if (v.kind === "card" && text === "") continue;
      const taskKind = normalizeTaskKind(v.taskKind);
      let deps: string[] = [];
      if (v.kind === "card") {
        try {
          deps = normalizeCardDeps(v.deps);
        } catch {
          deps = [];
        }
      }
      const cleanDoneWhen = clean(v.doneWhen);
      const cleanLimits = clean(v.limits);
      const planInput =
        typeof v.planInput === "string" ? v.planInput.replace(/\r\n/g, "\n").trim() : "";
      if (planInput.length > GOAL_PLAN_INPUT_MAX) continue;
      list.push({
        id: v.id,
        projectId,
        threadId: typeof v.threadId === "string" && v.threadId !== "" ? v.threadId : null,
        kind: v.kind,
        title: oneLine(v.title, 140),
        ...(v.kind === "goal" ? { objective } : { text }),
        ...(cleanDoneWhen === "" ? {} : { doneWhen: cleanDoneWhen }),
        ...(cleanLimits === "" ? {} : { limits: cleanLimits }),
        ...(planInput === "" ? {} : { planInput }),
        ...(taskKind === "" ? {} : { taskKind }),
        ...(deps.length === 0 ? {} : { deps }),
        ...(v.kind === "goal" && isFollowUpMeta(v.followUp) ? { followUp: v.followUp } : {}),
        fingerprint: v.fingerprint,
        status: v.status,
        createdAt: v.createdAt,
        ...(typeof v.decidedAt === "number" && Number.isFinite(v.decidedAt) ? { decidedAt: v.decidedAt } : {}),
        resultId: typeof v.resultId === "string" && v.resultId !== "" ? v.resultId : null,
      });
    }
    if (list.length > 0) out[projectId] = list.slice(-COORDINATOR_PROPOSAL_MAX_STORED);
  }
  return out;
}

function isFollowUpMeta(value: unknown): value is CoordinatorFollowUpMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.parentRunId === "string" &&
    v.parentRunId !== "" &&
    Array.isArray(v.items) &&
    v.items.every((item) => typeof item === "string") &&
    typeof v.maxCards === "number" &&
    Number.isFinite(v.maxCards) &&
    typeof v.policy === "object" &&
    v.policy !== null &&
    typeof v.deadlineAt === "number" &&
    Number.isFinite(v.deadlineAt) &&
    typeof v.maxPerRun === "number" &&
    Number.isFinite(v.maxPerRun)
  );
}

/** Add one proposal per content fingerprint while pending; the rest of the queue is untouched. */
export function addProposal(
  store: CoordinatorProposalStore,
  input: ProposalInput,
  options: { pendingCeiling?: number | null } = {},
): { store: CoordinatorProposalStore; proposal: CoordinatorProposal; created: boolean } {
  const proposal = buildProposal(input);
  const list = store[proposal.projectId] ?? [];
  const duplicate = list.find(
    (item) => item.status === "pending" && item.kind === proposal.kind && item.fingerprint === proposal.fingerprint,
  );
  if (duplicate !== undefined) return { store, proposal: duplicate, created: false };
  const pending = list.filter((item) => item.status === "pending").length;
  if (pending >= COORDINATOR_PROPOSAL_MAX_PENDING) {
    throw new Error(
      `Too many pending coordinator proposals (${pending}). Approve or dismiss them before proposing more.`,
    );
  }
  const ceiling = options.pendingCeiling ?? COORDINATOR_PROPOSAL_MAX_PENDING;
  if (pending >= ceiling) {
    throw new Error(
      `Idle sweep proposed-card budget reached (${pending} pending, ceiling ${ceiling}). Approve or dismiss a proposal before proposing more.`,
    );
  }
  let id = proposal.id;
  let suffix = 1;
  while (list.some((item) => item.id === id)) {
    id = `${proposal.id}-${suffix}`;
    suffix += 1;
  }
  const next = [...list, { ...proposal, id }].slice(-COORDINATOR_PROPOSAL_MAX_STORED);
  return {
    store: { ...store, [proposal.projectId]: next },
    proposal: next.find((item) => item.id === id) ?? proposal,
    created: true,
  };
}

export type OpenWorkMatch = {
  kind: CoordinatorProposalKind;
  id: string;
  title: string;
  state: string;
};

const matchText = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();

/** Existing open Kanvas card or unfinished Goal that already covers this proposal (marker or normalized title/objective). */
export function openWorkDuplicate(
  proposal: Pick<CoordinatorProposal, "kind" | "title" | "objective" | "text">,
  open: {
    goals?: readonly { id: string; objective: string; status: string }[];
    tasks?: readonly { id: string; title: string; desc?: string; state: string }[];
  },
): OpenWorkMatch | null {
  if (proposal.kind === "card") {
    const spec = intakeSpec({ text: proposal.text ?? "", ...(proposal.title === "" ? {} : { title: proposal.title }) });
    const wantedTitle = matchText(spec.title);
    for (const task of open.tasks ?? []) {
      if (task.state === "done" || task.state === "cancelled") continue;
      if ((task.desc ?? "").includes(spec.marker) || matchText(task.title) === wantedTitle) {
        return { kind: "card", id: task.id, title: task.title, state: task.state };
      }
    }
    return null;
  }
  const wantedObjective = matchText(proposal.objective ?? "");
  const wantedTitle = matchText(proposal.title);
  for (const goal of open.goals ?? []) {
    if (goal.status === "complete" || goal.status === "failed" || goal.status === "cancelled") continue;
    const objective = matchText(goal.objective);
    if ((wantedObjective !== "" && objective === wantedObjective) || (wantedTitle !== "" && objective === wantedTitle)) {
      return { kind: "goal", id: goal.id, title: goal.objective, state: goal.status };
    }
  }
  return null;
}

/** Dismiss a pending proposal; decided proposals stay untouched. */
export function dismissProposal(
  store: CoordinatorProposalStore,
  args: { projectId: string; id: string; now?: number },
): { store: CoordinatorProposalStore; proposal: CoordinatorProposal } {
  const list = store[args.projectId] ?? [];
  const proposal = list.find((item) => item.id === args.id);
  if (proposal === undefined) {
    throw new Error(`Coordinator proposal "${args.id}" was not found for this project.`);
  }
  if (proposal.status !== "pending") {
    throw new Error(`This proposal was already ${proposal.status}.`);
  }
  const next: CoordinatorProposal = { ...proposal, status: "dismissed", decidedAt: args.now ?? Date.now() };
  return {
    store: { ...store, [args.projectId]: list.map((item) => (item.id === args.id ? next : item)) },
    proposal: next,
  };
}

/** Rewrite the editable fields of one pending proposal in place, keeping its id, creator, age and fingerprint rules. */
export function updateProposal(
  store: CoordinatorProposalStore,
  args: {
    projectId: string;
    id: string;
    title?: string;
    objective?: string;
    doneWhen?: string;
    limits?: string;
    text?: string;
  },
): { store: CoordinatorProposalStore; proposal: CoordinatorProposal } {
  const list = store[args.projectId] ?? [];
  const proposal = list.find((item) => item.id === args.id);
  if (proposal === undefined) {
    throw new Error(`Coordinator proposal "${args.id}" was not found for this project.`);
  }
  if (proposal.status !== "pending") {
    throw new Error(`This proposal was already ${proposal.status}.`);
  }
  const rebuilt = buildProposal({
    projectId: proposal.projectId,
    threadId: proposal.threadId,
    kind: proposal.kind,
    title: args.title ?? proposal.title,
    ...(args.objective === undefined ? (proposal.objective === undefined ? {} : { objective: proposal.objective }) : { objective: args.objective }),
    ...(args.doneWhen === undefined ? (proposal.doneWhen === undefined ? {} : { doneWhen: proposal.doneWhen }) : { doneWhen: args.doneWhen }),
    ...(args.limits === undefined ? (proposal.limits === undefined ? {} : { limits: proposal.limits }) : { limits: args.limits }),
    ...(proposal.planInput === undefined ? {} : { planInput: proposal.planInput }),
    ...(args.text === undefined ? (proposal.text === undefined ? {} : { text: proposal.text }) : { text: args.text }),
    ...(proposal.taskKind === undefined ? {} : { taskKind: proposal.taskKind }),
    ...(proposal.deps === undefined ? {} : { deps: proposal.deps }),
    ...(proposal.followUp === undefined ? {} : { followUp: proposal.followUp }),
    now: proposal.createdAt,
  });
  if (
    list.some(
      (item) => item.status === "pending" && item.id !== proposal.id && item.fingerprint === rebuilt.fingerprint,
    )
  ) {
    throw new Error("Another pending proposal already matches this content; dismiss that one instead.");
  }
  const next: CoordinatorProposal = {
    ...rebuilt,
    id: proposal.id,
    createdAt: proposal.createdAt,
    status: "pending",
    resultId: null,
  };
  return {
    store: { ...store, [args.projectId]: list.map((item) => (item.id === args.id ? next : item)) },
    proposal: next,
  };
}

export function proposalView(proposal: CoordinatorProposal) {
  return {
    id: proposal.id,
    kind: proposal.kind,
    title: proposal.title,
    objective: proposal.objective ?? null,
    doneWhen: proposal.doneWhen ?? null,
    limits: proposal.limits ?? null,
    planInput: proposal.planInput ?? null,
    text: proposal.text ?? null,
    taskKind: proposal.taskKind ?? null,
    deps: proposal.deps ?? null,
    threadId: proposal.threadId,
    createdAt: proposal.createdAt,
  };
}

function isAutonomy(value: unknown): value is CoordinatorRunAutonomy {
  return value === "auto" || value === "supervised";
}

export function normalizeCoordinatorPolicy(value: unknown): CoordinatorRunPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Policy must be an object with autoCreateGoals, autoApprovePlan and autonomy.");
  }
  const v = value as Record<string, unknown>;
  if (typeof v.autoCreateGoals !== "boolean" || typeof v.autoApprovePlan !== "boolean" || !isAutonomy(v.autonomy)) {
    throw new Error("Policy needs boolean autoCreateGoals, boolean autoApprovePlan and autonomy auto|supervised.");
  }
  const autoCreateCards = v.autoCreateCards === undefined ? false : v.autoCreateCards;
  const autoStartCards = v.autoStartCards === undefined ? false : v.autoStartCards;
  if (typeof autoCreateCards !== "boolean" || typeof autoStartCards !== "boolean") {
    throw new Error("Policy flags autoCreateCards and autoStartCards must be booleans.");
  }
  if (v.autoApprovePlan && !v.autoCreateGoals) {
    throw new Error("Auto-approving the planner's plan requires autoCreateGoals to be enabled.");
  }
  if (autoStartCards && !autoCreateCards) {
    throw new Error("Auto-starting auto-created cards requires autoCreateCards to be enabled.");
  }
  return {
    autoCreateGoals: v.autoCreateGoals,
    autoCreateCards,
    autoStartCards,
    autoApprovePlan: v.autoApprovePlan,
    autonomy: v.autonomy,
  };
}

export function normalizeCheckins(raw: unknown): CoordinatorCheckinStore {
  const out: CoordinatorCheckinStore = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [projectId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (projectId === "" || !Array.isArray(value)) continue;
    const list: CoordinatorCheckin[] = [];
    for (const item of value) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const v = item as Record<string, unknown>;
      if (
        typeof v.automationId !== "string" ||
        v.automationId === "" ||
        typeof v.name !== "string" ||
        v.name.trim() === "" ||
        typeof v.cron !== "string" ||
        v.cron === "" ||
        typeof v.timezone !== "string" ||
        v.timezone === "" ||
        typeof v.message !== "string" ||
        v.message.trim() === "" ||
        typeof v.createdAt !== "number" ||
        !Number.isFinite(v.createdAt)
      ) {
        continue;
      }
      let policy: CoordinatorRunPolicy;
      try {
        policy = normalizeCoordinatorPolicy(v);
      } catch {
        continue;
      }
      list.push({
        automationId: v.automationId,
        name: v.name.trim(),
        cron: v.cron,
        timezone: v.timezone,
        message: v.message.replace(/\r\n/g, "\n").trim(),
        createdAt: v.createdAt,
        ...policy,
        freshThread: v.freshThread === true,
      });
    }
    if (list.length > 0) out[projectId] = list.slice(0, COORDINATOR_CHECKIN_MAX_COUNT);
  }
  return out;
}

export function normalizeCheckinName(
  value: string | undefined,
  existing: readonly CoordinatorCheckin[],
  ignoreAutomationId?: string,
): string {
  const typed = clean(value);
  if (typed.length > COORDINATOR_CHECKIN_MAX_NAME) {
    throw new Error(`Check-in name is too long (max ${COORDINATOR_CHECKIN_MAX_NAME} characters).`);
  }
  if (typed !== "") return typed;
  const taken = new Set(
    existing
      .filter((item) => item.automationId !== ignoreAutomationId)
      .map((item) => item.name.toLowerCase()),
  );
  if (!taken.has(COORDINATOR_CHECKIN_DEFAULT_NAME.toLowerCase())) return COORDINATOR_CHECKIN_DEFAULT_NAME;
  for (let n = 2; ; n += 1) {
    const candidate = `${COORDINATOR_CHECKIN_DEFAULT_NAME} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function normalizeCron(value: string): string {
  const cron = value.trim().replace(/\s+/g, " ");
  if (cron === "" || cron.length > 100) throw new Error("Cron expression must be 1..100 characters.");
  if (cron.split(" ").length !== 5) throw new Error("Cron expression must have 5 fields (minute hour day month weekday).");
  return cron;
}

export function normalizeTimezone(value: string): string {
  const timezone = value.trim();
  if (timezone === "" || timezone.length > 100) throw new Error("Timezone must be 1..100 characters.");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`Unknown timezone "${timezone}". Use an IANA name such as Europe/Lisbon.`);
  }
  return timezone;
}

export function normalizeCheckinMessage(value: string | undefined): string {
  // Keep newlines in the prompt; shell single-quoting preserves them.
  const message = typeof value === "string" ? value.replace(/\r\n/g, "\n").trim() : "";
  if (message === "") return COORDINATOR_CHECKIN_DEFAULT_MESSAGE;
  if (message.length > COORDINATOR_CHECKIN_MAX_MESSAGE) {
    throw new Error(`Check-in message is too long (max ${COORDINATOR_CHECKIN_MAX_MESSAGE} characters).`);
  }
  return message;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function checkinPolicyFlags(policy: CoordinatorRunPolicy): string[] {
  const valid = normalizeCoordinatorPolicy(policy);
  if (!valid.autoCreateGoals && !valid.autoCreateCards) return [];
  return [
    ...(valid.autoCreateGoals ? ["--autoCreateGoals"] : []),
    ...(valid.autoCreateCards ? ["--autoCreateCards"] : []),
    ...(valid.autoStartCards ? ["--autoStartCards"] : []),
    ...(valid.autoApprovePlan ? ["--autoApprovePlan"] : []),
    ...(valid.autoCreateGoals ? ["--autonomy", valid.autonomy] : []),
  ];
}

export function coordinatorCheckinScript(
  projectId: string,
  message: string,
  policy: CoordinatorRunPolicy,
  freshThread = false,
): string {
  const flags = [...checkinPolicyFlags(policy), ...(freshThread ? ["--freshThread"] : [])];
  const base = `bb orchestrate coordinator --project ${shellQuote(projectId)} --message ${shellQuote(message)}`;
  return flags.length === 0 ? base : `${base} ${flags.join(" ")}`;
}

export function automationCreateArgs(args: {
  projectId: string;
  name: string;
  cron: string;
  timezone: string;
  message: string;
  policy: CoordinatorRunPolicy;
  freshThread?: boolean;
}): string[] {
  return [
    "automation",
    "create",
    "--project",
    args.projectId,
    "--name",
    args.name,
    "--cron",
    args.cron,
    "--timezone",
    args.timezone,
    "--script",
    coordinatorCheckinScript(args.projectId, args.message, args.policy, args.freshThread === true),
    "--interpreter",
    "bash",
    "--working-directory",
    "project",
    "--json",
  ];
}

export function automationUpdateArgs(args: {
  projectId: string;
  automationId: string;
  name: string;
  cron: string;
  timezone: string;
  message: string;
  policy: CoordinatorRunPolicy;
  freshThread?: boolean;
}): string[] {
  return [
    "automation",
    "update",
    args.automationId,
    "--project",
    args.projectId,
    "--name",
    args.name,
    "--cron",
    args.cron,
    "--timezone",
    args.timezone,
    "--script",
    coordinatorCheckinScript(args.projectId, args.message, args.policy, args.freshThread === true),
    "--interpreter",
    "bash",
    "--working-directory",
    "project",
    "--json",
  ];
}

export function automationDeleteArgs(projectId: string, automationId: string): string[] {
  return ["automation", "delete", automationId, "--project", projectId, "--yes", "--json"];
}

/** Pull the automation id out of whatever JSON shape the CLI wraps its result in. */
export function automationIdFromCli(value: unknown): string | null {
  const find = (node: unknown, depth: number): string | null => {
    if (depth > 5 || typeof node !== "object" || node === null) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = find(item, depth + 1);
        if (found !== null) return found;
      }
      return null;
    }
    const record = node as Record<string, unknown>;
    for (const key of ["automation", "data", "result"]) {
      if (record[key] !== undefined) {
        const found = find(record[key], depth + 1);
        if (found !== null) return found;
      }
    }
    for (const key of ["automationId", "id"]) {
      const id = record[key];
      if (typeof id === "string" && id.trim() !== "") return id.trim();
    }
    return null;
  };
  return find(value, 0);
}

export function parseCliJson(stdout: string): unknown {
  const text = stdout.trim();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    // The CLI sometimes prints log lines before the JSON document.
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}
