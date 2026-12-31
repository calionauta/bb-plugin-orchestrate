// Pure view-model helpers for the Orchestrate run surface: the state line,
// the multi-run stack, and the Run room sections. No React here so the
// decisions (which run holds the queue, what needs the human, how findings
// group) stay testable with node:test.

import type {
  FinalCheckAttempt,
  GoalCardView,
  GoalFixThread,
  GoalView,
  ReviewBacklogItem,
} from "./goal.ts";

export const provenanceLabel = (config: { source: string; overriddenBy?: string | null }): string =>
  config.overriddenBy ? `${config.source} · ${config.overriddenBy}` : config.source;

export const statusLabel = (status: string): string => {
  switch (status) {
    case "queued":
      return "Queued";
    case "planning":
      return "Planning";
    case "awaiting_approval":
      return "Awaiting approval";
    case "running":
      return "Running";
    case "paused":
      return "Paused";
    case "awaiting_review":
      return "Awaiting review";
    case "awaiting_acceptance":
      return "Awaiting acceptance";
    case "blocked":
      return "Blocked";
    case "complete":
      return "Complete";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return status;
  }
};

export const goalStatusBadgeVariant = (
  status: string,
): "default" | "secondary" | "destructive" | "outline" =>
  status === "blocked" || status === "failed"
    ? "destructive"
    : status === "complete"
      ? "default"
      : status === "cancelled"
        ? "outline"
        : "secondary";

export const goalStatusDotClass = (status: string): string =>
  status === "running"
    ? "bg-primary"
    : status === "paused" ||
        status === "awaiting_approval" ||
        status === "awaiting_review" ||
        status === "awaiting_acceptance"
      ? "bg-amber-500"
      : status === "blocked" || status === "failed" || status === "cancelled"
        ? "bg-destructive"
        : status === "complete"
          ? "bg-emerald-500"
          : "bg-muted-foreground";

export const isTerminalStatus = (status: string): boolean =>
  status === "complete" || status === "failed" || status === "cancelled";

/** Statuses that keep queued runs waiting (server: setupInProgress + awaiting_acceptance). */
export const holdsQueue = (status: string): boolean =>
  status === "planning" || status === "awaiting_approval" || status === "awaiting_acceptance";

/**
 * A run update replaces the displayed run only when it is that same run; updates to
 * other runs (terminal or not) leave the displayed run alone.
 */
export const replacesDisplayedRun = (displayedId: string | null, updatedId: string): boolean =>
  displayedId !== null && displayedId === updatedId;

export const currentCardOf = (g: GoalView): GoalCardView | undefined =>
  g.cards.find((card) => card.status === "running" || card.status === "awaiting_review");

export function cardHasJudgedCriteria(
  g: GoalView,
  cardKey: string,
  fallbackProof?: string,
): boolean {
  if (fallbackProof === "judged") return true;
  const task = g.plan?.tasks.find((item) => item.id === cardKey);
  if (task === undefined) return false;
  const byId = new Map((g.plan?.criteria ?? []).map((criterion) => [criterion.id, criterion]));
  return task.criteriaIds.some((id) => {
    const criterion = byId.get(id);
    return criterion !== undefined && (criterion.command === undefined || criterion.command.trim() === "");
  });
}

/** The card awaiting human review when its acceptance needs a citation, otherwise null. */
export const cardAwaitingCitation = (g: GoalView): GoalCardView | null => {
  if (g.status !== "awaiting_review") return null;
  const card = currentCardOf(g);
  if (card === undefined) return null;
  return cardHasJudgedCriteria(g, card.key, card.proof) ? card : null;
};

// ---------------------------------------------------------------- findings

export type FindingRow = {
  key: string;
  cardId: string;
  cardTitle: string;
  lens: string;
  severity: "medium" | "low";
  file: string | null;
  summary: string;
  evidence: string | null;
};

