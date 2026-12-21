import { useComposer } from "@get-bb/plugin-sdk/app";
import { decisionErrorCopy, detectorActive } from "@/lib/decision-copy";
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
  const problem = healthError === null ? null : decisionErrorCopy(healthError);
  const available = detectorActive(config) && healthError === null;
  const enabled = available && !muted;
  const debounceMs = config?.debounceMs ?? 3000;

  const title = `Orchestrate detector — ${
    config === null
      ? "loading"
      : !config.configured
        ? "not set up"
        : !config.detectorEnabled
          ? "off in settings"
          : healthError !== null
            ? "decision model unavailable"
            : muted
              ? "muted for this composer"
              : "on"
  }`;
  const description =
    config === null
      ? "Loading its settings…"
      : !config.configured
        ? "Add the Decision API key in Settings → Orchestrate → Decision model."
        : !config.detectorEnabled
          ? "Turn it on in Settings → Orchestrate → Decision model."
          : healthError !== null
            ? "Unavailable until the decision model answers again. Open the tooltip details or Settings → Orchestrate."
            : muted
              ? "Click to turn the detector back on for this composer."
              : "Checks /orchestrate prompts and suggests Orchestrate on other drafts. Click to mute for this composer.";

  let status: string | null = null;
  if (enabled && phase !== null) {
    if (phase.kind === "requesting") {
      status =
        phase.mode === "gate"
          ? "Asking the Orchestrate decision model… The ring spins while the answer is pending; sending stays disabled unless you use Send without checking."
          : "Asking the Orchestrate decision model about this draft… The ring spins while the answer is pending; sending is not blocked.";
    } else if (phase.mode === "gate") {
      status = `Waiting for a typing pause — the ring fills over ${seconds(phase.durationMs)} until the check starts. Sending stays disabled until it finishes.`;
    } else if (phase.durationMs > debounceMs) {
      status = `Suggestion throttle cooldown — the ring fills over ${seconds(phase.durationMs)} until the next advisory check can start.`;
    } else {
      status = `Waiting for a typing pause — the ring fills over ${seconds(phase.durationMs)} until the advisory check starts.`;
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
                "relative size-8 text-muted-foreground disabled:pointer-events-auto disabled:cursor-not-allowed disabled:opacity-40",
                enabled && "text-foreground",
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
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[19rem] p-2.5">
          <div className="space-y-1.5">
            <div>
              <div className="font-medium text-foreground">{title}</div>
              <div className="mt-0.5 text-muted-foreground">{description}</div>
            </div>
            {healthError === null ? null : (
              <div className="space-y-0.5 border-t border-border pt-1.5">
                <div className="font-medium text-destructive">{problem?.title ?? "Decision model failed"}</div>
                <div className="break-words text-muted-foreground">{healthError.message}</div>
                {problem === null ? null : <div className="text-muted-foreground">{problem.hint}</div>}
              </div>
            )}
            {status === null ? null : (
              <div className="space-y-0.5 border-t border-border pt-1.5">
                <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Now</div>
                <div className="text-foreground/90">{status}</div>
              </div>
            )}
          </div>
        </TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}
