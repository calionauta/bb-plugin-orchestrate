import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import type { ExecutionDirectiveKind } from "@/lib/directives";

export type DirectiveRuleRef = { id: string; label: string; actionKind: ExecutionDirectiveKind };

export type ExecutionDirectivesConfigView = {
  configured: boolean;
  threshold: number;
  plainThread: DirectiveRuleRef[];
  orchestrateExecution: DirectiveRuleRef[];
};

export function useExecutionDirectivesConfig() {
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const settingsKey = JSON.stringify(settings.values);
  const [config, setConfig] = useState<ExecutionDirectivesConfigView | null>(null);

  const reload = useCallback(() => {
    void rpc.call("execution_directives_config", null).then(
      (next) => setConfig(next as ExecutionDirectivesConfigView),
      () => {
        // Keep the last config; sending still works without directive chips.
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
