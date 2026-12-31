import { useCallback, useEffect, useRef, useState } from "react";

import {
  experimental_useRpcKeyedQuery,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";

import { z } from "zod";
import { needsBadgePresentation, type NeedsBadgeSnapshot } from "@/lib/needs-badge-view";
const defineRpcContract: typeof import("@get-bb/plugin-sdk").defineRpcContract = (contract) => contract;

const needsBadgeContract = defineRpcContract({
  needs_badge: {
    input: z.object({ fresh: z.boolean().optional() }).nullable(),
    output: z.object({
      count: z.number().int(),
      plans: z.number().int(),
      working: z.boolean(),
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
  const [badge, setBadge] = useState<NeedsBadgeSnapshot | null>(null);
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
  // Catch up on changes published while the realtime connection was down, and poll as a safety
  // net for thread transitions that do not emit orchestrate-changed.
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (previousConnection.current === "reconnecting" && connection === "connected") {
      load(true);
    }
    previousConnection.current = connection;
  }, [connection, load]);
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 30_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") load(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load]);
  useEffect(() => {
    const root = document.documentElement;
    if (badge?.working === true) root.dataset.orchestrateWorking = "true";
    else delete root.dataset.orchestrateWorking;
    return () => {
      delete root.dataset.orchestrateWorking;
    };
  }, [badge?.working]);
  return badge === null ? null : needsBadgePresentation(badge);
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