export const reviewFindings = (g: GoalView): FindingRow[] => {
  const rows: FindingRow[] = [];
  for (const card of g.cards) {
    const backlog: ReviewBacklogItem[] = card.review?.backlog ?? [];
    backlog.forEach((item, index) => {
      rows.push({
        key: `${card.key}:${index}`,
        cardId: card.id,
        cardTitle: card.title,
        lens: item.lens,
        severity: item.severity,
        file: item.file ?? null,
        summary: item.summary,
        evidence: item.evidence ?? null,
      });
    });
  }
  return rows;
};

export const findingCounts = (rows: FindingRow[]): { total: number; medium: number; low: number } => {
  let medium = 0;
  let low = 0;
  for (const row of rows) {
    if (row.severity === "medium") medium += 1;
    else low += 1;
  }
  return { total: medium + low, medium, low };
};

export const findingsSummaryText = (rows: FindingRow[]): string | null => {
  const counts = findingCounts(rows);
  if (counts.total === 0) return null;
  return `${counts.total} review finding${counts.total === 1 ? "" : "s"} (${counts.medium} medium, ${counts.low} low)`;
};

export type FindingFileGroup = { file: string | null; items: FindingRow[] };
export type FindingGroup = { severity: "medium" | "low"; items: FindingRow[]; files: FindingFileGroup[] };

const byFileThenLens = (a: FindingRow, b: FindingRow): number =>
  (a.file ?? "\uffff").localeCompare(b.file ?? "\uffff") ||
  a.lens.localeCompare(b.lens) ||
  a.cardId.localeCompare(b.cardId) ||
  a.key.localeCompare(b.key);

export function groupFindings(
  rows: FindingRow[],
  filter: { severity?: "all" | "medium" | "low"; cardId?: string } = {},
): FindingGroup[] {
  const severity = filter.severity ?? "all";
  const filtered = rows.filter(
    (row) =>
      (severity === "all" || row.severity === severity) &&
      (filter.cardId === undefined || row.cardId === filter.cardId),
  );
  const groups: FindingGroup[] = [];
  for (const level of ["medium", "low"] as const) {
    if (severity !== "all" && severity !== level) continue;
    const items = filtered.filter((row) => row.severity === level).sort(byFileThenLens);
    if (items.length === 0) continue;
    const files: FindingFileGroup[] = [];
    for (const item of items) {
      const last = files.at(-1);
      if (last !== undefined && last.file === item.file) last.items.push(item);
      else files.push({ file: item.file, items: [item] });
    }
    groups.push({ severity: level, items, files });
  }
  return groups;
}

// ------------------------------------------------------------- final check

export type FinalCheckFacts = {
  attempts: FinalCheckAttempt[];
  /** The most recent attempt by recorded time, whatever its outcome. */
  latest: FinalCheckAttempt | null;
  latestFailure: FinalCheckAttempt | null;
  latestPassing: FinalCheckAttempt | null;
  failureCountSame: number;
  passedBefore: boolean;
  looksFlaky: boolean;
  timedOut: boolean;
  latestFixThread: GoalFixThread | null;
};

export function finalCheckFacts(g: GoalView): FinalCheckFacts {
  const attempts = g.finalCheckAttempts ?? [];
  const latest = attempts.at(-1) ?? null;
  const latestFailed = latest !== null && !latest.ok;
  const latestFailure = [...attempts].reverse().find((attempt) => !attempt.ok) ?? null;
  const latestPassing = [...attempts].reverse().find((attempt) => attempt.ok) ?? null;
  const failureCountSame =
    !latestFailed || latestFailure === null
      ? 0
      : attempts.filter(
          (attempt) =>
            !attempt.ok &&
            attempt.summary === latestFailure.summary &&
            attempt.location === latestFailure.location,
        ).length;
  return {
    attempts,
    latest,
    latestFailure,
    latestPassing,
    failureCountSame,
    passedBefore: latestFailed && attempts.some((attempt) => attempt.ok),
    looksFlaky: latestFailed && latest?.looksFlaky === true,
    timedOut: latestFailed && /timeout|timed out/i.test(latest?.summary ?? ""),
    latestFixThread: (g.fixThreads ?? []).at(-1) ?? null,
  };
}

