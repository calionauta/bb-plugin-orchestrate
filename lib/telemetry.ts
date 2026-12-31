// Deterministic failure classification for attempt telemetry. No model calls.

export type FailureClass =
  | "protected_path"
  | "timeout"
  | "environment"
  | "plan_lint"
  | "review"
  | "verification"
  | "other";

const RULES: Array<{ failureClass: FailureClass; pattern: RegExp }> = [
  { failureClass: "plan_lint", pattern: /plan (rejected|lint)|plan-lint|lintRunPlan/i },
  { failureClass: "protected_path", pattern: /protected[ _-]?(path|file|overlap)|protectedPaths/i },
  { failureClass: "timeout", pattern: /timed out|timeout|deadline exceeded/i },
  { failureClass: "environment", pattern: /environment|command not found|ENOENT|no such file or directory/i },
  { failureClass: "review", pattern: /\breview(?:ed|ing|s)?\b/i },
  { failureClass: "verification", pattern: /verif|failed|exit code|command/i },
];

export function classifyFailure(text: string | null | undefined): FailureClass {
  const value = (text ?? "").trim();
  if (value === "") return "other";
  for (const rule of RULES) {
    if (rule.pattern.test(value)) return rule.failureClass;
  }
  return "other";
}

export function failureNote(text: string | null | undefined, max = 240): string {
  const value = (text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
