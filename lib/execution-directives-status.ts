import type { ExecutionDirectiveKind } from "./directives.ts";

export type ExecutionRuleRef = {
  id: string;
  label: string;
  actionKind: ExecutionDirectiveKind;
  isolatedWorkspaceOnly?: boolean;
};

export type ExecutionRulesState =
  | "Loading"
  | "On"
  | "Off"
  | "Workers only"
  | "Not set up"
  | "Unavailable";

export type ExecutionRulesStatus = {
  state: ExecutionRulesState;
  summary: string;
  active: boolean;
};

export type ExecutionRulesDecision = {
  configured: boolean;
  health: { state: string };
};

export type ExecutionRulesConfig = {
  configured: boolean;
  plainThread: ExecutionRuleRef[];
  orchestrateExecution: ExecutionRuleRef[];
};

function ruleNames(rules: ExecutionRuleRef[]): string {
  const shown = rules
    .slice(0, 2)
    .map((rule) => rule.label)
    .join(", ");
  return rules.length > 2 ? `${shown} +${rules.length - 2} more` : shown;
}

export function executionRulesStatus(
  decision: ExecutionRulesDecision | null,
  directives: ExecutionRulesConfig | null,
): ExecutionRulesStatus {
  if (decision === null || directives === null) {
    return { state: "Loading", summary: "Reading execution rules…", active: false };
  }
  const plain = directives.plainThread;
  const workers = directives.orchestrateExecution;
  if (plain.length === 0 && workers.length === 0) {
    return { state: "Off", summary: "No enabled execution rules.", active: false };
  }
  if (plain.length === 0) {
    return {
      state: "Workers only",
      summary: `${ruleNames(workers)} — Orchestrate workers only; no plain-thread rules.`,
      active: false,
    };
  }
  const promptRules = plain.filter((rule) => rule.actionKind === "prompt");
  const launchRules = plain.filter((rule) => rule.actionKind !== "prompt");
  const isolatedLaunchRules = launchRules.filter((rule) => rule.isolatedWorkspaceOnly === true);
  const sharedLaunchRules = launchRules.filter((rule) => rule.isolatedWorkspaceOnly !== true);
  const otherParts = [
    sharedLaunchRules.length > 0 ? `${ruleNames(sharedLaunchRules)} applied at session launch` : null,
    isolatedLaunchRules.length > 0
      ? `${ruleNames(isolatedLaunchRules)} applied only in isolated worktrees`
      : null,
    workers.length > 0 ? `${ruleNames(workers)} still applies to Orchestrate workers` : null,
  ].filter((part): part is string => part !== null);
  if (promptRules.length > 0 && !directives.configured) {
    return {
      state: "Not set up",
      summary: `${ruleNames(promptRules)} needs a Decision API key for plain threads${
        otherParts.length > 0 ? `; ${otherParts.join("; ")}` : ""
      }.`,
      active: false,
    };
  }
  if (promptRules.length > 0 && decision.health.state === "error") {
    return {
      state: "Unavailable",
      summary: `Plain-thread prompts pause while the decision model is unavailable${
        otherParts.length > 0 ? `; ${otherParts.join("; ")}` : ""
      }.`,
      active: false,
    };
  }
  const parts = [
    promptRules.length > 0 ? "plain-thread prompts via decision model" : null,
    sharedLaunchRules.length > 0 ? "plain threads at session launch" : null,
    isolatedLaunchRules.length > 0 ? "isolated worktrees only" : null,
    workers.length > 0 ? "Orchestrate workers" : null,
  ].filter((part): part is string => part !== null);
  return {
    state: "On",
    summary: `${ruleNames(plain)} — ${parts.join(" + ")}. Independent of the detector toggle.`,
    active: true,
  };
}
