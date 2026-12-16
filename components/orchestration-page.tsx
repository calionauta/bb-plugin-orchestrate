import { useCallback, useEffect, useState } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract, Role } from "../server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

const ROLE_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;

const TEXTAREA_CLASS =
  "flex w-full rounded-md border border-input bg-transparent px-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

/** Roles the orchestrator can spawn threads as: provider/model/reasoning from BB's own picker. */
export function RolesEditor() {
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useState<Role[] | null>(null);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  const refetch = useCallback(() => {
    rpc.call("roles_list").then(
      (result) => {
        setDraft(result.roles);
        setError(null);
        setSaved(false);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  const update = (index: number, patch: Partial<Role>) => {
    setDraft((current) =>
      current === null
        ? current
        : current.map((role, i) => (i === index ? { ...role, ...patch } : role)),
    );
    setSaved(false);
  };

  const remove = (index: number) => {
    setDraft((current) => (current === null ? current : current.filter((_, i) => i !== index)));
    setSaved(false);
  };

  const add = () => {
    const name = newName.trim();
    if (name === "" || busy) return;
    if (!ROLE_NAME.test(name)) {
      setError("Role names use lowercase letters, digits and dashes (max 48 chars).");
      return;
    }
    if (draft?.some((role) => role.name === name)) {
      setError(`Role "${name}" already exists.`);
      return;
    }
    setBusy(true);
    rpc.call("roles_defaults").then(
      (tuple) => {
        setDraft((current) => [
          ...(current ?? []),
          {
            name,
            providerId: tuple.providerId,
            model: tuple.model,
            reasoningLevel: tuple.reasoningLevel,
            instructions: "",
            inherit: false,
          },
        ]);
        setNewName("");
        setError(null);
        setSaved(false);
        setBusy(false);
      },
      (cause: unknown) => {
        setError(errorMessage(cause));
        setBusy(false);
      },
    );
  };

  const toggleInherit = (index: number, inherit: boolean) => {
    const role = draft?.[index];
    if (role === undefined) return;
    if (inherit) {
      update(index, { inherit: true, providerId: "", model: "", reasoningLevel: "" });
      return;
    }
    if (role.providerId !== "" && role.model !== "" && role.reasoningLevel !== "") {
      update(index, { inherit: false });
      return;
    }
    setBusy(true);
    rpc.call("roles_defaults").then(
      (tuple) => {
        update(index, {
          inherit: false,
          providerId: tuple.providerId,
          model: tuple.model,
          reasoningLevel: tuple.reasoningLevel,
        });
        setError(null);
        setBusy(false);
      },
      (cause: unknown) => {
        setError(errorMessage(cause));
        setBusy(false);
      },
    );
  };

  const save = () => {
    if (draft === null || busy) return;
    setBusy(true);
    rpc.call("roles_save", { roles: draft }).then(
      (result) => {
        setDraft(result.roles);
        setSaved(true);
        setError(null);
        setBusy(false);
      },
      (cause: unknown) => {
        setError(errorMessage(cause));
        setBusy(false);
      },
    );
  };

  return (
    <div className="grid gap-3">
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {draft === null ? (
        <EmptyState>Loading roles…</EmptyState>
      ) : draft.length === 0 ? (
        <EmptyState>
          No roles yet. Add one below — each role is one provider/model/reasoning choice used
          when spawning a thread for that role.
        </EmptyState>
      ) : (
        <ul className="grid gap-3">
          {draft.map((role, index) => (
            <li
              key={role.name}
              className="grid gap-2 rounded-lg border border-border bg-card p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <code className="text-sm font-medium text-foreground">{role.name}</code>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={`Remove role "${role.name}"`}
                  onClick={() => remove(index)}
                >
                  <Icon name="Trash2" className="size-4" />
                  Remove
                </Button>
              </div>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={role.inherit === true}
                  onChange={(event) => toggleInherit(index, event.target.checked)}
                />
                <span>Same provider/model/reasoning as the spawning (orchestrator) thread</span>
              </label>
              {role.inherit === true ? (
                <p className="text-xs text-muted-foreground">
                  Inherits the spawning thread&apos;s provider, model and reasoning level at spawn time.
                </p>
              ) : role.providerId !== "" && role.model !== "" ? (
                <div className="min-w-0">
                  <ProviderModelPicker
                    value={{
                      providerId: role.providerId,
                      model: role.model,
                      reasoningLevel: role.reasoningLevel,
                    }}
                    onChange={(next) =>
                      update(index, {
                        providerId: next.providerId,
                        model: next.model,
                        reasoningLevel: next.reasoningLevel,
                      })
                    }
                  />
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  No model selected for this role yet — set one with{" "}
                  <code>
                    bb orchestrate role-set {role.name} --provider … --model … --reasoning …
                  </code>
                </p>
              )}
              <label className="grid gap-1 text-xs text-muted-foreground">
                <span>Extra instructions (optional, prepended to the role prompt)</span>
                <textarea
                  className={cn(TEXTAREA_CLASS)}
                  rows={2}
                  value={role.instructions}
                  placeholder="e.g. Run tests before reporting; do not touch vendor/."
                  onChange={(event) => update(index, { instructions: event.target.value })}
                />
              </label>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          placeholder="new-role-name"
          aria-label="New role name"
          className="max-w-56"
        />
        <Button
          variant="outline"
          size="sm"
          onClick={add}
          disabled={busy || newName.trim() === ""}
        >
          <Icon name="Plus" className="size-4" />
          Add role
        </Button>
        <span className="flex-1" />
        {saved ? <span className="text-xs text-muted-foreground">Saved</span> : null}
        <Button size="sm" onClick={save} disabled={busy || draft === null}>
          Save roles
        </Button>
      </div>
    </div>
  );
}

/** Which role each orchestration stage uses (stage -> role bindings). */
export function StagesEditor() {
  const rpc = useRpc<typeof rpcContract>();
  const [roles, setRoles] = useState<Role[]>([]);
  const [bindings, setBindings] = useState<Array<{ stage: string; role: string }> | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  const refetch = useCallback(() => {
    Promise.all([rpc.call("roles_list"), rpc.call("stages_list")]).then(
      ([rolesResult, stagesResult]) => {
        setRoles(rolesResult.roles);
        setBindings(stagesResult.bindings);
        const map: Record<string, string> = {};
        for (const binding of stagesResult.bindings) map[binding.stage] = binding.role;
        setDraft(map);
        setError(null);
        setSaved(false);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  const save = () => {
    if (bindings === null || busy) return;
    setBusy(true);
    rpc.call("stages_save", {
      bindings: bindings.map((binding) => ({
        stage: binding.stage,
        role: draft[binding.stage] ?? "",
      })),
    }).then(
      (result) => {
        setBindings(result.bindings);
        setSaved(true);
        setError(null);
        setBusy(false);
      },
      (cause: unknown) => {
        setError(errorMessage(cause));
        setBusy(false);
      },
    );
  };

  if (bindings === null) return <EmptyState>Loading stages...</EmptyState>;
  return (
    <div className="grid gap-2">
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
        {bindings.map((binding) => (
          <li key={binding.stage} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
            <code className="min-w-[7rem] font-mono text-xs">{binding.stage}</code>
            <select
              className={cn(
                "h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground",
                "focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1",
              )}
              value={draft[binding.stage] ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                setDraft((current) => ({ ...current, [binding.stage]: value }));
                setSaved(false);
              }}
            >
              <option value="">(unbound)</option>
              {roles.map((role) => (
                <option key={role.name} value={role.name}>
                  {role.name}
                </option>
              ))}
            </select>
            {roles.length === 0 ? (
              <span className="text-xs text-muted-foreground">Create a role first.</span>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-end gap-2">
        {saved ? <span className="text-xs text-muted-foreground">Saved.</span> : null}
        <Button size="sm" onClick={save} disabled={busy}>
          {busy ? "Saving..." : "Save stage bindings"}
        </Button>
      </div>
    </div>
  );
}

/** Threads the watchdog is currently tracking (children + their orchestrators). */
export function WatchList() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<{
    watched: Array<{
      threadId: string;
      role: string;
      parentThreadId: string | null;
      title: string | null;
      attempts: number;
      maxAttempts: number;
    }>;
    orchestrators: Array<{ threadId: string; attempts: number; maxAttempts: number }>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(() => {
    rpc.call("watch_list").then(
      (result) => {
        setState(result);
        setError(null);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    refetch();
  }, [refetch]);
  useRealtime("orchestrate-changed", refetch);

  const clear = () => {
    rpc.call("watch_clear").then(refetch, (cause: unknown) => setError(errorMessage(cause)));
  };

  const total = (state?.watched.length ?? 0) + (state?.orchestrators.length ?? 0);

  return (
    <div className="grid gap-2">
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {state === null ? (
        <EmptyState>Loading watched threads…</EmptyState>
      ) : total === 0 ? (
        <EmptyState>
          Nothing tracked. The watchdog is passive until a thread it spawned is active.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {state.orchestrators.map((entry) => (
            <li key={`p-${entry.threadId}`} className="flex items-center gap-3 px-3 py-2 text-sm">
              <span className="badge rounded border border-border px-1.5 text-xs text-muted-foreground">
                orchestrator
              </span>
              <code className="min-w-0 flex-1 truncate font-mono text-xs">{entry.threadId}</code>
              <span className="text-xs text-muted-foreground">
                resumes {entry.attempts}/{entry.maxAttempts}
              </span>
            </li>
          ))}
          {state.watched.map((entry) => (
            <li key={entry.threadId} className="flex items-center gap-3 px-3 py-2 text-sm">
              <span className="rounded border border-border px-1.5 text-xs text-muted-foreground">
                {entry.role}
              </span>
              <code className="min-w-0 flex-1 truncate font-mono text-xs">{entry.threadId}</code>
              <span className="text-xs text-muted-foreground">
                resumes {entry.attempts}/{entry.maxAttempts}
              </span>
              <span className="hidden font-mono text-xs text-muted-foreground sm:inline">
                parent {entry.parentThreadId ?? "—"}
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={clear} disabled={total === 0}>
          Stop watching all
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Watchdog limits live in Settings → Plugins → Orchestrate (<code>maxResumeAttempts</code>,{" "}
        <code>watchdogEnabled</code>, <code>resumePrompt</code>).
      </p>
    </div>
  );
}

/** Sidebar page: roles + watchdog state, reachable at /plugins/orchestrate/orchestration. */
export function OrchestrationPage() {
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-6 pt-3 md:px-5 md:pt-4">
        <section className="grid gap-2">
          <h2 className="text-sm font-medium text-foreground">Roles</h2>
          <p className="text-sm text-muted-foreground">
            Each role carries the provider, model and reasoning level used by{" "}
            <code>orchestrate_spawn</code> / <code>bb orchestrate spawn &lt;role&gt;</code>.
          </p>
          <RolesEditor />
        </section>
        <section className="mt-6 grid gap-2">
          <h2 className="text-sm font-medium text-foreground">Stages → roles</h2>
          <p className="text-sm text-muted-foreground">
            Bind each orchestration stage (<code>shape</code>, <code>plan</code>,{" "}
            <code>plan-review</code>, <code>interface</code>, <code>worker</code>,{" "}
            <code>review</code>, <code>verify</code>) to a role. Spawn with{" "}
            <code>orchestrate_spawn</code> passing a stage name, or read the tuple via{" "}
            <code>orchestrate_stage</code> / <code>bb orchestrate stages --json</code>.
          </p>
          <StagesEditor />
        </section>
        <section className="mt-6 grid gap-2">
          <h2 className="text-sm font-medium text-foreground">Watchdog</h2>
          <p className="text-sm text-muted-foreground">
            Resumes a watched thread whose turn ended with no assistant output, up to the
            configured attempts, then stops and tells the parent.
          </p>
          <WatchList />
        </section>
      </div>
    </div>
  );
}

/** Same controls, mounted as a section on the plugin's settings page. */
export function OrchestrationSettings() {
  return (
    <div className="grid gap-5">
      <RolesEditor />
      <StagesEditor />
      <WatchList />
    </div>
  );
}
