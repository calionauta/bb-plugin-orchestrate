// bb-plugin-orchestrate — a BB plugin backend entry.
//
// Experiment: per-role provider/model/reasoning configuration for spawned
// (orchestration) threads + a watchdog that resumes threads whose turn ended
// with no assistant output ("thinking-only stop"), bounded per thread.
//
// The watchdog is purely event-driven: an event handler checks an in-memory
// map that is loaded from kv at startup and persisted on change. With no
// watched threads it does nothing — no timers, no background service, nothing
// left running once the last watched thread settles.
import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
  type PluginThreadSettledEvent,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { buildKanvasHtml } from "./lib/kanvas-html.ts";
import {
  CONFIG_DEFAULTS,
  CONFIG_KEYS,
  configWithDefaults,
  WORKFLOW_PROMPT_KEYS,
  type ConfigKey,
  type OrchestrateConfig,
} from "./lib/config.ts";
import { EXT_BY_TYPE, FILE_REF, TYPE_BY_EXT, boardTasks, kanvasReadyTasks, kanvasUnmetDeps, parseBoard } from "./lib/kanvas.ts";
import { decisionErrorCopy, type DecisionError, type DecisionErrorKind } from "./lib/decision-copy.ts";
import {
  ANCHOR_CONTEXT_MAX,
  ANCHOR_MAX_NOTE_LENGTH,
  ANCHOR_MAX_QUOTE_LENGTH,
  ANCHOR_MIN_QUOTE_LENGTH,
  ANNOTATION_SERVER_LIMIT,
} from "./lib/plan-anchor.ts";
import {
  DECISION_KINDS,
  DECISION_OPTIONS,
  decisionErrorSchema,
  decisionFromAnswer,
  decisionInstructions,
  decisionKindSchema,
  decisionResultSchema,
  systemOneResponseSchema,
  type DecisionKind,
  type DecisionOutcome,
} from "./lib/decision.ts";
import {
  DEFAULT_DEFINITION_OF_DONE,
  DEFAULT_GOAL_PLANNER_PROMPT,
  DEFAULT_GOAL_RETRY_PROMPT,
  DEFAULT_GOAL_WORKER_PROMPT,
  DEFAULT_KANVAS_CARD_PROMPT,
  GOAL_PLANNER_PLACEHOLDERS,
  GOAL_RETRY_PLACEHOLDERS,
  GOAL_WORKER_PLACEHOLDERS,
  KANVAS_CARD_PLACEHOLDERS,
  appendDefinitionOfDone,
  definitionOfDoneOf,
  promptTemplateIssues,
  renderPromptTemplate,
} from "./lib/prompts.ts";
import {
  TRAILING_ISO,
  buildPlanMarkdown,
  finalChecksFor,
  goalCardIsLeaf,
  goalReadyCard,
  goalSummary,
  goalView,
  materializeGoalCards,
  normalizeGoalPacket,
  serializeBoard,
  tailText,
  type GoalCardSpec,
  type GoalCardState,
  type GoalLocation,
  type GoalPacket,
  type GoalProtectedFile,
  type GoalRecord,
  type GoalStatus,
} from "./lib/goal.ts";

const ROLE_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;

const roleSchema = z.object({
  name: z.string().trim().min(1).max(48),
  providerId: z.string().trim().max(64),
  model: z.string().trim().max(200),
  reasoningLevel: z.string().trim().max(32),
  instructions: z.string().max(4000),
  inherit: z.boolean().optional(),
});
export type Role = z.infer<typeof roleSchema>;

export const DEFAULT_STAGES = [
  "shape",
  "plan",
  "plan-review",
  "interface",
  "worker",
  "review",
  "verify",
] as const;

const stageBindingSchema = z.object({
  stage: z.string().trim().min(1).max(48),
  role: z.string().trim().max(48),
});
export type StageBinding = z.infer<typeof stageBindingSchema>;
const stageMapSchema = z.record(z.string(), z.string());

export type WatchedThread = {
  threadId: string;
  role: string;
  parentThreadId: string | null;
  title: string | null;
  attempts: number;
  createdAt: number;
};

export type OrchestratorWatch = {
  threadId: string;
  attempts: number;
};

const rolesSchema = z.array(roleSchema);
const watchedSchema = z.record(
  z.string(),
  z.object({
    threadId: z.string(),
    role: z.string(),
    parentThreadId: z.string().nullable(),
    title: z.string().nullable(),
    attempts: z.number(),
    createdAt: z.number(),
  }),
);
const orchestratorsSchema = z.record(
  z.string(),
  z.object({
    threadId: z.string(),
    attempts: z.number(),
    createdAt: z.number(),
  }),
);
type OrchestratorRecord = z.infer<typeof orchestratorsSchema>[string];
type WatchedRecord = z.infer<typeof watchedSchema>[string];

const goalLocationSchema = z.object({
  hostId: z.string().nullable(),
  rootPath: z.string(),
  path: z.string(),
});
const goalCardSpecSchema = z.object({
  key: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,23}$/, "Use lowercase letters, digits and dashes (max 24 chars)"),
  title: z.string().trim().min(1).max(160),
  desc: z.string().trim().min(1).max(4000),
  deps: z.array(z.string().trim().min(1).max(32)).max(40).default([]),
  doneWhen: z.string().trim().min(1).max(2000),
});
const goalPacketSchema = z.object({
  notes: z.string().trim().max(4000).default(""),
  cards: z.array(goalCardSpecSchema).min(1).max(40),
  protectedPaths: z.array(z.string().max(300)).max(60).default([]),
  verifyDone: z.array(z.string().trim().min(1).max(2000)).max(20).default([]),
});
const goalStatusSchema = z.enum([
  "planning",
  "awaiting_approval",
  "running",
  "paused",
  "blocked",
  "complete",
  "failed",
  "cancelled",
]);
const goalCardStateSchema = goalCardSpecSchema.extend({
  key: z.string(),
  id: z.string(),
  status: z.enum(["pending", "running", "green", "blocked"]),
  attempts: z.number(),
  threadId: z.string().nullable(),
  lastError: z.string().nullable(),
  evidence: z.string().nullable(),
});
const goalProtectedFileSchema = z.object({
  path: z.string(),
  sha256: z.string().nullable(),
  content: z.string().nullable(),
  contentEncoding: z.enum(["utf8", "base64"]).nullable(),
});
const goalRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  location: goalLocationSchema,
  objective: z.string(),
  doneWhen: z.string(),
  limits: z.string(),
  definitionOfDone: z.string().default(DEFAULT_DEFINITION_OF_DONE),
  status: goalStatusSchema,
  error: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  originThreadId: z.string().nullable(),
  plannerThreadId: z.string().nullable(),
  plannerFeedback: z.string().nullable(),
  packet: goalPacketSchema.nullable(),
  planMarkdown: z.string().nullable(),
  cards: z.array(goalCardStateSchema),
  protectedFiles: z.array(goalProtectedFileSchema),
  finalChecks: z.array(z.string()),
  currentWorkerThreadId: z.string().nullable(),
});
const goalsSchema = z.record(z.string(), goalRecordSchema);
const goalViewSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  objective: z.string(),
  doneWhen: z.string(),
  limits: z.string(),
  definitionOfDone: z.string(),
  status: goalStatusSchema,
  error: z.string().nullable(),
  planMarkdown: z.string().nullable(),
  progress: z.object({
    total: z.number(),
    pending: z.number(),
    running: z.number(),
    green: z.number(),
    blocked: z.number(),
  }),
  cards: z.array(
    z.object({
      key: z.string(),
      id: z.string(),
      title: z.string(),
      status: z.enum(["pending", "running", "green", "blocked"]),
      attempts: z.number(),
      lastError: z.string().nullable(),
    }),
  ),
  plannerThreadId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const topologyLaneSchema = z.enum(["direct", "lite", "full"]);
type TopologyLane = z.infer<typeof topologyLaneSchema>;
const TOPOLOGY_LANE_LABELS: Record<TopologyLane, string> = {
  direct: "implement directly in this thread, without planning or review workflows",
  lite: "use the lite lane: one shape+plan workflow, deterministic lint, one worker and batched review",
  full: "use the full lane: shape, plan and critic, human approval, interface when needed, conditional plan review, workers, fresh review and verification",
};

const configViewSchema = z.object({
  watchdogEnabled: z.boolean(),
  maxResumeAttempts: z.number().int().min(0).max(20),
  resumePrompt: z.string().max(60000),
  kanvasBoardPath: z.string().max(2000),
  definitionOfDone: z.string().max(60000),
  goalPlannerPrompt: z.string().max(60000),
  goalWorkerPrompt: z.string().max(60000),
  goalRetryPrompt: z.string().max(60000),
  kanvasCardPrompt: z.string().max(60000),
  shapePrompt: z.string().max(60000),
  planPrompt: z.string().max(60000),
  planCritiquePrompt: z.string().max(60000),
  litePlanPrompt: z.string().max(60000),
  planReviewPrompt: z.string().max(60000),
  interfaceProposalPrompt: z.string().max(60000),
  interfaceHybridPrompt: z.string().max(60000),
  interfaceContrastPrompt: z.string().max(60000),
  reviewCorrectnessPrompt: z.string().max(60000),
  reviewStandardsPrompt: z.string().max(60000),
  reviewUiPrompt: z.string().max(60000),
  reviewVerifyPrompt: z.string().max(60000),
  reviewAcceptancePrompt: z.string().max(60000),
  decisionBaseUrl: z.string().max(2000),
  decisionModel: z.string().max(200),
  decisionThreshold: z.number().min(0).max(1),
  decisionDetectorEnabled: z.boolean(),
  decisionDebounceMs: z.number().int().min(150).max(5000),
  decisionSuggestionThrottleMs: z.number().int().min(3000).max(120000),
  decisionInstructions: z.string().max(60000),
});

export const rpcContract = defineRpcContract({
  roles_list: {
    input: z.null(),
    output: z.object({ roles: z.array(roleSchema) }),
  },
  roles_save: {
    input: z.object({ roles: z.array(roleSchema) }),
    output: z.object({ roles: z.array(roleSchema) }),
  },
  roles_defaults: {
    input: z.null(),
    output: z.object({
      providerId: z.string(),
      model: z.string(),
      reasoningLevel: z.string(),
    }),
  },
  stages_list: {
    input: z.null(),
    output: z.object({ bindings: z.array(stageBindingSchema) }),
  },
  stages_save: {
    input: z.object({ bindings: z.array(stageBindingSchema) }),
    output: z.object({ bindings: z.array(stageBindingSchema) }),
  },
  watch_list: {
    input: z.null(),
    output: z.object({
      watched: z.array(
        z.object({
          threadId: z.string(),
          role: z.string(),
          parentThreadId: z.string().nullable(),
          title: z.string().nullable(),
          attempts: z.number(),
          maxAttempts: z.number(),
        }),
      ),
      orchestrators: z.array(
        z.object({ threadId: z.string(), attempts: z.number(), maxAttempts: z.number() }),
      ),
    }),
  },
  watch_clear: {
    input: z.null(),
    output: z.object({ cleared: z.number() }),
  },
  orchestrate_config: {
    input: z.null(),
    output: z.object({
      watchdogEnabled: z.boolean(),
      maxResumeAttempts: z.number(),
    }),
  },
  config_get: {
    input: z.null(),
    output: z.object({
      values: configViewSchema,
      defaults: configViewSchema,
      apiKeySet: z.boolean(),
    }),
  },
  config_save: {
    input: z.object({
      values: configViewSchema,
      apiKey: z.string().max(4000).nullable().optional(),
    }),
    output: z.object({ values: configViewSchema, apiKeySet: z.boolean() }),
  },
  config_reset: {
    input: z.object({
      keys: z.array(z.string()).optional(),
      all: z.boolean().optional(),
      clearApiKey: z.boolean().optional(),
    }),
    output: z.object({ values: configViewSchema, apiKeySet: z.boolean() }),
  },
  decision_config: {
    input: z.null(),
    output: z.object({
      configured: z.boolean(),
      apiKeySet: z.boolean(),
      baseUrl: z.string(),
      model: z.string(),
      threshold: z.number(),
      detectorEnabled: z.boolean(),
      debounceMs: z.number(),
      throttleMs: z.number(),
      health: z.object({
        state: z.enum(["unknown", "ok", "error"]),
        checkedAt: z.number().nullable(),
        error: decisionErrorSchema.nullable(),
      }),
    }),
  },
  decision_invocation: {
    input: z.object({ text: z.string().trim().min(1).max(4000) }),
    output: decisionResultSchema,
  },
  decision_goal: {
    input: z.object({
      objective: z.string().trim().min(1).max(600),
      doneWhen: z.string().trim().max(1000).optional(),
      limits: z.string().trim().max(1000).optional(),
    }),
    output: decisionResultSchema,
  },
  decision_goal_plan: {
    input: z.object({ plan: z.string().trim().min(1).max(28000) }),
    output: decisionResultSchema,
  },
  decision_check: {
    input: z.null(),
    output: z.object({
      ok: z.boolean(),
      latencyMs: z.number().nullable(),
      error: decisionErrorSchema.nullable(),
    }),
  },
  definition_of_done: {
    input: z.null(),
    output: z.object({ text: z.string(), isDefault: z.boolean() }),
  },
  thread_topology_get: {
    input: z.object({ threadId: z.string().trim().min(1).max(128) }),
    output: z.object({ lane: topologyLaneSchema.nullable(), updatedAt: z.number().nullable() }),
  },
  thread_topology_set: {
    input: z.object({
      threadId: z.string().trim().min(1).max(128),
      lane: topologyLaneSchema,
      notify: z.boolean().optional(),
    }),
    output: z.object({ lane: topologyLaneSchema, updatedAt: z.number(), notified: z.boolean() }),
  },
  kanvas_projects: {
    input: z.null(),
    output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string() })) }),
  },
  kanvas_todo: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({
      initialized: z.boolean(),
      boardPath: z.string(),
      tasks: z.array(
        z.object({ id: z.string(), title: z.string(), group: z.string().optional() }),
      ),
    }),
  },
  kanvas_init: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({
      created: z.boolean(),
      boardPath: z.string(),
      installed: z.array(z.string()),
      agentsCreated: z.boolean(),
      agentsHint: z.string().nullable(),
    }),
  },
  kanvas_run_card: {
    input: z.object({
      taskId: z.string().trim().min(1).max(64),
      projectId: z.string().trim().min(1).max(128),
    }),
    output: z.object({ threadId: z.string(), title: z.string() }),
  },
  goal_get: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ goal: goalViewSchema.nullable() }),
  },
  goal_create: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      objective: z.string().trim().min(3).max(600),
      doneWhen: z.string().trim().max(1000).optional(),
      limits: z.string().trim().max(1000).optional(),
    }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_approve: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_request_changes: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      comment: z.string().trim().min(1).max(2000),
    }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_pause: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_resume: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_stop: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_retry_blocked: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_clear: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ cleared: z.boolean() }),
  },
});

// ---- plan review ---------------------------------------------------------
const annotationSchema = z.object({
  quote: z.string().trim().min(ANCHOR_MIN_QUOTE_LENGTH).max(ANCHOR_MAX_QUOTE_LENGTH),
  note: z.string().trim().min(1).max(ANCHOR_MAX_NOTE_LENGTH),
  // Optional additive locator; zod strips undeclared keys, so declare each bound.
  occurrence: z.number().int().min(0).optional(),
  prefix: z.string().max(ANCHOR_CONTEXT_MAX).optional(),
  suffix: z.string().max(ANCHOR_CONTEXT_MAX).optional(),
});

const reviewSchema = z
  .object({
    verdict: z.enum(["approved", "changes_requested"]),
    annotations: z.array(annotationSchema).max(ANNOTATION_SERVER_LIMIT).default([]),
    comment: z.string().trim().max(4000).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.comment === "") {
      ctx.addIssue({
        code: "custom",
        path: ["comment"],
        message: "A general comment cannot be empty.",
      });
    }
    if (
      value.verdict === "changes_requested" &&
      value.annotations.length === 0 &&
      value.comment === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["verdict"],
        message: "Requesting changes needs at least one annotation or a general comment.",
      });
    }
  });

type PlanReview = z.infer<typeof reviewSchema>;

const planArgsSchema = z.object({
  plan: z.string().trim().min(1).max(28000),
  title: z.string().trim().min(1).max(120).optional(),
});

const KANVAS_AGENTS_LINE =
  "Plan and track work on the Kanvas board; follow .agents/skills/kanvas/SKILL.md.";
const KANVAS_SKILL_MARKER = ".agents/skills/kanvas/SKILL.md";
const KANVAS_BOARD_FORMAT = 1;

