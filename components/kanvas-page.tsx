import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import { MAX_DIGEST_CHARS, MAX_DIGEST_ENTRIES, digestIncludedEntries, type DigestEntry } from "@/lib/digest";
import { ALL_PROJECTS, headerProjectId, kanvasLanding } from "@/lib/kanvas-landing";
import { sortProjectsByName } from "@/lib/project-search";
import { Badge } from "@/components/ui/badge";
import { Combobox } from "@/components/ui/combobox";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { GoalLayer, GoalsHistoryDialog, useGoalSurface, type GoalState } from "@/components/goal-ui";
import { requestOrchestrateSettingsTab } from "@/components/orchestrate-config";
import { FeedPage } from "@/components/feed-page";
import { RunningPage, type RunningThreads } from "@/components/running-page";
import {
  CoordinatorDialogs,
  type CoordinatorStateView,
} from "@/components/coordinator-dialogs";

const KANVAS_URL = "/api/v1/plugins/orchestrate/http/kanvas";
type KanvasView = "overview" | "board" | "feed" | "running";
type OverviewFilter = "all" | "needs" | "ready" | "running" | "blocked";

type KanvasTodoResult = {
  initialized: boolean;
  boardPath: string;
  activeRun: boolean;
  toolingOutdated: boolean;
  tasks: { id: string; title: string; group?: string }[];
  proposed: { id: string; title: string }[];
  done: { id: string; title: string; group?: string }[];
};

type KanvasOverviewTask = {
  id: string;
  title: string;
  state: string;
  group?: string;
  groupName?: string;
  legacyGroup?: boolean;
  kind?: string;
  threadId?: string;
  ready: boolean;
  blocked: boolean;
  judged?: boolean;
  ownerRunId?: string;
  ownerRunStatus?: string;
  ownerRunObjective?: string;
  workerActive?: boolean;
};

type KanvasOverviewProject = {
  id: string;
  name: string;
  initialized: boolean;
  boardPath: string;
  activeRun: boolean;
  error: string | null;
  tasks: KanvasOverviewTask[];
};

type KanvasOverviewNeed = {
  key: string;
  source: "card" | "goal" | "proposal";
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  label: string;
  taskId: string | null;
  waitingSince: number | null;
  judged?: boolean;
  goalId?: string | null;
  planGate?: boolean;
  state?: string;
  ownerRunId?: string;
  ownerRunStatus?: string;
  ownerRunObjective?: string;
  workerActive?: boolean;
};

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const batchCardKey = (projectId: string, taskId: string): string =>
  `${projectId}:${taskId.trim().toUpperCase()}`;

type KanvasBatchCard = {
  key: string;
  projectId: string;
  projectName: string;
  taskId: string;
  title: string;
  state: string;
  ready: boolean;
  judged: boolean;
  ownerRunId?: string;
  ownerRunStatus?: string;
  ownerRunObjective?: string;
  workerActive: boolean;
};

type KanvasBatchRun = {
  runId: string;
  projectId: string;
  projectName: string;
  status: string;
  objective: string;
  cardKeys: string[];
};

type BatchAction = "approve" | "run" | "complete" | "pause" | "stop" | "delete";

type KanvasBatchDialog =
  | { kind: "run"; cards: KanvasBatchCard[]; skipped: number }
  | { kind: "delete"; cards: KanvasBatchCard[]; skipped: number }
  | { kind: "stop"; cards: KanvasBatchCard[]; runs: KanvasBatchRun[]; skipped: number };

function eligibleBatchCards(cards: KanvasBatchCard[], action: BatchAction): KanvasBatchCard[] {
  switch (action) {
    case "approve":
      return cards.filter((card) => card.state === "proposed");
    case "run":
      return cards.filter(
        (card) => card.state === "todo" && card.ready && card.ownerRunId === undefined && !card.workerActive,
      );
    case "complete":
      return cards.filter((card) => card.state === "review" && !card.judged);
    case "pause":
      return cards.filter(
        (card) =>
          card.state === "doing" &&
          (card.ownerRunId === undefined || card.ownerRunStatus === "running"),
      );
    case "stop":
      return cards.filter((card) => card.ownerRunId !== undefined);
    case "delete":
      return cards.filter(
        (card) =>
          ["proposed", "todo", "review", "blocked"].includes(card.state) &&
          card.ownerRunId === undefined &&
          !card.workerActive,
      );
  }
}

function batchRunGroups(cards: KanvasBatchCard[]): KanvasBatchRun[] {
  const runs = new Map<string, KanvasBatchRun>();
  for (const card of cards) {
    if (card.ownerRunId === undefined) continue;
    const group = runs.get(card.ownerRunId) ?? {
      runId: card.ownerRunId,
      projectId: card.projectId,
      projectName: card.projectName,
      status: card.ownerRunStatus ?? "active",
      objective: card.ownerRunObjective ?? "",
      cardKeys: [],
    };
    group.cardKeys.push(card.key);
    runs.set(card.ownerRunId, group);
  }
  return [...runs.values()];
}

function batchProjects(cards: KanvasBatchCard[]): Array<{ id: string; name: string; cards: KanvasBatchCard[] }> {
  const projects = new Map<string, { id: string; name: string; cards: KanvasBatchCard[] }>();
  for (const card of cards) {
    const group = projects.get(card.projectId) ?? { id: card.projectId, name: card.projectName, cards: [] };
    group.cards.push(card);
    projects.set(card.projectId, group);
  }
  return [...projects.values()];
}

export function useKanvas() {
  const rpc = useRpc<typeof rpcContract>();
  const context = useBbContext();
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [view, setViewState] = useState<KanvasView>("overview");
  const [overviewFilter, setOverviewFilter] = useState<OverviewFilter>("all");
  const [cards, setCards] = useState<KanvasTodoResult["tasks"]>([]);
  const [proposed, setProposed] = useState<KanvasTodoResult["proposed"]>([]);
  const [done, setDone] = useState<KanvasTodoResult["done"]>([]);
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [boardPath, setBoardPath] = useState("");
  const [toolingOutdated, setToolingOutdated] = useState(false);
  const [activeRun, setActiveRun] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [selected, setSelected] = useState("");
  const [running, setRunning] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [overview, setOverview] = useState<KanvasOverviewProject[]>([]);
  const [overviewNeeds, setOverviewNeeds] = useState<KanvasOverviewNeed[]>([]);
  const [overviewLoaded, setOverviewLoaded] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [runningOverview, setRunningOverview] = useState<string | null>(null);
  const [focusTask, setFocusTask] = useState<string | null>(null);
  // Pending proposal a Needs you row asked to open in the review dialog.
  const [coordRequest, setCoordRequest] = useState<{ projectId: string; id: string } | null>(null);
  const projectRef = useRef("");

  const refreshOverview = useCallback(
    async (forProject: string = ALL_PROJECTS) => {
      try {
        const result = await rpc.call(
          "kanvas_overview",
          forProject === ALL_PROJECTS ? null : { projectId: forProject },
        );
        if (projectRef.current !== forProject) return;
        setOverview(result.projects);
        setOverviewNeeds(result.needs);
        setOverviewError(null);
      } catch (cause) {
        if (projectRef.current !== forProject) return;
        setOverview([]);
        setOverviewNeeds([]);
        setOverviewError(errorMessage(cause));
      } finally {
        if (projectRef.current === forProject) setOverviewLoaded(true);
      }
    },
    [rpc],
  );

  const refresh = useCallback(
    async (forProject: string) => {
      if (view === "running") {
        window.dispatchEvent(new Event("orchestrate:running-refresh"));
        return;
      }
      if (forProject === ALL_PROJECTS) {
        await refreshOverview(ALL_PROJECTS);
        return;
      }
      if (forProject === "" || forProject !== projectRef.current) return;
      if (view === "overview") {
        await refreshOverview(forProject);
        return;
      }
      if (view === "feed") {
        window.dispatchEvent(new Event("orchestrate:feed-refresh"));
        return;
      }
      try {
        const result = await rpc.call("kanvas_todo", { projectId: forProject });
        if (forProject !== projectRef.current) return;
        setCards(result.tasks);
        setProposed(result.proposed);
        setDone(result.done ?? []);
        setInitialized(result.initialized);
        setBoardPath(result.boardPath);
        setToolingOutdated(result.toolingOutdated);
        setActiveRun(result.activeRun);
        setLoadError(null);
        setSelected((previous) =>
          result.tasks.some((task) => task.id === previous) ? previous : (result.tasks[0]?.id ?? ""),
        );
      } catch (cause) {
        if (forProject !== projectRef.current) return;
        setCards([]);
        setProposed([]);
        setDone([]);
        setToolingOutdated(false);
        setActiveRun(false);
        setSelected("");
        setLoadError(errorMessage(cause));
      } finally {
        if (forProject === projectRef.current) setCardsLoaded(true);
      }
    },
    [refreshOverview, rpc, view],
  );

  const contextProjectIdRef = useRef(context.projectId ?? null);
  const previousContextProjectRef = useRef(context.projectId ?? null);
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  }, [rpc]);

  // Keep the project selector list fresh when the host context moves, without relanding:
  // switching scope stays exclusively under the user's control after mount.
  useEffect(() => {
    const next = context.projectId ?? null;
    contextProjectIdRef.current = next;
    if (previousContextProjectRef.current === next) return;
    previousContextProjectRef.current = next;
    let cancelled = false;
    void rpcRef.current.call("kanvas_projects", null).then(
      (result) => {
        if (!cancelled) setProjects(result.projects);
      },
      () => {
        // Keep the list already loaded; refreshing it is background work.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [context.projectId]);

  // Landing follows the sidebar notification / opening thread only once, when the plugin
  // mounts. Reacting to later host-context changes would yank a project the user is
  // already browsing to whichever project has a pending need.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [result, needs] = await Promise.all([
          rpcRef.current.call("kanvas_projects", null),
          rpcRef.current.call("needs_badge", { fresh: true }).catch(() => null),
        ]);
        if (cancelled) return;
        setProjects(result.projects);
        const landing = kanvasLanding(result.projects, needs, contextProjectIdRef.current);
        projectRef.current = landing.projectId;
        setProjectId(landing.projectId);
        setOverviewFilter(landing.filter);
      } catch (cause) {
        if (cancelled) return;
        setLoadError(errorMessage(cause));
      } finally {
        if (!cancelled) setProjectsLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (projectId === "") return;
    if (projectId === ALL_PROJECTS) {
      if (view === "running") return;
      setOverviewLoaded(false);
      void refreshOverview(ALL_PROJECTS);
      return;
    }
    if (view === "overview") setOverviewLoaded(false);
    else if (view !== "running") setCardsLoaded(false);
    void refresh(projectId);
  }, [projectId, view, refresh, refreshOverview]);

  const projectIdRef = useRef(projectId);
  useEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type !== "orchestrate:kanvas-changed") return;
      const current = projectIdRef.current;
      if (current === ALL_PROJECTS) void refreshOverview(ALL_PROJECTS);
      else if (current !== "") void refresh(current);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [refresh, refreshOverview]);

  const syncWithServer = useCallback(() => {
    const current = projectRef.current;
    if (current === ALL_PROJECTS) void refreshOverview(ALL_PROJECTS);
    else if (current !== "") void refresh(current);
  }, [refresh, refreshOverview]);

  useRealtime("orchestrate-changed", syncWithServer);

  // Realtime signals are not replayed: catch up on changes published while the socket was down.
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  useEffect(() => {
    if (previousConnection.current === "reconnecting" && connection === "connected") syncWithServer();
    previousConnection.current = connection;
  }, [connection, syncWithServer]);

  const setView = useCallback((next: KanvasView) => {
    setViewState(next);
    if (next === "overview") setFocusTask(null);
  }, []);

  const chooseProject = useCallback(
    (next: string, taskId: string | null = null, targetView?: KanvasView) => {
      const same = next === projectRef.current;
      const nextView: KanvasView =
        next === ALL_PROJECTS
          ? view === "running"
            ? "running"
            : "overview"
          : (targetView ?? (taskId !== null ? "board" : view));
      projectRef.current = next;
      setFocusTask(next === ALL_PROJECTS ? null : taskId);
      setViewState(nextView);
      if (same) return;
      setProjectId(next);
      setCards([]);
      setProposed([]);
      setDone([]);
      setSelected("");
      setCardsLoaded(false);
      setInitialized(null);
      setBoardPath("");
      setToolingOutdated(false);
      setLoadError(null);
      setOverview([]);
      setOverviewLoaded(false);
      setOverviewError(null);
      setRunningOverview(null);
    },
    [view],
  );

  const runCard = useCallback(async () => {
    if (projectId === "" || projectId === ALL_PROJECTS || selected === "" || running) return;
    setRunning(true);
    try {
      const result = await rpc.call("kanvas_run_card", { taskId: selected, projectId });
      toast.success(`Spawned ${result.title}`, { description: result.threadId });
      await refresh(projectId);
    } catch (cause) {
      toast.error("Could not run the card", { description: errorMessage(cause) });
    } finally {
      setRunning(false);
    }
  }, [projectId, refresh, rpc, running, selected]);

  const runCardInProject = useCallback(
    async (forProject: string, taskId: string) => {
      if (forProject === "" || taskId === "" || runningOverview !== null) return;
      setRunningOverview(`${forProject}:${taskId}`);
      try {
        const result = await rpc.call("kanvas_run_card", { taskId, projectId: forProject });
        toast.success(`Spawned ${result.title}`, { description: result.threadId });
        if (projectRef.current === ALL_PROJECTS) await refreshOverview(ALL_PROJECTS);
        else if (projectRef.current === forProject) await refresh(forProject);
      } catch (cause) {
        toast.error("Could not run the card", { description: errorMessage(cause) });
      } finally {
        setRunningOverview(null);
      }
    },
    [refresh, refreshOverview, rpc, runningOverview],
  );

  const approveTasks = useCallback(
    async (forProject: string, taskIds: string[]): Promise<number> => {
      if (forProject === "" || forProject === ALL_PROJECTS || taskIds.length === 0) return 0;
      const result = await rpc.call("kanvas_approve_tasks", { projectId: forProject, taskIds });
      if (projectRef.current === ALL_PROJECTS) await refreshOverview(ALL_PROJECTS);
      else if (projectRef.current === forProject) await refresh(forProject);
      return result.approved;
    },
    [refresh, refreshOverview, rpc],
  );

  const completeTasks = useCallback(
    async (forProject: string, taskIds: string[]): Promise<number> => {
      if (forProject === "" || forProject === ALL_PROJECTS || taskIds.length === 0) return 0;
      const result = await rpc.call("kanvas_complete_tasks", { projectId: forProject, taskIds });
      if (projectRef.current === ALL_PROJECTS) await refreshOverview(ALL_PROJECTS);
      else if (projectRef.current === forProject) await refresh(forProject);
      return result.completed;
    },
    [refresh, refreshOverview, rpc],
  );

  const initBoard = useCallback(async () => {
    if (projectId === "" || projectId === ALL_PROJECTS || initializing) return;
    setInitializing(true);
    try {
      const result = await rpc.call("kanvas_init", { projectId });
      toast.success(result.created ? "Kanvas board created" : "Kanvas files updated", {
        description:
          result.agentsHint !== null
            ? `Add to AGENTS.md: ${result.agentsHint}`
            : result.agentsCreated
              ? "Created kanvas.json, the Kanvas skill and AGENTS.md. Commit them with the project."
              : result.agentsUpdated
                ? "Updated the Kanvas skill and AGENTS.md. Commit them with the project."
                : "Updated the Kanvas skill files. Commit them with the project.",
      });
      await refresh(projectId);
    } catch (cause) {
      toast.error("Could not create the Kanvas board", { description: errorMessage(cause) });
    } finally {
      setInitializing(false);
    }
  }, [initializing, projectId, refresh, rpc]);

  // Project the header actions and state line target: the scoped one, or the thread's project
  // while the scope surveys All projects.
  const actionProjectId = headerProjectId(projectId, projects, context.projectId ?? null);

  return {
    projects,
    projectsLoaded,
    projectId,
    actionProjectId,
    projectRef,
    view,
    overviewFilter,
    setOverviewFilter,
    cards,
    proposed,
    done,
    cardsLoaded,
    initialized,
    boardPath,
    toolingOutdated,
    activeRun,
    initializing,
    selected,
    setSelected,
    running,
    loadError,
    overview,
    overviewNeeds,
    overviewLoaded,
    overviewError,
    runningOverview,
    focusTask,
    setFocusTask,
    coordRequest,
    setCoordRequest,
    chooseProject,
    setView,
    refresh,
    runCard,
    runCardInProject,
    approveTasks,
    completeTasks,
    initBoard,
  };
}

