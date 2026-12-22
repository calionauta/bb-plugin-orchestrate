import { useCallback, useEffect, useRef, useState } from "react";
import { useBbNavigate, useComposer, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import {
  addOrchestrateInvocation,
  decisionErrorCopy,
  detectorActive,
  isOrchestrateInvocation,
  percent,
  stripOrchestrateInvocation,
  suggestionDelayMs,
  withOrchestrateCommandMention,
} from "@/lib/decision-copy";
import {
  useDecisionConfig,
  type ChoiceOutcomeView,
  type DecisionResult,
  type RunConfigResult,
} from "@/components/decision-ui";
import {
  clearComposerDetectorPhase,
  setComposerDetectorPhase,
  useComposerDetectorMuted,
  useComposerDetectorPhase,
} from "@/components/detector-state";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

const SUBMIT_SELECTOR = 'button[type="submit"][data-promptbox-submit-action]';
const EDITOR_SELECTOR = "[data-promptbox-editor-content]";
const TYPEAHEAD_SELECTOR = "[data-promptbox-typeahead-menu]";
const SUGGEST_FAILURE_COOLDOWN_MS = 60_000;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function BannerCard({
  icon,
  tone = "neutral",
  title,
  subtitle,
  children,
}: {
  icon: React.ReactNode;
  tone?: "neutral" | "success" | "warning" | "error";
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div
      aria-live="polite"
      className={cn(
        "mb-2 rounded-xl border bg-card px-3 py-2.5 text-sm shadow-sm",
        tone === "error" ? "border-destructive/40" : "border-border/80",
      )}
    >
      <div className="flex items-center gap-3">
        <div
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-full",
            tone === "success" && "bg-primary/10 text-primary",
            tone === "warning" && "bg-muted text-muted-foreground",
            tone === "error" && "bg-destructive/10 text-destructive",
            tone === "neutral" && "bg-muted text-muted-foreground",
          )}
        >
          {icon}
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 leading-5">
          <span className="font-medium text-foreground">{title}</span>
          {subtitle === undefined ? null : (
            <span className="text-xs text-muted-foreground">{subtitle}</span>
          )}
        </div>
      </div>
      {children === undefined || children === null ? null : (
        <div className="mt-2 pl-10">{children}</div>
      )}
    </div>
  );
}

type ResultRecord = {
  text: string;
  mode: "gate" | "suggest";
  outcome: DecisionResult;
  runConfig: RunConfigResult | null;
  lane: "full" | "lite" | null;
  autonomy: "supervised" | "auto";
  advisedLane: "full" | "lite" | null;
  advisedAutonomy: "supervised" | "auto";
};

type RunConfigPatch = {
  lane?: "full" | "lite" | null;
  autonomy?: "supervised" | "auto";
};

