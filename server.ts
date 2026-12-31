// bb-plugin-orchestrate — a BB plugin backend entry.
//
// Experiment: per-role provider/model/reasoning configuration for spawned
// (orchestration) threads + a watchdog that resumes threads whose turn ended
// with no assistant output ("thinking-only stop"), bounded per thread.
//
// The watchdog is purely event-driven: an event handler checks an in-memory
// map that is loaded from kv at startup and persisted on change. With no
// watched threads it does nothing — no timers, no background service, nothing
// left running once the last watched thread settles. The opt-in stall monitor
// and idle sweep share one unref'd 60 s timer that exists only while one of
// their settings is on.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
  type PluginRpcHandlers,
  type PluginThreadSettledEvent,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { buildKanvasHtml } from "./lib/kanvas-html.ts";
import {
  CONFIG_DEFAULTS,
  CONFIG_KEYS,
  configWithDefaults,
  exportPromptOverrides,
  migrateLegacyPromptDefaults,
  parseLegacyConfigRows,
  parsePromptOverrides,
  unknownConfigOverrides,
  WORKFLOW_PROMPT_KEYS,
  type ConfigKey,
  type OrchestrateConfig,
  type PlanningMode,
} from "./lib/config.ts";
import {
  MAX_PROJECT_RULES,
  houseCheckCommands,
  normalizeProjectRulesByProject,
  parseProjectRule,
  plannerRulesCatalogBlock,
  projectRulesPromptBlock,
  type ProjectRule,
} from "./lib/rules.ts";
import { classifyFailure, failureNote } from "./lib/telemetry.ts";
import {
  MAX_DIRECTIVE_ENV_VARS,
  MAX_EXECUTION_DIRECTIVES,
  applyExecutionDirectivesToPrompt,
  directiveDecisionCriteria,
  directiveDecisionQuestionName,
  executionDirectiveEnv,
  executionDirectiveProviderIds,
  executionDirectiveThreshold,
  isExecutionDirectiveKindSupported,
  isOrchestrateCommandText,
  plainThreadPrependBlock,
  type ExecutionDirective,
  type ExecutionDirectiveKind,
} from "./lib/directives.ts";
import {
  GIT_BASELINE_COMMAND,
  GIT_CURRENT_BRANCH_COMMAND,
  GIT_STATUS_COMMAND,
  gitBranchAheadCommand,
  gitBranchCommand,
  gitBranchName,
  gitCheckoutCommand,
  gitCommitCommand,
  gitCommitMessage,
  gitCommitPaths,
  gitDeleteBranchCommand,
  gitPathDirty,
  gitPolicyError,
  gitPushCommand,
  inheritedWorktreeNote,
  isNothingToCommit,
  lastOutputLine,
  normalizeRepoPath,
  parseGitBaseline,
  parseGitBranchName,
  parseGitStatusPaths,
  shellQuote,
  type GoalGitPolicy,
  type GoalGitState,
} from "./lib/git-policy.ts";
import { EXT_BY_TYPE, FILE_REF, TYPE_BY_EXT, boardTasks, kanvasReadyTasks, kanvasTaskOpenQuestion, kanvasTaskWaitingSince, kanvasTaskWorkerThread, kanvasUnmetDeps, parseBoard } from "./lib/kanvas.ts";
import { planningGoalNeed, planningTargetSession } from "./lib/planning-view.ts";
import {
  affectedLenses,
  buildReviewDigest,
  canReusePassedReview,
  escalateReasoning,
  lastReviewForPlanning,
  parseWorktreeSnapshot,
  planReviewRound,
  requiredLenses,
  resolveReasoningPlan,
  retryReviewBudget,
  reviewFocusFiles,
  reviewScopeFiles,
  scopeWorktreeSnapshot,
  snapshotScopeHashes,
  workerFeedbackError,
  worktreeSnapshotCommand,
  type DigestCommandEvidence,
  type EscalationRecord,
  type ReviewLens,
  type WorktreeSnapshot,
} from "./lib/review.ts";
import { decisionErrorCopy, type DecisionError, type DecisionErrorKind } from "./lib/decision-copy.ts";
import {
  ANCHOR_CONTEXT_MAX,
  ANCHOR_MAX_NOTE_LENGTH,
  ANCHOR_MAX_QUOTE_LENGTH,
  ANNOTATION_SERVER_LIMIT,
} from "./lib/plan-anchor.ts";
import {
  AUTONOMY_OPTIONS,
  CHOICE_OPTIONS,
  DECISION_KINDS,
  DECISION_OPTIONS,
  choiceAnswerSchema,
  choiceOutcomeSchema,
  decisionErrorSchema,
  decisionFromAnswer,
  decisionInstructions,
  decisionKindSchema,
  decisionResultSchema,
  optionalOutcomeFromChoiceAnswer,
  outcomeFromChoiceAnswer,
  questionInstructions,
  runConfigResultSchema,
  systemOneResponseSchema,
  type ChoiceAnswer,
  type ChoiceOutcome,
  type DecisionKind,
  type DecisionOutcome,
} from "./lib/decision.ts";
import { stripOrchestrateInvocation } from "./lib/decision-copy.ts";
import { isLegacyRunGroupName, materializeCards, normalizeRunGroupName, planKanvasChain, recordBoardTaskMove, type KanvasChainPlan } from "./lib/kanvas.ts";
import {
  PROTECTED_DIR_MAX_FILES,
  ProtectedFileError,
  commandNotFoundFailure,
  guardProtectedFiles as guardProtectedFilesHelper,
  isCommandNotFound,
  runVerification,
  snapshotProtectedFiles as snapshotProtectedFilesHelper,
  tailText,
  type ProtectedFileIo,
  type VerificationOutcome,
} from "./lib/verify.ts";
import {
  ADOPTED_CHAIN_DEFAULT_DONE_WHEN,
  buildRunPlanMarkdown,
  canReplan,
  cardCommands,
  criteriaForTask,
  declaredFilesForTask,
  declaredTaskFiles,
  fileOverlap,
  finalChecksFrom,
  isAdoptedChainDefaultDoneWhen,
  regressionCommands,
  goalPacketToPlan,
  judgedCriteria,
  laneLockedReason,
  lintRunPlan,
  normalizeRunPlan,
  planApprovedMessage,
  planVersionOf,
  planningReset,
  requestHashOf,
  stalePlanMessage,
  taskCommands,
  taskProof,
  type RunAutonomy,
  type RunLane,
  type RunPlan,
  type RunProvenance,
  type RunTask,
} from "./lib/run.ts";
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
  GOAL_ATTACHMENT_MAX_BYTES,
  GOAL_ATTACHMENT_MAX_COUNT,
  GOAL_ATTACHMENTS_TOTAL_MAX_BYTES,
  GOAL_DONE_WHEN_MAX,
  GOAL_LIMITS_MAX,
  GOAL_OBJECTIVE_MAX,
  GOAL_OBJECTIVE_MIN,
  GOAL_PLAN_INPUT_MAX,
  diffGoalInputs,
  goalInputsFromView,
  mergeGoalInputs,
  normalizeGoalInputs,
  sanitizeGoalAttachmentName,
  startingMaterialPromptBlock,
  validateGoalAttachment,
  validateGoalInputs,
  type GoalAttachment,
  type GoalInputPatch,
  type GoalInputValues,
} from "./lib/goal-inputs.ts";
import {
  TRAILING_ISO,
  goalAcceptanceIsStale,
  goalAcceptanceReasons,
  goalReadyCard,
  followUpSpecCurrent,
  followUpSpecs,
  goalIsWorking,
  goalSummary,
  goalView,
  mergeReviewBacklog,
  planningModeOf,
  runLabel,
  serializeBoard,
  type CardVerification,
  type FollowUpSpec,
  type GoalCardSpec,
  type GoalCardState,
  type GoalLocation,
  type GoalPacket,
  type GoalProtectedFile,
  type GoalRecord,
  type GoalWorkspace,
  type GoalStartMode,
  type GoalStatus,
  type ReviewPolicy,
} from "./lib/goal.ts";
import { workspaceKey } from "./lib/goal-workspace.ts";
import {
  BUILTIN_REVIEW_LENSES,
  MAX_CUSTOM_LENSES,
  MAX_ROUTE_LENSES,
  REVIEW_LENS_NAME,
  normalizeTaskKind,
  resolveAcceptanceStage,
  resolveReviewStage,
  resolveVerifyStage,
  resolveWorkerStage,
  routeStageProblem,
  routeLensSummary,
  taskRouteFor,
  taskUsesUiLens as routeTaskUsesUiLens,
  withStageInstructions,
  type TaskRoute,
} from "./lib/team.ts";
import { ledgerRecord, ledgerReject, ledgerSummaries, normalizeLedger, type LedgerEntry } from "./lib/ledger.ts";
import {
  COORDINATOR_CARD_DEPS_MAX,
  COORDINATOR_CHECKIN_MAX_COUNT,
  COORDINATOR_CHECKIN_MAX_MESSAGE,
  COORDINATOR_GOAL_OBJECTIVE_MAX,
  COORDINATOR_PROPOSAL_MAX_STORED,
  COORDINATOR_GOAL_TEXT_MAX,
  COORDINATOR_MESSAGE_MAX,
  addProposal,
  buildProposal,
  automationCreateArgs,
  automationDeleteArgs,
  automationIdFromCli,
  automationUpdateArgs,
  coordinatorCheckinScript,
  normalizeCheckinMessage,
  normalizeCheckinName,
  normalizeCardDeps,
  normalizeCheckins,
  normalizeCoordinatorPolicy,
  normalizeCron,
  normalizeProposals,
  normalizeTimezone,
  openWorkDuplicate,
  parseCliJson,
  dismissProposal,
  proposalView,
  updateProposal,
  type CoordinatorCheckin,
  type CoordinatorCheckinStore,
  type CoordinatorProposal,
  type CoordinatorProposalStore,
  type CoordinatorRunAutonomy,
  type CoordinatorRunPolicy,
} from "./lib/coordinator.ts";
import {
  COORDINATOR_WAKE_MAX_PENDING,
  ESCALATION_KINDS,
  ESCALATION_TARGETS,
  ESCALATION_TEXT_MAX,
  bumpCoordinationMetric,
  emptyCoordinationMetrics,
  emptyCoordinatorWakeQueue,
  enqueueCoordinatorWake,
  escalationAnswerFromNotes,
  escalationLastError,
  escalationNoteText,
  firstClaimOverlap,
  isCoordinatorEscalationWait,
  isEscalationWait,
  nextCoordinatorWakeAt,
  normalizeCoordinationMetrics,
  normalizeCoordinatorWakeQueue,
  normalizeEscalation,
  renderCoordinatorWakePrompt,
  takeDueCoordinatorWakes,
  type CoordinationMetricField,
  type CoordinationMetricsStore,
  type CoordinatorWakeBatch,
  type CoordinatorWakeEvent,
  type CoordinatorWakeQueue,
  type Escalation,
  type EscalationKind,
  type EscalationTarget,
  type RunningCardClaim,
} from "./lib/coordination.ts";
import {
  normalizeStallState,
  nudgeStillValid,
  stallScan,
  wakeStillValid,
  type StallAction,
  type StallObservation,
  type StallState,
} from "./lib/stall.ts";
import {
  IDLE_SWEEP_KIND,
  idleSweepDue,
  normalizeIdleSweepState,
  renderIdleSweepRequest,
  sweepBudgetExhausted,
  sweepEntryFor,
  type IdleSweepProject,
  type IdleSweepState,
} from "./lib/sweep.ts";
import { runBbCli } from "./lib/bb-cli.ts";
import {
  PlanningRunner,
  fitStageArgs,
  planningSessionIsWorking,
  runPlanFromSession,
  type PlanningExecutor,
  type PlanningOrigin,
  type PlanningPromptSnapshot,
  type PlanningSession,
  type PlanningStageDescriptor,
  type PlanningStore,
} from "./lib/planning.ts";
import {
  applyPlanningAction,
  createThreadPlanningAdapter,
  planningInteractionOf,
  planningInteractionReceipts,
  PlanningInteractionError,
  type PlanningInteractionAction,
} from "./lib/planning-interactions.ts";
import { shellCommandProblem } from "./lib/shell-command.ts";
import { buildContractDigest, listRepoFiles } from "./lib/plan-digest.ts";
import {
  addDigestEntry,
  digestEntryForGoal,
  formatDigestBlock,
  normalizeCleared,
  renderDigest,
  normalizeDigest,
  type DigestCleared,
  type DigestEntry,
  type ProjectDigest,
} from "./lib/digest.ts";
import {
  FEED_CHANGE_TYPES,
  FEED_SCREENSHOT_MAX_BYTES,
  FEED_SENTENCE_MAX,
  feedEntryId,
  feedImageType,
  feedSentenceFromMessage,
  normalizeFeedScreenshot,
  normalizeFeedSentence,
  summarizeGoalFeedEntries,
  type CardFeedDraft,
  type FeedChangeType,
  type FeedEntryView,
} from "./lib/feed.ts";
import {
  SYNC_MAX_OVERRIDES,
  SYNC_MAX_PATHS,
  SYNC_MAX_PATH_LEN,
  SYNC_MAX_REASON_LEN,
  SYNC_MAX_SUMMARY_LEN,
  SYNC_OVERFLOW_PATHS_MAX,
  SYNC_ORPHAN_WINDOW_MS,
  SYNC_PLUGIN_OWNED_PATHS,
  applyObservation,
  bloomContainsPath,
  pruneOrphanScopes,
  applyOverride,
  createScope,
  parsePorcelainV2Z,
  pathBloomFilter,
  resolveScope,
  type Baseline,
  type OverrideMode,
  type OverrideRecord,
  type SyncObservation,
  type SyncPathEntry,
  type SyncScope,
} from "./lib/sync-guard.ts";
import {
  isWorkingOrchestrateThread,
  roleFromMetadata,
  selectRunningThreads,
} from "./lib/active-threads.ts";
import { INTAKE_GROUP, INTAKE_MAX_TEXT, intakeSpec } from "./lib/intake.ts";
import {
  AUTO_FOLLOW_MAX_ATTEMPTS,
  AUTO_FOLLOW_MAX_CARDS,
  AUTO_FOLLOW_MAX_MINUTES,
  AUTO_FOLLOW_MAX_PER_RUN,
  AUTO_FOLLOW_MIN_MINUTES,
  autoFollowDeadlineExceeded,
  autoFollowEnabledFor,
  autoFollowPlanCheck,
  autoFollowPolicySnapshot,
  autoFollowStartDecision,
  buildAutoFollowLimits,
  buildAutoFollowObjective,
  defaultAutoFollowPolicy,
  effectiveAutoFollowBudget,
  effectiveAutoFollowKinds,
  normalizeAutoFollowPolicy,
  normalizeAutoFollowSnapshot,
  type AutoFollowPolicy,
  type AutoFollowPolicySnapshot,
} from "./lib/autofollow.ts";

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
  "review-delta",
  "verify",
  "acceptance",
  "coordinator",
] as const;

const stageBindingSchema = z.object({
  stage: z.string().trim().min(1).max(48),
  role: z.string().trim().max(48),
  reasoningLevel: z.string().trim().max(32).optional(),
});
export type StageBinding = z.infer<typeof stageBindingSchema>;
const stageMapValueSchema = z.union([
  z.string(),
  z.object({
    role: z.string().trim().max(48),
    reasoningLevel: z.string().trim().max(32).optional(),
  }),
]);
const stageMapSchema = z.record(z.string(), stageMapValueSchema);
type StageMapValue = { role: string; reasoningLevel?: string };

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
const taskRouteSchema = z.object({
  kind: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "Use lowercase letters, digits and dashes (max 32 chars)"),
  description: z.string().trim().max(160).default(""),
  stage: z.string().trim().min(1).max(64),
  lenses: z
    .array(z.string().trim().regex(REVIEW_LENS_NAME, "Use a lowercase lens slug (letters, digits, dashes; max 32 chars)"))
    .max(MAX_ROUTE_LENSES)
    .default([]),
  uiLens: z.enum(["auto", "always", "never"]).optional(),
  escalateStage: z.string().trim().max(64).default(""),
  reviewStage: z.string().trim().max(64).default(""),
  verifyStage: z.string().trim().max(64).default(""),
  acceptanceStage: z.string().trim().max(64).default(""),
});
const reviewLensDefSchema = z.object({
  name: z.string().trim().regex(REVIEW_LENS_NAME, "Use a lowercase lens slug (letters, digits, dashes; max 32 chars)"),
  prompt: z.string().trim().min(10).max(6000),
});
const cardAssignmentSchema = z.object({
  kind: z.string().max(32).default(""),
  stage: z.string().max(64),
  role: z.string().max(64),
  providerId: z.string().max(128),
  model: z.string().max(200),
  reasoningLevel: z.string().max(32),
});
const teamEscalationSchema = z.object({
  at: z.number(),
  attempt: z.number(),
  fromStage: z.string().max(64),
  toStage: z.string().max(64),
  trigger: z.literal("failed-verification"),
});
const cardAttemptSchema = z.object({
  attempt: z.number().int().min(1),
  stage: z.string().max(64),
  role: z.string().max(64),
  providerId: z.string().max(128),
  model: z.string().max(200),
  reasoningLevel: z.string().max(32),
  outcome: z.enum(["passed", "failed", "rejected"]),
  failureClass: z.string().max(32).optional(),
  failureNote: z.string().max(240).optional(),
  durationMs: z.number().int().min(0),
  at: z.number(),
});
const ledgerEntrySchema = z.object({
  kind: z.string().default(""),
  stage: z.string(),
  role: z.string(),
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string(),
  passes: z.number(),
  failures: z.number(),
  rejections: z.number().default(0),
  escalations: z.number(),
  totalMs: z.number(),
  lastAt: z.number(),
  attempts: z.number().optional(),
  passRate: z.number().optional(),
  avgMs: z.number().optional(),
});
const goalCardSpecSchema = z.object({
  key: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,23}$/, "Use lowercase letters, digits and dashes (max 24 chars)"),
  title: z.string().trim().min(1).max(160),
  desc: z.string().trim().min(1).max(4000),
  deps: z.array(z.string().trim().min(1).max(32)).max(40).default([]),
  doneWhen: z.string().trim().min(1).max(2000),
  kind: z.string().trim().max(32).default(""),
  ui: z.boolean().optional(),
  files: z.array(z.string().trim().min(1).max(300)).max(40).optional(),
});
const goalCardToolSpecSchema = goalCardSpecSchema.extend({ ui: z.boolean() });
const goalPacketSchema = z.object({
  notes: z.string().trim().max(4000).default(""),
  cards: z.array(goalCardSpecSchema).min(1).max(40),
  protectedPaths: z.array(z.string().max(300)).max(60).default([]),
  verifyDone: z.array(z.string().trim().min(1).max(2000)).max(20).default([]),
});
const runLaneSchema = z.enum(["lite", "full"]);
const runAutonomySchema = z.enum(["supervised", "auto"]);
const runOriginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("board") }),
  z.object({ kind: z.literal("thread"), threadId: z.string() }),
]);
const runTaskIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/, "Use letters, digits, dashes or underscores (max 24 chars)");
const runCriterionInputSchema = z.object({
  id: z.string().trim().min(1).max(64),
  criterion: z.string().trim().min(1).max(4000),
  verify: z.string().trim().min(1).max(2000),
  command: z.string().trim().max(2000).optional().nullable(),
});
const runCriterionSchema = z.object({
  id: z.string().min(1).max(64),
  criterion: z.string().min(1).max(4000),
  verify: z.string().min(1).max(2000),
  command: z.string().max(2000).optional(),
});
const reviewLensNameSchema = z.string().trim().regex(REVIEW_LENS_NAME, "Invalid review lens name");
const runCardReviewLensSchema = z.object({
  lens: reviewLensNameSchema,
  findings: z.number().int().min(0).max(1000),
  blocking: z.number().int().min(0).max(1000).optional(),
  unverified: z.array(z.string().trim().min(1).max(2000)).max(20).default([]),
});
const reviewBacklogItemSchema = z.object({
  lens: reviewLensNameSchema,
  severity: z.enum(["medium", "low"]),
  file: z.string().trim().max(1000).optional(),
  summary: z.string().trim().min(1).max(1200),
  evidence: z.string().trim().max(2000).optional(),
});
const runCardReviewSchema = z.object({
  policy: z.literal("lenses"),
  at: z.number(),
  verdict: z.enum(["passed", "fixed", "failed"]),
  summary: z.string().min(1).max(4000),
  citations: z.array(z.string().min(1).max(4000)).min(1).max(60),
  lenses: z.array(runCardReviewLensSchema).min(1).max(10),
  treeHash: z.string().max(128).nullable().optional(),
  round: z.number().int().min(1).max(10).optional(),
  acceptanceFailed: z.boolean().optional(),
  backlog: z.array(reviewBacklogItemSchema).max(30).optional(),
  via: z.enum(["handoff", "direct"]).optional(),
  scopeFiles: z.array(z.string().max(500)).max(200).optional(),
  scopeHashes: z.record(z.string(), z.string().max(160)).optional(),
  changedFiles: z.array(z.string().max(500)).max(200).optional(),
  head: z.string().max(128).optional(),
});
const runReviewInputSchema = z.object({
  runId: z.string().trim().min(1).max(128),
  taskKey: z.string().trim().min(1).max(64),
  verdict: z.enum(["passed", "fixed", "failed"]),
  summary: z.string().trim().min(1).max(4000),
  citations: z.array(z.string().trim().min(1).max(4000)).min(1).max(60),
  lenses: z.array(runCardReviewLensSchema).min(1).max(10),
  treeHash: z.string().trim().max(128).optional(),
  round: z.number().int().min(1).max(10).optional(),
  confirm: z.boolean().optional(),
  acceptanceFailed: z.boolean().optional(),
  backlog: z.array(reviewBacklogItemSchema).max(30).optional(),
});
const cardFeedDraftSchema = z.object({
  sentence: z.string().max(FEED_SENTENCE_MAX),
  type: z.enum(["new", "fix", "routine"]),
  screenshot: z.string().max(300).nullable().default(null),
  at: z.number(),
});
const runFeedInputSchema = z.object({
  runId: z.string().trim().min(1).max(128).optional(),
  taskKey: z.string().trim().min(1).max(64),
  sentence: z.string().trim().min(1).max(FEED_SENTENCE_MAX),
  type: z.enum(["new", "fix", "routine"]),
  screenshot: z.string().trim().min(1).max(300).optional(),
});
const pendingReviewSchema = z.object({
  treeHash: z.string().max(128),
  round: z.number().int().min(1).max(10),
  lenses: z.array(reviewLensNameSchema).min(1).max(12),
  confirm: z.boolean().default(false),
  at: z.number(),
  awaitingSettles: z.number().int().min(0).max(20).default(0),
  restarts: z.number().int().min(0).max(10).default(0),
  scopeFiles: z.array(z.string().max(500)).max(200).optional(),
  scopeHashes: z.record(z.string(), z.string().max(160)).optional(),
  changedFiles: z.array(z.string().max(500)).max(200).optional(),
  head: z.string().max(128).optional(),
});
const cardVerificationSchema = z.object({
  treeHash: z.string().max(128),
  commands: z.array(z.string()).default([]),
  at: z.number(),
  evidence: z.string().nullable().default(null),
  results: z
    .array(
      z.object({
        command: z.string(),
        exitCode: z.number(),
        outputTail: z.string(),
      }),
    )
    .default([]),
});
const reasoningEscalationSchema = z.object({
  stage: z.string(),
  lens: z.string().optional(),
  from: z.string(),
  to: z.string(),
  trigger: z.string(),
  round: z.number().optional(),
  evidenceRef: z.string().optional(),
  at: z.number().optional(),
});
const reviewPolicySchema = z.enum(["lenses", "commands-only"]);
const planningModeSchema = z.enum(["one-shot", "structured"]);
const planningStageNameSchema = z.enum([
  "one-shot",
  "shape",
  "plan",
  "critique",
  "lite-plan",
  "questions",
  "interface",
  "lint",
  "plan-review",
  "done",
]);
const planningStageRecordSchema = z.object({
  stage: planningStageNameSchema,
  generation: z.number(),
  version: z.number(),
  attempt: z.number(),
  status: z.enum(["running", "waiting", "succeeded", "failed", "cancelled", "stale", "skipped"]),
  workflowRunId: z.string().nullable(),
  output: z.unknown(),
  receipt: z.unknown(),
  error: z.string().nullable(),
  failureClass: z.string().max(32).optional(),
  failureNote: z.string().max(240).optional(),
  startedAt: z.number(),
  finishedAt: z.number().nullable(),
});
const planningReceiptSchema = z.object({
  id: z.string(),
  kind: z.string(),
  generation: z.number(),
  version: z.number(),
  at: z.number(),
  payload: z.record(z.string(), z.unknown()),
});
const planningSessionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  projectRoot: z.string(),
  origin: z.object({ kind: z.enum(["board", "thread"]), threadId: z.string().nullable() }),
  hostThreadId: z.string().nullable().optional(),
  targetId: z.string().nullable(),
  mode: planningModeSchema,
  lane: runLaneSchema,
  autonomy: runAutonomySchema,
  status: z.enum(["running", "waiting", "complete", "failed", "cancelled"]),
  stage: planningStageNameSchema,
  waitingFor: z.string().nullable(),
  generation: z.number(),
  version: z.number(),
  request: z.string(),
  doneWhen: z.string(),
  limits: z.string(),
  planInput: z.string(),
  attachments: z.array(z.object({ name: z.string(), content: z.string() })),
  definitionOfDone: z.string(),
  contractDigest: z.string().optional(),
  prompts: z.record(z.string(), z.string()),
  challenge: z.string(),
  answers: z.array(z.unknown()),
  shape: z.unknown().nullable(),
  plan: z.unknown().nullable(),
  interfaceOutput: z.record(z.string(), z.unknown()).nullable(),
  interfaceSelection: z.record(z.string(), z.unknown()).nullable(),
  interfaceReuse: z.record(z.string(), z.unknown()).nullable(),
  interfaceRepair: z.unknown().nullable(),
  firstReaction: z.object({ text: z.string(), at: z.number() }).nullable(),
  lint: z.unknown().nullable(),
  planReview: z.record(z.string(), z.unknown()).nullable(),
  planVersion: z.string().nullable(),
  runPlan: z.unknown().nullable(),
  receipts: z.array(planningReceiptSchema),
  stageRecords: z.array(planningStageRecordSchema),
  inFlight: z
    .object({
      stage: planningStageNameSchema,
      attempt: z.number(),
      generation: z.number(),
      version: z.number(),
      workflowRunId: z.string().nullable(),
      startedAt: z.number(),
    })
    .nullable(),
  error: z.string().nullable(),
  replanned: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const gitCommitPolicySchema = z.enum(["off", "per-card", "per-goal"]);
const gitBranchPolicySchema = z.enum(["off", "goal"]);
const gitPushPolicySchema = z.enum(["off", "branch", "pr"]);
const runTaskInputSchema = z.object({
  id: runTaskIdSchema,
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(8000),
  files: z.array(z.string().max(300)).max(100).default([]),
  constraints: z.string().max(4000).default(""),
  criteriaIds: z.array(z.string().max(64)).min(1).max(40),
  ui: z.boolean().default(false),
  kind: z.string().trim().max(32).default(""),
  deps: z.array(z.string().max(32)).max(40).default([]),
  protectedPaths: z.array(z.string().max(300)).max(60).default([]),
});
const runPlanSchema = z.object({
  planGeneration: z.number().int().min(1).default(1),
  tasks: z.array(runTaskInputSchema).max(40),
  criteria: z.array(runCriterionSchema).max(80),
  protectedPaths: z.array(z.string().max(300)).max(60).default([]),
  interface: z.unknown().nullable().default(null),
  assumptions: z.array(z.string().max(4000)).max(60).default([]),
  risks: z.array(z.string().max(4000)).max(60).default([]),
  answers: z.array(z.unknown()).max(100).default([]),
  notes: z.string().max(8000).default(""),
  verifyDone: z.array(z.string().max(2000)).max(20).default([]),
  finalChecks: z.array(z.string().max(2000)).max(40).default([]),
});
const runApprovalSchema = z.object({
  planVersion: z.string(),
  planGeneration: z.number().int().min(1).optional(),
  verdict: z.literal("approved"),
  at: z.number(),
  source: z.string(),
  feedback: z.string().optional(),
});
const adviceOutcomeSchema = z.object({
  question: z.string().optional(),
  choice: z.string(),
  confidence: z.number(),
  confident: z.boolean(),
  threshold: z.number(),
  probabilities: z.array(z.object({ label: z.string(), probability: z.number() })).default([]),
  model: z.string(),
  latencyMs: z.number(),
});
const runConfigChoicesSchema = z.object({
  invocation: adviceOutcomeSchema.nullable().optional(),
  lane: adviceOutcomeSchema.nullable().optional(),
  autonomy: adviceOutcomeSchema.nullable().optional(),
});
const runConfigAdviceSchema = z.object({
  source: z.enum(["model-advised", "human-chosen", "default"]).default("model-advised"),
  invocationOverridden: z.boolean().optional(),
  overriddenBy: z.string().nullable().optional(),
  lane: adviceOutcomeSchema.nullable().optional(),
  autonomy: adviceOutcomeSchema.nullable().optional(),
  choices: runConfigChoicesSchema.optional(),
  model: z.string().optional(),
  latencyMs: z.number().optional(),
  at: z.number().optional(),
});
const runProvenanceSchema = z.object({ config: runConfigAdviceSchema.default({ source: "default" }) });
const preflightAdviceSchema = z.object({
  threadId: z.string(),
  projectId: z.string().nullable().optional(),
  requestHash: z.string(),
  lane: z.enum(["lite", "full", "direct"]).nullable(),
  autonomy: runAutonomySchema,
  source: z.enum(["model-advised", "human-chosen"]),
  invocationOverridden: z.boolean().optional(),
  overriddenBy: z.string().nullable().optional(),
  choices: runConfigChoicesSchema.default({}),
  model: z.string().optional(),
  latencyMs: z.number().optional(),
  at: z.number(),
});
const runPlanPayloadSchema = z.object({
  planGeneration: z.number().int().min(1),
  lane: runLaneSchema,
  tasks: z.array(runTaskInputSchema).min(1).max(40),
  criteria: z.array(runCriterionInputSchema).min(1).max(80),
  protectedPaths: z.array(z.string().max(300)).max(60).default([]),
  interface: z.unknown().nullable().optional(),
  assumptions: z.array(z.string().max(4000)).max(60).default([]),
  risks: z.array(z.string().max(4000)).max(60).default([]),
  answers: z.array(z.unknown()).max(100).default([]),
  notes: z.string().max(8000).default(""),
  verifyDone: z.array(z.string().max(2000)).max(20).default([]),
  finalChecks: z.array(z.string().max(2000)).max(40).default([]),
});
const annotationSchema = z.object({
  quote: z.string().trim().min(1).max(ANCHOR_MAX_QUOTE_LENGTH),
  note: z.string().trim().min(1).max(ANCHOR_MAX_NOTE_LENGTH),
  // Optional additive locator; zod strips undeclared keys, so declare each bound.
  occurrence: z.number().int().min(0).optional(),
  prefix: z.string().max(ANCHOR_CONTEXT_MAX).optional(),
  suffix: z.string().max(ANCHOR_CONTEXT_MAX).optional(),
});

const goalAttachmentSchema = z.object({
  name: z.string().max(200),
  content: z.string().max(GOAL_ATTACHMENT_MAX_BYTES),
});

const goalInputsPatchSchema = z.object({
  objective: z.string().trim().min(GOAL_OBJECTIVE_MIN).max(GOAL_OBJECTIVE_MAX).optional(),
  doneWhen: z.string().trim().max(GOAL_DONE_WHEN_MAX).optional(),
  limits: z.string().trim().max(GOAL_LIMITS_MAX).optional(),
  planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
  attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).optional(),
});

const requestChangesPayloadShape = {
  comment: z.string().max(4000).optional(),
  annotations: z.array(annotationSchema).max(ANNOTATION_SERVER_LIMIT).default([]),
  inputs: goalInputsPatchSchema.optional(),
};
const refineRequestChanges = (
  value: {
    comment?: string;
    annotations: z.infer<typeof annotationSchema>[];
    inputs?: z.infer<typeof goalInputsPatchSchema>;
  },
  ctx: z.RefinementCtx,
) => {
  const hasComment = typeof value.comment === "string" && value.comment.trim() !== "";
  if (value.annotations.length === 0 && !hasComment && value.inputs === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["comment"],
      message: "Request changes needs annotations, a general comment, or edited inputs.",
    });
  }
};
const goalRequestChangesInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    ...requestChangesPayloadShape,
  })
  .superRefine(refineRequestChanges);
const runRequestChangesInputSchema = z
  .object({
    runId: z.string().trim().min(1).max(128),
    ...requestChangesPayloadShape,
  })
  .superRefine(refineRequestChanges);

const runCreateInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  objective: z.string().trim().min(3).max(600),
  doneWhen: z.string().trim().max(1000).optional(),
  limits: z.string().trim().max(1000).optional(),
  planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
  attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).optional(),
  lane: runLaneSchema.default("full"),
  autonomy: runAutonomySchema.optional(),
  planningMode: planningModeSchema.optional(),
  provenance: runConfigAdviceSchema.optional(),
  originThreadId: z.string().trim().min(1).max(128).optional(),
});
const preflightAdviceSetSchema = z.object({
  threadId: z.string().trim().max(128).optional(),
  projectId: z.string().trim().max(128).nullable().optional(),
  text: z.string().max(1000000),
  lane: z.enum(["lite", "full", "direct"]).nullable().optional(),
  autonomy: runAutonomySchema.default("supervised"),
  source: z.enum(["model-advised", "human-chosen"]).default("model-advised"),
  invocationOverridden: z.boolean().optional(),
  overriddenBy: z.string().nullable().optional(),
  choices: runConfigChoicesSchema.default({}),
  model: z.string().max(200).optional(),
  latencyMs: z.number().optional(),
});
const goalStatusSchema = z.enum([
  "queued",
  "planning",
  "awaiting_approval",
  "running",
  "paused",
  "awaiting_review",
  "awaiting_acceptance",
  "blocked",
  "complete",
  "failed",
  "cancelled",
]);
const goalCardStateSchema = z.object({
  key: z.string(),
  title: z.string(),
  desc: z.string().default(""),
  deps: z.array(z.string()).default([]),
  doneWhen: z.string().default(""),
  id: z.string(),
  status: z.enum(["pending", "running", "green", "blocked", "awaiting_review"]),
  attempts: z.number().default(0),
  threadId: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
  evidence: z.string().nullable().default(null),
  everStarted: z.boolean().default(false),
  commands: z.array(z.string()).default([]),
  criteriaIds: z.array(z.string()).default([]),
  proof: z.enum(["observed", "judged"]).default("observed"),
  review: runCardReviewSchema.nullable().default(null),
  reviewRounds: z.number().int().min(0).default(0),
  reviewHistory: z.array(runCardReviewSchema).default([]),
  pendingReview: pendingReviewSchema.nullable().default(null),
  feed: cardFeedDraftSchema.nullable().default(null),
  verification: cardVerificationSchema.nullable().default(null),
  reasoningEscalations: z.array(reasoningEscalationSchema).default([]),
  kind: z.string().max(32).default(""),
  assignment: cardAssignmentSchema.nullable().default(null),
  teamEscalations: z.array(teamEscalationSchema).max(8).default([]),
  startedAt: z.number().nullable().default(null),
  durationMs: z.number().nullable().default(null),
  attemptsLog: z.array(cardAttemptSchema).max(4).default([]),
});
const goalAcceptanceSchema = z.object({
  state: z.enum(["pending", "accepted", "changes_requested", "superseded"]),
  requestedAt: z.number(),
  decidedAt: z.number().nullable(),
  comment: z.string().nullable(),
  finalCheckAt: z.number(),
  reasons: z.array(z.string()).default([]),
});
const goalProtectedFileSchema = z.object({
  path: z.string(),
  sha256: z.string().nullable(),
  content: z.string().nullable(),
  contentEncoding: z.enum(["utf8", "base64"]).nullable(),
});
const goalWorkspaceSchema = z.object({
  type: z.literal("managed-worktree"),
  hostId: z.string().nullable(),
  rootPath: z.string(),
  branch: z.string().default(""),
  environmentId: z.string(),
  baseHead: z.string().nullable().default(null),
  protectedFiles: z.array(goalProtectedFileSchema).default([]),
});
const goalBlockedKindSchema = z.enum(["card", "final_check", "protected_file", "unreachable"]);
const finalCheckAttemptSchema = z.object({
  at: z.number(),
  ok: z.boolean(),
  durationMs: z.number(),
  command: z.string().nullable(),
  exitCode: z.number().nullable(),
  summary: z.string(),
  location: z.string().nullable(),
  output: z.string().default(""),
  looksFlaky: z.boolean().default(false),
});
const baselineRefreshNoticeSchema = z.object({
  at: z.number(),
  paths: z.array(z.string()),
});
const goalFixThreadSchema = z.object({
  threadId: z.string(),
  at: z.number(),
});
const goalAdoptedChainSchema = z.object({
  roots: z.array(z.string()).default([]),
  cards: z.array(z.string()).default([]),
});
const kanvasChainCardSchema = z.object({
  id: z.string(),
  title: z.string(),
  desc: z.string(),
  group: z.string().nullable(),
  deps: z.array(z.string()),
  chainDeps: z.array(z.string()),
  state: z.string(),
});
const kanvasChainIssueSchema = z.object({ code: z.string(), message: z.string() });
const autoFollowPolicySnapshotSchema = z.object({
  kinds: z.array(z.string()),
  maxCards: z.number().int().min(1).max(5),
  maxPerRun: z.number().int().min(1).max(3),
  maxAttempts: z.number().int().min(1).max(2),
  maxMinutes: z.number(),
});

const goalGitPolicySchema = z.object({
  commit: gitCommitPolicySchema,
  branch: gitBranchPolicySchema,
  push: gitPushPolicySchema,
});
const goalGitStateSchema = z.object({
  policy: goalGitPolicySchema,
  prepared: z.boolean().optional(),
  disabled: z.boolean().optional(),
  baseline: z
    .object({ head: z.string().nullable(), dirty: z.array(z.string()) })
    .nullable()
    .default(null),
  branch: z.string().nullable().default(null),
  baseBranch: z.string().nullable().default(null),
  commits: z
    .array(
      z.object({
        at: z.number(),
        cardKey: z.string().nullable(),
        sha: z.string().nullable(),
        message: z.string(),
      }),
    )
    .default([]),
  pushed: gitPushPolicySchema.nullable().default(null),
  notes: z.array(z.string()).default([]),
});

const goalRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  location: goalLocationSchema,
  objective: z.string(),
  doneWhen: z.string(),
  limits: z.string(),
  planInput: z.string().max(GOAL_PLAN_INPUT_MAX).default(""),
  attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).default([]),
  definitionOfDone: z.string().default(DEFAULT_DEFINITION_OF_DONE),
  status: goalStatusSchema,
  startMode: z.enum(["queue", "parallel"]).default("queue"),
  error: z.string().nullable(),
  blockedKind: goalBlockedKindSchema.nullable().default(null),
  finalCheckAttempts: z.array(finalCheckAttemptSchema).max(12).default([]),
  baselineRefreshNotice: baselineRefreshNoticeSchema.nullable().default(null),
  fixThreads: z.array(goalFixThreadSchema).max(5).default([]),
  acceptance: goalAcceptanceSchema.nullable().default(null),
  acceptanceHistory: z.array(goalAcceptanceSchema).max(20).default([]),
  createdAt: z.number(),
  updatedAt: z.number(),
  originThreadId: z.string().nullable(),
  plannerThreadId: z.string().nullable(),
  plannerFeedback: z.string().nullable(),
  packet: goalPacketSchema.nullable().default(null),
  planMarkdown: z.string().nullable(),
  previousPlanMarkdown: z.string().nullable().optional(),
  cards: z.array(goalCardStateSchema),
  protectedFiles: z.array(goalProtectedFileSchema),
  protectedBaseHead: z.string().nullable().default(null),
  finalChecks: z.array(z.string()),
  verificationCache: z.array(cardVerificationSchema).max(24).default([]),
  currentWorkerThreadId: z.string().nullable(),
  origin: runOriginSchema.default({ kind: "board" }),
  reviewPolicy: reviewPolicySchema.default("commands-only"),
  lane: runLaneSchema.default("full"),
  autonomy: runAutonomySchema.default("auto"),
  planningMode: planningModeSchema.optional(),
  planGeneration: z.number().int().min(1).default(1),
  plan: runPlanSchema.nullable().default(null),
  planVersion: z.string().nullable().default(null),
  approval: runApprovalSchema.nullable().default(null),
  provenance: runProvenanceSchema.default({ config: { source: "default" } }),
  boardError: z.string().nullable().default(null),
  autoFollow: z
    .object({
      parentRunId: z.string(),
      maxCards: z.number().int().min(1).max(5),
      items: z.array(z.string()).max(12),
      autoApprove: z.boolean().optional(),
      policy: autoFollowPolicySnapshotSchema.optional(),
      deadlineAt: z.number().nullable().optional(),
      timedOutAt: z.number().nullable().optional(),
      approved: z
        .object({
          at: z.number(),
          cards: z.number(),
          source: z.string(),
          policy: autoFollowPolicySnapshotSchema.optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  autoFollowChildren: z.array(z.string()).max(12).optional(),
  autoApprovePlan: z.boolean().optional(),
  adoptedChain: goalAdoptedChainSchema.nullable().default(null),
  git: goalGitStateSchema.nullable().optional(),
  worktreeNote: z.string().nullable().optional(),
  workspace: goalWorkspaceSchema.nullable().default(null),
  workspaceState: z.enum(["none", "preparing", "ready", "failed"]).default("none"),
  workspaceError: z.string().nullable().default(null),
});
const goalsSchema = z.record(z.string(), goalRecordSchema);
const goalSyncPathEntrySchema = z.object({
  path: z.string().max(SYNC_MAX_PATH_LEN),
  status: z.string().max(8),
});
const goalSyncOverrideRecordSchema = z.object({
  reason: z.string().max(SYNC_MAX_REASON_LEN),
  paths: z.array(z.string().max(SYNC_MAX_PATH_LEN)).max(SYNC_MAX_PATHS),
  at: z.number(),
  threadId: z.string().max(128),
  fingerprint: z.string().max(128),
  mode: z.enum(["ack", "clear", "stop", "cancel_goal_and_cards"]),
  outcome: z.enum(["acked", "cleared", "stopped", "noop"]),
  stopped: z.boolean(),
  cleared: z.boolean(),
});
const goalSyncSummarySchema = z.object({
  state: z.enum(["synced", "drifted", "ack", "resolved", "degraded"]),
  lastFingerprint: z.string().max(128).nullable(),
  drift: z
    .object({
      fingerprint: z.string().max(128),
      kind: z.enum(["drift", "orphan"]),
      reason: z.string().max(SYNC_MAX_REASON_LEN),
      paths: z.array(z.string().max(SYNC_MAX_PATH_LEN)).max(SYNC_MAX_PATHS),
      count: z.number().int().min(0),
      detectedAt: z.number(),
      summary: z.string().max(SYNC_MAX_SUMMARY_LEN),
    })
    .nullable(),
  override: goalSyncOverrideRecordSchema.nullable(),
  updatedAt: z.number(),
});
const SYNC_BASELINE_PATHS_MAX = 200;
const goalSyncBaselineSchema = z.object({
  head: z.string().max(128),
  dirtyPaths: z.array(z.string().max(SYNC_MAX_PATH_LEN)).max(SYNC_BASELINE_PATHS_MAX),
  overflowPaths: z
    .array(z.string().max(SYNC_MAX_PATH_LEN))
    .max(SYNC_OVERFLOW_PATHS_MAX)
    .nullable()
    .default(null),
  overflowTooLarge: z.boolean().default(false),
  overflowFilter: z
    .object({ bits: z.string().max(8192), k: z.number().int().min(1).max(8) })
    .nullable()
    .default(null),
  at: z.number(),
});
const goalSyncDriftSchema = z.object({
  fingerprint: z.string().max(128),
  kind: z.enum(["drift", "orphan"]),
  reason: z.string().max(SYNC_MAX_REASON_LEN),
  paths: z.array(goalSyncPathEntrySchema).max(SYNC_MAX_PATHS),
  count: z.number().int().min(0),
  detectedAt: z.number(),
  head: z.string().max(128).default(""),
  summary: z.string().max(SYNC_MAX_SUMMARY_LEN).default(""),
});
const goalSyncRecordSchema = z.object({
  goalId: z.string(),
  projectId: z.string(),
  cwd: z.string(),
  hostId: z.string().optional(),
  goalStatus: z.string().max(32),
  state: z.enum(["synced", "drifted", "ack", "resolved", "degraded"]),
  head: z.string().max(128),
  lastFingerprint: z.string().max(128).nullable(),
  entries: z.array(goalSyncPathEntrySchema).max(SYNC_MAX_PATHS),
  totalCount: z.number().int().min(0),
  summary: z.string().max(SYNC_MAX_SUMMARY_LEN),
  reason: z.string().max(SYNC_MAX_REASON_LEN),
  baseline: goalSyncBaselineSchema.nullable(),
  baselineRefreshPending: z.boolean().default(false),
  pendingSiblingPropagation: z.boolean().default(false),
  pendingPropagationExclude: z
    .array(z.string().max(SYNC_MAX_PATH_LEN))
    .max(SYNC_MAX_PATHS)
    .default([]),
  journal: z.array(z.string().max(SYNC_MAX_PATH_LEN)).max(200),
  drift: goalSyncDriftSchema.nullable(),
  driftFilter: z
    .object({ bits: z.string().max(8192), k: z.number().int().min(1).max(8) })
    .nullable()
    .default(null),
  override: goalSyncOverrideRecordSchema.nullable(),
  overrides: z.array(goalSyncOverrideRecordSchema).max(SYNC_MAX_OVERRIDES),
  ackedFingerprint: z.string().max(128).nullable(),
  lastAlertAt: z.number().nullable(),
  orphanedAt: z.number().nullable(),
  stopped: z.boolean(),
  updatedAt: z.number(),
});
type GoalSyncRecord = z.infer<typeof goalSyncRecordSchema>;
const queuedGoalSchema = z.object({
  id: z.string(),
  objective: z.string(),
  createdAt: z.number(),
});
const goalViewSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  objective: z.string(),
  doneWhen: z.string(),
  limits: z.string(),
  planInput: z.string().default(""),
  attachments: z.array(goalAttachmentSchema).default([]),
  definitionOfDone: z.string(),
  status: goalStatusSchema,
  startMode: z.enum(["queue", "parallel"]).default("queue"),
  error: z.string().nullable(),
  blockedKind: goalBlockedKindSchema.nullable().default(null),
  finalCheckAttempts: z.array(finalCheckAttemptSchema).default([]),
  baselineRefreshNotice: baselineRefreshNoticeSchema.nullable().default(null),
  fixThreads: z.array(goalFixThreadSchema).default([]),
  acceptance: goalAcceptanceSchema.nullable().default(null),
  acceptanceHistory: z.array(goalAcceptanceSchema).default([]),
  planMarkdown: z.string().nullable(),
  plannerFeedback: z.string().nullable(),
  previousPlanMarkdown: z.string().nullable(),
  progress: z.object({
    total: z.number(),
    pending: z.number(),
    running: z.number(),
    green: z.number(),
    blocked: z.number(),
    awaiting_review: z.number().optional(),
  }),
  cards: z.array(
    z.object({
      key: z.string(),
      id: z.string(),
      title: z.string(),
      status: z.enum(["pending", "running", "green", "blocked", "awaiting_review"]),
      attempts: z.number(),
      lastError: z.string().nullable(),
      proof: z.enum(["observed", "judged"]).optional(),
      everStarted: z.boolean().optional(),
      review: runCardReviewSchema.nullable().optional(),
      reviewRounds: z.number().optional(),
      pendingReview: z
        .object({
          round: z.number(),
          treeHash: z.string(),
          lenses: z.array(z.string()),
          at: z.number(),
        })
        .nullable()
        .optional(),
      reasoningEscalations: z.array(reasoningEscalationSchema).optional(),
      threadId: z.string().nullable().optional(),
      workerThreadId: z.string().nullable().optional(),
      evidence: z.string().nullable().optional(),
      kind: z.string().optional(),
      assignment: cardAssignmentSchema.nullable().optional(),
      teamEscalations: z.array(teamEscalationSchema).optional(),
      startedAt: z.number().nullable().optional(),
      durationMs: z.number().nullable().optional(),
      attemptsLog: z.array(cardAttemptSchema).optional(),
    }),
  ),
  plannerThreadId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  origin: runOriginSchema.optional(),
  reviewPolicy: reviewPolicySchema.optional(),
  lane: runLaneSchema.optional(),
  autonomy: runAutonomySchema.optional(),
  planningMode: planningModeSchema.optional(),
  planGeneration: z.number().optional(),
  planVersion: z.string().nullable().optional(),
  approval: runApprovalSchema.nullable().optional(),
  provenance: runProvenanceSchema.optional(),
  boardError: z.string().nullable().optional(),
  sync: goalSyncSummarySchema.nullable().optional(),
  plan: runPlanSchema.nullable().optional(),
  currentWorkerThreadId: z.string().nullable().optional(),
  canReplan: z.boolean(),
  replanLockedReason: z.string().nullable(),
  autoFollow: z
    .object({
      parentRunId: z.string(),
      maxCards: z.number().int().min(1).max(5),
      items: z.array(z.string()).max(12),
      autoApprove: z.boolean().optional(),
      policy: autoFollowPolicySnapshotSchema.optional(),
      deadlineAt: z.number().nullable().optional(),
      timedOutAt: z.number().nullable().optional(),
      approved: z
        .object({
          at: z.number(),
          cards: z.number(),
          source: z.string(),
          policy: autoFollowPolicySnapshotSchema.optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  adoptedChain: goalAdoptedChainSchema.nullable().default(null),
  git: goalGitStateSchema.nullable().optional(),
  worktreeNote: z.string().nullable().optional(),
  workspace: z
    .object({
      type: z.literal("managed-worktree"),
      hostId: z.string().nullable(),
      rootPath: z.string(),
      branch: z.string(),
    })
    .nullable()
    .optional(),
  workspaceState: z.enum(["none", "preparing", "ready", "failed"]).optional(),
  workspaceError: z.string().nullable().optional(),
});

const topologyLaneSchema = z.enum(["direct", "lite", "full"]);
type TopologyLane = z.infer<typeof topologyLaneSchema>;
const TOPOLOGY_LANE_LABELS: Record<TopologyLane, string> = {
  direct: "implement directly in this thread, without planning or review workflows",
  lite: "use the lite lane: one shape+plan workflow, deterministic lint, one worker and batched review",
  full: "use the full lane: shape, plan and critic, human approval, interface when needed, conditional plan review, workers, fresh review and verification",
};

const executionDirectiveSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prompt"), text: z.string().max(2000) }),
  z.object({
    kind: z.literal("env"),
    providerId: z.string().max(48),
    env: z
      .array(z.object({ name: z.string().max(128), value: z.string().max(500) }))
      .min(1)
      .max(MAX_DIRECTIVE_ENV_VARS),
  }),
  z.object({
    kind: z.literal("args"),
    providerId: z.string().max(48),
    args: z.array(z.string().max(500)).max(32),
  }),
  z.object({ kind: z.literal("setup"), command: z.string().max(2000) }),
]);
const executionDirectiveConfigSchema = z.object({
  id: z.string().max(48),
  label: z.string().max(80),
  enabled: z.boolean(),
  when: z.string().max(500),
  action: executionDirectiveSchema,
  scopes: z.object({ plainThread: z.boolean(), orchestrateExecution: z.boolean() }),
  threshold: z.number().min(0).max(1).nullable(),
});
const executionDirectivesSchema = z.array(executionDirectiveConfigSchema).max(MAX_EXECUTION_DIRECTIVES);

const configViewSchema = z.object({
  watchdogEnabled: z.boolean(),
  hideWorkerThreads: z.boolean(),
  maxResumeAttempts: z.number().int().min(0).max(20),
  resumePrompt: z.string().max(60000),
  kanvasBoardPath: z.string().max(2000),
  definitionOfDone: z.string().max(60000),
  goalPlannerPrompt: z.string().max(60000),
  goalWorkerPrompt: z.string().max(60000),
  goalRetryPrompt: z.string().max(60000),
  kanvasCardPrompt: z.string().max(60000),
  coordinatorPrompt: z.string().max(60000),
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
  decisionInferRunConfigEnabled: z.boolean(),
  decisionDebounceMs: z.number().int().min(150).max(5000),
  decisionSuggestionThrottleMs: z.number().int().min(3000).max(120000),
  decisionInstructions: z.string().max(60000),
  reviewMode: z.enum(["digest", "full"]),
  runReviewPolicy: reviewPolicySchema,
  runAutonomy: runAutonomySchema,
  runPlanningMode: planningModeSchema,
  goalReviewPolicy: reviewPolicySchema,
  goalAutonomy: runAutonomySchema,
  goalPlanningMode: planningModeSchema,
  planningModeAuto: z.boolean(),
  goalGitCommit: gitCommitPolicySchema,
  goalGitBranch: gitBranchPolicySchema,
  goalGitPush: gitPushPolicySchema,
  reviewRoundCap: z.number().int().min(1).max(4),
  adaptiveReasoning: z.boolean(),
  freshWorkerContext: z.boolean(),
  maxReasoningSteps: z.number().int().min(0).max(4),
  workerTurnBudget: z.number().int().min(10).max(400),
  workerTimeBudgetMinutes: z.number().int().min(5).max(240),
  taskRoutes: z.array(taskRouteSchema).max(20),
  reviewLenses: z.array(reviewLensDefSchema).max(MAX_CUSTOM_LENSES),
  discoverFollowUps: z.boolean(),
  followUpMode: z.enum(["goal", "cards"]),
  followUpModeOverrides: z.record(z.string(), z.enum(["goal", "cards"])),
  overlapGuardEnabled: z.boolean(),
  goalWorktreeEnabled: z.boolean(),
  escalationEnabled: z.boolean(),
  coordinatorWakeEnabled: z.boolean(),
  coordinatorWakeCoalesceMinutes: z.number().int().min(0).max(60),
  coordinatorWakeMaxPerHour: z.number().int().min(1).max(12),
  stallScanEnabled: z.boolean(),
  stallMinutes: z.number().int().min(1).max(240),
  stallMaxNudges: z.number().int().min(0).max(5),
  idleSweepEnabled: z.boolean(),
  idleSweepEveryMinutes: z.number().int().min(10).max(1440),
  idleSweepIdleMinutes: z.number().int().min(5).max(1440),
  idleSweepMaxProposals: z.number().int().min(1).max(20),
  executionDirectives: executionDirectivesSchema,
});

const ruleScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("always") }),
  z.object({ kind: z.literal("kind"), value: z.string().min(1).max(32) }),
  z.object({ kind: z.literal("files"), prefix: z.string().min(1).max(200) }),
]);

const projectRuleSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().min(1).max(100),
    type: z.literal("constraint"),
    label: z.string().max(80),
    text: z.string().min(1).max(300),
    scope: ruleScopeSchema,
    enabled: z.boolean(),
    createdAt: z.number(),
  }),
  z.object({
    id: z.string().min(1).max(100),
    type: z.literal("check"),
    label: z.string().max(80),
    command: z.string().min(1).max(500),
    scope: ruleScopeSchema,
    enabled: z.boolean(),
    createdAt: z.number(),
  }),
]);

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
  coordination_tick: {
    input: z.object({ now: z.number().optional() }).nullable(),
    output: z.object({
      stall: z.object({
        actions: z.array(
          z.object({ kind: z.string(), key: z.string(), goalId: z.string(), cardId: z.string() }),
        ),
      }),
      sweep: z.object({ due: z.array(z.string()) }),
    }),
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
      inferRunConfigEnabled: z.boolean(),
      inferRunConfigEffective: z.boolean(),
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
  decision_run_config: {
    input: z.object({ text: z.string().trim().min(1).max(4000) }),
    output: runConfigResultSchema,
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
  execution_directives_config: {
    input: z.null(),
    output: z.object({
      configured: z.boolean(),
      threshold: z.number(),
      plainThread: z.array(z.object({ id: z.string(), label: z.string() })),
      orchestrateExecution: z.array(z.object({ id: z.string(), label: z.string() })),
    }),
  },
  execution_directives_evaluate: {
    input: z.object({
      text: z.string().trim().min(1).max(100000),
      threadId: z.string().trim().min(1).max(128).optional(),
      projectId: z.string().trim().min(1).max(128).optional(),
    }),
    output: z.union([
      z.object({
        status: z.literal("ok"),
        matches: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            confidence: z.number(),
            threshold: z.number(),
            actionKind: z.enum(["prompt", "env", "args", "setup"]),
          }),
        ),
        model: z.string(),
        latencyMs: z.number(),
      }),
      z.object({
        status: z.literal("skipped"),
        reason: z.enum(["no-directives", "not-configured"]),
        matches: z.array(z.never()).default([]),
      }),
      z.object({ status: z.literal("error"), error: decisionErrorSchema }),
    ]),
  },
  definition_of_done: {
    input: z.null(),
    output: z.object({ text: z.string(), isDefault: z.boolean() }),
  },
  thread_topology_get: {
    input: z.object({ threadId: z.string().trim().min(1).max(128) }),
    output: z.object({
      lane: topologyLaneSchema.nullable(),
      updatedAt: z.number().nullable(),
      runId: z.string().nullable().optional(),
      runStatus: z.string().nullable().optional(),
      locked: z.boolean().optional(),
      planGeneration: z.number().optional(),
      autonomy: runAutonomySchema.optional(),
    }),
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
  needs_badge: {
    input: z.object({ fresh: z.boolean().optional() }).nullable(),
    output: z.object({
      count: z.number().int(),
      plans: z.number().int(),
      working: z.boolean(),
      runningProjects: z.array(z.string()),
      first: z
        .object({ projectName: z.string(), label: z.string(), title: z.string() })
        .nullable(),
      projects: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
  },
  thread_plan_badges: {
    input: z.object({ keys: z.array(z.string()) }),
    output: z.record(z.string(), z.object({ awaitingApproval: z.boolean() })),
  },
  kanvas_overview: {
    input: z
      .object({ projectId: z.string().trim().min(1).max(128).optional() })
      .nullable(),
    output: z.object({
      projects: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          initialized: z.boolean(),
          boardPath: z.string(),
          activeRun: z.boolean(),
          error: z.string().nullable(),
          tasks: z.array(
            z.object({
              id: z.string(),
              title: z.string(),
              state: z.string(),
              group: z.string().optional(),
              groupName: z.string().optional(),
              legacyGroup: z.boolean().optional(),
              kind: z.string().optional(),
              threadId: z.string().optional(),
              ready: z.boolean(),
              blocked: z.boolean(),
            }),
          ),
        }),
      ),
      needs: z.array(
        z.object({
          key: z.string(),
          source: z.enum(["card", "goal", "proposal"]),
          id: z.string(),
          projectId: z.string(),
          projectName: z.string(),
          title: z.string(),
          label: z.string(),
          taskId: z.string().nullable(),
          waitingSince: z.number().nullable(),
          judged: z.boolean().default(false),
          goalId: z.string().nullable().default(null),
          planGate: z.boolean().default(false),
        }),
      ),
    }),
  },
  kanvas_todo: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({
      initialized: z.boolean(),
      boardPath: z.string(),
      activeRun: z.boolean(),
      toolingOutdated: z.boolean(),
      tasks: z.array(
        z.object({ id: z.string(), title: z.string(), group: z.string().optional() }),
      ),
      proposed: z.array(z.object({ id: z.string(), title: z.string() })),
      done: z.array(
        z.object({ id: z.string(), title: z.string(), group: z.string().optional() }),
      ),
    }),
  },
  kanvas_chain_preview: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      taskIds: z.array(z.string().trim().min(1).max(64)).min(1).max(40),
    }),
    output: z.object({
      ok: z.boolean(),
      roots: z.array(z.string()),
      cards: z.array(kanvasChainCardSchema),
      skippedDone: z.array(z.string()),
      issues: z.array(kanvasChainIssueSchema),
    }),
  },
  kanvas_adopt_chain: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      taskIds: z.array(z.string().trim().min(1).max(64)).min(1).max(40),
      finalCheck: z.string().trim().max(2000).optional(),
      limits: z.string().trim().max(1000).optional(),
      startMode: z.enum(["queue", "parallel"]).optional(),
    }),
    output: z.object({ goal: goalViewSchema }),
  },
  kanvas_archive_cards: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      taskIds: z.array(z.string().trim().min(1).max(64)).min(1).max(300),
    }),
    output: z.object({ archived: z.number() }),
  },
  goal_archive: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      runId: z.string().trim().min(1).max(128).optional(),
    }),
    output: z.object({ archived: z.boolean(), cards: z.number(), boardMissing: z.boolean() }),
  },
  archive_list: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({
      goals: z.array(
        z.object({
          archivedAt: z.number(),
          goal: goalViewSchema,
          cards: z.array(
            z.object({ archivedId: z.string(), cardId: z.string(), title: z.string() }),
          ),
        }),
      ),
      cards: z.array(
        z.object({
          archivedId: z.string(),
          cardId: z.string(),
          title: z.string(),
          state: z.string(),
          group: z.string().nullable(),
          archivedAt: z.number(),
          goalId: z.string().nullable(),
          projectId: z.string(),
        }),
      ),
    }),
  },
  archive_restore: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      kind: z.enum(["card", "goal"]),
      archivedId: z.string().trim().min(1).max(256),
    }),
    output: z.object({ restored: z.boolean(), cards: z.number(), goal: goalViewSchema.nullable() }),
  },
  kanvas_approve_tasks: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      taskIds: z.array(z.string().trim().min(1).max(64)).min(1).max(300),
    }),
    output: z.object({ approved: z.number() }),
  },
  kanvas_complete_tasks: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      taskIds: z.array(z.string().trim().min(1).max(64)).min(1).max(300),
    }),
    output: z.object({ completed: z.number() }),
  },
  kanvas_init: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({
      created: z.boolean(),
      boardPath: z.string(),
      installed: z.array(z.string()),
      agentsCreated: z.boolean(),
      agentsUpdated: z.boolean(),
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
      planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
      attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).optional(),
      startMode: z.enum(["queue", "parallel"]).optional(),
      reviewPolicy: reviewPolicySchema.optional(),
      autonomy: runAutonomySchema.optional(),
      planningMode: planningModeSchema.optional(),
      gitCommit: gitCommitPolicySchema.optional(),
      gitBranch: gitBranchPolicySchema.optional(),
      gitPush: gitPushPolicySchema.optional(),
    }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_approve: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      planVersion: z.string().trim().max(200).optional(),
      planGeneration: z.number().int().min(1).optional(),
    }),
    output: z.object({ goal: goalViewSchema }),
  },
  goal_request_changes: {
    input: goalRequestChangesInputSchema,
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
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      runId: z.string().trim().min(1).max(128).optional(),
    }),
    output: z.object({ cleared: z.boolean() }),
  },
  run_create: {
    input: runCreateInputSchema,
    output: z.object({ run: goalViewSchema }),
  },
  run_get: {
    input: z.object({
      runId: z.string().trim().min(1).max(128).optional(),
      threadId: z.string().trim().min(1).max(128).optional(),
      projectId: z.string().trim().min(1).max(128).optional(),
    }),
    output: z.object({
      run: goalViewSchema.nullable(),
      queued: z.array(queuedGoalSchema),
      runs: z.array(goalViewSchema),
      /** Most recently finished runs, newest first, so the stack can keep them beside active work. */
      finished: z.array(goalViewSchema),
    }),
  },
  run_list: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ runs: z.array(goalViewSchema) }),
  },
  run_submit_plan: {
    input: runPlanPayloadSchema.extend({
      runId: z.string().trim().min(1).max(128),
      threadId: z.string().trim().min(1).max(128),
    }),
    output: z.object({ run: goalViewSchema }),
  },
  run_approve: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      planVersion: z.string().trim().min(1).max(200),
      planGeneration: z.number().int().min(1),
      source: z.string().trim().max(64).optional(),
    }),
    output: z.object({ run: goalViewSchema }),
  },
  run_request_changes: {
    input: runRequestChangesInputSchema,
    output: z.object({ run: goalViewSchema }),
  },
  run_pause: {
    input: z.object({ runId: z.string().trim().min(1).max(128) }),
    output: z.object({ run: goalViewSchema }),
  },
  run_resume: {
    input: z.object({ runId: z.string().trim().min(1).max(128) }),
    output: z.object({ run: goalViewSchema }),
  },
  run_cancel: {
    input: z.object({ runId: z.string().trim().min(1).max(128) }),
    output: z.object({ run: goalViewSchema }),
  },
  run_retry_blocked: {
    input: z.object({ runId: z.string().trim().min(1).max(128) }),
    output: z.object({ run: goalViewSchema }),
  },
  run_request_fix: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      instruction: z.string().trim().max(2000).optional(),
    }),
    output: z.object({ run: goalViewSchema, threadId: z.string() }),
  },
  run_clear: {
    input: z.object({ runId: z.string().trim().min(1).max(128) }),
    output: z.object({ cleared: z.boolean() }),
  },
  run_lane_set: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      lane: topologyLaneSchema,
    }),
    output: z.object({ run: goalViewSchema }),
  },
  run_replan: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      lane: runLaneSchema.optional(),
      reason: z.string().trim().max(2000).optional(),
    }),
    output: z.object({ run: goalViewSchema }),
  },
  run_accept: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      comment: z.string().trim().max(2000).optional(),
    }),
    output: z.object({ run: goalViewSchema }),
  },
  run_reject: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      comment: z.string().trim().max(2000).optional(),
    }),
    output: z.object({ run: goalViewSchema }),
  },
  run_accept_result: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      comment: z.string().trim().max(2000).optional(),
    }),
    output: z.object({ run: goalViewSchema }),
  },
  run_send_back: {
    input: z.object({
      runId: z.string().trim().min(1).max(128),
      comment: z.string().trim().max(4000),
    }),
    output: z.object({ run: goalViewSchema }),
  },
  capability_ledger: {
    input: z.null(),
    output: z.object({ entries: z.array(ledgerEntrySchema) }),
  },
  capability_ledger_clear: {
    input: z.null(),
    output: z.object({ cleared: z.number() }),
  },
  run_followups: {
    input: z.object({ runId: z.string().trim().min(1).max(128) }),
    output: z.object({
      created: z.array(z.object({ id: z.string(), title: z.string() })),
      skipped: z.number(),
      mode: z.enum(["goal", "cards"]).optional(),
      goal: z.object({ id: z.string(), title: z.string() }).optional(),
      proposal: z.object({ id: z.string(), title: z.string() }).optional(),
      stale: z.number().optional(),
      reason: z.string().optional(),
    }),
  },
  intake: {
    input: z.object({
      text: z.string().trim().min(1).max(INTAKE_MAX_TEXT),
      title: z.string().trim().max(140).optional(),
      kind: z.string().trim().max(32).optional(),
      deps: z.array(z.string().trim().min(1)).max(COORDINATOR_CARD_DEPS_MAX).optional(),
      projectId: z.string().trim().min(1).max(128),
    }),
    output: z.object({
      created: z.boolean(),
      card: z.object({ id: z.string(), title: z.string() }).nullable(),
    }),
  },
  coordinator: {
    input: z.object({
      message: z.string().trim().min(1).max(4000),
      title: z.string().trim().max(140).optional(),
      projectId: z.string().trim().min(1).max(128),
    }),
    output: z.object({
      threadId: z.string(),
      role: z.string(),
      providerId: z.string(),
      model: z.string(),
      reasoningLevel: z.string(),
      parentThreadId: z.string().nullable(),
      reused: z.boolean(),
      replacedStale: z.boolean(),
    }),
  },
  coordinator_state: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({
      thread: z
        .object({
          threadId: z.string(),
          role: z.string(),
          providerId: z.string(),
          model: z.string(),
          reasoningLevel: z.string(),
          updatedAt: z.number(),
          lastMessage: z.string(),
          usable: z.boolean(),
        })
        .nullable(),
      proposals: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(["goal", "card"]),
          title: z.string(),
          objective: z.string().nullable(),
          doneWhen: z.string().nullable(),
          limits: z.string().nullable(),
          planInput: z.string().nullable(),
          text: z.string().nullable(),
          taskKind: z.string().nullable(),
          deps: z.array(z.string()).nullable(),
          threadId: z.string().nullable(),
          createdAt: z.number(),
        }),
      ),
      checkins: z.array(
        z.object({
          automationId: z.string(),
          name: z.string(),
          cron: z.string(),
          timezone: z.string(),
          message: z.string(),
          createdAt: z.number(),
          autoCreateGoals: z.boolean(),
          autoApprovePlan: z.boolean(),
          autonomy: z.enum(["auto", "supervised"]),
        }),
      ),
      setup: z.object({
        coordinatorBound: z.boolean(),
        planBound: z.boolean(),
        taskKinds: z.array(z.string()),
        unboundTaskKinds: z.array(z.string()),
        unboundTaskRoutes: z.array(z.object({ kind: z.string(), stage: z.string() })),
      }),
    }),
  },
  coordinator_proposal_decide: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      id: z.string().trim().min(1).max(128),
      action: z.enum(["approve", "dismiss", "request_changes"]),
      autonomy: z.enum(["auto", "supervised"]).optional(),
      comment: z.string().max(4000).optional(),
      annotations: z.array(annotationSchema).max(ANNOTATION_SERVER_LIMIT).optional(),
    }),
    output: z.object({
      proposal: z.object({
        id: z.string(),
        kind: z.enum(["goal", "card"]),
        title: z.string(),
        status: z.enum(["approved", "dismissed"]),
        decidedAt: z.number(),
        resultId: z.string().nullable(),
      }),
      goalId: z.string().nullable(),
      card: z.object({ id: z.string(), title: z.string() }).nullable(),
      threadId: z.string().nullable(),
    }),
  },
  coordinator_checkin_create: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      name: z.string().trim().max(120).optional(),
      cron: z.string().trim().min(1).max(100),
      timezone: z.string().trim().min(1).max(100),
      message: z.string().trim().max(COORDINATOR_CHECKIN_MAX_MESSAGE).optional(),
      autoCreateGoals: z.boolean(),
      autoApprovePlan: z.boolean(),
      autonomy: z.enum(["auto", "supervised"]),
    }),
    output: z.object({
      checkin: z.object({
        automationId: z.string(),
        name: z.string(),
        cron: z.string(),
        timezone: z.string(),
        message: z.string(),
        createdAt: z.number(),
        autoCreateGoals: z.boolean(),
        autoApprovePlan: z.boolean(),
        autonomy: z.enum(["auto", "supervised"]),
      }),
    }),
  },
  coordinator_checkin_update: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      automationId: z.string().trim().min(1).max(128),
      name: z.string().trim().max(120).optional(),
      cron: z.string().trim().min(1).max(100),
      timezone: z.string().trim().min(1).max(100),
      message: z.string().trim().max(COORDINATOR_CHECKIN_MAX_MESSAGE).optional(),
      autoCreateGoals: z.boolean(),
      autoApprovePlan: z.boolean(),
      autonomy: z.enum(["auto", "supervised"]),
    }),
    output: z.object({
      checkin: z.object({
        automationId: z.string(),
        name: z.string(),
        cron: z.string(),
        timezone: z.string(),
        message: z.string(),
        createdAt: z.number(),
        autoCreateGoals: z.boolean(),
        autoApprovePlan: z.boolean(),
        autonomy: z.enum(["auto", "supervised"]),
      }),
    }),
  },
  coordinator_checkin_delete: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      automationId: z.string().trim().min(1).max(128),
    }),
    output: z.object({ deleted: z.boolean() }),
  },
  digest_get: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({
      projectId: z.string(),
      text: z.string(),
      entries: z.number(),
      chars: z.number(),
      items: z.array(
        z.object({
          runId: z.string(),
          at: z.number(),
          label: z.enum(["Run", "Goal"]),
          objective: z.string(),
          status: z.enum(["complete", "blocked", "failed"]),
          verified: z.number(),
          total: z.number(),
          note: z.string(),
        }),
      ),
    }),
  },
  digest_clear: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ cleared: z.number() }),
  },
  rules_get: {
    input: z.object({ projectId: z.string().trim().min(1).max(128) }),
    output: z.object({ projectId: z.string(), rules: z.array(projectRuleSchema) }),
  },
  rules_save: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      rules: z.array(z.unknown()),
    }),
    output: z.object({ projectId: z.string(), rules: z.array(projectRuleSchema) }),
  },
  prompts_export: {
    input: z.null(),
    output: z.object({ overrides: z.record(z.string(), z.string()) }),
  },
  prompts_import: {
    input: z.object({ overrides: z.record(z.string(), z.string()) }),
    output: z.object({ values: configViewSchema, applied: z.number() }),
  },
  auto_follow_get: {
    input: z.null(),
    output: z.object({
      policy: z.object({
        enabled: z.boolean(),
        projects: z.array(z.string()),
        kinds: z.array(z.string()),
        maxCards: z.number(),
        maxPerRun: z.number(),
        maxAttempts: z.number(),
        maxMinutes: z.number(),
      }),
      log: z.array(
        z.object({
          at: z.number(),
          parentRunId: z.string(),
          projectId: z.string(),
          outcome: z.string(),
          reason: z.string().optional(),
          timeoutKind: z.enum(["before-run", "running"]).optional(),
          detail: z.string(),
          followUpRunId: z.string().optional(),
        }),
      ),
      metrics: z.object({
        log: z.object({
          created: z.number(),
          approved: z.number(),
          skipped: z.number(),
          awaitingHuman: z.number(),
          timedOut: z.number(),
          timedOutBeforeRun: z.number(),
          timedOutRunning: z.number(),
          skippedByReason: z.record(z.string(), z.number()),
        }),
        goals: z.object({
          total: z.number(),
          byStatus: z.record(z.string(), z.number()),
          autoApproved: z.number(),
          cards: z.number(),
          attempts: z.number(),
          escalations: z.number(),
          terminal: z.number(),
          avgElapsedMs: z.number().nullable(),
        }),
        shadow: z.object({
          total: z.number(),
          proposed: z.number(),
          active: z.number(),
          done: z.number(),
          discarded: z.number(),
          other: z.number(),
          acceptanceRate: z.number().nullable(),
        }),
      }),
    }),
  },
  auto_follow_set: {
    input: z.object({
      enabled: z.boolean().optional(),
      projects: z.array(z.string()).optional(),
      kinds: z.array(z.string()).optional(),
      maxCards: z.number().int().optional(),
      maxPerRun: z.number().int().optional(),
      maxAttempts: z.number().int().optional(),
      maxMinutes: z.number().optional(),
    }),
    output: z.object({
      policy: z.object({
        enabled: z.boolean(),
        projects: z.array(z.string()),
        kinds: z.array(z.string()),
        maxCards: z.number(),
        maxPerRun: z.number(),
        maxAttempts: z.number(),
        maxMinutes: z.number(),
      }),
    }),
  },
  preflight_advice_set: {
    input: preflightAdviceSetSchema,
    output: z.object({ advice: preflightAdviceSchema }),
  },
  preflight_advice_get: {
    input: z.object({
      threadId: z.string().trim().min(1).max(128),
      projectId: z.string().trim().max(128).nullable().optional(),
      text: z.string().max(1000000),
    }),
    output: z.object({ advice: preflightAdviceSchema.nullable() }),
  },
  planning_start: {
    input: z.object({
      projectId: z.string().trim().min(1).max(128),
      projectRoot: z.string().trim().min(1).max(2000).optional(),
      originKind: z.enum(["board", "thread"]).default("thread"),
      originThreadId: z.string().trim().max(128).nullable().optional(),
      targetId: z.string().trim().max(128).nullable().optional(),
      mode: planningModeSchema.optional(),
      lane: runLaneSchema.optional(),
      autonomy: runAutonomySchema.optional(),
      request: z.string().trim().min(1).max(60000),
      doneWhen: z.string().max(4000).optional(),
      limits: z.string().max(4000).optional(),
      planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
      attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).optional(),
      definitionOfDone: z.string().max(60000).optional(),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
  planning_get: {
    input: z.object({ sessionId: z.string().trim().min(1).max(128) }),
    output: z.object({ session: planningSessionSchema.nullable() }),
  },
  planning_list: {
    input: z.object({ projectId: z.string().trim().min(1).max(128).optional() }),
    output: z.object({ sessions: z.array(planningSessionSchema) }),
  },
  planning_answer_questions: {
    input: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      answers: z.array(z.unknown()).min(1).max(100),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
  planning_first_reaction: {
    input: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      text: z.string().trim().min(1).max(4000),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
  planning_interface_pick: {
    input: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      optionId: z.string().trim().min(1).max(64),
      agreementNote: z.string().max(2000).optional(),
      agreesWithFirstReaction: z.boolean().optional(),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
  planning_interface_resolve: {
    input: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      action: z.enum(["answer", "repair"]),
      answer: z.string().max(4000).optional(),
      challenge: z.string().max(4000).optional(),
      repairIds: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
  planning_challenge_interface: {
    input: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      reason: z.string().trim().min(1).max(4000),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
  planning_revise: {
    input: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      feedback: z.string().trim().min(1).max(8000),
      challenge: z.string().max(8000).optional(),
      stage: z.enum(["shape", "plan", "lint"]).optional(),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
  planning_cancel: {
    input: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1).optional(),
      version: z.number().int().min(1).optional(),
    }),
    output: z.object({ session: planningSessionSchema }),
  },
});

// ---- plan review ---------------------------------------------------------
const reviewSchema = z
  .object({
    verdict: z.enum(["approved", "changes_requested"]),
    annotations: z.array(annotationSchema).max(ANNOTATION_SERVER_LIMIT).default([]),
    comment: z
      .string()
      .trim()
      .max(4000)
      .optional()
      .transform((value) => (value === "" ? undefined : value)),
  })
  .superRefine((value, ctx) => {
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
  "Use the Kanvas board (.agents/skills/kanvas/SKILL.md) when the user mentions the board, cards, Kanvas or planning, or when an Orchestrate Goal/Run drives you; do not propose cards for exploratory questions or for work you will implement yourself in the conversation.";
/** The unconditional line earlier versions added to projects; rewritten in place on init. */
const KANVAS_LEGACY_AGENTS_LINE =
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
/** Cap on waiting for a stale worker to stop during plugin load (bb's load budget is 30 s). */
const RELOAD_WORKER_STOP_WAIT_MS = 3_000;

/** Resolves true when the work settles in time, false when the wait runs out. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true, () => true), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
const ORCHESTRATORS_KEY = "orchestrators";
const spawnedCardClaimSchema = z.object({
  threadId: z.string().min(1),
  location: z.object({
    hostId: z.string().optional(),
    rootPath: z.string(),
    path: z.string(),
  }),
  cardId: z.string(),
  projectId: z.string().optional(),
  feed: cardFeedDraftSchema.nullable().optional(),
});
const GOALS_KEY = "goals";
const RUNS_KEY = "runs";
const RUNS_KV_MAX_BYTES = 200_000;
const RUNS_BACKUP_KEY = "runs_backup";
const PREFLIGHT_KEY = "preflightAdvice";
const SPAWNED_CARDS_KEY = "spawnedCards";
const PREFLIGHT_TTL_MS = 30 * 60 * 1000;
const GOAL_MAX_FAILS = 2;
const GOAL_COMMAND_TIMEOUT_MS = 600_000; // chained final checks (cold Go build + lint) exceed 2 minutes
const GOAL_PROTECTED_MAX_BYTES = 5_000_000;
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

let planningPollIntervalMs = 1500;

/** Test seam: let local planning-runner tests poll workflow status quickly. */
export function setPlanningPollIntervalForTests(ms: number | null): void {
  planningPollIntervalMs = ms ?? 1500;
}

export type SyncGuardProbeResult = {
  ok?: boolean;
  exitCode?: number;
  output?: string;
  timedOut?: boolean;
  error?: string | null;
};
export type SyncGuardProbeRequest = {
  hostId?: string;
  cwd: string;
  command: string;
  timeoutMs: number;
};
type SyncGuardProbeHook = (request: SyncGuardProbeRequest) => Promise<SyncGuardProbeResult> | SyncGuardProbeResult;
let syncGuardProbeHook: SyncGuardProbeHook | null = null;
/** Test seam: run the single git probe against a temp repo without spawning a real terminal. */
export function setSyncGuardProbeForTests(probe: SyncGuardProbeHook | null): void {
  syncGuardProbeHook = probe;
}
export type SyncGuardSchedulerHooks = {
  now(): number;
  random(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
};
const defaultSyncGuardSchedulerHooks: SyncGuardSchedulerHooks = {
  now: () => Date.now(),
  random: () => Math.random(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
let syncGuardSchedulerHooksForTests: SyncGuardSchedulerHooks | null = null;
/** Test seam: inject a fake clock/timer for the sync-guard scheduler without real waits. */
export function setSyncGuardSchedulerForTests(hooks: SyncGuardSchedulerHooks | null): void {
  syncGuardSchedulerHooksForTests = hooks;
}
let activeSyncGuardSchedulerDispose: (() => void) | null = null;
// Shared across reloads so a disposed instance's in-flight check serializes with the new one.
const goalSyncLocks = new Map<string, Promise<void>>();
// Shared across reloads so an in-flight baseline/completion write defers checks in the replacement instance.
const syncGuardMutationsInFlight = new Map<
  string,
  { goalId: string; checkoutKey: string; count: number; owners: Map<number, number> }
>();
const syncGuardMutationReleaseListeners = new Set<(goalId: string) => void>();
let nextSyncGuardInstanceToken = 1;
function syncCheckoutKey(hostId: string | undefined, cwd: string): string {
  return `${hostId ?? ""}\u0000${cwd}`;
}
function beginSyncGuardMutation(
  owner: number,
  goalId: string,
  hostId: string | undefined,
  cwd: string,
): string {
  const checkoutKey = syncCheckoutKey(hostId, cwd);
  const key = `${goalId}\u0000${checkoutKey}`;
  let entry = syncGuardMutationsInFlight.get(key);
  if (entry === undefined) {
    entry = { goalId, checkoutKey, count: 0, owners: new Map() };
    syncGuardMutationsInFlight.set(key, entry);
  }
  entry.count += 1;
  entry.owners.set(owner, (entry.owners.get(owner) ?? 0) + 1);
  return key;
}
function endSyncGuardMutation(key: string, owner: number): void {
  const entry = syncGuardMutationsInFlight.get(key);
  if (entry === undefined) return;
  const owned = entry.owners.get(owner) ?? 0;
  if (owned <= 1) entry.owners.delete(owner);
  else entry.owners.set(owner, owned - 1);
  entry.count -= 1;
  if (entry.count > 0) return;
  syncGuardMutationsInFlight.delete(key);
  for (const listener of [...syncGuardMutationReleaseListeners]) {
    try {
      listener(entry.goalId);
    } catch {
      // A disposed listener must not block release.
    }
  }
}
function syncGuardCheckoutHasMutation(checkoutKey: string): boolean {
  for (const entry of syncGuardMutationsInFlight.values()) {
    if (entry.checkoutKey === checkoutKey) return true;
  }
  return false;
}
function syncGuardCheckoutBusyByOtherInstance(owner: number, checkoutKey: string): boolean {
  for (const entry of syncGuardMutationsInFlight.values()) {
    if (entry.checkoutKey === checkoutKey && !entry.owners.has(owner)) return true;
  }
  return false;
}
export type GoalSyncRuntimeTests = {
  checkScope(goalId: string): Promise<unknown>;
  checkProject(projectId: string): Promise<unknown[]>;
  captureBaseline(goalId: string, reason?: string): Promise<void>;
  recordCompletion(goalId: string, reason?: string): Promise<void>;
  applyOverride(args: {
    goalId: string;
    reason: string;
    mode?: OverrideMode;
    paths?: Array<string | SyncPathEntry>;
    threadId: string;
    fingerprint?: string | null;
  }): Promise<unknown>;
  resolve(goalId: string, event: string): Promise<void>;
  prune(goalId: string): void;
  getRecord(goalId: string): GoalSyncRecord | null;
  listRecords(projectId?: string): GoalSyncRecord[];
  readFeedEntries(projectId: string): unknown[];
  getCoordinatorWakeQueue(): unknown;
  setGoalStatusForTests(goalId: string, status: string): void;
  closeBoardWatchersForTests(): void;
  runSweepForTests(now?: number): Promise<void>;
  timerCountForTests(): number;
};
let goalSyncRuntimeTests: GoalSyncRuntimeTests | null = null;
export function setSyncGuardRuntimeForTests(runtime: GoalSyncRuntimeTests | null): void {
  goalSyncRuntimeTests = runtime;
}
export function getSyncGuardRuntimeForTests(): GoalSyncRuntimeTests {
  if (goalSyncRuntimeTests === null) throw new Error("Goal sync guard runtime is not loaded yet.");
  return goalSyncRuntimeTests;
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");
  const previousSyncGuardDispose = activeSyncGuardSchedulerDispose;
  activeSyncGuardSchedulerDispose = null;
  previousSyncGuardDispose?.();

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
  // Unknown override keys in config:v1 are preserved across saves so removed prompt fields are never lost.
  let configUnknownOverrides: Record<string, unknown> = {};

  // ---- execution directives state (plain-thread decisions + deterministic worker env) ----
  const PLAIN_DIRECTIVE_MATCH_TTL_MS = 120_000;
  const DIRECTIVE_ADVICE_TTL_MS = 10 * 60 * 1000;
  const plainDirectiveMatches = new Map<string, { ids: string[]; at: number }>();
  function clearPlainDirectiveMatch(threadId: string): void {
    if (!plainDirectiveMatches.delete(threadId)) return;
    void bb.sdk.threads
      .updatePluginMetadata({ threadId, set: { executionDirectiveIds: [] } })
      .catch((cause: unknown) => {
        bb.log.warn(`execution directive metadata update failed: ${errorText(cause)}`);
      });
  }
  type DirectiveAdviceEntry = {
    threadId: string | null;
    projectId: string | null;
    requestHash: string;
    directiveIds: string[];
    at: number;
  };
  const directiveAdvice = new Map<string, DirectiveAdviceEntry>();
  const directiveEnvProvidersRegistered = new Set<string>();

  function pruneDirectiveAdvice(now = Date.now()): void {
    for (const [key, entry] of directiveAdvice) {
      if (now - entry.at > DIRECTIVE_ADVICE_TTL_MS) directiveAdvice.delete(key);
    }
  }

  function storeDirectiveAdvice(args: {
    threadId?: string;
    projectId?: string | null;
    text: string;
    directiveIds: string[];
  }): void {
    pruneDirectiveAdvice();
    const requestHash = adviceRequestHash(args.text);
    const key = args.threadId ?? `pending:${args.projectId ?? "any"}:${requestHash}`;
    directiveAdvice.set(key, {
      threadId: args.threadId ?? null,
      projectId: args.projectId ?? null,
      requestHash,
      directiveIds: args.directiveIds,
      at: Date.now(),
    });
  }

  function takeDirectiveAdvice(
    threadId: string,
    text: string,
    projectId: string | null,
  ): string[] | null {
    pruneDirectiveAdvice();
    const requestHash = adviceRequestHash(text);
    const direct = directiveAdvice.get(threadId);
    if (direct !== undefined && direct.requestHash === requestHash && direct.threadId === threadId) {
      directiveAdvice.delete(threadId);
      return direct.directiveIds;
    }
    for (const [key, entry] of directiveAdvice) {
      if (entry.threadId !== null) continue;
      if (entry.requestHash !== requestHash) continue;
      if (entry.projectId !== null && entry.projectId !== projectId) continue;
      directiveAdvice.delete(key);
      return entry.directiveIds;
    }
    return null;
  }

  function ensureDirectiveEnvProviders(): void {
    for (const providerId of executionDirectiveProviderIds(configCache.executionDirectives)) {
      if (directiveEnvProvidersRegistered.has(providerId)) continue;
      directiveEnvProvidersRegistered.add(providerId);
      bb.providers.experimental_contributeEnv(providerId, async (context) => {
        const threadId = context.threadId;
        if (threadId === null || threadId === undefined) return [];
        const plain = plainDirectiveMatches.get(threadId);
        const plainMatchedIds = new Set(
          plain !== undefined && Date.now() - plain.at <= PLAIN_DIRECTIVE_MATCH_TTL_MS
            ? plain.ids
            : [],
        );
        let stage: string | undefined;
        try {
          const metadata = await bb.sdk.threads.getPluginMetadata({ threadId });
          const value = (metadata as Record<string, unknown> | null | undefined)?.orchestrateStage;
          if (typeof value === "string") stage = value;
        } catch {
          // Thread metadata is optional; plain-thread matches still apply without it.
        }
        return executionDirectiveEnv(configCache.executionDirectives, {
          providerId,
          ...(stage === undefined ? {} : { stage }),
          plainMatchedIds,
        }).map((entry) => ({
          name: entry.name,
          value: entry.value,
          reason: `Execution directive "${entry.label}"`,
          recordValue: false,
        }));
      });
    }
  }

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
    let stored = await bb.storage.kv.get<Partial<OrchestrateConfig>>(CONFIG_KV_KEY);
    configUnknownOverrides = unknownConfigOverrides(stored);
    if (stored !== undefined) {
      const migrated = migrateLegacyPromptDefaults(stored, (value) => createHash("sha256").update(value).digest("hex"));
      if (migrated.migrated.length > 0) {
        stored = migrated.config;
        await bb.storage.kv.set(CONFIG_KV_KEY, { ...configUnknownOverrides, ...migrated.config });
      }
    }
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

  async function readLegacyConfig(): Promise<Partial<OrchestrateConfig> & Record<string, unknown>> {
    let migrated: Partial<OrchestrateConfig> & Record<string, unknown> = {};
    const dataDir = resolve(SECRET_DIR, "../../..");
    try {
      const { DatabaseSync } = (await import("node:sqlite")) as typeof import("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "bb.db"), { readOnly: true });
      try {
        const rows = db
          .prepare("SELECT key, value FROM plugin_settings WHERE plugin_id = ?")
          .all(bb.pluginId) as Array<{ key: string; value: string }>;
        migrated = parseLegacyConfigRows(rows);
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
  ensureDirectiveEnvProviders();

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
    const customLensNames = new Set<string>();
    for (const lens of values.reviewLenses) {
      if (!REVIEW_LENS_NAME.test(lens.name)) {
        return `Review lens name "${lens.name}" must be a lowercase slug (letters, digits, dashes; max 32 chars, starting with a letter).`;
      }
      if ((BUILTIN_REVIEW_LENSES as readonly string[]).includes(lens.name)) {
        return `Review lens name "${lens.name}" is built in; choose another name.`;
      }
      if (customLensNames.has(lens.name)) return `Duplicate review lens name "${lens.name}".`;
      if (lens.prompt.length < 10) return `Review lens "${lens.name}": prompt must be at least 10 characters.`;
      customLensNames.add(lens.name);
    }
    const allowedLenses = new Set<string>(customLensNames);
    const seenKinds = new Set<string>();
    for (const route of values.taskRoutes) {
      if (seenKinds.has(route.kind)) return `Duplicate task route kind "${route.kind}".`;
      if (route.description.length > 160) return `Task route "${route.kind}": planner guidance is too long (max 160 chars).`;
      seenKinds.add(route.kind);
      for (const [label, stage] of [
        ["stage", route.stage],
        ["escalation stage", route.escalateStage],
        ["review stage", route.reviewStage],
        ["verify stage", route.verifyStage],
        ["acceptance stage", route.acceptanceStage],
      ] as const) {
        if (stage === "" && label !== "stage") continue;
        if ((stages[stage]?.role ?? "").trim() === "") {
          return `Task route "${route.kind}": ${label} "${stage}" is not bound to a role (bind it in Flow or with bb orchestrate stage-set).`;
        }
      }
      for (const lens of route.lenses) {
        if (!allowedLenses.has(lens)) {
          return `Task route "${route.kind}": review lens "${lens}" is not configured for this kind (available: ${[...allowedLenses].join(", ")}).`;
        }
      }
    }
    if (
      !Number.isInteger(values.coordinatorWakeCoalesceMinutes) ||
      values.coordinatorWakeCoalesceMinutes < 0 ||
      values.coordinatorWakeCoalesceMinutes > 60
    ) {
      return "Coordinator wake coalesce window must be an integer between 0 and 60 minutes (0 wakes on the next tick).";
    }
    if (
      !Number.isInteger(values.coordinatorWakeMaxPerHour) ||
      values.coordinatorWakeMaxPerHour < 1 ||
      values.coordinatorWakeMaxPerHour > 12
    ) {
      return "Coordinator wake hourly cap must be an integer between 1 and 12.";
    }
    if (!Number.isInteger(values.stallMinutes) || values.stallMinutes < 1 || values.stallMinutes > 240) {
      return "Stall monitor silence window must be an integer between 1 and 240 minutes.";
    }
    if (!Number.isInteger(values.stallMaxNudges) || values.stallMaxNudges < 0 || values.stallMaxNudges > 5) {
      return "Stall monitor nudges must be an integer between 0 and 5.";
    }
    if (
      !Number.isInteger(values.idleSweepEveryMinutes) ||
      values.idleSweepEveryMinutes < 10 ||
      values.idleSweepEveryMinutes > 1440
    ) {
      return "Idle sweep cooldown after a productive sweep must be an integer between 10 and 1440 minutes.";
    }
    if (
      !Number.isInteger(values.idleSweepIdleMinutes) ||
      values.idleSweepIdleMinutes < 5 ||
      values.idleSweepIdleMinutes > 1440
    ) {
      return "Idle sweep cooldown after an empty sweep must be an integer between 5 and 1440 minutes.";
    }
    if (
      !Number.isInteger(values.idleSweepMaxProposals) ||
      values.idleSweepMaxProposals < 1 ||
      values.idleSweepMaxProposals > 20
    ) {
      return "Idle sweep proposal cap must be an integer between 1 and 20.";
    }
    const directiveProblem = validateExecutionDirectiveList(values.executionDirectives);
    if (directiveProblem !== null) return directiveProblem;
    if (JSON.stringify(values).length > 240000) return "Configuration is too large (max 240 KB).";
    return null;
  }

  function validateExecutionDirectiveList(directives: readonly ExecutionDirective[]): string | null {
    const directiveIds = new Set<string>();
    const directiveLabels = new Set<string>();
    for (const directive of directives) {
      if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(directive.id)) {
        return `Execution directive id "${directive.id}" must be a lowercase slug (max 48 chars).`;
      }
      if (directiveIds.has(directive.id)) return `Duplicate execution directive id "${directive.id}".`;
      if (directive.label.trim() === "") return "Execution directive label cannot be empty.";
      const labelKey = directive.label.trim().toLowerCase();
      if (directiveLabels.has(labelKey)) return `Duplicate execution directive label "${directive.label}".`;
      if (directive.when.trim() === "") return `Execution directive "${directive.label}": match condition cannot be empty.`;
      directiveIds.add(directive.id);
      directiveLabels.add(labelKey);
      if (!isExecutionDirectiveKindSupported(directive.action.kind)) {
        return `Execution directive "${directive.label}": action kind "${directive.action.kind}" requires bb support and cannot be saved yet.`;
      }
      if (directive.action.kind === "prompt") {
        if (directive.action.text.trim() === "") {
          return `Execution directive "${directive.label}": prompt text cannot be empty.`;
        }
      } else if (directive.action.kind === "env") {
        if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(directive.action.providerId)) {
          return `Execution directive "${directive.label}": provider id must be a lowercase slug.`;
        }
        if (directive.action.env.length === 0) {
          return `Execution directive "${directive.label}": add at least one environment variable.`;
        }
        if (directive.action.env.length > MAX_DIRECTIVE_ENV_VARS) {
          return `Execution directive "${directive.label}": at most ${MAX_DIRECTIVE_ENV_VARS} environment variables.`;
        }
        const envNames = new Set<string>();
        for (const entry of directive.action.env) {
          if (!/^[A-Z_][A-Z0-9_]*$/.test(entry.name)) {
            return `Execution directive "${directive.label}": environment name must be uppercase letters, digits and underscores.`;
          }
          if (entry.value.trim() === "") {
            return `Execution directive "${directive.label}": environment value cannot be empty.`;
          }
          if (envNames.has(entry.name)) {
            return `Execution directive "${directive.label}": duplicate environment variable "${entry.name}".`;
          }
          envNames.add(entry.name);
        }
      }
    }
    return null;
  }

  async function saveConfig(values: OrchestrateConfig, apiKey?: string | null) {
    return enqueue(async () => {
      const rawValues = values as unknown as Partial<OrchestrateConfig>;
      const rawDirectiveProblem = Array.isArray(rawValues.executionDirectives)
        ? validateExecutionDirectiveList(rawValues.executionDirectives)
        : null;
      if (rawDirectiveProblem !== null) throw new Error(rawDirectiveProblem);
      const normalized = configWithDefaults(rawValues);
      const problem = validateConfigValues(normalized);
      if (problem !== null) throw new Error(problem);
      const overrides = {
        ...configUnknownOverrides,
        ...Object.fromEntries(
          Object.entries(normalized).filter(
            ([key, value]) => JSON.stringify(value) !== JSON.stringify(CONFIG_DEFAULTS[key as ConfigKey]),
          ),
        ),
      };
      await bb.storage.kv.set(CONFIG_KV_KEY, overrides);
      configCache = normalized;
      ensureDirectiveEnvProviders();
      scheduleCoordinatorWakeFlush();
      refreshCoordinationTimer();
      if (apiKey !== undefined) {
        decisionApiKeyCache = apiKey === null ? "" : apiKey.trim();
        await writeStoredSecret(decisionApiKeyCache);
      }
      bb.realtime.publish(CHANGED, { at: Date.now(), config: true });
      return { values: configView(), apiKeySet: apiKeySet() };
    });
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

  const PROJECT_DIGEST_KEY = "project-digest:v1";
  const PROJECT_RULES_KEY = "project-rules:v1";
  let projectRulesByProject: Record<string, ProjectRule[]> = {};
  const STALL_STATE_KEY = "stall-state:v1";
  const IDLE_SWEEP_STATE_KEY = "idle-sweep-state:v1";
  const COORDINATION_METRICS_KEY = "coordination-metrics:v1";
  const COORDINATOR_WAKE_KEY = "coordinator-wake-queue:v1";
  const PROJECT_DIGEST_CLEARED_KEY = "project-digest-cleared:v1";
  let projectDigest: ProjectDigest = {};
  let projectDigestCleared: DigestCleared = {};

  // Auto-follow state: policy + bounded evidence log (never more than 50 entries).
  const AUTO_FOLLOW_POLICY_KEY = "auto-follow-policy:v1";
  const AUTO_FOLLOW_LOG_KEY = "auto-follow-log:v1";
  const COORDINATOR_THREADS_KEY = "coordinator-threads:v1";
  const COORDINATOR_PROPOSALS_KEY = "coordinator-proposals:v1";
  const COORDINATOR_CHECKINS_KEY = "coordinator-checkins:v1";
  type CoordinatorThreadRecord = {
    threadId: string;
    updatedAt: number;
    role: string;
    providerId: string;
    model: string;
    reasoningLevel: string;
    parentThreadId: string | null;
    lastMessage: string;
  };
  let coordinatorThreads: Record<string, CoordinatorThreadRecord> = {};
  const coordinatorThreadIds = new Set<string>();
  // Pending wake events are persisted on every queue change and reloaded at startup.
  let coordinatorWakeQueue: CoordinatorWakeQueue = emptyCoordinatorWakeQueue();
  let coordinatorWakeInFlight: CoordinatorWakeQueue["pending"] = {};
  let coordinatorWakeFlushRunning = false;
  let coordinatorWakeFlushPending = false;
  let coordinationMetrics: CoordinationMetricsStore = {};
  let coordinatorWakeTimer: ReturnType<typeof setTimeout> | undefined;
  let coordinatorProposals: CoordinatorProposalStore = {};
  let stallState: StallState = {};
  let idleSweepState: IdleSweepState = {};
  let coordinationTimer: ReturnType<typeof setInterval> | undefined;
  let coordinationTickRunning = false;
  refreshCoordinationTimer();
  let coordinatorCheckins: CoordinatorCheckinStore = {};
  const coordinatorRunPolicies = new Map<
    string,
    { projectId: string; threadId: string | null; policy: CoordinatorRunPolicy; expiresAt: number }
  >();
  const COORDINATOR_RUN_POLICY_TTL_MS = 10 * 60 * 1000;
  type AutoFollowLogEntry = {
    at: number;
    parentRunId: string;
    projectId: string;
    outcome: "created" | "skipped" | "approved" | "awaiting-human";
    reason?: string;
    timeoutKind?: "before-run" | "running";
    detail: string;
    followUpRunId?: string;
  };
  type AutoFollowMetrics = {
    log: {
      created: number;
      approved: number;
      skipped: number;
      awaitingHuman: number;
      timedOut: number;
      timedOutBeforeRun: number;
      timedOutRunning: number;
      skippedByReason: Record<string, number>;
    };
    goals: {
      total: number;
      byStatus: Record<string, number>;
      autoApproved: number;
      cards: number;
      attempts: number;
      escalations: number;
      terminal: number;
      avgElapsedMs: number | null;
    };
    shadow: {
      total: number;
      proposed: number;
      active: number;
      done: number;
      discarded: number;
      other: number;
      acceptanceRate: number | null;
    };
  };
  let autoFollowPolicy: AutoFollowPolicy = defaultAutoFollowPolicy();
  let autoFollowLog: AutoFollowLogEntry[] = [];
  const autoFollowTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function normalizeAutoFollowLog(raw: unknown): AutoFollowLogEntry[] {
    if (!Array.isArray(raw)) return [];
    const outcomes = new Set(["created", "skipped", "approved", "awaiting-human"]);
    return raw
      .filter(
        (item): item is AutoFollowLogEntry =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as Record<string, unknown>).parentRunId === "string" &&
          typeof (item as Record<string, unknown>).projectId === "string" &&
          outcomes.has(String((item as Record<string, unknown>).outcome)) &&
          typeof (item as Record<string, unknown>).detail === "string" &&
          typeof (item as Record<string, unknown>).at === "number",
      )
      .map((item) => ({
        ...item,
        ...(typeof (item as Record<string, unknown>).reason === "string"
          ? { reason: String((item as Record<string, unknown>).reason) }
          : {}),
        ...((item as Record<string, unknown>).timeoutKind === "before-run" ||
        (item as Record<string, unknown>).timeoutKind === "running"
          ? { timeoutKind: (item as Record<string, unknown>).timeoutKind as "before-run" | "running" }
          : {}),
      }))
      .slice(-50);
  }

  const CAPABILITY_LEDGER_KEY = "capability-ledger:v1";
  const LEDGER_CHANGED = "orchestrate-ledger";
  let capabilityLedger: Record<string, LedgerEntry> = {};

  function boundStageNames(): string[] {
    return Object.entries(stages)
      .filter(([, value]) => value.role !== "")
      .map(([stage]) => stage);
  }

  /** A configured task-kind route decides the worker stage and extra review lenses. */
  function routeForTask(task: { kind?: string } | undefined): TaskRoute | undefined {
    return taskRouteFor(configCache.taskRoutes, task?.kind);
  }

  function routeLensesForTask(task: { kind?: string } | undefined): string[] {
    return routeForTask(task)?.lenses ?? [];
  }

  function taskUsesUiLens(task: { ui?: boolean; kind?: string } | undefined): boolean {
    return routeTaskUsesUiLens(task, routeForTask(task));
  }

  function customLensesFor(selected: readonly string[]): Array<{ name: string; prompt: string }> {
    const wanted = new Set(selected);
    return configCache.reviewLenses.filter((lens) => wanted.has(lens.name));
  }

  function taskKindForCard(goal: GoalRecord, card: { key: string; kind?: string }): string {
    const task = goal.plan?.tasks.find((item) => item.id === card.key);
    return normalizeTaskKind(card.kind !== undefined && card.kind !== "" ? card.kind : task?.kind);
  }

  function workerStageFor(
    goal: GoalRecord,
    card: { key: string; kind?: string; attempts: number },
    escalated = card.attempts >= 1,
  ): string {
    return resolveWorkerStage({
      route: taskRouteFor(configCache.taskRoutes, taskKindForCard(goal, card)),
      boundStages: boundStageNames(),
      escalated,
    });
  }

  function reviewStageForTask(task: { kind?: string } | undefined): string {
    return resolveReviewStage({ route: routeForTask(task), boundStages: boundStageNames() });
  }

  function verifyStageForTask(task: { kind?: string } | undefined): string {
    return resolveVerifyStage({ route: routeForTask(task), boundStages: boundStageNames() });
  }

  function acceptanceStageForTask(task: { kind?: string } | undefined): string {
    return resolveAcceptanceStage({ route: routeForTask(task), boundStages: boundStageNames() });
  }

  function routeProblemForCard(goal: GoalRecord, card: { key: string; kind?: string }): string | null {
    const route = taskRouteFor(configCache.taskRoutes, taskKindForCard(goal, card));
    return routeStageProblem({ route, task: card.key, boundStages: boundStageNames() });
  }

  function unroutedKindIssue(plan: RunPlan): string | null {
    const configured = configCache.taskRoutes.map((route) => route.kind).join(", ");
    for (const task of plan.tasks) {
      const kind = normalizeTaskKind(task.kind);
      if (kind !== "" && taskRouteFor(configCache.taskRoutes, kind) === undefined) {
        return `Task ${task.id} uses task kind "${kind}", which has no configured route. Configure it in Team settings (available kinds: ${configured === "" ? "none" : configured}) or omit kind.`;
      }
    }
    return null;
  }

  async function persistCapabilityLedger(): Promise<void> {
    try {
      await bb.storage.kv.set(CAPABILITY_LEDGER_KEY, capabilityLedger);
      bb.realtime.publish(LEDGER_CHANGED, { at: Date.now() });
    } catch (error) {
      bb.log.warn(`capability ledger persist failed: ${errorText(error)}`);
    }
  }

  function assignmentWasEscalated(goal: GoalRecord, card: GoalCardState): boolean {
    return card.assignment !== null && card.assignment !== undefined && card.assignment.stage !== workerStageFor(goal, card, false);
  }

  const MAX_CARD_ATTEMPTS_LOG = 4;

  /** Append one settled attempt (verification outcome or human rejection) to the card trail. */
  function appendAttemptLog(
    card: GoalCardState,
    outcome: "passed" | "failed" | "rejected",
    durationMs: number | null,
    failure?: string | null,
  ): void {
    const assignment = card.assignment ?? null;
    if (assignment === null) return;
    // Failure logging happens after the attempt counter increments; pass/reject after a settled pass.
    const attempt = outcome === "failed" ? Math.max(1, card.attempts) : card.attempts + 1;
    const log = card.attemptsLog ?? [];
    if (log.some((entry) => entry.attempt === attempt && entry.outcome === outcome && entry.stage === assignment.stage)) {
      return;
    }
    const failureText = outcome === "passed" ? "" : (failure ?? "").trim();
    const failureClass =
      outcome === "passed" ? null : outcome === "rejected" ? "review" : failureText === "" ? "other" : classifyFailure(failureText);
    card.attemptsLog = [
      ...log,
      {
        attempt,
        stage: assignment.stage,
        role: assignment.role,
        providerId: assignment.providerId,
        model: assignment.model,
        reasoningLevel: assignment.reasoningLevel,
        outcome,
        durationMs: Math.max(0, Math.floor(durationMs ?? 0)),
        at: Date.now(),
        ...(failureClass === null ? {} : { failureClass }),
        ...(failureText === "" ? {} : { failureNote: failureNote(failureText) }),
      },
    ].slice(-MAX_CARD_ATTEMPTS_LOG);
  }

  /** Record one verified card outcome (pass/fail of an attempt) against its assigned tuple. */
  async function recordCapability(
    card: GoalCardState,
    ok: boolean,
    opts?: { escalated?: boolean; durationMs?: number },
  ): Promise<void> {
    const assignment = card.assignment ?? null;
    if (assignment === null) return;
    const durationMs =
      opts?.durationMs ??
      (card.startedAt !== null && card.startedAt !== undefined ? Math.max(0, Date.now() - card.startedAt) : undefined);
    capabilityLedger = ledgerRecord(capabilityLedger, {
      ...assignment,
      kind: assignment.kind ?? "",
      ok,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(opts?.escalated === true ? { escalated: true } : {}),
    });
    await persistCapabilityLedger();
  }

  /** Record a human rejection of a card that had passed verification. */
  async function recordRejection(card: GoalCardState): Promise<void> {
    const assignment = card.assignment ?? null;
    if (assignment === null) return;
    capabilityLedger = ledgerReject(capabilityLedger, { ...assignment, kind: assignment.kind ?? "" });
    await persistCapabilityLedger();
  }

  const FOLLOW_UP_STATUSES = new Set<GoalStatus>([
    "complete",
    "awaiting_acceptance",
    "blocked",
    "failed",
  ]);

  type FollowUpDelivery = {
    created: Array<{ id: string; title: string }>;
    skipped: number;
    mode?: "goal" | "cards";
    goal?: { id: string; title: string };
    proposal?: { id: string; title: string };
    stale?: number;
    reason?: string;
  };

  function followUpModeFor(projectId: string): "goal" | "cards" {
    const override = configCache.followUpModeOverrides?.[projectId];
    return override === "goal" || override === "cards" ? override : configCache.followUpMode;
  }

  function gitBlobHashOf(full: string): string {
    const bytes = readFileSync(full);
    return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  }

  function backlogLocalFile(raw: string | undefined): string | null {
    const file = (raw ?? "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/:\d+(?::\d+)?$/, "");
    if (file === "" || file.startsWith("~") || file.startsWith("/") || /^[a-z]+:\/\//i.test(file)) return null;
    return file;
  }

  function hashLocalBlob(rootPath: string | undefined, file: string): string | null {
    if (rootPath === undefined || rootPath === "") return null;
    const base = resolve(rootPath);
    const full = resolve(base, file);
    if (full !== base && !full.startsWith(`${base}/`)) return null;
    try {
      return gitBlobHashOf(full);
    } catch {
      return null;
    }
  }

  async function freshFollowUpSpecs(goal: GoalRecord): Promise<{ specs: FollowUpSpec[]; stale: number }> {
    const root = goal.location?.rootPath;
    const base = root === undefined || root === "" ? null : resolve(root);
    const raw = followUpSpecs(goal);
    let treeHash: string | null = null;
    if (
      base !== null &&
      raw.some((spec) => spec.scopeHash === undefined && spec.reviewTreeHash !== undefined)
    ) {
      try {
        const snapshot = await inspectWorktreeForGoal(goal);
        if (snapshot.treeHash !== "") treeHash = snapshot.treeHash;
      } catch {
        // Unavailable snapshot means the tree anchor cannot be verified right now.
      }
    }
    let stale = 0;
    const specs = raw.filter((spec) => {
      if (base === null) return true;
      const current = followUpSpecCurrent(
        spec,
        (file) => {
          const full = resolve(base, file);
          if (full !== base && !full.startsWith(`${base}/`)) return null;
          try {
            return gitBlobHashOf(full);
          } catch {
            return null;
          }
        },
        treeHash === null ? undefined : () => treeHash,
      );
      if (!current) stale += 1;
      return current;
    });
    return { specs, stale };
  }

  function existingFollowUpGoal(current: GoalRecord): GoalRecord | undefined {
    return Object.values(goals).find(
      (goal) =>
        goal.projectId === current.projectId &&
        goal.autoFollow?.parentRunId === current.id &&
        goal.status !== "cancelled",
    );
  }

  function liveAutoFollowChildren(parent: GoalRecord): string[] {
    const ids = new Set(parent.autoFollowChildren ?? []);
    for (const goal of Object.values(goals)) {
      if (goal.autoFollow?.parentRunId === parent.id) ids.add(goal.id);
    }
    return [...ids].filter((id) => {
      const child = goals[id];
      return child !== undefined && child.status !== "cancelled";
    });
  }

  function followUpGoalBlock(current: GoalRecord): { reason: string; goal?: GoalRecord } | null {
    const existing = existingFollowUpGoal(current);
    if (existing !== undefined) return { reason: "existing", goal: existing };
    if ((current.autoFollow ?? null) !== null) return { reason: "chain" };
    const active = Object.values(goals).some(
      (goal) =>
        goal.projectId === current.projectId &&
        goal.id !== current.id &&
        goal.status !== "cancelled" &&
        !goalIsFinished(goal.status),
    );
    if (active) return { reason: "active-run" };
    return null;
  }

  async function startAutoFollowGoal(parent: GoalRecord, specs: FollowUpSpec[]): Promise<FollowUpDelivery> {
    const current = goals[parent.id] ?? parent;
    const mode = "goal" as const;
    const block = followUpGoalBlock(current);
    if (block !== null) {
      return {
        created: [],
        skipped: specs.length,
        mode,
        ...(block.goal === undefined ? {} : { goal: { id: block.goal.id, title: block.goal.objective } }),
        reason: block.reason,
      };
    }
    const policy = autoFollowPolicy;
    const snapshot = autoFollowPolicySnapshot(policy);
    const items = specs.map((spec) => spec.title).slice(0, 8);
    const deadlineAt = Date.now() + policy.maxMinutes * 60_000;
    try {
      const created = await createRunRecord({
        projectId: current.projectId,
        objective: buildAutoFollowObjective(current, items),
        doneWhen: current.doneWhen,
        limits: buildAutoFollowLimits(current.id, policy),
        origin: { kind: "board" },
        lane: current.lane,
        autonomy: "supervised",
        provenance: { config: { source: "default" } },
        gitPolicy: configuredGitPolicy(),
        supersedeBlockedParent: current.id,
        autoFollow: {
          parentRunId: current.id,
          maxCards: snapshot.maxCards,
          items,
          policy: snapshot,
          deadlineAt,
          maxPerRun: policy.maxPerRun,
          autoApprove: true,
        },
      });
      scheduleAutoFollowDeadline(created.id);
      await recordAutoFollow({
        parentRunId: current.id,
        projectId: current.projectId,
        outcome: "created",
        detail: `follow-up ${created.id}; ${items.length} item(s); maxCards=${snapshot.maxCards}; kinds=${snapshot.kinds.join(",") || "any"}; maxAttempts=${snapshot.maxAttempts}; maxMinutes=${snapshot.maxMinutes}`,
        followUpRunId: created.id,
      });
      await spawnGoalPlanner(created.id, current.projectId);
      return { created: [], skipped: 0, mode, goal: { id: created.id, title: created.objective } };
    } catch (error) {
      const maxPerRunHit =
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "auto_follow_max_per_run";
      const reason = maxPerRunHit ? "max-per-run" : "create-failed";
      await recordAutoFollow({
        parentRunId: current.id,
        projectId: current.projectId,
        outcome: "skipped",
        reason,
        detail: maxPerRunHit ? "max-per-run" : `create failed: ${errorText(error)}`,
      });
      bb.log.warn(`grouped follow-up goal failed for run ${current.id}: ${errorText(error)}`);
      return { created: [], skipped: specs.length, mode, reason };
    }
  }

  async function queueFollowUpGoalProposal(parent: GoalRecord, specs: FollowUpSpec[]): Promise<FollowUpDelivery> {
    const current = goals[parent.id] ?? parent;
    const mode = "goal" as const;
    const block = followUpGoalBlock(current);
    if (block !== null) {
      return {
        created: [],
        skipped: specs.length,
        mode,
        ...(block.goal === undefined ? {} : { goal: { id: block.goal.id, title: block.goal.objective } }),
        reason: block.reason,
      };
    }
    const policy = autoFollowPolicy;
    const snapshot = autoFollowPolicySnapshot(policy);
    const items = specs.map((spec) => spec.title).slice(0, 8);
    const now = Date.now();
    const input = {
      projectId: current.projectId,
      threadId: null,
      kind: "goal" as const,
      title: `Follow-up for ${current.id}`,
      objective: buildAutoFollowObjective(current, items),
      doneWhen: current.doneWhen,
      limits: buildAutoFollowLimits(current.id, policy),
      followUp: {
        parentRunId: current.id,
        items,
        maxCards: snapshot.maxCards,
        policy: snapshot,
        deadlineAt: now + policy.maxMinutes * 60_000,
        maxPerRun: 1,
      },
      now,
    };
    try {
      return await withCoordinatorProposalWrite(async () => {
        const result = addProposal(coordinatorProposals, input, {});
        if (result.created) {
          coordinatorProposals = result.store;
          await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
          bb.realtime.publish(CHANGED, { at: Date.now() });
        }
        return {
          created: [],
          skipped: 0,
          mode,
          proposal: { id: result.proposal.id, title: result.proposal.title },
          ...(result.created ? {} : { reason: "existing-proposal" }),
        };
      });
    } catch (error) {
      bb.log.warn(`grouped follow-up proposal failed for run ${current.id}: ${errorText(error)}`);
      return { created: [], skipped: specs.length, mode, reason: "proposal-failed" };
    }
  }

  async function boardFollowUpText(goal: GoalRecord): Promise<string> {
    try {
      const { board } = await readBoardAt(boardLocationOfGoal(goal));
      return JSON.stringify(board);
    } catch {
      return "";
    }
  }

  async function proposeFollowUps(goal: GoalRecord): Promise<FollowUpDelivery> {
    const current = goals[goal.id] ?? goal;
    const mode = followUpModeFor(current.projectId);
    if (!FOLLOW_UP_STATUSES.has(current.status)) return { created: [], skipped: 0, mode };
    const { specs: allSpecs, stale } = await freshFollowUpSpecs(current);
    if (allSpecs.length === 0) {
      return stale > 0
        ? { created: [], skipped: stale, stale, mode, reason: "stale" }
        : { created: [], skipped: 0, mode };
    }
    const existingBoardText = await boardFollowUpText(current);
    const specs = allSpecs.filter((spec) => !existingBoardText.includes(spec.marker));
    const skippedExisting = allSpecs.length - specs.length;
    const skippedBase = skippedExisting + stale;
    if (specs.length === 0) {
      return {
        created: [],
        skipped: skippedBase,
        stale,
        mode,
        reason: stale > 0 ? "stale" : "existing",
      };
    }
    if (mode === "goal") {
      const policy = autoFollowPolicy;
      const parentLive = goalById(current.id);
      const priorCreated = parentLive === undefined ? 0 : liveAutoFollowChildren(parentLive).length;
      const decision = autoFollowStartDecision({
        policy,
        projectId: current.projectId,
        parent: { id: current.id, isFollowUp: (current.autoFollow ?? null) !== null },
        specs: specs.length,
        priorCreated,
        hasActiveRun: Object.values(goals).some(
          (item) =>
            item.projectId === current.projectId &&
            item.id !== current.id &&
            !goalIsFinished(item.status),
        ),
      });
      let result: FollowUpDelivery;
      if (decision.ok) {
        result = await startAutoFollowGoal(current, specs);
      } else if (decision.reason === "policy-disabled" || decision.reason === "project-not-allowed") {
        result = await queueFollowUpGoalProposal(current, specs);
      } else {
        result = { created: [], skipped: specs.length, mode, reason: decision.reason };
      }
      return {
        ...result,
        skipped: result.skipped + skippedBase,
        ...(stale > 0 ? { stale } : {}),
        ...(result.reason === undefined && result.proposal !== undefined ? { reason: "proposed" } : {}),
      };
    }
    const existingGoal = existingFollowUpGoal(current);
    if (existingGoal !== undefined) {
      return {
        created: [],
        skipped: skippedBase + specs.length,
        stale,
        mode,
        goal: { id: existingGoal.id, title: existingGoal.objective },
        reason: "existing",
      };
    }
    let created: Array<{ id: string; title: string }> = [];
    let skippedInBoard = 0;
    await mutateGoalBoard(boardLocationOfGoal(current), (board) => {
      const existing = JSON.stringify(board);
      const fresh = specs.filter((spec) => !existing.includes(spec.marker));
      skippedInBoard = specs.length - fresh.length;
      created = [];
      if (fresh.length === 0) return;
      const materialized = materializeCards(board, {
        groupName: `Follow-ups ${current.id}`,
        state: "proposed",
        by: "agent",
        cards: fresh.map((spec) => ({ key: spec.key, title: spec.title, desc: spec.desc, deps: [] })),
      });
      created = fresh.map((spec) => ({ id: materialized.ids[spec.key] ?? "", title: spec.title }));
    });
    bb.realtime.publish(CHANGED, { at: Date.now() });
    return {
      created,
      skipped: skippedBase + skippedInBoard,
      ...(stale > 0 ? { stale } : {}),
      mode,
      ...(created.length === 0 ? { reason: stale > 0 ? "stale" : "existing" } : {}),
    };
  }

  function scheduleFollowUpDiscovery(goal: GoalRecord): void {
    const goalId = goal.id;
    if (!FOLLOW_UP_STATUSES.has(goal.status)) return;
    if (
      configCache.discoverFollowUps !== true &&
      !autoFollowEnabledFor(autoFollowPolicy, goal.projectId)
    ) {
      return;
    }
    void enqueue(async () => {
      // Re-read under the goal queue so a retry that already restarted the run is not given stale follow-ups.
      const current = goals[goalId];
      if (current === undefined || !FOLLOW_UP_STATUSES.has(current.status)) return null;
      const autoFollowEligible = autoFollowEnabledFor(autoFollowPolicy, current.projectId);
      if (configCache.discoverFollowUps !== true && !autoFollowEligible) return null;
      return { current, autoFollowEligible };
    })
      .then(async (target) => {
        if (target === null) return undefined;
        if (target.autoFollowEligible) return maybeStartAutoFollow(target.current);
        const { created, goal: followGoal, reason } = await proposeFollowUps(target.current);
        if (created.length > 0) {
          bb.log.info(`proposed ${created.length} follow-up card(s) for run ${target.current.id}: ${created.map((c) => c.id).join(", ")}`);
        } else if (followGoal !== undefined && reason === undefined) {
          bb.log.info(`proposed grouped follow-up goal ${followGoal.id} for run ${target.current.id}`);
        }
        return undefined;
      })
      .catch((error: unknown) => {
        bb.log.warn(`follow-up discovery failed for run ${goalId}: ${errorText(error)}`);
      });
  }

  // Inject routes and digest into planner prompts so agents skip the `bb orchestrate routes` shell call.
  function plannerPromptSuffix(projectId?: string): string {
    const routes = configCache.taskRoutes;
    const kindNote =
      routes.length === 0
        ? "\n\nConfigured task kinds: none (omit kind)."
        : `\n\nConfigured task kinds (set a task's kind when one matches; its route chooses the worker stage and review lenses):\n${routes
            .map(
              (route) =>
                `- ${route.kind}${route.description === "" ? "" : ` (${route.description})`} -> stage ${route.stage}${routeLensSummary(route)}`,
            )
            .join("\n")}`;
    const digest = projectId === undefined ? "" : projectDigestBlock(projectId);
    const rulesBlock = projectId === undefined ? "" : plannerRulesCatalogBlock(projectRulesFor(projectId));
    return kindNote + (digest === "" ? "" : `\n\n${digest}`) + (rulesBlock === "" ? "" : `\n\n${rulesBlock}`);
  }

  async function workflowPromptOverrides(projectId?: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const skillDir = orchestrateSkillDir();
    for (const [workflowKey, configKey] of Object.entries(WORKFLOW_PROMPT_KEYS)) {
      let prompt = effectivePrompt(configKey).replaceAll("__SKILL_DIR__", () => skillDir);
      if (workflowKey === "reviewUi") prompt = ensureUiReference(prompt, skillDir);
      if (workflowKey === "reviewStandards") prompt = ensureCodingStandardsReference(prompt, skillDir);
      out[workflowKey] = prompt;
    }
    const suffix = plannerPromptSuffix(projectId);
    for (const key of ["plan", "litePlan"]) {
      if (out[key] !== undefined) out[key] += suffix;
    }
    out.taskKinds = suffix;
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

  type ThreadTopology = {
    lane: TopologyLane | null;
    updatedAt: number | null;
    runId?: string | null;
    runStatus?: string | null;
    locked?: boolean;
    planGeneration?: number;
    autonomy?: RunAutonomy;
  };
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
    let stored: ThreadTopology = { lane: null, updatedAt: null };
    try {
      stored = parseThreadTopology(await bb.sdk.threads.getPluginMetadata({ threadId }));
    } catch (error) {
      bb.log.warn(`topology read failed: ${errorText(error)}`);
    }
    const active = activeThreadRun(threadId);
    if (active !== undefined) {
      return {
        lane: active.lane,
        updatedAt: stored.updatedAt ?? active.updatedAt,
        runId: active.id,
        runStatus: active.status,
        locked: laneLockedReason(active.status) !== null,
        planGeneration: active.planGeneration,
        autonomy: active.autonomy,
      };
    }
    const latest = latestThreadRun(threadId);
    const metadataIsNewer =
      stored.lane !== null &&
      stored.updatedAt !== null &&
      (latest === undefined || stored.updatedAt >= latest.updatedAt);
    if (latest !== undefined && !metadataIsNewer) {
      return {
        lane: latest.lane,
        updatedAt: stored.updatedAt ?? latest.updatedAt,
        runId: latest.id,
        runStatus: latest.status,
        locked: true,
        planGeneration: latest.planGeneration,
        autonomy: latest.autonomy,
      };
    }
    return { ...stored, runId: null, runStatus: null, locked: false };
  }
  async function setThreadTopology(threadId: string, lane: TopologyLane, notify: boolean) {
    const active = activeThreadRun(threadId);
    let runMessage: string | null = null;
    let runChanged = false;
    if (active !== undefined && (lane === "direct" || active.lane !== lane)) {
      const result = await applyRunLaneChange(active.id, lane, false);
      runMessage = result.message;
      runChanged = result.changed;
    }
    const updatedAt = Date.now();
    await bb.sdk.threads.updatePluginMetadata({
      threadId,
      set: { topology: { lane, updatedAt } },
    });
    bb.realtime.publish(CHANGED, { at: updatedAt, threadId });
    let notified = false;
    if (notify) {
      try {
        const text =
          active === undefined
            ? `The human changed this thread's Orchestrate topology to ${lane}: ${TOPOLOGY_LANE_LABELS[lane]}. Follow this lane from now (adjust or stop remaining steps as needed), update the header badge if you choose a different lane, and confirm the change.`
            : runMessage ??
              `Run ${active.id}: lane is already ${lane} (planGeneration ${active.planGeneration}).`;
        await sendText(threadId, text);
        notified = true;
      } catch (error) {
        bb.log.warn(`topology notify failed: ${errorText(error)}`);
      }
    }
    void runChanged;
    return { lane, updatedAt, notified };
  }

  // ---- optional decision model -------------------------------------------
  type DecisionConfig = {
    baseUrl: string;
    model: string;
    apiKey: string;
    threshold: number;
    detectorEnabled: boolean;
    inferRunConfigEnabled: boolean;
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
      inferRunConfigEnabled: values.decisionInferRunConfigEnabled !== false,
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
      case "planning-mode":
        return {
          request: subject.slice(0, 4000),
          observed_signals: trimmedContext.slice(0, 2000),
        };
      case "run-config":
        return {
          request: subject.slice(0, 4000),
          observed_signals: trimmedContext.slice(0, 2000),
        };
    }
  }

  async function systemOneRequest(
    config: DecisionConfig,
    state: Record<string, string>,
    questions: Record<string, { type: "choice"; instructions: string; criteria: Record<string, string> }>,
  ): Promise<{ answers: Record<string, unknown>; latencyMs: number }> {
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}/systemone`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({ model: config.model, state, questions }),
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
    return { answers: parsed.answers, latencyMs };
  }

  async function callDecision(
    config: DecisionConfig,
    kind: DecisionKind,
    state: Record<string, string>,
    instructionOverride?: string,
  ): Promise<DecisionOutcome> {
    const { answers, latencyMs } = await systemOneRequest(config, state, {
      decision: {
        type: "choice",
        instructions: instructionOverride ?? decisionInstructions(kind, config.instructions),
        criteria: Object.fromEntries(
          DECISION_OPTIONS[kind].map((option) => [option.label, option.description]),
        ),
      },
    });
    const answer = choiceAnswerSchema.safeParse(answers.decision);
    if (!answer.success) {
      throw new DecisionFailure(
        "response",
        "The decision endpoint's answer was not in System One format.",
      );
    }
    try {
      return decisionFromAnswer(kind, answer.data, config.threshold, config.model, latencyMs);
    } catch (cause) {
      throw new DecisionFailure("response", decisionFailureMessage(cause));
    }
  }

  function decisionFailureMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
  }

  async function callRunConfig(
    config: DecisionConfig,
    state: Record<string, string>,
    includeInvocation: boolean,
  ): Promise<z.infer<typeof runConfigResultSchema>> {
    const criteria = (question: "invocation" | "lane" | "autonomy") =>
      Object.fromEntries(
        CHOICE_OPTIONS[question].map((option) => [option.label, option.description]),
      );
    const questions: Record<
      string,
      { type: "choice"; instructions: string; criteria: Record<string, string> }
    > = {
      lane: {
        type: "choice",
        instructions: questionInstructions("lane", config.instructions),
        criteria: criteria("lane"),
      },
      autonomy: {
        type: "choice",
        instructions: questionInstructions("autonomy", config.instructions),
        criteria: criteria("autonomy"),
      },
    };
    if (includeInvocation) {
      questions.invocation = {
        type: "choice",
        instructions: questionInstructions("invocation", config.instructions),
        criteria: criteria("invocation"),
      };
    }
    const { answers, latencyMs } = await systemOneRequest(config, state, questions);
    if (Object.keys(answers).length === 0) {
      throw new DecisionFailure(
        "response",
        "The decision endpoint's answer was not in System One format.",
      );
    }
    const parseChoice = (name: "lane" | "autonomy"): ChoiceAnswer | undefined => {
      const parsed = choiceAnswerSchema.safeParse(answers[name]);
      return parsed.success ? parsed.data : undefined;
    };
    let invocation: DecisionOutcome | undefined;
    if (includeInvocation) {
      const parsed = choiceAnswerSchema.safeParse(answers.invocation);
      if (parsed.success) {
        try {
          invocation = decisionFromAnswer(
            "invocation",
            parsed.data,
            config.threshold,
            config.model,
            latencyMs,
          );
        } catch {
          invocation = undefined;
        }
      }
    }
    const lane = optionalOutcomeFromChoiceAnswer(
      "lane",
      parseChoice("lane"),
      config.threshold,
      config.model,
      latencyMs,
    );
    const autonomy = optionalOutcomeFromChoiceAnswer(
      "autonomy",
      parseChoice("autonomy"),
      config.threshold,
      config.model,
      latencyMs,
    );
    return {
      status: "ok",
      ...(invocation === undefined ? {} : { invocation }),
      lane,
      autonomy,
      model: config.model,
      latencyMs,
    };
  }

  async function runDecisionRunConfig(
    subject: string,
    context = "",
    includeInvocation = false,
    promptOnly = false,
  ): Promise<z.infer<typeof runConfigResultSchema>> {
    let config: DecisionConfig;
    try {
      config = decisionConfigOrThrow(await rawDecisionConfig());
    } catch (cause) {
      const failure = decisionFailureOf(cause, "");
      return { status: "error", error: { kind: failure.kind, message: failure.message } };
    }
    try {
      const result = await callRunConfig(
        config,
        promptOnly
          ? { prompt: subject.slice(0, 4000) }
          : { request: subject.slice(0, 4000), observed_signals: context.trim().slice(0, 2000) },
        includeInvocation,
      );
      recordDecisionHealth(null);
      return result;
    } catch (cause) {
      const failure = decisionFailureOf(cause, config.baseUrl);
      const error = { kind: failure.kind, message: failure.message } satisfies DecisionError;
      recordDecisionHealth(error);
      return { status: "error", error };
    }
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

  type DirectiveEvaluationMatch = {
    id: string;
    label: string;
    confidence: number;
    threshold: number;
    actionKind: ExecutionDirectiveKind;
  };

  async function evaluateExecutionDirectives(args: {
    text: string;
    threadId?: string;
    projectId?: string | null;
  }): Promise<
    | { status: "ok"; matches: DirectiveEvaluationMatch[]; model: string; latencyMs: number }
    | { status: "skipped"; reason: "no-directives" | "not-configured"; matches: [] }
    | { status: "error"; error: { kind: DecisionErrorKind; message: string } }
  > {
    pruneDirectiveAdvice();
    const cfg = await getConfig();
    const candidates = cfg.executionDirectives.filter(
      (directive) => directive.enabled && directive.scopes.plainThread,
    );
    if (candidates.length === 0) {
      storeDirectiveAdvice({
        ...(args.threadId === undefined ? {} : { threadId: args.threadId }),
        projectId: args.projectId ?? null,
        text: args.text,
        directiveIds: [],
      });
      return { status: "skipped", reason: "no-directives", matches: [] };
    }
    let config: DecisionConfig;
    try {
      config = decisionConfigOrThrow(await rawDecisionConfig());
    } catch {
      return { status: "skipped", reason: "not-configured", matches: [] };
    }
    try {
      const questions: Record<
        string,
        { type: "choice"; instructions: string; criteria: Record<string, string> }
      > = {};
      const byKey = new Map<string, ExecutionDirective>();
      candidates.forEach((directive, index) => {
        const key = directiveDecisionQuestionName(index);
        byKey.set(key, directive);
        const extra = config.instructions.trim();
        questions[key] = {
          type: "choice",
          instructions: `Decide whether the user's execution directive "${directive.label}" applies to this request. Answer only from the provided state; do not invent facts outside it.${extra === "" ? "" : ` ${extra}`}`,
          criteria: directiveDecisionCriteria(directive),
        };
      });
      const { answers, latencyMs } = await systemOneRequest(
        config,
        { prompt: args.text.slice(0, 4000) },
        questions,
      );
      const matches: DirectiveEvaluationMatch[] = [];
      for (const [key, directive] of byKey) {
        const parsed = choiceAnswerSchema.safeParse(answers[key]);
        if (!parsed.success || parsed.data.choice !== "apply") continue;
        const threshold = executionDirectiveThreshold(directive, config.threshold);
        const confidence = parsed.data.confidence;
        if (confidence < threshold) continue;
        matches.push({
          id: directive.id,
          label: directive.label,
          confidence,
          threshold,
          actionKind: directive.action.kind,
        });
      }
      recordDecisionHealth(null);
      storeDirectiveAdvice({
        ...(args.threadId === undefined ? {} : { threadId: args.threadId }),
        projectId: args.projectId ?? null,
        text: args.text,
        directiveIds: matches.map((match) => match.id),
      });
      return { status: "ok", matches, model: config.model, latencyMs };
    } catch (cause) {
      const failure = decisionFailureOf(cause, config.baseUrl);
      const error = { kind: failure.kind, message: failure.message } satisfies DecisionError;
      recordDecisionHealth(error);
      return { status: "error", error };
    }
  }

  function planningModeSignals(
    originKind: "board" | "thread",
    lane: string,
    autonomy: string,
    planInput: string | undefined,
    attachments: readonly unknown[] | undefined,
  ): string {
    return [
      `origin: ${originKind === "thread" ? "thread Run (/orchestrate)" : "board Goal (Kanvas)"}`,
      `lane: ${lane}`,
      `autonomy: ${autonomy}`,
      `plan input: ${(planInput ?? "").trim() === "" ? "none" : "provided"}`,
      `attachments: ${(attachments ?? []).length}`,
    ].join("\n");
  }

  /**
   * Planning strategy for a Run/Goal that did not name one: the configured origin default,
   * or — when `planningModeAuto` is on — the decision model's `planning-mode` answer. Structured
   * is the safer superset so any structured answer applies; a one-shot downgrade only applies
   * when the model is confident at or above `decisionThreshold`.
   */
  async function resolvePlanningModeFor(
    originKind: "board" | "thread",
    subject: string,
    context: string,
    projectId?: string,
  ): Promise<PlanningMode> {
    const cfg = await getConfig();
    const fallback = originKind === "thread" ? cfg.runPlanningMode : cfg.goalPlanningMode;
    if (cfg.planningModeAuto !== true) return fallback;
    try {
      const config = await rawDecisionConfig();
      if (!decisionConfigured(config)) return fallback;
      const decision = await callDecision(
        config,
        "planning-mode",
        decisionStateFor("planning-mode", subject, context),
      );
      recordDecisionHealth(null);
      if (decision.choice === "structured") {
        if (projectId !== undefined) recordCoordinationMetric(projectId, "planningAutoStructured");
        return "structured";
      }
      if (decision.choice === "one-shot" && decision.confident) {
        if (projectId !== undefined) recordCoordinationMetric(projectId, "planningAutoOneShot");
        return "one-shot";
      }
      return fallback;
    } catch (cause) {
      const failure = decisionFailureOf(cause, "");
      recordDecisionHealth({ kind: failure.kind, message: failure.message } satisfies DecisionError);
      return fallback;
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
      inferRunConfigEnabled: config.inferRunConfigEnabled,
      inferRunConfigEffective:
        decisionConfigured(config) && config.detectorEnabled && config.inferRunConfigEnabled,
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
        // Worker threads write kanvas.json directly (kanvas.py); let open pages refetch.
        bb.realtime.publish(CHANGED, { at: Date.now() });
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
  type SpawnedCardClaim = {
    threadId: string;
    location: BoardLocation;
    cardId: string;
    projectId?: string;
    feed?: CardFeedDraft | null;
  };
  const spawnedCards = new Map<string, SpawnedCardClaim>();
  const startingCardWorkers = new Set<string>();

  function cardClaimKey(location: BoardLocation, cardId: string): string {
    return `${location.hostId ?? ""}|${location.path}:${cardId.toUpperCase()}`;
  }

  let persistSpawnedCardsQueue: Promise<void> = Promise.resolve();
  function persistSpawnedCards(): Promise<void> {
    persistSpawnedCardsQueue = persistSpawnedCardsQueue.then(async () => {
      try {
        await bb.storage.kv.set(SPAWNED_CARDS_KEY, Object.fromEntries(spawnedCards));
      } catch (error) {
        bb.log.warn(`could not persist Kanvas worker claims: ${errorText(error)}`);
      }
    });
    return persistSpawnedCardsQueue;
  }

  async function resolveClaimProjectId(claim: SpawnedCardClaim): Promise<string | undefined> {
    if (claim.projectId !== undefined) return claim.projectId;
    try {
      const projects = await bb.sdk.projects.list();
      for (const project of projects) {
        const full = await bb.sdk.projects.get({ projectId: project.id });
        const sources = (full.sources ?? []) as Array<{ path?: unknown }>;
        if (sources.some((source) => source.path === claim.location.rootPath)) return project.id;
      }
    } catch {
      // Legacy claim without projectId: skip rather than guess the project.
    }
    return undefined;
  }

  async function releaseSpawnedCardClaims(threadId: string, lastAssistantText = ""): Promise<void> {
    const claims = [...spawnedCards.entries()].filter(([, claim]) => claim.threadId === threadId);
    if (claims.length === 0) return;
    const releasedKeys: string[] = [];
    for (const [key, claim] of claims) {
      let keep = false;
      let released = false;
      const finished: { card: { title: string; note: string } | null } = { card: null };
      try {
        await mutateGoalBoard(claim.location, (fresh) => {
          const freshTask = boardTaskObject(fresh, claim.cardId);
          if (freshTask === undefined) return;
          if (freshTask.state === "doing" && kanvasTaskOpenQuestion(freshTask)) {
            keep = true;
            return;
          }
          const current = freshTask.started;
          const startedObj =
            current !== null && typeof current === "object" && !Array.isArray(current)
              ? (current as Record<string, unknown>)
              : null;
          const boardClaim = startedObj?.threadId === threadId;
          if (freshTask.state === "doing") {
            if (startedObj?.by === "human") return;
            freshTask.state = "todo";
            delete freshTask.started;
            addBoardTaskNote(
              freshTask,
              `Worker thread ${threadId} ended while this card was still doing; returned to todo.`,
            );
          } else if (boardClaim) {
            if (freshTask.state === "done" || freshTask.state === "review") {
              const notes = Array.isArray(freshTask.notes)
                ? (freshTask.notes as Array<Record<string, unknown>>)
                : [];
              const lastNote = notes[notes.length - 1];
              finished.card = {
                title: String(freshTask.title ?? claim.cardId),
                note: typeof lastNote?.text === "string" ? lastNote.text : "",
              };
            }
            delete freshTask.started;
          }
        });
        released = true;
      } catch (error) {
        bb.log.warn(`could not release spawned card claim for ${claim.cardId}: ${errorText(error)}`);
      }
      if (released && finished.card !== null) {
        const projectId = await resolveClaimProjectId(claim);
        if (projectId !== undefined) {
          await recordStandaloneCardFeed({
            projectId,
            threadId,
            cardId: claim.cardId,
            cardTitle: finished.card.title,
            location: claim.location,
            draft: claim.feed ?? null,
            fallbackSentence:
              feedSentenceFromMessage(lastAssistantText) || feedSentenceFromMessage(finished.card.note),
          });
        }
      }
      if (!keep && released) releasedKeys.push(key);
    }
    if (releasedKeys.length > 0) {
      for (const key of releasedKeys) spawnedCards.delete(key);
      await persistSpawnedCards();
    }
  }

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

  const KANVAS_TOOLING_MARKER = ".agents/skills/kanvas/.tooling-version";
  type KanvasAssets = { html: string; kanvasPy: string; skill: string; version: string };
  let kanvasAssetsPromise: Promise<KanvasAssets> | null = null;
  function kanvasAssets(): Promise<KanvasAssets> {
    kanvasAssetsPromise ??= Promise.all([
      readPluginAsset("kanvas.html"),
      readPluginAsset("kanvas.py"),
      readPluginAsset("SKILL.md"),
    ])
      .then(([html, kanvasPy, skill]) => ({
        html,
        kanvasPy,
        skill,
        version: createHash("sha256")
          .update(kanvasPy)
          .update("\0")
          .update(html)
          .update("\0")
          .update(skill)
          .digest("hex")
          .slice(0, 16),
      }))
      .catch((error: unknown) => {
        kanvasAssetsPromise = null;
        throw error;
      });
    return kanvasAssetsPromise;
  }

  async function kanvasToolingOutdated(location: BoardLocation): Promise<boolean> {
    const [assets, marker, agents] = await Promise.all([
      kanvasAssets(),
      readTextMaybe(location, KANVAS_TOOLING_MARKER),
      readTextMaybe(location, "AGENTS.md"),
    ]);
    if (marker?.trim() !== assets.version) return true;
    return agents !== null && agents.includes(KANVAS_LEGACY_AGENTS_LINE);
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
      const projectId = projectIdFrom(c);
      const location = await boardLocation(projectId);
      const text = await c.req.text();
      const board = parseBoard(text);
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
      const revertedDone = await reconcileBoardDoneCards(projectId, location, board);
      const doing = await reconcileBoardDoingCards(projectId, location, board);
      if (revertedDone || doing.reverted > 0) {
        const current = await readBoardAt(location);
        return jsonResponse({ board: current.board, sha256: current.sha256 });
      }
      return jsonResponse({ board, sha256: saved.sha256 });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 400);
    }
  });

  bb.http.route("GET", "/feed", async (c) => {
    try {
      const projectId = projectIdFrom(c);
      const entries = readFeedEntries(projectId).map((entry) => ({
        ...entry,
        screenshotUrl: entry.hasScreenshot
          ? `/api/v1/plugins/orchestrate/http/feed-image?projectId=${encodeURIComponent(projectId)}&id=${encodeURIComponent(entry.screenshotId ?? entry.id)}`
          : null,
      }));
      return jsonResponse({ entries });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 400);
    }
  });

  // shortcut: scans the newest 500 threads (list is newest activity first); paginate if a project ever has more threads than that.
  bb.http.route("GET", "/running", async (c) => {
    try {
      const projectId = c.req.query("projectId")?.trim() ?? "";
      const projects = await bb.sdk.projects.list({ includePersonal: false });
      const projectNames = new Map(projects.map((project) => [project.id, project.name]));
      const listed = await bb.sdk.threads.list({
        includeHidden: true,
        limit: 500,
        ...(projectId === "" ? {} : { projectId }),
      });
      const running = selectRunningThreads(
        listed.map((thread) => ({
          id: thread.id,
          title: thread.title?.trim() || thread.titleFallback?.trim() || "Untitled thread",
          projectId: thread.projectId,
          projectName: projectNames.get(thread.projectId) ?? "",
          status: thread.status,
          visibility: thread.visibility,
          environmentName: thread.environmentName,
          updatedAt: thread.updatedAt,
          role: null as string | null,
          stage: null as string | null,
          originPluginId: thread.originPluginId,
        })),
      );
      const threads = await Promise.all(
        running.map(async ({ originPluginId, ...row }) => {
          if (originPluginId !== bb.pluginId) return row;
          try {
            const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: row.id });
            return { ...row, ...roleFromMetadata(metadata) };
          } catch {
            return row;
          }
        }),
      );
      return jsonResponse({ threads });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 400);
    }
  });

  bb.http.route("GET", "/feed-image", async (c) => {
    try {
      const projectId = projectIdFrom(c);
      const image = readFeedScreenshot(projectId, c.req.query("id") ?? "");
      if (image === null) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(image.data), {
        headers: {
          "Content-Type": image.type,
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
    } catch (error) {
      return jsonResponse({ error: errorText(error) }, 404);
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
  let stages: Record<string, StageMapValue> = {};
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
      const removedNames = new Set(removed.map((role) => role.name));
      const remainingBound = Object.keys(stages).filter(
        (stage) => !removedNames.has(stages[stage]?.role ?? ""),
      );
      const conflict = routeStageConflict(remainingBound);
      if (conflict !== null) throw conflict;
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
      const remainingBound = Object.keys(stages).filter(
        (stage) => stages[stage]?.role !== name,
      );
      const conflict = routeStageConflict(remainingBound);
      if (conflict !== null) throw conflict;
      roles = next;
      await persistRoles();
      if (dropStageBindingsFor(name)) {
        await bb.storage.kv.set(STAGES_KEY, stages);
        bb.realtime.publish(CHANGED, { at: Date.now() });
      }
      return true;
    });
  }

  function routeStageConflict(boundStages: readonly string[]): PluginCliError | null {
    const bound = new Set(boundStages);
    for (const route of configCache.taskRoutes) {
      for (const [field, label] of [
        ["stage", "stage"],
        ["escalateStage", "escalation stage"],
        ["reviewStage", "review stage"],
        ["verifyStage", "verify stage"],
        ["acceptanceStage", "acceptance stage"],
      ] as const) {
        const stage = route[field];
        if (stage === "" || bound.has(stage)) continue;
        return new PluginCliError(
          `Cannot unbind stage "${stage}": task route "${route.kind}" still uses it as its ${label}`,
          {
            code: "stage_in_use_by_route",
            hint: `Update or remove the route for kind "${route.kind}" first (Orchestrate settings → Team, or RPC config_save).`,
          },
        );
      }
    }
    return null;
  }

  function dropStageBindingsFor(roleName: string): boolean {
    let changed = false;
    for (const stage of Object.keys(stages)) {
      if (stages[stage]?.role === roleName) {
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
    return [...DEFAULT_STAGES, ...extra].map((stage) => {
      const binding = stages[stage];
      const reasoningLevel = binding?.reasoningLevel?.trim() ?? "";
      return {
        stage,
        role: binding?.role ?? "",
        ...(reasoningLevel === "" ? {} : { reasoningLevel }),
      };
    });
  }

  function stageReasoningOverride(stage: string, fallbackStage?: string): string | undefined {
    const direct = stages[stage]?.reasoningLevel?.trim() ?? "";
    if (direct !== "") return direct;
    if (fallbackStage !== undefined) {
      const fallback = stages[fallbackStage]?.reasoningLevel?.trim() ?? "";
      if (fallback !== "") return fallback;
    }
    return undefined;
  }

  async function saveStageBindings(next: StageBinding[]): Promise<StageBinding[]> {
    return enqueue(async () => {
      const map: Record<string, StageMapValue> = {};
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
        const reasoningLevel = binding.reasoningLevel?.trim() ?? "";
        map[binding.stage] =
          reasoningLevel === "" ? { role: binding.role } : { role: binding.role, reasoningLevel };
      }
      const conflict = routeStageConflict(Object.keys(map));
      if (conflict !== null) throw conflict;
      stages = map;
      await bb.storage.kv.set(STAGES_KEY, stages);
      bb.realtime.publish(CHANGED, { at: Date.now() });
      return listStageBindings();
    });
  }

  function roleForSpawn(roleName: string | undefined, stage: string | undefined): Role {
    let effectiveName = roleName;
    if (effectiveName === undefined && stage !== undefined) {
      const bound = stages[stage]?.role;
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
    await releaseSpawnedCardClaims(
      event.thread.id,
      event.outcome === "completed" ? (event.lastAssistantText ?? "") : "",
    );
    clearCoordinatorRunPoliciesForThread(event.thread.id);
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

  bb.events.on("experimental_thread.settled", (event) => {
    const handled = handleSettled(event).catch((error: unknown) => {
      bb.log.error(
        `watchdog handler failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return handled.finally(() => scheduleSyncForThreadEvent(event.thread));
  });

  // A worker thread can be woken after its card was verified (a human-task reply, a follow-up
  // message, a workflow result). Reopen the card until the thread settles again so the board
  // never shows a finished card or an accepted result while its worker is still editing.
  const threadIsBusy = (thread: { status: string }): boolean =>
    ["active", "pending", "starting"].includes(thread.status);
  const threadOccupied = (thread: { status: string }): boolean =>
    threadIsBusy(thread) || thread.status === "stopping";
  const cardAwaitingWorkerReopen = (status: string): boolean =>
    status === "green" || status === "awaiting_review" || status === "blocked";

  async function handleWorkerThreadActivity(thread: {
    id: string;
    status: string;
    runtime?: { displayStatus?: string };
  }): Promise<void> {
    if (!threadIsBusy(thread)) return;
    let owner = Object.values(goals).find((goal) =>
      goal.cards.some(
        (card) =>
          cardAwaitingWorkerReopen(card.status) &&
          (card.workerThreadId === thread.id || card.threadId === thread.id),
      ),
    );
    let targetGoalId = owner?.id ?? null;
    let targetCardKey: string | null = null;
    if (owner !== undefined) {
      targetCardKey =
        owner.cards.find(
          (card) =>
            cardAwaitingWorkerReopen(card.status) &&
            (card.workerThreadId === thread.id || card.threadId === thread.id),
        )?.key ?? null;
    } else {
      // Older Goals (and any spawn path that did not record workerThreadId) still carry the
      // Goal/card identity in the thread's plugin metadata.
      try {
        const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: thread.id });
        const goalId = typeof metadata.orchestrateGoalId === "string" ? metadata.orchestrateGoalId : null;
        const cardKey = typeof metadata.orchestrateGoalCard === "string" ? metadata.orchestrateGoalCard : null;
        if (goalId !== null && cardKey !== null) {
          const goal = goalById(goalId);
          const card = goal?.cards.find(
            (item) =>
              item.key === cardKey && cardAwaitingWorkerReopen(item.status),
          );
          if (goal !== undefined && card !== undefined) {
            targetGoalId = goal.id;
            targetCardKey = card.key;
          }
        }
      } catch (error) {
        bb.log.warn(`goal worker metadata lookup failed for ${thread.id}: ${errorText(error)}`);
      }
    }
    if (targetGoalId === null || targetCardKey === null) return;
    const applied = await enqueue(async () => {
      const current = goalById(targetGoalId);
      if (current === undefined) return null;
      const currentCard = current.cards.find(
        (card) =>
          card.key === targetCardKey &&
          cardAwaitingWorkerReopen(card.status),
      );
      if (currentCard === undefined) return null;
      currentCard.workerThreadId = thread.id;
      const deferReopen = async (): Promise<void> => {
        if (currentCard.workerResumedAt !== null && currentCard.workerResumedAt !== undefined) return;
        currentCard.workerResumedAt = Date.now();
        current.updatedAt = Date.now();
        await persistGoals();
      };
      // Another card holds the Goal's single worker slot, or an awaiting-review card needs the
      // human first: remember the resumed card and let kickGoal reopen it when the slot frees.
      if (current.currentWorkerThreadId !== null && current.currentWorkerThreadId !== thread.id) {
        if (current.status === "running") {
          recordCoordinationMetric(current.projectId, "slotBlocked");
          await deferReopen();
        }
        return null;
      }
      const otherActiveCard = current.cards.find(
        (card) =>
          card.key !== currentCard.key &&
          (card.status === "running" || card.status === "awaiting_review"),
      );
      if (otherActiveCard !== undefined) {
        if (current.status === "running" || current.status === "awaiting_review") {
          recordCoordinationMetric(current.projectId, "slotBlocked");
          await deferReopen();
        }
        return null;
      }
      if (current.status === "paused") {
        await deferReopen();
        return null;
      }
      if (current.currentWorkerThreadId === null) {
        const timedOut = current.autoFollow?.timedOutAt !== null && current.autoFollow?.timedOutAt !== undefined;
        const allowed =
          current.status === "complete" ||
          current.status === "awaiting_acceptance" ||
          current.status === "awaiting_review" ||
          current.status === "running" ||
          (current.status === "blocked" && !timedOut);
        if (!allowed) return null;
      }
      if (current.acceptance !== null && current.acceptance !== undefined) {
        if (current.acceptance.state === "accepted") {
          const superseded = {
            ...current.acceptance,
            state: "superseded" as const,
            decidedAt: Date.now(),
            comment: "Worker thread resumed after acceptance; result re-verification required.",
          };
          current.acceptanceHistory = [...(current.acceptanceHistory ?? []), superseded].slice(-20);
        }
        current.acceptance = null;
      }
      currentCard.status = "running";
      currentCard.threadId = thread.id;
      currentCard.workerResumedAt = null;
      currentCard.pendingReview = null;
      currentCard.feed = null;
      clearReviewHandoffTimer(current.id, currentCard.key);
      currentCard.lastError = null;
      currentCard.startedAt = Date.now();
      currentCard.durationMs = null;
      current.currentWorkerThreadId = thread.id;
      current.status = "running";
      current.blockedKind = null;
      current.error = null;
      current.updatedAt = Date.now();
      const label = runLabel(current);
      await updateGoalBoard(
        current,
        (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = "doing";
          task.started = { at: TRAILING_ISO(new Date()), by: "agent", threadId: thread.id };
          addBoardTaskNote(
            task,
            `${label} resumed: worker thread ${thread.id} started a new turn after the card finished or was blocked. The ${label} re-verifies the card when the thread settles.`,
          );
        },
        currentCard.id,
      );
      await persistGoals();
      return current;
    });
    if (applied !== null) {
      await captureGoalSyncBaseline(applied.id, "worker-reopen");
      bb.log.info(
        `goal ${applied.id} reopened card after worker thread ${thread.id} became active`,
      );
    }
  }

  async function reopenDeferredWorkerCard(
    goalId: string,
  ): Promise<{ projectId: string; cardKey: string; threadId: string } | null> {
    const reopened = await enqueue(async () => {
      const current = goalById(goalId);
      if (current === undefined || current.status !== "running" || current.currentWorkerThreadId !== null) {
        return null;
      }
      const card = current.cards.find(
        (item) =>
          cardAwaitingWorkerReopen(item.status) &&
          item.workerResumedAt !== null &&
          item.workerResumedAt !== undefined &&
          item.workerThreadId !== null &&
          item.workerThreadId !== undefined,
      );
      if (card === undefined || card.workerThreadId === null || card.workerThreadId === undefined) {
        return null;
      }
      const threadId = card.workerThreadId;
      card.status = "running";
      card.threadId = threadId;
      card.workerResumedAt = null;
      card.pendingReview = null;
      card.feed = null;
      clearReviewHandoffTimer(current.id, card.key);
      card.lastError = null;
      card.startedAt = Date.now();
      card.durationMs = null;
      current.currentWorkerThreadId = threadId;
      current.updatedAt = Date.now();
      const label = runLabel(current);
      await updateGoalBoard(
        current,
        (board) => {
          const task = boardTaskObject(board, card.id);
          if (task === undefined) return;
          task.state = "doing";
          task.started = { at: TRAILING_ISO(new Date()), by: "agent", threadId };
          addBoardTaskNote(
            task,
            `${label} resumed: worker thread ${threadId} started a new turn while the Goal was waiting or another card was running. The ${label} re-verifies the card when the thread settles.`,
          );
        },
        card.id,
      );
      await persistGoals();
      return { projectId: current.projectId, cardKey: card.key, threadId };
    });
    if (reopened !== null) await captureGoalSyncBaseline(goalId, "worker-reopen");
    return reopened;
  }

  bb.events.on("experimental_thread.events", (event) =>
    handleWorkerThreadActivity(event.thread).catch((error: unknown) => {
      bb.log.error(
        `goal worker activity handler failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }),
  );

  // The sidebar badge's working dot follows live Orchestrate threads (workers, planners,
  // coordinators), including runs that have no Goal record.
  const publishThreadWorkChanged = (thread: { id: string; originPluginId?: string | null }) => {
    if (thread.originPluginId === bb.pluginId || coordinatorThreadIds.has(thread.id)) {
      bb.realtime.publish(CHANGED, { at: Date.now(), threadId: thread.id });
    }
  };
  bb.events.on("thread.active", ({ thread }) => publishThreadWorkChanged(thread));
  bb.events.on("thread.idle", ({ thread }) => {
    publishThreadWorkChanged(thread);
    scheduleSyncForThreadEvent(thread);
  });
  bb.events.on("thread.failed", ({ thread }) => {
    publishThreadWorkChanged(thread);
    scheduleSyncForThreadEvent(thread);
  });
  bb.events.on("thread.archived", ({ thread }) => {
    publishThreadWorkChanged(thread);
    scheduleSyncForThreadEvent(thread);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    publishThreadWorkChanged(thread);
    scheduleSyncForThreadEvent(thread);
  });
  bb.events.on("turn.failed", (event) => {
    scheduleSyncForThreadEvent({ threadId: event.threadId });
  });

  async function initKanvasAt(location: BoardLocation) {
    const assets = await kanvasAssets();
    const write = (relativePath: string, content: string) =>
      bb.sdk.files.write({ ...locationArgs(location, relativePath), content, createParents: true });
    await Promise.all([
      write(".agents/skills/kanvas/kanvas.py", assets.kanvasPy),
      write(".agents/skills/kanvas/kanvas.html", assets.html),
      write(".agents/skills/kanvas/SKILL.md", assets.skill),
      write(".claude/skills/kanvas/SKILL.md", assets.skill),
    ]);
    await write(KANVAS_TOOLING_MARKER, `${assets.version}\n`);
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
    let agentsUpdated = false;
    let agentsHint: string | null = null;
    const agents = await readTextMaybe(location, "AGENTS.md");
    if (agents === null) {
      await write("AGENTS.md", `# Agent instructions\n\n${KANVAS_AGENTS_LINE}\n`);
      agentsCreated = true;
    } else if (agents.includes(KANVAS_LEGACY_AGENTS_LINE)) {
      await write("AGENTS.md", agents.replaceAll(KANVAS_LEGACY_AGENTS_LINE, KANVAS_AGENTS_LINE));
      agentsUpdated = true;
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
      agentsUpdated,
      agentsHint,
    };
  }

  // ---- goals ------------------------------------------------------------
  let goals: Record<string, GoalRecord> = {};
  let stateDbReady = false;

  function stateDb() {
    const db = bb.storage.database();
    if (!stateDbReady) {
      bb.storage.migrate(db, [
        "CREATE TABLE IF NOT EXISTS protected_snapshots (goal_id TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, content_encoding TEXT NOT NULL, PRIMARY KEY (goal_id, path))",
        "CREATE TABLE IF NOT EXISTS goal_runs (id INTEGER PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS goal_runs_backup (key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS archive_goals (goal_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL, archived_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS archive_cards (archived_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, board_path TEXT NOT NULL, goal_id TEXT, card_id TEXT NOT NULL, payload TEXT NOT NULL, archived_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS archive_deps (project_id TEXT NOT NULL, archived_card_id TEXT NOT NULL, dependent_card_id TEXT NOT NULL, archived_at INTEGER NOT NULL, PRIMARY KEY (project_id, archived_card_id, dependent_card_id))",
        "CREATE TABLE IF NOT EXISTS planning_sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, origin_kind TEXT NOT NULL, origin_thread_id TEXT, target_id TEXT, mode TEXT NOT NULL, lane TEXT NOT NULL, status TEXT NOT NULL, stage TEXT NOT NULL, waiting_for TEXT, generation INTEGER NOT NULL, version INTEGER NOT NULL, workflow_run_id TEXT, error TEXT, payload TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
        "CREATE TABLE IF NOT EXISTS planning_stage_records (session_id TEXT NOT NULL, stage TEXT NOT NULL, generation INTEGER NOT NULL, version INTEGER NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL, workflow_run_id TEXT, output TEXT, receipt TEXT, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, PRIMARY KEY (session_id, stage, generation, attempt))",
        "CREATE TABLE IF NOT EXISTS planning_receipts (session_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, generation INTEGER NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, id))",
        "CREATE INDEX IF NOT EXISTS planning_sessions_project ON planning_sessions (project_id, created_at)",
        "CREATE TABLE IF NOT EXISTS feed_entries (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL, screenshot_type TEXT, screenshot_data TEXT)",
        "CREATE INDEX IF NOT EXISTS feed_entries_project ON feed_entries (project_id, at)",
        "CREATE TABLE IF NOT EXISTS goal_sync (goal_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, cwd TEXT NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)",
        "CREATE INDEX IF NOT EXISTS goal_sync_project ON goal_sync (project_id, updated_at)",
        "CREATE TABLE IF NOT EXISTS protected_workspace_snapshots (goal_id TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, content_encoding TEXT NOT NULL, PRIMARY KEY (goal_id, path))",
      ]);
      const stageColumns = (db.prepare("PRAGMA table_info(planning_stage_records)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
      if (!stageColumns.includes("failure_class")) {
        db.exec("ALTER TABLE planning_stage_records ADD COLUMN failure_class TEXT");
      }
      if (!stageColumns.includes("failure_note")) {
        db.exec("ALTER TABLE planning_stage_records ADD COLUMN failure_note TEXT");
      }
      stateDbReady = true;
    }
    return db;
  }

  // ---- feed entries -----------------------------------------------------
  // Card rows are stored per finished task; reads collapse every card of one Goal/Run into a single
  // Goal row, while standalone Kanvas card runs stay as individual card rows.
  function archivedFeedRunTitle(projectId: string, runId: string): string | null {
    try {
      const row = stateDb()
        .prepare("SELECT payload FROM archive_goals WHERE project_id = ? AND goal_id = ?")
        .get(projectId, runId) as { payload: string } | undefined;
      if (row === undefined) return null;
      const parsed = goalRecordSchema.safeParse(JSON.parse(row.payload));
      return parsed.success ? parsed.data.objective : null;
    } catch {
      return null;
    }
  }

  function readFeedEntries(projectId: string): FeedEntryView[] {
    const rows = stateDb()
      .prepare("SELECT payload FROM feed_entries WHERE project_id = ? ORDER BY at DESC, id ASC")
      .all(projectId) as Array<{ payload: string }>;
    const goalCards = new Map<string, FeedEntryView[]>();
    const out: FeedEntryView[] = [];
    for (const row of rows) {
      const parsed = JSON.parse(row.payload) as FeedEntryView;
      const entry = { ...parsed, hasScreenshot: parsed.hasScreenshot === true };
      if (entry.kind === "card") {
        out.push(entry);
        continue;
      }
      const group = goalCards.get(entry.runId);
      if (group === undefined) goalCards.set(entry.runId, [entry]);
      else group.push(entry);
    }
    for (const [runId, group] of goalCards) {
      const storedTitle = group.find((entry) => typeof entry.runTitle === "string" && entry.runTitle.trim() !== "")
        ?.runTitle;
      const title = storedTitle ?? goals[runId]?.objective ?? archivedFeedRunTitle(projectId, runId) ?? "";
      const summary = summarizeGoalFeedEntries(group, title);
      if (summary !== null) out.push(summary);
    }
    return out.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  }

  async function recordStandaloneCardFeed(args: {
    projectId: string;
    threadId: string;
    cardId: string;
    cardTitle: string;
    location: { hostId: string | null | undefined; rootPath: string };
    draft: CardFeedDraft | null;
    fallbackSentence: string;
  }): Promise<void> {
    const sentence =
      normalizeFeedSentence(args.draft?.sentence ?? "") ||
      normalizeFeedSentence(args.fallbackSentence) ||
      normalizeFeedSentence(args.cardTitle) ||
      normalizeFeedSentence(args.cardId);
    const type: FeedChangeType = args.draft?.type ?? "new";
    const screenshot = args.draft?.screenshot
      ? await readFeedScreenshotBytes(args.location, args.draft.screenshot)
      : null;
    const at = Date.now();
    const id = `card:${args.projectId}:${args.cardId}`;
    const entry: FeedEntryView = {
      id,
      projectId: args.projectId,
      at,
      cardId: args.cardId,
      cardTitle: args.cardTitle,
      runId: `card:${args.cardId}`,
      runLabel: "Card",
      sentence,
      type,
      threadId: args.threadId,
      hasScreenshot: screenshot !== null,
      kind: "card",
    };
    stateDb()
      .prepare(
        "INSERT INTO feed_entries (id, project_id, at, payload, screenshot_type, screenshot_data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, at = excluded.at, payload = excluded.payload, screenshot_type = excluded.screenshot_type, screenshot_data = excluded.screenshot_data",
      )
      .run(
        id,
        entry.projectId,
        at,
        JSON.stringify(entry),
        screenshot?.type ?? null,
        screenshot?.data ?? null,
      );
  }

  function readFeedScreenshot(projectId: string, id: string): { type: string; data: Buffer } | null {
    const row = stateDb()
      .prepare("SELECT screenshot_type, screenshot_data FROM feed_entries WHERE project_id = ? AND id = ?")
      .get(projectId, id) as { screenshot_type: string | null; screenshot_data: string | null } | undefined;
    if (row === undefined || row.screenshot_type === null || row.screenshot_data === null) return null;
    return { type: row.screenshot_type, data: Buffer.from(row.screenshot_data, "base64") };
  }

  async function readFeedScreenshotBytes(
    location: { hostId: string | null | undefined; rootPath: string },
    ref: string,
  ): Promise<{ type: string; data: string } | null> {
    const hostId = location.hostId ?? null;
    try {
      const file = await bb.sdk.files.read({
        ...(hostId === null ? {} : { hostId }),
        path: join(location.rootPath, ref),
        rootPath: location.rootPath,
      });
      const bytes =
        file.contentEncoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content);
      if (bytes.length > FEED_SCREENSHOT_MAX_BYTES) {
        bb.log.warn(`feed screenshot ${ref} is larger than ${FEED_SCREENSHOT_MAX_BYTES} bytes; entry kept without it`);
        return null;
      }
      const type = feedImageType(bytes);
      if (type === null) {
        bb.log.warn(`feed screenshot ${ref} is not a PNG, JPEG, GIF or WebP image; entry kept without it`);
        return null;
      }
      return { type, data: bytes.toString("base64") };
    } catch (error) {
      bb.log.warn(`could not read feed screenshot ${ref}: ${errorText(error)}`);
      return null;
    }
  }

  /** Writes the card's feed entry at finish time, from the agent's draft or the given finish-time fallback. */
  async function recordFeedEntry(
    goal: GoalRecord,
    card: GoalCardState,
    fallbackSentence: string,
  ): Promise<void> {
    const draft = card.feed ?? null;
    const sentence =
      normalizeFeedSentence(draft?.sentence ?? "") ||
      normalizeFeedSentence(fallbackSentence) ||
      normalizeFeedSentence(card.title);
    const type: FeedChangeType = draft?.type ?? "new";
    const at = Date.now();
    const id = feedEntryId(goal.id, card.key);
    const screenshot = draft?.screenshot ? await readFeedScreenshotBytes(goal.location, draft.screenshot) : null;
    const entry: FeedEntryView = {
      id,
      projectId: goal.projectId,
      at,
      cardId: card.id,
      cardTitle: card.title,
      runId: goal.id,
      runLabel: runLabel(goal),
      runTitle: goal.objective,
      sentence,
      type,
      threadId: card.workerThreadId ?? card.threadId ?? null,
      hasScreenshot: screenshot !== null,
    };
    stateDb()
      .prepare(
        "INSERT INTO feed_entries (id, project_id, at, payload, screenshot_type, screenshot_data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, at = excluded.at, payload = excluded.payload, screenshot_type = excluded.screenshot_type, screenshot_data = excluded.screenshot_data",
      )
      .run(
        id,
        entry.projectId,
        at,
        JSON.stringify(entry),
        screenshot?.type ?? null,
        screenshot?.data ?? null,
      );
  }

  function recordGoalFailureFeed(goal: GoalRecord): void {
    const sentence = normalizeFeedSentence(`Planning failed: ${goal.error ?? "unknown error"}`);
    if (sentence === "") return;
    const at = Date.now();
    const entry: FeedEntryView = {
      id: feedEntryId(goal.id, "__planning_error__"),
      projectId: goal.projectId,
      at,
      cardId: "goal",
      cardTitle: goal.objective.slice(0, 120),
      runId: goal.id,
      runLabel: runLabel(goal),
      runTitle: goal.objective,
      sentence,
      type: "fix",
      threadId: goal.plannerThreadId ?? originThreadOf(goal),
      hasScreenshot: false,
    };
    stateDb()
      .prepare(
        "INSERT INTO feed_entries (id, project_id, at, payload, screenshot_type, screenshot_data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, at = excluded.at, payload = excluded.payload, screenshot_type = excluded.screenshot_type, screenshot_data = excluded.screenshot_data",
      )
      .run(entry.id, goal.projectId, at, JSON.stringify(entry), null, null);
  }

  function clearGoalFailureFeed(goalId: string): void {
    stateDb().prepare("DELETE FROM feed_entries WHERE id = ?").run(feedEntryId(goalId, "__planning_error__"));
  }

  function normalizeFeedDraft(input: {
    sentence: string;
    screenshot?: string;
  }): { sentence: string; screenshot: string | null } {
    const sentence = normalizeFeedSentence(input.sentence);
    if (sentence === "") {
      throw new PluginCliError("The feed sentence must not be empty.", { code: "feed_sentence_invalid" });
    }
    let screenshot: string | null = null;
    if (input.screenshot !== undefined) {
      screenshot = normalizeFeedScreenshot(input.screenshot);
      if (screenshot === null) {
        throw new PluginCliError(
          `Feed screenshot "${input.screenshot}" must be a repo-relative PNG, JPEG, GIF or WebP path inside the project.`,
          { code: "feed_screenshot_invalid" },
        );
      }
    }
    return { sentence, screenshot };
  }

  async function recordStandaloneCardFeedDraft(
    input: z.infer<typeof runFeedInputSchema>,
    threadId: string | null,
  ): Promise<string> {
    if (threadId === null) {
      throw new PluginCliError("The feed entry must be reported from the card's worker thread.", {
        code: "thread_required",
      });
    }
    const { sentence, screenshot } = normalizeFeedDraft(input);
    return enqueue(async () => {
      const entry = [...spawnedCards.entries()].find(([, claim]) => claim.threadId === threadId);
      if (entry === undefined) {
        throw new PluginCliError("Only an active worker thread may record its feed entry.", {
          code: "feed_not_owner",
        });
      }
      const [, claim] = entry;
      if (claim.cardId.toLowerCase() !== input.taskKey.toLowerCase()) {
        throw new PluginCliError(`Task ${input.taskKey} is not the Kanvas card in this worker thread.`, {
          code: "feed_task_not_found",
        });
      }
      claim.feed = { sentence, type: input.type, screenshot, at: Date.now() };
      await persistSpawnedCards();
      return `Feed entry saved for card ${claim.cardId} (${input.type}).`;
    });
  }

  async function recordRunCardFeed(
    input: z.infer<typeof runFeedInputSchema> & { runId: string },
    threadId: string | null,
  ): Promise<GoalRecord> {
    if (threadId === null) {
      throw new PluginCliError("The feed entry must be reported from the task's worker thread.", {
        code: "thread_required",
      });
    }
    const { sentence, screenshot } = normalizeFeedDraft(input);
    return enqueue(async () => {
      const current = requireRunById(input.runId);
      if (current.status !== "running" || current.currentWorkerThreadId !== threadId) {
        throw new PluginCliError("Only the active Run/Goal task's current worker thread may record its feed entry.", {
          code: "feed_not_owner",
        });
      }
      const card = current.cards.find((item) => item.key === input.taskKey);
      if (card === undefined) {
        throw new PluginCliError(`Task ${input.taskKey} does not belong to this ${runLabel(current)}.`, {
          code: "feed_task_not_found",
        });
      }
      if (card.status !== "running" || card.threadId !== threadId) {
        throw new PluginCliError(`Task ${card.key} is not running in this worker thread.`, {
          code: "feed_not_owner",
        });
      }
      const draft: CardFeedDraft = { sentence, type: input.type, screenshot, at: Date.now() };
      card.feed = draft;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
  }

  function writeRunsStateDb(serialized: string): void {
    stateDb()
      .prepare(
        "INSERT INTO goal_runs (id, payload, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at",
      )
      .run(serialized, Date.now());
  }

  function readRunsStateDb(): unknown | null {
    const row = stateDb()
      .prepare("SELECT payload FROM goal_runs WHERE id = 1")
      .get() as { payload: string } | undefined;
    return row === undefined ? null : (JSON.parse(row.payload) as unknown);
  }

  function writeRunsBackupDb(source: string, serialized: string): void {
    stateDb()
      .prepare(
        "INSERT INTO goal_runs_backup (key, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at",
      )
      .run(source, serialized, Date.now());
  }

  const planningBadgeSignals = new Map<string, string>();
  const planningStore: PlanningStore = {
    get(id) {
      const row = stateDb()
        .prepare("SELECT payload FROM planning_sessions WHERE id = ?")
        .get(id) as { payload: string } | undefined;
      return row === undefined ? null : (JSON.parse(row.payload) as PlanningSession);
    },
    list(filter) {
      const rows =
        filter?.projectId === undefined
          ? (stateDb()
              .prepare("SELECT payload FROM planning_sessions ORDER BY created_at ASC")
              .all() as { payload: string }[])
          : (stateDb()
              .prepare("SELECT payload FROM planning_sessions WHERE project_id = ? ORDER BY created_at ASC")
              .all(filter.projectId) as { payload: string }[]);
      return rows.map((row) => JSON.parse(row.payload) as PlanningSession);
    },
    save(session) {
      const db = stateDb();
      const serialized = JSON.stringify(session);
      const recordValues = session.stageRecords;
      const receiptValues = session.receipts;
      db.transaction(() => {
        db.prepare(
          "INSERT INTO planning_sessions (id, project_id, origin_kind, origin_thread_id, target_id, mode, lane, status, stage, waiting_for, generation, version, workflow_run_id, error, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, origin_kind = excluded.origin_kind, origin_thread_id = excluded.origin_thread_id, target_id = excluded.target_id, mode = excluded.mode, lane = excluded.lane, status = excluded.status, stage = excluded.stage, waiting_for = excluded.waiting_for, generation = excluded.generation, version = excluded.version, workflow_run_id = excluded.workflow_run_id, error = excluded.error, payload = excluded.payload, updated_at = excluded.updated_at",
        ).run(
          session.id,
          session.projectId,
          session.origin.kind,
          session.origin.threadId,
          session.targetId,
          session.mode,
          session.lane,
          session.status,
          session.stage,
          session.waitingFor,
          session.generation,
          session.version,
          session.inFlight?.workflowRunId ?? null,
          session.error,
          serialized,
          session.createdAt,
          session.updatedAt,
        );
        db.prepare("DELETE FROM planning_stage_records WHERE session_id = ?").run(session.id);
        const insertRecord = db.prepare(
          "INSERT INTO planning_stage_records (session_id, stage, generation, version, attempt, status, workflow_run_id, output, receipt, error, failure_class, failure_note, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        for (const record of recordValues) {
          insertRecord.run(
            session.id,
            record.stage,
            record.generation,
            record.version,
            record.attempt,
            record.status,
            record.workflowRunId,
            record.output === undefined ? null : JSON.stringify(record.output),
            record.receipt === undefined ? null : JSON.stringify(record.receipt),
            record.error,
            record.failureClass ?? null,
            record.failureNote ?? null,
            record.startedAt,
            record.finishedAt,
          );
        }
        db.prepare("DELETE FROM planning_receipts WHERE session_id = ?").run(session.id);
        const insertReceipt = db.prepare(
          "INSERT INTO planning_receipts (session_id, id, kind, generation, version, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        for (const receipt of receiptValues) {
          insertReceipt.run(
            session.id,
            receipt.id,
            receipt.kind,
            receipt.generation,
            receipt.version,
            JSON.stringify(receipt.payload),
            receipt.at,
          );
        }
      })();
      const signal = `${session.status}:${session.stage}:${session.waitingFor ?? ""}`;
      if (planningBadgeSignals.get(session.id) !== signal) {
        planningBadgeSignals.set(session.id, signal);
        bb.realtime.publish(CHANGED, { at: Date.now() });
      }
    },
  };

  function planningPromptsForProject(cfg: OrchestrateConfig, projectId: string): PlanningPromptSnapshot {
    const prompts: PlanningPromptSnapshot = {};
    const fields: Array<[keyof PlanningPromptSnapshot, string]> = [
      ["shape", cfg.shapePrompt],
      ["plan", cfg.planPrompt],
      ["planCritique", cfg.planCritiquePrompt],
      ["litePlan", cfg.litePlanPrompt],
      ["planReview", cfg.planReviewPrompt],
      ["interfaceProposal", cfg.interfaceProposalPrompt],
      ["interfaceHybrid", cfg.interfaceHybridPrompt],
      ["interfaceContrast", cfg.interfaceContrastPrompt],
    ];
    for (const [key, value] of fields) {
      if (value.trim() !== "") prompts[key] = value;
    }
    const suffix = plannerPromptSuffix(projectId);
    for (const key of ["plan", "litePlan"] as const) {
      if (prompts[key] !== undefined) prompts[key] += suffix;
    }
    // One-shot workflow has no editable prompt field; it appends this suffix to its built-in prompt.
    prompts.taskKinds = suffix;
    return prompts;
  }

  async function readSkillReferenceFile(name: string): Promise<{ text: string; skillDir: string }> {
    let lastError: unknown = null;
    for (const base of [
      new URL("./skills/orchestrate/", import.meta.url),
      new URL("../skills/orchestrate/", import.meta.url),
    ]) {
      try {
        const text = await readFile(new URL(`references/${name}`, base), "utf8");
        return { text, skillDir: fileURLToPath(base).replace(/\/+$/, "") };
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`skill reference ${name} could not be loaded: ${errorText(lastError)}`);
  }

  function orchestrateSkillDir(): string {
    for (const base of [
      new URL("./skills/orchestrate/", import.meta.url),
      new URL("../skills/orchestrate/", import.meta.url),
    ]) {
      const dir = fileURLToPath(base).replace(/\/+$/, "");
      if (existsSync(`${dir}/references/ui-review.md`)) return dir;
    }
    throw new Error("skill reference ui-review.md could not be loaded");
  }

  function ensureUiReference(prompt: string, skillDir: string): string {
    if (prompt.includes("references/ui-review.md")) return prompt;
    return `${prompt}\n\nFirst read ${skillDir}/references/ui-review.md and ~/.agents/workflow-ui.md in full (if workflow-ui.md is absent, report the vocabulary gap in unverified instead of guessing).`;
  }

  function ensureCodingStandardsReference(prompt: string, skillDir: string): string {
    if (prompt.includes("references/coding-standards.md")) return prompt;
    return `${prompt}\n\nFirst read ${skillDir}/references/coding-standards.md in full.`;
  }

  function withUiCreationReference(prompt: string, skillDir: string): string {
    if (prompt.includes("references/ui-review.md")) return prompt;
    return `${prompt}\n\nUI creation reference: when this work changes what a user sees or interacts with, read \`${skillDir}/references/ui-review.md\` and \`~/.agents/workflow-ui.md\` in full (if workflow-ui.md is absent, note the vocabulary gap) and apply the applicable interaction states, accessibility floor and rendered/observable evidence.`;
  }

  function replaceSkillDirDeep(value: unknown, skillDir: string): unknown {
    if (typeof value === "string") return value.replaceAll("__SKILL_DIR__", () => skillDir);
    if (Array.isArray(value)) return value.map((item) => replaceSkillDirDeep(item, skillDir));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, replaceSkillDirDeep(item, skillDir)]),
      );
    }
    return value;
  }

  async function planningProjectRoot(projectId: string): Promise<string> {
    const project = await bb.sdk.projects.get({ projectId });
    const sources = (project.sources ?? []) as Array<{ path?: unknown; isDefault?: unknown }>;
    const source = sources.find((item) => item.isDefault === true) ?? sources[0];
    if (source === undefined || typeof source.path !== "string" || source.path === "") {
      throw new Error(`Project ${projectId} has no source folder for planning`);
    }
    return source.path;
  }

  function planningHostThreadIsUsable(thread: unknown, excludeId: string | null): string | null {
    if (thread === null || typeof thread !== "object") return null;
    const row = thread as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : "";
    if (id === "" || id === excludeId) return null;
    if (row.archivedAt !== null && row.archivedAt !== undefined) return null;
    if (row.deletedAt !== null && row.deletedAt !== undefined) return null;
    if (row.originPluginId === "workflows") return null;
    return id;
  }

  async function planningThreadHasAgentMetadata(threadId: string): Promise<boolean> {
    try {
      const metadata = await bb.sdk.threads.getPluginMetadata({ threadId });
      if (metadata === null || typeof metadata !== "object") return false;
      const record = metadata as Record<string, unknown>;
      return typeof record.orchestrateStage === "string" || typeof record.orchestrateRole === "string";
    } catch {
      return false;
    }
  }

  async function selectPlanningHostThread(
    session: PlanningSession,
    excludeThreadId: string | null,
  ): Promise<string | null> {
    if (session.origin.kind === "thread" && session.origin.threadId !== null && session.origin.threadId !== "") {
      return session.origin.threadId;
    }
    const exclude = excludeThreadId ?? null;
    const pinned = session.hostThreadId ?? null;
    if (pinned !== null && pinned !== "" && pinned !== exclude) {
      try {
        const thread = await bb.sdk.threads.get({ threadId: pinned });
        if (
          planningHostThreadIsUsable(thread, exclude) !== null &&
          !(await planningThreadHasAgentMetadata(pinned))
        ) {
          return pinned;
        }
      } catch {
        // Pinned host is gone; pick another live project thread below.
      }
    }
    const listed = await bb.sdk.threads.list({
      projectId: session.projectId,
      limit: 50,
      includeHidden: true,
      archived: false,
    });
    const candidates = Array.isArray(listed) ? listed : [];
    const usable: Array<{ id: string; hidden: boolean }> = [];
    for (const thread of candidates) {
      const id = planningHostThreadIsUsable(thread, exclude);
      if (id === null) continue;
      if (await planningThreadHasAgentMetadata(id)) continue;
      const visibility = (thread as { visibility?: unknown }).visibility;
      usable.push({ id, hidden: visibility === "hidden" });
    }
    return (usable.find((item) => !item.hidden) ?? usable[0])?.id ?? null;
  }

  // `bb workflows run` resolves its project/thread context from the CLI env, and the plugin host has none.
  async function planningWorkflowEnv(session: PlanningSession): Promise<Record<string, string>> {
    const threadId =
      session.origin.kind === "thread" && session.origin.threadId !== null && session.origin.threadId !== ""
        ? session.origin.threadId
        : (session.hostThreadId ?? null);
    if (threadId === null || threadId === "") {
      throw new Error(`Planning session ${session.id} has no pinned thread to run the workflow in`);
    }
    return { BB_THREAD_ID: threadId, BB_PROJECT_ID: session.projectId };
  }

  const planningExecutor: PlanningExecutor = {
    async selectHostThread({ session, excludeThreadId }) {
      return selectPlanningHostThread(session, excludeThreadId ?? null);
    },
    async start({ session, descriptor }) {
      const tuple = await resolveStageHarness(descriptor.stageCandidates, session.origin.threadId);
      const reference = await readSkillReferenceFile(descriptor.script);
      const script = reference.text
        .replaceAll("__PROVIDER__", tuple.providerId)
        .replaceAll("__MODEL__", tuple.model)
        .replaceAll("__REASONING__", tuple.reasoningLevel)
        .replaceAll("__SKILL_DIR__", reference.skillDir);
      const resolvedArgs = replaceSkillDirDeep(descriptor.args, reference.skillDir) as Record<string, unknown>;
      const stagePrompts = resolvedArgs.prompts;
      if (stagePrompts !== null && typeof stagePrompts === "object" && !Array.isArray(stagePrompts)) {
        for (const key of [
          "shape",
          "plan",
          "planCritique",
          "litePlan",
          "oneShot",
          "planReview",
          "interfaceProposal",
          "interfaceHybrid",
          "interfaceContrast",
        ]) {
          const value = (stagePrompts as Record<string, unknown>)[key];
          if (typeof value === "string") {
            (stagePrompts as Record<string, unknown>)[key] = withUiCreationReference(value, reference.skillDir);
          }
        }
      }
      const fitted = fitStageArgs(session.stage, resolvedArgs);
      if (fitted.dropped.length > 0) {
        bb.log.warn(
          `orchestrate planning: dropped ${fitted.dropped.join(", ")} from ${session.stage} args to fit the CLI argv limit`,
        );
      }
      const argsJson = JSON.stringify(fitted.args);
      const result = await runBbCli(
        [
          "workflows",
          "run",
          "--script",
          script,
          "--args",
          argsJson,
          "--json",
        ],
        { timeoutMs: 30_000, cwd: session.projectRoot, env: await planningWorkflowEnv(session) },
      );
      const parsed = parseCliJson(result.stdout) as { runId?: unknown } | null;
      if (parsed === null || typeof parsed.runId !== "string" || parsed.runId === "") {
        throw new Error("bb workflows run did not return a workflow run id");
      }
      return { runId: parsed.runId };
    },
    async status(runId, session) {
      const result = await runBbCli(["workflows", "status", runId, "--json"], {
        timeoutMs: 20_000,
        cwd: session.projectRoot,
        env: await planningWorkflowEnv(session),
      });
      const parsed = parseCliJson(result.stdout) as Record<string, unknown> | null;
      if (parsed === null) throw new Error(`bb workflows status ${runId} returned no JSON`);
      let payload = parsed.result;
      if (parsed.resultAvailable === true && (payload === null || payload === undefined)) {
        // Large results are omitted from the status summary; the run record in history carries them.
        const history = await runBbCli(["workflows", "history", runId, "--limit", "1", "--json"], {
          timeoutMs: 20_000,
          cwd: session.projectRoot,
          env: await planningWorkflowEnv(session),
        });
        const firstLine = history.stdout.trim().split(/\r?\n/, 1)[0] ?? "";
        const record = parseCliJson(firstLine) as Record<string, unknown> | null;
        if (record !== null && record.result !== undefined && record.result !== null) payload = record.result;
      }
      const status = typeof parsed.status === "string" ? parsed.status : "unknown";
      return {
        status,
        result: payload,
        error: typeof parsed.error === "string" ? parsed.error : null,
      };
    },
    async stop(runId, session) {
      await runBbCli(["workflows", "stop", runId, "--json"], {
        timeoutMs: 20_000,
        cwd: session.projectRoot,
        env: await planningWorkflowEnv(session),
      });
    },
  };

  const planningRunner = new PlanningRunner({
    store: planningStore,
    executor: planningExecutor,
    repoFiles: listRepoFiles,
    pollIntervalMs: planningPollIntervalMs,
    log: (message) => bb.log.warn(`planning: ${message}`),
    onSettled: (session) => {
      void reconcileBoardGoalPlanning(session).catch((error: unknown) => {
        bb.log.warn(`goal structured planning sync failed: ${errorText(error)}`);
      });
    },
    onRevision: (session) => {
      void handleBoardGoalPlanningRevision(session).catch((error: unknown) => {
        bb.log.warn(`goal structured planning revision sync failed: ${errorText(error)}`);
      });
    },
  });

  async function startPlanningSession(input: {
    projectId: string;
    projectRoot?: string;
    origin: PlanningOrigin;
    targetId?: string | null;
    mode?: PlanningMode;
    lane?: "lite" | "full";
    autonomy?: "supervised" | "auto";
    request: string;
    doneWhen?: string;
    limits?: string;
    planInput?: string;
    attachments?: Array<{ name: string; content: string }>;
    definitionOfDone?: string;
  }): Promise<PlanningSession> {
    const cfg = await getConfig();
    const projectRoot = input.projectRoot ?? (await planningProjectRoot(input.projectId));
    const contractDigest = await buildContractDigest(projectRoot).catch(() => "");
    return planningRunner.start({
      projectId: input.projectId,
      projectRoot,
      origin: input.origin,
      targetId: input.targetId ?? null,
      mode:
        input.mode ??
        (await resolvePlanningModeFor(
          input.origin.kind,
          input.request,
          planningModeSignals(input.origin.kind, input.lane ?? "full", input.autonomy ?? "supervised", input.planInput, input.attachments),
          input.projectId,
        )),
      lane: input.lane ?? "full",
      autonomy: input.autonomy ?? "supervised",
      request: input.request,
      doneWhen: input.doneWhen ?? "",
      limits: input.limits ?? "",
      planInput: input.planInput ?? "",
      attachments: input.attachments ?? [],
      definitionOfDone: input.definitionOfDone ?? cfg.definitionOfDone,
      contractDigest,
      prompts: planningPromptsForProject(cfg, input.projectId),
    });
  }

  const isRunsKvPointer = (value: unknown): boolean =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { storedInSqlite?: unknown }).storedInSqlite === true;

  // Snapshot contents can exceed the 256KB kv limit; keep them in SQLite and only paths/shas in kv.
  function storeProtectedSnapshots(goalId: string, files: GoalProtectedFile[]): void {
    const db = stateDb();
    const remove = db.prepare("DELETE FROM protected_snapshots WHERE goal_id = ?");
    const insert = db.prepare(
      "INSERT INTO protected_snapshots (goal_id, path, content, content_encoding) VALUES (?, ?, ?, ?)",
    );
    db.transaction(() => {
      remove.run(goalId);
      for (const file of files) {
        if (file.content !== null && file.contentEncoding !== null) {
          insert.run(goalId, file.path, file.content, file.contentEncoding);
        }
      }
    })();
  }

  function loadProtectedSnapshots(goalId: string): Map<string, { content: string; contentEncoding: "utf8" | "base64" }> {
    const rows = stateDb()
      .prepare("SELECT path, content, content_encoding FROM protected_snapshots WHERE goal_id = ?")
      .all(goalId) as { path: string; content: string; content_encoding: string }[];
    return new Map(
      rows.map((row) => [
        row.path,
        { content: row.content, contentEncoding: row.content_encoding as "utf8" | "base64" },
      ]),
    );
  }

  function storeWorkspaceProtectedSnapshots(goalId: string, files: GoalProtectedFile[]): void {
    const db = stateDb();
    const remove = db.prepare("DELETE FROM protected_workspace_snapshots WHERE goal_id = ?");
    const insert = db.prepare(
      "INSERT INTO protected_workspace_snapshots (goal_id, path, content, content_encoding) VALUES (?, ?, ?, ?)",
    );
    db.transaction(() => {
      remove.run(goalId);
      for (const file of files) {
        if (file.content !== null && file.contentEncoding !== null) {
          insert.run(goalId, file.path, file.content, file.contentEncoding);
        }
      }
    })();
  }

  function loadWorkspaceProtectedSnapshots(
    goalId: string,
  ): Map<string, { content: string; contentEncoding: "utf8" | "base64" }> {
    const rows = stateDb()
      .prepare("SELECT path, content, content_encoding FROM protected_workspace_snapshots WHERE goal_id = ?")
      .all(goalId) as { path: string; content: string; content_encoding: string }[];
    return new Map(
      rows.map((row) => [
        row.path,
        { content: row.content, contentEncoding: row.content_encoding as "utf8" | "base64" },
      ]),
    );
  }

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

  const rawWorkspaceLocationOfGoal = (goal: GoalRecord): BoardLocation => {
    const source = goal.workspace ?? goal.location;
    return { hostId: source.hostId ?? undefined, rootPath: source.rootPath, path: goal.location.path };
  };

  // Rollback flag: off keeps the canonical checkout everywhere execution happens.
  const workspaceLocationOfGoal = (goal: GoalRecord): BoardLocation =>
    configCache.goalWorktreeEnabled
      ? rawWorkspaceLocationOfGoal(goal)
      : boardLocationOfGoal(goal);

  const goalIsTerminal = (status: GoalStatus): boolean => GOAL_TERMINAL_STATUSES.includes(status);
  // Settled for execution: no worker/planner is running, but acceptance may still be pending.
  const goalIsFinished = (status: GoalStatus): boolean =>
    goalIsTerminal(status) || status === "awaiting_acceptance";

  function latestPassingFinalCheckAt(goal: GoalRecord): number | null {
    const attempts = goal.finalCheckAttempts ?? [];
    for (let index = attempts.length - 1; index >= 0; index -= 1) {
      const attempt = attempts[index];
      if (attempt !== undefined && attempt.ok) return attempt.at;
    }
    return null;
  }

  function closeGoalAcceptance(
    goal: GoalRecord,
    state: "accepted" | "superseded",
    comment: string | null,
  ): void {
    const now = Date.now();
    const previous = goal.acceptance ?? null;
    const entry = {
      state,
      requestedAt: previous?.requestedAt ?? now,
      decidedAt: now,
      comment,
      finalCheckAt: previous?.finalCheckAt ?? latestPassingFinalCheckAt(goal) ?? now,
      reasons: previous?.reasons ?? [],
    };
    goal.acceptance = entry;
    goal.acceptanceHistory = [...(goal.acceptanceHistory ?? []), entry].slice(-20);
    goal.status = "complete";
    goal.updatedAt = now;
  }
  const goalShort = (text: string, max = 60): string => text.replace(/\s+/g, " ").trim().slice(0, max);

  async function persistGoals(): Promise<void> {
    const stored: Record<string, GoalRecord> = {};
    for (const [id, goal] of Object.entries(goals)) {
      stored[id] = {
        ...goal,
        protectedFiles: goal.protectedFiles.map((file) => ({
          path: file.path,
          sha256: file.sha256,
          content: null,
          contentEncoding: null,
        })),
        ...(goal.workspace
          ? {
              workspace: {
                ...goal.workspace,
                protectedFiles: goal.workspace.protectedFiles.map((file) => ({
                  path: file.path,
                  sha256: file.sha256,
                  content: null,
                  contentEncoding: null,
                })),
              },
            }
          : {}),
      };
    }
    const serialized = JSON.stringify(stored);
    writeRunsStateDb(serialized);
    const bytes = Buffer.byteLength(serialized, "utf8");
    try {
      if (bytes <= RUNS_KV_MAX_BYTES) await bb.storage.kv.set(RUNS_KEY, stored);
      else await bb.storage.kv.set(RUNS_KEY, { storedInSqlite: true, bytes, at: Date.now() });
    } catch (error) {
      bb.log.warn(`runs kv mirror failed: ${errorText(error)}`);
    }
    for (const goal of Object.values(goals)) {
      if (goal.status === "complete") await pruneGoalSyncRecord(goal.id);
    }
    await recordGoalDigests();
    bb.realtime.publish(CHANGED, { at: Date.now() });
  }

  // Keep the plugin-owned project digest in step with terminal Runs/Goals.
  async function recordGoalDigests(): Promise<void> {
    let next = projectDigest;
    let changed = false;
    for (const goal of Object.values(goals)) {
      const entry = digestEntryForGoal(goal);
      if (entry === null) continue;
      if (entry.at <= (projectDigestCleared[goal.projectId] ?? 0)) continue;
      const result = addDigestEntry(next, goal.projectId, entry);
      next = result.digest;
      changed = changed || result.changed;
    }
    if (!changed) return;
    projectDigest = next;
    try {
      await bb.storage.kv.set(PROJECT_DIGEST_KEY, next);
    } catch (error) {
      bb.log.warn(`project digest persist failed: ${errorText(error)}`);
    }
  }

  function digestEntriesFor(projectId: string): DigestEntry[] {
    const clearedAt = projectDigestCleared[projectId] ?? 0;
    return (projectDigest[projectId] ?? []).filter((entry) => entry.at > clearedAt);
  }

  function pruneClearedDigest(digest: ProjectDigest, cleared: DigestCleared): ProjectDigest {
    const out: ProjectDigest = {};
    for (const [projectId, entries] of Object.entries(digest)) {
      const kept = entries.filter((entry) => entry.at > (cleared[projectId] ?? 0));
      if (kept.length > 0) out[projectId] = kept;
    }
    return out;
  }

  function projectDigestBlock(projectId: string): string {
    return formatDigestBlock(digestEntriesFor(projectId));
  }

  type PreflightAdvice = z.infer<typeof preflightAdviceSchema>;
  const preflightAdvice = new Map<string, PreflightAdvice>();
  const earlySettleEvents = new Map<string, { event: PluginThreadSettledEvent; at: number }>();

  function rememberEarlySettle(event: PluginThreadSettledEvent): void {
    const now = Date.now();
    for (const [key, item] of earlySettleEvents) {
      if (now - item.at > 60_000) earlySettleEvents.delete(key);
    }
    while (earlySettleEvents.size >= 100) {
      const oldest = earlySettleEvents.keys().next().value;
      if (oldest === undefined) break;
      earlySettleEvents.delete(oldest);
    }
    earlySettleEvents.set(event.thread.id, { event, at: now });
  }

  function takeEarlySettle(threadId: string): PluginThreadSettledEvent | undefined {
    const item = earlySettleEvents.get(threadId);
    if (item === undefined) return undefined;
    earlySettleEvents.delete(threadId);
    return item.event;
  }

  function adviceRequestHash(text: string): string {
    return requestHashOf(stripOrchestrateInvocation(text, []).text);
  }

  async function persistPreflightAdvice(): Promise<void> {
    await bb.storage.kv.set(PREFLIGHT_KEY, Object.fromEntries(preflightAdvice));
  }

  async function storePreflightAdvice(args: z.infer<typeof preflightAdviceSetSchema>): Promise<PreflightAdvice> {
    const now = Date.now();
    for (const [key, item] of preflightAdvice) {
      if (now - item.at > PREFLIGHT_TTL_MS) preflightAdvice.delete(key);
    }
    const requestHash = adviceRequestHash(args.text);
    const projectId = args.projectId ?? null;
    const key = args.threadId ?? `pending:${projectId ?? "any"}:${requestHash}`;
    const advice: PreflightAdvice = {
      threadId: key,
      projectId,
      requestHash,
      lane: args.lane ?? null,
      autonomy: args.autonomy,
      source: args.source,
      ...(args.invocationOverridden === undefined ? {} : { invocationOverridden: args.invocationOverridden }),
      ...(args.overriddenBy === undefined ? {} : { overriddenBy: args.overriddenBy }),
      choices: args.choices,
      ...(args.model === undefined ? {} : { model: args.model }),
      ...(args.latencyMs === undefined ? {} : { latencyMs: args.latencyMs }),
      at: now,
    };
    preflightAdvice.set(key, advice);
    await persistPreflightAdvice();
    return advice;
  }

  async function lookupPreflightAdvice(
    threadId: string,
    text: string,
    projectId?: string | null,
  ): Promise<PreflightAdvice | null> {
    const now = Date.now();
    const requestHash = adviceRequestHash(text);
    let pruned = false;
    const consume = async (key: string, advice: PreflightAdvice): Promise<PreflightAdvice> => {
      preflightAdvice.delete(key);
      await persistPreflightAdvice();
      return advice;
    };
    const matches = (advice: PreflightAdvice): boolean => {
      if (now - advice.at > PREFLIGHT_TTL_MS) return false;
      if (advice.requestHash !== requestHash) return false;
      if (advice.threadId === threadId) return true;
      if (!advice.threadId.startsWith("pending:")) return false;
      if (advice.projectId != null && advice.projectId !== projectId) return false;
      return true;
    };
    const direct = preflightAdvice.get(threadId);
    if (direct !== undefined && matches(direct)) return consume(threadId, direct);
    for (const [key, advice] of preflightAdvice) {
      if (now - advice.at > PREFLIGHT_TTL_MS) {
        preflightAdvice.delete(key);
        pruned = true;
        continue;
      }
      if (matches(advice)) return consume(key, advice);
    }
    if (pruned) await persistPreflightAdvice();
    return null;
  }

  function activeGoal(projectId: string): GoalRecord | undefined {
    return Object.values(goals)
      .filter(
        (goal) =>
          goal.projectId === projectId && goal.status !== "queued" && !goalIsFinished(goal.status),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))[0];
  }

  function queuedGoals(projectId: string): GoalRecord[] {
    return Object.values(goals)
      .filter((goal) => goal.projectId === projectId && goal.status === "queued")
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Every non-terminal Goal of a project, in UI/creation order (queued last). */
  function projectActiveGoals(projectId: string): GoalRecord[] {
    const queuedRank = (goal: GoalRecord): number => (goal.status === "queued" ? 1 : 0);
    return Object.values(goals)
      .filter((goal) => goal.projectId === projectId && !goalIsTerminal(goal.status))
      .sort(
        (a, b) =>
          queuedRank(a) - queuedRank(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );
  }

  /** Goals still creating their plan/cards (planning or awaiting plan approval). */
  function setupInProgress(projectId: string, excludeGoalId?: string): boolean {
    return Object.values(goals).some(
      (goal) =>
        goal.projectId === projectId &&
        goal.id !== excludeGoalId &&
        (goal.status === "planning" || goal.status === "awaiting_approval"),
    );
  }


  function latestGoal(projectId: string): GoalRecord | undefined {
    const active = activeGoal(projectId);
    if (active !== undefined) return active;
    return Object.values(goals)
      .filter((goal) => goal.projectId === projectId)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))[0];
  }

  function requireGoal(projectId: string): GoalRecord {
    const goal = latestGoal(projectId);
    if (goal === undefined) {
      throw new PluginCliError(`No active Run or Goal for project ${projectId}.`, { code: "goal_not_found" });
    }
    return goal;
  }

  function goalById(goalId: string): GoalRecord | undefined {
    return goals[goalId] ?? Object.values(goals).find((goal) => goal.id === goalId);
  }

  function resolveGoalForMutation(projectId: string, expectedRunId?: string): GoalRecord {
    const current =
      expectedRunId === undefined ? requireGoal(projectId) : requireRunById(expectedRunId);
    if (current.projectId !== projectId) {
      throw new PluginCliError(
        expectedRunId === undefined
          ? `${runLabel(current)} does not belong to project ${projectId}.`
          : `Run ${expectedRunId} does not belong to project ${projectId}.`,
        { code: expectedRunId === undefined ? "goal_not_found" : "run_not_found" },
      );
    }
    return current;
  }

  function requireRunById(runId: string): GoalRecord {
    const run = goalById(runId);
    if (run === undefined) {
      throw new PluginCliError(`No Run ${runId}.`, { code: "run_not_found" });
    }
    return run;
  }

  function originThreadOf(run: GoalRecord): string | null {
    return run.origin.kind === "thread" ? run.origin.threadId : null;
  }

  function activeThreadRun(threadId: string): GoalRecord | undefined {
    return Object.values(goals).find(
      (run) =>
        run.origin.kind === "thread" &&
        run.origin.threadId === threadId &&
        run.status !== "queued" &&
        !goalIsFinished(run.status),
    );
  }

  function latestThreadRun(threadId: string): GoalRecord | undefined {
    return Object.values(goals)
      .filter((run) => run.origin.kind === "thread" && run.origin.threadId === threadId)
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))[0];
  }

  type GoalNotice = { sig: string; at: number; text: string };
  const recentGoalNotices = new Map<string, GoalNotice>();
  const reviewHandoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const REVIEW_HANDOFF_TIMEOUT_MS = 90 * 60 * 1000;
  const REVIEW_DIGEST_MAX_CHARS = 16000;
const REVIEW_DELTA_DIGEST_MAX_CHARS = 6000;

  function notifyGoalOrigin(
    goal: GoalRecord,
    text: string,
    opts?: { kind?: "action" | "progress" },
  ): void {
    if (opts?.kind === "progress") return;
    if (/plan approved|executing \d+ card/i.test(text)) return;
    const actionableStatus =
      goal.status === "awaiting_review" ||
      goal.status === "awaiting_acceptance" ||
      goal.status === "blocked" ||
      goal.status === "complete" ||
      goal.status === "failed" ||
      goal.status === "paused";
    const actionableCard = goal.cards.some((card) => card.status === "blocked" || card.status === "awaiting_review");
    const actionablePlanning = /requested changes|replan requested/i.test(text);
    if (!actionableStatus && !actionableCard && !actionablePlanning) return;
    const threadId = originThreadOf(goal) ?? goal.originThreadId;
    if (threadId === null) return;
    const compactText =
      (text.length > 900 ? `${text.slice(0, 900)}…` : text) +
      `\n— inspect: bb orchestrate goal-status --project ${goal.projectId} --json`;
    const now = Date.now();
    const sig = compactText.replace(/\s+/g, " ").trim().slice(0, 2000);
    const recent = recentGoalNotices.get(goal.id);
    if (recent !== undefined && recent.sig === sig && now - recent.at < 120_000) return;
    if (
      recent !== undefined &&
      now - recent.at < 15_000 &&
      /^(Goal|Run) .+ blocked/i.test(text) &&
      /(blocked:|awaiting_review|needs your review)/i.test(recent.text)
    ) {
      return;
    }
    recentGoalNotices.set(goal.id, { sig, at: now, text: compactText });
    void sendText(threadId, compactText).catch((error: unknown) => {
      bb.log.warn(`goal origin notify failed: ${errorText(error)}`);
    });
  }

  function announceGoalFailure(goal: GoalRecord): void {
    recordGoalFailureFeed(goal);
    notifyGoalOrigin(goal, goalSummary(goal));
    enqueueCoordinatorGoalEvent(goal);
  }

  function reviewHandoffTimerKey(runId: string, cardKey: string): string {
    return `${runId}:${cardKey}`;
  }

  function clearReviewHandoffTimer(runId: string, cardKey: string): void {
    const key = reviewHandoffTimerKey(runId, cardKey);
    const timer = reviewHandoffTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      reviewHandoffTimers.delete(key);
    }
  }

  function scheduleReviewHandoffTimeout(
    runId: string,
    projectId: string,
    cardKey: string,
    pendingAt: number,
  ): void {
    const key = reviewHandoffTimerKey(runId, cardKey);
    clearReviewHandoffTimer(runId, cardKey);
    const timer = setTimeout(() => {
      reviewHandoffTimers.delete(key);
      void (async () => {
        const reason = `review workflow did not return evidence within ${Math.round(REVIEW_HANDOFF_TIMEOUT_MS / 60_000)} minutes`;
        const applied = await enqueue(async () => {
          const current = goals[runId];
          if (current === undefined || current.projectId !== projectId || current.status !== "running") {
            return null;
          }
          const card = current.cards.find((candidate) => candidate.key === cardKey || candidate.id === cardKey);
          if (
            card === undefined ||
            card.status !== "running" ||
            (card.pendingReview ?? null) === null ||
            card.pendingReview?.at !== pendingAt
          ) {
            return null;
          }
          card.pendingReview = null;
          card.status = "blocked";
          card.lastError = reason;
          const owner = card.threadId ?? null;
          card.threadId = null;
          if (current.currentWorkerThreadId === owner || current.currentWorkerThreadId !== null) {
            current.currentWorkerThreadId = null;
          }
          current.updatedAt = Date.now();
          await persistGoals();
          return { goal: current, card };
        });
        if (applied === null) return;
        await updateGoalBoard(
          applied.goal,
          (board) => {
            const task = boardTaskObject(board, applied.card.id);
            if (task === undefined) return;
            task.state = "todo";
            delete task.started;
            const label = applied.goal.origin.kind === "thread" ? "Run" : "Goal";
            addBoardTaskNote(task, `${label} blocked: ${reason}\\n\\nThe review handoff timed out.`);
          },
          applied.card.id,
        );
        const label = runLabel(applied.goal);
        notifyGoalOrigin(applied.goal, `${label} ${applied.goal.id}: card ${applied.card.key} blocked: ${reason}`);
        requestKick(projectId);
      })().catch((error: unknown) => {
        bb.log.warn(`review handoff timeout failed: ${errorText(error)}`);
      });
    }, REVIEW_HANDOFF_TIMEOUT_MS);
    timer.unref?.();
    reviewHandoffTimers.set(key, timer);
  }

  async function blockCardWithReason(
    runId: string,
    projectId: string,
    cardKey: string,
    reason: string,
  ): Promise<boolean> {
    let barrierGoalId: string | null = null;
    let barrierKey: string | null = null;
    let parkedThreadId: string | null = null;
    try {
      const applied = await enqueue(async () => {
        const current = goals[runId];
        if (current === undefined || current.projectId !== projectId || current.status !== "running") {
          return null;
        }
        const card = current.cards.find((candidate) => candidate.key === cardKey || candidate.id === cardKey);
        if (card === undefined || card.status !== "running") return null;
        barrierGoalId = current.id;
        const barrierMeta = syncMetaFor(current);
        barrierKey = beginSyncGuardMutation(
          syncGuardInstanceToken,
          current.id,
          barrierMeta.hostId,
          barrierMeta.cwd,
        );
        parkedThreadId = card.threadId ?? null;
        clearReviewHandoffTimer(runId, card.key);
        card.pendingReview = null;
        card.status = "blocked";
        card.lastError = reason;
        card.threadId = null;
        if (current.currentWorkerThreadId !== null) current.currentWorkerThreadId = null;
        current.updatedAt = Date.now();
        await persistGoals();
        return { goal: current, card };
      });
      if (applied === null) return false;
      if (parkedThreadId !== null) {
        try {
          await bb.sdk.threads.stop({ threadId: parkedThreadId });
        } catch (error) {
          bb.log.warn(`blocked card worker stop failed: ${errorText(error)}`);
        }
      }
      await recordGoalSyncCompletion(applied.goal.id, "card-parked", { scheduleProject: false });
      await updateGoalBoard(
        applied.goal,
        (board) => {
          const task = boardTaskObject(board, applied.card.id);
          if (task === undefined) return;
          task.state = "todo";
          delete task.started;
          const label = runLabel(applied.goal);
          addBoardTaskNote(task, `${label} blocked: ${reason}`);
        },
        applied.card.id,
      );
      const label = runLabel(applied.goal);
      notifyGoalOrigin(applied.goal, `${label} ${applied.goal.id}: card ${applied.card.key} blocked: ${reason}`);
      requestKick(projectId);
      return true;
    } finally {
      if (barrierGoalId !== null) {
        if (barrierKey !== null) endSyncGuardMutation(barrierKey, syncGuardInstanceToken);
        noteGoalSyncMutation(barrierGoalId);
      }
    }
  }

  /** Park a running card (or just note any active card) with a typed escalation to the human or coordinator. */
  async function escalateCard(args: {
    projectId: string;
    threadId: string | null;
    cardKey?: string;
    kind: string;
    target: string;
    text: string;
  }): Promise<{
    goalId: string;
    card: { id: string; key: string; title: string };
    parked: boolean;
    kind: EscalationKind;
    target: EscalationTarget;
    coordinatorWake: "queued" | "disabled" | "not_applicable";
  }> {
    const cfg = await getConfig();
    if (!cfg.escalationEnabled) {
      throw new PluginCliError("Escalations are disabled in Orchestrate settings.", {
        code: "escalation_disabled",
        hint: "Ask the human in your thread reply, or turn on Escalations in Settings → Orchestrate.",
      });
    }
    if (isCoordinatorThread(args.threadId ?? undefined)) {
      throw new PluginCliError("The coordinator cannot park cards: note the card or propose work instead.", {
        code: "coordinator_must_propose",
        hint: "Leave card control and approvals to the human; the coordinator proposes and notes.",
      });
    }
    let escalation: Escalation;
    try {
      escalation = normalizeEscalation({ kind: args.kind, target: args.target, text: args.text });
    } catch (error) {
      throw new PluginCliError(errorText(error), { code: "escalation_invalid" });
    }
    let barrierGoalId: string | null = null;
    let barrierKey: string | null = null;
    let parkedThreadId: string | null = null;
    try {
    const applied = await enqueue(async () => {
      const active = projectActiveGoals(args.projectId);
      const requestedCard = args.cardKey?.trim() ?? "";
      let goal: GoalRecord | undefined;
      let card: GoalCardState | undefined;
      if (requestedCard !== "") {
        const matches: Array<{ goal: GoalRecord; card: GoalCardState }> = [];
        for (const candidate of active) {
          const found = candidate.cards.find(
            (item) => item.key === requestedCard || item.id.toUpperCase() === requestedCard.toUpperCase(),
          );
          if (found !== undefined) matches.push({ goal: candidate, card: found });
        }
        const picked =
          matches.find((item) => item.card.status === "running") ??
          matches.find((item) => item.goal.currentWorkerThreadId === args.threadId) ??
          matches[0];
        if (picked !== undefined) {
          goal = picked.goal;
          card = picked.card;
        }
      } else if (args.threadId !== null) {
        const owned = active.find(
          (candidate) =>
            candidate.currentWorkerThreadId === args.threadId &&
            candidate.cards.some((item) => item.status === "running"),
        );
        if (owned !== undefined) {
          goal = owned;
          card = owned.cards.find((item) => item.status === "running");
        }
      }
      if (goal === undefined || card === undefined) {
        throw new PluginCliError(
          requestedCard === ""
            ? "No running card for this thread to escalate; pass cardKey (Kanvas card id or card key)."
            : `No active card ${requestedCard} in project ${args.projectId}.`,
          { code: "escalation_card_not_found" },
        );
      }
      if (
        card.status === "running" &&
        goal.currentWorkerThreadId !== null &&
        args.threadId !== null &&
        goal.currentWorkerThreadId !== args.threadId
      ) {
        throw new PluginCliError(`Card ${card.id} is being worked by another thread; leave it to its worker.`, {
          code: "escalation_card_busy",
          hint: "Report the conflict in your own thread reply or ask the human to pause the Goal.",
        });
      }
      const noteText = escalationNoteText(escalation);
      const parked = card.status === "running";
      if (parked) {
        barrierGoalId = goal.id;
        const barrierMeta = syncMetaFor(goal);
        barrierKey = beginSyncGuardMutation(
          syncGuardInstanceToken,
          goal.id,
          barrierMeta.hostId,
          barrierMeta.cwd,
        );
        parkedThreadId = card.threadId ?? null;
        clearReviewHandoffTimer(goal.id, card.key);
        card.pendingReview = null;
        card.status = "blocked";
        card.lastError = escalationLastError(escalation);
        card.threadId = null;
        if (goal.currentWorkerThreadId !== null) goal.currentWorkerThreadId = null;
        goal.updatedAt = Date.now();
      }
      await updateGoalBoard(
        goal,
        (board) => {
          const task = boardTaskObject(board, card.id);
          if (task === undefined) return;
          if (parked) {
            task.state = "todo";
            delete task.started;
          }
          addBoardTaskNote(task, noteText);
        },
        card.id,
      );
      await persistGoals();
      return { goal, card, parked };
    });
    if (applied.parked) {
      if (parkedThreadId !== null) {
        try {
          await bb.sdk.threads.stop({ threadId: parkedThreadId });
        } catch (error) {
          bb.log.warn(`escalation worker stop failed: ${errorText(error)}`);
        }
      }
      await recordGoalSyncCompletion(applied.goal.id, "card-parked", { scheduleProject: false });
    }
    const label = runLabel(applied.goal);
    notifyGoalOrigin(
      applied.goal,
      `${label} ${applied.goal.id}: card ${applied.card.key} ${applied.parked ? "blocked" : "noted"}: escalates to the ${escalation.target} (${escalation.kind}): ${escalation.text}`,
    );
    let coordinatorWake: "queued" | "disabled" | "not_applicable" = "not_applicable";
    if (escalation.target === "coordinator") {
      if (!cfg.coordinatorWakeEnabled) {
        coordinatorWake = "disabled";
      } else {
        enqueueCoordinatorEvent({
          projectId: args.projectId,
          goalId: applied.goal.id,
          goalLabel: label,
          cardId: applied.card.id,
          cardKey: applied.card.key,
          cardTitle: applied.card.title,
          kind: escalation.kind,
          text: escalation.text,
        });
        coordinatorWake = "queued";
      }
    }
    requestKick(args.projectId);
    return {
      goalId: applied.goal.id,
      card: { id: applied.card.id, key: applied.card.key, title: applied.card.title },
      parked: applied.parked,
      kind: escalation.kind,
      target: escalation.target,
      coordinatorWake,
    };
    } finally {
      if (barrierGoalId !== null) {
        if (barrierKey !== null) endSyncGuardMutation(barrierKey, syncGuardInstanceToken);
        noteGoalSyncMutation(barrierGoalId);
      }
    }
  }

  /** Queue a coordinator wake when a Goal ends blocked. */
  function enqueueCoordinatorGoalEvent(goal: GoalRecord): void {
    if (!configCache.coordinatorWakeEnabled) return;
    const blocked = goal.cards.find((card) => card.status === "blocked");
    enqueueCoordinatorEvent({
      projectId: goal.projectId,
      goalId: goal.id,
      goalLabel: runLabel(goal),
      cardId: blocked?.id ?? "",
      cardKey: blocked?.key ?? "",
      cardTitle: blocked?.title ?? goal.objective.slice(0, 80),
      kind: "goal-blocked",
      text: goal.error ?? "Goal blocked with no runnable card.",
    });
  }

  async function inspectWorktreeForGoal(goal: GoalRecord): Promise<WorktreeSnapshot> {
    if (configCache.goalWorktreeEnabled && goal.workspace === null) return parseWorktreeSnapshot("");
    try {
      const location = workspaceLocationOfGoal(goal);
      const result = await runHostCommand(location, worktreeSnapshotCommand(), 45_000, undefined, 131_072);
      return parseWorktreeSnapshot(result.output);
    } catch (error) {
      bb.log.warn(`worktree snapshot unavailable: ${errorText(error)}`);
      return parseWorktreeSnapshot("");
    }
  }

  function digestCommands(
    results: Array<{ command: string; exitCode: number; output: string }>,
    criteria: Array<{ id: string; criterion: string; verify: string; command?: string }>,
  ): DigestCommandEvidence[] {
    return results.map((result) => {
      const command = result.command.trim();
      const criterion = criteria.find((candidate) => (candidate.command ?? "").trim() === command);
      return {
        ...(criterion === undefined ? {} : { criterionId: criterion.id }),
        command: result.command,
        exitCode: result.exitCode,
        outputTail: tailText(result.output, 600),
      };
    });
  }

  type StageHarness = {
    stage: string | null;
    roleName: string | null;
    providerId: string;
    model: string;
    reasoningLevel: string;
    instructions: string;
    explicitReasoning?: string;
  };

  async function resolveStageHarness(
    stageCandidates: string[],
    originThreadId: string | null,
  ): Promise<StageHarness> {
    let lastError: unknown = null;
    for (const stageName of stageCandidates) {
      const binding = stages[stageName];
      if (binding?.role === undefined || binding.role === "") continue;
      const role = roles.find((candidate) => candidate.name === binding.role);
      if (role === undefined) continue;
      try {
        const tuple = await resolveRoleTuple(role, originThreadId);
        return {
          stage: stageName,
          roleName: role.name,
          ...tuple,
          instructions: role.instructions.trim(),
          explicitReasoning:
            role.inherit === true ? undefined : role.reasoningLevel.trim() || undefined,
        };
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError !== null) {
      bb.log.warn(`review stage tuple fallback: ${errorText(lastError)}`);
    }
    const fallback = await defaultTuple();
    return {
      stage: null,
      roleName: null,
      ...fallback,
      instructions: "",
      explicitReasoning: undefined,
    };
  }

  function shellDoubleQuote(text: string): string {
    return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\|/g, "\\|").replace(/&/g, "\\&");
  }

  function reviewWorkflowSed(args: {
    providerId: string;
    model: string;
    reasoningLevel: string;
    levels: Record<string, string>;
    verifyProviderId: string;
    verifyModel: string;
    verifyReasoningLevel: string;
    acceptanceProviderId: string;
    acceptanceModel: string;
    acceptanceReasoningLevel: string;
  }): string {
    const replace = (token: string, value: string): string =>
      `-e "s|${token}|${shellDoubleQuote(value)}|g"`;
    return [
      replace("__PROVIDER__", args.providerId),
      replace("__MODEL__", args.model),
      replace("__REASONING__", args.reasoningLevel),
      replace("__REASONING_CORRECTNESS__", args.levels.correctness ?? args.reasoningLevel),
      replace("__REASONING_STANDARDS__", args.levels.standards ?? args.reasoningLevel),
      replace("__REASONING_UI__", args.levels.ui ?? args.reasoningLevel),
      replace("__VERIFY_PROVIDER__", args.verifyProviderId),
      replace("__VERIFY_MODEL__", args.verifyModel),
      replace("__VERIFY_REASONING__", args.verifyReasoningLevel),
      replace("__ACCEPTANCE_PROVIDER__", args.acceptanceProviderId),
      replace("__ACCEPTANCE_MODEL__", args.acceptanceModel),
      replace("__ACCEPTANCE_REASONING__", args.acceptanceReasoningLevel),
    ].join(" ");
  }

  function reviewArgsPath(goal: GoalRecord, cardKey: string, round: number): string {
    const clean = `${goal.id}-${cardKey}-r${round}`.replace(/[^A-Za-z0-9_-]/g, "_");
    return `/tmp/orchestrate-review-${clean}.json`;
  }

  async function writeReviewArgsFile(goal: GoalRecord, path: string, args: unknown): Promise<void> {
    let hostId = goal.location.hostId ?? undefined;
    if (hostId === undefined) {
      const cfg = await bb.sdk.system.config();
      if (cfg.primaryHostId === null || cfg.primaryHostId === undefined || cfg.primaryHostId === "") {
        throw new Error("No primary host is available to write the review args file.");
      }
      hostId = cfg.primaryHostId;
    }
    await bb.sdk.files.write({
      hostId,
      path,
      content: JSON.stringify(args),
      contentEncoding: "utf8",
      createParents: true,
      mode: 0o600,
    });
  }

  async function prepareReviewHandoff(args: {
    goal: GoalRecord;
    card: GoalCardState;
    threadId: string;
    task: { id: string; title: string; description: string; files?: string[]; ui?: boolean; kind?: string };
    plan: RunPlan;
    criteria: Array<{ id: string; criterion: string; verify: string; command?: string }>;
    snapshot: WorktreeSnapshot;
    verification: VerificationOutcome;
    cfg: OrchestrateConfig;
    roundPlan: { ok: true; round: number; lenses: ReviewLens[]; confirm: boolean };
    lastReview: GoalCardState["review"];
    priorRounds: number;
  }): Promise<{
    argsPath: string;
    prompt: string;
    escalations: EscalationRecord[];
    levels: Record<string, string>;
    scopeFiles: string[];
    scopeHashes: Record<string, string>;
    changedFiles: string[];
    head: string;
  }> {
    const { goal, card, task, plan, criteria, snapshot, verification, cfg, roundPlan, lastReview } = args;
    const originThreadId = originThreadOf(goal);
    const routedReviewStage = reviewStageForTask(task);
    const explicitReviewStage = routeForTask(task)?.reviewStage ?? "";
    const reviewStageCandidates =
      roundPlan.round === 1
        ? [routedReviewStage, "review"]
        : (explicitReviewStage !== ""
            ? [explicitReviewStage, "review-delta", "review"]
            : ["review-delta", "review"]
          ).filter((stage, index, all) => all.indexOf(stage) === index);
    const reviewHarness = await resolveStageHarness(reviewStageCandidates, originThreadId);
    const routedVerifyStage = verifyStageForTask(task);
    const verifyStageCandidates = [routedVerifyStage, "verify", "review"].filter(
      (stage, index, all) => all.indexOf(stage) === index,
    );
    const verifyHarness = await resolveStageHarness(verifyStageCandidates, originThreadId);
    const routedAcceptanceStage = acceptanceStageForTask(task);
    const acceptanceStageCandidates = [routedAcceptanceStage, "acceptance", "verify", "review"].filter(
      (stage, index, all) => all.indexOf(stage) === index,
    );
    const acceptanceHarness = await resolveStageHarness(acceptanceStageCandidates, originThreadId);
    const reviewStageName = reviewHarness.stage ?? routedReviewStage;
    const reviewOverride = stageReasoningOverride(reviewStageName) ?? null;
    // A routed custom stage keeps its own override/role reasoning; only the selected stage's settings apply.
    const verifyOverride = stageReasoningOverride(verifyHarness.stage ?? routedVerifyStage) ?? null;
    const acceptanceOverride = stageReasoningOverride(acceptanceHarness.stage ?? routedAcceptanceStage) ?? null;
    const reasoning = resolveReasoningPlan({
      round: roundPlan.round,
      lensKeys: roundPlan.lenses,
      reviewOverride,
      roleReasoning: reviewHarness.explicitReasoning ?? null,
      verifyOverride,
      verifyRoleReasoning: verifyHarness.explicitReasoning ?? null,
      acceptanceOverride,
      acceptanceRoleReasoning: acceptanceHarness.explicitReasoning ?? null,
      adaptive: cfg.adaptiveReasoning !== false,
      maxSteps: cfg.maxReasoningSteps ?? 2,
      lastReview:
        lastReview === null || lastReview === undefined
          ? null
          : {
              verdict: lastReview.verdict,
              lenses: lastReview.lenses,
              acceptanceFailed: lastReview.acceptanceFailed === true,
            },
      escalations: card.reasoningEscalations ?? [],
      confirm: roundPlan.confirm,
    });
    const commands = digestCommands(verification.results, criteria);
    const focusFiles = reviewFocusFiles({
      taskFiles: task.files ?? [],
      snapshot,
      lastReview,
    });
    const scopeFiles = reviewScopeFiles({ taskFiles: task.files ?? [], snapshot, lastReview, focusFiles });
    const narrowDelta = roundPlan.round > 1 && focusFiles.length > 0;
    const reviewSnapshot = focusFiles.length > 0 ? scopeWorktreeSnapshot(snapshot, focusFiles) : snapshot;
    const scopeLabel = narrowDelta
      ? `delta/confirmation scoped to task/cited files (${focusFiles.slice(0, 30).join(", ")}${focusFiles.length > 30 ? ", …" : ""})`
      : reviewSnapshot.files.length < snapshot.files.length
        ? `round 1 scoped to task files (${focusFiles.slice(0, 30).join(", ")}${focusFiles.length > 30 ? ", …" : ""})`
        : undefined;
    const digest = buildReviewDigest({
      snapshot: reviewSnapshot,
      commands,
      criteria: criteria.map(({ id, criterion, verify, command }) => ({
        id,
        criterion,
        verify,
        command: command?.trim() ?? undefined,
      })),
      maxChars: narrowDelta ? Math.min(REVIEW_DIGEST_MAX_CHARS, REVIEW_DELTA_DIGEST_MAX_CHARS) : REVIEW_DIGEST_MAX_CHARS,
      ...(scopeLabel === undefined ? {} : { scopeLabel }),
    });
    const workflowArgs = {
      task: roundPlan.round > 1 ? task.description.slice(0, 1200) : task.description,
      criteria: criteria.map(({ id, criterion, verify, command }) => ({
        id,
        criterion,
        verify,
        ...(command === undefined || command.trim() === "" ? {} : { command: command.trim() }),
      })),
      ui: taskUsesUiLens(task),
      interface: plan.interface ?? null,
      lenses: roundPlan.lenses,
      customLenses: customLensesFor(roundPlan.lenses).map((lens) => ({
        ...lens,
        prompt: withStageInstructions(lens.prompt, reviewHarness.instructions),
      })),
      definitionOfDone: goal.definitionOfDone,
      round: roundPlan.round,
      evidence: {
        mode: "digest",
        treeHash: snapshot.treeHash,
        digest,
        commands,
      },
      prompts: {
        reviewCorrectness: withStageInstructions(cfg.reviewCorrectnessPrompt, reviewHarness.instructions),
        reviewStandards: withStageInstructions(
          ensureCodingStandardsReference(cfg.reviewStandardsPrompt, orchestrateSkillDir()),
          reviewHarness.instructions,
        ),
        reviewUi: withStageInstructions(
          ensureUiReference(cfg.reviewUiPrompt, orchestrateSkillDir()),
          reviewHarness.instructions,
        ),
        reviewVerify: withStageInstructions(cfg.reviewVerifyPrompt, verifyHarness.instructions),
        reviewAcceptance: withStageInstructions(cfg.reviewAcceptancePrompt, acceptanceHarness.instructions),
      },
    };
    const argsPath = reviewArgsPath(goal, card.key, roundPlan.round);
    await writeReviewArgsFile(goal, argsPath, replaceSkillDirDeep(workflowArgs, orchestrateSkillDir()));
    const escalations: EscalationRecord[] = reasoning.escalations.map((entry) => ({
      ...entry,
      round: roundPlan.round,
      evidenceRef: `round:${roundPlan.round - 1}/${snapshot.treeHash.slice(0, 16)}`,
      at: Date.now(),
    }));
    const roundCap = Math.max(1, Math.min(4, Math.floor(cfg.reviewRoundCap ?? 2)));
    const baseReasoning = reasoning.levels[roundPlan.lenses[0] ?? "correctness"] ?? reviewHarness.reasoningLevel;
    const sedArgs = reviewWorkflowSed({
      providerId: reviewHarness.providerId,
      model: reviewHarness.model,
      reasoningLevel: baseReasoning,
      levels: reasoning.levels,
      verifyProviderId: verifyHarness.providerId,
      verifyModel: verifyHarness.model,
      verifyReasoningLevel: reasoning.levels.verify ?? verifyHarness.reasoningLevel,
      acceptanceProviderId: acceptanceHarness.providerId,
      acceptanceModel: acceptanceHarness.model,
      acceptanceReasoningLevel: reasoning.levels.acceptance ?? acceptanceHarness.reasoningLevel,
    });
    const commandLine = `f=$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty'); SKILL_DIR=$(dirname "$f"); src=$(mktemp); sed ${sedArgs} -e "s|__SKILL_DIR__|$SKILL_DIR|g" "$SKILL_DIR/references/review-workflow.js" > "$src"; bb workflows validate --script "$(cat "$src")" && bb workflows run --script "$(cat "$src")" --args "$(cat "${argsPath}")" --json`;
    const lensLine = roundPlan.lenses.join(", ");
    const confirmNote = roundPlan.confirm
      ? ` This is the single confirmation round for blocking findings (pass confirm: true).`
      : "";
    const prompt = [
      `## Review round ${roundPlan.round}/${roundCap} — runner-owned digest (${lensLine})`,
      `Tree: \`${snapshot.treeHash}\`.${confirmNote} The runner verified this tree and wrote bounded review args to \`${argsPath}\` (changed-file diff + runner command exit codes). Do not scan unrelated files, do not run git status/diff, and do NOT rerun the runner verification commands in the digest.`,
      "Run this exact command, then END YOUR TURN while the workflow runs:",
      "```bash",
      commandLine,
      "```",
      `When BB wakes you with the workflow result: if findings (blocking = critical/high only) are empty and allMet is true and acceptanceFailed is false, call \`orchestrate_run_review\` with runId \`${goal.id}\`, taskKey \`${card.key}\`, treeHash \`${snapshot.treeHash}\`, round ${roundPlan.round}, verdict \`passed\`, summary, non-empty citations (file:line or command evidence), lenses [${roundPlan.lenses.map((lens) => `{lens:"${lens}", findings:0, blocking:0, unverified:[]}`).join(", ")}], and copy the workflow's non-blocking \`backlog\` array (medium/low findings) into \`backlog\` for human follow-up; do NOT fix backlog items in this round.`,
      `If blocking findings exist: fix ONLY those in scope, then call \`orchestrate_run_review\` with the SAME treeHash \`${snapshot.treeHash}\` and round ${roundPlan.round}, verdict \`fixed\`, findings counts and \`blocking\` counts (verified critical/high findings), citations, summary, acceptanceFailed from the workflow, and copy non-blocking \`backlog\` items; then end your turn. The runner will verify your fix and start the next delta review.`,
      `If there are no findings but a runner command criterion failed (commandFailed): do not invent findings. Call \`orchestrate_run_review\` with the SAME treeHash \`${snapshot.treeHash}\` and round ${roundPlan.round}, verdict \`failed\`, findings 0, acceptanceFailed false, summary/citations naming the failed command.`,
      `If there are no findings but a judged criterion / DoD failed (acceptanceFailed): do not invent findings. Call \`orchestrate_run_review\` with the SAME treeHash \`${snapshot.treeHash}\` and round ${roundPlan.round}, verdict \`failed\`, findings 0, acceptanceFailed true, summary/citations explaining the failed acceptance item.`,
      "After calling `orchestrate_run_review` with verdict passed, fixed or failed, END YOUR TURN immediately and do not call tools or edit files: a passed verdict locks the worktree, and any later edit invalidates it.",
      "Never start another review round yourself; wait for the runner's next digest. If the review cannot run, report that and end.",
      feedEntryPromptLine(goal.id, card.key),
    ].join("\n");
    return {
      argsPath,
      prompt,
      escalations,
      levels: reasoning.levels,
      scopeFiles,
      scopeHashes: snapshotScopeHashes(snapshot, scopeFiles),
      changedFiles: snapshot.files,
      head: snapshot.head,
    };
  }

  async function dispatchGoalReviewHandoff(args: {
    projectId: string;
    runId: string;
    cardKey: string;
    threadId: string;
    roundPlan: { ok: true; round: number; lenses: ReviewLens[]; confirm: boolean };
    snapshot: WorktreeSnapshot;
    verification: VerificationOutcome;
    priorRounds: number;
  }): Promise<void> {
    const active = goalById(args.runId);
    if (active === undefined || active.id !== args.runId) return;
    const card = active.cards.find((item) => item.key === args.cardKey);
    const plan = active.plan;
    if (card === undefined || card.status !== "running" || plan === null) return;
    const task = plan.tasks.find((item) => item.id === card.key);
    if (task === undefined) return;
    const cfg = await getConfig();
    const lastReview = lastReviewForPlanning(args.priorRounds, card.review, card.reviewHistory);
    let prepared: Awaited<ReturnType<typeof prepareReviewHandoff>>;
    try {
      prepared = await prepareReviewHandoff({
        goal: active,
        card,
        threadId: args.threadId,
        task,
        plan,
        criteria: criteriaForTask(plan, task.id).map(({ id, criterion, verify, command }) => ({
          id,
          criterion,
          verify,
          ...(command === undefined || command.trim() === "" ? {} : { command: command.trim() }),
        })),
        snapshot: args.snapshot,
        verification: args.verification,
        cfg,
        roundPlan: args.roundPlan,
        lastReview,
        priorRounds: args.priorRounds,
      });
    } catch (error) {
      await blockCardWithReason(
        args.runId,
        args.projectId,
        args.cardKey,
        `Could not prepare the review handoff: ${errorText(error)}`,
      );
      return;
    }
    const storePending = async (fresh: boolean) =>
      enqueue(async () => {
        const current = goalById(args.runId);
        if (
          current === undefined ||
          current.id !== args.runId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== args.threadId
        ) {
          return null;
        }
        const currentCard = current.cards.find((item) => item.key === args.cardKey);
        if (
          currentCard === undefined ||
          currentCard.status !== "running" ||
          currentCard.threadId !== args.threadId
        ) {
          return null;
        }
        const previousPending = currentCard.pendingReview ?? null;
        const restarts =
          previousPending !== null && previousPending.treeHash !== args.snapshot.treeHash
            ? previousPending.restarts + 1
            : (previousPending?.restarts ?? 0);
        if (restarts > 2) return { tooManyRestarts: true as const };
        if ((currentCard.review ?? null) !== null && currentCard.review?.via === "handoff") {
          currentCard.review = null;
        }
        const pendingAt = Date.now();
        currentCard.pendingReview = {
          treeHash: args.snapshot.treeHash,
          round: args.roundPlan.round,
          lenses: args.roundPlan.lenses,
          confirm: args.roundPlan.confirm,
          at: pendingAt,
          awaitingSettles: 0,
          restarts,
          ...(prepared.scopeFiles.length > 0
            ? {
                scopeFiles: prepared.scopeFiles,
                scopeHashes: prepared.scopeHashes,
                changedFiles: prepared.changedFiles,
                head: prepared.head,
              }
            : {}),
        };
        if (prepared.escalations.length > 0) {
          currentCard.reasoningEscalations = [
            ...(currentCard.reasoningEscalations ?? []),
            ...prepared.escalations,
          ].slice(-40);
        }
        if (fresh) {
          current.currentWorkerThreadId = `starting-review:${args.cardKey}:${args.roundPlan.round}`;
          currentCard.threadId = null;
        }
        current.updatedAt = Date.now();
        await persistGoals();
        return { pendingAt };
      });

    if (cfg.freshWorkerContext === false) {
      const stored = await storePending(false);
      if (stored === null) return;
      if ("tooManyRestarts" in stored) {
        await blockCardWithReason(
          args.runId,
          args.projectId,
          args.cardKey,
          "Review handoff restarted too many times without a review result.",
        );
        return;
      }
      try {
        await sendText(args.threadId, prepared.prompt);
      } catch (error) {
        await blockCardWithReason(
          args.runId,
          args.projectId,
          args.cardKey,
          `Could not send the review handoff to the worker: ${errorText(error)}`,
        );
        return;
      }
      const stillOwned = await enqueue(async () => {
        const current = goalById(args.runId);
        const currentCard = current?.cards.find((item) => item.key === args.cardKey);
        return (
          current !== undefined &&
          current.id === args.runId &&
          current.status === "running" &&
          current.currentWorkerThreadId === args.threadId &&
          currentCard !== undefined &&
          currentCard.status === "running" &&
          currentCard.threadId === args.threadId &&
          (currentCard.pendingReview ?? null) !== null &&
          currentCard.pendingReview?.at === stored.pendingAt
        );
      });
      if (stillOwned) {
        scheduleReviewHandoffTimeout(args.runId, args.projectId, args.cardKey, stored.pendingAt);
      }
      return;
    }

    const stored = await storePending(true);
    if (stored === null) return;
    if ("tooManyRestarts" in stored) {
      await blockCardWithReason(
        args.runId,
        args.projectId,
        args.cardKey,
        "Review handoff restarted too many times without a review result.",
      );
      return;
    }
    const sentinel = `starting-review:${args.cardKey}:${args.roundPlan.round}`;
    const contextBrief = runTaskBrief(active, card);
    const taskDescription = active.plan?.tasks.find((item) => item.id === card.key)?.description ?? card.desc;
    const freshPrompt = [
      `## Fresh worker context for review round ${args.roundPlan.round}`,
      "You are a fresh worker thread; use only the structured task brief and bounded digest below plus the checkout state.",
      contextBrief,
      `Objective: ${active.objective.slice(0, 600)}`,
      `Task description: ${taskDescription.slice(0, 1500)}`,
      `Project root: ${workspaceLocationOfGoal(active).rootPath}`,
      `Shared Definition of Done:\n${definitionOfDoneOf(active.definitionOfDone).slice(0, 2000)}`,
      prepared.prompt,
    ]
      .filter((part) => part.trim() !== "")
      .join("\n\n");
    const reviewStage = workerStageFor(active, card);
    let threadId: string;
    try {
      const thread = await spawnRole({
        stage: reviewStage,
        projectId: args.projectId,
        parentThreadId: null,
        prompt: freshPrompt,
        title: `${args.cardKey} review r${args.roundPlan.round}`,
        extraMetadata: { orchestrateGoalId: args.runId, orchestrateGoalCard: args.cardKey },
        watchdog: false,
        allowInheritFallback: true,
        location: workspaceLocationOfGoal(active),
        ...(active.workspace ? { environmentId: active.workspace.environmentId } : {}),
      });
      threadId = thread.threadId;
      const accepted = await enqueue(async () => {
        const current = goalById(args.runId);
        if (
          current === undefined ||
          current.id !== args.runId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== sentinel
        ) {
          return false;
        }
        const currentCard = current.cards.find((item) => item.key === args.cardKey);
        if (currentCard === undefined || currentCard.status !== "running") return false;
        current.currentWorkerThreadId = threadId;
        currentCard.threadId = threadId;
        currentCard.workerThreadId = threadId;
        currentCard.assignment = {
          kind: taskKindForCard(active, { key: currentCard.key, kind: currentCard.kind }),
          stage: reviewStage,
          role: thread.role,
          providerId: thread.providerId,
          model: thread.model,
          reasoningLevel: thread.reasoningLevel,
        };
        currentCard.startedAt = Date.now();
        current.updatedAt = Date.now();
        await persistGoals();
        return true;
      });
      if (!accepted) {
        void bb.sdk.threads.stop({ threadId }).catch(() => {});
        return;
      }
    } catch (error) {
      await blockCardWithReason(
        args.runId,
        args.projectId,
        args.cardKey,
        `Could not spawn a fresh review worker: ${errorText(error)}`,
      );
      return;
    }
    scheduleReviewHandoffTimeout(args.runId, args.projectId, args.cardKey, stored.pendingAt);
    const earlySettle = takeEarlySettle(threadId);
    if (earlySettle !== undefined) {
      void handleGoalSettled(earlySettle).catch((error: unknown) => {
        bb.log.warn(`early review worker settle replay failed: ${errorText(error)}`);
      });
    }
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

  const boardMutationQueues = new Map<string, Promise<void>>();

  /** Read-modify-write kanvas.json serialized per board location, with optimistic concurrency for external writers. */
  async function mutateGoalBoard(
    location: BoardLocation,
    mutate: (board: Record<string, unknown>) => void,
    by: "agent" | "human" = "agent",
  ): Promise<void> {
    const queueKey = `${location.hostId ?? ""}\0${location.path}`;
    const previous = boardMutationQueues.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    boardMutationQueues.set(queueKey, tail);
    await previous.catch(() => undefined);
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const { board, sha256 } = await readBoardAt(location);
        const mutable = board as unknown as Record<string, unknown>;
        const beforeStates = new Map<string, string>();
        for (const task of Array.isArray(mutable.tasks) ? (mutable.tasks as unknown[]) : []) {
          if (task === null || typeof task !== "object") continue;
          const record = task as Record<string, unknown>;
          const id = String(record.id ?? "").toUpperCase();
          if (id !== "") beforeStates.set(id, String(record.state ?? ""));
        }
        mutate(mutable);
        for (const task of Array.isArray(mutable.tasks) ? (mutable.tasks as unknown[]) : []) {
          if (task === null || typeof task !== "object") continue;
          const record = task as Record<string, unknown>;
          const id = String(record.id ?? "").toUpperCase();
          const from = beforeStates.get(id);
          const to = typeof record.state === "string" ? record.state : "";
          if (from !== undefined && from !== "" && from !== to) recordBoardTaskMove(record, from, to, by);
        }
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
        bb.realtime.publish(CHANGED, { at: Date.now() });
        return;
      }
      throw new Error("Could not update kanvas.json: concurrent writes kept conflicting.");
    } finally {
      release();
      void tail.then(() => {
        if (boardMutationQueues.get(queueKey) === tail) boardMutationQueues.delete(queueKey);
      });
    }
  }

  async function markRunCardsSuperseded(run: GoalRecord, reason: string): Promise<string | null> {
    if (run.cards.length === 0) return null;
    try {
      const location = boardLocationOfGoal(run);
      await mutateGoalBoard(location, (board) => {
        for (const card of run.cards) {
          const task = boardTaskObject(board, card.id);
          if (task === undefined || task.state === "done") continue;
          const notes = Array.isArray(task.notes) ? (task.notes as Array<Record<string, unknown>>) : [];
          if (notes.some((note) => typeof note.text === "string" && /^Superseded\b/.test(note.text))) continue;
          addBoardTaskNote(task, `Superseded: ${reason} Keep for history only; do not act on this card.`);
        }
      });
      return null;
    } catch (error) {
      const message = `Kanvas sync failed: ${errorText(error)}`;
      bb.log.warn(`could not mark old Run cards Superseded: ${errorText(error)}`);
      return message;
    }
  }

  async function discardDraftPreview(run: GoalRecord, reason: string): Promise<void> {
    if (run.cards.length === 0) return;
    const supersededError = await markRunCardsSuperseded(run, reason);
    if (supersededError !== null) run.boardError = supersededError;
    run.cards = [];
    run.protectedFiles = [];
    storeProtectedSnapshots(run.id, []);
    run.finalChecks = [];
  }

  async function updateGoalBoard(
    goal: GoalRecord,
    mutate: (board: Record<string, unknown>) => void,
    requiredCardId?: string,
  ): Promise<void> {
    try {
      await mutateGoalBoard(boardLocationOfGoal(goal), (board) => {
        if (
          requiredCardId !== undefined &&
          boardTaskObject(board, requiredCardId) === undefined
        ) {
          throw new Error(
            `Kanvas card ${requiredCardId} is missing from ${goal.location.path} (edited or removed by hand).`,
          );
        }
        mutate(board);
      });
      if (goal.boardError !== null) {
        goal.boardError = null;
        await persistGoals();
      }
    } catch (error) {
      const message = `Kanvas sync failed: ${errorText(error)}`;
      if (goal.boardError !== message) {
        goal.boardError = message;
        bb.log.warn(`goal board update failed: ${errorText(error)}`);
        await persistGoals();
      }
    }
  }

  async function goalPlannerPrompt(goal: GoalRecord): Promise<string> {
    const cfg = await getConfig();
    const feedback =
      goal.plannerFeedback !== null
        ? `The human requested changes to the previous plan:\n${goal.plannerFeedback}\n\nPrevious plan:\n${goal.planMarkdown ?? goal.previousPlanMarkdown ?? "(none)"}`
        : "";
    const routes = configCache.taskRoutes;
    const kindNote =
      routes.length === 0
        ? ""
        : `\n\nConfigured task kinds (set a card's kind when it matches; the stage bound to that route spawns the card's worker):\n${routes
            .map(
              (route) =>
                `- ${route.kind}${route.description === "" ? "" : ` (${route.description})`} -> stage ${route.stage}${routeLensSummary(route)}${route.escalateStage === "" ? "" : `, on failed verification -> stage ${route.escalateStage}`}`,
            )
            .join("\n")}`;
    const digest = projectDigestBlock(goal.projectId);
    const contractDigest = existsSync(goal.location.rootPath)
      ? await buildContractDigest(goal.location.rootPath).catch(() => "")
      : "";
    const rulesBlock = plannerRulesCatalogBlock(projectRulesFor(goal.projectId));
    const autoFollow = goal.autoFollow ?? null;
    const autoFollowCap = autoFollow?.policy?.maxCards ?? autoFollow?.maxCards ?? 0;
    const autoFollowKinds = autoFollow?.policy?.kinds ?? [];
    const autoFollowKindsNote =
      autoFollowKinds.length === 0
        ? ""
        : `\nEvery card MUST set one of these kinds for auto-approval: ${autoFollowKinds.join(", ")}.`;
    const autoFollowAttempts = autoFollow?.policy?.maxAttempts;
    const autoFollowMinutes = autoFollow?.policy?.maxMinutes;
    const autoFollowBudgetNote =
      autoFollowAttempts === undefined && autoFollowMinutes === undefined
        ? ""
        : `\nPolicy budget: max ${autoFollowAttempts ?? 1} failed verification attempt(s) per card${autoFollowMinutes === undefined ? "" : `, ${autoFollowMinutes} minute(s) wall-clock`}.`;
    const autoFollowNote =
      autoFollow === null
        ? ""
        : `\n\n## Follow-up source (policy cap: ${autoFollowCap} card(s))\nFix ONLY these follow-up items from ${autoFollow.parentRunId}; do not add unrelated work${autoFollowKindsNote}${autoFollowBudgetNote}. Revalidate each item against the current tree first; drop items already fixed or no longer true instead of planning them:\n${autoFollow.items.map((item) => `- ${item}`).join("\n")}`;
    const startingMaterial = startingMaterialPromptBlock({
      planInput: goal.planInput ?? "",
      attachments: goal.attachments ?? [],
    });
    const prompt = appendDefinitionOfDone(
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
      ) +
        (startingMaterial === "" ? "" : `\n\n${startingMaterial}`) +
        kindNote +
        (contractDigest === ""
          ? ""
          : `\n\nRepository contract digest (deterministic, path:line; cite lines you rely on):\n${contractDigest}`) +
        (digest === "" ? "" : `\n\n${digest}`) +
        (rulesBlock === "" ? "" : `\n\n${rulesBlock}`) +
        autoFollowNote,
      goal.definitionOfDone,
    );
    if (!prompt.includes("__SKILL_DIR__") && prompt.includes("references/ui-review.md")) return prompt;
    const skillDir = orchestrateSkillDir();
    const resolved = prompt.includes("__SKILL_DIR__") ? prompt.replaceAll("__SKILL_DIR__", () => skillDir) : prompt;
    if (resolved.includes("references/ui-review.md")) return resolved;
    return `${resolved}\n\n## UI creation reference\nFor every card that changes what a user sees or interacts with, read \`${skillDir}/references/ui-review.md\` and \`~/.agents/workflow-ui.md\` in full before writing its desc and doneWhen (if workflow-ui.md is absent, note the vocabulary gap in notes). Apply the applicable interaction states, accessibility floor and rendered/observable evidence so the UI lens later checks conformance rather than basics.`;
  }

  async function reviewObligationBrief(prepared: {
    runId: string;
    label?: "Run" | "Goal";
    originThreadId: string | null;
    card: GoalCardState;
    plan: RunPlan | null;
    definitionOfDone: string;
  }): Promise<string> {
    const task = prepared.plan?.tasks.find((item) => item.id === prepared.card.key);
    const description = task?.description ?? prepared.card.desc;
    const criteria =
      prepared.plan === null || task === undefined
        ? []
        : criteriaForTask(prepared.plan, task.id).map(({ id, criterion, verify }) => ({ id, criterion, verify }));
    let tupleLine = "Resolve the review stage tuple with `bb orchestrate stage review --json`.";
    try {
      const role = roleForSpawn(undefined, reviewStageForTask(task));
      const tuple = await resolveRoleTuple(role, prepared.originThreadId);
      tupleLine = `Review tuple (substitute into the script placeholders): __PROVIDER__=${tuple.providerId} __MODEL__=${tuple.model} __REASONING__=${tuple.reasoningLevel}.`;
    } catch (error) {
      tupleLine = `Could not resolve the review stage tuple (${errorText(error)}); run \`bb orchestrate stage review --json\` and use its provider/model/reasoning, or report the review unavailable.`;
    }
    const ui = taskUsesUiLens(task);
    const lenses = requiredLenses(ui, routeLensesForTask(task));
    let customLenses = customLensesFor(lenses);
    let stagePrompts: Record<string, string> | null = null;
    let scriptBuild = "Copy `$SKILL_DIR/references/review-workflow.js` to a temp script, substituting `__PROVIDER__`, `__MODEL__`, `__REASONING__`, `__REASONING_CORRECTNESS__`, `__REASONING_STANDARDS__`, `__REASONING_UI__`, `__VERIFY_PROVIDER__`, `__VERIFY_MODEL__`, `__VERIFY_REASONING__`, `__ACCEPTANCE_PROVIDER__`, `__ACCEPTANCE_MODEL__`, `__ACCEPTANCE_REASONING__`, `__SKILL_DIR__`.";
    {
      const originThreadId = prepared.originThreadId;
      try {
        const reviewHarness = await resolveStageHarness([reviewStageForTask(task), "review"], originThreadId);
        const verifyHarness = await resolveStageHarness([verifyStageForTask(task), "verify", "review"], originThreadId);
        const acceptanceHarness = await resolveStageHarness(
          [acceptanceStageForTask(task), "acceptance", "verify", "review"],
          originThreadId,
        );
        customLenses = customLenses.map((lens) => ({
          ...lens,
          prompt: withStageInstructions(lens.prompt, reviewHarness.instructions),
        }));
        stagePrompts = {
          reviewCorrectness: withStageInstructions(effectivePrompt("reviewCorrectnessPrompt"), reviewHarness.instructions),
          reviewStandards: withStageInstructions(
            ensureCodingStandardsReference(effectivePrompt("reviewStandardsPrompt"), orchestrateSkillDir()),
            reviewHarness.instructions,
          ),
          reviewUi: withStageInstructions(
            ensureUiReference(effectivePrompt("reviewUiPrompt"), orchestrateSkillDir()),
            reviewHarness.instructions,
          ),
          reviewVerify: withStageInstructions(effectivePrompt("reviewVerifyPrompt"), verifyHarness.instructions),
          reviewAcceptance: withStageInstructions(effectivePrompt("reviewAcceptancePrompt"), acceptanceHarness.instructions),
        };
        const reasoning = resolveReasoningPlan({
          round: 1,
          lensKeys: lenses,
          reviewOverride: stageReasoningOverride(reviewHarness.stage ?? "review") ?? null,
          roleReasoning: reviewHarness.explicitReasoning ?? null,
          verifyOverride: stageReasoningOverride(verifyHarness.stage ?? "verify") ?? null,
          verifyRoleReasoning: verifyHarness.explicitReasoning ?? null,
          acceptanceOverride: stageReasoningOverride(acceptanceHarness.stage ?? "acceptance") ?? null,
          acceptanceRoleReasoning: acceptanceHarness.explicitReasoning ?? null,
          adaptive: false,
          maxSteps: 0,
          lastReview: null,
        });
        const baseReasoning = reasoning.levels[lenses[0] ?? "correctness"] ?? reviewHarness.reasoningLevel;
        const sedArgs = reviewWorkflowSed({
          providerId: reviewHarness.providerId,
          model: reviewHarness.model,
          reasoningLevel: baseReasoning,
          levels: reasoning.levels,
          verifyProviderId: verifyHarness.providerId,
          verifyModel: verifyHarness.model,
          verifyReasoningLevel: reasoning.levels.verify ?? verifyHarness.reasoningLevel,
          acceptanceProviderId: acceptanceHarness.providerId,
          acceptanceModel: acceptanceHarness.model,
          acceptanceReasoningLevel: reasoning.levels.acceptance ?? acceptanceHarness.reasoningLevel,
        });
        scriptBuild = `f=$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate" and .scope=="plugin") | .filePath) // empty'); [ -n "$f" ] && SKILL_DIR=$(dirname "$f") || { echo "orchestrate plugin skill not found" >&2; exit 1; }; src=$(mktemp); sed ${sedArgs} -e "s|__SKILL_DIR__|$SKILL_DIR|g" "$SKILL_DIR/references/review-workflow.js" > "$src"`;
      } catch (error) {
        bb.log.warn(`review obligation full-mode tuples: ${errorText(error)}`);
      }
    }
    const label = prepared.label ?? "Run";
    const skillDir = orchestrateSkillDir();
    const resolvedStagePrompts =
      stagePrompts === null
        ? null
        : (replaceSkillDirDeep(stagePrompts, skillDir) as Record<string, string>);
    const resolvedCustomLenses = replaceSkillDirDeep(customLenses, skillDir) as typeof customLenses;
    return [
      "## Review lens obligation (required before you finish)",
      `This ${label} has reviewPolicy=lenses: the runner will not accept this task without fresh review evidence recorded through \`orchestrate_run_review\`.`,
      `1. Build the temp workflow script: ${scriptBuild}.`,
      tupleLine,
      `2. Build args JSON with: task=${JSON.stringify(description)}; criteria=${JSON.stringify(criteria)}; ui=${ui}; interface=${JSON.stringify(prepared.plan?.interface ?? null)}; lenses=${JSON.stringify(lenses)}; customLenses=${JSON.stringify(resolvedCustomLenses)}; definitionOfDone=${JSON.stringify(prepared.definitionOfDone)}; prompts=${resolvedStagePrompts === null ? "`bb orchestrate prompts --json`" : JSON.stringify(resolvedStagePrompts)}. Validate with \`bb workflows validate --script \"$(cat \"$src\")\"\`, then run \`bb workflows run --script \"$(cat \"$src\")\" --args \"$(cat \"$args\")\" --json\`.`,
      "3. End your turn after starting the workflow; when BB wakes you with the result, fix ONLY blocking findings (critical/high verified findings), copy medium/low verified findings as backlog follow-ups without fixing them, and re-run only the affected lens(es) (at most 2 full rounds).",
      `4. Before finishing, call \`orchestrate_run_review\` for runId \`${prepared.runId}\`, taskKey \`${prepared.card.key}\`, with verdict (\`passed\` only when blocking findings are zero, else \`fixed\` after resolving them), summary, non-empty cites (file:line or observed command output), one entry per tried lens with \`findings\` (blocking count), \`blocking\`, and \`unverified\` items, plus \`backlog\` copied from the workflow for human follow-up.`,
      "If the review workflow cannot run in this environment, do not invent evidence: report that and end; the runner will block the card.",
    ].join("\n");
  }

  function feedEntryPromptLine(runId: string, taskKey: string): string {
    return `- Before you finish, call \`orchestrate_feed_entry\` for runId \`${runId}\` and taskKey \`${taskKey}\` with a plain one-line sentence telling the user what changed (not the code), the change type you choose (\`new\` for new or changed, \`fix\` for a fix, \`routine\` for maintenance), and a repo-relative screenshot path when the card changed something visible.`;
  }

  async function goalWorkerPrompt(prepared: {
    runId: string;
    label?: "Run" | "Goal";
    originThreadId: string | null;
    reviewPolicy: ReviewPolicy;
    objective: string;
    location: BoardLocation;
    card: GoalCardState;
    plan: RunPlan | null;
    protectedPaths: string[];
    definitionOfDone: string;
  }): Promise<string> {
    const cfg = await getConfig();
    const { card } = prepared;
    const protectedPaths =
      prepared.protectedPaths.length === 0
        ? "none"
        : prepared.protectedPaths.map((path) => `\`${path}\``).join(", ");
    let prompt = appendDefinitionOfDone(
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
    const cardTask = prepared.plan?.tasks.find((item) => item.id === prepared.card.key);
    let workerSkillDir: string | null = null;
    if (cardTask?.ui === true || prompt.includes("__SKILL_DIR__")) {
      workerSkillDir = orchestrateSkillDir();
      prompt = prompt.replaceAll("__SKILL_DIR__", () => workerSkillDir as string);
    }
    if (cardTask?.ui === true && workerSkillDir !== null) {
      prompt = `${prompt}\n\n## UI creation brief (this card changes a user-facing surface)\nBefore editing, read \`${workerSkillDir}/references/ui-review.md\` and \`~/.agents/workflow-ui.md\` in full (if workflow-ui.md is absent, proceed with the checklist and note the vocabulary gap in your summary). Apply what governs the surface you touch while building: the work pattern, reachable interaction states (idle, hover, active, focus, disabled, loading, empty, error, overflow), and the accessibility floor (contrast, labels/names, keyboard path/focus, touch targets, reduced motion). Avoid design smells without a named accepted reason. When the project can render or screenshot the app, capture and cite rendered evidence in your final summary; never claim visual checks you did not run.`;
    }
    const budgetLines = [
      "## Execution budget (runner policy)",
      `- Aim to finish within ${cfg.workerTimeBudgetMinutes} minutes or ${cfg.workerTurnBudget} assistant turns, whichever comes first. Work only in this task's declared files and stop when the acceptance checks pass.`,
      "- If the same command/check fails twice with the same error, stop and report the blocker and the observed output; do not loop.",
      "- Run targeted tests/checks for the files you change; the runner owns the full verification commands. If a full-suite command fails, run only the failing test once and report its exact output instead of rerunning the whole suite to chase a flake; the runner will re-verify after you end.",
      "- Run expensive build/test/render checks at most once after your last code change; reuse the runner's verification evidence and the last review digest. Do not re-render screenshots when UI files did not change; write long outputs under `$BB_THREAD_STORAGE` and cite the path instead of pasting them.",
      "- At most one budget extension, and only when a check shows real progress; otherwise stop and report `blocked` with the partial evidence and next step.",
      cfg.escalationEnabled
        ? '- When a blocking decision, missing scope or conflict with other work needs an answer you cannot settle from the card, call orchestrate_escalate ({kind, target, text}; target "human" or "coordinator") and end your turn; the card parks for Retry blocked. Do not guess and do not keep working past it.'
        : "- When blocked on a decision you cannot make from the card, stop and report exactly what you need from the human.",
      "- Do not run review or acceptance workflows unless the runner's handoff message asks you to; implementation output is verified by the runner.",
      feedEntryPromptLine(prepared.runId, prepared.card.key),
    ];
    if (prepared.reviewPolicy === "lenses") {
      if (cfg.reviewMode === "full") {
        const reviewBrief = await reviewObligationBrief(prepared);
        if (reviewBrief !== "") prompt = `${prompt}\n\n${reviewBrief}`;
      } else {
        prompt = `${prompt}\n\n## Review handoff (runner-owned digest)\nThis Run has reviewPolicy=lenses. The runner verify pass runs after you end this turn, snapshots your worktree, and sends you a bounded review digest plus the exact workflow command and 'orchestrate_run_review' instructions. Do not start the review yourself before that message: just implement, run your local checks, and end your turn. Fresh lens reviews still remain mandatory; after the digest message, run exactly that review round and record its evidence through 'orchestrate_run_review'. If the runner sends a delta round after your fixes, only the affected lenses are re-reviewed.`;
      }
    }
    prompt = `${prompt}\n\n${budgetLines.join("\n")}`;
    return prompt;
  }

  async function goalRetryPrompt(args: {
    cardId: string;
    cardTitle: string;
    attempt: number;
    failure: string;
  }): Promise<string> {
    const cfg = await getConfig();
    const rendered = renderPromptTemplate(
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
    return `${rendered}\n\nBudget: ${cfg.workerTimeBudgetMinutes} minutes / ${cfg.workerTurnBudget} turns; if the same check fails twice with the same output, stop and report the blocker instead of looping. Run only the failing/affected checks once; leave full-suite reruns to the runner.`;
  }

  async function kanvasCardPrompt(args: {
    task: { id: string; title: string; kind?: string };
    projectId: string;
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
    const feedLine = rendered.includes("orchestrate_feed_entry")
      ? ""
      : `\n- Before you finish, call \`orchestrate_feed_entry\` with taskKey \`${args.task.id}\` (omit runId) with a plain one-line sentence telling the user what changed (not the code), the change type you choose (\`new\` for new or changed, \`fix\` for a fix, \`routine\` for maintenance), and a repo-relative screenshot path when the card changed something visible.`;
    const rulesBlock = projectRulesPromptBlock(projectRulesFor(args.projectId), {
      kind: args.task.kind ?? "",
      files: [],
    });
    return appendDefinitionOfDone(
      `${rendered}${feedLine}${rulesBlock === "" ? "" : `\n\n${rulesBlock}`}`,
      (await sharedDefinitionOfDone()).text,
    );
  }

  async function spawnKanvasCardWorker(args: {
    task: { id: string; title: string; kind?: string };
    location: BoardLocation;
    projectId: string;
    claimBoard: boolean;
  }): Promise<{ threadId: string; title: string }> {
    const key = cardClaimKey(args.location, args.task.id);
    const existing = spawnedCards.get(key);
    if (existing !== undefined) {
      throw new Error(
        `Kanvas card ${args.task.id} already has thread ${existing.threadId} — refusing to spawn a second one.`,
      );
    }
    if (startingCardWorkers.has(key)) {
      throw new Error(`Kanvas card ${args.task.id} already has a worker starting — refusing to spawn a second one.`);
    }
    startingCardWorkers.add(key);
    try {
      let stage = "worker";
      if (args.task.kind !== undefined && args.task.kind !== "") {
        const route = taskRouteFor(configCache.taskRoutes, args.task.kind);
        if (route === undefined) {
          throw new Error(
            `Kanvas card ${args.task.id} uses task kind "${args.task.kind}", which has no configured route — configure it in Team settings or remove the kind.`,
          );
        }
        const routeProblem = routeStageProblem({
          route,
          task: `card ${args.task.id}`,
          boundStages: boundStageNames(),
        });
        if (routeProblem !== null) throw new Error(routeProblem);
        stage = resolveWorkerStage({ route, boundStages: boundStageNames(), escalated: false });
      }
      const title = `${args.task.id} ${args.task.title}`.slice(0, 120);
      const script = join(args.location.rootPath, ".agents/skills/kanvas/kanvas.py");
      const kanvas = `python3 ${script} -b ${args.location.path}`;
      const prompt = await kanvasCardPrompt({
        task: args.task,
        projectId: args.projectId,
        location: args.location,
        script,
        kanvas,
      });
      const thread = await spawnRole({
        stage,
        projectId: args.projectId,
        parentThreadId: null,
        prompt,
        title,
        extraMetadata: { kanvasCardId: args.task.id },
        location: args.location,
      });
      spawnedCards.set(key, {
        threadId: thread.threadId,
        location: args.location,
        cardId: args.task.id,
        projectId: args.projectId,
      });
      await persistSpawnedCards();
      if (args.claimBoard) {
        try {
          await mutateGoalBoard(args.location, (fresh) => {
            const freshTask = boardTaskObject(fresh, args.task.id);
            if (freshTask === undefined || freshTask.state !== "todo") return;
            freshTask.started = {
              at: new Date().toISOString(),
              by: "orchestrate",
              threadId: thread.threadId,
            };
          });
        } catch (error) {
          bb.log.warn(`could not record spawned card claim for ${args.task.id}: ${errorText(error)}`);
        }
      }
      return { threadId: thread.threadId, title };
    } finally {
      startingCardWorkers.delete(key);
    }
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

  function protectedFileIo(location: BoardLocation): ProtectedFileIo {
    return {
      read: async (path) => {
        try {
          const file = await bb.sdk.files.read(locationArgs(location, path));
          return {
            content: file.content,
            contentEncoding: file.contentEncoding === "utf8" ? "utf8" : "base64",
          };
        } catch (error) {
          if (isMissingFileError(error)) return null;
          throw error;
        }
      },
      write: async (path, content, contentEncoding) => {
        await bb.sdk.files.write({
          ...locationArgs(location, path),
          content,
          contentEncoding,
        });
      },
      remove: async (path) => {
        await bb.sdk.files.remove(locationArgs(location, path));
      },
      list: async (path) => {
        const directory = locationArgs(location, path);
        const listed = await bb.sdk.files.list({
          ...(directory.hostId === undefined ? {} : { hostId: directory.hostId }),
          path: directory.path,
          limit: PROTECTED_DIR_MAX_FILES + 1,
          includeHidden: true,
        });
        const files = listed.files.flatMap((file) => {
          const nested = file.path.replace(/\\/g, "/");
          if (nested === "" || nested.startsWith("/") || nested.split("/").includes("..")) return [];
          return [`${path}/${nested}`];
        });
        return { files, truncated: listed.truncated || files.length > PROTECTED_DIR_MAX_FILES };
      },
    };
  }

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
    try {
      return await snapshotProtectedFilesHelper(
        protectedFileIo(location),
        paths,
        GOAL_PROTECTED_MAX_BYTES,
      );
    } catch (error) {
      if (error instanceof ProtectedFileError) {
        throw new PluginCliError(error.message, {
          code: error.code,
          ...(error.hint === undefined ? {} : { hint: error.hint }),
        });
      }
      throw error;
    }
  }

  /** Returns null when every protected path matches the approved snapshot; otherwise a failure reason. */
  async function guardProtectedFiles(
    location: BoardLocation,
    goal: GoalRecord,
  ): Promise<string | null> {
    const baseline = goal.workspace?.protectedFiles ?? goal.protectedFiles;
    const directories = (goal.plan?.protectedPaths ?? [])
      .map((path) => path.replace(/\/+$/, ""))
      .filter((path) => baseline.some((file) => file.path.startsWith(`${path}/`)));
    return guardProtectedFilesHelper(protectedFileIo(location), baseline, directories);
  }

  async function runHostCommand(
    location: BoardLocation,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
    tailBytes = 16384,
  ): Promise<{ exitCode: number; output: string; truncated: boolean }> {
    const cancelled = (): Error => new Error("Verification cancelled: the card is no longer running in this worker thread.");
    if (signal?.aborted) throw cancelled();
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
    let closed = false;
    const forceClose = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      try {
        await bb.sdk.terminals.close({ terminalId: session.id, mode: "force" });
      } catch {
        // Terminal may already be gone.
      }
    };
    const waitAbortable = (ms: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(cancelled());
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(cancelled());
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    try {
      let state = session;
      const deadline = Date.now() + timeoutMs;
      const readOutput = async (): Promise<{ output: string; truncated: boolean }> => {
        const output = await bb.sdk.terminals.output({
          terminalId: session.id,
          tailBytes,
        });
        return {
          output: output.chunks
            .map((chunk) => Buffer.from(chunk.dataBase64, "base64").toString("utf8"))
            .join(""),
          truncated: output.truncated === true,
        };
      };
      while (state.status === "starting" || state.status === "running") {
        if (signal?.aborted) throw cancelled();
        if (Date.now() >= deadline) {
          const partial = await readOutput().catch(() => ({ output: "", truncated: false }));
          throw Object.assign(
            new Error(`Orchestrate stopped the command after ${Math.round(timeoutMs / 1000)}s (timeout limit)`),
            { output: partial.output },
          );
        }
        await waitAbortable(150);
        if (signal?.aborted) throw cancelled();
        state = await bb.sdk.terminals.get({ terminalId: session.id });
      }
      if (signal?.aborted) throw cancelled();
      const text = await readOutput();
      if (state.status === "disconnected") {
        throw new Error(`terminal disconnected (${state.closeReason ?? "unknown reason"})`);
      }
      return { exitCode: state.exitCode ?? 1, output: text.output, truncated: text.truncated };
    } finally {
      await forceClose();
    }
  }

  // ---- Goal Sync Guard runtime core --------------------------------------
  const syncGuardInstanceToken = nextSyncGuardInstanceToken++;
  const SYNC_GIT_PROBE_DELIMITER = "__ORCHESTRATE_SYNC_GUARD__";
  const SYNC_GIT_PROBE_MARKER = `\u0000${SYNC_GIT_PROBE_DELIMITER}\u0000`;
  const SYNC_GIT_PROBE_TIMEOUT_MS = 2000;
  const SYNC_GIT_PROBE_TAIL_BYTES = 262144;
  const SYNC_JOURNAL_MAX = 200;
  const SYNC_GIT_PROBE_COMMAND = `GIT_OPTIONAL_LOCKS=0 git status --porcelain=v2 -z --untracked-files=normal && printf '\\000${SYNC_GIT_PROBE_DELIMITER}\\000' && git rev-parse HEAD`;

  function syncBaselineFromProbe(head: string, entries: readonly SyncPathEntry[], at: number) {
    const paths = Array.from(
      new Set(entries.map((entry) => entry.path.slice(0, SYNC_MAX_PATH_LEN)).filter((path) => path !== "")),
    );
    const overflow = paths.slice(SYNC_BASELINE_PATHS_MAX);
    return {
      head,
      dirtyPaths: paths.slice(0, SYNC_BASELINE_PATHS_MAX),
      overflowPaths: overflow.length > 0 ? overflow.slice(0, SYNC_OVERFLOW_PATHS_MAX) : null,
      overflowTooLarge: overflow.length > SYNC_OVERFLOW_PATHS_MAX,
      overflowFilter: overflow.length > 0 ? pathBloomFilter(paths) : null,
      at,
    };
  }

  function syncPendingPropagationExclude(existing: GoalSyncRecord): string[] {
    const paths = new Set<string>(existing.pendingPropagationExclude ?? []);
    for (const entry of existing.drift?.paths ?? []) paths.add(entry.path.slice(0, SYNC_MAX_PATH_LEN));
    return Array.from(paths).slice(0, SYNC_MAX_PATHS);
  }

  function resolvedSyncPrior(existing: GoalSyncRecord, probe: SyncProbeOutcome | null, now: number): GoalSyncRecord {
    // Pending worker edits must recover into sibling journals before the source baseline advances.
    // Cleared drift paths stay excluded so clearance is not mistaken for worker edits.
    if (existing.pendingSiblingPropagation === true) {
      return {
        ...existing,
        journal: [],
        baselineRefreshPending: true,
        pendingPropagationExclude: syncPendingPropagationExclude(existing),
      };
    }
    if (probe !== null && probe.ok) {
      return {
        ...existing,
        journal: [],
        baseline: syncBaselineFromProbe(probe.head, probe.entries, now),
        baselineRefreshPending: false,
      };
    }
    // Refresh the baseline on the next healthy probe so every path in the cleared drift is covered.
    return { ...existing, journal: [], baselineRefreshPending: true };
  }

  function syncObservedPaths(
    entries: readonly SyncPathEntry[],
    baselinePaths: ReadonlySet<string>,
    pluginOwned: ReadonlySet<string>,
  ): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of entries) {
      const path = entry.path.slice(0, SYNC_MAX_PATH_LEN);
      if (path === "" || seen.has(path) || baselinePaths.has(path) || pluginOwned.has(path)) continue;
      seen.add(path);
      out.push(path);
      if (out.length >= SYNC_JOURNAL_MAX) break;
    }
    return out;
  }

  function readGoalSyncRecord(goalId: string): GoalSyncRecord | null {
    const row = stateDb()
      .prepare("SELECT payload FROM goal_sync WHERE goal_id = ?")
      .get(goalId) as { payload: string } | undefined;
    if (row === undefined) return null;
    try {
      const parsed = goalSyncRecordSchema.safeParse(JSON.parse(row.payload) as unknown);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  function writeGoalSyncRecord(record: GoalSyncRecord, options: { allowDisposed?: boolean } = {}): void {
    if (syncGuardDisposed && options.allowDisposed !== true) return;
    const validated = goalSyncRecordSchema.parse(record);
    stateDb()
      .prepare(
        "INSERT INTO goal_sync (goal_id, project_id, cwd, payload, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(goal_id) DO UPDATE SET project_id = excluded.project_id, cwd = excluded.cwd, payload = excluded.payload, updated_at = excluded.updated_at",
      )
      .run(validated.goalId, validated.projectId, validated.cwd, JSON.stringify(validated), validated.updatedAt);
  }

  function deleteGoalSyncRecord(goalId: string, options: { allowDisposed?: boolean } = {}): void {
    if (syncGuardDisposed && options.allowDisposed !== true) return;
    stateDb().prepare("DELETE FROM goal_sync WHERE goal_id = ?").run(goalId);
  }

  function listGoalSyncRecords(projectId?: string): GoalSyncRecord[] {
    const rows = (
      projectId === undefined
        ? stateDb().prepare("SELECT payload FROM goal_sync ORDER BY updated_at DESC").all()
        : stateDb()
            .prepare("SELECT payload FROM goal_sync WHERE project_id = ? ORDER BY updated_at DESC")
            .all(projectId)
    ) as Array<{ payload: string }>;
    const out: GoalSyncRecord[] = [];
    for (const row of rows) {
      try {
        const parsed = goalSyncRecordSchema.safeParse(JSON.parse(row.payload) as unknown);
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore a corrupt row; the next check refreshes it.
      }
    }
    return out;
  }

  function syncScopeFromRecord(record: GoalSyncRecord): SyncScope {
    return {
      goalId: record.goalId,
      state: record.state,
      head: record.head,
      fingerprint: record.lastFingerprint,
      entries: record.entries,
      totalCount: record.totalCount,
      summary: record.summary,
      reason: record.reason,
      drift:
        record.drift === null
          ? null
          : {
              goalId: record.goalId,
              head: record.drift.head,
              fingerprint: record.drift.fingerprint,
              kind: record.drift.kind,
              reason: record.drift.reason,
              paths: record.drift.paths,
              totalCount: record.drift.count,
              summary: record.drift.summary,
              detectedAt: record.drift.detectedAt,
            },
      ackedFingerprint: record.ackedFingerprint,
      lastAlertAt: record.lastAlertAt,
      overrides: record.overrides,
      orphanedAt: record.orphanedAt,
      stopped: record.stopped,
      updatedAt: record.updatedAt,
    };
  }

  function syncRecordFrom(
    scope: SyncScope,
    meta: { goalId: string; projectId: string; cwd: string; hostId: string | undefined; goalStatus: string },
    prior: GoalSyncRecord | null,
  ): GoalSyncRecord {
    return {
      goalId: meta.goalId,
      projectId: meta.projectId,
      cwd: meta.cwd,
      ...(meta.hostId === undefined ? {} : { hostId: meta.hostId }),
      goalStatus: meta.goalStatus,
      state: scope.state,
      head: scope.head,
      lastFingerprint: scope.fingerprint,
      entries: scope.entries,
      totalCount: scope.totalCount,
      summary: scope.summary,
      reason: scope.reason,
      baseline: prior?.baseline ?? null,
      baselineRefreshPending: prior?.baselineRefreshPending ?? false,
      pendingSiblingPropagation: prior?.pendingSiblingPropagation ?? false,
      pendingPropagationExclude: prior?.pendingPropagationExclude ?? [],
      journal: prior?.journal ?? [],
      drift:
        scope.drift === null
          ? null
          : {
              fingerprint: scope.drift.fingerprint,
              kind: scope.drift.kind,
              reason: scope.drift.reason,
              paths: scope.drift.paths,
              count: scope.drift.totalCount,
              detectedAt: scope.drift.detectedAt,
              head: scope.drift.head,
              summary: scope.drift.summary,
            },
      driftFilter: prior?.driftFilter ?? null,
      override: scope.overrides.length > 0 ? scope.overrides[scope.overrides.length - 1] ?? null : null,
      overrides: scope.overrides,
      ackedFingerprint: scope.ackedFingerprint,
      lastAlertAt: scope.lastAlertAt,
      orphanedAt: scope.orphanedAt,
      stopped: scope.stopped,
      updatedAt: scope.updatedAt,
    };
  }

  function syncMetaFor(goal: GoalRecord): {
    goalId: string;
    projectId: string;
    cwd: string;
    hostId: string | undefined;
    goalStatus: string;
  } {
    return {
      goalId: goal.id,
      projectId: goal.projectId,
      cwd: goal.location.rootPath,
      hostId: goal.location.hostId ?? undefined,
      goalStatus: goal.status,
    };
  }

  function goalSyncSummaryFor(goalId: string): z.infer<typeof goalSyncSummarySchema> | null {
    const record = readGoalSyncRecord(goalId);
    if (record === null) return null;
    return {
      state: record.state,
      lastFingerprint: record.lastFingerprint,
      drift:
        record.drift === null
          ? null
          : {
              fingerprint: record.drift.fingerprint,
              kind: record.drift.kind,
              reason: record.drift.reason,
              paths: record.drift.paths.slice(0, SYNC_MAX_PATHS).map((entry) => entry.path),
              count: record.drift.count,
              detectedAt: record.drift.detectedAt,
              summary: record.drift.summary,
            },
      override: record.override,
      updatedAt: record.updatedAt,
    };
  }

  function goalViewWithSync(goal: GoalRecord) {
    return { ...goalView(goal), sync: goalSyncSummaryFor(goal.id) };
  }

  type SyncProbeOutcome =
    | { ok: true; head: string; entries: SyncPathEntry[] }
    | { ok: false; timedOut: boolean; error: string | null };

  async function probeGoalGit(location: {
    hostId: string | null | undefined;
    rootPath: string;
  }): Promise<SyncProbeOutcome> {
    const request: SyncGuardProbeRequest = {
      ...(location.hostId === null || location.hostId === undefined ? {} : { hostId: location.hostId }),
      cwd: location.rootPath,
      command: SYNC_GIT_PROBE_COMMAND,
      timeoutMs: SYNC_GIT_PROBE_TIMEOUT_MS,
    };
    let outcome: SyncGuardProbeResult;
    if (syncGuardProbeHook !== null) {
      try {
        outcome = await syncGuardProbeHook(request);
      } catch (error) {
        return { ok: false, timedOut: false, error: errorText(error) };
      }
    } else {
      try {
        const cfg = await bb.sdk.system.config();
        const primary = cfg.primaryHostId ?? undefined;
        const hostId = location.hostId ?? primary;
        if (primary !== undefined && hostId === primary && !existsSync(location.rootPath)) {
          return { ok: false, timedOut: false, error: "checkout path is missing on this host" };
        }
      } catch {
        // Fall through to the host command; it will report any host error.
      }
      try {
        const result = await runHostCommand(
          {
            hostId: location.hostId ?? undefined,
            rootPath: location.rootPath,
            path: join(location.rootPath, "kanvas.json"),
          },
          SYNC_GIT_PROBE_COMMAND,
          SYNC_GIT_PROBE_TIMEOUT_MS,
          undefined,
          SYNC_GIT_PROBE_TAIL_BYTES,
        );
        if (result.truncated) {
          return { ok: false, timedOut: false, error: "probe output truncated" };
        }
        outcome = { ok: result.exitCode === 0, exitCode: result.exitCode, output: result.output };
      } catch (error) {
        const message = errorText(error);
        return { ok: false, timedOut: /timeout|stopped the command/i.test(message), error: message };
      }
    }
    if (outcome.timedOut === true) {
      return { ok: false, timedOut: true, error: outcome.error ?? "probe timeout" };
    }
    if (outcome.ok === false || (outcome.exitCode !== undefined && outcome.exitCode !== 0) || outcome.error) {
      return {
        ok: false,
        timedOut: false,
        error: outcome.error ?? `probe failed (exit ${outcome.exitCode ?? 1})`,
      };
    }
    const output = outcome.output ?? "";
    const markerIndex = output.indexOf(SYNC_GIT_PROBE_MARKER);
    if (markerIndex === -1) {
      return { ok: false, timedOut: false, error: "probe output missing delimiter" };
    }
    const statusPart = output.slice(0, markerIndex);
    const headPart = output.slice(markerIndex + SYNC_GIT_PROBE_MARKER.length);
    const head = headPart.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (head === "") return { ok: false, timedOut: false, error: "probe output missing head" };
    return {
      ok: true,
      head,
      entries: parsePorcelainV2Z(statusPart).map((entry) => ({
        path: entry.path.slice(0, SYNC_MAX_PATH_LEN),
        status: entry.status,
      })),
    };
  }

  function syncBaselineFromRecord(record: GoalSyncRecord): Baseline | null {
    if (record.baseline === null) return null;
    return {
      goalId: record.goalId,
      head: record.baseline.head,
      entries: record.baseline.dirtyPaths.map((path) => ({ path, status: "" })),
      fingerprint: "",
      at: record.baseline.at,
      overflowPaths: record.baseline.overflowPaths ?? null,
      overflowTooLarge: record.baseline.overflowTooLarge === true,
      overflowFilter: record.baseline.overflowFilter,
    };
  }

  function withGoalSyncLock<T>(goalId: string, task: () => Promise<T>): Promise<T> {
    const previous = goalSyncLocks.get(goalId) ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    goalSyncLocks.set(goalId, settled);
    void settled.then(() => {
      if (goalSyncLocks.get(goalId) === settled) goalSyncLocks.delete(goalId);
    });
    return run;
  }

  async function pruneGoalSyncRecord(goalId: string): Promise<void> {
    await withGoalSyncLock(goalId, async () => {
      // Pending sibling propagation must outlive Goal completion/clear so worker edits still
      // reach sibling scopes sharing this checkout on the next healthy probe.
      if (readGoalSyncRecord(goalId)?.pendingSiblingPropagation === true) return;
      deleteGoalSyncRecord(goalId);
    });
    onSyncTrackingChanged();
  }

  async function pruneGoalSyncRecordIf(
    goalId: string,
    shouldPrune: (record: GoalSyncRecord) => boolean,
  ): Promise<boolean> {
    return withGoalSyncLock(goalId, async () => {
      const record = readGoalSyncRecord(goalId);
      if (record === null || !shouldPrune(record)) return false;
      deleteGoalSyncRecord(goalId);
      return true;
    });
  }

  type SyncSiblingPropagation = {
    projectId: string;
    hostId: string | undefined;
    cwd: string;
    observed: string[];
    dirtyPaths: string[];
  };

  async function runGoalSyncLocked(
    goalId: string,
    mode: "check" | "baseline" | "completion",
    options: {
      probe?: SyncProbeOutcome;
      emitAlert?: boolean;
      expectedUpdatedAt?: number;
      onSiblingPropagation?: (info: SyncSiblingPropagation) => void;
    } = {},
  ): Promise<GoalSyncCheckResult | null> {
    const goal = goalById(goalId);
    const existing = readGoalSyncRecord(goalId);
    if (goal === undefined && existing === null) return null;
    const keepPendingPropagation = existing?.pendingSiblingPropagation === true;
    if (goal !== undefined && goal.status === "complete" && !keepPendingPropagation) {
      deleteGoalSyncRecord(goalId);
      return null;
    }
    // A check never creates tracking state; pruning may have removed this scope while a
    // project check held an older snapshot of the tracked records.
    if (existing === null && mode === "check") return null;
    const now = Date.now();
    let meta =
      goal !== undefined
        ? syncMetaFor(goal)
        : {
            goalId: existing!.goalId,
            projectId: existing!.projectId,
            cwd: existing!.cwd,
            hostId: existing!.hostId,
            goalStatus: existing!.goalStatus,
          };
    const scope = existing === null ? createScope(goalId, now) : syncScopeFromRecord(existing);
    const probe =
      options.probe !== undefined &&
      (options.expectedUpdatedAt === undefined || existing?.updatedAt === options.expectedUpdatedAt)
        ? options.probe
        : await probeGoalGit({ hostId: meta.hostId, rootPath: meta.cwd });
    if (syncGuardDisposed && mode === "check") return null;
    const currentGoal = goalById(goalId);
    if (goal !== undefined && currentGoal === undefined && !keepPendingPropagation) {
      deleteGoalSyncRecord(goalId, { allowDisposed: true });
      return null;
    }
    const activeGoal = currentGoal ?? goal;
    if (activeGoal !== undefined && activeGoal.status === "complete" && !keepPendingPropagation) {
      deleteGoalSyncRecord(goalId, { allowDisposed: true });
      return null;
    }
    const goalIsCompleteOrGone = activeGoal === undefined || activeGoal.status === "complete";
    if (activeGoal !== undefined) meta = syncMetaFor(activeGoal);
    let journal = existing?.journal ?? [];
    let baselineRecord = existing?.baseline ?? null;
    let baselineForClassify = existing === null ? null : syncBaselineFromRecord(existing);
    const refreshBaseline = existing?.baselineRefreshPending === true;
    const pendingSiblingPropagation = existing?.pendingSiblingPropagation === true;
    let baselineRefreshed = false;
    let completionObserved: string[] = [];
    let recoveryObserved: string[] = [];
    const existingBaselineUnrepresentable =
      existing !== null &&
      existing.baseline !== null &&
      (existing.baseline.overflowTooLarge === true ||
        (existing.baseline.overflowFilter !== null && existing.baseline.overflowPaths === null));
    const baselinePathsBefore = new Set([
      ...(existing?.baseline?.dirtyPaths ?? []),
      ...(existing?.baseline?.overflowPaths ?? []),
    ]);
    const preservedDriftPaths = new Set((existing?.drift?.paths ?? []).map((entry) => entry.path));
    const pendingPropagationExclude = new Set(existing?.pendingPropagationExclude ?? []);
    const existingDriftFilter = existing?.driftFilter ?? null;
    const preservedDriftTruncated =
      existing?.drift !== null &&
      existing?.drift !== undefined &&
      (existing.drift.count > existing.drift.paths.length ||
        existing.totalCount > existing.entries.length);
    const pluginOwned = new Set<string>(SYNC_PLUGIN_OWNED_PATHS);
    if (probe.ok) {
      const observedFromProbe = (): string[] => {
        if (existing?.baseline?.overflowTooLarge === true) return [];
        if (preservedDriftTruncated && existingDriftFilter === null) return [];
        const observed = syncObservedPaths(
          probe.entries,
          new Set([...baselinePathsBefore, ...preservedDriftPaths, ...pendingPropagationExclude]),
          pluginOwned,
        );
        return existingDriftFilter === null
          ? observed
          : observed.filter((path) => !bloomContainsPath(existingDriftFilter, path));
      };
      if (mode === "completion") {
        completionObserved = observedFromProbe();
        journal = Array.from(new Set([...journal, ...completionObserved])).slice(-SYNC_JOURNAL_MAX);
      } else if (pendingSiblingPropagation && existing?.baseline?.overflowTooLarge !== true) {
        recoveryObserved = observedFromProbe();
      }
      const preserveActiveAlert =
        existing !== null &&
        (existing.state === "drifted" || existing.state === "ack" || existing.state === "degraded");
      // A probe failure leaves state degraded with no active drift alert; let a pending or explicit
      // baseline/completion refresh replace it once the probe recovers.
      const allowPendingRefresh =
        existing !== null &&
        existing.state === "degraded" &&
        existing.drift === null &&
        (refreshBaseline || mode !== "check");
      const freshBaseline = syncBaselineFromProbe(probe.head, probe.entries, now);
      const canReplaceUnrepresentable =
        existingBaselineUnrepresentable && freshBaseline.overflowTooLarge !== true;
      if (
        (mode !== "check" || refreshBaseline || canReplaceUnrepresentable) &&
        (!preserveActiveAlert || allowPendingRefresh || canReplaceUnrepresentable)
      ) {
        baselineRefreshed = true;
        baselineRecord = freshBaseline;
        const stillDirty = new Set([
          ...baselineRecord.dirtyPaths,
          ...(baselineRecord.overflowPaths ?? []),
        ]);
        if (!baselineRecord.overflowTooLarge) journal = journal.filter((path) => stillDirty.has(path));
        baselineForClassify = {
          goalId,
          head: baselineRecord.head,
          entries: baselineRecord.dirtyPaths.map((path) => ({ path, status: "" })),
          fingerprint: "",
          at: baselineRecord.at,
          overflowPaths: baselineRecord.overflowPaths,
          overflowTooLarge: baselineRecord.overflowTooLarge,
          overflowFilter: baselineRecord.overflowFilter,
        };
      }
    }
    let recoverIntoJournal = false;
    if (probe.ok && mode !== "completion" && pendingSiblingPropagation && refreshBaseline && !baselineRefreshed) {
      recoverIntoJournal = true;
      if (recoveryObserved.length > 0) {
        journal = Array.from(new Set([...journal, ...recoveryObserved])).slice(-SYNC_JOURNAL_MAX);
      }
    }
    let siblingPropagation: SyncSiblingPropagation | null = null;
    if (probe.ok && (mode === "baseline" || mode === "completion" || baselineRefreshed || recoverIntoJournal)) {
      const recovered = pendingSiblingPropagation && (baselineRefreshed || recoverIntoJournal);
      siblingPropagation = {
        projectId: meta.projectId,
        hostId: meta.hostId,
        cwd: meta.cwd,
        observed:
          mode === "completion" ? completionObserved : recovered ? recoveryObserved : [],
        dirtyPaths: probe.entries.map((entry) => entry.path),
      };
    }
    const pendingNonGreenCards =
      activeGoal === undefined ? 0 : activeGoal.cards.filter((card) => card.status !== "green").length;
    const observation: SyncObservation = probe.ok
      ? {
          goalId,
          status: meta.goalStatus,
          head: probe.head,
          entries: probe.entries,
          baseline: baselineForClassify,
          journal,
          pluginOwnedPaths: SYNC_PLUGIN_OWNED_PATHS,
          probe: { ok: true },
          pendingNonGreenCards,
        }
      : {
          goalId,
          status: meta.goalStatus,
          baseline: baselineForClassify,
          journal,
          pluginOwnedPaths: SYNC_PLUGIN_OWNED_PATHS,
          probe: { ok: false, timedOut: probe.timedOut, error: probe.error },
          pendingNonGreenCards,
        };
    const applied = applyObservation(scope, observation, now);
    let nextDriftFilter = existing?.driftFilter ?? null;
    if (probe.ok) {
      if (applied.scope.state === "drifted" || applied.scope.state === "ack") {
        const baselineClassifyPaths = new Set([
          ...(baselineForClassify?.entries ?? []).map((entry) => entry.path),
          ...(baselineForClassify?.overflowPaths ?? []),
        ]);
        const journalPaths = new Set(journal);
        const driftPaths = probe.entries
          .filter(
            (entry) =>
              !baselineClassifyPaths.has(entry.path) &&
              !journalPaths.has(entry.path) &&
              !pluginOwned.has(entry.path),
          )
          .map((entry) => entry.path);
        nextDriftFilter =
          applied.scope.drift !== null && driftPaths.length > applied.scope.drift.paths.length
            ? pathBloomFilter(driftPaths)
            : null;
      } else if (applied.scope.state === "synced" || applied.scope.state === "resolved") {
        nextDriftFilter = null;
      }
    }
    const prior = existing === null ? null : { ...existing, journal };
    const observedRecord = syncRecordFrom(applied.scope, meta, prior);
    let nextPendingSiblingPropagation = pendingSiblingPropagation;
    if (mode === "completion") nextPendingSiblingPropagation = !probe.ok;
    else if (probe.ok && pendingSiblingPropagation && (baselineRefreshed || recoverIntoJournal)) {
      nextPendingSiblingPropagation = false;
    }
    const nextRecord = goalSyncRecordSchema.parse({
      ...observedRecord,
      baseline: baselineRecord,
      baselineRefreshPending: probe.ok
        ? refreshBaseline && !baselineRefreshed
        : mode === "check"
          ? (existing?.baselineRefreshPending ?? false)
          : true,
      pendingSiblingPropagation: nextPendingSiblingPropagation,
      pendingPropagationExclude: nextPendingSiblingPropagation
        ? (existing?.pendingPropagationExclude ?? [])
        : [],
      driftFilter: nextDriftFilter,
      journal,
    });
    const stateChanged = existing === null || JSON.stringify(nextRecord) !== JSON.stringify(existing);
    const disposedBeforeAlert =
      syncGuardDisposed && applied.alert !== null && options.emitAlert !== false;
    const emittedAlert =
      !syncGuardDisposed && applied.alert !== null && options.emitAlert !== false ? applied.alert : null;
    // An alert's record is persisted only after dispatch so a reload before delivery
    // cannot suppress the replacement instance's startup reconciliation.
    const pruneRecoveredComplete =
      keepPendingPropagation && !nextPendingSiblingPropagation && goalIsCompleteOrGone;
    if (!disposedBeforeAlert && emittedAlert === null && stateChanged) {
      if (pruneRecoveredComplete) deleteGoalSyncRecord(goalId, { allowDisposed: mode !== "check" });
      else writeGoalSyncRecord(nextRecord, { allowDisposed: mode !== "check" });
    }
    let threadId: string | null = null;
    let feedId: string | null = null;
    let coordinatorQueued = false;
    if (emittedAlert !== null) {
      const alert = emittedAlert;
      const label = activeGoal === undefined ? "Goal" : runLabel(activeGoal);
      threadId = await syncAlertThreadId(activeGoal, meta.projectId);
      if (syncGuardDisposed) return null;
      if (threadId !== null) {
        try {
          await sendText(threadId, syncAlertMessage(goalId, label, alert));
        } catch (error) {
          bb.log.warn(`goal sync alert message failed for ${goalId}: ${errorText(error)}`);
        }
      }
      const activeCard =
        activeGoal?.cards.find((card) => card.status === "running") ??
        activeGoal?.cards.find((card) => card.status !== "green");
      if (configCache.coordinatorWakeEnabled) {
        enqueueCoordinatorEvent({
          projectId: meta.projectId,
          goalId,
          goalLabel: label,
          cardId: activeCard?.id ?? "",
          cardKey: activeCard?.key ?? "",
          cardTitle: activeCard?.title ?? (activeGoal?.objective ?? "Goal sync").slice(0, 120),
          kind: "drift_detected",
          text: `${alert.reason}: ${alert.summary}`.slice(0, 500),
        });
        coordinatorQueued = true;
      }
      feedId = insertGoalSyncFeed({
        goal: activeGoal,
        goalId,
        projectId: meta.projectId,
        fingerprint: alert.fingerprint,
        at: alert.at,
        summary: alert.summary,
        totalCount: alert.totalCount,
        threadId,
      });
      // The message/coordinator/feed are already dispatched; persist the bookkeeping even
      // after dispose so the replacement instance's startup reconcile dedupes this alert.
      if (stateChanged) {
        if (pruneRecoveredComplete) deleteGoalSyncRecord(goalId, { allowDisposed: true });
        else writeGoalSyncRecord(nextRecord, { allowDisposed: true });
      }
    }
    if (siblingPropagation !== null) options.onSiblingPropagation?.(siblingPropagation);
    return {
      goalId,
      projectId: meta.projectId,
      state: applied.scope.state,
      alerted: emittedAlert !== null,
      alert: emittedAlert,
      fingerprint: applied.scope.fingerprint,
      stateChanged,
      threadId,
      feedId,
      coordinatorQueued,
      record: nextRecord,
    };
  }

  function goalSyncRecordHasActiveAlert(goalId: string): boolean {
    const record = readGoalSyncRecord(goalId);
    return (
      record !== null &&
      (record.state === "drifted" ||
        record.state === "ack" ||
        (record.state === "degraded" && record.drift !== null))
    );
  }

  function goalSyncTarget(goalId: string): { hostId: string | undefined; cwd: string } | null {
    const goal = goalById(goalId);
    if (goal !== undefined) {
      const meta = syncMetaFor(goal);
      return { hostId: meta.hostId, cwd: meta.cwd };
    }
    const record = readGoalSyncRecord(goalId);
    if (record !== null) return { hostId: record.hostId, cwd: record.cwd };
    return null;
  }

  function goalSyncMutationBusy(goalId: string): boolean {
    const target = goalSyncTarget(goalId);
    if (target === null) return false;
    return syncGuardCheckoutHasMutation(syncCheckoutKey(target.hostId, target.cwd));
  }

  const pendingSyncBaselineRetries = new Map<string, string>();

  async function captureGoalSyncBaseline(goalId: string, _reason = "capture"): Promise<void> {
    const target = goalSyncTarget(goalId);
    if (
      target !== null &&
      syncGuardCheckoutBusyByOtherInstance(
        syncGuardInstanceToken,
        syncCheckoutKey(target.hostId, target.cwd),
      )
    ) {
      pendingSyncBaselineRetries.set(goalId, _reason);
      noteGoalSyncMutation(goalId);
      return;
    }
    pendingSyncBaselineRetries.delete(goalId);
    const barrier =
      target === null
        ? null
        : beginSyncGuardMutation(syncGuardInstanceToken, goalId, target.hostId, target.cwd);
    try {
      let propagation: SyncSiblingPropagation | null = null;
      await withGoalSyncLock(goalId, async () => {
        await runGoalSyncLocked(goalId, "baseline", {
          onSiblingPropagation: (info) => {
            propagation = info;
          },
        });
      });
      if (propagation !== null) await propagateSyncSiblingJournals(goalId, propagation);
    } finally {
      if (barrier !== null) endSyncGuardMutation(barrier, syncGuardInstanceToken);
    }
    noteGoalSyncMutation(goalId);
  }

  async function recordGoalSyncCompletion(
    goalId: string,
    _reason = "completion",
    options: { scheduleProject?: boolean } = {},
  ): Promise<void> {
    const target = goalSyncTarget(goalId);
    const barrier =
      target === null
        ? null
        : beginSyncGuardMutation(syncGuardInstanceToken, goalId, target.hostId, target.cwd);
    try {
      let propagation: SyncSiblingPropagation | null = null;
      await withGoalSyncLock(goalId, async () => {
        await runGoalSyncLocked(goalId, "completion", {
          onSiblingPropagation: (info) => {
            propagation = info;
          },
        });
      });
      if (propagation !== null) await propagateSyncSiblingJournals(goalId, propagation);
    } finally {
      if (barrier !== null) endSyncGuardMutation(barrier, syncGuardInstanceToken);
    }
    if (options.scheduleProject !== false) noteGoalSyncMutation(goalId);
  }

  async function resolveGoalSyncScope(goalId: string, event: string): Promise<void> {
    await withGoalSyncLock(goalId, async () => {
      const existing = readGoalSyncRecord(goalId);
      if (existing === null) return;
      const goal = goalById(goalId);
      if (goal === undefined || goal.status === "complete") {
        if (existing.pendingSiblingPropagation !== true) deleteGoalSyncRecord(goalId);
        return;
      }
      const now = Date.now();
      const probe = await probeGoalGit({ hostId: existing.hostId, rootPath: existing.cwd });
      const latestGoal = goalById(goalId);
      if (latestGoal === undefined || latestGoal.status === "complete") {
        if (existing.pendingSiblingPropagation !== true) {
          deleteGoalSyncRecord(goalId, { allowDisposed: true });
        }
        return;
      }
      const nextScope = resolveScope(syncScopeFromRecord(existing), event, now);
      const nextRecord = syncRecordFrom(
        nextScope,
        syncMetaFor(latestGoal),
        resolvedSyncPrior(existing, probe, now),
      );
      writeGoalSyncRecord(nextRecord, { allowDisposed: true });
    });
    onSyncTrackingChanged();
  }

  async function syncThreadUsable(threadId: string): Promise<boolean> {
    try {
      const thread = (await bb.sdk.threads.get({ threadId })) as {
        status?: string;
        archivedAt?: unknown;
        deletedAt?: unknown;
      } | null;
      if (thread === null || thread === undefined) return false;
      if (thread.archivedAt !== undefined && thread.archivedAt !== null) return false;
      if (thread.deletedAt !== undefined && thread.deletedAt !== null) return false;
      const status = thread.status ?? "";
      return status !== "archived" && status !== "deleted" && status !== "cancelled";
    } catch {
      return false;
    }
  }

  async function syncAlertThreadId(
    goal: GoalRecord | undefined,
    projectId: string,
  ): Promise<string | null> {
    const candidates: string[] = [];
    const addCandidate = (threadId: string | null | undefined): void => {
      if (threadId === null || threadId === undefined || threadId === "" || threadId.startsWith("starting:")) return;
      if (!candidates.includes(threadId)) candidates.push(threadId);
    };
    if (goal !== undefined) {
      const origin = goal.origin.kind === "thread" ? goal.origin.threadId : goal.originThreadId;
      addCandidate(origin);
      addCandidate(goal.plannerThreadId);
      const runningCard = goal.cards.find(
        (card) => card.status === "running" && (card.threadId || card.workerThreadId),
      );
      addCandidate(goal.currentWorkerThreadId);
      addCandidate(runningCard?.threadId ?? runningCard?.workerThreadId ?? null);
      for (const card of [...goal.cards].reverse()) {
        addCandidate(card.workerThreadId ?? card.threadId ?? null);
      }
    }
    addCandidate(coordinatorThreads[projectId]?.threadId);
    for (const threadId of candidates) {
      if (await syncThreadUsable(threadId)) return threadId;
    }
    return null;
  }

  function syncAlertMessage(goalId: string, label: string, alert: {
    summary: string;
    totalCount: number;
    paths: SyncPathEntry[];
  }): string {
    const shown = alert.paths.slice(0, 5).map((entry) => entry.path).join(", ");
    const more = alert.totalCount > 5 ? ` (+${alert.totalCount - 5} more)` : "";
    const changeText = `${alert.totalCount} change${alert.totalCount === 1 ? "" : "s"}: ${shown}${more}`;
    return `Goal Sync Guard: ${label} ${goalId} has unexpected repo drift (${changeText}).\nNext: run Goal to integrate the change, run \`bb orchestrate goal-clear\` to clear it, or call \`orchestrate_manual_override\` to acknowledge it.`;
  }

  function insertGoalSyncFeed(args: {
    goal: GoalRecord | undefined;
    goalId: string;
    projectId: string;
    fingerprint: string;
    at: number;
    summary: string;
    totalCount: number;
    threadId: string | null;
    entryId?: string;
    sentence?: string;
  }): string {
    const activeCard =
      args.goal?.cards.find((card) => card.status === "running") ??
      args.goal?.cards.find((card) => card.status !== "green");
    const cardId = activeCard?.id ?? "sync";
    const cardTitle = (activeCard?.title ?? args.goal?.objective ?? "Goal sync guard").slice(0, 120);
    const label = args.goal === undefined ? "Goal" : runLabel(args.goal);
    const sentence = normalizeFeedSentence(
      args.sentence ?? `Unexpected repo change on ${label} ${args.goalId}: ${args.summary}`,
    ).slice(0, FEED_SENTENCE_MAX);
    const entry: FeedEntryView = {
      id: args.entryId ?? `sync:${args.goalId}:${args.fingerprint}`,
      projectId: args.projectId,
      at: args.at,
      cardId,
      cardTitle,
      runId: args.goalId,
      runLabel: label,
      sentence,
      type: "fix",
      threadId: args.threadId,
      hasScreenshot: false,
      kind: "card",
    };
    stateDb()
      .prepare(
        "INSERT INTO feed_entries (id, project_id, at, payload, screenshot_type, screenshot_data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      )
      .run(entry.id, entry.projectId, entry.at, JSON.stringify(entry), null, null);
    return entry.id;
  }

  type GoalSyncCheckResult = {
    goalId: string;
    projectId: string;
    state: SyncScope["state"];
    alerted: boolean;
    alert: unknown;
    fingerprint: string | null;
    stateChanged: boolean;
    threadId: string | null;
    feedId: string | null;
    coordinatorQueued: boolean;
    record: GoalSyncRecord | null;
  };

  async function checkGoalSyncScope(
    goalId: string,
    options: { probe?: SyncProbeOutcome; emitAlert?: boolean; expectedUpdatedAt?: number } = {},
  ): Promise<GoalSyncCheckResult | null> {
    let propagation: SyncSiblingPropagation | null = null;
    const result = await withGoalSyncLock(goalId, async () => {
      const result = await runGoalSyncLocked(goalId, "check", {
        ...options,
        onSiblingPropagation: (info) => {
          propagation = info;
        },
      });
      if (result === null) onSyncTrackingChanged();
      return result;
    });
    if (propagation !== null) await propagateSyncSiblingJournals(goalId, propagation);
    return result;
  }

  async function checkGoalSyncProject(projectId: string): Promise<GoalSyncCheckResult[]> {
    const records = listGoalSyncRecords(projectId).filter(isTrackedSyncRecord);
    const ordered = [
      ...records.filter((record) => record.pendingSiblingPropagation),
      ...records.filter((record) => !record.pendingSiblingPropagation),
    ];
    const recordById = new Map(ordered.map((record) => [record.goalId, record]));
    const checkoutKeys = new Set<string>();
    for (const record of records) {
      const goal = goalById(record.goalId);
      const meta = goal !== undefined ? syncMetaFor(goal) : { hostId: record.hostId, cwd: record.cwd };
      checkoutKeys.add(syncCheckoutKey(meta.hostId, meta.cwd));
    }
    const busyCheckouts = new Set<string>();
    for (const checkoutKey of checkoutKeys) {
      if (syncGuardCheckoutHasMutation(checkoutKey)) busyCheckouts.add(checkoutKey);
    }
    // A busy worker in any project sharing this checkout defers its sync scopes.
    for (const goal of Object.values(goals)) {
      const meta = syncMetaFor(goal);
      const checkoutKey = syncCheckoutKey(meta.hostId, meta.cwd);
      if (!checkoutKeys.has(checkoutKey) || busyCheckouts.has(checkoutKey)) continue;
      if (await goalHasBusyWorkerThread(goal)) busyCheckouts.add(checkoutKey);
    }
    const probes = new Map<string, SyncProbeOutcome>();
    let alertEmitted = false;
    const out: GoalSyncCheckResult[] = [];
    for (const goalId of recordById.keys()) {
      const goal = goalById(goalId);
      if (syncGuardDisposed) return out;
      const record = recordById.get(goalId) ?? readGoalSyncRecord(goalId);
      if (goal === undefined && record === null) continue;
      const meta = goal !== undefined ? syncMetaFor(goal) : { cwd: record!.cwd, hostId: record!.hostId };
      const checkoutKey = syncCheckoutKey(meta.hostId, meta.cwd);
      if (busyCheckouts.has(checkoutKey)) continue;
      let probe = probes.get(checkoutKey);
      if (probe === undefined) {
        probe = await probeGoalGit({ hostId: meta.hostId, rootPath: meta.cwd });
        probes.set(checkoutKey, probe);
      }
      if (syncGuardDisposed) return out;
      const result = await checkGoalSyncScope(goalId, {
        probe,
        emitAlert: !alertEmitted,
        expectedUpdatedAt: recordById.get(goalId)?.updatedAt,
      });
      if (result !== null) {
        if (result.alert !== null) alertEmitted = true;
        out.push(result);
      }
    }
    return out;
  }

  async function applyGoalSyncOverride(args: {
    goalId: string;
    reason: string;
    mode?: OverrideMode;
    paths?: Array<string | SyncPathEntry>;
    threadId: string;
    fingerprint?: string | null;
    probe?: SyncProbeOutcome;
  }): Promise<{
    goalId: string;
    outcome: OverrideRecord["outcome"];
    state: SyncScope["state"];
    fingerprint: string | null;
    record: OverrideRecord;
    sync: z.infer<typeof goalSyncSummarySchema> | null;
  }> {
    const goalId = args.goalId.trim();
    const reason = args.reason.trim();
    const threadId = args.threadId.trim();
    const fingerprintInput =
      args.fingerprint === undefined || args.fingerprint === null ? args.fingerprint : args.fingerprint.trim();
    const mode: OverrideMode = args.mode ?? "ack";
    if (goalId === "") {
      throw new PluginCliError("A goal id is required for a sync override.", { code: "sync_override_invalid" });
    }
    if (reason === "") {
      throw new PluginCliError("A reason is required for a sync override.", { code: "sync_override_invalid" });
    }
    if (threadId === "") {
      throw new PluginCliError("A thread id is required for a sync override.", { code: "sync_override_invalid" });
    }
    if (threadId.length > 128) {
      throw new PluginCliError("A thread id for a sync override must be at most 128 characters.", {
        code: "sync_override_invalid",
      });
    }
    if (typeof fingerprintInput === "string" && fingerprintInput.length > 128) {
      throw new PluginCliError("A fingerprint for a sync override must be at most 128 characters.", {
        code: "sync_override_invalid",
      });
    }
    if (mode !== "ack" && mode !== "clear" && mode !== "stop") {
      throw new PluginCliError(`Unknown sync override mode "${String(mode)}".`, { code: "sync_override_invalid" });
    }
    return withGoalSyncLock(goalId, async () => {
    const goal = goalById(goalId);
    const existing = readGoalSyncRecord(goalId);
    if (goal === undefined && existing === null) {
      throw new PluginCliError(`Goal ${goalId} was not found for a sync override.`, { code: "sync_scope_missing" });
    }
    if (goal !== undefined && goal.status === "complete") {
      if (existing?.pendingSiblingPropagation !== true) deleteGoalSyncRecord(goalId);
      throw new PluginCliError(`Goal ${goalId} was not found for a sync override.`, { code: "sync_scope_missing" });
    }
    const now = Date.now();
    let meta =
      goal !== undefined
        ? syncMetaFor(goal)
        : {
            goalId: existing!.goalId,
            projectId: existing!.projectId,
            cwd: existing!.cwd,
            hostId: existing!.hostId,
            goalStatus: existing!.goalStatus,
          };
    let scope = existing === null ? createScope(goalId, now) : syncScopeFromRecord(existing);
    const probe = args.probe ?? (await probeGoalGit({ hostId: meta.hostId, rootPath: meta.cwd }));
    const latestGoal = goalById(goalId);
    if (
      (goal !== undefined && latestGoal === undefined) ||
      (latestGoal !== undefined && latestGoal.status === "complete")
    ) {
      if (existing?.pendingSiblingPropagation !== true) {
        deleteGoalSyncRecord(goalId, { allowDisposed: true });
      }
      throw new PluginCliError(`Goal ${goalId} was not found for a sync override.`, { code: "sync_scope_missing" });
    }
    const activeGoal = latestGoal ?? goal;
    if (activeGoal !== undefined) meta = syncMetaFor(activeGoal);
    const pendingNonGreenCards =
      activeGoal === undefined ? 0 : activeGoal.cards.filter((card) => card.status !== "green").length;
    const observed = applyObservation(
      scope,
      probe.ok
        ? {
            goalId,
            status: meta.goalStatus,
            head: probe.head,
            entries: probe.entries,
            baseline: existing === null ? null : syncBaselineFromRecord(existing),
            journal: existing?.journal ?? [],
            pluginOwnedPaths: SYNC_PLUGIN_OWNED_PATHS,
            probe: { ok: true },
            pendingNonGreenCards,
          }
        : {
            goalId,
            status: meta.goalStatus,
            baseline: existing === null ? null : syncBaselineFromRecord(existing),
            journal: existing?.journal ?? [],
            pluginOwnedPaths: SYNC_PLUGIN_OWNED_PATHS,
            probe: { ok: false, timedOut: probe.timedOut, error: probe.error },
            pendingNonGreenCards,
          },
      now,
    );
    scope = observed.scope;
    const applied = applyOverride(
      scope,
      {
        reason,
        ...(args.paths === undefined ? {} : { paths: args.paths }),
        threadId,
        ...(fingerprintInput === undefined ? {} : { fingerprint: fingerprintInput }),
        mode,
      },
      now,
    );
    if (applied.record.outcome === "noop") {
      return {
        goalId,
        outcome: applied.record.outcome,
        state: applied.scope.state,
        fingerprint: applied.scope.fingerprint,
        record: applied.record,
        sync: goalSyncSummaryFor(goalId),
      };
    }
    const clearsJournal = applied.scope.state === "resolved" || applied.record.cleared === true;
    const priorRecord = existing ?? syncRecordFrom(scope, meta, null);
    const nextPrior = clearsJournal ? resolvedSyncPrior(priorRecord, probe, now) : priorRecord;
    const nextRecord = syncRecordFrom(applied.scope, meta, nextPrior);
    writeGoalSyncRecord(nextRecord, { allowDisposed: true });
    onSyncTrackingChanged();
    return {
      goalId,
      outcome: applied.record.outcome,
      state: applied.scope.state,
      fingerprint: applied.scope.fingerprint,
      record: applied.record,
      sync: goalSyncSummaryFor(goalId),
    };
    });
  }

  type ManualOverrideMode = "ack" | "cancel_goal_and_cards";
  let manualOverrideFeedSeq = 0;

  function manualOverrideFallbackThread(goal: GoalRecord | undefined): string | null {
    if (goal === undefined) return null;
    const usable = (id: string | null | undefined): string | null => {
      const value = typeof id === "string" ? id.trim() : "";
      return value === "" || value.startsWith("starting:") ? null : value;
    };
    const origin = goal.origin.kind === "thread" ? goal.origin.threadId : goal.originThreadId;
    const running = goal.cards.find((card) => card.status === "running");
    return (
      usable(origin) ??
      usable(goal.currentWorkerThreadId) ??
      usable(running?.threadId ?? null) ??
      usable(running?.workerThreadId ?? null) ??
      goal.cards.map((card) => usable(card.threadId ?? card.workerThreadId ?? null)).find((id) => id !== null) ??
      null
    );
  }

  function recordManualOverrideEvent(args: {
    goal: GoalRecord | undefined;
    goalId: string;
    projectId: string;
    threadId: string;
    mode: ManualOverrideMode;
    outcome: OverrideRecord["outcome"];
    reason: string;
    fingerprint: string;
    at: number;
    summary: string;
    totalCount: number;
    sentence: string;
  }): { feedId: string; coordinatorQueued: boolean } {
    const activeCard =
      args.goal?.cards.find((card) => card.status === "running") ??
      args.goal?.cards.find((card) => card.status !== "green");
    const label = args.goal === undefined ? "Goal" : runLabel(args.goal);
    enqueueCoordinatorEvent({
      projectId: args.projectId,
      goalId: args.goalId,
      goalLabel: label,
      cardId: activeCard?.id ?? "",
      cardKey: activeCard?.key ?? "",
      cardTitle: (activeCard?.title ?? args.goal?.objective ?? "Goal sync").slice(0, 120),
      kind: "manual_override",
      text: `Manual override ${args.mode} (${args.outcome}): ${args.reason}`.slice(0, 500),
    });
    manualOverrideFeedSeq += 1;
    const feedId = insertGoalSyncFeed({
      goal: args.goal,
      goalId: args.goalId,
      projectId: args.projectId,
      fingerprint: args.fingerprint,
      at: args.at,
      summary: args.summary,
      totalCount: args.totalCount,
      threadId: args.threadId,
      entryId: `sync:${args.goalId}:override:${args.mode}:${args.at}:${manualOverrideFeedSeq}`,
      sentence: args.sentence,
    });
    return { feedId, coordinatorQueued: configCache.coordinatorWakeEnabled };
  }

  async function runManualOverride(args: {
    projectId: string;
    goalId?: string;
    reason: string;
    paths?: string[];
    mode?: string;
    stop?: boolean;
    threadId?: string | null;
    allowThreadFallback?: boolean;
  }): Promise<{
    saved: true;
    goalId: string;
    outcome: OverrideRecord["outcome"];
    state: SyncScope["state"];
    fingerprint: string | null;
    mode: ManualOverrideMode;
    record: OverrideRecord;
    sync: z.infer<typeof goalSyncSummarySchema> | null;
    stopped: boolean;
    cleared: boolean;
    feedId: string;
    coordinatorQueued: boolean;
  }> {
    const projectId = args.projectId.trim();
    if (projectId === "") {
      throw new PluginCliError("A project id is required for a sync override.", { code: "project_required" });
    }
    const reason = args.reason.trim();
    if (reason === "") {
      throw new PluginCliError("A reason is required for a sync override.", { code: "sync_override_invalid" });
    }
    if (reason.length > SYNC_MAX_REASON_LEN) {
      throw new PluginCliError(`A sync override reason must be at most ${SYNC_MAX_REASON_LEN} characters.`, {
        code: "sync_override_invalid",
      });
    }
    const paths = (args.paths ?? []).map((path) => path.trim());
    if (paths.length > SYNC_MAX_PATHS) {
      throw new PluginCliError(`A sync override accepts at most ${SYNC_MAX_PATHS} paths.`, {
        code: "sync_override_invalid",
      });
    }
    if (paths.some((path) => path === "" || path.length > SYNC_MAX_PATH_LEN)) {
      throw new PluginCliError(
        `Sync override paths must be non-empty and at most ${SYNC_MAX_PATH_LEN} characters.`,
        { code: "sync_override_invalid" },
      );
    }
    const rawMode = (args.mode ?? "ack").trim();
    if (rawMode !== "ack" && rawMode !== "cancel_goal_and_cards") {
      throw new PluginCliError(`Unknown sync override mode "${rawMode}".`, { code: "sync_override_invalid" });
    }
    const mode: ManualOverrideMode = rawMode;
    const projects = await bb.sdk.projects.list({ includePersonal: false });
    if (!projects.some((project) => project.id === projectId)) {
      throw new PluginCliError(`Project ${projectId} was not found.`, { code: "project_not_found" });
    }
    const explicitGoalId = (args.goalId ?? "").trim();
    let goal: GoalRecord | undefined;
    let tracked: GoalSyncRecord | null = null;
    if (explicitGoalId !== "") {
      goal = goalById(explicitGoalId);
      if (goal === undefined) {
        throw new PluginCliError(`Goal ${explicitGoalId} was not found.`, { code: "goal_not_found" });
      }
      if (goal.projectId !== projectId) {
        throw new PluginCliError(`Goal ${goal.id} belongs to project ${goal.projectId}, not ${projectId}.`, {
          code: "goal_wrong_project",
        });
      }
    } else {
      goal = latestGoal(projectId);
      if (goal === undefined) {
        tracked = listGoalSyncRecords(projectId).find(isTrackedSyncRecord) ?? null;
        if (tracked === null) {
          throw new PluginCliError(`No Goal or tracked sync scope was found for project ${projectId}.`, {
            code: "goal_not_found",
          });
        }
        goal = goalById(tracked.goalId);
      }
    }
    const targetGoalId = goal?.id ?? tracked!.goalId;
    let threadId = (args.threadId ?? "").trim();
    if (threadId === "" && args.allowThreadFallback === true) {
      threadId = manualOverrideFallbackThread(goal) ?? "";
    }
    if (threadId === "") {
      throw new PluginCliError("A thread context is required for a sync override.", { code: "thread_required" });
    }
    if (threadId.length > 128) {
      throw new PluginCliError("A thread id for a sync override must be at most 128 characters.", {
        code: "sync_override_invalid",
      });
    }

    if (mode === "ack") {
      const probeLocation =
        goal !== undefined
          ? { hostId: goal.location.hostId, rootPath: goal.location.rootPath }
          : { hostId: tracked!.hostId, rootPath: tracked!.cwd };
      const probe = await probeGoalGit(probeLocation);
      if (!probe.ok) {
        throw new PluginCliError(
          `Goal Sync Guard git probe failed for ${targetGoalId}: ${probe.timedOut ? "timeout" : (probe.error ?? "probe failed")}. Nothing was acknowledged.`,
          { code: "sync_probe_failed" },
        );
      }
      const result = await applyGoalSyncOverride({
        goalId: targetGoalId,
        reason,
        mode: "ack",
        threadId,
        paths,
        probe,
      });
      if (result.outcome !== "acked") {
        throw new PluginCliError(`Goal Sync Guard has no matching drift to acknowledge for ${targetGoalId}.`, {
          code: "sync_no_drift",
        });
      }
      const audit = result.record;
      const notifications = recordManualOverrideEvent({
        goal,
        goalId: targetGoalId,
        projectId,
        threadId,
        mode,
        outcome: audit.outcome,
        reason,
        fingerprint: audit.fingerprint,
        at: audit.at,
        summary: result.sync?.drift?.summary ?? "",
        totalCount: result.sync?.drift?.count ?? 0,
        sentence: `Acknowledged Goal Sync Guard drift on ${goal === undefined ? "Goal" : runLabel(goal)} ${targetGoalId}: ${reason}`,
      });
      return {
        saved: true,
        goalId: targetGoalId,
        outcome: audit.outcome,
        state: result.state,
        fingerprint: result.fingerprint,
        mode,
        record: audit,
        sync: result.sync,
        stopped: audit.stopped,
        cleared: audit.cleared,
        ...notifications,
      };
    }

    if (goal === undefined) {
      throw new PluginCliError(`Goal ${targetGoalId} was not found.`, { code: "goal_not_found" });
    }
    const current = resolveGoalForMutation(projectId, goal.id);
    // awaiting_acceptance still needs the explicit stop:true flag, though its workers are already done.
    const needsStopGuard = !GOAL_TERMINAL_STATUSES.includes(current.status);
    if (needsStopGuard && args.stop !== true) {
      throw new PluginCliError(
        `${runLabel(current)} is ${current.status}; pass stop:true to cancel the Goal and its cards.`,
        { code: "stop_required" },
      );
    }
    const meta = syncMetaFor(current);
    const existingRecord = readGoalSyncRecord(current.id);
    let stopped = false;
    if (needsStopGuard && !goalIsFinished(current.status)) {
      await stopGoal(projectId, current.id);
      stopped = true;
    }
    const priorRecord = readGoalSyncRecord(current.id) ?? existingRecord;
    await clearGoal(projectId, current.id);
    const now = Date.now();
    const auditFingerprint = priorRecord?.drift?.fingerprint ?? priorRecord?.lastFingerprint ?? "";
    const baseScope = priorRecord === null ? createScope(current.id, now) : syncScopeFromRecord(priorRecord);
    const applied = applyOverride(
      baseScope,
      {
        reason,
        paths,
        threadId,
        ...(auditFingerprint === "" ? {} : { fingerprint: auditFingerprint }),
        mode: "cancel_goal_and_cards",
        stopped,
      },
      now,
    );
    const nextRecord = syncRecordFrom(applied.scope, meta, priorRecord);
    writeGoalSyncRecord(nextRecord, { allowDisposed: true });
    onSyncTrackingChanged();
    const notifications = recordManualOverrideEvent({
      goal: current,
      goalId: current.id,
      projectId,
      threadId,
      mode,
      outcome: applied.record.outcome,
      reason,
      fingerprint: applied.record.fingerprint,
      at: applied.record.at,
      summary: "",
      totalCount: 0,
      sentence: `Cancelled ${runLabel(current)} and cleared its cards via manual override: ${reason}`,
    });
    return {
      saved: true,
      goalId: current.id,
      outcome: applied.record.outcome,
      state: applied.scope.state,
      fingerprint: applied.record.fingerprint,
      mode,
      record: applied.record,
      sync: goalSyncSummaryFor(current.id),
      stopped,
      cleared: applied.record.cleared,
      ...notifications,
    };
  }

  const SYNC_COALESCE_MS = 200;
  const SYNC_SWEEP_INTERVAL_MS = 60_000;
  const SYNC_SWEEP_JITTER_MS = 15_000;
  const SYNC_SWEEP_MIN_GAP_MS = 60_000;
  type SyncProjectSchedulerState = {
    timer: unknown | null;
    inFlight: boolean;
    pending: boolean;
  };
  const syncProjectScheduler = new Map<string, SyncProjectSchedulerState>();
  const syncLastSweepAt = new Map<string, number>();
  let syncSweepTimer: unknown | null = null;
  let syncGuardDisposed = false;

  function syncGuardHooks(): SyncGuardSchedulerHooks {
    return syncGuardSchedulerHooksForTests ?? defaultSyncGuardSchedulerHooks;
  }

  function unrefSyncGuardHandle(handle: unknown): void {
    const candidate = handle as { unref?: () => void } | null;
    if (candidate !== null && candidate !== undefined && typeof candidate.unref === "function") {
      candidate.unref();
    }
  }

  // A cancel_goal_and_cards record is the kept audit for a cleared Goal, not live tracking.
  function isManualCancelAuditRecord(record: GoalSyncRecord): boolean {
    return record.override?.mode === "cancel_goal_and_cards";
  }

  function isTrackedSyncRecord(record: GoalSyncRecord): boolean {
    if (isManualCancelAuditRecord(record)) return false;
    if (record.pendingSiblingPropagation === true) return true;
    if (record.stopped) return false;
    const goal = goalById(record.goalId);
    return goal === undefined || goal.status !== "complete";
  }

  function syncTrackedGoalIds(projectId: string): string[] {
    return listGoalSyncRecords(projectId)
      .filter(isTrackedSyncRecord)
      .map((record) => record.goalId);
  }

  function syncTrackedProjects(): string[] {
    const projects = new Set<string>();
    for (const record of listGoalSyncRecords()) {
      if (isTrackedSyncRecord(record)) projects.add(record.projectId);
    }
    return [...projects];
  }

  function clearSyncProjectTimer(projectId: string): void {
    const state = syncProjectScheduler.get(projectId);
    if (state === undefined || state.timer === null) return;
    syncGuardHooks().clearTimer(state.timer);
    state.timer = null;
  }

  function refreshSyncSweepTimer(): void {
    if (syncGuardDisposed) return;
    if (syncTrackedProjects().length === 0) {
      if (syncSweepTimer !== null) {
        syncGuardHooks().clearTimer(syncSweepTimer);
        syncSweepTimer = null;
      }
      return;
    }
    if (syncSweepTimer !== null) return;
    const hooks = syncGuardHooks();
    const jitter = Math.max(0, Math.min(1, hooks.random()));
    const delay = SYNC_SWEEP_INTERVAL_MS + Math.floor(jitter * SYNC_SWEEP_JITTER_MS);
    let handle: unknown = null;
    handle = hooks.setTimer(() => {
      if (syncSweepTimer !== handle) return;
      syncSweepTimer = null;
      void runSyncSweep().catch((error: unknown) => {
        bb.log.warn(`goal sync sweep failed: ${errorText(error)}`);
      });
    }, delay);
    unrefSyncGuardHandle(handle);
    syncSweepTimer = handle;
  }

  function onSyncTrackingChanged(): void {
    const tracked = new Set(syncTrackedProjects());
    for (const [projectId, state] of [...syncProjectScheduler.entries()]) {
      if (tracked.has(projectId)) continue;
      if (state.timer !== null) {
        syncGuardHooks().clearTimer(state.timer);
        state.timer = null;
      }
      if (!state.inFlight) syncProjectScheduler.delete(projectId);
      syncLastSweepAt.delete(projectId);
    }
    for (const projectId of [...syncLastSweepAt.keys()]) {
      if (!tracked.has(projectId)) syncLastSweepAt.delete(projectId);
    }
    refreshSyncSweepTimer();
  }

  function scheduleProjectSync(projectId: string): void {
    if (syncGuardDisposed || projectId === "") return;
    if (syncTrackedGoalIds(projectId).length === 0) {
      clearSyncProjectTimer(projectId);
      refreshSyncSweepTimer();
      return;
    }
    const state = syncProjectScheduler.get(projectId) ?? {
      timer: null,
      inFlight: false,
      pending: false,
    };
    syncProjectScheduler.set(projectId, state);
    refreshSyncSweepTimer();
    if (state.inFlight) {
      state.pending = true;
      return;
    }
    if (state.timer !== null) return;
    const hooks = syncGuardHooks();
    let handle: unknown = null;
    handle = hooks.setTimer(() => {
      if (state.timer !== handle) return;
      state.timer = null;
      if (syncGuardDisposed) return;
      void runProjectSync(projectId);
    }, SYNC_COALESCE_MS);
    unrefSyncGuardHandle(handle);
    state.timer = handle;
  }

  async function runProjectSync(projectId: string): Promise<void> {
    const state = syncProjectScheduler.get(projectId) ?? {
      timer: null,
      inFlight: false,
      pending: false,
    };
    syncProjectScheduler.set(projectId, state);
    if (state.timer !== null) {
      syncGuardHooks().clearTimer(state.timer);
      state.timer = null;
    }
    if (state.inFlight) {
      state.pending = true;
      return;
    }
    const trackedGoalIds = syncTrackedGoalIds(projectId);
    if (trackedGoalIds.length === 0) {
      clearSyncProjectTimer(projectId);
      if (!state.inFlight) syncProjectScheduler.delete(projectId);
      refreshSyncSweepTimer();
      return;
    }
    if (trackedGoalIds.some((goalId) => goalSyncMutationBusy(goalId))) {
      scheduleProjectSync(projectId);
      return;
    }
    state.inFlight = true;
    try {
      await checkGoalSyncProject(projectId);
    } catch (error) {
      bb.log.warn(`goal sync check failed for ${projectId}: ${errorText(error)}`);
    } finally {
      state.inFlight = false;
      const pending = state.pending;
      state.pending = false;
      if (pending && !syncGuardDisposed && syncTrackedGoalIds(projectId).length > 0) {
        scheduleProjectSync(projectId);
      } else if (syncTrackedGoalIds(projectId).length === 0) {
        clearSyncProjectTimer(projectId);
        syncProjectScheduler.delete(projectId);
      }
      onSyncTrackingChanged();
    }
  }

  async function checkGoalSyncProjectSingleFlight(projectId: string): Promise<GoalSyncCheckResult[]> {
    if (syncGuardDisposed) return [];
    const state = syncProjectScheduler.get(projectId) ?? {
      timer: null,
      inFlight: false,
      pending: false,
    };
    syncProjectScheduler.set(projectId, state);
    if (state.inFlight) {
      state.pending = true;
      return [];
    }
    state.inFlight = true;
    try {
      return await checkGoalSyncProject(projectId);
    } finally {
      state.inFlight = false;
      const pending = state.pending;
      state.pending = false;
      if (pending && !syncGuardDisposed && syncTrackedGoalIds(projectId).length > 0) {
        scheduleProjectSync(projectId);
      } else if (syncTrackedGoalIds(projectId).length === 0) {
        clearSyncProjectTimer(projectId);
        syncProjectScheduler.delete(projectId);
      }
      onSyncTrackingChanged();
    }
  }

  async function pruneGoalSyncScopes(now: number): Promise<string[]> {
    const pruned: string[] = [];
    const goalGoneOrComplete = (record: GoalSyncRecord): boolean => {
      if (isManualCancelAuditRecord(record)) return false;
      if (record.pendingSiblingPropagation === true) return false;
      const goal = goalById(record.goalId);
      return goal === undefined || goal.status === "complete";
    };
    for (const record of listGoalSyncRecords()) {
      if (await pruneGoalSyncRecordIf(record.goalId, goalGoneOrComplete)) pruned.push(record.goalId);
    }
    const remaining = listGoalSyncRecords().map((record) => syncScopeFromRecord(record));
    const expired = pruneOrphanScopes(remaining, now, SYNC_ORPHAN_WINDOW_MS);
    for (const goalId of expired.pruned) {
      const stillExpired = (record: GoalSyncRecord): boolean => {
        if (isManualCancelAuditRecord(record)) return false;
        if (goalGoneOrComplete(record)) return true;
        const scope = syncScopeFromRecord(record);
        return pruneOrphanScopes([scope], now, SYNC_ORPHAN_WINDOW_MS).pruned.length > 0;
      };
      if (await pruneGoalSyncRecordIf(goalId, stillExpired)) pruned.push(goalId);
    }
    if (pruned.length > 0) onSyncTrackingChanged();
    return pruned;
  }

  const SYNC_BUSY_THREAD_STATUSES = new Set(["active", "pending", "starting", "stopping"]);

  async function propagateSyncSiblingJournals(
    sourceGoalId: string,
    info: SyncSiblingPropagation,
  ): Promise<void> {
    const dirty = new Set(info.dirtyPaths);
    for (const record of listGoalSyncRecords()) {
      if (record.goalId === sourceGoalId) continue;
      const goal = goalById(record.goalId);
      const meta = goal !== undefined ? syncMetaFor(goal) : { hostId: record.hostId, cwd: record.cwd };
      if (syncCheckoutKey(meta.hostId, meta.cwd) !== syncCheckoutKey(info.hostId, info.cwd)) continue;
      await withGoalSyncLock(record.goalId, async () => {
        const current = readGoalSyncRecord(record.goalId);
        if (current === null || !isTrackedSyncRecord(current)) return;
        const currentJournal = current.journal ?? [];
        const kept = currentJournal.filter((path) => dirty.has(path));
        const siblingPreserved = new Set((current.drift?.paths ?? []).map((entry) => entry.path));
        const siblingFilter = current.driftFilter ?? null;
        const siblingTruncated =
          current.drift !== null &&
          (current.drift.count > current.drift.paths.length ||
            current.totalCount > current.entries.length);
        const observed =
          siblingTruncated && siblingFilter === null
            ? []
            : info.observed.filter(
                (path) =>
                  !siblingPreserved.has(path) &&
                  (siblingFilter === null || !bloomContainsPath(siblingFilter, path)),
              );
        const nextJournal =
          observed.length === 0
            ? kept
            : Array.from(new Set([...kept, ...observed])).slice(-SYNC_JOURNAL_MAX);
        if (
          nextJournal.length === currentJournal.length &&
          nextJournal.every((path, index) => path === currentJournal[index])
        ) {
          return;
        }
        // Bump updatedAt so an in-flight project check re-probes instead of reusing a pre-merge probe.
        const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
        writeGoalSyncRecord({ ...current, journal: nextJournal, updatedAt }, { allowDisposed: true });
      });
    }
  }

  async function goalHasBusyWorkerThread(goal: GoalRecord): Promise<boolean> {
    const runningCard = goal.cards.find((card) => card.status === "running");
    if (runningCard === undefined) return false;
    const threadId =
      goal.currentWorkerThreadId ?? runningCard.workerThreadId ?? runningCard.threadId ?? null;
    if (threadId === null || threadId === "" || threadId.startsWith("starting:")) return false;
    try {
      const thread = (await bb.sdk.threads.get({ threadId })) as { status?: string } | null;
      if (thread !== null && thread !== undefined && SYNC_BUSY_THREAD_STATUSES.has(thread.status ?? "")) {
        return true;
      }
    } catch {
      // A thread lookup failure must not stop the check.
    }
    return false;
  }

  async function runSyncSweep(nowOverride?: number): Promise<void> {
    if (syncGuardDisposed) return;
    const now = nowOverride ?? syncGuardHooks().now();
    try {
      await pruneGoalSyncScopes(now);
      for (const projectId of syncTrackedProjects()) {
        if (syncGuardDisposed) break;
        const last = syncLastSweepAt.get(projectId);
        if (last !== undefined && now - last < SYNC_SWEEP_MIN_GAP_MS) continue;
        syncLastSweepAt.set(projectId, now);
        await runProjectSync(projectId);
      }
    } finally {
      refreshSyncSweepTimer();
    }
  }

  async function reconcileGoalSyncOnStartup(): Promise<void> {
    await pruneGoalSyncScopes(syncGuardHooks().now());
    for (const projectId of syncTrackedProjects()) {
      if (syncGuardDisposed) break;
      await runProjectSync(projectId);
    }
    refreshSyncSweepTimer();
  }

  function noteGoalSyncMutation(goalId: string): void {
    const projectId = goalById(goalId)?.projectId ?? readGoalSyncRecord(goalId)?.projectId ?? null;
    if (projectId !== null) scheduleProjectSync(projectId);
    else onSyncTrackingChanged();
  }

  function scheduleSyncForThreadEvent(
    thread:
      | { id?: string; threadId?: string; projectId?: string | null }
      | null
      | undefined,
  ): void {
    if (thread === null || thread === undefined) return;
    const threadId =
      typeof thread.id === "string"
        ? thread.id
        : typeof thread.threadId === "string"
          ? thread.threadId
          : "";
    const projects = new Set<string>();
    if (threadId !== "") {
      for (const goal of Object.values(goals)) {
        const touches =
          goal.plannerThreadId === threadId ||
          goal.currentWorkerThreadId === threadId ||
          goal.originThreadId === threadId ||
          (goal.origin.kind === "thread" && goal.origin.threadId === threadId) ||
          (goal.fixThreads ?? []).some((fix) => fix.threadId === threadId) ||
          goal.cards.some(
            (card) => card.threadId === threadId || card.workerThreadId === threadId,
          );
        if (touches) projects.add(goal.projectId);
      }
    }
    const threadProjectId = typeof thread.projectId === "string" ? thread.projectId : "";
    if (projects.size === 0 && threadProjectId !== "" && syncTrackedProjects().includes(threadProjectId)) {
      projects.add(threadProjectId);
    }
    for (const projectId of projects) scheduleProjectSync(projectId);
  }

  function retryPendingSyncBaselines(): void {
    if (syncGuardDisposed) return;
    for (const [goalId, reason] of [...pendingSyncBaselineRetries.entries()]) {
      const target = goalSyncTarget(goalId);
      if (target === null) {
        pendingSyncBaselineRetries.delete(goalId);
        continue;
      }
      if (syncGuardCheckoutHasMutation(syncCheckoutKey(target.hostId, target.cwd))) continue;
      pendingSyncBaselineRetries.delete(goalId);
      void captureGoalSyncBaseline(goalId, reason).catch((error: unknown) => {
        bb.log.warn(`goal sync baseline retry failed for ${goalId}: ${errorText(error)}`);
      });
    }
  }

  function wakeAfterSyncGuardMutation(goalId: string): void {
    if (syncGuardDisposed) return;
    retryPendingSyncBaselines();
    noteGoalSyncMutation(goalId);
  }

  function stopSyncGuardScheduler(): void {
    syncGuardDisposed = true;
    syncGuardMutationReleaseListeners.delete(wakeAfterSyncGuardMutation);
    pendingSyncBaselineRetries.clear();
    const hooks = syncGuardHooks();
    for (const state of syncProjectScheduler.values()) {
      if (state.timer !== null) hooks.clearTimer(state.timer);
      state.timer = null;
      state.pending = false;
    }
    syncProjectScheduler.clear();
    if (syncSweepTimer !== null) hooks.clearTimer(syncSweepTimer);
    syncSweepTimer = null;
    syncLastSweepAt.clear();
    if (activeSyncGuardSchedulerDispose === stopSyncGuardScheduler) {
      activeSyncGuardSchedulerDispose = null;
    }
  }

  syncGuardMutationReleaseListeners.add(wakeAfterSyncGuardMutation);
  activeSyncGuardSchedulerDispose = stopSyncGuardScheduler;

  setSyncGuardRuntimeForTests({
    checkScope: (goalId) => checkGoalSyncScope(goalId),
    checkProject: (projectId) => checkGoalSyncProjectSingleFlight(projectId),
    captureBaseline: (goalId, reason) => captureGoalSyncBaseline(goalId, reason),
    recordCompletion: (goalId, reason) => recordGoalSyncCompletion(goalId, reason),
    applyOverride: (args) => applyGoalSyncOverride(args),
    resolve: async (goalId, event) => resolveGoalSyncScope(goalId, event),
    prune: (goalId) => pruneGoalSyncRecord(goalId),
    getRecord: (goalId) => readGoalSyncRecord(goalId),
    listRecords: (projectId) => listGoalSyncRecords(projectId),
    readFeedEntries: (projectId) => readFeedEntries(projectId),
    getCoordinatorWakeQueue: () => coordinatorWakeQueue,
    setGoalStatusForTests: (goalId, status) => {
      const goal = goalById(goalId);
      if (goal !== undefined) goal.status = status as GoalStatus;
    },
    closeBoardWatchersForTests: () => {
      stopSyncGuardScheduler();
      for (const feed of feeds.values()) {
        feed.watcher?.close();
        feed.watcher = null;
        wake(feed);
      }
      feeds.clear();
    },
    runSweepForTests: (now) => runSyncSweep(now),
    timerCountForTests: () => {
      let count = syncSweepTimer !== null ? 1 : 0;
      for (const state of syncProjectScheduler.values()) {
        if (state.timer !== null) count += 1;
      }
      return count;
    },
  });

  const runnerBusy = new Set<string>();
  const runnerAgain = new Map<string, Set<string>>();
  const activeVerifications = new Map<string, { cancel: () => void; done: Promise<void> }>();

  function cancelVerification(goalId: string): void {
    activeVerifications.get(goalId)?.cancel();
  }

  function runTaskBrief(run: GoalRecord, card: GoalCardState, dirtyFiles: string[] = []): string {
    if (run.plan === null) return "";
    const plan = run.plan;
    const task = plan.tasks.find((item) => item.id === card.key);
    if (task === undefined) return "";
    const criteria = criteriaForTask(plan, task.id);
    const lines: string[] = [
      "## Task contract (runner-owned)",
      `Task ${task.id}: ${task.title}`,
      `Files: ${task.files.length === 0 ? "(verify-only / none declared)" : task.files.join(", ")}`,
      `Depends on: ${task.deps.length === 0 ? "none" : task.deps.join(", ")}`,
      ...(task.kind === "" ? [] : [`Task kind: ${task.kind}`]),
    ];
    if (task.constraints !== "") lines.push(`Constraints: ${task.constraints}`);
    lines.push("Acceptance criteria for this task:");
    for (const criterion of criteria) {
      const command =
        criterion.command === undefined || criterion.command.trim() === ""
          ? run.adoptedChain !== null && run.adoptedChain !== undefined
            ? "judged: worker self-checks; the Goal result awaits one human acceptance at the end"
            : "judged: verification pauses for human acceptance"
          : `command \`${criterion.command}\``;
      lines.push(`- [${criterion.id}] ${criterion.criterion} — verify: ${criterion.verify} (${command})`);
    }
    if (plan.protectedPaths.length > 0) {
      lines.push(`Protected paths (do not edit): ${plan.protectedPaths.map((path) => `\`${path}\``).join(", ")}`);
    }
    if (taskUsesUiLens(task) && plan.interface !== null) {
      lines.push("Chosen interface direction (do not substitute another):", JSON.stringify(plan.interface).slice(0, 4000));
    }
    const feedback = workerFeedbackError(card.lastError);
    if (feedback !== null) {
      lines.push(`Previous attempt/review feedback to address:\n${feedback}`);
    }
    const rulesBlock = projectRulesPromptBlock(projectRulesFor(run.projectId), {
      kind: task.kind,
      files: task.files,
    });
    if (rulesBlock !== "") lines.push(rulesBlock);
    const dirtyNote = inheritedWorktreeNote(dirtyFiles);
    if (dirtyNote !== null) lines.push(dirtyNote);
    if (
      run.adoptedChain !== null &&
      run.adoptedChain !== undefined &&
      run.acceptance?.state === "changes_requested" &&
      run.acceptance.comment !== null &&
      run.acceptance.comment.trim() !== ""
    ) {
      lines.push(`Human feedback from sending back the previous result:\n${run.acceptance.comment.trim()}`);
    }
    lines.push(
      "Test value + red proof: add only tests/checks that prove an observable behaviour or a real regression risk; no mock-only or implementation-only tests, and no duplicate proof. Red means the expected assertion fails, not setup/import/syntax; do not add tests with no value.",
      "The runner owns kanvas.json and verification; do not update Kanvas cards, do not spawn orchestrator gates, and report your diff and observed checks.",
    );
    return lines.join("\n");
  }

  function boardPathInRepo(goal: GoalRecord): string | null {
    const root = goal.location.rootPath.replace(/\/+$/, "");
    const full = goal.location.path;
    if (full === root || full === "") return null;
    if (full.startsWith(`${root}/`)) return full.slice(root.length + 1);
    if (!full.startsWith("/")) return full;
    return null;
  }

  async function recordGoalWorktreeNote(goalId: string): Promise<void> {
    const goal = goalById(goalId);
    if (goal === undefined) return;
    let note: string | null;
    try {
      const result = await runHostCommand(workspaceLocationOfGoal(goal), GIT_STATUS_COMMAND, 15000);
      if (result.exitCode !== 0) return;
      const dirty = parseGitStatusPaths(result.output);
      const baseline = goal.git?.baseline ?? null;
      const fresh = baseline === null ? dirty : dirty.filter((path) => !gitPathDirty(baseline, path));
      const boardPath = goal.workspace ? null : boardPathInRepo(goal);
      const declared = [
        ...new Set([
          ...(goal.plan?.tasks ?? []).flatMap((task) => task.files.map(normalizeRepoPath)),
          ...(boardPath === null ? [] : [normalizeRepoPath(boardPath)]),
        ]),
      ];
      // The checkout is shared with other runs, so declared paths name this Goal's changes first;
      // undeclared fresh paths are still reported because they may be the Goal's uncommitted work.
      const own =
        declared.length === 0
          ? fresh
          : fresh.filter((path) =>
              declared.some(
                (file) => file === path || file.startsWith(path.endsWith("/") ? path : `${path}/`),
              ),
            );
      if (own.length > 0) {
        const listed = own.slice(0, 10).join(", ");
        const more = own.length > 10 ? ` (+${own.length - 10} more)` : "";
        const extra = fresh.length - own.length;
        note = `Working tree still has ${own.length} uncommitted file(s)${baseline === null ? "" : " changed since this Goal started"}: ${listed}${more}${extra > 0 ? ` (+${extra} other uncommitted path(s) in this shared checkout)` : ""}`;
      } else if (fresh.length > 0) {
        const listed = fresh.slice(0, 10).join(", ");
        const more = fresh.length > 10 ? ` (+${fresh.length - 10} more)` : "";
        note = `Working tree still has ${fresh.length} uncommitted file(s)${baseline === null ? "" : " changed since this Goal started"}, none declared by this Goal: ${listed}${more}`;
      } else if (dirty.length > 0) {
        note = `Working tree has ${dirty.length} uncommitted pre-existing file(s), none changed by this Goal`;
      } else {
        note = null;
      }
    } catch (error) {
      bb.log.warn(`goal worktree note failed: ${errorText(error)}`);
      return;
    }
    await enqueue(async () => {
      const current = goalById(goalId);
      if (current === undefined) return;
      if ((current.worktreeNote ?? null) === note) return;
      current.worktreeNote = note;
      if (note !== null && current.git !== undefined && current.git !== null && !current.git.notes.includes(note)) {
        current.git.notes.push(note);
      }
      current.updatedAt = Date.now();
      await persistGoals();
    });
  }

  async function enterGoalBranch(goal: GoalRecord, git: GoalGitState, branch: string): Promise<boolean> {
    try {
      const result = await runHostCommand(workspaceLocationOfGoal(goal), gitBranchCommand(branch), 20000);
      if (result.exitCode === 0) return true;
      const note = `git: branch ${branch} failed (exit ${result.exitCode}): ${result.output.trim().slice(-200)}`;
      if (!git.notes.includes(note)) git.notes.push(note);
      return false;
    } catch (error) {
      const note = `git: branch ${branch} failed: ${errorText(error)}`;
      if (!git.notes.includes(note)) git.notes.push(note);
      return false;
    }
  }

  function workspaceKeyOf(goal: GoalRecord): string {
    return workspaceKey(workspaceLocationOfGoal(goal));
  }

  function goalCheckoutKey(goal: GoalRecord): string {
    return workspaceKeyOf(goal);
  }

  async function ensureGoalWorkspace(
    goalId: string,
  ): Promise<{ location: BoardLocation; environmentId?: string } | { error: string }> {
    const goal = goalById(goalId);
    if (goal === undefined) return { error: "Goal disappeared before workspace setup." };
    if (!configCache.goalWorktreeEnabled) {
      return { location: boardLocationOfGoal(goal) };
    }
    if (goal.workspace) {
      if (goal.workspaceState === "ready") {
        return { location: workspaceLocationOfGoal(goal), environmentId: goal.workspace.environmentId };
      }
      // Restored Goals carry workspace metadata without a verified environment. Reuse it only if alive.
      let existing: Awaited<ReturnType<typeof bb.sdk.environments.get>> | null = null;
      try {
        if (typeof bb.sdk.environments.get === "function") {
          existing = await bb.sdk.environments.get({ environmentId: goal.workspace.environmentId });
        }
      } catch {
        existing = null;
      }
      if (existing?.status === "ready" && typeof existing.path === "string" && existing.path !== "") {
        goal.workspace.rootPath = existing.path;
        if (existing.branchName) goal.workspace.branch = existing.branchName;
        const protectedFiles = await snapshotProtectedFiles(
          {
            hostId: existing.hostId ?? goal.workspace.hostId ?? undefined,
            rootPath: existing.path,
            path: goal.location.path,
          },
          goal.plan?.protectedPaths ?? [],
        );
        goal.workspace.protectedFiles = protectedFiles;
        goal.workspaceState = "ready";
        goal.workspaceError = null;
        goal.updatedAt = Date.now();
        storeWorkspaceProtectedSnapshots(goal.id, protectedFiles);
        await persistGoals();
        return { location: workspaceLocationOfGoal(goal), environmentId: goal.workspace.environmentId };
      }
      goal.workspace = null;
    }
    goal.workspaceState = "preparing";
    goal.workspaceError = null;
    goal.updatedAt = Date.now();
    await persistGoals();
    let environmentId: string | null = null;
    try {
      const env = await bb.sdk.environments.experimental_create({
        projectId: goal.projectId,
        ...(goal.location.hostId === null ? {} : { hostId: goal.location.hostId }),
        provider: {
          id: "git-worktree",
          inputs: { branch: { kind: "default" }, folders: [] },
        },
        name: `orchestrate-${goal.id}`.slice(0, 120),
        hold: "user",
        wait: true,
      });
      environmentId = env.id;
      if (env.status !== "ready" || typeof env.path !== "string" || env.path === "") {
        throw new Error(`environment ${env.id} is ${env.status}${env.path ? "" : " without a workspace path"}`);
      }
      const location: BoardLocation = {
        hostId: env.hostId ?? goal.location.hostId ?? undefined,
        rootPath: env.path,
        path: goal.location.path,
      };
      const rawBaseHead = goal.protectedBaseHead ?? null;
      const baseHead =
        rawBaseHead !== null && /^[0-9a-f]{4,64}$/i.test(rawBaseHead) ? rawBaseHead : null;
      const protectedFiles = await snapshotProtectedFiles(location, goal.plan?.protectedPaths ?? []);
      const workspace: GoalWorkspace = {
        type: "managed-worktree",
        hostId: env.hostId ?? goal.location.hostId ?? null,
        rootPath: env.path,
        branch: env.branchName ?? "",
        environmentId: env.id,
        baseHead,
        protectedFiles,
      };
      const cleanGoal = goalById(goalId);
      if (cleanGoal === undefined) {
        await bb.sdk.environments.delete({ environmentId: env.id }).catch(() => {});
        return { error: "Goal disappeared during workspace setup." };
      }
      cleanGoal.workspace = workspace;
      cleanGoal.workspaceState = "ready";
      cleanGoal.workspaceError = null;
      cleanGoal.updatedAt = Date.now();
      storeWorkspaceProtectedSnapshots(cleanGoal.id, protectedFiles);
      await persistGoals();
      return { location: workspaceLocationOfGoal(cleanGoal), environmentId: env.id };
    } catch (error) {
      if (environmentId !== null) {
        await bb.sdk.environments.delete({ environmentId }).catch(() => {});
      }
      const failed = goalById(goalId);
      if (failed !== undefined) {
        failed.workspace = null;
        failed.workspaceState = "failed";
        failed.workspaceError = `Goal workspace unavailable: ${errorText(error)}`;
        failed.updatedAt = Date.now();
        await persistGoals();
      }
      return { error: `Goal workspace unavailable: ${errorText(error)}` };
    }
  }

  async function releaseGoalWorkspace(goalId: string, reason: string): Promise<void> {
    const goal = goalById(goalId);
    const workspace = goal?.workspace ?? null;
    if (goal === undefined || workspace === null) return;
    const location = rawWorkspaceLocationOfGoal(goal);
    let preserveNote: string | null = null;
    try {
      const status = await runHostCommand(location, GIT_STATUS_COMMAND, 15_000);
      const dirty = status.exitCode === 0 ? parseGitStatusPaths(status.output) : [];
      if (status.exitCode !== 0) {
        preserveNote = `Worktree preserved after ${reason}: git status unavailable (exit ${status.exitCode}).`;
      } else if (dirty.length > 0) {
        const listed = dirty.slice(0, 10).join(", ");
        const more = dirty.length > 10 ? ` (+${dirty.length - 10} more)` : "";
        preserveNote = `Worktree preserved after ${reason} with ${dirty.length} uncommitted file(s): ${listed}${more}. Clean or commit it, then archive again.`;
      } else if (workspace.baseHead !== null && /^[0-9a-f]{4,64}$/i.test(workspace.baseHead)) {
        const head = await runHostCommand(location, "git rev-parse HEAD", 15_000);
        const sha = head.exitCode === 0 ? lastOutputLine(head.output).trim() : null;
        if (sha === null || !/^[0-9a-f]{4,64}$/i.test(sha) || sha !== workspace.baseHead) {
          preserveNote = `Worktree preserved after ${reason}: HEAD ${sha ?? "unknown"} differs from base ${workspace.baseHead}.`;
        }
      }
      if (preserveNote !== null) {
        goal.worktreeNote = preserveNote;
        goal.updatedAt = Date.now();
        await persistGoals();
        return;
      }
      await bb.sdk.environments.delete({ environmentId: workspace.environmentId });
      goal.workspace = null;
      goal.workspaceState = "none";
      goal.workspaceError = null;
      goal.updatedAt = Date.now();
      await persistGoals();
    } catch (error) {
      goal.workspaceError = `Worktree cleanup failed: ${errorText(error)}`;
      goal.updatedAt = Date.now();
      await persistGoals();
      bb.log.warn(`goal workspace cleanup failed: ${errorText(error)}`);
    }
  }

  const goalSpawns = new Map<string, Set<Promise<unknown>>>();

  function trackGoalSpawn<T>(goalId: string, spawn: Promise<T>): Promise<T> {
    const set = goalSpawns.get(goalId) ?? new Set<Promise<unknown>>();
    set.add(spawn);
    goalSpawns.set(goalId, set);
    const done = (): void => {
      set.delete(spawn);
      if (set.size === 0) goalSpawns.delete(goalId);
    };
    void spawn.then(done, done);
    return spawn;
  }

  function activeGoalOnCheckout(goal: GoalRecord): GoalRecord | undefined {
    return Object.values(goals).find(
      (item) =>
        item.id !== goal.id &&
        !GOAL_TERMINAL_STATUSES.includes(item.status) &&
        goalCheckoutKey(item) === goalCheckoutKey(goal),
    );
  }

  async function waitForGoalSpawns(goalId: string): Promise<void> {
    for (;;) {
      const pending = goalSpawns.get(goalId);
      if (pending === undefined || pending.size === 0) return;
      await Promise.allSettled([...pending]);
    }
  }

  function goalOwnedThreadIds(goal: GoalRecord): string[] {
    const ids = new Set<string>();
    const push = (id: string | null | undefined): void => {
      if (typeof id === "string" && id !== "" && !id.startsWith("starting:")) ids.add(id);
    };
    for (const card of goal.cards) push(card.threadId);
    push(goal.currentWorkerThreadId);
    push(goal.plannerThreadId);
    for (const fix of goal.fixThreads ?? []) push(fix.threadId);
    return [...ids];
  }

  async function stopGoalOwnThreads(goal: GoalRecord): Promise<void> {
    await Promise.allSettled(
      goalOwnedThreadIds(goal).map(async (threadId) => {
        try {
          await bb.sdk.threads.stop({ threadId });
        } catch (error) {
          bb.log.warn(`goal thread stop failed: ${errorText(error)}`);
        }
      }),
    );
  }

  /** Stop every live thread the Goal owns and drain in-flight spawn lifecycles before touching the shared
   * checkout; loops because a late spawn can record a new thread while stopping. */
  async function quiesceGoal(goalId: string): Promise<void> {
    const stopped = new Set<string>();
    for (;;) {
      await waitForGoalSpawns(goalId);
      const snapshot = goalById(goalId);
      if (snapshot === undefined) return;
      const pending = goalOwnedThreadIds(snapshot).filter((id) => !stopped.has(id));
      if (pending.length === 0 && (goalSpawns.get(goalId)?.size ?? 0) === 0) return;
      for (const id of pending) stopped.add(id);
      await stopGoalOwnThreads(snapshot);
    }
  }

  /** Leave the Goal branch when the Goal ends: switch the shared checkout back to the branch it was on
   * and drop the branch when it holds no commits. A branch with work stays for review/merge. */
  async function settleGoalGitCheckout(goal: GoalRecord, git: GoalGitState): Promise<void> {
    if (git.disabled === true || git.branch === null) return;
    const branch = git.branch;
    const base = git.baseBranch ?? null;
    if (base === null || base === branch) return;
    const location = workspaceLocationOfGoal(goal);
    if (activeGoalOnCheckout(goal) !== undefined) {
      git.notes.push(`git: left checkout unchanged — another active Goal shares this checkout (branch ${branch})`);
      return;
    }
    try {
      const head = await runHostCommand(location, GIT_CURRENT_BRANCH_COMMAND, 15000);
      const current = head.exitCode === 0 ? parseGitBranchName(head.output) : null;
      if (current !== branch) {
        git.notes.push(`git: left checkout on ${current ?? "unknown"} instead of ${branch}`);
        return;
      }
      const result = await runHostCommand(location, gitCheckoutCommand(base), 20000);
      if (result.exitCode !== 0) {
        git.notes.push(
          `git: could not switch back to ${base} (exit ${result.exitCode}): ${result.output.trim().slice(-200)}`,
        );
        return;
      }
      git.notes.push(`git: back on ${base}`);
      if (goal.workspace) goal.workspace.branch = base;
      let ahead: number | null = null;
      try {
        const count = await runHostCommand(location, gitBranchAheadCommand(base, branch), 15000);
        const parsed = count.exitCode === 0 ? Number.parseInt(count.output.trim(), 10) : Number.NaN;
        if (Number.isInteger(parsed) && parsed >= 0) ahead = parsed;
      } catch {
        ahead = null;
      }
      if (ahead === null) {
        git.notes.push(`git: kept branch ${branch} (could not count commits ahead of ${base})`);
      } else if (ahead === 0) {
        const deleted = await runHostCommand(location, gitDeleteBranchCommand(branch), 15000);
        if (deleted.exitCode === 0) git.notes.push(`git: removed branch ${branch} (no commits)`);
        else git.notes.push(`git: could not remove branch ${branch} (exit ${deleted.exitCode})`);
      } else {
        git.notes.push(`git: kept branch ${branch} (${ahead} commit(s) ahead of ${base})`);
      }
    } catch (error) {
      git.notes.push(`git: switch back to ${base} failed: ${errorText(error)}`);
    }
  }

  async function prepareGoalGit(goal: GoalRecord): Promise<void> {
    const git = goal.git;
    if (git === undefined || git === null) return;
    if (git.prepared === true) {
      if (git.branch !== null && git.disabled !== true) {
        if (activeGoalOnCheckout(goal) !== undefined) {
          const note = `git: branch ${git.branch} not re-entered — another active Goal shares this checkout`;
          if (!git.notes.includes(note)) git.notes.push(note);
        } else {
          await enterGoalBranch(goal, git, git.branch);
        }
      }
      return;
    }
    git.prepared = true;
    const otherActive = Object.values(goals).some(
      (item) =>
        item.id !== goal.id &&
        !GOAL_TERMINAL_STATUSES.includes(item.status) &&
        goalCheckoutKey(item) === goalCheckoutKey(goal) &&
        item.git !== undefined &&
        item.git !== null &&
        item.git.prepared === true &&
        item.git.disabled !== true &&
        (item.git.policy.commit !== "off" || item.git.policy.branch !== "off" || item.git.policy.push !== "off"),
    );
    if (otherActive) {
      git.disabled = true;
      git.notes.push("git: skipped — another active Goal owns Git delivery in this shared checkout");
      goal.updatedAt = Date.now();
      await persistGoals();
      return;
    }
    const location = workspaceLocationOfGoal(goal);
    try {
      const baseline = await runHostCommand(location, GIT_BASELINE_COMMAND, 20000);
      git.baseline = parseGitBaseline(baseline.output);
      if (goal.workspace && git.baseline.head !== null) goal.workspace.baseHead = git.baseline.head;
      if (git.baseline.head === null && baseline.exitCode !== 0) {
        git.notes.push(
          `git: baseline unavailable (${baseline.output.trim().slice(0, 200) || `exit ${baseline.exitCode}`})`,
        );
      }
    } catch (error) {
      git.notes.push(`git: baseline failed: ${errorText(error)}`);
    }
    if (git.policy.branch === "goal") {
      const branch = gitBranchName(goal.id);
      try {
        const current = await runHostCommand(location, GIT_CURRENT_BRANCH_COMMAND, 15000);
        if (current.exitCode === 0) git.baseBranch = parseGitBranchName(current.output);
      } catch (error) {
        git.notes.push(`git: base branch lookup failed: ${errorText(error)}`);
      }
      if (await enterGoalBranch(goal, git, branch)) {
        git.branch = branch;
        if (goal.workspace) goal.workspace.branch = branch;
        git.notes.push(`git: on branch ${branch}`);
      }
    } else if (git.policy.branch === "off" && goal.workspace && configCache.goalWorktreeEnabled) {
      const note = `git: branch policy off — worktree stays on ${goal.workspace.branch || "detached"}`;
      if (!git.notes.includes(note)) git.notes.push(note);
    }
    goal.updatedAt = Date.now();
    await persistGoals();
  }

  async function runGoalGitCommit(
    goal: GoalRecord,
    git: GoalGitState,
    args: { cardKey: string | null; title?: string; files: string[] },
  ): Promise<void> {
    if (git.disabled === true) return;
    const location = workspaceLocationOfGoal(goal);
    let changed: string[] = [];
    try {
      const status = await runHostCommand(location, GIT_STATUS_COMMAND, 20000);
      if (status.exitCode === 0) changed = parseGitStatusPaths(status.output);
    } catch {
      changed = [];
    }
    const boardRel = configCache.goalWorktreeEnabled && goal.workspace ? boardPathInRepo(goal) : null;
    const commitFiles =
      boardRel === null
        ? [...changed, ...args.files]
        : [...changed, ...args.files].filter((path) => normalizeRepoPath(path) !== boardRel);
    const { paths, skipped } = gitCommitPaths({
      files: commitFiles,
      boardPath: boardRel === null ? boardPathInRepo(goal) : null,
      baseline: git.baseline,
    });
    for (const path of skipped) {
      const note = `git: skipped pre-existing dirty path ${path}`;
      if (!git.notes.includes(note)) git.notes.push(note);
    }
    if (paths.length === 0) return;
    const message = gitCommitMessage(
      args.cardKey === null
        ? { goalId: goal.id, objective: goal.objective }
        : { goalId: goal.id, cardKey: args.cardKey, title: args.title ?? "" },
    );
    try {
      const result = await runHostCommand(location, gitCommitCommand(paths, message), 30000);
      if (result.exitCode === 0) {
        const sha = lastOutputLine(result.output);
        git.commits.push({
          at: Date.now(),
          cardKey: args.cardKey,
          sha: /^[0-9a-f]{4,40}$/i.test(sha) ? sha : null,
          message,
        });
        git.notes.push(`git: committed ${sha === "" ? "(unknown sha)" : sha} (${paths.join(", ")})`);
      } else if (isNothingToCommit(result.output)) {
        git.notes.push("git: nothing to commit for this change set");
      } else {
        git.notes.push(`git: commit failed (exit ${result.exitCode}): ${result.output.trim().slice(-300)}`);
      }
    } catch (error) {
      git.notes.push(`git: commit failed: ${errorText(error)}`);
    }
  }

  async function commitGoalCardGit(goalId: string, cardKey: string): Promise<void> {
    const target = goalSyncTarget(goalId);
    const barrier =
      target === null
        ? null
        : beginSyncGuardMutation(syncGuardInstanceToken, goalId, target.hostId, target.cwd);
    try {
      await enqueue(async () => {
        const goal = goalById(goalId);
        const git = goal?.git ?? null;
        if (goal === undefined || git === null || git.policy.commit !== "per-card") return;
        const card = goal.cards.find((item) => item.key === cardKey);
        if (card === undefined) return;
        const task = goal.plan?.tasks.find((item) => item.id === cardKey);
        await runGoalGitCommit(goal, git, { cardKey, title: card.title, files: task?.files ?? [] });
        goal.updatedAt = Date.now();
        await persistGoals();
      });
    } finally {
      if (barrier !== null) endSyncGuardMutation(barrier, syncGuardInstanceToken);
    }
  }

  async function finalizeGoalGit(goalId: string): Promise<void> {
    await quiesceGoal(goalId);
    const target = goalSyncTarget(goalId);
    const barrier =
      target === null
        ? null
        : beginSyncGuardMutation(syncGuardInstanceToken, goalId, target.hostId, target.cwd);
    try {
      await enqueue(async () => {
        const goal = goalById(goalId);
        const git = goal?.git ?? null;
        if (goal === undefined || git === null || git.disabled === true) return;
        if (git.policy.commit === "per-goal") {
          const files = [...new Set((goal.plan?.tasks ?? []).flatMap((task) => task.files))];
          await runGoalGitCommit(goal, git, { cardKey: null, files });
        }
        if (git.policy.push !== "off") {
          if (git.branch === null) {
            git.notes.push(`git: push (${git.policy.push}) skipped: no Goal branch`);
          } else {
            try {
              const result = await runHostCommand(
                workspaceLocationOfGoal(goal),
                gitPushCommand(git.branch, git.policy.push),
                60000,
              );
              if (result.exitCode === 0) {
                git.pushed = git.policy.push;
                git.notes.push(
                  `git: pushed ${git.branch}${git.policy.push === "pr" ? " and opened a PR" : ""}`,
                );
              } else {
                git.notes.push(`git: push failed (exit ${result.exitCode}): ${result.output.trim().slice(-300)}`);
              }
            } catch (error) {
              git.notes.push(`git: push failed: ${errorText(error)}`);
            }
          }
        }
        await settleGoalGitCheckout(goal, git);
        goal.updatedAt = Date.now();
        await persistGoals();
      });
    } finally {
      if (barrier !== null) endSyncGuardMutation(barrier, syncGuardInstanceToken);
    }
  }

  /** Cards of other Goals currently running in the same checkout (approved Goals share one slot per project,
   * so only a different project on the same folder can hold a concurrent worker). */
  function runningCardClaims(goal: GoalRecord): RunningCardClaim[] {
    const here = goalCheckoutKey(goal);
    const claims: RunningCardClaim[] = [];
    for (const other of Object.values(goals)) {
      if (other.id === goal.id) continue;
      if (other.status !== "running" || other.currentWorkerThreadId === null) continue;
      if (goalCheckoutKey(other) !== here) continue;
      const card = other.cards.find((candidate) => candidate.status === "running");
      if (card === undefined) continue;
      const files = declaredFilesForTask(other.plan, card.key);
      if (files.length === 0) continue;
      claims.push({ goalId: other.id, label: runLabel(other), cardKey: card.key, cardId: card.id, files });
    }
    return claims;
  }

  async function startGoalCard(projectId: string, goalId: string, cardKey: string): Promise<void> {
    const pendingVerification = activeVerifications.get(goalId);
    if (pendingVerification !== undefined) await pendingVerification.done;
    let retryDirtyFiles: string[] = [];
    const snapshotGoal = goalById(goalId);
    const snapshotCard = snapshotGoal?.cards.find((item) => item.key === cardKey && item.status === "pending");
    if (snapshotGoal !== undefined && snapshotCard !== undefined && (snapshotCard.attempts > 0 || snapshotCard.lastError !== null)) {
      try {
        const status = await runHostCommand(
          workspaceLocationOfGoal(snapshotGoal),
          GIT_STATUS_COMMAND,
          15000,
        );
        retryDirtyFiles = parseGitStatusPaths(status.output);
      } catch (error) {
        bb.log.warn(`retry worktree status unavailable: ${errorText(error)}`);
      }
    }
    const prepared = await enqueue(async () => {
      const goal = goalById(goalId);
      if (goal === undefined || goal.status !== "running") return null;
      if (goal.currentWorkerThreadId !== null) {
        recordCoordinationMetric(goal.projectId, "slotBlocked");
        return null;
      }
      const card = goal.cards.find((item) => item.key === cardKey && item.status === "pending");
      if (card === undefined) return null;
      const statusByKey = new Map(goal.cards.map((item) => [item.key, item.status]));
      if (!card.deps.every((dep) => statusByKey.get(dep) === "green")) return null;
      const blockBeforeSpawn = async (reason: string, hint?: string): Promise<null> => {
        const label = runLabel(goal);
        card.status = "blocked";
        card.lastError = reason;
        goal.updatedAt = Date.now();
        await updateGoalBoard(goal, (board) => {
          const task = boardTaskObject(board, card.id);
          if (task === undefined) return;
          task.state = "todo";
          delete task.started;
          addBoardTaskNote(
            task,
            hint === undefined
              ? `${label} blocked before spawn: ${reason}`
              : `${label} blocked before spawn: ${reason}\n\nQuestion: ${hint}`,
          );
        }, card.id);
        await persistGoals();
        return null;
      };
      const routeProblem = routeProblemForCard(goal, card);
      if (routeProblem !== null) return blockBeforeSpawn(routeProblem);
      const workspace = await ensureGoalWorkspace(goal.id);
      if ("error" in workspace) return blockBeforeSpawn(workspace.error);
      await refreshProtectedBaseline(goal);
      const guardFailure = await guardProtectedFiles(workspace.location, goal);
      if (guardFailure !== null) {
        return blockBeforeSpawn(
          guardFailure,
          `Restore or fix the protected path, then click Retry blocked in the ${runLabel(goal)} bar.`,
        );
      }
      const otherRunning = Object.values(goals).some(
        (other) =>
          other.id !== goal.id &&
          other.status === "running" &&
          other.currentWorkerThreadId !== null &&
          goalCheckoutKey(other) === goalCheckoutKey(goal),
      );
      if (otherRunning) recordCoordinationMetric(goal.projectId, "goalCollision");
      if ((await getConfig()).overlapGuardEnabled) {
        const overlap = firstClaimOverlap(declaredFilesForTask(goal.plan, card.key), runningCardClaims(goal));
        if (overlap !== null) {
          recordCoordinationMetric(goal.projectId, "overlapBlocked");
          const { claim } = overlap;
          return blockBeforeSpawn(
            `declared files overlap ${claim.label} ${claim.goalId} card ${claim.cardKey} on ${overlap.files.join(", ")}`,
            `Wait for ${claim.cardId} to finish or narrow this card's files, then click Retry blocked in the ${runLabel(goal)} bar.`,
          );
        }
      }
      await prepareGoalGit(goal);
      card.status = "running";
      card.everStarted = true;
      goal.currentWorkerThreadId = `starting:${card.key}`;
      goal.updatedAt = Date.now();
      await persistGoals();
      await updateGoalBoard(goal, (board) => {
        const task = boardTaskObject(board, card.id);
        if (task === undefined) return;
        task.state = "doing";
        task.started = { at: TRAILING_ISO(new Date()), by: "agent" };
      }, card.id);
      return {
        goalId: goal.id,
        runId: goal.id,
        label: runLabel(goal),
        originThreadId: goal.origin.kind === "thread" ? goal.origin.threadId : null,
        reviewPolicy: goal.reviewPolicy ?? "commands-only",
        objective: goal.objective,
        location: workspace.location,
        environmentId: workspace.environmentId,
        card: { ...card },
        plan: goal.plan ?? null,
        protectedPaths: goal.plan?.protectedPaths ?? [],
        definitionOfDone: definitionOfDoneOf(goal.definitionOfDone),
        brief: runTaskBrief(goal, card, retryDirtyFiles),
        spawnStage: workerStageFor(goal, card),
        baseStage: workerStageFor(goal, card, false),
      };
    });
    if (prepared === null) {
      requestKick(projectId);
      return;
    }
    await captureGoalSyncBaseline(prepared.goalId, "card-dispatch");
    try {
      const basePrompt = await goalWorkerPrompt(prepared);
      const prompt = prepared.brief === "" ? basePrompt : `${basePrompt}\n\n${prepared.brief}`;
      const thread = await trackGoalSpawn(
        prepared.goalId,
        (async () => {
          const spawned = await spawnRole({
            stage: prepared.spawnStage,
            projectId,
            parentThreadId: null,
            prompt,
            title: `${prepared.card.id} ${prepared.card.title}`.slice(0, 120),
            extraMetadata: { orchestrateGoalId: prepared.goalId, orchestrateGoalCard: prepared.card.key },
            watchdog: false,
            allowInheritFallback: true,
            location: prepared.location,
            environmentId: prepared.environmentId,
          });
          const accepted = await enqueue(async () => {
            const goal = goalById(prepared.goalId);
            if (
              goal === undefined ||
              goal.status !== "running" ||
              goal.currentWorkerThreadId !== `starting:${prepared.card.key}`
            ) {
              return false;
            }
            const card = goal.cards.find((item) => item.key === prepared.card.key);
            if (card === undefined || card.status !== "running") return false;
            card.threadId = spawned.threadId;
            card.workerThreadId = spawned.threadId;
            card.assignment = {
              kind: taskKindForCard(goal, { key: card.key, kind: card.kind }),
              stage: prepared.spawnStage,
              role: spawned.role,
              providerId: spawned.providerId,
              model: spawned.model,
              reasoningLevel: spawned.reasoningLevel,
            };
            card.startedAt = Date.now();
            card.durationMs = null;
            if (prepared.spawnStage !== prepared.baseStage) {
              const attempt = card.attempts + 1;
              const last = (card.teamEscalations ?? [])[(card.teamEscalations ?? []).length - 1];
              if (last === undefined || last.attempt !== attempt || last.toStage !== prepared.spawnStage) {
                const trail = [
                  ...(card.teamEscalations ?? []),
                  {
                    at: Date.now(),
                    attempt,
                    fromStage: prepared.baseStage,
                    toStage: prepared.spawnStage,
                    trigger: "failed-verification" as const,
                  },
                ];
                card.teamEscalations = trail.slice(-8);
              }
            }
            goal.currentWorkerThreadId = spawned.threadId;
            goal.updatedAt = Date.now();
            await persistGoals();
            return true;
          });
          if (!accepted) {
            await bb.sdk.threads.stop({ threadId: spawned.threadId }).catch(() => {});
            return null;
          }
          return spawned;
        })(),
      );
      if (thread === null) return;
      const earlySettle = takeEarlySettle(thread.threadId);
      if (earlySettle !== undefined) {
        void handleGoalSettled(earlySettle).catch((error: unknown) => {
          bb.log.warn(`early worker settle replay failed: ${errorText(error)}`);
        });
      }
    } catch (error) {
      const reason = `Could not spawn worker: ${errorText(error)}`;
      const blocked = await enqueue(async () => {
        const goal = goalById(prepared.goalId);
        if (goal === undefined) return null;
        if (goal.currentWorkerThreadId !== `starting:${prepared.card.key}`) return null;
        const card = goal.cards.find((item) => item.key === prepared.card.key);
        if (card === undefined) return null;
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
            const label = runLabel(goal);
            addBoardTaskNote(task, `${label} blocked: ${reason}\n\nQuestion: Fix the role/environment, then click Retry blocked in the ${label} bar.`);
          }, card.id);
          await persistGoals();
          return goal;
        }
        await persistGoals();
        return null;
      });
      if (blocked !== null) notifyGoalOrigin(blocked, `${runLabel(blocked)} ${blocked.id}: card ${prepared.card.key} blocked: ${reason}`);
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
    const target = goalSyncTarget(goalId);
    const barrier =
      target === null
        ? null
        : beginSyncGuardMutation(syncGuardInstanceToken, goalId, target.hostId, target.cwd);
    try {
      await handleGoalWorkerSettledInner(projectId, goalId, cardKey, threadId, event);
    } finally {
      if (barrier !== null) endSyncGuardMutation(barrier, syncGuardInstanceToken);
      noteGoalSyncMutation(goalId);
    }
  }

  async function handleGoalWorkerSettledInner(
    projectId: string,
    goalId: string,
    cardKey: string,
    threadId: string,
    event: PluginThreadSettledEvent,
  ): Promise<void> {
    const goal = goalById(goalId);
    if (goal === undefined || goal.id !== goalId || goal.status !== "running") return;
    if (goal.currentWorkerThreadId !== threadId) return;
    const card = goal.cards.find((item) => item.key === cardKey && item.threadId === threadId);
    if (card === undefined || card.status !== "running") return;
    const location = workspaceLocationOfGoal(goal);

    // A dead worker cannot be retried in place; block the card and keep independent cards moving.
    if (event.outcome !== "completed") {
      const reason = `Worker thread ended with outcome ${event.outcome}.`;
      const blocked = await enqueue(async () => {
        const current = goalById(goalId);
        if (
          current === undefined ||
          current.id !== goalId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== threadId
        ) {
          return false;
        }
        const currentCard = current.cards.find((item) => item.key === cardKey);
        if (currentCard === undefined || currentCard.status !== "running") return false;
        current.currentWorkerThreadId = null;
        currentCard.attempts += 1;
        currentCard.durationMs =
          currentCard.startedAt !== null && currentCard.startedAt !== undefined
            ? Math.max(0, Date.now() - currentCard.startedAt)
            : null;
        appendAttemptLog(currentCard, "failed", currentCard.durationMs, reason);
        await recordCapability(currentCard, false, {
          ...(currentCard.durationMs === null ? {} : { durationMs: currentCard.durationMs }),
          escalated: assignmentWasEscalated(current, currentCard),
        });
        currentCard.status = "blocked";
        currentCard.threadId = null;
        currentCard.lastError = reason;
        current.updatedAt = Date.now();
        await updateGoalBoard(current, (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = "todo";
          delete task.started;
          const label = runLabel(current);
          addBoardTaskNote(
            task,
            `${label} blocked: ${reason}\n\nQuestion: Retry this card from the ${label} bar after checking the worker role/environment.`,
          );
        }, currentCard.id);
        await persistGoals();
        notifyGoalOrigin(current, `${runLabel(current)} ${current.id}: card ${currentCard.key} blocked: ${reason}`);
        return true;
      });
      if (blocked) await recordGoalSyncCompletion(goalId, "worker-settled");
      requestKick(projectId);
      return;
    }

    const cfg = await getConfig();
    const reviewDigestMode = cfg.reviewMode !== "full";
    const handoffEnabled =
      reviewDigestMode &&
      (goal.reviewPolicy ?? (goal.origin.kind === "thread" ? "lenses" : "commands-only")) === "lenses";
    const verificationCard = goal.cards.find((item) => item.key === cardKey);
    const verificationTask = goal.plan?.tasks.find((item) => item.id === cardKey);
    const houseChecks = houseCheckCommands(projectRulesFor(goal.projectId), {
      kind: verificationTask?.kind ?? verificationCard?.kind ?? "",
      files: verificationTask?.files ?? [],
    });
    const verificationCommands = regressionCommands(goal, cardKey);
    for (const command of houseChecks) {
      if (!verificationCommands.includes(command)) verificationCommands.push(command);
    }
    let snapshot: WorktreeSnapshot | null =
      cfg.reviewMode !== "full" ? await inspectWorktreeForGoal(goal) : null;

    const verificationStillOwned = async (): Promise<boolean> =>
      enqueue(async () => {
        const current = goalById(goalId);
        if (
          current === undefined ||
          current.id !== goalId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== threadId
        ) {
          return false;
        }
        const currentCard = current.cards.find((item) => item.key === cardKey);
        return currentCard !== undefined && currentCard.status === "running" && currentCard.threadId === threadId;
      });
    if (!(await verificationStillOwned())) return;
    await enqueue(async () => {
      const current = goalById(goalId);
      if (
        current === undefined ||
        current.id !== goalId ||
        current.status !== "running" ||
        current.currentWorkerThreadId !== threadId
      ) {
        return;
      }
      await refreshProtectedBaseline(current);
    });

    let verification: VerificationOutcome | null = null;
    if (snapshot !== null) {
      const snapshotHash = snapshot.treeHash;
      const cached = await enqueue(async (): Promise<VerificationOutcome | null> => {
        const current = goalById(goalId);
        if (
          current === undefined ||
          current.id !== goalId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== threadId
        ) {
          return null;
        }
        const currentCard = current.cards.find((item) => item.key === cardKey);
        if (currentCard === undefined || currentCard.status !== "running") return null;
        const matches = (candidate: CardVerification | null | undefined): candidate is CardVerification =>
          candidate !== null &&
          candidate !== undefined &&
          candidate.evidence !== null &&
          candidate.treeHash === snapshotHash &&
          candidate.commands.length === verificationCommands.length &&
          candidate.commands.every((command, index) => command === verificationCommands[index]);
        const cachedVerification = matches(currentCard.verification)
          ? currentCard.verification
          : (current.verificationCache ?? []).find(matches);
        if (!matches(cachedVerification)) {
          return null;
        }
        return {
          ok: true,
          evidence: cachedVerification.evidence,
          failure: null,
          failureKind: null,
          results: cachedVerification.results.map((row) => ({
            command: row.command,
            exitCode: row.exitCode,
            output: row.outputTail,
          })),
        };
      });
      if (cached !== null) {
        const guardFailure = await guardProtectedFiles(location, goal);
        if (!(await verificationStillOwned())) return;
        verification =
          guardFailure === null
            ? cached
            : { ok: false, evidence: null, failure: guardFailure, failureKind: "card" as const, results: [] };
      }
    }
    if (verification === null) {
      const verificationController = new AbortController();
      let verificationCancelled = false;
      let resolveVerificationDone!: () => void;
      const verificationDone = new Promise<void>((resolve) => {
        resolveVerificationDone = resolve;
      });
      const verificationEntry = {
        cancel: () => {
          verificationCancelled = true;
          verificationController.abort();
        },
        done: verificationDone,
      };
      activeVerifications.set(goalId, verificationEntry);
      let freshVerification: Awaited<ReturnType<typeof runVerification>> | null = null;
      try {
        freshVerification = await runVerification({
          commands: verificationCommands,
          guard: async () => {
            if (
              verificationController.signal.aborted ||
              !(await verificationStillOwned()) ||
              verificationController.signal.aborted
            ) {
              verificationCancelled = true;
              verificationController.abort();
              return "Verification cancelled: the card is no longer running in this worker thread.";
            }
            return guardProtectedFiles(location, goal);
          },
          runCommand: async (command) => {
            if (
              verificationController.signal.aborted ||
              !(await verificationStillOwned()) ||
              verificationController.signal.aborted
            ) {
              verificationCancelled = true;
              verificationController.abort();
              throw new Error("Verification cancelled: the card is no longer running in this worker thread.");
            }
            return runHostCommand(location, command, GOAL_COMMAND_TIMEOUT_MS, verificationController.signal);
          },
          header: `${runLabel(goal)} verification passed`,
        });
      } finally {
        if (activeVerifications.get(goalId) === verificationEntry) activeVerifications.delete(goalId);
        resolveVerificationDone();
      }
      if (verificationCancelled || verificationController.signal.aborted || freshVerification === null) return;
      verification = freshVerification;
      if (cfg.reviewMode !== "full") {
        snapshot = await inspectWorktreeForGoal(goal);
      }
    }
    const failure = verification.failure;

    const applied = await enqueue(async () => {
      const current = goalById(goalId);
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
      let effectiveFailure = failure;
      let postPassDrift = false;
      let roundPlan: { ok: true; round: number; lenses: ReviewLens[]; confirm: boolean } | null = null;
      let reusedReviewDrift = false;
      const taskDef = current.plan?.tasks.find((item) => item.id === currentCard.key);
      const taskUi = taskUsesUiLens(taskDef);
      const taskFiles =
        taskDef !== undefined && taskDef.files.length > 0
          ? taskDef.files
          : (current.plan?.tasks.find((item) => item.id === currentCard.key)?.files ?? []);
      if (snapshot !== null && verification.ok) {
        const cacheEntry: CardVerification = {
          treeHash: snapshot.treeHash,
          commands: verificationCommands,
          at: Date.now(),
          evidence: verification.evidence ?? "",
          results: verification.results.map((result) => ({
            command: result.command,
            exitCode: result.exitCode,
            outputTail: tailText(result.output, 600),
          })),
        };
        currentCard.verification = cacheEntry;
        current.verificationCache = [
          ...(current.verificationCache ?? []).filter(
            (entry) =>
              !(
                entry.treeHash === cacheEntry.treeHash &&
                entry.commands.length === cacheEntry.commands.length &&
                entry.commands.every((command, index) => command === cacheEntry.commands[index])
              ),
          ),
          cacheEntry,
        ].slice(-24);
      }
      const history = currentCard.reviewHistory ?? [];
      const lastReview = lastReviewForPlanning(currentCard.reviewRounds ?? 0, currentCard.review, history);
      const filesForLocalization =
        snapshot !== null && snapshot.files.length > 0 ? snapshot.files : taskFiles;
      const startReviewHandoff = (): { kind: "review"; roundPlan: { ok: true; round: number; lenses: ReviewLens[]; confirm: boolean }; priorRounds: number } => {
        const planned = planReviewRound({
          roundCap: cfg.reviewRoundCap ?? 2,
          taskUi,
          extraLenses: routeLensesForTask(taskDef ?? { kind: currentCard.kind }),
          files: filesForLocalization,
          priorRounds: currentCard.reviewRounds ?? 0,
          lastReview:
            lastReview === null
              ? null
              : {
                  verdict: lastReview.verdict,
                  lenses: lastReview.lenses,
                  acceptanceFailed: lastReview.acceptanceFailed === true,
                },
        });
        if (!planned.ok) {
          throw new PluginCliError(planned.reason, { code: "review_round_cap" });
        }
        return { kind: "review", roundPlan: planned, priorRounds: currentCard.reviewRounds ?? 0 };
      };
      if (effectiveFailure === null && current.reviewPolicy === "lenses") {
        if (!reviewDigestMode || snapshot === null) {
          if (currentCard.review === null) {
            effectiveFailure = `Review evidence missing for task ${currentCard.key}: run the review workflow and call orchestrate_run_review before finishing.`;
          }
        } else {
          const pending = currentCard.pendingReview ?? null;
          let needsHandoff = false;
          if (pending !== null) {
            const recordedForPending =
              (currentCard.review ?? null) !== null &&
              currentCard.review?.via === "handoff" &&
              currentCard.review?.treeHash === pending.treeHash;
            if (recordedForPending) {
              currentCard.pendingReview = null;
              clearReviewHandoffTimer(goalId, cardKey);
            } else if (pending.treeHash !== snapshot.treeHash) {
              if (pending.restarts > 2) {
                effectiveFailure = "Review handoff restarted too many times without a review result.";
                currentCard.pendingReview = null;
                clearReviewHandoffTimer(goalId, cardKey);
              }
              // else: stale pending tree; fall through to plan a fresh handoff below
            } else if (pending.awaitingSettles === 0) {
              pending.awaitingSettles = 1;
              current.updatedAt = Date.now();
              await persistGoals();
              scheduleReviewHandoffTimeout(goalId, projectId, cardKey, pending.at);
              return { kind: "waiting" as const };
            } else {
              effectiveFailure = `Review evidence missing for task ${currentCard.key}: run the review workflow and call orchestrate_run_review before finishing.`;
              currentCard.pendingReview = null;
              clearReviewHandoffTimer(goalId, cardKey);
            }
          }
          if (effectiveFailure === null) {
            const recorded = currentCard.review ?? null;
            if (recorded !== null && recorded.via !== "handoff") {
              if (recorded.verdict === "failed") {
                effectiveFailure = `Review/acceptance failed for task ${currentCard.key} (round ${recorded.round ?? 1}): ${recorded.summary.slice(0, 1200)}`;
                currentCard.review = null;
              }
            } else if (recorded !== null && recorded.via === "handoff") {
              const matchesTree =
                recorded.treeHash === null ||
                recorded.treeHash === undefined ||
                recorded.treeHash === snapshot.treeHash;
              const reusableDrift =
                recorded.verdict === "passed" && !matchesTree && canReusePassedReview(recorded, snapshot);
              if (recorded.verdict === "passed" && (matchesTree || reusableDrift)) {
                reusedReviewDrift = reusableDrift;
                // accepted review evidence for the current tree (or unrelated drift outside reviewed scope)
              } else if (recorded.verdict === "failed") {
                effectiveFailure = `Review/acceptance failed for task ${currentCard.key} (round ${recorded.round ?? 1}): ${recorded.summary.slice(0, 1200)}`;
                currentCard.review = null;
              } else if (recorded.verdict === "passed") {
                effectiveFailure = `Review tree changed after a passed verdict for task ${currentCard.key} (round ${recorded.round ?? 1}): the worktree differs from reviewed tree ${(recorded.treeHash ?? "unknown").slice(0, 24)}. Passed review locks editing; block this card for human inspection or retry it explicitly.`;
                currentCard.review = null;
                postPassDrift = true;
              } else {
                // fixed findings -> delta/confirm round
                needsHandoff = true;
              }
            } else {
              needsHandoff = true;
            }
            if (needsHandoff) {
              try {
                roundPlan = startReviewHandoff().roundPlan;
              } catch (error) {
                const reason = errorText(error);
                currentCard.pendingReview = null;
                currentCard.review = null;
                clearReviewHandoffTimer(goalId, cardKey);
                currentCard.status = "blocked";
                currentCard.threadId = null;
                current.currentWorkerThreadId = null;
                currentCard.lastError = reason;
                current.updatedAt = Date.now();
                await updateGoalBoard(current, (board) => {
                  const task = boardTaskObject(board, currentCard.id);
                  if (task === undefined) return;
                  task.state = "todo";
                  delete task.started;
                  addBoardTaskNote(task, `Review round cap reached: ${reason}`);
                }, currentCard.id);
                await persistGoals();
                notifyGoalOrigin(current, `${runLabel(current)} ${current.id}: card ${currentCard.key} blocked: ${reason}`);
                return { kind: "blocked" as const };
              }
            }
          }
        }
      }
      if (roundPlan !== null) {
        currentCard.lastError = null;
        await persistGoals();
        return { kind: "review" as const, roundPlan, priorRounds: currentCard.reviewRounds ?? 0 };
      }
      if (effectiveFailure === null) {
        let evidence = `${verification.evidence ?? ""}${reusedReviewDrift ? "\nReview evidence reused: task-scope file hashes stayed identical across unrelated tree drift." : ""}`;
        const cardReview = currentCard.review ?? null;
        const reviewBacklog = cardReview?.backlog ?? [];
        const followUpNote =
          reviewBacklog.length === 0
            ? ""
            : `\nNon-blocking follow-ups (${reviewBacklog.length}, pending your decision):\n${reviewBacklog
                .map(
                  (item) =>
                    `- [${item.severity}] ${item.lens}${item.file ? ` ${item.file}` : ""}: ${item.summary.slice(0, 300)}`,
                )
                .join("\n")}`;
        const reviewNote =
          cardReview === null
            ? ""
            : `\n\nReview evidence (${cardReview.verdict}): ${cardReview.summary.slice(0, 1000)}\nCitations: ${cardReview.citations.join(" | ")}${followUpNote}`;
        const judged = judgedCriteria(current.plan, currentCard.key);
        const adoptedSelfVerified = current.adoptedChain !== null && current.adoptedChain !== undefined;
        if (adoptedSelfVerified) {
          evidence = "Self-reported by worker; no shell command configured for this adopted Kanvas card. Goal result awaits one human acceptance.";
        }
        if (adoptedSelfVerified) {
          // Adopted cards advance automatically after the worker's self-check; the Goal has one
          // result acceptance gate at the end instead of pausing for every card.
        } else if (current.autonomy === "auto" && (judged.length > 0 || currentCard.proof === "judged")) {
          currentCard.status = "blocked";
          currentCard.threadId = null;
          currentCard.lastError = "Autonomy auto requires a command for every criterion; this card has judged criteria.";
          current.currentWorkerThreadId = null;
          current.updatedAt = Date.now();
          await updateGoalBoard(current, (board) => {
            const task = boardTaskObject(board, currentCard.id);
            if (task === undefined) return;
            task.state = "todo";
            delete task.started;
            addBoardTaskNote(task, `${runLabel(current)} blocked: ${currentCard.lastError}`);
          }, currentCard.id);
          await persistGoals();
          notifyGoalOrigin(current, `${runLabel(current)} ${current.id}: card ${currentCard.key} blocked: ${currentCard.lastError}`);
          return { kind: "blocked" as const };
        }
        if (!adoptedSelfVerified && (current.autonomy === "supervised" || judged.length > 0)) {
          currentCard.status = "awaiting_review";
          currentCard.lastError = null;
          currentCard.threadId = null;
          currentCard.evidence = evidence;
          current.currentWorkerThreadId = null;
          current.status = "awaiting_review";
          current.updatedAt = Date.now();
          const judgedNote =
            judged.length === 0
              ? ""
              : `\n\nJudged criteria awaiting human acceptance:\n${judged
                  .map((criterion) => `- [${criterion.id}] ${criterion.criterion} — ${criterion.verify}`)
                  .join("\n")}`;
          await updateGoalBoard(current, (board) => {
            const task = boardTaskObject(board, currentCard.id);
            if (task === undefined) return;
            task.state = "review";
            addBoardTaskNote(task, `${evidence}${reviewNote}${judgedNote}\n\nAwaiting human acceptance.`);
          }, currentCard.id);
          currentCard.durationMs =
            currentCard.startedAt !== null && currentCard.startedAt !== undefined
              ? Math.max(0, Date.now() - currentCard.startedAt)
              : null;
          appendAttemptLog(currentCard, "passed", currentCard.durationMs);
          await recordCapability(currentCard, true, {
            ...(currentCard.durationMs === null ? {} : { durationMs: currentCard.durationMs }),
            escalated: assignmentWasEscalated(current, currentCard),
          });
          await persistGoals();
          notifyGoalOrigin(
            current,
            `${runLabel(current)} ${current.id}: task ${currentCard.key} passed its checks and awaits human acceptance. Accept or reject it in the ${runLabel(current)} bar; execution stays paused until then.`,
          );
          return { kind: "awaiting_review" as const };
        }
        currentCard.status = "green";
        currentCard.lastError = null;
        currentCard.threadId = null;
        currentCard.evidence = evidence;
        current.currentWorkerThreadId = null;
        current.updatedAt = Date.now();
        const greenCardReview = currentCard.review ?? null;
        const greenBacklog = greenCardReview?.backlog ?? [];
        const greenFollowUpNote =
          greenBacklog.length === 0
            ? ""
            : `\nNon-blocking follow-ups (${greenBacklog.length}, pending your decision):\n${greenBacklog
                .map(
                  (item) =>
                    `- [${item.severity}] ${item.lens}${item.file ? ` ${item.file}` : ""}: ${item.summary.slice(0, 300)}`,
                )
                .join("\n")}`;
        const greenReviewNote =
          greenCardReview === null
            ? ""
            : `\n\nReview evidence (${greenCardReview.verdict}): ${greenCardReview.summary.slice(0, 1000)}\nCitations: ${greenCardReview.citations.join(" | ")}${greenFollowUpNote}`;
        const adoptedNote = adoptedSelfVerified
          ? "\n\nAdopted Kanvas chain card self-verified by the worker (no shell command configured); the Goal result awaits one human acceptance."
          : "";
        await updateGoalBoard(current, (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = "done";
          addBoardTaskNote(task, `${evidence}${greenReviewNote}${adoptedNote}`);
        }, currentCard.id);
        currentCard.durationMs =
          currentCard.startedAt !== null && currentCard.startedAt !== undefined
            ? Math.max(0, Date.now() - currentCard.startedAt)
            : null;
        appendAttemptLog(currentCard, "passed", currentCard.durationMs);
        await recordCapability(currentCard, true, {
          ...(currentCard.durationMs === null ? {} : { durationMs: currentCard.durationMs }),
          escalated: assignmentWasEscalated(current, currentCard),
        });
        await recordFeedEntry(current, currentCard, feedSentenceFromMessage(event.lastAssistantText ?? ""));
        await persistGoals();
        return { kind: "green" as const };
      }
      currentCard.attempts += 1;
      currentCard.lastError = effectiveFailure;
      currentCard.review = null;
      currentCard.pendingReview = null;
      currentCard.feed = null;
      clearReviewHandoffTimer(goalId, cardKey);
      currentCard.durationMs =
        currentCard.startedAt !== null && currentCard.startedAt !== undefined
          ? Math.max(0, Date.now() - currentCard.startedAt)
          : null;
      appendAttemptLog(currentCard, "failed", currentCard.durationMs, effectiveFailure);
      const baseWorkerStage = workerStageFor(current, currentCard, false);
      const environmentFailure = verification.failureKind === "environment";
      if (!environmentFailure && !postPassDrift) {
        await recordCapability(currentCard, false, {
          ...(currentCard.durationMs === null ? {} : { durationMs: currentCard.durationMs }),
          escalated: assignmentWasEscalated(current, currentCard),
        });
      }
      current.updatedAt = Date.now();
      const goalAttemptCap =
        current.autoFollow !== undefined && current.autoFollow !== null
          ? Math.min(current.autoFollow.policy?.maxAttempts ?? 1, autoFollowPolicy.maxAttempts)
          : GOAL_MAX_FAILS;
      if (environmentFailure || postPassDrift || currentCard.attempts >= goalAttemptCap) {
        currentCard.status = "blocked";
        currentCard.threadId = null;
        current.currentWorkerThreadId = null;
        const label = runLabel(current);
        const blockedReason = postPassDrift
          ? "blocked: the worktree changed after a passed review (not retried)"
          : environmentFailure
            ? "blocked: the verification environment could not find the check command (not retried)"
            : `blocked after ${currentCard.attempts} failed verification attempt(s)`;
        const blockedText = `${label} ${blockedReason}:\n${effectiveFailure}\n\nQuestion: Fix this card (or the plan), then click Retry blocked in the ${label} bar.`;
        await updateGoalBoard(current, (board) => {
          const task = boardTaskObject(board, currentCard.id);
          if (task === undefined) return;
          task.state = "todo";
          delete task.started;
          addBoardTaskNote(task, blockedText);
        }, currentCard.id);
        await persistGoals();
        notifyGoalOrigin(current, `${label} ${current.id}: card ${currentCard.key} blocked after ${currentCard.attempts} failed attempt(s): ${effectiveFailure.slice(0, 400)}`);
        return { kind: "blocked" as const };
      }
      await persistGoals();
      return {
        kind: "retry" as const,
        attempts: currentCard.attempts,
        failure: effectiveFailure,
        title: currentCard.title,
        escalated: workerStageFor(current, currentCard, true) !== baseWorkerStage,
      };
    });

    if (applied.kind !== "discard") {
      await recordGoalSyncCompletion(
        goalId,
        applied.kind === "green" ? "worker-complete" : "worker-settled",
        { scheduleProject: applied.kind !== "green" },
      );
    }
    if (applied.kind === "review") {
      if (!handoffEnabled || snapshot === null) return;
      await dispatchGoalReviewHandoff({
        projectId,
        runId: goalId,
        cardKey,
        threadId,
        roundPlan: applied.roundPlan,
        snapshot,
        verification,
        priorRounds: applied.priorRounds,
      });
      return;
    }
    if (applied.kind === "green") {
      await commitGoalCardGit(goalId, cardKey);
      await captureGoalSyncBaseline(goalId, "merge");
      requestKick(projectId);
      return;
    }
    if (applied.kind === "blocked") {
      requestKick(projectId);
      return;
    }
    if (applied.kind === "discard" || applied.kind === "awaiting_review" || applied.kind === "waiting") return;

    if (cfg.freshWorkerContext !== false || applied.escalated) {
      const requeued = await enqueue(async () => {
        const current = goalById(goalId);
        if (
          current === undefined ||
          current.id !== goalId ||
          current.status !== "running" ||
          current.currentWorkerThreadId !== threadId
        ) {
          return false;
        }
        const currentCard = current.cards.find((item) => item.key === cardKey);
        if (currentCard === undefined || currentCard.status !== "running" || currentCard.threadId !== threadId) {
          return false;
        }
        currentCard.status = "pending";
        currentCard.threadId = null;
        current.currentWorkerThreadId = null;
        current.updatedAt = Date.now();
        await persistGoals();
        return true;
      });
      if (requeued) requestKick(projectId);
      return;
    }
    const retryPrompt = `${await goalRetryPrompt({
      cardId: cardKey,
      cardTitle: applied.title,
      attempt: applied.attempts,
      failure: applied.failure,
    })}\n${feedEntryPromptLine(goalId, cardKey)}`;
    try {
      const retryStarted = await enqueue(async () => {
        const current = goalById(goalId);
        const currentCard = current?.cards.find((item) => item.key === cardKey);
        const owned =
          current !== undefined &&
          current.id === goalId &&
          current.status === "running" &&
          current.currentWorkerThreadId === threadId &&
          currentCard !== undefined &&
          currentCard.status === "running" &&
          currentCard.threadId === threadId;
        if (!owned) return false;
        currentCard.startedAt = Date.now();
        currentCard.durationMs = null;
        current.updatedAt = Date.now();
        await persistGoals();
        return true;
      });
      if (!retryStarted) {
        void bb.sdk.threads.stop({ threadId }).catch((error: unknown) => {
          bb.log.warn(`retry-send stop failed: ${errorText(error)}`);
        });
        return;
      }
      await sendText(threadId, retryPrompt);
      const stillOwned = await enqueue(async () => {
        const current = goalById(goalId);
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
        const current = goalById(goalId);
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
          const label = runLabel(current);
          addBoardTaskNote(task, `${label} blocked: ${reason}\n\nThe previous verification failed:\n${applied.failure}`);
        }, currentCard.id);
        await persistGoals();
        notifyGoalOrigin(current, `${runLabel(current)} ${current.id}: card ${currentCard.key} blocked: ${reason}`);
      });
      requestKick(projectId);
    }
  }

  const FINAL_OUTPUT_MAX = 16000;

  function capFinalOutput(output: string): string {
    if (output.length <= FINAL_OUTPUT_MAX) return output;
    return `[... truncated ${output.length - FINAL_OUTPUT_MAX} chars ...]\n${output.slice(-FINAL_OUTPUT_MAX)}`;
  }

  const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

  function parseFinalFailure(
    command: string | null,
    exitCode: number | null,
    output: string,
    rootPath: string,
  ): { summary: string; location: string | null; looksFlaky: boolean } {
    output = stripAnsi(output);
    const lines = output.split(/\r?\n/);
    const notOk = lines.find((line) => /^\s*not ok \d+\s*-/.test(line));
    const tapSummary = notOk?.replace(/^\s*not ok \d+\s*-\s*/, "").trim();
    const locationMatch = output.match(/location:\s*'([^']+)'/);
    let location: string | null = locationMatch !== null ? locationMatch[1] : null;
    if (location === null) {
      const pathMatch = output.match(
        /((?:[\w.-]+\/)*[\w.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|py|rb|go|rs|java|json|yaml|yml|md|html|css)):(\d+)(?::(\d+))?/,
      );
      if (pathMatch !== null) {
        location = `${pathMatch[1]}:${pathMatch[2]}${pathMatch[3] === undefined ? "" : `:${pathMatch[3]}`}`;
      }
    }
    if (location !== null && (location === rootPath || location.startsWith(`${rootPath}/`))) {
      location = location.slice(rootPath.length).replace(/^\//, "");
    }
    const errorLine = lines
      .map((line) => line.trim())
      .find((line) => /error|assertion|timeout|timed out|failed|cannot|not found/i.test(line) && !/^npm (error|warn)/i.test(line));
    const summary =
      tapSummary ??
      errorLine ??
      lines.find((line) => line.trim() !== "")?.trim() ??
      (exitCode === null ? `Could not run \`${command ?? "final check"}\`` : `Exited ${exitCode}`);
    return {
      summary: summary.slice(0, 300),
      location,
      // A plugin watchdog kill (exitCode null) is a time budget, not a flaky command.
      looksFlaky: exitCode !== null && /\b(timeout|timed out|ETIMEDOUT|flaky)\b/i.test(output),
    };
  }

  async function finishGoal(goalId: string): Promise<void> {
    const goal = goalById(goalId);
    if (goal === undefined || goal.status !== "running" || goal.currentWorkerThreadId !== null) return;
    const blockedCard = goal.cards.find((card) => card.status === "blocked");
    if (blockedCard !== undefined) {
      const final = await enqueue(async () => {
        const current = goalById(goalId);
        if (current === undefined || current.status !== "running") return null;
        current.status = "blocked";
        current.blockedKind = "card";
        current.error = `Card ${blockedCard.id} is blocked: ${blockedCard.lastError ?? "verification failed"}`;
        current.updatedAt = Date.now();
        await persistGoals();
        return current;
      });
      if (final !== null) {
        await recordGoalWorktreeNote(final.id);
        notifyGoalOrigin(final, goalSummary(final));
        enqueueCoordinatorGoalEvent(final);
        scheduleFollowUpDiscovery(final);
      }
      return;
    }
    if (!goal.cards.every((card) => card.status === "green")) {
      const unreachable = await enqueue(async () => {
        const current = goalById(goalId);
        if (current === undefined || current.status !== "running") return null;
        current.status = "blocked";
        current.blockedKind = "unreachable";
        current.error = "No runnable card: unresolved card dependencies.";
        current.updatedAt = Date.now();
        await persistGoals();
        return current;
      });
      if (unreachable !== null) {
        await recordGoalWorktreeNote(unreachable.id);
        enqueueCoordinatorGoalEvent(unreachable);
        scheduleFollowUpDiscovery(unreachable);
      }
      return;
    }

    const location = workspaceLocationOfGoal(goal);
    const finalStillOwned = async (): Promise<boolean> =>
      enqueue(async () => {
        const current = goalById(goalId);
        return (
          current !== undefined &&
          current.status === "running" &&
          current.currentWorkerThreadId === null
        );
      });
    if (!(await finalStillOwned())) return;
    await enqueue(async () => {
      const current = goalById(goalId);
      if (current === undefined || current.status !== "running" || current.currentWorkerThreadId !== null) return;
      await refreshProtectedBaseline(current);
    });
    const finalController = new AbortController();
    let finalCancelled = false;
    let resolveFinalDone!: () => void;
    const finalDone = new Promise<void>((resolve) => {
      resolveFinalDone = resolve;
    });
    const finalEntry = {
      cancel: () => {
        finalCancelled = true;
        finalController.abort();
      },
      done: finalDone,
    };
    activeVerifications.set(goal.id, finalEntry);
    const finalStartedAt = Date.now();
    let failure: string | null = null;
    let failureKind: "final_check" | "protected_file" = "final_check";
    let failureCommand: string | null = null;
    let failureExitCode: number | null = null;
    let failureOutput = "";
    try {
      failure = await guardProtectedFiles(location, goal);
      if (failure !== null) failureKind = "protected_file";
      if (finalController.signal.aborted || !(await finalStillOwned()) || finalController.signal.aborted) finalCancelled = true;
      if (!finalCancelled && failure === null) {
        for (const command of goal.finalChecks) {
          if (finalController.signal.aborted || !(await finalStillOwned()) || finalController.signal.aborted) {
            finalCancelled = true;
            break;
          }
          try {
            const result = await runHostCommand(
              location,
              command,
              GOAL_COMMAND_TIMEOUT_MS,
              finalController.signal,
            );
            if (result.exitCode !== 0) {
              failure = isCommandNotFound(result.exitCode)
                ? `Final check failed: ${commandNotFoundFailure(command, result.exitCode, result.output)}`
                : `Final check \`${command}\` exited ${result.exitCode}.\n${tailText(result.output, 1400)}`;
              failureCommand = command;
              failureExitCode = result.exitCode;
              failureOutput = result.output;
              break;
            }
          } catch (error) {
            if (finalController.signal.aborted || finalCancelled) {
              finalCancelled = true;
              break;
            }
            const message = errorText(error);
            const partial = (error as { output?: string } | null)?.output ?? "";
            failure = `Final check \`${command}\` could not run: ${message}`;
            failureCommand = command;
            failureOutput = partial.trim() === "" ? message : `${partial.trimEnd()}\n${message}`;
            break;
          }
        }
      }
    } finally {
      if (activeVerifications.get(goal.id) === finalEntry) activeVerifications.delete(goal.id);
      resolveFinalDone();
    }
    if (finalCancelled || finalController.signal.aborted) return;
    const parsedFailure =
      failure === null
        ? null
        : failureKind === "protected_file"
          ? { summary: failure.split(/\r?\n/)[0].trim().slice(0, 300), location: null, looksFlaky: false }
          : parseFinalFailure(failureCommand, failureExitCode, failureOutput || failure, location.rootPath);
    const noShellCheck = failure === null && goal.finalChecks.length === 0;
    const attempt = {
      at: Date.now(),
      ok: failure === null,
      durationMs: Math.max(0, Date.now() - finalStartedAt),
      command: failure === null ? null : failureCommand,
      exitCode: failure === null ? (noShellCheck ? null : 0) : failureExitCode,
      summary:
        failure === null
          ? noShellCheck
            ? goal.adoptedChain !== null && goal.adoptedChain !== undefined
              ? "No shell final check configured (adopted cards self-verified; awaiting human acceptance)"
              : "No shell final check configured (cards accepted by human)"
            : "Final checks passed"
          : (parsedFailure?.summary ?? "Final check failed"),
      location: failure === null ? null : (parsedFailure?.location ?? null),
      output:
        failure === null
          ? ""
          : capFinalOutput(
              stripAnsi(failureKind === "protected_file" ? failure : failureOutput || failure),
            ),
      looksFlaky: failure === null ? false : (parsedFailure?.looksFlaky ?? false),
    };
    const final = await enqueue(async () => {
      const current = goalById(goalId);
      if (
        current === undefined ||
        current.status !== "running" ||
        current.currentWorkerThreadId !== null
      ) {
        return null;
      }
      current.finalCheckAttempts = [...(current.finalCheckAttempts ?? []), attempt].slice(-12);
      current.blockedKind = failure === null ? null : failureKind;
      current.error = failure === null ? null : `Final check failed: ${stripAnsi(failure)}`;
      if (failure === null) {
        const reasons = goalAcceptanceReasons(current);
        if (reasons.length > 0) {
          current.status = "awaiting_acceptance";
          current.acceptance = {
            state: "pending",
            requestedAt: attempt.at,
            decidedAt: null,
            comment: null,
            finalCheckAt: attempt.at,
            reasons,
          };
        }
        // A directly completed Goal stays "running" until its final commit and merge baseline
        // refresh have propagated to sibling sync records, so the scope is not pruned first.
      } else {
        current.status = "blocked";
      }
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    if (final !== null) {
      const completing = final.status === "running";
      if (final.status === "awaiting_acceptance" || completing) {
        await finalizeGoalGit(final.id);
        if (readGoalSyncRecord(final.id) !== null) {
          await captureGoalSyncBaseline(final.id, "merge");
        }
      }
      let settled = final;
      if (completing) {
        const completed = await enqueue(async () => {
          const current = goalById(final.id);
          if (
            current === undefined ||
            current.status !== "running" ||
            current.currentWorkerThreadId !== null
          ) {
            return null;
          }
          current.status = "complete";
          current.updatedAt = Date.now();
          await persistGoals();
          return current;
        });
        if (completed === null) return;
        settled = completed;
      }
      await recordGoalWorktreeNote(settled.id);
      if (settled.status === "complete") await releaseGoalWorkspace(settled.id, "completion");
      const finalText =
        settled.status === "awaiting_acceptance"
          ? `${goalSummary(settled)}\nResult awaits your acceptance${
              (settled.acceptance?.reasons.length ?? 0) > 0
                ? ` (${settled.acceptance?.reasons.join("; ")})`
                : ""
            }. Accept or send it back in the ${runLabel(settled)} bar.`
          : goalSummary(settled);
      notifyGoalOrigin(settled, finalText);
      scheduleFollowUpDiscovery(settled);
      if (settled.status === "complete" || settled.status === "awaiting_acceptance") {
        await startNextQueuedGoal(goal.projectId);
      }
    }
  }

  async function kickGoal(projectId: string): Promise<void> {
    const keys = new Set<string>();
    for (const goal of Object.values(goals)) {
      if (goalIsFinished(goal.status)) continue;
      keys.add(workspaceKeyOf(goal));
    }
    await Promise.all([...keys].map((key) => kickWorkspace(projectId, key)));
  }

  async function kickWorkspace(projectId: string, key: string): Promise<void> {
    if (runnerBusy.has(key)) return;
    runnerBusy.add(key);
    try {
      while (true) {
        runnerAgain.delete(key);
        const running = Object.values(goals)
          .filter((goal) => goal.status === "running" && workspaceKeyOf(goal) === key)
          .sort(
            (a, b) =>
              (a.approval?.at ?? a.createdAt) - (b.approval?.at ?? b.createdAt) ||
              a.id.localeCompare(b.id),
          );
        if (running.length === 0) return;
        const active = running.find((item) => item.currentWorkerThreadId !== null);
        if (active !== undefined) {
          // Phase 2 serializes by workspace: a waiting Goal in the same workspace counts as a collision,
          // and an overlapping declared file plan counts as overlap-blocked for coordination stats.
          for (const waiting of running) {
            if (waiting.id === active.id || waiting.currentWorkerThreadId !== null) continue;
            const next = goalReadyCard(waiting);
            if (next === null) continue;
            recordCoordinationMetric(waiting.projectId, "goalCollision");
            if ((await getConfig()).overlapGuardEnabled) {
              const overlap = firstClaimOverlap(declaredFilesForTask(waiting.plan, next.key), runningCardClaims(waiting));
              if (overlap !== null) recordCoordinationMetric(waiting.projectId, "overlapBlocked");
            }
          }
          return;
        }
        const goal = running.find((item) => !activeVerifications.has(item.id));
        if (goal === undefined) {
          const verifying = running.find((item) => activeVerifications.has(item.id));
          if (verifying === undefined) return;
          const pending = activeVerifications.get(verifying.id);
          if (pending !== undefined) await pending.done;
          continue;
        }
        const resumed = await reopenDeferredWorkerCard(goal.id);
        if (resumed !== null) {
          let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>> | null = null;
          try {
            thread = await bb.sdk.threads.get({ threadId: resumed.threadId });
          } catch (error) {
            bb.log.warn(`resumed worker thread ${resumed.threadId} lookup failed: ${errorText(error)}`);
          }
          const failedWhileDeferred =
            thread === null ||
            thread.status === "error" ||
            thread.archivedAt !== null ||
            thread.deletedAt !== null;
          if (failedWhileDeferred) {
            await handleGoalWorkerSettled(
              resumed.projectId,
              goal.id,
              resumed.cardKey,
              resumed.threadId,
              {
                outcome: "failed",
                thread:
                  thread ??
                  ({ id: resumed.threadId } as Awaited<ReturnType<typeof bb.sdk.threads.get>>),
                error: "Worker thread ended while the reopened card was deferred.",
              },
            );
          } else if (thread !== null && !threadOccupied(thread)) {
            await handleGoalWorkerSettled(
              resumed.projectId,
              goal.id,
              resumed.cardKey,
              resumed.threadId,
              { outcome: "completed", thread, lastAssistantText: null },
            );
          }
          continue;
        }
        const next = goalReadyCard(goal);
        if (next === null) {
          await finishGoal(goal.id);
          continue;
        }
        await startGoalCard(goal.projectId, goal.id, next.key);
        if (!runnerAgain.has(key)) return;
      }
    } finally {
      runnerBusy.delete(key);
      const pending = runnerAgain.get(key);
      if (pending !== undefined && pending.size > 0) {
        runnerAgain.delete(key);
        for (const pid of pending) requestKick(pid);
      }
    }
  }

  function requestKick(projectId: string): void {
    const keys = new Set<string>();
    for (const goal of Object.values(goals)) {
      if (goalIsFinished(goal.status)) continue;
      keys.add(workspaceKeyOf(goal));
    }
    for (const key of keys) {
      const projects = runnerAgain.get(key) ?? new Set<string>();
      projects.add(projectId);
      runnerAgain.set(key, projects);
      if (runnerBusy.has(key)) continue;
      void kickWorkspace(projectId, key).catch((error: unknown) => {
        bb.log.error(`goal runner failed: ${errorText(error)}`);
      });
    }
  }

  function boardGoalPlanningSession(goalId: string, projectId: string): PlanningSession | null {
    let match: PlanningSession | null = null;
    for (const session of planningRunner.list(projectId)) {
      if (session.origin.kind !== "board" || session.targetId !== goalId) continue;
      if (match === null || session.updatedAt >= match.updatedAt) match = session;
    }
    return match;
  }

  /** Share the approval/auto-approval tail of saving a board Goal plan. */
  async function afterGoalPlanSaved(saved: GoalRecord): Promise<GoalRecord> {
    if (saved.autoApprovePlan === true) {
      const approved = await maybeAutoApproveCheckinGoal(saved.id);
      if (approved !== null) return approved;
    }
    if ((saved.autoFollow ?? null) !== null) {
      // A follow-up plan inside the policy is auto-approved; anything else stays for the human.
      await maybeAutoApproveFollowUp(saved);
      const next = goalById(saved.id) ?? saved;
      if (next.status === "awaiting_approval") await notifyPlanAwaitingApproval(next);
      return next;
    }
    if (saved.status === "awaiting_approval") await notifyPlanAwaitingApproval(saved);
    return saved;
  }

  /** Move a board Goal following its structured planning session: submit the plan or fail the Goal. */
  async function reconcileBoardGoalPlanning(session: PlanningSession): Promise<void> {
    if (session.origin.kind !== "board" || session.targetId === null) return;
    if (session.status !== "complete" && session.status !== "failed") return;
    const goalId = session.targetId;
    const outcome = await enqueue(async () => {
      const current = goalById(goalId);
      if (current === undefined || current.status !== "planning" || current.origin.kind !== "board") return null;
      if (planningModeOf(current) !== "structured") return null;
      if (session.generation !== current.planGeneration) return null;
      let planned = false;
      if (session.status === "failed") {
        current.status = "failed";
        current.error = `Structured planning failed: ${session.error ?? "planning session failed"}`;
      } else {
        try {
          await storePlanDraft(current, runPlanFromSession(session));
          planned = true;
        } catch (error) {
          current.status = "failed";
          current.error = `Structured planning produced an invalid plan: ${errorText(error)}`;
        }
      }
      current.updatedAt = Date.now();
      await persistGoals();
      return { goal: current, planned };
    });
    if (outcome === null) return;
    if (outcome.planned) {
      clearGoalFailureFeed(outcome.goal.id);
      await afterGoalPlanSaved(outcome.goal);
      return;
    }
    announceGoalFailure(outcome.goal);
    scheduleFollowUpDiscovery(outcome.goal);
    await startNextQueuedGoal(outcome.goal.projectId);
  }

  /** Put a failed board Goal back into planning when its structured session opens a new generation. */
  async function handleBoardGoalPlanningRevision(session: PlanningSession): Promise<void> {
    if (session.origin.kind !== "board" || session.targetId === null) return;
    const goalId = session.targetId;
    const changed = await enqueue(async () => {
      const current = goalById(goalId);
      if (current === undefined || current.origin.kind !== "board") return false;
      if (planningModeOf(current) !== "structured") return false;
      if (current.status === "complete" || current.status === "cancelled") return false;
      current.status = "planning";
      current.error = null;
      current.plan = null;
      current.planVersion = null;
      current.planMarkdown = null;
      current.packet = null;
      current.approval = null;
      current.planGeneration = session.generation;
      current.updatedAt = Date.now();
      await persistGoals();
      notifyGoalOrigin(current, goalSummary(current));
      return true;
    });
    if (changed) await captureGoalSyncBaseline(goalId, "replan");
  }

  async function spawnStructuredGoalPlanning(goal: GoalRecord, projectId: string): Promise<void> {
    try {
      const found = boardGoalPlanningSession(goal.id, projectId);
      const existing = found !== null && found.status === "cancelled" ? null : found;
      const inputs = {
        request: goal.objective,
        doneWhen: goal.doneWhen,
        limits: goal.limits,
        planInput: goal.planInput ?? "",
        attachments: goal.attachments ?? [],
      };
      if (existing !== null) {
        if (existing.generation === goal.planGeneration) {
          // Restart recovery or a settled session whose Goal was not updated yet.
          await reconcileBoardGoalPlanning(existing);
          return;
        }
        if (existing.generation === goal.planGeneration - 1) {
          // Request changes re-plan loop: revise the previous session in the next generation.
          await planningRunner.revise(existing.id, {
            generation: existing.generation,
            version: existing.version,
            feedback: goal.plannerFeedback ?? "The human requested changes to the previous plan.",
            inputs,
          });
          return;
        }
        if (existing.status === "running" || existing.status === "waiting") return;
        throw new Error(
          `planning session ${existing.id} is at generation ${existing.generation}, expected ${goal.planGeneration} or ${goal.planGeneration - 1}.`,
        );
      }
      if (goal.planGeneration > 1) {
        throw new Error(`no structured planning session exists for plan generation ${goal.planGeneration}.`);
      }
      const started = await startPlanningSession({
        projectId: goal.projectId,
        projectRoot: goal.location.rootPath,
        origin: { kind: "board", threadId: null },
        targetId: goal.id,
        mode: "structured",
        lane: goal.lane,
        autonomy: goal.autonomy,
        ...inputs,
        definitionOfDone: goal.definitionOfDone,
      });
      await reconcileBoardGoalPlanning(started);
    } catch (error) {
      const message = errorText(error);
      const failed = await enqueue(async () => {
        const current = goalById(goal.id);
        if (current === undefined || current.id !== goal.id || current.status !== "planning") return null;
        current.status = "failed";
        current.error = `Could not start structured planning: ${message}`;
        current.updatedAt = Date.now();
        await persistGoals();
        return current;
      });
      if (failed !== null) {
        announceGoalFailure(failed);
        scheduleFollowUpDiscovery(failed);
        await startNextQueuedGoal(projectId);
      }
      throw error;
    }
  }

  async function spawnGoalPlanner(goalId: string, projectId: string): Promise<void> {
    const goal = goalById(goalId);
    if (goal === undefined || goal.status !== "planning") return;
    if (planningModeOf(goal) === "structured") {
      await spawnStructuredGoalPlanning(goal, projectId);
      return;
    }
    try {
      await enqueue(async () => {
        const current = goalById(goalId);
        if (current !== undefined && current.id === goalId && current.status === "planning") {
          current.plannerThreadId = "starting:planner";
        }
      });
      const thread = await trackGoalSpawn(
        goal.id,
        (async () => {
          const spawned = await spawnRole({
            stage: "plan",
            projectId,
            parentThreadId: null,
            prompt: await goalPlannerPrompt(goal),
            title: `Goal plan: ${goalShort(goal.objective, 48)}`,
            extraMetadata: { orchestrateGoalId: goal.id },
            watchdog: false,
            allowInheritFallback: true,
            location: boardLocationOfGoal(goal),
          });
          const accepted = await enqueue(async () => {
            const current = goalById(goalId);
            if (
              current === undefined ||
              current.id !== goalId ||
              current.status !== "planning" ||
              current.plannerThreadId !== "starting:planner"
            ) {
              return false;
            }
            current.plannerThreadId = spawned.threadId;
            current.updatedAt = Date.now();
            await persistGoals();
            return true;
          });
          if (!accepted) {
            await bb.sdk.threads.stop({ threadId: spawned.threadId }).catch(() => {});
            return null;
          }
          return spawned;
        })(),
      );
      if (thread === null) return;
      const earlySettle = takeEarlySettle(thread.threadId);
      if (earlySettle !== undefined) {
        void handleGoalSettled(earlySettle).catch((error: unknown) => {
          bb.log.warn(`early planner settle replay failed: ${errorText(error)}`);
        });
      }
    } catch (error) {
      const message = errorText(error);
      const failed = await enqueue(async () => {
        const current = goalById(goalId);
        if (current === undefined || current.id !== goalId || current.status !== "planning") return null;
        current.status = "failed";
        current.error = `Could not start the planner: ${message}`;
        current.updatedAt = Date.now();
        await persistGoals();
        return current;
      });
      if (failed !== null) {
        announceGoalFailure(failed);
        scheduleFollowUpDiscovery(failed);
        await startNextQueuedGoal(projectId);
      }
      throw error;
    }
  }

  /** Start the oldest queued Goal once no other Goal is still planning, awaiting approval or awaiting acceptance. */
  async function startNextQueuedGoal(projectId: string): Promise<void> {
    const next = await enqueue(async () => {
      if (setupInProgress(projectId)) return null;
      while (true) {
        const queued = queuedGoals(projectId).find((candidate) => {
          const key = goalCheckoutKey(candidate);
          return !Object.values(goals).some(
            (goal) =>
              goal.projectId === projectId &&
              goal.id !== candidate.id &&
              goal.status === "awaiting_acceptance" &&
              goalCheckoutKey(goal) === key,
          );
        });
        if (queued === undefined) return null;
        if (queued.adoptedChain !== null && queued.adoptedChain !== undefined) {
          const roots = queued.adoptedChain.roots;
          let problem: string | null = null;
          try {
            const { board } = await readBoardAt(boardLocationOfGoal(queued));
            const chain = planKanvasChain(board, roots);
            const ids = chain.cards.map((card) => card.id);
            const expected = queued.cards.map((card) => card.id);
            if (!chain.ok) problem = chainIssuesMessage(chain);
            else if (ids.length !== expected.length || ids.some((id, index) => id !== expected[index])) {
              problem = `the board chain changed while queued (now ${ids.join(", ") || "empty"}).`;
            }
          } catch (error) {
            problem = errorText(error);
          }
          if (problem !== null) {
            queued.status = "blocked";
            queued.blockedKind = "card";
            queued.error = `Adopted Kanvas chain cannot start: ${problem}`;
            queued.updatedAt = Date.now();
            await persistGoals();
            continue;
          }
          queued.status = "running";
          queued.error = null;
          queued.updatedAt = Date.now();
          await persistGoals();
          return queued;
        }
        queued.status = "planning";
        queued.error = null;
        queued.updatedAt = Date.now();
        await persistGoals();
        return queued;
      }
    });
    if (next === null) return;
    if (next.adoptedChain !== null && next.adoptedChain !== undefined) {
      requestKick(next.projectId);
      await captureGoalSyncBaseline(next.id, "goal-start");
      return;
    }
    try {
      await spawnGoalPlanner(next.id, next.projectId);
    } catch (error) {
      bb.log.warn(`queued goal planner failed to start: ${errorText(error)}`);
    }
    await captureGoalSyncBaseline(next.id, "goal-start");
  }

  async function ensureProjectBoard(projectId: string): Promise<BoardLocation> {
    const location = await boardLocation(projectId);
    let boardExists = true;
    try {
      await readBoardAt(location);
    } catch (error) {
      if (errorText(error).startsWith("No kanvas.json at ")) boardExists = false;
      else throw error;
    }
    if (!boardExists) await initKanvasAt(location);
    return location;
  }

  function invalidShellCommand(label: string, command: string): string | null {
    const problem = shellCommandProblem(command);
    if (problem === null) return null;
    return `${label} is not a valid shell command: ${problem}. Enter one shell command such as \`npm test\`; put acceptance criteria in the goal objective or starting plan/spec.`;
  }

  function validFinalChecks(commands: string[]): string[] {
    return commands.filter(
      (command) => shellCommandProblem(command) === null && !isAdoptedChainDefaultDoneWhen(command),
    );
  }

  function cleanLegacyAdoptedChainMarkdown(markdown: string | null): string | null {
    if (markdown === null) return null;
    const line = `**Final verification command:** \`${ADOPTED_CHAIN_DEFAULT_DONE_WHEN}\``;
    return markdown.includes(line)
      ? markdown.replace(line, `**Done when:** ${ADOPTED_CHAIN_DEFAULT_DONE_WHEN}`)
      : markdown;
  }

  function planShellProblem(plan: RunPlan): string | null {
    const label = (prefix: string, command: string): string =>
      `${prefix} "${command.length > 120 ? `${command.slice(0, 117)}...` : command}"`;
    for (const criterion of plan.criteria) {
      const command = criterion.command ?? "";
      const problem = invalidShellCommand(label("Card check", command.trim()), command);
      if (problem !== null) return problem;
    }
    for (const command of plan.finalChecks) {
      const problem = invalidShellCommand(label("Final check", command), command);
      if (problem !== null) return problem;
    }
    return null;
  }

  async function createRunRecord(args: {
    projectId: string;
    objective: string;
    doneWhen?: string;
    limits?: string;
    planInput?: string;
    attachments?: GoalAttachment[];
    origin: { kind: "board" } | { kind: "thread"; threadId: string };
    lane: RunLane;
    autonomy: RunAutonomy;
    reviewPolicy?: ReviewPolicy;
    planningMode?: PlanningMode;
    provenance: RunProvenance;
    originThreadId?: string | null;
    startMode?: GoalStartMode;
    /** Coordinator check-in policy: approve the planner's first plan automatically. */
    autoApprovePlan?: boolean;
    /** Opt-in git delivery policy resolved at creation (absent = no git side effects). */
    gitPolicy?: GoalGitPolicy;
    /** Auto-follow only: replace a blocked parent goal with this follow-up. */
    supersedeBlockedParent?: string;
    /** Auto-follow only: atomically link this child to its parent and verify maxPerRun. */
    autoFollow?: {
      parentRunId: string;
      maxCards: number;
      items: string[];
      policy: AutoFollowPolicySnapshot;
      deadlineAt: number;
      maxPerRun: number;
      autoApprove?: boolean;
    };
  }): Promise<GoalRecord> {
    const inputs = normalizeGoalInputs({
      objective: args.objective,
      doneWhen: args.doneWhen,
      limits: args.limits,
      planInput: args.planInput,
      attachments: args.attachments,
    });
    const invalid = validateGoalInputs(inputs);
    if (invalid !== null) {
      throw new PluginCliError(invalid, { code: "goal_invalid_argument" });
    }
    const doneWhenProblem = invalidShellCommand("Final verification command", inputs.doneWhen);
    if (doneWhenProblem !== null) {
      throw new PluginCliError(doneWhenProblem, { code: "goal_invalid_argument" });
    }
    const { objective, doneWhen, limits, planInput, attachments } = inputs;
    const definitionOfDone = (await sharedDefinitionOfDone()).text;
    const planningMode =
      args.planningMode ??
      (await resolvePlanningModeFor(
        args.origin.kind,
        [objective, doneWhen === "" ? "" : `Done when: ${doneWhen}`, planInput === "" ? "" : `Plan input: ${planInput}`]
          .filter((part) => part !== "")
          .join("\n\n"),
        planningModeSignals(args.origin.kind, args.lane, args.autonomy, planInput, attachments),
        args.projectId,
      ));
    const activeCode = args.origin.kind === "thread" ? "run_active" : "goal_active";
    const label = args.origin.kind === "thread" ? "Run" : "goal";
    const supersededParents: GoalRecord[] = [];
    const createdRun = await enqueue(async () => {
      const followMeta = args.autoFollow;
      if (followMeta !== undefined) {
        const parent = goals[followMeta.parentRunId];
        if (parent === undefined) {
          throw new PluginCliError("Auto-follow parent is no longer present.", {
            code: "auto_follow_parent_missing",
          });
        }
        const liveChildren = liveAutoFollowChildren(parent);
        parent.autoFollowChildren = liveChildren;
        if (liveChildren.length >= followMeta.maxPerRun) {
          throw new PluginCliError("Follow-up maxPerRun reached for this parent.", {
            code: "auto_follow_max_per_run",
          });
        }
      }
      const startMode = args.startMode ?? "queue";
      const parent = args.supersedeBlockedParent === undefined ? undefined : goals[args.supersedeBlockedParent];
      const blockedParent =
        parent !== undefined && parent.projectId === args.projectId && parent.status === "blocked" ? parent : undefined;
      if (blockedParent !== undefined) {
        blockedParent.status = "cancelled";
        blockedParent.error = `Superseded by follow-up for blocked ${runLabel(blockedParent)} ${blockedParent.id}.`;
        supersededParents.push(blockedParent);
        blockedParent.updatedAt = Date.now();
      } else if (args.origin.kind === "thread") {
        const existing = activeGoal(args.projectId);
        if (existing !== undefined) {
          throw new PluginCliError(
            `A ${label} is already ${existing.status} for this project. Finish or stop it before starting another.`,
            { code: activeCode },
          );
        }
      }
      for (const previous of Object.values(goals)) {
        if (previous.projectId !== args.projectId || previous.status !== "awaiting_acceptance") continue;
        closeGoalAcceptance(
          previous,
          "superseded",
          `A newer ${label === "Run" ? "Run" : "Goal"} was created for this project before this result was accepted.`,
        );
      }
      const location = await ensureProjectBoard(args.projectId);
      const candidateWorkspaceKey = workspaceKey(location);
      const queued =
        args.origin.kind === "board" &&
        blockedParent === undefined &&
        startMode === "queue" &&
        (setupInProgress(args.projectId) ||
          queuedGoals(args.projectId).some((goal) => goalCheckoutKey(goal) === candidateWorkspaceKey));
      if (!queued) {
        for (const previous of Object.values(goals)) {
          if (previous.projectId !== args.projectId || !goalIsTerminal(previous.status)) continue;
          if (previous.cards.length === 0) continue;
          const supersededError = await markRunCardsSuperseded(
            previous,
            `a newer ${label === "Run" ? "Run" : "Goal"} replaced it for this project.`,
          );
          if (supersededError !== null) previous.boardError = supersededError;
        }
      }
      const prefix = args.origin.kind === "thread" ? "run" : "goal";
      const now = Date.now();
      const created: GoalRecord = {
        id: `${prefix}-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        projectId: args.projectId,
        location: goalLocationOf(location),
        objective,
        doneWhen,
        limits,
        planInput,
        attachments,
        definitionOfDone,
        status: queued ? "queued" : "planning",
        startMode,
        error: null,
        createdAt: now,
        updatedAt: now,
        ...(args.autoApprovePlan === true ? { autoApprovePlan: true } : {}),
        ...(args.gitPolicy !== undefined &&
        (args.gitPolicy.commit !== "off" || args.gitPolicy.branch !== "off" || args.gitPolicy.push !== "off")
          ? {
              git: {
                policy: args.gitPolicy,
                baseline: null,
                branch: null,
                commits: [],
                pushed: null,
                notes: [],
              },
            }
          : {}),
        originThreadId: args.originThreadId ?? null,
        plannerThreadId: null,
        plannerFeedback: null,
        packet: null,
        planMarkdown: null,
        cards: [],
        protectedFiles: [],
        finalChecks: [],
        currentWorkerThreadId: null,
        origin: args.origin,
        reviewPolicy:
          args.reviewPolicy ??
          (args.origin.kind === "thread" ? configCache.runReviewPolicy : configCache.goalReviewPolicy),
        lane: args.lane,
        autonomy: args.autonomy,
        planningMode,
        planGeneration: 1,
        plan: null,
        planVersion: null,
        approval: null,
        provenance: args.provenance,
        boardError: null,
        workspace: null,
        workspaceState: "none",
        workspaceError: null,
      };
      if (followMeta !== undefined) {
        created.autoFollow = {
          parentRunId: followMeta.parentRunId,
          maxCards: followMeta.maxCards,
          items: followMeta.items,
          autoApprove: followMeta.autoApprove !== false,
          policy: followMeta.policy,
          deadlineAt: followMeta.deadlineAt,
          approved: null,
        };
        const parent = goals[followMeta.parentRunId];
        if (parent !== undefined) {
          parent.autoFollowChildren = [...(parent.autoFollowChildren ?? []), created.id].slice(-12);
          parent.updatedAt = Date.now();
        }
      }
      goals[created.id] = created;
      await persistGoals();
      return created;
    });
    const superseded = supersededParents[0];
    if (superseded !== undefined) {
      const parentId = superseded.id;
      await quiesceGoal(parentId);
      await enqueue(async () => {
        const parent = goalById(parentId);
        if (parent === undefined || parent.git === undefined || parent.git === null) return;
        await settleGoalGitCheckout(parent, parent.git);
        parent.updatedAt = Date.now();
        await persistGoals();
      });
      await releaseGoalWorkspace(parentId, "superseded");
    }
    await captureGoalSyncBaseline(createdRun.id, "scope-created");
    return createdRun;
  }

  async function createGoal(args: {
    projectId: string;
    objective: string;
    doneWhen?: string;
    limits?: string;
    planInput?: string;
    attachments?: GoalAttachment[];
    autoFollow?: {
      parentRunId: string;
      maxCards: number;
      items: string[];
      policy: AutoFollowPolicySnapshot;
      deadlineAt: number;
      maxPerRun: number;
      autoApprove?: boolean;
    };
    supersedeBlockedParent?: string;
    originThreadId?: string | null;
    autonomy?: RunAutonomy;
    reviewPolicy?: ReviewPolicy;
    planningMode?: PlanningMode;
    autoApprovePlan?: boolean;
    startMode?: GoalStartMode;
    gitCommit?: GoalGitPolicy["commit"];
    gitBranch?: GoalGitPolicy["branch"];
    gitPush?: GoalGitPolicy["push"];
  }, options?: { onCreated?: (goal: GoalRecord) => void }): Promise<GoalRecord> {
    const gitPolicy: GoalGitPolicy = {
      commit: args.gitCommit ?? configCache.goalGitCommit,
      branch: args.gitBranch ?? configCache.goalGitBranch,
      push: args.gitPush ?? configCache.goalGitPush,
    };
    const gitProblem = gitPolicyError(gitPolicy);
    if (gitProblem !== null) {
      throw new PluginCliError(gitProblem, { code: "goal_invalid_argument" });
    }
    const goal = await createRunRecord({
      projectId: args.projectId,
      objective: args.objective,
      ...(args.doneWhen === undefined ? {} : { doneWhen: args.doneWhen }),
      ...(args.limits === undefined ? {} : { limits: args.limits }),
      ...(args.planInput === undefined ? {} : { planInput: args.planInput }),
      ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
      ...(args.autoFollow === undefined ? {} : { autoFollow: args.autoFollow }),
      ...(args.supersedeBlockedParent === undefined ? {} : { supersedeBlockedParent: args.supersedeBlockedParent }),
      ...(args.originThreadId === undefined ? {} : { originThreadId: args.originThreadId }),
      ...(args.autoApprovePlan === true ? { autoApprovePlan: true } : {}),
      origin: { kind: "board" },
      lane: "full",
      autonomy: args.autonomy ?? configCache.goalAutonomy,
      ...(args.reviewPolicy === undefined ? {} : { reviewPolicy: args.reviewPolicy }),
      ...(args.planningMode === undefined ? {} : { planningMode: args.planningMode }),
      startMode: args.startMode ?? "queue",
      provenance: { config: { source: "default" } },
      gitPolicy,
    });
    options?.onCreated?.(goal);
    if (goal.status === "queued") {
      void startNextQueuedGoal(goal.projectId).catch((error: unknown) => {
        bb.log.warn(`queued goal start failed: ${errorText(error)}`);
      });
      return goal;
    }
    await spawnGoalPlanner(goal.id, goal.projectId);
    return goalById(goal.id) ?? goal;
  }

  function configuredGitPolicy(): GoalGitPolicy {
    const policy: GoalGitPolicy = {
      commit: configCache.goalGitCommit,
      branch: configCache.goalGitBranch,
      push: configCache.goalGitPush,
    };
    const problem = gitPolicyError(policy);
    if (problem !== null) {
      throw new PluginCliError(problem, { code: "goal_invalid_argument" });
    }
    return policy;
  }

  async function createThreadRun(args: {
    projectId: string;
    objective: string;
    doneWhen?: string;
    limits?: string;
    planInput?: string;
    attachments?: GoalAttachment[];
    originThreadId: string;
    lane?: RunLane;
    autonomy?: RunAutonomy;
    planningMode?: PlanningMode;
    provenance?: z.infer<typeof runConfigAdviceSchema>;
  }): Promise<GoalRecord> {
    const lane = args.lane ?? "full";
    const autonomy = args.autonomy ?? configCache.runAutonomy;
    const gitPolicy = configuredGitPolicy();
    const configInput = args.provenance ?? { source: "default" as const };
    const provenance: RunProvenance = {
      config: {
        source: configInput.source,
        ...(configInput.invocationOverridden === undefined
          ? {}
          : { invocationOverridden: configInput.invocationOverridden }),
        ...(configInput.overriddenBy === undefined ? {} : { overriddenBy: configInput.overriddenBy }),
        ...(configInput.lane === undefined || configInput.lane === null ? {} : { lane: configInput.lane as RunProvenance["config"]["lane"] }),
        ...(configInput.autonomy === undefined || configInput.autonomy === null ? {} : { autonomy: configInput.autonomy as RunProvenance["config"]["autonomy"] }),
        ...(configInput.choices === undefined ? {} : { choices: configInput.choices as RunProvenance["config"]["choices"] }),
        ...(configInput.model === undefined ? {} : { model: configInput.model }),
        ...(configInput.latencyMs === undefined ? {} : { latencyMs: configInput.latencyMs }),
        at: configInput.at ?? Date.now(),
      },
    };
    return createRunRecord({
      projectId: args.projectId,
      objective: args.objective,
      doneWhen: args.doneWhen,
      limits: args.limits,
      ...(args.planInput === undefined ? {} : { planInput: args.planInput }),
      ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
      origin: { kind: "thread", threadId: args.originThreadId },
      originThreadId: args.originThreadId,
      lane,
      autonomy,
      ...(args.planningMode === undefined ? {} : { planningMode: args.planningMode }),
      provenance,
      gitPolicy,
    });
  }

  function runGroupName(objective: string, origin: GoalRecord["origin"]): string {
    const theme = objective
      .replace(/^(Goal|Run):\s*/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 48);
    return theme === "" ? (origin.kind === "thread" ? "Run" : "Goal") : theme;
  }

  function runPlanCards(plan: RunPlan): {
    boardCards: Array<{ key: string; title: string; desc: string; deps: string[]; kind: string }>;
    baseCards: GoalCardState[];
  } {
    const criterionById = new Map(plan.criteria.map((criterion) => [criterion.id, criterion]));
    const boardCards = plan.tasks.map((task) => {
      const criteria = task.criteriaIds
        .map((id) => criterionById.get(id))
        .filter((item): item is NonNullable<typeof item> => item !== undefined);
      const criteriaLines = criteria
        .map((criterion) => `[${criterion.id}] ${criterion.criterion} — verify: ${criterion.verify}`)
        .join("\n");
      const doneLines = criteria
        .map((criterion) =>
          criterion.command === undefined || criterion.command.trim() === ""
            ? `- judged by acceptance: ${criterion.verify} (${criterion.id})`
            : `- \`${criterion.command}\` (${criterion.id})`,
        )
        .join("\n");
      const kindLine = task.kind === "" ? "" : `\n\nTask kind: ${task.kind}`;
      const desc = `${task.description}${kindLine}${criteriaLines === "" ? "" : `\n\nAcceptance criteria:\n${criteriaLines}`}${doneLines === "" ? "" : `\n\nDone when:\n${doneLines}`}`;
      return {
        key: task.id,
        title: task.title,
        desc,
        deps: task.deps,
        kind: task.kind,
      };
    });
    const baseCards = plan.tasks.map((task) => {
      const commands = taskCommands(plan, task.id);
      return {
        key: task.id,
        id: "",
        title: task.title,
        desc: task.description,
        deps: [...task.deps],
        doneWhen: commands.join(" && "),
        status: "pending" as const,
        attempts: 0,
        threadId: null,
        lastError: null,
        evidence: null,
        everStarted: false,
        commands,
        criteriaIds: [...task.criteriaIds],
        proof: taskProof(plan, task.id),
        review: null,
        kind: task.kind,
      };
    });
    return { boardCards, baseCards };
  }

  /** One plan submission path for thread-origin Runs and board Goals. Call inside enqueue. */
  async function storePlanDraft(current: GoalRecord, plan: RunPlan): Promise<void> {
    if (plan.finalChecks.length === 0) {
      plan.finalChecks = validFinalChecks(finalChecksFrom(current.doneWhen, plan.verifyDone));
    }
    const commandProblem = planShellProblem(plan);
    if (commandProblem !== null) {
      throw new PluginCliError(`Plan rejected: ${commandProblem}`, { code: "plan_invalid" });
    }
    const kindIssue = unroutedKindIssue(plan);
    if (kindIssue !== null) {
      throw new PluginCliError(kindIssue, { code: "plan_kind_unrouted" });
    }
    const knownFiles = await listRepoFiles(current.location.rootPath).catch(() => undefined);
    let issues = lintRunPlan(plan, { autonomy: current.autonomy, knownFiles });
    let downgradeReason: string | null = null;
    let downgradeOverride: string | null = null;
    if (current.autonomy === "auto") {
      const nonAutoIssues = issues.filter((issue) => issue.code !== "auto_without_command");
      if (nonAutoIssues.length === 0 && issues.some((issue) => issue.code === "auto_without_command")) {
        const judgedIds = plan.criteria
          .filter((criterion) => criterion.command === undefined || criterion.command.trim() === "")
          .map((criterion) => criterion.id);
        const existingOverride = current.provenance.config.overriddenBy;
        downgradeOverride = (
          existingOverride === undefined || existingOverride === null || existingOverride === ""
            ? "plan-lint:auto_without_command"
            : `${existingOverride}; plan-lint:auto_without_command`
        ).slice(0, 200);
        downgradeReason = `Autonomy lowered to supervised: criteria ${judgedIds.join(", ")} are judged; auto requires a shell command for every criterion.`;
        issues = lintRunPlan(plan, { autonomy: "supervised", knownFiles });
      }
    }
    if (issues.length > 0) {
      throw new PluginCliError(
        `Plan rejected: ${issues.map((issue) => issue.message).join("; ")}`,
        { code: "plan_lint_failed" },
      );
    }
    const location = boardLocationOfGoal(current);
    assertProtectedPathsAllowed(location, plan.protectedPaths);
    // Catch unapprovable protected paths (size, empty/large directory, missing file) while the planner can still fix them.
    await snapshotProtectedFiles(location, plan.protectedPaths);
    const planMarkdown = buildRunPlanMarkdown({
      objective: current.objective,
      doneWhen: current.doneWhen,
      limits: current.limits,
      definitionOfDone: current.definitionOfDone,
      plan,
      reviewPolicy: current.reviewPolicy,
      label: runLabel(current),
      projectRules: projectRulesFor(current.projectId),
    });
    const inputs = runPlanCards(plan);
    let draftCards: GoalCardState[] = [];
    try {
      await mutateGoalBoard(location, (board) => {
        const materialized = materializeCards(board, {
          groupName: runGroupName(current.objective, current.origin),
          yoloLeaves: false,
          state: "proposed",
          cards: inputs.boardCards,
        });
        draftCards = inputs.baseCards.map((card) => ({
          ...card,
          id: materialized.ids[card.key] as string,
        }));
      });
    } catch (error) {
      throw new PluginCliError(`Kanvas draft sync failed: ${errorText(error)}`, {
        code: "board_sync_failed",
      });
    }
    if (downgradeOverride !== null) {
      current.autonomy = "supervised";
      current.provenance = {
        config: {
          ...current.provenance.config,
          overriddenBy: downgradeOverride,
        },
      };
    }
    current.packet = null;
    current.plan = plan;
    current.planVersion = planVersionOf(plan.tasks);
    current.planGeneration = plan.planGeneration;
    current.planMarkdown = planMarkdown;
    current.cards = draftCards;
    current.protectedFiles = [];
    current.protectedBaseHead = null;
    storeProtectedSnapshots(current.id, []);
    current.finalChecks = [];
    current.boardError = null;
    current.status = "awaiting_approval";
    current.error = downgradeReason;
    current.approval = null;
    current.plannerFeedback = null;
    current.previousPlanMarkdown = null;
    current.updatedAt = Date.now();
  }

  async function approveRunInternal(
    runId: string,
    opts: {
      source: string;
      planVersion?: string;
      planGeneration?: number;
      autoFollowApproved?: {
        at: number;
        cards: number;
        source: string;
        policy?: AutoFollowPolicySnapshot;
      };
    },
  ): Promise<GoalRecord> {
    const approved = await enqueue(async () => {
      const current = requireRunById(runId);
      const label = runLabel(current);
      if (current.status !== "awaiting_approval") {
        throw new PluginCliError(`${label} is ${current.status}, not awaiting plan approval.`, {
          code: "goal_not_awaiting_approval",
        });
      }
      let plan: RunPlan | null = current.plan;
      if (plan === null && current.packet !== null) {
        try {
          plan = goalPacketToPlan({
            packet: current.packet,
            doneWhen: current.doneWhen,
            planGeneration: current.planGeneration,
          });
        } catch (error) {
          throw new PluginCliError(`Plan rejected: ${errorText(error)}`, { code: "plan_invalid" });
        }
      }
      if (plan === null) {
        throw new PluginCliError(`No plan is awaiting approval for this ${label}.`, {
          code: "goal_not_awaiting_approval",
        });
      }
      if (opts.planVersion === undefined || opts.planVersion.trim() === "") {
        throw new PluginCliError("Approval requires the current planVersion.", {
          code: "plan_version_required",
        });
      }
      if (opts.planGeneration === undefined) {
        throw new PluginCliError("Approval requires the current planGeneration.", {
          code: "plan_generation_required",
        });
      }
      if (opts.planGeneration !== current.planGeneration) {
        throw new PluginCliError(
          `Plan rejected: planGeneration ${opts.planGeneration} does not match the current plan generation ${current.planGeneration}.`,
          { code: "stale_plan_generation" },
        );
      }
      const expectedPlanVersion = current.planVersion ?? planVersionOf(plan.tasks);
      if (opts.planVersion !== expectedPlanVersion) {
        throw new PluginCliError(
          `Plan rejected: planVersion ${opts.planVersion} does not match the current plan ${current.planVersion ?? "(none)"}.`,
          { code: "stale_plan_version" },
        );
      }
      const knownFiles = await listRepoFiles(current.location.rootPath).catch(() => undefined);
      const issues = lintRunPlan(plan, { autonomy: current.autonomy, knownFiles });
      if (issues.length > 0) {
        const autoIssue = issues.find((issue) => issue.code === "auto_without_command");
        throw new PluginCliError(
          `Plan rejected: ${issues.map((issue) => issue.message).join("; ")}`,
          { code: autoIssue === undefined ? "plan_lint_failed" : "auto_without_command" },
        );
      }
      const declaredFiles = declaredTaskFiles(plan);
      if (declaredFiles.length > 0) {
        for (const other of projectActiveGoals(current.projectId)) {
          if (other.id === current.id) continue;
          // Unstarted Goals will each get their own managed worktree, so only block them when
          // shared-checkout execution is active or a concrete workspace already collides.
          if (configCache.goalWorktreeEnabled && current.workspace === null && other.workspace === null) continue;
          if (workspaceKeyOf(other) !== workspaceKeyOf(current)) continue;
          const overlap = fileOverlap(declaredFiles, declaredTaskFiles(other.plan));
          if (overlap.length > 0) {
            throw new PluginCliError(
              `Declared files overlap active ${runLabel(other)} ${other.id} on ${overlap.join(", ")}; finish or stop it before approving this plan.`,
              { code: "plan_file_conflict" },
            );
          }
        }
      }
      const location = boardLocationOfGoal(current);
      assertProtectedPathsAllowed(location, plan.protectedPaths);
      const protectedFiles = await snapshotProtectedFiles(location, plan.protectedPaths);
      const protectedBaseHead =
        plan.protectedPaths.length > 0 ? await protectedHeadAt(location) : null;
      const planVersion = expectedPlanVersion;
      const inputs = runPlanCards(plan);
      const groupName = runGroupName(current.objective, current.origin);
      let cards: GoalCardState[] = [];
      if (current.cards.length > 0) {
        // Promote the draft cards materialized at plan submission; never duplicate them.
        // The approved Run plan is authoritative: restore any manual edits made to the draft board cards.
        const drafts = current.cards;
        const expectedByKey = new Map(inputs.boardCards.map((card) => [card.key, card]));
        const idByKey = new Map(drafts.map((card) => [card.key, card.id]));
        const missingDraft = inputs.baseCards.find((card) => !idByKey.has(card.key));
        if (missingDraft !== undefined) {
          throw new PluginCliError(
            `Kanvas draft cards are missing task ${missingDraft.key} from this ${label}; re-plan before approving.`,
            { code: "board_draft_incomplete" },
          );
        }
        const planned = drafts.map((card) => {
          const expected = expectedByKey.get(card.key);
          if (expected === undefined) {
            throw new Error(
              `Kanvas draft card ${card.id} for task ${card.key} does not match the approved plan; re-plan before approving.`,
            );
          }
          const depIds = expected.deps.map((dep) => {
            const depId = idByKey.get(dep);
            if (depId === undefined) {
              throw new Error(
                `Kanvas draft card for dependency ${dep} of task ${card.key} is missing from ${location.path}; re-plan before approving.`,
              );
            }
            return depId;
          });
          return { card, expected, depIds };
        });
        await mutateGoalBoard(location, (board) => {
          const groups = Array.isArray(board.groups)
            ? (board.groups as Array<Record<string, unknown>>)
            : [];
          const group = groups.find(
            (item) =>
            normalizeRunGroupName(String(item.name ?? item.id)) === normalizeRunGroupName(groupName),
          );
          if (group === undefined) {
            throw new Error(
              `Kanvas draft group "${groupName}" is missing from ${location.path}; re-plan before approving.`,
            );
          }
          const groupId = String(group.id);
          for (const { card, expected, depIds } of planned) {
            const task = boardTaskObject(board, card.id);
            if (task === undefined) {
              throw new Error(
                `Kanvas draft card ${card.id} for task ${card.key} is missing from ${location.path}; re-plan before approving.`,
              );
            }
            task.title = expected.title;
            task.desc = expected.desc;
            task.group = groupId;
            task.deps = depIds;
            if (expected.kind.trim() === "") delete task.kind;
            else task.kind = expected.kind.trim();
            task.state = "todo";
            delete task.started;
            if (current.origin.kind === "board" && !inputs.baseCards.some((other) => other.deps.includes(card.key))) {
              task.yolo = true;
            } else {
              delete task.yolo;
            }
          }
        }, "human");
        cards = inputs.baseCards.map((card) => ({
          ...card,
          id: idByKey.get(card.key) as string,
        }));
      } else {
        const { board: existingBoard } = await readBoardAt(location);
        const existingGroups = Array.isArray(existingBoard.groups)
          ? (existingBoard.groups as Array<Record<string, unknown>>)
          : [];
        const existingGroup = existingGroups.find(
          (item) =>
            normalizeRunGroupName(String(item.name ?? item.id)) === normalizeRunGroupName(groupName),
        );
        const existingTasks = Array.isArray(existingBoard.tasks)
          ? (existingBoard.tasks as Array<Record<string, unknown>>)
          : [];
        const hasOrphanProposed =
          existingGroup !== undefined &&
          existingTasks.some(
            (task) =>
              String(task.group ?? "") === String(existingGroup.id) && String(task.state ?? "") === "proposed",
          );
        if (hasOrphanProposed) {
          throw new PluginCliError(
            `Kanvas already has proposed draft cards under "${groupName}" that are not recorded on this ${label}; re-plan before approving.`,
            { code: "board_draft_orphan" },
          );
        }
        let materializedIds: Record<string, string> = {};
        await mutateGoalBoard(location, (board) => {
          materializedIds = materializeCards(board, {
            groupName,
            yoloLeaves: current.origin.kind === "board",
            cards: inputs.boardCards,
          }).ids;
        }, "human");
        cards = inputs.baseCards.map((card) => ({
          ...card,
          id: materializedIds[card.key] as string,
        }));
      }
      current.packet = null;
      current.plan = plan;
      current.cards = cards;
      current.protectedFiles = protectedFiles;
      current.protectedBaseHead = protectedBaseHead;
      storeProtectedSnapshots(current.id, protectedFiles);
      const finalChecks =
        plan.finalChecks.length > 0
          ? plan.finalChecks
          : validFinalChecks(finalChecksFrom(current.doneWhen, plan.verifyDone));
      plan.finalChecks = finalChecks;
      current.finalChecks = finalChecks;
      current.planVersion = planVersion;
      current.approval = {
        planVersion,
        planGeneration: current.planGeneration,
        verdict: "approved",
        at: Date.now(),
        source: opts.source,
      };
      if (opts.autoFollowApproved !== undefined && (current.autoFollow ?? null) !== null) {
        (current.autoFollow as NonNullable<GoalRecord["autoFollow"]>).approved = opts.autoFollowApproved;
      }
      current.status = "running";
      current.error = null;
      current.plannerFeedback = null;
      current.currentWorkerThreadId = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    await captureGoalSyncBaseline(approved.id, "goal-start");
    requestKick(approved.projectId);
    await startNextQueuedGoal(approved.projectId);
    if (approved.origin.kind === "thread") {
      notifyGoalOrigin(approved, planApprovedMessage(approved, approved.cards.length), { kind: "progress" });
    }
    return requireRunById(approved.id);
  }

  async function approveGoal(projectId: string, planVersion?: string, planGeneration?: number): Promise<GoalRecord> {
    const current = requireGoal(projectId);
    return approveRunInternal(current.id, {
      source: "goal-dialog",
      ...(planVersion === undefined ? {} : { planVersion }),
      ...(planGeneration === undefined ? {} : { planGeneration }),
    });
  }

  async function requestGoalChanges(
    projectId: string,
    change: {
      comment?: string | undefined;
      annotations?: PlanReview["annotations"] | undefined;
      inputs?: GoalInputPatch | undefined;
    },
    expectedRunId?: string,
  ): Promise<GoalRecord> {
    const trimmed = (change.comment ?? "").trim();
    const annotations = change.annotations ?? [];
    if (trimmed.length > 4000) {
      throw new PluginCliError("General comment must be at most 4000 characters.", {
        code: "goal_invalid_argument",
      });
    }
    if (annotations.length > ANNOTATION_SERVER_LIMIT) {
      throw new PluginCliError(`At most ${ANNOTATION_SERVER_LIMIT} annotations are allowed.`, {
        code: "goal_invalid_argument",
      });
    }
    const hasFeedback = annotations.length > 0 || trimmed !== "";
    const hasInputsPatch = change.inputs !== undefined && Object.keys(change.inputs).length > 0;
    if (!hasFeedback && !hasInputsPatch) {
      throw new PluginCliError("Request changes needs annotations, a general comment, or edited inputs.", {
        code: "goal_invalid_argument",
      });
    }
    const result = await enqueue(async () => {
      const current = resolveGoalForMutation(projectId, expectedRunId);
      if (current.status !== "awaiting_approval") {
        throw new PluginCliError(`${runLabel(current)} is ${current.status}, not awaiting plan approval.`, {
          code: "goal_not_awaiting_approval",
        });
      }
      const beforeInputs = goalInputsFromView(current);
      let changedFields: string[] = [];
      if (hasInputsPatch) {
        const merged = mergeGoalInputs(beforeInputs, change.inputs ?? {});
        const invalid = validateGoalInputs(merged);
        if (invalid !== null) {
          throw new PluginCliError(invalid, { code: "goal_invalid_argument" });
        }
        const doneWhenProblem = invalidShellCommand("Final verification command", merged.doneWhen);
        if (doneWhenProblem !== null) {
          throw new PluginCliError(doneWhenProblem, { code: "goal_invalid_argument" });
        }
        const patch = diffGoalInputs(beforeInputs, merged);
        if (patch === null) {
          if (!hasFeedback) {
            throw new PluginCliError("No input changes were provided.", {
              code: "goal_invalid_argument",
            });
          }
        } else {
          changedFields = Object.keys(patch);
          current.objective = merged.objective;
          current.doneWhen = merged.doneWhen;
          current.limits = merged.limits;
          current.planInput = merged.planInput;
          current.attachments = merged.attachments;
        }
      }
      const feedbackParts: string[] = [];
      if (annotations.length > 0) {
        feedbackParts.push(`Annotations (quoted text -> requested change):\n${formatAnnotations(annotations)}`);
      }
      if (trimmed !== "") feedbackParts.push(trimmed);
      if (changedFields.length > 0) {
        feedbackParts.push(
          `The human updated the ${runLabel(current)} inputs (${changedFields.join(", ")}). Use the updated inputs and revise the previous plan accordingly instead of starting from scratch; do not drop requirements that are still stated.`,
        );
      }
      const feedback = feedbackParts.join("\n\n");
      const oldPlanner = current.plannerThreadId;
      await discardDraftPreview(current, "the plan was sent back for changes before approval.");
      current.previousPlanMarkdown = current.planMarkdown ?? current.previousPlanMarkdown ?? null;
      current.status = "planning";
      current.plannerThreadId = null;
      current.plannerFeedback = feedback;
      current.packet = null;
      current.planGeneration += 1;
      current.plan = null;
      current.planVersion = null;
      current.planMarkdown = null;
      current.approval = null;
      current.error = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return {
        goalId: current.id,
        projectId: current.projectId,
        oldPlanner,
        threadOrigin: current.origin.kind === "thread",
        planGeneration: current.planGeneration,
        feedback,
        inputsChanged: changedFields.length > 0,
      };
    });
    await captureGoalSyncBaseline(result.goalId, "replan");
    if (result.oldPlanner !== null) {
      const oldPlanner = result.oldPlanner;
      void bb.sdk.threads.stop({ threadId: oldPlanner }).catch((error: unknown) => {
        bb.log.warn(`old planner stop failed: ${errorText(error)}`);
      });
    }
    if (result.threadOrigin) {
      const changed = requireRunById(result.goalId);
      const summary =
        result.feedback.length > 420 ? `${result.feedback.slice(0, 420)}…` : result.feedback;
      const notice = [
        `Run ${changed.id}: the human requested changes${result.inputsChanged ? " and updated the Run inputs" : ""}.`,
        `Full feedback is in plannerFeedback, the previous plan in previousPlanMarkdown${result.inputsChanged ? ", and the updated inputs in planInput/attachments" : ""} from \`bb orchestrate run get ${changed.id} --json\`.`,
        `Re-plan and resubmit with planGeneration ${changed.planGeneration} via orchestrate_run_plan.`,
        "",
        `Feedback summary: ${summary}`,
      ].join("\n");
      notifyGoalOrigin(changed, notice);
      return changed;
    }
    await spawnGoalPlanner(result.goalId, result.projectId);
    return requireRunById(result.goalId);
  }

  async function resetGoalCardBoard(goal: GoalRecord, cardId: string): Promise<void> {
    await updateGoalBoard(goal, (board) => {
      const task = boardTaskObject(board, cardId);
      if (task === undefined) return;
      task.state = "todo";
      delete task.started;
    }, cardId);
  }

  async function pauseGoal(projectId: string, expectedRunId?: string): Promise<GoalRecord> {
    const threadToStop: { threadId: string | null } = { threadId: null };
    let barrierGoalId: string | null = null;
    let barrierKey: string | null = null;
    try {
      const paused = await enqueue(async () => {
        const current = resolveGoalForMutation(projectId, expectedRunId);
        if (current.status === "paused") return current;
        if (current.status !== "running") {
          throw new PluginCliError(`${runLabel(current)} is ${current.status}, not running.`, {
            code: "goal_not_running",
          });
        }
        barrierGoalId = current.id;
        const barrierMeta = syncMetaFor(current);
        barrierKey = beginSyncGuardMutation(
          syncGuardInstanceToken,
          current.id,
          barrierMeta.hostId,
          barrierMeta.cwd,
        );
        const card = current.cards.find((item) => item.status === "running");
        if (card !== undefined) {
          if (card.threadId !== null) threadToStop.threadId = card.threadId;
          card.status = "pending";
          card.threadId = null;
          card.pendingReview = null;
          clearReviewHandoffTimer(current.id, card.key);
          await resetGoalCardBoard(current, card.id);
        }
        current.currentWorkerThreadId = null;
        current.status = "paused";
        current.error = null;
        current.updatedAt = Date.now();
        await persistGoals();
        notifyGoalOrigin(current, `${runLabel(current)} ${current.id}: paused. Resume in the ${runLabel(current)} bar when ready.`);
        return current;
      });
      cancelVerification(paused.id);
      if (threadToStop.threadId !== null) {
        try {
          await bb.sdk.threads.stop({ threadId: threadToStop.threadId });
        } catch (error: unknown) {
          bb.log.warn(`goal pause stop failed: ${errorText(error)}`);
        }
      }
      await recordGoalSyncCompletion(paused.id, "goal-paused", { scheduleProject: false });
      scheduleProjectSync(paused.projectId);
      return paused;
    } finally {
      if (barrierGoalId !== null) {
        if (barrierKey !== null) endSyncGuardMutation(barrierKey, syncGuardInstanceToken);
        noteGoalSyncMutation(barrierGoalId);
      }
    }
  }

  async function protectedHeadAt(location: BoardLocation): Promise<string | null> {
    try {
      const result = await runHostCommand(location, "git rev-parse HEAD", 15_000);
      const head = result.exitCode === 0 ? result.output.trim() : "";
      return head === "" ? null : head;
    } catch {
      return null;
    }
  }

  async function refreshProtectedBaseline(goal: GoalRecord): Promise<void> {
    const paths = goal.plan?.protectedPaths ?? [];
    if (paths.length === 0) return;
    const sharedCheckout =
      goal.workspace === null ||
      goal.workspace === undefined ||
      ((goal.workspace.hostId ?? null) === (goal.location.hostId ?? null) &&
        goal.workspace.rootPath === goal.location.rootPath);
    if (!sharedCheckout) return;
    const location = boardLocationOfGoal(goal);
    const head = await protectedHeadAt(location);
    const otherGoalChanged = (): boolean => {
      const ownActivityAt = Math.max(
        goal.approval?.at ?? goal.createdAt,
        ...goal.cards.map((card) =>
          Math.max(
            card.verification?.at ?? 0,
            card.attemptsLog?.at(-1)?.at ?? 0,
            card.startedAt ?? 0,
          ),
        ),
      );
      return Object.values(goals).some(
        (other) =>
          other.id !== goal.id &&
          other.projectId === goal.projectId &&
          other.updatedAt > ownActivityAt,
      );
    };
    if (head !== null) {
      if (goal.protectedBaseHead === head) return;
      // Untracked files are checked by the guard; only a clean tracked baseline can be adopted.
      const untrackedFlag = goal.protectedBaseHead == null ? "" : " --untracked-files=no";
      const status = await runHostCommand(
        location,
        `git status --porcelain${untrackedFlag} -- ${paths.map(shellQuote).join(" ")}`,
        15_000,
      );
      if (status.exitCode !== 0 || status.output.trim() !== "") return;
      if (goal.protectedBaseHead !== null && goal.protectedBaseHead !== undefined) {
        const diff = await runHostCommand(
          location,
          `git diff --name-only ${shellQuote(goal.protectedBaseHead)} ${shellQuote(head)} -- ${paths.map(shellQuote).join(" ")}`,
          15_000,
        );
        if (diff.exitCode === 0 && diff.output.trim() === "") {
          goal.protectedBaseHead = head;
          return;
        }
      }
    } else if (!otherGoalChanged()) {
      return;
    }
    try {
      const protectedFiles = await snapshotProtectedFiles(location, paths);
      const baseline = goal.workspace?.protectedFiles ?? goal.protectedFiles;
      const previous = new Map(baseline.map((file) => [file.path, file.sha256]));
      const changed = protectedFiles
        .filter((file) => previous.get(file.path) !== file.sha256)
        .map((file) => file.path);
      const removed = [...previous.keys()].filter(
        (path) => !protectedFiles.some((file) => file.path === path),
      );
      const changedPaths = [...new Set([...changed, ...removed])];
      if (changedPaths.length > 0) {
        if (goal.workspace) {
          goal.workspace.protectedFiles = protectedFiles;
          storeWorkspaceProtectedSnapshots(goal.id, protectedFiles);
        } else {
          goal.protectedFiles = protectedFiles;
          storeProtectedSnapshots(goal.id, protectedFiles);
        }
        goal.baselineRefreshNotice = { at: Date.now(), paths: changedPaths };
      }
      if (head !== null) goal.protectedBaseHead = head;
    } catch (error) {
      bb.log.warn(`could not refresh protected baseline for ${goal.id}: ${errorText(error)}`);
    }
  }

  async function resumeGoal(projectId: string, expectedRunId?: string): Promise<GoalRecord> {
    const resumed = await enqueue(async () => {
      const current = resolveGoalForMutation(projectId, expectedRunId);
      if (current.status === "running") return current;
      if (current.status !== "paused") {
        throw new PluginCliError(`${runLabel(current)} is ${current.status}, not paused.`, {
          code: "goal_not_paused",
        });
      }
      for (const card of current.cards) {
        if (card.status === "pending" && card.pendingReview !== null && card.pendingReview !== undefined) {
          card.pendingReview = null;
          clearReviewHandoffTimer(current.id, card.key);
        }
      }
      await refreshProtectedBaseline(current);
      current.status = "running";
      current.error = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    await captureGoalSyncBaseline(resumed.id, "goal-start");
    cancelVerification(resumed.id);
    requestKick(projectId);
    return resumed;
  }

  async function stopGoal(projectId: string, expectedRunId?: string): Promise<GoalRecord> {
    const threadsToStop: string[] = [];
    let newlyStopped = false;
    let barrierGoalId: string | null = null;
    let barrierKey: string | null = null;
    try {
      const stopped = await enqueue(async () => {
        const current = resolveGoalForMutation(projectId, expectedRunId);
        if (current.status === "cancelled") return current;
        if (goalIsFinished(current.status)) {
          throw new PluginCliError(`${runLabel(current)} is already ${current.status}.`, {
            code: "goal_terminal",
          });
        }
        if (current.status === "awaiting_approval") {
          await discardDraftPreview(current, "the plan was cancelled by the human.");
        }
        barrierGoalId = current.id;
        const barrierMeta = syncMetaFor(current);
        barrierKey = beginSyncGuardMutation(
          syncGuardInstanceToken,
          current.id,
          barrierMeta.hostId,
          barrierMeta.cwd,
        );
        for (const card of current.cards) {
          if (card.status === "running" || card.status === "awaiting_review") {
            if (card.threadId !== null) threadsToStop.push(card.threadId);
            card.status = "pending";
            card.threadId = null;
            await resetGoalCardBoard(current, card.id);
          } else if (card.status === "blocked") {
            card.status = "pending";
            card.threadId = null;
          }
        }
        if (current.plannerThreadId !== null) threadsToStop.push(current.plannerThreadId);
        for (const fix of current.fixThreads ?? []) threadsToStop.push(fix.threadId);
        current.currentWorkerThreadId = null;
        current.plannerThreadId = null;
        current.status = "cancelled";
        current.error = "Stopped by the human.";
        current.updatedAt = Date.now();
        await persistGoals();
        newlyStopped = true;
        return current;
      });
      cancelVerification(stopped.id);
      await Promise.allSettled(
        threadsToStop.map(async (threadId) => {
          try {
            await bb.sdk.threads.stop({ threadId });
          } catch (error) {
            bb.log.warn(`goal stop failed: ${errorText(error)}`);
          }
        }),
      );
      await quiesceGoal(stopped.id);
      if (newlyStopped) {
        // Only touch the shared checkout after the workers are stopped.
        await enqueue(async () => {
          const current = goalById(stopped.id);
          if (current === undefined || current.git === undefined || current.git === null) return;
          await settleGoalGitCheckout(current, current.git);
          current.updatedAt = Date.now();
          await persistGoals();
        });
        const planning = boardGoalPlanningSession(stopped.id, projectId);
        if (planning !== null && (planning.status === "running" || planning.status === "waiting")) {
          void planningRunner.cancel(planning.id).catch((error: unknown) => {
            bb.log.warn(`goal planning cancel failed: ${errorText(error)}`);
          });
        }
        await recordGoalWorktreeNote(stopped.id);
        await releaseGoalWorkspace(stopped.id, "cancellation");
        await recordGoalSyncCompletion(stopped.id, "goal-stopped");
        scheduleProjectSync(projectId);
        const refreshed = goalById(stopped.id) ?? stopped;
        notifyGoalOrigin(refreshed, goalSummary(refreshed), { kind: "progress" });
        await startNextQueuedGoal(projectId);
        return refreshed;
      }
      scheduleProjectSync(projectId);
      return stopped;
    } finally {
      if (barrierGoalId !== null) {
        if (barrierKey !== null) endSyncGuardMutation(barrierKey, syncGuardInstanceToken);
        noteGoalSyncMutation(barrierGoalId);
      }
    }
  }

  // A human marking a blocked Run card Done on the Kanvas board accepts the fix: unblock that card
  // and let the runner resume. Final checks still decide whether the Run completes.
  async function reconcileBoardDoneCards(
    projectId: string,
    location: BoardLocation,
    board: Record<string, unknown>,
  ): Promise<boolean> {
    let kick = false;
    const rejected: GoalRecord[] = [];
    const acceptedCards: Array<{ goalId: string; cardKey: string }> = [];
    const judgedReverts: Array<{
      cardId: string;
      task: Record<string, unknown>;
      note: string;
    }> = [];
    await enqueue(async () => {
      for (const current of projectActiveGoals(projectId)) {
        if (current.location.rootPath !== location.rootPath || current.location.path !== location.path) continue;
        let touched = false;
        for (const card of current.cards) {
          const task = boardTaskObject(board, card.id);
          if (task === undefined) continue;
          if (card.status === "blocked") {
            if (task.state !== "done") continue;
            card.status = "green";
            card.threadId = null;
            card.lastError = null;
            const evidence = "Accepted by human: marked Done on the Kanvas board.";
            card.evidence = card.evidence === null ? evidence : `${card.evidence}\n${evidence}`;
            acceptedCards.push({ goalId: current.id, cardKey: card.key });
            touched = true;
            await recordFeedEntry(current, card, "");
            continue;
          }
          if (card.status !== "awaiting_review") continue;
          if (task.state === "done") {
            const judged = current.plan === null ? [] : judgedCriteria(current.plan, card.key);
            if (card.proof === "judged" || judged.length > 0) {
              // Fail closed: judged criteria need a cited Accept. Revert the board Done below and
              // leave the Goal awaiting review until the human supplies a citation.
              judgedReverts.push({
                cardId: card.id,
                task,
                note: `Marked done without a citation: judged criteria need a cited Accept in the ${runLabel(current)} bar (or run_accept / bb orchestrate goal-accept --comment "..."). The card was returned to review.`,
              });
              continue;
            }
            const evidence = "Accepted by human: marked Done on the Kanvas board.";
            card.status = "green";
            card.threadId = null;
            card.lastError = null;
            card.evidence = card.evidence === null ? evidence : `${card.evidence}\n${evidence}`;
            acceptedCards.push({ goalId: current.id, cardKey: card.key });
            current.currentWorkerThreadId = null;
            await recordFeedEntry(current, card, "");
            if (current.status === "awaiting_review") {
              current.status = "running";
              current.error = null;
            }
            kick = true;
            touched = true;
            continue;
          }
          if (task.state === "todo") {
            const notes = Array.isArray(task.notes) ? (task.notes as Array<Record<string, unknown>>) : [];
            const sentBack = [...notes]
              .reverse()
              .find((note) => typeof note.text === "string" && /^Sent back:\s*/i.test(note.text));
            if (sentBack === undefined) continue;
            const feedback = String(sentBack.text).replace(/^Sent back:\s*/i, "").trim();
            appendAttemptLog(card, "rejected", 0, feedback);
            await recordRejection(card);
            card.status = "blocked";
            card.threadId = null;
            card.lastError = `Rejected at review${feedback === "" ? "" : `: ${feedback}`}`;
            current.status = "blocked";
            current.error = `Task ${card.id} was rejected at review${feedback === "" ? "" : `: ${feedback}`}`;
            rejected.push(current);
            touched = true;
          }
        }
        if (!touched) continue;
        const stillBlocked = current.cards.some((card) => card.status === "blocked");
        if (!stillBlocked && current.status === "blocked") {
          current.status = "running";
          current.error = null;
          kick = true;
        } else if (current.status === "running") {
          kick = true;
        }
        current.updatedAt = Date.now();
        await persistGoals();
      }
    });
    for (const accepted of acceptedCards) {
      await recordGoalSyncCompletion(accepted.goalId, "worker-complete", { scheduleProject: false });
      await commitGoalCardGit(accepted.goalId, accepted.cardKey);
      await captureGoalSyncBaseline(accepted.goalId, "merge");
    }
    for (const item of rejected) {
      await recordGoalWorktreeNote(item.id);
      scheduleProjectSync(item.projectId);
    }
    if (kick) requestKick(projectId);
    if (judgedReverts.length > 0) {
      for (const revert of judgedReverts) {
        revert.task.state = "review";
        delete revert.task.started;
        const notes = Array.isArray(revert.task.notes)
          ? (revert.task.notes as Array<Record<string, unknown>>)
          : [];
        if (!notes.some((note) => typeof note.text === "string" && /^Marked done without a citation:/.test(note.text))) {
          addBoardTaskNote(revert.task, revert.note);
        }
      }
      try {
        await mutateGoalBoard(location, (board) => {
          for (const revert of judgedReverts) {
            const fresh = boardTaskObject(board, revert.cardId);
            if (fresh === undefined || fresh.state !== "done") continue;
            fresh.state = "review";
            delete fresh.started;
            addBoardTaskNote(fresh, revert.note);
          }
        });
      } catch (error) {
        bb.log.warn(`could not revert uncited judged Done card on the board: ${errorText(error)}`);
      }
    }
    for (const goal of rejected) {
      notifyGoalOrigin(
        goal,
        `${runLabel(goal)} ${goal.id}: a card was sent back from review and blocked. Retry blocked in the ${runLabel(goal)} bar.`,
      );
      scheduleFollowUpDiscovery(goal);
    }
    return judgedReverts.length > 0;
  }

  // A human clicking Start on the Kanvas board writes state=doing + started.by=human. That is an
  // execution request: adopt it into a real worker thread instead of leaving a doing card with no run.
  async function reconcileBoardDoingCards(
    projectId: string,
    location: BoardLocation,
    board: Record<string, unknown>,
  ): Promise<{ started: number; reverted: number }> {
    const owned = new Map<string, { goal: GoalRecord; worker: string | null }>();
    for (const goal of projectActiveGoals(projectId)) {
      for (const card of goal.cards) {
        const worker = card.workerThreadId ?? card.threadId ?? null;
        owned.set(card.id.toUpperCase(), { goal, worker });
      }
    }
    const revertToTodo = async (taskId: string, note: string): Promise<boolean> => {
      let reverted = false;
      try {
        await mutateGoalBoard(location, (fresh) => {
          const freshTask = boardTaskObject(fresh, taskId);
          if (freshTask === undefined || freshTask.state !== "doing") return;
          const current = freshTask.started;
          if (
            current === null ||
            typeof current !== "object" ||
            Array.isArray(current) ||
            (current as Record<string, unknown>).by !== "human"
          ) {
            return;
          }
          freshTask.state = "todo";
          delete freshTask.started;
          addBoardTaskNote(freshTask, note);
          reverted = true;
        });
      } catch (error) {
        bb.log.warn(`could not revert card ${taskId} to todo: ${errorText(error)}`);
      }
      return reverted;
    };
    const candidates = boardTasks(board).filter((task) => {
      if (task.state !== "doing") return false;
      const raw = boardTaskObject(board, task.id);
      const started = raw?.started;
      if (started === null || typeof started !== "object" || Array.isArray(started)) return false;
      if ((started as Record<string, unknown>).by !== "human") return false;
      const threadId = (started as Record<string, unknown>).threadId;
      if (typeof threadId === "string" && threadId !== "") return false;
      return !startingCardWorkers.has(cardClaimKey(location, task.id));
    });
    let started = 0;
    let reverted = 0;
    for (const task of candidates) {
      const key = cardClaimKey(location, task.id);
      if (startingCardWorkers.has(key)) continue;
      const existing = spawnedCards.get(key);
      if (existing !== undefined) {
        let busy = false;
        try {
          const thread = await bb.sdk.threads.get({ threadId: existing.threadId });
          busy = !threadWasArchived(thread) && threadOccupied(thread as { status: string });
        } catch {
          // Missing thread: the claim is stale and can be replaced.
        }
        if (busy) continue;
        spawnedCards.delete(key);
        await persistSpawnedCards();
      }
      const owner = owned.get(task.id.toUpperCase());
      if (owner !== undefined) {
        if (owner.worker === null) {
          const changed = await revertToTodo(
            task.id,
            `Belongs to active ${runLabel(owner.goal)} ${owner.goal.id}; start it from that run instead of the board. Returned to todo.`,
          );
          if (changed) reverted += 1;
        }
        continue;
      }
      try {
        const unmet = kanvasUnmetDeps(board, task);
        if (unmet.length > 0) {
          throw new Error(`blocked by unfinished dependencies (${unmet.join(", ")})`);
        }
        await spawnKanvasCardWorker({ task, location, projectId, claimBoard: false });
        started += 1;
      } catch (error) {
        if (spawnedCards.has(key) || startingCardWorkers.has(key)) continue;
        const message = errorText(error);
        bb.log.warn(`could not start Kanvas card ${task.id} from the board: ${message}`);
        const changed = await revertToTodo(
          task.id,
          `Could not start a worker for this card: ${message} Returned to todo.`,
        );
        if (changed) reverted += 1;
      }
    }
    return { started, reverted };
  }

  async function pruneSpawnedCardClaims(): Promise<void> {
    const staleKeys: string[] = [];
    for (const [key, claim] of [...spawnedCards.entries()]) {
      let thread: unknown = null;
      let missing = false;
      try {
        thread = await bb.sdk.threads.get({ threadId: claim.threadId });
      } catch (error) {
        if (!/does not exist|not found|404/i.test(errorText(error))) continue;
        missing = true;
      }
      const archived = missing || threadWasArchived(thread);
      let taskState: string | undefined;
      try {
        const { board } = await readBoardAt(claim.location);
        const task = boardTaskObject(board, claim.cardId);
        if (typeof task?.state === "string") taskState = task.state;
      } catch {
        // A missing board cannot keep a worker claim alive.
      }
      const status = (thread as ThreadLike | null)?.status;
      const startingTodo =
        !archived && taskState === "todo" && (status === "active" || status === "starting");
      if (!archived && (taskState === "doing" || startingTodo)) continue;
      let cleared = false;
      try {
        await mutateGoalBoard(claim.location, (fresh) => {
          const freshTask = boardTaskObject(fresh, claim.cardId);
          if (freshTask === undefined) {
            cleared = true;
            return;
          }
          const current = freshTask.started;
          const startedObj =
            current !== null && typeof current === "object" && !Array.isArray(current)
              ? (current as Record<string, unknown>)
              : null;
          if (freshTask.state === "doing" && kanvasTaskOpenQuestion(freshTask)) {
            if (startedObj?.threadId === claim.threadId) delete freshTask.started;
            cleared = true;
            return;
          }
          if (freshTask.state === "doing") {
            freshTask.state = "todo";
            delete freshTask.started;
            addBoardTaskNote(
              freshTask,
              `Worker thread ${claim.threadId} is no longer available; returned to todo.`,
            );
          } else if (startedObj?.threadId === claim.threadId) {
            delete freshTask.started;
          }
          cleared = true;
        });
      } catch (error) {
        bb.log.warn(`could not clear stale card claim for ${claim.cardId}: ${errorText(error)}`);
      }
      if (cleared) staleKeys.push(key);
    }
    if (staleKeys.length > 0) {
      for (const key of staleKeys) spawnedCards.delete(key);
      await persistSpawnedCards();
    }
  }

  async function reconcileManualDoingCards(): Promise<void> {
    const projects = await bb.sdk.projects.list({ includePersonal: false });
    let started = 0;
    let reverted = 0;
    for (const project of projects) {
      try {
        const location = await boardLocation(project.id);
        const { board } = await readBoardAt(location);
        const result = await reconcileBoardDoingCards(project.id, location, board);
        started += result.started;
        reverted += result.reverted;
      } catch {
        // Projects without a readable board have nothing to start.
      }
    }
    if (started > 0 || reverted > 0) {
      bb.log.info(
        `Kanvas board start reconcile: ${started} worker(s) started, ${reverted} card(s) returned to todo`,
      );
    }
  }

  async function retryBlockedGoal(projectId: string, expectedRunId?: string): Promise<GoalRecord> {
    const cfg = await getConfig();
    const retried = await enqueue(async () => {
      const current = resolveGoalForMutation(projectId, expectedRunId);
      if (current.status !== "blocked") {
        throw new PluginCliError(`${runLabel(current)} is ${current.status}, not blocked.`, {
          code: "goal_not_blocked",
          ...(current.status === "cancelled"
            ? {
                hint: "This Goal was stopped. Start a new Goal or adopt the remaining Kanvas cards with `bb orchestrate chain-adopt --card <id>`.",
              }
            : {}),
        });
      }
      for (const card of current.cards) {
        if (card.status !== "blocked") continue;
        if (isEscalationWait(card.lastError)) {
          // Escalated cards carry the answer the human/coordinator wrote on the Kanvas card into the retry brief.
          const resolved = await readBoardAt(boardLocationOfGoal(current))
            .then((read) => escalationAnswerFromNotes(boardTaskObject(read.board, card.id)?.notes))
            .catch(() => null);
          if (resolved !== null && resolved.answer !== "") {
            card.lastError = `Escalation answered on the card:\n${resolved.question}\n\nAnswer: ${resolved.answer}`;
          }
        }
        card.status = "pending";
        card.attempts = 0;
        card.threadId = null;
        card.evidence = null;
        const history = card.reviewHistory ?? [];
        const lastReview = card.review ?? (history.length > 0 ? history[history.length - 1] : null);
        const budget = retryReviewBudget({
          lastError: card.lastError,
          priorRounds: card.reviewRounds ?? 0,
          roundCap: cfg.reviewRoundCap ?? 2,
          lastReview,
        });
        if (budget.localized) {
          // Resume at the localized confirmation round instead of paying for a fresh full review.
          card.review = lastReview;
          card.reviewRounds = budget.reviewRounds;
        } else {
          // A human retry after a normal failure starts a fresh review-round budget.
          card.review = null;
          card.reviewRounds = 0;
          card.reasoningEscalations = [];
        }
        card.attemptsLog = [];
        card.teamEscalations = [];
        card.assignment = null;
        card.startedAt = null;
        card.durationMs = null;
        await resetGoalCardBoard(current, card.id);
      }
      if (isAdoptedChainDefaultDoneWhen(current.doneWhen)) current.doneWhen = "";
      current.planMarkdown = cleanLegacyAdoptedChainMarkdown(current.planMarkdown);
      current.finalChecks = current.finalChecks.filter((command) => !isAdoptedChainDefaultDoneWhen(command));
      if (current.plan !== null) {
        current.plan.finalChecks = current.plan.finalChecks.filter(
          (command) => !isAdoptedChainDefaultDoneWhen(command),
        );
      }
      await refreshProtectedBaseline(current);
      current.status = "running";
      current.error = null;
      current.blockedKind = null;
      current.currentWorkerThreadId = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    await captureGoalSyncBaseline(retried.id, "goal-start");
    requestKick(projectId);
    return retried;
  }

  async function requestFixWorker(
    runId: string,
    instruction?: string,
  ): Promise<{ run: GoalRecord; threadId: string }> {
    const current = requireRunById(runId);
    if (current.status !== "blocked") {
      throw new PluginCliError(`${runLabel(current)} is ${current.status}, not blocked.`, {
        code: "goal_not_blocked",
      });
    }
    const attempts = current.finalCheckAttempts ?? [];
    const lastFailure = [...attempts].reverse().find((attempt) => !attempt.ok) ?? null;
    const location = workspaceLocationOfGoal(current);
    const blockedCard = current.cards.find((card) => card.status === "blocked") ?? null;
    const blockedKind =
      current.blockedKind ??
      (blockedCard !== null
        ? "card"
        : current.cards.every((card) => card.status === "green")
          ? "final_check"
          : "unreachable");
    const parts = [
      `Goal: ${current.objective}`,
      current.doneWhen.trim() === "" || isAdoptedChainDefaultDoneWhen(current.doneWhen)
        ? ""
        : `Final verification command: ${current.doneWhen}`,
      blockedCard !== null
        ? `Blocked card ${blockedCard.id} (${blockedCard.title}): ${blockedCard.lastError ?? "verification failed"}`
        : blockedKind === "unreachable"
          ? "The Goal is blocked: unresolved card dependencies."
          : `The Goal's final verification failed (${blockedKind}).`,
      lastFailure?.command ? `Failing command: ${lastFailure.command}` : "",
      lastFailure?.location ? `Failure location: ${lastFailure.location}` : "",
      lastFailure?.summary ? `Failure summary: ${lastFailure.summary}` : "",
      lastFailure?.output ? `Failure output:\n${tailText(lastFailure.output, 6000)}` : "",
      instruction !== undefined && instruction.trim() !== ""
        ? `Human instructions: ${instruction.trim()}`
        : "",
      "Fix the failing check in the repository without reverting completed work. Do not edit protected files against their baseline. When you finish, reply with a short summary of what changed; the human will run the final check again from the run's state line.",
    ].filter((part) => part !== "");
    const thread = await trackGoalSpawn(
      current.id,
      (async () => {
        const spawned = await spawnRole({
          stage: "worker",
          projectId: current.projectId,
          parentThreadId: null,
          prompt: parts.join("\n\n"),
          title: `Fix final check: ${goalShort(current.objective, 48)}`,
          extraMetadata: { orchestrateGoalId: current.id, orchestrateFixFor: current.id },
          watchdog: false,
          allowInheritFallback: true,
          location,
          ...(current.workspace ? { environmentId: current.workspace.environmentId } : {}),
        });
        const accepted = await enqueue(async () => {
          const latest = goalById(runId);
          if (latest === undefined || latest.status !== "blocked") return false;
          latest.fixThreads = [...(latest.fixThreads ?? []), { threadId: spawned.threadId, at: Date.now() }].slice(-5);
          latest.updatedAt = Date.now();
          await persistGoals();
          return true;
        });
        if (!accepted) await bb.sdk.threads.stop({ threadId: spawned.threadId }).catch(() => {});
        return spawned;
      })(),
    );
    return { run: goalById(runId) ?? current, threadId: thread.threadId };
  }

  async function clearGoal(projectId: string, expectedRunId?: string): Promise<boolean> {
    const cleared = await enqueue(async () => {
      const current =
        expectedRunId !== undefined
          ? requireRunById(expectedRunId)
          : latestGoal(projectId);
      if (current === undefined) return false;
      if (expectedRunId !== undefined && current.projectId !== projectId) {
        throw new PluginCliError(`Run ${expectedRunId} does not belong to project ${projectId}.`, {
          code: "run_not_found",
        });
      }
      if (current.status === "queued") {
        delete goals[current.id];
        await pruneGoalSyncRecord(current.id);
        storeProtectedSnapshots(current.id, []);
        storeWorkspaceProtectedSnapshots(current.id, []);
        await persistGoals();
        return true;
      }
      if (!goalIsFinished(current.status)) {
        const isRun = expectedRunId !== undefined;
        throw new PluginCliError(
          `${runLabel(current)} is ${current.status}; stop it before clearing.`,
          { code: isRun ? "run_active" : "goal_active" },
        );
      }
      if (current.workspace) {
        await releaseGoalWorkspace(current.id, "clear");
        const afterCleanup = goalById(current.id);
        if (afterCleanup?.workspace) {
          throw new PluginCliError(
            `Worktree has work to preserve before clearing. ${afterCleanup.worktreeNote ?? "Clean or commit the workspace first."}`,
            { code: "goal_workspace_dirty" },
          );
        }
      }
      const supersededError = await markRunCardsSuperseded(
        current,
        `this ${runLabel(current)} was cleared; kept for history only.`,
      );
      if (supersededError !== null) {
        throw new PluginCliError(supersededError, { code: "board_sync_failed" });
      }
      delete goals[current.id];
      await pruneGoalSyncRecord(current.id);
      storeProtectedSnapshots(current.id, []);
      storeWorkspaceProtectedSnapshots(current.id, []);
      await persistGoals();
      return true;
    });
    if (cleared) await startNextQueuedGoal(projectId);
    return cleared;
  }

  // ---- Chain adoption, Goals history and archive --------------------------

  function cardCriteriaJudged(goal: GoalRecord, card: GoalCardState): boolean {
    if (card.proof === "judged") return true;
    const criteria = new Map((goal.plan?.criteria ?? []).map((item) => [item.id, item]));
    return (card.criteriaIds ?? []).some((id) => {
      const criterion = criteria.get(id);
      return (
        criterion !== undefined &&
        (criterion.command === undefined || criterion.command.trim() === "")
      );
    });
  }

  /** The non-terminal Goal card awaiting review for this board card, if any. */
  function awaitingReviewOwner(
    projectId: string,
    cardId: string,
  ): { goal: GoalRecord; card: GoalCardState } | null {
    const wanted = cardId.trim().toUpperCase();
    for (const goal of Object.values(goals)) {
      if (goal.projectId !== projectId || goalIsTerminal(goal.status)) continue;
      const card = goal.cards.find(
        (item) => item.id.toUpperCase() === wanted && item.status === "awaiting_review",
      );
      if (card !== undefined) return { goal, card };
    }
    return null;
  }

  function activeCardWorkerIds(location: BoardLocation): Set<string> {
    const prefix = `${location.hostId ?? ""}|${location.path}:`;
    const ids = new Set<string>();
    for (const key of spawnedCards.keys()) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length).trim().toUpperCase());
    }
    return ids;
  }

  function activeGoalChainConflict(projectId: string, ids: Set<string>): string | null {
    for (const goal of Object.values(goals)) {
      if (goal.projectId !== projectId || goalIsTerminal(goal.status)) continue;
      const overlap = goal.cards
        .filter((card) => ids.has(card.id.toUpperCase()))
        .map((card) => card.id);
      if (overlap.length > 0) {
        return `Kanvas chain conflicts with active ${runLabel(goal)} ${goal.id} (${goal.status}), which already owns ${overlap.join(", ")}. Finish or stop it first.`;
      }
    }
    return null;
  }

  function chainPreviewFor(
    projectId: string,
    location: BoardLocation,
    board: Record<string, unknown>,
    taskIds: string[],
  ): KanvasChainPlan {
    const plan = planKanvasChain(board, taskIds, {
      activeCardIds: activeCardWorkerIds(location),
    });
    const ids = new Set<string>([
      ...taskIds.map((id) => String(id).trim().toUpperCase()),
      ...plan.cards.map((card) => card.id.toUpperCase()),
    ]);
    const conflict = activeGoalChainConflict(projectId, ids);
    if (conflict === null) return plan;
    return {
      ...plan,
      ok: false,
      issues: [...plan.issues, { code: "chain_conflict", message: conflict }],
    };
  }

  function chainObjective(chain: KanvasChainPlan): string {
    const [first, ...rest] = chain.cards;
    const head = first === undefined ? "Kanvas chain" : `${first.id}: ${first.title}`;
    const suffix = rest.length === 0 ? "" : ` (+${rest.length} card${rest.length === 1 ? "" : "s"})`;
    return `Kanvas chain: ${head}${suffix}`.slice(0, GOAL_OBJECTIVE_MAX).trim();
  }

  function chainIssuesMessage(chain: KanvasChainPlan): string {
    return chain.issues.map((item) => item.message).join(" ");
  }

  async function adoptKanvasChain(args: {
    projectId: string;
    taskIds: string[];
    finalCheck?: string;
    limits?: string;
    startMode?: GoalStartMode;
    planningMode?: PlanningMode;
  }): Promise<GoalRecord> {
    const finalCheck = (args.finalCheck ?? "").trim();
    if (finalCheck.length > GOAL_DONE_WHEN_MAX) {
      throw new PluginCliError(
        `Final verification command must be at most ${GOAL_DONE_WHEN_MAX} characters.`,
        { code: "goal_invalid_argument" },
      );
    }
    const finalCheckProblem = invalidShellCommand("Final verification command", finalCheck);
    if (finalCheckProblem !== null) {
      throw new PluginCliError(finalCheckProblem, { code: "goal_invalid_argument" });
    }
    const limits = (args.limits ?? "").trim();
    if (limits.length > GOAL_LIMITS_MAX) {
      throw new PluginCliError(`Constraints / non-goals must be at most ${GOAL_LIMITS_MAX} characters.`, {
        code: "goal_invalid_argument",
      });
    }
    const startMode = args.startMode ?? "queue";
    const definitionOfDone = (await sharedDefinitionOfDone()).text;
    const created = await enqueue(async () => {
      const location = await boardLocation(args.projectId);
      const { board } = await readBoardAt(location);
      const requested = new Set(
        args.taskIds.map((id) => String(id).trim().toUpperCase()).filter((id) => id !== ""),
      );
      const rootConflict = activeGoalChainConflict(args.projectId, requested);
      if (rootConflict !== null) {
        throw new PluginCliError(rootConflict, { code: "chain_conflict" });
      }
      const chain = planKanvasChain(board, args.taskIds, {
        activeCardIds: activeCardWorkerIds(location),
      });
      if (!chain.ok) {
        throw new PluginCliError(`Kanvas chain cannot be adopted: ${chainIssuesMessage(chain)}`, {
          code: chain.issues[0]?.code ?? "chain_invalid",
        });
      }
      const chainConflictText = activeGoalChainConflict(
        args.projectId,
        new Set(chain.cards.map((card) => card.id.toUpperCase())),
      );
      if (chainConflictText !== null) {
        throw new PluginCliError(chainConflictText, { code: "chain_conflict" });
      }
      const objective = chainObjective(chain);
      const doneWhen = finalCheck;
      const planningMode =
        args.planningMode ??
        (await resolvePlanningModeFor(
          "board",
          objective,
          planningModeSignals("board", "full", "supervised", "", []),
          args.projectId,
        ));
      const plan = normalizeRunPlan(
        {
          planGeneration: 1,
          tasks: chain.cards.map((card) => ({
            id: card.id,
            title: card.title,
            description: card.desc.trim() === "" ? card.title : card.desc.trim(),
            files: [],
            constraints: "",
            criteriaIds: [`c-${card.id}`],
            ui: false,
            kind: "",
            deps: card.chainDeps,
            protectedPaths: [],
          })),
          criteria: chain.cards.map((card) => ({
            id: `c-${card.id}`,
            criterion: card.title,
            verify: "human accepts this adopted Kanvas card with a citation (no shell command configured)",
          })),
          protectedPaths: [],
          assumptions: ["Adopted existing Kanvas cards; no planner rewrote titles, descriptions, deps or groups."],
          risks: [
            "Adopted cards have no shell commands: workers self-check each card and the Goal stops once for human result acceptance; the optional final check is the only shell verification.",
          ],
          notes: `Adopted Kanvas chain rooted at ${chain.roots.join(", ")}. ${ADOPTED_CHAIN_DEFAULT_DONE_WHEN}.`,
          verifyDone: [],
          finalChecks: finalCheck === "" ? [] : [finalCheck],
        },
        { planGeneration: 1 },
      );
      const planVersion = planVersionOf(plan.tasks);
      const planMarkdown = buildRunPlanMarkdown({
        objective,
        doneWhen,
        limits,
        definitionOfDone,
        plan,
        reviewPolicy: "commands-only",
        label: "Goal",
        projectRules: projectRulesFor(args.projectId),
      });
      const inputs = runPlanCards(plan);
      const cards: GoalCardState[] = inputs.baseCards.map((card) => ({ ...card, id: card.key }));
      const candidateWorkspaceKey = workspaceKey(location);
      const queued =
        startMode === "queue" &&
        (setupInProgress(args.projectId) ||
          queuedGoals(args.projectId).some((goal) => goalCheckoutKey(goal) === candidateWorkspaceKey));
      const now = Date.now();
      const record: GoalRecord = {
        id: `goal-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        projectId: args.projectId,
        location: goalLocationOf(location),
        objective,
        doneWhen,
        limits,
        planInput: "",
        attachments: [],
        definitionOfDone,
        status: queued ? "queued" : "running",
        startMode,
        error: null,
        blockedKind: null,
        finalCheckAttempts: [],
        baselineRefreshNotice: null,
        fixThreads: [],
        acceptance: null,
        acceptanceHistory: [],
        createdAt: now,
        updatedAt: now,
        originThreadId: null,
        plannerThreadId: null,
        plannerFeedback: null,
        packet: null,
        planMarkdown,
        cards,
        protectedFiles: [],
        finalChecks: plan.finalChecks,
        verificationCache: [],
        currentWorkerThreadId: null,
        origin: { kind: "board" },
        reviewPolicy: "commands-only",
        lane: "full",
        autonomy: "supervised",
        planningMode,
        planGeneration: 1,
        plan,
        planVersion,
        approval: {
          planVersion,
          planGeneration: 1,
          verdict: "approved",
          at: now,
          source: "chain-adoption",
        },
        provenance: { config: { source: "human-chosen" } },
        boardError: null,
        adoptedChain: { roots: chain.roots, cards: chain.cards.map((card) => card.id) },
      };
      goals[record.id] = record;
      await persistGoals();
      return record;
    });
    await captureGoalSyncBaseline(created.id, created.status === "running" ? "goal-start" : "scope-created");
    if (created.status === "running") requestKick(created.projectId);
    else {
      void startNextQueuedGoal(created.projectId).catch((error: unknown) => {
        bb.log.warn(`queued chain goal start failed: ${errorText(error)}`);
      });
    }
    return created;
  }

  type ArchivedCardSummary = {
    archivedId: string;
    cardId: string;
    title: string;
    state: string;
    group: string | null;
    archivedAt: number;
    goalId: string | null;
    projectId: string;
  };

  function insertArchivedCardRow(args: {
    archivedId: string;
    projectId: string;
    boardPath: string;
    goalId: string | null;
    cardId: string;
    payload: string;
    archivedAt: number;
  }): void {
    stateDb()
      .prepare(
        "INSERT INTO archive_cards (archived_id, project_id, board_path, goal_id, card_id, payload, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(archived_id) DO UPDATE SET payload = excluded.payload, archived_at = excluded.archived_at",
      )
      .run(
        args.archivedId,
        args.projectId,
        args.boardPath,
        args.goalId,
        args.cardId,
        args.payload,
        args.archivedAt,
      );
  }

  /** Remove done cards from a board and store their full payloads; rejects non-done cards unless skipNonDone. */
  async function archiveCardsAt(
    projectId: string,
    location: BoardLocation,
    cardIds: string[],
    goalId: string | null,
    skipNonDone = false,
  ): Promise<number> {
    const archivedAt = Date.now();
    let inserted: string[] = [];
    try {
      await mutateGoalBoard(location, (board) => {
        const targets: Record<string, unknown>[] = [];
        for (const raw of cardIds) {
          const task = boardTaskObject(board, raw);
          if (task === undefined) {
            if (goalId !== null) continue; // Goal cards already gone from the board are fine.
            throw new PluginCliError(`Kanvas card ${raw} was not found in ${location.path}.`, {
              code: "card_not_found",
            });
          }
          const state = String(task.state ?? "unknown");
          if (state !== "done") {
            if (skipNonDone) continue;
            throw new PluginCliError(
              `Kanvas card ${String(task.id ?? raw)} is ${state}, not done — only done cards can be archived.`,
              { code: "card_not_done" },
            );
          }
          targets.push(task);
        }
        inserted = [];
        const targetIds = new Set(targets.map((task) => String(task.id ?? "").toUpperCase()));
        for (const task of targets) {
          const cardId = String(task.id ?? "");
          const archivedId = `arc-${archivedAt.toString(36)}-${cardId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
          insertArchivedCardRow({
            archivedId,
            projectId,
            boardPath: location.path,
            goalId,
            cardId,
            payload: JSON.stringify(task),
            archivedAt,
          });
          inserted.push(archivedId);
        }
        const tasks = Array.isArray(board.tasks) ? (board.tasks as Array<Record<string, unknown>>) : [];
        // Archived cards are all done; drop them from remaining deps so dependents stay runnable.
        for (const task of tasks) {
          if (targetIds.has(String(task.id ?? "").toUpperCase())) continue;
          if (!Array.isArray(task.deps)) continue;
          const removed = (task.deps as unknown[])
            .map((dep) => String(dep))
            .filter((dep) => targetIds.has(dep.toUpperCase()));
          if (removed.length === 0) continue;
          task.deps = (task.deps as unknown[]).filter(
            (dep) => !targetIds.has(String(dep).toUpperCase()),
          );
          addBoardTaskNote(
            task,
            `Archived completed dependency ${removed.join(", ")} (treated as satisfied).`,
          );
          const dependentId = String(task.id ?? "");
          const deleteDepRow = stateDb().prepare(
            "DELETE FROM archive_deps WHERE project_id = ? AND archived_card_id = ? AND dependent_card_id = ?",
          );
          const insertDepRow = stateDb().prepare(
            "INSERT OR REPLACE INTO archive_deps (project_id, archived_card_id, dependent_card_id, archived_at) VALUES (?, ?, ?, ?)",
          );
          for (const dep of removed) {
            deleteDepRow.run(projectId, dep, dependentId);
            insertDepRow.run(projectId, dep, dependentId, archivedAt);
          }
        }
        board.tasks = tasks.filter(
          (task) => !targetIds.has(String(task.id ?? "").toUpperCase()),
        );
      });
      if (inserted.length > 0) bb.realtime.publish(CHANGED, { at: Date.now() });
      return inserted.length;
    } catch (error) {
      for (const archivedId of inserted) {
        stateDb().prepare("DELETE FROM archive_cards WHERE archived_id = ?").run(archivedId);
      }
      const cleanupDeps = stateDb().prepare(
        "DELETE FROM archive_deps WHERE project_id = ? AND archived_card_id = ?",
      );
      for (const id of cardIds) cleanupDeps.run(projectId, id);
      throw error;
    }
  }

  async function restoreArchivedDeps(
    projectId: string,
    restoredCardIds: string[],
    location: BoardLocation,
  ): Promise<number> {
    const restored = new Set(restoredCardIds.map((id) => id.toUpperCase()));
    if (restored.size === 0) return 0;
    const rows = stateDb()
      .prepare("SELECT archived_card_id, dependent_card_id FROM archive_deps WHERE project_id = ?")
      .all(projectId) as Array<{ archived_card_id: string; dependent_card_id: string }>;
    const relevant = rows.filter(
      (row) =>
        restored.has(row.archived_card_id.toUpperCase()) ||
        restored.has(row.dependent_card_id.toUpperCase()),
    );
    if (relevant.length === 0) return 0;
    let restoredEdges: Array<{ archived_card_id: string; dependent_card_id: string }> = [];
    await mutateGoalBoard(location, (board) => {
      restoredEdges = [];
      for (const row of relevant) {
        const dependency = boardTaskObject(board, row.archived_card_id);
        const dependent = boardTaskObject(board, row.dependent_card_id);
        if (dependency === undefined || dependent === undefined) continue;
        const depId = String(dependency.id ?? row.archived_card_id);
        const currentDeps = Array.isArray(dependent.deps) ? (dependent.deps as unknown[]) : [];
        if (!currentDeps.some((dep) => String(dep).toUpperCase() === depId.toUpperCase())) {
          dependent.deps = [...currentDeps, depId];
          addBoardTaskNote(dependent, `Restored dependency ${depId}.`);
        }
        restoredEdges.push(row);
      }
    });
    const deleteRow = stateDb().prepare(
      "DELETE FROM archive_deps WHERE project_id = ? AND archived_card_id = ? AND dependent_card_id = ?",
    );
    for (const row of restoredEdges) {
      deleteRow.run(projectId, row.archived_card_id, row.dependent_card_id);
    }
    return restoredEdges.length;
  }

  async function archiveGoalRecord(
    projectId: string,
    runId?: string,
  ): Promise<{ archived: boolean; cards: number; boardMissing: boolean }> {
    const target =
      runId !== undefined
        ? goalById(runId)
        : Object.values(goals)
            .filter((goal) => goal.projectId === projectId && goalIsTerminal(goal.status))
            .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))[0];
    if (target === undefined) {
      throw new PluginCliError(
        runId !== undefined
          ? `Run ${runId} was not found.`
          : `No finished Goal to archive for project ${projectId}.`,
        { code: "goal_not_found" },
      );
    }
    if (target.projectId !== projectId) {
      throw new PluginCliError(`Run ${target.id} does not belong to project ${projectId}.`, {
        code: "run_not_found",
      });
    }
    if (!goalIsTerminal(target.status)) {
      throw new PluginCliError(
        `${runLabel(target)} is ${target.status}; only finished Goals (complete, failed, cancelled) can be archived.`,
        { code: "goal_not_finished" },
      );
    }
    if (target.workspace) {
      await releaseGoalWorkspace(target.id, "archive");
      const afterCleanup = goalById(target.id);
      if (afterCleanup?.workspace) {
        throw new PluginCliError(
          `Worktree has work to preserve before archiving. ${afterCleanup.worktreeNote ?? "Clean or commit the workspace first."}`,
          { code: "goal_workspace_dirty" },
        );
      }
    }
    const location = boardLocationOfGoal(target);
    let boardMissing = false;
    let cards = 0;
    try {
      await readBoardAt(location);
    } catch (error) {
      if (errorText(error).startsWith("No kanvas.json at ")) boardMissing = true;
      else throw error;
    }
    if (!boardMissing) {
      cards = await archiveCardsAt(
        projectId,
        location,
        target.cards.map((card) => card.id),
        target.id,
        true,
      );
    }
    const archivedAt = Date.now();
    const archivedTarget = goalById(target.id) ?? target;
    const snapshot: GoalRecord = {
      ...archivedTarget,
      protectedFiles: archivedTarget.protectedFiles.map((file) => ({ ...file, content: null })),
      ...(archivedTarget.workspace
        ? {
            workspace: {
              ...archivedTarget.workspace,
              protectedFiles: archivedTarget.workspace.protectedFiles.map((file) => ({
                ...file,
                content: null,
              })),
            },
          }
        : {}),
    };
    stateDb()
      .prepare(
        "INSERT INTO archive_goals (goal_id, project_id, payload, archived_at) VALUES (?, ?, ?, ?) ON CONFLICT(goal_id) DO UPDATE SET payload = excluded.payload, archived_at = excluded.archived_at",
      )
      .run(target.id, projectId, JSON.stringify(snapshot), archivedAt);
    await enqueue(async () => {
      delete goals[target.id];
      await pruneGoalSyncRecord(target.id);
      storeProtectedSnapshots(target.id, []);
      storeWorkspaceProtectedSnapshots(target.id, []);
      await persistGoals();
    });
    bb.realtime.publish(CHANGED, { at: Date.now() });
    return { archived: true, cards, boardMissing };
  }

  async function archiveKanvasCards(projectId: string, taskIds: string[]): Promise<number> {
    const activeCards = new Map<string, string>();
    for (const goal of projectActiveGoals(projectId)) {
      for (const card of goal.cards) activeCards.set(card.id.toUpperCase(), goal.id);
    }
    const conflicts = taskIds.filter((id) => activeCards.has(id.toUpperCase()));
    if (conflicts.length > 0) {
      throw new PluginCliError(
        `Kanvas card(s) ${conflicts.join(", ")} are still owned by an active Goal (${activeCards.get(conflicts[0].toUpperCase())}); finish or stop it first, then archive the Goal.`,
        { code: "card_active_goal" },
      );
    }
    const location = await boardLocation(projectId);
    return archiveCardsAt(projectId, location, taskIds, null);
  }

  function archiveList(projectId: string) {
    const goalRows = stateDb()
      .prepare("SELECT goal_id, payload, archived_at FROM archive_goals WHERE project_id = ? ORDER BY archived_at DESC")
      .all(projectId) as Array<{ goal_id: string; payload: string; archived_at: number }>;
    const cardRows = stateDb()
      .prepare(
        "SELECT archived_id, project_id, board_path, goal_id, card_id, payload, archived_at FROM archive_cards WHERE project_id = ? ORDER BY archived_at DESC",
      )
      .all(projectId) as Array<{
      archived_id: string;
      project_id: string;
      board_path: string;
      goal_id: string | null;
      card_id: string;
      payload: string;
      archived_at: number;
    }>;
    const cardSummary = (row: (typeof cardRows)[number]): ArchivedCardSummary => {
      let title = row.card_id;
      let state = "done";
      let group: string | null = null;
      try {
        const parsed = JSON.parse(row.payload) as Record<string, unknown>;
        if (typeof parsed.title === "string") title = parsed.title;
        if (typeof parsed.state === "string") state = parsed.state;
        if (typeof parsed.group === "string") group = parsed.group;
      } catch {
        // Keep the card id as the fallback summary when a payload is unreadable.
      }
      return {
        archivedId: row.archived_id,
        cardId: row.card_id,
        title,
        state,
        group,
        archivedAt: row.archived_at,
        goalId: row.goal_id,
        projectId: row.project_id,
      };
    };
    const cards = cardRows.map(cardSummary);
    const goals = goalRows.flatMap((row) => {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        return [];
      }
      const parsed = goalRecordSchema.safeParse(payload);
      if (!parsed.success) return [];
      return [
        {
          archivedAt: row.archived_at,
          goal: goalViewWithSync(parsed.data),
          cards: cards
            .filter((card) => card.goalId === row.goal_id)
            .map((card) => ({ archivedId: card.archivedId, cardId: card.cardId, title: card.title })),
        },
      ];
    });
    return { goals, cards };
  }

  async function restoreArchive(
    projectId: string,
    kind: "card" | "goal",
    archivedId: string,
  ): Promise<{ restored: boolean; cards: number; goal: GoalRecord | null }> {
    if (kind === "card") {
      const row = stateDb()
        .prepare(
          "SELECT archived_id, project_id, board_path, goal_id, card_id, payload, archived_at FROM archive_cards WHERE archived_id = ? AND project_id = ?",
        )
        .get(archivedId, projectId) as
        | {
            archived_id: string;
            project_id: string;
            board_path: string;
            goal_id: string | null;
            card_id: string;
            payload: string;
            archived_at: number;
          }
        | undefined;
      if (row === undefined) {
        throw new PluginCliError(`Archived card ${archivedId} was not found for project ${projectId}.`, {
          code: "archive_not_found",
        });
      }
      let task: Record<string, unknown>;
      try {
        task = JSON.parse(row.payload) as Record<string, unknown>;
      } catch {
        throw new PluginCliError(`Archived card ${archivedId} has an unreadable payload.`, {
          code: "archive_corrupt",
        });
      }
      const location = await boardLocation(projectId);
      try {
        await readBoardAt(location);
      } catch (error) {
        if (errorText(error).startsWith("No kanvas.json at ")) {
          throw new PluginCliError(
            `Kanvas board not found at ${location.path}; cannot restore card ${row.card_id} without a board.`,
            { code: "board_not_found" },
          );
        }
        throw error;
      }
      await mutateGoalBoard(location, (board) => {
        if (boardTaskObject(board, row.card_id) !== undefined) {
          throw new PluginCliError(
            `Kanvas card ${row.card_id} already exists on the board; cannot restore the archived copy.`,
            { code: "archive_conflict" },
          );
        }
        if (!Array.isArray(board.tasks)) board.tasks = [];
        (board.tasks as Array<Record<string, unknown>>).push(task);
      });
      await restoreArchivedDeps(projectId, [row.card_id], location);
      stateDb().prepare("DELETE FROM archive_cards WHERE archived_id = ?").run(archivedId);
      bb.realtime.publish(CHANGED, { at: Date.now() });
      return { restored: true, cards: 1, goal: null };
    }
    const goalRow = stateDb()
      .prepare("SELECT goal_id, payload, archived_at FROM archive_goals WHERE goal_id = ? AND project_id = ?")
      .get(archivedId, projectId) as
      | { goal_id: string; payload: string; archived_at: number }
      | undefined;
    if (goalRow === undefined) {
      throw new PluginCliError(`Archived Goal ${archivedId} was not found for project ${projectId}.`, {
        code: "archive_not_found",
      });
    }
    if (goals[archivedId] !== undefined) {
      throw new PluginCliError(`Goal ${archivedId} is already present; cannot restore the archived copy.`, {
        code: "archive_conflict",
      });
    }
    let snapshot: GoalRecord;
    try {
      snapshot = goalRecordSchema.parse(JSON.parse(goalRow.payload) as unknown);
    } catch {
      throw new PluginCliError(`Archived Goal ${archivedId} has an unreadable payload.`, {
        code: "archive_corrupt",
      });
    }
    const cardRows = stateDb()
      .prepare(
        "SELECT archived_id, card_id, payload FROM archive_cards WHERE project_id = ? AND goal_id = ? ORDER BY archived_at ASC",
      )
      .all(projectId, archivedId) as Array<{ archived_id: string; card_id: string; payload: string }>;
    let restoredCards = 0;
    if (cardRows.length > 0) {
      const location = await boardLocation(projectId);
      try {
        await readBoardAt(location);
      } catch (error) {
        if (errorText(error).startsWith("No kanvas.json at ")) {
          throw new PluginCliError(
            `Kanvas board not found at ${location.path}; cannot restore Goal ${archivedId} without its cards' board.`,
            { code: "board_not_found" },
          );
        }
        throw error;
      }
      const payloads = cardRows.map((row) => JSON.parse(row.payload) as Record<string, unknown>);
      await mutateGoalBoard(location, (board) => {
        for (const row of cardRows) {
          if (boardTaskObject(board, row.card_id) !== undefined) {
            throw new PluginCliError(
              `Kanvas card ${row.card_id} already exists on the board; cannot restore Goal ${archivedId}.`,
              { code: "archive_conflict" },
            );
          }
        }
        if (!Array.isArray(board.tasks)) board.tasks = [];
        const tasks = board.tasks as Array<Record<string, unknown>>;
        for (const payload of payloads) tasks.push(payload);
      });
      restoredCards = cardRows.length;
      await restoreArchivedDeps(projectId, cardRows.map((row) => row.card_id), location);
    }
    await enqueue(async () => {
      goals[snapshot.id] = {
        ...snapshot,
        protectedFiles: snapshot.protectedFiles.map((file) => ({ ...file, content: null })),
        workspaceState: "none",
      };
      stateDb().prepare("DELETE FROM archive_goals WHERE goal_id = ?").run(archivedId);
      stateDb().prepare("DELETE FROM archive_cards WHERE project_id = ? AND goal_id = ?").run(projectId, archivedId);
      await persistGoals();
    });
    await captureGoalSyncBaseline(snapshot.id, "scope-restored");
    bb.realtime.publish(CHANGED, { at: Date.now() });
    return { restored: true, cards: restoredCards, goal: requireRunById(archivedId) };
  }

  async function notifyPlanAwaitingApproval(run: GoalRecord): Promise<void> {
    const threadId = originThreadOf(run) ?? run.plannerThreadId;
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: `${runLabel(run)} plan awaiting approval`,
          body: `${run.objective.slice(0, 130)} — review and approve it in Orchestrate.`,
          ...(threadId !== null ? { threadId } : {}),
        },
        outputSchema: z.object({
          ok: z.literal(true),
          channels: z.array(z.enum(["web", "desktop", "mobile"])),
        }),
      });
    } catch (error) {
      // Notifications are best-effort: the plugin may be disabled or no channel enabled.
      bb.log.warn(`plan approval notification skipped: ${errorText(error)}`);
    }
  }

  async function submitThreadPlan(
    runId: string,
    payload: z.infer<typeof runPlanPayloadSchema>,
    threadId: string | null,
  ): Promise<GoalRecord> {
    const saved = await enqueue(async () => {
      const current = requireRunById(runId);
      if (current.origin.kind !== "thread") {
        throw new PluginCliError(
          `Run ${runId} is not a thread-origin Run; use orchestrate_goal_packet for Goal mode.`,
          { code: "run_not_thread_origin" },
        );
      }
      if (threadId === null || current.origin.threadId !== threadId) {
        throw new PluginCliError("Only this Run's origin thread can submit its plan.", {
          code: "run_wrong_thread",
        });
      }
      if (current.status !== "planning") {
        throw new PluginCliError(
          `Run is ${current.status}; only a Run in planning accepts a plan.`,
          { code: "run_not_planning" },
        );
      }
      if (payload.planGeneration !== current.planGeneration) {
        throw new PluginCliError(
          stalePlanMessage({
            got: payload.planGeneration,
            current: current.planGeneration,
            lane: current.lane,
          }),
          { code: "stale_plan_generation" },
        );
      }
      if (payload.lane !== current.lane) {
        throw new PluginCliError(
          `Plan rejected: lane ${payload.lane} does not match the Run lane ${current.lane} (planGeneration ${current.planGeneration}). Submit for ${current.lane} or ask the human to change lane.`,
          { code: "lane_mismatch" },
        );
      }
      let plan: RunPlan;
      try {
        plan = normalizeRunPlan(
          { ...payload, planGeneration: current.planGeneration } as Record<string, unknown>,
          { planGeneration: current.planGeneration },
        );
      } catch (error) {
        throw new PluginCliError(`Plan rejected: ${errorText(error)}`, { code: "plan_invalid" });
      }
      await storePlanDraft(current, plan);
      await persistGoals();
      return current;
    });
    await notifyPlanAwaitingApproval(saved);
    return saved;
  }

  async function applyRunLaneChange(
    runId: string,
    lane: TopologyLane,
    sendMessage: boolean,
  ): Promise<{ run: GoalRecord; message: string; changed: boolean }> {
    const result = await enqueue(async () => {
      const current = requireRunById(runId);
      if (current.origin.kind !== "thread") {
        throw new PluginCliError(
          `Run ${current.id} is a Goal-origin run; its lane is fixed.`,
          { code: "lane_locked" },
        );
      }
      const locked = laneLockedReason(current.status);
      if (locked !== null) {
        throw new PluginCliError(
          locked === "run_terminal"
            ? `Run ${current.id} is ${current.status}; its lane is final.`
            : `Run ${current.id}: lane is locked while ${current.status}. Only planning or an unapproved plan can change lane.`,
          { code: locked },
        );
      }
      if (lane === "direct") {
        const message = `Run ${current.id}: lane changed to direct; planning is cancelled. Implement directly in this thread, without the Run engine.`;
        await discardDraftPreview(current, "the Run was cancelled by changing lane to direct.");
        current.status = "cancelled";
        current.error = "Lane changed to direct.";
        current.plan = null;
        current.planVersion = null;
        current.planMarkdown = null;
        current.packet = null;
        current.approval = null;
        if (current.git !== undefined && current.git !== null) await settleGoalGitCheckout(current, current.git);
        current.updatedAt = Date.now();
        await persistGoals();
        const threadId = originThreadOf(current);
        if (threadId !== null) {
          const updatedAt = Date.now();
          try {
            await bb.sdk.threads.updatePluginMetadata({
              threadId,
              set: { topology: { lane: "direct", updatedAt } },
            });
            bb.realtime.publish(CHANGED, { at: updatedAt, threadId });
          } catch (error) {
            bb.log.warn(`topology direct metadata failed: ${errorText(error)}`);
          }
        }
        return { run: current, message, changed: true };
      }
      if (current.lane === lane) {
        return {
          run: current,
          message: `Run ${current.id}: lane is already ${lane} (planGeneration ${current.planGeneration}).`,
          changed: false,
        };
      }
      const reset = planningReset(current, lane);
      await discardDraftPreview(current, "the Run was replanned with a new lane.");
      current.lane = reset.lane;
      current.planGeneration = reset.planGeneration;
      current.status = "planning";
      current.error = null;
      current.plan = null;
      current.planVersion = null;
      current.planMarkdown = null;
      current.packet = null;
      current.approval = null;
      current.plannerFeedback = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return { run: current, message: reset.message, changed: true };
    });
    if (result.changed && result.run.status === "planning") {
      await captureGoalSyncBaseline(result.run.id, "replan");
    }
    if (result.changed && result.run.status === "cancelled") {
      await releaseGoalWorkspace(result.run.id, "lane-change");
      await startNextQueuedGoal(result.run.projectId);
    }
    if (sendMessage && result.changed) {
      const threadId = originThreadOf(result.run);
      if (threadId !== null) {
        try {
          await sendText(threadId, result.message);
        } catch (error) {
          bb.log.warn(`lane change notify failed: ${errorText(error)}`);
        }
      }
    }
    return result;
  }

  async function resetRunPlanning(
    runId: string,
    opts: { lane?: RunLane; reason?: string },
  ): Promise<GoalRecord> {
    const updated = await enqueue(async () => {
      const current = requireRunById(runId);
      if (current.origin.kind !== "thread") {
        throw new PluginCliError(
          `Run ${current.id} is a Goal-origin run; replanning belongs to its planner thread.`,
          { code: "replan_not_allowed" },
        );
      }
      if (!canReplan(current)) {
        const locked = laneLockedReason(current.status);
        throw new PluginCliError(
          `Run ${current.id} cannot be replanned after a card started or while ${current.status}. Only a planning or unapproved run with no card started can be replanned.`,
          {
            code:
              locked === "run_terminal"
                ? "run_terminal"
                : current.currentWorkerThreadId !== null
                  ? "lane_locked"
                  : "replan_requires_new_run",
          },
        );
      }
      if (current.cards.length > 0) {
        const supersededError = await markRunCardsSuperseded(
          current,
          "the Run was replanned before execution started.",
        );
        if (supersededError !== null) current.boardError = supersededError;
      }
      if (opts.lane !== undefined && opts.lane !== current.lane) {
        const reset = planningReset(current, opts.lane);
        current.lane = reset.lane;
        current.planGeneration = reset.planGeneration;
      } else {
        current.planGeneration += 1;
      }
      current.status = "planning";
      current.error = null;
      current.plan = null;
      current.planVersion = null;
      current.planMarkdown = null;
      current.packet = null;
      current.approval = null;
      current.plannerFeedback = null;
      current.cards = [];
      current.protectedFiles = [];
      current.protectedBaseHead = null;
      current.finalChecks = [];
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    await captureGoalSyncBaseline(updated.id, "replan");
    const threadId = originThreadOf(updated);
    if (threadId !== null) {
      const reason = opts.reason?.trim();
      notifyGoalOrigin(
        updated,
        `Run ${updated.id}: replan requested${reason ? `: ${reason}` : ""}. Start ${updated.lane} planning again and submit with planGeneration ${updated.planGeneration}; older plans will be rejected.`,
      );
    }
    return updated;
  }

  async function recordRunCardReview(
    input: z.infer<typeof runReviewInputSchema>,
    threadId: string | null,
  ): Promise<GoalRecord> {
    if (threadId === null) {
      throw new PluginCliError("Review evidence must be reported from the task's worker thread.", {
        code: "thread_required",
      });
    }
    const cfg = await getConfig();
    return enqueue(async () => {
      const current = requireRunById(input.runId);
      if (current.reviewPolicy !== "lenses") {
        throw new PluginCliError("This Run/Goal does not use the review-lenses policy.", {
          code: "review_policy_unavailable",
        });
      }
      if (current.status !== "running" || current.currentWorkerThreadId !== threadId) {
        throw new PluginCliError("Only the active Run/Goal task's current worker thread may record review evidence.", {
          code: "review_not_owner",
        });
      }
      const card = current.cards.find((item) => item.key === input.taskKey);
      if (card === undefined) {
        throw new PluginCliError(`Task ${input.taskKey} does not belong to this ${runLabel(current)}.`, {
          code: "review_task_not_found",
        });
      }
      if (card.status !== "running" || card.threadId !== threadId) {
        throw new PluginCliError(`Task ${card.key} is not running in this worker thread.`, {
          code: "review_not_owner",
        });
      }
      const task = current.plan?.tasks.find((item) => item.id === card.key);
      if (task === undefined) {
        throw new PluginCliError(`Task ${card.key} is missing from the approved plan.`, {
          code: "review_task_not_found",
        });
      }
      const seen = new Set<string>();
      for (const entry of input.lenses) {
        if (seen.has(entry.lens)) {
          throw new PluginCliError(`Review lens ${entry.lens} is reported more than once.`, {
            code: "review_lens_duplicate",
          });
        }
        if ((entry.blocking ?? 0) > entry.findings) {
          throw new PluginCliError(
            `Review lens ${entry.lens} reports ${entry.blocking ?? 0} blocking finding(s) but only ${entry.findings} total finding(s).`,
            { code: "review_blocking_exceeds_findings" },
          );
        }
        seen.add(entry.lens);
      }
      const pending = card.pendingReview ?? null;
      if (pending === null && cfg.reviewMode !== "full") {
        throw new PluginCliError(
          "Review evidence must come from the runner's review handoff in digest mode.",
          { code: "review_handoff_required" },
        );
      }
      const priorHistory = card.reviewHistory ?? [];
      const historyLast = priorHistory.length > 0 ? priorHistory[priorHistory.length - 1] : null;
      const lastReviewBefore = card.review ?? historyLast;
      const roundCap = Math.max(1, Math.min(4, Math.floor(cfg.reviewRoundCap ?? 2)));
      let round = input.round ?? pending?.round ?? (card.reviewRounds ?? 0) + 1;
      let treeHash: string | null = input.treeHash?.trim() || pending?.treeHash || null;
      if (pending !== null) {
        if (input.treeHash !== undefined && input.treeHash.trim() !== pending.treeHash) {
          throw new PluginCliError(
            `Review evidence treeHash ${input.treeHash.trim()} does not match the runner handoff tree ${pending.treeHash}.`,
            { code: "review_tree_mismatch" },
          );
        }
        if (input.round !== undefined && input.round !== pending.round) {
          throw new PluginCliError(
            `Review evidence round ${input.round} does not match the runner handoff round ${pending.round}.`,
            { code: "review_round_mismatch" },
          );
        }
        if (pending.confirm && input.confirm !== true) {
          throw new PluginCliError(
            `Round ${pending.round} is the confirmation round for blocking findings; pass confirm: true.`,
            { code: "review_confirm_required" },
          );
        }
        round = pending.round;
        treeHash = pending.treeHash;
        const expected = new Set<string>(pending.lenses);
        const missing = pending.lenses.filter((lens) => !seen.has(lens));
        const extra = [...seen].filter((lens) => !expected.has(lens));
        if (missing.length > 0) {
          throw new PluginCliError(`Review evidence is missing handoff lens(es): ${missing.join(", ")}.`, {
            code: "review_lenses_missing",
          });
        }
        if (extra.length > 0) {
          throw new PluginCliError(
            `Review evidence reports lens(es) not allowed for this localized round: ${extra.join(", ")}.`,
            { code: "review_lenses_unexpected" },
          );
        }
      } else {
        if (round > roundCap) {
          const hasBlocking =
            lastReviewBefore !== null &&
            lastReviewBefore.verdict === "fixed" &&
            lastReviewBefore.lenses.some((entry) => (entry.blocking ?? 0) > 0);
          if (!(round === roundCap + 1 && input.confirm === true && hasBlocking)) {
            throw new PluginCliError(
              `Review round cap reached (${roundCap} round(s) configured; requested round ${round}).`,
              { code: "review_round_cap" },
            );
          }
        }
        const required = requiredLenses(taskUsesUiLens(task), routeLensesForTask(task));
        if (round === 1) {
          const missing = required.filter((lens) => !seen.has(lens));
          if (missing.length > 0) {
            throw new PluginCliError(`Review evidence is missing required lens(es): ${missing.join(", ")}.`, {
              code: "review_lenses_missing",
            });
          }
          const extra = [...seen].filter((lens) => !required.includes(lens));
          if (extra.length > 0) {
            throw new PluginCliError(
              `Review evidence reports lens(es) not required for this task: ${extra.join(", ")}.`,
              { code: "review_lenses_unexpected" },
            );
          }
        } else {
          const priorLenses = (lastReviewBefore?.lenses ?? [])
            .filter((entry) => entry.findings > 0)
            .map((entry) => entry.lens);
          const allowed = priorLenses.length > 0 ? priorLenses : required;
          const allowedSet = new Set<string>(allowed);
          const missing = allowed.filter((lens) => !seen.has(lens));
          const extra = [...seen].filter((lens) => !allowedSet.has(lens));
          if (missing.length > 0) {
            throw new PluginCliError(`Review evidence is missing delta lens(es): ${missing.join(", ")}.`, {
              code: "review_lenses_missing",
            });
          }
          if (extra.length > 0) {
            throw new PluginCliError(
              `Review evidence reports lens(es) not allowed for this delta round: ${extra.join(", ")}.`,
              { code: "review_lenses_unexpected" },
            );
          }
        }
      }
      const findings = input.lenses.reduce((total, entry) => total + entry.findings, 0);
      const backlog = (input.backlog ?? []).map((item) => ({
        lens: item.lens,
        severity: item.severity,
        ...(item.file === undefined || item.file === "" ? {} : { file: item.file }),
        summary: item.summary,
        ...(item.evidence === undefined || item.evidence === "" ? {} : { evidence: item.evidence }),
      }));
      const strayBacklog = backlog.find((item) => !seen.has(item.lens));
      if (strayBacklog !== undefined) {
        throw new PluginCliError(
          `Backlog finding reports lens ${strayBacklog.lens}, which was not reported in review lenses.`,
          { code: "review_backlog_lens_unexpected" },
        );
      }
      if (input.verdict === "passed" && findings > 0) {
        throw new PluginCliError("A passed review verdict must report zero findings; use verdict fixed after resolving them.", {
          code: "review_findings_unresolved",
        });
      }
      if (input.verdict === "fixed" && findings === 0) {
        throw new PluginCliError("A fixed review verdict must report at least one finding.", {
          code: "review_invalid_verdict",
        });
      }
      const mergedBacklog = mergeReviewBacklog([
        ...(card.reviewHistory ?? []).flatMap((entry) => entry.backlog ?? []),
        ...(card.review?.backlog ?? []),
        ...backlog,
      ]);
      const reviewScopeFiles = [...(pending?.scopeFiles ?? [])];
      const reviewScopeHashes = { ...(pending?.scopeHashes ?? {}) };
      const unanchored: string[] = [];
      for (const item of backlog) {
        const file = backlogLocalFile(item.file);
        if (file === null) {
          unanchored.push(item.file ?? "");
          continue;
        }
        if (!reviewScopeFiles.includes(file)) reviewScopeFiles.push(file);
        const hash = hashLocalBlob(current.location?.rootPath, file);
        if (hash === null) unanchored.push(file);
        else reviewScopeHashes[file] = hash;
      }
      if (treeHash === null && unanchored.length > 0) {
        try {
          const snapshot = await inspectWorktreeForGoal(current);
          if (snapshot.treeHash !== "") treeHash = snapshot.treeHash;
        } catch {
          // No snapshot available; the finding stays unanchored for planner revalidation.
        }
      }
      const review = {
        policy: "lenses" as const,
        at: Date.now(),
        verdict: input.verdict,
        summary: input.summary.trim(),
        citations: input.citations.map((citation) => citation.trim()),
        lenses: input.lenses.map((entry) => ({
          lens: entry.lens,
          findings: entry.findings,
          ...(entry.blocking === undefined ? {} : { blocking: entry.blocking }),
          unverified: entry.unverified.map((item) => item.trim()).filter((item) => item !== ""),
        })),
        ...(treeHash === null ? {} : { treeHash }),
        round,
        ...(input.acceptanceFailed === undefined ? {} : { acceptanceFailed: input.acceptanceFailed }),
        ...(mergedBacklog.length === 0 ? {} : { backlog: mergedBacklog }),
        via: pending === null ? ("direct" as const) : ("handoff" as const),
        ...(reviewScopeFiles.length > 0 || Object.keys(reviewScopeHashes).length > 0
          ? {
              scopeFiles: reviewScopeFiles,
              scopeHashes: reviewScopeHashes,
              changedFiles: pending?.changedFiles ?? [],
              ...(pending?.head === undefined ? {} : { head: pending.head }),
            }
          : {}),
      };
      card.review = review;
      card.reviewHistory = [...(card.reviewHistory ?? []), review].slice(-4);
      card.reviewRounds = Math.max(card.reviewRounds ?? 0, round);
      card.pendingReview = null;
      clearReviewHandoffTimer(current.id, card.key);
      current.updatedAt = Date.now();
      const backlogNote =
        backlog.length === 0
          ? ""
          : `\nFollow-ups (non-blocking, pending human decision):\n${backlog
              .map(
                (item) =>
                  `- [${item.severity}] ${item.lens}${item.file ? ` ${item.file}` : ""}: ${item.summary.slice(0, 300)}`,
              )
              .join("\n")}`;
      await updateGoalBoard(current, (board) => {
        const taskRecord = boardTaskObject(board, card.id);
        if (taskRecord === undefined) return;
        addBoardTaskNote(
          taskRecord,
          `Review lenses round ${round} (${review.verdict}${treeHash === null ? "" : `, tree ${treeHash.slice(0, 16)}`}): ${review.summary.slice(0, 1000)}\nCitations: ${review.citations.join(" | ")}${backlogNote}`,
        );
      }, card.id);
      await persistGoals();
      return current;
    });
  }

  async function acceptRunReview(runId: string, comment?: string): Promise<GoalRecord> {
    let acceptedCardKey: string | null = null;
    const accepted = await enqueue(async () => {
      const current = requireRunById(runId);
      if (current.status !== "awaiting_review") {
        throw new PluginCliError(`${runLabel(current)} is ${current.status}, not awaiting review.`, {
          code: "run_not_awaiting_review",
        });
      }
      const card = current.cards.find((item) => item.status === "awaiting_review");
      if (card === undefined) {
        throw new PluginCliError("No card is awaiting review.", { code: "run_not_awaiting_review" });
      }
      const judged = current.plan === null ? [] : judgedCriteria(current.plan, card.key);
      const commentText = (comment ?? "").trim();
      if (card.proof === "judged" || judged.length > 0) {
        if (commentText === "") {
          throw new PluginCliError(
            "Accepting judged criteria requires a comment citing the evidence you checked (file:line, command output or rationale).",
            { code: "review_comment_required" },
          );
        }
      }
      if (current.reviewPolicy === "lenses" && card.review === null) {
        throw new PluginCliError("This task uses reviewPolicy=lenses; the card cannot be accepted without review evidence.", {
          code: "review_evidence_required",
        });
      }
      const humanEvidence =
        commentText === ""
          ? "Accepted by human."
          : `Accepted by human${judged.length > 0 || card.proof === "judged" ? " (citation)" : ""}: ${commentText}`;
      acceptedCardKey = card.key;
      card.status = "green";
      card.threadId = null;
      card.lastError = null;
      card.evidence = card.evidence === null ? humanEvidence : `${card.evidence}\n${humanEvidence}`;
      current.currentWorkerThreadId = null;
      current.status = "running";
      current.error = null;
      current.updatedAt = Date.now();
      await updateGoalBoard(current, (board) => {
        const task = boardTaskObject(board, card.id);
        if (task === undefined) return;
        task.state = "done";
        addBoardTaskNote(task, humanEvidence);
      }, card.id);
      await recordFeedEntry(current, card, "");
      await persistGoals();
      return current;
    });
    if (acceptedCardKey !== null) {
      await recordGoalSyncCompletion(accepted.id, "worker-complete", { scheduleProject: false });
      await commitGoalCardGit(accepted.id, acceptedCardKey);
      await captureGoalSyncBaseline(accepted.id, "merge");
    }
    requestKick(accepted.projectId);
    return accepted;
  }

  async function rejectRunReview(runId: string, comment?: string): Promise<GoalRecord> {
    let rejectedCardKey = "task";
    const rejected = await enqueue(async () => {
      const current = requireRunById(runId);
      if (current.status !== "awaiting_review") {
        throw new PluginCliError(`${runLabel(current)} is ${current.status}, not awaiting review.`, {
          code: "run_not_awaiting_review",
        });
      }
      const card = current.cards.find((item) => item.status === "awaiting_review");
      if (card === undefined) {
        throw new PluginCliError("No card is awaiting review.", { code: "run_not_awaiting_review" });
      }
      const commentText = (comment ?? "").trim();
      rejectedCardKey = card.key;
      appendAttemptLog(card, "rejected", 0, commentText);
      await recordRejection(card);
      card.status = "blocked";
      card.threadId = null;
      card.lastError = `Rejected at review${commentText === "" ? "" : `: ${commentText}`}`;
      current.currentWorkerThreadId = null;
      current.status = "blocked";
      current.error = `Task ${card.id} was rejected at review${commentText === "" ? "" : `: ${commentText}`}`;
      current.updatedAt = Date.now();
      await updateGoalBoard(current, (board) => {
        const task = boardTaskObject(board, card.id);
        if (task === undefined) return;
        task.state = "todo";
        delete task.started;
        addBoardTaskNote(task, `${runLabel(current)} blocked: rejected at review.\n\nQuestion:${commentText === "" ? ` Re-brief the task and click Retry blocked in the ${runLabel(current)} bar.` : ` ${commentText}`}`);
      }, card.id);
      await persistGoals();
      return current;
    });
    await recordGoalWorktreeNote(rejected.id);
    scheduleProjectSync(rejected.projectId);
    const refreshed = goalById(rejected.id) ?? rejected;
    notifyGoalOrigin(
      refreshed,
      `${runLabel(refreshed)} ${refreshed.id}: card ${rejectedCardKey} blocked: rejected at review. Retry blocked in the ${runLabel(refreshed)} bar.`,
    );
    scheduleFollowUpDiscovery(refreshed);
    return refreshed;
  }

  async function acceptGoalResult(runId: string, comment?: string): Promise<GoalRecord> {
    const commentText = (comment ?? "").trim();
    if (commentText.length > 2000) {
      throw new PluginCliError("Acceptance comment must be at most 2000 characters.", {
        code: "goal_invalid_argument",
      });
    }
    const accepted = await enqueue(async () => {
      const current = requireRunById(runId);
      if (current.status !== "awaiting_acceptance") {
        throw new PluginCliError(`${runLabel(current)} is ${current.status}, not awaiting acceptance.`, {
          code: "goal_not_awaiting_acceptance",
        });
      }
      const pending = current.acceptance ?? null;
      if (pending === null || pending.state !== "pending") {
        throw new PluginCliError("No result is awaiting acceptance.", {
          code: "goal_not_awaiting_acceptance",
        });
      }
      if (goalAcceptanceIsStale(current, pending)) {
        throw new PluginCliError(
          "The Goal result changed since acceptance was requested; review the latest result before accepting.",
          { code: "acceptance_stale" },
        );
      }
      const now = Date.now();
      const entry = {
        ...pending,
        state: "accepted" as const,
        decidedAt: now,
        comment: commentText === "" ? null : commentText,
      };
      current.acceptance = entry;
      current.acceptanceHistory = [...(current.acceptanceHistory ?? []), entry].slice(-20);
      current.status = "complete";
      current.updatedAt = now;
      await persistGoals();
      return current;
    });
    await releaseGoalWorkspace(accepted.id, "acceptance");
    await startNextQueuedGoal(accepted.projectId);
    return goalById(accepted.id) ?? accepted;
  }

  async function sendBackGoal(runId: string, comment: string): Promise<GoalRecord> {
    const trimmed = (comment ?? "").trim();
    if (trimmed === "") {
      throw new PluginCliError("Send back needs feedback describing what should change.", {
        code: "feedback_required",
      });
    }
    if (trimmed.length > 4000) {
      throw new PluginCliError("Send-back feedback must be at most 4000 characters.", {
        code: "goal_invalid_argument",
      });
    }
    const result = await enqueue(async () => {
      const current = requireRunById(runId);
      if (current.status !== "complete" && current.status !== "awaiting_acceptance") {
        throw new PluginCliError(
          `${runLabel(current)} is ${current.status}; only a completed result can be sent back.`,
          { code: "goal_not_complete" },
        );
      }
      const now = Date.now();
      const previous = current.acceptance ?? null;
      const entry = {
        state: "changes_requested" as const,
        requestedAt: previous?.requestedAt ?? now,
        decidedAt: now,
        comment: trimmed,
        finalCheckAt: latestPassingFinalCheckAt(current) ?? now,
        reasons: previous?.reasons ?? [],
      };
      current.acceptance = entry;
      current.acceptanceHistory = [...(current.acceptanceHistory ?? []), entry].slice(-20);
      const delivered = current.cards
        .map((card) => `- ${card.id} ${card.title} (${card.status})`)
        .join("\n");
      const feedback = [
        "The human reviewed the completed result and requested changes.",
        trimmed,
        delivered === ""
          ? ""
          : `Already delivered (verified; keep what still satisfies the objective and plan only the needed fixes or follow-up work):\n${delivered}`,
      ]
        .filter((part) => part !== "")
        .join("\n\n");
      if (current.adoptedChain !== null && current.adoptedChain !== undefined && current.plan !== null) {
        // Adopted chains have no planner to reopen; rerun the same Kanvas cards with the feedback.
        current.status = "running";
        current.error = null;
        current.blockedKind = null;
        current.currentWorkerThreadId = null;
        current.updatedAt = now;
        for (const card of current.cards) {
          card.status = "pending";
          card.attempts = 0;
          card.threadId = null;
          card.lastError = null;
          card.evidence = null;
          card.startedAt = null;
          card.durationMs = null;
          card.review = null;
          card.pendingReview = null;
          card.reviewRounds = 0;
          card.reviewHistory = [];
          card.attemptsLog = [];
          card.teamEscalations = [];
          card.assignment = null;
          clearReviewHandoffTimer(current.id, card.key);
          await updateGoalBoard(current, (board) => {
            const task = boardTaskObject(board, card.id);
            if (task === undefined) return;
            task.state = "todo";
            delete task.started;
            addBoardTaskNote(
              task,
              `Sent back for changes: ${trimmed}\n\nThe adopted chain will rerun this card with the feedback.`,
            );
          }, card.id);
        }
        await persistGoals();
        return { adopted: true as const, goalId: current.id, projectId: current.projectId };
      }
      await discardDraftPreview(current, "the completed result was sent back for changes.");
      const oldPlanner = current.plannerThreadId;
      current.previousPlanMarkdown = current.planMarkdown ?? current.previousPlanMarkdown ?? null;
      current.status = "planning";
      current.plannerThreadId = null;
      current.plannerFeedback = feedback;
      current.packet = null;
      current.planGeneration += 1;
      current.plan = null;
      current.planVersion = null;
      current.planMarkdown = null;
      current.approval = null;
      current.error = null;
      current.blockedKind = null;
      current.updatedAt = now;
      await persistGoals();
      return {
        adopted: false as const,
        goalId: current.id,
        projectId: current.projectId,
        oldPlanner,
        threadOrigin: current.origin.kind === "thread",
        planGeneration: current.planGeneration,
        feedback,
      };
    });
    if (result.adopted) {
      await captureGoalSyncBaseline(result.goalId, "goal-start");
      requestKick(result.projectId);
      return requireRunById(result.goalId);
    }
    await captureGoalSyncBaseline(result.goalId, "goal-start");
    if (result.oldPlanner !== null) {
      const oldPlanner = result.oldPlanner;
      void bb.sdk.threads.stop({ threadId: oldPlanner }).catch((error: unknown) => {
        bb.log.warn(`old planner stop failed: ${errorText(error)}`);
      });
    }
    if (result.threadOrigin) {
      const changed = requireRunById(result.goalId);
      const summary =
        result.feedback.length > 420 ? `${result.feedback.slice(0, 420)}…` : result.feedback;
      notifyGoalOrigin(
        changed,
        [
          `Run ${changed.id}: the human requested changes to the completed result and sent it back.`,
          `Full feedback is in plannerFeedback and the previous plan in previousPlanMarkdown from \`bb orchestrate run get ${changed.id} --json\`.`,
          `Re-plan and resubmit with planGeneration ${changed.planGeneration} via orchestrate_run_plan.`,
          "",
          `Feedback summary: ${summary}`,
        ].join("\n"),
      );
      return changed;
    }
    await spawnGoalPlanner(result.goalId, result.projectId);
    return requireRunById(result.goalId);
  }

  async function saveGoalPacket(raw: {
    goalId: string;
    notes?: string;
    cards: GoalCardSpec[];
    protectedPaths?: string[];
    verifyDone?: string[];
  }, threadId: string | null): Promise<GoalRecord> {
    if (threadId === null) {
      throw new PluginCliError("A goal plan packet must be submitted from a thread.", {
        code: "thread_required",
      });
    }
    const saved = await enqueue(async () => {
      const current = goalById(raw.goalId);
      if (current === undefined) {
        throw new PluginCliError(`Goal ${raw.goalId} was not found.`, { code: "goal_not_found" });
      }
      if (current.origin.kind !== "board" || current.status !== "planning") {
        throw new PluginCliError(
          `${runLabel(current)} is ${current.status}; only a board Goal in planning accepts a plan packet.`,
          { code: "goal_not_planning" },
        );
      }
      if (current.plannerThreadId !== threadId) {
        throw new PluginCliError("Only this goal's current planner thread can submit its plan packet.", {
          code: "goal_wrong_planner",
        });
      }
      const missingUi = raw.cards.find((card) => typeof card.ui !== "boolean");
      if (missingUi !== undefined) {
        throw new PluginCliError(
          `Card "${missingUi.key}" must set ui to true or false: true when the card changes what a user sees or interacts with.`,
          { code: "goal_card_ui_required" },
        );
      }
      let plan: RunPlan;
      try {
        plan = goalPacketToPlan({
          packet: {
            notes: raw.notes ?? "",
            cards: raw.cards,
            protectedPaths: raw.protectedPaths ?? [],
            verifyDone: raw.verifyDone ?? [],
          },
          doneWhen: current.doneWhen,
          planGeneration: current.planGeneration,
        });
      } catch (error) {
        throw new PluginCliError(`Goal packet rejected: ${errorText(error)}`, {
          code: "plan_invalid",
        });
      }
      await storePlanDraft(current, plan);
      await persistGoals();
      return current;
    });
    return afterGoalPlanSaved(saved);
  }

  async function handleGoalSettled(event: PluginThreadSettledEvent): Promise<boolean> {
    const threadId = event.thread.id;
    const goal = Object.values(goals).find(
      (item) => item.plannerThreadId === threadId || item.currentWorkerThreadId === threadId,
    );
    if (goal === undefined) {
      rememberEarlySettle(event);
      return false;
    }
    if (goal.plannerThreadId === threadId) {
      const failed = await enqueue(async () => {
        const current = goalById(goal.id);
        if (current === undefined || current.id !== goal.id || current.plannerThreadId !== threadId) return null;
        if (current.status !== "planning") {
          if (current.plannerThreadId === threadId) {
            current.plannerThreadId = null;
            current.updatedAt = Date.now();
            await persistGoals();
          }
          return null;
        }
        current.status = "failed";
        current.error =
          event.outcome === "completed"
            ? "Planner finished without submitting a goal plan (orchestrate_goal_packet)."
            : `Planner thread ended (${event.outcome}).`;
        current.updatedAt = Date.now();
        await persistGoals();
        return current;
      });
      if (failed !== null) {
        announceGoalFailure(failed);
        scheduleFollowUpDiscovery(failed);
        await startNextQueuedGoal(failed.projectId);
      }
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
    location?: BoardLocation;
    environmentId?: string;
    visibility?: "visible" | "hidden";
  }): Promise<SpawnResult> {
    const role = roleForSpawn(args.roleName, args.stage);
    const location = args.location ?? (await boardLocation(args.projectId));
    let hostId = location.hostId;
    if (hostId === undefined) {
      const cfg = await bb.sdk.system.config();
      if (cfg.primaryHostId !== null && cfg.primaryHostId !== undefined && cfg.primaryHostId !== "") {
        hostId = cfg.primaryHostId;
      }
    }
    const environment =
      args.environmentId !== undefined
        ? ({ type: "reuse", environmentId: args.environmentId } as const)
        : hostId === undefined
          ? ({ type: "project-default" } as const)
          : ({
              type: "host",
              hostId,
              workspace: { type: "unmanaged", path: location.rootPath },
            } as const);
    const basePrompt =
      role.instructions !== "" ? `${role.instructions}\n\n${args.prompt}` : args.prompt;
    const prompt = applyExecutionDirectivesToPrompt(
      basePrompt,
      configCache.executionDirectives,
      args.stage,
    );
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
    if (args.stage !== undefined) {
      const stageOverride = stageReasoningOverride(args.stage);
      if (stageOverride !== undefined) tuple = { ...tuple, reasoningLevel: stageOverride };
    }
    const { providerId, model, reasoningLevel } = tuple;
    const thread = await bb.sdk.threads.spawn({
      projectId: args.projectId,
      environment,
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
      visibility: args.visibility ?? (configCache.hideWorkerThreads ? "hidden" : "visible"),
      ...(args.parentThreadId !== null
        ? { parentThreadId: args.parentThreadId, parentNotifications: "auto" as const }
        : {}),
      pluginMetadata: {
        orchestrateRole: role.name,
        ...(args.stage === undefined ? {} : { orchestrateStage: args.stage }),
        ...args.extraMetadata,
      },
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
  async function computeKanvasOverview(input: { projectId?: string } | null) {
    const allProjects = await bb.sdk.projects.list({ includePersonal: false });
    const projects =
      input?.projectId === undefined
        ? allProjects
        : allProjects.filter((project) => project.id === input.projectId);
    const cardNeeds: Array<{
      projectId: string;
      projectName: string;
      taskId: string;
      title: string;
      label: string;
      waitingSince: number | null;
      judged: boolean;
      goalId: string | null;
    }> = [];
    const rows = await Promise.all(
      projects.map(async ({ id, name }) => {
        const activeRun = projectActiveGoals(id).length > 0;
        let location: BoardLocation;
        try {
          location = await boardLocation(id);
        } catch (error) {
          return { id, name, initialized: false, boardPath: "", activeRun, error: errorText(error), tasks: [] };
        }
        try {
          const { board } = await readBoardAt(location);
          const goalManagedCards = new Map<string, "approval" | "review">();
          const reviewOwners = new Map<string, { goalId: string; judged: boolean }>();
          const cardWorkers = new Map<string, string>();
          for (const goal of Object.values(goals)) {
            if (goal.projectId !== id || goalIsTerminal(goal.status)) continue;
            const currentWorker =
              typeof goal.currentWorkerThreadId === "string" &&
              goal.currentWorkerThreadId !== "" &&
              !goal.currentWorkerThreadId.startsWith("starting:")
                ? goal.currentWorkerThreadId
                : null;
            for (const card of goal.cards) {
              if (card.status === "running") {
                const worker =
                  card.workerThreadId ??
                  card.threadId ??
                  currentWorker;
                if (typeof worker === "string" && worker !== "" && !worker.startsWith("starting:")) {
                  cardWorkers.set(card.id.toUpperCase(), worker);
                }
              }
              if (card.status === "awaiting_review") {
                reviewOwners.set(card.id.toUpperCase(), {
                  goalId: goal.id,
                  judged: cardCriteriaJudged(goal, card),
                });
              }
            }
            if (goal.status === "awaiting_approval") {
              for (const card of goal.cards) goalManagedCards.set(card.id.toUpperCase(), "approval");
            } else if (goal.status === "awaiting_review") {
              for (const card of goal.cards) {
                if (card.status === "awaiting_review") {
                  goalManagedCards.set(card.id.toUpperCase(), "review");
                }
              }
            }
          }
          const groupNames = new Map<string, string>();
          if (Array.isArray(board.groups)) {
            for (const rawGroup of board.groups as Array<Record<string, unknown>>) {
              if (typeof rawGroup.id === "string" && typeof rawGroup.name === "string") {
                groupNames.set(rawGroup.id, rawGroup.name);
              }
            }
          }
          const tasks = boardTasks(board)
            .filter((task) => task.state !== "done" && task.state !== "cancelled")
            .flatMap((task) => {
              const managed = goalManagedCards.get(task.id.toUpperCase());
              if (
                (managed === "approval" && task.state === "proposed") ||
                (managed === "review" && task.state === "review")
              ) {
                // The active Goal already represents this human gate in `needs`; avoid duplicate rows.
                return [];
              }
              const unmet = kanvasUnmetDeps(board, task);
              const blocked =
                task.state === "blocked" || (task.state === "todo" && unmet.length > 0);
              const threadId =
                cardWorkers.get(task.id.toUpperCase()) ??
                spawnedCards.get(cardClaimKey(location, task.id))?.threadId ??
                kanvasTaskWorkerThread(board, task.id);
              if (task.state === "proposed" || task.state === "review") {
                const owner = reviewOwners.get(task.id.toUpperCase());
                cardNeeds.push({
                  projectId: id,
                  projectName: name,
                  taskId: task.id,
                  title: task.title,
                  label: task.state === "proposed" ? "Needs approval" : "Needs review",
                  waitingSince: kanvasTaskWaitingSince(board, task.id),
                  judged: owner?.judged ?? false,
                  goalId: owner?.goalId ?? null,
                });
              }
              const groupName =
                task.group === undefined ? undefined : groupNames.get(task.group);
              return [
                {
                  id: task.id,
                  title: task.title,
                  state: task.state,
                  ...(task.group === undefined ? {} : { group: task.group }),
                  ...(groupName === undefined ? {} : { groupName }),
                  ...(groupName !== undefined && isLegacyRunGroupName(groupName)
                    ? { legacyGroup: true }
                    : {}),
                  ...(task.kind === undefined ? {} : { kind: task.kind }),
                  ...(threadId === null ? {} : { threadId }),
                  ready: task.state === "todo" && unmet.length === 0,
                  blocked,
                },
              ];
            });
          return {
            id,
            name,
            initialized: true,
            boardPath: location.path,
            activeRun,
            error: null,
            tasks,
          };
        } catch (error) {
          if (errorText(error).startsWith("No kanvas.json at ")) {
            return { id, name, initialized: false, boardPath: location.path, activeRun, error: null, tasks: [] };
          }
          return {
            id,
            name,
            initialized: true,
            boardPath: location.path,
            activeRun,
            error: errorText(error),
            tasks: [],
          };
        }
      }),
    );
    const projectNames = new Map(projects.map((project) => [project.id, project.name]));
    type OverviewNeed = {
      key: string;
      source: "card" | "goal" | "proposal";
      id: string;
      projectId: string;
      projectName: string;
      title: string;
      label: string;
      taskId: string | null;
      waitingSince: number | null;
      judged?: boolean;
      goalId?: string | null;
      planGate?: boolean;
    };
    const needs: OverviewNeed[] = cardNeeds.map((need) => ({
      key: `card:${need.projectId}:${need.taskId}`,
      source: "card" as const,
      id: need.taskId,
      projectId: need.projectId,
      projectName: need.projectName,
      title: need.title,
      label: need.label,
      taskId: need.taskId,
      waitingSince: need.waitingSince,
      judged: need.judged,
      goalId: need.goalId,
    }));
    const planningSessions = planningRunner.list();
    for (const goal of Object.values(goals)) {
      const projectName = projectNames.get(goal.projectId);
      if (projectName === undefined) continue;
      if (goal.status === "planning") {
        const need = planningGoalNeed(
          goal,
          projectName,
          planningTargetSession(planningSessions, goal.id),
        );
        if (need !== null) needs.push(need);
        continue;
      }
      if (
        goal.status !== "awaiting_approval" &&
        goal.status !== "awaiting_review" &&
        goal.status !== "awaiting_acceptance"
      ) {
        continue;
      }
      const awaitingCard =
        goal.status === "awaiting_review"
          ? goal.cards.find((card) => card.status === "awaiting_review")
          : undefined;
      needs.push({
        key: `goal:${goal.id}`,
        source: "goal" as const,
        id: goal.id,
        projectId: goal.projectId,
        projectName,
        title: goal.objective,
        label:
          goal.status === "awaiting_approval"
            ? "Plan awaiting approval"
            : goal.status === "awaiting_acceptance"
              ? "Goal awaiting acceptance"
              : "Acceptance awaiting review",
        taskId: awaitingCard?.id ?? null,
        waitingSince: goal.updatedAt,
        judged:
          awaitingCard !== undefined && cardCriteriaJudged(goal, awaitingCard),
        goalId: goal.id,
        planGate: goal.status === "awaiting_approval",
      });
    }
    for (const [projectId, proposals] of Object.entries(coordinatorProposals)) {
      const projectName = projectNames.get(projectId);
      if (projectName === undefined) continue;
      for (const proposal of proposals) {
        if (proposal.status !== "pending") continue;
        needs.push({
          key: `proposal:${proposal.id}`,
          source: "proposal" as const,
          id: proposal.id,
          projectId,
          projectName,
          title: proposal.title,
          label: proposal.kind === "goal" ? "Goal proposal" : "Card proposal",
          taskId: null,
          waitingSince: proposal.createdAt,
          judged: false,
          goalId: null,
        });
      }
    }
    needs.sort((a, b) => {
      const aAt = a.waitingSince ?? Number.POSITIVE_INFINITY;
      const bAt = b.waitingSince ?? Number.POSITIVE_INFINITY;
      if (aAt !== bAt) return aAt < bAt ? -1 : 1;
      return a.projectName.localeCompare(b.projectName) || a.key.localeCompare(b.key);
    });
    return { projects: rows, needs };
  }

  // Short-lived cache so every client load does not rescan every project's board.
  const NEEDS_BADGE_TTL_MS = 2000;
  type NeedsBadge = {
    count: number;
    plans: number;
    working: boolean;
    runningProjects: string[];
    first: { projectName: string; label: string; title: string } | null;
    projects: { id: string; name: string }[];
  };
  const needsBadgeCache: {
    at: number;
    value: NeedsBadge | null;
    inflight: Promise<NeedsBadge> | null;
  } = { at: 0, value: null, inflight: null };

  async function computeNeedsBadge(fresh: boolean): Promise<NeedsBadge> {
    if (
      !fresh &&
      needsBadgeCache.value !== null &&
      Date.now() - needsBadgeCache.at < NEEDS_BADGE_TTL_MS
    ) {
      return needsBadgeCache.value;
    }
    if (!fresh && needsBadgeCache.inflight !== null) return needsBadgeCache.inflight;
    let run: Promise<NeedsBadge> | null = null;
    run = (async (): Promise<NeedsBadge> => {
      try {
        const overview = await computeKanvasOverview(null);
        const oldest = overview.needs[0];
        const projects: { id: string; name: string }[] = [];
        for (const need of overview.needs) {
          if (!projects.some((project) => project.id === need.projectId)) {
            projects.push({ id: need.projectId, name: need.projectName });
          }
        }
        let working =
          Object.values(goals).some(goalIsWorking) ||
          planningRunner.list().some(planningSessionIsWorking);
        if (!working) {
          try {
            const listed = await bb.sdk.threads.list({ includeHidden: true, limit: 500 });
            working = listed.some((thread) =>
              isWorkingOrchestrateThread(thread, bb.pluginId, coordinatorThreadIds),
            );
          } catch (error) {
            bb.log.warn(`badge thread scan failed: ${errorText(error)}`);
          }
        }
        const value: NeedsBadge = {
          count: overview.needs.length,
          plans: overview.needs.filter(
            (need) => need.source === "goal" && need.label === "Plan awaiting approval",
          ).length,
          working,
          first:
            oldest === undefined
              ? null
              : { projectName: oldest.projectName, label: oldest.label, title: oldest.title },
          projects,
          runningProjects: overview.projects
            .filter((project) => project.tasks.some((task) => task.state === "doing"))
            .map((project) => project.id),
        };
        needsBadgeCache.value = value;
        needsBadgeCache.at = Date.now();
        return value;
      } finally {
        if (run !== null && needsBadgeCache.inflight === run) needsBadgeCache.inflight = null;
      }
    })();
    needsBadgeCache.inflight = run;
    return run;
  }

  const rpcHandlers: PluginRpcHandlers<typeof rpcContract> = {
    config_get: async () => ({
      values: configView(),
      defaults: { ...CONFIG_DEFAULTS },
      apiKeySet: apiKeySet(),
    }),
    config_save: async ({ values, apiKey }) => saveConfig(values as unknown as OrchestrateConfig, apiKey),
    config_reset: async (args) => resetConfig(args),
    prompts_export: async () => ({ overrides: exportPromptOverrides(configCache) }),
    prompts_import: async ({ overrides }) => {
      const patch = parsePromptOverrides(overrides);
      const saved = await saveConfig({ ...configCache, ...patch } as OrchestrateConfig);
      return { values: saved.values, applied: Object.keys(patch).length };
    },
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
    coordination_tick: async (args) => runCoordinationTick(args?.now ?? Date.now()),
    decision_config: async () => decisionConfigView(),
    decision_invocation: async ({ text }) => runDecision("invocation", text),
    decision_run_config: async ({ text }) => runDecisionRunConfig(text, "", true, true),
    preflight_advice_set: async (args) => ({ advice: await storePreflightAdvice(args) }),
    preflight_advice_get: async ({ threadId, projectId, text }) => ({
      advice: await lookupPreflightAdvice(threadId, text, projectId),
    }),
    planning_start: async (args) => ({
      session: await startPlanningSession({
        projectId: args.projectId,
        projectRoot: args.projectRoot,
        origin: { kind: args.originKind, threadId: args.originThreadId ?? null },
        targetId: args.targetId ?? null,
        mode: args.mode,
        lane: args.lane,
        autonomy: args.autonomy,
        request: args.request,
        doneWhen: args.doneWhen,
        limits: args.limits,
        planInput: args.planInput,
        attachments: args.attachments,
        definitionOfDone: args.definitionOfDone,
      }),
    }),
    planning_get: async ({ sessionId }) => ({ session: planningRunner.get(sessionId) }),
    planning_list: async ({ projectId }) => ({ sessions: planningRunner.list(projectId) }),
    planning_answer_questions: async ({ sessionId, generation, version, answers }) => ({
      session: await planningRunner.answerQuestions(sessionId, { generation, version, answers }),
    }),
    planning_first_reaction: async ({ sessionId, generation, version, text }) => ({
      session: await planningRunner.recordFirstReaction(sessionId, { generation, version, text }),
    }),
    planning_interface_pick: async ({
      sessionId,
      generation,
      version,
      optionId,
      agreementNote,
      agreesWithFirstReaction,
    }) => ({
      session: await planningRunner.chooseInterface(sessionId, {
        generation,
        version,
        optionId,
        agreementNote,
        agreesWithFirstReaction,
      }),
    }),
    planning_interface_resolve: async ({ sessionId, generation, version, action, answer, challenge, repairIds }) => ({
      session: await planningRunner.resolveInterface(sessionId, {
        generation,
        version,
        action,
        answer,
        challenge,
        repairIds,
      }),
    }),
    planning_challenge_interface: async ({ sessionId, generation, version, reason }) => ({
      session: await planningRunner.challengeInterfacePick(sessionId, { generation, version, reason }),
    }),
    planning_revise: async ({ sessionId, generation, version, feedback, challenge, stage }) => ({
      session: await planningRunner.revise(sessionId, {
        generation,
        version,
        feedback,
        challenge,
        stage,
      }),
    }),
    planning_cancel: async ({ sessionId, generation, version }) => ({
      session: await planningRunner.cancel(sessionId, { generation, version }),
    }),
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
    execution_directives_config: async () => {
      const raw = await rawDecisionConfig();
      return {
        configured: decisionConfigured(raw),
        threshold: raw.threshold,
        plainThread: configCache.executionDirectives
          .filter((directive) => directive.enabled && directive.scopes.plainThread)
          .map((directive) => ({ id: directive.id, label: directive.label })),
        orchestrateExecution: configCache.executionDirectives
          .filter((directive) => directive.enabled && directive.scopes.orchestrateExecution)
          .map((directive) => ({ id: directive.id, label: directive.label })),
      };
    },
    execution_directives_evaluate: async (args) => evaluateExecutionDirectives(args),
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
    capability_ledger: async () => ({ entries: ledgerSummaries(capabilityLedger) }),
    capability_ledger_clear: async () => {
      const cleared = Object.keys(capabilityLedger).length;
      capabilityLedger = {};
      await persistCapabilityLedger();
      bb.realtime.publish(LEDGER_CHANGED, { at: Date.now() });
      return { cleared };
    },
    run_followups: async ({ runId }) => {
      const run = goals[runId];
      if (run === undefined) {
        throw new PluginCliError(`No run "${runId}"`, { code: "run_not_found" });
      }
      if (!FOLLOW_UP_STATUSES.has(run.status)) {
        throw new PluginCliError(
          `${runLabel(run)} is ${run.status}; follow-ups can be proposed when it is complete, blocked or failed.`,
          { code: "run_not_terminal" },
        );
      }
      return proposeFollowUps(run);
    },
    thread_topology_get: async ({ threadId }) => readThreadTopology(threadId),
    thread_topology_set: async ({ threadId, lane, notify }) =>
      setThreadTopology(threadId, lane, notify === true),
    kanvas_projects: async () => ({
      projects: (await bb.sdk.projects.list({ includePersonal: false })).map(({ id, name }) => ({
        id,
        name,
      })),
    }),
    kanvas_overview: async (input) => computeKanvasOverview(input),
    needs_badge: async (input) => computeNeedsBadge(input?.fresh === true),
    thread_plan_badges: async ({ keys }) => {
      const awaitingThreads = new Set<string>();
      for (const run of Object.values(goals)) {
        if (run.status !== "awaiting_approval") continue;
        const origin = originThreadOf(run);
        if (origin !== null) awaitingThreads.add(origin);
        if (run.plannerThreadId !== null) awaitingThreads.add(run.plannerThreadId);
      }
      const badges: Record<string, { awaitingApproval: boolean }> = {};
      for (const threadId of keys) {
        badges[threadId] = { awaitingApproval: awaitingThreads.has(threadId) };
      }
      return badges;
    },
    kanvas_todo: async ({ projectId }) => {
      const location = await boardLocation(projectId);
      let board: ReturnType<typeof parseBoard>;
      try {
        ({ board } = await readBoardAt(location));
      } catch (error) {
        if (!errorText(error).startsWith("No kanvas.json at ")) throw error;
        return {
          initialized: false,
          boardPath: location.path,
          activeRun: projectActiveGoals(projectId).length > 0,
          toolingOutdated: false,
          tasks: [],
          proposed: [],
          done: [],
        };
      }
      return {
        initialized: true,
        boardPath: location.path,
        activeRun: projectActiveGoals(projectId).length > 0,
        toolingOutdated: await kanvasToolingOutdated(location),
        tasks: kanvasReadyTasks(board).map((task) => ({
          id: task.id,
          title: task.title,
          ...(task.group === undefined ? {} : { group: task.group }),
        })),
        proposed: boardTasks(board)
          .filter((task) => task.state === "proposed")
          .map((task) => ({ id: task.id, title: task.title })),
        done: boardTasks(board)
          .filter((task) => task.state === "done")
          .map((task) => ({
            id: task.id,
            title: task.title,
            ...(task.group === undefined ? {} : { group: task.group }),
          })),
      };
    },
    kanvas_approve_tasks: async ({ projectId, taskIds }) => {
      const location = await boardLocation(projectId);
      let approved = 0;
      await mutateGoalBoard(location, (board) => {
        const targets: Array<Record<string, unknown>> = [];
        for (const raw of taskIds) {
          const task = boardTaskObject(board, raw);
          if (task === undefined) {
            throw new Error(`Kanvas card ${raw} was not found in ${location.path}.`);
          }
          if (task.state === "proposed") targets.push(task);
          else if (task.state !== "todo") {
            throw new Error(
              `Kanvas card ${String(task.id ?? raw)} is ${String(task.state ?? "unknown")}, not proposed — cannot approve.`,
            );
          }
        }
        approved = 0;
        for (const task of targets) {
          if (task.state !== "proposed") continue;
          task.state = "todo";
          delete task.started;
          approved += 1;
        }
      }, "human");
      return { approved };
    },
    kanvas_complete_tasks: async ({ projectId, taskIds }) => {
      const location = await boardLocation(projectId);
      let completed = 0;
      let settledBoard: Record<string, unknown> | null = null;
      await mutateGoalBoard(location, (board) => {
        const targets: Array<Record<string, unknown>> = [];
        for (const raw of taskIds) {
          const task = boardTaskObject(board, raw);
          if (task === undefined) {
            throw new Error(`Kanvas card ${raw} was not found in ${location.path}.`);
          }
          if (task.state === "review") targets.push(task);
          else if (task.state !== "done") {
            throw new Error(
              `Kanvas card ${String(task.id ?? raw)} is ${String(task.state ?? "unknown")}, not in review — cannot mark done.`,
            );
          }
        }
        completed = 0;
        for (const task of targets) {
          const owner = awaitingReviewOwner(projectId, String(task.id ?? ""));
          if (owner !== null && cardCriteriaJudged(owner.goal, owner.card)) {
            throw new PluginCliError(
              `Kanvas card ${String(task.id ?? "")} has judged criteria: mark it done by accepting with a citation in the ${runLabel(owner.goal)} bar (or run_accept / bb orchestrate goal-accept --comment "..."). The board was not changed.`,
              { code: "review_citation_required" },
            );
          }
        }
        for (const task of targets) {
          if (task.state !== "review") continue;
          task.state = "done";
          completed += 1;
        }
        settledBoard = board;
      }, "human");
      if (settledBoard !== null) await reconcileBoardDoneCards(projectId, location, settledBoard);
      return { completed };
    },
    kanvas_chain_preview: async ({ projectId, taskIds }) => {
      const location = await boardLocation(projectId);
      const { board } = await readBoardAt(location);
      return chainPreviewFor(projectId, location, board, taskIds);
    },
    kanvas_adopt_chain: async ({ projectId, taskIds, finalCheck, limits, startMode }) => {
      const goal = await adoptKanvasChain({
        projectId,
        taskIds,
        ...(finalCheck === undefined ? {} : { finalCheck }),
        ...(limits === undefined ? {} : { limits }),
        ...(startMode === undefined ? {} : { startMode }),
      });
      return { goal: goalViewWithSync(goal) };
    },
    kanvas_archive_cards: async ({ projectId, taskIds }) => ({
      archived: await archiveKanvasCards(projectId, taskIds),
    }),
    goal_archive: async ({ projectId, runId }) => archiveGoalRecord(projectId, runId),
    archive_list: async ({ projectId }) => archiveList(projectId),
    archive_restore: async ({ projectId, kind, archivedId }) => {
      const result = await restoreArchive(projectId, kind, archivedId);
      return {
        restored: result.restored,
        cards: result.cards,
        goal: result.goal === null ? null : goalViewWithSync(result.goal),
      };
    },
    kanvas_init: async ({ projectId }) => initKanvasAt(await boardLocation(projectId)),
    kanvas_run_card: async ({ taskId, projectId }) => {
      const location = await boardLocation(projectId);
      const { board } = await readBoardAt(location);
      const wanted = taskId.toLowerCase();
      const task = boardTasks(board).find((item) => item.id.toLowerCase() === wanted);
      if (task === undefined) throw new Error(`Kanvas card ${taskId} was not found in ${location.path}.`);
      const owner = projectActiveGoals(projectId).find((goal) =>
        goal.cards.some((card) => card.id.toLowerCase() === wanted),
      );
      if (owner !== undefined) {
        throw new Error(
          `Kanvas card ${task.id} is owned by active ${runLabel(owner)} ${owner.id} (${owner.status}) — use the ${runLabel(owner)} bar or pause/stop it instead of spawning a separate card worker.`,
        );
      }
      if (task.state !== "todo") {
        throw new Error(`Kanvas card ${task.id} is ${task.state}, not todo — refusing to spawn.`);
      }
      const started = (task as Record<string, unknown>).started;
      if (started !== null && started !== undefined && typeof started === "object") {
        throw new Error(
          `Kanvas card ${task.id} already has an active card worker claim (started) — wait for it or clear the started claim before spawning another worker.`,
        );
      }
      const unmet = kanvasUnmetDeps(board, task);
      if (unmet.length > 0) {
        throw new Error(
          `Kanvas card ${task.id} is blocked by unfinished dependencies (${unmet.join(", ")}) — refusing to spawn.`,
        );
      }
      return spawnKanvasCardWorker({ task, location, projectId, claimBoard: true });
    },
    goal_get: async ({ projectId }) => {
      const goal = latestGoal(projectId);
      return { goal: goal === undefined ? null : goalViewWithSync(goal) };
    },
    goal_create: async ({ projectId, objective, doneWhen, limits, planInput, attachments, startMode, reviewPolicy, autonomy, planningMode, gitCommit, gitBranch, gitPush }) => ({
      goal: goalViewWithSync(
        await createGoal({
          projectId,
          objective,
          ...(doneWhen === undefined ? {} : { doneWhen }),
          ...(limits === undefined ? {} : { limits }),
          ...(planInput === undefined ? {} : { planInput }),
          ...(attachments === undefined ? {} : { attachments }),
          ...(startMode === undefined ? {} : { startMode }),
          ...(reviewPolicy === undefined ? {} : { reviewPolicy }),
          ...(autonomy === undefined ? {} : { autonomy }),
          ...(planningMode === undefined ? {} : { planningMode }),
          ...(gitCommit === undefined ? {} : { gitCommit }),
          ...(gitBranch === undefined ? {} : { gitBranch }),
          ...(gitPush === undefined ? {} : { gitPush }),
          originThreadId: null,
        }),
      ),
    }),
    goal_approve: async ({ projectId, planVersion, planGeneration }) => ({
      goal: goalViewWithSync(await approveGoal(projectId, planVersion, planGeneration)),
    }),
    goal_request_changes: async ({ projectId, comment, annotations, inputs }) => ({
      goal: goalViewWithSync(await requestGoalChanges(projectId, { comment, annotations, inputs })),
    }),
    goal_pause: async ({ projectId }) => ({ goal: goalViewWithSync(await pauseGoal(projectId)) }),
    goal_resume: async ({ projectId }) => ({ goal: goalViewWithSync(await resumeGoal(projectId)) }),
    goal_stop: async ({ projectId }) => ({ goal: goalViewWithSync(await stopGoal(projectId)) }),
    goal_retry_blocked: async ({ projectId }) => ({ goal: goalViewWithSync(await retryBlockedGoal(projectId)) }),
    goal_clear: async ({ projectId, runId }) => ({ cleared: await clearGoal(projectId, runId) }),
    run_create: async (args) => {
      if (args.originThreadId === undefined) {
        throw new PluginCliError("A thread-origin Run needs the originating thread id.", {
          code: "run_origin_required",
        });
      }
      const run = await createThreadRun({
        projectId: args.projectId,
        objective: args.objective,
        ...(args.doneWhen === undefined ? {} : { doneWhen: args.doneWhen }),
        ...(args.limits === undefined ? {} : { limits: args.limits }),
        ...(args.planInput === undefined ? {} : { planInput: args.planInput }),
        ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
        originThreadId: args.originThreadId,
        lane: args.lane,
        autonomy: args.autonomy,
        ...(args.planningMode === undefined ? {} : { planningMode: args.planningMode }),
        ...(args.provenance === undefined ? {} : { provenance: args.provenance }),
      });
      return { run: goalViewWithSync(run) };
    },
    run_get: async ({ runId, threadId, projectId }) => {
      let run: GoalRecord | undefined;
      if (runId !== undefined) run = goalById(runId);
      else if (threadId !== undefined) {
        run =
          activeThreadRun(threadId) ??
          Object.values(goals)
            .filter((item) => item.origin.kind === "thread" && item.origin.threadId === threadId)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      } else if (projectId !== undefined) run = latestGoal(projectId);
      const queued =
        projectId === undefined
          ? []
          : queuedGoals(projectId).map((item) => ({
              id: item.id,
              objective: item.objective,
              createdAt: item.createdAt,
            }));
      const runs = projectId === undefined ? [] : projectActiveGoals(projectId).map(goalViewWithSync);
      const finished =
        projectId === undefined
          ? []
          : Object.values(goals)
              .filter((item) => item.projectId === projectId && goalIsTerminal(item.status))
              .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
              .slice(0, 5)
              .map(goalViewWithSync);
      return { run: run === undefined ? null : goalViewWithSync(run), queued, runs, finished };
    },
    run_list: async ({ projectId }) => ({
      runs: Object.values(goals)
        .filter((run) => run.projectId === projectId)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(goalViewWithSync),
    }),
    run_submit_plan: async ({ runId, threadId, ...payload }) => ({
      run: goalViewWithSync(await submitThreadPlan(runId, payload, threadId)),
    }),
    run_approve: async ({ runId, planVersion, planGeneration, source }) => ({
      run: goalViewWithSync(
        await approveRunInternal(runId, {
          source: source ?? "run-dialog",
          planVersion,
          planGeneration,
        }),
      ),
    }),
    run_request_changes: async ({ runId, comment, annotations, inputs }) => {
      const run = requireRunById(runId);
      return { run: goalViewWithSync(await requestGoalChanges(run.projectId, { comment, annotations, inputs }, runId)) };
    },
    run_pause: async ({ runId }) => {
      const run = requireRunById(runId);
      return { run: goalViewWithSync(await pauseGoal(run.projectId, runId)) };
    },
    run_resume: async ({ runId }) => {
      const run = requireRunById(runId);
      return { run: goalViewWithSync(await resumeGoal(run.projectId, runId)) };
    },
    run_cancel: async ({ runId }) => {
      const run = requireRunById(runId);
      try {
        return { run: goalViewWithSync(await stopGoal(run.projectId, runId)) };
      } catch (error) {
        if (error instanceof PluginCliError && error.code === "goal_terminal") {
          throw new PluginCliError(`Run ${run.id} is ${run.status}; terminal runs are read-only.`, {
            code: "run_terminal",
          });
        }
        throw error;
      }
    },
    run_retry_blocked: async ({ runId }) => {
      const run = requireRunById(runId);
      return { run: goalViewWithSync(await retryBlockedGoal(run.projectId, runId)) };
    },
    run_request_fix: async ({ runId, instruction }) => {
      const result = await requestFixWorker(runId, instruction);
      return { run: goalViewWithSync(result.run), threadId: result.threadId };
    },
    run_clear: async ({ runId }) => {
      const current = requireRunById(runId);
      return { cleared: await clearGoal(current.projectId, runId) };
    },
    run_lane_set: async ({ runId, lane }) => {
      const result = await applyRunLaneChange(runId, lane, true);
      return { run: goalViewWithSync(result.run) };
    },
    run_replan: async ({ runId, lane, reason }) => ({
      run: goalViewWithSync(
        await resetRunPlanning(runId, {
          ...(lane === undefined ? {} : { lane }),
          ...(reason === undefined ? {} : { reason }),
        }),
      ),
    }),
    run_accept: async ({ runId, comment }) => ({
      run: goalViewWithSync(await acceptRunReview(runId, comment)),
    }),
    run_reject: async ({ runId, comment }) => ({
      run: goalViewWithSync(await rejectRunReview(runId, comment)),
    }),
    run_accept_result: async ({ runId, comment }) => ({
      run: goalViewWithSync(await acceptGoalResult(runId, comment)),
    }),
    run_send_back: async ({ runId, comment }) => ({
      run: goalViewWithSync(await sendBackGoal(runId, comment)),
    }),
    intake: async (args) =>
      createIntake({
        text: args.text,
        ...(args.title === undefined ? {} : { title: args.title }),
        ...(args.kind === undefined ? {} : { kind: args.kind }),
        ...(args.deps === undefined ? {} : { deps: args.deps, strictDeps: true }),
        projectId: requireProjectId(args.projectId),
      }),
    coordinator: async (args) =>
      startCoordinator({
        message: args.message,
        ...(args.title === undefined ? {} : { title: args.title }),
        projectId: requireProjectId(args.projectId),
        parentThreadId: null,
      }),
    coordinator_state: async ({ projectId }) => coordinatorState(requireProjectId(projectId)),
    coordinator_proposal_decide: async ({
      projectId,
      id,
      action,
      autonomy,
      comment,
      annotations,
    }) =>
      decideCoordinatorProposal({
        projectId: requireProjectId(projectId),
        id,
        action,
        ...(autonomy === undefined ? {} : { autonomy }),
        ...(comment === undefined ? {} : { comment }),
        ...(annotations === undefined ? {} : { annotations }),
      }),
    coordinator_checkin_create: async ({
      projectId,
      name,
      cron,
      timezone,
      message,
      autoCreateGoals,
      autoApprovePlan,
      autonomy,
    }) =>
      createCoordinatorCheckin({
        projectId: requireProjectId(projectId),
        cron,
        timezone,
        autoCreateGoals,
        autoApprovePlan,
        autonomy,
        ...(name === undefined ? {} : { name }),
        ...(message === undefined ? {} : { message }),
      }),
    coordinator_checkin_update: async ({
      projectId,
      automationId,
      name,
      cron,
      timezone,
      message,
      autoCreateGoals,
      autoApprovePlan,
      autonomy,
    }) =>
      updateCoordinatorCheckin({
        projectId: requireProjectId(projectId),
        automationId,
        cron,
        timezone,
        autoCreateGoals,
        autoApprovePlan,
        autonomy,
        ...(name === undefined ? {} : { name }),
        ...(message === undefined ? {} : { message }),
      }),
    coordinator_checkin_delete: async ({ projectId, automationId }) =>
      deleteCoordinatorCheckin(requireProjectId(projectId), automationId),
    digest_get: async ({ projectId }) => digestView(requireProjectId(projectId)),
    digest_clear: async ({ projectId }) => ({ cleared: await clearProjectDigest(requireProjectId(projectId)) }),
    rules_get: async ({ projectId }) => ({ projectId, rules: projectRulesFor(projectId) }),
    rules_save: async ({ projectId, rules }) => {
      const parsed: ProjectRule[] = [];
      const ids = new Set<string>();
      for (const raw of rules) {
        const result = parseProjectRule(raw);
        if (!result.ok) throw new PluginCliError(result.error, { code: "rule_invalid" });
        if (ids.has(result.rule.id)) {
          throw new PluginCliError(`Duplicate rule id "${result.rule.id}".`, { code: "rule_invalid" });
        }
        ids.add(result.rule.id);
        parsed.push(result.rule);
      }
      if (parsed.length > MAX_PROJECT_RULES) {
        throw new PluginCliError(`At most ${MAX_PROJECT_RULES} rules per project.`, { code: "rule_invalid" });
      }
      return { projectId, rules: await saveProjectRules(projectId, parsed) };
    },
    auto_follow_get: async () => ({
      policy: autoFollowPolicy,
      log: autoFollowLog,
      metrics: await autoFollowMetrics(),
    }),
    auto_follow_set: async (input) => ({ policy: await saveAutoFollowPolicy({ ...input }) }),
  };
  bb.rpc.register(rpcContract, rpcHandlers);

  // ---- execution directives: plain-thread hook + session instruction contribution ----
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    try {
      if (ctx.initiator !== "user") return { action: "proceed" as const };
      if (ctx.originPluginId === bb.pluginId) return { action: "proceed" as const };
      const threadId = ctx.thread?.id;
      if (typeof threadId !== "string") return { action: "proceed" as const };
      // Threads spawned by Orchestrate already get execution directives from spawnRole/watcher
      // paths; never classify their follow-up messages again.
      if (watched[threadId] !== undefined) {
        clearPlainDirectiveMatch(threadId);
        return { action: "proceed" as const };
      }
      const text = ctx.input?.text ?? "";
      if (text.trim() === "" || isOrchestrateCommandText(text)) {
        clearPlainDirectiveMatch(threadId);
        return { action: "proceed" as const };
      }
      const hasPlain = configCache.executionDirectives.some(
        (directive) => directive.enabled && directive.scopes.plainThread,
      );
      if (!hasPlain) {
        clearPlainDirectiveMatch(threadId);
        return { action: "proceed" as const };
      }
      const projectId = typeof ctx.project?.id === "string" ? ctx.project.id : null;
      const directiveIds = takeDirectiveAdvice(threadId, text, projectId);
      if (directiveIds === null) {
        clearPlainDirectiveMatch(threadId);
        return { action: "proceed" as const };
      }
      const enabledIds = directiveIds.filter((id) =>
        configCache.executionDirectives.some(
          (directive) =>
            directive.id === id && directive.enabled && directive.scopes.plainThread,
        ),
      );
      if (enabledIds.length === 0) {
        clearPlainDirectiveMatch(threadId);
        return { action: "proceed" as const };
      }
      plainDirectiveMatches.set(threadId, { ids: enabledIds, at: Date.now() });
      void bb.sdk.threads
        .updatePluginMetadata({ threadId, set: { executionDirectiveIds: enabledIds } })
        .catch((cause: unknown) => {
          bb.log.warn(`execution directive metadata update failed: ${errorText(cause)}`);
        });
      return { action: "proceed" as const };
    } catch (cause) {
      bb.log.warn(`execution directives dispatch hook failed: ${errorText(cause)}`);
      return { action: "proceed" as const };
    }
  });
  bb.agents.contributeInstructions(({ threadId }) => {
    const entry = plainDirectiveMatches.get(threadId);
    if (entry === undefined) return null;
    if (Date.now() - entry.at > PLAIN_DIRECTIVE_MATCH_TTL_MS) {
      clearPlainDirectiveMatch(threadId);
      return null;
    }
    return plainThreadPrependBlock(configCache.executionDirectives, new Set(entry.ids));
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
      let tuple = await resolveRoleTuple(role, context.threadId ?? null);
      const stageOverride = stageReasoningOverride(stage);
      if (stageOverride !== undefined) tuple = { ...tuple, reasoningLevel: stageOverride };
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
      rejectCoordinatorDirectStart(context.threadId, "orchestrate_spawn");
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
    name: "orchestrate_coordinator",
    description:
      "Start or resume the project's coordinator thread: a persistent agent bound to the `coordinator` stage that proposes Goals and cards for human approval via orchestrate_propose, reports status and follows up. Resends fresh project digest, current state and the message to the existing coordinator thread unless it is gone/archived; nothing starts before approval in the Coordinator dialog, and plans still need human approval from the run's state line.",
    presentation: {
      label: { pending: "Starting project coordinator", completed: "Started project coordinator" },
    },
    parameters: z.object({
      message: z.string().trim().min(1).max(4000),
      title: z.string().trim().max(140).optional(),
      projectId: z.string().optional(),
    }),
    async execute({ message, title, projectId }, context) {
      rejectCoordinatorRecursion(context.threadId, "orchestrate_coordinator");
      const result = await startCoordinator({
        message,
        ...(title === undefined ? {} : { title }),
        projectId: projectId ?? requireProjectId(context.projectId),
        parentThreadId: context.threadId ?? null,
      });
      return JSON.stringify(result);
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_intake",
    description:
      "Turn free-form feedback or a request into a proposed Kanvas card on this project's board — never runnable until the human approves it. Idempotent per source text; an optional kind must match a configured task route, and optional deps lists existing Kanvas card ids the card waits for.",
    presentation: {
      label: { pending: "Recording intake", completed: "Recorded intake" },
    },
    parameters: z.object({
      text: z.string().trim().min(1).max(INTAKE_MAX_TEXT),
      title: z.string().trim().max(140).optional(),
      kind: z.string().trim().max(32).optional(),
      deps: z.array(z.string().trim().min(1)).max(COORDINATOR_CARD_DEPS_MAX).optional(),
      projectId: z.string().optional(),
    }),
    async execute({ text, title, kind, deps, projectId }, context) {
      rejectCoordinatorDirectStart(context.threadId, "orchestrate_intake");
      const result = await createIntake({
        text,
        ...(title === undefined ? {} : { title }),
        ...(kind === undefined ? {} : { kind }),
        ...(deps === undefined ? {} : { deps, strictDeps: true }),
        projectId: projectId ?? requireProjectId(context.projectId),
      });
      return JSON.stringify(result);
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_propose",
    description:
      "Queue a Goal or Kanvas card proposal for the human to approve in the Coordinator dialog. Nothing starts until they approve it, unless a check-in policy passes its policyToken with kind \"goal\" to auto-create that Goal. kind \"goal\" takes objective (plus optional title/doneWhen/limits/planInput); kind \"card\" takes text (plus optional title/taskKind matching a configured route, and deps: existing Kanvas card ids this card must wait for, applied as the card's dependencies on approval). Pending duplicates are reused instead of adding a second proposal; proposals matching an open Kanvas card or unfinished Goal return created:false with duplicateOf.",
    presentation: {
      label: { pending: "Proposing work", completed: "Proposed work for approval" },
    },
    parameters: z.object({
      kind: z.enum(["goal", "card"]),
      title: z.string().trim().max(140).optional(),
      objective: z.string().trim().max(COORDINATOR_GOAL_OBJECTIVE_MAX).optional(),
      doneWhen: z.string().trim().max(COORDINATOR_GOAL_TEXT_MAX).optional(),
      limits: z.string().trim().max(COORDINATOR_GOAL_TEXT_MAX).optional(),
      planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
      text: z.string().trim().max(INTAKE_MAX_TEXT).optional(),
      taskKind: z.string().trim().max(32).optional(),
      deps: z.array(z.string().trim().min(1)).max(COORDINATOR_CARD_DEPS_MAX).optional(),
      policyToken: z.string().trim().max(128).optional(),
      projectId: z.string().optional(),
    }),
    async execute(
      { kind, title, objective, doneWhen, limits, planInput, text, taskKind, deps, policyToken, projectId },
      context,
    ) {
      const result = await proposeCoordinatorWork({
        projectId: projectId ?? requireProjectId(context.projectId),
        threadId: context.threadId ?? null,
        kind,
        ...(title === undefined ? {} : { title }),
        ...(objective === undefined ? {} : { objective }),
        ...(doneWhen === undefined ? {} : { doneWhen }),
        ...(limits === undefined ? {} : { limits }),
        ...(planInput === undefined ? {} : { planInput }),
        ...(text === undefined ? {} : { text }),
        ...(taskKind === undefined ? {} : { taskKind }),
        ...(deps === undefined ? {} : { deps }),
        ...(policyToken === undefined ? {} : { policyToken }),
      });
      const autoCreated = "autoCreated" in result && result.autoCreated === true;
      const duplicateOf = "duplicateOf" in result ? result.duplicateOf : null;
      return JSON.stringify({
        ...result,
        awaitingApproval: !autoCreated && duplicateOf === null,
        note: autoCreated
          ? "Goal created automatically by the check-in policy; its plan follows the policy's auto-approve setting."
          : duplicateOf !== null
            ? `Already open as ${duplicateOf.kind} ${duplicateOf.id} (${duplicateOf.state}): ${duplicateOf.title}. Not queued again.`
            : result.policyApplied === false
              ? "The policy token is not active; queued for the human in the Coordinator dialog."
              : "Queued for the human in the Coordinator dialog; nothing runs until they approve it.",
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_digest",
    description:
      "Read the plugin-owned project digest: compact outcomes of past terminal Runs/Goals (objective, status, verified cards, blocker note). It is already injected into planners and the coordinator.",
    presentation: {
      label: { pending: "Reading project digest", completed: "Read project digest" },
    },
    parameters: z.object({ projectId: z.string().optional() }),
    async execute({ projectId }, context) {
      return JSON.stringify(digestView(projectId ?? requireProjectId(context.projectId)));
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_escalate",
    description:
      'Park a card with a typed escalation when a blocking decision, scope question or conflict needs an answer you cannot settle alone. target "human" waits for the human; target "coordinator" queues a wake for the project coordinator thread. The card blocks for Retry blocked; call it and end your turn instead of guessing or continuing. Omit cardKey when this thread is the card worker.',
    presentation: {
      label: { pending: "Escalating the card", completed: "Escalated the card" },
    },
    parameters: z.object({
      cardKey: z.string().trim().min(1).max(40).optional(),
      kind: z.enum(ESCALATION_KINDS).default("question"),
      target: z.enum(ESCALATION_TARGETS).default("human"),
      text: z.string().trim().min(1).max(ESCALATION_TEXT_MAX),
      projectId: z.string().optional(),
    }),
    async execute({ cardKey, kind, target, text, projectId }, context) {
      const result = await escalateCard({
        projectId: projectId ?? requireProjectId(context.projectId),
        threadId: context.threadId ?? null,
        ...(cardKey === undefined ? {} : { cardKey }),
        kind,
        target,
        text,
      });
      return JSON.stringify(result);
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_goal",
    description:
      "Start an Orchestrate Goal for the project (board-origin, autonomous command-verified): spawns a planner thread that decomposes the objective into verified Kanvas cards. The plan awaits human approval before the goal runner executes cards. startMode \"queue\" (default) waits for Goals still in setup to get their plan approved; \"parallel\" starts planning now while approved Goals run their cards (one worker at a time on the shared repo). For a thread-owned task where this thread shapes, plans, asks the human and reviews, use orchestrate_run instead.",
    presentation: {
      label: { pending: "Starting orchestration goal", completed: "Started orchestration goal" },
    },
    parameters: z.object({
      objective: z.string().trim().min(3).max(600),
      doneWhen: z.string().trim().max(1000).optional(),
      limits: z.string().trim().max(1000).optional(),
      planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
      attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).optional(),
      startMode: z.enum(["queue", "parallel"]).default("queue"),
      reviewPolicy: reviewPolicySchema.optional(),
      autonomy: runAutonomySchema.optional(),
      planningMode: planningModeSchema.optional(),
      gitCommit: gitCommitPolicySchema.optional(),
      gitBranch: gitBranchPolicySchema.optional(),
      gitPush: gitPushPolicySchema.optional(),
      projectId: z.string().optional(),
    }),
    async execute({ objective, doneWhen, limits, planInput, attachments, startMode, reviewPolicy, autonomy, planningMode, gitCommit, gitBranch, gitPush, projectId }, context) {
      rejectCoordinatorDirectStart(context.threadId, "orchestrate_goal");
      const goal = await createGoal({
        projectId: projectId ?? context.projectId,
        objective,
        ...(doneWhen === undefined ? {} : { doneWhen }),
        ...(limits === undefined ? {} : { limits }),
        ...(planInput === undefined ? {} : { planInput }),
        ...(attachments === undefined ? {} : { attachments }),
        startMode,
        ...(reviewPolicy === undefined ? {} : { reviewPolicy }),
        ...(autonomy === undefined ? {} : { autonomy }),
        ...(planningMode === undefined ? {} : { planningMode }),
        ...(gitCommit === undefined ? {} : { gitCommit }),
        ...(gitBranch === undefined ? {} : { gitBranch }),
        ...(gitPush === undefined ? {} : { gitPush }),
        originThreadId: context.threadId ?? null,
      });
      return JSON.stringify({ goal: goalViewWithSync(goal) });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_run",
    description:
      "Start a thread-origin Orchestrate Run owned by this thread. It does not spawn a planner: shape, plan, questions and plan review stay in this thread's gates, then submit the plan with orchestrate_run_plan. After human approval the runner spawns workers, guards protected paths, runs verification commands and moves Kanvas cards. Lane (lite/full) and autonomy (supervised/auto) are fixed for the run.",
    presentation: {
      label: { pending: "Starting orchestration run", completed: "Started orchestration run" },
    },
    parameters: z.object({
      objective: z.string().trim().min(3).max(600),
      doneWhen: z.string().trim().max(1000).optional(),
      limits: z.string().trim().max(1000).optional(),
      planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
      attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).optional(),
      lane: runLaneSchema.default("full"),
      autonomy: runAutonomySchema.optional(),
      planningMode: planningModeSchema.optional(),
      provenance: runConfigAdviceSchema.optional(),
      projectId: z.string().optional(),
    }),
    async execute({ objective, doneWhen, limits, planInput, attachments, lane, autonomy, planningMode, provenance, projectId }, context) {
      if (context.threadId === undefined) {
        throw new Error("orchestrate_run must run inside a thread.");
      }
      rejectCoordinatorDirectStart(context.threadId, "orchestrate_run");
      const run = await createThreadRun({
        projectId: projectId ?? context.projectId,
        objective,
        ...(doneWhen === undefined ? {} : { doneWhen }),
        ...(limits === undefined ? {} : { limits }),
        ...(planInput === undefined ? {} : { planInput }),
        ...(attachments === undefined ? {} : { attachments }),
        originThreadId: context.threadId,
        lane,
        autonomy,
        ...(planningMode === undefined ? {} : { planningMode }),
        ...(provenance === undefined ? {} : { provenance }),
      });
      return JSON.stringify({ run: goalViewWithSync(run) });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_run_plan",
    description:
      "Submit the plan for a thread-origin Run in planning. Validates the plan contract and deterministic lint (stale planGeneration and lane mismatch are rejected; an auto Run whose plan has judged criteria is downgraded to supervised with the reason recorded), then moves the Run to awaiting_approval. Only the Run's origin thread may call this.",
    presentation: {
      label: { pending: "Submitting run plan", completed: "Submitted run plan" },
    },
    parameters: runPlanPayloadSchema.extend({ runId: z.string().min(1) }),
    async execute({ runId, ...payload }, context) {
      if (context.threadId === undefined) {
        throw new Error("orchestrate_run_plan must run inside the Run's origin thread.");
      }
      const run = await submitThreadPlan(runId, payload, context.threadId);
      return JSON.stringify({
        saved: true,
        message: `Run plan saved (planGeneration ${run.planGeneration}, planVersion ${run.planVersion}) — awaiting human approval in the Run bar.`,
        run: goalViewWithSync(run),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_run_review",
    description:
      "Record the active Run or Goal task's final fresh-review evidence (reviewPolicy=lenses). Only the task's current worker thread may call it while the task is running. It requires correctness+standards lenses plus ui per the task kind's route uiLens policy (auto: planner ui flag; always/never override), unique lens entries, non-empty citations, findings=0 for verdict passed or findings>0 for verdict fixed. The runner will not accept the task without this evidence.",
    presentation: {
      label: { pending: "Recording review evidence", completed: "Recorded review evidence" },
    },
    parameters: runReviewInputSchema,
    async execute(input, context) {
      if (context.threadId === undefined) {
        throw new Error("orchestrate_run_review must run inside the task's worker thread.");
      }
      const run = await recordRunCardReview(input, context.threadId);
      return JSON.stringify({
        saved: true,
        message: `Review evidence saved for task ${input.taskKey} (${input.verdict}).`,
        run: goalViewWithSync(run),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_manual_override",
    description:
      "Record an audited manual override for Goal Sync Guard drift with a required reason. mode ack acknowledges only the current probed drift fingerprint; mode cancel_goal_and_cards stops (when active, requires stop:true) then clears the Goal through the existing primitives and marks its cards superseded. Writes a bounded audit record, one feed entry and one coordinator event.",
    presentation: {
      label: { pending: "Recording sync override", completed: "Recorded sync override" },
    },
    parameters: z.object({
      projectId: z.string().trim().min(1).max(128),
      goalId: z.string().trim().min(1).max(128).optional(),
      reason: z.string().trim().min(1).max(SYNC_MAX_REASON_LEN),
      paths: z.array(z.string().trim().min(1).max(SYNC_MAX_PATH_LEN)).max(SYNC_MAX_PATHS).optional(),
      mode: z.enum(["ack", "cancel_goal_and_cards"]).default("ack"),
      stop: z.boolean().optional(),
    }),
    async execute({ projectId, goalId, reason, paths, mode, stop }, context) {
      if (context.threadId === undefined || context.threadId.trim() === "") {
        throw new Error("orchestrate_manual_override must run inside a thread.");
      }
      const result = await runManualOverride({
        projectId,
        ...(goalId === undefined ? {} : { goalId }),
        reason,
        ...(paths === undefined ? {} : { paths }),
        mode,
        ...(stop === undefined ? {} : { stop }),
        threadId: context.threadId,
      });
      return JSON.stringify(result);
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_feed_entry",
    description:
      "Record the product feed entry for the active Run/Goal task or individually run Kanvas card you are finishing. Only the task's current worker thread may call it while the task is running. For a Run/Goal task pass runId and taskKey; for a Kanvas card run individually pass taskKey (the card id) and omit runId. Give a plain one-line sentence telling the user what changed (not the code), the change type you choose (new = new or changed, fix = fixes a bug, routine = maintenance), and an optional repo-relative screenshot path when the card changed something visible. The runner writes the feed entry when the card finishes; entries stay readable after the card, Goal and Run are archived.",
    presentation: {
      label: { pending: "Recording feed entry", completed: "Recorded feed entry" },
    },
    parameters: runFeedInputSchema,
    async execute(input, context) {
      if (context.threadId === undefined) {
        throw new Error("orchestrate_feed_entry must run inside the task's worker thread.");
      }
      if (input.runId === undefined) {
        const message = await recordStandaloneCardFeedDraft(input, context.threadId);
        return JSON.stringify({ saved: true, message });
      }
      const run = await recordRunCardFeed({ ...input, runId: input.runId }, context.threadId);
      return JSON.stringify({
        saved: true,
        message: `Feed entry saved for task ${input.taskKey} (${input.type}).`,
        run: goalViewWithSync(run),
      });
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
      if (context.threadId === undefined) {
        throw new Error("orchestrate_goal_packet must run inside the Goal's planner thread.");
      }
      const goal = await saveGoalPacket(input, context.threadId);
      return JSON.stringify({
        saved: true,
        message: `Goal plan saved for "${goalShort(goal.objective, 60)}" — awaiting human approval in Orchestrate.`,
        goal: goalViewWithSync(goal),
      });
    },
  });

  const planningToolAction = async (
    sessionId: string,
    context: { threadId?: string | undefined },
    tokens: { generation: number; version: number },
    action: PlanningInteractionAction,
  ): Promise<PlanningSession> => {
    const session = planningRunner.get(sessionId);
    if (session === null) throw new Error(`planning session ${sessionId} was not found`);
    if (session.generation !== tokens.generation) {
      throw new Error(
        `generation ${tokens.generation} does not match current generation ${session.generation}`,
      );
    }
    if (session.version !== tokens.version) {
      throw new Error(`version ${tokens.version} does not match current version ${session.version}`);
    }
    const originThreadId =
      session.origin.kind === "thread" && session.origin.threadId !== null
        ? session.origin.threadId
        : null;
    if (originThreadId !== null) {
      const currentThread =
        typeof context.threadId === "string" && context.threadId !== "" ? context.threadId : null;
      if (currentThread !== null && currentThread !== originThreadId) {
        throw new PlanningInteractionError(
          "not_origin_thread",
          "Only the planning session's origin thread may answer its gates.",
        );
      }
      const adapter = createThreadPlanningAdapter({
        runner: planningRunner,
        sessionId,
        threadId: originThreadId,
      });
      const outcome = await adapter.answer(action);
      if (outcome.session !== null) return outcome.session;
      const refreshed = planningRunner.get(sessionId);
      if (refreshed === null) throw new Error(`planning session ${sessionId} was not found`);
      return refreshed;
    }
    return applyPlanningAction(planningRunner, session, action);
  };

  bb.agents.registerTool({
    name: "orchestrate_planning_start",
    description:
      "Start a plugin-owned planning session. mode structured runs shape → plan+critic → batched questions → interface when required → deterministic lint → conditional plan review; mode one-shot runs the single-pass planner with self-audit. State, stage outputs, receipts and errors persist in SQLite and survive plugin restarts.",
    presentation: { label: { pending: "Starting planning session", completed: "Started planning session" } },
    parameters: z.object({
      request: z.string().trim().min(1).max(60000),
      projectId: z.string().trim().min(1).max(128).optional(),
      originKind: z.enum(["board", "thread"]).default("thread"),
      originThreadId: z.string().trim().max(128).nullable().optional(),
      targetId: z.string().trim().max(128).nullable().optional(),
      mode: planningModeSchema.optional(),
      lane: runLaneSchema.optional(),
      autonomy: runAutonomySchema.optional(),
      doneWhen: z.string().max(4000).optional(),
      limits: z.string().max(4000).optional(),
      planInput: z.string().max(GOAL_PLAN_INPUT_MAX).optional(),
      attachments: z.array(goalAttachmentSchema).max(GOAL_ATTACHMENT_MAX_COUNT).optional(),
      definitionOfDone: z.string().max(60000).optional(),
    }),
    async execute(input, context) {
      const projectId = input.projectId ?? context.projectId;
      if (projectId === undefined || projectId === "") {
        throw new Error("orchestrate_planning_start needs a projectId or a project context.");
      }
      const originThreadId = input.originThreadId ?? context.threadId ?? null;
      const session = await startPlanningSession({
        projectId,
        origin: { kind: input.originKind, threadId: originThreadId },
        targetId: input.targetId ?? null,
        mode: input.mode,
        lane: input.lane,
        autonomy: input.autonomy,
        request: input.request,
        doneWhen: input.doneWhen,
        limits: input.limits,
        planInput: input.planInput,
        attachments: input.attachments,
        definitionOfDone: input.definitionOfDone,
      });
      return JSON.stringify({ session });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_get",
    description: "Read one persisted planning session (stage, generation, version, outputs, receipts, errors, in-flight workflow).",
    presentation: { label: { pending: "Reading planning session", completed: "Read planning session" } },
    parameters: z.object({ sessionId: z.string().trim().min(1).max(128) }),
    async execute({ sessionId }) {
      const session = planningRunner.get(sessionId);
      if (session === null) return JSON.stringify({ session: null, interaction: null, receipts: [] });
      const originThreadId =
        session.origin.kind === "thread" && session.origin.threadId !== null
          ? session.origin.threadId
          : null;
      const interaction =
        originThreadId === null
          ? planningInteractionOf(session)
          : createThreadPlanningAdapter({
              runner: planningRunner,
              sessionId,
              threadId: originThreadId,
            }).interaction();
      return JSON.stringify({
        session,
        interaction,
        receipts: planningInteractionReceipts(session),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_answer_questions",
    description: "Record the batched answer round for a planning session waiting at the questions gate, then continue to the interface or lint stage.",
    presentation: { label: { pending: "Recording planning answers", completed: "Recorded planning answers" } },
    parameters: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      answers: z.array(z.unknown()).min(1).max(100),
    }),
    async execute(input, context) {
      return JSON.stringify({
        session: await planningToolAction(
          input.sessionId,
          context,
          { generation: input.generation, version: input.version },
          {
            kind: "questions",
            answers: input.answers as Extract<PlanningInteractionAction, { kind: "questions" }>["answers"],
          },
        ),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_first_reaction",
    description: "Record the decision-maker's first reaction verbatim before any interface proposals are shown.",
    presentation: { label: { pending: "Recording first reaction", completed: "Recorded first reaction" } },
    parameters: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      text: z.string().trim().min(1).max(4000),
    }),
    async execute(input, context) {
      return JSON.stringify({
        session: await planningToolAction(
          input.sessionId,
          context,
          { generation: input.generation, version: input.version },
          { kind: "first-reaction", text: input.text },
        ),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_interface_pick",
    description: "Record the human interface option pick as a selection receipt, then continue to deterministic plan lint.",
    presentation: { label: { pending: "Recording interface pick", completed: "Recorded interface pick" } },
    parameters: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      optionId: z.string().trim().min(1).max(64),
      agreementNote: z.string().max(2000).optional(),
      agreesWithFirstReaction: z.boolean().optional(),
    }),
    async execute(input, context) {
      return JSON.stringify({
        session: await planningToolAction(
          input.sessionId,
          context,
          { generation: input.generation, version: input.version },
          {
            kind: "interface-pick",
            optionId: input.optionId,
            ...(input.agreementNote === undefined ? {} : { agreementNote: input.agreementNote }),
            ...(input.agreesWithFirstReaction === undefined
              ? {}
              : { agreesWithFirstReaction: input.agreesWithFirstReaction }),
          },
        ),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_interface_resolve",
    description: "Resolve an interface decision gate by answering a human-decision-required/research-needed route or requesting one bounded repair-brief loop.",
    presentation: { label: { pending: "Resolving interface decision", completed: "Resolved interface decision" } },
    parameters: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      action: z.enum(["answer", "repair"]),
      answer: z.string().max(4000).optional(),
      challenge: z.string().max(4000).optional(),
      repairIds: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
    }),
    async execute(input, context) {
      return JSON.stringify({
        session: await planningToolAction(
          input.sessionId,
          context,
          { generation: input.generation, version: input.version },
          input.action === "answer"
            ? {
                kind: "interface-decision",
                action: "answer",
                answer: input.answer ?? "",
                ...(input.challenge === undefined ? {} : { challenge: input.challenge }),
              }
            : {
                kind: "interface-decision",
                action: "repair",
                repairIds: input.repairIds ?? [],
                ...(input.challenge === undefined ? {} : { challenge: input.challenge }),
              },
        ),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_challenge_interface",
    description: "Overturn a settled interface pick with a written challenge; re-grounds proposals in a new plan generation.",
    presentation: { label: { pending: "Challenging interface pick", completed: "Recorded interface challenge" } },
    parameters: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      reason: z.string().trim().min(1).max(4000),
    }),
    async execute(input, context) {
      return JSON.stringify({
        session: await planningToolAction(
          input.sessionId,
          context,
          { generation: input.generation, version: input.version },
          { kind: "interface-challenge", reason: input.reason },
        ),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_revise",
    description: "Revise a planning session (human plan changes or a blocked review): increments generation, invalidates stale workflow output and re-runs from shape or plan.",
    presentation: { label: { pending: "Revising plan", completed: "Revised plan" } },
    parameters: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1),
      version: z.number().int().min(1),
      feedback: z.string().trim().min(1).max(8000),
      challenge: z.string().max(8000).optional(),
      stage: z.enum(["shape", "plan", "lint"]).optional(),
    }),
    async execute(input, context) {
      return JSON.stringify({
        session: await planningToolAction(
          input.sessionId,
          context,
          { generation: input.generation, version: input.version },
          {
            kind: "plan-changes",
            feedback: input.feedback,
            ...(input.challenge === undefined ? {} : { challenge: input.challenge }),
            ...(input.stage === undefined ? {} : { stage: input.stage }),
          },
        ),
      });
    },
  });

  bb.agents.registerTool({
    name: "orchestrate_planning_cancel",
    description: "Cancel a planning session: invalidates any in-flight workflow output, stops the workflow run and persists the cancelled state.",
    presentation: { label: { pending: "Cancelling planning session", completed: "Cancelled planning session" } },
    parameters: z.object({
      sessionId: z.string().trim().min(1).max(128),
      generation: z.number().int().min(1).optional(),
      version: z.number().int().min(1).optional(),
    }),
    async execute({ sessionId, generation, version }) {
      return JSON.stringify({
        session: await planningRunner.cancel(sessionId, { generation, version }),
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
      "Ask the optional configured System One decision model for an advisory classification. Kinds: invocation (orchestrate vs direct for a user request), preflight (direct vs lite vs full orchestrate), plan-review (whether a fresh independent plan review is warranted beyond deterministic lint), goal (goal vs orchestrate vs direct), goal-plan (looks_ready vs needs_attention for a goal card plan), planning-mode (one-shot vs structured planning strategy for a Run/Goal from its complexity), run-config (lane lite/full and autonomy supervised/auto for a Run). Advisory only: deterministic rules, hard triggers and human choices always win. If status is error (including setup), continue without the decision model and follow the deterministic rules.",
    presentation: { label: { pending: "Asking the decision model", completed: "Decision model answered" } },
    parameters: z.object({
      kind: decisionKindSchema,
      subject: z.string().trim().min(1).max(6000),
      context: z.string().trim().max(4000).optional(),
      withInvocation: z.boolean().optional(),
    }),
    async execute({ kind, subject, context, withInvocation }) {
      if (kind === "run-config") {
        const result = await runDecisionRunConfig(subject, context ?? "", withInvocation === true);
        if (result.status === "ok") {
          return JSON.stringify({
            ...result,
            advisory: true,
            note: "Advisory only: deterministic rules, hard triggers and human choices still win. Auto requires a command for every criterion.",
          });
        }
        const copy = decisionErrorCopy(result.error);
        return JSON.stringify({ ...result, hint: copy.hint });
      }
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
    name: "orchestrate_preflight_advice",
    description:
      "Read the pending preflight decision-model advice (lane and autonomy) recorded by the composer for this thread and the given request text. Returns {advice: null} when absent, expired or for a different request text.",
    presentation: {
      label: { pending: "Reading preflight advice", completed: "Read preflight advice" },
    },
    parameters: z.object({ text: z.string().max(1000000) }),
    async execute({ text }, context) {
      if (context.threadId === undefined) return JSON.stringify({ advice: null });
      return JSON.stringify({ advice: await lookupPreflightAdvice(context.threadId, text, context.projectId) });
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

  function coordinationStatsView(projectId: string) {
    const counters = coordinationMetrics[projectId] ?? emptyCoordinationMetrics();
    const projectGoals = Object.values(goals).filter((goal) => goal.projectId === projectId);
    const activeSlots = projectGoals
      .filter((goal) => goal.currentWorkerThreadId !== null)
      .map((goal) => {
        const card = goal.cards.find((candidate) => candidate.status === "running");
        const startedAt = card?.startedAt ?? null;
        return {
          goalId: goal.id,
          goalLabel: runLabel(goal),
          goalStatus: goal.status,
          threadId: goal.currentWorkerThreadId,
          cardId: card?.id ?? null,
          cardKey: card?.key ?? null,
          startedAt,
          elapsedMs: startedAt === null ? null : Math.max(0, Date.now() - startedAt),
        };
      });
    const humanEscalations = projectGoals.flatMap((goal) =>
      goal.cards
        .filter(
          (card) =>
            card.status === "blocked" &&
            isEscalationWait(card.lastError) &&
            !isCoordinatorEscalationWait(card.lastError),
        )
        .map((card) => ({
          goalId: goal.id,
          goalLabel: runLabel(goal),
          cardId: card.id,
          cardKey: card.key,
          title: card.title,
          question: card.lastError,
        })),
    );
    return {
      projectId,
      counters,
      slot: {
        active: activeSlots,
        queuedGoals: projectGoals.filter((goal) => goal.status === "queued").length,
      },
      humanEscalationsParked: { count: humanEscalations.length, cards: humanEscalations },
      planningAuto: {
        structured: counters.planningAutoStructured,
        oneShot: counters.planningAutoOneShot,
      },
    };
  }

  // ---- CLI --------------------------------------------------------------
  const jsonOption = {
    json: { type: "boolean" as const, description: "Emit machine-readable JSON" },
  };
  const readAttachmentFiles = async (raw: unknown): Promise<GoalAttachment[]> => {
    const paths = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.map(String) : [];
    const attachments: GoalAttachment[] = [];
    for (const filePath of paths) {
      const content = await readFile(resolve(filePath), "utf8");
      const attachment: GoalAttachment = { name: basename(filePath), content };
      const issue = validateGoalAttachment(attachment);
      if (issue !== null) {
        throw new PluginCliError(issue, { code: "attachment_invalid" });
      }
      attachments.push(attachment);
    }
    return attachments;
  };
  const proposalRow = (item: CoordinatorProposal) => ({
    ...proposalView(item),
    status: item.status,
    decidedAt: item.decidedAt ?? null,
  });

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
              const stageOverride = stageReasoningOverride(binding.stage);
              if (stageOverride !== undefined) tuple = { ...tuple, reasoningLevel: stageOverride };
              described.push({
                stage: binding.stage,
                role: binding.role,
                inherit: role?.inherit === true,
                providerId: tuple.providerId,
                model: tuple.model,
                reasoningLevel: tuple.reasoningLevel,
                reasoningOverride: binding.reasoningLevel ?? "",
                instructions: role?.instructions ?? "",
              });
            }
            const text = described
              .map((stage) =>
                stage.role === ""
                  ? `${stage.stage} -> (unbound)`
                  : `${stage.stage} -> ${stage.role} ${stage.inherit ? "inherit" : `${stage.providerId}/${stage.model} reasoning=${stage.reasoningLevel}`}${stage.reasoningOverride === "" ? "" : ` (stage override reasoning=${stage.reasoningOverride})`}`,
              )
              .join("\n");
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(described) : text };
          },
        }),
        routes: cliCommand({
          summary: "Show configured task-kind routes (kind -> worker stage, UI lens policy, extra custom review lenses, escalation, review, verify and acceptance stages)",
          options: { ...jsonOption },
          async run(input) {
            const routes = configCache.taskRoutes;
            const text =
              routes.length === 0
                ? "No task routes configured; every task spawns the worker stage."
                : routes
                    .map(
                      (route) =>
                        `${route.kind} -> ${route.stage}${route.lenses.length === 0 ? "" : ` + lenses: ${route.lenses.join(",")}`}${route.uiLens === "auto" ? "" : ` (ui lens: ${route.uiLens})`}${route.escalateStage === "" ? "" : ` (on failure -> ${route.escalateStage})`}${route.reviewStage === "" ? "" : ` (review -> ${route.reviewStage})`}${route.verifyStage === "" ? "" : ` (verify -> ${route.verifyStage})`}${route.acceptanceStage === "" ? "" : ` (acceptance -> ${route.acceptanceStage})`}`,
                    )
                    .join("\n");
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(routes) : text };
          },
        }),
        lenses: cliCommand({
          summary: "List custom review lenses available to task-kind routes",
          options: { ...jsonOption },
          async run(input) {
            const lenses = configCache.reviewLenses;
            const text =
              lenses.length === 0
                ? "No custom review lenses (built-in: correctness, standards, ui)."
                : lenses.map((lens) => `${lens.name}: ${lens.prompt}`).join("\n\n");
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(lenses) : text };
          },
        }),
        ledger: cliCommand({
          summary: "Show observed outcomes per task kind/stage/role/model (capability ledger) or clear it",
          options: {
            ...jsonOption,
            clear: { type: "boolean", description: "Clear all recorded capability entries" },
          },
          async run(input) {
            if (input.options.clear === true) {
              const cleared = Object.keys(capabilityLedger).length;
              capabilityLedger = {};
              await persistCapabilityLedger();
              return {
                exitCode: 0,
                stdout: input.options.json ? JSON.stringify({ cleared }) : `Cleared ${cleared} capability record(s)`,
              };
            }
            const entries = ledgerSummaries(capabilityLedger);
            const text =
              entries.length === 0
                ? "Capability ledger is empty."
                : entries
                    .map(
                      (entry) =>
                        `${entry.kind === "" ? "" : `kind=${entry.kind} `}${entry.stage} (${entry.role}) ${entry.providerId}/${entry.model} reasoning=${entry.reasoningLevel}: ${entry.passes}/${entry.passes + entry.failures} passed, ${entry.rejections} rejected, ${entry.escalations} escalated, avg ${Math.round(entry.avgMs)}ms`,
                    )
                    .join("\n");
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify(entries) : text };
          },
        }),
        followups: cliCommand({
          summary: "Propose follow-ups from a Run's review backlog, blocked cards or run error (followUpMode: a grouped follow-up Goal proposal by default, or proposed Kanvas cards)",
          positionals: [{ name: "runId", description: "Run id (defaults to the project's latest run)", required: false }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const runId = input.positionals.runId;
            let run = runId === undefined ? undefined : goals[runId];
            if (run === undefined && runId === undefined) {
              const projectId = input.options.project ?? context.projectId;
              if (projectId === undefined) {
                throw new PluginCliError("No project id available", {
                  code: "project_required",
                  hint: "Run from a project thread or pass --project <id>.",
                });
              }
              run = latestGoal(projectId);
            }
            if (run === undefined) {
              throw new PluginCliError(`No run "${runId ?? "active"}"`, { code: "run_not_found" });
            }
            const result = await proposeFollowUps(run);
            const staleNote = result.stale !== undefined && result.stale > 0 ? ` (${result.stale} stale finding(s) skipped)` : "";
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : result.created.length > 0
                  ? `Proposed ${result.created.length} follow-up card(s) on Kanvas for human approval: ${result.created.map((card) => `${card.id} ${card.title}`).join(" | ")}`
                  : result.proposal !== undefined
                    ? `Proposed follow-up Goal ${result.proposal.id} for approval in Coordinator: ${result.proposal.title}${result.reason === "existing-proposal" ? " (already pending)" : ""}${staleNote}`
                    : result.goal !== undefined && result.reason === "existing"
                      ? `Follow-up goal already exists: ${result.goal.id} ${result.goal.title}${staleNote}`
                      : result.goal !== undefined
                        ? `Started follow-up goal ${result.goal.id}: ${result.goal.title}${staleNote}`
                        : `No new follow-ups to propose${result.reason === undefined ? "" : ` (${result.reason})`}${staleNote}.`,
            };
          },
        }),
        "stage-set": cliCommand({
          summary: "Bind a stage to a role (role '-' or 'none' unbinds it)",
          positionals: [
            { name: "stage", description: "Stage name", required: true },
            { name: "role", description: "Role name, or none", required: true },
          ],
          options: {
            reasoning: {
              type: "string",
              description: "Optional reasoning override for this stage (empty clears it)",
            },
            ...jsonOption,
          },
          async run(input) {
            const stage = input.positionals.stage;
            const wanted = input.positionals.role;
            const role = wanted === "none" || wanted === "-" ? "" : wanted;
            const existing = listStageBindings().find((binding) => binding.stage === stage);
            const reasoningOption = input.options.reasoning;
            const reasoningLevel =
              role === ""
                ? ""
                : reasoningOption === undefined
                  ? (existing?.reasoningLevel ?? "")
                  : reasoningOption.trim();
            const next = listStageBindings()
              .filter((binding) => binding.stage !== stage)
              .concat([
                {
                  stage,
                  role,
                  ...(reasoningLevel === "" ? {} : { reasoningLevel }),
                },
              ]);
            const bindings = await saveStageBindings(next);
            const bound = bindings.find((binding) => binding.stage === stage);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(bound ?? { stage, role: "" })
                : bound?.role === ""
                  ? `${stage} -> (unbound)`
                  : `${stage} -> ${bound?.role}${bound?.reasoningLevel ? ` (reasoning override ${bound.reasoningLevel})` : ""}`,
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
              description: "Extra instructions prepended to the stage/spawn prompt and appended to the bound review/verify/acceptance workflow prompts",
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
          async run(input, context) {
            const overrides = await workflowPromptOverrides(context.projectId);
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
        "prompts-export": cliCommand({
          summary: "Export customized prompt overrides as JSON (stdout or --file)",
          options: { file: { type: "string", description: "Write the JSON to this file instead of stdout" } },
          async run(input) {
            const payload = `${JSON.stringify(exportPromptOverrides(configCache), null, 2)}\n`;
            const file = input.options.file;
            if (file === undefined || file === "") return { exitCode: 0, stdout: payload };
            await mkdir(resolve(file, ".."), { recursive: true });
            await writeFile(resolve(file), payload, "utf8");
            return { exitCode: 0, stdout: `Exported prompt overrides to ${resolve(file)}\n` };
          },
        }),
        "prompts-import": cliCommand({
          summary: "Import prompt overrides from a JSON file exported by prompts-export",
          options: {
            file: { type: "string", required: true, description: "Path to the JSON override map" },
            ...jsonOption,
          },
          async run(input) {
            const raw = await readFile(resolve(input.options.file), "utf8");
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              throw new PluginCliError("Prompt override file is not valid JSON.", { code: "prompts_import_invalid" });
            }
            const patch = parsePromptOverrides(parsed);
            const saved = await saveConfig({ ...configCache, ...patch } as OrchestrateConfig);
            const applied = Object.keys(patch).length;
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify({ applied, values: saved.values }) : `Applied ${applied} prompt override(s).`,
            };
          },
        }),
        rules: cliCommand({
          summary: "List this project's typed policy rules (constraints and runner-enforced checks)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const rules = projectRulesFor(projectId);
            const text =
              rules.length === 0
                ? "No project rules."
                : rules
                    .map(
                      (rule) =>
                        `${rule.enabled ? "" : "(disabled) "}${rule.id}  [${rule.type}] ${rule.scope.kind === "always" ? "always" : rule.scope.kind === "kind" ? `kind:${rule.scope.value}` : `files:${rule.scope.prefix}`}  ${rule.label}: ${rule.type === "check" ? rule.command : rule.text}`,
                    )
                    .join("\n");
            return { exitCode: 0, stdout: input.options.json ? JSON.stringify({ projectId, rules }) : text };
          },
        }),
        "rules-export": cliCommand({
          summary: "Export this project's typed policy rules as JSON (stdout or --file)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            file: { type: "string", description: "Write the JSON to this file instead of stdout" },
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const payload = `${JSON.stringify({ rules: projectRulesFor(projectId) }, null, 2)}\n`;
            const file = input.options.file;
            if (file === undefined || file === "") return { exitCode: 0, stdout: payload };
            await mkdir(resolve(file, ".."), { recursive: true });
            await writeFile(resolve(file), payload, "utf8");
            return { exitCode: 0, stdout: `Exported project rules to ${resolve(file)}\n` };
          },
        }),
        "rules-import": cliCommand({
          summary: "Replace this project's typed policy rules from a JSON file exported by rules-export",
          options: {
            file: { type: "string", required: true, description: "Path to the JSON rule file" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const raw = await readFile(resolve(input.options.file), "utf8");
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              throw new PluginCliError("Rule file is not valid JSON.", { code: "rule_import_invalid" });
            }
            const rawRules = Array.isArray(parsed)
              ? parsed
              : parsed !== null && typeof parsed === "object"
                ? (parsed as Record<string, unknown>).rules
                : undefined;
            if (!Array.isArray(rawRules)) {
              throw new PluginCliError("Rule file must contain a rules array.", { code: "rule_import_invalid" });
            }
            if (rawRules.length > MAX_PROJECT_RULES) {
              throw new PluginCliError(`At most ${MAX_PROJECT_RULES} rules per project.`, { code: "rule_invalid" });
            }
            const rules: ProjectRule[] = [];
            const ids = new Set<string>();
            for (const rawRule of rawRules) {
              const result = parseProjectRule(rawRule);
              if (!result.ok) throw new PluginCliError(result.error, { code: "rule_invalid" });
              if (ids.has(result.rule.id)) {
                throw new PluginCliError(`Duplicate rule id "${result.rule.id}".`, { code: "rule_invalid" });
              }
              ids.add(result.rule.id);
              rules.push(result.rule);
            }
            const saved = await saveProjectRules(projectId, rules);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify({ projectId, rules: saved }) : `Imported ${saved.length} rule(s).`,
            };
          },
        }),
        "rule-add": cliCommand({
          summary: "Add a project rule: a scoped constraint (advice) or check (runner-enforced command)",
          options: {
            type: { type: "string", required: true, description: "constraint or check" },
            label: { type: "string", description: "Short rule label" },
            text: { type: "string", description: "Constraint text (type=constraint)" },
            command: { type: "string", description: "Shell command (type=check)" },
            scope: {
              type: "string",
              description: "always (default), kind:<slug>, or files:<prefix>",
            },
            disabled: { type: "boolean", description: "Add the rule disabled" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const rawScope = String(input.options.scope ?? "always").trim();
            const scope =
              rawScope === "" || rawScope === "always"
                ? { kind: "always" as const }
                : /^kind:/i.test(rawScope)
                  ? { kind: "kind" as const, kindName: rawScope.slice(5) }
                  : /^files:/i.test(rawScope)
                    ? { kind: "files" as const, prefix: rawScope.slice(6) }
                    : null;
            if (scope === null) {
              throw new PluginCliError("Scope must be always, kind:<slug>, or files:<prefix>.", {
                code: "rule_invalid",
              });
            }
            const parsed = parseProjectRule({
              type: input.options.type,
              label: input.options.label ?? "",
              text: input.options.text,
              command: input.options.command,
              scope,
              enabled: input.options.disabled !== true,
            });
            if (!parsed.ok) throw new PluginCliError(parsed.error, { code: "rule_invalid" });
            const current = projectRulesFor(projectId);
            if (current.length >= MAX_PROJECT_RULES) {
              throw new PluginCliError(`At most ${MAX_PROJECT_RULES} rules per project.`, { code: "rule_invalid" });
            }
            const next = [...current, parsed.rule];
            await saveProjectRules(projectId, next);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(parsed.rule) : `Added rule ${parsed.rule.id} (${parsed.rule.type}).`,
            };
          },
        }),
        "rule-remove": cliCommand({
          summary: "Remove a project rule by id",
          positionals: [{ name: "id", description: "Rule id", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const id = input.positionals.id;
            const current = projectRulesFor(projectId);
            if (!current.some((rule) => rule.id === id)) {
              throw new PluginCliError(`Rule "${id}" was not found.`, { code: "rule_not_found" });
            }
            const next = current.filter((rule) => rule.id !== id);
            await saveProjectRules(projectId, next);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify({ removed: id, rules: next.length }) : `Removed rule ${id}.`,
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
          summary: "Start a goal: a planner decomposes it into a reviewed plan and the runner executes every card until done (--start queue|parallel)",
          positionals: [{ name: "objective", description: "The goal objective", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            doneWhen: {
              type: "string",
              description: "Shell command that proves the whole goal (run from the project root)",
            },
            limits: { type: "string", description: "Constraints / non-goals for the planner (advisory)" },
            planInput: {
              type: "string",
              description: "Optional starting plan/spec text (planner refines it; never approved as-is)",
            },
            attachment: {
              type: "string",
              repeatable: true,
              description: "Path to a text plan/spec file to attach (repeatable; max 5 files, 64 KB each, 128 KB total)",
            },
            start: {
              type: "string",
              description: "startMode: queue (wait for the plan in progress) or parallel (start planning now)",
            },
            reviewPolicy: {
              type: "string",
              description: "Per-goal review policy override: commands-only or lenses (default from settings)",
            },
            autonomy: {
              type: "string",
              description: "Per-goal autonomy override: auto or supervised (default from settings)",
            },
            planningMode: {
              type: "string",
              description:
                "Per-goal planning mode override: one-shot or structured (default from settings)",
            },
            gitCommit: {
              type: "string",
              description: "Per-goal git commit policy override: off, per-card or per-goal (default from settings)",
            },
            gitBranch: {
              type: "string",
              description: "Per-goal git branch override: off or goal (default from settings)",
            },
            gitPush: {
              type: "string",
              description: "Per-goal git push override: off, branch or pr; requires gitBranch goal (default from settings)",
            },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorDirectStart(context.threadId, "bb orchestrate goal");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", {
                code: "project_required",
                hint: "Run from a project thread or pass --project <id>.",
              });
            }
            const attachments = await readAttachmentFiles(input.options.attachment);
            const startRaw = input.options.start;
            const startMode =
              startRaw === undefined || startRaw === "queue" || startRaw === "parallel"
                ? (startRaw ?? "queue")
                : null;
            if (startMode === null) {
              throw new PluginCliError(`Unknown --start "${String(startRaw)}"`, {
                code: "goal_invalid_argument",
                hint: "Use queue or parallel.",
              });
            }
            const reviewRaw = input.options.reviewPolicy;
            const reviewPolicy =
              reviewRaw === undefined || reviewRaw === ""
                ? undefined
                : reviewPolicySchema.safeParse(reviewRaw).success
                  ? (reviewRaw as ReviewPolicy)
                  : null;
            if (reviewPolicy === null) {
              throw new PluginCliError(`Unknown --reviewPolicy "${String(reviewRaw)}"`, {
                code: "goal_invalid_argument",
                hint: "Use commands-only or lenses.",
              });
            }
            const autonomyRaw = input.options.autonomy;
            const autonomy =
              autonomyRaw === undefined || autonomyRaw === ""
                ? undefined
                : runAutonomySchema.safeParse(autonomyRaw).success
                  ? (autonomyRaw as RunAutonomy)
                  : null;
            if (autonomy === null) {
              throw new PluginCliError(`Unknown --autonomy "${String(autonomyRaw)}"`, {
                code: "goal_invalid_argument",
                hint: "Use auto or supervised.",
              });
            }
            const planningModeRaw = input.options.planningMode;
            const planningMode =
              planningModeRaw === undefined || planningModeRaw === ""
                ? undefined
                : planningModeSchema.safeParse(planningModeRaw).success
                  ? (planningModeRaw as PlanningMode)
                  : null;
            if (planningMode === null) {
              throw new PluginCliError(`Unknown --planningMode "${String(planningModeRaw)}"`, {
                code: "goal_invalid_argument",
                hint: "Use one-shot or structured.",
              });
            }
            const parseGitChoice = <T extends string>(
              flag: string,
              raw: unknown,
              schema: { safeParse: (value: unknown) => { success: boolean } },
              hint: string,
            ): T | undefined => {
              if (raw === undefined || raw === "") return undefined;
              if (schema.safeParse(raw).success) return raw as T;
              throw new PluginCliError(`Unknown --${flag} "${String(raw)}"`, {
                code: "goal_invalid_argument",
                hint,
              });
            };
            const gitCommit = parseGitChoice<GoalGitPolicy["commit"]>(
              "gitCommit",
              input.options.gitCommit,
              gitCommitPolicySchema,
              "Use off, per-card or per-goal.",
            );
            const gitBranch = parseGitChoice<GoalGitPolicy["branch"]>(
              "gitBranch",
              input.options.gitBranch,
              gitBranchPolicySchema,
              "Use off or goal.",
            );
            const gitPush = parseGitChoice<GoalGitPolicy["push"]>(
              "gitPush",
              input.options.gitPush,
              gitPushPolicySchema,
              "Use off, branch or pr (requires --gitBranch goal).",
            );
            const goal = await createGoal({
              projectId,
              objective: input.positionals.objective ?? "",
              doneWhen: input.options.doneWhen,
              limits: input.options.limits,
              ...(typeof input.options.planInput === "string" ? { planInput: input.options.planInput } : {}),
              ...(attachments.length === 0 ? {} : { attachments }),
              startMode,
              ...(reviewPolicy === undefined ? {} : { reviewPolicy }),
              ...(autonomy === undefined ? {} : { autonomy }),
              ...(planningMode === undefined ? {} : { planningMode }),
              ...(gitCommit === undefined ? {} : { gitCommit }),
              ...(gitBranch === undefined ? {} : { gitBranch }),
              ...(gitPush === undefined ? {} : { gitPush }),
              originThreadId: context.threadId ?? null,
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(goalViewWithSync(goal))
                : goal.status === "queued"
                  ? `${goalSummary(goal)}\n\nQueued behind the plan in progress; it starts planning when that goal's plan is approved.`
                  : `${goalSummary(goal)}\n\n${goal.planMarkdown ?? "Planner is drafting the plan. Run `bb orchestrate goal-status` to follow it."}`,
            };
          },
        }),
        "sync-guard": cliCommand({
          summary: "Inspect Goal Sync Guard state or record an audited manual override",
          positionals: [
            {
              name: "action",
              description: "status or override",
              required: true,
            },
          ],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            goal: { type: "string", description: "Goal id (defaults to the project's latest Goal or tracked scope)" },
            reason: { type: "string", description: "Required for override: why the drift is accepted or cancelled" },
            path: {
              type: "string",
              repeatable: true,
              description: "Drifted path to record in the override audit (repeatable, max 50)",
            },
            mode: {
              type: "enum",
              values: ["ack", "cancel_goal_and_cards"],
              default: "ack",
              description: "Override mode: ack (default) or cancel_goal_and_cards",
            },
            stop: { type: "boolean", description: "Required with cancel_goal_and_cards while the Goal is active" },
            ...jsonOption,
          },
          async run(input, context) {
            const action = input.positionals.action.trim();
            if (action !== "status" && action !== "override") {
              throw new PluginCliError(`Unknown sync-guard action "${action}".`, {
                code: "invalid_action",
                hint: "Use status or override.",
              });
            }
            const projectId = (input.options.project ?? context.projectId ?? "").trim();
            if (projectId === "") {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const projects = await bb.sdk.projects.list({ includePersonal: false });
            if (!projects.some((project) => project.id === projectId)) {
              throw new PluginCliError(`Project ${projectId} was not found.`, { code: "project_not_found" });
            }
            if (action === "status") {
              const goalId = (input.options.goal ?? "").trim();
              if (goalId !== "") {
                const goal = goalById(goalId);
                const record = readGoalSyncRecord(goalId);
                if (goal === undefined && record === null) {
                  throw new PluginCliError(`Goal ${goalId} was not found.`, { code: "goal_not_found" });
                }
                if (
                  (goal !== undefined && goal.projectId !== projectId) ||
                  (record !== null && record.projectId !== projectId)
                ) {
                  throw new PluginCliError(`Goal ${goalId} does not belong to project ${projectId}.`, {
                    code: "goal_wrong_project",
                  });
                }
                const summary = goalSyncSummaryFor(goalId);
                return {
                  exitCode: 0,
                  stdout: input.options.json
                    ? JSON.stringify(summary)
                    : summary === null
                      ? `No Goal Sync Guard state for goal ${goalId}.`
                      : `Goal Sync Guard ${goalId}: ${summary.state}${summary.drift === null ? "" : ` — ${summary.drift.count} change${summary.drift.count === 1 ? "" : "s"}`}`,
                };
              }
              const summaries = listGoalSyncRecords(projectId)
                .map((record) => {
                  const summary = goalSyncSummaryFor(record.goalId);
                  return summary === null ? null : { goalId: record.goalId, ...summary };
                })
                .filter((item): item is NonNullable<typeof item> => item !== null);
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify(summaries)
                  : summaries.length === 0
                    ? "No tracked Goal Sync Guard scopes for this project."
                    : summaries.map((item) => `${item.goalId}: ${item.state}`).join("\n"),
              };
            }
            const result = await runManualOverride({
              projectId,
              ...(input.options.goal === undefined ? {} : { goalId: input.options.goal }),
              reason: input.options.reason ?? "",
              paths: input.options.path ?? [],
              mode: input.options.mode,
              ...(input.options.stop === undefined ? {} : { stop: input.options.stop }),
              threadId: context.threadId,
              allowThreadFallback: true,
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `Sync override ${result.mode} (${result.outcome}) on ${result.goalId}: ${result.state}`,
            };
          },
        }),
        "goal-status": cliCommand({
          summary: "Show the active Run/Goal, its progress and plan for the project",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const goal = latestGoal(projectId);
            const sync = goal === undefined ? null : goalSyncSummaryFor(goal.id);
            const view = goal === undefined ? null : goalViewWithSync(goal);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(view)
                : goal === undefined || view === null
                  ? "No active Run or Goal for this project."
                  : [
                      goalSummary(goal),
                      `Plan: ${view.planMarkdown === null ? "(none yet)" : `ready (see goal-status --json or the Orchestrate ${view.origin?.kind === "thread" ? "Run" : "Goal"} bar)`}`,
                      `Cards: ${view.cards.map((card) => `${card.id}=${card.status}`).join(" ") || "(none)"}`,
                      view.status === "awaiting_acceptance"
                        ? `Acceptance: awaiting your decision${view.acceptance?.reasons.length ? ` (${view.acceptance.reasons.join("; ")})` : ""}`
                        : "",
                      sync !== null && (sync.state === "drifted" || sync.state === "degraded")
                        ? `Sync: ${sync.state}${sync.drift === null ? "" : ` — ${sync.drift.count} change${sync.drift.count === 1 ? "" : "s"}: ${sync.drift.paths.slice(0, 3).join(", ")}`}`
                        : "",
                      goal.error === null ? "" : `Error: ${goal.error}`,
                    ]
                      .filter((line) => line !== "")
                      .join("\n"),
            };
          },
        }),
        "coordination-stats": cliCommand({
          summary: "Show coordinator slot blocks, overlap blocks, Goal collisions, parked human escalations and planning-auto choices",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const view = coordinationStatsView(projectId);
            if (input.options.json === true) return { exitCode: 0, stdout: JSON.stringify(view) };
            const { counters } = view;
            const lines = [
              `Coordination stats — ${projectId}`,
              `Slot blocks: ${counters.slotBlocked} · overlap blocks: ${counters.overlapBlocked} · Goal collisions: ${counters.goalCollision}`,
              `Active worker slots: ${view.slot.active.length}${view.slot.active
                .map(
                  (slot) =>
                    ` (${slot.goalId} ${slot.cardKey ?? "?"} running ${slot.elapsedMs === null ? "?" : `${Math.round(slot.elapsedMs / 60_000)}m`})`,
                )
                .join("")}`,
              `Queued Goals: ${view.slot.queuedGoals} · parked human escalations: ${view.humanEscalationsParked.count}`,
              `Planning auto: structured ${view.planningAuto.structured} · one-shot ${view.planningAuto.oneShot}`,
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        proposals: cliCommand({
          summary: "List coordinator proposals waiting for the human (--all includes decided ones)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            all: { type: "boolean", description: "Include approved and dismissed proposals" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const list = coordinatorProposals[projectId] ?? [];
            const shown = (input.options.all === true ? list : list.filter((item) => item.status === "pending")).map(
              proposalRow,
            );
            if (input.options.json === true) return { exitCode: 0, stdout: JSON.stringify(shown) };
            return {
              exitCode: 0,
              stdout:
                shown.length === 0
                  ? "No coordinator proposals."
                  : shown.map((row) => `${row.id} [${row.kind}/${row.status}] ${row.title}`).join("\n"),
            };
          },
        }),
        "proposal-update": cliCommand({
          summary: "Rewrite a pending coordinator proposal in place (never approves it)",
          positionals: [{ name: "id", description: "Proposal id", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            title: { type: "string", description: "New title" },
            text: { type: "string", description: "New proposal text" },
            textFile: { type: "string", description: "Read the new proposal text from a file" },
            objective: { type: "string", description: "New Goal objective" },
            doneWhen: { type: "string", description: "New Goal doneWhen" },
            limits: { type: "string", description: "New Goal limits" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const id = String(input.positionals.id ?? "").trim();
            if (id === "") throw new PluginCliError("Pass a proposal id", { code: "proposal_id_required" });
            const text =
              typeof input.options.textFile === "string"
                ? await readFile(input.options.textFile, "utf8")
                : typeof input.options.text === "string"
                  ? input.options.text
                  : undefined;
            const patch = {
              ...(typeof input.options.title === "string" ? { title: input.options.title } : {}),
              ...(text === undefined ? {} : { text }),
              ...(typeof input.options.objective === "string" ? { objective: input.options.objective } : {}),
              ...(typeof input.options.doneWhen === "string" ? { doneWhen: input.options.doneWhen } : {}),
              ...(typeof input.options.limits === "string" ? { limits: input.options.limits } : {}),
            };
            if (Object.keys(patch).length === 0) {
              throw new PluginCliError("Pass at least one field to change (--title, --text, --textFile, --objective, --doneWhen, --limits)", {
                code: "proposal_patch_required",
              });
            }
            const updated = await withCoordinatorProposalWrite(async () => {
              const next = updateProposal(coordinatorProposals, { projectId, id, ...patch });
              coordinatorProposals = next.store;
              await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
              return next.proposal;
            });
            bb.realtime.publish(CHANGED, { at: Date.now() });
            return {
              exitCode: 0,
              stdout: input.options.json === true
                ? JSON.stringify({ proposal: proposalRow(updated) })
                : `Updated proposal ${updated.id}: ${updated.title}`,
            };
          },
        }),
        "proposal-dismiss": cliCommand({
          summary: "Dismiss a pending coordinator proposal (queue edit only; approving stays with the human)",
          positionals: [{ name: "id", description: "Proposal id", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const id = String(input.positionals.id ?? "").trim();
            if (id === "") throw new PluginCliError("Pass a proposal id", { code: "proposal_id_required" });
            const dismissed = await withCoordinatorProposalWrite(async () => {
              const next = dismissProposal(coordinatorProposals, { projectId, id });
              coordinatorProposals = next.store;
              await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
              return next.proposal;
            });
            bb.realtime.publish(CHANGED, { at: Date.now() });
            return {
              exitCode: 0,
              stdout: input.options.json === true
                ? JSON.stringify({ proposal: proposalRow(dismissed) })
                : `Dismissed proposal ${dismissed.id}: ${dismissed.title}`,
            };
          },
        }),
        "proposal-approve": cliCommand({
          summary:
            "Approve a pending coordinator proposal (card proposal → Kanvas card; goal proposal → Goal with planner). Human decision: blocked in the coordinator thread",
          positionals: [{ name: "id", description: "Proposal id", required: true }],
          options: {
            autonomy: { type: "string", description: "Goal autonomy: auto (default) or supervised" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate proposal-approve");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const id = String(input.positionals.id ?? "").trim();
            if (id === "") throw new PluginCliError("Pass a proposal id", { code: "proposal_id_required" });
            const autonomy = input.options.autonomy;
            if (autonomy !== undefined && autonomy !== "auto" && autonomy !== "supervised") {
              throw new PluginCliError("--autonomy must be auto or supervised.", { code: "invalid_option" });
            }
            const decided = await rpcHandlers.coordinator_proposal_decide({
              projectId,
              id,
              action: "approve",
              ...(autonomy === undefined ? {} : { autonomy }),
            });
            return {
              exitCode: 0,
              stdout:
                input.options.json === true
                  ? JSON.stringify(decided)
                  : decided.proposal.kind === "goal"
                    ? `Approved Goal proposal ${decided.proposal.id} → Goal ${decided.goalId ?? "(none)"}`
                    : `Approved card proposal ${decided.proposal.id} → card ${decided.card ? `${decided.card.id} (proposed, approve it with card-approve)` : "(none)"}`,
            };
          },
        }),
        "proposal-request-changes": cliCommand({
          summary:
            "Dismiss a pending proposal and hand the feedback to the coordinator thread so it revises. Human decision: blocked in the coordinator thread",
          positionals: [{ name: "id", description: "Proposal id", required: true }],
          options: {
            comment: { type: "string", description: "Feedback for the coordinator thread" },
            commentFile: { type: "string", description: "Read the feedback text from a file" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate proposal-request-changes");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const id = String(input.positionals.id ?? "").trim();
            if (id === "") throw new PluginCliError("Pass a proposal id", { code: "proposal_id_required" });
            const comment =
              input.options.commentFile !== undefined
                ? (await readFile(String(input.options.commentFile), "utf8")).trim()
                : (input.options.comment ?? "").trim();
            if (comment === "") {
              throw new PluginCliError("Pass --comment or --commentFile with the feedback.", {
                code: "feedback_required",
              });
            }
            const decided = await rpcHandlers.coordinator_proposal_decide({
              projectId,
              id,
              action: "request_changes",
              comment,
            });
            return {
              exitCode: 0,
              stdout:
                input.options.json === true
                  ? JSON.stringify(decided)
                  : `Requested changes on ${decided.proposal.id}; coordinator thread ${decided.threadId ?? "(none)"} notified.`,
            };
          },
        }),
        "coordinator-state": cliCommand({
          summary: "Show the project coordinator thread, pending proposals, check-ins and setup gaps",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const state = await rpcHandlers.coordinator_state({ projectId });
            if (input.options.json === true) return { exitCode: 0, stdout: JSON.stringify(state) };
            const lines = [
              `coordinator: ${state.thread ? `${state.thread.threadId} (${state.thread.role}, ${state.thread.providerId}/${state.thread.model}, usable=${state.thread.usable})` : "not started"}`,
              `pending proposals: ${state.proposals.length}`,
              ...state.proposals.map((item) => `  ${item.id} [${item.kind}] ${item.title}`),
              `check-ins: ${state.checkins.length}`,
              ...state.checkins.map((item) => `  ${item.automationId} ${item.name} ${item.cron} ${item.timezone}`),
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        "checkin-create": cliCommand({
          summary: "Schedule a recurring coordinator check-in (BB automation). Human decision: blocked in the coordinator thread",
          options: {
            name: { type: "string", description: "Check-in name" },
            cron: { type: "string", required: true, description: "5-field cron expression" },
            timezone: { type: "string", required: true, description: "IANA timezone" },
            message: { type: "string", description: "Message sent to the coordinator on every check-in run" },
            autoCreateGoals: { type: "boolean", description: "Allow check-in runs to create Goals unprompted" },
            autoApprovePlan: { type: "boolean", description: "Allow check-in runs to approve the Goal plan" },
            autonomy: { type: "string", description: "Run autonomy: auto (default) or supervised" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate checkin-create");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const autonomy = input.options.autonomy ?? "auto";
            if (autonomy !== "auto" && autonomy !== "supervised") {
              throw new PluginCliError("--autonomy must be auto or supervised.", { code: "invalid_option" });
            }
            const created = await rpcHandlers.coordinator_checkin_create({
              projectId,
              ...(input.options.name === undefined ? {} : { name: input.options.name }),
              cron: input.options.cron,
              timezone: input.options.timezone,
              ...(input.options.message === undefined ? {} : { message: input.options.message }),
              autoCreateGoals: input.options.autoCreateGoals === true,
              autoApprovePlan: input.options.autoApprovePlan === true,
              autonomy,
            });
            return {
              exitCode: 0,
              stdout:
                input.options.json === true
                  ? JSON.stringify(created)
                  : `Created check-in ${created.checkin.automationId} (${created.checkin.cron} ${created.checkin.timezone})`,
            };
          },
        }),
        "checkin-update": cliCommand({
          summary: "Change an existing coordinator check-in (cron, timezone, message, policy). Human decision: blocked in the coordinator thread",
          positionals: [{ name: "automationId", description: "Check-in automation id", required: true }],
          options: {
            name: { type: "string", description: "Check-in name" },
            cron: { type: "string", required: true, description: "5-field cron expression" },
            timezone: { type: "string", required: true, description: "IANA timezone" },
            message: { type: "string", description: "Message sent to the coordinator on every check-in run" },
            autoCreateGoals: { type: "boolean", description: "Allow check-in runs to create Goals unprompted" },
            autoApprovePlan: { type: "boolean", description: "Allow check-in runs to approve the Goal plan" },
            autonomy: { type: "string", description: "Run autonomy: auto (default) or supervised" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate checkin-update");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const autonomy = input.options.autonomy ?? "auto";
            if (autonomy !== "auto" && autonomy !== "supervised") {
              throw new PluginCliError("--autonomy must be auto or supervised.", { code: "invalid_option" });
            }
            const updated = await rpcHandlers.coordinator_checkin_update({
              projectId,
              automationId: String(input.positionals.automationId ?? "").trim(),
              ...(input.options.name === undefined ? {} : { name: input.options.name }),
              cron: input.options.cron,
              timezone: input.options.timezone,
              ...(input.options.message === undefined ? {} : { message: input.options.message }),
              autoCreateGoals: input.options.autoCreateGoals === true,
              autoApprovePlan: input.options.autoApprovePlan === true,
              autonomy,
            });
            return {
              exitCode: 0,
              stdout:
                input.options.json === true
                  ? JSON.stringify(updated)
                  : `Updated check-in ${updated.checkin.automationId} (${updated.checkin.cron} ${updated.checkin.timezone})`,
            };
          },
        }),
        "checkin-delete": cliCommand({
          summary: "Delete a coordinator check-in. Human decision: blocked in the coordinator thread",
          positionals: [{ name: "automationId", description: "Check-in automation id", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate checkin-delete");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const deleted = await rpcHandlers.coordinator_checkin_delete({
              projectId,
              automationId: String(input.positionals.automationId ?? "").trim(),
            });
            return {
              exitCode: 0,
              stdout: input.options.json === true ? JSON.stringify(deleted) : `Deleted check-in: ${deleted.deleted}`,
            };
          },
        }),
        cards: cliCommand({
          summary: "Show the Kanvas board overview (cards by state, blocked dependencies and what needs you)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const overview = await rpcHandlers.kanvas_overview({ projectId });
            if (input.options.json === true) return { exitCode: 0, stdout: JSON.stringify(overview) };
            const project = overview.projects.find((item) => item.id === projectId) ?? overview.projects[0];
            if (project === undefined) return { exitCode: 0, stdout: "No Kanvas project found." };
            const lines = [
              `${project.name} (${project.initialized ? project.boardPath : "board not initialized"})`,
              ...project.tasks.map(
                (task) =>
                  `  ${task.id} [${task.state}] ${task.title}${task.ready ? " (ready)" : ""}${task.blocked ? " (blocked)" : ""}`,
              ),
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        "card-approve": cliCommand({
          summary: "Approve proposed Kanvas cards (proposed → todo). Human decision: blocked in the coordinator thread",
          options: {
            card: { type: "string", repeatable: true, required: true, description: "Kanvas card id (repeatable)" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate card-approve");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const raw = input.options.card;
            const taskIds = (Array.isArray(raw) ? raw : [raw]).map((item) => String(item).trim()).filter((item) => item !== "");
            if (taskIds.length === 0) throw new PluginCliError("Pass at least one --card id.", { code: "card_required" });
            const result = await rpcHandlers.kanvas_approve_tasks({ projectId, taskIds });
            return {
              exitCode: 0,
              stdout: input.options.json === true ? JSON.stringify(result) : `Approved ${result.approved} Kanvas card(s).`,
            };
          },
        }),
        "card-complete": cliCommand({
          summary: "Mark review Kanvas cards done (judged criteria still need the acceptance citation). Human decision: blocked in the coordinator thread",
          options: {
            card: { type: "string", repeatable: true, required: true, description: "Kanvas card id (repeatable)" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate card-complete");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const raw = input.options.card;
            const taskIds = (Array.isArray(raw) ? raw : [raw]).map((item) => String(item).trim()).filter((item) => item !== "");
            if (taskIds.length === 0) throw new PluginCliError("Pass at least one --card id.", { code: "card_required" });
            const result = await rpcHandlers.kanvas_complete_tasks({ projectId, taskIds });
            return {
              exitCode: 0,
              stdout: input.options.json === true ? JSON.stringify(result) : `Completed ${result.completed} Kanvas card(s).`,
            };
          },
        }),
        "card-archive": cliCommand({
          summary: "Archive Kanvas cards off the board. Human decision: blocked in the coordinator thread",
          options: {
            card: { type: "string", repeatable: true, required: true, description: "Kanvas card id (repeatable)" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate card-archive");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const raw = input.options.card;
            const taskIds = (Array.isArray(raw) ? raw : [raw]).map((item) => String(item).trim()).filter((item) => item !== "");
            if (taskIds.length === 0) throw new PluginCliError("Pass at least one --card id.", { code: "card_required" });
            const result = await rpcHandlers.kanvas_archive_cards({ projectId, taskIds });
            return {
              exitCode: 0,
              stdout: input.options.json === true ? JSON.stringify(result) : `Archived ${result.archived} Kanvas card(s).`,
            };
          },
        }),
        "card-run": cliCommand({
          summary: "Spawn a worker for one todo Kanvas card. Starts work: blocked in the coordinator thread",
          positionals: [{ name: "id", description: "Kanvas card id", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorDirectStart(context.threadId, "bb orchestrate card-run");
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            const id = String(input.positionals.id ?? "").trim();
            if (id === "") throw new PluginCliError("Pass a Kanvas card id", { code: "card_required" });
            const started = await rpcHandlers.kanvas_run_card({ projectId, taskId: id });
            return {
              exitCode: 0,
              stdout:
                input.options.json === true
                  ? JSON.stringify(started)
                  : `Started ${id}: thread ${started.threadId} (${started.title})`,
            };
          },
        }),
        "goal-history": cliCommand({
          summary: "List every Run/Goal for the project (active, finished and archived) with status and evidence",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const runs = Object.values(goals)
              .filter((goal) => goal.projectId === projectId)
              .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
              .map((goal) => goalViewWithSync(goal));
            const archived = archiveList(projectId);
            if (input.options.json === true) {
              return { exitCode: 0, stdout: JSON.stringify({ runs, archived: archived.goals }) };
            }
            const line = (view: (typeof runs)[number], archivedAt?: number): string => {
              const green = view.progress.green;
              const total = view.progress.total;
              const acceptance =
                view.acceptance === null || view.acceptance === undefined
                  ? ""
                  : ` acceptance=${view.acceptance.state}${view.acceptance.comment ? `: ${view.acceptance.comment}` : ""}`;
              return `${view.origin?.kind === "thread" ? "Run" : "Goal"} ${view.id} [${view.status}] ${green}/${total} ${view.objective}${acceptance}${archivedAt === undefined ? "" : ` (archived ${new Date(archivedAt).toISOString()})`}`;
            };
            const lines = [
              ...runs.map((view) => line(view)),
              ...archived.goals.map((item) => line(item.goal, item.archivedAt)),
            ];
            return { exitCode: 0, stdout: lines.join("\n") || "No Runs or Goals for this project." };
          },
        }),
        "chain-adopt": cliCommand({
          summary: "Adopt an existing Kanvas chain (ready roots plus transitive dependents) as a Goal without re-planning",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            card: {
              type: "string",
              repeatable: true,
              description: "Ready Kanvas root card id (repeatable for multiple roots)",
            },
            finalCheck: { type: "string", description: "Optional final verification shell command for the chain" },
            limits: { type: "string", description: "Optional constraints / non-goals" },
            startMode: { type: "string", description: "queue (default) or parallel" },
            planningMode: {
              type: "string",
              description:
                "Per-Goal planning mode override: one-shot or structured (default from settings or the auto decision)",
            },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate chain-adopt");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const rawCards = input.options.card;
            const taskIds = (Array.isArray(rawCards)
              ? rawCards.map(String)
              : typeof rawCards === "string"
                ? [rawCards]
                : []
            )
              .map((id) => id.trim())
              .filter((id) => id !== "");
            if (taskIds.length === 0) {
              throw new PluginCliError("Pass at least one --card <id> ready root card", {
                code: "chain_invalid_argument",
              });
            }
            const startModeRaw =
              typeof input.options.startMode === "string" ? input.options.startMode.trim() : "";
            if (startModeRaw !== "" && startModeRaw !== "queue" && startModeRaw !== "parallel") {
              throw new PluginCliError(`Unknown --startMode "${startModeRaw}"`, {
                code: "chain_invalid_argument",
                hint: "Use queue or parallel.",
              });
            }
            const adoptPlanningRaw = input.options.planningMode;
            const adoptPlanning =
              adoptPlanningRaw === undefined || adoptPlanningRaw === ""
                ? undefined
                : planningModeSchema.safeParse(adoptPlanningRaw).success
                  ? (adoptPlanningRaw as PlanningMode)
                  : null;
            if (adoptPlanning === null) {
              throw new PluginCliError(`Unknown --planningMode "${String(adoptPlanningRaw)}"`, {
                code: "chain_invalid_argument",
                hint: "Use one-shot or structured.",
              });
            }
            const goal = await adoptKanvasChain({
              projectId,
              taskIds,
              ...(typeof input.options.finalCheck === "string" && input.options.finalCheck.trim() !== ""
                ? { finalCheck: input.options.finalCheck }
                : {}),
              ...(typeof input.options.limits === "string" ? { limits: input.options.limits } : {}),
              ...(startModeRaw === "" ? {} : { startMode: startModeRaw as GoalStartMode }),
              ...(adoptPlanning === undefined ? {} : { planningMode: adoptPlanning }),
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(goalViewWithSync(goal))
                : `${goalSummary(goal)}\n\nAdopted cards (self-verified; the Goal stops once for result acceptance): ${goal.cards.map((card) => card.id).join(", ")}${goal.finalChecks.length === 0 ? "\nNo shell final check configured: workers self-check each card; accept the Goal result when it finishes." : `\nFinal check: ${goal.finalChecks.join(" && ")}`}`,
            };
          },
        }),
        "goal-archive": cliCommand({
          summary: "Archive a finished Goal and its done cards off the board (restorable)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            runId: { type: "string", description: "Goal id (defaults to the latest finished Goal)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-archive");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const result = await archiveGoalRecord(
              projectId,
              typeof input.options.runId === "string" && input.options.runId.trim() !== ""
                ? input.options.runId.trim()
                : undefined,
            );
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `Archived Goal (${result.cards} done card${result.cards === 1 ? "" : "s"} removed${result.boardMissing ? "; board was missing" : ""}).`,
            };
          },
        }),
        "archive-list": cliCommand({
          summary: "List archived Goals and cards for the project",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const archive = archiveList(projectId);
            if (input.options.json === true) {
              return { exitCode: 0, stdout: JSON.stringify(archive) };
            }
            const lines = [
              ...archive.goals.map(
                (item) =>
                  `Goal ${item.goal.id} [${item.goal.status}] ${item.goal.objective} (${item.cards.length} archived card${item.cards.length === 1 ? "" : "s"}, archived ${new Date(item.archivedAt).toISOString()})`,
              ),
              ...archive.cards.map(
                (card) =>
                  `Card ${card.cardId} ${card.title} [${card.state}] (${card.archivedId}, archived ${new Date(card.archivedAt).toISOString()})`,
              ),
            ];
            return { exitCode: 0, stdout: lines.join("\n") || "No archived Goals or cards for this project." };
          },
        }),
        "archive-restore": cliCommand({
          summary: "Restore an archived Goal (with its cards) or an archived card to the board",
          positionals: [{ name: "archivedId", description: "Archived goal id or archived card id", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            kind: { type: "string", description: "card or goal" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate archive-restore");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const kindRaw = typeof input.options.kind === "string" ? input.options.kind.trim() : "";
            if (kindRaw !== "card" && kindRaw !== "goal") {
              throw new PluginCliError("Pass --kind card or --kind goal", { code: "archive_invalid_argument" });
            }
            const result = await restoreArchive(projectId, kindRaw, input.positionals.archivedId ?? "");
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({
                    restored: result.restored,
                    cards: result.cards,
                    goal: result.goal === null ? null : goalViewWithSync(result.goal),
                  })
                : `Restored ${kindRaw} ${input.positionals.archivedId ?? ""} (${result.cards} card${result.cards === 1 ? "" : "s"} back on the board).`,
            };
          },
        }),
        "goal-approve": cliCommand({
          summary: "Approve the active Run/Goal plan, promote its proposed draft cards on the board and start the runner",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            planVersion: { type: "string", description: "Expected planVersion for approve" },
            generation: { type: "integer", min: 1, max: 1000000, description: "planGeneration for approve" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-approve");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const planVersion = String(input.options.planVersion ?? "").trim();
            const planGeneration =
              typeof input.options.generation === "number" ? input.options.generation : undefined;
            if (planVersion === "" || planGeneration === undefined) {
              throw new PluginCliError("Pass --planVersion and --generation for approve", {
                code: "plan_version_required",
              });
            }
            const goal = await approveGoal(projectId, planVersion, planGeneration);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-request-changes": cliCommand({
          summary: "Send the active Run/Goal plan back for changes with a comment",
          positionals: [{ name: "comment", description: "What the planner should change", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-request-changes");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const goal = await requestGoalChanges(projectId, { comment: input.positionals.comment ?? "" });
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-accept": cliCommand({
          summary: "Accept a completed Run/Goal result awaiting your acceptance",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            comment: { type: "string", description: "Optional acceptance comment" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-accept");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const goal = requireGoal(projectId);
            const comment = typeof input.options.comment === "string" ? input.options.comment : undefined;
            const accepted = await acceptGoalResult(goal.id, comment);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(accepted)) : goalSummary(accepted),
            };
          },
        }),
        "goal-send-back": cliCommand({
          summary: "Send a completed Run/Goal result back for changes with required feedback",
          positionals: [{ name: "comment", description: "What should change or be fixed", required: true }],
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-send-back");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) {
              throw new PluginCliError("No project id available", { code: "project_required" });
            }
            const goal = requireGoal(projectId);
            const changed = await sendBackGoal(goal.id, input.positionals.comment ?? "");
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(changed)) : goalSummary(changed),
            };
          },
        }),
        "goal-pause": cliCommand({
          summary: "Pause the active Run/Goal (keeps the current card pending)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-pause");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await pauseGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-resume": cliCommand({
          summary: "Resume a paused Run/Goal",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-resume");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await resumeGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-stop": cliCommand({
          summary: "Stop and cancel the current Run/Goal",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-stop");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await stopGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-retry-blocked": cliCommand({
          summary: "Retry blocked cards and resume the Run/Goal runner",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-retry-blocked");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const goal = await retryBlockedGoal(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(goalViewWithSync(goal)) : goalSummary(goal),
            };
          },
        }),
        "goal-clear": cliCommand({
          summary: "Dismiss a finished/failed/cancelled Run/Goal, or a queued Goal with --runId",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            runId: { type: "string", description: "Run/Goal id to clear even while another Goal is active" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorHumanControl(context.threadId, "bb orchestrate goal-clear");
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const cleared = await clearGoal(projectId, input.options.runId);
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify({ cleared }) : cleared ? "Run/Goal cleared." : "No Run/Goal to clear.",
            };
          },
        }),
        escalate: cliCommand({
          summary:
            "Park a card with a typed escalation to the human or the project coordinator thread",
          options: {
            card: {
              type: "string",
              description: "Kanvas card id or card key (defaults to this thread's running card)",
            },
            kind: { type: "string", description: "question | scope-decision | conflict (default question)" },
            target: { type: "string", description: "human | coordinator (default human)" },
            message: {
              type: "string",
              required: true,
              description: "What is blocking and the decision or answer you need",
            },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = input.options.project ?? context.projectId;
            if (projectId === undefined) throw new PluginCliError("No project id available", { code: "project_required" });
            const result = await escalateCard({
              projectId,
              threadId: context.threadId ?? null,
              ...(typeof input.options.card === "string" ? { cardKey: input.options.card } : {}),
              kind: typeof input.options.kind === "string" ? input.options.kind : "question",
              target: typeof input.options.target === "string" ? input.options.target : "human",
              text: String(input.options.message),
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `Escalated ${result.card.id} to the ${result.target} (${result.kind}); ${result.parked ? "card parked" : "note added"}; coordinator wake: ${result.coordinatorWake}.`,
            };
          },
        }),
        coordinator: cliCommand({
          summary:
            "Spawn a project coordinator thread seeded with the project digest, current state and your direction",
          options: {
            message: {
              type: "string",
              required: true,
              description: "Your direction or question for the coordinator",
            },
            title: { type: "string", description: "Thread title (default: Project coordinator)" },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            autoCreateGoals: {
              type: "boolean",
              description: "Check-in policy: auto-create Goals the coordinator proposes (Cards still wait for approval)",
            },
            autoApprovePlan: {
              type: "boolean",
              description: "Check-in policy: auto-approve the planner's first plan of auto-created Goals (requires autoCreateGoals)",
            },
            autonomy: {
              type: "string",
              description: "Check-in policy autonomy for auto-created Goals: auto (default) or supervised",
            },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorRecursion(context.threadId, "bb orchestrate coordinator");
            const autoCreateGoals = input.options.autoCreateGoals === true;
            const autoApprovePlan = input.options.autoApprovePlan === true;
            const autonomyInput = input.options.autonomy;
            let policy: CoordinatorRunPolicy | undefined;
            if (autoCreateGoals) {
              const autonomy: CoordinatorRunAutonomy =
                autonomyInput === "supervised" ? "supervised" : "auto";
              if (autonomyInput !== undefined && autonomyInput !== "auto" && autonomyInput !== "supervised") {
                throw new PluginCliError(
                  `Unknown autonomy "${autonomyInput}"; use auto or supervised.`,
                  { code: "checkin_policy_invalid" },
                );
              }
              policy = normalizeCoordinatorPolicy({
                autoCreateGoals,
                autoApprovePlan,
                autonomy,
              });
            } else if (autoApprovePlan || autonomyInput !== undefined) {
              throw new PluginCliError(
                "Check-in policy flags --autoApprovePlan and --autonomy require --autoCreateGoals.",
                { code: "checkin_policy_invalid" },
              );
            }
            const result = await startCoordinator({
              message: input.options.message,
              ...(input.options.title === undefined ? {} : { title: input.options.title }),
              projectId: requireProjectId(input.options.project ?? context.projectId),
              parentThreadId: context.threadId ?? null,
              ...(policy === undefined ? {} : { policy }),
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : result.reused
                  ? `Coordinator thread ${result.threadId} resumed (role ${result.role}) with fresh digest, state and your direction.`
                  : `Coordinator thread ${result.threadId} started (role ${result.role}). Continue the conversation in that thread.`,
            };
          },
        }),
        intake: cliCommand({
          summary:
            "Record free-form feedback or a request as a proposed Kanvas card (idempotent; never runnable until approved)",
          options: {
            text: { type: "string", required: true, description: "Feedback, request or bug report text" },
            title: { type: "string", description: "Card title (default: first non-empty line of the text)" },
            kind: { type: "string", description: "Optional task kind; must match a configured route" },
            deps: {
              type: "string",
              description: "Comma-separated Kanvas card ids this card waits for (e.g. DDC-08)",
            },
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            ...jsonOption,
          },
          async run(input, context) {
            rejectCoordinatorDirectStart(context.threadId, "bb orchestrate intake");
            const deps = (input.options.deps ?? "")
              .split(",")
              .map((item) => item.trim())
              .filter((item) => item !== "");
            const result = await createIntake({
              text: input.options.text,
              ...(input.options.title === undefined ? {} : { title: input.options.title }),
              ...(input.options.kind === undefined ? {} : { kind: input.options.kind }),
              ...(deps.length === 0 ? {} : { deps, strictDeps: true }),
              projectId: requireProjectId(input.options.project ?? context.projectId),
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : result.created
                  ? `Proposed card ${result.card?.id} — ${result.card?.title} (awaiting human approval on the board).`
                  : "Already recorded: this text already has a card on the board.",
            };
          },
        }),
        digest: cliCommand({
          summary:
            "Show or clear this project's Orchestrate digest (outcomes of past Runs/Goals injected into planners and the coordinator)",
          options: {
            project: { type: "string", description: "Project id (defaults to the invoker's project)" },
            clear: { type: "boolean", description: "Clear the project's digest entries" },
            ...jsonOption,
          },
          async run(input, context) {
            const projectId = requireProjectId(input.options.project ?? context.projectId);
            if (input.options.clear === true) {
              const cleared = await clearProjectDigest(projectId);
              return {
                exitCode: 0,
                stdout: input.options.json ? JSON.stringify({ cleared }) : `Cleared ${cleared} digest entries.`,
              };
            }
            const view = digestView(projectId);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(view)
                : view.text === ""
                  ? "No project digest yet."
                  : view.text,
            };
          },
        }),
        "auto-follow": cliCommand({
          summary:
            "Bounded auto-follow policy (projects, kinds, caps, attempts, time budget), evidence log and metrics; use discoverFollowUps for shadow proposals",
          options: {
            enable: { type: "boolean", description: "Enable auto-follow for the allowlisted projects" },
            disable: { type: "boolean", description: "Disable auto-follow" },
            projects: { type: "string", description: "Comma-separated allowlisted project ids" },
            kinds: { type: "string", description: "Comma-separated allowlisted task kinds (empty = any)" },
            "max-cards": { type: "string", description: "Max cards per follow-up plan (1..5)" },
            "max-per-run": { type: "string", description: "Max auto-follow goals per parent run (1..3)" },
            "max-attempts": { type: "string", description: "Max failed verification attempts per card (1..2)" },
            "max-minutes": { type: "string", description: "Wall-clock budget per follow-up goal in minutes" },
            stats: { type: "boolean", description: "Print only the metrics JSON" },
            "clear-log": { type: "boolean", description: "Clear the auto-follow evidence log" },
            ...jsonOption,
          },
          async run(input) {
            const o = input.options;
            if (o["clear-log"] === true) {
              autoFollowLog = [];
              await bb.storage.kv.set(AUTO_FOLLOW_LOG_KEY, autoFollowLog);
            }
            const patch: Record<string, unknown> = {};
            if (o.enable === true) patch.enabled = true;
            if (o.disable === true) patch.enabled = false;
            const parseList = (raw: unknown): string[] =>
              String(raw)
                .split(",")
                .map((item) => item.trim())
                .filter((item) => item !== "");
            if (o.projects !== undefined) patch.projects = parseList(o.projects);
            if (o.kinds !== undefined) patch.kinds = parseList(o.kinds);
            for (const [key, flag, raw] of [
              ["maxCards", "max-cards", o["max-cards"]],
              ["maxPerRun", "max-per-run", o["max-per-run"]],
              ["maxAttempts", "max-attempts", o["max-attempts"]],
            ] as const) {
              if (raw === undefined) continue;
              const parsed = Number(raw);
              if (!Number.isInteger(parsed)) {
                throw new PluginCliError(`--${flag} must be an integer`, { code: "auto_follow_invalid" });
              }
              patch[key] = parsed;
            }
            if (o["max-minutes"] !== undefined) {
              const parsed = Number(o["max-minutes"]);
              if (!Number.isFinite(parsed)) {
                throw new PluginCliError("--max-minutes must be a number", { code: "auto_follow_invalid" });
              }
              patch.maxMinutes = parsed;
            }
            if (Object.keys(patch).length > 0) await saveAutoFollowPolicy(patch);
            const metrics = await autoFollowMetrics();
            if (o.stats === true) {
              return { exitCode: 0, stdout: JSON.stringify({ policy: autoFollowPolicy, metrics }) };
            }
            return {
              exitCode: 0,
              stdout:
                o.json === true
                  ? JSON.stringify({ policy: autoFollowPolicy, log: autoFollowLog, metrics })
                  : `auto-follow: ${autoFollowPolicy.enabled ? "enabled" : "disabled"} · projects: ${autoFollowPolicy.projects.join(", ") || "(none)"} · kinds: ${autoFollowPolicy.kinds.join(", ") || "(any)"} · maxCards=${autoFollowPolicy.maxCards} · maxPerRun=${autoFollowPolicy.maxPerRun} · maxAttempts=${autoFollowPolicy.maxAttempts} · maxMinutes=${autoFollowPolicy.maxMinutes} · shadow=${metrics.shadow.total} (${metrics.shadow.proposed} proposed, ${metrics.shadow.active} active, ${metrics.shadow.done} done, ${metrics.shadow.discarded} discarded) · auto-follow goals=${metrics.goals.total} (${metrics.goals.autoApproved} auto-approved) · logged events=${autoFollowLog.length}`,
            };
          },
        }),
        run: cliCommand({
          summary:
            "Operate a thread-origin Run (create, get, list, submit, approve, request-changes, pause, resume, cancel, retry-blocked, clear, lane, replan, accept, reject)",
          positionals: [
            {
              name: "action",
              description:
                "create | get | list | submit | approve | request-changes | pause | resume | cancel | retry-blocked | clear | lane | replan | accept | reject",
              required: true,
            },
            { name: "target", description: "Run id (project id for list, objective for create)", required: false },
            { name: "extra", description: "Comment, reason or lane when the action takes one", required: false },
          ],
          options: {
            project: { type: "string", description: "Project id" },
            thread: { type: "string", description: "Origin thread id (get, create)" },
            lane: { type: "string", description: "lite or full (create/submit/replan); lite, full or direct (lane)" },
            autonomy: { type: "string", description: "supervised or auto for create (default supervised)" },
            planningMode: {
              type: "string",
              description: "one-shot or structured for create (default from settings)",
            },
            doneWhen: { type: "string", description: "Shell command that proves the whole Run (create)" },
            limits: { type: "string", description: "Constraints / non-goals for create (advisory)" },
            planInput: {
              type: "string",
              description: "Optional starting plan/spec text recorded for planning (create)",
            },
            attachment: {
              type: "string",
              repeatable: true,
              description: "Path to a text plan/spec file to attach to the Run (create; repeatable, max 5)",
            },
            "provenance-file": { type: "string", description: "JSON decision-advice file for create provenance" },
            planVersion: { type: "string", description: "Expected planVersion for approve" },
            comment: { type: "string", description: "Comment for request-changes or reject" },
            "plan-file": { type: "string", description: "Plan JSON file for submit" },
            generation: { type: "integer", min: 1, max: 1000000, description: "planGeneration for submit or approve" },
            ...jsonOption,
          },
          async run(input, context) {
            const action = String(input.positionals.action ?? "").trim();
            const targetRaw = input.positionals.target;
            const target = (Array.isArray(targetRaw) ? targetRaw.join(" ") : String(targetRaw ?? "")).trim();
            const extraRaw = input.positionals.extra;
            const extra = (Array.isArray(extraRaw) ? extraRaw.join(" ") : String(extraRaw ?? "")).trim();
            const json = input.options.json === true;
            const threadOption =
              input.options.thread === undefined ? undefined : String(input.options.thread);
            const projectOption =
              input.options.project !== undefined
                ? String(input.options.project)
                : action === "list" && target !== ""
                  ? target
                  : context.projectId;
            const emit = (value: unknown, text: string) => ({
              exitCode: 0,
              stdout: json ? JSON.stringify(value) : text,
            });
            if (action === "create") {
              rejectCoordinatorDirectStart(context.threadId, "bb orchestrate run create");
              const originThreadId = context.threadId ?? threadOption;
              if (originThreadId === undefined) {
                throw new PluginCliError(
                  "Run create belongs to an origin thread; run it inside a thread or pass --thread <id>.",
                  { code: "thread_required" },
                );
              }
              if (projectOption === undefined) {
                throw new PluginCliError("No project id available", { code: "project_required" });
              }
              if (target === "") {
                throw new PluginCliError(
                  'Pass the objective as the target: bb orchestrate run create "<objective>" ...',
                  { code: "objective_required" },
                );
              }
              const laneInput = String(input.options.lane ?? "full").trim();
              const parsedLane = runLaneSchema.safeParse(laneInput);
              if (!parsedLane.success) {
                throw new PluginCliError(`Unknown lane "${laneInput}"`, {
                  code: "invalid_lane",
                  hint: "Use lite or full.",
                });
              }
              const autonomyInput = String(input.options.autonomy ?? "supervised").trim();
              const parsedAutonomy = runAutonomySchema.safeParse(autonomyInput);
              if (!parsedAutonomy.success) {
                throw new PluginCliError(`Unknown autonomy "${autonomyInput}"`, {
                  code: "invalid_autonomy",
                  hint: "Use supervised or auto.",
                });
              }
              const planningModeRaw = input.options.planningMode;
              const planningModeInput =
                planningModeRaw === undefined || planningModeRaw === ""
                  ? undefined
                  : String(planningModeRaw).trim();
              const parsedPlanningMode =
                planningModeInput === undefined
                  ? undefined
                  : planningModeSchema.safeParse(planningModeInput);
              if (parsedPlanningMode !== undefined && !parsedPlanningMode.success) {
                throw new PluginCliError(`Unknown planning mode "${planningModeInput}"`, {
                  code: "invalid_planning_mode",
                  hint: "Use one-shot or structured.",
                });
              }
              let provenance: z.infer<typeof runConfigAdviceSchema> | undefined;
              const provenanceFile = input.options["provenance-file"];
              if (provenanceFile !== undefined) {
                const rawProvenance = JSON.parse(
                  await readFile(String(provenanceFile), "utf8"),
                ) as unknown;
                provenance = runConfigAdviceSchema.parse(rawProvenance);
              }
              const attachments = await readAttachmentFiles(input.options.attachment);
              const run = await createThreadRun({
                projectId: projectOption,
                objective: target,
                originThreadId,
                lane: parsedLane.data,
                autonomy: parsedAutonomy.data,
                ...(parsedPlanningMode === undefined ? {} : { planningMode: parsedPlanningMode.data }),
                ...(input.options.doneWhen === undefined
                  ? {}
                  : { doneWhen: String(input.options.doneWhen) }),
                ...(input.options.limits === undefined
                  ? {}
                  : { limits: String(input.options.limits) }),
                ...(typeof input.options.planInput === "string" ? { planInput: input.options.planInput } : {}),
                ...(attachments.length === 0 ? {} : { attachments }),
                ...(provenance === undefined ? {} : { provenance }),
              });
              return emit({ run: goalViewWithSync(run) }, goalSummary(run));
            }
            if (action === "list") {
              if (projectOption === undefined) {
                throw new PluginCliError("No project id available", { code: "project_required" });
              }
              const runs = Object.values(goals)
                .filter((run) => run.projectId === projectOption)
                .sort((a, b) => b.updatedAt - a.updatedAt)
                .map(goalViewWithSync);
              return emit(
                { runs },
                runs.length === 0
                  ? "No runs for this project."
                  : runs.map((run) => `${run.id} — ${run.status} (${run.lane}/${run.autonomy})`).join("\n"),
              );
            }
            let runId = target;
            if (action === "get" && runId === "") {
              if (threadOption !== undefined) {
                const found = activeThreadRun(threadOption);
                if (found !== undefined) runId = found.id;
              } else if (projectOption !== undefined) {
                const latest = latestGoal(projectOption);
                if (latest !== undefined) runId = latest.id;
              }
            }
            if (action === "get" && runId === "") {
              return emit({ run: null }, "No run.");
            }
            if (runId === "") {
              throw new PluginCliError("Pass the Run id as the target", { code: "run_required" });
            }
            let run: GoalRecord;
            switch (action) {
              case "get": {
                const view = goalViewWithSync(requireRunById(runId));
                return emit({ run: view }, `${view.id} — ${view.status} (${view.lane}/${view.autonomy})`);
              }
              case "submit": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run submit");
                const planFileRaw = input.options["plan-file"];
                if (planFileRaw === undefined || typeof planFileRaw === "boolean") {
                  throw new PluginCliError("Pass --plan-file for submit", { code: "plan_file_required" });
                }
                const rawPlan = JSON.parse(
                  await readFile(String(planFileRaw), "utf8"),
                ) as Record<string, unknown>;
                const payload = runPlanPayloadSchema.parse({
                  ...rawPlan,
                  planGeneration: input.options.generation ?? rawPlan.planGeneration,
                  lane: input.options.lane ?? rawPlan.lane,
                });
                if (context.threadId === undefined) {
                  throw new PluginCliError("Run submit must be invoked from this Run's origin thread.", {
                    code: "thread_required",
                  });
                }
                run = await submitThreadPlan(runId, payload, context.threadId);
                break;
              }
              case "approve": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run approve");
                const planVersion = String(input.options.planVersion ?? "").trim();
                const planGeneration =
                  typeof input.options.generation === "number" ? input.options.generation : undefined;
                if (planVersion === "" || planGeneration === undefined) {
                  throw new PluginCliError("Pass --plan-version and --generation for approve", {
                    code: "plan_version_required",
                  });
                }
                run = await approveRunInternal(runId, {
                  source: "cli",
                  planVersion,
                  planGeneration,
                });
                break;
              }
              case "request-changes": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run request-changes");
                const comment = String(input.options.comment ?? extra).trim();
                if (comment === "") {
                  throw new PluginCliError("Pass a comment for request-changes", { code: "comment_required" });
                }
                const current = requireRunById(runId);
                run = await requestGoalChanges(current.projectId, { comment }, runId);
                break;
              }
              case "pause": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run pause");
                const current = requireRunById(runId);
                run = await pauseGoal(current.projectId, runId);
                break;
              }
              case "resume": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run resume");
                const current = requireRunById(runId);
                run = await resumeGoal(current.projectId, runId);
                break;
              }
              case "cancel": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run cancel");
                const current = requireRunById(runId);
                try {
                  run = await stopGoal(current.projectId, runId);
                } catch (error) {
                  if (error instanceof PluginCliError && error.code === "goal_terminal") {
                    throw new PluginCliError(`Run ${current.id} is ${current.status}; terminal runs are read-only.`, {
                      code: "run_terminal",
                    });
                  }
                  throw error;
                }
                break;
              }
              case "retry-blocked": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run retry-blocked");
                const current = requireRunById(runId);
                run = await retryBlockedGoal(current.projectId, runId);
                break;
              }
              case "clear": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run clear");
                const current = requireRunById(runId);
                const cleared = await clearGoal(current.projectId, runId);
                return emit({ cleared }, cleared ? "Run cleared." : "No run to clear.");
              }
              case "lane": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run lane");
                const laneText = String(input.options.lane ?? extra).trim();
                const parsed = topologyLaneSchema.safeParse(laneText);
                if (!parsed.success) {
                  throw new PluginCliError(`Unknown lane "${laneText}"`, {
                    code: "invalid_lane",
                    hint: "Use lite, full or direct.",
                  });
                }
                run = (await applyRunLaneChange(runId, parsed.data, true)).run;
                break;
              }
              case "replan": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run replan");
                const laneText = String(input.options.lane ?? "").trim();
                const lane = laneText === "" ? undefined : runLaneSchema.parse(laneText);
                const reason = String(input.options.comment ?? extra).trim();
                run = await resetRunPlanning(runId, {
                  ...(lane === undefined ? {} : { lane }),
                  ...(reason === "" ? {} : { reason }),
                });
                break;
              }
              case "accept": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run accept");
                const comment = String(input.options.comment ?? extra).trim();
                run = await acceptRunReview(runId, comment === "" ? undefined : comment);
                break;
              }
              case "reject": {
                rejectCoordinatorHumanControl(context.threadId, "bb orchestrate run reject");
                const comment = String(input.options.comment ?? extra).trim();
                run = await rejectRunReview(runId, comment === "" ? undefined : comment);
                break;
              }
              default:
                throw new PluginCliError(`Unknown run action "${action}"`, {
                  code: "invalid_run_action",
                  hint: "Use create, get, list, submit, approve, request-changes, pause, resume, cancel, retry-blocked, clear, lane, replan, accept or reject.",
                });
            }
            return emit({ run: goalViewWithSync(run) }, goalSummary(run));
          },
        }),
        "preflight-advice": cliCommand({
          summary:
            "Read the pending preflight decision-model advice (lane + autonomy) for this thread and request text",
          options: {
            thread: { type: "string", description: "Thread id (defaults to the invoker's thread)" },
            project: { type: "string", description: "Project id for new-thread pending advice" },
            "request-file": { type: "string", description: "File holding the request text" },
            request: { type: "string", description: "Request text (instead of --request-file)" },
            ...jsonOption,
          },
          async run(input, context) {
            const threadId = input.options.thread ?? context.threadId;
            if (threadId === undefined) {
              throw new PluginCliError("Pass --thread or run inside a thread", { code: "thread_required" });
            }
            let text = String(input.options.request ?? "");
            const file = input.options["request-file"];
            if (file !== undefined && typeof file !== "boolean") {
              text = await readFile(String(file), "utf8");
            }
            if (text === "") {
              throw new PluginCliError("Pass --request-file or --request", { code: "request_required" });
            }
            const projectId =
              typeof input.options.project === "string" ? input.options.project : context.projectId;
            const advice = await lookupPreflightAdvice(threadId, text, projectId);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ advice })
                : advice === null
                  ? "No pending preflight advice."
                  : `${advice.lane ?? "(lane not advised)"} / ${advice.autonomy} (${advice.source})`,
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
            "with-invocation": {
              type: "boolean",
              description: "run-config: also ask invocation in the same call",
            },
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
            if (parsedKind.data === "run-config") {
              const configResult = await runDecisionRunConfig(
                subject,
                String(input.options.context ?? ""),
                input.options["with-invocation"] === true,
              );
              if (input.options.json) {
                return {
                  exitCode: configResult.status === "ok" ? 0 : 1,
                  stdout: JSON.stringify(configResult, null, 2) + "\n",
                };
              }
              if (configResult.status === "error") {
                const copy = decisionErrorCopy(configResult.error);
                return {
                  exitCode: 1,
                  stdout: `${copy.title} (${configResult.error.kind}): ${configResult.error.message}\nHint: ${copy.hint}\n`,
                };
              }
              const lines = [
                `Run config advice: lane=${configResult.lane?.choice ?? "(none)"}${configResult.lane === null ? "" : ` (${configResult.lane.confident ? "confident" : "below threshold"})`}, autonomy=${configResult.autonomy?.choice ?? "(none)"}${configResult.autonomy === null ? "" : ` (${configResult.autonomy.confident ? "confident" : "below threshold"})`}`,
                "Advisory only: deterministic lint and human choices always win; auto requires a command for every criterion.",
              ];
              return { exitCode: 0, stdout: lines.join("\n") + "\n" };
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

  // ---- coordinator, intake and project digest --------------------------
  function normalizeCoordinatorThreads(raw: unknown): Record<string, CoordinatorThreadRecord> {
    const out: Record<string, CoordinatorThreadRecord> = {};
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
    for (const [projectId, value] of Object.entries(raw as Record<string, unknown>)) {
      if (projectId === "" || typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const v = value as Record<string, unknown>;
      if (typeof v.threadId !== "string" || v.threadId === "") continue;
      out[projectId] = {
        threadId: v.threadId,
        updatedAt: typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt) ? v.updatedAt : 0,
        role: typeof v.role === "string" ? v.role : "coord",
        providerId: typeof v.providerId === "string" ? v.providerId : "",
        model: typeof v.model === "string" ? v.model : "",
        reasoningLevel: typeof v.reasoningLevel === "string" ? v.reasoningLevel : "",
        parentThreadId: typeof v.parentThreadId === "string" ? v.parentThreadId : null,
        lastMessage: typeof v.lastMessage === "string" ? v.lastMessage.slice(0, COORDINATOR_MESSAGE_MAX) : "",
      };
    }
    return out;
  }

  function requireProjectId(projectId: string | undefined): string {
    if (projectId === undefined || projectId.trim() === "") {
      throw new PluginCliError("No project id available", {
        code: "project_required",
        hint: "Run from a project thread or pass --project <id>.",
      });
    }
    return projectId;
  }

  function digestView(projectId: string) {
    const entries = digestEntriesFor(projectId);
    return {
      projectId,
      text: projectDigestBlock(projectId),
      entries: entries.length,
      chars: renderDigest(entries).length,
      items: entries,
    };
  }

  async function clearProjectDigest(projectId: string): Promise<number> {
    const cleared = digestEntriesFor(projectId).length;
    const next = { ...projectDigest };
    delete next[projectId];
    projectDigest = next;
    projectDigestCleared = { ...projectDigestCleared, [projectId]: Date.now() };
    // Persist the clear marker first: a crash before the second write still hides old entries.
    await bb.storage.kv.set(PROJECT_DIGEST_CLEARED_KEY, projectDigestCleared);
    await bb.storage.kv.set(PROJECT_DIGEST_KEY, next);
    return cleared;
  }

  function projectRulesFor(projectId: string | undefined): ProjectRule[] {
    if (projectId === undefined) return [];
    return projectRulesByProject[projectId] ?? [];
  }

  async function saveProjectRules(projectId: string, rules: ProjectRule[]): Promise<ProjectRule[]> {
    const next = { ...projectRulesByProject };
    if (rules.length === 0) delete next[projectId];
    else next[projectId] = rules;
    projectRulesByProject = next;
    await bb.storage.kv.set(PROJECT_RULES_KEY, next);
    bb.realtime.publish(CHANGED, { at: Date.now(), rules: true });
    return rules;
  }

  async function createIntake(args: {
    text: string;
    title?: string;
    kind?: string;
    deps?: string[];
    /** Reject dep ids missing from the board; approval tolerates them (the board moved on). */
    strictDeps?: boolean;
    projectId: string;
  }): Promise<{ created: boolean; card: { id: string; title: string } | null }> {
    const spec = intakeSpec({ text: args.text, ...(args.title === undefined ? {} : { title: args.title }) });
    let deps: string[] = [];
    try {
      deps = normalizeCardDeps(args.deps);
    } catch (error) {
      throw new PluginCliError(errorText(error), { code: "proposal_invalid" });
    }
    if (args.strictDeps === true && deps.length > 0) {
      const unknown = await unknownCardDeps(args.projectId, deps);
      if (unknown.length > 0) {
        throw new PluginCliError(`Unknown Kanvas card id(s) in deps: ${unknown.join(", ")}.`, {
          code: "proposal_invalid",
          hint: "Use card ids that exist on the board (e.g. DDC-08).",
        });
      }
    }
    let kind = "";
    if (args.kind !== undefined && args.kind.trim() !== "") {
      kind = normalizeTaskKind(args.kind);
      const configured = configCache.taskRoutes.map((route) => route.kind).join(", ");
      if (kind === "" || taskRouteFor(configCache.taskRoutes, kind) === undefined) {
        throw new PluginCliError(`Task kind "${args.kind.trim()}" has no configured route`, {
          code: "kind_unrouted",
          hint:
            configured === ""
              ? "Configure a task kind first in Team settings, or omit kind."
              : `Configured kinds: ${configured}. Omit kind to leave the card unrouted.`,
        });
      }
    }
    let card: { id: string; title: string } | null = null;
    await mutateGoalBoard(await boardLocation(args.projectId), (board) => {
      card = null;
      const duplicate = boardTasks(board).some(
        (task) => (task.desc ?? "").includes(spec.marker) && task.state !== "done" && task.state !== "cancelled",
      );
      if (duplicate) return;
      const existingIds = new Set(boardTasks(board).map((task) => task.id.toUpperCase()));
      const depIds = deps.filter((dep) => existingIds.has(dep));
      const materialized = materializeCards(board, {
        groupName: INTAKE_GROUP,
        state: "proposed",
        by: "agent",
        cards: [
          {
            key: spec.key,
            title: spec.title,
            desc: spec.desc,
            deps: [],
            ...(depIds.length === 0 ? {} : { depIds }),
            ...(kind === "" ? {} : { kind }),
          },
        ],
      });
      card = { id: materialized.ids[spec.key] ?? "", title: spec.title };
    });
    if (card !== null) bb.realtime.publish(CHANGED, { at: Date.now() });
    return { created: card !== null, card };
  }

  function isCoordinatorThread(threadId: string | undefined): boolean {
    if (threadId === undefined || threadId === "") return false;
    return (
      coordinatorThreadIds.has(threadId) ||
      Object.values(coordinatorThreads).some((record) => record.threadId === threadId)
    );
  }

  function rejectCoordinatorDirectStart(threadId: string | undefined, tool: string): void {
    if (!isCoordinatorThread(threadId)) return;
    throw new PluginCliError(
      `${tool} cannot start work from the coordinator thread: propose it with orchestrate_propose so the human can approve it in the Coordinator dialog.`,
      {
        code: "coordinator_must_propose",
        hint: 'Call orchestrate_propose with kind "goal" or "card".',
      },
    );
  }

  function rejectCoordinatorHumanControl(threadId: string | undefined, tool: string): void {
    if (!isCoordinatorThread(threadId)) return;
    throw new PluginCliError(
      `${tool} is a human decision or state change and cannot run from the coordinator thread: leave approvals, acceptance, cancellation and Run/Goal controls to the human on the run's state line.`,
      {
        code: "coordinator_human_control",
        hint: "Report the pending decision to the human instead of approving, accepting, cancelling or changing the Run/Goal.",
      },
    );
  }

  function rejectCoordinatorRecursion(threadId: string | undefined, tool: string): void {
    if (!isCoordinatorThread(threadId)) return;
    throw new PluginCliError(
      `${tool} cannot start or message the coordinator from inside the coordinator thread.`,
      {
        code: "coordinator_loop",
        hint: "This thread is already the project coordinator: use orchestrate_propose to queue work for the human.",
      },
    );
  }

  async function projectStateBlock(projectId: string): Promise<string> {
    const lines: string[] = [];
    const active = Object.values(goals)
      .filter((goal) => goal.projectId === projectId && !goalIsFinished(goal.status))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    if (active.length > 0) {
      lines.push(`Active Runs/Goals (${active.length}):`);
      for (const goal of active.slice(0, 5)) lines.push(`- ${goalSummary(goal)}`);
      if (active.length > 5) lines.push(`- …and ${active.length - 5} more`);
    } else {
      const latest = latestGoal(projectId);
      lines.push(
        latest !== undefined
          ? `No active Run/Goal. Latest: ${goalSummary(latest)}`
          : "No Run/Goal yet for this project.",
      );
    }
    const pending = (coordinatorProposals[projectId] ?? []).filter((item) => item.status === "pending");
    if (pending.length === 0) lines.push("Pending coordinator proposals: none.");
    else {
      lines.push(`Pending coordinator proposals awaiting the human (${pending.length}):`);
      for (const item of pending.slice(0, 5)) {
        const waits = item.deps === undefined || item.deps.length === 0 ? "" : ` (deps: ${item.deps.join(", ")})`;
        lines.push(`- [${item.kind}] ${item.id} "${item.title}"${waits}`);
      }
      if (pending.length > 5) lines.push(`- …and ${pending.length - 5} more`);
    }
    try {
      const location = await boardLocation(projectId);
      const { board } = await readBoardAt(location);
      const tasks = boardTasks(board);
      const readyTasks = kanvasReadyTasks(board);
      const ready = readyTasks.length;
      const proposed = tasks.filter((task) => task.state === "proposed");
      const blocked = tasks.filter(
        (task) => task.state === "blocked" || (task.state === "todo" && kanvasUnmetDeps(board, task).length > 0),
      );
      const inProgress = tasks.filter((task) => task.state === "doing" || task.state === "review");
      const doing = tasks.filter((task) => task.state === "doing").length;
      const review = tasks.filter((task) => task.state === "review").length;
      lines.push(
        `Board: ${ready} ready, ${blocked.length} blocked, ${proposed.length} proposed, ${doing} doing, ${review} in review.`,
      );
      if (readyTasks.length > 0) {
        lines.push(
          `Ready cards: ${readyTasks
            .slice(0, 5)
            .map((task) => `${task.id} "${task.title}"`)
            .join(", ")}${readyTasks.length > 5 ? ", …" : ""}`,
        );
      }
      if (inProgress.length > 0) {
        lines.push(
          `In progress: ${inProgress
            .slice(0, 5)
            .map((task) => `${task.id} "${task.title}" (${task.state})`)
            .join(", ")}${inProgress.length > 5 ? ", …" : ""}`,
        );
      }
      if (proposed.length > 0) {
        lines.push(
          `Proposed cards awaiting approval: ${proposed
            .slice(0, 5)
            .map((task) => `${task.id} "${task.title}"`)
            .join(", ")}${proposed.length > 5 ? ", …" : ""}`,
        );
      }
      if (blocked.length > 0) {
        lines.push(
          `Blocked cards: ${blocked
            .slice(0, 5)
            .map((task) => {
              const unmet = kanvasUnmetDeps(board, task);
              return `${task.id} "${task.title}"${unmet.length > 0 ? ` (waiting on ${unmet.join(", ")})` : ""}`;
            })
            .join(", ")}${blocked.length > 5 ? ", …" : ""}`,
        );
      }
    } catch (error) {
      lines.push(`Board: unavailable (${errorText(error)}).`);
    }
    return lines.join("\n");
  }

  let coordinatorProposalWriteQueue: Promise<void> = Promise.resolve();
  function withCoordinatorProposalWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = coordinatorProposalWriteQueue.then(task, task);
    coordinatorProposalWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  let coordinatorCheckinWriteQueue: Promise<void> = Promise.resolve();
  function withCoordinatorCheckinWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = coordinatorCheckinWriteQueue.then(task, task);
    coordinatorCheckinWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function pruneCoordinatorRunPolicies(): void {
    const now = Date.now();
    for (const [token, entry] of coordinatorRunPolicies) {
      if (entry.expiresAt <= now) coordinatorRunPolicies.delete(token);
    }
  }

  function revokeCoordinatorRunPoliciesForProject(projectId: string): void {
    for (const [token, entry] of coordinatorRunPolicies) {
      if (entry.projectId === projectId) coordinatorRunPolicies.delete(token);
    }
  }

  function revokeCoordinatorRunPolicy(token: string | undefined): void {
    if (token !== undefined) coordinatorRunPolicies.delete(token);
  }

  function bindCoordinatorRunPolicy(token: string, threadId: string | null): void {
    const entry = coordinatorRunPolicies.get(token);
    if (entry !== undefined) entry.threadId = threadId;
  }

  function issueCoordinatorRunPolicy(projectId: string, policy: CoordinatorRunPolicy): string {
    pruneCoordinatorRunPolicies();
    const token = randomBytes(12).toString("hex");
    coordinatorRunPolicies.set(token, {
      projectId,
      threadId: null,
      policy,
      expiresAt: Date.now() + COORDINATOR_RUN_POLICY_TTL_MS,
    });
    return token;
  }

  function activeCoordinatorRunPolicy(
    token: string | undefined,
    projectId: string,
    threadId: string | null,
  ): CoordinatorRunPolicy | null {
    if (token === undefined || token === "") return null;
    pruneCoordinatorRunPolicies();
    const entry = coordinatorRunPolicies.get(token);
    if (entry === undefined || entry.projectId !== projectId) return null;
    if (entry.threadId !== null && entry.threadId !== threadId) return null;
    return entry.policy;
  }

  function clearCoordinatorRunPoliciesForThread(threadId: string): void {
    const projectIds = Object.entries(coordinatorThreads)
      .filter(([, record]) => record.threadId === threadId)
      .map(([projectId]) => projectId);
    for (const [token, entry] of coordinatorRunPolicies) {
      if (entry.threadId === threadId || (entry.threadId === null && projectIds.includes(entry.projectId))) {
        coordinatorRunPolicies.delete(token);
      }
    }
  }

  async function coordinatorPromptFor(
    projectId: string,
    message: string,
    runPolicy?: { token: string; policy: CoordinatorRunPolicy },
    directionHeading = "Human direction",
  ): Promise<string> {
    const sections = [effectivePrompt("coordinatorPrompt"), `## Project\nProject id: ${projectId}`];
    try {
      const location = await boardLocation(projectId);
      sections[1] += `\nBoard: ${location.path}`;
    } catch (error) {
      sections[1] += `\nBoard: unavailable (${errorText(error)}); no board context loaded.`;
    }
    const digest = projectDigestBlock(projectId);
    if (digest !== "") sections.push(digest);
    sections.push(`## Current state\n${await projectStateBlock(projectId)}`);
    sections.push(
      `Tools: orchestrate_propose (kind "goal": objective plus optional doneWhen/limits/planInput; kind "card": text plus optional title/taskKind and deps — the existing Kanvas card ids this card must wait for, applied as the card's dependencies when approved) queues work for the human's approval in the Coordinator dialog — nothing starts until they approve; orchestrate_digest; CLI \`bb orchestrate followups <runId>\` (proposed follow-ups) and \`bb orchestrate goal-status --project ${projectId} --json\`. When a card you propose touches the same files as, or builds on, a card still in flight or not yet done, pass deps with the id of the LAST card of that chain (e.g. ["DDC-08"]) instead of only saying it in the text. Starting Goals, Runs or intake cards directly (tools or the bb orchestrate CLI) is blocked in this thread. Plan approval, card acceptance and cancellation stay with the human and are blocked from this thread too.`,
    );
    if (runPolicy !== undefined) {
      sections.push(
        `## Check-in automation policy (this run only)\nThe human opted this check-in into: auto-create Goals = yes; auto-approve the planner's plan = ${runPolicy.policy.autoApprovePlan ? "yes" : "no"}; default autonomy for auto-created Goals = ${runPolicy.policy.autonomy}. To create a Goal immediately instead of queuing it for approval, call orchestrate_propose with kind "goal" and policyToken "${runPolicy.token}". This token only works in this coordinator run; cards always wait for human approval. Mention every auto-created Goal (id and objective) in your concise report.`,
      );
    }
    sections.push(`## ${directionHeading}\n${message}`);
    return sections.join("\n\n");
  }

  async function unknownCardDeps(projectId: string, deps: readonly string[]): Promise<string[]> {
    try {
      const { board } = await readBoardAt(await boardLocation(projectId));
      const known = new Set(boardTasks(board).map((task) => task.id.toUpperCase()));
      return deps.filter((dep) => !known.has(dep));
    } catch {
      return []; // unreadable board: approval re-checks existence
    }
  }

  async function openBoardTasks(projectId: string) {
    try {
      const { board } = await readBoardAt(await boardLocation(projectId));
      return boardTasks(board);
    } catch {
      return [];
    }
  }

  async function proposeCoordinatorWork(args: {
    projectId: string;
    threadId: string | null;
    kind: "goal" | "card";
    title?: string;
    objective?: string;
    doneWhen?: string;
    limits?: string;
    planInput?: string;
    text?: string;
    taskKind?: string;
    deps?: string[];
    policyToken?: string;
  }) {
    return withCoordinatorProposalWrite(() => proposeCoordinatorWorkLocked(args));
  }

  async function proposeCoordinatorWorkLocked(args: {
    projectId: string;
    threadId: string | null;
    kind: "goal" | "card";
    title?: string;
    objective?: string;
    doneWhen?: string;
    limits?: string;
    planInput?: string;
    text?: string;
    taskKind?: string;
    deps?: string[];
    policyToken?: string;
  }) {
    const policy = activeCoordinatorRunPolicy(args.policyToken, args.projectId, args.threadId);
    const policyRequested = args.policyToken !== undefined && args.policyToken !== "";
    let taskKind = "";
    if (args.kind === "card" && args.taskKind !== undefined && args.taskKind.trim() !== "") {
      taskKind = normalizeTaskKind(args.taskKind);
      const configured = configCache.taskRoutes.map((route) => route.kind).join(", ");
      if (taskKind === "" || taskRouteFor(configCache.taskRoutes, taskKind) === undefined) {
        throw new PluginCliError(`Task kind "${args.taskKind.trim()}" has no configured route`, {
          code: "kind_unrouted",
          hint:
            configured === ""
              ? "Configure a task kind first in Team settings, or omit taskKind."
              : `Configured kinds: ${configured}. Omit taskKind to leave the card unrouted.`,
        });
      }
    }
    let deps: string[] | undefined;
    if (args.deps !== undefined) {
      let normalized: string[];
      try {
        normalized = normalizeCardDeps(args.deps);
      } catch (error) {
        throw new PluginCliError(errorText(error), { code: "proposal_invalid" });
      }
      if (args.kind === "card" && normalized.length > 0) {
        const unknown = await unknownCardDeps(args.projectId, normalized);
        if (unknown.length > 0) {
          throw new PluginCliError(`Unknown Kanvas card id(s) in deps: ${unknown.join(", ")}.`, {
            code: "proposal_invalid",
            hint: "Use card ids that exist on the board (e.g. DDC-08).",
          });
        }
      }
      deps = normalized;
    }
    const input = {
      projectId: args.projectId,
      threadId: args.threadId,
      kind: args.kind,
      ...(args.title === undefined ? {} : { title: args.title }),
      ...(args.objective === undefined ? {} : { objective: args.objective }),
      ...(args.doneWhen === undefined ? {} : { doneWhen: args.doneWhen }),
      ...(args.limits === undefined ? {} : { limits: args.limits }),
      ...(args.planInput === undefined ? {} : { planInput: args.planInput }),
      ...(args.text === undefined ? {} : { text: args.text }),
      ...(args.taskKind === undefined ? {} : { taskKind }),
      ...(deps === undefined ? {} : { deps }),
      now: Date.now(),
    };
    if (args.kind === "goal" && args.doneWhen !== undefined) {
      const doneWhenProblem = invalidShellCommand("Final verification command", args.doneWhen);
      if (doneWhenProblem !== null) {
        throw new PluginCliError(doneWhenProblem, { code: "proposal_invalid" });
      }
    }
    let candidateForCheck: CoordinatorProposal;
    try {
      candidateForCheck = buildProposal(input);
    } catch (error) {
      throw new PluginCliError(errorText(error), { code: "proposal_invalid" });
    }
    const duplicate = openWorkDuplicate(candidateForCheck, {
      goals:
        candidateForCheck.kind === "goal"
          ? Object.values(goals)
              .filter((goal) => goal.projectId === args.projectId)
              .map((goal) => ({ id: goal.id, objective: goal.objective, status: goal.status }))
          : [],
      tasks: candidateForCheck.kind === "card" ? await openBoardTasks(args.projectId) : [],
    });
    if (duplicate !== null) {
      return {
        created: false,
        duplicateOf: duplicate,
        ...(policyRequested ? { policyApplied: policy !== null } : {}),
      };
    }
    if (args.kind === "goal" && policy?.autoCreateGoals === true) {
      const candidate = candidateForCheck;
      const list = coordinatorProposals[args.projectId] ?? [];
      const existing = list.find(
        (item) =>
          item.kind === "goal" &&
          item.fingerprint === candidate.fingerprint &&
          item.status === "pending",
      );
      if (existing !== undefined) {
        return {
          created: false,
          policyApplied: true,
          autoCreated: false,
          proposal: proposalView(existing),
        };
      }
      const goal = await createGoal({
        projectId: args.projectId,
        objective: candidate.objective ?? "",
        ...(candidate.doneWhen === undefined ? {} : { doneWhen: candidate.doneWhen }),
        ...(candidate.limits === undefined ? {} : { limits: candidate.limits }),
        ...(candidate.planInput === undefined ? {} : { planInput: candidate.planInput }),
        originThreadId: args.threadId,
        autonomy: policy.autonomy,
        autoApprovePlan: policy.autoApprovePlan,
      });
      let id = candidate.id;
      let suffix = 1;
      while (list.some((item) => item.id === id)) {
        id = `${candidate.id}-${suffix}`;
        suffix += 1;
      }
      const record: CoordinatorProposal = {
        ...candidate,
        id,
        status: "approved",
        decidedAt: Date.now(),
        resultId: goal.id,
      };
      coordinatorProposals = {
        ...coordinatorProposals,
        [args.projectId]: [...list, record].slice(-COORDINATOR_PROPOSAL_MAX_STORED),
      };
      await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
      bb.realtime.publish(CHANGED, { at: Date.now() });
      return {
        created: true,
        policyApplied: true,
        autoCreated: true,
        goalId: goal.id,
        goalStatus: goal.status,
        proposal: proposalView(record),
      };
    }
    let result: ReturnType<typeof addProposal>;
    try {
      const projectProposals = coordinatorProposals[args.projectId] ?? [];
      const sweepEntry = idleSweepState[args.projectId];
      const createdSinceSweep =
        sweepEntry === undefined
          ? 0
          : projectProposals.filter((proposal) => proposal.createdAt > sweepEntry.lastAt).length;
      const pendingNow = projectProposals.filter((proposal) => proposal.status === "pending").length;
      const sweepSpent = sweepBudgetExhausted({
        state: idleSweepState,
        projectId: args.projectId,
        now: Date.now(),
        enabled: configCache.idleSweepEnabled,
        everyMinutes: configCache.idleSweepEveryMinutes,
        createdSinceSweep,
      });
      result = addProposal(coordinatorProposals, input, {
        pendingCeiling: sweepSpent ? pendingNow : null,
      });
    } catch (error) {
      throw new PluginCliError(errorText(error), { code: "proposal_invalid" });
    }
    if (result.created) {
      coordinatorProposals = result.store;
      await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
      bb.realtime.publish(CHANGED, { at: Date.now() });
    }
    return {
      created: result.created,
      ...(policyRequested ? { policyApplied: policy !== null } : {}),
      proposal: proposalView(result.proposal),
    };
  }

  async function coordinatorSetupState() {
    const cfg = await getConfig();
    const unboundTaskRoutes = cfg.taskRoutes
      .filter((route) => (stages[route.stage]?.role ?? "").trim() === "")
      .map((route) => ({ kind: route.kind, stage: route.stage }));
    return {
      coordinatorBound: stages["coordinator"] !== undefined,
      planBound: stages["plan"] !== undefined,
      taskKinds: [...new Set(cfg.taskRoutes.map((route) => route.kind))],
      unboundTaskKinds: [...new Set(unboundTaskRoutes.map((route) => route.kind))],
      unboundTaskRoutes,
    };
  }

  async function coordinatorState(projectId: string) {
    const stored = coordinatorThreads[projectId];
    const thread =
      stored === undefined
        ? null
        : {
            threadId: stored.threadId,
            role: stored.role,
            providerId: stored.providerId,
            model: stored.model,
            reasoningLevel: stored.reasoningLevel,
            updatedAt: stored.updatedAt,
            lastMessage: stored.lastMessage,
            usable: await coordinatorThreadUsable(stored),
          };
    const pending = (coordinatorProposals[projectId] ?? []).filter((item) => item.status === "pending");
    return {
      thread,
      proposals: pending.map(proposalView),
      checkins: coordinatorCheckins[projectId] ?? [],
      setup: await coordinatorSetupState(),
    };
  }

  async function assertCoordinatorCheckinSetup(policy: CoordinatorRunPolicy): Promise<void> {
    const setup = await coordinatorSetupState();
    if (!setup.coordinatorBound) {
      throw new PluginCliError(
        "The Coordinator stage is not bound. Bind a role to it in Flow → Pipeline → Coordination before creating check-ins.",
        { code: "coordinator_unbound", hint: "Open Flow → Coordination, bind a role, save, then retry." },
      );
    }
    if (policy.autoCreateGoals && !setup.planBound) {
      throw new PluginCliError(
        "Auto-create Goals needs the Plan stage bound. Bind a role to Plan in Flow → Pipeline, or turn off Auto-create proposed Goals.",
        { code: "plan_unbound", hint: "Open Flow → Plan stage, bind a role, save, then retry or disable the policy." },
      );
    }
  }

  async function decideCoordinatorProposal(args: {
    projectId: string;
    id: string;
    action: "approve" | "dismiss" | "request_changes";
    autonomy?: CoordinatorRunAutonomy;
    comment?: string;
    annotations?: PlanReview["annotations"];
  }) {
    if (args.action === "request_changes") return requestCoordinatorProposalChanges(args);
    const action = args.action;
    return withCoordinatorProposalWrite(() =>
      decideCoordinatorProposalLocked({
        projectId: args.projectId,
        id: args.id,
        action,
        ...(args.autonomy === undefined ? {} : { autonomy: args.autonomy }),
      }),
    );
  }

  async function requestCoordinatorProposalChanges(args: {
    projectId: string;
    id: string;
    comment?: string;
    annotations?: PlanReview["annotations"];
  }) {
    const comment = (args.comment ?? "").trim();
    const annotations = args.annotations ?? [];
    if (comment === "" && annotations.length === 0) {
      throw new PluginCliError("Request changes needs a general comment or at least one annotation.", {
        code: "feedback_required",
      });
    }
    const dismissed = await withCoordinatorProposalWrite(async () => {
      const list = coordinatorProposals[args.projectId] ?? [];
      const proposal = list.find((item) => item.id === args.id);
      if (proposal === undefined) {
        throw new PluginCliError(`Coordinator proposal "${args.id}" was not found for this project.`, {
          code: "proposal_not_found",
        });
      }
      if (proposal.status !== "pending") {
        throw new PluginCliError(`This proposal was already ${proposal.status}.`, {
          code: "proposal_decided",
        });
      }
      const decided: CoordinatorProposal = {
        ...proposal,
        status: "dismissed",
        decidedAt: Date.now(),
        resultId: null,
      };
      coordinatorProposals = {
        ...coordinatorProposals,
        [args.projectId]: list.map((item) => (item.id === decided.id ? decided : item)),
      };
      await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
      bb.realtime.publish(CHANGED, { at: Date.now() });
      return { proposal, decided };
    });
    const message = [
      `Changes requested on your proposal "${dismissed.decided.title}" (${dismissed.decided.id}). The proposal was dismissed so you can revise it and propose the updated version with orchestrate_propose.`,
      ...(comment === "" ? [] : [`## General comment\n${comment}`]),
      ...(annotations.length === 0 ? [] : [`## Annotations on the proposal\n${formatAnnotations(annotations)}`]),
    ].join("\n\n");
    try {
      const started = await startCoordinator({
        message,
        projectId: args.projectId,
        parentThreadId: null,
      });
      return {
        proposal: {
          id: dismissed.decided.id,
          kind: dismissed.decided.kind,
          title: dismissed.decided.title,
          status: "dismissed" as const,
          decidedAt: dismissed.decided.decidedAt ?? Date.now(),
          resultId: null,
        },
        goalId: null,
        card: null,
        threadId: started.threadId,
      };
    } catch (error) {
      await withCoordinatorProposalWrite(async () => {
        const current = coordinatorProposals[args.projectId] ?? [];
        if (current.some((item) => item.id === dismissed.proposal.id)) {
          coordinatorProposals = {
            ...coordinatorProposals,
            [args.projectId]: current.map((item) =>
              item.id === dismissed.proposal.id ? dismissed.proposal : item,
            ),
          };
          await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
          bb.realtime.publish(CHANGED, { at: Date.now() });
        }
      });
      throw error;
    }
  }

  async function decideCoordinatorProposalLocked(args: {
    projectId: string;
    id: string;
    action: "approve" | "dismiss";
    autonomy?: CoordinatorRunAutonomy;
  }) {
    const list = coordinatorProposals[args.projectId] ?? [];
    const proposal = list.find((item) => item.id === args.id);
    if (proposal === undefined) {
      throw new PluginCliError(`Coordinator proposal "${args.id}" was not found for this project.`, {
        code: "proposal_not_found",
      });
    }
    if (proposal.status !== "pending") {
      throw new PluginCliError(`This proposal was already ${proposal.status}.`, { code: "proposal_decided" });
    }
    let goalId: string | null = null;
    let card: { id: string; title: string } | null = null;
    if (args.action === "approve") {
      if (proposal.kind === "goal") {
        const setup = await coordinatorSetupState();
        if (!setup.planBound) {
          throw new PluginCliError(
            "Cannot approve this Goal while the Plan stage is unbound. Bind a role to Plan in Flow → Pipeline, then approve it.",
            { code: "plan_unbound", hint: "Open Flow → Pipeline → Plan, bind a role, save, then retry." },
          );
        }
        const created: { goal?: GoalRecord } = {};
        try {
          const goal = await createGoal(
            {
              projectId: proposal.projectId,
              objective: proposal.objective ?? "",
              ...(proposal.doneWhen === undefined ? {} : { doneWhen: proposal.doneWhen }),
              ...(proposal.limits === undefined ? {} : { limits: proposal.limits }),
              ...(proposal.planInput === undefined ? {} : { planInput: proposal.planInput }),
              ...(proposal.followUp === undefined
                ? {}
                : {
                    autoFollow: { ...proposal.followUp, autoApprove: false },
                    supersedeBlockedParent: proposal.followUp.parentRunId,
                  }),
              originThreadId: proposal.threadId,
              autonomy: args.autonomy ?? "auto",
            },
            { onCreated: (goal) => { created.goal = goal; } },
          );
          goalId = goal.id;
        } catch (error) {
          // The Goal record exists (planner spawn failed after it was persisted):
          // keep the proposal approved so approving it again cannot create a second Goal.
          if (created.goal === undefined) throw error;
          goalId = created.goal.id;
        }
      } else {
        const result = await createIntake({
          projectId: proposal.projectId,
          text: proposal.text ?? "",
          title: proposal.title,
          ...(proposal.taskKind === undefined ? {} : { kind: proposal.taskKind }),
          ...(proposal.deps === undefined ? {} : { deps: proposal.deps }),
        });
        card = result.card;
      }
    }
    const decidedAt = Date.now();
    const decided: CoordinatorProposal = {
      ...proposal,
      status: args.action === "approve" ? "approved" : "dismissed",
      decidedAt,
      resultId: goalId ?? card?.id ?? null,
    };
    coordinatorProposals = {
      ...coordinatorProposals,
      [args.projectId]: list.map((item) => (item.id === decided.id ? decided : item)),
    };
    await bb.storage.kv.set(COORDINATOR_PROPOSALS_KEY, coordinatorProposals);
    bb.realtime.publish(CHANGED, { at: Date.now() });
    return {
      proposal: {
        id: decided.id,
        kind: decided.kind,
        title: decided.title,
        status: decided.status === "approved" ? ("approved" as const) : ("dismissed" as const),
        decidedAt,
        resultId: decided.resultId,
      },
      goalId,
      card,
      threadId: null,
    };
  }

  const checkinNotFound = (error: unknown): boolean =>
    /(?:automation|schedule).*(?:not found|does not exist|already deleted)|(?:not found|unknown|already deleted) automation|no such automation/i.test(
      errorText(error),
    );

  async function persistCoordinatorCheckins(next: CoordinatorCheckinStore): Promise<void> {
    await bb.storage.kv.set(COORDINATOR_CHECKINS_KEY, next);
    coordinatorCheckins = next;
    bb.realtime.publish(CHANGED, { at: Date.now() });
  }

  async function createCoordinatorCheckin(args: {
    projectId: string;
    name?: string;
    cron: string;
    timezone: string;
    message?: string;
    autoCreateGoals: boolean;
    autoApprovePlan: boolean;
    autonomy: CoordinatorRunAutonomy;
  }) {
    return withCoordinatorCheckinWrite(() => createCoordinatorCheckinLocked(args));
  }

  async function createCoordinatorCheckinLocked(args: {
    projectId: string;
    name?: string;
    cron: string;
    timezone: string;
    message?: string;
    autoCreateGoals: boolean;
    autoApprovePlan: boolean;
    autonomy: CoordinatorRunAutonomy;
  }) {
    const list = coordinatorCheckins[args.projectId] ?? [];
    if (list.length >= COORDINATOR_CHECKIN_MAX_COUNT) {
      throw new PluginCliError(
        `This project already has ${list.length} coordinator check-ins (max ${COORDINATOR_CHECKIN_MAX_COUNT}). Remove one first.`,
        { code: "checkin_limit" },
      );
    }
    let name: string;
    let cron: string;
    let timezone: string;
    let message: string;
    let policy: CoordinatorRunPolicy;
    try {
      name = normalizeCheckinName(args.name, list);
      cron = normalizeCron(args.cron);
      timezone = normalizeTimezone(args.timezone);
      message = normalizeCheckinMessage(args.message);
      policy = normalizeCoordinatorPolicy({
        autoCreateGoals: args.autoCreateGoals,
        autoApprovePlan: args.autoApprovePlan,
        autonomy: args.autonomy,
      });
    } catch (error) {
      throw new PluginCliError(errorText(error), { code: "checkin_invalid" });
    }
    await assertCoordinatorCheckinSetup(policy);
    let stdout: string;
    try {
      ({ stdout } = await runBbCli(
        automationCreateArgs({
          projectId: args.projectId,
          name,
          cron,
          timezone,
          message,
          policy,
        }),
      ));
    } catch (error) {
      throw new PluginCliError(`Could not create the BB automation: ${errorText(error)}`, {
        code: "checkin_create_failed",
        hint: `Create it in Automations with: ${coordinatorCheckinScript(args.projectId, message, policy)}`,
      });
    }
    const automationId = automationIdFromCli(parseCliJson(stdout));
    if (automationId === null) {
      throw new PluginCliError("BB automation create returned no automation id.", {
        code: "checkin_create_failed",
        hint: `Check Automations in BB, or create it with: ${coordinatorCheckinScript(args.projectId, message, policy)}`,
      });
    }
    const checkin: CoordinatorCheckin = {
      automationId,
      name,
      cron,
      timezone,
      message,
      createdAt: Date.now(),
      ...policy,
    };
    try {
      await persistCoordinatorCheckins({ ...coordinatorCheckins, [args.projectId]: [...list, checkin] });
    } catch (error) {
      let cleanup: string;
      try {
        await runBbCli(automationDeleteArgs(args.projectId, automationId));
        cleanup = "The untracked BB automation was removed.";
      } catch {
        cleanup = `Delete automation ${automationId} in Automations if it still exists.`;
      }
      throw new PluginCliError(
        `The BB automation was created but saving the check-in failed: ${errorText(error)}. ${cleanup}`,
        { code: "checkin_save_failed" },
      );
    }
    return { checkin };
  }

  async function updateCoordinatorCheckin(args: {
    projectId: string;
    automationId: string;
    name?: string;
    cron: string;
    timezone: string;
    message?: string;
    autoCreateGoals: boolean;
    autoApprovePlan: boolean;
    autonomy: CoordinatorRunAutonomy;
  }) {
    return withCoordinatorCheckinWrite(() => updateCoordinatorCheckinLocked(args));
  }

  async function updateCoordinatorCheckinLocked(args: {
    projectId: string;
    automationId: string;
    name?: string;
    cron: string;
    timezone: string;
    message?: string;
    autoCreateGoals: boolean;
    autoApprovePlan: boolean;
    autonomy: CoordinatorRunAutonomy;
  }) {
    const list = coordinatorCheckins[args.projectId] ?? [];
    const existing = list.find((item) => item.automationId === args.automationId);
    if (existing === undefined) {
      throw new PluginCliError(`Coordinator check-in "${args.automationId}" was not found for this project.`, {
        code: "checkin_not_found",
      });
    }
    let name: string;
    let cron: string;
    let timezone: string;
    let message: string;
    let policy: CoordinatorRunPolicy;
    try {
      name = normalizeCheckinName(args.name ?? existing.name, list, existing.automationId);
      cron = normalizeCron(args.cron);
      timezone = normalizeTimezone(args.timezone);
      message = normalizeCheckinMessage(args.message ?? existing.message);
      policy = normalizeCoordinatorPolicy({
        autoCreateGoals: args.autoCreateGoals,
        autoApprovePlan: args.autoApprovePlan,
        autonomy: args.autonomy,
      });
    } catch (error) {
      throw new PluginCliError(errorText(error), { code: "checkin_invalid" });
    }
    await assertCoordinatorCheckinSetup(policy);
    try {
      await runBbCli(
        automationUpdateArgs({
          projectId: args.projectId,
          automationId: existing.automationId,
          name,
          cron,
          timezone,
          message,
          policy,
        }),
      );
    } catch (error) {
      if (checkinNotFound(error)) {
        const remaining = list.filter((item) => item.automationId !== existing.automationId);
        const next = { ...coordinatorCheckins };
        if (remaining.length === 0) delete next[args.projectId];
        else next[args.projectId] = remaining;
        await persistCoordinatorCheckins(next);
        throw new PluginCliError(
          "That BB automation no longer exists; its schedule record was removed. Create a new check-in.",
          { code: "checkin_gone" },
        );
      }
      throw new PluginCliError(`Could not update the BB automation: ${errorText(error)}`, {
        code: "checkin_update_failed",
      });
    }
    const updated: CoordinatorCheckin = {
      ...existing,
      name,
      cron,
      timezone,
      message,
      ...policy,
    };
    const nextList = list.map((item) => (item.automationId === existing.automationId ? updated : item));
    await persistCoordinatorCheckins({ ...coordinatorCheckins, [args.projectId]: nextList });
    return { checkin: updated };
  }

  async function deleteCoordinatorCheckin(projectId: string, automationId: string) {
    return withCoordinatorCheckinWrite(() => deleteCoordinatorCheckinLocked(projectId, automationId));
  }

  async function deleteCoordinatorCheckinLocked(projectId: string, automationId: string) {
    const list = coordinatorCheckins[projectId] ?? [];
    const existing = list.find((item) => item.automationId === automationId);
    if (existing === undefined) return { deleted: false };
    try {
      await runBbCli(automationDeleteArgs(projectId, existing.automationId));
    } catch (error) {
      if (!checkinNotFound(error)) {
        throw new PluginCliError(`Could not delete the BB automation: ${errorText(error)}`, {
          code: "checkin_delete_failed",
        });
      }
    }
    const remaining = list.filter((item) => item.automationId !== existing.automationId);
    const next = { ...coordinatorCheckins };
    if (remaining.length === 0) delete next[projectId];
    else next[projectId] = remaining;
    await persistCoordinatorCheckins(next);
    return { deleted: true };
  }

  async function coordinatorThreadUsable(record: CoordinatorThreadRecord): Promise<boolean> {
    try {
      const thread = (await bb.sdk.threads.get({ threadId: record.threadId })) as {
        status?: string;
        archivedAt?: unknown;
      } | null;
      if (thread === null || thread === undefined) return false;
      if (thread.archivedAt !== undefined && thread.archivedAt !== null) return false;
      const status = thread.status ?? "";
      return status !== "archived" && status !== "deleted" && status !== "cancelled";
    } catch {
      return false;
    }
  }

  async function startCoordinator(args: {
    message: string;
    title?: string;
    projectId: string;
    parentThreadId: string | null;
    policy?: CoordinatorRunPolicy;
  }) {
    const message = args.message.trim();
    if (message === "") {
      throw new PluginCliError("Coordinator message must not be empty", { code: "message_required" });
    }
    let policy: CoordinatorRunPolicy | undefined;
    if (args.policy !== undefined) {
      try {
        policy = normalizeCoordinatorPolicy(args.policy);
      } catch (error) {
        throw new PluginCliError(errorText(error), { code: "checkin_policy_invalid" });
      }
    }
    if (policy !== undefined && policy.autoCreateGoals && stages["plan"] === undefined) {
      throw new PluginCliError(
        "This check-in policy needs the Plan stage bound before it can auto-create Goals.",
        { code: "plan_unbound", hint: "Bind a role to Plan in Flow → Pipeline, or turn off Auto-create Goals." },
      );
    }
    revokeCoordinatorRunPoliciesForProject(args.projectId);
    let runPolicy: { token: string; policy: CoordinatorRunPolicy } | undefined;
    if (policy !== undefined && policy.autoCreateGoals) {
      runPolicy = { token: issueCoordinatorRunPolicy(args.projectId, policy), policy };
    }
    const prompt = await coordinatorPromptFor(args.projectId, message, runPolicy);
    const stored = coordinatorThreads[args.projectId];
    let replacedStale = false;
    if (stored !== undefined) {
      if (await coordinatorThreadUsable(stored)) {
        let sent = false;
        if (runPolicy !== undefined) bindCoordinatorRunPolicy(runPolicy.token, stored.threadId);
        try {
          await sendText(stored.threadId, prompt);
          sent = true;
        } catch (error) {
          if (runPolicy !== undefined) bindCoordinatorRunPolicy(runPolicy.token, null);
          bb.log.warn(
            `coordinator reuse failed for ${stored.threadId} (${errorText(error)}); spawning a new thread`,
          );
        }
        if (sent) {
          const nextThreads = {
            ...coordinatorThreads,
            [args.projectId]: {
              ...stored,
              updatedAt: Date.now(),
              lastMessage: message.slice(0, COORDINATOR_MESSAGE_MAX),
            },
          };
          await bb.storage.kv.set(COORDINATOR_THREADS_KEY, nextThreads);
          coordinatorThreads = nextThreads;
          coordinatorThreadIds.add(stored.threadId);
          return {
            threadId: stored.threadId,
            role: stored.role,
            providerId: stored.providerId,
            model: stored.model,
            reasoningLevel: stored.reasoningLevel,
            parentThreadId: stored.parentThreadId,
            reused: true,
            replacedStale: false,
          };
        }
      }
      replacedStale = true;
    }
    let result: Awaited<ReturnType<typeof spawnRole>>;
    try {
      result = await spawnRole({
        stage: "coordinator",
        prompt,
        title: args.title ?? "Project coordinator",
        projectId: args.projectId,
        parentThreadId: args.parentThreadId,
        allowInheritFallback: true,
        visibility: "visible",
      });
    } catch (error) {
      revokeCoordinatorRunPolicy(runPolicy?.token);
      throw error;
    }
    if (runPolicy !== undefined) bindCoordinatorRunPolicy(runPolicy.token, result.threadId);
    const nextThreads = {
      ...coordinatorThreads,
      [args.projectId]: {
        threadId: result.threadId,
        updatedAt: Date.now(),
        role: result.role,
        providerId: result.providerId,
        model: result.model,
        reasoningLevel: result.reasoningLevel,
        parentThreadId: result.parentThreadId,
        lastMessage: message.slice(0, COORDINATOR_MESSAGE_MAX),
      },
    };
    await bb.storage.kv.set(COORDINATOR_THREADS_KEY, nextThreads);
    coordinatorThreads = nextThreads;
    coordinatorThreadIds.add(result.threadId);
    return { ...result, reused: false, replacedStale };
  }

  let coordinatorWakeWriteQueue: Promise<void> = Promise.resolve();
  let coordinatorWakePersistScheduled = false;
  function coordinatorWakePersistedSnapshot(): CoordinatorWakeQueue {
    const pending = { ...coordinatorWakeQueue.pending };
    // Batches being delivered stay in the persisted snapshot until delivery finishes, so an
    // enqueue during a flush cannot erase them from kv if the plugin crashes mid-flush.
    for (const [projectId, entry] of Object.entries(coordinatorWakeInFlight)) {
      const current = pending[projectId];
      pending[projectId] =
        current === undefined
          ? entry
          : {
              firstAt: Math.min(entry.firstAt, current.firstAt),
              events: [...entry.events, ...current.events].slice(-COORDINATOR_WAKE_MAX_PENDING),
            };
    }
    return { ...coordinatorWakeQueue, pending };
  }
  function persistCoordinatorWakeQueue(): Promise<void> {
    const snapshot = coordinatorWakePersistedSnapshot();
    const run = coordinatorWakeWriteQueue.then(async () => {
      try {
        await bb.storage.kv.set(COORDINATOR_WAKE_KEY, snapshot);
      } catch (error) {
        bb.log.warn(`coordinator wake queue persist failed: ${errorText(error)}`);
      }
    });
    coordinatorWakeWriteQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  // Coalesce same-tick enqueues into one kv write.
  function scheduleCoordinatorWakePersist(): void {
    if (coordinatorWakePersistScheduled) return;
    coordinatorWakePersistScheduled = true;
    queueMicrotask(() => {
      coordinatorWakePersistScheduled = false;
      void persistCoordinatorWakeQueue();
    });
  }

  const COORDINATION_METRICS_PERSIST_DELAY_MS = 50;
  let coordinationMetricsWriteQueue: Promise<void> = Promise.resolve();
  let coordinationMetricsPersistTimer: ReturnType<typeof setTimeout> | undefined;
  async function persistCoordinationMetrics(): Promise<void> {
    if (coordinationMetricsPersistTimer !== undefined) {
      clearTimeout(coordinationMetricsPersistTimer);
      coordinationMetricsPersistTimer = undefined;
    }
    const snapshot = coordinationMetrics;
    const run = coordinationMetricsWriteQueue.then(async () => {
      try {
        await bb.storage.kv.set(COORDINATION_METRICS_KEY, snapshot);
      } catch (error) {
        bb.log.warn(`coordination metrics persist failed: ${errorText(error)}`);
      }
    });
    coordinationMetricsWriteQueue = run.then(() => undefined, () => undefined);
    await run;
  }
  // Metrics are counters, not durable work: write-behind batches bursts into one kv write and
  // accepts losing at most the last 50 ms of increments on an abrupt crash.
  function scheduleCoordinationMetricsPersist(): void {
    if (coordinationMetricsPersistTimer !== undefined) return;
    coordinationMetricsPersistTimer = setTimeout(() => {
      coordinationMetricsPersistTimer = undefined;
      void persistCoordinationMetrics();
    }, COORDINATION_METRICS_PERSIST_DELAY_MS);
    (coordinationMetricsPersistTimer as { unref?: () => void }).unref?.();
  }
  function recordCoordinationMetric(projectId: string, field: CoordinationMetricField): void {
    coordinationMetrics = bumpCoordinationMetric(coordinationMetrics, projectId, field);
    scheduleCoordinationMetricsPersist();
  }

  /** Queue one event for the project's next coalesced coordinator wake (while the setting is on). */
  function enqueueCoordinatorEvent(event: Omit<CoordinatorWakeEvent, "at"> & { at?: number }): void {
    if (!configCache.coordinatorWakeEnabled) return;
    coordinatorWakeQueue = enqueueCoordinatorWake(coordinatorWakeQueue, {
      ...event,
      at: event.at ?? Date.now(),
    });
    scheduleCoordinatorWakeFlush();
    scheduleCoordinatorWakePersist();
  }

  // ---- stall monitor + idle sweep -----------------------------------------
  // Both opt-in; one unref'd 60 s timer that only exists while a setting is on.
  const COORDINATION_TICK_MS = 60_000;

  function refreshCoordinationTimer(): void {
    const wanted = configCache.stallScanEnabled || configCache.idleSweepEnabled;
    if (!wanted) {
      if (coordinationTimer !== undefined) {
        clearInterval(coordinationTimer);
        coordinationTimer = undefined;
      }
      return;
    }
    if (coordinationTimer !== undefined) return;
    coordinationTimer = setInterval(() => {
      if (coordinationTickRunning) return;
      coordinationTickRunning = true;
      runCoordinationTick(Date.now())
        .catch((error: unknown) => bb.log.warn(`coordination tick failed: ${errorText(error)}`))
        .finally(() => {
          coordinationTickRunning = false;
        });
    }, COORDINATION_TICK_MS);
    coordinationTimer.unref();
  }

  async function collectStallObservations(): Promise<StallObservation[]> {
    const observations: StallObservation[] = [];
    for (const goal of Object.values(goals)) {
      const goalLabel = runLabel(goal);
      for (const card of goal.cards) {
        const base = {
          key: `${goal.id}:${card.key}`,
          goalId: goal.id,
          projectId: goal.projectId,
          goalLabel,
          cardId: card.id,
          cardKey: card.key,
          cardTitle: card.title,
          goalStatus: goal.status,
          cardStatus: card.status,
          lastError: card.lastError,
        };
        if (goal.status === "running" && card.status === "running") {
          const threadId = card.threadId ?? null;
          let lastActivityAt: number | null = card.startedAt ?? null;
          if (threadId !== null) {
            try {
              const thread = await bb.sdk.threads.get({ threadId });
              const updatedAt = typeof thread.updatedAt === "number" ? thread.updatedAt : 0;
              lastActivityAt = Math.max(lastActivityAt ?? 0, updatedAt);
            } catch {
              // Thread gone: the card start time still ages it out and parks it.
            }
          }
          observations.push({ ...base, threadId, lastActivityAt });
          continue;
        }
        if (card.status === "blocked" && isCoordinatorEscalationWait(card.lastError)) {
          observations.push({ ...base, threadId: null, lastActivityAt: null });
        }
      }
    }
    return observations;
  }

  async function runStallScan(now: number): Promise<StallAction[]> {
    const cfg = await getConfig();
    if (!cfg.stallScanEnabled) return [];
    const raw = await collectStallObservations();
    // A coordinator wake that cannot be queued burns no state: skip blocked observations
    // while coordinator wakes are off or the project has no usable coordinator thread.
    const wakeUsable = new Map<string, boolean>();
    const observations: StallObservation[] = [];
    for (const obs of raw) {
      if (obs.cardStatus === "blocked") {
        if (!cfg.coordinatorWakeEnabled) continue;
        if (!wakeUsable.has(obs.projectId)) {
          const stored = coordinatorThreads[obs.projectId];
          let usable = false;
          if (stored !== undefined) {
            try {
              usable = await coordinatorThreadUsable(stored);
            } catch {
              usable = false;
            }
          }
          wakeUsable.set(obs.projectId, usable);
        }
        if (wakeUsable.get(obs.projectId) !== true) continue;
      }
      observations.push(obs);
    }
    const result = stallScan({
      now,
      policy: { enabled: true, minutes: cfg.stallMinutes, maxNudges: cfg.stallMaxNudges },
      observations,
      state: stallState,
    });
    const prevState = stallState;
    let nextState = result.state;
    const restore = (key: string): void => {
      // An action that never landed must not spend the card's window or nudge count.
      const copy = { ...nextState };
      const previous = prevState[key];
      if (previous === undefined) delete copy[key];
      else copy[key] = previous;
      nextState = copy;
    };
    const applied: StallAction[] = [];
    for (const action of result.actions) {
      if (action.kind === "nudge-worker") {
        const valid = await enqueue(async () => {
          const goal = goals[action.goalId];
          const card = goal?.cards.find((item) => item.key === action.cardKey);
          if (goal === undefined || card === undefined) return false;
          return nudgeStillValid(action, {
            goalStatus: goal.status,
            cardStatus: card.status,
            threadId: card.threadId ?? null,
          });
        });
        if (!valid || action.threadId === null) {
          restore(action.key);
          continue;
        }
        try {
          await sendText(action.threadId, action.note);
          applied.push(action);
        } catch (error) {
          restore(action.key);
          bb.log.warn(`stall nudge failed for ${action.threadId}: ${errorText(error)}`);
        }
      } else if (action.kind === "park-worker") {
        if (await blockCardWithReason(action.goalId, action.projectId, action.cardKey, action.note)) {
          applied.push(action);
        } else {
          restore(action.key);
        }
      } else if (action.kind === "wake-coordinator") {
        const valid = await enqueue(async () => {
          const goal = goals[action.goalId];
          const card = goal?.cards.find((item) => item.key === action.cardKey);
          if (goal === undefined || card === undefined) return false;
          return wakeStillValid(action, {
            goalStatus: goal.status,
            cardStatus: card.status,
            lastError: card.lastError,
          });
        });
        if (!valid) {
          // The escalation moved on while scanning: do not burn the once-per-escalation mark.
          restore(action.key);
          continue;
        }
        enqueueCoordinatorEvent({
          projectId: action.projectId,
          goalId: action.goalId,
          goalLabel: action.goalLabel,
          cardId: action.cardId,
          cardKey: action.cardKey,
          cardTitle: action.cardTitle,
          kind: "escalation-stalled",
          text: action.note,
        });
        applied.push(action);
      }
    }
    stallState = nextState;
    await bb.storage.kv.set(STALL_STATE_KEY, stallState);
    return applied;
  }

  async function runIdleSweep(now: number): Promise<string[]> {
    const cfg = await getConfig();
    if (!cfg.idleSweepEnabled || !cfg.coordinatorWakeEnabled) return [];
    // An undelivered sweep entry with no matching event left in the wake queue can never be
    // confirmed (queue overflow evicted it, or the entry outlived the queue): drop it.
    const inFlight = new Set(
      Object.entries(coordinatorWakeQueue.pending)
        .filter(([, pending]) => pending.events.some((event) => event.kind === IDLE_SWEEP_KIND))
        .map(([projectId]) => projectId),
    );
    const orphans = Object.entries(idleSweepState)
      .filter(([projectId, entry]) => entry.delivered !== true && !inFlight.has(projectId))
      .map(([projectId]) => projectId);
    if (orphans.length > 0) await rollbackUndeliveredSweeps(orphans);
    const projects: IdleSweepProject[] = [];
    for (const [projectId, stored] of Object.entries(coordinatorThreads)) {
      let idle = false;
      try {
        if (!(await coordinatorThreadUsable(stored))) throw new Error("coordinator thread unusable");
        const location = await boardLocation(projectId);
        const { board } = await readBoardAt(location);
        const activeGoal = Object.values(goals).some(
          (goal) =>
            goal.projectId === projectId &&
            (goal.status === "running" ||
              goal.status === "queued" ||
              goal.status === "planning" ||
              goal.status === "awaiting_approval"),
        );
        idle = !activeGoal && !boardTasks(board).some((task) => task.state === "todo" || task.state === "doing");
      } catch {
        // No readable board: not a sweep candidate.
      }
      const proposals = coordinatorProposals[projectId] ?? [];
      projects.push({
        projectId,
        idle,
        pendingProposals: proposals.filter((proposal) => proposal.status === "pending").length,
        lastProposalAt: proposals.reduce((max, proposal) => Math.max(max, proposal.createdAt), 0),
      });
    }
    const { due } = idleSweepDue({
      now,
      policy: {
        enabled: true,
        everyMinutes: cfg.idleSweepEveryMinutes,
        idleMinutes: cfg.idleSweepIdleMinutes,
        maxProposals: cfg.idleSweepMaxProposals,
      },
      state: idleSweepState,
      projects,
    });
    if (due.length === 0) return due;
    const next: IdleSweepState = { ...idleSweepState };
    for (const projectId of due) {
      const proposals = coordinatorProposals[projectId] ?? [];
      next[projectId] = sweepEntryFor({
        now,
        previous: idleSweepState[projectId],
        proposalCreatedAt: proposals.map((proposal) => proposal.createdAt),
        maxProposals: cfg.idleSweepMaxProposals,
      });
      enqueueCoordinatorEvent({
        projectId,
        goalId: "",
        goalLabel: "board",
        cardId: "",
        cardKey: "",
        cardTitle: "Idle board",
        kind: IDLE_SWEEP_KIND,
        text: renderIdleSweepRequest(cfg.idleSweepMaxProposals),
        at: now,
      });
    }
    idleSweepState = next;
    await bb.storage.kv.set(IDLE_SWEEP_STATE_KEY, idleSweepState);
    return due;
  }

  async function runCoordinationTick(now: number) {
    const actions = await runStallScan(now);
    const due = await runIdleSweep(now);
    return {
      stall: {
        actions: actions.map((action) => ({
          kind: action.kind,
          key: action.key,
          goalId: action.goalId,
          cardId: action.cardId,
        })),
      },
      sweep: { due },
    };
  }

  function coordinatorWakeDelayMs(now: number): number | null {
    if (!configCache.coordinatorWakeEnabled) return null;
    const dueAt = nextCoordinatorWakeAt(
      coordinatorWakeQueue,
      Math.round(configCache.coordinatorWakeCoalesceMinutes) * 60_000,
    );
    if (dueAt === null) return null;
    const delayMs = dueAt - now;
    // Node timers overflow past ~24.8 days; the coalesce window is capped at 60 minutes.
    return Math.min(Math.max(0, delayMs), 60 * 60_000);
  }

  function scheduleCoordinatorWakeFlush(): void {
    if (coordinatorWakeTimer !== undefined) {
      clearTimeout(coordinatorWakeTimer);
      coordinatorWakeTimer = undefined;
    }
    const delayMs = coordinatorWakeDelayMs(Date.now());
    if (delayMs === null) return;
    coordinatorWakeTimer = setTimeout(() => {
      coordinatorWakeTimer = undefined;
      void flushCoordinatorWakes().catch((error: unknown) => {
        bb.log.warn(`coordinator wake failed: ${errorText(error)}`);
      });
    }, delayMs);
    if (typeof coordinatorWakeTimer === "object" && "unref" in coordinatorWakeTimer) coordinatorWakeTimer.unref();
  }

  // An idle sweep is recorded at dispatch as undelivered; only a batch that reached the
  // coordinator thread confirms it. A dropped or failed batch rolls the entry back so the
  // next tick can dispatch the sweep again.
  async function rollbackUndeliveredSweeps(projectIds: readonly string[]): Promise<void> {
    const next = { ...idleSweepState };
    let changed = false;
    for (const projectId of projectIds) {
      const entry = next[projectId];
      if (entry !== undefined && entry.delivered !== true) {
        delete next[projectId];
        changed = true;
      }
    }
    if (!changed) return;
    idleSweepState = next;
    await bb.storage.kv.set(IDLE_SWEEP_STATE_KEY, idleSweepState);
  }

  async function confirmSweepDelivered(batch: CoordinatorWakeBatch): Promise<void> {
    if (!batch.events.some((event) => event.kind === IDLE_SWEEP_KIND)) return;
    const entry = idleSweepState[batch.projectId];
    if (entry === undefined || entry.delivered === true) return;
    const next = { ...idleSweepState, [batch.projectId]: { ...entry, delivered: true } };
    idleSweepState = next;
    await bb.storage.kv.set(IDLE_SWEEP_STATE_KEY, next);
  }

  async function rollbackSweepDispatch(batch: CoordinatorWakeBatch): Promise<void> {
    if (!batch.events.some((event) => event.kind === IDLE_SWEEP_KIND)) return;
    await rollbackUndeliveredSweeps([batch.projectId]);
  }

  async function flushCoordinatorWakes(): Promise<void> {
    if (coordinatorWakeFlushRunning) {
      coordinatorWakeFlushPending = true;
      return;
    }
    coordinatorWakeFlushRunning = true;
    try {
      await flushCoordinatorWakesLocked();
    } finally {
      coordinatorWakeFlushRunning = false;
      if (coordinatorWakeFlushPending) {
        coordinatorWakeFlushPending = false;
        scheduleCoordinatorWakeFlush();
      }
    }
  }

  async function flushCoordinatorWakesLocked(): Promise<void> {
    // Make sure the batches about to be delivered are already durable in kv.
    await coordinatorWakeWriteQueue;
    const cfg = await getConfig();
    if (!cfg.coordinatorWakeEnabled) {
      const sweptProjects = Object.entries(coordinatorWakeQueue.pending)
        .filter(([, pending]) => pending.events.some((event) => event.kind === IDLE_SWEEP_KIND))
        .map(([projectId]) => projectId);
      coordinatorWakeQueue = { ...coordinatorWakeQueue, pending: {} };
      await persistCoordinatorWakeQueue();
      await rollbackUndeliveredSweeps(sweptProjects);
      return;
    }
    const pendingBefore = coordinatorWakeQueue.pending;
    const taken = takeDueCoordinatorWakes(coordinatorWakeQueue, Date.now(), {
      coalesceMs: Math.round(cfg.coordinatorWakeCoalesceMinutes) * 60_000,
      maxPerHour: cfg.coordinatorWakeMaxPerHour,
    });
    coordinatorWakeQueue = taken.queue;
    for (const batch of taken.due) {
      coordinatorWakeInFlight = {
        ...coordinatorWakeInFlight,
        [batch.projectId]: pendingBefore[batch.projectId] ?? {
          firstAt: batch.events[0]?.at ?? Date.now(),
          events: batch.events,
        },
      };
    }
    for (const batch of taken.dropped) {
      bb.log.warn(
        `coordinator wake dropped for ${batch.projectId}: hourly cap (${cfg.coordinatorWakeMaxPerHour}) reached`,
      );
      await rollbackSweepDispatch(batch);
    }
    for (const batch of taken.due) {
      let delivered = false;
      try {
        delivered = await wakeCoordinatorWithBatch(batch);
      } catch (error) {
        bb.log.warn(`coordinator wake failed for ${batch.projectId} (${errorText(error)})`);
      }
      if (delivered) await confirmSweepDelivered(batch);
      else await rollbackSweepDispatch(batch);
    }
    // Persist after delivery so a crash mid-flush replays the batch (at-least-once) instead of losing it.
    coordinatorWakeInFlight = {};
    await persistCoordinatorWakeQueue();
    scheduleCoordinatorWakeFlush();
  }

  async function wakeCoordinatorWithBatch(batch: CoordinatorWakeBatch): Promise<boolean> {
    const stored = coordinatorThreads[batch.projectId];
    if (stored === undefined || !(await coordinatorThreadUsable(stored))) {
      bb.log.warn(`coordinator wake skipped for ${batch.projectId}: no usable coordinator thread`);
      return false;
    }
    const message = renderCoordinatorWakePrompt(batch);
    try {
      const prompt = await coordinatorPromptFor(batch.projectId, message, undefined, "Events since the last check-in");
      await sendText(stored.threadId, prompt);
    } catch (error) {
      bb.log.warn(`coordinator wake failed for ${stored.threadId} (${errorText(error)})`);
      return false;
    }
    const nextThreads = {
      ...coordinatorThreads,
      [batch.projectId]: { ...stored, updatedAt: Date.now(), lastMessage: message.slice(0, COORDINATOR_MESSAGE_MAX) },
    };
    coordinatorThreads = nextThreads;
    await bb.storage.kv.set(COORDINATOR_THREADS_KEY, nextThreads);
    return true;
  }

  const AUTO_FOLLOW_SOURCE = "auto-follow";
  const LEGACY_AUTO_FOLLOW_SOURCE = "auto-follow-poc";
  // ---- auto-follow (bounded, opt-in, evidence-logged) ------------------
  async function saveAutoFollowPolicy(patch: Record<string, unknown>): Promise<AutoFollowPolicy> {
    const cleaned = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const intFields = [
      ["maxCards", AUTO_FOLLOW_MAX_CARDS, "maxCards"],
      ["maxPerRun", AUTO_FOLLOW_MAX_PER_RUN, "maxPerRun"],
      ["maxAttempts", AUTO_FOLLOW_MAX_ATTEMPTS, "maxAttempts"],
    ] as const;
    for (const [key, max, label] of intFields) {
      if (cleaned[key] === undefined) continue;
      const value = cleaned[key];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
        throw new PluginCliError(`auto-follow ${label} must be an integer between 1 and ${max}.`, {
          code: "auto_follow_invalid",
        });
      }
    }
    if (cleaned.maxMinutes !== undefined) {
      const value = cleaned.maxMinutes;
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < AUTO_FOLLOW_MIN_MINUTES ||
        value > AUTO_FOLLOW_MAX_MINUTES
      ) {
        throw new PluginCliError(
          `auto-follow maxMinutes must be a number between ${AUTO_FOLLOW_MIN_MINUTES} and ${AUTO_FOLLOW_MAX_MINUTES}.`,
          { code: "auto_follow_invalid" },
        );
      }
    }
    autoFollowPolicy = normalizeAutoFollowPolicy({ ...autoFollowPolicy, ...cleaned });
    await bb.storage.kv.set(AUTO_FOLLOW_POLICY_KEY, autoFollowPolicy);
    for (const goal of Object.values(goals)) {
      if ((goal.autoFollow ?? null) === null) continue;
      if (goalIsFinished(goal.status) || goal.status === "cancelled") continue;
      scheduleAutoFollowDeadline(goal.id);
    }
    return autoFollowPolicy;
  }

  async function recordAutoFollow(entry: Omit<AutoFollowLogEntry, "at">): Promise<void> {
    autoFollowLog = [...autoFollowLog, { ...entry, at: Date.now() }].slice(-50);
    try {
      await bb.storage.kv.set(AUTO_FOLLOW_LOG_KEY, autoFollowLog);
    } catch (error) {
      bb.log.warn(`auto-follow log persist failed: ${errorText(error)}`);
    }
  }

  function clearAutoFollowTimer(goalId: string): void {
    const timer = autoFollowTimers.get(goalId);
    if (timer !== undefined) {
      clearTimeout(timer);
      autoFollowTimers.delete(goalId);
    }
  }

  function autoFollowEffectiveDeadline(goal: GoalRecord): number | null {
    const meta = goal.autoFollow ?? null;
    if (meta === null) return null;
    const base =
      typeof meta.deadlineAt === "number" && Number.isFinite(meta.deadlineAt) ? meta.deadlineAt : null;
    const snapshot = normalizeAutoFollowSnapshot(meta.policy);
    if (snapshot === null) return base;
    const minutes = Math.min(snapshot.maxMinutes, autoFollowPolicy.maxMinutes);
    const capped = goal.createdAt + Math.max(0, minutes) * 60_000;
    return base === null ? capped : Math.min(base, capped);
  }

  function scheduleAutoFollowDeadline(goalId: string): void {
    clearAutoFollowTimer(goalId);
    const goal = goalById(goalId);
    if (goal === undefined || goal.autoFollow?.autoApprove === false) return;
    const deadlineAt = autoFollowEffectiveDeadline(goal);
    if (deadlineAt === null) return;
    const delay = Math.max(0, deadlineAt - Date.now());
    const timer = setTimeout(() => {
      void handleAutoFollowDeadline(goalId).catch((error: unknown) => {
        bb.log.warn(`auto-follow deadline handler failed for ${goalId}: ${errorText(error)}`);
      });
    }, Math.min(delay, 2_147_483_647));
    timer.unref?.();
    autoFollowTimers.set(goalId, timer);
  }

  async function handleAutoFollowDeadline(goalId: string): Promise<void> {
    autoFollowTimers.delete(goalId);
    const threadsToStop = new Set<string>();
    let nextDeadline: number | null = null;
    let barrierGoalId: string | null = null;
    let barrierKey: string | null = null;
    try {
    const stopped = await enqueue(async () => {
      const current = goalById(goalId);
      if (current === undefined) return undefined;
      const meta = current.autoFollow ?? null;
      if (meta === null || meta.autoApprove === false) return undefined;
      if (goalIsFinished(current.status) || current.status === "cancelled") return undefined;
      const deadline = autoFollowEffectiveDeadline(current);
      if (deadline === null) return undefined;
      if (!autoFollowDeadlineExceeded(deadline)) {
        nextDeadline = deadline;
        return undefined;
      }
      const pushThread = (threadId: string | null): void => {
        if (typeof threadId === "string" && threadId !== "" && !threadId.startsWith("starting:")) {
          threadsToStop.add(threadId);
        }
      };
      barrierGoalId = current.id;
      const barrierMeta = syncMetaFor(current);
      barrierKey = beginSyncGuardMutation(
        syncGuardInstanceToken,
        current.id,
        barrierMeta.hostId,
        barrierMeta.cwd,
      );
      const card = current.cards.find(
        (item) => item.status === "running" || item.status === "awaiting_review",
      );
      for (const item of current.cards) {
        clearReviewHandoffTimer(current.id, item.key);
        item.pendingReview = null;
        pushThread(item.threadId);
      }
      if (card !== undefined) {
        card.status = "pending";
        card.threadId = null;
        await resetGoalCardBoard(current, card.id);
      }
      pushThread(current.currentWorkerThreadId);
      pushThread(current.plannerThreadId);
      for (const fix of current.fixThreads ?? []) pushThread(fix.threadId);
      current.currentWorkerThreadId = null;
      current.plannerThreadId = null;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    if (stopped === undefined) {
      if (nextDeadline !== null) scheduleAutoFollowDeadline(goalId);
      return;
    }
    cancelVerification(stopped.id);
    for (const threadId of threadsToStop) {
      try {
        await bb.sdk.threads.stop({ threadId });
      } catch (error) {
        bb.log.warn(`auto-follow timeout stop failed: ${errorText(error)}`);
      }
    }
    await quiesceGoal(stopped.id);
    await recordGoalSyncCompletion(stopped.id, "auto-follow-timeout", { scheduleProject: false });
    const blocked = await enqueue(async () => {
      const current = goalById(stopped.id);
      if (current === undefined || goalIsFinished(current.status) || current.status === "blocked") return null;
      const meta = current.autoFollow ?? null;
      if (meta === null) return null;
      meta.timedOutAt = Date.now();
      current.status = "blocked";
      current.error = `Auto-follow time cap reached (${meta.policy?.maxMinutes ?? 0} min); stopped for human review.`;
      current.updatedAt = Date.now();
      await persistGoals();
      return current;
    });
    scheduleProjectSync(stopped.projectId);
    if (blocked === null) return;
    const meta = blocked.autoFollow ?? null;
    await recordAutoFollow({
      parentRunId: meta?.parentRunId ?? blocked.id,
      projectId: blocked.projectId,
      outcome: "awaiting-human",
      reason: "time-budget",
      timeoutKind: "running",
      detail: `time cap ${meta?.policy?.maxMinutes ?? 0} min reached; goal ${blocked.id} blocked for human review`,
      followUpRunId: blocked.id,
    });
    } finally {
      if (barrierGoalId !== null) {
        if (barrierKey !== null) endSyncGuardMutation(barrierKey, syncGuardInstanceToken);
        noteGoalSyncMutation(barrierGoalId);
      }
    }
  }

  async function autoFollowMetrics(): Promise<AutoFollowMetrics> {
    const logMetrics: AutoFollowMetrics["log"] = {
      created: 0,
      approved: 0,
      skipped: 0,
      awaitingHuman: 0,
      timedOut: 0,
      timedOutBeforeRun: 0,
      timedOutRunning: 0,
      skippedByReason: {},
    };
    for (const entry of autoFollowLog) {
      if (entry.outcome === "created") logMetrics.created += 1;
      else if (entry.outcome === "approved") logMetrics.approved += 1;
      else if (entry.outcome === "skipped") {
        logMetrics.skipped += 1;
        const reason = entry.reason ?? "unknown";
        logMetrics.skippedByReason[reason] = (logMetrics.skippedByReason[reason] ?? 0) + 1;
      } else if (entry.outcome === "awaiting-human") {
        logMetrics.awaitingHuman += 1;
        if (entry.reason === "time-budget") {
          const kind =
            entry.timeoutKind ??
            (/auto-approve declined/.test(entry.detail) ? "before-run" : "running");
          if (kind === "before-run") logMetrics.timedOutBeforeRun += 1;
          else logMetrics.timedOutRunning += 1;
        }
      }
    }
    const followGoals = Object.values(goals).filter(
      (goal) => (goal.autoFollow ?? null) !== null && goal.autoFollow?.autoApprove !== false,
    );
    const byStatus: Record<string, number> = {};
    let autoApproved = 0;
    let cardCount = 0;
    let attempts = 0;
    let escalations = 0;
    let terminal = 0;
    let terminalMs = 0;
    let timedOutRunningGoals = 0;
    for (const goal of followGoals) {
      byStatus[goal.status] = (byStatus[goal.status] ?? 0) + 1;
      if (
        goal.autoFollow?.approved?.source === AUTO_FOLLOW_SOURCE ||
        goal.autoFollow?.approved?.source === LEGACY_AUTO_FOLLOW_SOURCE ||
        goal.approval?.source === AUTO_FOLLOW_SOURCE ||
        goal.approval?.source === LEGACY_AUTO_FOLLOW_SOURCE
      ) {
        autoApproved += 1;
      }
      if (typeof goal.autoFollow?.timedOutAt === "number" && Number.isFinite(goal.autoFollow.timedOutAt)) {
        timedOutRunningGoals += 1;
      }
      cardCount += goal.cards.length;
      for (const card of goal.cards) {
        attempts += card.attempts;
        escalations += card.teamEscalations?.length ?? 0;
      }
      if (goalIsTerminal(goal.status)) {
        terminal += 1;
        terminalMs += Math.max(0, goal.updatedAt - goal.createdAt);
      }
    }
    logMetrics.created = followGoals.length;
    logMetrics.approved = autoApproved;
    logMetrics.timedOutRunning = Math.max(logMetrics.timedOutRunning, timedOutRunningGoals);
    logMetrics.timedOut = logMetrics.timedOutBeforeRun + logMetrics.timedOutRunning;
    const shadow = { total: 0, proposed: 0, active: 0, done: 0, discarded: 0, other: 0 };
    try {
      const projects = await bb.sdk.projects.list({ includePersonal: false });
      const seenBoards = new Set<string>();
      for (const project of projects) {
        let location: Awaited<ReturnType<typeof boardLocation>>;
        try {
          location = await boardLocation(project.id);
        } catch {
          continue;
        }
        const boardKey = `${location.hostId ?? ""}|${location.path}`;
        if (seenBoards.has(boardKey)) continue;
        seenBoards.add(boardKey);
        let board: Record<string, unknown>;
        try {
          ({ board } = await readBoardAt(location));
        } catch {
          continue;
        }
        for (const task of boardTasks(board)) {
          if (!(task.desc ?? "").includes("[orchestrate-followup:")) continue;
          shadow.total += 1;
          if (task.state === "proposed") shadow.proposed += 1;
          else if (task.state === "done") shadow.done += 1;
          else if (task.state === "cancelled") shadow.discarded += 1;
          else if (task.state === "todo" || task.state === "in_progress" || task.state === "review" || task.state === "blocked") {
            shadow.active += 1;
          } else shadow.other += 1;
        }
      }
    } catch (error) {
      bb.log.warn(`auto-follow shadow metrics failed: ${errorText(error)}`);
    }
    return {
      log: logMetrics,
      goals: {
        total: followGoals.length,
        byStatus,
        autoApproved,
        cards: cardCount,
        attempts,
        escalations,
        terminal,
        avgElapsedMs: terminal === 0 ? null : Math.round(terminalMs / terminal),
      },
      shadow: {
        ...shadow,
        acceptanceRate:
          shadow.done + shadow.discarded === 0
            ? null
            : Number(((shadow.done / (shadow.done + shadow.discarded)) * 100).toFixed(1)),
      },
    };
  }

  async function maybeStartAutoFollow(parent: GoalRecord): Promise<void> {
    const policy = autoFollowPolicy;
    const { specs } = await freshFollowUpSpecs(parent);
    const parentLive = goalById(parent.id);
    const priorCreated = parentLive === undefined ? 0 : liveAutoFollowChildren(parentLive).length;
    const decision = autoFollowStartDecision({
      policy,
      projectId: parent.projectId,
      parent: { id: parent.id, isFollowUp: (parent.autoFollow ?? null) !== null },
      specs: specs.length,
      priorCreated,
      hasActiveRun: Object.values(goals).some(
        (goal) =>
          goal.projectId === parent.projectId &&
          goal.id !== parent.id &&
          !goalIsFinished(goal.status),
      ),
    });
    if (!decision.ok) {
      if (
        decision.reason !== "policy-disabled" &&
        decision.reason !== "project-not-allowed" &&
        decision.reason !== "no-followups"
      ) {
        await recordAutoFollow({
          parentRunId: parent.id,
          projectId: parent.projectId,
          outcome: "skipped",
          reason: decision.reason,
          detail: decision.reason,
        });
      }
      return;
    }
    await startAutoFollowGoal(parent, specs);
  }

  async function maybeAutoApproveCheckinGoal(goalId: string): Promise<GoalRecord | null> {
    const shot = await enqueue(async () => {
      const current = goalById(goalId);
      if (
        current === undefined ||
        current.autoApprovePlan !== true ||
        current.status !== "awaiting_approval" ||
        current.plan === null
      ) {
        return null;
      }
      current.autoApprovePlan = false;
      current.updatedAt = Date.now();
      await persistGoals();
      return {
        id: current.id,
        planVersion: current.planVersion ?? planVersionOf(current.plan.tasks),
        planGeneration: current.planGeneration,
      };
    });
    if (shot === null) return null;
    try {
      return await approveRunInternal(shot.id, {
        source: "coordinator-checkin",
        planVersion: shot.planVersion,
        planGeneration: shot.planGeneration,
      });
    } catch (error) {
      await enqueue(async () => {
        const current = goalById(shot.id);
        if (current === undefined || current.status !== "awaiting_approval") return;
        current.error = `Auto-approval of the plan failed: ${errorText(error)}`;
        current.updatedAt = Date.now();
        await persistGoals();
      });
      return goalById(shot.id) ?? null;
    }
  }

  async function maybeAutoApproveFollowUp(goal: GoalRecord): Promise<void> {
    const meta = goal.autoFollow ?? null;
    if (meta === null || meta.autoApprove === false || (meta.approved ?? null) !== null) return;
    if (goal.status !== "awaiting_approval" || goal.plan === null) return;
    const rawSnapshot = normalizeAutoFollowSnapshot(meta.policy);
    if (rawSnapshot === null) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "policy-missing",
        detail: "auto-approve declined: creation policy snapshot is missing or invalid",
        followUpRunId: goal.id,
      });
      return;
    }
    if (typeof meta.deadlineAt !== "number" || !Number.isFinite(meta.deadlineAt)) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "deadline-missing",
        detail: "auto-approve declined: creation deadline is missing or invalid",
        followUpRunId: goal.id,
      });
      return;
    }
    if (!autoFollowEnabledFor(autoFollowPolicy, goal.projectId)) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "policy-disabled",
        detail: "auto-approve skipped: policy disabled or project removed",
        followUpRunId: goal.id,
      });
      return;
    }
    const effectiveDeadline = autoFollowEffectiveDeadline(goal);
    if (effectiveDeadline === null || autoFollowDeadlineExceeded(effectiveDeadline)) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "time-budget",
        timeoutKind: "before-run",
        detail: "auto-approve declined: time budget exhausted before plan submission",
        followUpRunId: goal.id,
      });
      return;
    }
    const budget = effectiveAutoFollowBudget(rawSnapshot, autoFollowPolicy);
    const snapshot: AutoFollowPolicySnapshot = {
      ...rawSnapshot,
      maxAttempts: budget.maxAttempts,
      maxMinutes: budget.maxMinutes,
    };
    const effectiveKinds = effectiveAutoFollowKinds(snapshot.kinds, autoFollowPolicy.kinds);
    if (effectiveKinds === null) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "kinds",
        detail: "auto-approve declined (kinds): policy and creation snapshot have no kind in common",
        followUpRunId: goal.id,
      });
      return;
    }
    const parent = goalById(meta.parentRunId);
    if (parent === undefined) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "parent-missing",
        detail: "auto-approve declined: parent run is no longer present; protected paths cannot be verified",
        followUpRunId: goal.id,
      });
      return;
    }
    if (parent.plan === null) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "parent-plan-missing",
        detail: "auto-approve declined: parent plan is unavailable; protected paths cannot be verified",
        followUpRunId: goal.id,
      });
      return;
    }
    const plan = goal.plan;
    const check = autoFollowPlanCheck({
      policy: {
        maxCards: Math.min(snapshot.maxCards, autoFollowPolicy.maxCards),
        kinds: effectiveKinds,
      },
      tasks: plan.tasks.map((task) => ({ kind: task.kind })),
      parentProtected: parent.plan.protectedPaths,
      planProtected: plan.protectedPaths,
    });
    if (!check.ok) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: check.reason,
        detail: `auto-approve declined (${check.reason}); plan left for human approval`,
        followUpRunId: goal.id,
      });
      return;
    }
    try {
      const approvedAt = Date.now();
      const approved = await approveRunInternal(goal.id, {
        source: AUTO_FOLLOW_SOURCE,
        planVersion: goal.planVersion ?? planVersionOf(plan.tasks),
        planGeneration: goal.planGeneration,
        autoFollowApproved: {
          at: approvedAt,
          cards: plan.tasks.length,
          source: AUTO_FOLLOW_SOURCE,
          policy: snapshot,
        },
      });
      scheduleAutoFollowDeadline(goal.id);
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "approved",
        detail: `${approved.cards.length} card(s) auto-approved (source ${AUTO_FOLLOW_SOURCE}; policy=${JSON.stringify(snapshot)})`,
        followUpRunId: goal.id,
      });
    } catch (error) {
      await recordAutoFollow({
        parentRunId: meta.parentRunId,
        projectId: goal.projectId,
        outcome: "awaiting-human",
        reason: "approve-failed",
        detail: `auto-approve failed: ${errorText(error)}`,
        followUpRunId: goal.id,
      });
    }
  }

  // ---- startup: load state and reconcile once ---------------------------
  try {
    const rawRoles = await bb.storage.kv.get<unknown>(ROLES_KEY);
    const parsedRoles = rolesSchema.safeParse(rawRoles);
    roles = parsedRoles.success ? parsedRoles.data : [];

    const rawStages = await bb.storage.kv.get<unknown>(STAGES_KEY);
    const parsedStages = stageMapSchema.safeParse(rawStages);
    stages = {};
    if (parsedStages.success) {
      for (const [stage, value] of Object.entries(parsedStages.data)) {
        const role = typeof value === "string" ? value : value.role;
        const reasoningLevel = typeof value === "string" ? "" : (value.reasoningLevel?.trim() ?? "");
        if (role === "" || !roles.some((candidate) => candidate.name === role)) continue;
        stages[stage] = reasoningLevel === "" ? { role } : { role, reasoningLevel };
      }
    }

    const rawLedger = await bb.storage.kv.get<unknown>(CAPABILITY_LEDGER_KEY);
    capabilityLedger = normalizeLedger(rawLedger);
    projectDigest = normalizeDigest(await bb.storage.kv.get<unknown>(PROJECT_DIGEST_KEY));
    projectDigestCleared = normalizeCleared(await bb.storage.kv.get<unknown>(PROJECT_DIGEST_CLEARED_KEY));
    projectRulesByProject = normalizeProjectRulesByProject(await bb.storage.kv.get<unknown>(PROJECT_RULES_KEY));
    projectDigest = pruneClearedDigest(projectDigest, projectDigestCleared);
    autoFollowPolicy = normalizeAutoFollowPolicy(await bb.storage.kv.get<unknown>(AUTO_FOLLOW_POLICY_KEY));
    autoFollowLog = normalizeAutoFollowLog(await bb.storage.kv.get<unknown>(AUTO_FOLLOW_LOG_KEY));
    coordinatorThreads = normalizeCoordinatorThreads(await bb.storage.kv.get<unknown>(COORDINATOR_THREADS_KEY));
    for (const record of Object.values(coordinatorThreads)) coordinatorThreadIds.add(record.threadId);
    coordinatorProposals = normalizeProposals(await bb.storage.kv.get<unknown>(COORDINATOR_PROPOSALS_KEY));
    coordinatorCheckins = normalizeCheckins(await bb.storage.kv.get<unknown>(COORDINATOR_CHECKINS_KEY));
    stallState = normalizeStallState(await bb.storage.kv.get<unknown>(STALL_STATE_KEY));
    idleSweepState = normalizeIdleSweepState(await bb.storage.kv.get<unknown>(IDLE_SWEEP_STATE_KEY));
    // Wake events are persisted, so an unconfirmed sweep survives restart and is confirmed on redelivery.
    coordinatorWakeQueue = normalizeCoordinatorWakeQueue(await bb.storage.kv.get<unknown>(COORDINATOR_WAKE_KEY));
    coordinationMetrics = normalizeCoordinationMetrics(await bb.storage.kv.get<unknown>(COORDINATION_METRICS_KEY));

    const rawWatched = await bb.storage.kv.get<unknown>(WATCHED_KEY);
    const parsedWatched = watchedSchema.safeParse(rawWatched);
    watched = parsedWatched.success ? parsedWatched.data : {};

    const rawOrchestrators = await bb.storage.kv.get<unknown>(ORCHESTRATORS_KEY);
    const parsedOrchestrators = orchestratorsSchema.safeParse(rawOrchestrators);
    orchestrators = parsedOrchestrators.success ? parsedOrchestrators.data : {};

    const rawSpawnedCards = await bb.storage.kv.get<unknown>(SPAWNED_CARDS_KEY);
    const parsedSpawnedCards = z.record(z.string(), spawnedCardClaimSchema).safeParse(rawSpawnedCards);
    spawnedCards.clear();
    if (parsedSpawnedCards.success) {
      for (const [key, claim] of Object.entries(parsedSpawnedCards.data)) {
        spawnedCards.set(key, {
          ...claim,
          location: {
            hostId: claim.location.hostId,
            rootPath: claim.location.rootPath,
            path: claim.location.path,
          },
        });
      }
    }

    const rawPreflight = await bb.storage.kv.get<unknown>(PREFLIGHT_KEY);
    preflightAdvice.clear();
    if (rawPreflight !== null && rawPreflight !== undefined) {
      const parsedAdvice = z.record(z.string(), preflightAdviceSchema).safeParse(rawPreflight);
      if (parsedAdvice.success) {
        const now = Date.now();
        for (const [threadId, advice] of Object.entries(parsedAdvice.data)) {
          if (now - advice.at <= PREFLIGHT_TTL_MS) preflightAdvice.set(threadId, advice);
        }
      }
    }

    let kvRuns: unknown = null;
    let kvRunsReadable = true;
    try {
      kvRuns = await bb.storage.kv.get<unknown>(RUNS_KEY);
    } catch (error) {
      kvRunsReadable = false;
      bb.log.warn(`runs kv not readable (${errorText(error)}); using SQLite goal state`);
    }
    let rawRuns: unknown = null;
    let runsMigratedFromKv = false;
    if (kvRunsReadable && kvRuns !== null && kvRuns !== undefined && !isRunsKvPointer(kvRuns)) {
      rawRuns = kvRuns;
      runsMigratedFromKv = true;
    } else {
      try {
        rawRuns = readRunsStateDb();
      } catch (error) {
        bb.log.warn(`stored runs in SQLite could not be read: ${errorText(error)}`);
        rawRuns = null;
      }
    }
    goals = {};
    let goalsChanged = runsMigratedFromKv && rawRuns !== null && rawRuns !== undefined;
    const backupStored = async (source: string, raw: unknown): Promise<void> => {
      try {
        const serialized = JSON.stringify(raw);
        writeRunsBackupDb(source, serialized);
        // Keep the legacy kv backup only while it fits; large payloads live in SQLite.
        if (Buffer.byteLength(serialized, "utf8") > RUNS_KV_MAX_BYTES) return;
        const existing = await bb.storage.kv.get<{ source?: string; raw?: unknown } | null>(RUNS_BACKUP_KEY);
        if (source === "runs") {
          if (
            existing !== null &&
            existing !== undefined &&
            existing.source !== undefined &&
            existing.source !== "runs"
          ) {
            await bb.storage.kv.set(`${existing.source}_backup`, existing);
          }
          await bb.storage.kv.set(RUNS_BACKUP_KEY, { source, at: Date.now(), raw });
        } else if (existing === null || existing === undefined || existing.source === source) {
          await bb.storage.kv.set(RUNS_BACKUP_KEY, { source, at: Date.now(), raw });
        } else {
          await bb.storage.kv.set(`${source}_backup`, { source, at: Date.now(), raw });
        }
      } catch (error) {
        bb.log.warn(`runs backup failed: ${errorText(error)}`);
      }
    };
    const loadRunMap = (
      raw: unknown,
      source: string,
    ): { loaded: Record<string, GoalRecord>; entries: number; bad: boolean; rekeyed: boolean } => {
      const loaded: Record<string, GoalRecord> = {};
      if (raw === null || raw === undefined) return { loaded, entries: 0, bad: false, rekeyed: false };
      if (typeof raw !== "object" || Array.isArray(raw)) {
        bb.log.warn(`ignoring stored ${source}: expected an object keyed by run id`);
        return { loaded, entries: 0, bad: true, rekeyed: false };
      }
      let entries = 0;
      let bad = false;
      let rekeyed = false;
      for (const [key, rawGoal] of Object.entries(raw as Record<string, unknown>)) {
        entries += 1;
        const parsed = goalRecordSchema.safeParse(rawGoal);
        if (!parsed.success) {
          bb.log.warn(`ignoring invalid stored run ${key}: ${parsed.error.message}`);
          bad = true;
          continue;
        }
        const record = parsed.data;
        if (record.id !== key) rekeyed = true;
        loaded[record.id] = record;
      }
      return { loaded, entries, bad, rekeyed };
    };

    let loadedSource: string | null = null;
    let loadedRaw: unknown = null;
    const loadLegacyGoals = async (): Promise<void> => {
      let rawGoals: unknown = null;
      try {
        rawGoals = await bb.storage.kv.get<unknown>(GOALS_KEY);
      } catch (error) {
        bb.log.warn(`legacy goals kv not readable: ${errorText(error)}`);
        return;
      }
      if (rawGoals === null || rawGoals === undefined) return;
      loadedSource = "goals";
      loadedRaw = rawGoals;
      const result = loadRunMap(rawGoals, "goals");
      if (result.bad || result.rekeyed) await backupStored("goals", rawGoals);
      if (Object.keys(result.loaded).length > 0) {
        goals = result.loaded;
        goalsChanged = true;
        if (result.entries > 0) {
          bb.log.info(`migrated ${Object.keys(goals).length} stored goal(s) to run ids`);
        }
      }
    };
    if (rawRuns !== null && rawRuns !== undefined) {
      loadedSource = "runs";
      loadedRaw = rawRuns;
      const result = loadRunMap(rawRuns, "runs");
      goals = result.loaded;
      if (result.bad || result.rekeyed) {
        await backupStored("runs", rawRuns);
        if (Object.keys(goals).length > 0) goalsChanged = true;
      }
      if (result.bad && Object.keys(goals).length === 0) await loadLegacyGoals();
    } else {
      await loadLegacyGoals();
    }
    for (const goal of Object.values(goals)) {
      if (goal.protectedFiles.length === 0) continue;
      if (goal.protectedFiles.some((file) => file.content !== null)) {
        storeProtectedSnapshots(goal.id, goal.protectedFiles);
        goalsChanged = true;
        continue;
      }
      const snapshots = loadProtectedSnapshots(goal.id);
      goal.protectedFiles = goal.protectedFiles.map((file) => {
        const snapshot = snapshots.get(file.path);
        return snapshot === undefined ? file : { ...file, ...snapshot };
      });
    }
    for (const goal of Object.values(goals)) {
      const workspace = goal.workspace ?? null;
      if (workspace === null || workspace.protectedFiles.length === 0) continue;
      if (workspace.protectedFiles.some((file) => file.content !== null)) {
        storeWorkspaceProtectedSnapshots(goal.id, workspace.protectedFiles);
        goalsChanged = true;
        continue;
      }
      const snapshots = loadWorkspaceProtectedSnapshots(goal.id);
      workspace.protectedFiles = workspace.protectedFiles.map((file) => {
        const snapshot = snapshots.get(file.path);
        return snapshot === undefined ? file : { ...file, ...snapshot };
      });
    }
    let migrationChanged = false;
    const sameStringList = (left: string[], right: string[]): boolean =>
      left.length === right.length && left.every((value, index) => value === right[index]);
    for (const goal of Object.values(goals)) {
      let changed = false;
      if (isAdoptedChainDefaultDoneWhen(goal.doneWhen)) {
        goal.doneWhen = "";
        changed = true;
      }
      if (goal.finalChecks.some(isAdoptedChainDefaultDoneWhen)) {
        goal.finalChecks = goal.finalChecks.filter((command) => !isAdoptedChainDefaultDoneWhen(command));
        changed = true;
      }
      const cleanedMarkdown = cleanLegacyAdoptedChainMarkdown(goal.planMarkdown);
      if (cleanedMarkdown !== goal.planMarkdown) {
        goal.planMarkdown = cleanedMarkdown;
        changed = true;
      }
      if (goal.packet !== null) {
        if (goal.plan === null) {
          try {
            goal.plan = goalPacketToPlan({
              packet: goal.packet,
              doneWhen: goal.doneWhen,
              planGeneration: goal.planGeneration,
            });
            changed = true;
          } catch (error) {
            bb.log.warn(
              `could not migrate stored goal packet ${goal.id}: ${errorText(error)}; keeping the record untouched`,
            );
            continue;
          }
        }
        goal.packet = null;
        changed = true;
      }
      const plan = goal.plan;
      if (plan === null) continue;
      const sanitizedGoalChecks = validFinalChecks(goal.finalChecks);
      if (sanitizedGoalChecks.length !== goal.finalChecks.length) {
        bb.log.warn(`dropped ${goal.finalChecks.length - sanitizedGoalChecks.length} invalid shell final check(s) from stored goal ${goal.id}`);
        goal.finalChecks = sanitizedGoalChecks;
        changed = true;
      }
      const sanitizedPlanChecks = validFinalChecks(plan.finalChecks);
      if (sanitizedPlanChecks.length !== plan.finalChecks.length) {
        bb.log.warn(`dropped ${plan.finalChecks.length - sanitizedPlanChecks.length} invalid shell final check(s) from stored goal ${goal.id}`);
        plan.finalChecks = sanitizedPlanChecks;
        changed = true;
      }
      if (plan.finalChecks.length === 0) {
        const derived = validFinalChecks(finalChecksFrom(goal.doneWhen, plan.verifyDone));
        if (derived.length > 0) {
          plan.finalChecks = derived;
          changed = true;
        }
      }
      if (goal.planVersion === null) {
        goal.planVersion = planVersionOf(plan.tasks);
        changed = true;
      }
      const normalizedCards = goal.cards.map((card) => {
        const task = plan.tasks.find((item) => item.id === card.key);
        if (task === undefined) return card;
        const commands = taskCommands(plan, task.id);
        const criteriaIds = [...task.criteriaIds];
        const proof = taskProof(plan, task.id);
        const doneWhen = commands.join(" && ");
        if (
          card.doneWhen === doneWhen &&
          card.proof === proof &&
          sameStringList(card.commands ?? [], commands) &&
          sameStringList(card.criteriaIds ?? [], criteriaIds)
        ) {
          return card;
        }
        changed = true;
        return { ...card, doneWhen, commands, criteriaIds, proof };
      });
      if (changed) goal.cards = normalizedCards;
      if (
        goal.finalChecks.length === 0 &&
        plan.finalChecks.length > 0 &&
        goal.status !== "planning" &&
        goal.status !== "awaiting_approval"
      ) {
        goal.finalChecks = [...plan.finalChecks];
        changed = true;
      }
      if (changed) {
        migrationChanged = true;
        goalsChanged = true;
      }
    }
    if (migrationChanged && loadedSource !== null) {
      await backupStored(loadedSource, loadedRaw);
    }
    const resumeGoalProjects: string[] = [];
    const resumePlannerGoals: Array<{ goalId: string; projectId: string }> = [];
    for (const goal of Object.values(goals)) {
      if (goal.status === "running" && goal.currentWorkerThreadId !== null) {
        const staleThread = goal.currentWorkerThreadId;
        const card = goal.cards.find((item) => item.status === "running");
        if (card !== undefined && card.threadId === staleThread) {
          const pendingReview = card.pendingReview ?? null;
          // Review evidence already recorded, with its settle lost to the reload: pendingReview
          // is cleared while this same thread still owns the card.
          const recordedHandoff = pendingReview === null && card.review?.via === "handoff";
          if (pendingReview !== null || recordedHandoff) {
            // Reload during a review handoff: the review thread is waiting on its workflow (or
            // already recorded evidence). Keep the handoff intact; the timeout covers a lost run.
            if (pendingReview !== null) {
              scheduleReviewHandoffTimeout(goal.id, goal.projectId, card.key, pendingReview.at);
            } else {
              try {
                const thread = await bb.sdk.threads.get({ threadId: staleThread }).catch(() => null);
                if (thread === null || !threadOccupied(thread)) {
                  await handleGoalSettled({
                    outcome: "completed",
                    thread: thread ?? ({ id: staleThread, status: "error" } as Awaited<ReturnType<typeof bb.sdk.threads.get>>),
                    lastAssistantText: null,
                  });
                }
              } catch (error) {
                bb.log.warn(`review handoff recovery failed for ${goal.id}: ${errorText(error)}`);
              }
            }
            continue;
          }
        }
        if (card !== undefined) {
          card.status = "pending";
          card.threadId = null;
          card.pendingReview = null;
          await resetGoalCardBoard(goal, card.id);
        }
        goal.currentWorkerThreadId = null;
        let staleStillBusy = false;
        if (!staleThread.startsWith("starting:")) {
          try {
            // A worker mid-turn can take far longer than the plugin load budget: never await its stop unbounded.
            const stopped = await settleWithin(bb.sdk.threads.stop({ threadId: staleThread }), RELOAD_WORKER_STOP_WAIT_MS);
            if (!stopped) staleStillBusy = true;
          } catch {
            // Thread may already be gone.
          }
          if (!staleStillBusy) {
            try {
              const stale = await bb.sdk.threads.get({ threadId: staleThread });
              staleStillBusy = threadOccupied(stale);
            } catch {
              // Missing thread is safe to replace.
            }
          }
        }
        if (staleStillBusy) {
          goal.status = "paused";
          goal.error = `Worker thread ${staleThread} was still running after a plugin restart; resume when it stops.`;
        } else {
          // Interrupted by the plugin reload, not by the human: carry on automatically.
          goal.status = "running";
          goal.error = null;
          resumeGoalProjects.push(goal.projectId);
        }
        goal.updatedAt = Date.now();
        goalsChanged = true;
      } else if (goal.status === "running") {
        resumeGoalProjects.push(goal.projectId);
      } else if (goal.status === "planning" && goal.plannerThreadId === "starting:planner") {
        goal.plannerThreadId = null;
        goalsChanged = true;
        if (goal.origin.kind === "board") {
          resumePlannerGoals.push({ goalId: goal.id, projectId: goal.projectId });
        }
      } else if (goal.status === "planning" && goal.plannerThreadId !== null) {
        try {
          const thread = await bb.sdk.threads.get({ threadId: goal.plannerThreadId });
          if (threadIsGone(thread)) {
            goal.status = "failed";
            goal.error =
              "Planner thread stopped before submitting a plan packet (plugin restarted and the planner is no longer active).";
            goal.updatedAt = Date.now();
            goalsChanged = true;
            announceGoalFailure(goal);
          }
        } catch {
          goal.status = "failed";
          goal.error = "Planner thread no longer exists.";
          goal.updatedAt = Date.now();
          goalsChanged = true;
          announceGoalFailure(goal);
        }
      } else if (
        goal.status === "planning" &&
        goal.plannerThreadId === null &&
        goal.origin.kind === "board"
      ) {
        resumePlannerGoals.push({ goalId: goal.id, projectId: goal.projectId });
      }
    }
    if (goalsChanged) {
      await persistGoals();
    }
    await recordGoalDigests();
    try {
      await planningRunner.recover();
    } catch (error) {
      bb.log.warn(`planning recovery failed: ${errorText(error)}`);
    }
    const queuedProjects = new Set(
      Object.values(goals)
        .filter((goal) => goal.status === "queued")
        .map((goal) => goal.projectId),
    );

    for (const goal of Object.values(goals)) {
      const meta = goal.autoFollow ?? null;
      if (meta === null) continue;
      if (goalIsFinished(goal.status) || goal.status === "cancelled") continue;
      scheduleAutoFollowDeadline(goal.id);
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
    await reconcileGoalSyncOnStartup();
    for (const projectId of resumeGoalProjects) {
      for (const goal of Object.values(goals)) {
        if (goal.projectId === projectId && goal.status === "running") {
          if (goalSyncMutationBusy(goal.id)) {
            scheduleProjectSync(projectId);
            continue;
          }
          if (!goalSyncRecordHasActiveAlert(goal.id)) {
            await captureGoalSyncBaseline(goal.id, "goal-start");
          }
        }
      }
      requestKick(projectId);
    }
    for (const { goalId, projectId } of resumePlannerGoals) {
      void spawnGoalPlanner(goalId, projectId).catch((error: unknown) => {
        bb.log.warn(`goal planner resume failed: ${errorText(error)}`);
      });
    }
    for (const projectId of queuedProjects) {
      void startNextQueuedGoal(projectId).catch((error: unknown) => {
        bb.log.warn(`queued goal start failed: ${errorText(error)}`);
      });
    }
    void pruneSpawnedCardClaims()
      .then(() => reconcileManualDoingCards())
      .catch((error: unknown) => {
        bb.log.warn(`Kanvas board start reconcile failed: ${errorText(error)}`);
      });
    scheduleCoordinatorWakeFlush();
  } catch (error) {
    bb.log.warn(
      `startup state load failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  bb.onDispose(() => {
    stopSyncGuardScheduler();
    for (const feed of feeds.values()) {
      feed.watcher?.close();
      feed.watcher = null;
      wake(feed);
    }
    feeds.clear();
    if (coordinationTimer !== undefined) clearInterval(coordinationTimer);
    coordinationTimer = undefined;
    if (coordinatorWakeTimer !== undefined) clearTimeout(coordinatorWakeTimer);
    coordinatorWakeTimer = undefined;
    if (coordinationMetricsPersistTimer !== undefined) clearTimeout(coordinationMetricsPersistTimer);
    coordinationMetricsPersistTimer = undefined;
    planningRunner.dispose();
    for (const timer of autoFollowTimers.values()) clearTimeout(timer);
    autoFollowTimers.clear();
    bb.log.info("disposed");
  });
}
