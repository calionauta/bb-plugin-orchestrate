// User-authored execution directives. Pure helpers shared by server, UI and tests.

export type ExecutionDirectiveKind = "prompt" | "env" | "args" | "setup";

export type ExecutionDirectiveEnvVar = { name: string; value: string };

export type ExecutionDirectiveAction =
  | { kind: "prompt"; text: string }
  | { kind: "env"; providerId: string; env: ExecutionDirectiveEnvVar[] }
  | { kind: "args"; providerId: string; args: string[] }
  | { kind: "setup"; command: string };

/** Where a directive runs relative to Orchestrate. */
export type ExecutionDirectiveMode = "complement" | "alternative" | "always";

export const EXECUTION_DIRECTIVE_MODES: readonly ExecutionDirectiveMode[] = [
  "complement",
  "alternative",
  "always",
];

export type ExecutionDirective = {
  id: string;
  label: string;
  enabled: boolean;
  /** Prompt match criterion for the decision model on plain threads; unused by env actions. */
  when: string;
  /** Complement = Orchestrate execution workers, alternative = plain threads, always = both. */
  mode: ExecutionDirectiveMode;
  action: ExecutionDirectiveAction;
  /** Per-directive confidence override; null inherits decisionThreshold. */
  threshold: number | null;
  /** Skip this env directive unless the thread runs in an isolated worktree. */
  isolatedWorkspaceOnly?: boolean;
};

export const MAX_EXECUTION_DIRECTIVES = 8;
export const MAX_DIRECTIVE_ENV_VARS = 20;
export const MAX_DIRECTIVE_ARGS = 32;
export const EXECUTION_DIRECTIVE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const EXECUTION_DIRECTIVE_PROVIDER = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const EXECUTION_DIRECTIVE_ENV = /^[A-Z_][A-Z0-9_]*$/;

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

function normalizeEnvVars(raw: unknown): ExecutionDirectiveEnvVar[] | null {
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
    const env = normalizeEnvVars(actionObj.env);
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
    if (label === "") continue;

    const rawAction = item.action;
    if (typeof rawAction !== "object" || rawAction === null) continue;
    const action = normalizeAction(rawAction as Record<string, unknown>);
    if (action === null) continue;
    if (action.kind === "prompt" && when === "") continue;

    const rawMode = item.mode;
    if (typeof rawMode !== "string" || !(EXECUTION_DIRECTIVE_MODES as readonly string[]).includes(rawMode)) {
      continue;
    }
    const mode = rawMode as ExecutionDirectiveMode;
    const thresholdRaw = item.threshold;
    const threshold =
      typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw)
        ? Math.min(1, Math.max(0, thresholdRaw))
        : null;

    seenIds.add(id);
    const directive: ExecutionDirective = {
      id,
      label,
      enabled: item.enabled === true,
      when,
      mode,
      action,
      threshold,
    };
    if (item.isolatedWorkspaceOnly === true && action.kind === "env") {
      directive.isolatedWorkspaceOnly = true;
    }
    out.push(directive);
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
  }));
}

export function isOrchestrateExecutionStage(stage: string | undefined): boolean {
  const value = (stage ?? "").trim();
  return value !== "" && !NON_EXECUTION_STAGES.has(value);
}

export function directiveAppliesToOrchestrateExecution(directive: ExecutionDirective): boolean {
  return directive.mode === "complement" || directive.mode === "always";
}

export function directiveAppliesToPlainThread(directive: ExecutionDirective): boolean {
  return directive.mode === "alternative" || directive.mode === "always";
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
    directives.filter(
      (directive) =>
        directive.enabled &&
        directive.action.kind === "prompt" &&
        directiveAppliesToOrchestrateExecution(directive),
    ),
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
        directive.action.kind === "prompt" &&
        directiveAppliesToPlainThread(directive) &&
        matchedIds.has(directive.id),
    ),
  );
}

export type DirectiveApplicationContext = {
  /** Provider id the host is launching. */
  providerId?: string;
  /** Worker stage, when this thread belongs to Orchestrate execution. */
  stage?: string;
  /** True for any Orchestrate-managed thread without an execution stage (role threads, active Run origins). */
  orchestrateManaged?: boolean;
  /** True only when the thread's environment is a git worktree. */
  isolatedWorkspace?: boolean;
};

/**
 * Environment directives are chosen at session launch from the directive mode,
 * not from the per-message decision model. Planning/review/gate stages never
 * receive them.
 */
export function directiveAppliesToContext(
  directive: ExecutionDirective,
  context: DirectiveApplicationContext,
): boolean {
  if (!directive.enabled) return false;
  if (directive.isolatedWorkspaceOnly === true && context.isolatedWorkspace !== true) return false;
  const stage = (context.stage ?? "").trim();
  if (stage !== "" && NON_EXECUTION_STAGES.has(stage)) return false;
  if (isOrchestrateExecutionStage(stage)) {
    return directiveAppliesToOrchestrateExecution(directive);
  }
  if (context.orchestrateManaged === true) return false;
  return directiveAppliesToPlainThread(directive);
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

function directiveModesOverlap(a: ExecutionDirectiveMode, b: ExecutionDirectiveMode): boolean {
  return a === "always" || b === "always" || a === b;
}

/** First conflicting env assignment between enabled directives whose modes overlap. */
export function executionDirectiveEnvConflict(
  directives: readonly ExecutionDirective[],
): { firstLabel: string; secondLabel: string; providerId: string; name: string } | null {
  const seen = new Map<string, Array<{ label: string; mode: ExecutionDirectiveMode }>>();
  for (const directive of directives) {
    if (!directive.enabled || directive.action.kind !== "env") continue;
    for (const entry of directive.action.env) {
      const key = `${directive.action.providerId}\u0000${entry.name}`;
      const prior = seen.get(key) ?? [];
      const conflict = prior.find((item) => directiveModesOverlap(item.mode, directive.mode));
      if (conflict !== undefined) {
        return {
          firstLabel: conflict.label,
          secondLabel: directive.label,
          providerId: directive.action.providerId,
          name: entry.name,
        };
      }
      prior.push({ label: directive.label, mode: directive.mode });
      seen.set(key, prior);
    }
  }
  return null;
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
