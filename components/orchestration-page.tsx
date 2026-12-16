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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { KanvasBoard, KanvasControls, useKanvas } from "@/components/kanvas-page";
import { cn } from "@/lib/utils";

const ROLE_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;

const TEXTAREA_CLASS =
  "flex w-full rounded-md border border-input bg-transparent px-3 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

type StageLane = "plan" | "worker";

type StageMeta = {
  order: number;
  title: string;
  lane: StageLane;
  summary: string;
};

const STAGE_ORDER = ["shape", "plan", "interface", "plan-review", "worker", "review", "verify"] as const;

const STAGE_META: Record<string, StageMeta> = {
  shape: {
    order: 1,
    title: "Shape",
    lane: "plan",
    summary:
      "Read-only draft of the scope, blocking questions, assumptions, acceptance criteria and interface brief. Runs inside a BB workflow.",
  },
  plan: {
    order: 2,
    title: "Plan",
    lane: "plan",
    summary:
      "Drafts the task map; one independent critic in the same workflow reviews the shaping and the plan together. Runs inside a BB workflow.",
  },
  interface: {
    order: 3,
    title: "Interface direction",
    lane: "plan",
    summary:
      "Only when the work needs a new interface direction: proposals, a hybrid and a contrast brief for the human to pick.",
  },
  "plan-review": {
    order: 4,
    title: "Plan review",
    lane: "plan",
    summary:
      "Deterministic lint always; a fresh reviewer runs only for risky, large or interface-changing plans. Runs as one workflow agent.",
  },
  worker: {
    order: 5,
    title: "Worker",
    lane: "worker",
    summary:
      "A spawned pi thread implements one task (or the whole lite scope), runs checks, then starts the review workflow.",
  },
  review: {
    order: 6,
    title: "Review",
    lane: "worker",
    summary:
      "Fresh lenses on the worker's change — correctness, coding standards and UI — with batched finding verification and acceptance checks.",
  },
  verify: {
    order: 7,
    title: "Verify & close",
    lane: "worker",
    summary:
      "Reserved verification stage; currently bound to the review role. The orchestrator confirms observed evidence and closes the task.",
  },
};

const PLAN_STAGES = ["shape", "plan", "interface", "plan-review"] as const;
const WORKER_STAGES = ["worker", "review", "verify"] as const;

function stageOrder(stages: string[]): string[] {
  return [...stages].sort((a, b) => {
    const ai = (STAGE_ORDER as readonly string[]).indexOf(a);
    const bi = (STAGE_ORDER as readonly string[]).indexOf(b);
    const ar = ai === -1 ? 99 : ai;
    const br = bi === -1 ? 99 : bi;
    return ar - br || a.localeCompare(b);
  });
}

function stagesForRole(
  stages: Array<{ stage: string; role: string }>,
  roleName: string,
): string[] {
  return stageOrder(
    stages.filter((binding) => binding.role === roleName).map((binding) => binding.stage),
  );
}

function stageMeta(stage: string): StageMeta {
  return (
    STAGE_META[stage] ?? {
      order: STAGE_ORDER.length + 1,
      title: stage,
      lane: "worker",
      summary: "Custom orchestration stage.",
    }
  );
}

function laneLabel(lane: StageLane): string {
  return lane === "plan" ? "Against the plan" : "Against worker output";
}

