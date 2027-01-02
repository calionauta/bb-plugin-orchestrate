import { useCallback, useEffect, useState } from "react";
import {
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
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
import { PLANNING_STRATEGIES } from "@/lib/planning-view";
import {
  MAX_DIRECTIVE_ENV_VARS,
  MAX_EXECUTION_DIRECTIVES,
  isExecutionDirectiveKindSupported,
  type ExecutionDirective,
  type ExecutionDirectiveAction,
  type ExecutionDirectiveKind,
  type ExecutionDirectiveMode,
} from "@/lib/directives";
import type { PlanningMode } from "@/lib/config";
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
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
const INLINE_CODE =
  "rounded-md border border-border/60 bg-muted px-1.5 py-0.5 font-mono text-[0.88em] font-medium text-foreground";

const DIRECTIVE_ACTION_GROUPS: Array<{
  label: string;
  options: Array<{ kind: ExecutionDirectiveKind; label: string; disabled?: boolean }>;
}> = [
  {
    label: "Model-facing",
    options: [{ kind: "prompt", label: "Prompt prelude" }],
  },
  {
    label: "Session configuration",
    options: [
      { kind: "env", label: "Environment vars" },
      { kind: "args", label: "CLI arguments", disabled: true },
      { kind: "setup", label: "Setup command", disabled: true },
    ],
  },
];

const DIRECTIVE_ACTION_HINTS: Record<ExecutionDirectiveKind, string> = {
  prompt: "Text prepended to the execution prompt. The model reads it; nothing executes by itself.",
  env: "Variables in the agent process on session launch/resume.",
  args: "Extra flags in the provider CLI argv, no shell. Requires bb support.",
  setup: "Shell command before the agent, in the thread's workspace/host. Requires bb support.",
};

const CUSTOM_PROVIDER_VALUE = "__custom__";

function directiveActionForKind(
  kind: ExecutionDirectiveKind,
  previous: ExecutionDirectiveAction,
): ExecutionDirectiveAction {
  if (kind === "prompt") return previous.kind === "prompt" ? previous : { kind: "prompt", text: "" };
  if (kind === "env") {
    return previous.kind === "env"
      ? previous
      : { kind: "env", providerId: "pi", env: [{ name: "", value: "" }] };
  }
  if (kind === "args") {
    return previous.kind === "args" ? previous : { kind: "args", providerId: "pi", args: [""] };
  }
  return previous.kind === "setup" ? previous : { kind: "setup", command: "" };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function SettingsSection({
  icon,
  title,
  description,
  action,
  children,
}: {
  icon: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-border/80 bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background text-muted-foreground">
            <Icon name={icon} aria-hidden className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
            {description === undefined ? null : (
              <p className="mt-1 max-w-3xl text-[13px] leading-5 text-muted-foreground">{description}</p>
            )}
          </div>
        </div>
        {action === undefined ? null : <div className="shrink-0">{action}</div>}
      </div>
      <div className="grid gap-4 p-4">{children}</div>
    </section>
  );
}

function InfoCallout({
  tone = "info",
  title,
  children,
}: {
  tone?: "info" | "warning";
  title?: string;
  children: React.ReactNode;
}) {
  const warning = tone === "warning";
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-[13px] leading-5",
        warning
          ? "border-amber-500/30 bg-amber-500/[0.07] text-amber-800 dark:text-amber-200"
          : "border-border/70 bg-muted/25 text-muted-foreground",
      )}
    >
      <Icon
        name={warning ? "AlertTriangle" : "Info"}
        aria-hidden
        className="mt-0.5 size-4 shrink-0"
      />
      <div className="min-w-0 space-y-0.5">
        {title === undefined ? null : <p className="font-medium text-foreground">{title}</p>}
        <div>{children}</div>
      </div>
    </div>
  );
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
    <label className="flex h-full min-w-0 flex-col gap-2">
      <span className="block space-y-1">
        <span className="block text-[13px] font-medium text-foreground">{label}</span>
        {description === undefined ? null : (
          <span className="block text-[13px] leading-5 text-muted-foreground">{description}</span>
        )}
      </span>
      <span className="mt-auto block">{children}</span>
      {error === undefined ? null : (
        <span role="alert" className="block text-[13px] leading-5 text-destructive">
          {error}
        </span>
      )}
    </label>
  );
}

function DirectiveProviderField({
  providerId,
  onChange,
}: {
  providerId: string;
  onChange: (providerId: string) => void;
}) {
  const providersState = experimental_useProviders();
  const [manual, setManual] = useState(false);
  const providers = providersState.providers;
  const showList = providersState.status === "ready" && providers.length > 0;
  if (!showList) {
    return (
      <Input
        value={providerId}
        placeholder="pi"
        aria-label="Provider id"
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }
  const listed = providers.some((provider) => provider.id === providerId);
  return (
    <div className="grid gap-2">
      <Select
        value={manual ? CUSTOM_PROVIDER_VALUE : providerId}
        onValueChange={(value) => {
          if (value === CUSTOM_PROVIDER_VALUE) {
            setManual(true);
            return;
          }
          setManual(false);
          onChange(value);
        }}
      >
        <SelectTrigger className="h-9 text-[13px]">
          <SelectValue placeholder="Choose a provider" />
        </SelectTrigger>
        <SelectContent>
          {providers.map((provider) => (
            <SelectItem key={provider.id} value={provider.id} className="text-[13px]">
              <span className="flex items-center gap-2">
                <ProviderIcon providerKind="agent" provider={provider} className="size-4 shrink-0" />
                <span>
                  {provider.displayName}{" "}
                  <span className="font-mono text-[11px] text-muted-foreground">({provider.id})</span>
                </span>
              </span>
            </SelectItem>
          ))}
          {providerId !== "" && !listed && !manual ? (
            <SelectItem value={providerId} className="text-[13px]">
              {providerId} (not listed)
            </SelectItem>
          ) : null}
          <SelectItem value={CUSTOM_PROVIDER_VALUE} className="text-[13px]">
            Other id (advanced)…
          </SelectItem>
        </SelectContent>
      </Select>
      {manual ? (
        <div className="flex items-center gap-2">
          <Input
            value={providerId}
            placeholder="pi"
            aria-label="Provider id"
            onChange={(event) => onChange(event.target.value)}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 shrink-0 text-xs"
            onClick={() => {
              setManual(false);
              if (!listed) onChange(providers[0]?.id ?? "");
            }}
          >
            Use list
          </Button>
        </div>
      ) : null}
    </div>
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
        "flex items-start gap-3 rounded-lg border border-border/70 bg-background/50 px-3.5 py-3 transition-colors hover:border-border",
        disabled ? "opacity-60" : "",
      )}
    >
      <Checkbox
        className="mt-0.5"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onCheckedChange(value === true)}
      />
      <span className="min-w-0 space-y-1">
        <span className="block text-[13px] font-medium text-foreground">{label}</span>
        <span className="block text-[13px] leading-5 text-muted-foreground">{description}</span>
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
const REVIEW_POLICY_HELP =
  "lenses runs one fresh generalist review per card; commands-only relies on the verified checks.";
