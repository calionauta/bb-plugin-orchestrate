// User-authored execution directives. Pure helpers shared by server, UI and tests.

export type ExecutionDirectiveKind = "prompt" | "env" | "args" | "setup";

export type ExecutionDirectiveEnvVar = { name: string; value: string };

export type ExecutionDirectiveAction =
  | { kind: "prompt"; text: string }
  | { kind: "env"; providerId: string; env: ExecutionDirectiveEnvVar[] }
  | { kind: "args"; providerId: string; args: string[] }
  | { kind: "setup"; command: string };

export type ExecutionDirectiveScopes = {
  /** Ordinary thread messages: the decision model decides per message. */
  plainThread: boolean;
  /** Orchestrate Run/Goal/board workers: always applied, no decision model call. */
  orchestrateExecution: boolean;
};

export type ExecutionDirective = {
  id: string;
  label: string;
  enabled: boolean;
  /** Natural-language match criterion shown to the decision model for plain threads. */
  when: string;
  action: ExecutionDirectiveAction;
  scopes: ExecutionDirectiveScopes;
  /** Per-directive confidence override; null inherits decisionThreshold. */
  threshold: number | null;
};

export const MAX_EXECUTION_DIRECTIVES = 8;
export const MAX_DIRECTIVE_ENV_VARS = 20;
export const MAX_DIRECTIVE_ARGS = 32;
export const EXECUTION_DIRECTIVE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const EXECUTION_DIRECTIVE_PROVIDER = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const EXECUTION_DIRECTIVE_ENV = /^[A-Z_][A-Z0-9_]*$/;

export const DEFAULT_EXECUTION_DIRECTIVE: ExecutionDirective = {
  id: "modulator-build",
  label: "Modulator build",
  enabled: true,
  when: "Tasks that implement, fix, refactor or otherwise change repository files (not pure questions, explanations or planning without edits).",
  action: {
    kind: "env",
    providerId: "pi",
    env: [{ name: "MODULATOR_ROLE", value: "build" }],
  },
  scopes: { plainThread: true, orchestrateExecution: true },
  threshold: null,
};

export const DEFAULT_EXECUTION_DIRECTIVES: ExecutionDirective[] = [DEFAULT_EXECUTION_DIRECTIVE];

/** Stages that plan, review, verify or coordinate never receive execution directives. */
export const NON_EXECUTION_STAGES: ReadonlySet<string> = new Set([
  "shape",
  "plan",
  "plan-review",
  "interface",
  "review",
  "review-delta",
  "verify",
  "acceptance",
  "coordinator",
]);

/**
 * `args` and `setup` are part of the taxonomy so configs do not need a new
 * schema later, but bb has no launch-argv or pre-launch command hook yet.
 * Keep them unsupported until the host exposes one.
 */
export function isExecutionDirectiveKindSupported(kind: ExecutionDirectiveKind): boolean {
  return kind === "prompt" || kind === "env";
}

const trimmedString = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

function normalizeEnvVars(raw: unknown, legacy?: Record<string, unknown>): ExecutionDirectiveEnvVar[] | null {
  const env: ExecutionDirectiveEnvVar[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (env.length >= MAX_DIRECTIVE_ENV_VARS) break;
      if (typeof entry !== "object" || entry === null) continue;
      const item = entry as Record<string, unknown>;
      const name = trimmedString(item.name, 128);
      const value = trimmedString(item.value, 500);
      if (!EXECUTION_DIRECTIVE_ENV.test(name) || value === "") continue;
      env.push({ name, value });
    }
  } else if (legacy !== undefined) {
    const name = trimmedString(legacy.envName, 128);
    const value = trimmedString(legacy.envValue, 500);
    if (EXECUTION_DIRECTIVE_ENV.test(name) && value !== "") env.push({ name, value });
  }
  return env.length > 0 ? env : null;
}

function normalizeAction(actionObj: Record<string, unknown>): ExecutionDirectiveAction | null {
  const kind = actionObj.kind;
  if (kind === "prepend-text" || kind === "prompt") {
    const text = trimmedString(actionObj.text, 2000);
    return text === "" ? null : { kind: "prompt", text };
  }
  if (kind === "session-action" || kind === "env") {
    const providerId = trimmedString(actionObj.providerId, 48).toLowerCase();
    if (!EXECUTION_DIRECTIVE_PROVIDER.test(providerId)) return null;
    const env = normalizeEnvVars(actionObj.env, actionObj);
    if (env === null) return null;
    return { kind: "env", providerId, env };
  }
  if (kind === "args") {
    const providerId = trimmedString(actionObj.providerId, 48).toLowerCase();
    if (!EXECUTION_DIRECTIVE_PROVIDER.test(providerId)) return null;
    if (!Array.isArray(actionObj.args)) return null;
    const args: string[] = [];
    for (const entry of actionObj.args) {
      if (args.length >= MAX_DIRECTIVE_ARGS) break;
      const arg = trimmedString(entry, 500);
      if (arg !== "") args.push(arg);
    }
    return args.length > 0 ? { kind: "args", providerId, args } : null;
  }
  if (kind === "setup") {
    const command = trimmedString(actionObj.command, 2000);
    return command === "" ? null : { kind: "setup", command };
  }
  return null;
}