export type BlockedKind = "card" | "final_check" | "protected_file" | "unreachable";

export type BlockedFacts = {
  kind: BlockedKind | null;
  blockedCards: GoalCardView[];
  allCardsGreen: boolean;
  showFinalCheck: boolean;
  retryLabel: string;
};

export function blockedFacts(g: GoalView): BlockedFacts {
  const blockedCards = g.cards.filter((card) => card.status === "blocked");
  const allCardsGreen = g.cards.length > 0 && g.cards.every((card) => card.status === "green");
  const kind: BlockedKind | null =
    g.blockedKind ??
    (blockedCards.length > 0 ? "card" : g.status === "blocked" && allCardsGreen ? "final_check" : null);
  const showFinalCheck =
    g.status === "blocked" &&
    (kind === "final_check" ||
      kind === "protected_file" ||
      (kind === null && blockedCards.length === 0 && allCardsGreen));
  const retryLabel =
    kind === "final_check" || kind === "protected_file"
      ? "Run final check again"
      : kind === "unreachable"
        ? "Retry blocked goal"
        : "Retry blocked card";
  return { kind, blockedCards, allCardsGreen, showFinalCheck, retryLabel };
}

// ------------------------------------------------------------------ actions

export type RunActionId =
  | "review-plan"
  | "replan"
  | "accept"
  | "reject"
  | "review-result"
  | "send-back"
  | "pause"
  | "resume"
  | "retry"
  | "request-fix"
  | "stop"
  | "dismiss"
  | "follow-ups"
  | "history";

export type RunAction = { id: RunActionId; label: string };

export function lineActions(
  g: GoalView,
  options: { gateLabel?: string | null } = {},
): { primary: RunAction | null; more: RunAction[] } {
  const q = (id: RunActionId, label: string): RunAction => ({ id, label });
  // Server: only thread runs before a worker starts can be replanned.
  const replan = g.canReplan ? [q("replan", "Re-plan")] : [];
  const stop = q("stop", "Stop");
  const followUps = q("follow-ups", "Propose follow-ups…");
  const dismiss = q("dismiss", "Dismiss");
  switch (g.status) {
    case "planning":
      return {
        primary: options.gateLabel ? q("review-plan", options.gateLabel) : null,
        more: [...replan, stop],
      };
    case "awaiting_approval":
      return { primary: q("review-plan", "Review plan"), more: [...replan, stop] };
    case "running":
      return { primary: null, more: [q("pause", "Pause"), ...replan, stop] };
    case "paused":
      return { primary: q("resume", "Resume"), more: [...replan, stop] };
    case "awaiting_review":
      return {
        primary: q("accept", "Accept card"),
        more: [q("reject", "Reject…"), stop],
      };
    case "blocked":
      return {
        primary: q("retry", blockedFacts(g).retryLabel),
        more: [q("request-fix", "Request fix…"), followUps, stop],
      };
    case "awaiting_acceptance":
      return {
        primary: q("review-result", "Review result"),
        more: [q("send-back", "Send back…"), ...replan, followUps, dismiss],
      };
    case "complete":
      return {
        primary: null,
        more: [q("send-back", "Send back…"), ...replan, followUps, dismiss],
      };
    case "failed":
      return { primary: null, more: [followUps, dismiss] };
    case "cancelled":
      return { primary: null, more: [dismiss] };
    default:
      return { primary: null, more: [] };
  }
}

// --------------------------------------------------------------- state line

export type RunLineModel = {
  id: string;
  status: GoalView["status"];
  statusLabel: string;
  headline: string;
  reason: string | null;
  caveats: string[];
  progress: { green: number; total: number };
  primary: RunAction | null;
  more: RunAction[];
};

