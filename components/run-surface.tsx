import { useEffect, useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import type { GoalCardView, GoalView } from "@/lib/goal";
import type { PlanningSession } from "@/lib/planning";
import { planningGateLabel, planningTargetSession } from "@/lib/planning-view";
import {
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
  runsNeedingHuman,
  stackModel,
  RUN_GROUP_LABEL,
  statusLabel,
  type FindingRow,
  type RunAction,
  type RunActionId,
  type RunLineModel,
} from "@/lib/run-surface";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { cn } from "@/lib/utils";

const POLL_MS = 1500;

/**
 * Waiting-gate labels for every planning run in the project, so the stack can
 * point to the question-host thread (or the interface direction to pick) without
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
  className,
}: {
  action: RunAction;
  acting: string | null;
  disabled: boolean;
  onAction: (action: RunAction, run: GoalView) => void;
  run: GoalView;
  variant?: "default" | "outline" | "ghost";
  className?: string;
}) {
  const busy = isActionBusy(acting, action.id);
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      className={cn("h-7 shrink-0 px-2 text-xs", className)}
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
  triggerClassName = "h-7 w-7",
}: {
  run: GoalView;
  actions: RunAction[];
  acting: string | null;
  onAction: (action: RunAction, run: GoalView) => void;
  triggerClassName?: string;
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
          className={cn("shrink-0 p-0", triggerClassName)}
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
          className="z-50 min-w-[12rem] overflow-hidden rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md"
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
      <div className="flex min-w-0 items-start gap-1 px-2 py-1.5 md:px-3">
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
            "group flex min-w-0 flex-1 items-start gap-2 rounded-md px-1.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
            open ? "bg-transparent" : "hover:bg-muted/60",
          )}
          title={open ? "Hide run details" : "Show run details"}
        >
          <Icon
            name={open ? "ChevronDown" : "ChevronRight"}
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <span
            className={cn("mt-1.5 size-2 shrink-0 rounded-full", goalStatusDotClass(run.status))}
            aria-hidden
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {run.objective}
              </span>
              <span className="min-w-0 max-w-[32%] shrink truncate text-xs text-muted-foreground">
                {model.headline}
              </span>
              {model.progress.total > 0 ? (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {model.progress.green}/{model.progress.total}
                </span>
              ) : null}
              <span
                className={cn(
                  "shrink-0 text-xs font-medium underline underline-offset-2",
                  open ? "text-primary" : "text-muted-foreground group-hover:text-foreground",
                )}
              >
                {open ? "Hide details" : "Details"}
              </span>
            </span>
            {detailText !== "" ? (
              <span
                className="block min-w-0 truncate text-xs leading-5 text-muted-foreground"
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
  needsOnly = false,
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
  /** Compact Board bar: only runs waiting on a human decision (plus the queue), no groups or finished. */
  needsOnly?: boolean;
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
  const queueSection =
    stack.queue.count > 0 ? (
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
                  className="h-6 shrink-0 px-1.5 text-[11px] text-muted-foreground"
                  disabled={acting !== null}
                  aria-busy={acting === `cancel:${item.id}` || undefined}
                  onClick={() => onCancelQueued(item.id)}
                  aria-label={`Remove queued run ${item.objective}`}
                >
                  {acting === `cancel:${item.id}` ? (
                    <Icon name="Loader" aria-hidden className="size-3.5 animate-spin" />
                  ) : (
                    "Remove"
                  )}
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    ) : null;
  if (needsOnly) {
    const needsRuns = runsNeedingHuman(runs, mergedLabels);
    if (needsRuns.length === 0 && stack.queue.count === 0) return null;
    return (
      <section
        id="orchestrate-run-stack"
        tabIndex={-1}
        aria-label={needsRuns.length > 0 ? "Runs needing you" : "Queued runs"}
        className="shrink-0 scroll-mt-2 border-b border-border bg-card focus:outline-none"
      >
        {needsRuns.length > 0 ? (
          <ul className="divide-y divide-border/60">{needsRuns.map(renderRow)}</ul>
        ) : null}
        {queueSection}
      </section>
    );
  }
  if (stack.groups.length === 0 && stack.queue.count === 0) return null;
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
      {queueSection}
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

const FOCUS_RING =
  "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0";
const TAB_TRIGGER_CLASS = cn(
  "h-auto gap-1.5 whitespace-nowrap rounded-none border-0 border-b-2 border-transparent bg-transparent px-0.5 py-2.5 text-sm font-medium text-muted-foreground shadow-none transition-colors hover:text-foreground data-[state=active]:border-primary data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none",
  FOCUS_RING,
);
const TAB_COUNT_CLASS =
  "rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground";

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
      className="flex min-w-0 flex-col gap-5 p-4 sm:p-5"
    >
      <header className="flex min-w-0 flex-col gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
            {card.id}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground">
            <span className={cn("size-1.5 rounded-full", cardDotClass(card.status))} aria-hidden />
            {cardStatusText(card)}
          </span>
          {card.kind ? (
            <span className="rounded-full border border-border px-2 py-0.5 text-[11px] uppercase tracking-wide text-muted-foreground">
              {card.kind}
            </span>
          ) : null}
          {threadId !== null ? (
            <div className="ml-auto flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 gap-1.5 px-2 text-xs"
                onClick={() => onOpenThread(threadId)}
              >
                <Icon name="ExternalLink" aria-hidden className="size-3.5" />
                Worker thread
              </Button>
            </div>
          ) : null}
        </div>
        <h3 className="break-words text-base font-semibold leading-snug text-foreground">
          {card.title}
        </h3>
      </header>

      {card.lastError ? (
        <p
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm leading-relaxed break-words text-destructive"
        >
          {card.lastError}
        </p>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Proof
        </h4>
        <div className="rounded-lg border border-border bg-muted/20 p-3 text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
          {card.evidence && card.evidence.trim() !== "" ? (
            card.evidence
          ) : (
            <span className="text-muted-foreground">No proof recorded.</span>
          )}
        </div>
      </div>

      {pending !== null ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2.5 text-sm text-amber-800 dark:text-amber-300">
          Review pending · round {pending.round} · lenses: {pending.lenses.join(", ") || "none"}
        </div>
      ) : null}

      {review !== null ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Review
            </h4>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs font-medium",
                review.verdict === "passed"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                  : review.verdict === "fixed"
                    ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                    : "border-destructive/30 bg-destructive/10 text-destructive",
              )}
            >
              {review.verdict}
            </span>
            {review.round !== undefined ? (
              <span className="text-xs text-muted-foreground">round {review.round}</span>
            ) : null}
            {review.acceptanceFailed === true ? (
              <span className="rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
                acceptance failed
              </span>
            ) : null}
          </div>

          {review.summary !== "" ? (
            <p className="text-sm leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
              {review.summary}
            </p>
          ) : null}

          {review.lenses.length > 0 ? (
            <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
              {review.lenses.map((lens) => (
                <li key={lens.lens} className="flex flex-wrap items-baseline gap-x-2 break-words">
                  <span className="font-mono text-foreground/80">{lens.lens}</span>
                  <span>
                    {lens.findings} finding{lens.findings === 1 ? "" : "s"}
                    {lens.blocking !== undefined && lens.blocking > 0
                      ? ` (${lens.blocking} blocking)`
                      : ""}
                  </span>
                  {lens.unverified.length > 0 ? (
                    <span>· unverified: {lens.unverified.join(", ")}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}

          {review.citations.length > 0 ? (
            <div>
              <h5 className="text-xs font-medium text-foreground">Citations</h5>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs leading-relaxed text-muted-foreground">
                {review.citations.map((citation, index) => (
                  <li key={`${card.id}-cite-${index}`} className="break-words">
                    {citation}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {backlog.length > 0 ? (
            <div className="flex flex-col gap-2">
              <h5 className="text-xs font-semibold text-foreground">
                Findings <span className="font-normal text-muted-foreground">({backlog.length})</span>
              </h5>
              <ul className="flex flex-col gap-2">
                {backlog.map((item, index) => (
                  <li
                    key={`${card.id}-finding-${index}`}
                    className="rounded-lg border border-border bg-background p-3"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide",
                          item.severity === "medium"
                            ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                            : "border-border bg-muted/40 text-muted-foreground",
                        )}
                      >
                        {item.severity}
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">{item.lens}</span>
                      {item.file ? (
                        <span className="min-w-0 font-mono text-xs break-all text-muted-foreground">
                          {item.file}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-2 text-sm leading-relaxed break-words text-foreground">
                      {item.summary}
                    </p>
                    {item.evidence ? (
                      <details className="mt-2 text-xs text-muted-foreground">
                        <summary className={cn("cursor-pointer select-none py-0.5 font-medium", FOCUS_RING)}>
                          Show evidence
                        </summary>
                        <p className="mt-1.5 rounded-md border border-border bg-muted/20 p-2.5 leading-relaxed break-words whitespace-pre-wrap">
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

      {attemptsLog.length > 0 || card.attempts > 0 ? (
        <details className="rounded-lg border border-border bg-card">
          <summary
            className={cn(
              "cursor-pointer select-none rounded-lg px-3 py-2.5 text-sm font-medium text-foreground",
              FOCUS_RING,
            )}
          >
            Attempts{" "}
            <span className="font-normal text-muted-foreground">
              ({attemptsLog.length > 0 ? attemptsLog.length : card.attempts})
            </span>
          </summary>
          <div className="border-t border-border px-3 py-2.5">
            {attemptsLog.length > 0 ? (
              <ul className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                {[...attemptsLog].reverse().map((attempt, index) => (
                  <li
                    key={`${attempt.at}-${attempt.attempt}-${index}`}
                    className="break-words leading-relaxed"
                  >
                    <span
                      className={cn(
                        "font-medium",
                        attempt.outcome === "passed"
                          ? "text-emerald-600 dark:text-emerald-400"
                          : attempt.outcome === "rejected"
                            ? "text-amber-600 dark:text-amber-400"
                            : "text-destructive",
                      )}
                    >
                      {attempt.outcome}
                    </span>{" "}
                    <span>{attempt.stage}</span> · {attempt.role} · {attempt.providerId}/
                    {attempt.model} · {(attempt.durationMs / 1000).toFixed(1)}s
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">No attempt details recorded.</p>
            )}
          </div>
        </details>
      ) : null}

      {card.reasoningEscalations && card.reasoningEscalations.length > 0 ? (
        <ul className="flex flex-col gap-1 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2.5 text-xs text-amber-800 dark:text-amber-300">
          {card.reasoningEscalations.map((item, index) => (
            <li key={`${card.id}-esc-${index}`} className="break-words">
              Escalated {item.stage}
              {item.lens ? ` (${item.lens})` : ""}: {item.from} → {item.to}
            </li>
          ))}
        </ul>
      ) : null}
      {card.teamEscalations && card.teamEscalations.length > 0 ? (
        <ul className="flex flex-col gap-1 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2.5 text-xs text-amber-800 dark:text-amber-300">
          {card.teamEscalations.map((item, index) => (
            <li key={`${card.id}-team-esc-${index}`} className="break-words">
              Team escalation {item.fromStage} → {item.toStage} (attempt {item.attempt})
            </li>
          ))}
        </ul>
      ) : null}

      {run.plan?.criteria && run.plan.criteria.length > 0 && card.proof === "judged" ? (
        <p className="flex items-start gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
          <Icon name="Info" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Judged card: accepting it records your citation in the review trail.
          </span>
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
    <ul className="flex flex-col gap-3">
      {byFile.map((group, groupIndex) => (
        <li
          key={`${group.file ?? "no-file"}-${groupIndex}`}
          className="flex min-w-0 flex-col gap-1.5"
        >
          <span className="font-mono text-xs break-all text-muted-foreground">
            {group.file ?? "(no file)"}
          </span>
          <ul className="flex flex-col gap-2">
            {group.items.map((item) => (
              <li key={item.key} className="rounded-lg border border-border bg-card p-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectCard(item.cardId)}
                    title={`Show card ${item.cardId}`}
                    className={cn(
                      "shrink-0 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground transition-colors hover:bg-muted",
                      FOCUS_RING,
                    )}
                  >
                    {item.cardId}
                  </button>
                  <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
                    {item.lens}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                    title={item.cardTitle}
                  >
                    {item.cardTitle}
                  </span>
                </div>
                <p className="mt-2 text-sm leading-relaxed break-words text-foreground">
                  {item.summary}
                </p>
                {item.evidence ? (
                  <details className="mt-2 text-xs text-muted-foreground">
                    <summary className={cn("cursor-pointer select-none py-0.5 font-medium", FOCUS_RING)}>
                      Show evidence
                    </summary>
                    <p className="mt-1.5 rounded-md border border-border bg-muted/20 p-2.5 leading-relaxed break-words whitespace-pre-wrap">
                      {item.evidence}
                    </p>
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
    <section aria-label="Review findings" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h3 className="text-base font-semibold text-foreground">Review backlog</h3>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            Non-blocking findings from review focus lenses. Select a card ID to inspect that card.
          </p>
        </div>
        <div
          role="group"
          aria-label="Filter findings by severity"
          className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-muted/30 p-0.5"
        >
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              aria-pressed={severity === chip.key}
              disabled={chip.count === 0}
              onClick={() => setSeverity(chip.key)}
              className={cn(
                "rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-40",
                severity === chip.key
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
                FOCUS_RING,
              )}
            >
              {chip.label} <span className="tabular-nums">{chip.count}</span>
            </button>
          ))}
        </div>
      </div>
      {groups.length === 0 ? (
        <p className="rounded-xl border border-border bg-card px-4 py-6 text-center text-sm text-muted-foreground">
          No findings at this severity.
        </p>
      ) : null}
      {groups.map((group) =>
        severity === "all" && group.severity === "low" ? (
          <details key={group.severity} className="rounded-xl border border-border bg-card">
            <summary
              className={cn(
                "flex cursor-pointer select-none items-center justify-between gap-2 rounded-xl px-4 py-3 text-sm font-medium text-foreground",
                FOCUS_RING,
              )}
            >
              <span>Low findings</span>
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                {group.items.length}
              </span>
            </summary>
            <div className="border-t border-border p-3">
              <FindingList rows={group.items} onSelectCard={onSelectCard} />
            </div>
          </details>
        ) : (
          <div key={group.severity} className="flex flex-col gap-2">
            {severity === "all" ? (
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {group.severity === "medium" ? "Medium" : "Low"} · {group.items.length}
              </h4>
            ) : null}
            <FindingList rows={group.items} onSelectCard={onSelectCard} />
          </div>
        ),
      )}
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
  const latest = facts.latest;
  const labels: string[] = [];
  if (facts.looksFlaky) labels.push("looks flaky");
  if (facts.failureCountSame > 1) labels.push(`failed ${facts.failureCountSame}x at the same point`);
  if (facts.passedBefore) labels.push("passed before");
  if (facts.timedOut) labels.push("timed out");
  if (facts.attempts.length === 0) {
    return (
      <section aria-label="Final check">
        <div className="flex items-start gap-3 rounded-xl border border-border bg-card p-4">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <Icon name="Info" aria-hidden className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-foreground">No final check configured</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
              No final check command was configured; per-card verification is the evidence.
            </p>
          </div>
        </div>
      </section>
    );
  }
  if (latest === null) return null;
  return (
    <section aria-label="Final check" className="flex flex-col gap-4">
      <div
        className={cn(
          "rounded-xl border p-4",
          latest.ok
            ? "border-emerald-500/30 bg-emerald-500/[0.06]"
            : "border-destructive/30 bg-destructive/[0.05]",
        )}
      >
        <div className="flex flex-wrap items-start gap-3">
          <span
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full",
              latest.ok
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                : "bg-destructive/10 text-destructive",
            )}
          >
            <Icon name={latest.ok ? "CircleCheck" : "AlertCircle"} aria-hidden className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3
                className={cn(
                  "text-sm font-semibold",
                  latest.ok ? "text-foreground" : "text-destructive",
                )}
              >
                {latest.ok ? "Final check passed" : "Final check failed"}
              </h3>
              <span className="text-xs text-muted-foreground">
                {(latest.durationMs / 1000).toFixed(1)}s
                {latest.exitCode !== null ? ` · exit ${latest.exitCode}` : ""}
              </span>
              {labels.map((label) => (
                <span
                  key={label}
                  className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-400"
                >
                  {label}
                </span>
              ))}
            </div>
            {latest.command !== null || latest.location !== null ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border/70 bg-background/70 px-2.5 py-1.5 font-mono text-xs text-foreground">
                {latest.command !== null ? <code className="break-all">{latest.command}</code> : null}
                {latest.location !== null ? (
                  <code className="break-all text-muted-foreground">{latest.location}</code>
                ) : null}
                {latest.command !== null ? (
                  <button
                    type="button"
                    className={cn(
                      "ml-auto shrink-0 font-sans text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
                      FOCUS_RING,
                    )}
                    onClick={() => copyText(latest.command ?? "", "Command")}
                  >
                    Copy command
                  </button>
                ) : null}
              </div>
            ) : null}
            {latest.summary !== "" ? (
              <p className="mt-2.5 text-sm leading-relaxed break-words text-muted-foreground">
                {latest.summary}
              </p>
            ) : null}
          </div>
          {facts.latestFixThread !== null ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
              onClick={() => onOpenThread(facts.latestFixThread!.threadId)}
            >
              <Icon name="ExternalLink" aria-hidden className="size-3.5" />
              Fix thread
            </Button>
          ) : null}
        </div>
        {latest.output.trim() !== "" ? (
          <details className="mt-3 rounded-lg border border-border/70 bg-background/70">
            <summary
              className={cn(
                "cursor-pointer select-none px-3 py-2 text-xs font-medium text-foreground",
                FOCUS_RING,
              )}
            >
              Output
            </summary>
            <div className="border-t border-border/70 p-2.5">
              <div className="mb-1.5 flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => copyText(latest.output, "Output")}
                >
                  <Icon name="Copy" aria-hidden className="size-3.5" />
                  Copy output
                </Button>
              </div>
              <pre className="max-h-72 overflow-auto rounded-md border border-border bg-muted/20 p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">
                {latest.output}
              </pre>
            </div>
          </details>
        ) : null}
      </div>

      <details className="rounded-xl border border-border bg-card">
        <summary
          className={cn(
            "flex cursor-pointer select-none items-center justify-between gap-2 rounded-xl px-4 py-3 text-sm font-medium text-foreground",
            FOCUS_RING,
          )}
        >
          <span>Attempts</span>
          <span className="text-xs font-normal tabular-nums text-muted-foreground">
            {facts.attempts.length}
          </span>
        </summary>
        <ul className="divide-y divide-border border-t border-border">
          {[...facts.attempts].reverse().map((attempt, index) => (
            <li
              key={`${attempt.at}-${attempt.summary}-${index}`}
              className="px-4 py-3 text-xs"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-medium",
                    attempt.ok
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                      : "border-destructive/30 bg-destructive/10 text-destructive",
                  )}
                >
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      attempt.ok ? "bg-emerald-500" : "bg-destructive",
                    )}
                    aria-hidden
                  />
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
              </div>
              {attempt.command !== null || attempt.summary !== "" ? (
                <p className="mt-1.5 leading-relaxed break-words text-muted-foreground">
                  {attempt.command !== null ? (
                    <code className="font-mono text-foreground/80">{attempt.command}</code>
                  ) : null}
                  {attempt.command !== null && attempt.summary !== "" ? " · " : null}
                  {attempt.summary}
                </p>
              ) : null}
              {attempt.output.trim() !== "" ? (
                <details className="mt-1.5 rounded-lg border border-border bg-background">
                  <summary className={cn("cursor-pointer select-none px-2.5 py-1.5", FOCUS_RING)}>
                    Output
                  </summary>
                  <div className="border-t border-border p-2.5">
                    <div className="mb-1.5 flex justify-end">
                      <button
                        type="button"
                        className={cn(
                          "rounded px-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
                          FOCUS_RING,
                        )}
                        onClick={() => copyText(attempt.output, "Output")}
                      >
                        Copy output
                      </button>
                    </div>
                    <pre className="max-h-56 overflow-auto rounded-md border border-border bg-muted/20 p-2.5 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">
                      {attempt.output}
                    </pre>
                  </div>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

function DeliverySection({ run }: { run: GoalView }) {
  const delivery = deliveryFacts(run);
  const hasGitDelivery =
    delivery.git !== null &&
    (delivery.git.disabled ||
      delivery.git.branch !== null ||
      delivery.git.pushed !== null ||
      delivery.git.baseline !== null ||
      delivery.git.commits.length > 0);
  return (
    <section aria-label="Delivery" className="flex flex-col gap-3 text-sm">
      {delivery.workspaceState === "preparing" ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card p-3.5 text-muted-foreground">
          <Icon name="Info" aria-hidden className="mt-0.5 size-4 shrink-0" />
          <p className="min-w-0 leading-relaxed">Preparing worktree…</p>
        </div>
      ) : null}
      {delivery.workspaceState === "failed" ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3.5 text-amber-800 dark:text-amber-300">
          <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0">
            <p className="font-medium">Workspace unavailable</p>
            <p className="mt-0.5 leading-relaxed break-words">
              {delivery.workspaceError ?? "Could not prepare the Goal worktree."}
            </p>
          </div>
        </div>
      ) : null}
      {delivery.workspaceState === "ready" && delivery.workspace !== null ? (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
          <h3 className="text-sm font-semibold text-foreground">Workspace</h3>
          <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_minmax(0,1fr)]">
            <dt className="text-xs font-medium text-muted-foreground">Branch</dt>
            <dd className="min-w-0 font-mono text-xs break-all text-foreground">
              {delivery.workspace.branch === "" ? "detached" : delivery.workspace.branch}
            </dd>
            <dt className="text-xs font-medium text-muted-foreground">Path</dt>
            <dd className="min-w-0 font-mono text-xs break-all text-foreground" title={delivery.workspace.rootPath}>
              {delivery.workspace.rootPath}
            </dd>
          </dl>
        </div>
      ) : null}
      {delivery.worktreeNote !== null ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3.5 text-amber-800 dark:text-amber-300">
          <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0">
            <p className="font-medium">Working tree</p>
            <p className="mt-0.5 leading-relaxed break-words">{delivery.worktreeNote}</p>
          </div>
        </div>
      ) : null}
      {delivery.baseline !== null ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card p-3.5 text-muted-foreground">
          <Icon name="Info" aria-hidden className="mt-0.5 size-4 shrink-0" />
          <p className="min-w-0 leading-relaxed break-words">{delivery.baseline}</p>
        </div>
      ) : null}
      {hasGitDelivery && delivery.git !== null ? (
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
          <h3 className="text-sm font-semibold text-foreground">Git delivery</h3>
          {delivery.git.disabled ? (
            <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2.5 text-amber-800 dark:text-amber-300">
              <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                Git delivery is disabled for this run: another active Goal/Run in this project owns
                Git delivery.
              </span>
            </p>
          ) : null}
          {delivery.git.branch !== null ||
          delivery.git.pushed !== null ||
          delivery.git.baseline !== null ? (
            <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_minmax(0,1fr)]">
              {delivery.git.branch !== null ? (
                <>
                  <dt className="text-xs font-medium text-muted-foreground">Branch</dt>
                  <dd className="min-w-0 font-mono text-xs break-all text-foreground">
                    {delivery.git.branch}
                  </dd>
                </>
              ) : null}
              {delivery.git.pushed !== null ? (
                <>
                  <dt className="text-xs font-medium text-muted-foreground">Pushed</dt>
                  <dd className="min-w-0 break-words text-xs text-foreground">
                    {delivery.git.pushed}
                  </dd>
                </>
              ) : null}
              {delivery.git.baseline !== null ? (
                <>
                  <dt className="text-xs font-medium text-muted-foreground">Baseline</dt>
                  <dd className="min-w-0 text-xs break-words text-foreground">
                    {delivery.git.baseline}
                  </dd>
                </>
              ) : null}
            </dl>
          ) : null}
          {delivery.git.commits.length > 0 ? (
            <div className="flex flex-col gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Commits
              </h4>
              <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                {[...delivery.git.commits].reverse().map((commit, index) => (
                  <li
                    key={`${commit.sha ?? "none"}-${index}`}
                    className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 bg-background px-3 py-2.5 text-sm"
                  >
                    <code
                      className={cn(
                        "shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-xs",
                        commit.sha === null
                          ? "text-amber-700 dark:text-amber-400"
                          : "text-foreground",
                      )}
                    >
                      {commit.sha === null ? "uncommitted" : commit.sha.slice(0, 8)}
                    </code>
                    {commit.cardKey !== null ? (
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {commit.cardKey}
                      </span>
                    ) : null}
                    <span className="min-w-0 break-words text-foreground">{commit.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
      {delivery.gitNotes.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {delivery.gitNotes.map((note, index) => (
            <li
              key={`git-note-${index}`}
              className="flex items-start gap-2.5 rounded-xl border border-border bg-card p-3.5 text-muted-foreground"
            >
              <Icon name="Info" aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 leading-relaxed break-words">{note}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {delivery.boardError !== null ? (
        <p
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/5 p-3.5 text-destructive"
        >
          <Icon name="AlertCircle" aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">Kanvas sync failed: {delivery.boardError}</span>
        </p>
      ) : null}
    </section>
  );
}

function RunDetailsSection({
  run,
  onOpenPlan,
}: {
  run: GoalView;
  onOpenPlan: (runId: string) => void;
}) {
  const rows = runDetailRows(run);
  const prose: { label: string; value: string }[] = [
    { label: "Done when", value: run.doneWhen },
    { label: "Definition of done", value: run.definitionOfDone },
    { label: "Limits", value: run.limits },
    { label: "Plan input", value: run.planInput },
  ].filter((item) => item.value !== "");
  return (
    <section aria-label="Run details" className="flex flex-col gap-5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 px-2.5 text-xs"
          onClick={() => onOpenPlan(run.id)}
        >
          <Icon name="FileText" aria-hidden className="size-3.5" />
          Open plan
        </Button>
        {run.planVersion !== null && run.planVersion !== undefined ? (
          <span className="font-mono text-xs text-muted-foreground">
            plan {run.planVersion.slice(0, 10)} · gen {run.planGeneration ?? 1}
          </span>
        ) : null}
      </div>
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <dl className="divide-y divide-border">
          {rows.map((row) => (
            <div
              key={row.label}
              className="grid gap-1 px-4 py-3 sm:grid-cols-[180px_minmax(0,1fr)] sm:gap-4"
            >
              <dt className="text-xs font-medium text-muted-foreground">{row.label}</dt>
              <dd className="min-w-0 font-mono text-xs leading-relaxed break-words text-foreground">
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      </div>
      {prose.length > 0 ? (
        <div className="flex flex-col gap-4">
          {prose.map((item) => (
            <div key={item.label}>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {item.label}
              </h3>
              <p className="mt-1.5 text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
                {item.value}
              </p>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

type RoomTab = "cards" | "findings" | "checks" | "delivery" | "details";

function CardsEmptyState({ run, onOpenPlan }: { run: GoalView; onOpenPlan: (runId: string) => void }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center">
      <span className="flex size-10 items-center justify-center rounded-full bg-background text-muted-foreground">
        <Icon name="FileText" aria-hidden className="size-5" />
      </span>
      <div className="max-w-sm">
        <p className="text-sm font-medium text-foreground">No cards yet</p>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
          {run.status === "planning"
            ? "The plan is still being prepared — open the plan to check progress or answer gates."
            : "The plan has not been submitted yet."}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-8 gap-1.5 px-2.5 text-xs"
        onClick={() => onOpenPlan(run.id)}
      >
        <Icon name="FileText" aria-hidden className="size-3.5" />
        Open plan
      </Button>
    </div>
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
  const [focusCardId, setFocusCardId] = useState<string | null>(null);
  const [tab, setTab] = useState<RoomTab>("cards");
  useEffect(() => {
    setSelectedCardId(null);
    setFocusCardId(null);
    setTab("cards");
  }, [run.id]);
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (tab !== "cards" || focusCardId === null) return;
    const target = Array.from(
      document.querySelectorAll<HTMLElement>("[data-room-card]"),
    ).find((element) => element.dataset.roomCard === focusCardId);
    target?.focus({ preventScroll: true });
    setFocusCardId(null);
  }, [tab, focusCardId]);
  const model = lineModel(run, {
    gateLabel: run.status === "planning" ? gateLabel : null,
  });
  const current = run.cards.find(
    (card) => card.status === "running" || card.status === "awaiting_review",
  );
  const selectedCard =
    run.cards.find((card) => card.id === selectedCardId) ??
    current ??
    run.cards.find((card) => card.status === "blocked") ??
    run.cards[0] ??
    null;
  const findings = reviewFindings(run);
  const delivery = deliveryFacts(run);
  const finalFacts = finalCheckFacts(run);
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
  useEffect(() => {
    if (tab === "findings" && findings.length === 0) setTab("cards");
    if (tab === "delivery" && !showDelivery) setTab("cards");
  }, [tab, findings.length, showDelivery]);
  const roomActions = [...model.more, HISTORY_ACTION];
  const openThread = (threadId: string) => navigate.toThread(threadId, { split: true });
  const extraError =
    run.error !== null && run.error !== "" && run.error !== model.reason ? run.error : null;
  const progressPercent =
    model.progress.total > 0
      ? Math.round((model.progress.green / model.progress.total) * 100)
      : 0;

  const tone =
    run.status === "blocked" || run.status === "failed" || run.status === "cancelled"
      ? {
          box: "border-destructive/30 bg-destructive/[0.05]",
          icon: "bg-destructive/10 text-destructive",
          name: "AlertCircle" as const,
        }
      : run.status === "complete"
        ? {
            box: "border-emerald-500/30 bg-emerald-500/[0.06]",
            icon: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
            name: "CircleCheck" as const,
          }
        : model.primary !== null
          ? {
              box: "border-amber-500/30 bg-amber-500/[0.06]",
              icon: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
              name: "AlertCircle" as const,
            }
          : {
              box: "border-border bg-muted/30",
              icon: "bg-primary/10 text-primary",
              name:
                run.status === "running" || run.status === "planning"
                  ? ("Loader" as const)
                  : ("Info" as const),
            };
  const bannerIcon = tone.name === "Loader" ? "Loader" : tone.name;

  return (
    <div
      id="orchestrate-run-room"
      className="flex min-h-0 flex-1 flex-col bg-background text-sm"
    >
      <header className="shrink-0 border-b border-border bg-card">
        <div className="flex flex-col gap-3 px-4 pb-4 pt-3 sm:px-6">
          <div className="flex items-center justify-between gap-2">
            <Button
              ref={backRef}
              type="button"
              size="sm"
              variant="ghost"
              className="-ml-2 h-8 shrink-0 gap-1.5 px-2 text-sm text-muted-foreground hover:text-foreground"
              onClick={onClose}
            >
              <Icon name="ChevronDown" aria-hidden className="size-4 rotate-90" />
              Back
            </Button>
            {roomActions.length > 0 ? (
              <RunActionMenu
                run={run}
                actions={roomActions}
                acting={acting}
                onAction={onAction}
                triggerClassName="h-8 w-8"
              />
            ) : null}
          </div>

          <div className="flex items-start gap-3">
            <span
              className={cn("mt-2 size-2.5 shrink-0 rounded-full", goalStatusDotClass(run.status))}
              aria-hidden
            />
            <div className="min-w-0 flex-1">
              <DialogTitle className="break-words text-lg font-semibold leading-snug tracking-tight text-foreground">
                {run.objective}
              </DialogTitle>
              <DialogDescription className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span className="font-medium text-foreground/80">{model.statusLabel}</span>
                {model.progress.total > 0 ? (
                  <>
                    <span aria-hidden>·</span>
                    <span>
                      {model.progress.green} of {model.progress.total} card
                      {model.progress.total === 1 ? "" : "s"} verified
                    </span>
                  </>
                ) : null}
              </DialogDescription>
              {model.progress.total > 0 ? (
                <div className="mt-2.5 flex items-center gap-2" aria-hidden>
                  <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width]",
                        run.status === "blocked" || run.status === "failed"
                          ? "bg-destructive"
                          : "bg-emerald-500",
                      )}
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {model.progress.green}/{model.progress.total}
                  </span>
                </div>
              ) : null}
            </div>
          </div>

          <div
            className={cn(
              "flex flex-col gap-3 rounded-xl border p-3.5 sm:flex-row sm:items-center sm:justify-between",
              tone.box,
            )}
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <span
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-full",
                  tone.icon,
                )}
              >
                <Icon
                  name={bannerIcon}
                  aria-hidden
                  className={cn("size-4", bannerIcon === "Loader" ? "animate-spin" : "")}
                />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium leading-5 text-foreground">{model.headline}</p>
                {model.reason !== null ? (
                  <p className="mt-1 text-sm leading-relaxed break-words text-muted-foreground">
                    {model.reason}
                  </p>
                ) : null}
                {extraError !== null ? (
                  <p className="mt-1 text-xs leading-relaxed break-words text-destructive">
                    {extraError}
                  </p>
                ) : null}
              </div>
            </div>
            {model.primary !== null ? (
              <ActionButton
                action={model.primary}
                acting={acting}
                disabled={acting !== null}
                onAction={onAction}
                run={run}
                className="h-9 shrink-0 self-start px-4 text-sm sm:self-center"
              />
            ) : null}
          </div>
        </div>
      </header>

      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as RoomTab)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="shrink-0 overflow-x-auto border-b border-border bg-background px-4 sm:px-6">
          <TabsList className="-mb-px h-auto w-max min-w-full justify-start gap-5 rounded-none bg-transparent p-0">
            <TabsTrigger value="cards" className={TAB_TRIGGER_CLASS}>
              Cards
              <span className={TAB_COUNT_CLASS}>{run.cards.length}</span>
            </TabsTrigger>
            {findings.length > 0 ? (
              <TabsTrigger value="findings" className={TAB_TRIGGER_CLASS}>
                Findings
                <span className={TAB_COUNT_CLASS}>{findings.length}</span>
              </TabsTrigger>
            ) : null}
            <TabsTrigger value="checks" className={TAB_TRIGGER_CLASS}>
              Final check
              {finalFacts.latest !== null ? (
                <>
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      finalFacts.latest.ok ? "bg-emerald-500" : "bg-destructive",
                    )}
                    aria-hidden
                  />
                  <span className="sr-only">
                    {finalFacts.latest.ok ? "passed" : "failed"}
                  </span>
                </>
              ) : null}
            </TabsTrigger>
            {showDelivery ? (
              <TabsTrigger value="delivery" className={TAB_TRIGGER_CLASS}>
                Delivery
                {delivery.worktreeNote !== null ||
                delivery.boardError !== null ||
                delivery.git?.disabled === true ? (
                  <>
                    <span className="size-1.5 rounded-full bg-amber-500" aria-hidden />
                    <span className="sr-only">needs attention</span>
                  </>
                ) : null}
              </TabsTrigger>
            ) : null}
            <TabsTrigger value="details" className={TAB_TRIGGER_CLASS}>
              Details
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent
          value="cards"
          className="mt-0 min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-0"
        >
          <div className="px-4 py-4 sm:px-6 sm:py-5">
            {run.cards.length === 0 ? (
              <CardsEmptyState run={run} onOpenPlan={onOpenPlan} />
            ) : (
              <div className="grid overflow-hidden rounded-xl border border-border bg-card md:grid-cols-[minmax(220px,280px)_minmax(0,1fr)]">
                <div className="flex min-w-0 flex-col border-b border-border bg-muted/20 md:border-b-0 md:border-r">
                  <div className="flex items-center justify-between gap-2 px-3.5 py-3">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Cards
                    </h3>
                    <span className="rounded-full border border-border bg-background px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                      {run.cards.length}
                    </span>
                  </div>
                  <ul
                    className="flex gap-1.5 overflow-x-auto p-2 pt-0 md:flex-col md:gap-0.5 md:overflow-visible"
                    aria-label="Cards"
                  >
                    {run.cards.map((card) => {
                      const selected = selectedCard?.id === card.id;
                      const findingCount = cardFindingCount(card);
                      return (
                        <li
                          key={card.id}
                          className="min-w-0 w-[230px] shrink-0 md:w-full md:min-w-0"
                        >
                          <button
                            type="button"
                            data-room-card={card.id}
                            aria-pressed={selected}
                            onClick={() => setSelectedCardId(card.id)}
                            className={cn(
                              "flex w-full min-w-0 flex-col gap-1 rounded-lg px-2.5 py-2.5 text-left transition-colors",
                              FOCUS_RING,
                              selected
                                ? "bg-background shadow-sm ring-1 ring-border"
                                : "hover:bg-background/60",
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  cardDotClass(card.status),
                                )}
                                aria-hidden
                              />
                              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                                {card.id}
                              </span>
                              {findingCount > 0 ? (
                                <span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                                  {findingCount} finding{findingCount === 1 ? "" : "s"}
                                </span>
                              ) : null}
                            </span>
                            <span className="break-words text-sm font-medium leading-snug text-foreground">
                              {card.title}
                            </span>
                            <span className="break-words text-xs text-muted-foreground">
                              {cardStatusText(card)}
                            </span>
                            {card.lastError ? (
                              <span
                                className="break-words text-xs text-destructive"
                                title={card.lastError}
                              >
                                {card.lastError}
                              </span>
                            ) : null}
                            {card.teamEscalations && card.teamEscalations.length > 0 ? (
                              <span className="text-xs text-amber-700 dark:text-amber-400">
                                Escalated ×{card.teamEscalations.length}
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
                <div className="min-w-0">
                  {selectedCard !== null ? (
                    <CardInspector run={run} card={selectedCard} onOpenThread={openThread} />
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </TabsContent>

        {findings.length > 0 ? (
          <TabsContent
            value="findings"
            className="mt-0 min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-0"
          >
            <div className="px-4 py-4 sm:px-6 sm:py-5">
              <FindingsSection
                key={run.id}
                run={run}
                onSelectCard={(cardId) => {
                  setSelectedCardId(cardId);
                  setFocusCardId(cardId);
                  setTab("cards");
                }}
              />
            </div>
          </TabsContent>
        ) : null}

        <TabsContent
          value="checks"
          className="mt-0 min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-0"
        >
          <div className="px-4 py-4 sm:px-6 sm:py-5">
            <FinalCheckSection run={run} onOpenThread={openThread} />
          </div>
        </TabsContent>

        {showDelivery ? (
          <TabsContent
            value="delivery"
            className="mt-0 min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-0"
          >
            <div className="px-4 py-4 sm:px-6 sm:py-5">
              <DeliverySection run={run} />
            </div>
          </TabsContent>
        ) : null}

        <TabsContent
          value="details"
          className="mt-0 min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-0"
        >
          <div className="px-4 py-4 sm:px-6 sm:py-5">
            <RunDetailsSection run={run} onOpenPlan={onOpenPlan} />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
