import { useCallback, useEffect, useRef, useState } from "react";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import {
  experimental_useRpcKeyedQuery,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";

const needsBadgeContract = defineRpcContract({
  needs_badge: {
    input: z.object({ fresh: z.boolean().optional() }).nullable(),
    output: z.object({
      count: z.number().int(),
      plans: z.number().int(),
      runningProjects: z.array(z.string()),
      first: z
        .object({ projectName: z.string(), label: z.string(), title: z.string() })
        .nullable(),
      projects: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  },
  thread_plan_badges: {
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), z.object({ awaitingApproval: z.boolean() })),
  },
});

type ThreadPlanBadges = Record<string, { awaitingApproval: boolean }>;

// Badge on the Orchestrate sidebar entry: counts the cross-project Needs you queue.
export function useOrchestrateNeedsBadge() {
  const rpc = useRpc<typeof needsBadgeContract>();
  const [badge, setBadge] = useState<{
    count: number;
    plans: number;
    first: { projectName: string; label: string; title: string } | null;
    projects: { id: string; name: string }[];
  } | null>(null);
  const load = useCallback(
    (fresh = false) => {
      void rpc.call("needs_badge", { fresh }).then(setBadge, () => undefined);
    },
    [rpc],
  );
  useEffect(() => {
    load();
  }, [load]);
  useRealtime(
    "orchestrate-changed",
    useCallback(() => load(true), [load]),
  );
  // Catch up on changes published while the realtime connection was down.
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (previousConnection.current === "reconnecting" && connection === "connected") {
      load(true);
    }
    previousConnection.current = connection;
  }, [connection, load]);
  if (badge === null || badge.count <= 0) return null;
  const label =
    badge.count === 1 && badge.plans === 1
      ? "1 plan awaiting your approval"
      : badge.plans > 0
        ? `${badge.count} items awaiting you · ${badge.plans} plan${badge.plans === 1 ? "" : "s"} to approve`
        : badge.count === 1
          ? "1 item awaiting you"
          : `${badge.count} items awaiting you`;
  const first = badge.first;
  // Name the oldest waiting item so the tooltip says what the badge is about.
  const detail =
    first === null
      ? ""
      : ` · ${first.projectName}: ${first.title.length > 64 ? `${first.title.slice(0, 63)}…` : first.title}`;
  // Default neutral tone renders in bb's standard badge colors (same as the built-in Tasks panel).
  return { count: badge.count, label: `${label}${detail}` };
}

// Thread row metadata: marks the thread whose plan is waiting for human approval.
export function useThreadPlanBadges({
  threads,
}: ExperimentalThreadRowMetadataDataInput): ThreadPlanBadges | undefined {
  const { data } = experimental_useRpcKeyedQuery({
    contract: needsBadgeContract,
    method: "thread_plan_badges",
    keys: threads.map((thread) => thread.id),
  });
  return data;
}

export function ThreadPlanApprovalBadge({
  thread,
  data,
}: ExperimentalThreadRowMetadataProps<ThreadPlanBadges | undefined>) {
  if (data?.[thread.id]?.awaitingApproval !== true) return null;
  return (
    <span
      className="inline-flex items-center rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-px text-[10px] font-medium leading-4 text-amber-800 dark:text-amber-300"
      title="Plan awaiting your approval"
    >
      Plan approval
    </span>
  );
}
