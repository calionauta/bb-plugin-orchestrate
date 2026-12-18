import { useCallback, useEffect, useRef, useState } from "react";
import { useBbNavigate, useRealtime, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { decisionErrorCopy, type DecisionError } from "@/lib/decision-copy";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

export type DecisionHealthView = {
  state: "unknown" | "ok" | "error";
  checkedAt: number | null;
  error: DecisionError | null;
};

export type DecisionConfigView = {
  configured: boolean;
  apiKeySet: boolean;
  baseUrl: string;
  model: string;
  threshold: number;
  detectorEnabled: boolean;
  inferRunConfigEnabled: boolean;
  inferRunConfigEffective: boolean;
  debounceMs: number;
  throttleMs: number;
  health: DecisionHealthView;
};

export type ChoiceOutcomeView = {
  question: "invocation" | "lane" | "autonomy";
  choice: string;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: { label: string; probability: number }[];
  model: string;
  latencyMs: number;
};

export type DecisionOutcomeView = {
  kind: string;
  choice: string;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: { label: string; probability: number }[];
  model: string;
  latencyMs: number;
};

export type DecisionResult =
  | { status: "ok"; decision: DecisionOutcomeView }
  | { status: "error"; error: DecisionError };

export type RunConfigResult =
  | {
      status: "ok";
      invocation?: DecisionOutcomeView;
      lane: ChoiceOutcomeView | null;
      autonomy: ChoiceOutcomeView | null;
      model: string;
      latencyMs: number;
    }
  | { status: "error"; error: DecisionError };

export function useDecisionConfig() {
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const settingsKey = JSON.stringify(settings.values);
  const [config, setConfig] = useState<DecisionConfigView | null>(null);

  const reload = useCallback(() => {
    void rpc.call("decision_config", null).then(
      (next) => setConfig(next as DecisionConfigView),
      () => {
        // Keep the last config; the app still works without the decision model.
      },
    );
  }, [rpc]);

  useEffect(() => {
    reload();
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload, settingsKey]);

  useRealtime("orchestrate-changed", reload);

  return { config, reload };
}

export function useDecisionAdvice({
  enabled,
  key,
  run,
  delay = 0,
}: {
  enabled: boolean;
  key: string;
  run: () => Promise<DecisionResult>;
  delay?: number;
}) {
  const [state, setState] = useState<{
    key: string;
    status: "idle" | "loading" | "done";
    result: DecisionResult | null;
  }>({ key: "", status: "idle", result: null });
  const [nonce, setNonce] = useState(0);
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (!enabled || key === "") {
      setState({ key: "", status: "idle", result: null });
      return;
    }
    let cancelled = false;
    setState({ key, status: "loading", result: null });
    const timer = setTimeout(() => {
      void runRef.current().then(
        (result) => {
          if (!cancelled) setState({ key, status: "done", result });
        },
        (cause: unknown) => {
          if (!cancelled) {
            setState({
              key,
              status: "done",
              result: {
                status: "error",
                error: {
                  kind: "unknown",
                  message: cause instanceof Error ? cause.message : String(cause),
                },
              },
            });
          }
        },
      );
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, key, delay, nonce]);

  return { state, retry: () => setNonce((value) => value + 1) };
}

export function DecisionErrorNote({
  error,
  onRetry,
  retrying = false,
  compact = false,
  className,
}: {
  error: DecisionError;
  onRetry?: () => void;
  retrying?: boolean;
  compact?: boolean;
  className?: string;
}) {
  const navigate = useBbNavigate();
  const copy = decisionErrorCopy(error);
  return (
    <div
      role="alert"
      className={cn(
        "rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <Icon name="AlertCircle" className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium text-foreground">{copy.title}</p>
          <p className="text-muted-foreground">{copy.hint}</p>
          {compact ? null : (
            <p className="font-mono text-[11px] text-muted-foreground">{error.message}</p>
          )}
          {onRetry !== undefined || copy.settings ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {onRetry === undefined ? null : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  onClick={onRetry}
                  disabled={retrying}
                >
                  <Icon name="ArrowReloadHorizontal" className="size-3.5" />
                  {retrying ? "Retrying…" : "Retry"}
                </Button>
              )}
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
          ) : null}
        </div>
      </div>
    </div>
  );
}
