import { useComposer } from "@get-bb/plugin-sdk/app";
import { decisionTooltipCopy, detectorActive } from "@/lib/decision-copy";
import { useDecisionConfig } from "@/components/decision-ui";
import {
  setComposerDetectorMuted,
  useComposerDetectorMuted,
  useComposerDetectorPhase,
} from "@/components/detector-state";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { PhaseRing } from "@/components/ui/phase-ring";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

function seconds(ms: number): string {
  return `${Math.round(ms / 10) / 100} s`;
}

export function OrchestrateDetectorToggle() {
  const composer = useComposer();
  const { config } = useDecisionConfig();
  const muted = useComposerDetectorMuted(composer.key);
  const phase = useComposerDetectorPhase(composer.key);
  const healthError = config?.health.state === "error" ? config.health.error : null;
  const problem = healthError === null ? null : decisionTooltipCopy(healthError);
  const available = detectorActive(config) && healthError === null;
  const enabled = available && !muted;
  const debounceMs = config?.debounceMs ?? 3000;

  const state =
    config === null
      ? "Loading"
      : !config.configured
        ? "Not set up"
        : !config.detectorEnabled
          ? "Off in settings"
          : healthError !== null
            ? "Unavailable"
            : muted
              ? "Muted"
              : "On";
  const summary =
    config === null
      ? "Reading settings…"
      : !config.configured
        ? "Add a Decision API key to enable automatic detection."
        : !config.detectorEnabled
          ? "Turn it on in Settings → Orchestrate → Decision model."
          : healthError !== null
            ? "Detection is paused until the decision model works again."
            : muted
              ? "Muted for this composer. Click to turn back on."
              : "Checks prompts for /orchestrate and suggests it on other drafts. Click to mute.";
  const title = `Orchestrate detector — ${state.toLowerCase()}`;
  const description = summary;

  let status: string | null = null;
  if (enabled && phase !== null) {
    if (phase.kind === "requesting") {
      status =
        phase.mode === "gate"
          ? "Checking this draft with the decision model…"
          : "Checking this draft for an Orchestrate suggestion…";
    } else if (phase.mode === "gate") {
      status = `Waiting for a pause — checking in ${seconds(phase.durationMs)}.`;
    } else if (phase.durationMs > debounceMs) {
      status = `Cooldown — next check in ${seconds(phase.durationMs)}.`;
    } else {
      status = `Waiting for a pause — suggestion check in ${seconds(phase.durationMs)}.`;
    }
  }
  const label = status === null ? `${title}. ${description}` : `${title}. ${description} Now: ${status}`;

  return (
    <TooltipProvider delayDuration={200}>
      <TooltipRoot>
        <TooltipTrigger asChild>
          <span className="inline-flex" tabIndex={-1}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={label}
              aria-pressed={enabled}
              aria-busy={enabled && phase !== null}
              disabled={!available}
              className={cn(
                "relative size-8 text-muted-foreground transition-colors",
                enabled && "text-foreground",
                !available &&
                  "border border-dashed border-border bg-muted/40 text-muted-foreground/70 disabled:pointer-events-auto disabled:cursor-not-allowed disabled:opacity-100",
              )}
              onClick={() => setComposerDetectorMuted(composer.key, !muted)}
            >
              {enabled && phase !== null ? (
                <PhaseRing
                  kind={phase.kind}
                  startedAt={phase.startedAt}
                  durationMs={phase.durationMs}
                  className="text-primary"
                />
              ) : null}
              <Icon name="Workflow" className="size-4" />
              {!available && healthError !== null ? (
                <span
                  aria-hidden
                  className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-destructive"
                />
              ) : null}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          className="p-2.5"
          style={{ maxWidth: "min(17rem, calc(100vw - 2rem))", whiteSpace: "normal", overflowWrap: "anywhere" }}
        >
          <div className="space-y-1.5 text-xs leading-relaxed">
            <div className="flex items-center gap-2">
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full"
                style={{ background: enabled ? "#10b981" : healthError !== null ? "#ef4444" : "#a1a1aa" }}
              />
              <span className="font-medium text-foreground">Orchestrate detector</span>
              <span className="ml-auto rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {state}
              </span>
            </div>
            <p className="text-muted-foreground">{summary}</p>
            {healthError === null || problem === null ? null : (
              <div className="rounded-md border border-destructive/25 bg-destructive/5 px-2 py-1.5">
                <p className="font-medium text-destructive">{problem.title}</p>
                <p className="mt-0.5 text-muted-foreground">{problem.hint}</p>
              </div>
            )}
            {status === null ? null : (
              <p className="border-t border-border pt-1.5 text-muted-foreground">{status}</p>
            )}
          </div>
        </TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}
