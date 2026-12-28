import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import type { DecisionError } from "@/lib/decision-copy";
import { DecisionErrorNote, type DecisionConfigView } from "@/components/decision-ui";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";

type Probe =
  | { state: "idle" }
  | { state: "running" }
  | { state: "done"; ok: boolean; latencyMs: number | null; error: DecisionError | null };

function ageLabel(at: number | null): string {
  if (at === null) return "never";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(at).toLocaleDateString();
}

export function DecisionStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [config, setConfig] = useState<DecisionConfigView | null>(null);
  const [loadError, setLoadError] = useState<DecisionError | null>(null);
  const [probe, setProbe] = useState<Probe>({ state: "idle" });

  const load = useCallback(() => {
    void rpc.call("decision_config", null).then(
      (next) => {
        setConfig(next as DecisionConfigView);
        setLoadError(null);
      },
      (cause: unknown) => {
        setLoadError({
          kind: "unknown",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      },
    );
  }, [rpc]);

  useEffect(() => {
    load();
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    // Secret settings are not in useSettings().values, so poll while this section is open.
    const timer = window.setInterval(load, 2500);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [load]);

  const runCheck = () => {
    setProbe({ state: "running" });
    void rpc.call("decision_check", null).then(
      (result) => {
        setProbe({
          state: "done",
          ok: result.ok,
          latencyMs: result.latencyMs,
          error: result.error,
        });
        load();
      },
      (cause: unknown) => {
        setProbe({
          state: "done",
          ok: false,
          latencyMs: null,
          error: { kind: "unknown", message: cause instanceof Error ? cause.message : String(cause) },
        });
        load();
      },
    );
  };

  const failingError =
    probe.state === "done" && !probe.ok
      ? probe.error
      : config?.health.state === "error" && config.health.error !== null && probe.state === "idle"
        ? config.health.error
        : null;

  return (
    <div className="overflow-hidden rounded-xl border border-border/80 bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-3.5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background text-muted-foreground">
              <Icon name="Target" aria-hidden className="size-4" />
            </span>
            <span className="text-sm font-semibold text-foreground">Decision model (optional)</span>
            {config === null ? null : !config.configured ? (
              <Badge variant="outline">Not set up</Badge>
            ) : config.health.state === "error" ? (
              <Badge variant="destructive" className="gap-1">
                <Icon name="AlertCircle" className="size-3" />
                Failing
              </Badge>
            ) : config.health.state === "ok" ? (
              <Badge variant="secondary" className="gap-1">
                <Icon name="CircleCheck" className="size-3" />
                Connected
              </Badge>
            ) : (
              <Badge variant="outline">Not tested yet</Badge>
            )}
          </div>
          <p className="max-w-3xl pl-11 text-[13px] leading-5 text-muted-foreground">
            {loadError !== null
              ? "Couldn't read the plugin configuration."
              : config === null
                ? "Reading the plugin configuration…"
                : !config.configured
                ? "Optional: set the Decision API key below to enable advisory checks. Orchestrate works normally without it."
                : config.health.state === "ok"
                  ? `Last answer ${ageLabel(config.health.checkedAt)}.`
                  : config.health.state === "error"
                    ? `Last attempt failed ${ageLabel(config.health.checkedAt)}.`
                      : "Press Test decision model to check the endpoint, model and key."}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 text-xs"
          onClick={runCheck}
          disabled={probe.state === "running" || config === null || !config.configured}
        >
          {probe.state === "running" ? (
            <ActivityMotion motion="spin" icon="Spinner" iconClassName="size-3.5" />
          ) : (
            <Icon name="ArrowReloadHorizontal" className="size-3.5" />
          )}
          Test decision model
        </Button>
      </div>

      <div className="grid gap-4 p-4">
        {loadError === null ? null : <DecisionErrorNote error={loadError} onRetry={load} />}

        {config === null ? null : (
          <dl className="grid gap-x-6 gap-y-2 rounded-lg border border-border/70 bg-background/50 px-3.5 py-3 text-[13px] sm:grid-cols-2">
            {[
              ["Endpoint", config.baseUrl || "not set"],
              ["Model", config.model || "not set"],
              ["API key", config.apiKeySet ? "set" : "not set"],
              ["Orchestrate advisor", config.detectorEnabled ? "on" : "off"],
              ["Threshold", `${Math.round(config.threshold * 100)}%`],
            ].map(([label, value]) => (
              <div key={label} className="flex items-baseline justify-between gap-3 border-border/50 sm:border-b sm:pb-1.5">
                <dt className="shrink-0 text-muted-foreground">{label}</dt>
                <dd className="min-w-0 truncate text-right font-mono text-xs font-medium text-foreground" title={value}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        )}

        {probe.state === "done" && probe.ok ? (
          <div className="flex items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-3 text-[13px] text-foreground">
            <Icon name="CircleCheck" className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            System One answered in {probe.latencyMs ?? 0} ms — endpoint, model and key are working.
          </div>
        ) : null}

        {failingError === null ? null : <DecisionErrorNote error={failingError} />}
      </div>
    </div>
  );
}
