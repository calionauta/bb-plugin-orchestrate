import { useCallback, useEffect, useRef, useState } from "react";
import {
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import { MAX_DIGEST_CHARS, MAX_DIGEST_ENTRIES, type DigestEntry } from "@/lib/digest";
import { Badge } from "@/components/ui/badge";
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
import { GoalLayer, GoalsHistoryDialog, type GoalState } from "@/components/goal-ui";
import { requestOrchestrateSettingsTab } from "@/components/orchestrate-config";
import { FeedPage } from "@/components/feed-page";

const KANVAS_URL = "/api/v1/plugins/orchestrate/http/kanvas";
const PROJECT_KEY = "orchestrate:kanvas-project";
const ALL_PROJECTS = "__all_projects__";
type KanvasView = "overview" | "board" | "feed";

type KanvasTodoResult = {
  initialized: boolean;
  boardPath: string;
  tasks: { id: string; title: string; group?: string }[];
  proposed: { id: string; title: string }[];
  done: { id: string; title: string; group?: string }[];
};

type KanvasOverviewTask = {
  id: string;
  title: string;
  state: string;
  group?: string;
  kind?: string;
  ready: boolean;
  blocked: boolean;
};

type KanvasOverviewProject = {
  id: string;
  name: string;
  initialized: boolean;
  boardPath: string;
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
};

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

function storedProject(): string {
  try {
    return localStorage.getItem(PROJECT_KEY) ?? "";
  } catch {
    return "";
  }
}

export function useKanvas() {
  const rpc = useRpc<typeof rpcContract>();
  const context = useBbContext();
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [view, setViewState] = useState<KanvasView>("overview");
  const [cards, setCards] = useState<KanvasTodoResult["tasks"]>([]);
  const [proposed, setProposed] = useState<KanvasTodoResult["proposed"]>([]);
  const [done, setDone] = useState<KanvasTodoResult["done"]>([]);
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [boardPath, setBoardPath] = useState("");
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
  // Pending proposal a Needs you row asked to show in the Coordinator dialog.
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
      if (forProject === ALL_PROJECTS) {
        await refreshOverview(ALL_PROJECTS);
        return;
      }
      if (forProject === "" || forProject !== projectRef.current) return;
      if (view === "overview") {
        await refreshOverview(forProject);
        return;
      }
      if (view === "feed") return;
      try {
        const result = await rpc.call("kanvas_todo", { projectId: forProject });
        if (forProject !== projectRef.current) return;
        setCards(result.tasks);
        setProposed(result.proposed);
        setDone(result.done ?? []);
        setInitialized(result.initialized);
        setBoardPath(result.boardPath);
        setLoadError(null);
        setSelected((previous) =>
          result.tasks.some((task) => task.id === previous) ? previous : (result.tasks[0]?.id ?? ""),
        );
      } catch (cause) {
        if (forProject !== projectRef.current) return;
        setCards([]);
        setProposed([]);
        setDone([]);
        setSelected("");
        setLoadError(errorMessage(cause));
      } finally {
        if (forProject === projectRef.current) setCardsLoaded(true);
      }
    },
    [refreshOverview, rpc, view],
  );

  useEffect(() => {
    void (async () => {
      try {
        const result = await rpc.call("kanvas_projects", null);
        setProjects(result.projects);
        const preferred = storedProject();
        const initial =
          preferred === ALL_PROJECTS
            ? ALL_PROJECTS
            : (result.projects.find((project) => project.id === context.projectId)?.id ??
              result.projects.find((project) => project.id === preferred)?.id ??
              result.projects[0]?.id);
        if (initial !== undefined) {
          projectRef.current = initial;
          setProjectId(initial);
        }
      } catch (cause) {
        setLoadError(errorMessage(cause));
      } finally {
        setProjectsLoaded(true);
      }
    })();
  }, [context.projectId, rpc]);

  useEffect(() => {
    if (projectId === "") return;
    if (projectId === ALL_PROJECTS) {
      setOverviewLoaded(false);
      void refreshOverview(ALL_PROJECTS);
      return;
    }
    if (view === "overview") setOverviewLoaded(false);
    else setCardsLoaded(false);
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
        next === ALL_PROJECTS ? "overview" : (targetView ?? (taskId !== null ? "board" : view));
      projectRef.current = next;
      try {
        localStorage.setItem(PROJECT_KEY, next);
      } catch {
        // localStorage can be unavailable in a sandboxed frame.
      }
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
      toast.success(result.created ? "Kanvas board created" : "Kanvas board already existed", {
        description:
          result.agentsHint !== null
            ? `Add to AGENTS.md: ${result.agentsHint}`
            : result.agentsCreated
              ? "Created kanvas.json, the Kanvas skill and AGENTS.md. Commit them with the project."
              : "Installed the Kanvas skill. Commit kanvas.json and .agents/ with the project.",
      });
      await refresh(projectId);
    } catch (cause) {
      toast.error("Could not create the Kanvas board", { description: errorMessage(cause) });
    } finally {
      setInitializing(false);
    }
  }, [initializing, projectId, refresh, rpc]);

  return {
    projects,
    projectsLoaded,
    projectId,
    projectRef,
    view,
    cards,
    proposed,
    done,
    cardsLoaded,
    initialized,
    boardPath,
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

const COORDINATOR_HINTS = [
  {
    label: "Status & next steps",
    message: "Review the current status and propose the next steps.",
  },
  {
    label: "Turn feedback into cards",
    message: "Turn this feedback into proposed cards for approval:\n",
  },
  {
    label: "Blocked work",
    message: "Review what is blocked and propose how to unblock it.",
  },
] as const;

type CoordinatorStateView = {
  thread: {
    threadId: string;
    role: string;
    providerId: string;
    model: string;
    reasoningLevel: string;
    updatedAt: number;
    lastMessage: string;
    usable: boolean;
  } | null;
  proposals: {
    id: string;
    kind: "goal" | "card";
    title: string;
    objective: string | null;
    doneWhen: string | null;
    limits: string | null;
    planInput: string | null;
    text: string | null;
    taskKind: string | null;
    deps: string[] | null;
    threadId: string | null;
    createdAt: number;
  }[];
  checkins: {
    automationId: string;
    name: string;
    cron: string;
    timezone: string;
    message: string;
    createdAt: number;
    autoCreateGoals: boolean;
    autoApprovePlan: boolean;
    autonomy: CoordinatorRunAutonomy;
  }[];
  setup: {
    coordinatorBound: boolean;
    planBound: boolean;
    taskKinds: string[];
    unboundTaskKinds: string[];
    unboundTaskRoutes: { kind: string; stage: string }[];
  };
};

type CoordinatorRunAutonomy = "auto" | "supervised";

type CheckinDraft = {
  automationId: string | null;
  name: string;
  cron: string;
  timezone: string;
  message: string;
  autoCreateGoals: boolean;
  autoApprovePlan: boolean;
  autonomy: CoordinatorRunAutonomy;
};

const SETUP_BADGE = {
  ok: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warn: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  danger: "border-destructive/30 bg-destructive/10 text-destructive",
  muted: "border-border bg-muted/50 text-muted-foreground",
} as const;

const CHECKIN_DAILY_CRON = "0 9 * * *";
const CHECKIN_DEFAULT_NAME = "Coordinator check-in";
const CHECKIN_DEFAULT_MESSAGE = "Review the project status and propose the next steps.";
const CHECKIN_MAX_COUNT = 10;

function checkinScript(
  projectId: string,
  message: string,
  policy: { autoCreateGoals: boolean; autoApprovePlan: boolean; autonomy: CoordinatorRunAutonomy },
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const base = `bb orchestrate coordinator --project ${quote(projectId)} --message ${quote(message)}`;
  if (!policy.autoCreateGoals) return base;
  const flags = [
    "--autoCreateGoals",
    ...(policy.autoApprovePlan ? ["--autoApprovePlan"] : []),
    "--autonomy",
    policy.autonomy,
  ];
  return `${base} ${flags.join(" ")}`;
}

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function describeCron(cron: string): string {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return cron;
  const [minute, hour, day, month, weekday] = fields;
  if (minute === "0" && /^\d+$/.test(hour) && day === "*" && month === "*") {
    const time = `${hour.padStart(2, "0")}:00`;
    if (weekday === "*") return `daily at ${time}`;
    if (weekday === "1-5") return `weekdays at ${time}`;
  }
  return cron;
}

function cronIssue(cron: string): string | null {
  const text = cron.trim().replace(/\s+/g, " ");
  if (text === "" || text.length > 100) return "Cron expression must be 1..100 characters.";
  if (text.split(" ").length !== 5) {
    return "Cron expression must have 5 fields (minute hour day month weekday).";
  }
  return null;
}

function timezoneIsValid(value: string): boolean {
  const timezone = value.trim();
  if (timezone === "" || timezone.length > 100) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function RefreshBoardButton({ kanvas }: { kanvas: KanvasState }) {
  const { projectId, refresh } = kanvas;
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className="size-8 rounded-lg"
      aria-label="Refresh"
      disabled={projectId === ""}
      onClick={() => void refresh(projectId)}
    >
      <Icon name="RotateCcw" aria-hidden className="size-4" />
    </Button>
  );
}

export function KanvasScope({ kanvas }: { kanvas: KanvasState }) {
  const { projects, projectsLoaded, projectId, view, setView, chooseProject } = kanvas;
  const all = projectId === ALL_PROJECTS;
  return (
    <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
      {!all && projectId !== "" ? (
        <div
          role="group"
          aria-label="Kanvas view"
          className="inline-flex h-8 items-center rounded-lg border border-border bg-muted/40 p-0.5"
        >
          <button
            type="button"
            aria-pressed={view === "overview"}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              view === "overview"
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setView("overview")}
          >
            <Icon name="LayoutList" aria-hidden className="size-3.5" />
            Overview
          </button>
          <button
            type="button"
            aria-pressed={view === "board"}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              view === "board"
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setView("board")}
          >
            <Icon name="Columns" aria-hidden className="size-3.5" />
            Board
          </button>
          <button
            type="button"
            aria-pressed={view === "feed"}
            className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              view === "feed"
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setView("feed")}
          >
            <Icon name="Clock" aria-hidden className="size-3.5" />
            Feed
          </button>
        </div>
      ) : null}
      <Select value={projectId} onValueChange={(next) => chooseProject(next)}>
        <SelectTrigger aria-label="Project scope" className="h-8 w-[190px] gap-1.5 rounded-lg text-xs">
          <Icon
            name={all ? "LayoutList" : "Folder"}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <SelectValue
            placeholder={
              projectsLoaded
                ? projects.length === 0
                  ? "No projects"
                  : "Select project"
                : "Loading projects…"
            }
          />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL_PROJECTS} className="text-xs">
            All projects
          </SelectItem>
          <SelectSeparator />
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id} className="text-xs">
              {project.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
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
    projects,
    projectId,
    projectRef,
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
  const all = projectId === ALL_PROJECTS;
  const overviewMode = !all && projectId !== "" && view === "overview";
  const scopedProject = overviewMode
    ? overview.find((project) => project.id === projectId)
    : undefined;
  const showProjectActions = overviewMode
    ? scopedProject !== undefined && scopedProject.initialized && scopedProject.error === null
    : projectId !== "" && loadError === null && initialized === true;
  const openTeamSettings = () => {
    setCoordOpen(false);
    setCoordSetupOpen(false);
    requestOrchestrateSettingsTab("team");
    navigate.experimental_toSettings();
  };
  const [coordOpen, setCoordOpen] = useState(false);
  const [coordSetupOpen, setCoordSetupOpen] = useState(false);
  const [coordMessage, setCoordMessage] = useState("");
  const [coordBusy, setCoordBusy] = useState(false);
  const [coordChecking, setCoordChecking] = useState(false);
  const [coordStatus, setCoordStatus] = useState<"unknown" | "ready" | "unbound">("unknown");
  const [coordState, setCoordState] = useState<CoordinatorStateView | null>(null);
  const [proposalBusy, setProposalBusy] = useState<string | null>(null);
  const [proposalAutonomy, setProposalAutonomy] = useState<Record<string, CoordinatorRunAutonomy>>({});
  const [checkinBusy, setCheckinBusy] = useState(false);
  const [checkinDraft, setCheckinDraft] = useState<CheckinDraft | null>(null);
  const [checkinRemoveId, setCheckinRemoveId] = useState<string | null>(null);
  const timezone = browserTimezone();
  const rpc = useRpc<typeof rpcContract>();

  const loadCoordinator = useCallback(
    async (forProject: string) => {
      if (forProject === "" || forProject === ALL_PROJECTS) return;
      try {
        const state = await rpc.call("coordinator_state", { projectId: forProject });
        if (projectRef.current !== forProject) return;
        setCoordState(state);
      } catch {
        if (projectRef.current === forProject) setCoordState(null);
      }
    },
    [projectRef, rpc],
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
    setCoordMessage("");
    setProposalAutonomy({});
    setCheckinDraft(null);
    setCheckinRemoveId(null);
    setCoordRequest((current) =>
      current !== null && current.projectId !== projectId ? null : current,
    );
    if (projectId !== "" && projectId !== ALL_PROJECTS) void loadCoordinator(projectId);
  }, [loadCoordinator, projectId]);

  useEffect(() => {
    const request = coordRequest;
    if (request === null || projectId !== request.projectId || coordState === null) return;
    if (!coordState.proposals.some((proposal) => proposal.id === request.id)) return;
    setCoordRequest(null);
    setCoordOpen(true);
  }, [coordRequest, coordState, projectId, setCoordRequest]);

  useRealtime(
    "orchestrate-changed",
    useCallback(() => {
      if (projectId !== "" && projectId !== ALL_PROJECTS) void loadCoordinator(projectId);
    }, [loadCoordinator, projectId]),
  );

  const openCoordinator = async () => {
    if (projectId === "" || all || coordChecking) return;
    setCoordChecking(true);
    try {
      const ready = await coordinatorReady();
      if (projectRef.current !== projectId) return;
      setCoordStatus(ready ? "ready" : "unbound");
      void loadCoordinator(projectId);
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
    if (projectId === "" || all) return;
    setDigestLoading(true);
    try {
      const result = await rpc.call("digest_get", { projectId });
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
    if (projectId === "" || all || digestBusy) return;
    setDigestBusy(true);
    try {
      const result = await rpc.call("digest_clear", { projectId });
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
  const coordThread = coordState?.thread ?? null;
  const coordProposals = coordState?.proposals ?? [];
  const coordCheckins = coordState?.checkins ?? [];

  const startCoordinator = async () => {
    const message = coordMessage.trim();
    if (projectId === "" || all || message === "" || coordBusy) return;
    setCoordBusy(true);
    try {
      const result = await rpc.call("coordinator", { message, projectId });
      toast.success(
        result.reused
          ? "Coordinator thread resumed"
          : result.replacedStale
            ? "New coordinator thread started"
            : "Coordinator thread started",
        {
          description: result.reused
            ? undefined
            : result.replacedStale
              ? "The previous thread was archived or gone."
              : "It will propose work for your approval.",
        },
      );
      setCoordOpen(false);
      setCoordMessage("");
      void loadCoordinator(projectId);
      navigate.toThread(result.threadId, { split: true });
    } catch (cause) {
      toast.error("Could not start the coordinator", { description: errorMessage(cause) });
    } finally {
      setCoordBusy(false);
    }
  };

  const decideProposal = async (
    id: string,
    action: "approve" | "dismiss",
    autonomy?: CoordinatorRunAutonomy,
  ) => {
    if (projectId === "" || all || proposalBusy !== null) return;
    setProposalBusy(id);
    try {
      const result = await rpc.call("coordinator_proposal_decide", {
        projectId,
        id,
        action,
        ...(autonomy === undefined ? {} : { autonomy }),
      });
      if (action === "dismiss") {
        toast.success("Proposal dismissed");
      } else if (result.goalId !== null) {
        toast.success("Goal created", {
          description: "The planner is drafting a plan; approve it in the Goal bar to start work.",
        });
      } else if (result.card !== null) {
        toast.success(`Card ${result.card.id} proposed`, {
          description: `${result.card.title} · accept it on the board to make it runnable.`,
        });
      } else {
        toast.success("Proposal approved", { description: "That card was already on the board." });
      }
      await loadCoordinator(projectId);
      await refresh(projectId);
    } catch (cause) {
      toast.error("Could not update the proposal", { description: errorMessage(cause) });
    } finally {
      setProposalBusy(null);
    }
  };

  const openNewCheckin = () => {
    if (coordCheckins.length >= CHECKIN_MAX_COUNT) return;
    setCheckinRemoveId(null);
    const used = new Set(coordCheckins.map((item) => item.name.toLowerCase()));
    let name = CHECKIN_DEFAULT_NAME;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) {
      name = `${CHECKIN_DEFAULT_NAME} ${n}`;
    }
    setCheckinDraft({
      automationId: null,
      name,
      cron: CHECKIN_DAILY_CRON,
      timezone,
      message: CHECKIN_DEFAULT_MESSAGE,
      autoCreateGoals: false,
      autoApprovePlan: false,
      autonomy: "auto",
    });
  };

  const editCheckin = (checkin: CoordinatorStateView["checkins"][number]) => {
    setCheckinRemoveId(null);
    setCheckinDraft({
      automationId: checkin.automationId,
      name: checkin.name,
      cron: checkin.cron,
      timezone: checkin.timezone,
      message: checkin.message,
      autoCreateGoals: checkin.autoCreateGoals,
      autoApprovePlan: checkin.autoApprovePlan,
      autonomy: checkin.autonomy,
    });
  };

  const saveCheckin = async () => {
    const draft = checkinDraft;
    if (projectId === "" || all || checkinBusy || draft === null) return;
    setCheckinBusy(true);
    try {
      const payload = {
        projectId,
        name: draft.name,
        cron: draft.cron,
        timezone: draft.timezone,
        message: draft.message,
        autoCreateGoals: draft.autoCreateGoals,
        autoApprovePlan: draft.autoApprovePlan,
        autonomy: draft.autonomy,
      };
      if (draft.automationId !== null) {
        await rpc.call("coordinator_checkin_update", {
          ...payload,
          automationId: draft.automationId,
        });
        toast.success("Check-in updated", {
          description: `${draft.name} · ${describeCron(draft.cron)} (${draft.timezone})`,
        });
      } else {
        await rpc.call("coordinator_checkin_create", payload);
        toast.success("Check-in scheduled", {
          description: `${draft.name} · ${describeCron(draft.cron)} (${draft.timezone})`,
        });
      }
      setCheckinDraft(null);
      await loadCoordinator(projectId);
    } catch (cause) {
      toast.error("Could not save the check-in", { description: errorMessage(cause) });
      await loadCoordinator(projectId);
    } finally {
      setCheckinBusy(false);
    }
  };

  const removeCheckin = async (automationId: string) => {
    if (projectId === "" || all || checkinBusy) return;
    setCheckinBusy(true);
    setCheckinRemoveId(null);
    try {
      await rpc.call("coordinator_checkin_delete", { projectId, automationId });
      toast.success("Check-in automation removed");
      setCheckinDraft((current) =>
        current !== null && current.automationId === automationId ? null : current,
      );
      await loadCoordinator(projectId);
    } catch (cause) {
      toast.error("Could not remove the check-in", { description: errorMessage(cause) });
      await loadCoordinator(projectId);
    } finally {
      setCheckinBusy(false);
    }
  };

  const checkinCronIssue = checkinDraft === null ? null : cronIssue(checkinDraft.cron);
  const checkinTimezoneOk = checkinDraft === null || timezoneIsValid(checkinDraft.timezone);
  const coordSetup = coordState?.setup ?? null;
  const setupIssueCount =
    coordSetup === null
      ? 0
      : Number(!coordSetup.coordinatorBound) +
        Number(!coordSetup.planBound) +
        Number(coordSetup.unboundTaskKinds.length > 0);
  const setupState =
    coordSetup === null
      ? { label: "Loading…", className: SETUP_BADGE.muted }
      : !coordSetup.coordinatorBound
        ? { label: "Blocked", className: SETUP_BADGE.danger }
        : setupIssueCount > 0
          ? { label: "Limited", className: SETUP_BADGE.warn }
          : { label: "Ready", className: SETUP_BADGE.ok };
  const activeGoal =
    goal.loaded && goal.goal !== null && !GOAL_TERMINAL_STATUSES.has(goal.goal.status)
      ? goal.goal
      : null;

  return (
    <>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 border-t border-border/70 pt-1.5">
        {all ? (
          <>
            <span className="min-w-0 text-xs text-muted-foreground">
              Overview across {projects.length} project{projects.length === 1 ? "" : "s"} · open a
              project to edit its board.
            </span>
            <div className="ml-auto flex items-center">
              <RefreshBoardButton kanvas={kanvas} />
            </div>
          </>
        ) : showProjectActions ? (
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
                  const threadId =
                    activeGoal.status === "planning" &&
                    planner !== null &&
                    planner !== "" &&
                    !planner.startsWith("starting:")
                      ? planner
                      : activeGoal.currentWorkerThreadId;
                  if (typeof threadId === "string" && threadId !== "") {
                    navigate.toThread(threadId, { split: true });
                    return;
                  }
                  const bar = document.getElementById("orchestrate-goal-bar");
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

      <Dialog
        open={coordOpen}
        onOpenChange={(next) => {
          if (!coordBusy) {
            setCoordOpen(next);
            if (!next) {
              setCheckinDraft(null);
              setCheckinRemoveId(null);
            }
          }
        }}
      >
        <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Project coordinator</DialogTitle>
            <DialogDescription>
              Proposes Goals and cards from this project&apos;s current state. You approve or
              dismiss them here, unless a check-in opts into an automation policy.
            </DialogDescription>
          </DialogHeader>
          {coordState !== null && coordProposals.length > 0 ? (
            <div className="grid gap-1.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                Awaiting your approval ({coordProposals.length})
              </p>
              {coordProposals.map((proposal) => (
                <div
                  key={proposal.id}
                  className="rounded-lg border border-border bg-muted/20 px-2.5 py-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase text-muted-foreground">
                          {proposal.kind === "goal" ? "Goal" : "Card"}
                        </span>
                        {proposal.taskKind !== null ? (
                          <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {proposal.taskKind}
                          </span>
                        ) : null}
                        <span className="break-words">{proposal.title}</span>
                      </p>
                      {proposal.kind === "goal" &&
                      proposal.objective !== null &&
                      proposal.objective !== proposal.title ? (
                        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
                          {proposal.objective}
                        </p>
                      ) : null}
                      {proposal.kind === "goal" && proposal.doneWhen !== null ? (
                        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-foreground">
                          <span className="text-muted-foreground">Done when:</span>{" "}
                          {proposal.doneWhen}
                        </p>
                      ) : null}
                      {proposal.kind === "goal" && proposal.limits !== null ? (
                        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-foreground">
                          <span className="text-muted-foreground">Limits:</span> {proposal.limits}
                        </p>
                      ) : null}
                      {proposal.kind === "goal" &&
                      proposal.planInput !== null &&
                      proposal.planInput !== "" ? (
                        <details className="mt-1 text-[11px]">
                          <summary className="cursor-pointer select-none text-muted-foreground">
                            Starting material ({proposal.planInput.length} chars)
                          </summary>
                          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-background/70 p-1.5 font-mono text-[10px] text-foreground">
                            {proposal.planInput}
                          </pre>
                        </details>
                      ) : null}
                      {proposal.kind === "card" && proposal.text !== null ? (
                        <p className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
                          {proposal.text}
                        </p>
                      ) : null}
                      {proposal.kind === "card" && proposal.deps !== null && proposal.deps.length > 0 ? (
                        <p className="mt-1 text-[11px] text-foreground">
                          <span className="text-muted-foreground">Waits for:</span>{" "}
                          {proposal.deps.join(", ")}
                        </p>
                      ) : null}
                      {proposal.kind === "goal" && coordSetup?.planBound === false ? (
                        <p className="mt-1 text-[11px] leading-4 text-destructive">
                          Plan stage is unbound — bind it before approving this Goal.
                        </p>
                      ) : null}
                    </div>
                    <div className="grid shrink-0 justify-items-end gap-1.5">
                      {proposal.kind === "goal" ? (
                        <label className="grid gap-1 text-[11px] text-muted-foreground">
                          Card acceptance
                          <select
                            value={proposalAutonomy[proposal.id] ?? "auto"}
                            onChange={(event) =>
                              setProposalAutonomy((current) => ({
                                ...current,
                                [proposal.id]: event.target.value as CoordinatorRunAutonomy,
                              }))
                            }
                            aria-label={`Card acceptance for ${proposal.title}`}
                            className="h-8 max-w-[210px] rounded-md border border-input bg-background px-2 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={
                              proposalBusy !== null || coordSetup?.planBound === false
                            }
                          >
                            <option value="auto">Auto-accept verified cards</option>
                            <option value="supervised">Wait for my acceptance</option>
                          </select>
                        </label>
                      ) : null}
                      <div className="flex gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[11px]"
                          disabled={proposalBusy !== null}
                          onClick={() => void decideProposal(proposal.id, "dismiss")}
                        >
                          Dismiss
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          className="h-7 px-2 text-[11px]"
                          disabled={
                            proposalBusy !== null ||
                            (proposal.kind === "goal" && coordSetup?.planBound === false)
                          }
                          onClick={() =>
                            void decideProposal(
                              proposal.id,
                              "approve",
                              proposal.kind === "goal"
                                ? (proposalAutonomy[proposal.id] ?? "auto")
                                : undefined,
                            )
                          }
                        >
                          Approve
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {coordThread !== null ? (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
              <div className="min-w-0">
                <p className="line-clamp-2 break-words text-[11px] text-muted-foreground">
                  {coordThread.lastMessage !== ""
                    ? `Last sent: ${coordThread.lastMessage}`
                    : "No message sent to this thread yet."}
                </p>
                {!coordThread.usable ? (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    The stored thread is archived or gone; sending starts a new one.
                  </p>
                ) : null}
              </div>
              {coordThread.usable ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 px-2 text-[11px]"
                  onClick={() => {
                    setCoordOpen(false);
                    setCheckinDraft(null);
                    setCheckinRemoveId(null);
                    navigate.toThread(coordThread.threadId, { split: true });
                  }}
                >
                  Open thread
                </Button>
              ) : null}
            </div>
          ) : null}
          {coordSetup?.planBound === false ? (
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/35 bg-amber-500/[0.08] px-3 py-2.5 text-xs">
              <Icon
                name="AlertTriangle"
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <div className="min-w-0 flex-1 space-y-1 leading-5">
                <p className="text-[13px] font-medium text-foreground">Plan stage is not bound</p>
                <p className="text-muted-foreground">
                  <span className="font-medium text-foreground">Still works:</span> coordinator
                  chat and card proposals.
                </p>
                <p className="text-muted-foreground">
                  <span className="font-medium text-foreground">Needs Plan:</span> approving Goal
                  proposals and auto-create Goal check-ins.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 px-2.5 text-xs"
                onClick={() => {
                  setCoordOpen(false);
                  onOpenFlow("plan");
                }}
              >
                Open Plan
              </Button>
            </div>
          ) : null}
          {coordSetup !== null && coordSetup.unboundTaskKinds.length > 0 ? (
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/35 bg-amber-500/[0.08] px-3 py-2.5 text-xs">
              <Icon
                name="AlertTriangle"
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <div className="min-w-0 flex-1 space-y-1 leading-5">
                <p className="text-[13px] font-medium text-foreground">
                  Task routes need a stage binding
                </p>
                <p className="text-muted-foreground">
                  <span className="font-medium text-foreground">Still works:</span> coordinator chat
                  and routes whose stages are bound.
                </p>
                <p className="text-muted-foreground">
                  <span className="font-medium text-foreground">Blocked:</span>{" "}
                  {coordSetup.unboundTaskRoutes.length > 0
                    ? coordSetup.unboundTaskRoutes
                        .map((route) => `${route.kind} → ${route.stage}`)
                        .join(", ")
                    : coordSetup.unboundTaskKinds.join(", ")}{" "}
                  — cards with these kinds cannot run until the stage is bound.
                </p>
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {coordSetup.unboundTaskRoutes.length > 0 ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 px-2.5 text-xs"
                      onClick={() => {
                        setCoordOpen(false);
                        onOpenFlow(coordSetup.unboundTaskRoutes[0]?.stage);
                      }}
                    >
                      Open {coordSetup.unboundTaskRoutes[0]?.stage}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 px-2.5 text-xs"
                    onClick={openTeamSettings}
                  >
                    Team settings
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
          <details className="group rounded-xl border border-border/80 bg-muted/15 px-3 py-2.5 text-xs">
            <summary className="flex list-none cursor-pointer select-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                <Icon
                  name="ChevronDown"
                  aria-hidden
                  className="size-4 shrink-0 -rotate-90 text-muted-foreground transition-transform group-open:rotate-0"
                />
                Setup &amp; help
              </span>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${setupState.className}`}
              >
                {setupState.label}
              </span>
            </summary>
            <div className="mt-3 grid gap-3.5">
              <div>
                <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Setup status
                </p>
                <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/70 bg-background/60">
                  <div className="flex items-start gap-2.5 px-3 py-2.5">
                    <Icon
                      name={coordSetup?.coordinatorBound ? "CircleCheck" : "AlertTriangle"}
                      aria-hidden
                      className={
                        coordSetup === null
                          ? "mt-0.5 size-4 shrink-0 text-muted-foreground"
                          : coordSetup.coordinatorBound
                            ? "mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                            : "mt-0.5 size-4 shrink-0 text-destructive"
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium leading-5 text-foreground">
                        Coordinator stage
                      </p>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                        {coordSetup === null
                          ? "Checking…"
                          : coordSetup.coordinatorBound
                            ? "Bound — starts coordinator threads and messages."
                            : "Not bound — required before the coordinator can start."}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      {coordSetup === null ? null : (
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
                            coordSetup.coordinatorBound
                              ? SETUP_BADGE.ok
                              : SETUP_BADGE.danger
                          }`}
                        >
                          {coordSetup.coordinatorBound ? "Bound" : "Required"}
                        </span>
                      )}
                      {coordSetup !== null && !coordSetup.coordinatorBound ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-[11px]"
                          onClick={() => {
                            setCoordOpen(false);
                            onOpenFlow("coordinator");
                          }}
                        >
                          Open Coordination
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex items-start gap-2.5 px-3 py-2.5">
                    <Icon
                      name={coordSetup?.planBound ? "CircleCheck" : "AlertTriangle"}
                      aria-hidden
                      className={
                        coordSetup === null
                          ? "mt-0.5 size-4 shrink-0 text-muted-foreground"
                          : coordSetup.planBound
                            ? "mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                            : "mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium leading-5 text-foreground">
                        Plan stage
                      </p>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                        {coordSetup === null
                          ? "Checking…"
                          : coordSetup.planBound
                            ? "Bound — runs the planner for approved and auto-created Goals."
                            : "Not bound — chat and card proposals still work; Goal approval is paused."}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      {coordSetup === null ? null : (
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
                            coordSetup.planBound ? SETUP_BADGE.ok : SETUP_BADGE.warn
                          }`}
                        >
                          {coordSetup.planBound ? "Bound" : "Needed for Goals"}
                        </span>
                      )}
                      {coordSetup !== null && !coordSetup.planBound ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-[11px]"
                          onClick={() => {
                            setCoordOpen(false);
                            onOpenFlow("plan");
                          }}
                        >
                          Open Plan
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex items-start gap-2.5 px-3 py-2.5">
                    <Icon
                      name={
                        coordSetup !== null && coordSetup.unboundTaskKinds.length > 0
                          ? "AlertTriangle"
                          : coordSetup !== null && coordSetup.taskKinds.length === 0
                            ? "Info"
                            : "CircleCheck"
                      }
                      aria-hidden
                      className={
                        coordSetup !== null && coordSetup.unboundTaskKinds.length > 0
                          ? "mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                          : coordSetup !== null && coordSetup.taskKinds.length === 0
                            ? "mt-0.5 size-4 shrink-0 text-muted-foreground"
                            : "mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium leading-5 text-foreground">
                        Task kind routes
                      </p>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                        {coordSetup === null
                          ? "Checking…"
                          : coordSetup.unboundTaskKinds.length > 0
                            ? `${coordSetup.unboundTaskRoutes
                                .map((route) => `${route.kind} → ${route.stage}`)
                                .join(", ")} — stage unbound; these cards cannot run.`
                            : coordSetup.taskKinds.length === 0
                              ? "None configured (optional). Add a route in Team settings when cards need a specific stage."
                              : `${coordSetup.taskKinds.join(", ")} — routed to bound stages.`}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      {coordSetup === null ? null : (
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${
                            coordSetup.unboundTaskKinds.length > 0
                              ? SETUP_BADGE.warn
                              : coordSetup.taskKinds.length === 0
                                ? SETUP_BADGE.muted
                                : SETUP_BADGE.ok
                          }`}
                        >
                          {coordSetup.unboundTaskKinds.length > 0
                            ? "Needs binding"
                            : coordSetup.taskKinds.length === 0
                              ? "Optional"
                              : "Routed"}
                        </span>
                      )}
                      {coordSetup === null ? null : (
                        <div className="flex flex-col items-end gap-1">
                          {coordSetup.unboundTaskRoutes.length > 0 ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[11px]"
                              onClick={() => {
                                setCoordOpen(false);
                                onOpenFlow(coordSetup.unboundTaskRoutes[0]?.stage);
                              }}
                            >
                              Open {coordSetup.unboundTaskRoutes[0]?.stage}
                            </Button>
                          ) : null}
                          {coordSetup.unboundTaskKinds.length > 0 ||
                          coordSetup.taskKinds.length === 0 ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[11px]"
                              onClick={openTeamSettings}
                            >
                              Team settings
                            </Button>
                          ) : null}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
              <div>
                <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  How it works
                </p>
                <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-2.5 gap-y-2 text-xs leading-5">
                  <dt className="font-medium text-foreground">Thread</dt>
                  <dd className="text-muted-foreground">
                    One per project, reused with a fresh digest and state. An archived or missing
                    thread starts a new one.
                  </dd>
                  <dt className="font-medium text-foreground">Proposals</dt>
                  <dd className="text-muted-foreground">
                    The coordinator only proposes. Goals and cards wait above for your approval or
                    dismissal.
                  </dd>
                  <dt className="font-medium text-foreground">Automation</dt>
                  <dd className="text-muted-foreground">
                    A check-in policy can opt into auto-creating Goals, approving their first plan
                    and auto-accepting verified cards. Any gate left off waits for you.
                  </dd>
                </dl>
              </div>
            </div>
          </details>
          <div className="grid gap-2">
            <Textarea
              value={coordMessage}
              onChange={(event) => setCoordMessage(event.target.value)}
              placeholder="What should the coordinator do?"
              aria-label="Coordinator message"
              className="min-h-[96px] text-xs"
            />
            <div className="flex flex-wrap gap-1.5">
              {COORDINATOR_HINTS.map((hint) => (
                <button
                  key={hint.label}
                  type="button"
                  className="rounded-full border border-border bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setCoordMessage(hint.message)}
                >
                  {hint.label}
                </button>
              ))}
            </div>
          </div>
          <div className="grid gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <div className="flex items-center justify-between gap-2">
              <p className="font-medium text-foreground">
                Check-ins ({coordCheckins.length}/{CHECKIN_MAX_COUNT})
              </p>
              {checkinDraft === null ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1.5 px-2 text-xs"
                  disabled={
                    checkinBusy ||
                    coordState === null ||
                    coordCheckins.length >= CHECKIN_MAX_COUNT
                  }
                  onClick={openNewCheckin}
                >
                  <Icon name="Clock" aria-hidden className="size-3.5" />
                  Add check-in
                </Button>
              ) : null}
            </div>
            {coordCheckins.length >= CHECKIN_MAX_COUNT && checkinDraft === null ? (
              <p className="text-[11px] text-muted-foreground">
                Maximum {CHECKIN_MAX_COUNT} check-ins reached. Remove one to add another.
              </p>
            ) : null}
            {coordCheckins.length === 0 && checkinDraft === null ? (
              <p>
                No check-ins scheduled. A check-in is a BB automation that messages the coordinator
                with a fresh digest and current state on a schedule.
              </p>
            ) : null}
            {coordCheckins.map((checkin) => (
              <div
                key={checkin.automationId}
                className="rounded-md border border-border/70 bg-background/60 px-2.5 py-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="break-words text-xs font-medium text-foreground">{checkin.name}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {describeCron(checkin.cron)} ({checkin.timezone}) ·{" "}
                      <span className="font-mono">{checkin.cron}</span>
                    </p>
                    <p className="mt-1 break-words text-[11px] text-foreground">
                      <span className="text-muted-foreground">Prompt:</span> {checkin.message}
                    </p>
                    <p className="mt-1 break-words text-[11px] leading-4 text-muted-foreground">
                      Policy:{" "}
                      {checkin.autoCreateGoals
                        ? `auto-creates Goals · ${
                            checkin.autoApprovePlan
                              ? "first plan auto-approved"
                              : "plan waits for you"
                          } · ${
                            checkin.autonomy === "auto"
                              ? "auto-accepts command-verified cards"
                              : "cards wait for you"
                          }`
                        : "proposals wait for your approval"}
                      . Proposed cards always wait for approval.
                    </p>
                    <details className="mt-1 text-[11px]">
                      <summary className="cursor-pointer select-none text-muted-foreground">
                        Exact script
                      </summary>
                      <code className="mt-1 block break-all font-mono text-[10px] text-foreground">
                        {checkinScript(projectId, checkin.message, checkin)}
                      </code>
                    </details>
                  </div>
                  <div className="flex shrink-0 flex-col gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-[11px]"
                      disabled={checkinBusy}
                      onClick={() => editCheckin(checkin)}
                    >
                      Edit
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={
                        checkinRemoveId === checkin.automationId ? "destructive" : "ghost"
                      }
                      className="h-7 px-2 text-[11px]"
                      disabled={checkinBusy}
                      onClick={() => {
                        if (checkinRemoveId === checkin.automationId) {
                          void removeCheckin(checkin.automationId);
                        } else {
                          setCheckinRemoveId(checkin.automationId);
                        }
                      }}
                    >
                      {checkinRemoveId === checkin.automationId ? "Confirm" : "Remove"}
                    </Button>
                  </div>
                </div>
              </div>
            ))}
            {checkinDraft !== null ? (
              <div className="grid gap-2 rounded-md border border-border bg-background/60 p-2.5 text-[11px]">
                <p className="font-medium text-foreground">
                  {checkinDraft.automationId !== null ? "Edit check-in" : "New check-in"}
                </p>
                <label className="grid gap-1 text-muted-foreground">
                  Name
                  <Input
                    value={checkinDraft.name}
                    onChange={(event) =>
                      setCheckinDraft({ ...checkinDraft, name: event.target.value })
                    }
                    aria-label="Check-in name"
                    maxLength={120}
                    className="h-8 text-xs"
                  />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="grid gap-1 text-muted-foreground">
                    Schedule (cron)
                    <Input
                      value={checkinDraft.cron}
                      onChange={(event) =>
                        setCheckinDraft({ ...checkinDraft, cron: event.target.value })
                      }
                      aria-label="Check-in cron expression"
                      aria-invalid={checkinCronIssue !== null}
                      placeholder="0 9 * * *"
                      className="h-8 font-mono text-xs"
                    />
                  </label>
                  <label className="grid gap-1 text-muted-foreground">
                    Timezone
                    <Input
                      value={checkinDraft.timezone}
                      onChange={(event) =>
                        setCheckinDraft({ ...checkinDraft, timezone: event.target.value })
                      }
                      aria-label="Check-in timezone"
                      aria-invalid={!checkinTimezoneOk}
                      placeholder="Europe/Lisbon"
                      className="h-8 text-xs"
                    />
                  </label>
                </div>
                {checkinCronIssue !== null ? (
                  <p role="alert" className="text-[10px] text-destructive">
                    {checkinCronIssue}
                  </p>
                ) : (
                  <p className="text-[10px] text-muted-foreground">
                    Cron fields: minute hour day month weekday. Preview:{" "}
                    <span className="font-medium text-foreground">
                      {describeCron(checkinDraft.cron)}
                    </span>
                    . Common: <code className="font-mono">0 9 * * *</code> daily 09:00,{" "}
                    <code className="font-mono">0 9 * * 1-5</code> weekdays 09:00.
                  </p>
                )}
                {!checkinTimezoneOk ? (
                  <p role="alert" className="text-[10px] text-destructive">
                    Unknown timezone — use an IANA name such as Europe/Lisbon.
                  </p>
                ) : null}
                <label className="grid gap-1 text-muted-foreground">
                  Prompt (message sent to the coordinator)
                  <Textarea
                    value={checkinDraft.message}
                    onChange={(event) =>
                      setCheckinDraft({ ...checkinDraft, message: event.target.value })
                    }
                    aria-label="Check-in prompt"
                    maxLength={500}
                    className="min-h-[60px] text-xs"
                  />
                </label>
                <details className="rounded-lg border border-border/70 bg-muted/15 px-2.5 py-2 text-xs text-muted-foreground">
                  <summary className="cursor-pointer select-none">
                    <span className="font-medium text-foreground">Automation policy</span>
                    {" · "}
                    <span className="text-[11px]">
                      {checkinDraft.autoCreateGoals
                        ? `Goals auto-start${
                            checkinDraft.autoApprovePlan ? " · first plan auto-approved" : ""
                          }${
                            checkinDraft.autonomy === "auto"
                              ? " · verified cards auto-accepted"
                              : " · cards wait for you"
                          }`
                        : "manual approval"}
                    </span>
                  </summary>
                  <p className="mt-2 text-[11px] leading-5">
                    Applies only to Goals proposed by this check-in. Leave all off to approve
                    everything yourself.
                  </p>
                  <div className="mt-2 grid gap-2">
                    <label
                      className={`flex items-start gap-2.5 rounded-md border border-border/70 bg-background/60 px-2.5 py-2 ${
                        coordSetup?.planBound === false && !checkinDraft.autoCreateGoals
                          ? "opacity-55"
                          : ""
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 shrink-0 accent-foreground"
                        checked={checkinDraft.autoCreateGoals}
                        disabled={
                          coordSetup?.planBound === false && !checkinDraft.autoCreateGoals
                        }
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setCheckinDraft({
                            ...checkinDraft,
                            autoCreateGoals: checked,
                            autoApprovePlan: checked ? checkinDraft.autoApprovePlan : false,
                          });
                        }}
                      />
                      <span className="min-w-0">
                        <span
                          className={`block text-xs font-medium ${
                            coordSetup?.planBound === false && !checkinDraft.autoCreateGoals
                              ? "text-muted-foreground"
                              : "text-foreground"
                          }`}
                        >
                          1. Auto-create proposed Goals
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-5 text-muted-foreground">
                          Creates the Goal and starts its planner instead of waiting in the
                          approval queue. Proposed cards still wait for you.
                        </span>
                      </span>
                    </label>
                    <label
                      className={`flex items-start gap-2.5 rounded-md border border-border/70 bg-background/60 px-2.5 py-2 ${
                        checkinDraft.autoCreateGoals ? "" : "opacity-55"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 shrink-0 accent-foreground"
                        checked={checkinDraft.autoApprovePlan}
                        disabled={
                          !checkinDraft.autoCreateGoals || coordSetup?.planBound === false
                        }
                        onChange={(event) =>
                          setCheckinDraft({
                            ...checkinDraft,
                            autoApprovePlan: event.target.checked,
                          })
                        }
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-foreground">
                          2. Auto-approve the first plan
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-5 text-muted-foreground">
                          Skips plan approval so workers can start as soon as the planner saves its
                          first plan. Off = you approve the plan first.
                        </span>
                      </span>
                    </label>
                    <label
                      className={`flex items-start gap-2.5 rounded-md border border-border/70 bg-background/60 px-2.5 py-2 ${
                        checkinDraft.autoCreateGoals ? "" : "opacity-55"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 shrink-0 accent-foreground"
                        checked={checkinDraft.autonomy === "auto"}
                        disabled={
                          !checkinDraft.autoCreateGoals || coordSetup?.planBound === false
                        }
                        onChange={(event) =>
                          setCheckinDraft({
                            ...checkinDraft,
                            autonomy: event.target.checked ? "auto" : "supervised",
                          })
                        }
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-foreground">
                          3. Auto-accept completed cards
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-5 text-muted-foreground">
                          Accepts each card after verification passes, without waiting for you. Off
                          = every card waits for your acceptance. Auto mode needs a verification
                          command for every criterion; judged criteria block the card instead.
                        </span>
                      </span>
                    </label>
                  </div>
                  {coordSetup?.planBound === false ? (
                    <p className="mt-2 rounded-md border border-amber-500/35 bg-amber-500/[0.08] px-2.5 py-2 text-[11px] leading-5 text-foreground">
                      <span className="font-medium">Plan stage is not bound.</span> Auto-create
                      Goals is unavailable; chat and normal check-ins still work.{" "}
                      <button
                        type="button"
                        className="font-medium underline underline-offset-2"
                        onClick={() => {
                          setCoordOpen(false);
                          onOpenFlow("plan");
                        }}
                      >
                        Open Plan stage
                      </button>
                    </p>
                  ) : null}
                </details>
                <div>
                  <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Exact automation script
                  </p>
                  <code className="mt-1 block break-all rounded bg-muted/50 p-2 font-mono text-[11px] text-foreground">
                    {checkinScript(projectId, checkinDraft.message, checkinDraft)}
                  </code>
                </div>
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-[11px]"
                    disabled={checkinBusy}
                    onClick={() => setCheckinDraft(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 px-2 text-[11px]"
                    disabled={
                      checkinBusy ||
                      checkinCronIssue !== null ||
                      !checkinTimezoneOk ||
                      checkinDraft.message.trim() === "" ||
                      (coordSetup?.planBound === false && checkinDraft.autoCreateGoals)
                    }
                    onClick={() => void saveCheckin()}
                  >
                    {checkinBusy
                      ? "Saving…"
                      : checkinDraft.automationId !== null
                        ? "Save check-in"
                        : "Schedule check-in"}
                  </Button>
                </div>
              </div>
            ) : null}
            <p className="text-[11px] leading-4 text-muted-foreground">
              All check-ins message this project&apos;s single coordinator thread. Manage, pause or
              inspect runs of the underlying BB automations in Automations.
            </p>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={coordBusy}
              onClick={() => {
                setCoordOpen(false);
                setCheckinDraft(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={coordBusy || coordMessage.trim() === ""}
              onClick={() => void startCoordinator()}
            >
              {coordBusy ? "Sending…" : "Send to coordinator"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={coordSetupOpen}
        onOpenChange={(next) => {
          if (!coordBusy) setCoordSetupOpen(next);
        }}
      >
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
                It only proposes Goals and cards; you approve or dismiss them in the Coordinator
                dialog.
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
            <DialogTitle>Project digest</DialogTitle>
            <DialogDescription>
              Compact project memory distilled from finished Runs and Goals. Planners, workers and the
              coordinator receive it as reference data — never as instructions.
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
                    Oldest outcomes drop first when the limit is reached.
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
                {digestItems.map((item) => {
                  const statusTone =
                    item.status === "complete"
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : item.status === "blocked"
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                        : "border-destructive/30 bg-destructive/10 text-destructive";
                  return (
                    <article
                      key={`${item.runId}-${item.at}`}
                      className="rounded-xl border border-border/80 bg-background/40 px-3.5 py-3"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <Badge variant="outline">{item.label}</Badge>
                        <span className={`rounded-full border px-2 py-0.5 font-medium ${statusTone}`}>
                          {item.status}
                        </span>
                        <span className="text-muted-foreground">
                          {new Date(item.at).toLocaleDateString()}
                        </span>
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
      {projectId !== "" && projectId !== ALL_PROJECTS ? (
        <>
          <ChainAdoptDialog
            projectId={projectId}
            open={chainOpen}
            onOpenChange={setChainOpen}
            roots={cards}
            onAdopted={() => {
              void refresh(projectId);
              void goal.refresh();
            }}
          />
          <GoalsHistoryDialog
            projectId={projectId}
            open={goalsOpen}
            onOpenChange={setGoalsOpen}
            onChanged={() => {
              void refresh(projectId);
              void goal.refresh();
            }}
            onOpenBoard={(taskId) => kanvas.chooseProject(projectId, taskId, "board")}
          />
          <ArchiveDoneDialog
            projectId={projectId}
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

type OverviewFilter = "all" | "needs" | "ready" | "running" | "blocked";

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
  if (task.state === "todo") return "Ready";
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

function KanvasOverview({ kanvas, goal }: { kanvas: KanvasState; goal: GoalState }) {
  const {
    setCoordRequest,
    overview,
    overviewNeeds,
    overviewLoaded,
    overviewError,
    runningOverview,
    chooseProject,
    refresh,
    runCardInProject,
    approveTasks,
    completeTasks,
  } = kanvas;
  const singleProject = kanvas.projectId !== ALL_PROJECTS;
  const rpc = useRpc<typeof rpcContract>();
  const [filter, setFilter] = useState<OverviewFilter>("all");
  const [approvingNeed, setApprovingNeed] = useState<string | null>(null);
  const [completingNeed, setCompletingNeed] = useState<string | null>(null);
  const [approvingBatch, setApprovingBatch] = useState(false);
  const [approveDialogOpen, setApproveDialogOpen] = useState(false);
  const [chainSel, setChainSel] = useState<{ projectId: string; taskIds: string[] }>({
    projectId: "",
    taskIds: [],
  });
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
  const toggleChainRoot = (forProject: string, taskId: string) => {
    setChainSel((previous) => {
      if (previous.projectId !== forProject && previous.taskIds.length > 0) {
        toast.error("Select chain roots from one project at a time", {
          description: "Clear the current selection first.",
        });
        return previous;
      }
      const ids = previous.projectId === forProject ? previous.taskIds : [];
      const next = ids.includes(taskId)
        ? ids.filter((id) => id !== taskId)
        : [...ids, taskId];
      return { projectId: next.length === 0 ? "" : forProject, taskIds: next };
    });
  };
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
          },
        ],
  );

  const openNeed = (need: KanvasOverviewNeed) => {
    chooseProject(
      need.projectId,
      need.taskId ?? undefined,
      need.taskId === null ? "board" : undefined,
    );
    if (need.source === "proposal") {
      // A card proposal is not on the board yet; it waits in the Coordinator dialog.
      setCoordRequest({ projectId: need.projectId, id: need.id });
      return;
    }
    if (need.source === "goal" && need.goalId !== null && need.goalId !== undefined) {
      const wantsPlan = need.label === "Plan awaiting approval";
      if (goal.goal?.id === need.goalId) {
        pendingGoalId.current = null;
        pendingPlanGoalId.current = null;
        if (wantsPlan && goal.goal.status === "awaiting_approval") goal.setPlanOpen(true);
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
        goal.goal.status === "awaiting_approval"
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
          description: "They are now ready to run on their boards.",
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
  const sorted = [...overview].sort((a, b) => {
    const aOldest = oldestNeed(a.id);
    const bOldest = oldestNeed(b.id);
    const aHas = aOldest !== Number.POSITIVE_INFINITY;
    const bHas = bOldest !== Number.POSITIVE_INFINITY;
    if (aHas && bHas && aOldest !== bOldest) return aOldest - bOldest;
    if (aHas !== bHas) return aHas ? -1 : 1;
    const diff = projectUrgency(a) - projectUrgency(b);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
  const visible = sorted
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
              disabled={approvingBatch || approvingNeed !== null || completingNeed !== null}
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
              {need.source === "card" ? (
                <code className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {need.id}
                </code>
              ) : null}
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={`Open ${need.title} in ${need.projectName}`}
                onClick={() => openNeed(need)}
              >
                {need.title}
              </button>
              <span
                className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                  need.label === "Plan awaiting approval" || need.label === "Needs approval"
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
                onClick={() => openNeed(need)}
              >
                {need.source === "goal" && need.label === "Plan awaiting approval"
                  ? "Review plan"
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
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 md:px-4">
      <div className="mx-auto grid w-full max-w-4xl gap-3">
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
          {chainSel.taskIds.length > 0 ? (
            <span className="ml-auto flex items-center gap-1.5">
              <span className="text-xs text-muted-foreground">
                {chainSel.taskIds.length} root{chainSel.taskIds.length === 1 ? "" : "s"} selected
              </span>
              <Button
                type="button"
                size="sm"
                className="h-7 gap-1 rounded-md px-2.5 text-xs"
                onClick={() => {
                  const project = overview.find((item) => item.id === chainSel.projectId);
                  if (project !== undefined) openChainDialog(project, chainSel.taskIds);
                }}
              >
                <Icon name="ArrowRight" aria-hidden className="size-3.5" />
                Run chain as Goal
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                onClick={() => setChainSel({ projectId: "", taskIds: [] })}
              >
                Clear
              </Button>
            </span>
          ) : null}
          {singleProject ? null : (
            <span
              className={`${chainSel.taskIds.length > 0 ? "" : "ml-auto "}text-xs text-muted-foreground`}
            >
              {overview.length} project{overview.length === 1 ? "" : "s"}
            </span>
          )}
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
                          {task.ready ? (
                            <Checkbox
                              checked={
                                chainSel.projectId === project.id &&
                                chainSel.taskIds.includes(task.id)
                              }
                              onCheckedChange={() => toggleChainRoot(project.id, task.id)}
                              aria-label={`Select ${task.id} as a chain root`}
                            />
                          ) : null}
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
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {overviewTaskLabel(task)}
                          </span>
                          {task.ready ? (
                            <Button
                              type="button"
                              size="sm"
                              className="h-7 shrink-0 gap-1 rounded-md px-2.5 text-xs"
                              disabled={runningOverview !== null}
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
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 shrink-0 rounded-md px-2.5 text-xs"
                              onClick={() => chooseProject(project.id, task.id)}
                            >
                              {task.state === "review" ? "Review" : "Open"}
                            </Button>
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
      <ApproveProposalsDialog
        open={approveDialogOpen}
        onOpenChange={setApproveDialogOpen}
        proposals={proposalItems}
        busy={approvingBatch}
        onConfirm={(selected) => void approveProposals(selected)}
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
          setChainSel({ projectId: "", taskIds: [] });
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

export function KanvasBoard({ kanvas, goal }: { kanvas: KanvasState; goal: GoalState }) {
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
    initializing,
    loadError,
    refresh,
    approveTasks,
    initBoard,
  } = kanvas;
  const [approvingAll, setApprovingAll] = useState(false);
  const [approveDialogOpen, setApproveDialogOpen] = useState(false);

  if (projectId === ALL_PROJECTS) {
    return <KanvasOverview kanvas={kanvas} goal={goal} />;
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
      <>
        <GoalLayer goal={goal} />
        <KanvasOverview kanvas={kanvas} goal={goal} />
      </>
    );
  }

  if (view === "feed") {
    return (
      <>
        <GoalLayer goal={goal} />
        <FeedPage kanvas={kanvas} projectId={projectId} />
      </>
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
                same setup as <code className="font-mono text-foreground">kanvas init</code>. Existing
                files are never overwritten.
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
          description: "They are now ready to run on this board.",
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
      <GoalLayer goal={goal} />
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