export function lineModel(g: GoalView, options: { gateLabel?: string | null } = {}): RunLineModel {
  const actions = lineActions(g, options);
  const current = currentCardOf(g);
  const facts = blockedFacts(g);
  const final = finalCheckFacts(g);
  const findings = findingsSummaryText(reviewFindings(g));
  let headline: string;
  let reason: string | null = null;
  switch (g.status) {
    case "planning":
      headline = options.gateLabel || "Planning…";
      break;
    case "awaiting_approval":
      headline = "Plan ready to approve";
      break;
    case "running":
      headline = current !== undefined ? `Working on ${current.id}` : "Running";
      reason = current?.title ?? null;
      break;
    case "paused":
      headline = "Paused";
      break;
    case "awaiting_review":
      headline = current !== undefined ? `Card ${current.id} needs review` : "Card review needed";
      reason = current?.title ?? null;
      break;
    case "awaiting_acceptance":
      headline = "Result ready for acceptance";
      reason = (g.acceptance?.reasons ?? []).join(" · ") || null;
      break;
    case "blocked": {
      if (facts.kind === "final_check") {
        headline = final.looksFlaky
          ? "Final check failed — looks flaky"
          : final.timedOut
            ? "Final check timed out"
            : final.failureCountSame > 1
              ? `Final check failed ${final.failureCountSame}x at the same point`
              : "Final check failed";
        reason = final.latestFailure?.summary ?? g.error;
      } else if (facts.kind === "protected_file") {
        headline = "Protected files changed";
        reason = g.error ?? final.latestFailure?.summary ?? null;
      } else if (facts.kind === "unreachable") {
        headline = "Run unreachable";
        reason = g.error;
      } else {
        const card = facts.blockedCards[0];
        headline = card !== undefined ? `Card ${card.id} blocked` : "Blocked";
        reason = card?.lastError ?? g.error;
      }
      break;
    }
    case "complete":
      headline = "Complete";
      break;
    case "failed":
      headline = "Failed";
      reason = g.error;
      break;
    case "cancelled":
      headline = "Cancelled";
      break;
    default:
      headline = statusLabel(g.status);
  }
  const caveats: string[] = [];
  const pushCaveat = (text: string | null | undefined): void => {
    if (text !== null && text !== undefined && text !== "" && !caveats.includes(text)) {
      caveats.push(text);
    }
  };
  if (g.error && g.error !== reason) pushCaveat(g.error);
  if (g.baselineRefreshNotice && g.baselineRefreshNotice.paths.length >= 0) {
    const count = g.baselineRefreshNotice.paths.length;
    pushCaveat(`Protected baseline refreshed (${count} file${count === 1 ? "" : "s"})`);
  }
  if (findings !== null) pushCaveat(findings);
  pushCaveat(g.worktreeNote);
  const escalated = g.cards.reduce(
    (total, card) => total + (card.teamEscalations?.length ?? 0),
    0,
  );
  if (escalated > 0) pushCaveat(`${escalated} escalated`);
  if (g.boardError != null && g.boardError !== "") pushCaveat("Kanvas sync failed");
  return {
    id: g.id,
    status: g.status,
    statusLabel: statusLabel(g.status),
    headline,
    reason: reason === null || reason === "" ? null : reason,
    caveats,
    progress: { green: g.progress.green, total: g.progress.total },
    primary: actions.primary,
    more: actions.more,
  };
}

// -------------------------------------------------------------- run stack

export type RunGroupKind = "blockers" | "needs" | "inflight" | "done";
export type RunGroup = { kind: RunGroupKind; items: GoalView[] };

export const RUN_GROUP_LABEL: Record<RunGroupKind, string> = {
  blockers: "Holding the queue",
  needs: "Needs you",
  inflight: "In flight",
  done: "Finished",
};

export type QueuedEntry = { id: string; objective: string };

export type RunStackModel = {
  groups: RunGroup[];
  queue: { count: number; items: QueuedEntry[]; heldBy: GoalView | null };
  /** One line and nothing queued: no group headings, just the compact line. */
  single: boolean;
};

const needsHuman = (g: GoalView, gateLabel: string | null): boolean =>
  g.status === "awaiting_approval" ||
  g.status === "awaiting_acceptance" ||
  g.status === "awaiting_review" ||
  g.status === "blocked" ||
  g.status === "paused" ||
  (g.status === "planning" && gateLabel !== null && gateLabel !== "");