function RunConfigControls({
  lane,
  autonomy,
  advisedLane,
  advisedAutonomy,
  onChange,
  disabled = false,
}: {
  lane: "full" | "lite" | null;
  autonomy: "supervised" | "auto";
  advisedLane: "full" | "lite" | null;
  advisedAutonomy: "supervised" | "auto";
  onChange: (patch: RunConfigPatch) => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const laneLabel = lane === null ? "decided at preflight" : lane === "full" ? "Full" : "Lite";
  const changed = lane !== advisedLane || autonomy !== advisedAutonomy;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">
        Run: {laneLabel} · {autonomy}
      </span>
      {changed ? <span className="text-[11px]">(your override)</span> : null}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-[11px]"
        disabled={disabled}
        onClick={() => setEditing((value) => !value)}
      >
        {editing ? "Done" : "Change"}
      </Button>
      {editing ? (
        <div className="basis-full flex flex-wrap items-center gap-1 pt-1">
          <span className="mr-1 text-[11px]">Lane</span>
          {(
            [
              [null, "decided at preflight"],
              ["full", "Full"],
              ["lite", "Lite"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={label}
              type="button"
              size="sm"
              variant={lane === value ? "secondary" : "ghost"}
              className="h-6 px-2 text-[11px]"
              disabled={disabled}
              onClick={() => onChange({ lane: value })}
            >
              {label}
            </Button>
          ))}
          <span className="ml-2 mr-1 text-[11px]">Autonomy</span>
          {(
            [
              ["supervised", "supervised"],
              ["auto", "auto"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={label}
              type="button"
              size="sm"
              variant={autonomy === value ? "secondary" : "ghost"}
              className="h-6 px-2 text-[11px]"
              disabled={disabled}
              onClick={() => onChange({ autonomy: value })}
            >
              {label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function choiceSnapshot(outcome: ChoiceOutcomeView | null | undefined) {
  if (outcome === null || outcome === undefined) return null;
  return {
    question: outcome.question,
    choice: outcome.choice,
    confidence: outcome.confidence,
    confident: outcome.confident,
    threshold: outcome.threshold,
    probabilities: outcome.probabilities,
    model: outcome.model,
    latencyMs: outcome.latencyMs,
  };
}

export function OrchestrateDecisionBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { config } = useDecisionConfig();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const holdRef = useRef(false);
  const seqRef = useRef(0);
  const suggestFailedAtRef = useRef(0);
  const suggestInFlightRef = useRef(false);
  const lastSuggestAtRef = useRef(0);
  const [suggestTick, setSuggestTick] = useState(0);
  const [result, setResult] = useState<ResultRecord | null>(null);
  const [overrideText, setOverrideText] = useState<string | null>(null);
  const [approvedText, setApprovedText] = useState<string | null>(null);
  const [dismissedSuggestion, setDismissedSuggestion] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const rawText = composer.text;
  const trimmed = rawText.trim();
  const trimmedStart = rawText.trimStart();
  const supported = composer.scope.kind === "new-thread" || composer.scope.kind === "thread";
  const muted = useComposerDetectorMuted(composer.key);
  const phase = useComposerDetectorPhase(composer.key);
  const detectorOn = supported && detectorActive(config) && !muted;
  const inferRunConfig = config?.inferRunConfigEffective === true;
  const adviceThreadId =
    composer.scope.kind === "thread"
      ? composer.scope.threadId
      : composer.scope.kind === "queued-message"
        ? composer.scope.threadId
        : null;
  const pendingAdvice = composer.scope.kind === "new-thread";
  const adviceProjectId = composer.scope.kind === "new-thread" ? composer.scope.projectId : null;
  const debounceMs = config?.debounceMs ?? 3000;
  const throttleMs = config?.throttleMs ?? 15000;
  const invocation = isOrchestrateInvocation(rawText);
  const gateMode = detectorOn && invocation && trimmed !== "";
  const suggestionMode =
    detectorOn &&
    Date.now() - suggestFailedAtRef.current > SUGGEST_FAILURE_COOLDOWN_MS &&
    trimmed !== "" &&
    !invocation &&
    !trimmedStart.startsWith("/") &&
    dismissedSuggestion !== trimmed;
  const approvedInvocation = gateMode && approvedText === trimmed;
  const latestText = useRef(trimmed);
  latestText.current = trimmed;

  // A typed `/orchestrate` without the skill pill is raw text on providers with
  // deferred skills (Pi); attach the command mention so they expand the skill.
  useEffect(() => {
    if (!supported) return;
    const next = withOrchestrateCommandMention(composer.draft.text, composer.draft.mentions);
    if (next === null) return;
    composer.replace({ text: next.text, mentions: next.mentions });
  }, [supported, composer, composer.draft]);

  const request = useCallback(
    (text: string, mode: "gate" | "suggest") => {
      const seq = ++seqRef.current;
      setComposerDetectorPhase(composer.key, {
        kind: "requesting",
        mode,
        startedAt: Date.now(),
        durationMs: 0,
        token: seq,
      });
      if (mode === "suggest") {
        suggestInFlightRef.current = true;
        lastSuggestAtRef.current = Date.now();
      }
      const call = inferRunConfig
        ? rpc.call("decision_run_config", { text: text.slice(0, 4000) })
        : rpc.call("decision_invocation", { text: text.slice(0, 4000) });
      void call
        .then(
          (raw) => {
            if (seqRef.current !== seq || latestText.current !== text) return;
            if (!inferRunConfig) {
              setResult({
                text,
                mode,
                outcome: raw as DecisionResult,
                runConfig: null,
                lane: null,
                autonomy: "supervised",
                advisedLane: null,
                advisedAutonomy: "supervised",
              });
              return;
            }
            const runConfig = raw as RunConfigResult;
            if (runConfig.status === "error") {
              setResult({
                text,
                mode,
                outcome: { status: "error", error: runConfig.error },
                runConfig,
                lane: null,
                autonomy: "supervised",
                advisedLane: null,
                advisedAutonomy: "supervised",
              });
              return;
            }
            const invocation: DecisionResult = runConfig.invocation
              ? { status: "ok", decision: runConfig.invocation }
              : {
                  status: "ok",
                  decision: {
                    kind: "invocation",
                    choice: "inconclusive",
                    confidence: 0,
                    confident: false,
                    threshold: config?.threshold ?? 0.7,
                    probabilities: [],
                    model: runConfig.model,
                    latencyMs: runConfig.latencyMs,
                  },
                };
            const orchestrate =
              invocation.status === "ok" && invocation.decision.choice === "orchestrate";
            const advisedLane: "full" | "lite" | null =
              orchestrate &&
              runConfig.lane?.confident === true &&
              (runConfig.lane.choice === "full" || runConfig.lane.choice === "lite")
                ? runConfig.lane.choice
                : null;
            const advisedAutonomy: "supervised" | "auto" =
              orchestrate &&
              runConfig.autonomy?.confident === true &&
              (runConfig.autonomy.choice === "auto" || runConfig.autonomy.choice === "supervised")
                ? runConfig.autonomy.choice
                : "supervised";
            setResult({
              text,
              mode,
              outcome: invocation,
              runConfig,
              lane: advisedLane,
              autonomy: advisedAutonomy,
              advisedLane,
              advisedAutonomy,
            });
          },
          (cause: unknown) => {
            if (seqRef.current !== seq || latestText.current !== text) return;
            if (mode === "suggest") suggestFailedAtRef.current = Date.now();
            setResult({
              text,
              mode,
              outcome: {
                status: "error",
                error: { kind: "unknown", message: messageOf(cause) },
              },
              runConfig: null,
              lane: null,
              autonomy: "supervised",
              advisedLane: null,
              advisedAutonomy: "supervised",
            });
          },
        )
        .finally(() => {
          if (seqRef.current === seq) clearComposerDetectorPhase(composer.key, seq);
          if (mode === "suggest") {
            suggestInFlightRef.current = false;
            setSuggestTick((value) => value + 1);
          }
        });
    },
    [composer.key, rpc, inferRunConfig, config?.threshold],
  );

  // A cleared draft starts fresh; editing clears a stale send error too.
  useEffect(() => {
    setSubmitError(null);
    if (trimmed !== "") return;
    seqRef.current++;
    clearComposerDetectorPhase(composer.key);
    setResult(null);
    setOverrideText(null);
    setApprovedText(null);
    setDismissedSuggestion(null);
  }, [trimmed]);

  // Muting the detector drops pending/visible checks for this composer.
  useEffect(() => {
    if (detectorOn) return;
    seqRef.current++;
    clearComposerDetectorPhase(composer.key);
    setResult(null);
    setOverrideText(null);
    setApprovedText(null);
    setDismissedSuggestion(null);
  }, [detectorOn]);

  // Explicit invocation: one decision per settled draft, then ask if it looks direct.
  useEffect(() => {
    if (!gateMode || approvedInvocation) return;
    if (overrideText === trimmed || (result?.mode === "gate" && result.text === trimmed)) return;
    const text = trimmed;
    setComposerDetectorPhase(composer.key, {
      kind: "waiting",
      mode: "gate",
      startedAt: Date.now(),
      durationMs: debounceMs,
      token: 0,
    });
    const timer = setTimeout(() => request(text, "gate"), debounceMs);
    return () => {
      clearTimeout(timer);
      clearComposerDetectorPhase(composer.key, 0);
    };
  }, [composer.key, gateMode, trimmed, approvedInvocation, overrideText, result?.mode, result?.text, request, debounceMs]);

  // Proactive suggestion: at most one request in flight; throttle starts, trailing the latest text.
  useEffect(() => {
    if (!suggestionMode || suggestInFlightRef.current) return;
    if (result?.mode === "suggest" && result.text === trimmed) return;
    const text = trimmed;
    const wait = suggestionDelayMs({
      now: Date.now(),
      lastStartedAt: lastSuggestAtRef.current,
      throttleMs,
      debounceMs,
    });
    setComposerDetectorPhase(composer.key, {
      kind: "waiting",
      mode: "suggest",
      startedAt: Date.now(),
      durationMs: wait,
      token: 0,
    });
    const timer = setTimeout(() => request(text, "suggest"), wait);
    return () => {
      clearTimeout(timer);
      clearComposerDetectorPhase(composer.key, 0);
    };
  }, [
    composer.key,
    suggestionMode,
    trimmed,
    result?.mode,
    result?.text,
    request,
    debounceMs,
    throttleMs,
    suggestTick,
  ]);

  const visibleGate = result?.mode === "gate" && result.text === trimmed ? result : null;
  const visibleSuggestion =
    result?.mode === "suggest" && result.text === trimmed ? result : null;
  const gatePending =
    gateMode &&
    !approvedInvocation &&
    overrideText !== trimmed &&
    visibleGate === null;
  const needsConfirm =
    gateMode &&
    !approvedInvocation &&
    overrideText !== trimmed &&
    visibleGate?.outcome.status === "ok" &&
    visibleGate.outcome.decision.choice === "direct" &&
    visibleGate.outcome.decision.confident;
  const holding = gateMode && !approvedInvocation && !submitting && (gatePending || needsConfirm);
  const requestingGate = phase?.kind === "requesting" && phase.mode === "gate";
  const requestingSuggestion = phase?.kind === "requesting" && phase.mode === "suggest";
  const suggestionDecision =
    suggestionMode &&
    visibleSuggestion?.outcome.status === "ok" &&
    visibleSuggestion.outcome.decision.choice === "orchestrate" &&
    visibleSuggestion.outcome.decision.confident
      ? visibleSuggestion.outcome.decision
      : null;

  const saveAdvice = useCallback(
    (text: string, snapshot: ResultRecord, invocationOverridden = false) => {
      if (!inferRunConfig || (adviceThreadId === null && !pendingAdvice)) return;
      const runConfig = snapshot.runConfig;
      if (runConfig === null || runConfig.status !== "ok") return;
      const invocation = runConfig.invocation
        ? {
            question: "invocation",
            choice: runConfig.invocation.choice,
            confidence: runConfig.invocation.confidence,
            confident: runConfig.invocation.confident,
            threshold: runConfig.invocation.threshold,
            probabilities: runConfig.invocation.probabilities,
            model: runConfig.invocation.model,
            latencyMs: runConfig.invocation.latencyMs,
          }
        : null;
      const humanChosen =
        invocationOverridden ||
        snapshot.lane !== snapshot.advisedLane ||
        snapshot.autonomy !== snapshot.advisedAutonomy;
      void rpc
        .call("preflight_advice_set", {
          ...(adviceThreadId === null ? {} : { threadId: adviceThreadId }),
          ...(pendingAdvice ? { projectId: adviceProjectId } : {}),
          text: text.slice(0, 1000000),
          lane: snapshot.lane,
          autonomy: snapshot.autonomy,
          source: humanChosen ? "human-chosen" : "model-advised",
          ...(invocationOverridden ? { invocationOverridden: true } : {}),
          choices: {
            invocation,
            lane: choiceSnapshot(runConfig.lane),
            autonomy: choiceSnapshot(runConfig.autonomy),
          },
          model: runConfig.model,
          latencyMs: runConfig.latencyMs,
        })
        .catch(() => {
          // Advice is best-effort; the skill falls back to its own preflight.
        });
    },
    [adviceProjectId, adviceThreadId, inferRunConfig, pendingAdvice, rpc],
  );

  // A positive gate result sends /orchestrate as-is; persist its config for the skill.
  useEffect(() => {
    if (!inferRunConfig || visibleGate === null || visibleGate.runConfig?.status !== "ok") return;
    if (visibleGate.outcome.status !== "ok") return;
    const decision = visibleGate.outcome.decision;
    if (decision.choice === "direct" && decision.confident) return;
    saveAdvice(trimmed, visibleGate);
  }, [inferRunConfig, visibleGate, trimmed, saveAdvice]);

  // The SDK cannot hold a composer's send; block Enter/clicks while our check or ask is unresolved.
  // shortcut: bb's composer DOM selectors, time to upgrade when the SDK grows a send guard
  holdRef.current = holding;
  useEffect(() => {
    if (!supported) return;
    const root = rootRef.current?.closest<HTMLElement>("[data-app-composer]") ?? null;
    if (root === null) return;
    const block = (event: Event) => {
      if (!holdRef.current) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onSubmitKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (!(event.target instanceof Element) || event.target.closest(EDITOR_SELECTOR) === null) return;
      if (document.querySelector(TYPEAHEAD_SELECTOR) !== null) return;
      if (window.matchMedia("(pointer: coarse)").matches) return;
      block(event);
    };
    const onButton = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(SUBMIT_SELECTOR) !== null) block(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerType === "touch") onButton(event);
    };
    root.addEventListener("keydown", onSubmitKey, true);
    root.addEventListener("submit", block, true);
    root.addEventListener("click", onButton, true);
    root.addEventListener("pointerup", onPointerUp, true);
    return () => {
      root.removeEventListener("keydown", onSubmitKey, true);
      root.removeEventListener("submit", block, true);
      root.removeEventListener("click", onButton, true);
      root.removeEventListener("pointerup", onPointerUp, true);
    };
  }, [supported]);

  // Dim the send button while the draft is waiting on a gate check or confirmation.
  useEffect(() => {
    const root = rootRef.current?.closest<HTMLElement>("[data-app-composer]") ?? null;
    const button = root?.querySelector<HTMLElement>(SUBMIT_SELECTOR) ?? null;
    if (button === null) return;
    const previousTitle = button.title;
    const previousCursor = button.style.cursor;
    if (holding) {
      button.setAttribute("aria-disabled", "true");
      button.setAttribute("disabled", "");
      button.style.opacity = "0.45";
      button.style.cursor = "not-allowed";
      button.title = needsConfirm
        ? "Sending waits for your choice in the Orchestrate banner"
        : phase?.kind === "waiting"
          ? "Waiting for a typing pause before the Orchestrate decision model is asked — send without checking from the banner to skip"
          : "Waiting for the Orchestrate decision model's answer — send without checking from the banner to skip";
    }
    return () => {
      button.removeAttribute("aria-disabled");
      button.removeAttribute("disabled");
      button.style.opacity = "";
      button.style.cursor = previousCursor;
      button.title = previousTitle;
    };
  }, [holding, needsConfirm, phase?.kind]);

  useEffect(() => () => clearComposerDetectorPhase(composer.key), [composer.key]);

  const submitWith = (prepare?: () => void) => {
    if (submitting) return;
    prepare?.();
    setSubmitting(true);
    setSubmitError(null);
    holdRef.current = false;
    void composer.submit().then(
      () => setSubmitting(false),
      (cause: unknown) => {
        setSubmitting(false);
        setSubmitError(messageOf(cause));
      },
    );
  };

  const sendDirect = () => {
    const next = stripOrchestrateInvocation(composer.draft.text, composer.draft.mentions);
    if (next.text.trim() === "") return;
    submitWith(() => composer.replace({ text: next.text, mentions: next.mentions }));
  };

  const useOrchestrateAnyway = () => {
    if (visibleGate !== null) saveAdvice(trimmed, visibleGate, true);
    const next = withOrchestrateCommandMention(composer.draft.text, composer.draft.mentions);
    submitWith(() => {
      if (next !== null) composer.replace({ text: next.text, mentions: next.mentions });
      setOverrideText(trimmed);
    });
  };

  const skipCheck = () => {
    seqRef.current++;
    clearComposerDetectorPhase(composer.key);
    setResult(null);
    submitWith(() => setOverrideText(trimmed));
  };

  const useOrchestrateFromSuggestion = () => {
    const added = addOrchestrateInvocation(composer.draft.text, composer.draft.mentions);
    const next = withOrchestrateCommandMention(added.text, added.mentions) ?? added;
    if (visibleSuggestion !== null) saveAdvice(next.text.trim(), visibleSuggestion);
    submitWith(() => {
      setApprovedText(next.text.trim());
      setOverrideText(next.text.trim());
      composer.replace({ text: next.text, mentions: next.mentions });
    });
  };

  const sendAsIs = () => {
    submitWith(() => setDismissedSuggestion(trimmed));
  };

  const retry = () => {
    if (trimmed === "") return;
    seqRef.current++;
    setResult(null);
    setSubmitError(null);
    request(trimmed, gateMode ? "gate" : "suggest");
  };

  const updateResult = (patch: RunConfigPatch) => {
    setResult((previous) => (previous === null ? null : { ...previous, ...patch }));
  };

  if (!supported) return <div ref={rootRef} />;

  const errorCard =
    submitError === null ? null : (
      <BannerCard
        tone="error"
        icon={<Icon name="AlertCircle" className="size-4" />}
        title="Couldn't send the message"
        subtitle={submitError}
      >
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2.5 text-xs"
          onClick={() => setSubmitError(null)}
        >
          Dismiss
        </Button>
      </BannerCard>
    );

  let content: React.ReactNode = null;

  if (gateMode) {
    if (approvedInvocation) {
      content = (
        <BannerCard
          tone="success"
          icon={<Icon name="CircleCheck" className="size-4" />}
          title="Orchestrate invocation added"
          subtitle={submitting ? "Sending…" : "Press Send to run it"}
        >
          {submitError === null ? null : (
            <p className="text-xs text-destructive">{submitError}</p>
          )}
        </BannerCard>
      );
    } else if (visibleGate === null && overrideText === trimmed) {
      content = errorCard;
    } else if (visibleGate === null) {
      const debounceSeconds = `${Math.round(debounceMs / 100) / 10} s`;
      content = (
        <BannerCard
          icon={
            requestingGate ? (
              <ActivityMotion motion="spin" icon="Spinner" iconClassName="size-4" />
            ) : (
              <Icon name="Clock" className="size-4" />
            )
          }
          title={requestingGate ? "Asking the Orchestrate decision model…" : "Waiting for a typing pause…"}
          subtitle={
            requestingGate
              ? "Waiting for the answer — send is disabled, or send without checking"
              : `Checks ${debounceSeconds} after you stop typing — send is disabled, or send without checking`
          }
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2.5 text-xs"
            onClick={skipCheck}
            disabled={submitting}
          >
            Send without checking
          </Button>
        </BannerCard>
      );
    } else if (visibleGate.outcome.status === "error") {
      const error = visibleGate.outcome.error;
      const copy = decisionErrorCopy(error);
      content = (
        <BannerCard
          tone="error"
          icon={<Icon name="AlertCircle" className="size-4" />}
          title={copy.title}
          subtitle={`${copy.hint} Sending is not blocked; Orchestrate still runs without this check.`}
        >
          <p className="font-mono text-[11px] text-muted-foreground">{error.message}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              onClick={retry}
            >
              <Icon name="ArrowReloadHorizontal" className="size-3.5" />
              Retry
            </Button>
            {copy.settings ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2.5 text-xs"
                onClick={() => navigate.experimental_toSettings()}
              >
                <Icon name="Settings" className="size-3.5" />
                Open settings
              </Button>
            ) : null}
          </div>
        </BannerCard>
      );
    } else {
      const decision = visibleGate.outcome.decision;
      if (decision.choice === "direct" && decision.confident) {
        content = (
          <BannerCard
            tone="warning"
            icon={<Icon name="CircleQuestion" className="size-4" />}
            title="You asked for Orchestrate, but this looks direct"
            subtitle={`${percent(decision.confidence)} confident Orchestrate may be more than this needs`}
          >
            <p className="text-xs text-muted-foreground">
              Sending is disabled until you choose. The decision model is advisory: run Orchestrate,
              or strip the invocation and send this as a normal message.
            </p>
            {inferRunConfig && visibleGate.runConfig?.status === "ok" ? (
              <RunConfigControls
                lane={visibleGate.lane}
                autonomy={visibleGate.autonomy}
                advisedLane={visibleGate.advisedLane}
                advisedAutonomy={visibleGate.advisedAutonomy}
                onChange={updateResult}
                disabled={submitting}
              />
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={useOrchestrateAnyway}
                disabled={submitting}
              >
                <Icon name="Workflow" className="size-3.5" />
                Use Orchestrate anyway
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={sendDirect}
                disabled={
                  submitting ||
                  stripOrchestrateInvocation(composer.draft.text, composer.draft.mentions).text.trim() === ""
                }
              >
                Send directly
              </Button>
            </div>
            {submitError === null ? null : (
              <p className="mt-2 text-xs text-destructive">{submitError}</p>
            )}
          </BannerCard>
        );
      } else if (decision.choice === "direct") {
        content = (
          <BannerCard
            tone="neutral"
            icon={<Icon name="CircleQuestion" className="size-4" />}
            title="Not sure this needs Orchestrate"
            subtitle={`${percent(decision.confidence)} likely direct — below the ask threshold; your prompt is sent as-is`}
          />
        );
      } else if (decision.choice === "orchestrate" && decision.confident) {
        content = (
          <BannerCard
            tone="success"
            icon={<Icon name="CircleCheck" className="size-4" />}
            title="Orchestrate looks appropriate"
            subtitle={`${percent(decision.confidence)} confidence · ${decision.latencyMs} ms`}
          >
            {inferRunConfig && visibleGate.runConfig?.status === "ok" ? (
              <RunConfigControls
                lane={visibleGate.lane}
                autonomy={visibleGate.autonomy}
                advisedLane={visibleGate.advisedLane}
                advisedAutonomy={visibleGate.advisedAutonomy}
                onChange={updateResult}
                disabled={submitting}
              />
            ) : null}
          </BannerCard>
        );
      } else {
        content = (
          <BannerCard
            tone="neutral"
            icon={<Icon name="CircleQuestion" className="size-4" />}
            title="Not sure this needs Orchestrate"
            subtitle={`${percent(decision.confidence)} confidence · ${decision.latencyMs} ms — below the ask threshold; your prompt is sent as-is`}
          />
        );
      }
    }
  } else if (errorCard !== null) {
    content = errorCard;
  } else if (requestingSuggestion) {
    content = (
      <BannerCard
        icon={<ActivityMotion motion="spin" icon="Workflow" iconClassName="size-4" />}
        title="Checking this draft with the Orchestrate decision model…"
        subtitle="Waiting for the answer — advisory only, sending is not blocked"
      />
    );
  } else if (suggestionDecision !== null) {
    content = (
      <BannerCard
        tone="warning"
        icon={<Icon name="Workflow" className="size-4" />}
        title="This looks like a good fit for Orchestrate"
        subtitle={`${percent(suggestionDecision.confidence)} confidence · advisory`}
      >
        <p className="text-xs text-muted-foreground">
          The decision model suggests the orchestrated workflow for this request. You can add the
          invocation and send, or send your prompt unchanged.
        </p>
        {inferRunConfig && visibleSuggestion !== null && visibleSuggestion.runConfig?.status === "ok" ? (
          <RunConfigControls
            lane={visibleSuggestion.lane}
            autonomy={visibleSuggestion.autonomy}
            advisedLane={visibleSuggestion.advisedLane}
            advisedAutonomy={visibleSuggestion.advisedAutonomy}
            onChange={updateResult}
            disabled={submitting}
          />
        ) : null}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={useOrchestrateFromSuggestion}
            disabled={submitting}
          >
            <Icon name="Workflow" className="size-3.5" />
            Use Orchestrate
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2.5 text-xs"
            onClick={sendAsIs}
            disabled={submitting}
          >
            Send as is
          </Button>
        </div>
        {submitError === null ? null : (
          <p className="mt-2 text-xs text-destructive">{submitError}</p>
        )}
      </BannerCard>
    );
  }

  return <div ref={rootRef}>{content}</div>;
}
