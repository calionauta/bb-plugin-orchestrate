import { useCallback, useEffect, useRef, useState } from "react";
import { useBbContext, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { GoalLayer, type GoalState } from "@/components/goal-ui";

const KANVAS_URL = "/api/v1/plugins/orchestrate/http/kanvas";
const PROJECT_KEY = "orchestrate:kanvas-project";
const ALL_PROJECTS = "__all_projects__";

type KanvasTodoResult = {
  initialized: boolean;
  boardPath: string;
  tasks: { id: string; title: string; group?: string }[];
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
  const [cards, setCards] = useState<KanvasTodoResult["tasks"]>([]);
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [boardPath, setBoardPath] = useState("");
  const [initializing, setInitializing] = useState(false);
  const [selected, setSelected] = useState("");
  const [running, setRunning] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [overview, setOverview] = useState<KanvasOverviewProject[]>([]);
  const [overviewLoaded, setOverviewLoaded] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [runningOverview, setRunningOverview] = useState<string | null>(null);
  const [focusTask, setFocusTask] = useState<string | null>(null);
  const projectRef = useRef("");

  const refreshOverview = useCallback(async () => {
    try {
      const result = await rpc.call("kanvas_overview", null);
      if (projectRef.current !== ALL_PROJECTS) return;
      setOverview(result.projects);
      setOverviewError(null);
    } catch (cause) {
      if (projectRef.current !== ALL_PROJECTS) return;
      setOverview([]);
      setOverviewError(errorMessage(cause));
    } finally {
      if (projectRef.current === ALL_PROJECTS) setOverviewLoaded(true);
    }
  }, [rpc]);

  const refresh = useCallback(
    async (forProject: string) => {
      if (forProject === ALL_PROJECTS) {
        await refreshOverview();
        return;
      }
      if (forProject === "" || forProject !== projectRef.current) return;
      try {
        const result = await rpc.call("kanvas_todo", { projectId: forProject });
        if (forProject !== projectRef.current) return;
        setCards(result.tasks);
        setInitialized(result.initialized);
        setBoardPath(result.boardPath);
        setLoadError(null);
        setSelected((previous) =>
          result.tasks.some((task) => task.id === previous) ? previous : (result.tasks[0]?.id ?? ""),
        );
      } catch (cause) {
        if (forProject !== projectRef.current) return;
        setCards([]);
        setSelected("");
        setLoadError(errorMessage(cause));
      } finally {
        if (forProject === projectRef.current) setCardsLoaded(true);
      }
    },
    [refreshOverview, rpc],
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
      void refreshOverview();
      return;
    }
    setCardsLoaded(false);
    void refresh(projectId);
  }, [projectId, refresh, refreshOverview]);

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
      if (current === ALL_PROJECTS) void refreshOverview();
      else if (current !== "") void refresh(current);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [refresh, refreshOverview]);

  useRealtime(
    "orchestrate-changed",
    useCallback(() => {
      const current = projectRef.current;
      if (current === ALL_PROJECTS) void refreshOverview();
      else if (current !== "") void refresh(current);
    }, [refresh, refreshOverview]),
  );

  const chooseProject = useCallback((next: string, taskId: string | null = null) => {
    const same = next === projectRef.current;
    projectRef.current = next;
    try {
      localStorage.setItem(PROJECT_KEY, next);
    } catch {
      // localStorage can be unavailable in a sandboxed frame.
    }
    setFocusTask(next === ALL_PROJECTS ? null : taskId);
    if (same) return;
    setProjectId(next);
    setCards([]);
    setSelected("");
    setCardsLoaded(false);
    setInitialized(null);
    setBoardPath("");
    setLoadError(null);
    setOverview([]);
    setOverviewLoaded(false);
    setOverviewError(null);
    setRunningOverview(null);
  }, []);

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
        await refreshOverview();
      } catch (cause) {
        toast.error("Could not run the card", { description: errorMessage(cause) });
      } finally {
        setRunningOverview(null);
      }
    },
    [refreshOverview, rpc, runningOverview],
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
    cards,
    cardsLoaded,
    initialized,
    boardPath,
    initializing,
    selected,
    setSelected,
    running,
    loadError,
    overview,
    overviewLoaded,
    overviewError,
    runningOverview,
    focusTask,
    chooseProject,
    refresh,
    runCard,
    runCardInProject,
    initBoard,
  };
}

