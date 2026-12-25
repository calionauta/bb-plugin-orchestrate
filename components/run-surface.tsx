import { useEffect, useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import type { GoalCardView, GoalView } from "@/lib/goal";
import type { PlanningSession } from "@/lib/planning";
import { planningGateLabel, planningTargetSession } from "@/lib/planning-view";
import {
  blockedFacts,
  cardFindingCount,
  cardStatusText,
  deliveryFacts,
  finalCheckFacts,
  findingCounts,
  goalStatusDotClass,
  groupFindings,
  lineModel,
  reviewFindings,
  runDetailRows,
  stackModel,
  RUN_GROUP_LABEL,
  statusLabel,
  type FindingRow,
  type RunAction,
  type RunActionId,
  type RunLineModel,
} from "@/lib/run-surface";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { cn } from "@/lib/utils";

const POLL_MS = 1500;

/**
 * Waiting-gate labels for every planning run in the project, so the stack can
 * say "Answer 2 planning questions" or "Pick an interface direction" without
 * selecting that run first.
 */
export function usePlanningGateLabels(projectId: string, runs: GoalView[]): Record<string, string> {
  const rpc = useRpc<typeof rpcContract>();
  const planningIds = runs
    .filter((run) => run.status === "planning")
    .map((run) => run.id)
    .sort();
  const key = planningIds.join(",");
  const [labels, setLabels] = useState<Record<string, string>>({});
  useEffect(() => {
    if (projectId === "" || key === "") {
      setLabels({});
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async (): Promise<void> => {
      try {
        const listed = await rpc.call("planning_list", { projectId });
        if (cancelled) return;
        const sessions = listed.sessions as unknown as PlanningSession[];
        const next: Record<string, string> = {};
        for (const id of key.split(",")) {
          const session = planningTargetSession(sessions, id);
          const label = planningGateLabel(session);
          if (label !== null) next[id] = label;
        }
        setLabels((previous) => {
          const previousKeys = Object.keys(previous);
          const nextKeys = Object.keys(next);
          return previousKeys.length === nextKeys.length &&
            nextKeys.every((key) => previous[key] === next[key])
            ? previous
            : next;
        });
      } catch {
        // Keep the last labels; a transient poll error should not blank the stack.
      }
      if (!cancelled) timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [projectId, key, rpc]);
  return labels;
}

const BUSY_ACTION: Partial<Record<RunActionId, { acting: string; label: string }>> = {
  pause: { acting: "pause", label: "Pausing…" },
  resume: { acting: "resume", label: "Resuming…" },
  retry: { acting: "retry", label: "Retrying…" },
  accept: { acting: "accept", label: "Accepting…" },
  replan: { acting: "replan", label: "Re-planning…" },
  stop: { acting: "stop", label: "Stopping…" },
  dismiss: { acting: "clear", label: "Dismissing…" },
};

const isActionBusy = (acting: string | null, id: RunActionId): boolean =>
  BUSY_ACTION[id]?.acting === acting;

const actionButtonLabel = (action: RunAction, acting: string | null): string =>
  isActionBusy(acting, action.id)
    ? (BUSY_ACTION[action.id]?.label ?? action.label)
    : action.label;

const HISTORY_ACTION: RunAction = { id: "history", label: "History" };

function ActionButton({
  action,
  acting,
  disabled,
  onAction,
  run,
  variant = "default",
}: {
  action: RunAction;
  acting: string | null;
  disabled: boolean;
  onAction: (action: RunAction, run: GoalView) => void;
  run: GoalView;
  variant?: "default" | "outline" | "ghost";
}) {
  const busy = isActionBusy(acting, action.id);
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      className="h-7 shrink-0 px-2 text-xs"
      disabled={disabled}
      aria-busy={busy || undefined}
      onClick={() => onAction(action, run)}
    >
      {busy ? <Icon name="Loader" aria-hidden className="size-3.5 animate-spin" /> : null}
      {actionButtonLabel(action, acting)}
    </Button>
  );
}

function RunActionMenu({
  run,
  actions,
  acting,
  onAction,
}: {
  run: GoalView;
  actions: RunAction[];
  acting: string | null;
  onAction: (action: RunAction, run: GoalView) => void;
}) {
  const scopeProps = usePortalScopeProps();
  if (actions.length === 0) return null;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 w-7 shrink-0 p-0"
          aria-label={`More actions for ${run.objective}`}
          disabled={acting !== null}
        >
          <Icon name="MoreHorizontal" aria-hidden className="size-3.5" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          {...scopeProps}
          align="end"
          sideOffset={4}
          className="z-50 min-w-[11rem] overflow-hidden rounded-md border border-border bg-popover p-1 text-xs text-popover-foreground shadow-md"
        >
          {actions.map((action) => (
            <DropdownMenu.Item
              key={action.id}
              disabled={acting !== null}
              onSelect={() => onAction(action, run)}
              className="flex cursor-default select-none items-center rounded px-2 py-1.5 outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-muted data-[highlighted]:text-foreground"
            >
              {action.label}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function RunLineRow({
  run,
  model,
  focused,
  open,
  acting,
  onAction,
  onOpenRoom,
}: {
  run: GoalView;
  model: RunLineModel;
  focused: boolean;
  open: boolean;
  acting: string | null;
  onAction: (action: RunAction, run: GoalView) => void;
  onOpenRoom: (run: GoalView) => void;
}) {
  const detailParts = [model.reason, ...model.caveats].filter(
    (part): part is string => part !== null && part !== "",
  );
  const detailText = detailParts.join(" · ");
  return (
    <li
      className={cn(
        "min-w-0 border-l-2 transition-colors",
        open ? "border-primary bg-primary/[0.04]" : "border-transparent",
      )}
    >
      <div className="flex min-w-0 items-start gap-1 px-2 py-1 md:px-3">
        <button
          type="button"
          onClick={() => onOpenRoom(run)}
          aria-expanded={open}
          aria-controls={open ? "orchestrate-run-room" : undefined}
          aria-current={focused ? "true" : undefined}
          aria-label={`${run.objective} — ${model.headline}${
            model.progress.total > 0
              ? ` — ${model.progress.green} of ${model.progress.total} cards verified`
              : ""
          }. ${open ? "Hide run details." : "Show run details."}`}
          className={cn(
            "group flex min-w-0 flex-1 items-start gap-1.5 rounded-md px-1 py-1 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
            open ? "bg-transparent" : "hover:bg-muted/60",
          )}
          title={open ? "Hide run details" : "Show run details"}
        >
          <Icon
            name={open ? "ChevronDown" : "ChevronRight"}
            aria-hidden
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          />
          <span
            className={cn("mt-1 size-1.5 shrink-0 rounded-full", goalStatusDotClass(run.status))}
            aria-hidden
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {run.objective}
              </span>
              <span className="min-w-0 max-w-[35%] shrink truncate text-muted-foreground">
                {model.headline}
              </span>
              {model.progress.total > 0 ? (
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {model.progress.green}/{model.progress.total}
                </span>
              ) : null}
              <span
                className={cn(
                  "shrink-0 text-[11px] font-medium underline underline-offset-2",
                  open ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
                )}
              >
                {open ? "Hide details" : "Details"}
              </span>
            </span>
            {detailText !== "" ? (
              <span
                className="block min-w-0 truncate text-[11px] leading-4 text-muted-foreground"
                title={detailText}
              >
                {model.reason !== null ? (
                  <span className="font-medium text-foreground/80">{model.reason}</span>
                ) : null}
                {model.reason !== null && model.caveats.length > 0 ? " · " : null}
                {model.caveats.join(" · ")}
              </span>
            ) : null}
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
          {model.primary !== null ? (
            <ActionButton
              action={model.primary}
              acting={acting}
              disabled={acting !== null}
              onAction={onAction}
              run={run}
            />
          ) : null}
          <RunActionMenu
            run={run}
            actions={[...model.more, HISTORY_ACTION]}
            acting={acting}
            onAction={onAction}
          />
        </div>
      </div>
    </li>
  );
}

export function RunStack({
  runs,
  finished = [],
  focused,
  focusedGateLabel,
  queued,
  gateLabels,
  openRunId,
  acting,
  onAction,
  onOpenRoom,
  onCancelQueued,
  onHistory,
}: {
  runs: GoalView[];
  finished?: GoalView[];
  focused: GoalView | null;
  openRunId?: string | null;
  focusedGateLabel: string | null;
  queued: { id: string; objective: string }[];
  gateLabels: Record<string, string>;
  acting: string | null;
  onAction: (action: RunAction, run: GoalView) => void;
  onOpenRoom: (run: GoalView) => void;
  onCancelQueued: (runId: string) => void;
  onHistory: () => void;
}) {
  const mergedLabels: Record<string, string> = {
    ...gateLabels,
    ...(focused !== null && focused.status === "planning" && focusedGateLabel !== null
      ? { [focused.id]: focusedGateLabel }
      : {}),
  };
  const queueItems =
    queued.length > 0
      ? queued
      : runs
          .filter((run) => run.status === "queued")
          .map((run) => ({ id: run.id, objective: run.objective }));
  const stack = stackModel({
    runs,
    focused,
    queued: queueItems,
    finished,
    gateLabels: mergedLabels,
  });
  if (stack.groups.length === 0 && stack.queue.count === 0) return null;
  const focusedModel =
    focused === null
      ? null
      : lineModel(focused, {
          gateLabel: focused.status === "planning" ? (mergedLabels[focused.id] ?? null) : null,
        });
  const renderRow = (run: GoalView) => (
    <RunLineRow
      key={run.id}
      run={run}
      model={lineModel(run, {
        gateLabel: run.status === "planning" ? (mergedLabels[run.id] ?? null) : null,
      })}
      focused={focused?.id === run.id}
      open={openRunId === run.id}
      acting={acting}
      onAction={onAction}
      onOpenRoom={onOpenRoom}
    />
  );
  return (
    <section
      id="orchestrate-run-stack"
      tabIndex={-1}
      aria-label="Runs in this project"
      className="shrink-0 scroll-mt-2 border-b border-border bg-card text-xs focus:outline-none"
    >
      {focusedModel !== null ? (
        <span className="sr-only" role="status">
          {focused!.objective}: {statusLabel(focused!.status)}, {focusedModel.headline},{" "}
          {focusedModel.progress.green} of {focusedModel.progress.total} cards verified
        </span>
      ) : null}
      {stack.single
        ? stack.groups.map((group) => (
            <ul key={group.kind}>{group.items.map(renderRow)}</ul>
          ))
        : stack.groups.map((group) => (
            <div key={group.kind} className="border-b border-border/60 last:border-b-0">
              <h3 className="px-3 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground md:px-4">
                {RUN_GROUP_LABEL[group.kind]}{" "}
                <span className="tabular-nums">({group.items.length})</span>
              </h3>
              <ul>{group.items.map(renderRow)}</ul>
            </div>
          ))}
      {stack.queue.count > 0 ? (
        <div className="border-t border-border/60 px-3 py-1.5 md:px-4">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            <h3 className="font-medium uppercase tracking-wide">
              Queue <span className="tabular-nums">({stack.queue.count})</span>
            </h3>
            <span className="min-w-0">
              {stack.queue.heldBy !== null
                ? `waiting on “${stack.queue.heldBy.objective}” (${statusLabel(stack.queue.heldBy.status)})`
                : "ready to start"}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="ml-auto h-6 px-1.5 text-[11px] text-muted-foreground"
              onClick={onHistory}
            >
              History
            </Button>
          </div>
          {queueItems.length > 0 ? (
            <ul className="mt-1 flex flex-col gap-0.5">
              {queueItems.map((item) => (
                <li key={item.id} className="flex min-w-0 items-center gap-2">
                  <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden />
                  <span
                    className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                    title={item.objective}
                  >
                    {item.objective}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-destructive"
                    aria-label={`Remove queued run: ${item.objective}`}
                    disabled={acting !== null}
                    aria-busy={acting === `cancel:${item.id}` || undefined}
                    onClick={() => onCancelQueued(item.id)}
                  >
                    {acting === `cancel:${item.id}` ? (
                      <Icon name="Loader" aria-hidden className="size-3 animate-spin" />
                    ) : (
                      <Icon name="X" aria-hidden className="size-3" />
                    )}
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

const cardDotClass = (status: string): string =>
  status === "green"
    ? "bg-emerald-500"
    : status === "blocked"
      ? "bg-destructive"
      : status === "running"
        ? "bg-primary"
        : status === "awaiting_review"
          ? "bg-amber-500"
          : "bg-muted-foreground/50";

const copyText = (text: string, label: string): void => {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(`${label} copied`),
    () => toast.error(`Could not copy ${label.toLowerCase()}`),
  );
};

function CardInspector({
  run,
  card,
  onOpenThread,
}: {
  run: GoalView;
  card: GoalCardView;
  onOpenThread: (threadId: string) => void;
}) {
  const review = card.review ?? null;
  const backlog = review?.backlog ?? [];
  const pending = card.pendingReview ?? null;
  const threadId = card.workerThreadId ?? card.threadId ?? null;
  const attemptsLog = card.attemptsLog ?? [];
  return (
    <section
      aria-label={`Evidence for card ${card.id}`}
      className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-card p-3 text-xs"
    >
      <header className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-mono text-[11px] text-muted-foreground">{card.id}</span>
        <h3 className="min-w-0 flex-1 break-words text-xs font-medium text-foreground">
          {card.title}
        </h3>
        <span className="shrink-0 text-muted-foreground">{cardStatusText(card)}</span>
        {card.kind ? (
          <span className="shrink-0 rounded border border-border px-1 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
            {card.kind}
          </span>
        ) : null}
        {threadId !== null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 shrink-0 gap-1 px-1.5 text-[11px]"
            onClick={() => onOpenThread(threadId)}
          >
            <Icon name="ExternalLink" aria-hidden className="size-3" />
            Worker thread
          </Button>
        ) : null}
      </header>
      {card.lastError ? (
        <p className="rounded-md border border-destructive/30 bg-destructive/5 p-1.5 break-words text-destructive">
          {card.lastError}
        </p>
      ) : null}
      <div>
        <span className="font-medium text-foreground">Proof</span>
        <p className="mt-0.5 break-words whitespace-pre-wrap text-muted-foreground">
          {card.evidence && card.evidence.trim() !== "" ? card.evidence : "No proof recorded."}
        </p>
      </div>
      {pending !== null ? (
        <p className="text-muted-foreground">
          Review pending · round {pending.round} · lenses: {pending.lenses.join(", ") || "none"}
        </p>
      ) : null}
      {review !== null ? (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="font-medium text-foreground">Review</span>
            <span
              className={
                review.verdict === "passed"
                  ? "text-emerald-600 dark:text-emerald-400"
                  : review.verdict === "fixed"
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-destructive"
              }
            >
              {review.verdict}
            </span>
            {review.round !== undefined ? (
              <span className="text-muted-foreground">round {review.round}</span>
            ) : null}
            {review.acceptanceFailed === true ? (
              <span className="text-destructive">acceptance failed</span>
            ) : null}
          </div>
          {review.summary !== "" ? (
            <p className="break-words whitespace-pre-wrap text-muted-foreground">{review.summary}</p>
          ) : null}
          {review.lenses.length > 0 ? (
            <ul className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
              {review.lenses.map((lens) => (
                <li key={lens.lens} className="break-words">
                  <span className="font-mono text-foreground/80">{lens.lens}</span> ·{" "}
                  {lens.findings} finding{lens.findings === 1 ? "" : "s"}
                  {lens.blocking !== undefined && lens.blocking > 0
                    ? ` (${lens.blocking} blocking)`
                    : ""}
                  {lens.unverified.length > 0 ? ` · unverified: ${lens.unverified.join(", ")}` : ""}
                </li>
              ))}
            </ul>
          ) : null}
          {review.citations.length > 0 ? (
            <ul className="list-disc pl-4 text-[11px] text-muted-foreground">
              {review.citations.map((citation, index) => (
                <li key={`${card.id}-cite-${index}`} className="break-words">
                  {citation}
                </li>
              ))}
            </ul>
          ) : null}
          {backlog.length > 0 ? (
            <div className="mt-0.5">
              <span className="text-[11px] font-medium text-foreground">
                Findings ({backlog.length})
              </span>
              <ul className="mt-0.5 flex flex-col gap-1">
                {backlog.map((item, index) => (
                  <li key={`${card.id}-finding-${index}`} className="min-w-0 text-[11px]">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                      <span
                        className={cn(
                          "shrink-0 rounded border px-1 text-[10px] uppercase tracking-wide",
                          item.severity === "medium"
                            ? "border-amber-500/50 text-amber-700 dark:text-amber-400"
                            : "border-border text-muted-foreground",
                        )}
                      >
                        {item.severity}
                      </span>
                      <span className="shrink-0 font-mono text-muted-foreground">{item.lens}</span>
                      {item.file ? (
                        <span className="shrink-0 font-mono text-muted-foreground">{item.file}</span>
                      ) : null}
                      <span className="min-w-0 break-words text-foreground">{item.summary}</span>
                    </div>
                    {item.evidence ? (
                      <details className="mt-0.5 text-muted-foreground">
                        <summary className="cursor-pointer select-none">Evidence</summary>
                        <p className="mt-0.5 break-words whitespace-pre-wrap pl-2">
                          {item.evidence}
                        </p>
                      </details>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
      {attemptsLog.length > 0 ? (
        <details className="text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none">
            Attempts ({card.attempts ?? attemptsLog.length})
          </summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {[...attemptsLog].reverse().map((attempt) => (
              <li key={`${attempt.at}-${attempt.attempt}`} className="break-words">
                <span
                  className={
                    attempt.outcome === "passed"
                      ? "text-emerald-600 dark:text-emerald-400"
                      : attempt.outcome === "rejected"
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-destructive"
                  }
                >
                  {attempt.outcome}
                </span>{" "}
                <span>{attempt.stage}</span> · {attempt.role} · {attempt.providerId}/
                {attempt.model} · {(attempt.durationMs / 1000).toFixed(1)}s
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {card.reasoningEscalations && card.reasoningEscalations.length > 0 ? (
        <ul className="flex flex-col gap-0.5 text-[11px] text-amber-700 dark:text-amber-400">
          {card.reasoningEscalations.map((item, index) => (
            <li key={`${card.id}-esc-${index}`} className="break-words">
              Escalated {item.stage}
              {item.lens ? ` (${item.lens})` : ""}: {item.from} → {item.to}
            </li>
          ))}
        </ul>
      ) : null}
      {card.teamEscalations && card.teamEscalations.length > 0 ? (
        <ul className="flex flex-col gap-0.5 text-[11px] text-amber-700 dark:text-amber-400">
          {card.teamEscalations.map((item, index) => (
            <li key={`${card.id}-team-esc-${index}`} className="break-words">
              Team escalation {item.fromStage} → {item.toStage} (attempt {item.attempt})
            </li>
          ))}
        </ul>
      ) : null}
      {run.plan?.criteria && run.plan.criteria.length > 0 && card.proof === "judged" ? (
        <p className="text-[11px] text-muted-foreground">
          Judged card: accepting it records your citation in the review trail.
        </p>
      ) : null}
    </section>
  );
}

function FindingList({
  rows,
  onSelectCard,
}: {
  rows: FindingRow[];
  onSelectCard: (cardId: string) => void;
}) {
  const byFile: { file: string | null; items: FindingRow[] }[] = [];
  for (const row of rows) {
    const last = byFile.at(-1);
    if (last !== undefined && last.file === row.file) last.items.push(row);
    else byFile.push({ file: row.file, items: [row] });
  }
  return (
    <ul className="mt-1 flex flex-col gap-1.5">
      {byFile.map((group) => (
        <li key={group.file ?? "(no file)"} className="flex min-w-0 flex-col gap-0.5">
          <span className="font-mono text-[11px] text-muted-foreground">
            {group.file ?? "(no file)"}
          </span>
          <ul className="flex flex-col gap-1 border-l border-border/60 pl-2">
            {group.items.map((item) => (
              <li key={item.key} className="flex min-w-0 flex-col gap-0.5 text-xs">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <button
                    type="button"
                    onClick={() => onSelectCard(item.cardId)}
                    title={`Show card ${item.cardId}`}
                    className="shrink-0 rounded-sm font-mono text-[11px] text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {item.cardId}
                  </button>
                  <span className="shrink-0 rounded border border-border px-1 text-[10px] uppercase tracking-wide text-muted-foreground">
                    {item.lens}
                  </span>
                  <span className="min-w-0 break-words text-foreground">{item.summary}</span>
                </div>
                {item.evidence ? (
                  <details className="text-[11px] text-muted-foreground">
                    <summary className="cursor-pointer select-none">Evidence</summary>
                    <p className="mt-0.5 break-words whitespace-pre-wrap pl-2">{item.evidence}</p>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function FindingsSection({
  run,
  onSelectCard,
}: {
  run: GoalView;
  onSelectCard: (cardId: string) => void;
}) {
  const rows = reviewFindings(run);
  const counts = findingCounts(rows);
  const [severity, setSeverity] = useState<"all" | "medium" | "low">("all");
  if (counts.total === 0) return null;
  const groups = groupFindings(rows, { severity });
  const chips: { key: "all" | "medium" | "low"; label: string; count: number }[] = [
    { key: "all", label: "All", count: counts.total },
    { key: "medium", label: "Medium", count: counts.medium },
    { key: "low", label: "Low", count: counts.low },
  ];
  return (
    <section aria-label="Review findings" className="border-t border-border px-3 py-3 md:px-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Review findings
        </h3>
        <span className="text-[11px] text-muted-foreground">
          non-blocking backlog · click a card id to inspect it
        </span>
        <div
          role="group"
          aria-label="Filter findings by severity"
          className="ml-auto flex items-center gap-1"
        >
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              aria-pressed={severity === chip.key}
              disabled={chip.count === 0}
              onClick={() => setSeverity(chip.key)}
              className={cn(
                "rounded-md border px-2 py-0.5 text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
                severity === chip.key
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border text-muted-foreground hover:bg-muted/50",
              )}
            >
              {chip.label} <span className="tabular-nums">{chip.count}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="mt-1.5 flex flex-col gap-2">
        {groups.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">
            No findings at this severity.
          </p>
        ) : null}
        {groups.map((group) =>
          severity === "all" && group.severity === "low" ? (
            <details key={group.severity} className="text-xs">
              <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground">
                Low findings <span className="tabular-nums">({group.items.length})</span>
              </summary>
              <FindingList rows={group.items} onSelectCard={onSelectCard} />
            </details>
          ) : (
            <div key={group.severity} className="flex flex-col">
              {severity === "all" ? (
                <span className="text-[11px] font-medium text-muted-foreground">
                  {group.severity === "medium" ? "Medium" : "Low"}{" "}
                  <span className="tabular-nums">({group.items.length})</span>
                </span>
              ) : null}
              <FindingList rows={group.items} onSelectCard={onSelectCard} />
            </div>
          ),
        )}
      </div>
    </section>
  );
}

function FinalCheckSection({
  run,
  onOpenThread,
}: {
  run: GoalView;
  onOpenThread: (threadId: string) => void;
}) {
  const facts = finalCheckFacts(run);
  const blocked = blockedFacts(run);
  const reportEmpty =
    facts.attempts.length === 0 &&
    run.status !== "awaiting_acceptance" &&
    run.status !== "complete" &&
    !(blocked.showFinalCheck && blocked.kind === "final_check");
  if (reportEmpty) return null;
  const latest = facts.latest;
  const labels: string[] = [];
  if (facts.looksFlaky) labels.push("looks flaky");
  if (facts.failureCountSame > 1) labels.push(`failed ${facts.failureCountSame}x at the same point`);
  if (facts.passedBefore) labels.push("passed before");
  if (facts.timedOut) labels.push("timed out");
  return (
    <section aria-label="Final check" className="border-t border-border px-3 py-3 text-xs md:px-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
          Final check
        </h3>
        {facts.attempts.length === 0 ? (
          <span className="text-muted-foreground">not configured</span>
        ) : latest === null ? null : (
          <span
            className={
              latest.ok
                ? "text-emerald-600 dark:text-emerald-400"
                : "font-medium text-destructive"
            }
          >
            {latest.ok ? "passed" : "failed"}
          </span>
        )}
        {latest !== null ? (
          <span className="text-muted-foreground">
            {(latest.durationMs / 1000).toFixed(1)}s
            {latest.exitCode !== null ? ` · exit ${latest.exitCode}` : ""}
          </span>
        ) : null}
        {labels.map((label) => (
          <span
            key={label}
            className="rounded border border-amber-500/50 px-1 py-0.5 text-[10px] text-amber-700 dark:text-amber-400"
          >
            {label}
          </span>
        ))}
        {facts.latestFixThread !== null ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto h-6 gap-1 px-1.5 text-[11px]"
            onClick={() => onOpenThread(facts.latestFixThread!.threadId)}
          >
            <Icon name="ExternalLink" aria-hidden className="size-3" />
            Fix thread
          </Button>
        ) : null}
      </div>
      {facts.attempts.length === 0 ? (
        <p className="mt-1 text-muted-foreground">
          No final check command was configured; per-card verification is the evidence.
        </p>
      ) : latest !== null ? (
        <div className="mt-1 flex flex-col gap-1">
          {latest.command !== null || latest.location !== null ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
              {latest.command !== null ? <code>{latest.command}</code> : null}
              {latest.location !== null ? <code>{latest.location}</code> : null}
              {latest.command !== null ? (
                <button
                  type="button"
                  className="rounded px-1 font-sans text-[11px] text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => copyText(latest.command ?? "", "Command")}
                >
                  Copy command
                </button>
              ) : null}
            </div>
          ) : null}
          <p className="break-words text-muted-foreground">{latest.summary}</p>
          {latest.output.trim() !== "" ? (
            <details className="min-w-0">
              <summary className="cursor-pointer select-none text-muted-foreground">
                Output
              </summary>
              <div className="mt-1">
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                    onClick={() => copyText(latest.output, "Output")}
                  >
                    <Icon name="Copy" aria-hidden className="size-3" />
                    Copy output
                  </Button>
                </div>
                <pre className="max-h-64 overflow-auto rounded-md border border-border bg-background/80 p-2 font-mono text-[11px] break-words whitespace-pre-wrap text-foreground">
                  {latest.output}
                </pre>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
      {facts.attempts.length > 0 ? (
        <details className="mt-1.5 min-w-0">
          <summary className="cursor-pointer select-none text-muted-foreground">
            Attempts ({facts.attempts.length})
          </summary>
          <ul className="mt-1 flex flex-col gap-1 text-[11px]">
            {[...facts.attempts].reverse().map((attempt) => (
              <li
                key={`${attempt.at}-${attempt.summary}`}
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5"
              >
                <span
                  className={
                    attempt.ok
                      ? "text-emerald-600 dark:text-emerald-400"
                      : "text-destructive"
                  }
                >
                  {attempt.ok ? "passed" : "failed"}
                </span>
                <span className="text-muted-foreground">
                  {new Date(attempt.at).toLocaleString()}
                </span>
                <span className="text-muted-foreground">
                  {(attempt.durationMs / 1000).toFixed(1)}s
                </span>
                {attempt.exitCode !== null ? (
                  <span className="text-muted-foreground">exit {attempt.exitCode}</span>
                ) : null}
                <span className="min-w-0 break-words text-muted-foreground">
                  {attempt.command ?? ""} {attempt.summary}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

export function RunRoom({
  run,
  gateLabel,
  acting,
  onAction,
  onOpenPlan,
  onClose,
}: {
  run: GoalView;
  gateLabel: string | null;
  acting: string | null;
  onAction: (action: RunAction, run: GoalView) => void;
  onOpenPlan: (runId: string) => void;
  onClose: () => void;
}) {
  const navigate = useBbNavigate();
  const backRef = useRef<HTMLButtonElement>(null);
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  useEffect(() => {
    setSelectedCardId(null);
  }, [run.id]);
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);
  const model = lineModel(run, {
    gateLabel: run.status === "planning" ? gateLabel : null,
  });
  const current = run.cards.find((card) => card.status === "running" || card.status === "awaiting_review");
  const selectedCard =
    run.cards.find((card) => card.id === selectedCardId) ??
    current ??
    run.cards.find((card) => card.status === "blocked") ??
    run.cards[0] ??
    null;
  const facts = finalCheckFacts(run);
  const delivery = deliveryFacts(run);
  const rows = runDetailRows(run);
  const stripTitle =
    model.primary !== null
      ? model.headline
      : run.status === "complete"
        ? "Nothing needs you"
        : run.status === "running" || run.status === "planning"
          ? `Nothing needs you — ${model.headline}`
          : model.headline;
  const extraError =
    run.error !== null && run.error !== "" && run.error !== model.reason ? run.error : null;
  const hasGitDelivery =
    delivery.git !== null &&
    (delivery.git.disabled ||
      delivery.git.branch !== null ||
      delivery.git.pushed !== null ||
      delivery.git.baseline !== null ||
      delivery.git.commits.length > 0);
  const showDelivery =
    delivery.worktreeNote !== null ||
    delivery.baseline !== null ||
    hasGitDelivery ||
    delivery.gitNotes.length > 0 ||
    delivery.boardError !== null;
  const roomActions = [...model.more, HISTORY_ACTION];
  const openThread = (threadId: string) => navigate.toThread(threadId, { split: true });
  return (
    <div
      id="orchestrate-run-room"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      role="region"
      aria-label={`Run room: ${run.objective}`}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-card px-3 py-1.5 text-xs md:px-4">
        <Button
          ref={backRef}
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 gap-1 px-1.5 text-xs"
          onClick={onClose}
        >
          <Icon name="ChevronDown" aria-hidden className="size-3.5 rotate-90" />
          Back
        </Button>
        <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-primary">
          Run room
        </span>
        <span
          className={cn("size-1.5 shrink-0 rounded-full", goalStatusDotClass(run.status))}
          aria-hidden
        />
        <h2 className="min-w-0 truncate text-xs font-medium text-foreground" title={run.objective}>
          {run.objective}
        </h2>
        <span className="shrink-0 text-muted-foreground">{model.headline}</span>
        {model.progress.total > 0 ? (
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {model.progress.green}/{model.progress.total}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-muted/20 px-3 py-1.5 text-xs md:px-4">
        <span className="font-medium text-foreground">{stripTitle}</span>
        {model.reason !== null ? (
          <span className="min-w-0 break-words text-muted-foreground">{model.reason}</span>
        ) : null}
        {model.primary !== null ? (
          <ActionButton
            action={model.primary}
            acting={acting}
            disabled={acting !== null}
            onAction={onAction}
            run={run}
          />
        ) : null}
        {roomActions.length > 0 ? (
          <RunActionMenu
            run={run}
            actions={roomActions}
            acting={acting}
            onAction={onAction}
          />
        ) : null}
      </div>
      {extraError !== null ? (
        <p
          role="alert"
          className="shrink-0 border-b border-border bg-destructive/5 px-3 py-1 text-xs break-words text-destructive md:px-4"
        >
          {extraError}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {run.cards.length === 0 ? (
          <div className="flex flex-col items-start gap-2 p-3 text-xs text-muted-foreground md:p-4">
            <p>
              No cards yet.{" "}
              {run.status === "planning"
                ? "The plan is still being prepared — open the plan to check progress or answer gates."
                : "The plan has not been submitted yet."}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => onOpenPlan(run.id)}
            >
              <Icon name="FileText" aria-hidden className="size-3.5" />
              Open plan
            </Button>
          </div>
        ) : (
        <div className="grid min-h-0 gap-3 p-3 md:p-4 lg:grid-cols-[minmax(220px,320px)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-1.5">
            <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Cards <span className="tabular-nums">({run.cards.length})</span>
            </h3>
            {run.cards.length === 0 ? (
              <p className="text-xs text-muted-foreground">No cards yet.</p>
            ) : (
              <ul className="flex flex-col gap-1" aria-label="Cards">
                {run.cards.map((card) => {
                  const selected = selectedCard?.id === card.id;
                  const findings = cardFindingCount(card);
                  return (
                    <li key={card.id} className="min-w-0">
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setSelectedCardId(card.id)}
                        className={cn(
                          "flex w-full min-w-0 flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                          selected
                            ? "border-primary bg-background shadow-sm"
                            : "border-transparent hover:bg-muted/40",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              cardDotClass(card.status),
                            )}
                            aria-hidden
                          />
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                            {card.id}
                          </span>
                          <span
                            className="min-w-0 flex-1 truncate font-medium text-foreground"
                            title={card.title}
                          >
                            {card.title}
                          </span>
                        </span>
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pl-3 text-[11px] text-muted-foreground">
                          <span>{cardStatusText(card)}</span>
                          {card.lastError ? (
                            <span
                              className="min-w-0 truncate text-destructive"
                              title={card.lastError}
                            >
                              {card.lastError}
                            </span>
                          ) : null}
                          {findings > 0 ? (
                            <span className="tabular-nums">
                              {findings} finding{findings === 1 ? "" : "s"}
                            </span>
                          ) : null}
                          {card.teamEscalations && card.teamEscalations.length > 0 ? (
                            <span className="text-amber-700 dark:text-amber-400">
                              escalated ×{card.teamEscalations.length}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="min-w-0">
            {selectedCard !== null ? (
              <CardInspector run={run} card={selectedCard} onOpenThread={openThread} />
            ) : null}
          </div>
        </div>
        )}
        <FindingsSection key={run.id} run={run} onSelectCard={setSelectedCardId} />
        <FinalCheckSection run={run} onOpenThread={openThread} />
        {showDelivery ? (
          <section aria-label="Delivery" className="border-t border-border px-3 py-3 text-xs md:px-4">
            <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Delivery
            </h3>
            <div className="mt-1 flex flex-col gap-1">
              {delivery.worktreeNote !== null ? (
                <p className="break-words text-amber-700 dark:text-amber-400">
                  {delivery.worktreeNote}
                </p>
              ) : null}
              {delivery.baseline !== null ? (
                <p className="break-words text-muted-foreground">{delivery.baseline}</p>
              ) : null}
              {hasGitDelivery && delivery.git !== null ? (
                <div className="flex flex-col gap-0.5 text-muted-foreground">
                  {delivery.git.disabled ? (
                    <p className="break-words text-amber-700 dark:text-amber-400">
                      Git delivery is disabled for this run: another active Goal/Run in this project
                      owns Git delivery.
                    </p>
                  ) : null}
                  {delivery.git.branch !== null || delivery.git.pushed !== null ? (
                    <p className="break-words">
                      {delivery.git.branch !== null ? (
                        <>
                          Branch <code className="font-mono text-foreground">{delivery.git.branch}</code>
                        </>
                      ) : null}
                      {delivery.git.branch !== null && delivery.git.pushed !== null ? " · " : null}
                      {delivery.git.pushed !== null ? `pushed: ${delivery.git.pushed}` : null}
                    </p>
                  ) : null}
                  {delivery.git.baseline !== null ? (
                    <p className="break-words">Baseline {delivery.git.baseline}</p>
                  ) : null}
                  {delivery.git.commits.length > 0 ? (
                    <ul className="flex flex-col gap-0.5">
                      {[...delivery.git.commits].reverse().map((commit, index) => (
                        <li key={`${commit.sha ?? "none"}-${index}`} className="break-words">
                          <code className="font-mono text-foreground">
                            {commit.sha === null ? "uncommitted" : commit.sha.slice(0, 8)}
                          </code>
                          {commit.cardKey !== null ? ` · ${commit.cardKey}` : ""} · {commit.message}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              {delivery.gitNotes.map((note, index) => (
                <p key={`git-note-${index}`} className="flex items-start gap-1.5 text-muted-foreground">
                  <Icon name="Info" aria-hidden className="mt-0.5 size-3 shrink-0" />
                  <span className="min-w-0 break-words">{note}</span>
                </p>
              ))}
              {delivery.boardError !== null ? (
                <p role="alert" className="break-words text-destructive">
                  Kanvas sync failed: {delivery.boardError}
                </p>
              ) : null}
            </div>
          </section>
        ) : null}
        <details className="border-t border-border px-3 py-3 text-xs md:px-4">
          <summary className="cursor-pointer select-none text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Run details
          </summary>
          <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_minmax(0,1fr)]">
            {rows.map((row) => (
              <div key={row.label} className="contents">
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className="min-w-0 font-mono text-[11px] break-words text-foreground">
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
          {run.doneWhen !== "" ? (
            <p className="mt-2 break-words text-muted-foreground">
              <span className="text-foreground">Done when:</span> {run.doneWhen}
            </p>
          ) : null}
          {run.definitionOfDone !== "" ? (
            <p className="mt-1 break-words text-muted-foreground">
              <span className="text-foreground">Definition of done:</span> {run.definitionOfDone}
            </p>
          ) : null}
          {run.limits !== "" ? (
            <p className="mt-1 break-words text-muted-foreground">
              <span className="text-foreground">Limits:</span> {run.limits}
            </p>
          ) : null}
          {run.planInput !== "" ? (
            <p className="mt-1 break-words text-muted-foreground">
              <span className="text-foreground">Plan input:</span> {run.planInput}
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => onOpenPlan(run.id)}
            >
              <Icon name="FileText" aria-hidden className="size-3.5" />
              Open plan
            </Button>
            {run.planVersion !== null && run.planVersion !== undefined ? (
              <span className="font-mono text-[11px] text-muted-foreground">
                plan {run.planVersion.slice(0, 10)} · gen {run.planGeneration ?? 1}
              </span>
            ) : null}
          </div>
        </details>
      </div>
    </div>
  );
}

