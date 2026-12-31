import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import type { ProjectRule } from "@/lib/rules";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ALL_PROJECTS } from "@/lib/kanvas-landing";

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

function scopeLabel(rule: ProjectRule): string {
  if (rule.scope.kind === "always") return "all cards";
  if (rule.scope.kind === "kind") return `kind: ${rule.scope.value}`;
  return `files: ${rule.scope.prefix}`;
}

/** Per-project typed policy editor: constraints (advice) and checks (runner-enforced commands). */
export function ProjectRules({ projectId }: { projectId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [open, setOpen] = useState(false);
  const [rules, setRules] = useState<ProjectRule[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [type, setType] = useState<"constraint" | "check">("constraint");
  const [label, setLabel] = useState("");
  const [body, setBody] = useState("");
  const [scopeKind, setScopeKind] = useState<"always" | "files" | "kind">("always");
  const [scopeValue, setScopeValue] = useState("");

  const load = useCallback(async () => {
    if (projectId === "") return;
    try {
      const result = await rpc.call("rules_get", { projectId });
      setRules(result.rules as ProjectRule[]);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [projectId, rpc]);

  useEffect(() => {
    setRules([]);
    setError(null);
    void load();
  }, [load]);

  const save = async (next: ProjectRule[]) => {
    setBusy(true);
    try {
      const result = await rpc.call("rules_save", { projectId, rules: next });
      setRules(result.rules as ProjectRule[]);
      setError(null);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (projectId === "" || projectId === ALL_PROJECTS) return null;

  const add = async () => {
    const trimmed = body.trim();
    if (trimmed === "") {
      setError(type === "check" ? "Check command is required." : "Constraint text is required.");
      return;
    }
    const scope =
      scopeKind === "always"
        ? { kind: "always" as const }
        : scopeKind === "files"
          ? { kind: "files" as const, prefix: scopeValue }
          : { kind: "kind" as const, kindName: scopeValue };
    const raw = {
      type,
      label,
      scope,
      enabled: true,
      ...(type === "check" ? { command: trimmed } : { text: trimmed }),
    };
    const ok = await save([...(rules as unknown[]), raw] as ProjectRule[]);
    if (ok) {
      setLabel("");
      setBody("");
      setScopeValue("");
    }
  };

  return (
    <div className="mt-1.5">
      <button
        type="button"
        className="text-xs font-medium text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void load();
        }}
      >
        Project rules{rules.length > 0 ? ` (${rules.length})` : ""}
      </button>
      {open ? (
        <div className="mt-2 space-y-2 rounded-lg border border-border/80 bg-card p-3">
          <p className="text-xs text-muted-foreground">
            Constraints are injected into matching planner/worker prompts; checks run with verification. Scopes: all
            cards, a task kind, or a files prefix. Maximum 30 rules per project.
          </p>
          {rules.length > 0 ? (
            <ul className="space-y-1">
              {rules.map((rule) => (
                <li key={rule.id} className="flex items-start justify-between gap-2 text-xs">
                  <span>
                    <span className="font-medium">{rule.enabled ? "" : "(disabled) "}{rule.label || rule.type}</span>{" "}
                    <span className="text-muted-foreground">
                      [{rule.type} · {scopeLabel(rule)}] {rule.type === "check" ? `\`${rule.command}\`` : rule.text}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void save(rules.map((item) => (item.id === rule.id ? { ...item, enabled: !item.enabled } : item)))
                      }
                    >
                      {rule.enabled ? "Disable" : "Enable"}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void save(rules.filter((item) => item.id !== rule.id))}
                    >
                      Remove
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">No rules yet.</p>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs">
              Type
              <select
                className="ml-1 rounded border border-input bg-transparent px-1.5 py-1 text-xs"
                value={type}
                onChange={(event) => setType(event.target.value === "check" ? "check" : "constraint")}
              >
                <option value="constraint">Constraint (advice)</option>
                <option value="check">Check (runs on verify)</option>
              </select>
            </label>
            <label className="text-xs">
              Scope
              <select
                className="ml-1 rounded border border-input bg-transparent px-1.5 py-1 text-xs"
                value={scopeKind}
                onChange={(event) =>
                  setScopeKind(event.target.value === "files" ? "files" : event.target.value === "kind" ? "kind" : "always")
                }
              >
                <option value="always">All cards</option>
                <option value="files">Files prefix</option>
                <option value="kind">Task kind</option>
              </select>
            </label>
            {scopeKind !== "always" ? (
              <Input
                className="w-40"
                aria-label={scopeKind === "files" ? "Files prefix" : "Task kind"}
                placeholder={scopeKind === "files" ? "src/ui" : "ui-docs"}
                value={scopeValue}
                onChange={(event) => setScopeValue(event.target.value)}
              />
            ) : null}
            <Input
              className="w-36"
              aria-label="Rule label"
              placeholder="Label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
            />
            <Input
              className="min-w-56 flex-1"
              aria-label={type === "check" ? "Check command" : "Constraint text"}
              placeholder={type === "check" ? "npm run typecheck" : "Keep README flags in sync"}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
            <Button type="button" size="sm" disabled={busy} onClick={() => void add()}>
              Add rule
            </Button>
          </div>
          {error !== null ? <p className="text-xs text-destructive">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
