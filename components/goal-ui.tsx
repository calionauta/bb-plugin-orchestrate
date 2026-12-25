import { useCallback, useEffect, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import type { GoalStartMode, GoalView } from "../lib/goal";
import type { GitBranchPolicy, GitCommitPolicy, GitPushPolicy } from "@/lib/git-policy";
import type { PlanningMode } from "@/lib/config";
import type { PlanningSession } from "@/lib/planning";
import { percent } from "@/lib/decision-copy";
import { planningGateLabel, PLANNING_STRATEGIES } from "@/lib/planning-view";
import {
  createGoalPlanningAdapter,
  planningActionRpc,
  type GoalRunSnapshot,
  type PlanningInteractionAction,
} from "@/lib/planning-interactions";
import { StructuredPlanningPanel, useGoalPlanningSession } from "@/components/planning-panel";
import {
  DecisionErrorNote,
  useDecisionAdvice,
  useDecisionConfig,
  type DecisionResult,
} from "@/components/decision-ui";
import { AnnotatedPlan } from "@/components/plan-annotations";
import { PlanReviewResponse } from "@/components/plan-review-response";
import { GoalInputsFields } from "@/components/goal-inputs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import {
  emptyGoalInputs,
  diffGoalInputs,
  goalInputsFromView,
  normalizeGoalInputs,
  validateGoalInputs,
  type GoalInputPatch,
  type GoalInputValues,
} from "@/lib/goal-inputs";
import { planReviewFeedbackPayload } from "@/lib/plan-editor";
import type { PlanReviewAnnotation, WirePlanAnnotation } from "@/lib/plan-editor";

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

type GoalActionResult = Promise<string | null>;
type GoalCreateOverrides = {
  reviewPolicy?: "commands-only" | "lenses";
  autonomy?: "auto" | "supervised";
  planningMode?: PlanningMode;
  gitCommit?: GitCommitPolicy;
  gitBranch?: GitBranchPolicy;
  gitPush?: GitPushPolicy;
};

export function useGoal(projectId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [goal, setGoal] = useState<GoalView | null>(null);
  const [runs, setRuns] = useState<GoalView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const [queued, setQueued] = useState<{ id: string; objective: string; createdAt: number }[]>([]);
  const projectRef = useRef("");
  projectRef.current = projectId;
  const goalRef = useRef<GoalView | null>(null);
  goalRef.current = goal;
  const runsRef = useRef<GoalView[]>([]);
  runsRef.current = runs;
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;
  const actingRef = useRef(false);

  const applyRun = useCallback((updated: GoalView) => {
    setGoal(updated);
    const terminal = updated.status === "complete" || updated.status === "failed" || updated.status === "cancelled";
    setRuns((previous) => {
      const next = terminal
        ? previous.filter((item) => item.id !== updated.id)
        : previous.some((item) => item.id === updated.id)
          ? previous.map((item) => (item.id === updated.id ? updated : item))
          : [...previous, updated];
      runsRef.current = next;
      return next;
    });
  }, []);

  const select = useCallback((id: string) => {
    selectedRef.current = id;
    setSelectedId(id);
    const chosen = runsRef.current.find((item) => item.id === id) ?? null;
    if (chosen !== null) setGoal(chosen);
  }, []);

  const refresh = useCallback(
    async (forProject?: string) => {
      const id = forProject ?? projectRef.current;
      if (id === "" || id !== projectRef.current) return;
      try {
        const result = await rpc.call("run_get", { projectId: id });
        if (id !== projectRef.current) return;
        const activeRuns = result.runs ?? [];
        runsRef.current = activeRuns;
        setRuns(activeRuns);
        setQueued(result.queued);
        let chosenId = selectedRef.current;
        if (chosenId !== null && !activeRuns.some((item) => item.id === chosenId)) chosenId = null;
        selectedRef.current = chosenId;
        setSelectedId(chosenId);
        const chosen =
          chosenId !== null
            ? activeRuns.find((item) => item.id === chosenId) ?? result.run
            : activeRuns.find((item) => item.status === "awaiting_approval") ??
              activeRuns[0] ??
              result.run;
        setGoal(chosen);
      } catch {
        // Keep the last known goal; transient read errors should not blank the bar.
      } finally {
        if (id === projectRef.current) setLoaded(true);
      }
    },
    [rpc],
  );

  useEffect(() => {
    setGoal(null);
    setLoaded(projectId === "");
    setCreateOpen(false);
    setPlanOpen(false);
    setQueued([]);
    setRuns([]);
    runsRef.current = [];
    selectedRef.current = null;
    setSelectedId(null);
    if (projectId === "") return;
    void refresh(projectId);
  }, [projectId, refresh]);

  const onRealtime = useCallback(() => {
    void refresh();
  }, [refresh]);
  useRealtime("orchestrate-changed", onRealtime);

  const create = useCallback(
    async (
      input: GoalInputValues,
      startMode: GoalStartMode = "queue",
      overrides: GoalCreateOverrides = {},
    ): GoalActionResult => {
      const inputs = normalizeGoalInputs(input);
      const invalid = validateGoalInputs(inputs);
      if (invalid !== null) return invalid;
      if (actingRef.current) return null;
      actingRef.current = true;
      setActing("create");
      try {
        const result = await rpc.call("goal_create", {
          projectId: projectRef.current,
          objective: inputs.objective,
          ...(inputs.doneWhen === "" ? {} : { doneWhen: inputs.doneWhen }),
          ...(inputs.limits === "" ? {} : { limits: inputs.limits }),
          ...(inputs.planInput === "" ? {} : { planInput: inputs.planInput }),
          ...(inputs.attachments.length === 0 ? {} : { attachments: inputs.attachments }),
          startMode,
          ...overrides,
        });
        if (result.goal.status !== "queued") {
          selectedRef.current = result.goal.id;
          setSelectedId(result.goal.id);
        }
        await refresh();
        if (result.goal.status === "queued") {
          toast.info("Goal queued", {
            description: "It starts planning when the plan currently in setup is approved.",
          });
        }
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        actingRef.current = false;
        setActing(null);
      }
    },
    [rpc, refresh],
  );

  const approve = useCallback(async (): GoalActionResult => {
    if (actingRef.current) return null;
    const current = goalRef.current;
    if (current === null) return "No active run";
    const planVersion = current.planVersion ?? undefined;
    const planGeneration = current.planGeneration;
    if (planVersion === undefined || planGeneration === undefined) {
      return "This run has no plan awaiting approval.";
    }
    actingRef.current = true;
    setActing("approve");
    try {
      const result = await rpc.call("run_approve", {
        runId: current.id,
        planVersion,
        planGeneration,
      });
      applyRun(result.run);
      await refresh();
      const nextPlan = runsRef.current.find(
        (item) => item.id !== current.id && item.status === "awaiting_approval",
      );
      toast.success(`Approved plan: ${current.objective}`, {
        description:
          nextPlan === undefined
            ? "No other plans are waiting for approval."
            : `Next pending plan: ${nextPlan.objective}`,
      });
      if (nextPlan !== undefined) select(nextPlan.id);
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      actingRef.current = false;
      setActing(null);
    }
  }, [applyRun, refresh, rpc, select]);

  const requestChanges = useCallback(
    async (change: {
      comment?: string;
      annotations?: WirePlanAnnotation[];
      inputs?: GoalInputPatch;
    }): GoalActionResult => {
      if (actingRef.current) return null;
      const runId = goalRef.current?.id;
      if (runId === undefined) return "No active run";
      const comment = (change.comment ?? "").trim();
      const annotations = change.annotations !== undefined && change.annotations.length > 0
        ? change.annotations
        : undefined;
      const inputs = change.inputs !== undefined && Object.keys(change.inputs).length > 0
        ? change.inputs
        : undefined;
      if (comment === "" && annotations === undefined && inputs === undefined) {
        return "Add an annotation, a comment, or edit the inputs before requesting changes.";
      }
      actingRef.current = true;
      setActing("changes");
      try {
        const result = await rpc.call("run_request_changes", {
          runId,
          ...(comment === "" ? {} : { comment }),
          ...(annotations === undefined ? {} : { annotations }),
          ...(inputs === undefined ? {} : { inputs }),
        });
        applyRun(result.run);
        await refresh();
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        actingRef.current = false;
        setActing(null);
      }
    },
    [applyRun, refresh, rpc],
  );

  const action = useCallback(
    async (
      label: string,
      method: "run_pause" | "run_resume" | "run_cancel" | "run_retry_blocked",
    ): GoalActionResult => {
      const runId = goalRef.current?.id;
      if (runId === undefined) return "No active run";
      if (actingRef.current) return null;
      actingRef.current = true;
      setActing(label);
      try {
        const result = await rpc.call(method, { runId });
        applyRun(result.run);
        await refresh();
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        actingRef.current = false;
        setActing(null);
      }
    },
    [applyRun, refresh, rpc],
  );

  const accept = useCallback(async (comment?: string): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    if (actingRef.current) return null;
    actingRef.current = true;
    setActing("accept");
    try {
      const trimmed = (comment ?? "").trim();
      const result = await rpc.call("run_accept", {
        runId,
        ...(trimmed === "" ? {} : { comment: trimmed }),
      });
      applyRun(result.run);
      await refresh();
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      actingRef.current = false;
      setActing(null);
    }
  }, [rpc]);

  const reject = useCallback(
    async (comment: string): Promise<GoalActionResult> => {
      const runId = goalRef.current?.id;
      if (runId === undefined) return "No active run";
      if (actingRef.current) return null;
      actingRef.current = true;
      setActing("reject");
      try {
        const result = await rpc.call("run_reject", {
          runId,
          ...(comment.trim() === "" ? {} : { comment: comment.trim() }),
        });
        applyRun(result.run);
        await refresh();
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        actingRef.current = false;
        setActing(null);
      }
    },
    [applyRun, refresh, rpc],
  );

  const acceptResult = useCallback(async (comment?: string): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    if (actingRef.current) return null;
    actingRef.current = true;
    setActing("accept_result");
    try {
      const trimmed = (comment ?? "").trim();
      const result = await rpc.call("run_accept_result", {
        runId,
        ...(trimmed === "" ? {} : { comment: trimmed }),
      });
      applyRun(result.run);
      await refresh();
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      actingRef.current = false;
      setActing(null);
    }
  }, [applyRun, refresh, rpc]);

  const sendBack = useCallback(async (comment: string): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    if (actingRef.current) return null;
    actingRef.current = true;
    setActing("send_back");
    try {
      const result = await rpc.call("run_send_back", { runId, comment });
      applyRun(result.run);
      await refresh();
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      actingRef.current = false;
      setActing(null);
    }
  }, [applyRun, refresh, rpc]);

  const replan = useCallback(async (): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    if (actingRef.current) return null;
    actingRef.current = true;
    setActing("replan");
    try {
      const result = await rpc.call("run_replan", { runId });
      applyRun(result.run);
      await refresh();
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      actingRef.current = false;
      setActing(null);
    }
  }, [rpc]);

  const clear = useCallback(async (): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    if (actingRef.current) return null;
    actingRef.current = true;
    setActing("clear");
    try {
      await rpc.call("run_clear", { runId });
      selectedRef.current = null;
      setSelectedId(null);
      setGoal(null);
      await refresh();
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      actingRef.current = false;
      setActing(null);
    }
  }, [rpc, refresh]);

  const cancelQueued = useCallback(
    async (runId: string): GoalActionResult => {
      if (actingRef.current) return null;
      actingRef.current = true;
      setActing(`cancel:${runId}`);
      try {
        await rpc.call("run_clear", { runId });
        await refresh();
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        actingRef.current = false;
        setActing(null);
      }
    },
    [rpc, refresh],
  );

  return {
    goal,
    runs,
    selectedId,
    select,
    queued,
    loaded,
    acting,
    createOpen,
    setCreateOpen,
    planOpen,
    setPlanOpen,
    refresh,
    create,
    approve,
    requestChanges,
    accept,
    reject,
    acceptResult,
    sendBack,
    pause: () => action("pause", "run_pause"),
    resume: () => action("resume", "run_resume"),
    stop: () => action("stop", "run_cancel"),
    retryBlocked: () => action("retry", "run_retry_blocked"),
    replan,
    clear,
    cancelQueued,
  };
}

