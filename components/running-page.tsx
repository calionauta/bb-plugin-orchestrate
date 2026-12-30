import { useCallback, useEffect, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { relativeTime, type ActiveThreadRow } from "@/lib/active-threads";
import { ALL_PROJECTS } from "@/lib/kanvas-landing";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";

const RUNNING_URL = "/api/v1/plugins/orchestrate/http/running";
const RUNNING_POLL_MS = 10_000;

function RunningRow({
  row,
  now,
  onOpen,
}: {
  row: ActiveThreadRow;
  now: number;
  onOpen: (row: ActiveThreadRow) => void;
}) {
  const meta = [row.projectName, row.environmentName, row.visibility === "hidden" ? "hidden" : null]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
  return (
    <li className="border-b border-border last:border-b-0">
      <button
        type="button"
        className="flex w-full items-start gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        title={`Open ${row.title}`}
        onClick={() => onOpen(row)}
      >
        <span className="mt-1 size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden />
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">{row.title}</span>
            <span className="shrink-0 rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {row.role ?? "thread"}
            </span>
          </span>
          <span className="truncate text-xs text-muted-foreground">{meta}</span>
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {relativeTime(row.updatedAt, now)}
        </span>
      </button>
    </li>
  );
}

/** Threads in flight for one project (or All projects), shared by the Running view and its tab counter. */
export function useRunningThreads(projectId: string) {
  const [rows, setRows] = useState<ActiveThreadRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  const refresh = useCallback(async () => {
    const forProject = projectId;
    if (forProject === "") return;
    try {
      const query =
        forProject === ALL_PROJECTS ? "" : `?projectId=${encodeURIComponent(forProject)}`;
      const response = await fetch(`${RUNNING_URL}${query}`, {
        headers: { Accept: "application/json" },
      });
      const body = (await response.json()) as { threads?: ActiveThreadRow[]; error?: string };
      if (projectRef.current !== forProject) return;
      if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
      setRows(body.threads ?? []);
      setLoadError(null);
      setNow(Date.now());
    } catch (cause) {
      if (projectRef.current !== forProject) return;
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (projectRef.current === forProject) setLoaded(true);
    }
  }, [projectId]);

  useEffect(() => {
    if (projectId === "") return;
    setRows([]);
    setLoaded(false);
    setLoadError(null);
    void refresh();
    const timer = window.setInterval(() => void refresh(), RUNNING_POLL_MS);
    const onManualRefresh = () => void refresh();
    window.addEventListener("orchestrate:running-refresh", onManualRefresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("orchestrate:running-refresh", onManualRefresh);
    };
  }, [projectId, refresh]);

  const sync = useCallback(() => void refresh(), [refresh]);
  useRealtime("orchestrate-changed", sync);
  useRealtime("thread:changed", sync);
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (previousConnection.current === "reconnecting" && connection === "connected") sync();
    previousConnection.current = connection;
  }, [connection, sync]);

  return { rows, loaded, loadError, now, refresh };
}

export type RunningThreads = ReturnType<typeof useRunningThreads>;

/** Sidebar page view: every thread currently working, newest activity first. */
export function RunningPage({ threads }: { threads: RunningThreads }) {
  const navigate = useBbNavigate();
  const { rows, loaded, loadError, now, refresh } = threads;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 md:px-4">
      <div className="mx-auto grid w-full max-w-3xl gap-3">
        <header className="grid gap-1">
          <h1 className="text-sm font-semibold text-foreground">Running — threads in flight</h1>
          <p className="text-xs leading-5 text-muted-foreground">
            Every thread working right now, most recent activity first. Hidden work threads are
            included; open a row to jump into the thread.
          </p>
        </header>

        {loadError !== null ? (
          <div className="grid gap-3 rounded-xl border border-border bg-card p-4">
            <EmptyState
              icon="AlertTriangle"
              message={loadError}
              className="items-start"
              messageClassName="text-xs leading-relaxed text-foreground"
            />
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 rounded-lg text-xs"
                onClick={() => void refresh()}
              >
                <Icon name="RotateCcw" aria-hidden className="size-3.5" />
                Try again
              </Button>
            </div>
          </div>
        ) : !loaded ? (
          <div className="flex items-center justify-center p-6">
            <EmptyState icon="Loader" iconMotion="spin" message="Loading running threads…" />
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-10">
            <EmptyState
              icon="CircleCheck"
              message="No threads running right now. Threads started by cards, goals or the coordinator appear here while they work."
              className="justify-center"
            />
          </div>
        ) : (
          <section
            className="overflow-hidden rounded-xl border border-border bg-card"
            aria-label="Running now"
          >
            <div className="flex items-center gap-2 px-3 py-2">
              <h3 className="min-w-0 text-sm font-semibold text-foreground">Running now</h3>
              <span className="text-xs tabular-nums text-muted-foreground">{rows.length}</span>
            </div>
            <ul className="border-t border-border">
              {rows.map((row) => (
                <RunningRow
                  key={row.id}
                  row={row}
                  now={now}
                  onOpen={(thread) => navigate.toThread(thread.id, { split: true })}
                />
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
