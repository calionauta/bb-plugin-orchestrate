import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { GoalLayer, useGoal } from "@/components/goal-ui";
import { cn } from "@/lib/utils";

type TopologyLane = "direct" | "lite" | "full";

const LANES: Record<TopologyLane, { label: string; steps: string; hint: string }> = {
  direct: {
    label: "Direct",
    steps: "Implement and verify in this thread — no planning or review workflows.",
    hint: "No workflow ceremony; best for one file, function, config or docs change.",
  },
  lite: {
    label: "Lite",
    steps: "Plan + lint → one worker → generalist review.",
    hint: "Bounded single-module change: one read-only planner, deterministic lint and one reviewed worker.",
  },
  full: {
    label: "Full",
    steps: "Shape → plan → review → workers → verify.",
    hint: "Hard triggers, multiple modules, interface work or genuine ambiguity.",
  },
};

const ORDER: TopologyLane[] = ["direct", "lite", "full"];

type TopologyInfo = {
  lane: TopologyLane | null;
  runId: string | null;
  runStatus: string | null;
  locked: boolean;
  planGeneration: number | null;
  autonomy: "supervised" | "auto" | null;
};

export function ThreadTopologyRow({ threadId, projectId }: { threadId: string; projectId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const goal = useGoal(projectId);
  const [info, setInfo] = useState<TopologyInfo | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState<TopologyLane | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    void rpc.call("thread_topology_get", { threadId }).then(
      (next) => {
        const value = next as {
          lane: TopologyLane | null;
          runId?: string | null;
          runStatus?: string | null;
          locked?: boolean;
          planGeneration?: number;
          autonomy?: "supervised" | "auto";
        };
        setInfo({
          lane: value.lane,
          runId: value.runId ?? null,
          runStatus: value.runStatus ?? null,
          locked: value.locked === true,
          planGeneration: value.planGeneration ?? null,
          autonomy: value.autonomy ?? null,
        });
      },
      () => {
        // The badge is optional; a failed read leaves the row hidden.
      },
    );
  }, [rpc, threadId]);

  useEffect(() => {
    setInfo(null);
    setEditing(false);
    setNotice(null);
    load();
  }, [load]);

  useEffect(() => {
    if (info?.runId != null) goal.select(info.runId);
  }, [info?.runId]);

  useRealtime("orchestrate-changed", load);

  const choose = (next: TopologyLane) => {
    setSaving(next);
    setNotice(null);
    void rpc.call("thread_topology_set", { threadId, lane: next, notify: true }).then(
      (result) => {
        const value = result as { lane: TopologyLane; notified: boolean };
        setInfo((previous) => (previous === null ? previous : { ...previous, lane: value.lane }));
        setSaving(null);
        setEditing(false);
        setNotice(
          value.notified
            ? `Changed to ${LANES[value.lane].label}; the orchestrator was notified.`
            : `Changed to ${LANES[value.lane].label}; tell the orchestrator to follow it.`,
        );
        load();
      },
      (cause: unknown) => {
        setSaving(null);
        setNotice(
          cause instanceof Error ? cause.message : "Could not change the topology; try again.",
        );
      },
    );
  };

  if (info === null || info.lane === null) return null;
  const lane = info.lane;
  const meta = LANES[lane];
  const terminalStatus =
    info.runStatus === "complete" || info.runStatus === "failed" || info.runStatus === "cancelled";

  return (
    <>
    <div
      role="status"
      aria-label="Orchestrate topology"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-muted/30 px-3 py-1.5 text-xs md:px-4"
    >
      <Icon name="Workflow" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="font-medium text-foreground">Orchestrate</span>
      <Badge variant="secondary" title={meta.hint}>
        {meta.label}
        {info.runStatus === null ? "" : ` · ${info.runStatus.replace(/_/g, " ")}`}
      </Badge>
      {info.autonomy === null ? null : (
        <Badge variant="outline" title="Run autonomy">
          {info.autonomy}
        </Badge>
      )}
      <span className="min-w-0 truncate text-muted-foreground" title={meta.steps}>
        {meta.steps}
      </span>
      {info.locked ? (
        <span className="text-[11px] text-muted-foreground">
          {terminalStatus
            ? `Run ${info.runStatus} — read-only`
            : `Lane locked while ${info.runStatus?.replace(/_/g, " ")}`}
        </span>
      ) : null}
      {notice === null ? null : (
        <span className="basis-full text-[11px] text-muted-foreground md:basis-auto">{notice}</span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {info.locked ? null : editing ? (
          <>
            {ORDER.map((option) => (
              <Button
                key={option}
                type="button"
                size="sm"
                variant={option === lane ? "secondary" : "ghost"}
                className={cn("h-6 px-2 text-[11px]")}
                aria-label={`${LANES[option].label}: ${LANES[option].hint}`}
                disabled={saving !== null}
                onClick={() => choose(option)}
              >
                {saving === option ? "Saving…" : LANES[option].label}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              disabled={saving !== null}
              onClick={() => setEditing(false)}
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            onClick={() => {
              setEditing(true);
              setNotice(null);
            }}
          >
            Change
          </Button>
        )}
      </div>
    </div>
    {goal.loaded && goal.goal !== null && goal.goal.id === info.runId ? (
      <GoalLayer goal={goal} view="thread" singleRunId={info.runId} />
    ) : null}
    </>
  );
}
