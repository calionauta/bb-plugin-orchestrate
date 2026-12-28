// Pure helpers shared by the Orchestrate server (`/running`) and tests.

export type ActiveThreadRow = {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: string;
  visibility: "visible" | "hidden";
  environmentName: string | null;
  updatedAt: number;
  role: string | null;
  stage: string | null;
};

/** Threads in these states are still working and belong in the Running view. */
export const RUNNING_THREAD_STATUSES: readonly string[] = ["active", "starting", "stopping"];

export function selectRunningThreads<T extends { status: string; updatedAt: number }>(
  threads: readonly T[],
): T[] {
  return threads
    .filter((thread) => RUNNING_THREAD_STATUSES.includes(thread.status))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** An active thread belongs to Orchestrate when the plugin spawned it or it is a coordinator. */
export function isWorkingOrchestrateThread(
  thread: { id: string; status: string; originPluginId?: string | null },
  pluginId: string,
  coordinatorThreadIds: ReadonlySet<string> = new Set(),
): boolean {
  return (
    RUNNING_THREAD_STATUSES.includes(thread.status) &&
    (thread.originPluginId === pluginId || coordinatorThreadIds.has(thread.id))
  );
}

export function roleFromMetadata(raw: unknown): { role: string | null; stage: string | null } {
  const root =
    raw && typeof raw === "object" && "metadata" in raw
      ? (raw as { metadata?: unknown }).metadata
      : raw;
  if (!root || typeof root !== "object") return { role: null, stage: null };
  const record = root as Record<string, unknown>;
  const role =
    typeof record.orchestrateRole === "string" && record.orchestrateRole !== ""
      ? record.orchestrateRole
      : null;
  const stage =
    typeof record.orchestrateStage === "string" && record.orchestrateStage !== ""
      ? record.orchestrateStage
      : null;
  return { role, stage };
}

export function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
