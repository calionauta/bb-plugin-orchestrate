import { useComposer } from "@get-bb/plugin-sdk/app";
import { detectorActive } from "@/lib/decision-copy";
import { useDecisionConfig } from "@/components/decision-ui";
import { setComposerDetectorMuted, useComposerDetectorMuted } from "@/components/detector-state";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function OrchestrateDetectorToggle() {
  const composer = useComposer();
  const { config } = useDecisionConfig();
  const muted = useComposerDetectorMuted(composer.key);
  const available = detectorActive(config);
  const enabled = available && !muted;
  const modes = config
    ? [config.gateEnabled && "checks /orchestrate prompts", config.suggestEnabled && "suggests /orchestrate"]
        .filter(Boolean)
        .join(" and ")
    : "";
  const tooltip =
    config === null
      ? "Orchestrate detector is loading its settings…"
      : !config.configured
        ? "Orchestrate detector isn't set up yet — add the Decision API key in Settings → Orchestrate → Decision model"
        : !available
          ? "Orchestrate detector is off in settings"
          : enabled
            ? `Orchestrate detector is on: ${modes}`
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
              disabled={!available}
              className={cn("size-8 text-muted-foreground", enabled && "text-foreground")}
              onClick={() => setComposerDetectorMuted(composer.key, !muted)}
            >
              <Icon name="Workflow" className="size-4" />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{tooltip}</TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}
