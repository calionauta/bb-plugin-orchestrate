import { useCallback, useEffect, useRef, useState } from "react";
import { useBbContext, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { GoalLayer, type GoalState } from "@/components/goal-ui";

const KANVAS_URL = "/api/v1/plugins/orchestrate/http/kanvas";
const PROJECT_KEY = "orchestrate:kanvas-project";

type KanvasTodoResult = {
  initialized: boolean;
  boardPath: string;
  tasks: { id: string; title: string; group?: string }[];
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
  const projectRef = useRef("");

  const refresh = useCallback(
    async (forProject: string) => {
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
    [rpc],
  );

  useEffect(() => {
    void (async () => {
      try {
        const result = await rpc.call("kanvas_projects", null);
        setProjects(result.projects);
        const preferred = storedProject();
        const initial =
          result.projects.find((project) => project.id === context.projectId) ??
          result.projects.find((project) => project.id === preferred) ??
          result.projects[0];
        if (initial !== undefined) {
          projectRef.current = initial.id;
          setProjectId(initial.id);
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
    setCardsLoaded(false);
    void refresh(projectId);
  }, [projectId, refresh]);

  const projectIdRef = useRef(projectId);
  useEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type !== "orchestrate:kanvas-changed") return;
      void refresh(projectIdRef.current);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [refresh]);

  const chooseProject = useCallback((next: string) => {
    projectRef.current = next;
    try {
      localStorage.setItem(PROJECT_KEY, next);
    } catch {
      // localStorage can be unavailable in a sandboxed frame.
    }
    setProjectId(next);
    setCards([]);
    setSelected("");
    setCardsLoaded(false);
    setInitialized(null);
    setBoardPath("");
    setLoadError(null);
  }, []);

  const runCard = useCallback(async () => {
    if (projectId === "" || selected === "" || running) return;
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

  const initBoard = useCallback(async () => {
    if (projectId === "" || initializing) return;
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
    chooseProject,
    refresh,
    runCard,
    initBoard,
  };
}

export type KanvasState = ReturnType<typeof useKanvas>;

export function KanvasControls({ kanvas, goal }: { kanvas: KanvasState; goal: GoalState }) {
  const {
    projects,
    projectsLoaded,
    projectId,
    chooseProject,
    cards,
    cardsLoaded,
    selected,
    setSelected,
    running,
    initialized,
    loadError,
    refresh,
    runCard,
  } = kanvas;

  return (
    <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
      <Select value={projectId} onValueChange={chooseProject} disabled={projects.length === 0}>
        <SelectTrigger aria-label="Project" className="h-8 w-[176px] gap-1.5 rounded-lg text-xs">
          <Icon name="Folder" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <SelectValue placeholder={projectsLoaded ? "No projects" : "Loading projects…"} />
        </SelectTrigger>
        <SelectContent>
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id} className="text-xs">
              {project.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {projectId !== "" && loadError === null && initialized === true ? (
        <>
          {goal.loaded &&
          (goal.goal === null ||
            goal.goal.status === "complete" ||
            goal.goal.status === "failed" ||
            goal.goal.status === "cancelled") ? (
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
          <Badge
            variant="outline"
            className="h-8 gap-1.5 rounded-lg border-dashed px-2.5 text-xs font-normal text-muted-foreground"
          >
            <Icon
              name={cardsLoaded ? "CircleCheck" : "Loader"}
              aria-hidden
              className={`size-3.5 ${cardsLoaded ? "" : "animate-spin"}`}
            />
            {cardsLoaded ? "No ready todo cards" : "Loading cards…"}
          </Badge>
          )}
        </>
      ) : null}

      <Button
        type="button"
        size="icon"
        variant="ghost"
        className="size-8 rounded-lg"
        aria-label="Refresh board"
        disabled={projectId === "" || initialized === null}
        onClick={() => void refresh(projectId)}
      >
        <Icon name="RotateCcw" aria-hidden className="size-4" />
      </Button>
    </div>
  );
}

export function KanvasBoard({ kanvas, goal }: { kanvas: KanvasState; goal: GoalState }) {
  const {
    projects,
    projectsLoaded,
    projectId,
    initialized,
    boardPath,
    initializing,
    loadError,
    refresh,
    initBoard,
  } = kanvas;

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

  return (
    <>
      <GoalLayer goal={goal} />
      <iframe
        key={projectId}
        title="Kanvas board"
        src={`${KANVAS_URL}?projectId=${encodeURIComponent(projectId)}`}
        className="min-h-0 w-full flex-1 border-0"
      />
    </>
  );
}