export function normalizeExecutionDirectives(raw: unknown): ExecutionDirective[] {
  if (!Array.isArray(raw)) return [];
  const out: ExecutionDirective[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw) {
    if (out.length >= MAX_EXECUTION_DIRECTIVES) break;
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const id = trimmedString(item.id, 48).toLowerCase();
    const label = trimmedString(item.label, 80);
    const when = trimmedString(item.when, 500);
    if (!EXECUTION_DIRECTIVE_ID.test(id) || seenIds.has(id)) continue;
    if (label === "" || when === "") continue;

    const rawAction = item.action;
    if (typeof rawAction !== "object" || rawAction === null) continue;
    const action = normalizeAction(rawAction as Record<string, unknown>);
    if (action === null) continue;

    const rawScopes = item.scopes;
    const scopesObj =
      typeof rawScopes === "object" && rawScopes !== null ? (rawScopes as Record<string, unknown>) : {};
    const thresholdRaw = item.threshold;
    const threshold =
      typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw)
        ? Math.min(1, Math.max(0, thresholdRaw))
        : null;

    seenIds.add(id);
    out.push({
      id,
      label,
      enabled: item.enabled === true,
      when,
      action,
      scopes: {
        plainThread: scopesObj.plainThread === true,
        orchestrateExecution: scopesObj.orchestrateExecution === true,
      },
      threshold,
    });
  }
  return out;
}

function cloneAction(action: ExecutionDirectiveAction): ExecutionDirectiveAction {
  switch (action.kind) {
    case "env":
      return { ...action, env: action.env.map((entry) => ({ ...entry })) };
    case "args":
      return { ...action, args: [...action.args] };
    default:
      return { ...action };
  }
}

export function cloneExecutionDirectives(directives: readonly ExecutionDirective[]): ExecutionDirective[] {
  return directives.map((directive) => ({
    ...directive,
    action: cloneAction(directive.action),
    scopes: { ...directive.scopes },
  }));
}

export function isOrchestrateExecutionStage(stage: string | undefined): boolean {
  const value = (stage ?? "").trim();
  return value !== "" && !NON_EXECUTION_STAGES.has(value);
}

export function executionDirectiveThreshold(
  directive: ExecutionDirective,
  fallback: number,
): number {
  return directive.threshold === null ? fallback : directive.threshold;
}

export function executionPrependBlock(directives: readonly ExecutionDirective[]): string | null {
  const parts: string[] = [];
  for (const directive of directives) {
    if (!directive.enabled || directive.action.kind !== "prompt") continue;
    parts.push(`### ${directive.label}\n${directive.action.text}`);
  }
  if (parts.length === 0) return null;
  return `## Execution directives (Orchestrate)\n${parts.join("\n\n")}`;
}

/** Deterministic injection into worker prompts only; planning/review stages pass through untouched. */
export function applyExecutionDirectivesToPrompt(
  prompt: string,
  directives: readonly ExecutionDirective[],
  stage: string | undefined,
): string {
  if (!isOrchestrateExecutionStage(stage)) return prompt;
  const block = executionPrependBlock(
    directives.filter((directive) => directive.enabled && directive.scopes.orchestrateExecution),
  );
  return block === null ? prompt : `${block}\n\n${prompt}`;
}

export function plainThreadPrependBlock(
  directives: readonly ExecutionDirective[],
  matchedIds: ReadonlySet<string>,
): string | null {
  return executionPrependBlock(
    directives.filter(
      (directive) =>
        directive.enabled &&
        directive.scopes.plainThread &&
        matchedIds.has(directive.id),
    ),
  );
}

export type DirectiveApplicationContext = {
  /** Provider id the host is launching. */
  providerId?: string;
  /** Worker stage, when this thread belongs to Orchestrate execution. */
  stage?: string;
  /** Directive ids matched by the decision model for this plain-thread message. */
  plainMatchedIds?: ReadonlySet<string>;
};

export function directiveAppliesToContext(
  directive: ExecutionDirective,
  context: DirectiveApplicationContext,
): boolean {
  if (!directive.enabled) return false;
  if (
    directive.scopes.orchestrateExecution &&
    isOrchestrateExecutionStage(context.stage)
  ) {
    return true;
  }
  return (
    directive.scopes.plainThread === true &&
    context.plainMatchedIds !== undefined &&
    context.plainMatchedIds.has(directive.id)
  );
}

export type DirectiveEnvEntry = {
  directiveId: string;
  label: string;
  name: string;
  value: string;
};

export function executionDirectiveEnv(
  directives: readonly ExecutionDirective[],
  context: DirectiveApplicationContext,
): DirectiveEnvEntry[] {
  const out: DirectiveEnvEntry[] = [];
  for (const directive of directives) {
    if (directive.action.kind !== "env") continue;
    if (context.providerId !== undefined && directive.action.providerId !== context.providerId) continue;
    if (!directiveAppliesToContext(directive, context)) continue;
    for (const entry of directive.action.env) {
      out.push({
        directiveId: directive.id,
        label: directive.label,
        name: entry.name,
        value: entry.value,
      });
    }
  }
  return out;
}

export function executionDirectiveProviderIds(directives: readonly ExecutionDirective[]): string[] {
  const ids = new Set<string>();
  for (const directive of directives) {
    if (!directive.enabled || directive.action.kind !== "env") continue;
    ids.add(directive.action.providerId);
  }
  return [...ids];
}

export function directiveDecisionCriteria(directive: ExecutionDirective): Record<string, string> {
  return {
    apply: `Apply when the user's request matches: ${directive.when}`,
    skip: "Skip for questions, explanations, planning without edits, or anything that does not match the apply condition.",
  };
}

export function directiveDecisionQuestionName(index: number): string {
  return `directive_${index}`;
}

export function isOrchestrateCommandText(text: string): boolean {
  return /^\s*\/orchestrate\b/i.test(text);
}
