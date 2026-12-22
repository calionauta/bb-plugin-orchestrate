import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import type { GoalView } from "../lib/goal";
import { percent } from "@/lib/decision-copy";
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

export function useGoal(projectId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [goal, setGoal] = useState<GoalView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [acting, setActing] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const projectRef = useRef("");
  projectRef.current = projectId;
  const goalRef = useRef<GoalView | null>(null);
  goalRef.current = goal;

  const refresh = useCallback(
    async (forProject?: string) => {
      const id = forProject ?? projectRef.current;
      if (id === "" || id !== projectRef.current) return;
      try {
        const result = await rpc.call("run_get", { projectId: id });
        if (id !== projectRef.current) return;
        setGoal(result.run);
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
    if (projectId === "") return;
    void refresh(projectId);
  }, [projectId, refresh]);

  const onRealtime = useCallback(() => {
    void refresh();
  }, [refresh]);
  useRealtime("orchestrate-changed", onRealtime);

  const create = useCallback(
    async (input: GoalInputValues): GoalActionResult => {
      const inputs = normalizeGoalInputs(input);
      const invalid = validateGoalInputs(inputs);
      if (invalid !== null) return invalid;
      setActing("create");
      try {
        const result = await rpc.call("goal_create", {
          projectId: projectRef.current,
          objective: inputs.objective,
          ...(inputs.doneWhen === "" ? {} : { doneWhen: inputs.doneWhen }),
          ...(inputs.limits === "" ? {} : { limits: inputs.limits }),
          ...(inputs.planInput === "" ? {} : { planInput: inputs.planInput }),
          ...(inputs.attachments.length === 0 ? {} : { attachments: inputs.attachments }),
        });
        setGoal(result.goal);
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        setActing(null);
      }
    },
    [rpc],
  );

  const approve = useCallback(async (): GoalActionResult => {
    const current = goalRef.current;
    if (current === null) return "No active run";
    const planVersion = current.planVersion ?? undefined;
    const planGeneration = current.planGeneration;
    if (planVersion === undefined || planGeneration === undefined) {
      return "This run has no plan awaiting approval.";
    }
    setActing("approve");
    try {
      const result = await rpc.call("run_approve", {
        runId: current.id,
        planVersion,
        planGeneration,
      });
      setGoal(result.run);
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      setActing(null);
    }
  }, [rpc]);

  const requestChanges = useCallback(
    async (change: {
      comment?: string;
      annotations?: WirePlanAnnotation[];
      inputs?: GoalInputPatch;
    }): GoalActionResult => {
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
      setActing("changes");
      try {
        const result = await rpc.call("run_request_changes", {
          runId,
          ...(comment === "" ? {} : { comment }),
          ...(annotations === undefined ? {} : { annotations }),
          ...(inputs === undefined ? {} : { inputs }),
        });
        setGoal(result.run);
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        setActing(null);
      }
    },
    [rpc],
  );

  const action = useCallback(
    async (
      label: string,
      method: "run_pause" | "run_resume" | "run_cancel" | "run_retry_blocked",
    ): GoalActionResult => {
      const runId = goalRef.current?.id;
      if (runId === undefined) return "No active run";
      setActing(label);
      try {
        const result = await rpc.call(method, { runId });
        setGoal(result.run);
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        setActing(null);
      }
    },
    [rpc],
  );

  const accept = useCallback(async (comment?: string): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    setActing("accept");
    try {
      const trimmed = (comment ?? "").trim();
      const result = await rpc.call("run_accept", {
        runId,
        ...(trimmed === "" ? {} : { comment: trimmed }),
      });
      setGoal(result.run);
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      setActing(null);
    }
  }, [rpc]);

  const reject = useCallback(
    async (comment: string): Promise<GoalActionResult> => {
      const runId = goalRef.current?.id;
      if (runId === undefined) return "No active run";
      setActing("reject");
      try {
        const result = await rpc.call("run_reject", {
          runId,
          ...(comment.trim() === "" ? {} : { comment: comment.trim() }),
        });
        setGoal(result.run);
        return null;
      } catch (cause) {
        return errorMessage(cause);
      } finally {
        setActing(null);
      }
    },
    [rpc],
  );

  const replan = useCallback(async (): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    setActing("replan");
    try {
      const result = await rpc.call("run_replan", { runId });
      setGoal(result.run);
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      setActing(null);
    }
  }, [rpc]);

  const clear = useCallback(async (): GoalActionResult => {
    const runId = goalRef.current?.id;
    if (runId === undefined) return "No active run";
    setActing("clear");
    try {
      await rpc.call("run_clear", { runId });
      setGoal(null);
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      setActing(null);
    }
  }, [rpc]);

  return {
    goal,
    loaded,
    acting,
    createOpen,
    setCreateOpen,
    refresh,
    create,
    approve,
    requestChanges,
    accept,
    reject,
    pause: () => action("pause", "run_pause"),
    resume: () => action("resume", "run_resume"),
    stop: () => action("stop", "run_cancel"),
    retryBlocked: () => action("retry", "run_retry_blocked"),
    replan,
    clear,
  };
}

