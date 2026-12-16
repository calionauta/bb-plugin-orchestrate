import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import type { GoalView } from "../lib/goal";
import { PlanBody } from "@/components/plan-review-form";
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
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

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

  const refresh = useCallback(
    async (forProject?: string) => {
      const id = forProject ?? projectRef.current;
      if (id === "" || id !== projectRef.current) return;
      try {
        const result = await rpc.call("goal_get", { projectId: id });
        if (id !== projectRef.current) return;
        setGoal(result.goal);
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
    async (input: { objective: string; doneWhen: string; limits: string }): GoalActionResult => {
      setActing("create");
      try {
        const result = await rpc.call("goal_create", {
          projectId: projectRef.current,
          objective: input.objective,
          ...(input.doneWhen.trim() === "" ? {} : { doneWhen: input.doneWhen }),
          ...(input.limits.trim() === "" ? {} : { limits: input.limits }),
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
    setActing("approve");
    try {
      const result = await rpc.call("goal_approve", { projectId: projectRef.current });
      setGoal(result.goal);
      return null;
    } catch (cause) {
      return errorMessage(cause);
    } finally {
      setActing(null);
    }
  }, [rpc]);

  const requestChanges = useCallback(
    async (comment: string): GoalActionResult => {
      setActing("changes");
      try {
        const result = await rpc.call("goal_request_changes", {
          projectId: projectRef.current,
          comment,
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

  const action = useCallback(
    async (
      label: string,
      method: "goal_pause" | "goal_resume" | "goal_stop" | "goal_retry_blocked",
    ): GoalActionResult => {
      setActing(label);
      try {
        const result = await rpc.call(method, { projectId: projectRef.current });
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

  const clear = useCallback(async (): GoalActionResult => {
    setActing("clear");
    try {
      await rpc.call("goal_clear", { projectId: projectRef.current });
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
    pause: () => action("pause", "goal_pause"),
    resume: () => action("resume", "goal_resume"),
    stop: () => action("stop", "goal_stop"),
    retryBlocked: () => action("retry", "goal_retry_blocked"),
    clear,
  };
}

export type GoalState = ReturnType<typeof useGoal>;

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

function GoalBar({ goal, onReviewPlan }: { goal: GoalState; onReviewPlan: () => void }) {
  const g = goal.goal;
  if (g === null) return null;
  const busy = goal.acting !== null;
  const blocked = g.cards.filter((card) => card.status === "blocked").length;
  const current = g.cards.find((card) => card.status === "running");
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
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card px-3 py-1.5 text-xs md:px-4"
    >
      <span className="grid size-6 shrink-0 place-items-center rounded-md border border-border bg-muted text-muted-foreground">
        <Icon name="Target" aria-hidden className="size-3.5" />
      </span>
      <span className="shrink-0 font-medium text-foreground">Goal</span>
      <span className="min-w-0 max-w-[300px] truncate text-foreground" title={g.objective}>
        {g.objective}
      </span>
      <Badge variant={variant} className="shrink-0 font-normal">
        {statusLabel(g.status)}
      </Badge>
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
        {g.status === "running" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => void run(goal.pause(), "Could not pause the goal")}
          >
            <Icon name="Pause" aria-hidden className="size-3.5" />
            Pause
          </Button>
        ) : null}
        {g.status === "paused" ? (
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => void run(goal.resume(), "Could not resume the goal")}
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
            onClick={() => void run(goal.retryBlocked(), "Could not retry the goal")}
          >
            <Icon name="RotateCcw" aria-hidden className="size-3.5" />
            Retry blocked
          </Button>
        ) : null}
        {g.status === "complete" || g.status === "failed" || g.status === "cancelled" ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
            disabled={busy}
            onClick={() => void run(goal.clear(), "Could not dismiss the goal")}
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
            onClick={() => void run(goal.stop(), "Could not stop the goal")}
          >
            <Icon name="Square" aria-hidden className="size-3" />
            Stop
          </Button>
        )}
      </span>
    </div>
  );
}

export function GoalCreateDialog({ goal }: { goal: GoalState }) {
  const [objective, setObjective] = useState("");
  const [doneWhen, setDoneWhen] = useState("");
  const [limits, setLimits] = useState("");
  const [error, setError] = useState<string | null>(null);
  const busy = goal.acting === "create";

  const submit = async (): Promise<void> => {
    if (objective.trim().length < 3) return;
    setError(null);
    const failure = await goal.create({ objective, doneWhen, limits });
    if (failure !== null) {
      setError(failure);
      return;
    }
    setObjective("");
    setDoneWhen("");
    setLimits("");
    goal.setCreateOpen(false);
  };

  return (
    <Dialog
      open={goal.createOpen}
      onOpenChange={(open) => {
        if (!busy) goal.setCreateOpen(open);
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New goal</DialogTitle>
          <DialogDescription>
            Orchestrate drafts a plan, shows it once for your approval, then materializes the cards
            on the Kanvas board and runs every card with verified checks until the goal is proven.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="grid gap-1.5">
            <label htmlFor="goal-objective" className="text-xs font-medium text-foreground">
              Goal
            </label>
            <Textarea
              id="goal-objective"
              rows={3}
              required
              maxLength={600}
              placeholder="What should exist when this is done?"
              value={objective}
              onChange={(event) => setObjective(event.target.value)}
              className="text-xs"
            />
          </div>
          <div className="grid gap-1.5">
            <label htmlFor="goal-done-when" className="text-xs font-medium text-foreground">
              Done when (optional command)
            </label>
            <Input
              id="goal-done-when"
              maxLength={1000}
              placeholder="e.g. npm test"
              value={doneWhen}
              onChange={(event) => setDoneWhen(event.target.value)}
              className="h-8 font-mono text-xs"
            />
            <p className="text-xs leading-relaxed text-muted-foreground">
              Run from the project root; exit 0 proves the whole goal after every card is green.
            </p>
          </div>
          <div className="grid gap-1.5">
            <label htmlFor="goal-limits" className="text-xs font-medium text-foreground">
              Limits / non-goals (optional)
            </label>
            <Textarea
              id="goal-limits"
              rows={2}
              maxLength={1000}
              placeholder="Scope boundaries, forbidden paths, constraints…"
              value={limits}
              onChange={(event) => setLimits(event.target.value)}
              className="text-xs"
            />
          </div>
          {error !== null ? (
            <p role="alert" className="text-xs leading-relaxed text-destructive">
              {error}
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
              disabled={busy || objective.trim().length < 3}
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

function GoalPlanDialog({
  goal,
  open,
  onOpenChange,
}: {
  goal: GoalState;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const g = goal.goal;
  const busy = goal.acting !== null;
  const awaiting = g !== null && g.status === "awaiting_approval";

  useEffect(() => {
    if (open) {
      setComment("");
      setError(null);
    }
  }, [open, g?.id, g?.updatedAt]);

  const approve = async (): Promise<void> => {
    setError(null);
    const failure = await goal.approve();
    if (failure !== null) {
      setError(failure);
      return;
    }
    onOpenChange(false);
  };

  const requestChanges = async (): Promise<void> => {
    if (comment.trim() === "") return;
    setError(null);
    const failure = await goal.requestChanges(comment);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setComment("");
    onOpenChange(false);
  };

  return (
    <Dialog open={open && awaiting} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Review goal plan</DialogTitle>
          <DialogDescription>
            Approving materializes the cards on the Kanvas board and starts the runner. Comment to
            send the plan back to a fresh planner.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[55vh] overflow-y-auto rounded-lg border border-border bg-background px-4 py-3 text-sm">
          <PlanBody plan={g?.planMarkdown ?? ""} />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor="goal-change-comment" className="text-xs font-medium text-foreground">
            Request changes
          </label>
          <Textarea
            id="goal-change-comment"
            rows={2}
            maxLength={2000}
            placeholder="What should the plan change?"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            className="text-xs"
          />
        </div>
        {error !== null ? (
          <p role="alert" className="text-xs leading-relaxed text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 rounded-lg text-xs"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Close
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 rounded-lg text-xs"
            disabled={busy || comment.trim() === ""}
            onClick={() => void requestChanges()}
          >
            <Icon name="MessageSquare" aria-hidden className="size-3.5" />
            Request changes
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 rounded-lg text-xs"
            disabled={busy}
            onClick={() => void approve()}
          >
            <Icon name="Check" aria-hidden className="size-3.5" />
            Approve &amp; run
          </Button>
        </DialogFooter>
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