function laneBadgeClass(lane: StageLane): string {
  return lane === "plan"
    ? "border-border bg-muted text-muted-foreground"
    : "border-primary/30 bg-primary/10 text-foreground";
}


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
  const [stages, setStages] = useState<Array<{ stage: string; role: string }>>([]);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  const refetch = useCallback(() => {
    Promise.all([rpc.call("roles_list"), rpc.call("stages_list")]).then(
      ([result, stageResult]) => {
        setDraft(result.roles);
        setStages(stageResult.bindings);
        setError(null);
        setSaved(false);
      },
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }, [rpc]);

  const refreshStages = useCallback(() => {
    rpc.call("stages_list").then(
      (result) => setStages(result.bindings),
      () => undefined,
    );
  }, [rpc]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  useRealtime("orchestrate-changed", refreshStages);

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
          No roles yet. Add one below — each role is a provider/model/reasoning profile; bind it
          to stages under "Stages to roles" below, or call it directly for ad-hoc spawns.
        </EmptyState>
      ) : (
        <ul className="grid gap-3">
          {draft.map((role, index) => (
            <li
              key={role.name}
              className="grid gap-2 rounded-lg border border-border bg-card p-3"
            >
              <div className="grid gap-1.5">
                {stagesForRole(stages, role.name).length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <span>Not bound to any stage</span> — ad-hoc spawns only; no orchestration step runs this profile.
                  </p>
                ) : (
                  <>
                    <p className="text-xs text-muted-foreground">
                      Drives {stagesForRole(stages, role.name).length} stage{
                        stagesForRole(stages, role.name).length === 1 ? "" : "s"
                      } in the orchestration flow:
                    </p>
                    <ul className="grid gap-1.5">
                      {stagesForRole(stages, role.name).map((stage) => {
                        const meta = stageMeta(stage);
                        return (
                          <li
                            key={stage}
                            className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-2 py-1.5"
                          >
                            <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-[10px] font-medium text-muted-foreground">
                              {meta.order}
                            </span>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs font-medium text-foreground">{meta.title}</span>
                                <span
                                  className={cn(
                                    "rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none",
                                    laneBadgeClass(meta.lane),
                                  )}
                                >
                                  {laneLabel(meta.lane)}
                                </span>
                              </div>
                              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                                {meta.summary}
                              </p>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </div>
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
  const orderedBindings = [...bindings].sort(
    (a, b) => stageMeta(a.stage).order - stageMeta(b.stage).order || a.stage.localeCompare(b.stage),
  );
  return (
    <div className="grid gap-2">
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <ul className="grid gap-2">
        {orderedBindings.map((binding) => {
          const meta = stageMeta(binding.stage);
          const selectedRole = roles.find(
            (role) => role.name === (draft[binding.stage] ?? ""),
          );
          const roleSummary =
            selectedRole === undefined
              ? "Unbound - this stage has no role selected."
              : selectedRole.inherit === true
                ? "Inherits the orchestrating thread's provider, model and reasoning."
                : `${selectedRole.providerId} / ${selectedRole.model} / ${selectedRole.reasoningLevel}`;
          return (
            <li
              key={binding.stage}
              className="grid gap-2 rounded-lg border border-border bg-card p-3"
            >
              <div className="flex flex-wrap items-start gap-2">
                <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-[11px] font-medium text-muted-foreground">
                  {meta.order}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">{meta.title}</span>
                    <code className="font-mono text-xs text-muted-foreground">{binding.stage}</code>
                    <span
                      className={cn(
                        "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                        laneBadgeClass(meta.lane),
                      )}
                    >
                      {laneLabel(meta.lane)}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {meta.summary}
                  </p>
                </div>
              </div>
              <div className="grid gap-1 sm:grid-cols-[8rem_minmax(0,1fr)] sm:items-center sm:gap-2">
                <select
                  aria-label={`Role for ${meta.title}`}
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
                <span className="text-xs text-muted-foreground">{roleSummary}</span>
              </div>
            </li>
          );
        })}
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

/** Read-only explainer: execution order, stages, and what each step judges. */
export function OrchestrationGuide() {
  const renderSteps = (stages: readonly string[]) => (
    <ol className="grid gap-2">
      {stages.map((stage) => {
        const meta = stageMeta(stage);
        return (
          <li key={stage} className="flex items-start gap-2 text-xs">
            <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-[11px] font-medium text-muted-foreground">
              {meta.order}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-medium text-foreground">{meta.title}</span>
                <code className="font-mono text-[11px] text-muted-foreground">{stage}</code>
              </div>
              <p className="mt-0.5 leading-relaxed text-muted-foreground">{meta.summary}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );

  return (
    <section className="grid gap-4 rounded-xl border border-border bg-card p-4">
      <div className="grid gap-1">
        <h2 className="text-sm font-medium text-foreground">How orchestration runs</h2>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Roles are reusable provider/model/reasoning profiles; they have no order of their own.
          Each stage number below is execution order, and the role bound to that stage is what runs
          at that step. Steps 1–4 run against the plan (read-only workflow agents, before any
          implementation); steps 5–7 run against the worker&apos;s implementation. The worker is a
          spawned pi thread that changes the repository, and review inspects its output.
        </p>
      </div>
      <div className="grid gap-5 md:grid-cols-2">
        <div className="grid content-start gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Before implementation
            </h3>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                laneBadgeClass("plan"),
              )}
            >
              {laneLabel("plan")}
            </span>
          </div>
          {renderSteps(PLAN_STAGES)}
        </div>
        <div className="grid content-start gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Worker output
            </h3>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                laneBadgeClass("worker"),
              )}
            >
              {laneLabel("worker")}
            </span>
          </div>
          {renderSteps(WORKER_STAGES)}
          <div className="mt-1 rounded-lg border border-dashed border-border px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            After the worker reports, the orchestrating thread verifies the observed evidence and
            closes the task.
          </div>
        </div>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        <span className="font-medium text-foreground">Lite lane:</span> one planning agent, one
        worker and the same batched review, with deterministic lint only (no interface round or
        LLM plan review). Roles marked inherit use the orchestrating thread&apos;s
        provider/model/reasoning; roles can also be used directly for ad-hoc spawns.
      </p>
    </section>
  );
}

function OrchestrationSections() {
  return (
    <div className="grid gap-6">
      <OrchestrationGuide />
      <section className="grid gap-2">
        <h2 className="text-sm font-medium text-foreground">Roles</h2>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Each role is a reusable provider/model/reasoning profile. A role becomes active when a
          stage binding points to it; <code>inherit</code> follows the orchestrating thread instead.
          Roles can also be called directly for ad-hoc spawns.
        </p>
        <RolesEditor />
      </section>
      <section className="grid gap-2">
        <h2 className="text-sm font-medium text-foreground">Stages to roles</h2>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Bind each stage to the role that runs there. The numbered cards follow execution order
          and show whether the stage judges the plan or the worker&apos;s output.
        </p>
        <StagesEditor />
      </section>
      <section className="grid gap-2">
        <h2 className="text-sm font-medium text-foreground">Watchdog</h2>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Resumes a watched thread whose turn ended with no assistant output, up to the configured
          attempts, then stops and tells the parent.
        </p>
        <WatchList />
      </section>
    </div>
  );
}

/** Sidebar page: the Kanvas board and the orchestration flow/roles/stages, behind one header bar. */
export function OrchestrationPage() {
  const [tab, setTab] = useState("kanvas");
  const kanvas = useKanvas();
  return (
    <Tabs value={tab} onValueChange={setTab} className="flex h-full min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-1.5 md:px-4">
        <TabsList className="h-8">
          <TabsTrigger value="kanvas" className="h-6 gap-1.5 px-2.5 text-xs">
            <Icon name="Columns" aria-hidden className="size-3.5" />
            Kanvas
          </TabsTrigger>
          <TabsTrigger value="flow" className="h-6 gap-1.5 px-2.5 text-xs">
            <Icon name="Workflow" aria-hidden className="size-3.5" />
            Flow
          </TabsTrigger>
        </TabsList>
        {tab === "kanvas" ? <KanvasControls kanvas={kanvas} /> : null}
      </header>
      <TabsContent value="kanvas" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
        <KanvasBoard kanvas={kanvas} />
      </TabsContent>
      <TabsContent value="flow" className="mt-0 min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto box-border w-full max-w-3xl px-4 pb-6 pt-3 md:px-5 md:pt-4">
          <OrchestrationSections />
        </div>
      </TabsContent>
    </Tabs>
  );
}

/** Same content, mounted as a section on the plugin's settings page. */
export function OrchestrationSettings() {
  return (
    <div className="grid gap-5">
      <OrchestrationSections />
    </div>
  );
}