const PLAN_REVIEW_RENDERER_ID = "plan-review";
const PLAN_REVIEW_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const CHANGED = "orchestrate-changed";
const ROLES_KEY = "roles";
const STAGES_KEY = "stages";
const WATCHED_KEY = "watched";
const ORCHESTRATORS_KEY = "orchestrators";
const GOALS_KEY = "goals";
const GOAL_MAX_FAILS = 2;
const GOAL_COMMAND_TIMEOUT_MS = 120_000;
const GOAL_PROTECTED_MAX_BYTES = 200_000;
const GOAL_TERMINAL_STATUSES: GoalStatus[] = ["complete", "failed", "cancelled"];

function normalizeRole(role: Role): Role {
  const name = role.name.trim();
  if (!ROLE_NAME.test(name)) {
    throw new PluginCliError(`Invalid role name "${role.name}"`, {
      code: "invalid_role_name",
      hint: "Use lowercase letters, digits and dashes (max 48 chars), e.g. worker or review-correctness.",
    });
  }
  const instructions = role.instructions.trim();
  if (role.inherit === true) {
    return { name, providerId: "", model: "", reasoningLevel: "", instructions, inherit: true };
  }
  if (role.providerId.trim() === "" || role.model.trim() === "") {
    throw new PluginCliError("A role needs a provider and a model", {
      code: "incomplete_role",
      hint: "Pick a provider and model with the provider/model picker, or pass --provider and --model (use --inherit to copy the spawning thread's tuple).",
    });
  }
  if (role.reasoningLevel.trim() === "") {
    throw new PluginCliError("A role needs a reasoning level", { code: "incomplete_role" });
  }
  return {
    name,
    providerId: role.providerId.trim(),
    model: role.model.trim(),
    reasoningLevel: role.reasoningLevel.trim(),
    instructions,
    inherit: false,
  };
}

