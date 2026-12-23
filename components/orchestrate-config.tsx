import { useCallback, useEffect, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import {
  CONFIG_DEFAULTS,
  PROMPT_FIELDS,
  type ConfigKey,
  type OrchestrateConfig,
} from "@/lib/config";
import {
  BUILTIN_REVIEW_LENSES,
  MAX_CUSTOM_LENSES,
  MAX_ROUTE_LENSES,
  REVIEW_LENS_NAME,
} from "@/lib/team";
import { DecisionStatus } from "@/components/decision-status";
import { OrchestrationFlowSettings } from "@/components/flow-settings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

type Confirm = {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  action: () => void;
};

const PROMPT_TABS = ["Goal & Kanban", "Workflow", "Review"] as const;

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function Field({
  label,
  description,
  children,
  error,
}: {
  label: string;
  description?: string;
  children: React.ReactNode;
  error?: string;
}) {
  return (
    <label className="flex h-full min-w-0 flex-col gap-1.5">
      <span className="block space-y-1">
        <span className="block text-sm font-medium text-foreground">{label}</span>
        {description === undefined ? null : (
          <span className="block text-xs leading-relaxed text-muted-foreground">{description}</span>
        )}
      </span>
      <span className="mt-auto block">{children}</span>
      {error === undefined ? null : (
        <span role="alert" className="block text-xs leading-relaxed text-destructive">
          {error}
        </span>
      )}
    </label>
  );
}

function Toggle({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description: string;
  disabled?: boolean;
}) {
  return (
    <label
      className={cn(
        "flex items-start gap-2.5 rounded-lg border border-border p-3",
        disabled ? "opacity-60" : "",
      )}
    >
      <Checkbox
        className="mt-0.5"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onCheckedChange(value === true)}
      />
      <span className="min-w-0 space-y-0.5">
        <span className="block text-sm font-medium text-foreground">{label}</span>
        <span className="block text-xs leading-relaxed text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}

const withDefaults = (values: Partial<OrchestrateConfig>): OrchestrateConfig => ({ ...CONFIG_DEFAULTS, ...values });

export type OrchestrateConfigTab = "general" | "team" | "flow" | "decision" | "prompts";
const SETTINGS_TAB_EVENT = "orchestrate:settings-tab";
type SettingsTabRequest = { tab: OrchestrateConfigTab; focus?: string };
let requestedSettingsTab: SettingsTabRequest | null = null;
let focusSeq = 0;

/** `focus` is the DOM id of a Flow section (e.g. `flow-stage-plan`) to scroll to. */
export function requestOrchestrateSettingsTab(tab: OrchestrateConfigTab, focus?: string): void {
  requestedSettingsTab = { tab, focus };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SETTINGS_TAB_EVENT, { detail: requestedSettingsTab }));
  }
}

/** Read without clearing: StrictMode runs state initializers twice. */
function readRequestedSettingsTab(): SettingsTabRequest {
  return requestedSettingsTab ?? { tab: "general" };
}

