import { useCallback, useEffect, useRef, useState } from "react";
import { useBbContext, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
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
import { Input } from "@/components/ui/input";
import { GoalLayer, type GoalState } from "@/components/goal-ui";
import { requestOrchestrateSettingsTab } from "@/components/orchestrate-config";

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
  const [overviewNeeds, setOverviewNeeds] = useState<KanvasOverviewNeed[]>([]);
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
      setOverviewNeeds(result.needs);
      setOverviewError(null);
    } catch (cause) {
      if (projectRef.current !== ALL_PROJECTS) return;
      setOverview([]);
      setOverviewNeeds([]);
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
    overviewNeeds,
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
  onOpenFlow: (stage?: string) => void;
}) {
  const {
    projects,
    projectId,
    projectRef,
    refresh,
    cards,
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
    if (projectId !== "" && projectId !== ALL_PROJECTS) void loadCoordinator(projectId);
  }, [loadCoordinator, projectId]);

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
                        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
                          {proposal.text}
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

function KanvasOverview({ kanvas }: { kanvas: KanvasState }) {
  const {
    overview,
    overviewNeeds,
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
            {overviewNeeds.length} waiting across projects · oldest first
          </span>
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
                onClick={() => chooseProject(need.projectId, need.taskId ?? undefined)}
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
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 rounded-md px-2.5 text-xs"
                onClick={() => chooseProject(need.projectId, need.taskId ?? undefined)}
              >
                {need.source === "goal" && need.label === "Plan awaiting approval"
                  ? "Review plan"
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
        ) : filter === "needs" ? (
          needsSection ?? (
            <div className="rounded-xl border border-dashed border-border px-4 py-10">
              <EmptyState
                icon="CircleCheck"
                message="Nothing is waiting on you across projects."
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
                  message="No cards match this filter across projects."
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
          </>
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
