import { useComposer } from "@get-bb/plugin-sdk/app";
import { decisionTooltipCopy, detectorActive } from "@/lib/decision-copy";
import { executionRulesStatus } from "@/lib/execution-directives-status";
import { useDecisionConfig } from "@/components/decision-ui";
import { useExecutionDirectivesConfig } from "@/components/use-execution-directives-config";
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
  const { config: directivesConfig } = useExecutionDirectivesConfig();
  const rules = executionRulesStatus(config, directivesConfig);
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
        ? "Add a Decision API key in Settings → Orchestrate → Decision model."
        : !config.detectorEnabled
          ? "Composer advice is off in Settings → Orchestrate → Decision model (advisor only)."
          : healthError !== null
            ? "Composer advice is paused until the decision model works again."
            : muted
              ? "Paused for this composer. Click to resume."
              : "Evaluates /orchestrate prompts and suggests Orchestrate when it fits. Click to pause.";
  const title = `Orchestrate advisor — ${state.toLowerCase()}`;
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
  const label = `${title}. ${description}${
    status === null ? "" : ` Now: ${status}`
  } Execution rules — ${rules.state.toLowerCase()}. ${rules.summary}`;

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
          sideOffset={8}
          className="w-[22rem] max-w-[calc(100vw-2rem)] p-4 whitespace-normal break-words"
        >
          <div className="space-y-3 text-xs leading-relaxed">
            <section className="space-y-1.5">
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full ring-2 ring-background"
                  style={{ background: enabled ? "#10b981" : healthError !== null ? "#ef4444" : "#a1a1aa" }}
                />
                <span className="text-[13px] font-semibold tracking-[-0.01em] text-foreground">
                  Orchestrate advisor
                </span>
                <span className="ml-auto shrink-0 whitespace-nowrap rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {state}
                </span>
              </div>
              <p className="pl-4 text-muted-foreground">{summary}</p>
            </section>
            <div className="h-px bg-gradient-to-r from-border/80 via-border/50 to-transparent" />
            <section className="space-y-1.5">
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full ring-2 ring-background"
                  style={{
                    background: rules.active
                      ? "#10b981"
                      : rules.state === "Unavailable"
                        ? "#ef4444"
                        : "#a1a1aa",
                  }}
                />
                <span className="text-[13px] font-semibold tracking-[-0.01em] text-foreground">
                  Execution rules
                </span>
                <span className="ml-auto shrink-0 whitespace-nowrap rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {rules.state}
                </span>
              </div>
              <p className="pl-4 text-muted-foreground">{rules.summary}</p>
            </section>
            {healthError === null || problem === null ? null : (
              <div className="rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2">
                <p className="font-medium text-destructive">{problem.title}</p>
                <p className="mt-0.5 text-muted-foreground">{problem.hint}</p>
              </div>
            )}
            {status === null ? null : (
              <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-muted-foreground">
                <span className="mr-1 font-medium text-foreground">Now</span>
                {status}
              </div>
            )}
          </div>
        </TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}
