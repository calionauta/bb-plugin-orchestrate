import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import {
  CONFIG_DEFAULTS,
  PROMPT_FIELDS,
  type ConfigKey,
  type OrchestrateConfig,
} from "@/lib/config";
import { DecisionStatus } from "@/components/decision-status";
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
}: {
  label: string;
  description?: string;
  children: React.ReactNode;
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

export function OrchestrateConfig() {
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useState<OrchestrateConfig | null>(null);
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

  const load = useCallback(() => {
    setLoadError(null);
    void rpc.call("config_get", null).then(
      (next) => {
        setDraft(next.values as OrchestrateConfig);
        setSaved(next.values as OrchestrateConfig);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
      },
      (cause: unknown) => setLoadError(errorMessage(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    load();
  }, [load]);

  const update = <K extends ConfigKey>(key: K, value: OrchestrateConfig[K]) => {
    setDraft((previous) => (previous === null ? previous : { ...previous, [key]: value }));
    setSavedNotice(false);
  };

  const dirty =
    draft !== null &&
    saved !== null &&
    (JSON.stringify(draft) !== JSON.stringify(saved) || apiKeyDraft !== null);

  const save = () => {
    if (draft === null) return;
    setBusy("save");
    setActionError(null);
    const input = apiKeyDraft === null ? { values: draft } : { values: draft, apiKey: apiKeyDraft };
    void rpc.call("config_save", input as never).then(
      (next) => {
        setDraft(next.values as OrchestrateConfig);
        setSaved(next.values as OrchestrateConfig);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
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
        const values = next.values as OrchestrateConfig;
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
        const values = next.values as OrchestrateConfig;
        setDraft(values);
        setSaved(values);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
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

      <Tabs defaultValue="general">
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="general">General</TabsTrigger>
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
            description="Checks explicit /orchestrate prompts before sending and suggests Orchestrate when another draft looks like a good fit. Checks run after you stop typing; suggestions are advisory and never block sending."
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
