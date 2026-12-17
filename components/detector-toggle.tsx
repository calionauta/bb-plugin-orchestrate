import { useComposer } from "@get-bb/plugin-sdk/app";
import { detectorActive } from "@/lib/decision-copy";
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

export function OrchestrateDetectorToggle() {
  const composer = useComposer();
  const { config } = useDecisionConfig();
  const muted = useComposerDetectorMuted(composer.key);
  const phase = useComposerDetectorPhase(composer.key);
  const available = detectorActive(config);
  const enabled = available && !muted;
  const tooltip =
    config === null
      ? "Orchestrate detector is loading its settings…"
      : !config.configured
        ? "Orchestrate detector isn't set up yet — add the Decision API key in Settings → Orchestrate → Decision model"
        : !config.detectorEnabled
          ? "Orchestrate detector is off in Settings → Orchestrate → Decision model"
          : phase?.kind === "requesting"
            ? "Asking the Orchestrate decision model…"
            : phase?.kind === "waiting"
              ? "Orchestrate detector will ask the decision model when the ring runs out"
              : enabled
                ? "Orchestrate detector is on: checks /orchestrate prompts and suggests Orchestrate on other drafts"
                : "Orchestrate detector is off for this composer: click to turn it back on";
  return (
    <TooltipProvider delayDuration={200}>
      <TooltipRoot>
        <TooltipTrigger asChild>
          <span className="inline-flex" tabIndex={-1}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={tooltip}
              aria-pressed={enabled}
              aria-busy={enabled && phase !== null}
              disabled={!available}
              className={cn("relative size-8 text-muted-foreground", enabled && "text-foreground")}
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
        <TooltipContent side="top">{tooltip}</TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}
