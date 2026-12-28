export type ExecutionRuleRef = { id: string; label: string };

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
  if (!directives.configured) {
    return {
      state: "Not set up",
      summary: `${ruleNames(plain)} needs a Decision API key for plain threads${
        workers.length > 0 ? `; ${ruleNames(workers)} still applies to Orchestrate workers` : ""
      }.`,
      active: false,
    };
  }
  if (decision.health.state === "error") {
    return {
      state: "Unavailable",
      summary: `Plain-thread rules pause while the decision model is unavailable${
        workers.length > 0 ? `; ${ruleNames(workers)} still applies to Orchestrate workers` : ""
      }.`,
      active: false,
    };
  }
  return {
    state: "On",
    summary: `${ruleNames(plain)} — ${
      workers.length > 0
        ? "plain threads via decision model + Orchestrate workers"
        : "plain threads via decision model"
    }. Independent of the detector toggle.`,
    active: true,
  };
}
