import { useCallback, useEffect, useState } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract, Role } from "../server";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState, EmptyStatePanel } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { KanvasBoard, KanvasControls, useKanvas } from "@/components/kanvas-page";
import { useGoal } from "@/components/goal-ui";
import { cn } from "@/lib/utils";

const ROLE_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const UNBOUND = "__unbound__";

type StageLane = "plan" | "worker";

type StageMeta = {
  order: number;
  title: string;
  lane: StageLane;
  summary: string;
};

const STAGE_ORDER = [
  "shape",
  "plan",
  "interface",
  "plan-review",
  "worker",
  "review",
  "review-delta",
  "verify",
  "acceptance",
] as const;

const REASONING_OPTIONS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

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
  "review-delta": {
    order: 7,
    title: "Review delta",
    lane: "worker",
    summary:
      "Localized re-review after fixes: only affected lenses that found real issues, driven by the runner digest and round cap.",
  },
  verify: {
    order: 8,
    title: "Verify & close",
    lane: "worker",
    summary:
      "Bats evidence from lens findings and the runner verification digest; low reasoning by default, no repository scans.",
  },
  acceptance: {
    order: 9,
    title: "Acceptance",
    lane: "worker",
    summary:
      "Judges judged criteria and the shared Definition of Done from the runner digest; command-backed criteria are proven by exit codes.",
  },
};

const PLAN_STAGES = ["shape", "plan", "interface", "plan-review"] as const;
const WORKER_STAGES = ["worker", "review", "review-delta", "verify", "acceptance"] as const;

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
  return lane === "plan" ? "Judges the plan" : "Judges the worker's output";
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function ErrorNote({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive"
    >
      <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}

function SavedNote({ saved, label }: { saved: boolean; label: string }) {
  return (
    <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
      {saved ? label : ""}
    </span>
  );
}

function SaveButton({
  busy,
  label,
  onClick,
  disabled = false,
}: {
  busy: boolean;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      size="sm"
      className="h-8 gap-1.5 text-xs"
      onClick={onClick}
      disabled={disabled || busy}
      aria-busy={busy}
    >
      <Icon name="Save" aria-hidden className="size-3.5" />
      {busy ? "Saving…" : label}
    </Button>
  );
}

function SectionHeading({
  id,
  title,
  children,
  actions,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="grid gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
      <div className="grid min-w-0 gap-1">
        <h2 id={id} className="text-sm font-semibold text-foreground">
          {title}
        </h2>
        <p className="text-xs leading-relaxed text-muted-foreground">{children}</p>
      </div>
      {actions === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2 sm:justify-end sm:pt-0.5">{actions}</div>
      )}
    </div>
  );
}

function stageRoleSummary(role: Role | undefined): string {
  if (role === undefined) return "No role bound — this stage does not run.";
  if (role.inherit === true) return "Inherits the orchestrating thread's provider, model and reasoning.";
  return `${role.providerId} / ${role.model} / ${role.reasoningLevel}`;
}

/** Roles are shown in pipeline order: earliest bound stage first, unbound last by name. */
function orderRoles(roles: Role[], stages: Array<{ stage: string; role: string }>) {
  const firstUse = (role: Role): number => {
    const bound = stagesForRole(stages, role.name);
    if (bound.length === 0) return Number.MAX_SAFE_INTEGER;
    return Math.min(...bound.map((stage) => stageMeta(stage).order));
  };
  return roles
    .map((role, index) => ({ role, index, order: firstUse(role) }))
    .sort((a, b) => a.order - b.order || a.role.name.localeCompare(b.role.name));
}

