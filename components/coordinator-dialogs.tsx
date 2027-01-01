import { useEffect, useId, useRef, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../server";
import { AnnotatedPlan } from "@/components/plan-annotations";
import { PlanReviewResponse } from "@/components/plan-review-response";
import { planReviewFeedbackPayload, type PlanReviewAnnotation } from "@/lib/plan-editor";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  CHECKIN_WEEKDAY_SHORT,
  COORDINATOR_CHECKIN_MAX_MESSAGE,
  checkinCronFromSchedule,
  checkinScheduleFromCron,
  describeCheckinCron,
  type CheckinSchedule,
  type CheckinScheduleMode,
} from "@/lib/checkin-schedule";

export type CoordinatorRunAutonomy = "auto" | "supervised";

export type CoordinatorStateView = {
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
  lastRun: {
    threadId: string;
    outcome: string;
    summary: string;
    updatedAt: number;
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
    autoCreateCards: boolean;
    autoStartCards: boolean;
    autoApprovePlan: boolean;
    autonomy: CoordinatorRunAutonomy;
    freshThread: boolean;
  }[];
  setup: {
    coordinatorBound: boolean;
    planBound: boolean;
    taskKinds: string[];
    unboundTaskKinds: string[];
    unboundTaskRoutes: { kind: string; stage: string }[];
  };
};

type CoordinatorProposalView = CoordinatorStateView["proposals"][number];
type CoordinatorCheckinView = CoordinatorStateView["checkins"][number];

type CheckinDraft = {
  automationId: string | null;
  name: string;
  cron: string;
  timezone: string;
  autoCreateGoals: boolean;
  autoCreateCards: boolean;
  autoStartCards: boolean;
  autoApprovePlan: boolean;
  autonomy: CoordinatorRunAutonomy;
  freshThread: boolean;
};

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

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

function checkinScript(
  projectId: string,
  message: string,
  policy: {
    autoCreateGoals: boolean;
    autoCreateCards: boolean;
    autoStartCards: boolean;
    autoApprovePlan: boolean;
    autonomy: CoordinatorRunAutonomy;
    freshThread: boolean;
  },
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const base = `bb orchestrate coordinator --project ${quote(projectId)} --message ${quote(message)}`;
  const flags: string[] = [];
  if (policy.autoCreateGoals) flags.push("--autoCreateGoals");
  if (policy.autoCreateCards) flags.push("--autoCreateCards");
  if (policy.autoStartCards) flags.push("--autoStartCards");
  if (policy.autoApprovePlan) flags.push("--autoApprovePlan");
  if (policy.autoCreateGoals) flags.push("--autonomy", policy.autonomy);
  if (policy.freshThread) flags.push("--freshThread");
  return flags.length === 0 ? base : `${base} ${flags.join(" ")}`;
}

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const describeCron = describeCheckinCron;

let cachedTimezones: string[] | null = null;
function supportedTimezones(): string[] {
  if (cachedTimezones !== null) return cachedTimezones;
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    cachedTimezones = intl.supportedValuesOf?.("timeZone") ?? [];
  } catch {
    cachedTimezones = [];
  }
  return cachedTimezones;
}