const AUTONOMY_HELP =
  "auto accepts every verified card and asks you only for the final result (plans with judged criteria downgrade to supervised); supervised pauses each card for human acceptance.";

const PLANNING_MODES: PlanningMode[] = ["structured", "one-shot"];

/** Planning strategy select with the chosen strategy's explanation under it. */
function PlanningModeField({
  value,
  onChange,
}: {
  value: PlanningMode;
  onChange: (value: PlanningMode) => void;
}) {
  return (
    <Field label="Planning strategy" description={PLANNING_STRATEGIES[value].explanation}>
      <Select value={value} onValueChange={(next) => onChange(next === "one-shot" ? "one-shot" : "structured")}>
        <SelectTrigger className="h-9 text-[13px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {PLANNING_MODES.map((mode) => (
            <SelectItem key={mode} value={mode} className="text-[13px]">
              {PLANNING_STRATEGIES[mode].label} — {PLANNING_STRATEGIES[mode].short}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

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

function parseFollowUpModeOverrides(text: string): Record<string, "goal" | "cards"> {
  const out: Record<string, "goal" | "cards"> = {};
  for (const part of text.split(/[\n,]+/)) {
    const match = part.trim().match(/^([^=:\s]+)\s*[=:]\s*(goal|cards)$/i);
    if (match === null) continue;
    out[match[1]] = match[2].toLowerCase() as "goal" | "cards";
  }
  return out;
}

function formatFollowUpModeOverrides(value: Record<string, "goal" | "cards">): string {
  return Object.entries(value)
    .map(([projectId, mode]) => `${projectId}=${mode}`)
    .join(", ");
}

function FollowUpOverridesInput(props: {
  value: Record<string, "goal" | "cards">;
  onChange: (value: Record<string, "goal" | "cards">) => void;
}) {
  const canonical = formatFollowUpModeOverrides(props.value);
  const [text, setText] = useState(canonical);
  useEffect(() => {
    if (formatFollowUpModeOverrides(parseFollowUpModeOverrides(text)) !== canonical) setText(canonical);
    // Only react to external config changes, never to the user's in-progress typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canonical]);
  return (
    <Field
      label="Per-project Follow-up mode overrides"
      description="Optional projectId=mode pairs separated by commas or new lines (goal or cards). Unlisted projects use the toggle above."
    >
      <Input
        value={text}
        placeholder="proj_abc=cards, proj_def=goal"
        onChange={(event) => {
          setText(event.target.value);
          props.onChange(parseFollowUpModeOverrides(event.target.value));
        }}
      />
    </Field>
  );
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
    <div className="mx-auto w-full max-w-5xl space-y-5 pb-8">
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-border/80 bg-card px-5 py-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Icon name="Settings" aria-hidden className="size-4.5" />
            </span>
            <h2 className="text-lg font-semibold tracking-tight text-foreground">Orchestrate settings</h2>
            {dirty ? <Badge variant="secondary">Unsaved changes</Badge> : null}
            {!dirty && savedNotice ? <Badge variant="outline">Saved</Badge> : null}
          </div>
          <p className="text-[13px] leading-5 text-muted-foreground">
            Workflow, routing, advisor and prompt defaults for every project.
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
          className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3.5 py-3 text-[13px] leading-5 text-destructive"
        >
          <Icon name="AlertCircle" className="mt-0.5 size-3.5 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      <Tabs
        value={settingsTab}
        onValueChange={(value) => setSettingsTab(value as OrchestrateConfigTab)}
      >
        <TabsList className="h-auto w-fit max-w-full flex-wrap justify-start gap-1 bg-muted/70 p-1">
          <TabsTrigger value="general" className="h-8 rounded-md px-3.5 text-[13px]">
            General
          </TabsTrigger>
          <TabsTrigger value="team" className="h-8 rounded-md px-3.5 text-[13px]">
            Team
          </TabsTrigger>
          <TabsTrigger value="flow" className="h-8 rounded-md px-3.5 text-[13px]">
            Flow
          </TabsTrigger>
          <TabsTrigger value="decision" className="h-8 rounded-md px-3.5 text-[13px]">
            Decision model
          </TabsTrigger>
          <TabsTrigger value="prompts" className="h-8 rounded-md px-3.5 text-[13px]">
            Prompts
          </TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="mt-4 space-y-4">
          <SettingsSection
            icon="EyeOff"
            title="Threads"
            description="Where Orchestrate's own threads show up in the BB sidebar."
          >
            <Toggle
              label="Hide work threads from the sidebar"
              description="Spawn worker, planning, review and fix threads hidden; the coordinator thread keeps its sidebar entry. Applies to threads spawned after saving."
              checked={draft.hideWorkerThreads}
              onCheckedChange={(checked) => update("hideWorkerThreads", checked)}
            />
          </SettingsSection>

          <SettingsSection
            icon="RotateCcw"
            title="Watchdog"
            description="Recover watched threads that stop after a thinking-only turn without producing output."
          >
            <Toggle
              label="Watchdog enabled"
              description="Resume a watched thread whose turn ended with no assistant output."
              checked={draft.watchdogEnabled}
              onCheckedChange={(checked) => update("watchdogEnabled", checked)}
            />
            <Field
              label="Max resume attempts per thread"
              description="How many times the watchdog nudges the same thread before giving up (0–20)."
            >
              <Input
                type="number"
                min={0}
                max={20}
                value={draft.maxResumeAttempts}
                onChange={(event) => update("maxResumeAttempts", Number(event.target.value))}
              />
            </Field>
          </SettingsSection>

          <SettingsSection
            icon="Workflow"
            title="Coordination"
            description="Guard concurrent cards, let workers escalate a blocker, and wake the coordinator thread on events instead of a scheduled check-in."
          >
            <Toggle
              label="Isolate each Goal in a managed worktree"
              description="Run workers, reviews and Git delivery in a per-Goal worktree while kanvas.json stays in the canonical checkout. Off keeps the shared checkout."
              checked={draft.goalWorktreeEnabled}
              onCheckedChange={(checked) => update("goalWorktreeEnabled", checked)}
            />
            <Toggle
              label="Overlap guard before card spawn"
              description="Block a card before spawn when its declared files overlap a card running in the same checkout."
              checked={draft.overlapGuardEnabled}
              onCheckedChange={(checked) => update("overlapGuardEnabled", checked)}
            />
            <Toggle
              label="Escalation tool"
              description="Let workers park a card with a typed escalation (orchestrate_escalate) for the human or the coordinator."
              checked={draft.escalationEnabled}
              onCheckedChange={(checked) => update("escalationEnabled", checked)}
            />
            <Toggle
              label="Wake coordinator on events"
              description="Queue escalations to the coordinator and blocked Goals into one coalesced turn for the project's coordinator thread. Costs turns: off by default."
              checked={draft.coordinatorWakeEnabled}
              onCheckedChange={(checked) => update("coordinatorWakeEnabled", checked)}
            />
            <div className="grid gap-4 md:grid-cols-2">
              <Field
                label="Wake coalesce window (minutes)"
                description="How long events accumulate before the coordinator is woken once (0–60; 0 wakes on the next tick)."
              >
                <Input
                  type="number"
                  min={0}
                  max={60}
                  value={draft.coordinatorWakeCoalesceMinutes}
                  onChange={(event) => update("coordinatorWakeCoalesceMinutes", Number(event.target.value))}
                />
              </Field>
              <Field
                label="Max wakes per hour"
                description="Cap on coordinator wake turns per project each hour (1–12); extra batches are dropped."
              >
                <Input
                  type="number"
                  min={1}
                  max={12}
                  value={draft.coordinatorWakeMaxPerHour}
                  onChange={(event) => update("coordinatorWakeMaxPerHour", Number(event.target.value))}
                />
              </Field>
            </div>
          </SettingsSection>

          <SettingsSection
            icon="Workflow"
            title="Stall monitor"
            description="Nudge a silent worker thread, then park the card; wake the coordinator when an escalation goes unanswered. Costs turns: off by default."
          >
            <Toggle
              label="Stall monitor enabled"
              description="Check running cards and parked coordinator escalations every minute for silence past the window."
              checked={draft.stallScanEnabled}
              onCheckedChange={(checked) => update("stallScanEnabled", checked)}
            />
            <div className="grid gap-4 md:grid-cols-2">
              <Field
                label="Silence window (minutes)"
                description="No worker activity for this long counts as a stall (1–240)."
              >
                <Input
                  type="number"
                  min={1}
                  max={240}
                  value={draft.stallMinutes}
                  onChange={(event) => update("stallMinutes", Number(event.target.value))}
                />
              </Field>
              <Field
                label="Max nudges before parking"
                description="How many nudges a silent worker gets before the card is parked (0–5)."
              >
                <Input
                  type="number"
                  min={0}
                  max={5}
                  value={draft.stallMaxNudges}
                  onChange={(event) => update("stallMaxNudges", Number(event.target.value))}
                />
              </Field>
            </div>
          </SettingsSection>

          <SettingsSection
            icon="Workflow"
            title="Idle sweep"
            description="When the board has no ready card and no Goal is active, ask the coordinator to look for new work. Needs the coordinator wake enabled; off by default."
          >
            <Toggle
              label="Idle sweep enabled"
              description="Wake the coordinator with a bounded request to propose new Kanvas cards while the board is idle."
              checked={draft.idleSweepEnabled}
              onCheckedChange={(checked) => update("idleSweepEnabled", checked)}
            />
            <div className="grid gap-4 md:grid-cols-3">
              <Field
                label="Cooldown after proposals (minutes)"
                description="Wait this long after a sweep that proposed cards (10–1440)."
              >
                <Input
                  type="number"
                  min={10}
                  max={1440}
                  value={draft.idleSweepEveryMinutes}
                  onChange={(event) => update("idleSweepEveryMinutes", Number(event.target.value))}
                />
              </Field>
              <Field
                label="Cooldown after an empty sweep (minutes)"
                description="Wait this long after a sweep that proposed nothing (5–1440)."
              >
                <Input
                  type="number"
                  min={5}
                  max={1440}
                  value={draft.idleSweepIdleMinutes}
                  onChange={(event) => update("idleSweepIdleMinutes", Number(event.target.value))}
                />
              </Field>
              <Field
                label="Max proposals per sweep"
                description="Stated cap in the sweep request; no sweep runs while this many proposals await a decision (1–20)."
              >
                <Input
                  type="number"
                  min={1}
                  max={20}
                  value={draft.idleSweepMaxProposals}
                  onChange={(event) => update("idleSweepMaxProposals", Number(event.target.value))}
                />
              </Field>
            </div>
          </SettingsSection>

          <SettingsSection
            icon="Target"
            title="Reviews"
            description="Controls the runner-owned review workflow and its bounded reasoning escalation."
          >
            <div className="grid gap-4 md:grid-cols-2">
              <Field
                label="Round cap"
                description="Default 1: one complete round plus a targeted repair/confirmation round after a failed acceptance or blocking finding; high-risk tasks get at least 2 localized rounds (1–4)."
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
                description="Maximum steps adaptive reasoning may raise a stage or review focus above its baseline (0–4)."
              >
                <Input
                  type="number"
                  min={0}
                  max={4}
                  value={draft.maxReasoningSteps}
                  onChange={(event) => update("maxReasoningSteps", Number(event.target.value))}
                />
              </Field>
            </div>
            <Toggle
              label="Adaptive review reasoning"
              description="Raise the generalist or acceptance one reasoning rung only on repeated failure, confirmation, or a failed runner command. Off keeps configured levels static."
              checked={draft.adaptiveReasoning}
              onCheckedChange={(checked) => update("adaptiveReasoning", checked)}
            />
          </SettingsSection>

          <SettingsSection
            icon="Target"
            title="Origin defaults"
            description="Defaults for Runs and Goals created without an explicit choice. Auto-select below and per-Run/per-Goal overrides win over these."
          >
            <div className="mb-4 grid gap-3 border-b border-border pb-4">
              <Toggle
                label="Auto-select planning strategy (decision model)"
                description="The decision model picks one-shot or structured per Run/Goal from the request's complexity. Structured picks always apply; one-shot needs confidence at or above the Confidence threshold in Decision model. Explicit overrides still win."
                checked={draft.planningModeAuto}
                onCheckedChange={(checked) => update("planningModeAuto", checked)}
              />
            </div>
            <div className="space-y-3">
              <div>
                <h4 className="text-[13px] font-medium text-foreground">
                  Command <code className={INLINE_CODE}>/orchestrate</code> (thread Run)
                </h4>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Plans interactively in this thread. Shipped defaults: structured, fresh review
                  per card, auto (accept the final result).
                </p>
              </div>
              <div className="grid gap-4 md:grid-cols-3">
                <PlanningModeField
                  value={draft.runPlanningMode}
                  onChange={(value) => update("runPlanningMode", value)}
                />
                <Field
                  label="Review policy"
                  description={REVIEW_POLICY_HELP}
                >
                  <Select
                    value={draft.runReviewPolicy}
                    onValueChange={(value) =>
                      update("runReviewPolicy", value === "commands-only" ? "commands-only" : "lenses")
                    }
                  >
                    <SelectTrigger className="h-9 text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="lenses" className="text-[13px]">Fresh review per card</SelectItem>
                      <SelectItem value="commands-only" className="text-[13px]">Commands only</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field
                  label="Autonomy"
                  description={AUTONOMY_HELP}
                >
                  <Select
                    value={draft.runAutonomy}
                    onValueChange={(value) =>
                      update("runAutonomy", value === "auto" ? "auto" : "supervised")
                    }
                  >
                    <SelectTrigger className="h-9 text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="supervised" className="text-[13px]">Supervised (accept each card)</SelectItem>
                      <SelectItem value="auto" className="text-[13px]">Auto (accept final result)</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            </div>
            <div className="mt-4 space-y-3 border-t border-border pt-4">
              <div>
                <h4 className="text-[13px] font-medium text-foreground">
                  Goal via Kanvas UI (board Goal)
                </h4>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Spawns a planner thread that submits a plan packet for approval in the Goal dialog.
                  Shipped defaults: one-shot, fresh review per card, auto.
                </p>
              </div>
              <div className="grid gap-4 md:grid-cols-3">
                <PlanningModeField
                  value={draft.goalPlanningMode}
                  onChange={(value) => update("goalPlanningMode", value)}
                />
                <Field
                  label="Review policy"
                  description={REVIEW_POLICY_HELP}
                >
                  <Select
                    value={draft.goalReviewPolicy}
                    onValueChange={(value) =>
                      update("goalReviewPolicy", value === "lenses" ? "lenses" : "commands-only")
                    }
                  >
                    <SelectTrigger className="h-9 text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="commands-only" className="text-[13px]">Commands only</SelectItem>
                      <SelectItem value="lenses" className="text-[13px]">Fresh review per card</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field
                  label="Autonomy"
                  description={AUTONOMY_HELP}
                >
                  <Select
                    value={draft.goalAutonomy}
                    onValueChange={(value) =>
                      update("goalAutonomy", value === "supervised" ? "supervised" : "auto")
                    }
                  >
                    <SelectTrigger className="h-9 text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto" className="text-[13px]">Auto (accept final result)</SelectItem>
                      <SelectItem value="supervised" className="text-[13px]">Supervised (accept each card)</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            </div>
            <p className="mt-4 text-[11px] leading-4 text-muted-foreground">
              Planning strategy is independent of review policy and autonomy. Providers, models and
              reasoning come from the Flow stage bindings.
            </p>
          </SettingsSection>

          <SettingsSection
            icon="GitBranch"
            title="Git delivery (opt-in)"
            description="Off by default: Goals and thread Runs leave changes uncommitted in the working tree. Turn on to commit card changes (per-card or one commit at Goal/Run end), isolate the Goal or Run on its own branch, and optionally push that branch or open a PR. Existing dirty files present before the Goal/Run starts are never committed; Git failures are recorded as notes and never block the Goal/Run."
          >
            <div className="grid gap-4 md:grid-cols-3">
              <Field
                label="Commits"
                description="off leaves changes in the working tree; per-card commits after each card passes; at Goal/Run end makes one commit when final checks pass."
              >
                <Select
                  value={draft.goalGitCommit}
                  onValueChange={(value) =>
                    update(
                      "goalGitCommit",
                      value === "per-card" || value === "per-goal" ? value : "off",
                    )
                  }
                >
                  <SelectTrigger className="h-9 text-[13px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off" className="text-[13px]">Off</SelectItem>
                    <SelectItem value="per-card" className="text-[13px]">Per card</SelectItem>
                    <SelectItem value="per-goal" className="text-[13px]">At Goal/Run end</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field
                label="Branch per Goal/Run"
                description="Creates and checks out orchestrate/goal-<id> when the first card starts. Turning it off also turns push off."
              >
                <Select
                  value={draft.goalGitBranch}
                  onValueChange={(value) => {
                    const branch = value === "goal" ? "goal" : "off";
                    update("goalGitBranch", branch);
                    if (branch !== "goal") update("goalGitPush", "off");
                  }}
                >
                  <SelectTrigger className="h-9 text-[13px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off" className="text-[13px]">Off</SelectItem>
                    <SelectItem value="goal" className="text-[13px]">Branch per Goal/Run</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field
                label="Push"
                description="Pushes the branch after final checks pass (requires Branch per Goal/Run). 'Open a PR' also runs gh pr create."
              >
                <Select
                  value={draft.goalGitPush}
                  disabled={draft.goalGitBranch !== "goal"}
                  onValueChange={(value) =>
                    update(
                      "goalGitPush",
                      value === "branch" || value === "pr" ? value : "off",
                    )
                  }
                >
                  <SelectTrigger className="h-9 text-[13px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off" className="text-[13px]">Off</SelectItem>
                    <SelectItem value="branch" className="text-[13px]">Push branch</SelectItem>
                    <SelectItem value="pr" className="text-[13px]">Push + open PR</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
          </SettingsSection>

          <SettingsSection
            icon="Clock"
            title="Worker execution"
            description="Advisory budgets for worker turns and context handling across retries and review rounds."
          >
            <div className="grid gap-4 md:grid-cols-2">
              <Field
                label="Worker turn budget"
                description="Advisory assistant-turn budget in worker and retry prompts (10–400)."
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
                description="Advisory wall-clock budget in worker and retry prompts (5–240)."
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
              label="Fresh worker context per retry / review round"
              description="Spawn a fresh worker thread with the task brief, feedback and bounded review digest each retry. Off reuses the same thread and accumulates context."
              checked={draft.freshWorkerContext}
              onCheckedChange={(checked) => update("freshWorkerContext", checked)}
            />
          </SettingsSection>

          <SettingsSection
            icon="Columns"
            title="Kanvas board"
            description="Where this plugin reads the project's Kanvas board."
          >
            <Field
              label="Board folder override"
              description="Optional folder containing kanvas.json. Leave empty to use the selected project's default source folder."
            >
              <Input
                value={draft.kanvasBoardPath}
                placeholder="/path/to/folder"
                onChange={(event) => update("kanvasBoardPath", event.target.value)}
              />
            </Field>
          </SettingsSection>
        </TabsContent>

        <TabsContent value="team" className="mt-4 space-y-4">
          {showValidation && configIssues.length > 0 ? (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3.5 py-3 text-[13px] leading-5 text-destructive"
            >
              <Icon name="AlertTriangle" aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>Fix the highlighted fields before saving.</span>
            </div>
          ) : null}
          <SettingsSection
            icon="Plus"
            title="Follow-ups"
            description="Turn leftover work from finished Runs into one follow-up Goal or proposed board cards."
          >
            <Toggle
              label="Group follow-ups into one follow-up Goal"
              description="Default: one follow-up Goal per Run/Goal (planner revalidates and drops stale items; plans wait for human approval unless Flow → Auto-follow allows auto-approval for this project). Off: separate proposed Kanvas cards for manual/discovery delivery; Flow Auto-follow still starts grouped Goal follow-ups for allowlisted projects."
              checked={draft.followUpMode === "goal"}
              onCheckedChange={(checked) => update("followUpMode", checked ? "goal" : "cards")}
            />
            <Toggle
              label="Discover follow-ups when a Run blocks or completes"
              description="Runs follow-up delivery automatically for terminal Runs/Goals. Idempotent per Run; with grouping on it queues a follow-up Goal Coordinator proposal, otherwise proposed Kanvas cards."
              checked={draft.discoverFollowUps}
              onCheckedChange={(checked) => update("discoverFollowUps", checked)}
            />
            <FollowUpOverridesInput
              value={draft.followUpModeOverrides}
              onChange={(value) => update("followUpModeOverrides", value)}
            />
            <p className="text-[12px] leading-5 text-muted-foreground">
              Effective behavior: Flow → Auto-follow allowlisted projects start grouped follow-up Goals
              automatically within the policy caps and auto-approve their plans. Every other project uses
              the mode above:{" "}
              {draft.followUpMode === "goal"
                ? "a grouped follow-up Goal Coordinator proposal that waits for your approval before any planner starts."
                : "proposed Kanvas cards that wait for your approval."}
            </p>
          </SettingsSection>
          <SettingsSection
            icon="Workflow"
            title="Task-kind routing"
            description="Optional per-kind overrides: a card kind like ui or migration can use a different stage/role/model, add review lenses, or route retries/review/acceptance. Without a route every card uses the default worker binding, and verification still uses the same commands."
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 gap-1.5 text-xs"
                disabled={draft.taskRoutes.length >= 20 || busy !== null}
                onClick={() =>
                  update("taskRoutes", [
                    ...draft.taskRoutes,
                    { kind: "", description: "", stage: "worker", lenses: [], uiLens: "auto", escalateStage: "", reviewStage: "", verifyStage: "", acceptanceStage: "" },
                  ])
                }
              >
                <Icon name="Plus" className="size-3.5" />
                Add route
              </Button>
            }
          >
            <details className="group rounded-lg border border-border/70 bg-muted/20 px-3.5 py-3 text-[13px] leading-5 text-muted-foreground">
              <summary className="flex cursor-pointer list-none select-none items-center gap-2 font-medium text-foreground [&::-webkit-details-marker]:hidden">
                <Icon
                  name="ChevronDown"
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                />
                How routing and lenses work
              </summary>
              <ul className="mt-3 grid gap-2 pl-1">
                <li>
                  <code className={INLINE_CODE}>kind</code> is a plan task slug; its route supplies
                  the stage, role, provider, model and reasoning.
                </li>
                <li>
                  Without a route, every task uses the default <code className={INLINE_CODE}>worker</code>{" "}
                  binding. Example: a route for <code className={INLINE_CODE}>ui</code> could send UI
                  cards to a <code className={INLINE_CODE}>worker-ui</code> stage with its own model and{" "}
                  <code className={INLINE_CODE}>ui</code> lens, while backend cards stay on the default worker.
                </li>
                <li>
                  Optional stages override escalation (retry after failed verification), review,
                  verify and acceptance for that kind only.
                </li>
                <li>
                  <code className={INLINE_CODE}>ui</code> lens runs when Auto sees the planner&apos;s UI
                  flag or Always overrides it; custom lenses add to baseline correctness + standards.
                </li>
              </ul>
            </details>
            {draft.taskRoutes.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-3.5">
                <p className="text-[13px] font-medium text-foreground">Default routing is active</p>
                <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                  No custom routes — every plan card uses the{" "}
                  <code className={INLINE_CODE}>worker</code> stage binding. Add a route for kinds such
                  as <code className={INLINE_CODE}>ui</code> or{" "}
                  <code className={INLINE_CODE}>migration</code>.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {draft.taskRoutes.map((route, index) => (
                  <div key={index} className="grid gap-3 rounded-xl border border-border/80 bg-background/40 p-3.5">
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
                          <SelectTrigger aria-label={`Route ${index + 1} worker stage`} className="h-9 text-[13px]">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {routeStageOptions(route.stage).map((stage) => (
                              <SelectItem key={stage} value={stage} className="text-[13px]">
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
                    <Field
                      label="Planner guidance"
                      description="Optional one-line hint shown to the planner LLM so it knows when to choose this kind. Example: “Changes visible UI components, styles or flows”."
                    >
                      <Input
                        aria-label={`Route ${index + 1} planner guidance`}
                        value={route.description}
                        placeholder="Use for user-facing UI changes"
                        maxLength={160}
                        onChange={(event) => {
                          update(
                            "taskRoutes",
                            draft.taskRoutes.map((item, itemIndex) =>
                              itemIndex === index ? { ...item, description: event.target.value } : item,
                            ),
                          );
                        }}
                      />
                    </Field>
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
                          <SelectTrigger aria-label={`Route ${index + 1} UI lens`} className="h-9 text-[13px]">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="auto" className="text-[13px]">
                              Auto (planner ui flag)
                            </SelectItem>
                            <SelectItem value="always" className="text-[13px]">
                              Always
                            </SelectItem>
                            <SelectItem value="never" className="text-[13px]">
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
                          <span className="text-xs leading-5 text-muted-foreground">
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
                    <details className="group rounded-lg border border-border/70 bg-muted/20">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-muted-foreground [&::-webkit-details-marker]:hidden">
                        <span className="flex items-center gap-2 text-foreground">
                          <Icon
                            name="ChevronDown"
                            aria-hidden
                            className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                          />
                          Advanced stages &amp; capability
                        </span>
                        <span className="font-normal">
                          {[route.escalateStage, route.reviewStage, route.verifyStage, route.acceptanceStage].filter(
                            (value) => value !== "",
                          ).length === 0
                            ? "Using defaults"
                            : `${
                                [route.escalateStage, route.reviewStage, route.verifyStage, route.acceptanceStage].filter(
                                  (value) => value !== "",
                                ).length
                              } override(s)`}
                        </span>
                      </summary>
                      <div className="grid gap-3 border-t border-border/60 p-3.5">
                      <div className="grid gap-3 md:grid-cols-2">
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
                        <SelectTrigger aria-label={`Route ${index + 1} escalation stage`} className="h-9 text-[13px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-[13px]">
                            None (same stage)
                          </SelectItem>
                          {routeStageOptions(route.escalateStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-[13px]">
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
                        <SelectTrigger aria-label={`Route ${index + 1} review stage`} className="h-9 text-[13px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-[13px]">
                            None (review binding)
                          </SelectItem>
                          {routeStageOptions(route.reviewStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-[13px]">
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
                        <SelectTrigger aria-label={`Route ${index + 1} verify stage`} className="h-9 text-[13px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-[13px]">
                            None (verify binding)
                          </SelectItem>
                          {routeStageOptions(route.verifyStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-[13px]">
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
                        <SelectTrigger aria-label={`Route ${index + 1} acceptance stage`} className="h-9 text-[13px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__" className="text-[13px]">
                            None (acceptance binding)
                          </SelectItem>
                          {routeStageOptions(route.acceptanceStage).map((stage) => (
                            <SelectItem key={stage} value={stage} className="text-[13px]">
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
                        <p className="text-xs leading-5 text-muted-foreground">
                          Stage <code className={INLINE_CODE}>{route.stage}</code>:{" "}
                          {attempts === 0
                            ? "no verified outcomes yet"
                            : `${passes}/${attempts} verified (${Math.round((passes / attempts) * 100)}%), avg ${avgMs} ms`}
                          {rejections === 0 ? "" : `, ${rejections} rejected at review`}
                          {" — advisory only."}
                        </p>
                      );
                    })()}
                      </div>
                    </details>
                  </div>
                ))}
              </div>
            )}
            <InfoCallout>
              Stages must be bound to a role first. Add or bind stages in the Flow tab&apos;s Stages
              section of these settings, or with{" "}
              <code className={INLINE_CODE}>bb orchestrate stage-set &lt;stage&gt; &lt;role&gt;</code>.
              Observed pass/fail, rejections and duration feed the capability ledger and never change
              routing automatically.
            </InfoCallout>
          </SettingsSection>

          <SettingsSection
            icon="MessageSquare"
            title="Review lenses"
            description="Enabled lenses are focus checklists merged into one fresh generalist reviewer per round; one verifier checks critical/high candidates together and medium/low go unverified to backlog. Built-in prompts live in Prompts → Review."
            action={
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
            }
          >
            <div className="grid gap-2.5 md:grid-cols-3">
              <div className="rounded-lg border border-border/70 bg-background/50 px-3.5 py-3">
                <div className="flex items-center justify-between gap-2">
                  <code className={INLINE_CODE}>correctness</code>
                  <Badge variant="secondary">Always</Badge>
                </div>
                <p className="mt-2 text-[13px] leading-5 text-muted-foreground">
                  Checks logic, regressions and correctness of the changed code.
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-background/50 px-3.5 py-3">
                <div className="flex items-center justify-between gap-2">
                  <code className={INLINE_CODE}>standards</code>
                  <Badge variant="secondary">Always</Badge>
                </div>
                <p className="mt-2 text-[13px] leading-5 text-muted-foreground">
                  Checks repository conventions, principles and required updates.
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-background/50 px-3.5 py-3">
                <div className="flex items-center justify-between gap-2">
                  <code className={INLINE_CODE}>ui</code>
                  <Badge variant="outline">Route policy</Badge>
                </div>
                <p className="mt-2 text-[13px] leading-5 text-muted-foreground">
                  Runs when the route&apos;s UI lens is Auto (planner flag), Always or Never.
                </p>
              </div>
            </div>
            <div className="space-y-1">
              <p className="text-[13px] font-medium text-foreground">Custom lenses</p>
              <p className="text-[13px] leading-5 text-muted-foreground">
                Extra checks enabled per route, in addition to correctness and standards.
              </p>
            </div>
            {draft.reviewLenses.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-4 py-3.5">
                <p className="text-[13px] font-medium text-foreground">No custom lenses yet</p>
                <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                  Examples: <code className={INLINE_CODE}>security</code>,{" "}
                  <code className={INLINE_CODE}>data-migrations</code> or{" "}
                  <code className={INLINE_CODE}>api-contract</code>.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {draft.reviewLenses.map((lens, index) => (
                  <div key={index} className="grid gap-3 rounded-xl border border-border/80 bg-background/40 p-3.5 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] md:items-start">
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
          </SettingsSection>
        </TabsContent>

        <TabsContent value="flow" className="mt-4 space-y-8">
          <OrchestrationFlowSettings scrollTo={flowScroll} />
        </TabsContent>

        <TabsContent value="decision" className="mt-4 space-y-4">
          <DecisionStatus />
          <InfoCallout title="TypeSafe System One endpoint">
            Orchestrate calls <code className={INLINE_CODE}>{`{baseUrl}/systemone`}</code>. This is
            separate from BB&apos;s provider/model picker, so the endpoint, model and key stay explicit
            here. Use <span className="font-medium text-foreground">Test decision model</span> to
            verify the connection or get a friendly diagnosis.
          </InfoCallout>
          <SettingsSection
            icon="Settings"
            title="Decision model connection"
            description="Endpoint and credentials used for advisory System One checks."
          >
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
          </SettingsSection>
          <SettingsSection
            icon="MessageSquare"
            title="Composer advisor"
            description="Advisory checks while you type. Suggestions never block or delay sending."
          >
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
            label="Enable Orchestrate advisor in the composer"
            description="Evaluates /orchestrate prompts and suggests Orchestrate when it fits after you stop typing. Advisory; never blocks sending. Advisor only: execution directives below still match plain threads with the configured decision model when this is off."
            checked={draft.decisionDetectorEnabled}
            onCheckedChange={(checked) => update("decisionDetectorEnabled", checked)}
          />
          {draft.decisionDetectorEnabled ? (
            <>
              <Toggle
                label="Also infer lane and autonomy when Orchestrate is accepted"
                description={
                  decisionConfigured
                    ? "Suggests lite/full and supervised/auto from the same decision call. Editable in the gate card; when unsure, preflight decides the lane and autonomy stays supervised."
                    : "Add the decision model base URL, model and API key above to enable this."
                }
                checked={draft.decisionInferRunConfigEnabled}
                disabled={!decisionConfigured}
                onCheckedChange={(checked) => update("decisionInferRunConfigEnabled", checked)}
              />
            </>
          ) : (
            <InfoCallout>Enable the composer advisor above to configure lane and autonomy inference.</InfoCallout>
          )}
          <Field
            label="Extra decision instructions"
            description="Appended to the model instructions for every Orchestrate decision. Leave empty for defaults."
          >
            <Textarea
              className="min-h-28 font-mono text-[12px] leading-5"
              value={draft.decisionInstructions}
              onChange={(event) => update("decisionInstructions", event.target.value)}
            />
          </Field>
          </SettingsSection>
          <SettingsSection
            icon="Play"
            title="Execution directives"
            description="User-authored instructions chosen by mode: complement runs only with Orchestrate execution workers, alternative runs only on plain threads, and always runs on both. Planning, review, verification, acceptance and coordination stages never receive directives. Plain prompt preludes use the decision model; environment vars are applied at session launch independently of it."
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5 text-xs"
                disabled={busy !== null || draft.executionDirectives.length >= MAX_EXECUTION_DIRECTIVES}
                onClick={() => {
                  const next: ExecutionDirective = {
                    id: `directive-${Date.now().toString(36)}`,
                    label: "New directive",
                    enabled: true,
                    when: "",
                    action: { kind: "env", providerId: "pi", env: [{ name: "", value: "" }] },
                    mode: "always",
                    threshold: null,
                    isolatedWorkspaceOnly: false,
                  };
                  update("executionDirectives", [...draft.executionDirectives, next]);
                }}
              >
                <Icon name="Plus" className="size-3.5" />
                Add directive
              </Button>
            }
          >
            {draft.executionDirectives.length === 0 ? (
              <InfoCallout>No execution directives configured. Add one to apply instructions automatically.</InfoCallout>
            ) : (
              <div className="grid gap-3">
                {draft.executionDirectives.map((directive, index) => {
                  const updateDirective = (patch: Partial<ExecutionDirective>) => {
                    update(
                      "executionDirectives",
                      draft.executionDirectives.map((item, itemIndex) =>
                        itemIndex === index ? { ...item, ...patch } : item,
                      ),
                    );
                  };
                  return (
                    <section key={directive.id} className="rounded-lg border border-border/60 bg-background/60 p-3">
                      <div className="flex flex-wrap items-end gap-3">
                        <Field label="Name" description="Shown on the composer chip.">
                          <Input
                            value={directive.label}
                            onChange={(event) => updateDirective({ label: event.target.value })}
                          />
                        </Field>
                        <span className="mb-1 flex items-center gap-2 text-[13px]">
                          <Checkbox
                            aria-label={`Enable ${directive.label}`}
                            checked={directive.enabled}
                            onCheckedChange={(value) => updateDirective({ enabled: value === true })}
                          />
                          Enabled
                        </span>
                        <Button
                          type="button"
                          size="icon"
                          variant="ghost"
                          aria-label={`Remove ${directive.label}`}
                          className="ml-auto size-9 text-muted-foreground"
                          disabled={busy !== null}
                          onClick={() =>
                            update(
                              "executionDirectives",
                              draft.executionDirectives.filter((_, itemIndex) => itemIndex !== index),
                            )
                          }
                        >
                          <Icon name="Trash" className="size-3.5" />
                        </Button>
                      </div>
                      <div className="mt-3 grid gap-3">
                        <Field
                          label="Mode"
                          description="Complement = Orchestrate workers only; alternative = plain threads only; always = both. Gate stages never receive directives."
                        >
                          <Select
                            value={directive.mode}
                            onValueChange={(value) =>
                              updateDirective({ mode: value as ExecutionDirectiveMode })
                            }
                          >
                            <SelectTrigger className="h-9 text-[13px]">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="complement" className="text-[13px]">
                                Complement — Orchestrate workers only
                              </SelectItem>
                              <SelectItem value="alternative" className="text-[13px]">
                                Alternative — plain threads only
                              </SelectItem>
                              <SelectItem value="always" className="text-[13px]">
                                Always — plain threads + Orchestrate workers
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </Field>
                        {directive.action.kind === "prompt" ? (
                          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                            <Field
                              label="Match condition"
                              description="Natural-language criterion the decision model uses for plain threads; ignored by Orchestrate workers and by env actions."
                            >
                              <Textarea
                                rows={2}
                                value={directive.when}
                                onChange={(event) => updateDirective({ when: event.target.value })}
                              />
                            </Field>
                            <Field label="Threshold" description={`Blank inherits ${draft.decisionThreshold}.`}>
                              <Input
                                type="number"
                                min={0}
                                max={1}
                                step={0.05}
                                className="w-28"
                                placeholder={`${draft.decisionThreshold}`}
                                value={directive.threshold ?? ""}
                                onChange={(event) =>
                                  updateDirective({
                                    threshold:
                                      event.target.value.trim() === ""
                                        ? null
                                        : Number(event.target.value),
                                  })
                                }
                              />
                            </Field>
                          </div>
                        ) : null}
                        <div className="grid gap-3">
                          <Field
                            label="Action"
                            description="Choose what the rule does. Prompt is model-facing; session configuration changes the agent launch."
                          >
                            <div className="grid gap-2">
                              <Select
                                value={directive.action.kind}
                                onValueChange={(value) => {
                                  const nextKind = value as ExecutionDirectiveKind;
                                  if (
                                    nextKind === directive.action.kind ||
                                    !isExecutionDirectiveKindSupported(nextKind)
                                  ) {
                                    return;
                                  }
                                  updateDirective({
                                    action: directiveActionForKind(nextKind, directive.action),
                                    ...(nextKind === "env" ? {} : { isolatedWorkspaceOnly: false }),
                                  });
                                }}
                              >
                                <SelectTrigger className="h-9 text-[13px]">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {DIRECTIVE_ACTION_GROUPS.map((group) => (
                                    <SelectGroup key={group.label}>
                                      <SelectLabel className="text-[11px] uppercase tracking-wide text-muted-foreground">
                                        {group.label}
                                      </SelectLabel>
                                      {group.options.map((option) => (
                                        <SelectItem
                                          key={option.kind}
                                          value={option.kind}
                                          disabled={option.disabled}
                                          className="text-[13px]"
                                        >
                                          {option.label}
                                          {option.disabled ? " — requires bb support" : ""}
                                        </SelectItem>
                                      ))}
                                    </SelectGroup>
                                  ))}
                                </SelectContent>
                              </Select>
                              <p className="text-[12px] leading-5 text-muted-foreground">
                                {DIRECTIVE_ACTION_HINTS[directive.action.kind]}
                              </p>
                            </div>
                          </Field>
                          {directive.action.kind === "prompt" ? (
                            <Field
                              label="Instruction text"
                              description="Injected into execution prompts (never planning/reviews)."
                            >
                              <Textarea
                                rows={2}
                                value={directive.action.text}
                                onChange={(event) =>
                                  updateDirective({
                                    action: { kind: "prompt", text: event.target.value },
                                  })
                                }
                              />
                            </Field>
                          ) : directive.action.kind === "env" ? (
                            <div className="grid gap-3">
                              <Field
                                label="Provider"
                                description="bb provider id (not the CLI command). Applied when bb launches or resumes a session for this provider; an already running session keeps its environment."
                              >
                                <DirectiveProviderField
                                  providerId={directive.action.providerId}
                                  onChange={(providerId) =>
                                    updateDirective({
                                      action: { ...directive.action, providerId } as ExecutionDirectiveAction,
                                    })
                                  }
                                />
                              </Field>
                              <div className="grid gap-2">
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <span className="block text-[13px] font-medium text-foreground">
                                      Environment variables
                                    </span>
                                    <span className="block text-[13px] leading-5 text-muted-foreground">
                                      Variables in the agent process on launch/resume.
                                    </span>
                                  </div>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="h-8 gap-1.5 text-xs"
                                    disabled={
                                      busy !== null || directive.action.env.length >= MAX_DIRECTIVE_ENV_VARS
                                    }
                                    onClick={() => {
                                      if (directive.action.kind !== "env") return;
                                      updateDirective({
                                        action: {
                                          ...directive.action,
                                          env: [...directive.action.env, { name: "", value: "" }],
                                        },
                                      });
                                    }}
                                  >
                                    <Icon name="Plus" className="size-3.5" />
                                    Add variable
                                  </Button>
                                </div>
                                {directive.action.env.map((pair, envIndex) => (
                                  <div
                                    key={envIndex}
                                    className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
                                  >
                                    <Input
                                      aria-label="Env name"
                                      placeholder="ENV_NAME"
                                      value={pair.name}
                                      onChange={(event) => {
                                        if (directive.action.kind !== "env") return;
                                        updateDirective({
                                          action: {
                                            ...directive.action,
                                            env: directive.action.env.map((entry, itemIndex) =>
                                              itemIndex === envIndex
                                                ? { ...entry, name: event.target.value }
                                                : entry,
                                            ),
                                          },
                                        });
                                      }}
                                    />
                                    <Input
                                      aria-label="Env value"
                                      placeholder="build"
                                      value={pair.value}
                                      onChange={(event) => {
                                        if (directive.action.kind !== "env") return;
                                        updateDirective({
                                          action: {
                                            ...directive.action,
                                            env: directive.action.env.map((entry, itemIndex) =>
                                              itemIndex === envIndex
                                                ? { ...entry, value: event.target.value }
                                                : entry,
                                            ),
                                          },
                                        });
                                      }}
                                    />
                                    <Button
                                      type="button"
                                      size="icon"
                                      variant="ghost"
                                      aria-label={`Remove environment variable ${envIndex + 1}`}
                                      className="size-9 text-muted-foreground"
                                      disabled={
                                        busy !== null ||
                                        (directive.action.kind === "env" && directive.action.env.length <= 1)
                                      }
                                      onClick={() => {
                                        if (directive.action.kind !== "env") return;
                                        updateDirective({
                                          action: {
                                            ...directive.action,
                                            env: directive.action.env.filter(
                                              (_, itemIndex) => itemIndex !== envIndex,
                                            ),
                                          },
                                        });
                                      }}
                                    >
                                      <Icon name="Trash" className="size-3.5" />
                                    </Button>
                                  </div>
                                ))}
                                <label className="flex items-start gap-2 text-[13px]">
                                  <Checkbox
                                    aria-label={`Restrict ${directive.label} to isolated workspaces`}
                                    checked={directive.isolatedWorkspaceOnly === true}
                                    onCheckedChange={(value) =>
                                      updateDirective({ isolatedWorkspaceOnly: value === true })
                                    }
                                  />
                                  <span>
                                    <span className="block font-medium text-foreground">
                                      Only in isolated workspaces
                                    </span>
                                    <span className="block text-[12px] leading-5 text-muted-foreground">
                                      Skip on shared project checkouts. Applies only when the thread runs in a git
                                      worktree.
                                    </span>
                                  </span>
                                </label>
                                <p className="text-[12px] leading-5 text-muted-foreground">
                                  Do not put credentials here: settings are plain text and values are omitted
                                  from the timeline.
                                </p>
                              </div>
                            </div>
                          ) : (
                            <InfoCallout tone="warning">
                              {DIRECTIVE_ACTION_HINTS[directive.action.kind]} This kind cannot be saved yet.
                            </InfoCallout>
                          )}
                        </div>
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </SettingsSection>
        </TabsContent>

        <TabsContent value="prompts" className="mt-4 space-y-4">
          <InfoCallout>
            Stage prompts ship with the plugin; edit only what you need. Reset restores one prompt
            without changing other fields; Save applies edits across all tabs. Use
            `bb orchestrate prompts-export` / `prompts-import` to back up or move overrides between hosts.
          </InfoCallout>
          <details className="rounded-xl border border-border/80 bg-card">
            <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">
              Advanced prompt overrides ({PROMPT_FIELDS.filter((field) => draft[field.key] !== CONFIG_DEFAULTS[field.key]).length} customized)
            </summary>
            <div className="space-y-3 px-4 pb-4">
          <Tabs defaultValue={PROMPT_TABS[0]} className="space-y-3">
            <TabsList className="h-auto w-fit max-w-full flex-wrap justify-start gap-1 bg-muted/70 p-1">
              {PROMPT_TABS.map((tab) => (
                <TabsTrigger key={tab} value={tab} className="h-8 rounded-md px-3.5 text-[13px]">
                  {tab}
                </TabsTrigger>
              ))}
            </TabsList>
            {PROMPT_TABS.map((tab) => (
              <TabsContent key={tab} value={tab} className="mt-3 space-y-4">
                {promptsByGroup(tab).map((field) => {
                  const isDefault = draft[field.key] === CONFIG_DEFAULTS[field.key];
                  return (
                    <section
                      key={field.key}
                      className="overflow-hidden rounded-xl border border-border/80 bg-card"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-3.5">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-semibold text-foreground">{field.label}</h3>
                            {isDefault ? (
                              <Badge variant="outline">Default</Badge>
                            ) : (
                              <Badge variant="secondary">Custom</Badge>
                            )}
                          </div>
                          <p className="max-w-3xl text-[13px] leading-5 text-muted-foreground">
                            {field.description}
                          </p>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-8 gap-1.5 text-xs"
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
                      <div className="p-4">
                        <Textarea
                          className={cn(
                            "min-h-36 font-mono text-[12px] leading-5",
                            field.key === "definitionOfDone" ? "min-h-32" : "",
                          )}
                          value={String(draft[field.key] ?? "")}
                          onChange={(event) => update(field.key, event.target.value)}
                        />
                      </div>
                    </section>
                  );
                })}
              </TabsContent>
            ))}
          </Tabs>
            </div>
          </details>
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