export type GoalState = ReturnType<typeof useGoal>;

const provenanceLabel = (config: { source: string; overriddenBy?: string | null }): string =>
  config.overriddenBy ? `${config.source} · ${config.overriddenBy}` : config.source;

const statusLabel = (status: string): string => {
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

const goalStatusBadgeVariant = (status: string): "default" | "secondary" | "destructive" | "outline" =>
  status === "blocked" || status === "failed"
    ? "destructive"
    : status === "complete"
      ? "default"
      : status === "cancelled"
        ? "outline"
        : "secondary";

const goalStatusDotClass = (status: string): string =>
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

function cardHasJudgedCriteria(g: GoalView, cardKey: string, fallbackProof?: string): boolean {
  if (fallbackProof === "judged") return true;
  const task = g.plan?.tasks.find((item) => item.id === cardKey);
  if (task === undefined) return false;
  const byId = new Map((g.plan?.criteria ?? []).map((criterion) => [criterion.id, criterion]));
  return task.criteriaIds.some((id) => {
    const criterion = byId.get(id);
    return criterion !== undefined && (criterion.command === undefined || criterion.command.trim() === "");
  });
}

type ArchivedGoalItem = {
  archivedAt: number;
  goal: GoalView;
  cards: { archivedId: string; cardId: string; title: string }[];
};

export function GoalsHistoryDialog({
  projectId,
  open,
  onOpenChange,
  onChanged,
  onOpenBoard,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged?: () => void;
  onOpenBoard?: (taskId: string | null) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [loading, setLoading] = useState(false);
  const [runs, setRuns] = useState<GoalView[]>([]);
  const [archived, setArchived] = useState<ArchivedGoalItem[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (projectId === "") return;
    setLoading(true);
    try {
      const [live, archive] = await Promise.all([
        rpc.call("run_list", { projectId }),
        rpc.call("archive_list", { projectId }),
      ]);
      setRuns(live.runs);
      setArchived(archive.goals);
    } catch (cause: unknown) {
      toast.error("Could not load Goals history", { description: errorMessage(cause) });
    } finally {
      setLoading(false);
    }
  }, [rpc, projectId]);
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  const archiveGoal = async (goalId: string) => {
    setBusy(goalId);
    try {
      await rpc.call("goal_archive", { projectId, runId: goalId });
      toast.success("Goal archived", {
        description: "Its done cards were removed from Done and kept in the archive.",
      });
      setConfirmArchive(null);
      await load();
      onChanged?.();
    } catch (cause: unknown) {
      toast.error("Could not archive the Goal", { description: errorMessage(cause) });
    } finally {
      setBusy(null);
    }
  };
  const restoreGoal = async (goalId: string) => {
    setBusy(goalId);
    try {
      await rpc.call("archive_restore", { projectId, kind: "goal", archivedId: goalId });
      toast.success("Goal restored", { description: "Its cards are back on the board." });
      await load();
      onChanged?.();
    } catch (cause: unknown) {
      toast.error("Could not restore the Goal", { description: errorMessage(cause) });
    } finally {
      setBusy(null);
    }
  };
  const row = (view: GoalView, archivedAt: number | null, archivedCards: { archivedId: string; cardId: string; title: string }[]) => {
    const key = `${archivedAt === null ? "live" : "archived"}:${view.id}`;
    const isOpen = expanded === key;
    const finished =
      view.status === "complete" || view.status === "failed" || view.status === "cancelled";
    const label = view.origin?.kind === "thread" ? "Run" : "Goal";
    const acceptance = view.acceptance ?? null;
    const attempts = view.finalCheckAttempts ?? [];
    const lastAttempt = attempts.at(-1) ?? null;
    return (
      <article key={key} className="rounded-lg border border-border bg-background/60 p-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={goalStatusBadgeVariant(view.status)} className="shrink-0 font-normal">
            {statusLabel(view.status)}
          </Badge>
          <Badge variant="outline" className="shrink-0 font-normal">
            {label}
          </Badge>
          {view.adoptedChain !== null && view.adoptedChain !== undefined ? (
            <Badge variant="outline" className="shrink-0 font-normal">
              Self-verified chain
            </Badge>
          ) : null}
          {archivedAt !== null ? (
            <Badge variant="secondary" className="shrink-0 font-normal">
              Archived {new Date(archivedAt).toLocaleString()}
            </Badge>
          ) : null}
          <span className="font-mono text-[11px] text-muted-foreground">{view.id}</span>
          <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
            {view.progress.green}/{view.progress.total} cards
          </span>
        </div>
        <p className="mt-1 font-medium leading-5 text-foreground">{view.objective}</p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          Created {new Date(view.createdAt).toLocaleString()} · Updated {new Date(view.updatedAt).toLocaleString()}
        </p>
        {acceptance !== null ? (
          <p className="mt-1 text-muted-foreground">
            Acceptance: {acceptance.state}
            {acceptance.comment ? ` — ${acceptance.comment}` : ""}
            {acceptance.reasons.length > 0 ? ` (${acceptance.reasons.join("; ")})` : ""}
          </p>
        ) : null}
        {view.error !== null && view.error !== "" ? (
          <p className="mt-1 text-destructive">{view.error}</p>
        ) : null}
        {view.adoptedChain !== null && view.adoptedChain !== undefined ? (
          <p className="mt-1 text-muted-foreground">
            Adopted existing Kanvas cards (no planner): cards advance automatically with worker
            self-checks, then the Goal stops once for result acceptance
            {attempts.length > 0 && lastAttempt?.command === null
              ? "; no shell final check configured"
              : "; final verification command runs after every card is green"}.
          </p>
        ) : null}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            onClick={() => setExpanded(isOpen ? null : key)}
          >
            {isOpen ? "Hide evidence" : "Inspect evidence"}
          </Button>
          {onOpenBoard !== undefined && view.cards.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={() => {
                onOpenBoard(view.cards[0]?.id ?? null);
                onOpenChange(false);
              }}
            >
              Open on board
            </Button>
          ) : null}
          {archivedAt === null && finished ? (
            confirmArchive === view.id ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="h-6 px-2 text-[11px]"
                  disabled={busy === view.id}
                  onClick={() => void archiveGoal(view.id)}
                >
                  Confirm archive
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => setConfirmArchive(null)}
                >
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={busy === view.id}
                onClick={() => setConfirmArchive(view.id)}
              >
                Archive Goal
              </Button>
            )
          ) : null}
          {archivedAt !== null ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              disabled={busy === view.id}
              onClick={() => void restoreGoal(view.id)}
            >
              Restore Goal
            </Button>
          ) : null}
        </div>
        {isOpen ? (
          <div className="mt-2 flex flex-col gap-2 border-t border-border pt-2 text-muted-foreground">
            <div>
              <p className="font-medium text-foreground">Cards ({view.cards.length})</p>
              <ul className="mt-1 flex flex-col gap-1">
                {view.cards.map((card) => (
                  <li key={card.id} className="break-words">
                    <span className="font-mono">{card.id}</span> {card.title} — {card.status}
                    {card.proof === "judged" ? " (judged)" : ""}
                    {card.lastError ? <span className="text-destructive"> · {card.lastError}</span> : null}
                    {card.review ? (
                      <span> · review {card.review.verdict}: {card.review.summary}
                        {card.review.citations.length > 0 ? ` (${card.review.citations.join(", ")})` : ""}
                      </span>
                    ) : null}
                    {card.evidence ? (
                      <pre className="mt-0.5 max-h-32 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-1.5 font-mono text-[11px]">
                        {card.evidence}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
            {archivedCards.length > 0 ? (
              <div>
                <p className="font-medium text-foreground">Archived cards off the board</p>
                <p className="mt-0.5">
                  {archivedCards.map((card) => `${card.cardId} ${card.title}`).join(" · ")}
                </p>
              </div>
            ) : null}
            <div>
              <p className="font-medium text-foreground">Final check evidence</p>
              {attempts.length === 0 ? (
                <p className="mt-0.5">No final check was recorded for this {label}.</p>
              ) : (
                <ul className="mt-1 flex flex-col gap-1">
                  {attempts.slice(-3).map((attempt, index) => (
                    <li key={`${attempt.at}-${index}`} className="break-words">
                      {new Date(attempt.at).toLocaleString()} — {attempt.ok ? "ok" : "failed"}: {attempt.summary}
                      {attempt.command ? ` (${attempt.command})` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </article>
    );
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Goals history</DialogTitle>
          <DialogDescription>
            Every Run and Goal for this project, including finished and archived ones. Expand a row for
            card evidence, acceptance and final-check results.
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto pr-1">
          {loading ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Icon name="Loader" aria-hidden className="size-3.5 animate-spin" />
              Loading Goals…
            </div>
          ) : runs.length === 0 && archived.length === 0 ? (
            <p className="text-xs text-muted-foreground">No Runs or Goals for this project yet.</p>
          ) : (
            <>
              {runs.map((view) => row(view, null, []))}
              {archived.map((item) => row(item.goal, item.archivedAt, item.cards))}
            </>
          )}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
            Refresh
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const currentCardOf = (view: GoalView) =>
  view.cards.find((card) => card.status === "running" || card.status === "awaiting_review");

function GoalBar({
  goal,
  onReviewPlan,
  planningLabel,
}: {
  goal: GoalState;
  onReviewPlan: () => void;
  planningLabel: string | null;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectComment, setRejectComment] = useState("");
  const [acceptOpen, setAcceptOpen] = useState(false);
  const [acceptComment, setAcceptComment] = useState("");
  const [acceptResultOpen, setAcceptResultOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [sendBackOpen, setSendBackOpen] = useState(false);
  const [sendBackComment, setSendBackComment] = useState("");
  const [followUpsBusy, setFollowUpsBusy] = useState(false);
  const [followUpsOpen, setFollowUpsOpen] = useState(false);
  const [fixOpen, setFixOpen] = useState(false);
  const [fixInstruction, setFixInstruction] = useState("");
  const [fixBusy, setFixBusy] = useState(false);
  const g = goal.goal;
  if (g === null) return null;
  const busy = goal.acting !== null;
  const actionLabel = (
    active: boolean,
    icon: "Check" | "Pause" | "Play" | "Plus" | "RotateCcw" | "Square" | "X",
    idle: string,
    sending: string,
  ) => (
    <>
      <Icon
        name={active ? "Loader" : icon}
        aria-hidden
        className={`size-3.5 ${active ? "animate-spin" : ""}`}
      />
      {active ? sending : idle}
    </>
  );
  const escalated = g.cards.reduce((total, card) => total + (card.teamEscalations?.length ?? 0), 0);
  const proposeFollowUps = () => {
    setFollowUpsBusy(true);
    setFollowUpsOpen(false);
    void rpc.call("run_followups", { runId: g.id }).then(
      (result) => {
        setFollowUpsBusy(false);
        toast.success(
          result.created.length === 0
            ? "No new follow-ups to propose"
            : `Proposed ${result.created.length} follow-up card${result.created.length === 1 ? "" : "s"} on Kanvas for your approval`,
          {
            description:
              result.created.length === 0
                ? undefined
                : result.created.map((card) => `${card.id} ${card.title}`).join(" · "),
          },
        );
      },
      (cause: unknown) => {
        setFollowUpsBusy(false);
        toast.error("Could not propose follow-ups", { description: errorMessage(cause) });
      },
    );
  };
  const blocked = g.status === "blocked" ? g.cards.filter((card) => card.status === "blocked").length : 0;
  const allCardsGreen = g.cards.length > 0 && g.cards.every((card) => card.status === "green");
  const blockedKind =
    g.blockedKind ??
    (blocked > 0 ? "card" : g.status === "blocked" && allCardsGreen ? "final_check" : null);
  const showFinalPanel =
    g.status === "blocked" &&
    (blockedKind === "final_check" ||
      blockedKind === "protected_file" ||
      (blocked === 0 && allCardsGreen));
  const finalAttempts = g.finalCheckAttempts ?? [];
  const latestFailure =
    [...finalAttempts].reverse().find((attempt) => !attempt.ok) ?? null;
  const failureCountSame =
    latestFailure === null
      ? 0
      : finalAttempts.filter(
          (attempt) =>
            !attempt.ok &&
            attempt.summary === latestFailure.summary &&
            attempt.location === latestFailure.location,
        ).length;
  const passedBeforeFinal = latestFailure !== null && finalAttempts.some((attempt) => attempt.ok);
  const timedOut = latestFailure !== null && /timeout|timed out/i.test(latestFailure.summary);
  const latestFixThread = (g.fixThreads ?? []).at(-1) ?? null;
  const copyText = (text: string, label: string) => {
    void navigator.clipboard.writeText(text).then(
      () => toast.success(`${label} copied`),
      () => toast.error(`Could not copy ${label.toLowerCase()}`),
    );
  };
  const current = currentCardOf(g);
  const threadRun = g.origin?.kind === "thread";
  const label = threadRun ? "Run" : "Goal";
  const awaitingAcceptance = g.status === "awaiting_acceptance";
  const acceptanceReasons = g.acceptance?.reasons ?? [];
  const reviewBacklog = g.cards.flatMap((card) =>
    (card.review?.backlog ?? []).map((item) => ({ card, item })),
  );
  const latestPassingFinal = [...finalAttempts].reverse().find((attempt) => attempt.ok) ?? null;
  const evidenceList = (
    <div className="mt-1 flex flex-col gap-1 text-muted-foreground">
      <ul className="flex flex-col gap-0.5">
        {g.cards.map((card) => (
          <li key={card.id} className="break-words">
            <span className="font-mono">{card.id}</span> {card.title} — {card.status}
            {card.proof === "judged" ? " (judged)" : ""}
          </li>
        ))}
      </ul>
      {finalAttempts.length > 0 ? (
        <span>
          {label} final check: {latestPassingFinal?.summary ?? finalAttempts.at(-1)?.summary}
          {latestPassingFinal !== null
            ? ` (${(latestPassingFinal.durationMs / 1000).toFixed(1)}s)`
            : ""}
        </span>
      ) : (
        <span>No final check command was configured; per-card verification is the evidence.</span>
      )}
      {reviewBacklog.length > 0 ? (
        <div>
          <span className="font-medium text-foreground">
            Unresolved review findings (non-blocking):
          </span>
          <ul className="list-disc pl-4">
            {reviewBacklog.map(({ card, item }, index) => (
              <li key={`${card.id}-${index}`} className="break-words">
                [{item.severity}] {item.lens}
                {item.file ? ` ${item.file}` : ""}: {item.summary}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
  const variant =
    g.status === "blocked" || g.status === "failed"
      ? "destructive"
      : g.status === "complete"
        ? "default"
        : "secondary";

  const run = async (work: GoalActionResult, failTitle: string): Promise<void> => {
    const error = await work;
    if (error !== null) toast.error(failTitle, { description: error });
  };

  const switched = goal.runs.filter((item) => item.status !== "queued");
  const allGoals =
    switched.length === 0 || !switched.some((item) => item.id === g.id)
      ? [g, ...switched]
      : switched;
  const pendingPlans = allGoals.filter(
    (item) => item.id !== g.id && item.status === "awaiting_approval",
  );
  const pendingAcceptances = allGoals.filter((item) => item.status === "awaiting_acceptance").length;
  const errors = [
    showFinalPanel ? null : g.error,
    g.boardError != null ? `Kanvas sync failed: ${g.boardError}` : null,
  ].filter((value): value is string => value !== null && value !== undefined && value !== "");

  return (
    <>
    <div
      id="orchestrate-goal-bar"
      tabIndex={-1}
      className="flex shrink-0 flex-wrap items-center gap-1.5 scroll-mt-2 border-b border-border bg-card px-3 py-1.5 text-xs focus:outline-none md:px-4"
    >
      <span className="grid size-6 shrink-0 place-items-center rounded-md border border-border bg-muted text-muted-foreground">
        <Icon name="Target" aria-hidden className="size-3.5" />
      </span>
      <span className="sr-only" role="status">
        {label} {g.objective}: {statusLabel(g.status)}, {g.progress.green} of {g.progress.total} cards verified
      </span>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={switcherOpen}
        title={`${g.objective} · switch ${label.toLowerCase()}`}
        onClick={() => setSwitcherOpen(true)}
        className="flex min-w-0 max-w-[min(460px,55vw)] items-center gap-1.5 rounded-md border border-border bg-background px-2 py-0.5 text-left shadow-sm transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className={`size-1.5 shrink-0 rounded-full ${goalStatusDotClass(g.status)}`} aria-hidden />
        <span className="min-w-0 truncate">{g.objective}</span>
        <Badge variant={goalStatusBadgeVariant(g.status)} className="shrink-0 font-normal">
          {statusLabel(g.status)}
        </Badge>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {g.progress.green}/{g.progress.total} cards
        </span>
        <Icon name="ChevronDown" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      {goal.queued.length > 0 ? (
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => setSwitcherOpen(true)}
          title="Show queued goals"
          className="shrink-0 rounded-md border border-dashed border-border px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {goal.queued.length} queued
        </button>
      ) : null}
      {threadRun ? (
        <>
          <Badge
            variant="outline"
            className="shrink-0 font-normal"
            title={g.git && g.git.notes.length > 0 ? g.git.notes.join("\n") : undefined}
          >
            {g.lane ?? "full"} · {g.autonomy ?? "auto"}
            {g.git
              ? ` · git ${g.git.policy.commit}${g.git.policy.branch === "goal" ? " · branch" : ""}${
                  g.git.policy.push !== "off" ? ` · push ${g.git.policy.push}` : ""
                }`
              : ""}
          </Badge>
          <span
            className="hidden shrink-0 font-mono text-muted-foreground lg:inline"
            title={`Canonical planVersion: ${g.planVersion ?? "not submitted"}`}
          >
            plan {g.planVersion ? g.planVersion.slice(0, 10) : "—"} · gen {g.planGeneration ?? 1}
          </span>
          {g.provenance?.config ? (
            <span
              className="hidden shrink-0 text-muted-foreground xl:inline"
              title="Run configuration provenance"
            >
              {provenanceLabel(g.provenance.config)}
            </span>
          ) : null}
        </>
      ) : null}
      {g.worktreeNote ? (
        <Badge
          variant="outline"
          className="shrink-0 max-w-[260px] truncate font-normal text-muted-foreground"
          title={g.worktreeNote}
        >
          {g.worktreeNote}
        </Badge>
      ) : null}
      {blocked > 0 ? (
        <Badge variant="outline" className="shrink-0 border-destructive/50 font-normal text-destructive">
          {blocked} blocked
        </Badge>
      ) : null}
      {current !== undefined ? (
        <span className="hidden min-w-0 max-w-[220px] truncate text-muted-foreground xl:inline" title={current.title}>
          Now: <span className="font-mono">{current.id}</span> · {current.title}
        </span>
      ) : g.status === "planning" && g.error === null ? (
        <span className="hidden text-muted-foreground lg:inline">Waiting for planner…</span>
      ) : null}
      {escalated > 0 ? (
        <Badge
          variant="outline"
          className="shrink-0 border-amber-500/50 font-normal text-amber-600 dark:text-amber-400"
          title="Cards retried once with the escalation stage after a failed verification"
        >
          {escalated} escalated
        </Badge>
      ) : null}
      <span className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 rounded-md px-2 text-xs"
          onClick={() => setHistoryOpen(true)}
        >
          <Icon name="FileText" aria-hidden className="size-3.5" />
          History
        </Button>
        {pendingPlans.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => {
              goal.select(pendingPlans[0].id);
              goal.setPlanOpen(true);
            }}
          >
            <Icon name="FileText" aria-hidden className="size-3.5" />
            Review next plan ({pendingPlans.length})
          </Button>
        ) : null}
        {planningLabel !== null ? (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={onReviewPlan}
          >
            <Icon name="MessageSquare" aria-hidden className="size-3.5" />
            {planningLabel}
          </Button>
        ) : null}
        {g.status === "awaiting_approval" ? (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={onReviewPlan}
          >
            <Icon name="FileText" aria-hidden className="size-3.5" />
            Review plan
          </Button>
        ) : null}
        {g.canReplan ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            aria-busy={goal.acting === "replan" || undefined}
            onClick={() => void run(goal.replan(), "Could not replan the Run")}
          >
            {actionLabel(goal.acting === "replan", "RotateCcw", "Re-plan", "Re-planning…")}
          </Button>
        ) : null}
        {awaitingAcceptance ? (
          <>
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
              disabled={busy}
              aria-haspopup="dialog"
              onClick={() => setAcceptResultOpen(true)}
            >
              <Icon name="Check" aria-hidden className="size-3.5" />
              {pendingAcceptances > 1 ? `Review result (${pendingAcceptances})` : "Review result"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
              disabled={busy}
              onClick={() => {
                setSendBackComment("");
                setSendBackOpen(true);
              }}
            >
              <Icon name="RotateCcw" aria-hidden className="size-3.5" />
              Send back…
            </Button>
          </>
        ) : g.status === "complete" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => {
              setSendBackComment("");
              setSendBackOpen(true);
            }}
          >
            <Icon name="RotateCcw" aria-hidden className="size-3.5" />
            Send back…
          </Button>
        ) : null}
        {g.status === "running" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            aria-busy={goal.acting === "pause" || undefined}
            onClick={() => void run(goal.pause(), "Could not pause the run")}
          >
            {actionLabel(goal.acting === "pause", "Pause", "Pause", "Pausing…")}
          </Button>
        ) : null}
        {g.status === "awaiting_review" ? (
          <>
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
              disabled={busy}
              aria-busy={goal.acting === "accept" || undefined}
              onClick={() => {
                if (current !== undefined && cardHasJudgedCriteria(g, current.key, current.proof)) {
                  setAcceptComment("");
                  setAcceptOpen(true);
                  return;
                }
                void run(goal.accept(), "Could not accept the card");
              }}
            >
              {actionLabel(goal.acting === "accept", "Check", "Accept", "Accepting…")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
              disabled={busy}
              onClick={() => {
                setRejectComment("");
                setRejectOpen(true);
              }}
            >
              <Icon name="X" aria-hidden className="size-3.5" />
              Reject
            </Button>
          </>
        ) : null}
        {g.status === "paused" ? (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            aria-busy={goal.acting === "resume" || undefined}
            onClick={() => void run(goal.resume(), "Could not resume the run")}
          >
            {actionLabel(goal.acting === "resume", "Play", "Resume", "Resuming…")}
          </Button>
        ) : null}
        {g.status === "blocked" ? (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            aria-busy={goal.acting === "retry" || undefined}
            onClick={() =>
              void run(
                goal.retryBlocked(),
                showFinalPanel
                  ? "Could not run the final check again"
                  : blockedKind === "unreachable"
                    ? "Could not retry the blocked goal"
                    : "Could not retry the blocked card",
              )
            }
          >
            {actionLabel(
              goal.acting === "retry",
              "RotateCcw",
              showFinalPanel
                ? "Run final check again"
                : blockedKind === "unreachable"
                  ? "Retry blocked goal"
                  : "Retry blocked card",
              "Retrying…",
            )}
          </Button>
        ) : null}
        {g.status === "blocked" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy || fixBusy}
            onClick={() => {
              setFixInstruction("");
              setFixOpen(true);
            }}
          >
            <Icon name={fixBusy ? "Loader" : "Plus"} aria-hidden className={`size-3.5 ${fixBusy ? "animate-spin" : ""}`} />
            Request fix
          </Button>
        ) : null}
        {g.status === "complete" || g.status === "awaiting_acceptance" || g.status === "blocked" || g.status === "failed" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy || followUpsBusy}
            onClick={() => setFollowUpsOpen(true)}
          >
            <Icon name={followUpsBusy ? "Loader" : "Plus"} aria-hidden className={`size-3.5 ${followUpsBusy ? "animate-spin" : ""}`} />
            Propose follow-ups
          </Button>
        ) : null}
        {g.status === "complete" || g.status === "awaiting_acceptance" || g.status === "failed" || g.status === "cancelled" ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            aria-busy={goal.acting === "clear" || undefined}
            onClick={() => void run(goal.clear(), "Could not dismiss the run")}
          >
            {actionLabel(goal.acting === "clear", "X", "Dismiss", "Dismissing…")}
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground"
            disabled={busy}
            aria-busy={goal.acting === "stop" || undefined}
            onClick={() => void run(goal.stop(), "Could not stop the run")}
          >
            {actionLabel(goal.acting === "stop", "Square", "Stop", "Stopping…")}
          </Button>
        )}
      </span>
    </div>
    {g.baselineRefreshNotice ? (
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-1 text-xs text-muted-foreground md:px-4">
        <Icon name="Info" aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate" title={g.baselineRefreshNotice.paths.join(", ")}>
          Protected baseline refreshed ({g.baselineRefreshNotice.paths.length} file
          {g.baselineRefreshNotice.paths.length === 1 ? "" : "s"}) because another Goal changed them
          {g.baselineRefreshNotice.paths.length > 0
            ? `: ${g.baselineRefreshNotice.paths.slice(0, 3).join(", ")}${g.baselineRefreshNotice.paths.length > 3 ? "…" : ""}`
            : ""}
        </span>
      </div>
    ) : null}
    {g.status === "complete" && g.cards.length > 0 ? (
      <details className="shrink-0 border-b border-border bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground md:px-4">
        <summary className="cursor-pointer select-none">
          Result evidence · {g.progress.green}/{g.progress.total} cards verified
          {reviewBacklog.length > 0
            ? ` · ${reviewBacklog.length} review finding${reviewBacklog.length === 1 ? "" : "s"}`
            : ""}
        </summary>
        {evidenceList}
      </details>
    ) : null}
    {showFinalPanel ? (
      <details className="group shrink-0 border-b border-border bg-destructive/5 px-3 py-1 text-xs md:px-4">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 select-none [&::-webkit-details-marker]:hidden">
          <Icon
            name="ChevronDown"
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
          />
          <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0 text-destructive" />
          <span className="font-medium text-foreground">
            {blockedKind === "protected_file"
              ? "Protected files changed during final verification"
              : "Final check failed"}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {g.progress.green}/{g.progress.total} green
          </span>
          {latestFailure !== null ? (
            <span className="min-w-0 flex-1 truncate text-muted-foreground" title={latestFailure.summary}>
              {latestFailure.summary}
            </span>
          ) : null}
        </summary>
        <div className="flex flex-col gap-2 pt-1.5 pb-1 pl-5">
          {passedBeforeFinal || failureCountSame > 1 || latestFailure?.looksFlaky || timedOut ? (
            <div className="flex flex-wrap items-center gap-2">
              {passedBeforeFinal ? (
                <Badge variant="outline" className="shrink-0 border-border font-normal text-muted-foreground">
                  Passed before in this Goal
                </Badge>
              ) : null}
              {failureCountSame > 1 ? (
                <Badge variant="outline" className="shrink-0 border-destructive/40 font-normal text-destructive">
                  Failed {failureCountSame}x at the same point
                </Badge>
              ) : null}
              {latestFailure?.looksFlaky ? (
                <Badge
                  variant="outline"
                  className="shrink-0 border-amber-500/50 font-normal text-amber-700 dark:text-amber-400"
                >
                  Looks flaky (timeout)
                </Badge>
              ) : timedOut ? (
                <Badge
                  variant="outline"
                  className="shrink-0 border-amber-500/50 font-normal text-amber-700 dark:text-amber-400"
                >
                  Timed out
                </Badge>
              ) : null}
            </div>
          ) : null}
          {latestFixThread ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 w-fit gap-1 rounded-md px-1.5 text-xs text-foreground"
              onClick={() => navigate.toThread(latestFixThread.threadId, { split: true })}
            >
              <Icon name="ExternalLink" aria-hidden className="size-3" />
              Open fix thread
            </Button>
          ) : null}
          {latestFailure ? (
            <div className="flex flex-col gap-1.5">
              <span role="alert" className="min-w-0 break-words font-medium text-foreground">
                {latestFailure.summary}
              </span>
              {latestFailure.command !== null ? (
                <div className="flex min-w-0 items-center gap-1.5">
                  <code
                    className="min-w-0 flex-1 truncate rounded border border-border bg-background px-2 py-1 font-mono text-[11px] text-muted-foreground"
                    title={latestFailure.command}
                  >
                    {latestFailure.command}
                  </code>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => copyText(latestFailure.command ?? "", "Command")}
                  >
                    <Icon name="Copy" aria-hidden className="size-3" />
                    Copy
                  </Button>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                {latestFailure.exitCode !== null ? <span>exit {latestFailure.exitCode}</span> : null}
                <span>Took {(latestFailure.durationMs / 1000).toFixed(1)}s</span>
                {latestFailure.location !== null ? (
                  <code
                    className="max-w-full truncate rounded bg-background/70 px-1.5 py-0.5 font-mono text-foreground"
                    title={latestFailure.location}
                  >
                    {latestFailure.location}
                  </code>
                ) : null}
              </div>
            </div>
          ) : (
            <span role="alert" className="min-w-0 break-words font-medium text-foreground">{g.error}</span>
          )}
          {latestFailure?.output ? (
            <details className="min-w-0">
              <summary className="flex cursor-pointer items-center gap-2 text-muted-foreground select-none">
                <span>Show full output</span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 rounded-md px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  onClick={(event) => {
                    event.preventDefault();
                    copyText(latestFailure.output, "Output");
                  }}
                >
                  <Icon name="Copy" aria-hidden className="size-3" />
                  Copy output
                </Button>
              </summary>
              <pre className="mt-1 max-h-64 overflow-auto rounded-md border border-border bg-background/80 p-2 font-mono text-[11px] whitespace-pre-wrap text-foreground">
                {latestFailure.output}
              </pre>
            </details>
          ) : null}
          {finalAttempts.length > 0 ? (
            <details className="min-w-0">
              <summary className="cursor-pointer text-muted-foreground select-none">
                Attempt history ({finalAttempts.length})
              </summary>
              <ul className="mt-1 flex flex-col gap-0.5 text-foreground">
                {[...finalAttempts].reverse().map((attempt) => (
                  <li key={`${attempt.at}-${attempt.summary}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className={attempt.ok ? "text-emerald-600" : "text-destructive"}>
                      {attempt.ok ? "passed" : "failed"}
                    </span>
                    <span className="text-muted-foreground">{new Date(attempt.at).toLocaleString()}</span>
                    <span className="text-muted-foreground">{(attempt.durationMs / 1000).toFixed(1)}s</span>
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
        </div>
      </details>
    ) : null}
    {errors.length > 0 ? (
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-destructive/5 px-3 py-1 text-xs text-destructive md:px-4">
        <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0" />
        <span role="alert" className="min-w-0 flex-1 truncate" title={errors.join(" · ")}>
          {errors.join(" · ")}
        </span>
      </div>
    ) : null}
    <Dialog
      open={followUpsOpen}
      onOpenChange={(open) => {
        if (!followUpsBusy) setFollowUpsOpen(open);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Propose follow-up cards?</DialogTitle>
          <DialogDescription>
            This batch-creates proposed follow-up cards on Kanvas from the review backlog, blocked
            cards or failure notes. They stay proposed until you approve each one on the board; nothing
            runs automatically.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={followUpsBusy}
            onClick={() => setFollowUpsOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={followUpsBusy}
            onClick={proposeFollowUps}
          >
            <Icon name={followUpsBusy ? "Loader" : "Plus"} aria-hidden className={`size-3.5 ${followUpsBusy ? "animate-spin" : ""}`} />
            {followUpsBusy ? "Proposing…" : "Propose follow-ups"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog
      open={rejectOpen}
      onOpenChange={(open) => {
        if (!busy) setRejectOpen(open);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Reject this card?</DialogTitle>
          <DialogDescription>
            The card is blocked for another attempt. Add what should change; the retry brief carries
            this feedback.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          rows={3}
          value={rejectComment}
          onChange={(event) => setRejectComment(event.target.value)}
          placeholder="Optional: what should change?"
          className="text-xs"
        />
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setRejectOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            aria-busy={goal.acting === "reject" || undefined}
            onClick={() => {
              void goal.reject(rejectComment).then((error) => {
                if (error !== null) {
                  toast.error("Could not reject the card", { description: error });
                  return;
                }
                setRejectOpen(false);
              });
            }}
          >
            {actionLabel(goal.acting === "reject", "X", "Reject card", "Rejecting…")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog
      open={acceptOpen}
      onOpenChange={(open) => {
        if (!busy) setAcceptOpen(open);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Accept judged criteria?</DialogTitle>
          <DialogDescription>
            This card has judged criteria. Cite the evidence you checked (file:line, command
            output or rationale); the citation is recorded with the acceptance.
          </DialogDescription>
        </DialogHeader>
        {current?.review ? (
          <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
            Review lenses ({current.review.verdict}): {current.review.summary}
            <br />
            Citations: {current.review.citations.join(" | ")}
          </p>
        ) : null}
        <Textarea
          rows={3}
          value={acceptComment}
          onChange={(event) => setAcceptComment(event.target.value)}
          placeholder="Required: cite the evidence you checked"
          className="text-xs"
        />
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setAcceptOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || acceptComment.trim() === ""}
            aria-busy={goal.acting === "accept" || undefined}
            onClick={() => {
              void goal.accept(acceptComment).then((error) => {
                if (error !== null) {
                  toast.error("Could not accept the card", { description: error });
                  return;
                }
                setAcceptOpen(false);
              });
            }}
          >
            {actionLabel(goal.acting === "accept", "Check", "Accept card", "Accepting…")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog
      open={acceptResultOpen}
      onOpenChange={(open) => {
        if (!busy) setAcceptResultOpen(open);
      }}
    >
      <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Review this {label} result</DialogTitle>
          <DialogDescription>
            {g.progress.green}/{g.progress.total} cards are verified
            {latestPassingFinal !== null
              ? " and the final check passed"
              : finalAttempts.length === 0
                ? " (no final check command was configured)"
                : ""}
            . Accepting records that you reviewed the result evidence.
          </DialogDescription>
        </DialogHeader>
        {acceptanceReasons.length > 0 ? (
          <div className="grid gap-1 text-xs">
            <span className="font-medium text-foreground">Why this needs you</span>
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
              {acceptanceReasons.map((reason) => (
                <li key={reason} className="break-words">
                  {reason}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {g.doneWhen !== "" ? (
          <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Done when:</span> {g.doneWhen}
          </p>
        ) : null}
        <details className="min-w-0 text-xs">
          <summary className="cursor-pointer select-none rounded text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Evidence · {g.cards.length} card{g.cards.length === 1 ? "" : "s"}
            {reviewBacklog.length > 0
              ? ` · ${reviewBacklog.length} review finding${reviewBacklog.length === 1 ? "" : "s"}`
              : ""}
          </summary>
          {evidenceList}
        </details>
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setAcceptResultOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            aria-busy={goal.acting === "accept_result" || undefined}
            onClick={() => {
              void goal.acceptResult().then((error) => {
                if (error !== null) {
                  toast.error(`Could not accept the ${label.toLowerCase()} result`, {
                    description: error,
                  });
                  return;
                }
                setAcceptResultOpen(false);
              });
            }}
          >
            {actionLabel(goal.acting === "accept_result", "Check", "Accept result", "Accepting…")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog
      open={sendBackOpen}
      onOpenChange={(open) => {
        if (!busy) setSendBackOpen(open);
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Send this {label} result back?</DialogTitle>
          <DialogDescription>
            The {label.toLowerCase()} reopens for a revised plan from the planner with your feedback.
            Your feedback is required and recorded; nothing new runs until you approve the revised
            plan.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          rows={4}
          value={sendBackComment}
          onChange={(event) => setSendBackComment(event.target.value)}
          placeholder="Required: what should change or be fixed?"
          className="text-xs"
        />
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setSendBackOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy || sendBackComment.trim() === ""}
            aria-busy={goal.acting === "send_back" || undefined}
            onClick={() => {
              void goal.sendBack(sendBackComment.trim()).then((error) => {
                if (error !== null) {
                  toast.error("Could not send the result back", { description: error });
                  return;
                }
                setSendBackOpen(false);
              });
            }}
          >
            {actionLabel(goal.acting === "send_back", "RotateCcw", "Send back for changes", "Sending back…")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog
      open={fixOpen}
      onOpenChange={(open) => {
        if (!fixBusy) setFixOpen(open);
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Request a fix worker?</DialogTitle>
          <DialogDescription>
            Spawns a worker thread focused on the current failure. The Goal stays blocked with all
            green cards preserved; when the fix lands, run the final check again.
          </DialogDescription>
        </DialogHeader>
        {latestFailure ? (
          <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
            {latestFailure.command !== null ? <code className="font-mono">{latestFailure.command}</code> : null}{" "}
            {latestFailure.location !== null ? <code className="font-mono">{latestFailure.location}</code> : null}
            <br />
            {latestFailure.summary}
          </p>
        ) : g.error ? (
          <p className="rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">{g.error}</p>
        ) : null}
        <Textarea
          rows={3}
          value={fixInstruction}
          onChange={(event) => setFixInstruction(event.target.value)}
          placeholder="Optional: extra guidance for the fix worker"
          className="text-xs"
        />
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={fixBusy}
            onClick={() => setFixOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={fixBusy}
            aria-busy={fixBusy || undefined}
            onClick={() => {
              setFixBusy(true);
              const instruction = fixInstruction.trim();
              void rpc
                .call("run_request_fix", {
                  runId: g.id,
                  ...(instruction === "" ? {} : { instruction }),
                })
                .then(
                  (result) => {
                    setFixBusy(false);
                    setFixOpen(false);
                    toast.success("Fix worker started", { description: result.threadId });
                    void goal.refresh();
                    navigate.toThread(result.threadId, { split: true });
                  },
                  (cause: unknown) => {
                    setFixBusy(false);
                    toast.error("Could not start fix worker", { description: errorMessage(cause) });
                  },
                );
            }}
          >
            {actionLabel(fixBusy, "Plus", "Start fix worker", "Starting…")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <GoalsHistoryDialog
      projectId={g.projectId}
      open={historyOpen}
      onOpenChange={setHistoryOpen}
      onChanged={() => void goal.refresh()}
    />
    <Dialog open={switcherOpen} onOpenChange={setSwitcherOpen}>
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col gap-2.5 overflow-hidden p-5">
        <DialogHeader className="shrink-0 space-y-1">
          <DialogTitle>Active goals and runs</DialogTitle>
          <DialogDescription>
            Active and queued goals in this project. Pick one to see its status, progress and
            actions.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
          <ul className="flex flex-col gap-1">
            {allGoals.map((item) => {
              const selected = item.id === g.id;
              const itemCurrent = currentCardOf(item);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    title={item.objective}
                    onClick={() => {
                      setSwitcherOpen(false);
                      if (item.id !== g.id) {
                        goal.select(item.id);
                        goal.setPlanOpen(false);
                      }
                    }}
                    className={`flex w-full min-w-0 flex-col gap-0.5 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      selected
                        ? "border-primary bg-background shadow-sm"
                        : "border-border hover:bg-muted/40"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className={`size-1.5 shrink-0 rounded-full ${goalStatusDotClass(item.status)}`} aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {item.objective}
                      </span>
                      <Badge variant={goalStatusBadgeVariant(item.status)} className="shrink-0 font-normal">
                        {statusLabel(item.status)}
                      </Badge>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {item.progress.green}/{item.progress.total}
                      </span>
                      {selected ? (
                        <>
                          <Icon name="Check" aria-hidden className="size-3.5 shrink-0 text-primary" />
                          <span className="sr-only">current</span>
                        </>
                      ) : null}
                    </span>
                    {itemCurrent !== undefined ? (
                      <span className="min-w-0 truncate pl-3 text-muted-foreground">
                        Now: <span className="font-mono">{itemCurrent.id}</span> · {itemCurrent.title}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
          {goal.queued.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <span className="text-muted-foreground">Queued ({goal.queued.length})</span>
              <ul className="flex flex-col gap-1">
                {goal.queued.map((item) => (
                  <li
                    key={item.id}
                    className="flex min-w-0 items-center gap-1.5 rounded-lg border border-dashed border-border bg-muted/30 px-2.5 py-1.5"
                  >
                    <span className="min-w-0 flex-1 truncate" title={item.objective}>
                      {item.objective}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove queued goal: ${item.objective}`}
                      disabled={busy}
                      aria-busy={goal.acting === `cancel:${item.id}` || undefined}
                      className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive disabled:opacity-50"
                      onClick={() =>
                        void run(goal.cancelQueued(item.id), "Could not remove the queued goal")
                      }
                    >
                      <Icon
                        name={goal.acting === `cancel:${item.id}` ? "Loader" : "X"}
                        aria-hidden
                        className={`size-3 ${goal.acting === `cancel:${item.id}` ? "animate-spin" : ""}`}
                      />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        <DialogFooter className="shrink-0">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            onClick={() => {
              setSwitcherOpen(false);
              goal.setCreateOpen(true);
            }}
          >
            <Icon name="Target" aria-hidden className="size-3.5" />
            Add goal
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
  );
}

function goalAdviceText(result: DecisionResult): { tone: "success" | "neutral" | "warning"; title: string; hint: string } | null {
  if (result.status !== "ok") return null;
  const { decision } = result;
  const confidence = percent(decision.confidence);
  const low = decision.confident ? "" : ` The model is not confident (${confidence}); treat this as a weak hint.`;
  if (decision.choice === "goal") {
    return {
      tone: "success",
      title: `Looks like a good fit for Goal mode (${confidence} confidence)`,
      hint: `Advisory only — creating a goal is never blocked.${low}`,
    };
  }
  if (decision.choice === "orchestrate") {
    return {
      tone: "warning",
      title: `This looks more like one orchestrated task (${confidence})`,
      hint: `A Goal still works if you want the verified card runner.${low}`,
    };
  }
  return {
    tone: "neutral",
    title: `This looks like a direct change (${confidence})`,
    hint: `A Goal may be more process than this needs, but you can still create one.${low}`,
  };
}

function DecisionAdviceRow({
  advice,
  currentKey,
  mapOk,
  compact = false,
}: {
  advice: ReturnType<typeof useDecisionAdvice>;
  currentKey: string;
  mapOk: (result: DecisionResult) => { tone: "success" | "neutral" | "warning"; title: string; hint: string } | null;
  compact?: boolean;
}) {
  const state = advice.state;
  if (state.status === "idle") return null;
  if (state.status === "loading" || state.key !== currentKey) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <Icon name="Loader" className="size-3.5 animate-spin" />
        Asking the decision model…
      </div>
    );
  }
  if (state.result === null) return null;
  if (state.result.status === "error") {
    return <DecisionErrorNote error={state.result.error} onRetry={advice.retry} compact />;
  }
  const ok = mapOk(state.result);
  if (ok === null) return null;
  if (compact) {
    return (
      <details className="group shrink-0 rounded-md border border-border bg-muted/20 px-3 py-1.5 text-xs">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
          <Icon
            name={ok.tone === "success" ? "CircleCheck" : "AlertTriangle"}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 truncate font-medium text-foreground">{ok.title}</span>
          <span className="ml-auto shrink-0 text-muted-foreground">why</span>
        </summary>
        <p className="mt-1 pl-5 text-muted-foreground">{ok.hint}</p>
      </details>
    );
  }
  return (
    <div
      className={`rounded-lg border px-3 py-2 text-xs ${
        ok.tone === "success"
          ? "border-primary/40 bg-primary/5"
          : ok.tone === "warning"
            ? "border-border bg-muted/40"
            : "border-border bg-muted/30"
      }`}
    >
      <p className="font-medium text-foreground">{ok.title}</p>
      <p className="mt-0.5 text-muted-foreground">{ok.hint}</p>
    </div>
  );
}

function useSharedDod(enabled: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [dod, setDod] = useState<{ text: string; isDefault: boolean } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void rpc.call("definition_of_done", null).then(
      (result) => {
        if (!cancelled) setDod(result as { text: string; isDefault: boolean });
      },
      () => {
        // The card stays explanatory even when the shared text cannot be read.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [rpc, enabled]);
  return dod;
}

function DoneDefinitionCard({ dod, isDefault, className = "" }: { dod: string; isDefault?: boolean; className?: string }) {
  const text = dod.trim();
  return (
    <details className={`group rounded-md border border-border bg-muted/20 px-3 py-1.5 text-xs ${className === "" ? "shrink-0" : className}`}>
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground [&::-webkit-details-marker]:hidden">
        <Icon name="ChevronDown" aria-hidden className="size-3.5 shrink-0 transition-transform group-open:rotate-180" />
        <span className="font-medium text-foreground">Done criteria</span>
        <span>Shared Definition of Done · planner drafts for acceptance criteria</span>
      </summary>
      <div className="grid gap-3 pb-1 pl-5 pt-2 sm:grid-cols-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
            Definition of Done
            <Badge variant="secondary" className="font-normal">
              Shared · applied automatically
            </Badge>
          </p>
          <p className="mt-0.5 leading-relaxed text-muted-foreground">
            Quality baseline from plugin settings for the planner and every worker.
          </p>
          {text === "" ? null : (
            <details className="mt-1.5">
              <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
                View shared Definition of Done
                {isDefault === true ? " (built-in default)" : isDefault === false ? " (configured)" : ""}
              </summary>
              <p className="mt-1 whitespace-pre-wrap leading-relaxed text-muted-foreground">{text}</p>
            </details>
          )}
        </div>
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
            Acceptance criteria
            <Badge variant="outline" className="font-normal">
              Planner drafts · you approve
            </Badge>
          </p>
          <p className="mt-0.5 leading-relaxed text-muted-foreground">
            Task-specific checks per card plus the final verification command.
          </p>
        </div>
      </div>
    </details>
  );
}

export function GoalCreateDialog({ goal }: { goal: GoalState }) {
  const [inputs, setInputs] = useState<GoalInputValues>(() => emptyGoalInputs());
  const [startMode, setStartMode] = useState<GoalStartMode>("queue");
  const [reviewPolicy, setReviewPolicy] = useState<"" | "commands-only" | "lenses">("");
  const [autonomy, setAutonomy] = useState<"" | "auto" | "supervised">("");
  const [planningMode, setPlanningMode] = useState<"" | PlanningMode>("");
  const [gitCommit, setGitCommit] = useState<"" | GitCommitPolicy>("");
  const [gitBranch, setGitBranch] = useState<"" | GitBranchPolicy>("");
  const [gitPush, setGitPush] = useState<"" | GitPushPolicy>("");
  const [defaults, setDefaults] = useState<{
    reviewPolicy: string;
    autonomy: string;
    planningMode: PlanningMode;
    planningModeAuto: boolean;
    gitCommit: GitCommitPolicy;
    gitBranch: GitBranchPolicy;
    gitPush: GitPushPolicy;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = goal.acting === "create";
  const hasActive = goal.runs.some((item) => item.status !== "queued");
  const rpc = useRpc<typeof rpcContract>();
  useEffect(() => {
    if (!goal.createOpen) return;
    setStartMode("queue");
    setReviewPolicy("");
    setAutonomy("");
    setPlanningMode("");
    setGitCommit("");
    setGitBranch("");
    setGitPush("");
    let cancelled = false;
    void rpc.call("config_get", null).then((result) => {
      if (!cancelled) {
        setDefaults({
          reviewPolicy: result.values.goalReviewPolicy,
          autonomy: result.values.goalAutonomy,
          planningMode: result.values.goalPlanningMode,
          planningModeAuto: result.values.planningModeAuto === true,
          gitCommit: result.values.goalGitCommit,
          gitBranch: result.values.goalGitBranch,
          gitPush: result.values.goalGitPush,
        });
      }
    }).catch(() => {
      // Settings unavailable: keep generic Default labels.
    });
    return () => {
      cancelled = true;
    };
  }, [goal.createOpen, rpc]);
  const { config } = useDecisionConfig();
  const sharedDod = useSharedDod(goal.createOpen);
  const invalid = validateGoalInputs(inputs);
  const validationHint = invalid !== null && inputs.objective.trim() !== "" ? invalid : null;
  const normalized = normalizeGoalInputs(inputs);
  const adviceKey = JSON.stringify([
    normalized.objective,
    normalized.doneWhen,
    normalized.limits,
    normalized.planInput !== "",
  ]);
  const advice = useDecisionAdvice({
    enabled: goal.createOpen && config?.configured === true && invalid === null,
    key: adviceKey,
    delay: config?.debounceMs ?? 300,
    run: () =>
      rpc.call("decision_goal", {
        objective: normalized.objective,
        ...(normalized.doneWhen === "" ? {} : { doneWhen: normalized.doneWhen }),
        ...(normalized.limits === "" ? {} : { limits: normalized.limits }),
      }),
  });

  const effectiveGitBranch = gitBranch === "" ? (defaults?.gitBranch ?? "off") : gitBranch;
  const effectiveGitCommit = gitCommit === "" ? (defaults?.gitCommit ?? "off") : gitCommit;
  const prAllowed = effectiveGitBranch === "goal" && effectiveGitCommit !== "off";
  const submit = async (): Promise<void> => {
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    const failure = await goal.create(inputs, hasActive ? startMode : "queue", {
      ...(reviewPolicy === "" ? {} : { reviewPolicy }),
      ...(autonomy === "" ? {} : { autonomy }),
      ...(planningMode === "" ? {} : { planningMode }),
      ...(gitCommit === "" ? {} : { gitCommit }),
      ...(gitBranch === "" ? {} : { gitBranch }),
      ...(gitPush === "" || !prAllowed ? {} : { gitPush }),
    });
    if (failure !== null) {
      setError(failure);
      return;
    }
    setInputs(emptyGoalInputs());
    goal.setCreateOpen(false);
  };

  return (
    <Dialog
      open={goal.createOpen}
      onOpenChange={(open) => {
        if (!busy) goal.setCreateOpen(open);
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New goal</DialogTitle>
          <DialogDescription>
            Start from an objective and, optionally, paste a detailed plan/spec or attach text files.
            The planner verifies that starting material against the repo, proposes cards and
            Definition of Done for your review, and the runner executes them only after you approve.
            When another Goal is already in setup or running, choose whether this one queues behind
            the current plan or starts planning in parallel.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DoneDefinitionCard dod={sharedDod?.text ?? ""} isDefault={sharedDod?.isDefault} />
          <GoalInputsFields
            value={inputs}
            disabled={busy}
            onChange={(patch) => setInputs((previous) => ({ ...previous, ...patch }))}
          />
          {hasActive ? (
            <fieldset className="grid gap-1.5">
              <legend className="text-xs font-medium text-foreground">When should it start?</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  aria-pressed={startMode === "queue"}
                  disabled={busy}
                  onClick={() => setStartMode("queue")}
                  className={`flex flex-col gap-0.5 rounded-lg border p-2.5 text-left text-xs transition-colors disabled:opacity-60 ${
                    startMode === "queue"
                      ? "border-primary bg-primary/5 text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                  }`}
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    <Icon name="FileText" aria-hidden className="size-3.5 shrink-0" />
                    Queue after current setup
                  </span>
                  <span className="leading-relaxed text-muted-foreground">
                    Waits for the plan currently in setup to be approved. Tasks already running keep going.
                  </span>
                </button>
                <button
                  type="button"
                  aria-pressed={startMode === "parallel"}
                  disabled={busy}
                  onClick={() => setStartMode("parallel")}
                  className={`flex flex-col gap-0.5 rounded-lg border p-2.5 text-left text-xs transition-colors disabled:opacity-60 ${
                    startMode === "parallel"
                      ? "border-primary bg-primary/5 text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                  }`}
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    <Icon name="Play" aria-hidden className="size-3.5 shrink-0" />
                    Start planning now
                  </span>
                  <span className="leading-relaxed text-muted-foreground">
                    Plans alongside other Goals. Cards still execute one worker at a time on the shared repo.
                  </span>
                </button>
              </div>
            </fieldset>
          ) : null}
          <details className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs">
            <summary className="cursor-pointer select-none font-medium text-foreground">
              Advanced options
            </summary>
            <div className="mt-2.5 grid gap-2.5">
              <div className="grid gap-1">
                <span className="font-medium text-foreground">Review policy</span>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    ["", defaults === null ? "Default (settings)" : `Default (${defaults.reviewPolicy === "lenses" ? "fresh lenses" : "commands only"})`],
                    ["commands-only", "Commands only"],
                    ["lenses", "Fresh lenses per card"],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value === "" ? "default" : value}
                      type="button"
                      aria-pressed={reviewPolicy === value}
                      disabled={busy}
                      onClick={() => setReviewPolicy(value)}
                      className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60 ${
                        reviewPolicy === value
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid gap-1">
                <span className="font-medium text-foreground">Autonomy</span>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    ["", defaults === null ? "Default (settings)" : `Default (${defaults.autonomy})`],
                    ["auto", "Auto"],
                    ["supervised", "Supervised (accept each card)"],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value === "" ? "default" : value}
                      type="button"
                      aria-pressed={autonomy === value}
                      disabled={busy}
                      onClick={() => setAutonomy(value)}
                      className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60 ${
                        autonomy === value
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid gap-1">
                <span className="font-medium text-foreground">Planning strategy</span>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    ["", defaults === null ? "Default (settings)" : defaults.planningModeAuto ? "Default (decision model)" : `Default (${PLANNING_STRATEGIES[defaults.planningMode].label.toLowerCase()})`],
                    ["one-shot", PLANNING_STRATEGIES["one-shot"].label],
                    ["structured", PLANNING_STRATEGIES.structured.label],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value === "" ? "default" : value}
                      type="button"
                      aria-pressed={planningMode === value}
                      disabled={busy}
                      onClick={() => setPlanningMode(value)}
                      className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60 ${
                        planningMode === value
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span className="text-[11px] leading-relaxed text-muted-foreground">
                  {planningMode === "" && defaults?.planningModeAuto === true
                    ? `The decision model picks one-shot or structured from this Goal's request: structured applies whenever the model leans structured, one-shot only at confidence at or above the threshold, and a failed answer falls back to ${PLANNING_STRATEGIES[defaults.planningMode].label.toLowerCase()}.`
                    : PLANNING_STRATEGIES[
                        planningMode === "" ? (defaults?.planningMode ?? "one-shot") : planningMode
                      ].explanation}
                </span>
              </div>
              <div className="grid gap-1">
                <span className="font-medium text-foreground">Git commits</span>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    ["", defaults === null ? "Default (settings)" : `Default (${defaults.gitCommit})`],
                    ["off", "Off (leave uncommitted)"],
                    ["per-card", "Per card"],
                    ["per-goal", "At Goal end"],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value === "" ? "default" : value}
                      type="button"
                      aria-pressed={gitCommit === value}
                      disabled={busy}
                      onClick={() => {
                        setGitCommit(value);
                        const next = value === "" ? (defaults?.gitCommit ?? "off") : value;
                        if (next === "off") {
                          const push = gitPush === "" ? (defaults?.gitPush ?? "off") : gitPush;
                          if (push === "pr") setGitPush("off");
                        }
                      }}
                      className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60 ${
                        gitCommit === value
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid gap-1">
                <span className="font-medium text-foreground">Git branch</span>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    ["", defaults === null ? "Default (settings)" : `Default (${defaults.gitBranch})`],
                    ["off", "Off"],
                    ["goal", "Branch per Goal"],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value === "" ? "default" : value}
                      type="button"
                      aria-pressed={gitBranch === value}
                      disabled={busy}
                      onClick={() => {
                        setGitBranch(value);
                        const next = value === "" ? (defaults?.gitBranch ?? "off") : value;
                        if (next !== "goal") setGitPush("");
                      }}
                      className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60 ${
                        gitBranch === value
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid gap-1">
                <span className="font-medium text-foreground">Git push</span>
                <div className="flex flex-wrap gap-1.5">
                  {([
                    ["", defaults === null ? "Default (settings)" : `Default (${defaults.gitPush})`],
                    ["off", "Off"],
                    ["branch", "Push branch"],
                    ["pr", "Push + open PR"],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value === "" ? "default" : value}
                      type="button"
                      aria-pressed={gitPush === value}
                      disabled={
                        busy ||
                        effectiveGitBranch !== "goal" ||
                        (value === "pr" && effectiveGitCommit === "off")
                      }
                      onClick={() => setGitPush(value)}
                      className={`rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60 ${
                        gitPush === value
                          ? "border-primary bg-primary/5 text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-muted/40"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {effectiveGitBranch !== "goal" ? (
                  <span className="text-[11px] leading-relaxed text-muted-foreground">
                    Push requires a Goal branch; it stays off while branch is off.
                  </span>
                ) : effectiveGitCommit === "off" ? (
                  <span className="text-[11px] leading-relaxed text-muted-foreground">
                    Push + open PR requires commits; pick a commit policy to enable it.
                  </span>
                ) : null}
              </div>
              <p className="leading-relaxed text-muted-foreground">
                Overrides apply only to this Goal. Both origins use the same runner, plan schema,
                verification and review code; defaults come from Orchestrate settings.
              </p>
            </div>
          </details>
          {config?.configured === true && goal.createOpen ? (
            <DecisionAdviceRow advice={advice} currentKey={adviceKey} mapOk={goalAdviceText} />
          ) : null}
          {error !== null || validationHint !== null ? (
            <p role="alert" className="text-xs leading-relaxed text-destructive">
              {error ?? validationHint}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 rounded-lg text-xs"
              disabled={busy}
              onClick={() => goal.setCreateOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className="h-8 gap-1.5 rounded-lg text-xs"
              disabled={busy || invalid !== null}
            >
              <Icon
                name={busy ? "Loader" : "Target"}
                aria-hidden
                className={`size-3.5 ${busy ? "animate-spin" : ""}`}
              />
              {busy ? "Drafting plan…" : "Draft plan"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function goalPlanAdviceText(result: DecisionResult): { tone: "success" | "neutral" | "warning"; title: string; hint: string } | null {
  if (result.status !== "ok") return null;
  const { decision } = result;
  const confidence = percent(decision.confidence);
  const low = decision.confident ? "" : ` The model is not confident (${confidence}); treat this as a weak hint.`;
  if (decision.choice === "looks_ready") {
    return {
      tone: "success",
      title: `Model sees a ready plan (${confidence} confidence)`,
      hint: `Advisory only — you decide whether to approve.${low}`,
    };
  }
  return {
    tone: "warning",
    title: `Model suggests reviewing this plan for gaps (${confidence})`,
    hint: `Advisory only — Approve & run is still available.${low}`,
  };
}

function GoalPlanDialog({
  goal,
  open,
  onOpenChange,
  planningSession,
  onPlanningSession,
}: {
  goal: GoalState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  planningSession: PlanningSession | null;
  onPlanningSession: (session: PlanningSession) => void;
}) {
  const [annotations, setAnnotations] = useState<PlanReviewAnnotation[]>([]);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [editingInputs, setEditingInputs] = useState(false);
  const [inputDraft, setInputDraft] = useState<GoalInputValues>(() => emptyGoalInputs());
  const g = goal.goal;
  const busy = goal.acting !== null;
  const awaiting = g !== null && g.status === "awaiting_approval";
  const planningLive =
    planningSession !== null &&
    (planningSession.status === "waiting" || planningSession.status === "running");
  const threadRun = g?.origin?.kind === "thread";
  const waiting = goal.runs.filter((item) => item.status === "awaiting_approval");
  const queue =
    g === null || waiting.some((item) => item.id === g.id) ? waiting : [g, ...waiting];
  const queuePosition = g === null ? 0 : queue.findIndex((item) => item.id === g.id) + 1;
  const nextQueueGoal = queue.length > 1 ? queue[queuePosition % queue.length] : null;
  const runWord = threadRun ? "Run" : "goal";
  const rpc = useRpc<typeof rpcContract>();
  const { config } = useDecisionConfig();
  const planKey = open && awaiting ? (g?.planMarkdown ?? "") : "";
  const advice = useDecisionAdvice({
    enabled: open && awaiting && config?.configured === true && planKey !== "",
    key: planKey,
    delay: 0,
    run: () => rpc.call("decision_goal_plan", { plan: planKey.slice(0, 28000) }),
  });
  const currentInputs = g === null ? emptyGoalInputs() : goalInputsFromView(g);
  const inputPatch = editingInputs ? diffGoalInputs(currentInputs, inputDraft) : null;
  const editInvalid = validateGoalInputs(inputDraft);
  const canSaveInputs = inputPatch !== null && editInvalid === null;
  const goalKey =
    g === null ? "" : `${g.id}:${g.planVersion ?? ""}:${g.planGeneration ?? ""}`;

  useEffect(() => {
    if (!open) return;
    setAnnotations([]);
    setComment("");
    setError(null);
    setEditingInputs(false);
    setInputDraft(g === null ? emptyGoalInputs() : goalInputsFromView(g));
  }, [open, goalKey]);

  const runSnapshot: GoalRunSnapshot | null =
    g === null
      ? null
      : {
          id: g.id,
          target: threadRun ? "run" : "goal",
          objective: g.objective,
          status: g.status,
          origin: threadRun ? "thread" : "board",
          threadId: g.origin?.kind === "thread" ? (g.origin.threadId ?? null) : null,
          planMarkdown: g.planMarkdown ?? null,
          planVersion: g.planVersion ?? null,
          planGeneration: g.planGeneration ?? null,
        };
  const planningAdapter = createGoalPlanningAdapter({
    run: runSnapshot,
    session: planningSession,
    answerSession: async (action: PlanningInteractionAction, session: PlanningSession) => {
      const call = planningActionRpc(session, action);
      const result = await (
        rpc.call as unknown as (method: string, args: unknown) => Promise<{ session: unknown }>
      )(call.method, call.args);
      const updated = result.session as PlanningSession;
      onPlanningSession(updated);
      return updated;
    },
    approve: async () => await goal.approve(),
    requestChanges: async (_run, change) =>
      await goal.requestChanges({
        ...(change.comment === undefined ? {} : { comment: change.comment }),
        ...(change.annotations === undefined ? {} : { annotations: change.annotations }),
        ...(change.inputs === undefined ? {} : { inputs: change.inputs as GoalInputPatch }),
      }),
  });

  const approve = async (): Promise<void> => {
    setError(null);
    try {
      await planningAdapter.answer({ kind: "plan-approval", verdict: "approved" });
    } catch (cause) {
      setError(errorMessage(cause));
      return;
    }
    onOpenChange(false);
  };

  const canRequestChanges = annotations.length > 0 || comment.trim() !== "";
  const carriedReview = [
    annotations.length === 0 ? "" : `${annotations.length} annotation${annotations.length === 1 ? "" : "s"}`,
    comment.trim() === "" ? "" : "general comment",
  ]
    .filter(Boolean)
    .join(" and ");

  const requestChanges = async (): Promise<void> => {
    if (!canRequestChanges) return;
    setError(null);
    try {
      await planningAdapter.answer({
        kind: "plan-approval",
        verdict: "changes_requested",
        ...planReviewFeedbackPayload(annotations, comment),
      });
    } catch (cause) {
      setError(errorMessage(cause));
      return;
    }
    onOpenChange(false);
  };

  const startEditingInputs = () => {
    setInputDraft(currentInputs);
    setError(null);
    setEditingInputs(true);
  };

  const saveInputs = async (): Promise<void> => {
    if (inputPatch === null) return;
    setError(null);
    try {
      await planningAdapter.answer({
        kind: "plan-approval",
        verdict: "changes_requested",
        ...planReviewFeedbackPayload(annotations, comment),
        inputs: inputPatch,
      });
    } catch (cause) {
      setError(errorMessage(cause));
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open && (awaiting || planningLive)}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        className="flex min-h-0 max-w-3xl flex-1 flex-col gap-2 overflow-hidden p-4 sm:max-h-[90vh] sm:flex-none sm:gap-2.5 sm:p-5"
        compactContentClassName="h-[calc(100dvh-var(--bb-drawer-keyboard-inset,0px))] max-h-[calc(100dvh-var(--bb-drawer-keyboard-inset,0px))] rounded-none border-0"
      >
        <DialogHeader className="shrink-0 space-y-1">
          <DialogTitle className="grid gap-1">
            <span className="flex min-w-0 items-center gap-2 overflow-x-auto pr-6 [&>*]:shrink-0 [&>*]:whitespace-nowrap sm:flex-wrap sm:overflow-visible">
              <span>
                {awaiting
                  ? threadRun
                    ? "Review Run plan"
                    : "Review goal plan"
                  : "Planning goal"}
              </span>
              {queue.length > 1 ? (
                <Badge variant="secondary" className="font-normal">
                  {queuePosition} of {queue.length} awaiting approval
                </Badge>
              ) : null}
              {g ? (
                <Badge variant="outline" className="font-normal">
                  {g.reviewPolicy ?? "commands-only"} review
                </Badge>
              ) : null}
              {g?.autonomy ? (
                <Badge variant="outline" className="font-normal">
                  {g.autonomy}
                </Badge>
              ) : null}
              {g?.planningMode ? (
                <Badge variant="outline" className="font-normal">
                  {g.planningMode} planning
                </Badge>
              ) : null}
              {g?.git ? (
                <Badge
                  variant="outline"
                  className="font-normal"
                  title={
                    g.git.notes.length > 0 ? g.git.notes.join("\n") : "Git delivery for this Goal"
                  }
                >
                  git {g.git.policy.commit} · branch {g.git.policy.branch} · push {g.git.policy.push}
                  {g.git.disabled ? " (skipped: another active Goal)" : ""}
                </Badge>
              ) : null}
              {g?.worktreeNote ? (
                <Badge variant="outline" className="font-normal text-muted-foreground" title={g.worktreeNote}>
                  {g.worktreeNote}
                </Badge>
              ) : null}
              {g?.planVersion ? (
                <span
                  className="text-[11px] font-normal text-muted-foreground"
                  title={`Plan version ${g.planVersion} · generation ${g.planGeneration ?? 1}`}
                >
                  gen {g.planGeneration ?? 1}
                </span>
              ) : null}
            </span>
            {g ? (
              <span
                className="line-clamp-1 text-sm font-normal leading-5 text-foreground sm:line-clamp-2"
                title={g.objective}
              >
                {g.objective}
              </span>
            ) : null}
          </DialogTitle>
          <DialogDescription className="hidden text-xs leading-4 text-muted-foreground sm:block">
            {awaiting
              ? `Approve to promote the draft cards and start the runner · Request changes re-plans.${
                  queue.length > 1 ? " Next pending plan opens after approval." : ""
                }`
              : "Structured planning is running. Answer the planner's checkpoints here; the plan opens for review when planning finishes."}
          </DialogDescription>
        </DialogHeader>
        <DoneDefinitionCard
          dod={g?.definitionOfDone ?? ""}
          className="min-h-0 max-h-[40dvh] shrink overflow-y-auto"
        />
        {editingInputs ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto rounded-md border border-border p-3">
            <div>
              <p className="text-sm font-medium">Edit {runWord} inputs and re-plan</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Saving updates the {runWord} inputs, clears the pending approval, and sends the previous
                plan back {threadRun ? "to this thread" : "to a fresh planner"} with your edits. You
                will review the new plan before anything runs.
              </p>
              {carriedReview === "" ? null : (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Your {carriedReview} from this review will be sent with the new inputs too.
                </p>
              )}
            </div>
            <GoalInputsFields
              value={inputDraft}
              disabled={busy}
              onChange={(patch) => setInputDraft((previous) => ({ ...previous, ...patch }))}
            />
            {error !== null || (editInvalid !== null && inputDraft.objective.trim() !== "") ? (
              <p role="alert" className="text-xs leading-relaxed text-destructive">
                {error ?? editInvalid}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 rounded-lg text-xs"
                disabled={busy}
                onClick={() => {
                  setEditingInputs(false);
                  setError(null);
                }}
              >
                Back to plan
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8 gap-1.5 rounded-lg text-xs"
                disabled={busy || !canSaveInputs}
                aria-busy={busy || undefined}
                onClick={() => void saveInputs()}
              >
                <Icon name={busy ? "Loader" : "RotateCcw"} aria-hidden className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
                {busy ? "Saving…" : "Save & re-plan"}
              </Button>
            </div>
            {!canSaveInputs && inputPatch === null ? (
              <p className="text-right text-xs text-muted-foreground">No input changes yet.</p>
            ) : null}
          </div>
        ) : planningSession !== null && !awaiting ? (
          <StructuredPlanningPanel session={planningSession} onSession={onPlanningSession} />
        ) : (
          <>
            {config?.configured === true && open && awaiting ? (
              <DecisionAdviceRow advice={advice} currentKey={planKey} mapOk={goalPlanAdviceText} compact />
            ) : null}
            <AnnotatedPlan
              plan={g?.planMarkdown ?? ""}
              annotations={annotations}
              onAnnotationsChange={setAnnotations}
              disabled={busy}
              className="min-h-0 flex-1 sm:min-h-[10rem]"
            />
            <div className="shrink-0 border-t border-border pt-2">
              <PlanReviewResponse
              comment={comment}
              onCommentChange={setComment}
              busy={busy}
              pending={goal.acting === "approve" ? "approve" : goal.acting === "changes" ? "changes" : null}
              error={error}
              cancelLabel={queue.length > 1 ? "Decide later" : "Close"}
              onCancel={() => onOpenChange(false)}
              extraActions={
                <>
                  {nextQueueGoal !== null ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => goal.select(nextQueueGoal.id)}
                    >
                      <Icon name="ArrowRight" aria-hidden className="size-3.5" />
                      Next plan
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={startEditingInputs}
                  >
                    <Icon name="Pencil" aria-hidden className="size-3.5" />
                    Edit inputs
                  </Button>
                </>
              }
                onRequestChanges={requestChanges}
                requestDisabled={!canRequestChanges}
                onApprove={approve}
                approveLabel="Approve & run"
                className="rounded-none border-0 p-0"
              />
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function GoalLayer({ goal }: { goal: GoalState }) {
  const status = goal.goal?.status ?? null;
  const goalId = goal.goal?.id ?? null;
  const { session: planningSession, accept: acceptPlanningSession } = useGoalPlanningSession(
    goal.goal?.projectId ?? "",
    goalId,
    status === "planning",
  );
  const hasPlanningSession = planningSession !== null;

  useEffect(() => {
    if (status !== "awaiting_approval" && !hasPlanningSession) goal.setPlanOpen(false);
  }, [status, goalId, hasPlanningSession, goal.setPlanOpen]);

  return (
    <>
      {goal.loaded && goal.goal !== null ? (
        <GoalBar
          goal={goal}
          onReviewPlan={() => goal.setPlanOpen(true)}
          planningLabel={planningGateLabel(planningSession)}
        />
      ) : null}
      <GoalCreateDialog goal={goal} />
      <GoalPlanDialog
        goal={goal}
        open={goal.planOpen}
        onOpenChange={goal.setPlanOpen}
        planningSession={planningSession}
        onPlanningSession={acceptPlanningSession}
      />
    </>
  );
}
