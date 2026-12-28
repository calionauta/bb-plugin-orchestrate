import { useCallback, useEffect, useRef, useState } from "react";
import { useComposer, useRealtime, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { isOrchestrateInvocation } from "@/lib/decision-copy";
import type { ExecutionDirectiveKind } from "@/lib/directives";

type DirectivesConfig = {
  configured: boolean;
  threshold: number;
  plainThread: Array<{ id: string; label: string }>;
};

type DirectiveMatch = {
  id: string;
  label: string;
  confidence: number;
  threshold: number;
  actionKind: ExecutionDirectiveKind;
};

const ACTION_KIND_LABELS: Record<ExecutionDirectiveKind, string> = {
  prompt: "prompt prelude",
  env: "environment vars",
  args: "CLI arguments",
  setup: "setup command",
};

const DIRECTIVE_DEBOUNCE_MS = 600;

export function ExecutionDirectivesBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const settingsKey = JSON.stringify(settings.values);
  const [config, setConfig] = useState<DirectivesConfig | null>(null);
  const [matches, setMatches] = useState<{ text: string; items: DirectiveMatch[] } | null>(null);
  const seqRef = useRef(0);

  const loadConfig = useCallback(() => {
    void rpc.call("execution_directives_config", null).then(
      (next) => setConfig(next as DirectivesConfig),
      () => {
        // Keep the last config; sending still works without directive chips.
      },
    );
  }, [rpc]);

  useEffect(() => {
    loadConfig();
    window.addEventListener("focus", loadConfig);
    return () => window.removeEventListener("focus", loadConfig);
  }, [loadConfig, settingsKey]);

  useRealtime("orchestrate-changed", loadConfig);

  const rawText = composer.text;
  const trimmed = rawText.trim();
  const scope = composer.scope;
  const supported = scope.kind === "new-thread" || scope.kind === "thread";
  const active =
    supported &&
    config !== null &&
    config.configured &&
    config.plainThread.length > 0 &&
    trimmed !== "" &&
    !isOrchestrateInvocation(trimmed);

  useEffect(() => {
    if (!active) {
      seqRef.current++;
      setMatches(null);
      return;
    }
    const seq = ++seqRef.current;
    const text = trimmed;
    const threadId = scope.kind === "thread" ? scope.threadId : undefined;
    const projectId =
      scope.kind === "thread" || scope.kind === "new-thread" ? scope.projectId ?? undefined : undefined;
    const timer = setTimeout(() => {
      void rpc
        .call("execution_directives_evaluate", {
          text,
          ...(threadId === undefined ? {} : { threadId }),
          ...(projectId === undefined ? {} : { projectId }),
        })
        .then(
          (result) => {
            if (seqRef.current !== seq) return;
            if (result.status === "ok") {
              setMatches({ text, items: result.matches as DirectiveMatch[] });
            } else {
              setMatches(null);
            }
          },
          () => {
            if (seqRef.current === seq) setMatches(null);
          },
        );
    }, DIRECTIVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [active, trimmed, scope, rpc]);

  const visible = matches !== null && matches.text === trimmed ? matches.items : [];
  if (!active || visible.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-1 pb-1.5 text-xs">
      {visible.map((match) => (
        <span
          key={match.id}
          title={`Execution directive "${match.label}" will apply (confidence ${Math.round(match.confidence * 100)}% ≥ ${Math.round(match.threshold * 100)}%). Action: ${ACTION_KIND_LABELS[match.actionKind]}.`}
          className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted px-2 py-0.5 font-medium text-muted-foreground"
        >
          <span aria-hidden>⚡</span>
          <span>{match.label}</span>
          <span className="text-[10px] tabular-nums opacity-70">
            {Math.round(match.confidence * 100)}%
          </span>
        </span>
      ))}
    </div>
  );
}