export type KanvasState = ReturnType<typeof useKanvas>;

const GOAL_TERMINAL_STATUSES = new Set(["complete", "failed", "cancelled"]);

function goalStatusLabel(status: string): string {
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
    message: "Check what is blocked and propose how to unblock it.",
  },
] as const;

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
  const { projects, projectsLoaded, projectId, chooseProject } = kanvas;
  const all = projectId === ALL_PROJECTS;
  return (
    <div className="ml-auto flex min-w-0 items-center gap-2">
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

export function KanvasActionBar({
  kanvas,
  goal,
  onOpenFlow,
}: {
  kanvas: KanvasState;
  goal: GoalState;
  onOpenFlow: () => void;
}) {
  const {
    projects,
    projectId,
    cards,
    cardsLoaded,
    selected,
    setSelected,
    running,
    initialized,
    loadError,
    runCard,
  } = kanvas;
  const all = projectId === ALL_PROJECTS;
  const [coordOpen, setCoordOpen] = useState(false);
  const [coordSetupOpen, setCoordSetupOpen] = useState(false);
  const [coordMessage, setCoordMessage] = useState("");
  const [coordBusy, setCoordBusy] = useState(false);
  const [coordChecking, setCoordChecking] = useState(false);
  const [coordStatus, setCoordStatus] = useState<"unknown" | "ready" | "unbound">("unknown");
  const [digestOpen, setDigestOpen] = useState(false);
  const [digestLoading, setDigestLoading] = useState(false);
  const [digestBusy, setDigestBusy] = useState(false);
  const [digestConfirm, setDigestConfirm] = useState(false);
  const [digestText, setDigestText] = useState("");
  const [digestEntries, setDigestEntries] = useState(0);
  const rpc = useRpc<typeof rpcContract>();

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
  }, [projectId]);

  const openCoordinator = async () => {
    if (projectId === "" || all || coordChecking) return;
    setCoordChecking(true);
    try {
      const ready = await coordinatorReady();
      setCoordStatus(ready ? "ready" : "unbound");
      if (ready) setCoordOpen(true);
      else setCoordSetupOpen(true);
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
  const startCoordinator = async () => {
    const message = coordMessage.trim();
    if (projectId === "" || all || message === "" || coordBusy) return;
    setCoordBusy(true);
    try {
      const result = await rpc.call("coordinator", { message, projectId });
      toast.success(result.reused ? "Coordinator thread resumed" : "Coordinator thread started", {
        description: result.threadId,
      });
      setCoordOpen(false);
      setCoordMessage("");
    } catch (cause) {
      toast.error("Could not start the coordinator", { description: errorMessage(cause) });
    } finally {
      setCoordBusy(false);
    }
  };

  const activeGoal =
    goal.loaded && goal.goal !== null && !GOAL_TERMINAL_STATUSES.has(goal.goal.status)
      ? goal.goal
      : null;
  const readyNewGoal =
    goal.loaded && (goal.goal === null || GOAL_TERMINAL_STATUSES.has(goal.goal.status));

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
        ) : projectId !== "" && loadError === null && initialized === true ? (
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
              {coordStatus === "unbound" ? "Set up coordinator" : "Coordinator"}
            </Button>
            {activeGoal !== null ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                onClick={() => {
                  const bar = document.getElementById("orchestrate-goal-bar");
                  bar?.scrollIntoView({ block: "nearest" });
                  bar?.focus({ preventScroll: true });
                }}
              >
                <Icon name="Play" aria-hidden className="size-3.5" />
                {activeGoal.origin?.kind === "thread" ? "Run" : "Goal"}{" "}
                {goalStatusLabel(activeGoal.status)} · View
              </Button>
            ) : readyNewGoal ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                onClick={() => goal.setCreateOpen(true)}
              >
                <Icon name="Target" aria-hidden className="size-3.5" />
                New goal
              </Button>
            ) : null}
            {cards.length > 0 ? (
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
          if (!coordBusy) setCoordOpen(next);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Project coordinator</DialogTitle>
            <DialogDescription>
              A long-lived assistant for this project. It resumes its thread with a fresh digest and
              current state (or starts one), then proposes goals and cards and reports status. You
              still approve plans and accept work.
            </DialogDescription>
          </DialogHeader>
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
          <p className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            Runs on demand. For recurring check-ins, use a BB script automation calling{" "}
            <code className="break-all font-mono text-foreground">
              bb orchestrate coordinator --project {projectId} --message &quot;…&quot;
            </code>
            .
          </p>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={coordBusy}
              onClick={() => setCoordOpen(false)}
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
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Coordinator needs setup</DialogTitle>
            <DialogDescription>
              No role is bound to the coordinator stage yet. Bind a role in Flow → Coordination,
              save the bindings, then come back to start the project coordinator.
            </DialogDescription>
          </DialogHeader>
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
                onOpenFlow();
              }}
            >
              <Icon name="Workflow" aria-hidden className="size-3.5" />
              Open Flow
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
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Project digest</DialogTitle>
            <DialogDescription>
              Compact record of this project&apos;s terminal Runs/Goals, injected into planners and
              the coordinator. Stored by Orchestrate itself; independent of any memory plugin.
            </DialogDescription>
          </DialogHeader>
          {digestLoading ? (
            <p className="text-xs text-muted-foreground">Loading digest…</p>
          ) : digestText === "" ? (
            <p className="text-xs text-muted-foreground">
              No digest entries yet. Entries appear after a Run or Goal reaches complete, blocked or
              failed.
            </p>
          ) : (
            <pre className="max-h-[280px] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-3 font-mono text-[11px] leading-relaxed">
              {digestText}
            </pre>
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
              onClick={() => (digestConfirm ? void clearDigest() : setDigestConfirm(true))}
            >
              {digestBusy ? "Clearing…" : digestConfirm ? "Click again to clear" : "Clear digest"}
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

function KanvasOverview({ kanvas }: { kanvas: KanvasState }) {
  const {
    overview,
    overviewLoaded,
    overviewError,
    runningOverview,
    chooseProject,
    refresh,
    runCardInProject,
  } = kanvas;
  const [filter, setFilter] = useState<OverviewFilter>("all");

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
  const counts = {
    all: allTasks.length,
    needs: allTasks.filter((task) => overviewCategory(task) === "needs").length,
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
  const sorted = [...overview].sort((a, b) => {
    const diff = projectUrgency(a) - projectUrgency(b);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
  const visible = sorted
    .map((project) => ({
      project,
      tasks:
        filter === "all"
          ? project.tasks
          : project.tasks.filter((task) => overviewCategory(task) === filter),
    }))
    .filter(({ project, tasks }) => filter === "all" || tasks.length > 0);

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
          <span className="ml-auto text-xs text-muted-foreground">
            {overview.length} project{overview.length === 1 ? "" : "s"}
          </span>
        </div>

        {overview.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-10">
            <EmptyState
              icon="Columns"
              message="No projects available. Pick or create a project first."
              className="justify-center"
            />
          </div>
        ) : visible.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-10">
            <EmptyState
              icon="CircleCheck"
              message={
                filter === "all"
                  ? "No active cards across projects."
                  : "No cards match this filter across projects."
              }
              className="justify-center"
            />
          </div>
        ) : (
          visible.map(({ project, tasks }) => {
            const summary: string[] = [];
            const needs = project.tasks.filter((task) => overviewCategory(task) === "needs").length;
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
                    onClick={() => chooseProject(project.id)}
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
                      onClick={() => chooseProject(project.id)}
                    >
                      Open project
                    </Button>
                  </div>
                ) : tasks.length === 0 ? (
                  <div className="border-t border-border px-3 py-2.5 text-xs text-muted-foreground">
                    No active cards.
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
                          ) : task.state === "proposed" || task.state === "review" ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 shrink-0 rounded-md px-2.5 text-xs"
                              onClick={() => chooseProject(project.id, task.id)}
                            >
                              Open
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}

export function KanvasBoard({ kanvas, goal }: { kanvas: KanvasState; goal: GoalState }) {
  const {
    projects,
    projectsLoaded,
    projectId,
    focusTask,
    initialized,
    boardPath,
    initializing,
    loadError,
    refresh,
    initBoard,
  } = kanvas;

  if (projectId === ALL_PROJECTS) {
    return <KanvasOverview kanvas={kanvas} />;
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
  return (
    <>
      <GoalLayer goal={goal} />
      <iframe
        key={`${projectId}:${focusTask ?? ""}`}
        title="Kanvas board"
        src={`${KANVAS_URL}?projectId=${encodeURIComponent(projectId)}${hash}`}
        className="min-h-0 w-full flex-1 border-0"
      />
    </>
  );
}