function formatRole(role: Role): string {
  const tuple =
    role.inherit === true
      ? "inherit (same provider/model/reasoning as the spawning thread)"
      : `${role.providerId}/${role.model} (reasoning ${role.reasoningLevel})`;
  return `${role.name}: ${tuple}${role.instructions !== "" ? ` — ${role.instructions.slice(0, 120)}` : ""}`;
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  function promptSettingSchema(placeholders: readonly string[]) {
    return z.string().superRefine((value, ctx) => {
      if (value === "") return;
      for (const issue of promptTemplateIssues(value, placeholders)) {
        ctx.addIssue({ code: "custom", message: issue });
      }
    });
  }

  // Legacy descriptors exist only to import values from the old declarative settings form.
  const CONFIG_KV_KEY = "config:v1";
  const SECRET_DIR = bb.storage.experimental_directory();
  const SECRET_FILE = join(SECRET_DIR, "decision-api-key");
  let configCache: OrchestrateConfig = configWithDefaults(null);
  let decisionApiKeyCache = "";

  async function readStoredSecret(): Promise<string> {
    try {
      return (await readFile(SECRET_FILE, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  async function writeStoredSecret(value: string): Promise<void> {
    if (value === "") {
      await rm(SECRET_FILE, { force: true });
      return;
    }
    await mkdir(SECRET_DIR, { recursive: true });
    await writeFile(SECRET_FILE, value, { mode: 0o600 });
    await chmod(SECRET_FILE, 0o600);
  }

  async function reloadConfig(): Promise<OrchestrateConfig> {
    const stored = await bb.storage.kv.get<Partial<OrchestrateConfig>>(CONFIG_KV_KEY);
    configCache = configWithDefaults(stored);
    decisionApiKeyCache = await readStoredSecret();
    return configCache;
  }

  async function getConfig(): Promise<OrchestrateConfig> {
    return configCache;
  }

  function apiKeySet(): boolean {
    return decisionApiKeyCache !== "";
  }

  function configView(config: OrchestrateConfig = configCache): OrchestrateConfig {
    return { ...config };
  }

  async function readLegacyConfig(): Promise<Partial<OrchestrateConfig>> {
    const migrated: Partial<OrchestrateConfig> = {};
    const dataDir = resolve(SECRET_DIR, "../../..");
    try {
      const { DatabaseSync } = (await import("node:sqlite")) as typeof import("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "bb.db"), { readOnly: true });
      try {
        const rows = db
          .prepare("SELECT key, value FROM plugin_settings WHERE plugin_id = ?")
          .all(bb.pluginId) as Array<{ key: string; value: string }>;
        for (const row of rows) {
          if (!(CONFIG_KEYS as readonly string[]).includes(row.key)) continue;
          try {
            const parsed = JSON.parse(row.value);
            if (parsed !== null && parsed !== undefined) (migrated as Record<string, unknown>)[row.key] = parsed;
          } catch {
            // Ignore a malformed legacy row; the default covers it.
          }
        }
      } finally {
        db.close();
      }
    } catch {
      // Fresh install or an older host without node:sqlite — nothing to migrate.
    }
    try {
      const legacyKey = (await readFile(join(dataDir, "plugins", bb.pluginId, "secrets", "decisionApiKey"), "utf8")).trim();
      if (legacyKey !== "") await writeStoredSecret(legacyKey);
    } catch {
      // No legacy secret.
    }
    return migrated;
  }

  async function initConfig(): Promise<void> {
    const stored = await bb.storage.kv.get<Partial<OrchestrateConfig>>(CONFIG_KV_KEY);
    if (stored === undefined) {
      await bb.storage.kv.set(CONFIG_KV_KEY, await readLegacyConfig());
    }
    await reloadConfig();
  }

  await initConfig();

  function validateConfigValues(values: OrchestrateConfig): string | null {
    const placeholders: Partial<Record<ConfigKey, readonly string[]>> = {
      goalPlannerPrompt: GOAL_PLANNER_PLACEHOLDERS,
      goalWorkerPrompt: GOAL_WORKER_PLACEHOLDERS,
      goalRetryPrompt: GOAL_RETRY_PLACEHOLDERS,
      kanvasCardPrompt: KANVAS_CARD_PLACEHOLDERS,
    };
    for (const [key, names] of Object.entries(placeholders) as Array<[ConfigKey, readonly string[]]>) {
      const value = values[key];
      if (typeof value !== "string" || value === "") continue;
      const issues = promptTemplateIssues(value, names);
      if (issues.length > 0) return `${key}: ${issues.join("; ")}`;
    }
    try {
      const url = new URL(values.decisionBaseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "Decision base URL must use http or https.";
    } catch {
      return "Decision base URL must be a valid URL.";
    }
    if (JSON.stringify(values).length > 240000) return "Configuration is too large (max 240 KB).";
    return null;
  }

  async function saveConfig(values: OrchestrateConfig, apiKey?: string | null) {
    const normalized = configWithDefaults(values);
    const problem = validateConfigValues(normalized);
    if (problem !== null) throw new Error(problem);
    await bb.storage.kv.set(CONFIG_KV_KEY, normalized);
    configCache = normalized;
    if (apiKey !== undefined) {
      decisionApiKeyCache = apiKey === null ? "" : apiKey.trim();
      await writeStoredSecret(decisionApiKeyCache);
    }
    bb.realtime.publish(CHANGED, { at: Date.now(), config: true });
    return { values: configView(), apiKeySet: apiKeySet() };
  }

  async function resetConfig(args: { keys?: string[]; all?: boolean; clearApiKey?: boolean }) {
    const next: OrchestrateConfig = { ...configCache };
    const keys = args.all === true ? CONFIG_KEYS : ((args.keys ?? []) as ConfigKey[]);
    for (const key of keys) {
      if (Object.hasOwn(CONFIG_DEFAULTS, key)) {
        (next as unknown as Record<string, unknown>)[key] = CONFIG_DEFAULTS[key];
      }
    }
    return saveConfig(next, args.clearApiKey === true ? null : undefined);
  }

  function effectivePrompt(key: ConfigKey): string {
    const value = configCache[key];
    return typeof value === "string" && value.trim() !== "" ? value : String(CONFIG_DEFAULTS[key]);
  }

  function workflowPromptOverrides(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [workflowKey, configKey] of Object.entries(WORKFLOW_PROMPT_KEYS)) {
      out[workflowKey] = effectivePrompt(configKey);
    }
    return out;
  }

  async function sharedDefinitionOfDone(): Promise<{ text: string; isDefault: boolean }> {
    const cfg = await getConfig();
    const configured = typeof cfg.definitionOfDone === "string" ? cfg.definitionOfDone.trim() : "";
    return {
      text: definitionOfDoneOf(configured),
      isDefault: configured === "" || configured === DEFAULT_DEFINITION_OF_DONE,
    };
  }

  type ThreadTopology = { lane: TopologyLane | null; updatedAt: number | null };
  function parseThreadTopology(raw: unknown): ThreadTopology {
    const root =
      raw && typeof raw === "object" && "metadata" in raw
        ? (raw as { metadata?: unknown }).metadata
        : raw;
    const candidate =
      root && typeof root === "object" ? (root as Record<string, unknown>).topology : undefined;
    const parsed = z
      .object({ lane: topologyLaneSchema, updatedAt: z.number().optional() })
      .safeParse(candidate);
    if (!parsed.success) return { lane: null, updatedAt: null };
    return { lane: parsed.data.lane, updatedAt: parsed.data.updatedAt ?? null };
  }
  async function readThreadTopology(threadId: string): Promise<ThreadTopology> {
    try {
      return parseThreadTopology(await bb.sdk.threads.getPluginMetadata({ threadId }));
    } catch (error) {
      bb.log.warn(`topology read failed: ${errorText(error)}`);
      return { lane: null, updatedAt: null };
    }
  }
  async function setThreadTopology(threadId: string, lane: TopologyLane, notify: boolean) {
    const updatedAt = Date.now();
    await bb.sdk.threads.updatePluginMetadata({
      threadId,
      set: { topology: { lane, updatedAt } },
    });
    bb.realtime.publish(CHANGED, { at: updatedAt, threadId });
    let notified = false;
    if (notify) {
      try {
        await sendText(
          threadId,
          `The human changed this thread's Orchestrate topology to ${lane}: ${TOPOLOGY_LANE_LABELS[lane]}. Follow this lane from now (adjust or stop remaining steps as needed), update the header badge if you choose a different lane, and confirm the change.`,
        );
        notified = true;
      } catch (error) {
        bb.log.warn(`topology notify failed: ${errorText(error)}`);
      }
    }
    return { lane, updatedAt, notified };
  }

  // ---- optional decision model -------------------------------------------
  type DecisionConfig = {
    baseUrl: string;
    model: string;
    apiKey: string;
    threshold: number;
    detectorEnabled: boolean;
    debounceMs: number;
    throttleMs: number;
    instructions: string;
  };
  type DecisionHealth = { at: number; error: DecisionError | null };
  const DECISION_MAX_STATE = 6000;
  let decisionHealth: DecisionHealth | null = null;

  class DecisionFailure extends Error {
    kind: DecisionErrorKind;
    constructor(kind: DecisionErrorKind, message: string) {
      super(message);
      this.name = "DecisionFailure";
      this.kind = kind;
    }
  }

  function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
  }

  async function rawDecisionConfig(): Promise<DecisionConfig> {
    const values = await getConfig();
    return {
      baseUrl: String(values.decisionBaseUrl ?? "").trim().replace(/\/+$/, ""),
      model: String(values.decisionModel ?? "").trim(),
      apiKey: decisionApiKeyCache,
      threshold: (() => {
        const number = Number(values.decisionThreshold ?? 0.7);
        return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : 0.7;
      })(),
      detectorEnabled: values.decisionDetectorEnabled !== false,
      debounceMs: clampNumber(values.decisionDebounceMs, 3000, 150, 5000),
      throttleMs: clampNumber(values.decisionSuggestionThrottleMs, 15000, 3000, 120000),
      instructions: String(values.decisionInstructions ?? "").trim(),
    };
  }

  function decisionConfigured(config: DecisionConfig): boolean {
    return config.apiKey !== "" && config.baseUrl !== "" && config.model !== "";
  }

  function decisionConfigOrThrow(config: DecisionConfig): DecisionConfig {
    if (config.apiKey === "") {
      throw new DecisionFailure("setup", "The decision API key is not set.");
    }
    if (config.baseUrl === "" || config.model === "") {
      throw new DecisionFailure("setup", "The decision endpoint and model must be set.");
    }
    return config;
  }

  function recordDecisionHealth(error: DecisionError | null): void {
    decisionHealth = { at: Date.now(), error };
  }

  function decisionHealthView() {
    if (decisionHealth === null) {
      return { state: "unknown" as const, checkedAt: null, error: null };
    }
    return {
      state: decisionHealth.error === null ? ("ok" as const) : ("error" as const),
      checkedAt: decisionHealth.at,
      error: decisionHealth.error,
    };
  }

  function decisionFailureOf(cause: unknown, baseUrl: string): DecisionFailure {
    if (cause instanceof DecisionFailure) return cause;
    if (cause instanceof z.ZodError) {
      return new DecisionFailure("response", "The decision endpoint's answer was not in System One format.");
    }
    if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
      return new DecisionFailure("timeout", "The decision model did not answer within 8 seconds.");
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    if (
      cause instanceof TypeError ||
      /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|networkerror/i.test(message)
    ) {
      return new DecisionFailure(
        "network",
        `Could not reach ${baseUrl || "the decision endpoint"}: ${message}`,
      );
    }
    if (/unknown option/i.test(message)) return new DecisionFailure("response", message);
    return new DecisionFailure("unknown", message);
  }

  function decisionStateFor(
    kind: DecisionKind,
    subject: string,
    context: string,
  ): Record<string, string> {
    const trimmedContext = context.trim();
    switch (kind) {
      case "invocation":
        return { prompt: subject.slice(0, 4000) };
      case "preflight":
        return {
          request: subject.slice(0, 4000),
          observed_signals: trimmedContext.slice(0, 2000),
        };
      case "plan-review":
        return {
          plan_summary: subject.slice(0, 4000),
          deterministic_context: trimmedContext.slice(0, 2000),
        };
      case "goal":
        return {
          objective: subject.slice(0, 600),
          additional_context: trimmedContext.slice(0, 2000),
        };
      case "goal-plan":
        return {
          plan: subject.slice(0, DECISION_MAX_STATE),
          additional_context: trimmedContext.slice(0, 2000),
        };
    }
  }

  async function callDecision(
    config: DecisionConfig,
    kind: DecisionKind,
    state: Record<string, string>,
    instructionOverride?: string,
  ): Promise<DecisionOutcome> {
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}/systemone`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
          model: config.model,
          state,
          questions: {
            decision: {
              type: "choice",
              instructions: instructionOverride ?? decisionInstructions(kind, config.instructions),
              criteria: Object.fromEntries(
                DECISION_OPTIONS[kind].map((option) => [option.label, option.description]),
              ),
            },
          },
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (cause) {
      throw decisionFailureOf(cause, config.baseUrl);
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const detail = body ? `: ${body.slice(0, 160)}` : "";
      if (response.status === 401 || response.status === 403) {
        throw new DecisionFailure(
          "auth",
          `The decision endpoint rejected the API key (HTTP ${response.status}).`,
        );
      }
      if (response.status === 402 || response.status === 429) {
        throw new DecisionFailure(
          "quota",
          `The decision endpoint has no quota left or is rate limited (HTTP ${response.status}).`,
        );
      }
      throw new DecisionFailure(
        response.status >= 500 ? "server" : "endpoint",
        `The decision endpoint returned HTTP ${response.status}${detail}`,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new DecisionFailure("response", "The decision endpoint did not return JSON.");
    }
    const parsed = systemOneResponseSchema.parse(payload);
    const latencyMs = Math.round(performance.now() - started);
    return decisionFromAnswer(kind, parsed.answers.decision, config.threshold, config.model, latencyMs);
  }

  async function runDecision(
    kind: DecisionKind,
    subject: string,
    context = "",
  ): Promise<z.infer<typeof decisionResultSchema>> {
    let config: DecisionConfig;
    try {
      config = decisionConfigOrThrow(await rawDecisionConfig());
    } catch (cause) {
      const failure = decisionFailureOf(cause, "");
      return { status: "error", error: { kind: failure.kind, message: failure.message } };
    }
    try {
      const decision = await callDecision(config, kind, decisionStateFor(kind, subject, context));
      recordDecisionHealth(null);
      return { status: "ok", decision };
    } catch (cause) {
      const failure = decisionFailureOf(cause, config.baseUrl);
      const error = { kind: failure.kind, message: failure.message } satisfies DecisionError;
      recordDecisionHealth(error);
      return { status: "error", error };
    }
  }

  async function decisionConfigView() {
    const config = await rawDecisionConfig();
    return {
      configured: decisionConfigured(config),
      apiKeySet: config.apiKey !== "",
      baseUrl: config.baseUrl,
      model: config.model,
      threshold: config.threshold,
      detectorEnabled: config.detectorEnabled,
      debounceMs: config.debounceMs,
      throttleMs: config.throttleMs,
      health: decisionHealthView(),
    };
  }

  async function checkDecisionModel() {
    const config = await rawDecisionConfig();
    if (!decisionConfigured(config)) {
      const message =
        config.apiKey === ""
          ? "The decision API key is not set."
          : "The decision endpoint and model must be set.";
      return { ok: false, latencyMs: null, error: { kind: "setup" as const, message } };
    }
    try {
      const decision = await callDecision(
        config,
        "invocation",
        { prompt: "Connection test. Choose any option." },
        "Choose any option; this is a connection check.",
      );
      recordDecisionHealth(null);
      return { ok: true, latencyMs: decision.latencyMs, error: null };
    } catch (cause) {
      const failure = decisionFailureOf(cause, config.baseUrl);
      const error = { kind: failure.kind, message: failure.message } satisfies DecisionError;
      recordDecisionHealth(error);
      return { ok: false, latencyMs: null, error };
    }
  }

  // ---- plan review --------------------------------------------------------
  async function askPlanReview(
    args: z.infer<typeof planArgsSchema>,
    threadId: string,
    signal: AbortSignal,
  ) {
    return bb.ui.requestInput(
      {
        threadId,
        rendererId: PLAN_REVIEW_RENDERER_ID,
        title: args.title ?? "Plan review",
        payload: { plan: args.plan, ...(args.title === undefined ? {} : { title: args.title }) },
        timeoutMs: PLAN_REVIEW_TIMEOUT_MS,
        describeSubmission: (value) => {
          const parsed = reviewSchema.safeParse(value);
          if (!parsed.success) return { detail: "Submission did not match the review shape." };
          const { verdict, annotations, comment } = parsed.data;
          if (verdict === "approved") {
            return {
              detail: annotations.length === 0 ? "Approved" : `Approved with ${annotations.length} note(s)`,
            };
          }
          return {
            detail: `${annotations.length} annotation(s)${comment === undefined ? "" : ", with a general comment"}`,
          };
        },
      },
      { signal },
    );
  }

  const formatAnnotations = (annotations: PlanReview["annotations"]): string =>
    annotations
      .map((annotation, index) => {
        const location: string[] = [];
        if (annotation.occurrence !== undefined) location.push(`occurrence ${annotation.occurrence}`);
        if (annotation.prefix !== undefined) location.push(`prefix "${annotation.prefix}"`);
        if (annotation.suffix !== undefined) location.push(`suffix "${annotation.suffix}"`);
        const where = location.length === 0 ? "" : ` [${location.join(", ")}]`;
        return `${index + 1}. "${annotation.quote}"${where} -> ${annotation.note}`;
      })
      .join("\n");

  // ---- Kanvas board -------------------------------------------------------
  type BoardLocation = { hostId: string | undefined; rootPath: string; path: string };

  async function boardLocation(projectId: string): Promise<BoardLocation> {
    const override = (await getConfig()).kanvasBoardPath.trim();
    if (override !== "") {
      return { hostId: undefined, rootPath: override, path: join(override, "kanvas.json") };
    }
    const project = await bb.sdk.projects.get({ projectId });
    const source = project.sources.find((item) => item.isDefault) ?? project.sources[0];
    if (source === undefined) {
      throw new Error(`Project ${projectId} has no source folder, so it has no kanvas.json.`);
    }
    return { hostId: source.hostId, rootPath: source.path, path: join(source.path, "kanvas.json") };
  }

  async function readBoardAt(location: BoardLocation) {
    try {
      const file = await bb.sdk.files.read({
        ...(location.hostId === undefined ? {} : { hostId: location.hostId }),
        path: location.path,
        rootPath: location.rootPath,
      });
      const text =
        file.contentEncoding === "utf8" ? file.content : Buffer.from(file.content, "base64").toString("utf8");
      return { board: parseBoard(text), sha256: file.sha256 };
    } catch (error) {
      if (isMissingFileError(error)) {
        throw new Error(
          `No kanvas.json at ${location.path}. Initialize Kanvas in the project (kanvas init) or set kanvasBoardPath.`,
        );
      }
      throw error;
    }
  }

  // Event-driven board changes: a watcher on the board folder wakes long-polling pages. A folder this
  // process cannot watch (remote host) falls back to a short re-check loop without trusting the cached hash.
  type BoardFeed = { waiters: Set<() => void>; sha256: string | null; watcher: FSWatcher | null };
  const feeds = new Map<string, BoardFeed>();

  function wake(feed: BoardFeed) {
    for (const waiter of [...feed.waiters]) waiter();
  }

  function feedFor(location: BoardLocation): BoardFeed {
    const key = `${location.hostId ?? ""}|${location.rootPath}`;
    const existing = feeds.get(key);
    if (existing !== undefined) return existing;
    const feed: BoardFeed = { waiters: new Set(), sha256: null, watcher: null };
    feeds.set(key, feed);
    try {
      const watcher = watch(location.rootPath, (_event, filename) => {
        if (filename !== null && filename.toString() !== "kanvas.json") return;
        feed.sha256 = null;
        wake(feed);
      });
      watcher.on("error", () => {});
      feed.watcher = watcher;
    } catch {
      // Not watchable locally: /watch re-reads the board instead of caching its hash.
    }
    return feed;
  }

  function waitForChange(location: BoardLocation, timeoutMs: number): Promise<void> {
    const feed = feedFor(location);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        feed.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      feed.waiters.add(done);
    });
  }

  async function boardSha(location: BoardLocation, feed: BoardFeed): Promise<string> {
    if (feed.watcher !== null && feed.sha256 !== null) return feed.sha256;
    const { sha256 } = await readBoardAt(location);
    feed.sha256 = sha256;
    return sha256;
  }

  const WATCH_HOLD_MS = 25_000;
  const spawnedCards = new Map<string, string>();

  async function readPluginAsset(name: string): Promise<string> {
    let lastError: unknown;
    for (const candidate of [
      new URL(`./assets/${name}`, import.meta.url),
      new URL(`../assets/${name}`, import.meta.url),
    ]) {
      try {
        return await readFile(candidate, "utf8");
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`${name} asset could not be loaded near ${import.meta.url}: ${errorText(lastError)}`);
  }

  let kanvasHtmlPromise: Promise<string> | null = null;
  function kanvasHtml(): Promise<string> {
    kanvasHtmlPromise ??= readPluginAsset("kanvas.html")
      .then(buildKanvasHtml)
      .catch((error: unknown) => {
        kanvasHtmlPromise = null;
        throw error;
      });
    return kanvasHtmlPromise;
  }

  const locationArgs = (location: BoardLocation, relativePath: string) => ({
    ...(location.hostId === undefined ? {} : { hostId: location.hostId }),
    path: join(location.rootPath, relativePath),
    rootPath: location.rootPath,
  });

  async function readTextMaybe(location: BoardLocation, relativePath: string): Promise<string | null> {
    try {
      const file = await bb.sdk.files.read(locationArgs(location, relativePath));
      return file.contentEncoding === "utf8" ? file.content : Buffer.from(file.content, "base64").toString("utf8");
    } catch {
      return null;
    }
  }

  const projectIdFrom = (c: { req: { query(name: string): string | undefined } }): string => {
    const projectId = c.req.query("projectId")?.trim() ?? "";
    if (projectId === "") throw new Error("projectId query parameter is required");
    return projectId;
  };

  bb.http.route("GET", "/kanvas", async () => {
    try {
      return new Response(await kanvasHtml(), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 500);
    }
  });

  bb.http.route("GET", "/board", async (c) => {
    try {
      const location = await boardLocation(projectIdFrom(c));
      const { board, sha256 } = await readBoardAt(location);
      if (c.req.header("if-none-match") === sha256) return new Response(null, { status: 304 });
      return jsonResponse({ board, sha256 });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 404);
    }
  });

  bb.http.route("PUT", "/board", async (c) => {
    try {
      const location = await boardLocation(projectIdFrom(c));
      const text = await c.req.text();
      parseBoard(text);
      const expectedSha256 = c.req.header("if-match");
      const saved = await bb.sdk.files.write({
        ...(location.hostId === undefined ? {} : { hostId: location.hostId }),
        path: location.path,
        rootPath: location.rootPath,
        content: text,
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      });
      if (saved.outcome === "conflict") {
        const current = await readBoardAt(location);
        return jsonResponse({ board: current.board, sha256: current.sha256 }, 409);
      }
      const feed = feedFor(location);
      feed.sha256 = saved.sha256;
      wake(feed);
      return jsonResponse({ board: JSON.parse(text), sha256: saved.sha256 });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 400);
    }
  });

  // Kanvas' store.poll() contract expects null when nothing changed. Instead of re-reading kanvas.json
  // every second, this route holds the request and answers the moment the file (or a PUT) changes the hash.
  bb.http.route("GET", "/watch", async (c) => {
    try {
      const location = await boardLocation(projectIdFrom(c));
      const since = c.req.query("since") ?? "";
      const feed = feedFor(location);
      const deadline = Date.now() + WATCH_HOLD_MS;
      while (Date.now() < deadline) {
        if (feed.watcher === null) feed.sha256 = null;
        if ((await boardSha(location, feed)) !== since) return jsonResponse({ changed: true });
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await waitForChange(location, feed.watcher === null ? Math.min(remaining, 1000) : remaining);
      }
      return new Response(null, { status: 304 });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 404);
    }
  });

  bb.http.route("GET", "/file", async (c) => {
    try {
      const ref = c.req.query("ref") ?? "";
      if (!FILE_REF.test(ref)) return jsonResponse({ error: "invalid image ref" }, 400);
      const location = await boardLocation(projectIdFrom(c));
      const file = await bb.sdk.files.read({
        ...(location.hostId === undefined ? {} : { hostId: location.hostId }),
        path: join(location.rootPath, ref),
        rootPath: location.rootPath,
      });
      const ext = ref.slice(ref.lastIndexOf(".") + 1);
      const data =
        file.contentEncoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content);
      return new Response(new Uint8Array(data), {
        headers: {
          "Content-Type": TYPE_BY_EXT[ext] ?? "application/octet-stream",
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 404);
    }
  });

  bb.http.route("POST", "/file", async (c) => {
    try {
      const location = await boardLocation(projectIdFrom(c));
      const body = (await c.req.json()) as { contentType?: unknown; data?: unknown };
      const contentType = typeof body.contentType === "string" ? body.contentType : "";
      const ext = EXT_BY_TYPE[contentType];
      if (ext === undefined) return jsonResponse({ error: `unsupported image type: ${contentType || "unknown"}` }, 400);
      if (typeof body.data !== "string" || body.data === "" || body.data.length > 14_000_000) {
        return jsonResponse({ error: "image data is missing or too large" }, 400);
      }
      const bytes = Buffer.from(body.data, "base64");
      const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      const ref = `kanvas-files/${hash}.${ext}`;
      await bb.sdk.files.write({
        ...(location.hostId === undefined ? {} : { hostId: location.hostId }),
        path: join(location.rootPath, ref),
        rootPath: location.rootPath,
        content: body.data,
        contentEncoding: "base64",
        createParents: true,
      });
      return jsonResponse({ ref });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 400);
    }
  });

  function maxAttemptsOf(value: number | undefined): number {
    const n = Math.trunc(Number(value ?? 2));
    return Number.isFinite(n) ? Math.max(1, Math.min(9, n)) : 2;
  }

  // ---- state (loaded from kv at startup, persisted on change) -----------
  let roles: Role[] = [];
  let stages: Record<string, string> = {};
  let watched: Record<string, WatchedRecord> = {};
  let orchestrators: Record<string, OrchestratorRecord> = {};
  let queue: Promise<void> = Promise.resolve();

  /** Serialize every state mutation + send so concurrent settled events can't interleave writes. */
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function readRoles(): Promise<Role[]> {
    return roles;
  }

  async function persistRoles(): Promise<void> {
    await bb.storage.kv.set(ROLES_KEY, roles);
    bb.realtime.publish(CHANGED, { at: Date.now() });
  }

  async function persistWatchState(): Promise<void> {
    await bb.storage.kv.set(WATCHED_KEY, watched);
    await bb.storage.kv.set(ORCHESTRATORS_KEY, orchestrators);
    bb.realtime.publish(CHANGED, { at: Date.now() });
  }

  // ---- roles -----------------------------------------------------------
  async function saveRoles(next: Role[]): Promise<Role[]> {
    const normalized = next.map(normalizeRole);
    const names = new Set<string>();
    for (const role of normalized) {
      if (names.has(role.name)) {
        throw new PluginCliError(`Duplicate role name "${role.name}"`, { code: "duplicate_role" });
      }
      names.add(role.name);
    }
    return enqueue(async () => {
      const removed = roles.filter(
        (role) => !normalized.some((candidate) => candidate.name === role.name),
      );
      roles = normalized;
      await persistRoles();
      let bindingsChanged = false;
      for (const role of removed) {
        if (dropStageBindingsFor(role.name)) bindingsChanged = true;
      }
      if (bindingsChanged) {
        await bb.storage.kv.set(STAGES_KEY, stages);
        bb.realtime.publish(CHANGED, { at: Date.now() });
      }
      return roles;
    });
  }

  async function setRole(role: Role): Promise<Role> {
    const normalized = normalizeRole(role);
    return enqueue(async () => {
      roles = [...roles.filter((candidate) => candidate.name !== normalized.name), normalized];
      await persistRoles();
      return normalized;
    });
  }

  async function removeRole(name: string): Promise<boolean> {
    return enqueue(async () => {
      const next = roles.filter((role) => role.name !== name);
      if (next.length === roles.length) return false;
      roles = next;
      await persistRoles();
      if (dropStageBindingsFor(name)) {
        await bb.storage.kv.set(STAGES_KEY, stages);
        bb.realtime.publish(CHANGED, { at: Date.now() });
      }
      return true;
    });
  }

  function dropStageBindingsFor(roleName: string): boolean {
    let changed = false;
    for (const stage of Object.keys(stages)) {
      if (stages[stage] === roleName) {
        delete stages[stage];
        changed = true;
      }
    }
    return changed;
  }

  // ---- stage -> role bindings ------------------------------------------
  function listStageBindings(): StageBinding[] {
    const extra = Object.keys(stages).filter(
      (stage) => !(DEFAULT_STAGES as readonly string[]).includes(stage),
    );
    return [...DEFAULT_STAGES, ...extra].map((stage) => ({
      stage,
      role: stages[stage] ?? "",
    }));
  }

  async function saveStageBindings(next: StageBinding[]): Promise<StageBinding[]> {
    const map: Record<string, string> = {};
    for (const binding of next) {
      if (binding.role === "") continue;
      if (!roles.some((role) => role.name === binding.role)) {
        throw new PluginCliError(
          `Stage "${binding.stage}" points at unknown role "${binding.role}"`,
          {
            code: "role_not_found",
            hint: `Configured roles: ${roles.map((role) => role.name).join(", ") || "(none)"}.`,
          },
        );
      }
      map[binding.stage] = binding.role;
    }
    return enqueue(async () => {
      stages = map;
      await bb.storage.kv.set(STAGES_KEY, stages);
      bb.realtime.publish(CHANGED, { at: Date.now() });
      return listStageBindings();
    });
  }

  function roleForSpawn(roleName: string | undefined, stage: string | undefined): Role {
    let effectiveName = roleName;
    if (effectiveName === undefined && stage !== undefined) {
      const bound = stages[stage];
      if (bound === undefined || bound === "") {
        throw new PluginCliError(`No role bound to orchestration stage "${stage}"`, {
          code: "stage_unbound",
          hint: `Bind one with \`bb orchestrate stage-set ${stage} <role>\` or in the Orchestrate page (Stages).`,
        });
      }
      effectiveName = bound;
    }
    if (effectiveName === undefined) {
      throw new PluginCliError("Spawn needs a role or a bound stage", {
        code: "role_required",
        hint: "Pass role \"<name>\" or stage \"<name>\" (see `bb orchestrate stages`).",
      });
    }
    const role = roles.find((candidate) => candidate.name === effectiveName);
    if (role === undefined) {
      throw new PluginCliError(`No role named "${effectiveName}"`, {
        code: "role_not_found",
        hint: roles.length === 0
          ? "No roles configured yet. Add one in the Orchestrate page (sidebar) or with `bb orchestrate role-set`."
          : `Configured roles: ${roles.map((candidate) => candidate.name).join(", ")}.`,
      });
    }
    return role;
  }

  async function resolveParentTuple(parentThreadId: string): Promise<{
    providerId: string;
    model: string;
    reasoningLevel: string;
  }> {
    const parentThread = await bb.sdk.threads.get({ threadId: parentThreadId });
    const parentOptions = await bb.sdk.threads.defaultExecutionOptions({
      threadId: parentThreadId,
    });
    const parentProviderId = (parentThread as { providerId?: string }).providerId ?? "";
    if (parentOptions === null || parentOptions === undefined || parentProviderId === "") {
      throw new PluginCliError(
        "Could not resolve the spawning thread's provider/model/reasoning",
        { code: "inherit_unresolved" },
      );
    }
    return {
      providerId: parentProviderId,
      model: parentOptions.model,
      reasoningLevel: parentOptions.reasoningLevel,
    };
  }

  async function resolveRoleTuple(
    role: Role,
    parentThreadId: string | null,
  ): Promise<{ providerId: string; model: string; reasoningLevel: string }> {
    if (role.inherit !== true) {
      return {
        providerId: role.providerId,
        model: role.model,
        reasoningLevel: role.reasoningLevel,
      };
    }
    if (parentThreadId === null) {
      throw new PluginCliError(
        `Role "${role.name}" inherits the spawning thread's model; spawn it from the orchestrator thread`,
        {
          code: "inherit_no_thread",
          hint: "Call orchestrate_spawn or `bb orchestrate spawn` from a thread, or give the role a concrete provider/model.",
        },
      );
    }
    return resolveParentTuple(parentThreadId);
  }

  /** A concrete provider/model/reasoning tuple to seed a new role row. */
  async function defaultTuple(): Promise<{
    providerId: string;
    model: string;
    reasoningLevel: string;
  }> {
    try {
      const providers = await bb.sdk.providers.list();
      const list = Array.isArray(providers) ? providers : [];
      type ProviderLike = { id?: string; available?: boolean; state?: string };
      const usable = (list as ProviderLike[]).filter(
        (provider) => typeof provider.id === "string" && provider.available !== false,
      );
      const provider =
        usable.find((candidate) => candidate.id === "pi") ?? usable[0] ?? undefined;
      if (provider?.id === undefined) throw new Error("no usable provider");
      const options = await bb.sdk.providers.models({ providerId: provider.id });
      const models = Array.isArray(options.models) ? options.models : [];
      type ModelLike = {
        model?: string;
        isDefault?: boolean;
        defaultReasoningEffort?: string;
      };
      const model =
        (models as ModelLike[]).find((candidate) => candidate.isDefault) ??
        (models as ModelLike[])[0];
      if (model?.model === undefined || model.model === "") throw new Error("no model");
      return {
        providerId: provider.id,
        model: model.model,
        reasoningLevel: model.defaultReasoningEffort ?? "medium",
      };
    } catch (error) {
      bb.log.warn(
        `roles_defaults fallback: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { providerId: "pi", model: "", reasoningLevel: "medium" };
    }
  }

  // ---- watchdog state helpers -----------------------------------------
  function hasChildren(parentId: string): boolean {
    return Object.values(watched).some((entry) => entry.parentThreadId === parentId);
  }

  function dropOrchestratorIfOrphan(parentId: string | null): void {
    if (parentId === null) return;
    if (!(parentId in orchestrators)) return;
    if (!hasChildren(parentId)) delete orchestrators[parentId];
  }

  function registerWatch(
    threadId: string,
    role: string,
    parentThreadId: string | null,
    title: string | null,
  ): void {
    // Synchronous mutation: an event for this thread may arrive as soon as the
    // spawn call returns, before our next await.
    watched[threadId] = {
      threadId,
      role,
      parentThreadId,
      title,
      attempts: 0,
      createdAt: Date.now(),
    };
    if (parentThreadId !== null && !(parentThreadId in orchestrators)) {
      orchestrators[parentThreadId] = {
        threadId: parentThreadId,
        attempts: 0,
        createdAt: Date.now(),
      };
    }
  }

  async function sendText(threadId: string, text: string): Promise<void> {
    await bb.sdk.threads.send({
      threadId,
      mode: "auto",
      input: [{ type: "text", text, mentions: [] }],
    });
  }

  // ---- settle handler ---------------------------------------------------
  async function handleSettled(event: PluginThreadSettledEvent): Promise<void> {
    if (await handleGoalSettled(event)) return;
    const cfg = await getConfig();
    const maxAttempts = maxAttemptsOf(cfg.maxResumeAttempts);
    const prompt = typeof cfg.resumePrompt === "string" && cfg.resumePrompt.trim() !== ""
      ? cfg.resumePrompt
      : "Your last turn ended with no output. Continue from where you stopped.";

    await enqueue(async () => {
      const threadId = event.thread.id;
      const child = watched[threadId];
      const orchestrator = orchestrators[threadId];
      let changed = false;

      const dropChild = (): void => {
        const entry = watched[threadId];
        if (entry === undefined) return;
        delete watched[threadId];
        dropOrchestratorIfOrphan(entry.parentThreadId);
        changed = true;
      };

      if (event.outcome === "archived" || event.outcome === "deleted") {
        if (child !== undefined) dropChild();
        if (orchestrator !== undefined) {
          delete orchestrators[threadId];
          changed = true;
        }
        if (changed) await persistWatchState();
        return;
      }

      if (event.outcome === "failed" || event.outcome === "cancelled") {
        // Provider failures already have bb's own retry policy; the watchdog
        // only covers "completed with no output". Stop tracking so nothing
        // lingers forever.
        if (child !== undefined) dropChild();
        if (orchestrator !== undefined) {
          delete orchestrators[threadId];
          changed = true;
        }
        if (changed) await persistWatchState();
        return;
      }

      // outcome === "completed"
      const text = (event.lastAssistantText ?? "").trim();

      if (child !== undefined) {
        if (text !== "") {
          dropChild();
          await persistWatchState();
          return;
        }
        if (!cfg.watchdogEnabled) return;
        if (child.attempts < maxAttempts) {
          child.attempts += 1;
          changed = true;
          await persistWatchState();
          bb.log.info(
            `watchdog resume ${threadId} (role=${child.role}) attempt ${child.attempts}/${maxAttempts}`,
          );
          try {
            await sendText(threadId, prompt);
          } catch (error) {
            bb.log.error(
              `watchdog send failed for ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
            );
            dropChild();
            await persistWatchState();
          }
          return;
        }
        // Cap reached: give up, tell the parent once, stop tracking.
        const parentId = child.parentThreadId;
        const attempts = child.attempts;
        dropChild();
        await persistWatchState();
        bb.log.warn(
          `watchdog gave up on ${threadId} (role=${child.role}) after ${attempts} resume attempt(s)`,
        );
        if (parentId !== null) {
          try {
            await sendText(
              parentId,
              `orchestrate watchdog: child thread ${threadId} (${child.role}) ended with no output after ${attempts} resume attempt(s). Check it and decide whether to retry or abandon.`,
            );
          } catch (error) {
            bb.log.warn(
              `watchdog parent notice failed for ${parentId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        return;
      }

      if (orchestrator !== undefined) {
        if (text !== "") {
          if (orchestrator.attempts !== 0) {
            orchestrator.attempts = 0;
            changed = true;
          }
          if (!hasChildren(threadId)) {
            delete orchestrators[threadId];
            changed = true;
          }
          if (changed) await persistWatchState();
          return;
        }
        if (!cfg.watchdogEnabled) return;
        if (orchestrator.attempts < maxAttempts) {
          orchestrator.attempts += 1;
          changed = true;
          await persistWatchState();
          bb.log.info(
            `watchdog resume orchestrator ${threadId} attempt ${orchestrator.attempts}/${maxAttempts}`,
          );
          try {
            await sendText(threadId, prompt);
          } catch (error) {
            bb.log.error(
              `watchdog send failed for orchestrator ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
            );
            delete orchestrators[threadId];
            await persistWatchState();
          }
          return;
        }
        delete orchestrators[threadId];
        await persistWatchState();
        bb.log.warn(
          `watchdog gave up on orchestrator ${threadId} after ${orchestrator.attempts} resume attempt(s)`,
        );
      }
    });
  }

  bb.events.on("experimental_thread.settled", (event) =>
    handleSettled(event).catch((error: unknown) => {
      bb.log.error(
        `watchdog handler failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }),
  );

  async function initKanvasAt(location: BoardLocation) {
    const [html, kanvasPy, skill] = await Promise.all([
      readPluginAsset("kanvas.html"),
      readPluginAsset("kanvas.py"),
      readPluginAsset("SKILL.md"),
    ]);
    const write = (relativePath: string, content: string) =>
      bb.sdk.files.write({ ...locationArgs(location, relativePath), content, createParents: true });
    await Promise.all([
      write(".agents/skills/kanvas/kanvas.py", kanvasPy),
      write(".agents/skills/kanvas/kanvas.html", html),
      write(".agents/skills/kanvas/SKILL.md", skill),
      write(".claude/skills/kanvas/SKILL.md", skill),
    ]);
    let created = false;
    if ((await readTextMaybe(location, "kanvas.json")) === null) {
      const template = {
        kanvas: KANVAS_BOARD_FORMAT,
        title: basename(location.rootPath),
        groups: [],
        tasks: [],
      };
      await write("kanvas.json", `${JSON.stringify(template, null, 2)}\n`);
      created = true;
    }
    let agentsCreated = false;
    let agentsHint: string | null = null;
    const agents = await readTextMaybe(location, "AGENTS.md");
    if (agents === null) {
      await write("AGENTS.md", `# Agent instructions\n\n${KANVAS_AGENTS_LINE}\n`);
      agentsCreated = true;
    } else if (!agents.includes(KANVAS_SKILL_MARKER)) {
      const claude = await readTextMaybe(location, "CLAUDE.md");
      if (claude === null || !claude.includes(KANVAS_SKILL_MARKER)) agentsHint = KANVAS_AGENTS_LINE;
    }
    return {
      created,
      boardPath: location.path,
      installed: [
        ".agents/skills/kanvas/kanvas.py",
        ".agents/skills/kanvas/kanvas.html",
        ".agents/skills/kanvas/SKILL.md",
        ".claude/skills/kanvas/SKILL.md",
      ],
      agentsCreated,
      agentsHint,
    };
  }

  // ---- goals ------------------------------------------------------------
  let goals: Record<string, GoalRecord> = {};

  const goalLocationOf = (location: BoardLocation): GoalLocation => ({
    hostId: location.hostId ?? null,
    rootPath: location.rootPath,
    path: location.path,
  });

  const boardLocationOfGoal = (goal: GoalRecord): BoardLocation => ({
    hostId: goal.location.hostId ?? undefined,
    rootPath: goal.location.rootPath,
    path: goal.location.path,
  });

  const goalIsTerminal = (status: GoalStatus): boolean => GOAL_TERMINAL_STATUSES.includes(status);
  const goalShort = (text: string, max = 60): string => text.replace(/\s+/g, " ").trim().slice(0, max);

  async function persistGoals(): Promise<void> {
    await bb.storage.kv.set(GOALS_KEY, goals);
    bb.realtime.publish(CHANGED, { at: Date.now() });
  }

  function requireGoal(projectId: string): GoalRecord {
    const goal = goals[projectId];
    if (goal === undefined) {
      throw new PluginCliError(`No goal for project ${projectId}.`, { code: "goal_not_found" });
    }
    return goal;
  }

  function goalById(goalId: string): GoalRecord | undefined {
    return Object.values(goals).find((goal) => goal.id === goalId);
  }

  function notifyGoalOrigin(goal: GoalRecord, text: string): void {
    if (goal.originThreadId === null) return;
    void sendText(goal.originThreadId, text).catch((error: unknown) => {
      bb.log.warn(`goal origin notify failed: ${errorText(error)}`);
    });
  }

  function boardTaskObject(board: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
    const tasks = Array.isArray(board.tasks) ? (board.tasks as Array<Record<string, unknown>>) : [];
    return tasks.find((task) => String(task.id ?? "").toUpperCase() === id.toUpperCase());
  }

  function addBoardTaskNote(task: Record<string, unknown>, text: string): void {
    const notes = Array.isArray(task.notes) ? (task.notes as Array<Record<string, unknown>>) : [];
    notes.push({ at: TRAILING_ISO(new Date()), by: "agent", text });
    task.notes = notes;
  }

  /** Read-modify-write kanvas.json with optimistic concurrency; woken board clients refresh. */
  async function mutateGoalBoard(
    location: BoardLocation,
    mutate: (board: Record<string, unknown>) => void,
  ): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { board, sha256 } = await readBoardAt(location);
      const mutable = board as unknown as Record<string, unknown>;
      mutate(mutable);
      const saved = await bb.sdk.files.write({
        ...(location.hostId === undefined ? {} : { hostId: location.hostId }),
        path: location.path,
        rootPath: location.rootPath,
        content: serializeBoard(mutable),
        expectedSha256: sha256,
      });
      if (saved.outcome === "conflict") continue;
      const feed = feedFor(location);
      feed.sha256 = saved.sha256;
      wake(feed);
      return;
    }
    throw new Error("Could not update kanvas.json: concurrent writes kept conflicting.");
  }

  async function updateGoalBoard(
    goal: GoalRecord,
    mutate: (board: Record<string, unknown>) => void,
  ): Promise<void> {
    try {
      await mutateGoalBoard(boardLocationOfGoal(goal), mutate);
    } catch (error) {
      bb.log.warn(`goal board update failed: ${errorText(error)}`);
    }
  }

  async function goalPlannerPrompt(goal: GoalRecord): Promise<string> {
    const cfg = await getConfig();
    const feedback =
      goal.plannerFeedback !== null
        ? `The human requested changes to the previous plan:\n${goal.plannerFeedback}\n\nPrevious plan:\n${goal.planMarkdown ?? "(none)"}`
        : "";
    return appendDefinitionOfDone(
      renderPromptTemplate(
        cfg.goalPlannerPrompt === "" ? DEFAULT_GOAL_PLANNER_PROMPT : cfg.goalPlannerPrompt,
        {
          objective: goal.objective,
          doneWhen: goal.doneWhen !== "" ? goal.doneWhen : "all cards verified",
          limits: goal.limits !== "" ? goal.limits : "(none)",
          projectRoot: goal.location.rootPath,
          goalId: goal.id,
          feedback,
        },
        GOAL_PLANNER_PLACEHOLDERS,
      ),
      goal.definitionOfDone,
    );
  }

  async function goalWorkerPrompt(prepared: {
    objective: string;
    location: BoardLocation;
    card: GoalCardState;
    protectedPaths: string[];
    definitionOfDone: string;
  }): Promise<string> {
    const cfg = await getConfig();
    const { card } = prepared;
    const protectedPaths =
      prepared.protectedPaths.length === 0
        ? "none"
        : prepared.protectedPaths.map((path) => `\`${path}\``).join(", ");
    return appendDefinitionOfDone(
      renderPromptTemplate(
        cfg.goalWorkerPrompt === "" ? DEFAULT_GOAL_WORKER_PROMPT : cfg.goalWorkerPrompt,
        {
          cardId: card.id,
          cardTitle: card.title,
          cardDesc: card.desc,
          doneWhen: card.doneWhen,
          objective: prepared.objective,
          projectRoot: prepared.location.rootPath,
          protectedPaths,
        },
        GOAL_WORKER_PLACEHOLDERS,
      ),
      prepared.definitionOfDone,
    );
  }

  async function goalRetryPrompt(args: {
    cardId: string;
    cardTitle: string;
    attempt: number;
    failure: string;
  }): Promise<string> {
    const cfg = await getConfig();
    return renderPromptTemplate(
      cfg.goalRetryPrompt === "" ? DEFAULT_GOAL_RETRY_PROMPT : cfg.goalRetryPrompt,
      {
        cardId: args.cardId,
        cardTitle: args.cardTitle,
        attempt: String(args.attempt),
        maxAttempts: String(GOAL_MAX_FAILS),
        failure: args.failure,
      },
      GOAL_RETRY_PLACEHOLDERS,
    );
  }

  async function kanvasCardPrompt(args: {
    task: { id: string; title: string };
    location: BoardLocation;
    script: string;
    kanvas: string;
  }): Promise<string> {
    const cfg = await getConfig();
    const rendered = renderPromptTemplate(
      cfg.kanvasCardPrompt === "" ? DEFAULT_KANVAS_CARD_PROMPT : cfg.kanvasCardPrompt,
      {
        cardId: args.task.id,
        cardTitle: args.task.title,
        boardPath: args.location.path,
        kanvas: args.kanvas,
        script: args.script,
        fallbackScript: join(args.location.rootPath, "kanvas.py"),
      },
      KANVAS_CARD_PLACEHOLDERS,
    );
    return appendDefinitionOfDone(rendered, (await sharedDefinitionOfDone()).text);
  }

  function isMissingFileError(error: unknown): boolean {
    return /does not exist|ENOENT|ENOTDIR|not found|404/i.test(errorText(error));
  }

  type ThreadLike = { status?: string; archivedAt?: number | null; deletedAt?: number | null };

  function threadWasArchived(thread: unknown): boolean {
    const candidate = thread as ThreadLike | null | undefined;
    return candidate?.archivedAt != null || candidate?.deletedAt != null;
  }

  function threadIsGone(thread: unknown): boolean {
    const candidate = thread as ThreadLike | null | undefined;
    if (candidate?.archivedAt != null || candidate?.deletedAt != null) return true;
    const status = candidate?.status;
    return status === "idle" || status === "error";
  }

  const sha256Bytes = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
  const contentBytes = (content: string, encoding: "utf8" | "base64"): Buffer =>
    encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");

  function assertProtectedPathsAllowed(location: BoardLocation, paths: string[]): void {
    const boardPath = resolve(location.path);
    for (const path of paths) {
      const candidate = resolve(locationArgs(location, path).path);
      if (candidate === boardPath) {
        throw new PluginCliError(
          `Protected path "${path}" is the Kanvas board itself; the runner owns kanvas.json. Protect tests/checks instead.`,
          { code: "goal_protected_board" },
        );
      }
    }
  }

  async function snapshotProtectedFiles(
    location: BoardLocation,
    paths: string[],
  ): Promise<GoalProtectedFile[]> {
    const snapshots: GoalProtectedFile[] = [];
    for (const path of paths) {
      try {
        const file = await bb.sdk.files.read(locationArgs(location, path));
        const encoding: "utf8" | "base64" = file.contentEncoding === "utf8" ? "utf8" : "base64";
        const bytes = contentBytes(file.content, encoding);
        if (bytes.length > GOAL_PROTECTED_MAX_BYTES) {
          throw new PluginCliError(
            `Protected path "${path}" is ${bytes.length} bytes; protected files must be at most ${GOAL_PROTECTED_MAX_BYTES} bytes so the runner can restore them.`,
            { code: "goal_protected_too_large" },
          );
        }
        snapshots.push({
          path,
          sha256: sha256Bytes(bytes),
          content: file.content,
          contentEncoding: encoding,
        });
      } catch (error) {
        if (error instanceof PluginCliError) throw error;
        if (!isMissingFileError(error)) {
          throw new PluginCliError(
            `Protected path "${path}" could not be read as a regular file: ${errorText(error)}`,
            { code: "goal_protected_not_file", hint: "Protected paths must be files relative to the project root, not directories." },
          );
        }
        snapshots.push({ path, sha256: null, content: null, contentEncoding: null });
      }
    }
    return snapshots;
  }

  /** Returns null when every protected path matches the approved snapshot; otherwise a failure reason. */
  async function guardProtectedFiles(
    location: BoardLocation,
    guards: GoalProtectedFile[],
  ): Promise<string | null> {
    for (const guard of guards) {
      let currentSha: string | null = null;
      try {
        const file = await bb.sdk.files.read(locationArgs(location, guard.path));
        const encoding: "utf8" | "base64" = file.contentEncoding === "utf8" ? "utf8" : "base64";
        currentSha = sha256Bytes(contentBytes(file.content, encoding));
      } catch (error) {
        if (!isMissingFileError(error)) {
          return `Could not check protected path ${guard.path}: ${errorText(error)}`;
        }
      }
      if (currentSha === guard.sha256) continue;
      if (guard.sha256 === null) {
        try {
          await bb.sdk.files.remove(locationArgs(location, guard.path));
          return `Protected path ${guard.path} was created during the card; removed it because it did not exist when the plan was approved.`;
        } catch (error) {
          return `Protected path ${guard.path} was created during the card and could not be removed: ${errorText(error)}`;
        }
      }
      if (guard.content !== null && guard.contentEncoding !== null) {
        try {
          await bb.sdk.files.write({
            ...locationArgs(location, guard.path),
            content: guard.content,
            contentEncoding: guard.contentEncoding,
          });
          return `Protected path ${guard.path} was modified; restored its approved baseline. Workers must not edit protected paths.`;
        } catch (error) {
          return `Protected path ${guard.path} was modified and could not be restored: ${errorText(error)}`;
        }
      }
      return `Protected path ${guard.path} was modified (too large to restore automatically). Workers must not edit protected paths.`;
    }
    return null;
  }

  async function runHostCommand(
    location: BoardLocation,
    command: string,
    timeoutMs: number,
  ): Promise<{ exitCode: number; output: string }> {
    let hostId: string | undefined = location.hostId;
    if (hostId === undefined) {
      const cfg = await bb.sdk.system.config();
      if (cfg.primaryHostId === null || cfg.primaryHostId === undefined || cfg.primaryHostId === "") {
        throw new Error("No primary host is available to run verification commands.");
      }
      hostId = cfg.primaryHostId;
    }
    const session = await bb.sdk.terminals.create({
      cols: 200,
      rows: 50,
      scope: { kind: "host_path", hostId, cwd: location.rootPath },
      start: { mode: "command", command },
      title: `goal verify: ${command.slice(0, 48)}`,
    });
    try {
      let state = session;
      const deadline = Date.now() + timeoutMs;
      while (state.status === "starting" || state.status === "running") {
        if (Date.now() >= deadline) {
          throw new Error(`command timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        await delay(150);
        state = await bb.sdk.terminals.get({ terminalId: session.id });
      }
      const output = await bb.sdk.terminals.output({
        terminalId: session.id,
        tailBytes: 16384,
      });
      const text = output.chunks
        .map((chunk) => Buffer.from(chunk.dataBase64, "base64").toString("utf8"))
        .join("");
      if (state.status === "disconnected") {
        throw new Error(`terminal disconnected (${state.closeReason ?? "unknown reason"})`);
      }
      return { exitCode: state.exitCode ?? 1, output: text };
    } finally {
      try {
        await bb.sdk.terminals.close({ terminalId: session.id, mode: "force" });
      } catch {
        // Terminal may already be gone.
      }
    }
  }

  function checkEvidenceText(results: Array<{ command: string; exitCode: number; output: string }>): string {
    const lines = [`Goal verification passed (${results.length} check(s)):`];
    for (const result of results) {
      lines.push(`- \`${result.command}\` — exit ${result.exitCode}`);
      const tail = tailText(result.output, 500);
      if (tail !== "") {
        lines.push(`  ${tail.replace(/\n/g, "\n  ")}`);
      }
    }
    return lines.join("\n").slice(0, 4000);
  }

  const runnerBusy = new Set<string>();
  const runnerAgain = new Set<string>();

  async function startGoalCard(projectId: string, cardKey: string): Promise<void> {
    const prepared = await enqueue(async () => {
      const goal = goals[projectId];
      if (goal === undefined || goal.status !== "running" || goal.currentWorkerThreadId !== null) return null;
      const card = goal.cards.find((item) => item.key === cardKey && item.status === "pending");
      if (card === undefined) return null;
      const statusByKey = new Map(goal.cards.map((item) => [item.key, item.status]));
      if (!card.deps.every((dep) => statusByKey.get(dep) === "green")) return null;
      card.status = "running";
      goal.currentWorkerThreadId = `starting:${card.key}`;
      goal.updatedAt = Date.now();
      await persistGoals();
      await updateGoalBoard(goal, (board) => {
        const task = boardTaskObject(board, card.id);
        if (task === undefined) return;
        task.state = "doing";
        task.started = { at: TRAILING_ISO(new Date()), by: "agent" };
      });
      return {
        goalId: goal.id,
        objective: goal.objective,
        location: boardLocationOfGoal(goal),
        card: { ...card },
        protectedPaths: goal.packet?.protectedPaths ?? [],
        definitionOfDone: definitionOfDoneOf(goal.definitionOfDone),
      };
    });
    if (prepared === null) return;
    try {
      const thread = await spawnRole({
        stage: "worker",
        projectId,
        parentThreadId: null,
        prompt: await goalWorkerPrompt(prepared),
        title: `${prepared.card.id} ${prepared.card.title}`.slice(0, 120),
        extraMetadata: { orchestrateGoalId: prepared.goalId, orchestrateGoalCard: prepared.card.key },
        watchdog: false,
        allowInheritFallback: true,
      });
      const syncGoal = goals[projectId];
      let accepted = false;
      if (
        syncGoal !== undefined &&
        syncGoal.id === prepared.goalId &&
        syncGoal.status === "running" &&
        syncGoal.currentWorkerThreadId === `starting:${prepared.card.key}`
      ) {
        const syncCard = syncGoal.cards.find((item) => item.key === prepared.card.key);
        if (syncCard !== undefined && syncCard.status === "running") {
          syncCard.threadId = thread.threadId;
          syncGoal.currentWorkerThreadId = thread.threadId;
          syncGoal.updatedAt = Date.now();
          accepted = true;
        }
      }
      if (!accepted) {
        void bb.sdk.threads.stop({ threadId: thread.threadId }).catch(() => {});
        return;
      }
      await enqueue(async () => {
        const goal = goals[projectId];
        if (goal !== undefined && goal.id === prepared.goalId && goal.currentWorkerThreadId === thread.threadId) {
          await persistGoals();
        }
      });
    } catch (error) {
      const reason = `Could not spawn worker: ${errorText(error)}`;
      await enqueue(async () => {
        const goal = goals[projectId];
        if (goal === undefined || goal.id !== prepared.goalId) return;
        if (goal.currentWorkerThreadId !== `starting:${prepared.card.key}`) return;
        const card = goal.cards.find((item) => item.key === prepared.card.key);
        if (card === undefined) return;
        goal.currentWorkerThreadId = null;
        if (card.status === "running") {
          card.status = "blocked";
          card.threadId = null;
          card.lastError = reason;
          goal.updatedAt = Date.now();
          await updateGoalBoard(goal, (board) => {
            const task = boardTaskObject(board, card.id);
            if (task === undefined) return;
            task.state = "todo";
            delete task.started;
            addBoardTaskNote(task, `Goal blocked: ${reason}\n\nQuestion: Fix the role/environment, then click Retry blocked in the Goal bar.`);
          });
          await persistGoals();
        }
      });
      requestKick(projectId);
    }
  }

  async function handleGoalWorkerSettled(
    projectId: string,
    goalId: string,
    cardKey: string,
    threadId: string,
    event: PluginThreadSettledEvent,
  ): Promise<void> {
    const goal = goals[projectId];
    if (goal === undefined || goal.id !== goalId || goal.status !== "running") return;
    if (goal.currentWorkerThreadId !== threadId) return;
    const card = goal.cards.find((item) => item.key === cardKey && item.threadId === threadId);
    if (card === undefined || card.status !== "running") return;
    const location = boardLocationOfGoal(goal);

    // A dead worker cannot be retried in place; block the card and keep independent cards moving.
    if (event.outcome !== "completed") {
      const reason = `Worker thread ended with outcome ${event.outcome}.`;
      await enqueue(async () => {
        const current = goals[projectId];
        if (
          current === undefined ||
          current.id !== goalId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== threadId
        ) {
          return;
        }
        const currentCard = current.cards.find((item) => item.key === cardKey);
        if (currentCard === undefined || currentCard.status !== "running") return;
        current.currentWorkerThreadId = null;
        currentCard.status = "blocked";
        currentCard.threadId = null;
        currentCard.lastError = reason;
        current.updatedAt = Date.now();
        await updateGoalBoard(current, (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = "todo";
          delete task.started;
          addBoardTaskNote(
            task,
            `Goal blocked: ${reason}\n\nQuestion: Retry this card from the Goal bar after checking the worker role/environment.`,
          );
        });
        await persistGoals();
      });
      requestKick(projectId);
      return;
    }

    let failure: string | null = await guardProtectedFiles(location, goal.protectedFiles);
    const results: Array<{ command: string; exitCode: number; output: string }> = [];
    if (failure === null) {
      const seen = new Set<string>();
      const commands: string[] = [];
      for (const command of [
        card.doneWhen,
        ...goal.cards.filter((item) => item.status === "green").map((item) => item.doneWhen),
      ]) {
        if (seen.has(command)) continue;
        seen.add(command);
        commands.push(command);
      }
      for (const command of commands) {
        try {
          const result = await runHostCommand(location, command, GOAL_COMMAND_TIMEOUT_MS);
          results.push({ command, ...result });
          if (result.exitCode !== 0) {
            failure = `Command \`${command}\` exited ${result.exitCode}.\n${tailText(result.output, 1400)}`;
            break;
          }
        } catch (error) {
          failure = `Command \`${command}\` could not run: ${errorText(error)}`;
          break;
        }
      }
    }

    const applied = await enqueue(async () => {
      const current = goals[projectId];
      if (
        current === undefined ||
        current.id !== goalId ||
        current.status !== "running" ||
        current.currentWorkerThreadId !== threadId
      ) {
        return { kind: "discard" as const };
      }
      const currentCard = current.cards.find((item) => item.key === cardKey);
      if (currentCard === undefined || currentCard.status !== "running" || currentCard.threadId !== threadId) {
        return { kind: "discard" as const };
      }
      if (failure === null) {
        const evidence = checkEvidenceText(results);
        currentCard.status = "green";
        currentCard.lastError = null;
        currentCard.threadId = null;
        currentCard.evidence = evidence;
        current.currentWorkerThreadId = null;
        current.updatedAt = Date.now();
        await updateGoalBoard(current, (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = goalCardIsLeaf(current, currentCard.key) ? "review" : "done";
          addBoardTaskNote(task, evidence);
        });
        await persistGoals();
        return { kind: "green" as const };
      }
      currentCard.attempts += 1;
      currentCard.lastError = failure;
      current.updatedAt = Date.now();
      if (currentCard.attempts >= GOAL_MAX_FAILS) {
        currentCard.status = "blocked";
        currentCard.threadId = null;
        current.currentWorkerThreadId = null;
        const blockedText = `Goal blocked after ${currentCard.attempts} failed verification attempt(s):\n${failure}\n\nQuestion: Fix this card (or the plan), then click Retry blocked in the Goal bar.`;
        await updateGoalBoard(current, (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = "todo";
          delete task.started;
          addBoardTaskNote(task, blockedText);
        });
        await persistGoals();
        return { kind: "blocked" as const };
      }
      await persistGoals();
      return {
        kind: "retry" as const,
        attempts: currentCard.attempts,
        failure,
        title: currentCard.title,
      };
    });

    if (applied.kind === "green" || applied.kind === "blocked") {
      requestKick(projectId);
      return;
    }
    if (applied.kind === "discard") return;

    const retryPrompt = await goalRetryPrompt({
      cardId: cardKey,
      cardTitle: applied.title,
      attempt: applied.attempts,
      failure: applied.failure,
    });
    try {
      await sendText(threadId, retryPrompt);
      const stillOwned = await enqueue(async () => {
        const current = goals[projectId];
        const currentCard = current?.cards.find((item) => item.key === cardKey);
        return (
          current !== undefined &&
          current.id === goalId &&
          current.status === "running" &&
          current.currentWorkerThreadId === threadId &&
          currentCard !== undefined &&
          currentCard.status === "running" &&
          currentCard.threadId === threadId
        );
      });
      if (!stillOwned) {
        void bb.sdk.threads.stop({ threadId }).catch((error: unknown) => {
          bb.log.warn(`retry-send stop failed: ${errorText(error)}`);
        });
      }
    } catch (error) {
      const reason = `Could not resume worker thread: ${errorText(error)}`;
      await enqueue(async () => {
        const current = goals[projectId];
        if (
          current === undefined ||
          current.id !== goalId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== threadId
        ) {
          return;
        }
        const currentCard = current.cards.find((item) => item.key === cardKey);
        if (currentCard === undefined || currentCard.status !== "running") return;
        current.currentWorkerThreadId = null;
        currentCard.status = "blocked";
        currentCard.threadId = null;
        currentCard.lastError = reason;
        current.updatedAt = Date.now();
        await updateGoalBoard(current, (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = "todo";
          delete task.started;
          addBoardTaskNote(task, `Goal blocked: ${reason}\n\nThe previous verification failed:\n${applied.failure}`);
        });
        await persistGoals();
      });
      requestKick(projectId);
    }
  }

  async function finishGoal(projectId: string): Promise<void> {
    const goal = goals[projectId];
    if (goal === undefined || goal.status !== "running" || goal.currentWorkerThreadId !== null) return;
    const blockedCard = goal.cards.find((card) => card.status === "blocked");
    if (blockedCard !== undefined) {
      const final = await enqueue(async () => {
        const current = goals[projectId];
        if (current === undefined || current.id !== goal.id || current.status !== "running") return null;
        current.status = "blocked";
        current.error = `Card ${blockedCard.id} is blocked: ${blockedCard.lastError ?? "verification failed"}`;
        current.updatedAt = Date.now();
        await persistGoals();
        return current;
      });
      if (final !== null) notifyGoalOrigin(final, goalSummary(final));
      return;
    }
    if (!goal.cards.every((card) => card.status === "green")) {
      await enqueue(async () => {
        const current = goals[projectId];
        if (current === undefined || current.id !== goal.id || current.status !== "running") return;
        current.status = "blocked";
        current.error = "No runnable card: unresolved card dependencies.";
        current.updatedAt = Date.now();
        await persistGoals();
      });
      return;
    }

    const location = boardLocationOfGoal(goal);
    let failure: string | null = await guardProtectedFiles(location, goal.protectedFiles);
    if (failure === null) {
      for (const command of goal.finalChecks) {
        try {
          const result = await runHostCommand(location, command, GOAL_COMMAND_TIMEOUT_MS);
          if (result.exitCode !== 0) {
            failure = `Final check \`${command}\` exited ${result.exitCode}.\n${tailText(result.output, 1400)}`;
            break;
          }
        } catch (error) {
          failure = `Final check \`${command}\` could not run: ${errorText(error)}`;
          break;
        }
      }
    }
    const final = await enqueue(async () => {
      const current = goals[projectId];
      if (
        current === undefined ||
        current.id !== goal.id ||
        current.status !== "running" ||
        current.currentWorkerThreadId !== null
      ) {
        return null;
      }
      current.status = failure === null ? "complete" : "blocked";
      current.error = failure === null ? null : `Final check failed: ${failure}`;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    if (final !== null) notifyGoalOrigin(final, goalSummary(final));
  }

  async function kickGoal(projectId: string): Promise<void> {
    if (runnerBusy.has(projectId)) return;
    runnerBusy.add(projectId);
    try {
      while (true) {
        runnerAgain.delete(projectId);
        const goal = goals[projectId];
        if (goal === undefined || goal.status !== "running") return;
        if (goal.currentWorkerThreadId !== null) return;
        const next = goalReadyCard(goal);
        if (next === null) {
          await finishGoal(projectId);
          return;
        }
        await startGoalCard(projectId, next.key);
        if (!runnerAgain.has(projectId)) return;
      }
    } finally {
      runnerBusy.delete(projectId);
    }
  }

  function requestKick(projectId: string): void {
    runnerAgain.add(projectId);
    void kickGoal(projectId).catch((error: unknown) => {
      bb.log.error(`goal runner failed: ${errorText(error)}`);
    });
  }

  async function spawnGoalPlanner(goalId: string, projectId: string): Promise<void> {
    const goal = goals[projectId];
    if (goal === undefined || goal.id !== goalId || goal.status !== "planning") return;
    try {
      const thread = await spawnRole({
        stage: "plan",
        projectId,
        parentThreadId: null,
        prompt: await goalPlannerPrompt(goal),
        title: `Goal plan: ${goalShort(goal.objective, 48)}`,
        extraMetadata: { orchestrateGoalId: goal.id },
        watchdog: false,
        allowInheritFallback: true,
      });
      const syncGoal = goals[projectId];
      if (syncGoal === undefined || syncGoal.id !== goalId || syncGoal.status !== "planning") {
        void bb.sdk.threads.stop({ threadId: thread.threadId }).catch(() => {});
        return;
      }
      syncGoal.plannerThreadId = thread.threadId;
      syncGoal.updatedAt = Date.now();
      await enqueue(async () => {
        const current = goals[projectId];
        if (current !== undefined && current.id === goalId && current.plannerThreadId === thread.threadId) {
          await persistGoals();
        }
      });
    } catch (error) {
      const message = errorText(error);
      await enqueue(async () => {
        const current = goals[projectId];
        if (current === undefined || current.id !== goalId || current.status !== "planning") return;
        current.status = "failed";
        current.error = `Could not start the planner: ${message}`;
        current.updatedAt = Date.now();
        await persistGoals();
      });
      throw error;
    }
  }

  async function createGoal(args: {
    projectId: string;
    objective: string;
    doneWhen?: string;
    limits?: string;
    originThreadId?: string | null;
  }): Promise<GoalRecord> {
    const location = await boardLocation(args.projectId);
    let boardExists = true;
    try {
      await readBoardAt(location);
    } catch (error) {
      if (errorText(error).startsWith("No kanvas.json at ")) boardExists = false;
      else throw error;
    }
    if (!boardExists) await initKanvasAt(location);
    const objective = args.objective.trim();
    const doneWhen = (args.doneWhen ?? "").trim();
    const limits = (args.limits ?? "").trim();
    if (objective.length < 3 || objective.length > 600) {
      throw new PluginCliError("Goal objective must be 3..600 characters.", { code: "goal_invalid_argument" });
    }
    if (doneWhen.length > 1000) {
      throw new PluginCliError("Goal done-when must be at most 1000 characters.", { code: "goal_invalid_argument" });
    }
    if (limits.length > 1000) {
      throw new PluginCliError("Goal constraints must be at most 1000 characters.", { code: "goal_invalid_argument" });
    }
    const definitionOfDone = (await sharedDefinitionOfDone()).text;
    const goal = await enqueue(async () => {
      const existing = goals[args.projectId];
      if (existing !== undefined && !goalIsTerminal(existing.status)) {
        throw new PluginCliError(
          `A goal is already ${existing.status} for this project. Finish or stop it before starting another.`,
          { code: "goal_active" },
        );
      }
      const created: GoalRecord = {
        id: `goal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        projectId: args.projectId,
        location: goalLocationOf(location),
        objective,
        doneWhen,
        limits,
        definitionOfDone,
        status: "planning",
        error: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        originThreadId: args.originThreadId ?? null,
        plannerThreadId: null,
        plannerFeedback: null,
        packet: null,
        planMarkdown: null,
        cards: [],
        protectedFiles: [],
        finalChecks: [],
        currentWorkerThreadId: null,
      };
      goals[args.projectId] = created;
      await persistGoals();
      return created;
    });
    await spawnGoalPlanner(goal.id, goal.projectId);
    return requireGoal(args.projectId);
  }

  async function approveGoal(projectId: string): Promise<GoalRecord> {
    const goal = await enqueue(async () => {
      const current = requireGoal(projectId);
      if (current.status !== "awaiting_approval" || current.packet === null) {
        throw new PluginCliError(`Goal is ${current.status}, not awaiting plan approval.`, {
          code: "goal_not_awaiting_approval",
        });
      }
      const location = boardLocationOfGoal(current);
      assertProtectedPathsAllowed(location, current.packet.protectedPaths);
      const protectedFiles = await snapshotProtectedFiles(location, current.packet.protectedPaths);
      let cards: GoalCardState[] = [];
      await mutateGoalBoard(location, (board) => {
        cards = materializeGoalCards(board, {
          objective: current.objective,
          packet: current.packet as GoalPacket,
        });
      });
      current.cards = cards;
      current.protectedFiles = protectedFiles;
      current.finalChecks = finalChecksFor(current.doneWhen, current.packet);
      current.status = "running";
      current.error = null;
      current.plannerFeedback = null;
      current.currentWorkerThreadId = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    requestKick(projectId);
    return requireGoal(projectId);
  }

  async function requestGoalChanges(projectId: string, comment: string): Promise<GoalRecord> {
    const trimmed = comment.trim();
    if (trimmed.length === 0 || trimmed.length > 2000) {
      throw new PluginCliError("Request changes needs a comment of 1..2000 characters.", {
        code: "goal_invalid_argument",
      });
    }
    const result = await enqueue(async () => {
      const current = requireGoal(projectId);
      if (current.status !== "awaiting_approval") {
        throw new PluginCliError(`Goal is ${current.status}, not awaiting plan approval.`, {
          code: "goal_not_awaiting_approval",
        });
      }
      const oldPlanner = current.plannerThreadId;
      current.status = "planning";
      current.plannerThreadId = null;
      current.plannerFeedback = trimmed;
      current.packet = null;
      current.error = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return { goalId: current.id, projectId: current.projectId, oldPlanner };
    });
    if (result.oldPlanner !== null) {
      const oldPlanner = result.oldPlanner;
      void bb.sdk.threads.stop({ threadId: oldPlanner }).catch((error: unknown) => {
        bb.log.warn(`old planner stop failed: ${errorText(error)}`);
      });
    }
    await spawnGoalPlanner(result.goalId, result.projectId);
    return requireGoal(projectId);
  }

  async function resetGoalCardBoard(goal: GoalRecord, cardId: string): Promise<void> {
    await updateGoalBoard(goal, (board) => {
      const task = boardTaskObject(board, cardId);
      if (task === undefined) return;
      task.state = "todo";
      delete task.started;
    });
  }

  async function pauseGoal(projectId: string): Promise<GoalRecord> {
    const threadToStop: { threadId: string | null } = { threadId: null };
    const paused = await enqueue(async () => {
      const current = requireGoal(projectId);
      if (current.status === "paused") return current;
      if (current.status !== "running") {
        throw new PluginCliError(`Goal is ${current.status}, not running.`, {
          code: "goal_not_running",
        });
      }
      const card = current.cards.find((item) => item.status === "running");
      if (card !== undefined) {
        if (card.threadId !== null) threadToStop.threadId = card.threadId;
        card.status = "pending";
        card.threadId = null;
        await resetGoalCardBoard(current, card.id);
      }
      current.currentWorkerThreadId = null;
      current.status = "paused";
      current.error = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    if (threadToStop.threadId !== null) {
      const threadId = threadToStop.threadId;
      void bb.sdk.threads.stop({ threadId }).catch((error: unknown) => {
        bb.log.warn(`goal pause stop failed: ${errorText(error)}`);
      });
    }
    return paused;
  }

  async function resumeGoal(projectId: string): Promise<GoalRecord> {
    const resumed = await enqueue(async () => {
      const current = requireGoal(projectId);
      if (current.status === "running") return current;
      if (current.status !== "paused") {
        throw new PluginCliError(`Goal is ${current.status}, not paused.`, {
          code: "goal_not_paused",
        });
      }
      current.status = "running";
      current.error = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    requestKick(projectId);
    return resumed;
  }

  async function stopGoal(projectId: string): Promise<GoalRecord> {
    const threadsToStop: string[] = [];
    const stopped = await enqueue(async () => {
      const current = requireGoal(projectId);
      if (current.status === "cancelled") return current;
      if (goalIsTerminal(current.status)) {
        throw new PluginCliError(`Goal is already ${current.status}.`, {
          code: "goal_terminal",
        });
      }
      const card = current.cards.find((item) => item.status === "running");
      if (card !== undefined) {
        if (card.threadId !== null) threadsToStop.push(card.threadId);
        card.status = "pending";
        card.threadId = null;
        await resetGoalCardBoard(current, card.id);
      }
      if (current.plannerThreadId !== null) threadsToStop.push(current.plannerThreadId);
      current.currentWorkerThreadId = null;
      current.plannerThreadId = null;
      current.status = "cancelled";
      current.error = "Stopped by the human.";
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    for (const threadId of threadsToStop) {
      void bb.sdk.threads.stop({ threadId }).catch((error: unknown) => {
        bb.log.warn(`goal stop failed: ${errorText(error)}`);
      });
    }
    return stopped;
  }

  async function retryBlockedGoal(projectId: string): Promise<GoalRecord> {
    const retried = await enqueue(async () => {
      const current = requireGoal(projectId);
      if (current.status !== "blocked") {
        throw new PluginCliError(`Goal is ${current.status}, not blocked.`, {
          code: "goal_not_blocked",
        });
      }
      for (const card of current.cards) {
        if (card.status !== "blocked") continue;
        card.status = "pending";
        card.attempts = 0;
        card.lastError = null;
        card.threadId = null;
        card.evidence = null;
        await resetGoalCardBoard(current, card.id);
      }
      current.status = "running";
      current.error = null;
      current.currentWorkerThreadId = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    requestKick(projectId);
    return retried;
  }

  async function clearGoal(projectId: string): Promise<boolean> {
    return enqueue(async () => {
      const current = goals[projectId];
      if (current === undefined) return false;
      if (!goalIsTerminal(current.status) && current.status !== "cancelled") {
        throw new PluginCliError(`Goal is ${current.status}; stop it before clearing.`, {
          code: "goal_active",
        });
      }
      delete goals[projectId];
      await persistGoals();
      return true;
    });
  }

  async function saveGoalPacket(raw: {
    goalId: string;
    notes?: string;
    cards: GoalCardSpec[];
    protectedPaths?: string[];
    verifyDone?: string[];
  }, threadId: string | null): Promise<GoalRecord> {
    if (threadId === null) throw new Error("A goal plan packet must be submitted from a thread.");
    let packet: GoalPacket;
    try {
      packet = normalizeGoalPacket({
        notes: raw.notes ?? "",
        cards: raw.cards,
        protectedPaths: raw.protectedPaths ?? [],
        verifyDone: raw.verifyDone ?? [],
      });
    } catch (error) {
      throw new Error(`Goal packet rejected: ${errorText(error)}`);
    }
    return enqueue(async () => {
      const current = goalById(raw.goalId);
      if (current === undefined) {
        throw new Error(`Goal ${raw.goalId} was not found.`);
      }
      if (current.status !== "planning") {
        throw new Error(`Goal is ${current.status}; only a goal in planning accepts a plan packet.`);
      }
      if (current.plannerThreadId !== threadId) {
        throw new Error("Only this goal's current planner thread can submit its plan packet.");
      }
      current.packet = packet;
      current.planMarkdown = buildPlanMarkdown({
        objective: current.objective,
        doneWhen: current.doneWhen,
        limits: current.limits,
        definitionOfDone: current.definitionOfDone,
        packet,
      });
      current.status = "awaiting_approval";
      current.error = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
  }

  async function handleGoalSettled(event: PluginThreadSettledEvent): Promise<boolean> {
    const threadId = event.thread.id;
    const goal = Object.values(goals).find(
      (item) => item.plannerThreadId === threadId || item.currentWorkerThreadId === threadId,
    );
    if (goal === undefined) return false;
    if (goal.plannerThreadId === threadId) {
      await enqueue(async () => {
        const current = goals[goal.projectId];
        if (current === undefined || current.id !== goal.id || current.plannerThreadId !== threadId) return;
        if (current.status !== "planning") return;
        if (event.outcome === "completed" && current.packet !== null) return;
        current.status = "failed";
        current.error =
          event.outcome === "completed"
            ? "Planner finished without submitting a goal plan (orchestrate_goal_packet)."
            : `Planner thread ended (${event.outcome}).`;
        current.updatedAt = Date.now();
        await persistGoals();
      });
      return true;
    }
    if (goal.status === "running" && goal.currentWorkerThreadId === threadId) {
      const card = goal.cards.find((item) => item.threadId === threadId && item.status === "running");
      if (card !== undefined) {
        await handleGoalWorkerSettled(goal.projectId, goal.id, card.key, threadId, event);
      }
    }
    return true;
  }

  // ---- spawn a role thread ---------------------------------------------
  type SpawnResult = {
    threadId: string;
    role: string;
    providerId: string;
    model: string;
    reasoningLevel: string;
    parentThreadId: string | null;
  };

  async function spawnRole(args: {
    roleName?: string;
    stage?: string;
    prompt: string;
    title?: string;
    projectId: string;
    parentThreadId: string | null;
    extraMetadata?: Record<string, string>;
    watchdog?: boolean;
    allowInheritFallback?: boolean;
  }): Promise<SpawnResult> {
    const role = roleForSpawn(args.roleName, args.stage);
    const prompt =
      role.instructions !== "" ? `${role.instructions}\n\n${args.prompt}` : args.prompt;
    let tuple: Awaited<ReturnType<typeof resolveRoleTuple>>;
    try {
      tuple = await resolveRoleTuple(role, args.parentThreadId);
    } catch (error) {
      if (args.allowInheritFallback === true && role.inherit === true) {
        const fallback = await defaultTuple();
        if (fallback.model === "") throw error;
        tuple = {
          providerId: fallback.providerId,
          model: fallback.model,
          reasoningLevel: fallback.reasoningLevel,
        };
      } else {
        throw error;
      }
    }
    const { providerId, model, reasoningLevel } = tuple;
    const thread = await bb.sdk.threads.spawn({
      projectId: args.projectId,
      environment: { type: "project-default" },
      providerId,
      model,
      reasoningLevel,
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        reasoningLevel: "explicit",
      },
      prompt,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.parentThreadId !== null
        ? { parentThreadId: args.parentThreadId, parentNotifications: "auto" as const }
        : {}),
      pluginMetadata: { orchestrateRole: role.name, ...args.extraMetadata },
    });
    const threadId = thread.id;
    if (args.watchdog !== false) {
      // Register synchronously, before any await: the child's turn may settle
      // before our next line resumes.
      registerWatch(threadId, role.name, args.parentThreadId, args.title ?? null);
      await enqueue(persistWatchState);
    }
    return {
      threadId,
      role: role.name,
      providerId,
      model,
      reasoningLevel,
      parentThreadId: args.parentThreadId,
    };
  }

  // ---- RPC (the settings/app UI) ---------------------------------------
  bb.rpc.register(rpcContract, {
    config_get: async () => ({
      values: configView(),
      defaults: { ...CONFIG_DEFAULTS },
      apiKeySet: apiKeySet(),
    }),
    config_save: async ({ values, apiKey }) => saveConfig(values, apiKey),
    config_reset: async (args) => resetConfig(args),
    roles_list: async () => ({ roles: await readRoles() }),
    roles_save: async ({ roles: next }) => ({ roles: await saveRoles(next) }),
    roles_defaults: () => defaultTuple(),
    stages_list: async () => ({ bindings: listStageBindings() }),
    stages_save: async ({ bindings }) => ({ bindings: await saveStageBindings(bindings) }),
    watch_list: async () => {
      const cfg = await getConfig();
      const maxAttempts = maxAttemptsOf(cfg.maxResumeAttempts);
      return {
        watched: Object.values(watched).map((entry) => ({
          threadId: entry.threadId,
          role: entry.role,
          parentThreadId: entry.parentThreadId,
          title: entry.title,
          attempts: entry.attempts,
          maxAttempts,
        })),
        orchestrators: Object.values(orchestrators).map((entry) => ({
          threadId: entry.threadId,
          attempts: entry.attempts,
          maxAttempts,
        })),
      };
    },
    orchestrate_config: async () => {
      const cfg = await getConfig();
      return {
        watchdogEnabled: cfg.watchdogEnabled,
        maxResumeAttempts: maxAttemptsOf(cfg.maxResumeAttempts),
      };
    },
    decision_config: async () => decisionConfigView(),
    decision_invocation: async ({ text }) => runDecision("invocation", text),
    decision_goal: async ({ objective, doneWhen, limits }) => {
      const parts: string[] = [];
      if (doneWhen !== undefined && doneWhen.trim() !== "") {
        parts.push(`Final verification command: ${doneWhen.trim()}`);
      }
      if (limits !== undefined && limits.trim() !== "") {
        parts.push(`Constraints / non-goals: ${limits.trim()}`);
      }
      return runDecision("goal", objective, parts.join("\n"));
    },
    decision_goal_plan: async ({ plan }) => runDecision("goal-plan", plan),
    decision_check: async () => checkDecisionModel(),
    watch_clear: async () => {
      return enqueue(async () => {
        const cleared = Object.keys(watched).length + Object.keys(orchestrators).length;
        watched = {};
        orchestrators = {};
        await persistWatchState();
        return { cleared };
      });
    },
    definition_of_done: async () => sharedDefinitionOfDone(),
    thread_topology_get: async ({ threadId }) => readThreadTopology(threadId),
    thread_topology_set: async ({ threadId, lane, notify }) =>
      setThreadTopology(threadId, lane, notify === true),
    kanvas_projects: async () => ({
      projects: (await bb.sdk.projects.list({ includePersonal: false })).map(({ id, name }) => ({
        id,
        name,
      })),
    }),
    kanvas_todo: async ({ projectId }) => {
      const location = await boardLocation(projectId);
      let board: ReturnType<typeof parseBoard>;
      try {
        ({ board } = await readBoardAt(location));
      } catch (error) {
        if (!errorText(error).startsWith("No kanvas.json at ")) throw error;
        return { initialized: false, boardPath: location.path, tasks: [] };
      }
      return {
        initialized: true,
        boardPath: location.path,
        tasks: kanvasReadyTasks(board).map((task) => ({
          id: task.id,
          title: task.title,
          ...(task.group === undefined ? {} : { group: task.group }),
        })),
      };
    },
    kanvas_init: async ({ projectId }) => initKanvasAt(await boardLocation(projectId)),
    kanvas_run_card: async ({ taskId, projectId }) => {
      const location = await boardLocation(projectId);
      const { board } = await readBoardAt(location);
      const wanted = taskId.toLowerCase();
      const task = boardTasks(board).find((item) => item.id.toLowerCase() === wanted);
      if (task === undefined) throw new Error(`Kanvas card ${taskId} was not found in ${location.path}.`);
      if (task.state !== "todo") {
        throw new Error(`Kanvas card ${task.id} is ${task.state}, not todo — refusing to spawn.`);
      }
      const unmet = kanvasUnmetDeps(board, task);
      if (unmet.length > 0) {
        throw new Error(
          `Kanvas card ${task.id} is blocked by unfinished dependencies (${unmet.join(", ")}) — refusing to spawn.`,
        );
      }
      const key = `${location.hostId ?? ""}|${location.path}:${task.id}`;
      const existing = spawnedCards.get(key);
      if (existing !== undefined) {
        throw new Error(`Kanvas card ${task.id} already has thread ${existing} — refusing to spawn a second one.`);
      }
      const title = `${task.id} ${task.title}`.slice(0, 120);
      const script = join(location.rootPath, ".agents/skills/kanvas/kanvas.py");
      const kanvas = `python3 ${script} -b ${location.path}`;
      const prompt = await kanvasCardPrompt({ task, location, script, kanvas });
      const thread = await spawnRole({
        stage: "worker",
        projectId,
        parentThreadId: null,
        prompt,
        title,
        extraMetadata: { kanvasCardId: task.id },
      });
      spawnedCards.set(key, thread.threadId);
      return { threadId: thread.threadId, title };
    },
    goal_get: async ({ projectId }) => {
      const goal = goals[projectId];
      return { goal: goal === undefined ? null : goalView(goal) };
    },
    goal_create: async ({ projectId, objective, doneWhen, limits }) => ({
      goal: goalView(
        await createGoal({
          projectId,
          objective,
          ...(doneWhen === undefined ? {} : { doneWhen }),
          ...(limits === undefined ? {} : { limits }),
          originThreadId: null,
        }),
      ),
    }),
    goal_approve: async ({ projectId }) => ({ goal: goalView(await approveGoal(projectId)) }),
    goal_request_changes: async ({ projectId, comment }) => ({
      goal: goalView(await requestGoalChanges(projectId, comment)),
    }),
    goal_pause: async ({ projectId }) => ({ goal: goalView(await pauseGoal(projectId)) }),
    goal_resume: async ({ projectId }) => ({ goal: goalView(await resumeGoal(projectId)) }),
    goal_stop: async ({ projectId }) => ({ goal: goalView(await stopGoal(projectId)) }),
    goal_retry_blocked: async ({ projectId }) => ({ goal: goalView(await retryBlockedGoal(projectId)) }),
    goal_clear: async ({ projectId }) => ({ cleared: await clearGoal(projectId) }),
  });

  // ---- agent tools ------------------------------------------------------
  bb.agents.registerTool({
    name: "orchestrate_roles",
    description:
      "List the roles configured in the Orchestrate plugin (name, provider, model, reasoning level, instructions).",
    presentation: {
      label: { pending: "Reading orchestration roles", completed: "Read orchestration roles" },
    },
    parameters: z.object({}),
    async execute() {
      const list = await readRoles();
      if (list.length === 0) return "No orchestration roles configured.";
      return list.map(formatRole).join("\n");
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_stage",
    description:
      "Resolve the role bound to an orchestration stage (shape, plan, plan-review, interface, worker, review, verify or custom) and return its provider/model/reasoning/instructions. Use the tuple for workflow scripts, or pass the stage name to orchestrate_spawn.",
    presentation: {
      label: { pending: "Resolving stage role", completed: "Resolved stage role" },
    },
    parameters: z.object({ stage: z.string().min(1) }),
    async execute({ stage }, context) {
      const role = roleForSpawn(undefined, stage);
      const tuple = await resolveRoleTuple(role, context.threadId ?? null);
      return JSON.stringify({
        stage,
        role: role.name,
        inherit: role.inherit === true,
        providerId: tuple.providerId,
        model: tuple.model,
        reasoningLevel: tuple.reasoningLevel,
        instructions: role.instructions,
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_spawn",
    description:
      "Spawn a child thread from a configured orchestration role (or the role bound to an orchestration stage), using that role's provider/model/reasoning level, and register it with the silent-turn watchdog.",
    instructions:
      "Prefer orchestrate_spawn over raw `bb thread spawn --provider/--model/--reasoning-level` when the Orchestrate plugin has a matching role or stage binding: the model tuple comes from the user's configuration.",
    presentation: {
      label: { pending: "Spawning orchestrated worker", completed: "Spawned orchestrated worker" },
    },
    parameters: z.object({
      role: z.string().min(1).optional(),
      stage: z.string().min(1).optional(),
      prompt: z.string().min(1),
      title: z.string().optional(),
      projectId: z.string().optional(),
    }),
    async execute({ role, stage, prompt, title, projectId }, context) {
      const result = await spawnRole({
        roleName: role,
        stage,
        prompt,
        title,
        projectId: projectId ?? context.projectId,
        parentThreadId: context.threadId,
      });
      return JSON.stringify(result);
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_goal",
    description:
      "Start an Orchestrate Goal for the project: spawns a planner thread that decomposes the objective into verified Kanvas cards. The plan awaits human approval before the goal runner executes cards.",
    presentation: {
      label: { pending: "Starting orchestration goal", completed: "Started orchestration goal" },
    },
    parameters: z.object({
      objective: z.string().trim().min(3).max(600),
      doneWhen: z.string().trim().max(1000).optional(),
      limits: z.string().trim().max(1000).optional(),
      projectId: z.string().optional(),
    }),
    async execute({ objective, doneWhen, limits, projectId }, context) {
      const goal = await createGoal({
        projectId: projectId ?? context.projectId,
        objective,
        ...(doneWhen === undefined ? {} : { doneWhen }),
        ...(limits === undefined ? {} : { limits }),
        originThreadId: context.threadId ?? null,
      });
      return JSON.stringify({ goal: goalView(goal) });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_goal_packet",
    description:
      "Submit the plan packet for an Orchestrate Goal you are planning. The packet becomes the plan shown to the human for approval and then the Kanvas cards executed by the goal runner. Only the goal's current planner thread may call this.",
    presentation: {
      label: { pending: "Submitting goal plan packet", completed: "Submitted goal plan packet" },
    },
    parameters: z.object({
      goalId: z.string().min(1),
      notes: z.string().trim().max(4000).optional(),
      cards: z.array(goalCardSpecSchema).min(1).max(40),
      protectedPaths: z.array(z.string().max(300)).max(60).optional(),
      verifyDone: z.array(z.string().trim().min(1).max(1000)).max(20).optional(),
    }),
    async execute(input, context) {
      const goal = await saveGoalPacket(input, context.threadId ?? null);
      return JSON.stringify({
        saved: true,
        message: `Goal plan saved for "${goalShort(goal.objective, 60)}" — awaiting human approval in the Orchestrate Goal bar.`,
        goal: goalView(goal),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_watch",
    description:
      "List the threads currently tracked by the Orchestrate watchdog (children and orchestrators) with their resume attempt counts.",
    presentation: {
      label: { pending: "Listing watched threads", completed: "Listed watched threads" },
    },
    parameters: z.object({}),
    async execute() {
      const children = Object.values(watched);
      const parents = Object.values(orchestrators);
      if (children.length === 0 && parents.length === 0) return "No watched threads.";
      const lines = [
        ...children.map(
          (entry) =>
            `child ${entry.threadId} role=${entry.role} attempts=${entry.attempts} parent=${entry.parentThreadId ?? "-"}`,
        ),
        ...parents.map(
          (entry) => `orchestrator ${entry.threadId} attempts=${entry.attempts}`,
        ),
      ];
      return lines.join("\n");
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_decide",
    description:
      "Ask the optional configured System One decision model for an advisory classification. Kinds: invocation (orchestrate vs direct for a user request), preflight (direct vs lite vs full orchestrate), plan-review (whether a fresh independent plan review is warranted beyond deterministic lint), goal (goal vs orchestrate vs direct), goal-plan (looks_ready vs needs_attention for a goal card plan). Advisory only: deterministic rules, hard triggers and human choices always win. If status is error (including setup), continue without the decision model and follow the deterministic rules.",
    presentation: { label: { pending: "Asking the decision model", completed: "Decision model answered" } },
    parameters: z.object({
      kind: decisionKindSchema,
      subject: z.string().trim().min(1).max(6000),
      context: z.string().trim().max(4000).optional(),
    }),
    async execute({ kind, subject, context }) {
      const result = await runDecision(kind, subject, context ?? "");
      if (result.status === "ok") {
        return JSON.stringify({
          ...result,
          advisory: true,
          note: "Advisory only: deterministic rules, hard triggers and human choices still win.",
        });
      }
      const copy = decisionErrorCopy(result.error);
      return JSON.stringify({ ...result, hint: copy.hint });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_dod",
    description:
      "Return the shared Definition of Done configured in Orchestrate settings. Use it as the baseline for every /orchestrate task alongside the task-specific acceptance criteria; do not replace it.",
    presentation: { label: { pending: "Reading shared Definition of Done", completed: "Read shared Definition of Done" } },
    parameters: z.object({}),
    async execute() {
      return (await sharedDefinitionOfDone()).text;
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_topology",
    description:
      "Set this thread's Orchestrate topology badge so the human sees which lane is running (direct, lite or full) in the thread header. Advisory to the human; changing it from the UI notifies the orchestrator.",
    presentation: { label: { pending: "Setting topology badge", completed: "Topology badge set" } },
    parameters: z.object({ lane: topologyLaneSchema }),
    async execute({ lane }, context) {
      if (context.threadId === undefined) {
        throw new Error("orchestrate_topology must run inside a thread.");
      }
      return JSON.stringify(await setThreadTopology(context.threadId, lane, false));
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_plan_review",
    description:
      "Ask the human to review a plan (Markdown, Mermaid allowed) before implementing it. Present the final plan, then wait for the verdict: approved, or changes_requested with inline annotations. After addressing feedback, call orchestrate_plan_review again with the revised plan.",
    presentation: { label: { pending: "Waiting for plan review", completed: "Plan reviewed" } },
    parameters: planArgsSchema,
    async execute({ plan, title }, ctx) {
      const result = await askPlanReview(
        { plan, ...(title === undefined ? {} : { title }) },
        ctx.threadId,
        ctx.signal,
      );
      if (result.outcome === "cancelled") {
        return {
          content: [
            {
              type: "text",
              text: `Plan review ended without a verdict (${result.reason}). Do not implement the plan until the human approves it.`,
            },
          ],
          isError: true,
        };
      }
      const review = reviewSchema.safeParse(result.value);
      if (!review.success) {
        throw new Error(`The review form submitted a value outside the contract: ${review.error.message}`);
      }
      const { verdict, annotations, comment } = review.data;
      if (verdict === "approved") {
        return annotations.length === 0
          ? "Plan approved by the human. Proceed with implementation."
          : `Plan approved by the human. Proceed with implementation.\n\nNotes recorded while approving:\n${formatAnnotations(annotations)}`;
      }
      const parts = [
        "Plan NOT approved. Address every point below, then present the revised plan with orchestrate_plan_review again.",
      ];
      if (annotations.length > 0) {
        parts.push(`Annotations (quoted text -> requested change):\n${formatAnnotations(annotations)}`);
      }
      if (comment !== undefined) parts.push(`General comment: ${comment}`);
      return parts.join("\n\n");
    },
  });

  // ---- CLI --------------------------------------------------------------
  const jsonOption = {
    json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
  };
  bb.cli.register(
    defineCli({
      name: "orchestrate",
      summary: "Roles, stage bindings, watchdog, plan review, verified goals and Kanvas board",
      commands: {
        roles: cliCommand({
          summary: "List configured roles",
          options: { ...jsonOption },
          async run(input) {
            const list = await readRoles();
            const text =
              list.length === 0
                ? "No roles."
                : list.map(formatRole).join("\n");
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(list) : text };
          },
        }),
        stages: cliCommand({
          summary: "List orchestration stages and the role bound to each",
          options: { ...jsonOption },
          async run(input, context) {
            const described = [];
            for (const binding of listStageBindings()) {
              const role =
                binding.role === ""
                  ? undefined
                  : roles.find((candidate) => candidate.name === binding.role);
              let tuple = { providerId: "", model: "", reasoningLevel: "" };
              if (role !== undefined) {
                try {
                  tuple = await resolveRoleTuple(role, context.threadId ?? null);
                } catch {
                  // inherit roles cannot resolve without a parent thread
                }
              }
              described.push({
                stage: binding.stage,
                role: binding.role,
                inherit: role?.inherit === true,
                providerId: tuple.providerId,
                model: tuple.model,
                reasoningLevel: tuple.reasoningLevel,
                instructions: role?.instructions ?? "",
              });
            }
            const text = described
              .map((stage) =>
                stage.role === ""
                  ? `${stage.stage} -> (unbound)`
                  : `${stage.stage} -> ${stage.role} ${stage.inherit ? "inherit" : `${stage.providerId}/${stage.model} reasoning=${stage.reasoningLevel}`}`,
              )
              .join("\n");
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(described) : text };
          },
        }),
        "stage-set": cliCommand({
          summary: "Bind a stage to a role (role '-' or 'none' unbinds it)",
          positionals: [
            { name: "stage", description: "Stage name", required: true },
            { name: "role", description: "Role name, or none", required: true },
          ],
          options: { ...jsonOption },
          async run(input) {
            const stage = input.positionals.stage;
            const wanted = input.positionals.role;
            const role = wanted === "none" || wanted === "-" ? "" : wanted;
            const next = listStageBindings()
              .filter((binding) => binding.stage !== stage)
              .concat([{ stage, role }]);
            const bindings = await saveStageBindings(next);
            const bound = bindings.find((binding) => binding.stage === stage);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(bound ?? { stage, role: "" })
                : bound?.role === ""
                  ? `${stage} -> (unbound)`
                  : `${stage} -> ${bound?.role}`,
            };
          },
        }),
        "role-set": cliCommand({
          summary: "Create or update a role (provider, model, reasoning, optional instructions)",
          positionals: [{ name: "name", description: "Role name", required: true }],
          options: {
            provider: { type: "string", description: "Provider id, e.g. pi" },
            model: { type: "string", description: "Model id" },
            reasoning: { type: "string", description: "Reasoning level" },
            inherit: {
              type: "boolean",
              description:
                "Use the spawning thread's provider/model/reasoning instead of a fixed tuple",
            },
            instructions: {
              type: "string",
              description: "Extra instructions prepended to every prompt for this role",
            },
            ...jsonOption,
          },
          async run(input) {
            const role = await setRole({
              name: input.positionals.name,
              providerId: input.options.provider ?? "",
              model: input.options.model ?? "",
              reasoningLevel: input.options.reasoning ?? "",
              instructions: input.options.instructions ?? "",
              inherit: input.options.inherit === true,
            });
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(role) : `Role ${formatRole(role)}`,
            };
          },
        }),
        "role-remove": cliCommand({
          summary: "Remove a role",
          positionals: [{ name: "name", description: "Role name", required: true }],
          options: { ...jsonOption },
          async run(input) {
            const removed = await removeRole(input.positionals.name);
            if (!removed) {
              throw new PluginCliError(`No role named "${input.positionals.name}"`, {
                code: "role_not_found",
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ removed: true, name: input.positionals.name })
                : `Removed role ${input.positionals.name}`,
            };
          },
        }),
        spawn: cliCommand({
          summary: "Spawn a child thread using a configured role or a bound stage",
          positionals: [{ name: "role", description: "Role name", required: false }],
          options: {
            stage: { type: "string", description: "Bound stage name (instead of a role positional)" },
            prompt: { type: "string", required: true, description: "Prompt for the new thread" },
            title: { type: "string", description: "Thread title" },
            project: {
              type: "string",
              description: "Project id (defaults to the invoker's project)",
            },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", {
                code: "project_required",
                hint: "Run from a project thread or pass --project <id>.",
              });
            }
            const roleName = input.positionals.role;
            const stage = input.options.stage;
            if ((roleName === undefined) === (stage === undefined)) {
              throw new PluginCliError("Pass either a role positional or --stage", {
                code: "role_required",
                hint: "Example: bb orchestrate spawn worker --prompt ... | bb orchestrate spawn --stage worker --prompt ...",
              });
            }
            const result = await spawnRole({
              roleName,
              stage,
              prompt: input.options.prompt,
              title: input.options.title,
              projectId,
              parentThreadId: context.threadId ?? null,
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `Spawned ${result.threadId} as ${result.role} (${result.providerId}/${result.model}, reasoning ${result.reasoningLevel})`,
            };
          },
        }),
        watch: cliCommand({
          summary: "List watched threads",
          options: { ...jsonOption },
          async run(input) {
            const children = Object.values(watched);
            const parents = Object.values(orchestrators);
            const text =
              children.length === 0 && parents.length === 0
                ? "No watched threads."
                : [
                    ...children.map(
                      (entry) =>
                        `child ${entry.threadId}  role=${entry.role}  attempts=${entry.attempts}  parent=${entry.parentThreadId ?? "-"}`,
                    ),
                    ...parents.map(
                      (entry) => `orchestrator ${entry.threadId}  attempts=${entry.attempts}`,
                    ),
                  ].join("\n");
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ watched: children, orchestrators: parents })
                : text,
            };
          },
        }),
        "watch-clear": cliCommand({
          summary: "Stop watching every tracked thread",
          options: { ...jsonOption },
          async run(input) {
            const count = await enqueue(async () => {
              const cleared = Object.keys(watched).length + Object.keys(orchestrators).length;
              watched = {};
              orchestrators = {};
              await persistWatchState();
              return cleared;
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ cleared: count })
                : `Cleared ${count} watch record(s)`,
            };
          },
        }),
        prompts: cliCommand({
          summary: "Print the effective workflow prompts as JSON (used by the /orchestrate workflows)",
          options: { ...jsonOption },
          async run(input) {
            const overrides = workflowPromptOverrides();
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(overrides)
                : Object.entries(overrides)
                    .map(([key, value]) => `${key}: ${value.length} chars`)
                    .join("\n"),
            };
          },
        }),
        dod: cliCommand({
          summary: "Print the shared Definition of Done used by goals, Kanvas cards and /orchestrate",
          options: { ...jsonOption },
          async run(input) {
            const dod = await sharedDefinitionOfDone();
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(dod) : dod.text,
            };
          },
        }),
        topology: cliCommand({
          summary: "Read or set this thread's Orchestrate topology badge (direct, lite or full)",
          positionals: [
            {
              name: "lane",
              description: "direct, lite or full (omit to read the current lane)",
              required: false,
            },
          ],
          options: { ...jsonOption },
          async run(input, context) {
            if (context.threadId === undefined) {
              throw new PluginCliError("Topology belongs to a thread; run this inside a thread.", {
                code: "thread_required",
                hint: "Run this from the thread that is orchestrating the task.",
              });
            }
            const rawLane = input.positionals.lane;
            if (rawLane === undefined) {
              const current = await readThreadTopology(context.threadId);
              return {
                exitCode: 0,
                stdout: input.options.json ? JSON.stringify(current) : current.lane ?? "No topology set.",
              };
            }
            const parsed = topologyLaneSchema.safeParse(rawLane);
            if (!parsed.success) {
              throw new PluginCliError(`Unknown topology "${rawLane}"`, {
                code: "invalid_topology",
                hint: "Use direct, lite or full.",
              });
            }
            const result = await setThreadTopology(context.threadId, parsed.data, false);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `Orchestrate topology: ${result.lane}`,
            };
          },
        }),
        goal: cliCommand({
          summary: "Start a goal: a planner decomposes it into a reviewed plan and the runner executes every card until done",
          positionals: [{ name: "objective", description: "The goal objective", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            doneWhen: {
              type: "string",
              description: "Shell command that proves the whole goal (run from the project root)",
            },
            limits: { type: "string", description: "Constraints / non-goals for the planner (advisory)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", {
                code: "project_required",
                hint: "Run from a project thread or pass --project <id>.",
              });
            }
            const goal = await createGoal({
              projectId,
              objective: input.positionals.objective ?? "",
              doneWhen: input.options.doneWhen,
              limits: input.options.limits,
              originThreadId: context.threadId ?? null,
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(goalView(goal))
                : `${goalSummary(goal)}\n\n${goal.planMarkdown ?? "Planner is drafting the plan. Run `bb orchestrate goal-status` to follow it."}`,
            };
          },
        }),
        "goal-status": cliCommand({
          summary: "Show the current goal, its progress and plan for the project",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const goal = goals[projectId];
            const view = goal === undefined ? null : goalView(goal);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(view)
                : goal === undefined || view === null
                  ? "No goal for this project."
                  : [
                      goalSummary(goal),
                      `Plan: ${view.planMarkdown === null ? "(none yet)" : "ready (see goal-status --json or the Orchestrate Goal bar)"}`,
                      `Cards: ${view.cards.map((card) => `${card.id}=${card.status}`).join(" ") || "(none)"}`,
                      goal.error === null ? "" : `Error: ${goal.error}`,
                    ]
                      .filter((line) => line !== "")
                      .join("\n"),
            };
          },
        }),
        "goal-approve": cliCommand({
          summary: "Approve the goal plan, materialize cards on the board and start the runner",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const goal = await approveGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalView(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-request-changes": cliCommand({
          summary: "Send the goal plan back to a fresh planner with a comment",
          positionals: [{ name: "comment", description: "What the planner should change", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const goal = await requestGoalChanges(projectId, input.positionals.comment ?? "");
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalView(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-pause": cliCommand({
          summary: "Pause a running goal (keeps the current card pending)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await pauseGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalView(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-resume": cliCommand({
          summary: "Resume a paused goal",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await resumeGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalView(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-stop": cliCommand({
          summary: "Stop and cancel the current goal",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await stopGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalView(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-retry-blocked": cliCommand({
          summary: "Retry blocked cards and resume the goal runner",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await retryBlockedGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalView(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-clear": cliCommand({
          summary: "Dismiss a finished/failed/cancelled goal",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const cleared = await clearGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify({ cleared }) : cleared ? "Goal cleared." : "No goal to clear.",
            };
          },
        }),
        decide: cliCommand({
          summary: "Ask the optional decision model to classify a prompt, plan or goal (advisory)",
          positionals: [
            {
              name: "kind",
              description: `One of: ${DECISION_KINDS.join(", ")}`,
              required: true,
            },
            {
              name: "subject",
              description: "Prompt, plan summary, or objective",
              required: true,
              variadic: true,
            },
          ],
          options: {
            context: { type: "string", description: "Observed signals or extra context" },
            ...jsonOption,
          },
          async run(input) {
            const rawKind = input.positionals.kind;
            const kindText = (Array.isArray(rawKind) ? rawKind.join(" ") : String(rawKind ?? "")).trim();
            const parsedKind = decisionKindSchema.safeParse(kindText);
            if (!parsedKind.success) {
              throw new PluginCliError(`Unknown decision kind "${kindText}"`, {
                code: "invalid_decision_kind",
                hint: `Use one of: ${DECISION_KINDS.join(", ")}`,
              });
            }
            const rawSubject = input.positionals.subject;
            const subject = (Array.isArray(rawSubject) ? rawSubject.join(" ") : String(rawSubject ?? "")).trim();
            if (subject === "") {
              throw new PluginCliError("Pass a subject to decide, e.g. bb orchestrate decide preflight \"add X\"", {
                code: "missing_subject",
              });
            }
            const result = await runDecision(parsedKind.data, subject, input.options.context ?? "");
            if (input.options.json) {
              return {
                exitCode: result.status === "ok" ? 0 : 1,
                stdout: JSON.stringify(result, null, 2) + "\n",
              };
            }
            if (result.status === "error") {
              const copy = decisionErrorCopy(result.error);
              return {
                exitCode: 1,
                stdout: `${copy.title} (${result.error.kind}): ${result.error.message}\nHint: ${copy.hint}\n`,
              };
            }
            const decision = result.decision;
            const lines = [
              `Decision (${decision.kind}): ${decision.choice}`,
              `Confidence: ${Math.round(decision.confidence * 100)}% (threshold ${Math.round(decision.threshold * 100)}% → ${decision.confident ? "confident" : "below threshold"})`,
              "Probabilities:",
              ...decision.probabilities.map(
                (entry) => `  ${Math.round(entry.probability * 100)}%  ${entry.label}`,
              ),
              "Advisory only: deterministic rules, hard triggers and human choices still win.",
            ];
            return { exitCode: 0, stdout: lines.join("\n") + "\n" };
          },
        }),
        "decide-check": cliCommand({
          summary: "Test the configured decision endpoint, model and API key",
          options: { ...jsonOption },
          async run(input) {
            const result = await checkDecisionModel();
            if (input.options.json) {
              return { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result, null, 2) + "\n" };
            }
            if (result.ok) {
              return { exitCode: 0, stdout: `Decision model answered in ${result.latencyMs ?? 0} ms.\n` };
            }
            const copy = result.error !== null ? decisionErrorCopy(result.error) : null;
            return {
              exitCode: 1,
              stdout: `${copy?.title ?? "Decision model check failed"} (${result.error?.kind ?? "unknown"}): ${result.error?.message ?? "unknown error"}\nHint: ${copy?.hint ?? "Check Settings → Plugins → Orchestrate → Decision model."}\n`,
            };
          },
        }),
        "plan-review": cliCommand({
          summary: "Open the plan review form in this thread and print the submitted verdict",
          options: {
            plan: { type: "string", required: true, description: "Plan markdown (Mermaid fences allowed)" },
            title: { type: "string", description: "Form title" },
          },
          async run(input, context) {
            if (context.threadId === undefined) {
              throw new PluginCliError("Run this inside a thread", { code: "thread_required" });
            }
            const result = await askPlanReview(
              {
                plan: input.options.plan,
                ...(input.options.title === undefined ? {} : { title: input.options.title }),
              },
              context.threadId,
              context.signal ?? new AbortController().signal,
            );
            return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
          },
        }),
      },
    }),
  );

  // ---- startup: load state and reconcile once ---------------------------
  try {
    const rawRoles = await bb.storage.kv.get<unknown>(ROLES_KEY);
    const parsedRoles = rolesSchema.safeParse(rawRoles);
    roles = parsedRoles.success ? parsedRoles.data : [];

    const rawStages = await bb.storage.kv.get<unknown>(STAGES_KEY);
    const parsedStages = stageMapSchema.safeParse(rawStages);
    stages = parsedStages.success ? parsedStages.data : {};
    for (const stage of Object.keys(stages)) {
      if (!roles.some((role) => role.name === stages[stage])) delete stages[stage];
    }

    const rawWatched = await bb.storage.kv.get<unknown>(WATCHED_KEY);
    const parsedWatched = watchedSchema.safeParse(rawWatched);
    watched = parsedWatched.success ? parsedWatched.data : {};

    const rawOrchestrators = await bb.storage.kv.get<unknown>(ORCHESTRATORS_KEY);
    const parsedOrchestrators = orchestratorsSchema.safeParse(rawOrchestrators);
    orchestrators = parsedOrchestrators.success ? parsedOrchestrators.data : {};

    const rawGoals = await bb.storage.kv.get<unknown>(GOALS_KEY);
    goals = {};
    if (rawGoals !== null && rawGoals !== undefined) {
      if (typeof rawGoals !== "object" || Array.isArray(rawGoals)) {
        bb.log.warn("ignoring stored goals: expected an object keyed by project id");
      } else {
        for (const [projectId, rawGoal] of Object.entries(rawGoals as Record<string, unknown>)) {
          const parsed = goalRecordSchema.safeParse(rawGoal);
          if (!parsed.success) {
            bb.log.warn(`ignoring invalid stored goal for ${projectId}: ${parsed.error.message}`);
            continue;
          }
          goals[projectId] = parsed.data;
        }
      }
    }
    let goalsChanged = false;
    const resumeGoalProjects: string[] = [];
    const resumePlannerGoals: Array<{ goalId: string; projectId: string }> = [];
    for (const [projectId, goal] of Object.entries(goals)) {
      if (goal.status === "running" && goal.currentWorkerThreadId !== null) {
        const staleThread = goal.currentWorkerThreadId;
        const card = goal.cards.find((item) => item.status === "running");
        if (card !== undefined) {
          card.status = "pending";
          card.threadId = null;
          await resetGoalCardBoard(goal, card.id);
        }
        goal.currentWorkerThreadId = null;
        goal.status = "paused";
        goal.error = "Goal interrupted by a plugin restart; resume to continue.";
        goal.updatedAt = Date.now();
        goalsChanged = true;
        if (!staleThread.startsWith("starting:")) {
          try {
            await bb.sdk.threads.stop({ threadId: staleThread });
          } catch {
            // Thread may already be gone.
          }
        }
      } else if (goal.status === "running") {
        resumeGoalProjects.push(projectId);
      } else if (goal.status === "planning" && goal.plannerThreadId !== null) {
        try {
          const thread = await bb.sdk.threads.get({ threadId: goal.plannerThreadId });
          if (threadIsGone(thread)) {
            goal.status = "failed";
            goal.error =
              "Planner thread stopped before submitting a plan packet (plugin restarted and the planner is no longer active).";
            goal.updatedAt = Date.now();
            goalsChanged = true;
          }
        } catch {
          goal.status = "failed";
          goal.error = "Planner thread no longer exists.";
          goal.updatedAt = Date.now();
          goalsChanged = true;
        }
      } else if (goal.status === "planning") {
        resumePlannerGoals.push({ goalId: goal.id, projectId });
      }
    }
    if (goalsChanged) {
      await bb.storage.kv.set(GOALS_KEY, goals);
      bb.realtime.publish(CHANGED, { at: Date.now() });
    }

    let changed = false;
    // Reconcile once: dropped threads can't ever settle again.
    for (const threadId of Object.keys(watched)) {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        if (threadWasArchived(thread)) {
          delete watched[threadId];
          changed = true;
        }
      } catch {
        delete watched[threadId];
        changed = true;
      }
    }
    for (const parentId of Object.keys(orchestrators)) {
      if (!hasChildren(parentId)) {
        delete orchestrators[parentId];
        changed = true;
      }
    }
    if (changed) await persistWatchState();
    for (const projectId of resumeGoalProjects) requestKick(projectId);
    for (const { goalId, projectId } of resumePlannerGoals) {
      void spawnGoalPlanner(goalId, projectId).catch((error: unknown) => {
        bb.log.warn(`goal planner resume failed: ${errorText(error)}`);
      });
    }
  } catch (error) {
    bb.log.warn(
      `startup state load failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