export type KanvasState = ReturnType<typeof useKanvas>;

const GOAL_TERMINAL_STATUSES = new Set([
  "complete",
  "awaiting_acceptance",
  "failed",
  "cancelled",
]);

function goalStatusLabel(status: string): string {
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
}

const SETUP_BADGE = {
  ok: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warn: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  danger: "border-destructive/30 bg-destructive/10 text-destructive",
  muted: "border-border bg-muted/50 text-muted-foreground",
} as const;

function RefreshBoardButton({ kanvas }: { kanvas: KanvasState }) {
  const { projectId, refresh } = kanvas;
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await refresh(projectId);
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className="size-8 rounded-lg"
      aria-label="Refresh"
      aria-busy={refreshing}
      disabled={projectId === "" || refreshing}
      onClick={() => void onRefresh()}
    >
      <Icon name="RotateCcw" aria-hidden className={`size-4 ${refreshing ? "animate-spin" : ""}`} />
    </Button>
  );
}

export function KanvasScope({ kanvas, runningCount }: { kanvas: KanvasState; runningCount: number }) {
  const { projects, projectsLoaded, projectId, actionProjectId, view, setView, chooseProject } = kanvas;
  const all = projectId === ALL_PROJECTS;
  const projectOptions = useMemo(
    () => [
      { id: ALL_PROJECTS, name: "All projects", icon: "LayoutList", pinned: true },
      ...sortProjectsByName(projects).map((project) => ({
        id: project.id,
        name: project.name,
        icon: "Folder",
      })),
    ],
    [projects],
  );
  // Board and Feed only exist per project: switching to one picks the header project.
  const openView = (next: KanvasView) => {
    if (all && (next === "board" || next === "feed")) chooseProject(actionProjectId, null, next);
    else setView(next);
  };
  const viewButton = (next: KanvasView, label: string, icon: string, count?: number) => (
    <button
      key={next}
      type="button"
      aria-pressed={view === next}
      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        view === next
          ? "bg-background font-medium text-foreground shadow-sm"
          : "text-muted-foreground hover:text-foreground"
      }`}
      onClick={() => openView(next)}
    >
      <Icon name={icon} aria-hidden className="size-3.5" />
      {label}
      {count !== undefined && count > 0 ? (
        <span className="rounded-full bg-muted px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground">
          {count}
        </span>
      ) : null}
    </button>
  );
  return (
    <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
      {all || actionProjectId !== "" ? (
        <div
          role="group"
          aria-label="Kanvas view"
          className="inline-flex h-8 items-center rounded-lg border border-border bg-muted/40 p-0.5"
        >
          {viewButton("overview", "Overview", "LayoutList")}
          {all ? null : viewButton("board", "Board", "Columns")}
          {all ? null : viewButton("feed", "Feed", "Clock")}
          {viewButton("running", "Running", "Activity", runningCount)}
        </div>
      ) : null}
      <Combobox
        value={projectId}
        onValueChange={(next) => chooseProject(next)}
        options={projectOptions}
        triggerLabel="Project scope"
        triggerClassName="w-[190px]"
        searchLabel="Search projects"
        searchPlaceholder="Search projects…"
        listLabel="Projects"
        placeholder={
          projectsLoaded
            ? projects.length === 0
              ? "No projects"
              : "Select project"
            : "Loading projects…"
        }
      />
    </div>
  );
}

type ChainReadyCard = { id: string; title: string; group?: string };
const NO_CHAIN_ROOTS: string[] = [];

type ChainPreviewCard = {
  id: string;
  title: string;
  desc: string;
  group: string | null;
  deps: string[];
  chainDeps: string[];
  state: string;
};

type ChainPreview = {
  ok: boolean;
  roots: string[];
  cards: ChainPreviewCard[];
  skippedDone: string[];
  issues: { code: string; message: string }[];
};

function ChainAdoptDialog({
  projectId,
  projectName,
  open,
  onOpenChange,
  roots,
  initialRootIds = NO_CHAIN_ROOTS,
  onAdopted,
}: {
  projectId: string;
  projectName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  roots: ChainReadyCard[];
  initialRootIds?: string[];
  onAdopted?: (goalId: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<ChainPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [finalCheck, setFinalCheck] = useState("");
  const [adopting, setAdopting] = useState(false);
  useEffect(() => {
    if (!open) return;
    setSelected(initialRootIds);
    setFinalCheck("");
    setPreview(null);
    setPreviewError(null);
  }, [open, initialRootIds]);
  const selectionKey = [...selected].sort().join(",");
  useEffect(() => {
    if (!open || projectId === "") return;
    if (selected.length === 0) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    void rpc.call("kanvas_chain_preview", { projectId, taskIds: selected }).then(
      (result) => {
        if (cancelled) return;
        setPreview(result);
        setPreviewError(null);
        setPreviewLoading(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setPreview(null);
        setPreviewError(errorMessage(cause));
        setPreviewLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
    // selectionKey captures the selection contents; the array identity is not meaningful here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId, selectionKey]);
  const groups = new Map<string, ChainReadyCard[]>();
  for (const root of roots) {
    const key = root.group ?? "";
    const list = groups.get(key) ?? [];
    list.push(root);
    groups.set(key, list);
  }
  const toggle = (id: string) =>
    setSelected((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id],
    );
  const toggleGroup = (cards: ChainReadyCard[]) =>
    setSelected((previous) => {
      const allSelected = cards.every((card) => previous.includes(card.id));
      return allSelected
        ? previous.filter((id) => !cards.some((card) => card.id === id))
        : [...new Set([...previous, ...cards.map((card) => card.id)])];
    });
  const canAdopt = preview !== null && preview.ok && !adopting && !previewLoading;
  const adopt = async () => {
    if (!canAdopt) return;
    setAdopting(true);
    try {
      const command = finalCheck.trim();
      const result = await rpc.call("kanvas_adopt_chain", {
        projectId,
        taskIds: preview.roots,
        ...(command === "" ? {} : { finalCheck: command }),
      });
      toast.success("Chain adopted as a Goal", {
        description: `${result.goal.cards.map((card) => card.id).join(", ")} — cards run automatically with worker self-checks; the Goal stops once for result acceptance${command === "" ? " (no shell final check)" : ` (final check: ${command})`}.`,
      });
      onOpenChange(false);
      onAdopted?.(result.goal.id);
    } catch (cause: unknown) {
      toast.error("Could not adopt the chain", { description: errorMessage(cause) });
    } finally {
      setAdopting(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Run chain as Goal</DialogTitle>
          <DialogDescription>
            Pick one or more ready root cards{projectName ? ` in ${projectName}` : ""}. The chain
            reuses those existing Kanvas cards and every transitive dependent: ids, descriptions,
            deps and groups stay untouched and nothing is planned or duplicated.
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[56vh] flex-col gap-3 overflow-y-auto pr-1 text-xs">
          {roots.length === 0 ? (
            <p className="text-muted-foreground">
              No ready root cards on this board. Finish the unmet dependencies of a todo card first.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {[...groups.entries()].map(([group, cards]) => (
                <div key={group || "none"} className="rounded-lg border border-border bg-background/60 p-2">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-foreground">
                      {group === "" ? "No group" : `Group ${group}`}
                    </span>
                    <span className="text-muted-foreground">{cards.length} ready</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="ml-auto h-6 px-2 text-[11px]"
                      onClick={() => toggleGroup(cards)}
                    >
                      {cards.every((card) => selected.includes(card.id))
                        ? "Clear group"
                        : "Select group"}
                    </Button>
                  </div>
                  <div className="mt-1 flex flex-col gap-1">
                    {cards.map((card) => (
                      <label key={card.id} className="flex items-start gap-2 py-0.5">
                        <Checkbox
                          checked={selected.includes(card.id)}
                          onCheckedChange={() => toggle(card.id)}
                          aria-label={`Select root ${card.id}`}
                          className="mt-0.5"
                        />
                        <span className="min-w-0">
                          <code className="font-mono text-[11px] text-muted-foreground">{card.id}</code>{" "}
                          <span className="text-foreground">{card.title}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          {selected.length > 0 ? (
            <div className="rounded-lg border border-border bg-muted/30 p-2">
              <p className="font-medium text-foreground">
                Included chain {preview !== null && preview.ok ? `(${preview.cards.length} card${preview.cards.length === 1 ? "" : "s"})` : ""}
              </p>
              {previewLoading ? (
                <p className="mt-1 text-muted-foreground">Checking dependencies…</p>
              ) : previewError !== null ? (
                <p className="mt-1 text-destructive">{previewError}</p>
              ) : preview === null ? null : !preview.ok ? (
                <ul className="mt-1 list-disc pl-4 text-destructive">
                  {preview.issues.map((issue, index) => (
                    <li key={`${issue.code}-${index}`}>{issue.message}</li>
                  ))}
                </ul>
              ) : (
                <>
                  <ol className="mt-1 flex flex-col gap-1">
                    {preview.cards.map((card) => (
                      <li key={card.id} className="break-words text-foreground">
                        <code className="font-mono text-[11px] text-muted-foreground">{card.id}</code>{" "}
                        {card.title}{" "}
                        <span className="text-muted-foreground">
                          [{card.state}{card.group ? ` · group ${card.group}` : ""}]
                          {card.chainDeps.length === 0
                            ? " · root"
                            : ` · after ${card.chainDeps.join(", ")}`}
                        </span>
                      </li>
                    ))}
                  </ol>
                  {preview.skippedDone.length > 0 ? (
                    <p className="mt-1 text-muted-foreground">
                      Skipped already-done dependents: {preview.skippedDone.join(", ")}
                    </p>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
          <div className="flex flex-col gap-1">
            <label htmlFor="chain-final-check" className="font-medium text-foreground">
              Final verification command (optional)
            </label>
            <Input
              id="chain-final-check"
              value={finalCheck}
              onChange={(event) => setFinalCheck(event.target.value)}
              placeholder="e.g. npm test"
              className="h-8 text-xs"
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Existing Kanvas cards only have prose descriptions, so no per-card shell command is
              invented. Cards run in dependency order and advance automatically after each worker's{" "}
              <span className="font-medium text-foreground">self-check</span>; the Goal stops once at the
              end for your result acceptance. The command below runs as the Goal final check after every
              card is green; enter one shell command (not a description). Without it the Goal records
              that no shell final check was configured.
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canAdopt}
            onClick={() => void adopt()}
          >
            <Icon name={adopting ? "Loader" : "Play"} aria-hidden className={`size-3.5 ${adopting ? "animate-spin" : ""}`} />
            {adopting ? "Adopting…" : `Adopt chain as Goal${preview !== null && preview.ok ? ` (${preview.cards.length})` : ""}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type ArchiveListResult = {
  goals: { archivedAt: number; goal: { id: string; objective: string; status: string }; cards: { archivedId: string; cardId: string; title: string }[] }[];
  cards: { archivedId: string; cardId: string; title: string; state: string; group: string | null; archivedAt: number; goalId: string | null }[];
};

function ArchiveDoneDialog({
  projectId,
  open,
  onOpenChange,
  doneCards,
  onChanged,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  doneCards: ChainReadyCard[];
  onChanged: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [selected, setSelected] = useState<string[]>([]);
  const [archive, setArchive] = useState<ArchiveListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (projectId === "") return;
    setLoading(true);
    try {
      setArchive(await rpc.call("archive_list", { projectId }));
    } catch (cause: unknown) {
      toast.error("Could not load the archive", { description: errorMessage(cause) });
    } finally {
      setLoading(false);
    }
  }, [projectId, rpc]);
  useEffect(() => {
    if (!open) return;
    setSelected([]);
    void load();
  }, [open, load]);
  const archiveSelected = async () => {
    if (selected.length === 0 || busy !== null) return;
    setBusy("archive");
    try {
      const result = await rpc.call("kanvas_archive_cards", { projectId, taskIds: selected });
      toast.success(`Archived ${result.archived} done card${result.archived === 1 ? "" : "s"}`, {
        description: "Removed from Done and kept in the plugin archive; restore anytime.",
      });
      setSelected([]);
      await load();
      onChanged();
    } catch (cause: unknown) {
      toast.error("Could not archive the cards", { description: errorMessage(cause) });
    } finally {
      setBusy(null);
    }
  };
  const restoreCard = async (archivedId: string) => {
    setBusy(archivedId);
    try {
      await rpc.call("archive_restore", { projectId, kind: "card", archivedId });
      toast.success("Card restored to the board");
      await load();
      onChanged();
    } catch (cause: unknown) {
      toast.error("Could not restore the card", { description: errorMessage(cause) });
    } finally {
      setBusy(null);
    }
  };
  const restoreGoal = async (goalId: string) => {
    setBusy(goalId);
    try {
      await rpc.call("archive_restore", { projectId, kind: "goal", archivedId: goalId });
      toast.success("Goal restored", { description: "Its done cards are back on the board." });
      await load();
      onChanged();
    } catch (cause: unknown) {
      toast.error("Could not restore the Goal", { description: errorMessage(cause) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Archive done cards</DialogTitle>
          <DialogDescription>
            Clean the Done column without losing records. Only done cards can be archived; active,
            doing, review, todo and proposed cards are never touched. Archived cards are stored in
            the plugin archive across restarts and can be restored to the board.
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[56vh] flex-col gap-3 overflow-y-auto pr-1 text-xs">
          <div>
            <div className="flex items-center gap-2">
              <p className="font-medium text-foreground">Done cards on the board ({doneCards.length})</p>
              {doneCards.length > 1 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="ml-auto h-6 px-2 text-[11px]"
                  onClick={() =>
                    setSelected((previous) =>
                      previous.length === doneCards.length ? [] : doneCards.map((card) => card.id),
                    )
                  }
                >
                  {selected.length === doneCards.length ? "Clear" : "Select all"}
                </Button>
              ) : null}
            </div>
            {doneCards.length === 0 ? (
              <p className="mt-1 text-muted-foreground">No done cards on this board.</p>
            ) : (
              <div className="mt-1 flex flex-col gap-1">
                {doneCards.map((card) => (
                  <label key={card.id} className="flex items-center gap-2 py-0.5">
                    <Checkbox
                      checked={selected.includes(card.id)}
                      onCheckedChange={() =>
                        setSelected((previous) =>
                          previous.includes(card.id)
                            ? previous.filter((id) => id !== card.id)
                            : [...previous, card.id],
                        )
                      }
                      aria-label={`Select done card ${card.id}`}
                    />
                    <code className="font-mono text-[11px] text-muted-foreground">{card.id}</code>
                    <span className="truncate text-foreground">{card.title}</span>
                  </label>
                ))}
              </div>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-2 h-7 gap-1 text-xs"
              disabled={selected.length === 0 || busy !== null}
              onClick={() => void archiveSelected()}
            >
              <Icon name={busy === "archive" ? "Loader" : "Check"} aria-hidden className={`size-3.5 ${busy === "archive" ? "animate-spin" : ""}`} />
              {busy === "archive" ? "Archiving…" : `Archive selected (${selected.length})`}
            </Button>
          </div>
          <div className="border-t border-border pt-2">
            <div className="flex items-center gap-2">
              <p className="font-medium text-foreground">
                Archived cards ({archive?.cards.length ?? 0})
              </p>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="ml-auto h-6 px-2 text-[11px]"
                disabled={loading}
                onClick={() => void load()}
              >
                Refresh
              </Button>
            </div>
            {archive === null || archive.cards.length === 0 ? (
              <p className="mt-1 text-muted-foreground">
                {loading ? "Loading archive…" : "No archived cards for this project."}
              </p>
            ) : (
              <ul className="mt-1 flex flex-col gap-1">
                {archive.cards.map((card) => (
                  <li key={card.archivedId} className="flex flex-wrap items-center gap-2">
                    <code className="font-mono text-[11px] text-muted-foreground">{card.cardId}</code>
                    <span className="min-w-0 flex-1 truncate text-foreground">{card.title}</span>
                    <span className="text-[11px] text-muted-foreground">
                      {card.state}{card.goalId ? " · from a Goal" : ""} · {new Date(card.archivedAt).toLocaleString()}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      disabled={busy !== null}
                      onClick={() => void restoreCard(card.archivedId)}
                    >
                      Restore
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {archive !== null && archive.goals.length > 0 ? (
            <div className="border-t border-border pt-2">
              <p className="font-medium text-foreground">
                Archived Goals ({archive.goals.length})
              </p>
              <ul className="mt-1 flex flex-col gap-1">
                {archive.goals.map((item) => (
                  <li key={item.goal.id} className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {item.goal.objective}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {item.goal.status} · {new Date(item.archivedAt).toLocaleString()}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[11px]"
                      disabled={busy !== null}
                      onClick={() => void restoreGoal(item.goal.id)}
                    >
                      Restore
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function KanvasActionBar({
  kanvas,
  goal,
  onOpenFlow,
}: {
  kanvas: KanvasState;
  goal: GoalState;
  onOpenFlow: (stage?: string) => void;
}) {
  const {
    projectId,
    actionProjectId,
    coordRequest,
    setCoordRequest,
    view,
    overview,
    refresh,
    cards,
    proposed,
    done,
    cardsLoaded,
    selected,
    setSelected,
    running,
    initialized,
    loadError,
    runCard,
  } = kanvas;
  const navigate = useBbNavigate();
  // Stale-response guard for the project the actions target, which differs from the scope in All projects.
  const actionRef = useRef(actionProjectId);
  actionRef.current = actionProjectId;
  const overviewMode = actionProjectId !== "" && view === "overview";
  const scopedProject = overviewMode
    ? overview.find((project) => project.id === actionProjectId)
    : undefined;
  const showProjectActions = overviewMode
    ? scopedProject !== undefined && scopedProject.initialized && scopedProject.error === null
    : actionProjectId !== "" && loadError === null && initialized === true;
  const openTeamSettings = () => {
    setCoordOpen(false);
    setCoordSetupOpen(false);
    requestOrchestrateSettingsTab("team");
    navigate.experimental_toSettings();
  };
  const [coordOpen, setCoordOpen] = useState(false);
  const [coordSetupOpen, setCoordSetupOpen] = useState(false);
  const [coordChecking, setCoordChecking] = useState(false);
  const [coordStatus, setCoordStatus] = useState<"unknown" | "ready" | "unbound">("unknown");
  const [coordState, setCoordState] = useState<CoordinatorStateView | null>(null);
  const rpc = useRpc<typeof rpcContract>();

  const loadCoordinator = useCallback(
    async (forProject: string) => {
      if (forProject === "" || forProject === ALL_PROJECTS) return;
      try {
        const state = await rpc.call("coordinator_state", { projectId: forProject });
        if (actionRef.current !== forProject) return;
        setCoordState(state);
      } catch {
        if (actionRef.current === forProject) setCoordState(null);
      }
    },
    [rpc],
  );
  const [digestOpen, setDigestOpen] = useState(false);
  const [digestLoading, setDigestLoading] = useState(false);
  const [digestBusy, setDigestBusy] = useState(false);
  const [digestConfirm, setDigestConfirm] = useState(false);
  const [digestText, setDigestText] = useState("");
  const [digestEntries, setDigestEntries] = useState(0);
  const [digestChars, setDigestChars] = useState(0);
  const [digestItems, setDigestItems] = useState<DigestEntry[]>([]);
  const [goalsOpen, setGoalsOpen] = useState(false);
  const [chainOpen, setChainOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);

  const coordinatorReady = useCallback(async () => {
    const [stageResult, roleResult] = await Promise.all([
      rpc.call("stages_list", null),
      rpc.call("roles_list", null),
    ]);
    const binding = stageResult.bindings.find((item) => item.stage === "coordinator");
    return (
      binding !== undefined &&
      binding.role !== "" &&
      roleResult.roles.some((role) => role.name === binding.role)
    );
  }, [rpc]);

  useEffect(() => {
    let alive = true;
    void coordinatorReady().then(
      (ready) => {
        if (alive) setCoordStatus(ready ? "ready" : "unbound");
      },
      () => {
        // The click path reports setup-check errors with a toast.
      },
    );
    return () => {
      alive = false;
    };
  }, [coordinatorReady]);

  useEffect(() => {
    setCoordOpen(false);
    setCoordSetupOpen(false);
    setDigestOpen(false);
    setDigestConfirm(false);
    setCoordState(null);
    setCoordRequest((current) =>
      current !== null && current.projectId !== actionProjectId ? null : current,
    );
    if (actionProjectId !== "") void loadCoordinator(actionProjectId);
  }, [actionProjectId, loadCoordinator]);

  useRealtime(
    "orchestrate-changed",
    useCallback(() => {
      if (actionProjectId !== "") void loadCoordinator(actionProjectId);
    }, [actionProjectId, loadCoordinator]),
  );

  const openCoordinator = async () => {
    if (actionProjectId === "" || coordChecking) return;
    setCoordChecking(true);
    try {
      const ready = await coordinatorReady();
      if (actionRef.current !== actionProjectId) return;
      setCoordStatus(ready ? "ready" : "unbound");
      void loadCoordinator(actionProjectId);
      if (ready) {
        setCoordOpen(true);
      } else setCoordSetupOpen(true);
    } catch (cause) {
      toast.error("Could not check coordinator setup", { description: errorMessage(cause) });
    } finally {
      setCoordChecking(false);
    }
  };

  const loadDigest = async () => {
    if (actionProjectId === "") return;
    setDigestLoading(true);
    try {
      const result = await rpc.call("digest_get", { projectId: actionProjectId });
      setDigestText(result.text);
      setDigestEntries(result.entries);
      setDigestChars(result.chars);
      setDigestItems(result.items);
    } catch (cause) {
      toast.error("Could not load the project digest", { description: errorMessage(cause) });
    } finally {
      setDigestLoading(false);
    }
  };
  const openDigest = () => {
    setDigestOpen(true);
    setDigestConfirm(false);
    void loadDigest();
  };
  const clearDigest = async () => {
    if (actionProjectId === "" || digestBusy) return;
    setDigestBusy(true);
    try {
      const result = await rpc.call("digest_clear", { projectId: actionProjectId });
      toast.success("Project digest cleared", {
        description: `${result.cleared} entr${result.cleared === 1 ? "y" : "ies"} forgotten`,
      });
      setDigestConfirm(false);
      await loadDigest();
    } catch (cause) {
      toast.error("Could not clear the project digest", { description: errorMessage(cause) });
    } finally {
      setDigestBusy(false);
    }
  };
  const coordProposals = coordState?.proposals ?? [];
  const coordCheckins = coordState?.checkins.length ?? 0;
  const digestIncluded = digestIncludedEntries(digestItems);
  const digestKey = (item: DigestEntry) => `${item.runId}\u0000${item.at}`;
  const digestIncludedKeys = new Set(digestIncluded.map(digestKey));
  const activeGoal =
    goal.loaded && goal.goal !== null && !GOAL_TERMINAL_STATUSES.has(goal.goal.status)
      ? goal.goal
      : null;

  return (
    <>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 border-t border-border/70 pt-1.5">
        {showProjectActions ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 rounded-lg px-3 text-xs"
              onClick={openDigest}
            >
              <Icon name="Database" aria-hidden className="size-3.5" />
              Digest
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`h-8 gap-1.5 rounded-lg px-3 text-xs ${
                coordStatus === "unbound" ? "border-dashed text-muted-foreground" : ""
              }`}
              disabled={coordChecking}
              onClick={() => void openCoordinator()}
            >
              <Icon name="MessageSquare" aria-hidden className="size-3.5" />
              {coordStatus === "unbound"
                ? "Set up coordinator"
                : coordState !== null && coordProposals.length > 0
                  ? `Coordinator · ${coordProposals.length}`
                  : "Coordinator"}
              {coordStatus !== "unbound" && coordCheckins > 0 ? (
                <span
                  aria-label={`${coordCheckins} scheduled check-ins`}
                  className="inline-flex items-center gap-0.5 rounded-full border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-muted-foreground tabular-nums"
                >
                  <Icon name="Clock" aria-hidden className="size-2.5" />
                  {coordCheckins}
                </span>
              ) : null}
            </Button>
            {activeGoal !== null ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                onClick={() => {
                  if (activeGoal.status === "awaiting_approval") {
                    goal.setPlanOpen(true);
                    return;
                  }
                  const planner = activeGoal.plannerThreadId;
                  if (
                    activeGoal.status === "planning" &&
                    planner !== null &&
                    planner !== "" &&
                    !planner.startsWith("starting:")
                  ) {
                    navigate.toThread(planner, { split: true });
                    return;
                  }
                  if (activeGoal.status === "planning") {
                    goal.setPlanOpen(true);
                    return;
                  }
                  const threadId = activeGoal.currentWorkerThreadId;
                  if (typeof threadId === "string" && threadId !== "") {
                    navigate.toThread(threadId, { split: true });
                    return;
                  }
                  const bar = document.getElementById("orchestrate-run-stack");
                  bar?.scrollIntoView({ block: "nearest" });
                  bar?.focus({ preventScroll: true });
                }}
              >
                <Icon name="Play" aria-hidden className="size-3.5" />
                View {activeGoal.origin?.kind === "thread" ? "Run" : "Goal"}
              </Button>
            ) : null}
            {goal.loaded ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                onClick={() => goal.setCreateOpen(true)}
              >
                <Icon name="Target" aria-hidden className="size-3.5" />
                {activeGoal === null ? "New goal" : "Add goal"}
              </Button>
            ) : null}
            {!overviewMode ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                  disabled={cards.length === 0}
                  onClick={() => setChainOpen(true)}
                >
                  <Icon name="ArrowRight" aria-hidden className="size-3.5" />
                  Chain…
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                  onClick={() => setGoalsOpen(true)}
                >
                  <Icon name="FileText" aria-hidden className="size-3.5" />
                  Goals
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                  onClick={() => setArchiveOpen(true)}
                >
                  <Icon name="Columns" aria-hidden className="size-3.5" />
                  Archive…
                </Button>
              </>
            ) : null}
            {overviewMode ? null : cards.length > 0 ? (
              <>
                <Select value={selected} onValueChange={setSelected}>
                  <SelectTrigger aria-label="Ready card" className="h-8 w-[228px] gap-1.5 rounded-lg text-xs">
                    <Icon name="CircleDot" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <SelectValue placeholder="Select a card" />
                  </SelectTrigger>
                  <SelectContent>
                    {cards.map((card) => (
                      <SelectItem key={card.id} value={card.id} className="text-xs">
                        <span className="font-mono text-muted-foreground">{card.id}</span>
                        <span className="truncate">{card.title}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  size="sm"
                  className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                  disabled={running || selected === ""}
                  onClick={() => void runCard()}
                >
                  <Icon name="Play" aria-hidden className="size-3.5" />
                  {running ? "Spawning…" : "Run card"}
                </Button>
              </>
            ) : (
              <span
                role="status"
                aria-live="polite"
                className="inline-flex h-8 items-center gap-1.5 px-1 text-xs text-muted-foreground"
              >
                {cardsLoaded ? null : (
                  <Icon name="Loader" aria-hidden className="size-3.5 animate-spin" />
                )}
                {cardsLoaded ? "0 ready cards" : "Loading cards…"}
              </span>
            )}
            <div className="ml-auto flex items-center">
              <RefreshBoardButton kanvas={kanvas} />
            </div>
          </>
        ) : (
          <div className="ml-auto flex items-center">
            <RefreshBoardButton kanvas={kanvas} />
          </div>
        )}
      </div>

      <CoordinatorDialogs
        projectId={actionProjectId}
        coordState={coordState}
        open={coordOpen}
        onOpenChange={setCoordOpen}
        reloadCoordinator={() => loadCoordinator(actionProjectId)}
        reviewRequest={coordRequest}
        onReviewRequestHandled={() => setCoordRequest(null)}
        onOpenFlow={onOpenFlow}
        openTeamSettings={openTeamSettings}
        onBoardChanged={() => {
          void refresh(projectId);
        }}
      />

      <Dialog open={coordSetupOpen} onOpenChange={setCoordSetupOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Coordinator needs setup</DialogTitle>
            <DialogDescription>
              Bind a role to the Coordinator stage to start a coordinator thread for this project.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2.5 text-xs">
            {coordState === null ? (
              <p className="rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-muted-foreground">
                Loading setup status…
              </p>
            ) : (
              <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80 bg-background/60">
                <div className="flex items-start gap-2.5 px-3 py-3">
                  <Icon
                    name={coordState.setup.coordinatorBound ? "CircleCheck" : "AlertTriangle"}
                    aria-hidden
                    className={
                      coordState.setup.coordinatorBound
                        ? "mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                        : "mt-0.5 size-4 shrink-0 text-destructive"
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium leading-5 text-foreground">
                      Coordinator stage
                    </p>
                    <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                      {coordState.setup.coordinatorBound
                        ? "Bound — the coordinator can start."
                        : "Not bound — required before the coordinator can start."}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
                        coordState.setup.coordinatorBound
                          ? SETUP_BADGE.ok
                          : SETUP_BADGE.danger
                      }`}
                    >
                      {coordState.setup.coordinatorBound ? "Bound" : "Required"}
                    </span>
                    {coordState.setup.coordinatorBound ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 shrink-0 px-2 text-[11px]"
                        onClick={() => {
                          setCoordSetupOpen(false);
                          onOpenFlow("coordinator");
                        }}
                      >
                        Open Coordination
                      </Button>
                    )}
                  </div>
                </div>
                <div className="flex items-start gap-2.5 px-3 py-3">
                  <Icon
                    name={coordState.setup.planBound ? "CircleCheck" : "AlertTriangle"}
                    aria-hidden
                    className={
                      coordState.setup.planBound
                        ? "mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                        : "mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium leading-5 text-foreground">Plan stage</p>
                    <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                      {coordState.setup.planBound
                        ? "Bound — approved Goals can start planning."
                        : "Not bound — after setup, chat and card proposals work; Goals cannot be approved until Plan is bound."}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
                        coordState.setup.planBound ? SETUP_BADGE.ok : SETUP_BADGE.warn
                      }`}
                    >
                      {coordState.setup.planBound ? "Bound" : "Needed for Goals"}
                    </span>
                    {coordState.setup.planBound ? null : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 shrink-0 px-2 text-[11px]"
                        onClick={() => {
                          setCoordSetupOpen(false);
                          onOpenFlow("plan");
                        }}
                      >
                        Open Plan
                      </Button>
                    )}
                  </div>
                </div>
                <div className="flex items-start gap-2.5 px-3 py-3">
                  <Icon
                    name={
                      coordState.setup.unboundTaskKinds.length > 0
                        ? "AlertTriangle"
                        : coordState.setup.taskKinds.length === 0
                          ? "Info"
                          : "CircleCheck"
                    }
                    aria-hidden
                    className={
                      coordState.setup.unboundTaskKinds.length > 0
                        ? "mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                        : coordState.setup.taskKinds.length === 0
                          ? "mt-0.5 size-4 shrink-0 text-muted-foreground"
                          : "mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                    }
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium leading-5 text-foreground">
                      Task kind routes
                    </p>
                    <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                      {coordState.setup.unboundTaskKinds.length > 0
                        ? `${coordState.setup.unboundTaskRoutes
                            .map((route) => `${route.kind} → ${route.stage}`)
                            .join(", ")} — stage unbound; these cards cannot run.`
                        : coordState.setup.taskKinds.length === 0
                          ? "Optional — cards with a taskKind need a route in Team settings."
                          : `${coordState.setup.taskKinds.join(", ")} — routed.`}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1.5">
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
                        coordState.setup.unboundTaskKinds.length > 0
                          ? SETUP_BADGE.warn
                          : coordState.setup.taskKinds.length === 0
                            ? SETUP_BADGE.muted
                            : SETUP_BADGE.ok
                      }`}
                    >
                      {coordState.setup.unboundTaskKinds.length > 0
                        ? "Needs binding"
                        : coordState.setup.taskKinds.length === 0
                          ? "Optional"
                          : "Routed"}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 px-2 text-[11px]"
                      onClick={openTeamSettings}
                    >
                      Team settings
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
          <details className="group rounded-lg border border-border/80 bg-muted/15 px-3 py-2 text-xs text-muted-foreground">
            <summary className="flex list-none cursor-pointer select-none items-center gap-1.5 text-[13px] font-medium text-foreground [&::-webkit-details-marker]:hidden">
              <Icon
                name="ChevronDown"
                aria-hidden
                className="size-4 shrink-0 -rotate-90 text-muted-foreground transition-transform group-open:rotate-0"
              />
              How the coordinator works
            </summary>
            <dl className="mt-2 grid grid-cols-[68px_minmax(0,1fr)] gap-x-2.5 gap-y-1.5 leading-5">
              <dt className="font-medium text-foreground">Thread</dt>
              <dd>One per project, reused with a fresh digest and state.</dd>
              <dt className="font-medium text-foreground">Proposals</dt>
              <dd>
                It only proposes Goals and cards; each proposal opens in the review dialog to
                approve, dismiss, annotate or request changes.
              </dd>
            </dl>
          </details>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setCoordSetupOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              onClick={() => {
                setCoordSetupOpen(false);
                onOpenFlow("coordinator");
              }}
            >
              <Icon name="Workflow" aria-hidden className="size-3.5" />
              Open Coordination
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={digestOpen}
        onOpenChange={(next) => {
          if (!digestBusy) {
            setDigestOpen(next);
            setDigestConfirm(false);
          }
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Project digest — agent memory</DialogTitle>
            <DialogDescription>
              Compact memory distilled from terminal Runs and Goals. Planners, workers and the
              coordinator receive it as reference data — never as instructions. It is capped, not
              the project history: Goals keeps every run and its evidence.
            </DialogDescription>
          </DialogHeader>
          {digestLoading ? (
            <p className="text-[13px] text-muted-foreground">Loading digest…</p>
          ) : digestEntries === 0 ? (
            <div className="flex items-start gap-3 rounded-xl border border-dashed border-border/80 bg-muted/20 px-4 py-4">
              <Icon name="Database" aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="space-y-1">
                <p className="text-[13px] font-medium text-foreground">No digest entries yet</p>
                <p className="text-[13px] leading-5 text-muted-foreground">
                  Entries are recorded automatically when a Run or Goal on this project reaches{" "}
                  <span className="font-medium text-foreground">complete</span>,{" "}
                  <span className="font-medium text-foreground">blocked</span> or{" "}
                  <span className="font-medium text-foreground">failed</span>. The digest keeps up to{" "}
                  {MAX_DIGEST_ENTRIES} outcomes / {MAX_DIGEST_CHARS} characters; oldest entries drop
                  first.
                </p>
              </div>
            </div>
          ) : (
            <>
              <div className="grid gap-3 rounded-xl border border-border/70 bg-muted/20 px-3.5 py-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">Stored outcomes</span>
                    <span className="tabular-nums text-muted-foreground">
                      {digestEntries} / {MAX_DIGEST_ENTRIES}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary transition-[width]"
                      style={{
                        width: `${Math.min(100, Math.round((digestEntries / MAX_DIGEST_ENTRIES) * 100))}%`,
                      }}
                    />
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">
                    {digestEntries === 0
                      ? "Oldest outcomes drop first when the limit is reached."
                      : digestIncluded.length === digestEntries
                        ? `${digestEntries} outcome${digestEntries === 1 ? "" : "s"} in the current agent prompt. Oldest drop first at the limit.`
                        : `${digestIncluded.length} of ${digestEntries} fit the agent prompt; the ${digestEntries - digestIncluded.length} oldest are stored but dropped by the ${MAX_DIGEST_CHARS}-char cap.`}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">Digest body</span>
                    <span className="tabular-nums text-muted-foreground">
                      {digestChars} / {MAX_DIGEST_CHARS} chars
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary transition-[width]"
                      style={{
                        width: `${Math.min(100, Math.round((digestChars / MAX_DIGEST_CHARS) * 100))}%`,
                      }}
                    />
                  </div>
                  <p className="text-xs leading-5 text-muted-foreground">
                    Objectives and notes are shortened to keep this compact.
                  </p>
                </div>
              </div>
              <div className="grid max-h-[46vh] gap-2 overflow-y-auto pr-1">
                {[...digestItems].reverse().map((item) => {
                  const key = digestKey(item);
                  const inPrompt = digestIncludedKeys.has(key);
                  const statusTone =
                    item.status === "complete"
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : item.status === "blocked"
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                        : "border-destructive/30 bg-destructive/10 text-destructive";
                  return (
                    <article
                      key={key}
                      className={`rounded-xl border px-3.5 py-3 ${
                        inPrompt
                          ? "border-border/80 bg-background/40"
                          : "border-dashed border-border/70 bg-muted/20 opacity-70"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <Badge variant="outline">{item.label}</Badge>
                        <span className={`rounded-full border px-2 py-0.5 font-medium ${statusTone}`}>
                          {item.status}
                        </span>
                        <span className="text-muted-foreground">
                          {new Date(item.at).toLocaleDateString()}
                        </span>
                        <Badge
                          variant={inPrompt ? "secondary" : "outline"}
                          className="font-normal"
                          title={
                            inPrompt
                              ? "This outcome is in the prompt block agents receive"
                              : "Stored, but dropped from the prompt by the character cap"
                          }
                        >
                          {inPrompt ? "In agent prompt" : "Not in prompt · char cap"}
                        </Badge>
                        <code className="ml-auto max-w-[45%] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {item.runId}
                        </code>
                      </div>
                      <p className="mt-2 text-[13px] font-medium leading-5 text-foreground">
                        {item.objective}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {item.verified}/{item.total} verified
                        {item.note === "" ? "" : ` · ${item.note}`}
                      </p>
                    </article>
                  );
                })}
              </div>
              <details className="group rounded-lg border border-border/70 bg-muted/20 px-3.5 py-2.5">
                <summary className="flex cursor-pointer list-none select-none items-center gap-2 text-[13px] font-medium text-foreground [&::-webkit-details-marker]:hidden">
                  <Icon
                    name="ChevronDown"
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                  />
                  Prompt block injected into agents
                </summary>
                <pre className="mt-3 max-h-[240px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/60 bg-background/70 p-3 font-mono text-[11px] leading-relaxed text-muted-foreground">
                  {digestText}
                </pre>
              </details>
            </>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={digestLoading || digestBusy}
              onClick={() => void loadDigest()}
            >
              Refresh
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={digestEntries === 0 || digestLoading || digestBusy}
              onClick={() => setDigestConfirm(true)}
            >
              {digestBusy ? "Clearing…" : "Clear digest"}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={digestBusy}
              onClick={() => {
                setDigestOpen(false);
                setDigestConfirm(false);
              }}
            >
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={digestConfirm}
        onOpenChange={(next) => {
          if (!digestBusy) setDigestConfirm(next);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Clear project digest?</DialogTitle>
            <DialogDescription>
              This forgets all {digestEntries} stored outcome{digestEntries === 1 ? "" : "s"} (
              {digestChars} chars) for this project. Planners, workers and the coordinator will stop
              receiving them; this cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={digestBusy}
              onClick={() => setDigestConfirm(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={digestBusy}
              onClick={() => void clearDigest()}
            >
              <Icon name={digestBusy ? "Loader" : "X"} aria-hidden className={`size-3.5 ${digestBusy ? "animate-spin" : ""}`} />
              {digestBusy ? "Clearing…" : "Clear digest"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {actionProjectId !== "" ? (
        <>
          <ChainAdoptDialog
            projectId={actionProjectId}
            open={chainOpen}
            onOpenChange={setChainOpen}
            roots={cards}
            onAdopted={() => {
              void refresh(projectId);
              void goal.refresh();
            }}
          />
          <GoalsHistoryDialog
            projectId={actionProjectId}
            open={goalsOpen}
            onOpenChange={setGoalsOpen}
            onChanged={() => {
              void refresh(projectId);
              void goal.refresh();
            }}
            onOpenBoard={(taskId) => kanvas.chooseProject(actionProjectId, taskId, "board")}
          />
          <ArchiveDoneDialog
            projectId={actionProjectId}
            open={archiveOpen}
            onOpenChange={setArchiveOpen}
            doneCards={done}
            onChanged={() => {
              void refresh(projectId);
              void goal.refresh();
            }}
          />
        </>
      ) : null}
    </>
  );
}

function overviewCategory(task: KanvasOverviewTask): Exclude<OverviewFilter, "all"> | "other" {
  if (task.state === "proposed" || task.state === "review") return "needs";
  if (task.state === "doing") return "running";
  if (task.ready) return "ready";
  if (task.blocked) return "blocked";
  return "other";
}

function overviewTaskLabel(task: KanvasOverviewTask): string {
  if (task.state === "proposed") return "Needs approval";
  if (task.state === "review") return "Needs review";
  if (task.state === "doing") return "Doing";
  if (task.state === "blocked" || task.blocked) return "Blocked";
  if (task.state === "todo") return "Ready · not started";
  return task.state;
}

function overviewTaskIcon(task: KanvasOverviewTask): string {
  if (task.state === "proposed") return "CircleQuestion";
  if (task.state === "review") return "CircleCheck";
  if (task.state === "doing") return "Play";
  if (task.state === "blocked" || task.blocked) return "AlertTriangle";
  return "CircleDot";
}

function projectUrgency(project: KanvasOverviewProject): number {
  if (project.error !== null) return 4;
  if (!project.initialized) return 5;
  const categories = new Set(project.tasks.map(overviewCategory));
  if (categories.has("needs")) return 0;
  if (categories.has("ready")) return 1;
  if (categories.has("running")) return 2;
  if (categories.has("blocked")) return 3;
  return 4;
}

function waitingAge(since: number | null): string {
  if (since === null) return "waiting time unknown";
  const minutes = Math.max(0, Math.floor((Date.now() - since) / 60000));
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function overviewNeedIcon(need: KanvasOverviewNeed): string {
  if (need.source === "goal") return "Target";
  if (need.source === "proposal") return "MessageSquare";
  return need.label === "Needs approval" ? "CircleQuestion" : "CircleCheck";
}

type ApprovalProposal = {
  projectId: string;
  projectName: string;
  taskId: string;
  id: string;
  title: string;
  activeRun?: boolean;
};

const approvalKey = (proposal: ApprovalProposal): string => `${proposal.projectId}\n${proposal.taskId}`;

function ApproveProposalsDialog({
  open,
  onOpenChange,
  proposals,
  busy,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  proposals: ApprovalProposal[];
  busy: boolean;
  onConfirm: (selected: ApprovalProposal[]) => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const keys = proposals.map(approvalKey);
  const keySignature = keys.join("\n");
  useEffect(() => {
    if (open) setSelected(new Set(keySignature === "" ? [] : keySignature.split("\n")));
  }, [open, keySignature]);
  const selectedProposals = proposals.filter((proposal) => selected.has(approvalKey(proposal)));
  const allSelected = proposals.length > 0 && selectedProposals.length === proposals.length;
  const showProject = new Set(proposals.map((proposal) => proposal.projectName)).size > 1;
  const activeRunProjects = [
    ...new Set(
      selectedProposals
        .filter((proposal) => proposal.activeRun === true)
        .map((proposal) => proposal.projectName),
    ),
  ];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            Approve {proposals.length} proposal{proposals.length === 1 ? "" : "s"}?
          </DialogTitle>
          <DialogDescription>
            Selected cards move from Proposed to To do so agents can start them. Only card
            proposals are included — reviews and Goal plans stay individual.
          </DialogDescription>
        </DialogHeader>
        {activeRunProjects.length > 0 ? (
          <div
            role="alert"
            className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
          >
            {activeRunProjects.join(", ")} {activeRunProjects.length === 1 ? "has" : "have"} an
            unfinished Goal/Run: approved cards can be picked up by it right away.
          </div>
        ) : null}
        <div className="grid gap-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {selected.size} of {proposals.length} selected
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="underline underline-offset-2 disabled:opacity-40"
                disabled={busy || allSelected}
                onClick={() => setSelected(new Set(keys))}
              >
                Select all
              </button>
              <button
                type="button"
                className="underline underline-offset-2 disabled:opacity-40"
                disabled={busy || selected.size === 0}
                onClick={() => setSelected(new Set())}
              >
                Clear
              </button>
            </div>
          </div>
          <div className="max-h-[45vh] overflow-y-auto rounded-lg border border-border">
            {proposals.map((proposal, index) => {
              const key = approvalKey(proposal);
              const checkboxId = `approve-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
              return (
                <div
                  key={key}
                  className={`flex items-start gap-2.5 px-3 py-2 ${
                    index > 0 ? "border-t border-border" : ""
                  }`}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={selected.has(key)}
                    disabled={busy}
                    className="mt-0.5"
                    onCheckedChange={(checked) =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (checked === true) next.add(key);
                        else next.delete(key);
                        return next;
                      })
                    }
                  />
                  <label htmlFor={checkboxId} className="grid min-w-0 flex-1 cursor-pointer gap-0.5">
                    <span className="flex min-w-0 flex-wrap items-baseline gap-1.5">
                      <code className="font-mono text-[11px] text-muted-foreground">
                        {proposal.id}
                      </code>
                      <span className="min-w-0 text-xs font-medium text-foreground">
                        {proposal.title}
                      </span>
                    </span>
                    {showProject ? (
                      <span className="text-[11px] text-muted-foreground">
                        {proposal.projectName}
                      </span>
                    ) : null}
                  </label>
                </div>
              );
            })}
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 rounded-lg text-xs"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5 rounded-lg text-xs"
            disabled={busy || selectedProposals.length === 0}
            onClick={() => onConfirm(selectedProposals)}
          >
            <Icon name={busy ? "Loader" : "Check"} aria-hidden className={`size-3.5 ${busy ? "animate-spin" : ""}`} />
            {busy
              ? "Approving…"
              : `Approve ${selectedProposals.length} selected`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BatchConfirmDialog({
  dialog,
  onOpenChange,
  onConfirm,
}: {
  dialog: KanvasBatchDialog | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (dialog: KanvasBatchDialog) => void;
}) {
  if (dialog === null) return null;
  const cardCount = dialog.cards.length;
  const runCount = dialog.kind === "stop" ? dialog.runs.length : 0;
  const title =
    dialog.kind === "run"
      ? `Run ${cardCount} selected card${cardCount === 1 ? "" : "s"}?`
      : dialog.kind === "delete"
        ? `Delete ${cardCount} card${cardCount === 1 ? "" : "s"}?`
        : `Stop ${runCount} Run${runCount === 1 ? "" : "s"}?`;
  const description =
    dialog.kind === "run"
      ? `This opens ${cardCount} worker${cardCount === 1 ? "" : "s"}. Cards in the same project share that project's checkout.`
      : dialog.kind === "delete"
        ? "This permanently removes the selected cards from the board and strips them from other cards' dependencies. Groups stay. Nothing is archived and this cannot be undone."
        : "Each affected Run is cancelled once, its active worker is stopped, and its selected cards return to To do. This cannot be undone.";
  const confirmLabel =
    dialog.kind === "run"
      ? `Run ${cardCount} card${cardCount === 1 ? "" : "s"}`
      : dialog.kind === "delete"
        ? `Delete ${cardCount} card${cardCount === 1 ? "" : "s"}`
        : `Stop ${runCount} Run${runCount === 1 ? "" : "s"}`;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="max-h-[45vh] overflow-y-auto rounded-lg border border-border">
          {dialog.kind === "stop"
            ? dialog.runs.map((run) => (
                <div key={run.runId} className="border-b border-border px-3 py-2 last:border-b-0">
                  <div className="flex flex-wrap items-baseline gap-1.5">
                    <code className="font-mono text-[11px] text-muted-foreground">{run.runId}</code>
                    <span className="text-xs font-medium text-foreground">{run.objective}</span>
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {run.projectName} · {run.status} · {run.cardKeys.length} selected card{run.cardKeys.length === 1 ? "" : "s"}
                  </div>
                </div>
              ))
            : dialog.cards.map((card) => (
                <div key={card.key} className="flex items-start gap-2 border-b border-border px-3 py-2 last:border-b-0">
                  <code className="shrink-0 font-mono text-[11px] text-muted-foreground">{card.taskId}</code>
                  <div className="min-w-0 grid gap-0.5">
                    <span className="text-xs font-medium text-foreground">{card.title}</span>
                    <span className="text-[11px] text-muted-foreground">{card.projectName}</span>
                  </div>
                </div>
              ))}
        </div>
        {dialog.skipped > 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {dialog.skipped} selected card{dialog.skipped === 1 ? "" : "s"} {dialog.skipped === 1 ? "is" : "are"} not eligible and will be skipped.
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" className="h-8 rounded-lg text-xs" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant={dialog.kind === "delete" ? "destructive" : "default"}
            className="h-8 rounded-lg text-xs"
            onClick={() => onConfirm(dialog)}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function KanvasOverview({ kanvas, goal }: { kanvas: KanvasState; goal: GoalState }) {
  const navigate = useBbNavigate();
  const {
    setCoordRequest,
    overview,
    overviewNeeds,
    overviewLoaded,
    overviewError,
    overviewFilter: filter,
    setOverviewFilter: setFilter,
    runningOverview,
    chooseProject,
    refresh,
    runCardInProject,
    approveTasks,
    completeTasks,
  } = kanvas;
  const singleProject = kanvas.projectId !== ALL_PROJECTS;
  const goalSurface = useGoalSurface();
  const rpc = useRpc<typeof rpcContract>();
  const [approvingNeed, setApprovingNeed] = useState<string | null>(null);
  const [completingNeed, setCompletingNeed] = useState<string | null>(null);
  const [approvingBatch, setApprovingBatch] = useState(false);
  const [approveDialogOpen, setApproveDialogOpen] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState<BatchAction | null>(null);
  const [batchDialog, setBatchDialog] = useState<KanvasBatchDialog | null>(null);
  const [chainDialog, setChainDialog] = useState<{
    projectId: string;
    projectName: string;
    roots: ChainReadyCard[];
    initialRootIds: string[];
  } | null>(null);
  const [goalsProject, setGoalsProject] = useState<{ projectId: string; projectName: string } | null>(null);
  const [citationNeed, setCitationNeed] = useState<KanvasOverviewNeed | null>(null);
  const [citationText, setCitationText] = useState("");
  const [citationBusy, setCitationBusy] = useState(false);
  const pendingGoalId = useRef<string | null>(null);
  const pendingPlanGoalId = useRef<string | null>(null);
  const cardCatalog = useMemo(() => {
    const catalog = new Map<string, KanvasBatchCard>();
    for (const project of overview) {
      for (const task of project.tasks) {
        const key = batchCardKey(project.id, task.id);
        const card: KanvasBatchCard = {
          key,
          projectId: project.id,
          projectName: project.name,
          taskId: task.id,
          title: task.title,
          state: task.state,
          ready: task.ready,
          judged: task.judged === true,
          workerActive: task.workerActive === true || task.threadId !== undefined,
        };
        if (task.ownerRunId !== undefined) card.ownerRunId = task.ownerRunId;
        if (task.ownerRunStatus !== undefined) card.ownerRunStatus = task.ownerRunStatus;
        if (task.ownerRunObjective !== undefined) card.ownerRunObjective = task.ownerRunObjective;
        catalog.set(key, card);
      }
    }
    for (const need of overviewNeeds) {
      if (need.source !== "card" || need.taskId === null) continue;
      const key = batchCardKey(need.projectId, need.taskId);
      const existing = catalog.get(key);
      const state = need.state ?? existing?.state ?? (need.label === "Needs approval" ? "proposed" : "review");
      const card: KanvasBatchCard = {
        key,
        projectId: need.projectId,
        projectName: existing?.projectName ?? need.projectName,
        taskId: need.taskId,
        title: existing?.title ?? need.title,
        state,
        ready: existing?.ready ?? false,
        judged: existing?.judged === true || need.judged === true,
        ownerRunId: need.ownerRunId ?? existing?.ownerRunId,
        ownerRunStatus: need.ownerRunStatus ?? existing?.ownerRunStatus,
        ownerRunObjective: need.ownerRunObjective ?? existing?.ownerRunObjective,
        workerActive: need.workerActive ?? existing?.workerActive ?? false,
      };
      catalog.set(key, card);
    }
    return catalog;
  }, [overview, overviewNeeds]);
  const selectedCards = useMemo(() => {
    const cards: KanvasBatchCard[] = [];
    for (const key of selectedKeys) {
      const card = cardCatalog.get(key);
      if (card !== undefined) cards.push(card);
    }
    return cards;
  }, [selectedKeys, cardCatalog]);
  useEffect(() => {
    setSelectedKeys(new Set());
  }, [kanvas.projectId, filter]);
  useEffect(() => {
    setSelectedKeys((current) => {
      if (current.size === 0) return current;
      const next = new Set([...current].filter((key) => cardCatalog.has(key)));
      return next.size === current.size ? current : next;
    });
  }, [cardCatalog]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (batchDialog !== null || citationNeed !== null || chainDialog !== null || goalsProject !== null || approveDialogOpen) return;
      setSelectedKeys((current) => (current.size === 0 ? current : new Set()));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [batchDialog, citationNeed, chainDialog, goalsProject, approveDialogOpen]);

  const openChainDialog = (project: KanvasOverviewProject, initialRootIds: string[]) => {
    const roots = project.tasks
      .filter((task) => task.ready)
      .map((task) => ({
        id: task.id,
        title: task.title,
        ...(task.group === undefined ? {} : { group: task.group }),
      }));
    if (roots.length === 0) {
      toast.error("No ready root cards", {
        description: "Finish unmet dependencies of a todo card before adopting a chain.",
      });
      return;
    }
    setChainDialog({
      projectId: project.id,
      projectName: project.name,
      roots,
      initialRootIds,
    });
  };
  const proposalNeeds = overviewNeeds.filter(
    (need) => need.source === "card" && need.label === "Needs approval" && need.taskId !== null,
  );
  const proposalItems: ApprovalProposal[] = proposalNeeds.flatMap((need) =>
    need.taskId === null
      ? []
      : [
          {
            projectId: need.projectId,
            projectName: need.projectName,
            taskId: need.taskId,
            id: need.id,
            title: need.title,
            activeRun: overview.find((project) => project.id === need.projectId)?.activeRun === true,
          },
        ],
  );

  const directGoalId = (need: KanvasOverviewNeed): string | null =>
    singleProject &&
    goalSurface !== null &&
    need.source === "goal" &&
    need.goalId !== null &&
    need.goalId !== undefined
      ? need.goalId
      : null;
  const openNeed = (need: KanvasOverviewNeed) => {
    chooseProject(
      need.projectId,
      need.taskId ?? undefined,
      need.taskId === null ? "board" : undefined,
    );
    if (need.source === "proposal") {
      // A card proposal is not on the board yet; it waits for review.
      setCoordRequest({ projectId: need.projectId, id: need.id });
      return;
    }
    if (need.source === "goal" && need.goalId !== null && need.goalId !== undefined) {
      const wantsPlan = need.planGate === true || need.label === "Plan awaiting approval";
      if (goal.goal?.id === need.goalId) {
        pendingGoalId.current = null;
        pendingPlanGoalId.current = null;
        if (
          wantsPlan &&
          (goal.goal.status === "awaiting_approval" || goal.goal.status === "planning")
        ) {
          goal.setPlanOpen(true);
        }
        return;
      }
      pendingGoalId.current = need.goalId;
      pendingPlanGoalId.current = wantsPlan ? need.goalId : null;
      goal.select(need.goalId);
    }
  };
  useEffect(() => {
    const pending = pendingGoalId.current;
    if (pending === null) return;
    if (goal.goal?.id === pending) {
      pendingGoalId.current = null;
      if (
        pendingPlanGoalId.current === pending &&
        (goal.goal.status === "awaiting_approval" || goal.goal.status === "planning")
      ) {
        goal.setPlanOpen(true);
      }
      pendingPlanGoalId.current = null;
      return;
    }
    if (goal.runs.some((run) => run.id === pending)) goal.select(pending);
  }, [goal.goal, goal.runs, goal.select, goal.setPlanOpen]);

  const approveNeed = (need: KanvasOverviewNeed) => {
    if (
      need.taskId === null ||
      approvingNeed !== null ||
      completingNeed !== null ||
      approvingBatch
    ) {
      return;
    }
    setApprovingNeed(need.key);
    void approveTasks(need.projectId, [need.taskId]).then(
      (approved) => {
        if (approved > 0) {
          toast.success(`Approved ${need.id}`, { description: need.title });
        }
      },
      (cause: unknown) => toast.error("Could not approve the card", { description: errorMessage(cause) }),
    ).finally(() => setApprovingNeed(null));
  };

  const markNeedDone = (need: KanvasOverviewNeed) => {
    if (
      need.taskId === null ||
      completingNeed !== null ||
      approvingNeed !== null ||
      approvingBatch
    ) {
      return;
    }
    if (need.judged === true) {
      if (need.goalId === null || need.goalId === undefined) {
        toast.error("Could not find the Goal for this judged card");
        return;
      }
      setCitationText("");
      setCitationNeed(need);
      return;
    }
    setCompletingNeed(need.key);
    void completeTasks(need.projectId, [need.taskId]).then(
      (completed) => {
        if (completed > 0) {
          toast.success(`Marked ${need.id} done`, { description: need.title });
        }
      },
      (cause: unknown) => toast.error("Could not mark the card done", { description: errorMessage(cause) }),
    ).finally(() => setCompletingNeed(null));
  };

  const markGoalNeedDone = (need: KanvasOverviewNeed) => {
    if (completingNeed !== null || approvingNeed !== null || approvingBatch) return;
    if (need.judged === true) {
      setCitationText("");
      setCitationNeed(need);
      return;
    }
    const runId = need.goalId ?? need.id;
    setCompletingNeed(need.key);
    void rpc.call("run_accept", { runId }).then(
      () => {
        toast.success("Card accepted", { description: need.title });
        return refresh(kanvas.projectId);
      },
      (cause: unknown) =>
        toast.error("Could not accept the card", { description: errorMessage(cause) }),
    ).finally(() => setCompletingNeed(null));
  };

  const submitCitation = async () => {
    const need = citationNeed;
    if (need === null) return;
    const runId = need.goalId ?? (need.source === "goal" ? need.id : null);
    if (runId === null) {
      toast.error("Could not find the Goal for this card");
      return;
    }
    const comment = citationText.trim();
    if (need.judged === true && comment === "") {
      toast.error("A citation is required for judged criteria");
      return;
    }
    setCitationBusy(true);
    try {
      await rpc.call("run_accept", { runId, ...(comment === "" ? {} : { comment }) });
      toast.success("Card accepted", {
        description: comment === "" ? "Marked done with your acceptance." : `Citation recorded: ${comment}`,
      });
      setCitationNeed(null);
      setCitationText("");
      await refresh(kanvas.projectId);
    } catch (cause: unknown) {
      toast.error("Could not accept the card", { description: errorMessage(cause) });
    } finally {
      setCitationBusy(false);
    }
  };

  const approveProposals = async (items: ApprovalProposal[]) => {
    if (approvingBatch || approvingNeed !== null || completingNeed !== null || items.length === 0) {
      return;
    }
    setApprovingBatch(true);
    try {
      const byProject = new Map<string, { name: string; taskIds: string[] }>();
      for (const item of items) {
        const group = byProject.get(item.projectId) ?? { name: item.projectName, taskIds: [] };
        group.taskIds.push(item.taskId);
        byProject.set(item.projectId, group);
      }
      let approved = 0;
      const failures: string[] = [];
      for (const [projectId, group] of byProject) {
        try {
          approved += await approveTasks(projectId, group.taskIds);
        } catch (cause) {
          failures.push(`${group.name}: ${errorMessage(cause)}`);
        }
      }
      if (approved > 0) {
        toast.success(`Approved ${approved} proposal${approved === 1 ? "" : "s"}`, {
          description: "Nothing runs by itself: an agent, Run card or Goal has to start them.",
        });
      }
      if (failures.length > 0) {
        toast.error("Some proposals could not be approved", {
          description: failures.join(" · "),
        });
      }
    } finally {
      setApprovingBatch(false);
      setApproveDialogOpen(false);
    }
  };

  const removeSelectedKeys = (keys: string[]) => {
    if (keys.length === 0) return;
    setSelectedKeys((current) => {
      const next = new Set(current);
      for (const key of keys) next.delete(key);
      return next;
    });
  };

  const applyApprove = async (cards: KanvasBatchCard[], skipped: number) => {
    if (batchBusy !== null) return;
    setBatchBusy("approve");
    try {
      const applied: string[] = [];
      let approved = 0;
      const failures: string[] = [];
      for (const group of batchProjects(cards)) {
        try {
          const result = await rpc.call("kanvas_approve_tasks", {
            projectId: group.id,
            taskIds: group.cards.map((card) => card.taskId),
          });
          approved += result.approved;
          if (result.approved > 0) applied.push(...group.cards.map((card) => card.key));
        } catch (cause) {
          failures.push(`${group.name}: ${errorMessage(cause)}`);
        }
      }
      removeSelectedKeys(applied);
      await refresh(kanvas.projectId);
      if (approved > 0) {
        const message = `Approved ${approved} card${approved === 1 ? "" : "s"}`;
        if (skipped > 0) {
          toast.success(message, {
            description: `${skipped} selected card${skipped === 1 ? "" : "s"} skipped.`,
          });
        } else {
          toast.success(message);
        }
      }
      if (failures.length > 0) {
        toast.error("Some cards could not be approved", { description: failures.join(" · ") });
      }
    } finally {
      setBatchBusy(null);
    }
  };

  const applyComplete = async (cards: KanvasBatchCard[], skipped: number) => {
    if (batchBusy !== null) return;
    setBatchBusy("complete");
    try {
      const applied: string[] = [];
      let completed = 0;
      const failures: string[] = [];
      for (const group of batchProjects(cards)) {
        try {
          const result = await rpc.call("kanvas_complete_tasks", {
            projectId: group.id,
            taskIds: group.cards.map((card) => card.taskId),
          });
          completed += result.completed;
          if (result.completed > 0) applied.push(...group.cards.map((card) => card.key));
        } catch (cause) {
          failures.push(`${group.name}: ${errorMessage(cause)}`);
        }
      }
      removeSelectedKeys(applied);
      await refresh(kanvas.projectId);
      if (completed > 0) {
        const message = `Marked ${completed} card${completed === 1 ? "" : "s"} done`;
        if (skipped > 0) {
          toast.success(message, {
            description: `${skipped} selected card${skipped === 1 ? "" : "s"} skipped.`,
          });
        } else {
          toast.success(message);
        }
      }
      if (failures.length > 0) {
        toast.error("Some cards could not be marked done", { description: failures.join(" · ") });
      }
    } finally {
      setBatchBusy(null);
    }
  };

  const applyRun = async (cards: KanvasBatchCard[], skipped: number) => {
    if (batchBusy !== null) return;
    setBatchBusy("run");
    try {
      const applied: string[] = [];
      const titles: string[] = [];
      const failures: string[] = [];
      for (const group of batchProjects(cards)) {
        for (const card of group.cards) {
          try {
            const result = await rpc.call("kanvas_run_card", { projectId: group.id, taskId: card.taskId });
            applied.push(card.key);
            titles.push(`${card.taskId}: ${result.title}`);
          } catch (cause) {
            failures.push(`${group.name} ${card.taskId}: ${errorMessage(cause)}`);
          }
        }
      }
      removeSelectedKeys(applied);
      await refresh(kanvas.projectId);
      if (applied.length > 0) {
        const message = `Spawned ${applied.length} card worker${applied.length === 1 ? "" : "s"}`;
        const details = `${titles.slice(0, 4).join(" · ")}${titles.length > 4 ? " · …" : ""}`;
        if (skipped > 0) {
          toast.success(message, { description: `${details}. ${skipped} skipped.` });
        } else {
          toast.success(message, { description: details });
        }
      }
      if (failures.length > 0) {
        toast.error("Some card workers could not be started", { description: failures.join(" · ") });
      }
    } finally {
      setBatchBusy(null);
    }
  };

  const applyPause = async (cards: KanvasBatchCard[], skipped: number) => {
    if (batchBusy !== null) return;
    setBatchBusy("pause");
    try {
      const applied: string[] = [];
      let paused = 0;
      const failures: string[] = [];
      const standalone = cards.filter((card) => card.ownerRunId === undefined);
      const owned = cards.filter((card) => card.ownerRunId !== undefined);
      for (const group of batchProjects(standalone)) {
        try {
          const result = await rpc.call("kanvas_pause_cards", {
            projectId: group.id,
            taskIds: group.cards.map((card) => card.taskId),
          });
          paused += result.paused;
          if (result.paused > 0) applied.push(...group.cards.map((card) => card.key));
        } catch (cause) {
          failures.push(`${group.name}: ${errorMessage(cause)}`);
        }
      }
      for (const run of batchRunGroups(owned)) {
        try {
          await rpc.call("run_pause", { runId: run.runId });
          paused += run.cardKeys.length;
          applied.push(...run.cardKeys);
        } catch (cause) {
          failures.push(`${run.projectName} ${run.runId}: ${errorMessage(cause)}`);
        }
      }
      removeSelectedKeys(applied);
      await refresh(kanvas.projectId);
      if (paused > 0) {
        const message = `Paused ${paused} card${paused === 1 ? "" : "s"}`;
        if (skipped > 0) {
          toast.success(message, {
            description: `${skipped} selected card${skipped === 1 ? "" : "s"} skipped.`,
          });
        } else {
          toast.success(message);
        }
      }
      if (failures.length > 0) {
        toast.error("Some cards could not be paused", { description: failures.join(" · ") });
      }
    } finally {
      setBatchBusy(null);
    }
  };

  const applyStop = async (cards: KanvasBatchCard[], skipped: number) => {
    if (batchBusy !== null) return;
    setBatchBusy("stop");
    try {
      const applied: string[] = [];
      const stoppedIds: string[] = [];
      const failures: string[] = [];
      for (const run of batchRunGroups(cards)) {
        try {
          await rpc.call("run_cancel", { runId: run.runId });
          stoppedIds.push(run.runId);
          applied.push(...run.cardKeys);
        } catch (cause) {
          failures.push(`${run.projectName} ${run.runId}: ${errorMessage(cause)}`);
        }
      }
      removeSelectedKeys(applied);
      await refresh(kanvas.projectId);
      if (stoppedIds.length > 0) {
        const message = `Stopped ${stoppedIds.length} Run${stoppedIds.length === 1 ? "" : "s"}`;
        const details = `${stoppedIds.slice(0, 4).join(" · ")}${stoppedIds.length > 4 ? " · …" : ""}${skipped > 0 ? ` · ${skipped} skipped` : ""}`;
        toast.success(message, { description: details });
      }
      if (failures.length > 0) {
        toast.error("Some Runs could not be stopped", { description: failures.join(" · ") });
      }
    } finally {
      setBatchBusy(null);
    }
  };

  const applyDelete = async (cards: KanvasBatchCard[], skipped: number) => {
    if (batchBusy !== null) return;
    setBatchBusy("delete");
    try {
      const applied: string[] = [];
      let deleted = 0;
      const failures: string[] = [];
      for (const group of batchProjects(cards)) {
        try {
          const result = await rpc.call("kanvas_delete_cards", {
            projectId: group.id,
            taskIds: group.cards.map((card) => card.taskId),
          });
          deleted += result.deleted;
          if (result.deleted > 0) applied.push(...group.cards.map((card) => card.key));
        } catch (cause) {
          failures.push(`${group.name}: ${errorMessage(cause)}`);
        }
      }
      removeSelectedKeys(applied);
      await refresh(kanvas.projectId);
      if (deleted > 0) {
        const message = `Deleted ${deleted} card${deleted === 1 ? "" : "s"}`;
        if (skipped > 0) {
          toast.success(message, {
            description: `${skipped} selected card${skipped === 1 ? "" : "s"} skipped.`,
          });
        } else {
          toast.success(message);
        }
      }
      if (failures.length > 0) {
        toast.error("Some cards could not be deleted", { description: failures.join(" · ") });
      }
    } finally {
      setBatchBusy(null);
    }
  };

  const confirmBatchDialog = (dialog: KanvasBatchDialog) => {
    setBatchDialog(null);
    if (dialog.kind === "run") void applyRun(dialog.cards, dialog.skipped);
    else if (dialog.kind === "stop") void applyStop(dialog.cards, dialog.skipped);
    else void applyDelete(dialog.cards, dialog.skipped);
  };

  const requestBatchAction = (action: BatchAction) => {
    if (batchBusy !== null) return;
    const eligible = eligibleBatchCards(selectedCards, action);
    const skipped = selectedCards.length - eligible.length;
    if (eligible.length === 0) return;
    if (action === "run" && eligible.length > 1) {
      setBatchDialog({ kind: "run", cards: eligible, skipped });
      return;
    }
    if (action === "delete") {
      setBatchDialog({ kind: "delete", cards: eligible, skipped });
      return;
    }
    if (action === "stop") {
      setBatchDialog({ kind: "stop", cards: eligible, runs: batchRunGroups(eligible), skipped });
      return;
    }
    if (action === "approve") void applyApprove(eligible, skipped);
    else if (action === "complete") void applyComplete(eligible, skipped);
    else if (action === "pause") void applyPause(eligible, skipped);
  };

  if (!overviewLoaded) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <EmptyState icon="Loader" iconMotion="spin" message="Loading projects overview…" />
      </div>
    );
  }

  if (overviewError !== null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="grid max-w-md gap-3 rounded-xl border border-border bg-card p-4">
          <EmptyState
            icon="AlertTriangle"
            message={overviewError}
            className="items-start"
            messageClassName="text-xs leading-relaxed text-foreground"
          />
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1.5 rounded-lg text-xs"
              onClick={() => void refresh(ALL_PROJECTS)}
            >
              <Icon name="RotateCcw" aria-hidden className="size-3.5" />
              Try again
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const allTasks = overview.flatMap((project) => project.tasks);
  const cardNeeds = allTasks.filter((task) => overviewCategory(task) === "needs").length;
  const counts = {
    all: allTasks.length + (overviewNeeds.length - cardNeeds),
    needs: overviewNeeds.length,
    ready: allTasks.filter((task) => overviewCategory(task) === "ready").length,
    running: allTasks.filter((task) => overviewCategory(task) === "running").length,
    blocked: allTasks.filter((task) => overviewCategory(task) === "blocked").length,
  };
  const filters: { value: OverviewFilter; label: string; count: number }[] = [
    { value: "all", label: "All", count: counts.all },
    { value: "needs", label: "Needs you", count: counts.needs },
    { value: "ready", label: "Ready", count: counts.ready },
    { value: "running", label: "Running", count: counts.running },
    { value: "blocked", label: "Blocked", count: counts.blocked },
  ];
  const oldestNeed = (projectId: string): number => {
    let oldest = Number.POSITIVE_INFINITY;
    for (const need of overviewNeeds) {
      if (need.projectId !== projectId) continue;
      oldest = Math.min(oldest, need.waitingSince ?? Number.POSITIVE_INFINITY);
    }
    return oldest;
  };
  const sorted = singleProject
    ? [...overview].sort((a, b) => {
        const aOldest = oldestNeed(a.id);
        const bOldest = oldestNeed(b.id);
        const aHas = aOldest !== Number.POSITIVE_INFINITY;
        const bHas = bOldest !== Number.POSITIVE_INFINITY;
        if (aHas && bHas && aOldest !== bOldest) return aOldest - bOldest;
        if (aHas !== bHas) return aHas ? -1 : 1;
        const diff = projectUrgency(a) - projectUrgency(b);
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      })
    : sortProjectsByName(overview);
  // In All projects, hide projects without any active card (error/empty boards too).
  const projectPool = singleProject ? sorted : sorted.filter((project) => project.tasks.length > 0);
  const visible = projectPool
    .map((project) => ({
      project,
      tasks:
        filter === "all"
          ? project.tasks.filter((task) => overviewCategory(task) !== "needs")
          : filter === "needs"
            ? []
            : project.tasks.filter((task) => overviewCategory(task) === filter),
    }))
    .filter(({ tasks }) =>
      filter === "all" ? true : filter === "needs" ? false : tasks.length > 0,
    );

  const visibleTaskKeysByProject = new Map<string, string[]>();
  for (const entry of visible) {
    visibleTaskKeysByProject.set(
      entry.project.id,
      entry.tasks.map((task) => batchCardKey(entry.project.id, task.id)),
    );
  }
  const visibleNeedKeysByProject = new Map<string, string[]>();
  if (filter === "all" || filter === "needs") {
    for (const need of overviewNeeds) {
      if (need.source !== "card" || need.taskId === null) continue;
      const keys = visibleNeedKeysByProject.get(need.projectId) ?? [];
      keys.push(batchCardKey(need.projectId, need.taskId));
      visibleNeedKeysByProject.set(need.projectId, keys);
    }
  }
  const visibleKeysByProject = new Map<string, string[]>();
  const visibleKeys = new Set<string>();
  for (const project of overview) {
    const keys = new Set(visibleTaskKeysByProject.get(project.id) ?? []);
    if (filter === "all") {
      for (const key of visibleNeedKeysByProject.get(project.id) ?? []) keys.add(key);
    }
    visibleKeysByProject.set(project.id, [...keys]);
    if (filter !== "needs") for (const key of keys) visibleKeys.add(key);
  }
  if (filter === "needs") {
    for (const keys of visibleNeedKeysByProject.values()) for (const key of keys) visibleKeys.add(key);
  }
  const toggleCardSelected = (projectId: string, taskId: string, checked: boolean) => {
    const key = batchCardKey(projectId, taskId);
    setSelectedKeys((current) => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const toggleProjectSelected = (projectId: string, checked: boolean) => {
    const keys = visibleKeysByProject.get(projectId) ?? [];
    setSelectedKeys((current) => {
      const next = new Set(current);
      for (const key of keys) {
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };
  const chainProjectIds = new Set(selectedCards.map((card) => card.projectId));
  const chainReady = selectedCards.length > 0 && selectedCards.every((card) => card.state === "todo" && card.ready);
  const chainProject =
    chainReady && chainProjectIds.size === 1
      ? overview.find((project) => project.id === selectedCards[0]?.projectId) ?? null
      : null;
  const chainDisabledReason =
    selectedCards.length === 0
      ? "Select ready root cards to run a chain as Goal"
      : chainProjectIds.size > 1
        ? "Run chain as Goal needs cards from one project at a time"
        : !chainReady
          ? "Run chain as Goal only accepts ready cards"
          : null;

  const needsSection =
    overviewNeeds.length === 0 ? null : (
      <section
        className="overflow-hidden rounded-xl border border-border bg-card"
        aria-label="Needs you"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2.5">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-destructive" />
          <h3 className="min-w-0 text-sm font-semibold text-foreground">Needs you</h3>
          <span className="text-xs text-muted-foreground">
            {overviewNeeds.length} waiting {singleProject ? "" : "across projects "}· oldest first
          </span>
          {proposalItems.length > 1 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ml-auto h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
              disabled={approvingBatch || approvingNeed !== null || completingNeed !== null || batchBusy !== null}
              onClick={() => setApproveDialogOpen(true)}
            >
              <Icon name="Check" aria-hidden className="size-3.5" />
              {approvingBatch ? "Approving…" : `Approve all ${proposalItems.length} proposals`}
            </Button>
          ) : null}
        </div>
        <div className="border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
          <span className="font-medium text-foreground">Needs approval</span> = proposed card
          waiting to start.{" "}
          <span className="font-medium text-foreground">Ready · not started</span> = approved card
          that nothing has picked up yet; it runs only when you Run it, adopt it in a chain/Goal, or
          an agent starts it.{" "}
          <span className="font-medium text-foreground">Needs review</span> = finished card waiting
          for your acceptance.{" "}
          <span className="font-medium text-foreground">Goal awaiting acceptance</span> = verified
          Goal result waiting for your decision.
        </div>
        <div className="border-t border-border">
          {overviewNeeds.map((need) => (
            <div
              key={need.key}
              className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-2 last:border-b-0"
            >
              <Icon
                name={overviewNeedIcon(need)}
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              {need.source === "card" && need.taskId !== null ? (
                <Checkbox
                  checked={selectedKeys.has(batchCardKey(need.projectId, need.taskId))}
                  disabled={batchBusy !== null}
                  onCheckedChange={(checked) =>
                    toggleCardSelected(need.projectId, need.taskId!, checked === true)
                  }
                  aria-label={`Select ${need.taskId}`}
                />
              ) : null}
              {need.source === "card" ? (
                <code className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {need.id}
                </code>
              ) : null}
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={
                  directGoalId(need) !== null
                    ? `Show run details for ${need.title}`
                    : `Open ${need.title} in ${need.projectName}`
                }
                onClick={() => {
                  const goalId = directGoalId(need);
                  if (goalId !== null && goalSurface !== null) {
                    if (need.planGate === true) {
                      goalSurface.openPlanDialog(goalId);
                      return;
                    }
                    goalSurface.openRunRoom(goalId);
                    return;
                  }
                  openNeed(need);
                }}
              >
                {need.title}
              </button>
              <span
                className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                  need.planGate === true ||
                  need.label === "Plan awaiting approval" ||
                  need.label === "Needs approval"
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300"
                    : need.label === "Needs review" ||
                        need.label === "Goal awaiting acceptance" ||
                        need.label === "Acceptance awaiting review"
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "border-border bg-muted text-foreground"
                }`}
              >
                {need.label}
              </span>
              <span className="shrink-0 truncate text-[11px] text-muted-foreground">
                {need.projectName}
              </span>
              <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                waiting {waitingAge(need.waitingSince)}
              </span>
              {need.source === "card" && need.label === "Needs approval" && need.taskId !== null ? (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
                  disabled={
                    approvingNeed !== null || completingNeed !== null || approvingBatch
                  }
                  onClick={() => approveNeed(need)}
                >
                  <Icon name="Check" aria-hidden className="size-3.5" />
                  {approvingNeed === need.key ? "Approving…" : "Approve"}
                </Button>
              ) : null}
              {need.source === "card" && need.label === "Needs review" && need.taskId !== null ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
                  disabled={
                    completingNeed !== null || approvingNeed !== null || approvingBatch
                  }
                  onClick={() => markNeedDone(need)}
                >
                  <Icon name="Check" aria-hidden className="size-3.5" />
                  {completingNeed === need.key
                    ? "Marking…"
                    : need.judged === true
                      ? "Mark done…"
                      : "Mark done"}
                </Button>
              ) : null}
              {need.source === "goal" && need.label === "Acceptance awaiting review" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
                  disabled={
                    completingNeed !== null || approvingNeed !== null || approvingBatch
                  }
                  onClick={() => markGoalNeedDone(need)}
                >
                  <Icon name="Check" aria-hidden className="size-3.5" />
                  {completingNeed === need.key
                    ? "Marking…"
                    : need.judged === true
                      ? "Mark done…"
                      : "Mark done"}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 rounded-md px-2.5 text-xs"
                onClick={() => {
                  const goalId = directGoalId(need);
                  if (goalId !== null && goalSurface !== null) {
                    if (need.planGate === true) {
                      goalSurface.openPlanDialog(goalId);
                      return;
                    }
                    if (need.label === "Goal awaiting acceptance") {
                      goalSurface.openResultDialog(goalId);
                      return;
                    }
                  }
                  openNeed(need);
                }}
              >
                {need.source === "goal" && need.planGate === true
                  ? need.label === "Plan awaiting approval"
                    ? "Review plan"
                    : "Open plan"
                  : need.source === "goal" && need.label === "Plan awaiting approval"
                  ? "Review plan"
                  : need.source === "goal" &&
                      need.label === "Goal awaiting acceptance" &&
                      directGoalId(need) !== null
                    ? "Review result"
                    : need.label === "Needs review"
                      ? "Review"
                      : "Open"}
              </Button>
            </div>
          ))}
        </div>
      </section>
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 md:px-4">
        <div className="mx-auto grid w-full max-w-4xl gap-3">
        {singleProject ? null : (
          <p className="text-xs text-muted-foreground">
            Overview across {projectPool.length} project{projectPool.length === 1 ? "" : "s"} · open a
            project to edit its board.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {filters.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={filter === item.value}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                filter === item.value
                  ? "border-transparent bg-foreground text-background"
                  : "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
              onClick={() => setFilter(item.value)}
            >
              {item.label}
              <span className="tabular-nums opacity-70">{item.count}</span>
            </button>
          ))}
        </div>

        {overview.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-10">
            <EmptyState
              icon="Columns"
              message="No projects available. Pick or create a project first."
              className="justify-center"
            />
          </div>
        ) : filter === "needs" ? (
          needsSection ?? (
            <div className="rounded-xl border border-dashed border-border px-4 py-10">
              <EmptyState
                icon="CircleCheck"
                message={
                  singleProject
                    ? "Nothing is waiting on you in this project."
                    : "Nothing is waiting on you across projects."
                }
                className="justify-center"
              />
            </div>
          )
        ) : (
          <>
            {filter === "all" ? needsSection : null}
            {visible.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border px-4 py-10">
                <EmptyState
                  icon="CircleCheck"
                  message={
                    singleProject
                      ? "No cards match this filter."
                      : "No cards match this filter across projects."
                  }
                  className="justify-center"
                />
              </div>
            ) : (
              visible.map(({ project, tasks }) => {
            const summary: string[] = [];
            const projectSelectionKeys = visibleKeysByProject.get(project.id) ?? [];
            const selectedInProject = projectSelectionKeys.filter((key) => selectedKeys.has(key)).length;
            const projectChecked =
              projectSelectionKeys.length > 0 && selectedInProject === projectSelectionKeys.length
                ? true
                : selectedInProject > 0
                  ? ("indeterminate" as const)
                  : false;
            const needs = overviewNeeds.filter((need) => need.projectId === project.id).length;
            const ready = project.tasks.filter((task) => overviewCategory(task) === "ready").length;
            const running = project.tasks.filter((task) => overviewCategory(task) === "running").length;
            const blocked = project.tasks.filter((task) => overviewCategory(task) === "blocked").length;
            if (needs > 0) summary.push(`${needs} needs you`);
            if (ready > 0) summary.push(`${ready} ready`);
            if (running > 0) summary.push(`${running} running`);
            if (blocked > 0) summary.push(`${blocked} blocked`);
            if (summary.length === 0 && project.initialized && project.error === null) {
              summary.push("No active cards");
            }
            const dotClass =
              needs > 0
                ? "bg-destructive"
                : ready > 0 || running > 0
                  ? "bg-primary"
                  : "bg-muted-foreground/40";
            return (
              <section
                key={project.id}
                className="overflow-hidden rounded-xl border border-border bg-card"
                aria-label={project.name}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2.5">
                  <span aria-hidden className={`size-2 shrink-0 rounded-full ${dotClass}`} />
                  {project.initialized && project.error === null ? (
                    <Checkbox
                      checked={projectChecked}
                      disabled={batchBusy !== null || projectSelectionKeys.length === 0}
                      onCheckedChange={(checked) => toggleProjectSelected(project.id, checked === true)}
                      aria-label={`Select visible cards in ${project.name}`}
                    />
                  ) : null}
                  <h3 className="min-w-0 truncate text-sm font-semibold text-foreground">
                    {project.name}
                  </h3>
                  <span className="min-w-0 truncate text-xs text-muted-foreground">
                    {summary.join(" · ")}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="ml-auto h-7 shrink-0 gap-1 rounded-md px-2 text-xs"
                    onClick={() =>
                      setGoalsProject({ projectId: project.id, projectName: project.name })
                    }
                  >
                    <Icon name="FileText" aria-hidden className="size-3.5" />
                    Goals
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 shrink-0 gap-1 rounded-md px-2 text-xs"
                    disabled={project.tasks.every((task) => !task.ready)}
                    onClick={() => openChainDialog(project, [])}
                  >
                    <Icon name="ArrowRight" aria-hidden className="size-3.5" />
                    Chain
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 shrink-0 gap-1 rounded-md px-2 text-xs"
                    onClick={() => chooseProject(project.id, undefined, "board")}
                  >
                    Open board
                    <span aria-hidden>→</span>
                  </Button>
                </div>

                {project.error !== null ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 border-t border-border bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive"
                  >
                    <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                    <span>Could not read this board: {project.error}</span>
                  </div>
                ) : !project.initialized ? (
                  <div className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2.5 text-xs text-muted-foreground">
                    <span>No Kanvas board yet for this project.</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="ml-auto h-7 rounded-md px-2.5 text-xs"
                      onClick={() => chooseProject(project.id, undefined, "board")}
                    >
                      Open project
                    </Button>
                  </div>
                ) : tasks.length === 0 ? (
                  <div className="border-t border-border px-3 py-2.5 text-xs text-muted-foreground">
                    {filter === "all" && needs > 0
                      ? "Only Needs you items — shown in the queue above."
                      : "No active cards."}
                  </div>
                ) : (
                  <div className="border-t border-border">
                    {tasks.map((task) => {
                      const busy = runningOverview === `${project.id}:${task.id}`;
                      return (
                        <div
                          key={task.id}
                          className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-2 last:border-b-0"
                        >
                          <Icon
                            name={overviewTaskIcon(task)}
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                          <Checkbox
                            checked={selectedKeys.has(batchCardKey(project.id, task.id))}
                            disabled={batchBusy !== null}
                            onCheckedChange={(checked) =>
                              toggleCardSelected(project.id, task.id, checked === true)
                            }
                            aria-label={`Select ${task.id}`}
                          />
                          <code className="shrink-0 font-mono text-[11px] text-muted-foreground">
                            {task.id}
                          </code>
                          <button
                            type="button"
                            className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            title={`Open ${task.id} on ${project.name}'s board`}
                            onClick={() => chooseProject(project.id, task.id)}
                          >
                            {task.title}
                          </button>
                          {task.legacyGroup ? (
                            <span
                              className="shrink-0 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                              title={task.groupName ?? "Legacy Goal/Run group"}
                            >
                              Legacy plan group
                            </span>
                          ) : null}
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {overviewTaskLabel(task)}
                          </span>
                          {task.ready ? (
                            <Button
                              type="button"
                              size="sm"
                              className="h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
                              disabled={runningOverview !== null || batchBusy !== null}
                              onClick={() => void runCardInProject(project.id, task.id)}
                            >
                              <Icon
                                name={busy ? "Loader" : "Play"}
                                aria-hidden
                                className={`size-3 ${busy ? "animate-spin" : ""}`}
                              />
                              {busy ? "Spawning…" : "Run"}
                            </Button>
                          ) : (
                            <>
                              {task.state === "doing" && task.threadId !== undefined ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
                                  aria-label={`Open the thread working on ${task.id}`}
                                  onClick={() => navigate.toThread(task.threadId!, { split: true })}
                                >
                                  <Icon name="MessageSquare" aria-hidden className="size-3" />
                                  Thread
                                </Button>
                              ) : null}
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 shrink-0 rounded-md px-2.5 text-xs"
                                onClick={() => chooseProject(project.id, task.id)}
                              >
                                {task.state === "review" ? "Review" : "Open"}
                              </Button>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })
            )}
          </>
        )}
      </div>
      </div>
      {selectedKeys.size > 0 ? (
        <div
          className="shrink-0 border-t border-border bg-card/95 px-3 py-2 shadow-[0_-1px_0_rgba(0,0,0,0.02)] md:px-4"
          role="region"
          aria-label="Batch actions"
        >
          <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium tabular-nums text-foreground">
              {selectedKeys.size} selected
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              disabled={batchBusy !== null || visibleKeys.size === 0}
              onClick={() => setSelectedKeys(new Set(visibleKeys))}
            >
              Select all visible
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              disabled={batchBusy !== null}
              onClick={() => setSelectedKeys(new Set())}
            >
              Clear
            </Button>
            <span aria-hidden className="mx-1 hidden h-4 w-px bg-border sm:block" />
            {([
              { action: "approve", label: "Approve", icon: "Check", busy: "Approving…" },
              { action: "run", label: "Run", icon: "Play", busy: "Running…" },
              { action: "complete", label: "Mark done", icon: "Check", busy: "Marking…" },
              { action: "pause", label: "Pause", icon: "Pause", busy: "Pausing…" },
              { action: "stop", label: "Stop", icon: "Square", busy: "Stopping…" },
              { action: "delete", label: "Delete", icon: "Trash2", busy: "Deleting…" },
            ] as const).map((item) => {
              const eligible = eligibleBatchCards(selectedCards, item.action);
              const skipped = selectedCards.length - eligible.length;
              const title =
                eligible.length === 0
                  ? `None of the ${selectedCards.length} selected card${selectedCards.length === 1 ? "" : "s"} ${selectedCards.length === 1 ? "is" : "are"} eligible for ${item.label}.`
                  : `${eligible.length} of ${selectedCards.length} selected eligible${skipped > 0 ? `; ${skipped} skipped` : ""}.`;
              return (
                <span key={item.action} title={title} className="inline-flex">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={`h-7 gap-1 rounded-md px-2.5 text-xs ${item.action === "delete" ? "text-destructive hover:bg-destructive/10 hover:text-destructive" : ""}`}
                    disabled={batchBusy !== null || eligible.length === 0}
                    onClick={() => requestBatchAction(item.action)}
                  >
                    <Icon
                      name={batchBusy === item.action ? "Loader" : item.icon}
                      aria-hidden
                      className={`size-3.5 ${batchBusy === item.action ? "animate-spin" : ""}`}
                    />
                    {batchBusy === item.action ? item.busy : `${item.label} ${eligible.length}`}
                  </Button>
                </span>
              );
            })}
            <span
              title={chainDisabledReason ?? "Run the selected ready cards as a chain Goal"}
              className="inline-flex"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 rounded-md px-2.5 text-xs"
                disabled={batchBusy !== null || chainProject === null}
                onClick={() => {
                  if (chainProject !== null) {
                    openChainDialog(chainProject, selectedCards.map((card) => card.taskId));
                  }
                }}
              >
                <Icon name="ArrowRight" aria-hidden className="size-3.5" />
                Run chain as Goal
              </Button>
            </span>
          </div>
        </div>
      ) : null}
      <ApproveProposalsDialog
        open={approveDialogOpen}
        onOpenChange={setApproveDialogOpen}
        proposals={proposalItems}
        busy={approvingBatch}
        onConfirm={(selected) => void approveProposals(selected)}
      />
      <BatchConfirmDialog
        dialog={batchDialog}
        onOpenChange={(open) => {
          if (!open) setBatchDialog(null);
        }}
        onConfirm={confirmBatchDialog}
      />
      <ChainAdoptDialog
        projectId={chainDialog?.projectId ?? ""}
        {...(chainDialog === null ? {} : { projectName: chainDialog.projectName })}
        open={chainDialog !== null}
        onOpenChange={(open) => {
          if (!open) setChainDialog(null);
        }}
        roots={chainDialog?.roots ?? []}
        initialRootIds={chainDialog?.initialRootIds ?? NO_CHAIN_ROOTS}
        onAdopted={() => {
          setSelectedKeys(new Set());
          void refresh(kanvas.projectId);
        }}
      />
      <GoalsHistoryDialog
        projectId={goalsProject?.projectId ?? ""}
        open={goalsProject !== null}
        onOpenChange={(open) => {
          if (!open) setGoalsProject(null);
        }}
        onChanged={() => void refresh(kanvas.projectId)}
        onOpenBoard={(taskId) => {
          if (goalsProject !== null) {
            chooseProject(goalsProject.projectId, taskId, "board");
          }
        }}
        onOpenPlan={(goalId) => {
          if (goalsProject === null) return;
          const projectId = goalsProject.projectId;
          if (goalSurface !== null && goal.goal?.projectId === projectId) {
            goalSurface.openPlanDialog(goalId);
            return;
          }
          pendingGoalId.current = goalId;
          pendingPlanGoalId.current = goalId;
          chooseProject(projectId, undefined, "board");
        }}
      />
      <Dialog
        open={citationNeed !== null}
        onOpenChange={(open) => {
          if (!open && !citationBusy) setCitationNeed(null);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{citationNeed?.judged === true ? "Mark done with a citation" : "Mark card done"}</DialogTitle>
            <DialogDescription>
              {citationNeed?.judged === true
                ? "This card has judged criteria: the result needs the evidence you checked before it can be marked done."
                : "Add an optional comment citing the evidence you checked."}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 text-xs">
            {citationNeed !== null ? (
              <p className="text-muted-foreground">
                <span className="font-mono">{citationNeed.id}</span> {citationNeed.title}
              </p>
            ) : null}
            <Textarea
              rows={3}
              aria-label="Citation comment"
              value={citationText}
              onChange={(event) => setCitationText(event.target.value)}
              placeholder="Cite the evidence: file:line, command output or rationale"
              className="text-xs"
              autoFocus
            />
            {citationNeed?.judged === true ? (
              <p className="text-[11px] text-muted-foreground">
                Required: judged criteria need a citation; an uncited Accept is rejected by the
                server and a direct board Done is reverted.
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={citationBusy}
              onClick={() => setCitationNeed(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={
                citationBusy || (citationNeed?.judged === true && citationText.trim() === "")
              }
              onClick={() => void submitCitation()}
            >
              <Icon
                name={citationBusy ? "Loader" : "Check"}
                aria-hidden
                className={`size-3.5 ${citationBusy ? "animate-spin" : ""}`}
              />
              {citationBusy ? "Accepting…" : citationNeed?.judged === true ? "Accept with citation" : "Mark done"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function KanvasBoard({
  kanvas,
  goal,
  running,
}: {
  kanvas: KanvasState;
  goal: GoalState;
  running: RunningThreads;
}) {
  const {
    projects,
    projectsLoaded,
    projectId,
    view,
    focusTask,
    setFocusTask,
    proposed,
    initialized,
    boardPath,
    toolingOutdated,
    activeRun,
    initializing,
    loadError,
    refresh,
    approveTasks,
    initBoard,
  } = kanvas;
  const [approvingAll, setApprovingAll] = useState(false);
  const [approveDialogOpen, setApproveDialogOpen] = useState(false);

  if (projectId === ALL_PROJECTS) {
    if (view === "running") {
      return (
        <GoalLayer goal={goal} view={view}>
          <RunningPage threads={running} />
        </GoalLayer>
      );
    }
    return (
      <GoalLayer goal={goal} view={view}>
        <KanvasOverview kanvas={kanvas} goal={goal} />
      </GoalLayer>
    );
  }

  if (projectId === "") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <EmptyState
          icon={projectsLoaded ? "Folder" : "Loader"}
          iconMotion={projectsLoaded ? undefined : "spin"}
          message={
            !projectsLoaded
              ? "Loading projects…"
              : projects.length === 0
                ? "No projects available."
                : "Pick a project to open its Kanvas board."
          }
        />
      </div>
    );
  }

  if (view === "overview") {
    return (
      <GoalLayer goal={goal} view={view}>
        <KanvasOverview kanvas={kanvas} goal={goal} />
      </GoalLayer>
    );
  }

  if (view === "feed") {
    return (
      <GoalLayer goal={goal} view={view}>
        <FeedPage kanvas={kanvas} projectId={projectId} />
      </GoalLayer>
    );
  }

  if (view === "running") {
    return (
      <GoalLayer goal={goal} view={view}>
        <RunningPage threads={running} />
      </GoalLayer>
    );
  }

  if (loadError !== null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="grid max-w-md gap-3 rounded-xl border border-border bg-card p-4">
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
              onClick={() => void refresh(projectId)}
            >
              <Icon name="RotateCcw" aria-hidden className="size-3.5" />
              Try again
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (initialized === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <EmptyState icon="Loader" iconMotion="spin" message="Opening board…" />
      </div>
    );
  }

  if (!initialized) {
    const projectName = projects.find((project) => project.id === projectId)?.name ?? "this project";
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="grid w-full max-w-lg gap-4 rounded-xl border border-border bg-card p-5 shadow-xs">
          <div className="flex items-start gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-muted text-muted-foreground">
              <Icon name="Columns" aria-hidden className="size-4" />
            </span>
            <div className="grid gap-1">
              <h2 className="text-sm font-semibold text-foreground">Start a Kanvas board</h2>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Creates <code className="font-mono text-foreground">kanvas.json</code> for{" "}
                <span className="text-foreground">{projectName}</span> as an empty board, plus the
                Kanvas skill in <code className="font-mono text-foreground">.agents/skills/kanvas/</code>{" "}
                and <code className="font-mono text-foreground">.claude/skills/kanvas/</code> — the
                same setup as <code className="font-mono text-foreground">kanvas init</code>. The board
                and existing <code className="font-mono text-foreground">AGENTS.md</code> notes are
                preserved.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 rounded-lg px-3 text-xs"
              disabled={initializing}
              onClick={() => void initBoard()}
            >
              <Icon
                name={initializing ? "Loader" : "Plus"}
                aria-hidden
                className={`size-3.5 ${initializing ? "animate-spin" : ""}`}
              />
              {initializing ? "Creating board…" : "Create Kanvas board"}
            </Button>
            {boardPath !== "" ? (
              <code
                className="min-w-0 truncate font-mono text-xs text-muted-foreground"
                title={boardPath}
              >
                {boardPath}
              </code>
            ) : null}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Kanvas recommends committing <code className="font-mono text-foreground">kanvas.json</code>{" "}
            and <code className="font-mono text-foreground">.agents/</code> with the project: plain,
            stably formatted JSON means the board&apos;s history shows how the plan evolved.
          </p>
        </div>
      </div>
    );
  }

  const hash = focusTask === null ? "" : `#${encodeURIComponent(focusTask)}`;
  const projectName = projects.find((project) => project.id === projectId)?.name ?? projectId;
  const proposalItems: ApprovalProposal[] = proposed.map((task) => ({
    projectId,
    projectName,
    taskId: task.id,
    id: task.id,
    title: task.title,
    activeRun,
  }));
  const approveProposals = async (items: ApprovalProposal[]) => {
    if (approvingAll || items.length === 0) return;
    setApprovingAll(true);
    try {
      const approved = await approveTasks(
        projectId,
        items.map((task) => task.taskId),
      );
      if (approved > 0) {
        toast.success(`Approved ${approved} card${approved === 1 ? "" : "s"}`, {
          description: "Nothing runs by itself: an agent, Run card or Goal has to start them.",
        });
      }
      setApproveDialogOpen(false);
    } catch (cause) {
      toast.error("Could not approve the cards", { description: errorMessage(cause) });
    } finally {
      setApprovingAll(false);
    }
  };
  return (
    <>
      <GoalLayer goal={goal} view={view}>
        {toolingOutdated ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-amber-500/10 px-3 py-2 text-xs md:px-4">
            <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0 flex-1 text-foreground">
              Kanvas files are out of date. Update the CLI, skill rules and AGENTS.md.
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 rounded-md px-2.5 text-xs"
              disabled={initializing}
              onClick={() => void initBoard()}
            >
              <Icon
                name={initializing ? "Loader" : "RotateCcw"}
                aria-hidden
                className={`size-3.5 ${initializing ? "animate-spin" : ""}`}
              />
              {initializing ? "Updating…" : "Update Kanvas files"}
            </Button>
          </div>
        ) : null}
        {proposed.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-3 py-2 text-xs md:px-4">
          <Icon name="CircleQuestion" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-foreground">
            {proposed.length} card{proposed.length === 1 ? "" : "s"} awaiting your approval
            {proposed[0] !== undefined ? ` · ${proposed[0].id} ${proposed[0].title}` : ""}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 shrink-0 rounded-md px-2.5 text-xs"
            disabled={approvingAll}
            onClick={() => setFocusTask(proposed[0]?.id ?? null)}
          >
            Review first
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
            disabled={approvingAll}
            onClick={() => setApproveDialogOpen(true)}
          >
            <Icon name="Check" aria-hidden className="size-3.5" />
            Approve all ({proposed.length})
          </Button>
        </div>
      ) : null}
        <iframe
          key={`${projectId}:${focusTask ?? ""}`}
          title="Kanvas board"
          src={`${KANVAS_URL}?projectId=${encodeURIComponent(projectId)}${hash}`}
          className="min-h-0 w-full flex-1 border-0"
        />
      </GoalLayer>
      <ApproveProposalsDialog
        open={approveDialogOpen}
        onOpenChange={setApproveDialogOpen}
        proposals={proposalItems}
        busy={approvingAll}
        onConfirm={(selected) => void approveProposals(selected)}
      />
    </>
  );
}
