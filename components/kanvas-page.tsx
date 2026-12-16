import { useCallback, useEffect, useState } from "react";
import { useBbContext, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";

const KANVAS_URL = "/api/v1/plugins/orchestrate/http/kanvas";
const PROJECT_KEY = "orchestrate:kanvas-project";

type TodoCard = { id: string; title: string; group?: string };
type KanvasProject = { id: string; name: string };

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** Kanvas board page: board iframe for the selected project plus its todo cards and Run card. */
export function KanvasPage() {
  const context = useBbContext();
  const rpc = useRpc<typeof rpcContract>();
  const [projects, setProjects] = useState<KanvasProject[]>([]);
  const [projectId, setProjectId] = useState("");
  const [cards, setCards] = useState<TodoCard[]>([]);
  const [selected, setSelected] = useState("");
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (forProject: string) => {
      if (forProject === "") return;
      try {
        const { tasks } = await rpc.call("kanvas_todo", { projectId: forProject });
        setCards(tasks);
        setError(null);
        setSelected((current) =>
          tasks.some((task) => task.id === current) ? current : (tasks[0]?.id ?? ""),
        );
      } catch (cause) {
        setCards([]);
        setSelected("");
        setError(errorMessage(cause));
      }
    },
    [rpc],
  );

  useEffect(() => {
    void (async () => {
      try {
        const result = await rpc.call("kanvas_projects");
        setProjects(result.projects);
        setProjectId((current) => {
          if (current !== "") return current;
          const stored = window.localStorage.getItem(PROJECT_KEY);
          if (context.projectId !== null) return context.projectId;
          if (stored !== null && result.projects.some((project) => project.id === stored)) return stored;
          return result.projects[0]?.id ?? "";
        });
      } catch (cause) {
        setError(errorMessage(cause));
      }
    })();
  }, [rpc, context.projectId]);

  useEffect(() => {
    void refresh(projectId);
  }, [projectId, refresh]);

  const chooseProject = (next: string) => {
    setProjectId(next);
    setNotice(null);
    window.localStorage.setItem(PROJECT_KEY, next);
  };

  const runCard = async () => {
    if (running || selected === "") return;
    if (projectId === "") {
      setError("Pick a project before spawning a thread for a card.");
      return;
    }
    setRunning(true);
    setNotice(null);
    setError(null);
    try {
      const result = await rpc.call("kanvas_run_card", { taskId: selected, projectId });
      setNotice(`Spawned thread ${result.title} (${result.threadId})`);
      await refresh(projectId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <span>Kanvas</span>
        <select
          aria-label="Project"
          value={projectId}
          disabled={projects.length === 0}
          onChange={(event) => chooseProject(event.target.value)}
          className="h-7 max-w-48 rounded-md border border-input bg-background px-1 text-xs text-foreground"
        >
          {projects.length === 0 ? <option value="">loading projects…</option> : null}
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Todo card"
          value={selected}
          disabled={cards.length === 0}
          onChange={(event) => setSelected(event.target.value)}
          className="h-7 max-w-64 rounded-md border border-input bg-background px-1 text-xs text-foreground"
        >
          {cards.length === 0 ? (
            <option value="">no todo cards</option>
          ) : (
            cards.map((card) => (
              <option key={card.id} value={card.id}>
                {card.id} — {card.title}
              </option>
            ))
          )}
        </select>
        <Button type="button" size="sm" variant="outline" disabled={running || selected === ""} onClick={() => void runCard()}>
          <Icon name="Play" aria-hidden className="size-3.5" />
          Run card
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => void refresh(projectId)}>
          <Icon name="RotateCcw" aria-hidden className="size-3.5" />
          Refresh
        </Button>
        {notice !== null ? <span className="text-foreground">{notice}</span> : null}
        {error !== null ? (
          <span role="alert" className="text-destructive">
            {error}
          </span>
        ) : null}
      </div>
      {projectId === "" ? (
        <p className="p-4 text-sm text-muted-foreground">Pick a project to open its kanvas.json board.</p>
      ) : (
        <iframe
          key={projectId}
          title="Kanvas"
          src={`${KANVAS_URL}?projectId=${encodeURIComponent(projectId)}`}
          className="min-h-0 w-full flex-1 border-0"
        />
      )}
    </div>
  );
}