export type GoalState = ReturnType<typeof useGoal>;

const provenanceLabel = (config: { source: string; overriddenBy?: string | null }): string =>
  config.overriddenBy ? `${config.source} · ${config.overriddenBy}` : config.source;

const statusLabel = (status: string): string => {
  switch (status) {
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

function GoalBar({ goal, onReviewPlan }: { goal: GoalState; onReviewPlan: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectComment, setRejectComment] = useState("");
  const [acceptOpen, setAcceptOpen] = useState(false);
  const [acceptComment, setAcceptComment] = useState("");
  const [followUpsBusy, setFollowUpsBusy] = useState(false);
  const g = goal.goal;
  if (g === null) return null;
  const busy = goal.acting !== null;
  const escalated = g.cards.reduce((total, card) => total + (card.teamEscalations?.length ?? 0), 0);
  const proposeFollowUps = () => {
    setFollowUpsBusy(true);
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
  const current = g.cards.find(
    (card) => card.status === "running" || card.status === "awaiting_review",
  );
  const threadRun = g.origin?.kind === "thread";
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

  return (
    <>
    <div
      id="orchestrate-goal-bar"
      role="status"
      aria-live="polite"
      tabIndex={-1}
      className="flex shrink-0 flex-wrap items-center gap-2 scroll-mt-2 border-b border-border bg-card px-3 py-1.5 text-xs focus:outline-none md:px-4"
    >
      <span className="grid size-6 shrink-0 place-items-center rounded-md border border-border bg-muted text-muted-foreground">
        <Icon name="Target" aria-hidden className="size-3.5" />
      </span>
      <span className="shrink-0 font-medium text-foreground">{threadRun ? "Run" : "Goal"}</span>
      <span className="min-w-0 max-w-[300px] truncate text-foreground" title={g.objective}>
        {g.objective}
      </span>
      <Badge variant={variant} className="shrink-0 font-normal">
        {statusLabel(g.status)}
      </Badge>
      {threadRun ? (
        <>
          <Badge variant="outline" className="shrink-0 font-normal">
            {g.lane ?? "full"} · {g.autonomy ?? "auto"}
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
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {g.progress.green}/{g.progress.total} verified
      </span>
      {blocked > 0 ? (
        <Badge variant="outline" className="shrink-0 border-destructive/50 font-normal text-destructive">
          {blocked} blocked
        </Badge>
      ) : null}
      {current !== undefined ? (
        <span className="hidden min-w-0 truncate text-muted-foreground lg:inline" title={current.title}>
          {current.id} · {current.title}
        </span>
      ) : g.status === "planning" && g.error === null ? (
        <span className="hidden text-muted-foreground lg:inline">Waiting for planner…</span>
      ) : null}
      {g.error !== null ? (
        <span
          role="alert"
          className="min-w-0 max-w-[280px] truncate text-destructive"
          title={g.error}
        >
          {g.error}
        </span>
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
      {g.boardError != null ? (
        <span
          role="alert"
          className="min-w-0 max-w-[280px] truncate text-destructive"
          title={g.boardError}
        >
          Kanvas sync failed: {g.boardError}
        </span>
      ) : null}

      <span className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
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
            onClick={() => void run(goal.replan(), "Could not replan the Run")}
          >
            <Icon name="RotateCcw" aria-hidden className="size-3.5" />
            Re-plan
          </Button>
        ) : null}
        {g.status === "running" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => void run(goal.pause(), "Could not pause the run")}
          >
            <Icon name="Pause" aria-hidden className="size-3.5" />
            Pause
          </Button>
        ) : null}
        {g.status === "awaiting_review" ? (
          <>
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
              disabled={busy}
              onClick={() => {
                if (current !== undefined && cardHasJudgedCriteria(g, current.key, current.proof)) {
                  setAcceptComment("");
                  setAcceptOpen(true);
                  return;
                }
                void run(goal.accept(), "Could not accept the card");
              }}
            >
              <Icon name="Check" aria-hidden className="size-3.5" />
              Accept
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
            onClick={() => void run(goal.resume(), "Could not resume the run")}
          >
            <Icon name="Play" aria-hidden className="size-3.5" />
            Resume
          </Button>
        ) : null}
        {g.status === "blocked" ? (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => void run(goal.retryBlocked(), "Could not retry the blocked card")}
          >
            <Icon name="RotateCcw" aria-hidden className="size-3.5" />
            Retry blocked
          </Button>
        ) : null}
        {g.status === "complete" || g.status === "blocked" || g.status === "failed" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy || followUpsBusy}
            onClick={proposeFollowUps}
          >
            <Icon name={followUpsBusy ? "Loader" : "Plus"} aria-hidden className={`size-3.5 ${followUpsBusy ? "animate-spin" : ""}`} />
            Propose follow-ups
          </Button>
        ) : null}
        {g.status === "complete" || g.status === "failed" || g.status === "cancelled" ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => void run(goal.clear(), "Could not dismiss the run")}
          >
            <Icon name="X" aria-hidden className="size-3.5" />
            Dismiss
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground"
            disabled={busy}
            onClick={() => void run(goal.stop(), "Could not stop the run")}
          >
            <Icon name="Square" aria-hidden className="size-3" />
            Stop
          </Button>
        )}
      </span>
    </div>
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
            Reject card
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
            Accept card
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
}: {
  advice: ReturnType<typeof useDecisionAdvice>;
  currentKey: string;
  mapOk: (result: DecisionResult) => { tone: "success" | "neutral" | "warning"; title: string; hint: string } | null;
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

function DoneDefinitionCard({ dod, isDefault }: { dod: string; isDefault?: boolean }) {
  const text = dod.trim();
  return (
    <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs">
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="flex gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md border border-border bg-background text-muted-foreground">
            <Icon name="Check" aria-hidden className="size-3.5" />
          </span>
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
              Definition of Done
              <Badge variant="secondary" className="font-normal">
                Shared · applied automatically
              </Badge>
            </p>
            <p className="mt-0.5 leading-relaxed text-muted-foreground">
              Project quality baseline from plugin settings; added to the planner and every worker.
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md border border-border bg-background text-muted-foreground">
            <Icon name="FileText" aria-hidden className="size-3.5" />
          </span>
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
              Acceptance criteria
              <Badge variant="outline" className="font-normal">
                Planner drafts · you approve
              </Badge>
            </p>
            <p className="mt-0.5 leading-relaxed text-muted-foreground">
              Task-specific checks per card plus the final verification command, on top of the shared baseline.
            </p>
          </div>
        </div>
      </div>
      {text === "" ? null : (
        <details className="mt-2">
          <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
            View shared Definition of Done
            {isDefault === true ? " (built-in default)" : isDefault === false ? " (configured)" : ""}
          </summary>
          <p className="mt-1 whitespace-pre-wrap leading-relaxed text-muted-foreground">{text}</p>
        </details>
      )}
    </div>
  );
}

export function GoalCreateDialog({ goal }: { goal: GoalState }) {
  const [inputs, setInputs] = useState<GoalInputValues>(() => emptyGoalInputs());
  const [error, setError] = useState<string | null>(null);
  const busy = goal.acting === "create";
  const rpc = useRpc<typeof rpcContract>();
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
    enabled: goal.createOpen && config?.configured === true && normalized.objective.length >= 3,
    key: adviceKey,
    delay: config?.debounceMs ?? 300,
    run: () =>
      rpc.call("decision_goal", {
        objective: normalized.objective,
        ...(normalized.doneWhen === "" ? {} : { doneWhen: normalized.doneWhen }),
        ...(normalized.limits === "" ? {} : { limits: normalized.limits }),
      }),
  });

  const submit = async (): Promise<void> => {
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    const failure = await goal.create(inputs);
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
}: {
  goal: GoalState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [annotations, setAnnotations] = useState<PlanReviewAnnotation[]>([]);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [editingInputs, setEditingInputs] = useState(false);
  const [inputDraft, setInputDraft] = useState<GoalInputValues>(() => emptyGoalInputs());
  const g = goal.goal;
  const busy = goal.acting !== null;
  const awaiting = g !== null && g.status === "awaiting_approval";
  const threadRun = g?.origin?.kind === "thread";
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

  const approve = async (): Promise<void> => {
    setError(null);
    const failure = await goal.approve();
    if (failure !== null) {
      setError(failure);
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
    const failure = await goal.requestChanges(planReviewFeedbackPayload(annotations, comment));
    if (failure !== null) {
      setError(failure);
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
    const failure = await goal.requestChanges({
      ...planReviewFeedbackPayload(annotations, comment),
      inputs: inputPatch,
    });
    if (failure !== null) {
      setError(failure);
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open && awaiting}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{threadRun ? "Review Run plan" : "Review goal plan"}</DialogTitle>
          <DialogDescription>
            Approving promotes the proposed draft cards on the Kanvas board and starts the runner.
            Annotate specific passages or leave a general comment to send the plan back{" "}
            {threadRun ? "to this thread to re-plan" : "to a fresh planner"}.
            {g?.planVersion ? ` Plan version ${g.planVersion} · generation ${g.planGeneration ?? 1}.` : ""}
          </DialogDescription>
        </DialogHeader>
        <DoneDefinitionCard dod={g?.definitionOfDone ?? ""} />
        {editingInputs ? (
          <div className="flex flex-col gap-3 rounded-md border border-border p-3">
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
        ) : (
          <>
            {config?.configured === true && open && awaiting ? (
              <DecisionAdviceRow advice={advice} currentKey={planKey} mapOk={goalPlanAdviceText} />
            ) : null}
            <AnnotatedPlan
              plan={g?.planMarkdown ?? ""}
              annotations={annotations}
              onAnnotationsChange={setAnnotations}
              disabled={busy}
              className="h-[min(52vh,34rem)]"
            />
            <PlanReviewResponse
              comment={comment}
              onCommentChange={setComment}
              busy={busy}
              error={error}
              cancelLabel="Close"
              onCancel={() => onOpenChange(false)}
              extraActions={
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
              }
              onRequestChanges={requestChanges}
              requestDisabled={!canRequestChanges}
              onApprove={approve}
              approveLabel="Approve & run"
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function GoalLayer({ goal }: { goal: GoalState }) {
  const [planOpen, setPlanOpen] = useState(false);
  const status = goal.goal?.status ?? null;
  const goalId = goal.goal?.id ?? null;

  useEffect(() => {
    if (status === "awaiting_approval") setPlanOpen(true);
    else setPlanOpen(false);
  }, [status, goalId]);

  return (
    <>
      {goal.loaded && goal.goal !== null ? (
        <GoalBar goal={goal} onReviewPlan={() => setPlanOpen(true)} />
      ) : null}
      <GoalCreateDialog goal={goal} />
      <GoalPlanDialog goal={goal} open={planOpen} onOpenChange={setPlanOpen} />
    </>
  );
}
