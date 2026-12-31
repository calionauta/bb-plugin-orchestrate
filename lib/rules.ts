// Project policy rules: typed, scoped guidance a human owns (constraint = advisory text,
// check = command the runner enforces on matching cards).
import { randomUUID } from "node:crypto";
import { normalizeRepoPath } from "./repo-path.ts";
import { normalizeTaskKind } from "./team.ts";

export type RuleScope =
  | { kind: "always" }
  | { kind: "kind"; value: string }
  | { kind: "files"; prefix: string };

type ProjectRuleBase = {
  id: string;
  label: string;
  scope: RuleScope;
  enabled: boolean;
  createdAt: number;
};

export type ConstraintRule = ProjectRuleBase & { type: "constraint"; text: string };
export type CheckRule = ProjectRuleBase & { type: "check"; command: string };
export type ProjectRule = ConstraintRule | CheckRule;

export type RuleContext = {
  kind?: string | null;
  files?: readonly string[] | null;
};

export const MAX_PROJECT_RULES = 30;
export const MAX_RULE_LABEL = 80;
export const MAX_RULE_TEXT = 300;
export const MAX_RULE_COMMAND = 500;
export const MAX_RULE_SCOPE_PREFIX = 200;
export const MAX_RULES_PROMPT_CHARS = 2500;

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeScope(raw: unknown): RuleScope | null {
  if (raw === undefined || raw === null) return { kind: "always" };
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const kind = nonEmptyString(value.kind);
  if (kind === "always" || kind === "") return { kind: "always" };
  if (kind === "kind") {
    const slug = normalizeTaskKind(value.kindName ?? value.value);
    return slug === "" ? null : { kind: "kind", value: slug };
  }
  if (kind === "files") {
    const prefix = normalizeRepoPath(nonEmptyString(value.prefix));
    if (prefix === "" || prefix.length > MAX_RULE_SCOPE_PREFIX) return null;
    return { kind: "files", prefix };
  }
  return null;
}

/** Validate + normalize one rule input. Returns the rule or an error message. */
export function parseProjectRule(
  raw: unknown,
  opts: { now?: number } = {},
): { ok: true; rule: ProjectRule } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "Rule must be an object." };
  }
  const value = raw as Record<string, unknown>;
  const type = value.type;
  if (type !== "constraint" && type !== "check") {
    return { ok: false, error: `Rule type must be "constraint" or "check".` };
  }
  const label = nonEmptyString(value.label);
  const id = nonEmptyString(value.id) || randomUUID();
  if (id.length > 100) return { ok: false, error: "Rule id is too long." };
  if (label.length > MAX_RULE_LABEL) {
    return { ok: false, error: `Rule label is longer than ${MAX_RULE_LABEL} characters.` };
  }
  const scope = normalizeScope(value.scope);
  if (scope === null) {
    return { ok: false, error: "Rule scope must be always, {kind:\"kind\", kindName}, or {kind:\"files\", prefix}." };
  }
  const enabled = value.enabled === undefined ? true : value.enabled === true;
  const createdAt = typeof value.createdAt === "number" && Number.isFinite(value.createdAt) ? value.createdAt : (opts.now ?? Date.now());
  const base = { id, label: label === "" ? type : label, scope, enabled, createdAt };
  if (type === "constraint") {
    const text = nonEmptyString(value.text);
    if (text === "") return { ok: false, error: "Constraint text is required." };
    if (text.length > MAX_RULE_TEXT) {
      return { ok: false, error: `Constraint text is longer than ${MAX_RULE_TEXT} characters.` };
    }
    return { ok: true, rule: { ...base, type: "constraint", text } };
  }
  const command = nonEmptyString(value.command);
  if (command === "") return { ok: false, error: "Check command is required." };
  if (command.length > MAX_RULE_COMMAND) {
    return { ok: false, error: `Check command is longer than ${MAX_RULE_COMMAND} characters.` };
  }
  if (command.includes("\n") || command.includes("\r") || command.includes("\0")) {
    return { ok: false, error: "Check command must be a single line." };
  }
  return { ok: true, rule: { ...base, type: "check", command } };
}

