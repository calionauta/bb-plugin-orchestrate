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
    <div className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">Decision model (optional)</span>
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
          <p className="text-xs text-muted-foreground">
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

      {loadError === null ? null : <DecisionErrorNote error={loadError} onRetry={load} />}

      {config === null ? null : (
        <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
          {[
            ["Endpoint", config.baseUrl || "not set"],
            ["Model", config.model || "not set"],
            ["API key", config.apiKeySet ? "set" : "not set"],
            ["Composer check", config.gateEnabled ? "on" : "off"],
            ["Suggest without mention", config.suggestEnabled ? "on" : "off"],
            ["Threshold", `${Math.round(config.threshold * 100)}%`],
          ].map(([label, value]) => (
            <div
              key={label}
              className="flex items-center justify-between gap-3 border-b border-border/60 py-1.5 last:border-b-0"
            >
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="truncate font-mono text-[11px] text-foreground" title={value}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {probe.state === "done" && probe.ok ? (
        <div className="flex items-center gap-2 rounded-lg bg-primary/10 px-3 py-2 text-xs text-foreground">
          <Icon name="CircleCheck" className="size-4 text-primary" />
          This endpoint/model is a working System One decision model (answered in {probe.latencyMs ?? 0} ms).
        </div>
      ) : null}

      {failingError === null ? null : <DecisionErrorNote error={failingError} />}
    </div>
  );
}
