import { useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import type { PlanningSession } from "@/lib/planning";
import {
  missingPlanningAnswers,
  planningAnswersPayload,
  planningGate,
  planningTargetSession,
  planningSteps,
  PLANNING_STRATEGIES,
  type PlanningAnswerRecord,
  type PlanningGate,
  type PlanningInterfaceContrast,
  type PlanningInterfaceOption,
  type PlanningQuestionItem,
  type PlanningStep,
  type PlanningStepState,
} from "@/lib/planning-view";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const POLL_MS = 1200;

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * Polls the newest planning session started for this Goal or thread Run
 * (planning session targetId = goal or run id) while it is planning.
 */
export function useGoalPlanningSession(projectId: string, goalId: string | null, active: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [session, setSession] = useState<PlanningSession | null>(null);
  useEffect(() => {
    setSession(null);
    if (!active || projectId === "" || goalId === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sessionId: string | null = null;
    const poll = async (): Promise<void> => {
      try {
        if (sessionId === null) {
          const listed = await rpc.call("planning_list", { projectId });
          if (cancelled) return;
          const match = planningTargetSession(
            listed.sessions as unknown as PlanningSession[],
            goalId,
          );
          sessionId = match === null ? null : match.id;
          setSession(match);
        } else {
          const got = await rpc.call("planning_get", { sessionId });
          if (cancelled) return;
          const next = (got.session as unknown as PlanningSession | null) ?? null;
          if (next === null || next.targetId !== goalId) {
            sessionId = null;
            setSession(null);
          } else {
            setSession(next);
          }
        }
      } catch {
        // Keep the last known session; a transient read error should not blank the panel.
      }
      if (!cancelled) timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active, projectId, goalId, rpc]);
  return { session, accept: setSession };
}

const STEP_STYLES: Record<PlanningStepState, { icon: string; className: string; spin: boolean }> = {
  done: { icon: "Check", className: "border-emerald-600/40 text-emerald-700 dark:text-emerald-400", spin: false },
  current: { icon: "Loader", className: "border-primary/50 text-foreground", spin: true },
  waiting: { icon: "MessageSquare", className: "border-primary bg-primary/5 text-foreground", spin: false },
  failed: { icon: "AlertTriangle", className: "border-destructive/50 text-destructive", spin: false },
  skipped: { icon: "Square", className: "border-border text-muted-foreground", spin: false },
  pending: { icon: "Play", className: "border-border text-muted-foreground", spin: false },
};

export function StructuredPlanningPanel({
  session,
  onSession,
}: {
  session: PlanningSession;
  onSession: (session: PlanningSession) => void;
}) {
  const steps = planningSteps(session);
  const gate = planningGate(session);
  // A new gate (or a new generation/version of one) gets fresh drafts and errors.
  const gateKey = `${session.id}:${session.generation}:${session.waitingFor ?? ""}:${session.version}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
      <PlanningProgress session={session} steps={steps} />
      {gate === null ? (
        <PlanningStatus session={session} />
      ) : (
        <PlanningGateForm key={gateKey} session={session} gate={gate} onSession={onSession} />
      )}
    </div>
  );
}

function PlanningProgress({
  session,
  steps,
}: {
  session: PlanningSession;
  steps: PlanningStep[];
}) {
  const done = steps.filter((step) => step.state === "done").length;
  return (
    <div className="shrink-0 space-y-2 rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-foreground">
          {PLANNING_STRATEGIES[session.mode].label} planning
        </span>
        <span
          className="font-mono text-[11px] text-muted-foreground"
          title={`Planning session ${session.id}`}
        >
          {session.id.slice(0, 12)} · gen {session.generation} · v{session.version}
        </span>
        <Badge variant="outline" className="ml-auto font-normal">
          {done} of {steps.length} stages
        </Badge>
      </div>
      <ol className="flex flex-wrap gap-1.5" aria-label="Planning progress">
        {steps.map((step) => {
          const style = STEP_STYLES[step.state];
          return (
            <li
              key={step.id}
              data-stage={step.id}
              data-state={step.state}
              title={step.note ?? undefined}
              className={cn(
                "flex items-center gap-1.5 rounded-md border px-1.5 py-1 text-[11px]",
                style.className,
              )}
            >
              <Icon
                name={style.icon}
                aria-hidden
                className={cn("size-3.5 shrink-0", style.spin && "animate-spin")}
              />
              <span>{step.label}</span>
              {step.state === "waiting" ? (
                <span className="text-[10px] font-medium uppercase tracking-wide">needs you</span>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function PlanningStatus({ session }: { session: PlanningSession }) {
  if (session.status === "failed" || session.status === "cancelled") {
    return (
      <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-5 text-destructive">
        {session.error ?? `Planning ${session.status}.`}
      </p>
    );
  }
  if (session.status === "complete") {
    return (
      <p className="text-xs leading-5 text-muted-foreground">
        Planning finished — the plan opens for review.
      </p>
    );
  }
  const current =
    planningSteps(session).find((step) => step.state === "current")?.label ?? session.stage;
  return (
    <p className="flex items-center gap-2 text-xs text-muted-foreground">
      <Icon name="Loader" aria-hidden className="size-3.5 shrink-0 animate-spin" />
      Running {current}… this view updates as stages finish.
    </p>
  );
}

function GateError({ error }: { error: string | null }) {
  if (error === null) return null;
  return (
    <p role="alert" className="text-xs leading-5 text-destructive">
      {error}
    </p>
  );
}

function PlanningGateForm({
  session,
  gate,
  onSession,
}: {
  session: PlanningSession;
  gate: PlanningGate;
  onSession: (session: PlanningSession) => void;
}) {
  switch (gate.kind) {
    case "questions":
      return (
        <QuestionsGate
          session={session}
          items={gate.items}
          answered={gate.answered}
          onSession={onSession}
        />
      );
    case "first-reaction":
      return (
        <FirstReactionGate
          session={session}
          prompt={gate.prompt}
          shapeScope={gate.shapeScope}
          onSession={onSession}
        />
      );
    case "interface-pick":
      return (
        <InterfacePickGate
          session={session}
          options={gate.options}
          contrast={gate.contrast}
          firstReaction={gate.firstReaction}
          onSession={onSession}
        />
      );
    case "interface-decision":
      return (
        <InterfaceDecisionGate
          session={session}
          contrast={gate.contrast}
          decisionQuestion={gate.decisionQuestion}
          briefReason={gate.briefReason}
          onSession={onSession}
        />
      );
  }
}

function AnsweredList({ records }: { records: PlanningAnswerRecord[] }) {
  return (
    <div className="space-y-1 rounded-md border border-border/70 bg-muted/25 px-2.5 py-2 text-xs">
      <p className="font-medium text-foreground">Recorded answers</p>
      <ul className="space-y-1">
        {records.map((record, index) => (
          <li key={`${record.id ?? "answer"}:${index}`} className="flex items-start gap-1.5">
            {record.id !== null ? (
              <Badge variant="outline" className="font-mono text-[10px]">
                {record.id}
              </Badge>
            ) : null}
            <span className="min-w-0 text-muted-foreground">
              {record.question !== null ? <span className="text-foreground">{record.question} </span> : null}
              {record.answer}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function QuestionsGate({
  session,
  items,
  answered,
  onSession,
}: {
  session: PlanningSession;
  items: PlanningQuestionItem[];
  answered: PlanningAnswerRecord[];
  onSession: (session: PlanningSession) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (): Promise<void> => {
    const missing = missingPlanningAnswers(items, drafts);
    if (missing.length > 0) {
      setError(`Answer every question before sending — still empty: ${missing.join(", ")}.`);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const result = await rpc.call("planning_answer_questions", {
        sessionId: session.id,
        generation: session.generation,
        version: session.version,
        answers: planningAnswersPayload(items, drafts),
      });
      onSession(result.session as unknown as PlanningSession);
    } catch (cause) {
      setError(`Could not send answers: ${errorMessage(cause)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2.5">
      <p className="text-xs leading-5 text-muted-foreground">
        The planner paused for your answers. Each answer is recorded under its question id.
      </p>
      {answered.length > 0 ? <AnsweredList records={answered} /> : null}
      {items.map((item) => {
        const inputId = `${session.id}-${item.id}`;
        return (
          <div key={item.id} data-question={item.id} className="space-y-1">
            <label htmlFor={inputId} className="flex items-start gap-1.5 text-xs">
              <Badge variant="outline" className="font-mono text-[10px]">
                {item.id}
              </Badge>
              <span className="font-medium leading-5 text-foreground">{item.text}</span>
            </label>
            <Textarea
              id={inputId}
              rows={2}
              disabled={busy}
              value={drafts[item.id] ?? ""}
              onChange={(event) =>
                setDrafts((previous) => ({ ...previous, [item.id]: event.target.value }))
              }
              placeholder="Your answer"
              className="resize-y text-sm"
            />
          </div>
        );
      })}
      <GateError error={error} />
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          className="h-8 gap-1.5 rounded-lg text-xs"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void submit()}
        >
          <Icon
            name={busy ? "Loader" : "MessageSquare"}
            aria-hidden
            className={cn("size-3.5", busy && "animate-spin")}
          />
          {busy ? "Sending…" : "Send answers"}
        </Button>
      </div>
    </div>
  );
}

function FirstReactionGate({
  session,
  prompt,
  shapeScope,
  onSession,
}: {
  session: PlanningSession;
  prompt: string;
  shapeScope: string;
  onSession: (session: PlanningSession) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = `${session.id}-first-reaction`;
  const submit = async (): Promise<void> => {
    const trimmed = text.trim();
    if (trimmed === "") {
      setError("Write your first reaction before sending.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const result = await rpc.call("planning_first_reaction", {
        sessionId: session.id,
        generation: session.generation,
        version: session.version,
        text: trimmed,
      });
      onSession(result.session as unknown as PlanningSession);
    } catch (cause) {
      setError(`Could not send your first reaction: ${errorMessage(cause)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2.5">
      <p className="text-xs leading-5 text-muted-foreground">
        {shapeScope === "" ? null : (
          <>
            Shape: <span className="text-foreground">{shapeScope}</span>.{" "}
          </>
        )}
        Record your instinct before seeing any interface options; the generator never sees it.
      </p>
      <label htmlFor={inputId} className="block text-xs font-medium text-foreground">
        {prompt}
      </label>
      <Textarea
        id={inputId}
        rows={2}
        disabled={busy}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="Your first reaction"
        className="resize-y text-sm"
      />
      <GateError error={error} />
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          className="h-8 gap-1.5 rounded-lg text-xs"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void submit()}
        >
          <Icon
            name={busy ? "Loader" : "MessageSquare"}
            aria-hidden
            className={cn("size-3.5", busy && "animate-spin")}
          />
          {busy ? "Sending…" : "Send first reaction"}
        </Button>
      </div>
    </div>
  );
}

function ContrastNotes({ contrast }: { contrast: PlanningInterfaceContrast | null }) {
  if (contrast === null) return null;
  const lines = [
    contrast.recommendation === "" ? "" : `Model suggestion (not a decision): ${contrast.recommendation}`,
    contrast.routeReason === "" ? "" : contrast.routeReason,
    contrast.challenge === "" ? "" : `Open question: ${contrast.challenge}`,
  ].filter((line) => line !== "");
  if (lines.length === 0) return null;
  return (
    <ul className="space-y-0.5 rounded-md border border-border/70 bg-muted/25 px-2.5 py-2 text-xs leading-5 text-muted-foreground">
      {lines.map((line, index) => (
        <li key={index}>{line}</li>
      ))}
    </ul>
  );
}

function InterfacePickGate({
  session,
  options,
  contrast,
  firstReaction,
  onSession,
}: {
  session: PlanningSession;
  options: PlanningInterfaceOption[];
  contrast: PlanningInterfaceContrast | null;
  firstReaction: string | null;
  onSession: (session: PlanningSession) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [selected, setSelected] = useState<string | null>(
    options.find((option) => option.picked)?.id ?? null,
  );
  const [agrees, setAgrees] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (): Promise<void> => {
    if (selected === null) {
      setError("Pick one option first.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const result = await rpc.call("planning_interface_pick", {
        sessionId: session.id,
        generation: session.generation,
        version: session.version,
        optionId: selected,
        ...(note.trim() === "" ? {} : { agreementNote: note.trim() }),
        ...(firstReaction === null ? {} : { agreesWithFirstReaction: agrees }),
      });
      onSession(result.session as unknown as PlanningSession);
    } catch (cause) {
      setError(`Could not record your pick: ${errorMessage(cause)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2.5">
      <p className="text-xs leading-5 text-muted-foreground">
        Pick one direction. The others are recorded as rejected and the chosen id goes into the plan.
      </p>
      {firstReaction !== null ? (
        <p className="rounded-md border border-border/70 bg-muted/25 px-2.5 py-1.5 text-xs leading-5 text-muted-foreground">
          Your first reaction: <span className="text-foreground">{firstReaction}</span>
        </p>
      ) : null}
      <ContrastNotes contrast={contrast} />
      <fieldset className="grid gap-2" disabled={busy}>
        <legend className="sr-only">Interface options</legend>
        {options.map((option) => (
          <label
            key={option.id}
            data-option={option.id}
            className={cn(
              "flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-xs transition-colors",
              selected === option.id
                ? "border-primary bg-primary/5"
                : "border-border hover:bg-muted/40",
              option.rejected && "cursor-not-allowed opacity-60",
            )}
          >
            <input
              type="radio"
              name={`interface-${session.id}`}
              className="mt-0.5 accent-primary"
              checked={selected === option.id}
              disabled={busy || option.rejected}
              onChange={() => setSelected(option.id)}
            />
            <span className="min-w-0 space-y-0.5">
              <span className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="font-mono text-[10px]">
                  {option.id}
                </Badge>
                <span className="font-medium text-foreground">{option.title}</span>
                {option.hybrid ? (
                  <Badge variant="secondary" className="font-normal">
                    Hybrid
                  </Badge>
                ) : null}
                {option.rejected ? (
                  <Badge variant="outline" className="font-normal text-muted-foreground">
                    Rejected
                  </Badge>
                ) : null}
              </span>
              {option.summary === "" ? null : (
                <span className="block leading-relaxed text-muted-foreground">{option.summary}</span>
              )}
              {option.acceptedSacrifice === "" ? null : (
                <span className="block leading-relaxed text-muted-foreground">
                  Gives up: {option.acceptedSacrifice}
                </span>
              )}
            </span>
          </label>
        ))}
      </fieldset>
      {firstReaction === null ? null : (
        <label className="flex items-center gap-2 text-xs">
          <Checkbox
            checked={agrees}
            disabled={busy}
            onCheckedChange={(value) => setAgrees(value === true)}
          />
          <span>My pick agrees with my first reaction</span>
        </label>
      )}
      <Textarea
        rows={2}
        disabled={busy}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="Optional note on why this pick"
        aria-label="Agreement note"
        className="resize-y text-sm"
      />
      <GateError error={error} />
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          className="h-8 gap-1.5 rounded-lg text-xs"
          disabled={busy || selected === null}
          aria-busy={busy || undefined}
          onClick={() => void submit()}
        >
          <Icon
            name={busy ? "Loader" : "Check"}
            aria-hidden
            className={cn("size-3.5", busy && "animate-spin")}
          />
          {busy ? "Recording…" : selected === null ? "Pick an option" : `Pick option ${selected}`}
        </Button>
      </div>
    </div>
  );
}

function InterfaceDecisionGate({
  session,
  contrast,
  decisionQuestion,
  briefReason,
  onSession,
}: {
  session: PlanningSession;
  contrast: PlanningInterfaceContrast | null;
  decisionQuestion: string;
  briefReason: string;
  onSession: (session: PlanningSession) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = `${session.id}-interface-decision`;
  const repairIds = contrast?.repairIds ?? [];
  const repairUsed = (session.interfaceRepair?.count ?? 0) >= 1;
  const canRepair = repairIds.length > 0 && !repairUsed;
  const resolve = async (
    action: "answer" | "repair",
    challenge: string | undefined,
  ): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      const trimmed = answer.trim();
      const result = await rpc.call("planning_interface_resolve", {
        sessionId: session.id,
        generation: session.generation,
        version: session.version,
        action,
        ...(action === "answer"
          ? { answer: trimmed, ...(challenge === undefined ? {} : { challenge }) }
          : { repairIds, ...(challenge === undefined ? {} : { challenge }) }),
      });
      onSession(result.session as unknown as PlanningSession);
    } catch (cause) {
      setError(
        `Could not ${action === "repair" ? "repair the options" : "send your answer"}: ${errorMessage(cause)}`,
      );
    } finally {
      setBusy(false);
    }
  };
  const submit = async (): Promise<void> => {
    const trimmed = answer.trim();
    if (trimmed === "") {
      setError("Answer the interface question before sending.");
      return;
    }
    await resolve("answer", session.challenge === "" ? undefined : session.challenge);
  };
  const submitRepair = async (): Promise<void> => {
    const challenge = answer.trim() !== "" ? answer.trim() : (contrast?.challenge ?? "");
    await resolve("repair", challenge === "" ? undefined : challenge);
  };
  return (
    <div className="space-y-2.5">
      <p className="text-xs leading-5 text-muted-foreground">
        The interface comparison could not settle a direction on its own.
        {contrast === null ? "" : ` Route: ${contrast.route}.`}
      </p>
      <ContrastNotes contrast={contrast} />
      <label htmlFor={inputId} className="block text-xs font-medium text-foreground">
        {decisionQuestion === "" ? "What should the planner do next?" : decisionQuestion}
      </label>
      {briefReason === "" ? null : (
        <p className="text-xs text-muted-foreground">{briefReason}</p>
      )}
      <Textarea
        id={inputId}
        rows={2}
        disabled={busy}
        value={answer}
        onChange={(event) => setAnswer(event.target.value)}
        placeholder="Your answer"
        className="resize-y text-sm"
      />
      <GateError error={error} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {canRepair ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 rounded-lg text-xs"
            disabled={busy}
            onClick={() => void submitRepair()}
          >
            <Icon name="RotateCcw" aria-hidden className="size-3.5" />
            Repair options
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          className="h-8 gap-1.5 rounded-lg text-xs"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void submit()}
        >
          <Icon
            name={busy ? "Loader" : "MessageSquare"}
            aria-hidden
            className={cn("size-3.5", busy && "animate-spin")}
          />
          {busy ? "Sending…" : "Send answer"}
        </Button>
      </div>
    </div>
  );
}