/** Roles the orchestrator can spawn threads as: provider/model/reasoning from BB's own picker. */
function RolesEditor() {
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
    rpc.call("roles_save", { roles: orderRoles(draft, stages).map(({ role }) => role) }).then(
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
    <section aria-labelledby="flow-roles" className="grid gap-3">
      <SectionHeading
        id="flow-roles"
        title="Roles"
        actions={
          <>
            <SavedNote saved={saved} label="Roles saved" />
            <SaveButton busy={busy} label="Save roles" onClick={save} disabled={draft === null} />
          </>
        }
      >
        Each role is a reusable provider/model/reasoning profile. It becomes active when a stage
        binding points to it; <code className="font-mono">inherit</code> follows the orchestrating
        thread instead. Roles can also be called directly for ad-hoc spawns.
      </SectionHeading>

      {error === null ? null : <ErrorNote>{error}</ErrorNote>}

      {draft === null ? (
        <Card className="p-4">
          <EmptyState icon="Loader" iconMotion="spin" message="Loading roles…" />
        </Card>
      ) : draft.length === 0 ? (
        <EmptyStatePanel>
          <EmptyState
            icon="Users"
            message="No roles yet. Add one below — each role is a provider/model/reasoning profile that a stage or an ad-hoc spawn can use."
            className="justify-center"
          />
        </EmptyStatePanel>
      ) : (
        <ul className="grid gap-3">
          {orderRoles(draft, stages).map(({ role, index }) => {
            const bound = stagesForRole(stages, role.name);
            const inheritId = `role-${index}-inherit`;
            const instructionsId = `role-${index}-instructions`;
            return (
              <li key={role.name}>
                <Card className="grid gap-3 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
                      <code className="font-mono text-sm font-semibold text-foreground">
                        {role.name}
                      </code>
                      {bound.length === 0 ? (
                        <Badge variant="outline" className="font-normal text-muted-foreground">
                          Not bound to a stage
                        </Badge>
                      ) : (
                        bound.map((stage) => {
                          const meta = stageMeta(stage);
                          return (
                            <Badge key={stage} variant="secondary" className="gap-1 font-normal">
                              <span className="tabular-nums text-muted-foreground">
                                {meta.order}
                              </span>
                              {meta.title}
                            </Badge>
                          );
                        })
                      )}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-destructive"
                      aria-label={`Remove role ${role.name}`}
                      onClick={() => remove(index)}
                    >
                      <Icon name="Trash2" aria-hidden className="size-3.5" />
                      Remove
                    </Button>
                  </div>

                  <div className="grid gap-3 border-t border-border pt-3">
                    <div className="grid gap-1.5">
                      <div className="flex items-start gap-2">
                        <Checkbox
                          id={inheritId}
                          className="mt-0.5"
                          checked={role.inherit === true}
                          onCheckedChange={(checked) => toggleInherit(index, checked === true)}
                        />
                        <label
                          htmlFor={inheritId}
                          className="text-xs leading-snug text-foreground"
                        >
                          Inherit provider, model and reasoning from the orchestrating thread
                        </label>
                      </div>
                      {role.inherit === true ? (
                        <p className="pl-6 text-xs leading-relaxed text-muted-foreground">
                          Resolved from the spawning thread at spawn time.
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
                        <p className="pl-6 text-xs leading-relaxed text-muted-foreground">
                          No model selected yet — set one with{" "}
                          <code className="font-mono">
                            bb orchestrate role-set {role.name} --provider … --model … --reasoning …
                          </code>
                        </p>
                      )}
                    </div>

                    <div className="grid gap-1.5">
                      <label
                        htmlFor={instructionsId}
                        className="text-xs font-medium text-foreground"
                      >
                        Extra instructions
                      </label>
                      <Textarea
                        id={instructionsId}
                        rows={2}
                        className="min-h-14 bg-background text-xs"
                        value={role.instructions}
                        placeholder="Prepended to the role prompt, e.g. Run tests before reporting; do not touch vendor/."
                        onChange={(event) => update(index, { instructions: event.target.value })}
                      />
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Optional. Added before the stage or spawn prompt whenever this role runs.
                      </p>
                    </div>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-border p-3">
        <Input
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          placeholder="new-role-name"
          aria-label="New role name"
          className="h-8 w-56 text-xs"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 gap-1.5 text-xs"
          onClick={add}
          disabled={busy || newName.trim() === ""}
        >
          <Icon name="Plus" aria-hidden className="size-3.5" />
          Add role
        </Button>
      </div>
    </section>
  );
}

const LANES: Array<{
  lane: StageLane;
  title: string;
  range: string;
  stages: readonly string[];
}> = [
  { lane: "plan", title: "Before implementation", range: "Steps 1–4", stages: PLAN_STAGES },
  { lane: "worker", title: "Worker output", range: "Steps 5–9", stages: WORKER_STAGES },
];

/** Pipeline: every stage in execution order with its bound role, editable in place. */
function PipelineSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [roles, setRoles] = useState<Role[]>([]);
  const [bindings, setBindings] = useState<
    Array<{ stage: string; role: string; reasoningLevel?: string }> | null
  >(null);
  const [draft, setDraft] = useState<Record<string, { role: string; reasoningLevel: string }>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  const load = useCallback(
    (keepSaved: boolean) => {
      Promise.all([rpc.call("roles_list"), rpc.call("stages_list")]).then(
        ([rolesResult, stagesResult]) => {
          setRoles(rolesResult.roles);
          setBindings(stagesResult.bindings);
          const map: Record<string, { role: string; reasoningLevel: string }> = {};
          for (const binding of stagesResult.bindings) {
            map[binding.stage] = {
              role: binding.role,
              reasoningLevel: binding.reasoningLevel ?? "",
            };
          }
          setDraft(map);
          setError(null);
          if (!keepSaved) setSaved(false);
        },
        (cause: unknown) => setError(errorMessage(cause)),
      );
    },
    [rpc],
  );

  useEffect(() => {
    load(false);
  }, [load]);

  useRealtime(
    "orchestrate-changed",
    useCallback(() => load(true), [load]),
  );

  const save = () => {
    if (bindings === null || busy) return;
    setBusy(true);
    rpc.call("stages_save", {
      bindings: bindings.map((binding) => {
        const entry = draft[binding.stage];
        const reasoningLevel = entry?.reasoningLevel.trim() ?? "";
        return {
          stage: binding.stage,
          role: entry?.role ?? "",
          ...(reasoningLevel === "" ? {} : { reasoningLevel }),
        };
      }),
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

  const renderStage = (stage: string) => {
    const meta = stageMeta(stage);
    const selectedName = draft[stage]?.role ?? "";
    const selectedReasoning = draft[stage]?.reasoningLevel ?? "";
    const selectedRole = roles.find((role) => role.name === selectedName);
    return (
      <li
        key={stage}
        className="grid gap-3 px-4 py-3.5 md:grid-cols-[minmax(0,1fr)_240px] md:items-start md:gap-6"
      >
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden
            className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-[11px] font-medium tabular-nums text-muted-foreground"
          >
            {meta.order}
          </span>
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-sm font-medium text-foreground">{meta.title}</h4>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground">
                {stage}
              </code>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{meta.summary}</p>
          </div>
        </div>

        <div className="grid gap-1.5 pl-8 md:pl-0">
          <Select
            value={selectedName === "" ? UNBOUND : selectedName}
            onValueChange={(next) => {
              setDraft((current) => ({
                ...current,
                [stage]: {
                  role: next === UNBOUND ? "" : next,
                  reasoningLevel: current[stage]?.reasoningLevel ?? "",
                },
              }));
              setSaved(false);
            }}
          >
            <SelectTrigger
              aria-label={`Role bound to ${meta.title}`}
              className="h-8 w-full gap-1.5 rounded-lg text-xs"
            >
              <SelectValue placeholder="Unbound" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={UNBOUND} className="text-xs text-muted-foreground">
                Unbound
              </SelectItem>
              {orderRoles(roles, bindings ?? []).map(({ role }) => (
                <SelectItem key={role.name} value={role.name} className="font-mono text-xs">
                  {role.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={selectedReasoning === "" ? "__role_default__" : selectedReasoning}
            onValueChange={(next) => {
              setDraft((current) => ({
                ...current,
                [stage]: {
                  role: current[stage]?.role ?? "",
                  reasoningLevel: next === "__role_default__" ? "" : next,
                },
              }));
              setSaved(false);
            }}
          >
            <SelectTrigger
              aria-label={`Reasoning override for ${meta.title}`}
              className="h-8 w-full gap-1.5 rounded-lg text-xs"
            >
              <SelectValue placeholder="Role reasoning default" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__role_default__" className="text-xs text-muted-foreground">
                Role reasoning default
              </SelectItem>
              {REASONING_OPTIONS.map((level) => (
                <SelectItem key={level} value={level} className="font-mono text-xs">
                  {level}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p
            className={cn(
              "text-xs leading-snug",
              selectedRole === undefined ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {stageRoleSummary(selectedRole)}
          </p>
        </div>
      </li>
    );
  };

  return (
    <section aria-labelledby="flow-pipeline" className="grid gap-3">
      <SectionHeading
        id="flow-pipeline"
        title="Pipeline"
        actions={
          bindings === null ? undefined : (
            <>
              <SavedNote saved={saved} label="Stage bindings saved" />
              <SaveButton busy={busy} label="Save bindings" onClick={save} />
            </>
          )
        }
      >
        Roles are reusable provider/model/reasoning profiles; each numbered stage runs the role
        bound to it. Steps 1–4 judge the plan before implementation; steps 5–7 judge the
        worker&apos;s output.
      </SectionHeading>

      {error === null ? null : <ErrorNote>{error}</ErrorNote>}

      {bindings === null ? (
        <Card className="p-4">
          <EmptyState icon="Loader" iconMotion="spin" message="Loading stages…" />
        </Card>
      ) : (
        <div className="grid gap-4">
          {LANES.map(({ lane, title, range, stages }) => (
            <div key={lane} className="grid gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {title}
                  </h3>
                  <Badge variant="outline" className="font-normal text-muted-foreground">
                    {laneLabel(lane)}
                  </Badge>
                </div>
                <span className="text-xs tabular-nums text-muted-foreground">{range}</span>
              </div>
              <Card className="overflow-hidden">
                <ol className="divide-y divide-border">{stages.map(renderStage)}</ol>
                {lane === "worker" ? (
                  <div className="flex items-start gap-2 border-t border-border bg-muted/30 px-4 py-3">
                    <Icon
                      name="Info"
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                    />
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      After the worker reports, the orchestrating thread verifies the observed
                      evidence and closes the task. The lite lane runs one planning agent, one
                      worker and the same batched review, with deterministic lint only (no
                      interface round or LLM plan review).
                    </p>
                  </div>
                ) : null}
              </Card>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Threads the watchdog is currently tracking (children + their orchestrators). */
function WatchList() {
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
  const [config, setConfig] = useState<{
    watchdogEnabled: boolean;
    maxResumeAttempts: number;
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
    rpc.call("orchestrate_config").then(
      (result) => setConfig(result),
      () => undefined,
    );
  }, [refetch, rpc]);
  useRealtime("orchestrate-changed", refetch);

  const clear = () => {
    rpc.call("watch_clear").then(refetch, (cause: unknown) => setError(errorMessage(cause)));
  };

  const total = (state?.watched.length ?? 0) + (state?.orchestrators.length ?? 0);

  return (
    <section aria-labelledby="flow-watchdog" className="grid gap-3">
      <SectionHeading
        id="flow-watchdog"
        title="Watchdog"
        actions={
          <>
            {config === null ? null : (
              <Badge
                variant={config.watchdogEnabled ? "secondary" : "outline"}
                className="font-normal"
              >
                {config.watchdogEnabled
                  ? `Up to ${config.maxResumeAttempts} resume${config.maxResumeAttempts === 1 ? "" : "s"}`
                  : "Paused"}
              </Badge>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 rounded-lg"
              aria-label="Refresh watched threads"
              onClick={refetch}
            >
              <Icon name="RotateCcw" aria-hidden className="size-4" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={clear}
              disabled={total === 0}
            >
              <Icon name="Square" aria-hidden className="size-3.5" />
              Stop watching all
            </Button>
          </>
        }
      >
        Resumes a watched thread whose turn ended with no assistant output, up to the configured
        attempts, then stops and tells the parent.
      </SectionHeading>

      {error === null ? null : <ErrorNote>{error}</ErrorNote>}

      <Card className="overflow-hidden">
        {state === null ? (
          <div className="p-4">
            <EmptyState icon="Loader" iconMotion="spin" message="Loading watched threads…" />
          </div>
        ) : total === 0 ? (
          <div className="p-4">
            <EmptyState
              icon="Activity"
              message="Nothing tracked. The watchdog is passive until a thread it spawned goes quiet."
            />
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {state.orchestrators.map((entry) => (
              <li
                key={`p-${entry.threadId}`}
                className="flex min-w-0 items-center gap-3 px-4 py-2.5 text-xs"
              >
                <Badge variant="outline" className="w-20 shrink-0 justify-center font-normal">
                  orchestrator
                </Badge>
                <code className="min-w-0 flex-1 truncate font-mono text-xs" title={entry.threadId}>
                  {entry.threadId}
                </code>
                <Badge variant="secondary" className="shrink-0 font-normal tabular-nums">
                  resumes {entry.attempts}/{entry.maxAttempts}
                </Badge>
              </li>
            ))}
            {state.watched.map((entry) => (
              <li
                key={entry.threadId}
                className="flex min-w-0 items-center gap-3 px-4 py-2.5 text-xs"
              >
                <Badge
                  variant="outline"
                  className="w-20 shrink-0 justify-center truncate font-normal"
                  title={entry.role}
                >
                  {entry.role}
                </Badge>
                <div className="flex min-w-0 flex-1 items-baseline gap-2">
                  <code className="min-w-0 truncate font-mono text-xs" title={entry.threadId}>
                    {entry.threadId}
                  </code>
                  {entry.title !== null && entry.title !== "" ? (
                    <span className="hidden min-w-0 truncate text-muted-foreground md:inline">
                      {entry.title}
                    </span>
                  ) : null}
                </div>
                <code
                  className="hidden shrink-0 font-mono text-xs text-muted-foreground sm:inline"
                  title="Parent thread"
                >
                  {entry.parentThreadId ?? "no parent"}
                </code>
                <Badge variant="secondary" className="shrink-0 font-normal tabular-nums">
                  resumes {entry.attempts}/{entry.maxAttempts}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <p className="text-xs leading-relaxed text-muted-foreground">
        These limits and the resume prompt are edited in Settings → Plugins → Orchestrate.
      </p>
    </section>
  );
}

function OrchestrationSections() {
  return (
    <div className="grid gap-8">
      <PipelineSection />
      <RolesEditor />
      <WatchList />
    </div>
  );
}

/** Sidebar page: the Kanvas board and the orchestration flow/roles/stages, behind one header bar. */
export function OrchestrationPage() {
  const [tab, setTab] = useState("kanvas");
  const kanvas = useKanvas();
  const goal = useGoal(kanvas.projectId);

  useEffect(() => {
    if (kanvas.projectId !== "" && goal.goal !== null) void kanvas.refresh(kanvas.projectId);
  }, [goal.goal?.updatedAt, kanvas.projectId, kanvas.refresh]);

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
        {tab === "kanvas" ? <KanvasControls kanvas={kanvas} goal={goal} /> : null}
      </header>
      <TabsContent value="kanvas" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
        <KanvasBoard kanvas={kanvas} goal={goal} />
      </TabsContent>
      <TabsContent value="flow" className="mt-0 min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto box-border w-full max-w-3xl px-4 pb-10 pt-5 md:px-6">
          <OrchestrationSections />
        </div>
      </TabsContent>
    </Tabs>
  );
}