/** Active runs that currently wait on a human decision (finished and queued runs do not appear). */
export function runsNeedingHuman(
  runs: readonly GoalView[],
  gateLabels: Record<string, string> = {},
): GoalView[] {
  return runs.filter((run) => {
    if (run.status === "queued") return false;
    const gateLabel = run.status === "planning" ? (gateLabels[run.id] ?? null) : null;
    return needsHuman(run, gateLabel);
  });
}

export function stackModel(input: {
  runs: GoalView[];
  focused: GoalView | null;
  queued: QueuedEntry[];
  finished?: GoalView[];
  gateLabels?: Record<string, string | null | undefined>;
}): RunStackModel {
  const labels = input.gateLabels ?? {};
  const active = input.runs.filter(
    (run) => !isTerminalStatus(run.status) && run.status !== "queued",
  );
  const queueCount = Math.max(
    input.queued.length,
    input.runs.filter((run) => run.status === "queued").length,
  );
  const held = queueCount > 0 ? active.filter((run) => holdsQueue(run.status)) : [];
  const heldIds = new Set(held.map((run) => run.id));
  const rest = active.filter((run) => !heldIds.has(run.id));
  const needs = rest.filter((run) => needsHuman(run, labels[run.id] ?? null));
  const needsIds = new Set(needs.map((run) => run.id));
  const inflight = rest.filter((run) => !needsIds.has(run.id));
  const groups: RunGroup[] = [];
  if (held.length > 0) groups.push({ kind: "blockers", items: held });
  if (needs.length > 0) groups.push({ kind: "needs", items: needs });
  if (inflight.length > 0) groups.push({ kind: "inflight", items: inflight });
  const focused = input.focused;
  const done = (input.finished ?? []).filter((run) => isTerminalStatus(run.status));
  if (
    focused !== null &&
    isTerminalStatus(focused.status) &&
    !done.some((run) => run.id === focused.id)
  ) {
    done.push(focused);
  }
  if (done.length > 0) {
    // When the project is idle only the focused (or latest) finished run is worth
    // a permanent line; the rest stay reachable from History.
    const idleSingleDone =
      active.length === 0 && queueCount === 0 && done.length > 1
        ? [done.find((run) => run.id === focused?.id) ?? done[0]]
        : done;
    groups.push({ kind: "done", items: idleSingleDone });
  }
  const total = groups.reduce((count, group) => count + group.items.length, 0);
  return {
    groups,
    queue: { count: queueCount, items: input.queued, heldBy: held[0] ?? null },
    single: total === 1 && queueCount === 0,
  };
}

export function queueNotice(queue: RunStackModel["queue"]): string | null {
  if (queue.count === 0) return null;
  if (queue.heldBy === null) return `${queue.count} queued — ready to start`;
  return `${queue.count} queued — waiting on "${queue.heldBy.objective}" (${statusLabel(queue.heldBy.status)})`;
}

// --------------------------------------------------------------- room facts

export type DetailRow = { label: string; value: string };