function timezoneChoices(current: string): string[] {
  const zones = supportedTimezones();
  if (zones.length === 0) return [];
  const value = current.trim();
  const list = [...zones];
  if (value !== "" && !list.includes(value)) list.push(value);
  if (!list.includes("UTC")) list.push("UTC");
  return list;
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

function checkinPolicySummary(policy: {
  autoCreateGoals: boolean;
  autoCreateCards: boolean;
  autoStartCards: boolean;
  autoApprovePlan: boolean;
  autonomy: CoordinatorRunAutonomy;
  freshThread: boolean;
}): string {
  const parts: string[] = [];
  if (policy.autoCreateGoals) parts.push("auto-creates Goals");
  if (policy.autoCreateCards) {
    parts.push(policy.autoStartCards ? "auto-creates and starts cards" : "auto-creates cards");
  }
  if (policy.autoCreateGoals) {
    parts.push(
      policy.autoApprovePlan ? "first plan auto-approved" : "plan waits for you",
      policy.autonomy === "auto" ? "verified cards auto-accepted" : "cards wait for you",
    );
  }
  if (policy.freshThread) parts.push("fresh thread per run");
  if (parts.length === 0) return "Proposals wait for your review · cards always wait.";
  if (!policy.autoCreateGoals && !policy.autoCreateCards) return parts.join(" · ");
  return parts.join(" · ") + (policy.autoCreateCards ? "" : " · proposed cards always wait.");
}

function proposalMarkdown(proposal: CoordinatorProposalView): string {
  if (proposal.kind === "goal") {
    const sections: string[] = [];
    if (proposal.objective !== null && proposal.objective !== "") {
      sections.push(`## Objective\n\n${proposal.objective}`);
    }
    if (proposal.doneWhen !== null && proposal.doneWhen !== "") {
      sections.push(`## Done when\n\n${proposal.doneWhen}`);
    }
    if (proposal.limits !== null && proposal.limits !== "") {
      sections.push(`## Limits\n\n${proposal.limits}`);
    }
    if (proposal.planInput !== null && proposal.planInput !== "") {
      sections.push(`## Starting material\n\n${proposal.planInput}`);
    }
    return sections.join("\n\n");
  }
  const parts = [`# ${proposal.title}`];
  if (proposal.text !== null && proposal.text !== "") parts.push(proposal.text);
  const meta: string[] = [];
  if (proposal.taskKind !== null && proposal.taskKind !== "") {
    meta.push(`Task kind: \`${proposal.taskKind}\``);
  }
  if (proposal.deps !== null && proposal.deps.length > 0) {
    meta.push(`Waits for: ${proposal.deps.join(", ")}`);
  }
  if (meta.length > 0) parts.push(`---\n\n${meta.join("\n\n")}`);
  return parts.join("\n\n");
}

export function CoordinatorDialogs({
  projectId,
  coordState,
  open,
  onOpenChange,
  reloadCoordinator,
  reviewRequest,
  onReviewRequestHandled,
  onOpenFlow,
  openTeamSettings,
  onBoardChanged,
}: {
  projectId: string;
  coordState: CoordinatorStateView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reloadCoordinator: () => Promise<void> | void;
  reviewRequest: { projectId: string; id: string } | null;
  onReviewRequestHandled: () => void;
  onOpenFlow: (stage?: string) => void;
  openTeamSettings: () => void;
  onBoardChanged: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const timezone = browserTimezone();
  const promptId = useId();
  const checkinPromptId = useId();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const checkinPromptRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<HTMLElement>(null);

  const [tab, setTab] = useState<"coordinator" | "checkins">("coordinator");
  const [prompt, setPrompt] = useState("");
  const [checkinMessage, setCheckinMessage] = useState("");
  const [coordBusy, setCoordBusy] = useState(false);
  const [checkinBusy, setCheckinBusy] = useState(false);
  const [checkinDraft, setCheckinDraft] = useState<CheckinDraft | null>(null);
  const [checkinScheduleMode, setCheckinScheduleMode] = useState<CheckinScheduleMode | null>(null);
  const [checkinRemoveId, setCheckinRemoveId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [reviewFromCoordinator, setReviewFromCoordinator] = useState(false);
  const [proposalAutonomy, setProposalAutonomy] = useState<
    Record<string, CoordinatorRunAutonomy>
  >({});

  const proposals = coordState?.proposals ?? [];
  const checkins = coordState?.checkins ?? [];
  const coordSetup = coordState?.setup ?? null;
  const coordThread = coordState?.thread ?? null;
  const coordLastRun = coordState?.lastRun ?? null;

  useEffect(() => {
    setTab("coordinator");
    setPrompt("");
    setCheckinMessage("");
    setCheckinDraft(null);
    setCheckinScheduleMode(null);
    setCheckinRemoveId(null);
    setAdvancedOpen(false);
    setReviewId(null);
    setReviewFromCoordinator(false);
    setProposalAutonomy({});
  }, [projectId]);

  useEffect(() => {
    if (open) return;
    setTab("coordinator");
    setCheckinDraft(null);
    setCheckinMessage("");
    setCheckinRemoveId(null);
    setAdvancedOpen(false);
  }, [open]);

  useEffect(() => {
    if (reviewRequest === null || reviewRequest.projectId !== projectId) return;
    if (coordState === null) return;
    if (!coordState.proposals.some((proposal) => proposal.id === reviewRequest.id)) return;
    setReviewFromCoordinator(false);
    setReviewId(reviewRequest.id);
    onReviewRequestHandled();
  }, [coordState, onReviewRequestHandled, projectId, reviewRequest]);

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

  const openFlow = (stage?: string) => {
    onOpenChange(false);
    setReviewId(null);
    setReviewFromCoordinator(false);
    onOpenFlow(stage);
  };
  const openTeam = () => {
    onOpenChange(false);
    setReviewId(null);
    setReviewFromCoordinator(false);
    openTeamSettings();
  };

  const closeReview = () => {
    const reopen = reviewFromCoordinator;
    setReviewId(null);
    setReviewFromCoordinator(false);
    if (reopen) onOpenChange(true);
  };

  const openReview = (id: string, fromCoordinator: boolean) => {
    setReviewFromCoordinator(fromCoordinator);
    if (fromCoordinator) onOpenChange(false);
    setReviewId(id);
  };

  const sendOnce = async () => {
    const message = prompt.trim();
    if (projectId === "" || message === "" || coordBusy) return;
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
              : "It will propose work for your review.",
        },
      );
      setPrompt("");
      onOpenChange(false);
      await reloadCoordinator();
      navigate.toThread(result.threadId, { split: true });
    } catch (cause) {
      toast.error("Could not start the coordinator", { description: errorMessage(cause) });
    } finally {
      setCoordBusy(false);
    }
  };

  const decideProposal = async (
    proposal: CoordinatorProposalView,
    action: "approve" | "dismiss" | "request_changes",
    options?: {
      autonomy?: CoordinatorRunAutonomy;
      feedback?: ReturnType<typeof planReviewFeedbackPayload>;
    },
  ) => {
    if (projectId === "" || coordState === null) return;
    const reopenCoordinator = reviewFromCoordinator;
    const result = await rpc.call("coordinator_proposal_decide", {
      projectId,
      id: proposal.id,
      action,
      ...(options?.autonomy === undefined ? {} : { autonomy: options.autonomy }),
      ...(options?.feedback ?? {}),
    });
    if (action === "dismiss") {
      toast.success("Proposal dismissed");
    } else if (action === "request_changes") {
      toast.success("Changes sent to coordinator", {
        description: "The proposal was dismissed and the coordinator was asked to revise it.",
      });
    } else if (result.goalId !== null) {
      toast.success("Goal created", {
        description: "The planner is drafting a plan; approve it from the run's state line to start work.",
      });
    } else if (result.card !== null) {
      toast.success(`Card ${result.card.id} proposed`, {
        description: `${result.card.title} · accept it on the board to make it runnable.`,
      });
    } else {
      toast.success("Proposal approved", { description: "That card was already on the board." });
    }
    await reloadCoordinator();
    if (action === "approve") onBoardChanged();
    setReviewId(null);
    setReviewFromCoordinator(false);
    if (reopenCoordinator) onOpenChange(true);
  };

  const cancelCheckinEdit = () => {
    setCheckinDraft(null);
    setCheckinScheduleMode(null);
    setCheckinMessage("");
    setCheckinRemoveId(null);
    setAdvancedOpen(false);
  };

  const openNewCheckin = () => {
    if (checkins.length >= CHECKIN_MAX_COUNT) return;
    setCheckinRemoveId(null);
    const used = new Set(checkins.map((item) => item.name.toLowerCase()));
    let name = CHECKIN_DEFAULT_NAME;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) {
      name = `${CHECKIN_DEFAULT_NAME} ${n}`;
    }
    setCheckinDraft({
      automationId: null,
      name,
      cron: CHECKIN_DAILY_CRON,
      timezone,
      autoCreateGoals: false,
      autoCreateCards: false,
      autoStartCards: false,
      autoApprovePlan: false,
      autonomy: "auto",
      freshThread: false,
    });
    setCheckinMessage(CHECKIN_DEFAULT_MESSAGE);
    setCheckinScheduleMode(null);
    setAdvancedOpen(false);
    requestAnimationFrame(() => checkinPromptRef.current?.focus());
  };

  const editCheckin = (checkin: CoordinatorCheckinView) => {
    setTab("checkins");
    setCheckinRemoveId(null);
    setReviewId(null);
    setCheckinScheduleMode(null);
    setCheckinDraft({
      automationId: checkin.automationId,
      name: checkin.name,
      cron: checkin.cron,
      timezone: checkin.timezone,
      autoCreateGoals: checkin.autoCreateGoals,
      autoCreateCards: checkin.autoCreateCards,
      autoStartCards: checkin.autoStartCards,
      autoApprovePlan: checkin.autoApprovePlan,
      autonomy: checkin.autonomy,
      freshThread: checkin.freshThread,
    });
    setCheckinMessage(checkin.message);
    setAdvancedOpen(true);
    requestAnimationFrame(() => {
      composerRef.current?.scrollIntoView({ block: "nearest" });
      checkinPromptRef.current?.focus();
    });
  };

  const checkinCronProblem = checkinDraft === null ? null : cronIssue(checkinDraft.cron);
  const checkinTimezoneOk = checkinDraft === null || timezoneIsValid(checkinDraft.timezone);
  const checkinPromptTooLong =
    checkinDraft !== null && checkinMessage.trim().length > COORDINATOR_CHECKIN_MAX_MESSAGE;
  const parsedCheckinSchedule =
    checkinDraft === null ? null : checkinScheduleFromCron(checkinDraft.cron);
  const checkinSchedule = parsedCheckinSchedule === null
    ? null
    : { ...parsedCheckinSchedule, mode: checkinScheduleMode ?? parsedCheckinSchedule.mode };
  const setCheckinSchedule = (next: CheckinSchedule) => {
    if (checkinDraft === null) return;
    setCheckinScheduleMode(next.mode);
    setCheckinDraft({ ...checkinDraft, cron: checkinCronFromSchedule(next, checkinDraft.cron) });
  };
  const checkinCanSave =
    checkinDraft !== null &&
    !checkinBusy &&
    !coordBusy &&
    checkinCronProblem === null &&
    checkinTimezoneOk &&
    checkinMessage.trim() !== "" &&
    !checkinPromptTooLong &&
    !(coordSetup?.planBound === false && checkinDraft.autoCreateGoals);

  const saveCheckin = async () => {
    const draft = checkinDraft;
    if (projectId === "" || draft === null || !checkinCanSave) return;
    setCheckinBusy(true);
    try {
      const payload = {
        projectId,
        name: draft.name,
        cron: draft.cron,
        timezone: draft.timezone,
        message: checkinMessage.trim(),
        autoCreateGoals: draft.autoCreateGoals,
        autoCreateCards: draft.autoCreateCards,
        autoStartCards: draft.autoStartCards,
        autoApprovePlan: draft.autoApprovePlan,
        autonomy: draft.autonomy,
        freshThread: draft.freshThread,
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
      setCheckinMessage("");
      setCheckinDraft(null);
      setCheckinScheduleMode(null);
      setAdvancedOpen(false);
      await reloadCoordinator();
    } catch (cause) {
      toast.error("Could not save the check-in", { description: errorMessage(cause) });
      await reloadCoordinator();
    } finally {
      setCheckinBusy(false);
    }
  };

  const removeCheckin = async (automationId: string) => {
    if (projectId === "" || checkinBusy) return;
    setCheckinBusy(true);
    setCheckinRemoveId(null);
    try {
      await rpc.call("coordinator_checkin_delete", { projectId, automationId });
      toast.success("Check-in automation removed");
      if (checkinDraft?.automationId === automationId) cancelCheckinEdit();
      await reloadCoordinator();
    } catch (cause) {
      toast.error("Could not remove the check-in", { description: errorMessage(cause) });
      await reloadCoordinator();
    } finally {
      setCheckinBusy(false);
    }
  };

  const activeProposal =
    reviewId === null ? null : (proposals.find((proposal) => proposal.id === reviewId) ?? null);
  const reviewQueuePosition = activeProposal
    ? proposals.findIndex((proposal) => proposal.id === activeProposal.id) + 1
    : 0;
  const nextProposal =
    activeProposal !== null && proposals.length > 1
      ? proposals[reviewQueuePosition % proposals.length]
      : null;

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!coordBusy && !checkinBusy) onOpenChange(next);
        }}
      >
        <DialogContent
          className="flex min-h-0 max-w-xl flex-col gap-0 overflow-hidden p-0 sm:max-h-[90vh] sm:flex-none"
          compactContentClassName="h-[calc(100dvh-var(--bb-drawer-keyboard-inset,0px))] max-h-[calc(100dvh-var(--bb-drawer-keyboard-inset,0px))] rounded-none border-0"
        >
          <DialogHeader className="shrink-0 space-y-1 border-b border-border px-5 py-4 pr-12">
            <DialogTitle className="flex flex-wrap items-center gap-2 text-base">
              Project coordinator
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none ${setupState.className}`}
              >
                {setupState.label}
              </span>
            </DialogTitle>
            <DialogDescription className="text-xs leading-5">
              Proposes Goals and cards from this project&apos;s current state. Proposals open in a
              full review dialog; check-ins run on BB Automations.
            </DialogDescription>
          </DialogHeader>

          <div
            role="tablist"
            aria-label="Coordinator sections"
            className="mx-5 mt-3 grid shrink-0 grid-cols-2 gap-1 rounded-lg border border-border bg-muted/40 p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "coordinator"}
              onClick={() => setTab("coordinator")}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab === "coordinator"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon name="MessageSquare" aria-hidden className="size-3.5" />
              Coordinator
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "checkins"}
              onClick={() => setTab("checkins")}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab === "checkins"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon name="Clock" aria-hidden className="size-3.5" />
              Check-ins
              <span
                aria-label={`${checkins.length} scheduled check-ins`}
                className={cn(
                  "inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none tabular-nums",
                  checkins.length === 0
                    ? "bg-background text-muted-foreground"
                    : "bg-foreground text-background",
                )}
              >
                {checkins.length}
              </span>
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <div className="grid gap-4">
              {tab === "coordinator" && proposals.length > 0 ? (
                <section className="grid gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      Waiting for your review
                    </h3>
                    <Badge variant="secondary" className="font-normal">
                      {proposals.length}
                    </Badge>
                  </div>
                  <div className="grid gap-1.5">
                    {proposals.map((proposal) => (
                      <button
                        key={proposal.id}
                        type="button"
                        onClick={() => openReview(proposal.id, true)}
                        className="flex w-full items-center gap-2.5 rounded-lg border border-border bg-muted/20 px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                          {proposal.kind === "goal" ? "Goal" : "Card"}
                        </span>
                        <span className="line-clamp-2 min-w-0 flex-1 break-words text-xs font-medium leading-4 text-foreground">
                          {proposal.title}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-foreground">
                          Review
                          <Icon name="ArrowRight" aria-hidden className="size-3.5" />
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              ) : null}

              {tab === "coordinator" && coordSetup?.planBound === false ? (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-500/[0.08] px-3 py-2 text-xs leading-5">
                  <Icon
                    name="AlertTriangle"
                    aria-hidden
                    className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                  />
                  <p className="min-w-0 flex-1 text-foreground">
                    <span className="font-medium">Plan stage is not bound.</span> Approving Goals
                    and auto-create Goal check-ins are paused.{" "}
                    <button
                      type="button"
                      className="font-medium underline underline-offset-2"
                      onClick={() => openFlow("plan")}
                    >
                      Open Plan stage
                    </button>
                  </p>
                </div>
              ) : null}

              {tab === "coordinator" ? (
                <section className="grid gap-2 rounded-xl border border-border bg-background p-3">
                  <label htmlFor={promptId} className="sr-only">
                    Message to the coordinator
                  </label>
                  <Textarea
                    id={promptId}
                    ref={promptRef}
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    placeholder="What should the coordinator do?"
                    disabled={coordBusy || checkinBusy}
                    maxLength={4000}
                    className="min-h-[104px] resize-y text-sm"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {COORDINATOR_HINTS.map((hint) => (
                      <button
                        key={hint.label}
                        type="button"
                        disabled={coordBusy}
                        className="rounded-full border border-border bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                        onClick={() => {
                          setPrompt(hint.message);
                          promptRef.current?.focus();
                        }}
                      >
                        {hint.label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        coordBusy ||
                        checkinBusy ||
                        prompt.trim() === "" ||
                        prompt.trim().length > 4000
                      }
                      onClick={() => void sendOnce()}
                    >
                      <Icon
                        name={coordBusy ? "Loader" : "MessageSquare"}
                        aria-hidden
                        className={cn("size-3.5", coordBusy && "animate-spin")}
                      />
                      {coordBusy ? "Sending…" : "Send to coordinator"}
                    </Button>
                  </div>
                </section>
              ) : null}

              {tab === "checkins" ? (
                <section className="grid gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      Scheduled check-ins{" "}
                      <span className="font-normal tracking-normal">
                        ({checkins.length}/{CHECKIN_MAX_COUNT})
                      </span>
                    </h3>
                    {checkins.length < CHECKIN_MAX_COUNT ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1.5 px-2 text-[11px]"
                        disabled={checkinBusy || coordBusy || checkinDraft !== null}
                        onClick={() => openNewCheckin()}
                      >
                        <Icon name="Plus" aria-hidden className="size-3.5" />
                        New check-in
                      </Button>
                    ) : null}
                  </div>

                  {checkinDraft !== null ? (
                    <section
                      ref={composerRef}
                      className={cn(
                        "grid gap-2 rounded-xl border bg-background p-3",
                        checkinDraft.automationId !== null
                          ? "border-foreground/40 shadow-sm"
                          : "border-border",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                          <Icon
                            name={checkinDraft.automationId !== null ? "Pencil" : "Plus"}
                            aria-hidden
                            className="size-3.5"
                          />
                          {checkinDraft.automationId !== null
                            ? `Editing ${checkinDraft.name}`
                            : "New check-in"}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-[11px]"
                          disabled={checkinBusy}
                          onClick={cancelCheckinEdit}
                        >
                          Cancel
                        </Button>
                      </div>
                      <label htmlFor={checkinPromptId} className="sr-only">
                        Check-in prompt
                      </label>
                      <Textarea
                        id={checkinPromptId}
                        ref={checkinPromptRef}
                        value={checkinMessage}
                        onChange={(event) => setCheckinMessage(event.target.value)}
                        placeholder="What should this check-in ask the coordinator?"
                        disabled={checkinBusy}
                        maxLength={COORDINATOR_CHECKIN_MAX_MESSAGE}
                        className="min-h-[104px] resize-y text-sm"
                      />
                      <p className="text-right text-[11px] text-muted-foreground">
                        {checkinMessage.trim().length}/{COORDINATOR_CHECKIN_MAX_MESSAGE} characters
                      </p>
                      {checkinDraft !== null && checkinSchedule !== null ? (
                        <div className="grid gap-2 rounded-lg border border-border bg-muted/20 p-3">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <Select
                              value={checkinSchedule.mode}
                              onValueChange={(value) =>
                                setCheckinSchedule({
                                  ...checkinSchedule,
                                  mode: value as CheckinScheduleMode,
                                })
                              }
                              disabled={checkinBusy}
                            >
                              <SelectTrigger
                                aria-label="Check-in repeat"
                                className="h-8 w-[170px] text-xs"
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="daily" className="text-xs">
                                  Every day
                                </SelectItem>
                                <SelectItem value="weekdays" className="text-xs">
                                  Weekdays
                                </SelectItem>
                                <SelectItem value="weekly" className="text-xs">
                                  Specific weekdays
                                </SelectItem>
                                <SelectItem value="monthly" className="text-xs">
                                  Monthly
                                </SelectItem>
                                <SelectItem value="custom" className="text-xs">
                                  Custom cron
                                </SelectItem>
                              </SelectContent>
                            </Select>
                            {checkinSchedule.mode === "custom" ? (
                              <Input
                                value={checkinDraft.cron}
                                onChange={(event) =>
                                  setCheckinDraft({ ...checkinDraft, cron: event.target.value })
                                }
                                disabled={checkinBusy}
                                aria-label="Check-in cron expression"
                                aria-invalid={checkinCronProblem !== null}
                                placeholder="0 9 * * *"
                                className="h-8 min-w-[180px] flex-1 font-mono text-xs"
                              />
                            ) : (
                              <>
                                <span className="text-muted-foreground">at</span>
                                <Input
                                  type="time"
                                  value={checkinSchedule.time}
                                  onChange={(event) => {
                                    const time = event.target.value.slice(0, 5);
                                    if (/^\d{2}:\d{2}$/.test(time)) {
                                      setCheckinSchedule({ ...checkinSchedule, time });
                                    }
                                  }}
                                  disabled={checkinBusy}
                                  aria-label="Check-in time"
                                  className="h-8 w-[104px] text-xs"
                                />
                                {checkinSchedule.mode === "monthly" ? (
                                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                                    on day
                                    <Select
                                      value={String(checkinSchedule.monthDay)}
                                      onValueChange={(value) =>
                                        setCheckinSchedule({
                                          ...checkinSchedule,
                                          monthDay: Number(value),
                                        })
                                      }
                                      disabled={checkinBusy}
                                    >
                                      <SelectTrigger
                                        aria-label="Day of month"
                                        className="h-8 w-[64px] text-xs"
                                      >
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {Array.from({ length: 31 }, (_, index) => index + 1).map(
                                          (day) => (
                                            <SelectItem
                                              key={day}
                                              value={String(day)}
                                              className="text-xs"
                                            >
                                              {day}
                                            </SelectItem>
                                          ),
                                        )}
                                      </SelectContent>
                                    </Select>
                                  </span>
                                ) : null}
                                {checkinSchedule.mode === "weekly" ? (
                                  <div
                                    role="group"
                                    aria-label="Days of week"
                                    className="flex flex-wrap gap-1"
                                  >
                                    {CHECKIN_WEEKDAY_SHORT.map((label, day) => {
                                      const active = checkinSchedule.weekdays.includes(day);
                                      return (
                                        <button
                                          key={label}
                                          type="button"
                                          aria-pressed={active}
                                          disabled={checkinBusy}
                                          onClick={() => {
                                            const next = active
                                              ? checkinSchedule.weekdays.filter((d) => d !== day)
                                              : [...checkinSchedule.weekdays, day].sort(
                                                  (a, b) => a - b,
                                                );
                                            if (next.length > 0) {
                                              setCheckinSchedule({
                                                ...checkinSchedule,
                                                weekdays: next,
                                              });
                                            }
                                          }}
                                          className={cn(
                                            "rounded-full border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-50",
                                            active
                                              ? "border-foreground/40 bg-foreground text-background"
                                              : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                                          )}
                                        >
                                          {label}
                                        </button>
                                      );
                                    })}
                                  </div>
                                ) : null}
                              </>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="text-muted-foreground">Timezone</span>
                            {timezoneChoices(checkinDraft.timezone).length > 0 ? (
                              <Select
                                value={checkinDraft.timezone}
                                onValueChange={(value) =>
                                  setCheckinDraft({ ...checkinDraft, timezone: value })
                                }
                                disabled={checkinBusy}
                              >
                                <SelectTrigger
                                  aria-label="Check-in timezone"
                                  className="h-8 min-w-[180px] flex-1 text-xs"
                                >
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent className="max-h-64">
                                  {timezoneChoices(checkinDraft.timezone).map((zone) => (
                                    <SelectItem key={zone} value={zone} className="text-xs">
                                      {zone}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            ) : (
                              <Input
                                value={checkinDraft.timezone}
                                onChange={(event) =>
                                  setCheckinDraft({ ...checkinDraft, timezone: event.target.value })
                                }
                                disabled={checkinBusy}
                                aria-label="Check-in timezone"
                                aria-invalid={!checkinTimezoneOk}
                                placeholder="Europe/Lisbon"
                                className="h-8 text-xs"
                              />
                            )}
                            <code className="ml-auto font-mono text-[11px] text-muted-foreground">
                              {checkinDraft.cron}
                            </code>
                          </div>
                        </div>
                      ) : null}
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span>
                          Runs {describeCron(checkinDraft.cron)} ({checkinDraft.timezone}) ·{" "}
                          {checkinPolicySummary(checkinDraft)}
                        </span>
                        <button
                          type="button"
                          disabled={checkinBusy}
                          aria-expanded={advancedOpen}
                          onClick={() => setAdvancedOpen((current) => !current)}
                          className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline underline-offset-2 disabled:opacity-50"
                        >
                          <Icon
                            name="ChevronDown"
                            aria-hidden
                            className={cn(
                              "size-3.5 transition-transform",
                              !advancedOpen && "-rotate-90",
                            )}
                          />
                          {advancedOpen ? "Hide options" : "Check-in options"}
                        </button>
                      </div>
                      {checkinCronProblem !== null ? (
                        <p role="alert" className="text-[11px] text-destructive">
                          {checkinCronProblem}
                        </p>
                      ) : null}
                      {!checkinTimezoneOk ? (
                        <p role="alert" className="text-[11px] text-destructive">
                          Unknown timezone — use an IANA name such as Europe/Lisbon.
                        </p>
                      ) : null}
                      {checkinPromptTooLong ? (
                        <p role="alert" className="text-[11px] text-destructive">
                          Check-in prompts are limited to {COORDINATOR_CHECKIN_MAX_MESSAGE}{" "}
                          characters ({checkinMessage.trim().length} used).
                        </p>
                      ) : null}

                      {advancedOpen ? (
                        <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3">
                          <label className="grid gap-1 text-[11px] font-medium text-muted-foreground">
                            Name
                            <Input
                              value={checkinDraft.name}
                              onChange={(event) =>
                                setCheckinDraft({ ...checkinDraft, name: event.target.value })
                              }
                              disabled={checkinBusy}
                              aria-label="Check-in name"
                              maxLength={120}
                              className="h-8 text-xs"
                            />
                          </label>
                          <div className="grid gap-2 border-t border-border pt-3">
                            <div>
                              <p className="text-xs font-medium text-foreground">Automation</p>
                              <p className="text-[11px] leading-4 text-muted-foreground">
                                Applies only to Goals proposed by this check-in. Leave all off to
                                approve everything yourself.
                              </p>
                            </div>
                            <label className="flex items-start gap-2.5">
                              <input
                                type="checkbox"
                                className="mt-0.5 size-4 shrink-0 accent-foreground"
                                checked={checkinDraft.autoCreateGoals}
                                disabled={
                                  checkinBusy ||
                                  (coordSetup?.planBound === false && !checkinDraft.autoCreateGoals)
                                }
                                onChange={(event) => {
                                  const checked = event.target.checked;
                                  setCheckinDraft({
                                    ...checkinDraft,
                                    autoCreateGoals: checked,
                                    autoApprovePlan: checked
                                      ? checkinDraft.autoApprovePlan
                                      : false,
                                  });
                                }}
                              />
                              <span className="min-w-0">
                                <span className="block text-xs font-medium text-foreground">
                                  Auto-create proposed Goals
                                </span>
                                <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                                  Creates the Goal and starts its planner instead of waiting for
                                  review.
                                </span>
                              </span>
                            </label>
                            <label className="flex items-start gap-2.5">
                              <input
                                type="checkbox"
                                className="mt-0.5 size-4 shrink-0 accent-foreground"
                                checked={checkinDraft.autoCreateCards}
                                disabled={checkinBusy}
                                onChange={(event) => {
                                  const checked = event.target.checked;
                                  setCheckinDraft({
                                    ...checkinDraft,
                                    autoCreateCards: checked,
                                    autoStartCards: checked ? checkinDraft.autoStartCards : false,
                                  });
                                }}
                              />
                              <span className="min-w-0">
                                <span className="block text-xs font-medium text-foreground">
                                  Auto-create proposed cards
                                </span>
                                <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                                  Creates cards the coordinator proposes without waiting for
                                  review. Off = proposed cards still wait for you.
                                </span>
                              </span>
                            </label>
                            <label
                              className={cn(
                                "flex items-start gap-2.5",
                                !checkinDraft.autoCreateCards && "opacity-55",
                              )}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 size-4 shrink-0 accent-foreground"
                                checked={checkinDraft.autoStartCards}
                                disabled={checkinBusy || !checkinDraft.autoCreateCards}
                                onChange={(event) =>
                                  setCheckinDraft({
                                    ...checkinDraft,
                                    autoStartCards: event.target.checked,
                                  })
                                }
                              />
                              <span className="min-w-0">
                                <span className="block text-xs font-medium text-foreground">
                                  Auto-start auto-created cards
                                </span>
                                <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                                  Approves the card and spawns its worker right away, so work starts
                                  without waiting for you.
                                </span>
                              </span>
                            </label>
                            <label
                              className={cn(
                                "flex items-start gap-2.5",
                                !checkinDraft.autoCreateGoals && "opacity-55",
                              )}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 size-4 shrink-0 accent-foreground"
                                checked={checkinDraft.autoApprovePlan}
                                disabled={
                                  checkinBusy ||
                                  !checkinDraft.autoCreateGoals ||
                                  coordSetup?.planBound === false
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
                                  Auto-approve the first plan
                                </span>
                                <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                                  Skips plan approval so workers can start as soon as the planner
                                  saves its first plan. Off = you approve the plan first.
                                </span>
                              </span>
                            </label>
                            <label
                              className={cn(
                                "flex items-start gap-2.5",
                                !checkinDraft.autoCreateGoals && "opacity-55",
                              )}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 size-4 shrink-0 accent-foreground"
                                checked={checkinDraft.autonomy === "auto"}
                                disabled={
                                  checkinBusy ||
                                  !checkinDraft.autoCreateGoals ||
                                  coordSetup?.planBound === false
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
                                  Auto-accept verified cards
                                </span>
                                <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                                  Accepts each card after verification passes, without waiting for
                                  you. Off = every card waits for your acceptance. Auto mode needs a
                                  verification command for every criterion; judged criteria block
                                  the card instead.
                                </span>
                              </span>
                            </label>
                            <label className="flex items-start gap-2.5">
                              <input
                                type="checkbox"
                                className="mt-0.5 size-4 shrink-0 accent-foreground"
                                checked={checkinDraft.freshThread}
                                disabled={checkinBusy}
                                onChange={(event) =>
                                  setCheckinDraft({
                                    ...checkinDraft,
                                    freshThread: event.target.checked,
                                  })
                                }
                              />
                              <span className="min-w-0">
                                <span className="block text-xs font-medium text-foreground">
                                  Fresh thread per check-in
                                </span>
                                <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                                  Each run messages a new hidden coordinator thread instead of reusing
                                  the stored thread with its accumulated history. Off = reuse the
                                  stored coordinator thread.
                                </span>
                              </span>
                            </label>
                            {coordSetup?.planBound === false ? (
                              <p className="rounded-md border border-amber-500/35 bg-amber-500/[0.08] px-2.5 py-2 text-[11px] leading-4 text-foreground">
                                <span className="font-medium">Plan stage is not bound.</span>{" "}
                                Auto-create Goals is unavailable; chat and normal check-ins still
                                work.{" "}
                                <button
                                  type="button"
                                  className="font-medium underline underline-offset-2"
                                  onClick={() => openFlow("plan")}
                                >
                                  Open Plan stage
                                </button>
                              </p>
                            ) : null}
                          </div>

                          <details className="text-[11px]">
                            <summary className="cursor-pointer select-none font-medium text-muted-foreground">
                              Exact automation script
                            </summary>
                            <code className="mt-1.5 block break-all rounded bg-background/70 p-2 font-mono text-[11px] text-foreground">
                              {checkinScript(projectId, checkinMessage.trim(), checkinDraft)}
                            </code>
                          </details>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          disabled={!checkinCanSave}
                          onClick={() => void saveCheckin()}
                        >
                          <Icon
                            name={checkinBusy ? "Loader" : "Clock"}
                            aria-hidden
                            className={cn("size-3.5", checkinBusy && "animate-spin")}
                          />
                          {checkinBusy
                            ? "Saving…"
                            : checkinDraft.automationId !== null
                              ? "Save check-in"
                              : "Schedule check-in"}
                        </Button>
                      </div>
                    </section>
                  ) : null}

                  {checkins.length === 0 && checkinDraft === null ? (
                    <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs leading-5 text-muted-foreground">
                      No check-ins scheduled. Use{" "}
                      <span className="font-medium text-foreground">New check-in</span> above to
                      message the coordinator on a schedule.
                    </p>
                  ) : null}

                  {checkins.length >= CHECKIN_MAX_COUNT ? (
                    <p className="text-[11px] text-muted-foreground">
                      Maximum {CHECKIN_MAX_COUNT} check-ins reached. Remove one to add another.
                    </p>
                  ) : null}

                  {checkins.length > 0 ? (
                    <div className="grid gap-1.5">
                      {checkins.map((checkin) => {
                        const editing = checkinDraft?.automationId === checkin.automationId;
                        const confirming = checkinRemoveId === checkin.automationId;
                        return (
                          <div
                            key={checkin.automationId}
                            className={cn(
                              "rounded-lg border px-3 py-2",
                              editing
                                ? "border-foreground/40 bg-muted/30"
                                : "border-border/70 bg-background/60",
                            )}
                          >
                            <div className="min-w-0">
                              <p className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                                <span className="break-words">{checkin.name}</span>
                                {editing ? (
                                  <Badge variant="secondary" className="font-normal">
                                    Editing
                                  </Badge>
                                ) : null}
                              </p>
                              <p className="mt-0.5 text-[11px] text-muted-foreground">
                                {describeCron(checkin.cron)} ({checkin.timezone}) ·{" "}
                                <span className="font-mono">{checkin.cron}</span>
                              </p>
                              <p
                                className="mt-1 line-clamp-2 break-words text-[11px] leading-4 text-foreground"
                                title={checkin.message}
                              >
                                {checkin.message}
                              </p>
                              <p className="mt-1 break-words text-[11px] leading-4 text-muted-foreground">
                                {checkinPolicySummary(checkin)}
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
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 gap-1.5 px-2 text-[11px]"
                                disabled={checkinBusy || coordBusy}
                                onClick={() => editCheckin(checkin)}
                              >
                                <Icon name="Pencil" aria-hidden className="size-3.5" />
                                Edit
                              </Button>
                              {confirming ? (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="destructive"
                                    className="h-7 gap-1.5 px-2 text-[11px]"
                                    disabled={checkinBusy || coordBusy}
                                    onClick={() => void removeCheckin(checkin.automationId)}
                                  >
                                    <Icon name="Trash2" aria-hidden className="size-3.5" />
                                    Confirm remove
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="h-7 px-2 text-[11px]"
                                    disabled={checkinBusy || coordBusy}
                                    onClick={() => setCheckinRemoveId(null)}
                                  >
                                    Cancel
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 gap-1.5 border-destructive/30 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                                  disabled={checkinBusy || coordBusy}
                                  onClick={() => setCheckinRemoveId(checkin.automationId)}
                                >
                                  <Icon name="Trash2" aria-hidden className="size-3.5" />
                                  Remove
                                </Button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}

                  <p className="text-[11px] leading-4 text-muted-foreground">
                    Check-ins reuse this project&apos;s coordinator thread by default unless Fresh
                    thread per check-in is enabled. Manage, pause or inspect runs of the
                    underlying BB automations in Automations.
                  </p>
                </section>
              ) : null}

              {tab === "coordinator" && coordLastRun !== null ? (
                <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">
                      Last run: {coordLastRun.outcome}
                    </p>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">
                      {coordLastRun.summary !== "" ? coordLastRun.summary : "No summary recorded."}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 shrink-0 px-2 text-[11px]"
                    onClick={() => {
                      onOpenChange(false);
                      navigate.toThread(coordLastRun.threadId, { split: true });
                    }}
                  >
                    Open run
                  </Button>
                </div>
              ) : null}

              {tab === "coordinator" && coordThread !== null ? (
                <div className="flex items-start justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
                  <div className="min-w-0">
                    <p className="line-clamp-2 break-words text-xs leading-5 text-muted-foreground">
                      {coordThread.lastMessage !== ""
                        ? `Last sent: ${coordThread.lastMessage}`
                        : "No message sent to this thread yet."}
                    </p>
                    {!coordThread.usable ? (
                      <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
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
                        onOpenChange(false);
                        navigate.toThread(coordThread.threadId, { split: true });
                      }}
                    >
                      Open thread
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {tab === "coordinator" ? (
                <details className="group rounded-lg border border-border/80 bg-muted/15 px-3 py-2.5 text-xs text-muted-foreground">
                <summary className="flex cursor-pointer list-none select-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-foreground">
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
                                coordSetup.coordinatorBound ? SETUP_BADGE.ok : SETUP_BADGE.danger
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
                              onClick={() => openFlow("coordinator")}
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
                              onClick={() => openFlow("plan")}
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
                                  onClick={() =>
                                    openFlow(coordSetup.unboundTaskRoutes[0]?.stage)
                                  }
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
                                  onClick={openTeam}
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
                        One per project, reused with a fresh digest and state. An archived or
                        missing thread starts a new one.
                      </dd>
                      <dt className="font-medium text-foreground">Proposals</dt>
                      <dd className="text-muted-foreground">
                        The coordinator only proposes. Each proposal opens in a full review dialog
                        where you approve it, dismiss it, or annotate it and request changes.
                      </dd>
                      <dt className="font-medium text-foreground">Automation</dt>
                      <dd className="text-muted-foreground">
                        A check-in policy can opt into auto-creating Goals, approving their first
                        plan and auto-accepting verified cards. Any gate left off waits for you.
                      </dd>
                    </dl>
                  </div>
                </div>
                </details>
              ) : null}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {activeProposal !== null ? (
        <CoordinatorProposalDialog
          key={activeProposal.id}
          proposal={activeProposal}
          queueLength={proposals.length}
          queuePosition={reviewQueuePosition}
          planBound={coordSetup?.planBound !== false}
          autonomy={proposalAutonomy[activeProposal.id] ?? "auto"}
          onAutonomyChange={(value) =>
            setProposalAutonomy((current) => ({ ...current, [activeProposal.id]: value }))
          }
          onClose={closeReview}
          onNext={
            nextProposal === null
              ? null
              : () => {
                  setReviewId(nextProposal.id);
                }
          }
          onApprove={(autonomy) => decideProposal(activeProposal, "approve", { autonomy })}
          onDismiss={() => decideProposal(activeProposal, "dismiss")}
          onRequestChanges={(feedback) =>
            decideProposal(activeProposal, "request_changes", { feedback })
          }
        />
      ) : null}
    </>
  );
}

function CoordinatorProposalDialog({
  proposal,
  queueLength,
  queuePosition,
  planBound,
  autonomy,
  onAutonomyChange,
  onClose,
  onNext,
  onApprove,
  onDismiss,
  onRequestChanges,
}: {
  proposal: CoordinatorProposalView;
  queueLength: number;
  queuePosition: number;
  planBound: boolean;
  autonomy: CoordinatorRunAutonomy;
  onAutonomyChange: (autonomy: CoordinatorRunAutonomy) => void;
  onClose: () => void;
  onNext: (() => void) | null;
  onApprove: (autonomy: CoordinatorRunAutonomy) => Promise<void>;
  onDismiss: () => Promise<void>;
  onRequestChanges: (feedback: ReturnType<typeof planReviewFeedbackPayload>) => Promise<void>;
}) {
  const [annotations, setAnnotations] = useState<PlanReviewAnnotation[]>([]);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<"approve" | "dismiss" | "changes" | null>(null);

  const busy = pending !== null;
  const isGoal = proposal.kind === "goal";
  const canApprove = !isGoal || planBound;
  const canRequestChanges = annotations.length > 0 || comment.trim() !== "";

  const run = async (kind: "approve" | "dismiss" | "changes", action: () => Promise<void>) => {
    if (busy) return;
    setPending(kind);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setPending(null);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent
        className="flex min-h-0 max-w-3xl flex-1 flex-col gap-2 overflow-hidden p-4 sm:max-h-[90vh] sm:flex-none sm:gap-2.5 sm:p-5"
        compactContentClassName="h-[calc(100dvh-var(--bb-drawer-keyboard-inset,0px))] max-h-[calc(100dvh-var(--bb-drawer-keyboard-inset,0px))] rounded-none border-0"
      >
        <DialogHeader className="shrink-0 space-y-1">
          <DialogTitle className="grid gap-1">
            <span className="flex min-w-0 items-center gap-2 overflow-x-auto pr-6 [&>*]:shrink-0 [&>*]:whitespace-nowrap sm:flex-wrap sm:overflow-visible">
              <span>{isGoal ? "Review goal proposal" : "Review card proposal"}</span>
              <Badge variant="secondary" className="font-normal">
                {isGoal ? "Goal" : "Card"}
              </Badge>
              {proposal.taskKind !== null ? (
                <Badge variant="outline" className="font-normal">
                  {proposal.taskKind}
                </Badge>
              ) : null}
              {proposal.deps !== null && proposal.deps.length > 0 ? (
                <Badge variant="outline" className="font-normal">
                  Waits for {proposal.deps.join(", ")}
                </Badge>
              ) : null}
              {queueLength > 1 ? (
                <Badge variant="secondary" className="font-normal">
                  {queuePosition} of {queueLength} awaiting approval
                </Badge>
              ) : null}
            </span>
            <span
              className="line-clamp-1 text-sm font-normal leading-5 text-foreground sm:line-clamp-2"
              title={proposal.title}
            >
              {proposal.title}
            </span>
          </DialogTitle>
          <DialogDescription className="text-xs leading-4 text-muted-foreground">
            {isGoal
              ? "Approve to create the Goal and start planning · Request changes sends your annotations and comment to the coordinator."
              : "Approve to add this as a proposed card on the board · Request changes sends your annotations and comment to the coordinator."}
          </DialogDescription>
        </DialogHeader>

        {isGoal ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2">
            <div className="min-w-0">
              <p className="text-xs font-medium text-foreground">
                Card acceptance after approval
              </p>
              <p className="text-[11px] leading-4 text-muted-foreground">
                Choose whether verified cards wait for your acceptance.
              </p>
            </div>
            <Select
              value={autonomy}
              onValueChange={(value) => onAutonomyChange(value as CoordinatorRunAutonomy)}
              disabled={busy || !planBound}
            >
              <SelectTrigger
                aria-label="Card acceptance for proposed goal"
                className="h-8 w-[230px] max-w-full text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto" className="text-xs">
                  Auto-accept verified cards
                </SelectItem>
                <SelectItem value="supervised" className="text-xs">
                  Wait for my acceptance
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : null}

        {isGoal && !planBound ? (
          <p className="shrink-0 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs leading-5 text-destructive">
            <span className="font-medium">Plan stage is unbound.</span> Bind a role to Plan in
            Flow → Pipeline before approving this Goal.
          </p>
        ) : null}

        <AnnotatedPlan
          plan={proposalMarkdown(proposal)}
          annotations={annotations}
          onAnnotationsChange={setAnnotations}
          disabled={busy}
          className="min-h-0 flex-1 sm:min-h-[10rem]"
        />

        <div className="shrink-0 border-t border-border pt-2">
          <PlanReviewResponse
            comment={comment}
            onCommentChange={setComment}
            busy={busy}
            pending={pending === "dismiss" ? null : pending}
            error={error}
            cancelLabel="Close"
            onCancel={onClose}
            extraActions={
              <>
                {onNext !== null ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={onNext}
                  >
                    <Icon name="ArrowRight" aria-hidden className="size-3.5" />
                    Next proposal
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-busy={pending === "dismiss" || undefined}
                  onClick={() => void run("dismiss", onDismiss)}
                >
                  <Icon
                    name={pending === "dismiss" ? "Loader" : "X"}
                    aria-hidden
                    className={cn("size-3.5", pending === "dismiss" && "animate-spin")}
                  />
                  {pending === "dismiss" ? "Dismissing…" : "Dismiss"}
                </Button>
              </>
            }
            onRequestChanges={() =>
              void run("changes", () =>
                onRequestChanges(planReviewFeedbackPayload(annotations, comment)),
              )
            }
            requestDisabled={!canRequestChanges}
            onApprove={() => void run("approve", () => onApprove(autonomy))}
            approveLabel={isGoal ? "Approve & plan" : "Approve card"}
            approveDisabled={!canApprove}
            className="rounded-none border-0 p-0"
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
