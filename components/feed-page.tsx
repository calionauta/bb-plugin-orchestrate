import { useCallback, useEffect, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import {
  FEED_CHANGE_LABELS,
  FEED_CHANGE_TYPES,
  countFeedTypes,
  feedSeenKey,
  filterFeedEntries,
  groupFeedByDay,
  latestFeedAt,
  splitFeedSinceLastLook,
  type FeedChangeType,
  type FeedEntryView,
} from "@/lib/feed";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useGoalSurface } from "@/components/goal-ui";
import type { KanvasState } from "@/components/kanvas-page";

const FEED_URL = "/api/v1/plugins/orchestrate/http/feed";

export type FeedRowEntry = FeedEntryView & { screenshotUrl: string | null };

const TYPE_CLASS: Record<FeedChangeType, string> = {
  new: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  fix: "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300",
  routine: "border-border bg-muted text-muted-foreground",
};

function readSeen(projectId: string): number | null {
  try {
    const raw = localStorage.getItem(feedSeenKey(projectId));
    const value = raw === null ? NaN : Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function writeSeen(projectId: string, at: number): void {
  try {
    localStorage.setItem(feedSeenKey(projectId), String(at));
  } catch {
    // localStorage can be unavailable in a sandboxed frame.
  }
}

function timeLabel(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function FeedRow({ entry, onOpen }: { entry: FeedRowEntry; onOpen: (entry: FeedRowEntry) => void }) {
  return (
    <li className="border-b border-border last:border-b-0">
      <button
        type="button"
        className="flex w-full items-start gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        title={
          entry.kind === "goal"
            ? `Open this ${entry.runLabel}`
            : entry.threadId !== null
              ? `Open the thread for ${entry.cardTitle}`
              : `Open ${entry.cardTitle}`
        }
        onClick={() => onOpen(entry)}
      >
        {entry.screenshotUrl !== null ? (
          <img
            src={entry.screenshotUrl}
            alt=""
            loading="lazy"
            className="h-14 w-20 shrink-0 rounded-md border border-border object-cover sm:h-16 sm:w-24"
          />
        ) : null}
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {entry.cardTitle}
            </span>
            <span
              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${TYPE_CLASS[entry.type]}`}
            >
              {FEED_CHANGE_LABELS[entry.type]}
            </span>
          </span>
          <span className="line-clamp-2 break-words text-xs text-muted-foreground">
            {entry.sentence}
          </span>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {entry.runLabel}
            {entry.kind === "goal" && (entry.cardCount ?? 1) > 1 ? ` · ${entry.cardCount} cards` : ""} ·{" "}
            {timeLabel(entry.at)}
          </span>
        </span>
      </button>
    </li>
  );
}

function FeedSection({
  label,
  entries,
  onOpen,
}: {
  label: string;
  entries: FeedRowEntry[];
  onOpen: (entry: FeedRowEntry) => void;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card" aria-label={label}>
      <div className="flex items-center gap-2 px-3 py-2">
        <h3 className="min-w-0 text-sm font-semibold text-foreground">{label}</h3>
        <span className="text-xs tabular-nums text-muted-foreground">{entries.length}</span>
      </div>
      <ul className="border-t border-border">
        {entries.map((entry) => (
          <FeedRow key={entry.id} entry={entry} onOpen={onOpen} />
        ))}
      </ul>
    </section>
  );
}

/** Sidebar page view: a quiet timeline of finished card entries for the project. */
export function FeedPage({ kanvas, projectId }: { kanvas: KanvasState; projectId: string }) {
  const navigate = useBbNavigate();
  const goalSurface = useGoalSurface();
  const [entries, setEntries] = useState<FeedRowEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastSeenAt, setLastSeenAt] = useState<number | null>(null);
  const [types, setTypes] = useState<FeedChangeType[]>([]);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  const refresh = useCallback(async () => {
    const forProject = projectId;
    if (forProject === "") return;
    try {
      const response = await fetch(`${FEED_URL}?projectId=${encodeURIComponent(forProject)}`, {
        headers: { Accept: "application/json" },
      });
      const body = (await response.json()) as { entries?: FeedRowEntry[]; error?: string };
      if (projectRef.current !== forProject) return;
      if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
      const next = body.entries ?? [];
      setEntries(next);
      setLoadError(null);
      const latest = latestFeedAt(next);
      const previous = readSeen(forProject);
      if (latest !== null && (previous === null || latest > previous)) writeSeen(forProject, latest);
    } catch (cause) {
      if (projectRef.current !== forProject) return;
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (projectRef.current === forProject) setLoaded(true);
    }
  }, [projectId]);

  useEffect(() => {
    if (projectId === "") return;
    setEntries([]);
    setLoaded(false);
    setLoadError(null);
    setTypes([]);
    setLastSeenAt(readSeen(projectId));
    void refresh();
    const onManualRefresh = () => void refresh();
    window.addEventListener("orchestrate:feed-refresh", onManualRefresh);
    return () => window.removeEventListener("orchestrate:feed-refresh", onManualRefresh);
  }, [projectId, refresh]);

  const sync = useCallback(() => void refresh(), [refresh]);
  useRealtime("orchestrate-changed", sync);
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (previousConnection.current === "reconnecting" && connection === "connected") sync();
    previousConnection.current = connection;
  }, [connection, sync]);

  const openEntry = (entry: FeedRowEntry) => {
    if (entry.kind === "goal") {
      if (goalSurface?.openRunRoom(entry.runId) === true) return;
      kanvas.chooseProject(entry.projectId, entry.cardId, "board");
      return;
    }
    if (entry.threadId !== null) {
      navigate.toThread(entry.threadId, { split: true });
      return;
    }
    kanvas.chooseProject(entry.projectId, entry.cardId, "board");
  };

  const toggleType = (type: FeedChangeType) =>
    setTypes((previous) =>
      previous.includes(type) ? previous.filter((item) => item !== type) : [...previous, type],
    );

  const counts = countFeedTypes(entries);
  const visible = filterFeedEntries(entries, types);
  const { fresh, earlier } = splitFeedSinceLastLook(visible, lastSeenAt);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 md:px-4">
      <div className="mx-auto grid w-full max-w-3xl gap-3">
        <header className="grid gap-1">
          <h1 className="text-sm font-semibold text-foreground">Feed — what changed</h1>
          <p className="text-xs leading-5 text-muted-foreground">
            One row per finished Goal or Run summarizing its cards, plus one row per Kanvas card
            run on its own — written by its worker, with change type and optional screenshot. This
            is the human changelog of shipped work: open a Goal row for its Run room, or a card row
            for its card or thread; whole-run evidence and archive live in Goals history.
          </p>
        </header>
        <div className="flex flex-wrap items-center gap-1.5">
          {FEED_CHANGE_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              aria-pressed={types.includes(type)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                types.includes(type)
                  ? "border-transparent bg-foreground text-background"
                  : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
              onClick={() => toggleType(type)}
            >
              {FEED_CHANGE_LABELS[type]}
              <span className="tabular-nums opacity-70">{counts[type]}</span>
            </button>
          ))}
        </div>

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
            <EmptyState icon="Loader" iconMotion="spin" message="Loading the feed…" />
          </div>
        ) : entries.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-10">
            <EmptyState
              icon="CircleCheck"
              message="No finished work yet. Finished Goals, Runs and individually run Kanvas cards show up here."
              className="justify-center"
            />
          </div>
        ) : visible.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-10">
            <EmptyState icon="CircleCheck" message="No entries match these filters." className="justify-center" />
          </div>
        ) : (
          <>
            {fresh.length > 0 ? (
              <FeedSection label="Since you last looked" entries={fresh} onOpen={openEntry} />
            ) : null}
            {groupFeedByDay(earlier).map((group) => (
              <FeedSection key={group.key} label={group.label} entries={group.entries} onOpen={openEntry} />
            ))}
          </>
        )}
      </div>
    </div>
  );
}