export function OrchestrateConfig() {
  const rpc = useRpc<typeof rpcContract>();
  const [initialRequest] = useState<SettingsTabRequest>(readRequestedSettingsTab);
  const [settingsTab, setSettingsTab] = useState<OrchestrateConfigTab>(initialRequest.tab);
  const [flowScroll, setFlowScroll] = useState<{ id: string; at: number } | null>(
    initialRequest.focus === undefined ? null : { id: initialRequest.focus, at: 0 },
  );
  useEffect(() => {
    requestedSettingsTab = null;
    const onTab = (event: Event) => {
      requestedSettingsTab = null;
      const request = (event as CustomEvent<SettingsTabRequest>).detail;
      if (
        request.tab === "general" ||
        request.tab === "team" ||
        request.tab === "flow" ||
        request.tab === "decision" ||
        request.tab === "prompts"
      ) {
        setSettingsTab(request.tab);
      }
      if (request.focus !== undefined) {
        setFlowScroll({ id: request.focus, at: (focusSeq += 1) });
      }
    };
    window.addEventListener(SETTINGS_TAB_EVENT, onTab);
    return () => window.removeEventListener(SETTINGS_TAB_EVENT, onTab);
  }, []);
  const [draft, setDraft] = useState<OrchestrateConfig | null>(null);
  const [stageNames, setStageNames] = useState<string[]>([]);
  const [stageRoles, setStageRoles] = useState<Record<string, string>>({});
  const [ledgerRows, setLedgerRows] = useState<
    Array<{ stage: string; passes: number; failures: number; rejections: number; attempts?: number; avgMs?: number }>
  >([]);
  const [saved, setSaved] = useState<OrchestrateConfig | null>(null);
  const [apiKeySet, setApiKeySet] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState<string | null>(null);
  const decisionConfigured =
    draft !== null &&
    draft.decisionBaseUrl.trim() !== "" &&
    draft.decisionModel.trim() !== "" &&
    (apiKeySet || (apiKeyDraft ?? "").trim() !== "");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [touched, setTouched] = useState<{ lens: number[]; route: number[] }>({ lens: [], route: [] });
  const [showValidation, setShowValidation] = useState(false);

  const touch = (area: "lens" | "route", index: number) => {
    setTouched((previous) =>
      previous[area].includes(index) ? previous : { ...previous, [area]: [...previous[area], index] },
    );
  };

  const load = useCallback(() => {
    setLoadError(null);
    void rpc.call("config_get", null).then(
      (next) => {
        const values = withDefaults(next.values as Partial<OrchestrateConfig>);
        setDraft(values);
        setSaved(values);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
        setTouched({ lens: [], route: [] });
        setShowValidation(false);
      },
      (cause: unknown) => setLoadError(errorMessage(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    load();
  }, [load]);

  const loadLedger = useCallback(() => {
    void rpc.call("capability_ledger", null).then(
      (result) => setLedgerRows(result.entries),
      () => setLedgerRows([]),
    );
  }, [rpc]);

  useEffect(() => {
    void rpc.call("stages_list", null).then(
      (result) => {
        const bound = result.bindings.filter((binding) => binding.role !== "");
        setStageNames(bound.map((binding) => binding.stage));
        setStageRoles(Object.fromEntries(bound.map((binding) => [binding.stage, binding.role])));
      },
      () => {
        setStageNames([]);
        setStageRoles({});
      },
    );
    loadLedger();
  }, [loadLedger, rpc]);
  useRealtime("orchestrate-ledger", loadLedger);

  const routeStageOptions = (current: string): string[] => {
    const names = new Set(stageNames);
    names.add("worker");
    if (current !== "") names.add(current);
    return [...names];
  };

  const stageLabel = (stage: string): string =>
    stageRoles[stage] === undefined ? stage : `${stage} · ${stageRoles[stage]}`;

  const update = <K extends ConfigKey>(key: K, value: OrchestrateConfig[K]) => {
    setDraft((previous) => (previous === null ? previous : { ...previous, [key]: value }));
    setSavedNotice(false);
  };

  const dirty =
    draft !== null &&
    saved !== null &&
    (JSON.stringify(draft) !== JSON.stringify(saved) || apiKeyDraft !== null);

  type ConfigIssue = {
    area: "lens" | "route";
    index: number;
    field: "name" | "prompt" | "kind" | "stage" | "lenses";
    message: string;
  };

  const configIssues: ConfigIssue[] = (() => {
    if (draft === null) return [];
    const issues: ConfigIssue[] = [];
    const seenLenses = new Set<string>();
    for (const [index, lens] of draft.reviewLenses.entries()) {
      const name = lens.name.trim();
      const prompt = lens.prompt.trim();
      if (!REVIEW_LENS_NAME.test(name)) {
        issues.push({
          area: "lens",
          index,
          field: "name",
          message: "Use a lowercase slug starting with a letter (max 32 chars).",
        });
      } else if ((BUILTIN_REVIEW_LENSES as readonly string[]).includes(name)) {
        issues.push({ area: "lens", index, field: "name", message: `"${name}" is built in; choose another name.` });
      } else if (seenLenses.has(name)) {
        issues.push({ area: "lens", index, field: "name", message: `Lens "${name}" is already defined.` });
      } else {
        seenLenses.add(name);
      }
      if (prompt.length > 6000) {
        issues.push({ area: "lens", index, field: "prompt", message: "Prompt must be at most 6000 characters." });
      } else if (prompt.length === 0) {
        issues.push({ area: "lens", index, field: "prompt", message: "Add a prompt (at least 10 characters)." });
      } else if (prompt.length < 10) {
        issues.push({ area: "lens", index, field: "prompt", message: "Prompt must be at least 10 characters." });
      }
    }
    const allowed = new Set<string>(
      draft.reviewLenses
        .map((lens) => lens.name.trim())
        .filter(
          (name) => REVIEW_LENS_NAME.test(name) && !(BUILTIN_REVIEW_LENSES as readonly string[]).includes(name),
        ),
    );
    const seenKinds = new Set<string>();
    for (const [index, route] of draft.taskRoutes.entries()) {
      const kind = route.kind.trim();
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(kind)) {
        issues.push({
          area: "route",
          index,
          field: "kind",
          message: "Use a lowercase slug: letters, digits and dashes, max 32 chars.",
        });
      } else if (seenKinds.has(kind)) {
        issues.push({ area: "route", index, field: "kind", message: `Kind "${kind}" is already used by another route.` });
      } else {
        seenKinds.add(kind);
      }
      if (route.stage.trim() === "") {
        issues.push({ area: "route", index, field: "stage", message: "Pick a bound stage." });
      }
      if (route.lenses.length > MAX_ROUTE_LENSES) {
        issues.push({ area: "route", index, field: "lenses", message: `Max ${MAX_ROUTE_LENSES} extra review lenses.` });
      }
      for (const lensName of route.lenses) {
        if (!allowed.has(lensName)) {
          issues.push({
            area: "route",
            index,
            field: "lenses",
            message: `Lens "${lensName}" is unknown or its custom definition is incomplete.`,
          });
          break;
        }
      }
    }
    return issues;
  })();

  const visibleIssue = (
    area: "lens" | "route",
    index: number,
    field: ConfigIssue["field"],
  ): string | undefined => {
    const issue = configIssues.find((item) => item.area === area && item.index === index && item.field === field);
    if (issue === undefined) return undefined;
    if (!showValidation && !touched[area].includes(index)) return undefined;
    if (
      !showValidation &&
      area === "lens" &&
      field === "prompt" &&
      (draft?.reviewLenses[index]?.prompt.trim() ?? "") === ""
    ) {
      return undefined;
    }
    return issue.message;
  };

  const save = () => {
    if (draft === null || busy !== null) return;
    if (configIssues.length > 0) {
      setShowValidation(true);
      setActionError(null);
      return;
    }
    setBusy("save");
    setActionError(null);
    const input = apiKeyDraft === null ? { values: draft } : { values: draft, apiKey: apiKeyDraft };
    void rpc.call("config_save", input as never).then(
      (next) => {
        const values = withDefaults(next.values as Partial<OrchestrateConfig>);
        setDraft(values);
        setSaved(values);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
        setTouched({ lens: [], route: [] });
        setShowValidation(false);
        setBusy(null);
        setSavedNotice(true);
      },
      (cause: unknown) => {
        setBusy(null);
        setActionError(errorMessage(cause));
      },
    );
  };

  const resetKeys = (keys: ConfigKey[]) => {
    setBusy("reset");
    setActionError(null);
    void rpc.call("config_reset", { keys }).then(
      (next) => {
        const values = withDefaults(next.values as Partial<OrchestrateConfig>);
        setSaved(values);
        setDraft((previous) => {
          if (previous === null) return values;
          const copy = { ...previous };
          for (const key of keys) {
            (copy as unknown as Record<string, unknown>)[key] = values[key];
          }
          return copy;
        });
        setApiKeySet(next.apiKeySet);
        setTouched({ lens: [], route: [] });
        setShowValidation(false);
        setBusy(null);
        setConfirm(null);
      },
      (cause: unknown) => {
        setBusy(null);
        setConfirm(null);
        setActionError(errorMessage(cause));
      },
    );
  };

  const resetAll = () => {
    setBusy("reset-all");
    setActionError(null);
    void rpc.call("config_reset", { all: true, clearApiKey: true }).then(
      (next) => {
        const values = withDefaults(next.values as Partial<OrchestrateConfig>);
        setDraft(values);
        setSaved(values);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
        setTouched({ lens: [], route: [] });
        setShowValidation(false);
        setBusy(null);
        setConfirm(null);
        setSavedNotice(true);
      },
      (cause: unknown) => {
        setBusy(null);
        setConfirm(null);
        setActionError(errorMessage(cause));
      },
    );
  };

  if (loadError !== null) {
    return (
      <div className="space-y-3 rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm">
        <div className="flex items-start gap-2 text-destructive">
          <Icon name="AlertCircle" className="mt-0.5 size-4 shrink-0" />
          <div>
            <p className="font-medium">Could not load Orchestrate settings</p>
            <p className="mt-1 text-xs opacity-80">{loadError}</p>
          </div>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={load}>
          Retry
        </Button>
      </div>
    );
  }

  if (draft === null || saved === null) {
    return (
      <div className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading Orchestrate settings…
      </div>
    );
  }

  const promptsByGroup = (group: (typeof PROMPT_TABS)[number]) =>
    PROMPT_FIELDS.filter((field) => field.group === group);

  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">Orchestrate settings</h2>
            {dirty ? <Badge variant="secondary">Unsaved changes</Badge> : null}
            {!dirty && savedNotice ? <Badge variant="outline">Saved</Badge> : null}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Grouped by concern. Every prompt has a default and can be reset without touching the rest.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              setConfirm({
                title: "Reset all settings?",
                description:
                  "This restores every prompt, workflow, watchdog and decision-model setting to its default and removes the saved Decision API key. This cannot be undone.",
                confirmLabel: "Reset all",
                destructive: true,
                action: resetAll,
              })
            }
            disabled={busy !== null}
          >
            <Icon name="ArrowReloadHorizontal" className="size-3.5" />
            Reset all
          </Button>
          <Button type="button" size="sm" onClick={save} disabled={!dirty || busy !== null}>
            {busy === "save" ? "Saving…" : "Save changes"}
          </Button>
        </div>
      </div>

      {actionError === null ? null : (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          <Icon name="AlertCircle" className="mt-0.5 size-3.5 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      <Tabs
        value={settingsTab}
        onValueChange={(value) => setSettingsTab(value as OrchestrateConfigTab)}
      >
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="team">Team</TabsTrigger>
          <TabsTrigger value="flow">Flow</TabsTrigger>
          <TabsTrigger value="decision">Decision model</TabsTrigger>
          <TabsTrigger value="prompts">Prompts</TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="space-y-4">
          <Toggle
            label="Watchdog enabled"
            description="Resume a watched thread whose turn ended with no assistant output (thinking-only stop)."
            checked={draft.watchdogEnabled}
            onCheckedChange={(checked) => update("watchdogEnabled", checked)}
          />
          <div className="grid gap-3 md:grid-cols-2">
            <Field
              label="Max resume attempts per thread"
              description="How many times the watchdog nudges the same thread before giving up."
            >
              <Input
                type="number"
                min={0}
                max={20}
                value={draft.maxResumeAttempts}
                onChange={(event) => update("maxResumeAttempts", Number(event.target.value))}
              />
            </Field>
            <Field
              label="Kanvas board folder override"
              description="Optional folder holding kanvas.json. Leave empty to use the selected project's default source folder."
            >
              <Input
                value={draft.kanvasBoardPath}
                placeholder="/path/to/folder"
                onChange={(event) => update("kanvasBoardPath", event.target.value)}
              />
            </Field>
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              label="Review mode"
              description="Digest sends reviewers a bounded runner digest (diff, changed files, command exit codes); full keeps the legacy worker-driven workflow."
            >
              <Select
                value={draft.reviewMode}
                onValueChange={(value) => update("reviewMode", value === "full" ? "full" : "digest")}
              >
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="digest" className="text-xs">Digest (recommended)</SelectItem>
                  <SelectItem value="full" className="text-xs">Full (legacy)</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field
              label="Review round cap"
              description="Complete round + localized delta round; one extra confirmation round only for blocking findings. 1–4."
            >
              <Input
                type="number"
                min={1}
                max={4}
                value={draft.reviewRoundCap}
                onChange={(event) => update("reviewRoundCap", Number(event.target.value))}
              />
            </Field>
            <Field
              label="Max reasoning escalations"
              description="Degrees the adaptive policy may raise a stage/lens above its configured baseline when verified findings recur. 0–4."
            >
              <Input
                type="number"
                min={0}
                max={4}
                value={draft.maxReasoningSteps}
                onChange={(event) => update("maxReasoningSteps", Number(event.target.value))}
              />
            </Field>
            <Field
              label="Worker turn budget"
              description="Advisory assistant-turn budget in worker and retry prompts; workers stop and report a blocker when reached."
            >
              <Input
                type="number"
                min={10}
                max={400}
                value={draft.workerTurnBudget}
                onChange={(event) => update("workerTurnBudget", Number(event.target.value))}
              />
            </Field>
            <Field
              label="Worker time budget (min)"
              description="Advisory wall-clock budget in worker and retry prompts; 5–240 minutes."
            >
              <Input
                type="number"
                min={5}
                max={240}
                value={draft.workerTimeBudgetMinutes}
                onChange={(event) => update("workerTimeBudgetMinutes", Number(event.target.value))}
              />
            </Field>
          </div>
          <Toggle
            label="Adaptive review reasoning"
            description="Start at each stage/role's configured level and raise it one rung per lens only after verified findings (or after an acceptance failure), resetting on a clean round. Off keeps configured levels static."
            checked={draft.adaptiveReasoning}
            onCheckedChange={(checked) => update("adaptiveReasoning", checked)}
          />
          <Toggle
            label="Fresh worker context per retry / review round"
            description="Spawn a fresh worker thread carrying the structured task brief, feedback and bounded review digest each retry or review round. Off reuses the same thread and accumulates its context."
            checked={draft.freshWorkerContext}
            onCheckedChange={(checked) => update("freshWorkerContext", checked)}
          />
        </TabsContent>

        <TabsContent value="team" className="space-y-4">
          {showValidation && configIssues.length > 0 ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive"
            >
              <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>Fix the highlighted fields before saving.</span>
            </div>
          ) : null}
          <Toggle
            label="Propose follow-up cards when a Run blocks or completes"
            description="After a Run finishes (or blocks), turn non-blocking review backlog items and blocked cards into proposed cards on the Kanvas board. Nothing is scheduled — the cards wait for your approval, and discovery is idempotent per Run."
            checked={draft.discoverFollowUps}
            onCheckedChange={(checked) => update("discoverFollowUps", checked)}
          />
          <section className="space-y-3 rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <h3 className="text-sm font-medium text-foreground">Task-kind routing</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Plan tasks may carry a <code className="font-mono">kind</code> slug. A matching route
                  spawns that card with the bound stage instead of the default <code className="font-mono">worker</code>{" "}
                  stage — the stage binding supplies the role, provider, model and reasoning. The
                  escalation stage (optional) is used for the retry after the first failed verification;
                  the review stage (optional) replaces the <code className="font-mono">review</code>{" "}
                  binding for that kind&apos;s review handoff; verify/acceptance stages (optional)
                  replace the <code className="font-mono">verify</code> and{" "}
                  <code className="font-mono">acceptance</code> bindings for its review workflow. The
                  built-in <code className="font-mono">ui</code> lens runs automatically when the task
                  carries the planner&apos;s <code className="font-mono">ui</code> flag (override per route
                  with Auto/Always/Never); custom lenses run in addition to the baseline correctness +
                  standards lenses.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 gap-1.5 text-xs"
                disabled={draft.taskRoutes.length >= 20 || busy !== null}
                onClick={() =>
                  update("taskRoutes", [
                    ...draft.taskRoutes,
                    { kind: "", stage: "worker", lenses: [], uiLens: "auto", escalateStage: "", reviewStage: "", verifyStage: "", acceptanceStage: "" },
                  ])
                }
              >
                <Icon name="Plus" className="size-3.5" />
                Add route
              </Button>
            </div>
            {draft.taskRoutes.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                No routes yet — every task runs with the <code className="font-mono">worker</code>{" "}
                stage binding. Example: kind <code className="font-mono">ui</code> → a stage bound to a
                frontend role, UI lens Auto (or Always), escalation to a stage bound to a stronger role.
              </p>
            ) : (
              <div className="space-y-2">
                {draft.taskRoutes.map((route, index) => (
                  <div key={index} className="grid gap-2 rounded-md border border-border p-2">
                    <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end">
                      <Field
                        label="Kind"
                        description="Lowercase slug the planner sets on tasks (e.g. ui, migration)."
                        error={visibleIssue("route", index, "kind")}
                      >
                        <Input
                          aria-label={`Route ${index + 1} kind`}
                          value={route.kind}
                          placeholder="migration"
                          maxLength={32}
                          autoFocus={index === draft.taskRoutes.length - 1 && route.kind === ""}
                          onChange={(event) => {
                            touch("route", index);
                            update(
                              "taskRoutes",
                              draft.taskRoutes.map((item, itemIndex) =>
                                itemIndex === index ? { ...item, kind: event.target.value } : item,
                              ),
                            );
                          }}
                        />
                      </Field>
                      <Field
                        label="Worker stage"
                        description="Bound stage that spawns the card. Role shown after ·."
                        error={visibleIssue("route", index, "stage")}
                      >
                        <Select
                          value={route.stage}
                          onValueChange={(value) => {
                            touch("route", index);
                            update(
                              "taskRoutes",
                              draft.taskRoutes.map((item, itemIndex) =>
                                itemIndex === index ? { ...item, stage: value } : item,
                              ),
                            );
                          }}
                        >
                          <SelectTrigger aria-label={`Route ${index + 1} worker stage`} className="h-9 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {routeStageOptions(route.stage).map((stage) => (
                              <SelectItem key={stage} value={stage} className="text-xs">
                                {stageLabel(stage)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        aria-label={`Remove route ${index + 1}`}
                        className="size-9 text-muted-foreground"
                        disabled={busy !== null}
                        onClick={() => {
                          update(
                            "taskRoutes",
                            draft.taskRoutes.filter((_, itemIndex) => itemIndex !== index),
                          );
                          setTouched((previous) => ({ ...previous, route: [] }));
                        }}
                      >
                        <Icon name="Trash" className="size-3.5" />
                      </Button>
                    </div>
                    <div className="grid gap-2 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)] md:items-start">
                      <Field
                        label="UI review lens"
                        description="Auto follows the planner's ui flag (set when the task changes user-facing surfaces). Always/ Never override it for this kind."
                      >
                        <Select
                          value={route.uiLens}
                          onValueChange={(value) => {
                            update(
                              "taskRoutes",
                              draft.taskRoutes.map((item, itemIndex) =>
                                itemIndex === index
                                  ? { ...item, uiLens: value as typeof route.uiLens }
                                  : item,
                              ),
                            );
                          }}
                        >
                          <SelectTrigger aria-label={`Route ${index + 1} UI lens`} className="h-9 text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto" className="text-xs">
                              Auto (planner ui flag)
                            </SelectItem>
                            <SelectItem value="always" className="text-xs">
                              Always
                            </SelectItem>
                            <SelectItem value="never" className="text-xs">
                              Never
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </Field>
                      <div className="grid gap-1.5">
                        <span className="text-xs font-medium text-foreground">Extra custom review lenses</span>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                          {draft.reviewLenses
                            .map((lens) => lens.name.trim())
                            .filter(
                              (name, lensIndex, all) =>
                                REVIEW_LENS_NAME.test(name) &&
                                !(BUILTIN_REVIEW_LENSES as readonly string[]).includes(name) &&
                                all.indexOf(name) === lensIndex,
                            )
                            .map((lens) => (
                              <label key={lens} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                <Checkbox
                                  aria-label={`Route ${index + 1} review lens ${lens}`}
                                  checked={route.lenses.includes(lens)}
                                  onCheckedChange={(value) =>
                                    update(
                                      "taskRoutes",
                                      draft.taskRoutes.map((item, itemIndex) =>
                                        itemIndex === index
                                          ? {
                                              ...item,
                                              lenses: value === true
                                                ? [...item.lenses.filter((entry) => entry !== lens), lens]
                                                : item.lenses.filter((entry) => entry !== lens),
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                />
                                <span className="font-mono">{lens}</span>
                              </label>
                            ))}
                          <span className="text-[11px] text-muted-foreground">
                            {draft.reviewLenses.length === 0
                              ? "No custom lenses defined — add them under Review lenses below."
                              : "Baseline correctness + standards always run."}
                          </span>
                        </div>
                        {visibleIssue("route", index, "lenses") === undefined ? null : (
                          <p role="alert" className="text-xs text-destructive">
                            {visibleIssue("route", index, "lenses")}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="grid gap-2 md:grid-cols-2">
                    <Field label="Escalation stage" description="Used for the retry after the first failed verification. None keeps the worker stage.">
                      <Select
                        value={route.escalateStage === "" ? "__none__" : route.escalateStage}
                        onValueChange={(value) =>
                          update(
                            "taskRoutes",
                            draft.taskRoutes.map((item, itemIndex) =>
                              itemIndex === index
                                ? { ...item, escalateStage: value === "__none__" ? "" : value }
                                : item,
                            ),
                          )
                        }
                      >
                        <SelectTrigger aria-label={`Route ${index + 1} escalation stage`} className="h-9 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-xs">
                            None (same stage)
                          </SelectItem>
                          {routeStageOptions(route.escalateStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-xs">
                              {stageLabel(stage)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field label="Review stage" description="Runs the review handoff for this kind. None keeps the review binding.">
                      <Select
                        value={route.reviewStage === "" ? "__none__" : route.reviewStage}
                        onValueChange={(value) =>
                          update(
                            "taskRoutes",
                            draft.taskRoutes.map((item, itemIndex) =>
                              itemIndex === index
                                ? { ...item, reviewStage: value === "__none__" ? "" : value }
                                : item,
                            ),
                          )
                        }
                      >
                        <SelectTrigger aria-label={`Route ${index + 1} review stage`} className="h-9 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-xs">
                            None (review binding)
                          </SelectItem>
                          {routeStageOptions(route.reviewStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-xs">
                              {stageLabel(stage)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field label="Verify stage" description="Runs command verification checks for this kind. None keeps the verify binding.">
                      <Select
                        value={route.verifyStage === "" ? "__none__" : route.verifyStage}
                        onValueChange={(value) =>
                          update(
                            "taskRoutes",
                            draft.taskRoutes.map((item, itemIndex) =>
                              itemIndex === index
                                ? { ...item, verifyStage: value === "__none__" ? "" : value }
                                : item,
                            ),
                          )
                        }
                      >
                        <SelectTrigger aria-label={`Route ${index + 1} verify stage`} className="h-9 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-xs">
                            None (verify binding)
                          </SelectItem>
                          {routeStageOptions(route.verifyStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-xs">
                              {stageLabel(stage)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    <Field label="Acceptance stage" description="Judges acceptance for this kind. None keeps the acceptance binding.">
                      <Select
                        value={route.acceptanceStage === "" ? "__none__" : route.acceptanceStage}
                        onValueChange={(value) =>
                          update(
                            "taskRoutes",
                            draft.taskRoutes.map((item, itemIndex) =>
                              itemIndex === index
                                ? { ...item, acceptanceStage: value === "__none__" ? "" : value }
                                : item,
                            ),
                          )
                        }
                      >
                        <SelectTrigger aria-label={`Route ${index + 1} acceptance stage`} className="h-9 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-xs">
                            None (acceptance binding)
                          </SelectItem>
                          {routeStageOptions(route.acceptanceStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-xs">
                              {stageLabel(stage)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                    </div>
                    {(() => {
                      const rows = ledgerRows.filter((row) => row.stage === route.stage);
                      const attempts = rows.reduce((total, row) => total + row.passes + row.failures, 0);
                      const rejections = rows.reduce((total, row) => total + row.rejections, 0);
                      const passes = rows.reduce((total, row) => total + row.passes, 0);
                      const avgMs =
                        attempts === 0
                          ? 0
                          : Math.round(rows.reduce((total, row) => total + (row.avgMs ?? 0) * (row.attempts ?? 0), 0) / attempts);
                      return (
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          Stage <code className="font-mono">{route.stage}</code>:{" "}
                          {attempts === 0
                            ? "no verified outcomes yet"
                            : `${passes}/${attempts} verified (${Math.round((passes / attempts) * 100)}%), avg ${avgMs} ms`}
                          {rejections === 0 ? "" : `, ${rejections} rejected at review`}
                          {" — advisory only."}
                        </p>
                      );
                    })()}
                  </div>
                ))}
              </div>
            )}
            <p className="text-xs leading-relaxed text-muted-foreground">
              Stages must be bound to a role; add an extra stage in the Flow settings tab&apos;s Stages section
              (or <code className="font-mono">bb orchestrate stage-set &lt;stage&gt; &lt;role&gt;</code>)
              before routing to it. Observed pass/fail, rejections and duration feed the capability
              ledger — it never changes routing automatically.
            </p>
          </section>

          <section className="space-y-3 rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <h3 className="text-sm font-medium text-foreground">Review lenses</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Built-in lenses ship installed: <code className="font-mono">correctness</code> and{" "}
                  <code className="font-mono">standards</code> always run, and{" "}
                  <code className="font-mono">ui</code> runs according to each route&apos;s UI lens policy
                  (Auto follows the planner&apos;s ui flag). Their prompts are editable in the Prompts tab →
                  Review. Define custom lenses below; each route can enable any of them as an extra lens,
                  and the review workflow spawns a fresh reviewer per lens and verifies findings the same
                  way.
                </p>
              </div>
            </div>
            <div className="grid gap-1 rounded-md border border-border bg-muted/30 p-2 text-xs leading-relaxed text-muted-foreground">
              <span className="font-medium text-foreground">Built-in lenses</span>
              <span>
                <code className="font-mono">correctness</code> and{" "}
                <code className="font-mono">standards</code> always run;{" "}
                <code className="font-mono">ui</code> runs when the route&apos;s UI lens policy selects it.
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Custom lenses</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 gap-1.5 text-xs"
                disabled={draft.reviewLenses.length >= MAX_CUSTOM_LENSES || busy !== null}
                onClick={() =>
                  update("reviewLenses", [...draft.reviewLenses, { name: "", prompt: "" }])
                }
              >
                <Icon name="Plus" className="size-3.5" />
                Add lens
              </Button>
            </div>
            {draft.reviewLenses.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                No custom lenses. Examples: <code className="font-mono">security</code>,{" "}
                <code className="font-mono">data-migrations</code> or <code className="font-mono">api-contract</code>.
              </p>
            ) : (
              <div className="space-y-2">
                {draft.reviewLenses.map((lens, index) => (
                  <div key={index} className="grid gap-2 rounded-md border border-border p-2 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] md:items-start">
                    <Field
                      label="Name"
                      description="Used in routes and report findings."
                      error={visibleIssue("lens", index, "name")}
                    >
                      <Input
                        aria-label={`Custom lens ${index + 1} name`}
                        value={lens.name}
                        placeholder="security"
                        maxLength={32}
                        autoFocus={index === draft.reviewLenses.length - 1 && lens.name === "" && lens.prompt === ""}
                        onChange={(event) => {
                          touch("lens", index);
                          update(
                            "reviewLenses",
                            draft.reviewLenses.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, name: event.target.value } : item,
                            ),
                          );
                        }}
                      />
                    </Field>
                    <Field
                      label="Prompt"
                      description="What this lens checks; do not include file-editing instructions."
                      error={visibleIssue("lens", index, "prompt")}
                    >
                      <Textarea
                        aria-label={`Custom lens ${index + 1} prompt`}
                        value={lens.prompt}
                        rows={3}
                        placeholder="Review the change for injection, authz/authn gaps, unsafe input handling and secret exposure. Report only defects in the changed code with file and evidence."
                        onChange={(event) => {
                          touch("lens", index);
                          update(
                            "reviewLenses",
                            draft.reviewLenses.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, prompt: event.target.value } : item,
                            ),
                          );
                        }}
                      />
                    </Field>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label={`Remove custom lens ${index + 1}`}
                      className="size-9 text-muted-foreground md:mt-6"
                      disabled={busy !== null}
                      onClick={() => {
                        const removed = lens.name.trim();
                        setDraft((previous) =>
                          previous === null
                            ? previous
                            : {
                                ...previous,
                                reviewLenses: previous.reviewLenses.filter((_, itemIndex) => itemIndex !== index),
                                taskRoutes: previous.taskRoutes.map((route) => ({
                                  ...route,
                                  lenses: route.lenses.filter((entry) => entry !== removed),
                                })),
                              },
                        );
                        setTouched((previous) => ({ ...previous, lens: [] }));
                        setSavedNotice(false);
                      }}
                    >
                      <Icon name="Trash" className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </TabsContent>

        <TabsContent value="flow" className="space-y-4">
          <OrchestrationFlowSettings scrollTo={flowScroll} />
        </TabsContent>

        <TabsContent value="decision" className="space-y-4">
          <DecisionStatus />
          <p className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            Orchestrate calls an endpoint speaking TypeSafe's System One API ({`{baseUrl}/systemone`}).
            BB's provider/model picker configures agent execution providers, not this classifier
            catalog, so the endpoint, model and key stay explicit here. Use{" "}
            <span className="font-medium text-foreground">Test decision model</span> to confirm the
            endpoint answers as a decision model or get a friendly diagnosis.
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <Field
              label="Endpoint base URL"
              description="HTTP(S) endpoint serving POST /systemone, e.g. https://api.typesafe.ai/v1"
            >
              <Input
                value={draft.decisionBaseUrl}
                onChange={(event) => update("decisionBaseUrl", event.target.value)}
              />
            </Field>
            <Field label="Model" description="Classifier model id, e.g. jev-latest">
              <Input
                value={draft.decisionModel}
                onChange={(event) => update("decisionModel", event.target.value)}
              />
            </Field>
          </div>
          <Field
            label="Decision API key"
            description={
              apiKeySet
                ? "A key is saved. Leave blank to keep it; type a new key to replace it."
                : "Optional: without a key all decision checks stay off and Orchestrate works normally."
            }
          >
            <span className="flex flex-wrap items-center gap-2">
              <Input
                type="password"
                className="min-w-48 flex-1"
                autoComplete="off"
                value={apiKeyDraft ?? ""}
                placeholder={apiKeyDraft === "" ? "Will be cleared on Save" : apiKeySet ? "•••••••• (leave blank to keep)" : "Enter API key"}
                onChange={(event) => {
                  setApiKeyDraft(event.target.value);
                  setSavedNotice(false);
                }}
              />
              {apiKeySet || apiKeyDraft !== null ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 max-md:pointer-coarse:h-10"
                  disabled={busy !== null}
                  onClick={() =>
                    setConfirm({
                      title: "Clear the Decision API key?",
                      description:
                        "The key will be removed from Orchestrate when you press Save changes. Advisory decision checks will stay off until a key is configured again.",
                      confirmLabel: "Clear key",
                      destructive: true,
                      action: () => {
                        setDraft((previous) => previous);
                        setApiKeyDraft("");
                        setSavedNotice(false);
                        setConfirm(null);
                      },
                    })
                  }
                >
                  Clear key
                </Button>
              ) : null}
            </span>
          </Field>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Confidence threshold" description="0 to 1; a decision at or above this confidence is treated as confident.">
              <Input
                type="number"
                min={0}
                max={1}
                step={0.05}
                value={draft.decisionThreshold}
                onChange={(event) => update("decisionThreshold", Number(event.target.value))}
              />
            </Field>
            <Field label="Debounce (ms)" description="Pause after you stop typing before checking the composer prompt; 150–5000 ms.">
              <Input
                type="number"
                min={150}
                max={5000}
                value={draft.decisionDebounceMs}
                onChange={(event) => update("decisionDebounceMs", Number(event.target.value))}
              />
            </Field>
            <Field label="Suggestion throttle (ms)" description="Minimum time between suggested Orchestrate prompts; 3000–120000 ms.">
              <Input
                type="number"
                min={3000}
                max={120000}
                value={draft.decisionSuggestionThrottleMs}
                onChange={(event) => update("decisionSuggestionThrottleMs", Number(event.target.value))}
              />
            </Field>
          </div>
          <Toggle
            label="Enable Orchestrate detector in the composer"
            description="Checks explicit /orchestrate prompts as you type and suggests Orchestrate when another draft looks like a good fit. Checks run after you stop typing; checks and suggestions are advisory and never block sending."
            checked={draft.decisionDetectorEnabled}
            onCheckedChange={(checked) => update("decisionDetectorEnabled", checked)}
          />
          {draft.decisionDetectorEnabled ? (
            <>
              <Toggle
                label="Also infer lane and autonomy when Orchestrate is accepted"
                description={
                  decisionConfigured
                    ? "Uses the same decision model call as the composer gate to suggest lite/full and supervised/auto. The suggestion is editable in the gate card; if the model is unsure, lane is decided at preflight and autonomy stays supervised."
                    : "Configure the decision model above (base URL, model and API key) to enable lane and autonomy inference."
                }
                checked={draft.decisionInferRunConfigEnabled}
                disabled={!decisionConfigured}
                onCheckedChange={(checked) => update("decisionInferRunConfigEnabled", checked)}
              />
            </>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Lane and autonomy inference uses the composer detector; enable it above to edit this
              option.
            </p>
          )}
          <Field
            label="Extra decision instructions"
            description="Appended to the model instructions for every Orchestrate decision. Leave empty for defaults."
          >
            <Textarea
              className="min-h-24 font-mono text-xs"
              value={draft.decisionInstructions}
              onChange={(event) => update("decisionInstructions", event.target.value)}
            />
          </Field>
        </TabsContent>

        <TabsContent value="prompts" className="space-y-3">
          <p className="text-xs leading-relaxed text-muted-foreground">
            Runtime prompts used by goal workers, workflows and reviews. Reset a prompt to its default,
            then Save changes to apply edits across all tabs.
          </p>
          <Tabs defaultValue={PROMPT_TABS[0]}>
            <TabsList className="h-auto flex-wrap justify-start">
              {PROMPT_TABS.map((tab) => (
                <TabsTrigger key={tab} value={tab}>
                  {tab}
                </TabsTrigger>
              ))}
            </TabsList>
            {PROMPT_TABS.map((tab) => (
              <TabsContent key={tab} value={tab} className="space-y-4">
                {promptsByGroup(tab).map((field) => {
                  const isDefault = draft[field.key] === CONFIG_DEFAULTS[field.key];
                  return (
                    <section key={field.key} className="space-y-1.5 rounded-lg border border-border p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium">{field.label}</span>
                            {isDefault ? <Badge variant="outline">Default</Badge> : <Badge variant="secondary">Custom</Badge>}
                          </div>
                          <p className="text-xs leading-relaxed text-muted-foreground">{field.description}</p>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={isDefault || busy !== null}
                          onClick={() =>
                            setConfirm({
                              title: `Reset “${field.label}”?`,
                              description:
                                "This restores the default prompt immediately. Your other unsaved edits are kept.",
                              confirmLabel: "Reset prompt",
                              action: () => resetKeys([field.key]),
                            })
                          }
                        >
                          <Icon name="ArrowReloadHorizontal" className="size-3.5" />
                          Reset
                        </Button>
                      </div>
                      <Textarea
                        className={cn(
                          "min-h-32 font-mono text-xs leading-relaxed",
                          field.key === "definitionOfDone" ? "min-h-28" : "",
                        )}
                        value={String(draft[field.key] ?? "")}
                        onChange={(event) => update(field.key, event.target.value)}
                      />
                    </section>
                  );
                })}
              </TabsContent>
            ))}
          </Tabs>
        </TabsContent>
      </Tabs>

      <Dialog open={confirm !== null} onOpenChange={(open) => (open ? undefined : setConfirm(null))}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{confirm?.title ?? "Confirm reset"}</DialogTitle>
            <DialogDescription>{confirm?.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant={confirm?.destructive ? "destructive" : "default"}
              disabled={busy !== null}
              onClick={() => confirm?.action()}
            >
              {busy !== null ? "Working…" : confirm?.confirmLabel ?? "Confirm"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