/** Tolerant read of stored rules (drops malformed entries, dedupes ids, caps the list). */
export function normalizeProjectRules(raw: unknown): ProjectRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: ProjectRule[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const parsed = parseProjectRule(item);
    if (!parsed.ok) continue;
    if (ids.has(parsed.rule.id)) continue;
    ids.add(parsed.rule.id);
    rules.push(parsed.rule);
  }
  return rules.slice(0, MAX_PROJECT_RULES);
}

export function normalizeProjectRulesByProject(raw: unknown): Record<string, ProjectRule[]> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, ProjectRule[]> = {};
  for (const [projectId, list] of Object.entries(raw as Record<string, unknown>)) {
    const id = projectId.trim();
    if (id === "") continue;
    const rules = normalizeProjectRules(list);
    if (rules.length > 0) out[id] = rules;
  }
  return out;
}

function matchesPrefix(file: string, prefix: string): boolean {
  const normalizedFile = normalizeRepoPath(file);
  const normalizedPrefix = normalizeRepoPath(prefix);
  if (normalizedFile === "" || normalizedPrefix === "") return false;
  return normalizedFile === normalizedPrefix || normalizedFile.startsWith(`${normalizedPrefix}/`);
}

export function ruleMatchesScope(rule: Pick<ProjectRule, "scope">, ctx: RuleContext): boolean {
  const scope = rule.scope;
  if (scope.kind === "always") return true;
  if (scope.kind === "kind") {
    const ctxKind = normalizeTaskKind(ctx.kind ?? "");
    return ctxKind !== "" && ctxKind === normalizeTaskKind(scope.value);
  }
  const files = ctx.files ?? [];
  return files.some((file) => matchesPrefix(file, scope.prefix));
}

export function matchingRules(rules: readonly ProjectRule[], ctx: RuleContext): ProjectRule[] {
  return rules.filter((rule) => rule.enabled && ruleMatchesScope(rule, ctx));
}

export function formatRuleScope(scope: RuleScope): string {
  if (scope.kind === "always") return "all cards";
  if (scope.kind === "kind") return `kind ${scope.value}`;
  return `files ${scope.prefix}`;
}

export function ruleBodyText(rule: ProjectRule): string {
  return rule.type === "check" ? `check: \`${rule.command}\`` : rule.text;
}

export function houseCheckCommands(rules: readonly ProjectRule[], ctx: RuleContext): string[] {
  const commands: string[] = [];
  for (const rule of matchingRules(rules, ctx)) {
    if (rule.type === "check" && !commands.includes(rule.command)) commands.push(rule.command);
  }
  return commands;
}

function ruleLine(rule: ProjectRule): string {
  const label = rule.label === "" ? rule.type : rule.label;
  return `- [${formatRuleScope(rule.scope)}] ${label}: ${ruleBodyText(rule)}`;
}

/** Rules injected into a worker task brief or Kanvas card worker. Caps the block size. */
export function projectRulesPromptBlock(rules: readonly ProjectRule[], ctx: RuleContext): string {
  const matched = matchingRules(rules, ctx);
  if (matched.length === 0) return "";
  const lines = ["## Project rules (human-configured; runner-enforced where a check is shown)"];
  for (const rule of matched) {
    const line = ruleLine(rule);
    if (lines.join("\n").length + 1 + line.length > MAX_RULES_PROMPT_CHARS) break;
    lines.push(line);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

/** Full catalog for the planner so tasks can declare kind/files and satisfy project rules. */
export function plannerRulesCatalogBlock(rules: readonly ProjectRule[]): string {
  const enabled = rules.filter((rule) => rule.enabled);
  if (enabled.length === 0) return "";
  const lines = [
    "## Project rules (human-configured policy)",
    "Keep the plan consistent with these rules; matched constraints and checks are injected into worker briefs automatically.",
  ];
  for (const rule of enabled) {
    const line = ruleLine(rule);
    if (lines.join("\n").length + 1 + line.length > MAX_RULES_PROMPT_CHARS) break;
    lines.push(line);
  }
  return lines.join("\n");
}