export function runDetailRows(g: GoalView): DetailRow[] {
  const created = new Date(g.createdAt).toLocaleString();
  const updated = new Date(g.updatedAt).toLocaleString();
  const plan =
    g.planVersion === null || g.planVersion === undefined
      ? "not submitted"
      : `${g.planVersion.slice(0, 10)} · generation ${g.planGeneration ?? 1}`;
  const git = g.git
    ? `commit ${g.git.policy.commit} · branch ${g.git.policy.branch} · push ${g.git.policy.push}`
    : "off";
  const rows: DetailRow[] = [
    { label: "Run", value: g.id },
    { label: "Origin", value: g.origin?.kind === "thread" ? "Thread run" : "Board goal" },
    { label: "Plan", value: plan },
    { label: "Planning mode", value: g.planningMode ?? "—" },
    { label: "Lane", value: g.lane ?? "full" },
    { label: "Autonomy", value: g.autonomy ?? "auto" },
    { label: "Review policy", value: g.reviewPolicy ?? "commands-only" },
    { label: "Config", value: g.provenance?.config ? provenanceLabel(g.provenance.config) : "default" },
    { label: "Start mode", value: g.startMode ?? "queue" },
    { label: "Git delivery", value: git },
  ];
  if (g.adoptedChain) rows.push({ label: "Adopted chain", value: `${g.adoptedChain.cards.length} existing cards` });
  if (g.autoFollow) {
    rows.push({
      label: "Auto-follow",
      value: `${g.autoFollow.items.length} items · max ${g.autoFollow.maxCards} cards`,
    });
  }
  if (g.autoFollow) {
    rows.push({ label: "Auto-follow parent", value: g.autoFollow.parentRunId });
  }
  if (g.acceptance) {
    const acceptance = [
      g.acceptance.state,
      g.acceptance.comment ?? "",
      g.acceptance.reasons.length > 0 ? `(${g.acceptance.reasons.join("; ")})` : "",
    ]
      .filter((part) => part !== "")
      .join(" — ");
    rows.push({ label: "Acceptance", value: acceptance });
  }
  rows.push({ label: "Created", value: created }, { label: "Updated", value: updated });
  return rows;
}

export function gitNotes(g: GoalView): string[] {
  return g.git?.notes ?? [];
}

export type DeliveryGitFact = {
  disabled: boolean;
  branch: string | null;
  pushed: string | null;
  baseline: string | null;
  commits: { sha: string | null; cardKey: string | null; message: string }[];
};

export type DeliveryFacts = {
  worktreeNote: string | null;
  workspace: { rootPath: string; branch: string; hostId: string | null } | null;
  workspaceState: "none" | "preparing" | "ready" | "failed";
  workspaceError: string | null;
  baseline: string | null;
  git: DeliveryGitFact | null;
  gitNotes: string[];
  boardError: string | null;
};

export function deliveryFacts(g: GoalView): DeliveryFacts {
  const notice = g.baselineRefreshNotice;
  const baseline =
    notice === null || notice === undefined
      ? null
      : `Protected baseline refreshed (${notice.paths.length} file${notice.paths.length === 1 ? "" : "s"})${
          notice.paths.length > 0 ? `: ${notice.paths.join(", ")}` : ""
        } because another Goal changed them`;
  const git =
    g.git === null || g.git === undefined
      ? null
      : {
          disabled: g.git.disabled === true,
          branch: g.git.branch ?? null,
          pushed: g.git.pushed ?? null,
          baseline:
            g.git.baseline === null || g.git.baseline === undefined
              ? null
              : `${g.git.baseline.head === null || g.git.baseline.head === undefined ? "no HEAD" : g.git.baseline.head.slice(0, 12)} · ${g.git.baseline.dirty.length} dirty file${g.git.baseline.dirty.length === 1 ? "" : "s"}`,
          commits: (g.git.commits ?? []).map((commit) => ({
            sha: commit.sha ?? null,
            cardKey: commit.cardKey ?? null,
            message: commit.message,
          })),
        };
  return {
    worktreeNote: g.worktreeNote ?? null,
    workspace:
      g.workspace === undefined || g.workspace === null
        ? null
        : { rootPath: g.workspace.rootPath, branch: g.workspace.branch, hostId: g.workspace.hostId ?? null },
    workspaceState: g.workspaceState ?? (g.workspace ? "ready" : "none"),
    workspaceError: g.workspaceError ?? null,
    baseline,
    git,
    gitNotes: gitNotes(g),
    boardError: g.boardError ?? null,
  };
}

export function cardStatusText(card: GoalCardView): string {
  const status =
    card.status === "green"
      ? "verified"
      : card.status === "awaiting_review"
        ? "needs review"
        : card.status;
  return `${status} · ${card.proof ?? "observed"} proof`;
}

export function cardFindingCount(card: GoalCardView): number {
  return card.review?.backlog?.length ?? 0;
}
