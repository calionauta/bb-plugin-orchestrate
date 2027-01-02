// Pure Run contract: the unified plan/model shared by thread-origin and board-origin
// execution, plus deterministic lint and lane/state transition helpers.
import { normalizeRepoPath } from "./repo-path.ts";
import { createHash } from "node:crypto";
import { normalizeTaskKind } from "./team.ts";
import { plannerRulesCatalogBlock, type ProjectRule } from "./rules.ts";

export type RunLane = "lite" | "full";
export type RunAutonomy = "supervised" | "auto";
export type RunOrigin = { kind: "board" } | { kind: "thread"; threadId: string };
export type RunCardStatus = "pending" | "running" | "green" | "awaiting_review" | "blocked";
export type ProofKind = "observed" | "judged";

export type RunCriterion = {
  id: string;
  criterion: string;
  verify: string;
  command?: string;
};

export type RunTask = {
  id: string;
  title: string;
  description: string;
  files: string[];
  constraints: string;
  criteriaIds: string[];
  ui: boolean;
  kind: string;
  deps: string[];
  protectedPaths: string[];
};

export type RunPlan = {
  planGeneration: number;
  tasks: RunTask[];
  criteria: RunCriterion[];
  protectedPaths: string[];
  interface: unknown | null;
  assumptions: string[];
  risks: string[];
  answers: unknown[];
  notes: string;
  verifyDone: string[];
  finalChecks: string[];
};

export type RunApproval = {
  planVersion: string;
  planGeneration?: number;
  verdict: "approved";
  at: number;
  source: string;
  feedback?: string;
};

export type AdviceOutcome = {
  question?: string;
  choice: string;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: { label: string; probability: number }[];
  model: string;
  latencyMs: number;
};

export type RunConfigChoices = {
  invocation?: AdviceOutcome | null;
  lane?: AdviceOutcome | null;
  autonomy?: AdviceOutcome | null;
};

export type RunProvenanceConfig = {
  source: "model-advised" | "human-chosen" | "default";
  invocationOverridden?: boolean;
  overriddenBy?: string | null;
  lane?: AdviceOutcome | null;
  autonomy?: AdviceOutcome | null;
  choices?: RunConfigChoices;
  model?: string;
  latencyMs?: number;
  at?: number;
};

export type RunProvenance = { config: RunProvenanceConfig };

export type RunRecordLike = {
  id: string;
  status: string;
  lane: RunLane;
  autonomy: RunAutonomy;
  planGeneration: number;
  planVersion: string | null;
  plan: RunPlan | null;
  approval: RunApproval | null;
  originThreadId: string | null;
  currentWorkerThreadId: string | null;
  error?: string | null;
  cards: Array<{
    key: string;
    id: string;
    status: string;
    attempts: number;
    everStarted?: boolean;
    doneWhen?: string;
    commands?: string[];
    deps?: string[];
    criteriaIds?: string[];
  }>;
  planMarkdown?: string | null;
  plannerFeedback?: string | null;
  planGenerationHistory?: number[];
};

export type PlanIssue = { code: string; message: string };

const cleanLine = (value: string): string => value.replace(/\s+/g, " ").trim();

function trimString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim())
    : [];
}

export function normalizeProtectedPath(raw: string): string {
  // Directories are valid protected paths; "tests/" and "tests" mean the same path.
  const path = normalizeRepoPath(raw);
  if (path === "") throw new Error("a protected path is empty");
  if (path.startsWith("/") || /^[A-Za-z]:\//.test(path)) {
    throw new Error(`protected path "${raw}" must be relative to the project root`);
  }
  const segments = path.split("/");
  if (segments.includes("..")) {
    throw new Error(`protected path "${raw}" must not leave the project root`);
  }
  if (segments.some((segment) => segment === "" || segment === ".")) {
    throw new Error(`protected path "${raw}" must be a normalized file path`);
  }
  if (/[*?[\]{}]/.test(path)) {
    throw new Error(`protected path "${raw}" must be an explicit path, not a glob`);
  }
  return path;
}

function normalizeTask(raw: Record<string, unknown>): RunTask {
  const id = trimString(raw.id);
  if (id === "") throw new Error("every task needs a non-empty id");
  const criteriaIds = stringArray(raw.criteriaIds).filter((value) => value !== "");
  return {
    id,
    title: cleanLine(trimString(raw.title)),
    description: trimString(raw.description ?? raw.desc),
    files: stringArray(raw.files).map(normalizeRepoPath).filter((file) => file !== ""),
    constraints: trimString(raw.constraints),
    criteriaIds,
    ui: raw.ui === true,
    kind: normalizeTaskKind(raw.kind),
    deps: stringArray(raw.deps).filter((value) => value !== ""),
    protectedPaths: stringArray(raw.protectedPaths)
      .filter((value) => value !== "")
      .map((path) => {
        try {
          return normalizeProtectedPath(path);
        } catch (error) {
          throw new Error(`task ${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
  };
}

function normalizeCriterion(raw: Record<string, unknown>): RunCriterion {
  const id = trimString(raw.id);
  if (id === "") throw new Error("every criterion needs a non-empty id");
  const criterion = trimString(raw.criterion ?? raw.text ?? raw.description);
  const verify = trimString(raw.verify);
  if (criterion === "") throw new Error(`criterion ${id} has no criterion text`);
  if (verify === "") throw new Error(`criterion ${id} has no verify`);
  const command = trimString(raw.command);
  return command === "" ? { id, criterion, verify } : { id, criterion, verify, command };
}

export function normalizeRunPlan(
  raw: Record<string, unknown>,
  args: { planGeneration?: number } = {},
): RunPlan {
  const tasksRaw = Array.isArray(raw.tasks) ? raw.tasks : [];
  if (tasksRaw.length === 0) throw new Error("a plan needs at least one task");
  if (tasksRaw.length > 40) throw new Error("a plan has more than 40 tasks");
  const criteriaRaw = Array.isArray(raw.criteria) ? raw.criteria : [];
  if (criteriaRaw.length === 0) throw new Error("a plan needs at least one criterion");
  const tasks = tasksRaw.map((item) =>
    normalizeTask(typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {}),
  );
  const criteria = criteriaRaw.map((item) =>
    normalizeCriterion(typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {}),
  );

  const taskIds = new Set<string>();
  for (const task of tasks) {
    if (taskIds.has(task.id)) throw new Error(`duplicate task id "${task.id}"`);
    taskIds.add(task.id);
    if (task.title === "") throw new Error(`task ${task.id} has no title`);
    if (task.description === "") throw new Error(`task ${task.id} has no description`);
    if (task.criteriaIds.length === 0) throw new Error(`task ${task.id} has no criteriaIds`);
  }
  const criterionIds = new Set<string>();
  for (const criterion of criteria) {
    if (criterionIds.has(criterion.id)) throw new Error(`duplicate criterion id "${criterion.id}"`);
    criterionIds.add(criterion.id);
  }
  // Planners sometimes shorten `C1-fence-stale` to `C1`; accept the bare prefix only when it resolves to one criterion.
  for (const task of tasks) {
    task.criteriaIds = task.criteriaIds.map((id) => {
      if (criterionIds.has(id)) return id;
      const matches = [...criterionIds].filter((full) => full.split("-")[0] === id);
      return matches.length === 1 ? matches[0]! : id;
    });
  }
  for (const task of tasks) {
    for (const id of task.criteriaIds) {
      if (!criterionIds.has(id)) throw new Error(`task ${task.id} references unknown criterion "${id}"`);
    }
    for (const dep of task.deps) {
      if (dep === task.id) throw new Error(`task ${task.id} depends on itself`);
      if (!taskIds.has(dep)) throw new Error(`task ${task.id} depends on unknown task "${dep}"`);
    }
  }
  const covered = new Set(tasks.flatMap((task) => task.criteriaIds));
  for (const criterion of criteria) {
    if (!covered.has(criterion.id)) throw new Error(`criterion "${criterion.id}" is not covered by any task`);
  }
  // Cycle detection (DFS colors).
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const color = new Map<string, 1 | 2>();
  const visit = (id: string, trail: string[]): void => {
    const current = color.get(id);
    if (current === 2) return;
    if (current === 1) throw new Error(`dependency cycle: ${[...trail, id].join(" -> ")}`);
    color.set(id, 1);
    for (const dep of byId.get(id)?.deps ?? []) visit(dep, [...trail, id]);
    color.set(id, 2);
  };
  for (const task of tasks) visit(task.id, []);

  const protectedPaths: string[] = [];
  for (const rawPath of stringArray(raw.protectedPaths)) {
    if (rawPath === "") continue;
    const normalized = normalizeProtectedPath(rawPath);
    if (!protectedPaths.includes(normalized)) protectedPaths.push(normalized);
  }
  for (const task of tasks) {
    for (const path of task.protectedPaths) {
      if (!protectedPaths.includes(path)) protectedPaths.push(path);
    }
  }
  const verifyDone = stringArray(raw.verifyDone).filter((cmd) => cmd !== "");
  const notes = trimString(raw.notes);
  const assumptions = stringArray(raw.assumptions).filter((item) => item !== "");
  const risks = stringArray(raw.risks).filter((item) => item !== "");
  const answers = Array.isArray(raw.answers) ? raw.answers : [];
  const interfaceValue =
    raw.interface === undefined || raw.interface === null
      ? null
      : typeof raw.interface === "object"
        ? raw.interface
        : { summary: String(raw.interface) };
  const plan: RunPlan = {
    planGeneration:
      typeof args.planGeneration === "number"
        ? args.planGeneration
        : typeof raw.planGeneration === "number" && Number.isFinite(raw.planGeneration)
          ? raw.planGeneration
          : 0,
    tasks,
    criteria,
    protectedPaths,
    interface: interfaceValue,
    assumptions,
    risks,
    answers,
    notes,
    verifyDone,
    finalChecks: stringArray(raw.finalChecks).filter((cmd) => cmd !== ""),
  };
  return plan;
}

/** Deterministic lint shared by the server RPC/tool and tests. */
// A quoted token is a path only when it has no spaces and looks like a repo-relative path or file name.
const QUOTED_REPO_PATH = /^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_./-]*$|^[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|json|md|sh|py)$/;
// A quoted token is a command only when the whole token is env assignments + a known tool + real syntax,
// so sentence-like case names (even with '/' or a file extension) stay case names.
const COMMAND_VERBS: Record<string, RegExp> = {
  npm: /^(?:run|test|exec|ci|install|version)(?:\s|$)|^--/,
  pnpm: /^(?:run|test|exec|install|dlx)(?:\s|$)|^--/,
  yarn: /^(?:run|test|exec|install)(?:\s|$)|^--/,
  npx: /^\S+/,
  node: /^(?:--|test(?:\s|$)|-e$|-p$)/,
  git: /^(?:status|diff|log|show|rev-parse|checkout|commit|merge-base|branch|worktree|push|fetch)(?:\s|$)/,
  bash: /^\S+/,
  sh: /^\S+/,
  rg: /^\S+/,
  bb: /^[a-z-]+/,
  go: /^(?:test|build|run|vet|fmt|version)(?:\s|$)/,
  cargo: /^(?:test|build|run|check|fmt|clippy)(?:\s|$)/,
  python: /^\S+\.py/,
  python3: /^\S+\.py/,
  pytest: /^(?:-|\S+\.py|\S+::)/,
  tsc: /^--/,
  vitest: /^(?:--|run(?:\s|$)|\S+\.test\.)/,
  jest: /^(?:--|\S+\.test\.)/,
  eslint: /^--/,
  prettier: /^--/,
  make: /^\S+/,
  docker: /^(?:compose|run|exec|ps|logs|build|images)(?:\s|$)/,
  curl: /^(?:-|https?:\/\/)/,
  bun: /^(?:run|test|install|x)(?:\s|$)|^--/,
  deno: /^(?:test|run|task|lint|fmt)(?:\s|$)|^--/,
};
// Test case names are the quoted tokens listed after a case/row marker or a runner's case-name flag.
const CASE_MARKER = /\b(?:named\s+)?(?:test\s+)?(?:cases?|rows?)\b\s*[:=]?\s*((?:(?:'[^']+'|"[^"]+")\s*(?:(?:,|and)\s*)?)+)/gi;
const CASE_FLAG = /--(?:test-name-pattern|grep)(?:=|\s+)['"]([^'"]+)['"]/g;

function isQuotedCommandOrPath(name: string): boolean {
  const trimmed = name.trim();
  if (QUOTED_REPO_PATH.test(trimmed)) return true;
  const parts = trimmed.split(/\s+/);
  while (parts.length > 2 && /^[A-Za-z_][A-Za-z0-9_]*=\S+$/.test(parts[0])) parts.shift();
  if (parts.length < 2) return false;
  const syntax = COMMAND_VERBS[parts[0]];
  return syntax !== undefined && syntax.test(parts[1]);
}

function quotedNames(verify: string): string[] {
  const marked: string[] = [];
  for (const block of verify.matchAll(CASE_FLAG)) marked.push(block[1]);
  for (const block of verify.matchAll(CASE_MARKER)) {
    for (const quoted of block[1].matchAll(/'([^']+)'|"([^"]+)"/g)) {
      marked.push(quoted[1] ?? quoted[2]);
    }
  }
  if (marked.length > 0) return marked;
  const fallback: string[] = [];
  for (const quoted of verify.matchAll(/'([^']{4,})'/g)) {
    if (!isQuotedCommandOrPath(quoted[1])) fallback.push(quoted[1]);
  }
  return fallback;
}

function commandFilePathTokens(command: string): string[] {
  const paths = new Set<string>();
  for (const segment of command.split(/(?:&&|\|\||[;|()\n])/)) {
    for (const raw of segment.trim().split(/\s+/)) {
      if (raw === "" || raw.startsWith("-") || raw.includes("://")) continue;
      const token = normalizedCommandToken(raw);
      if (token === "" || token.startsWith("/") || token === "." || token === ".." || token.includes("*")) continue;
      if (!/\.[A-Za-z0-9]+$/.test(token)) continue;
      paths.add(token);
    }
  }
  return [...paths];
}

function isTestScopePath(path: string): boolean {
  const segments = path.split("/");
  const last = segments.at(-1) ?? "";
  if (segments.some((segment) => ["test", "tests", "__tests__", "spec", "specs"].includes(segment))) return true;
  return /\.(test|spec)\.[^.]+$/i.test(last);
}

function pathCoveredBy(path: string, files: Iterable<string>): boolean {
  for (const file of files) {
    if (path === file || path.startsWith(`${file}/`)) return true;
  }
  return false;
}

// Planners sometimes cite a file by a unique suffix ("coordinator-dialogs.tsx" for
// "components/coordinator-dialogs.tsx"); accept it when exactly one indexed file matches.
function resolveKnownFile(citedPath: string, known: ReadonlyMap<string, number>): string | undefined {
  if (known.has(citedPath)) return citedPath;
  const suffix = `/${citedPath}`;
  const matches = [...known.keys()].filter((file) => file.endsWith(suffix));
  return matches.length === 1 ? matches[0] : undefined;
}

function isConfigOrDataScopePath(path: string): boolean {
  return /\.(json|ya?ml|toml|ini|cfg|conf|lock|txt|md|markdown|env|csv|tsv|xml|log)$/i.test(path);
}

export function lintRunPlan(
  plan: RunPlan,
  args: { autonomy: RunAutonomy; knownFiles?: ReadonlyMap<string, number> },
): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const add = (code: string, message: string): void => {
    issues.push({ code, message });
  };
  if (plan.tasks.length === 0) add("tasks_empty", "the plan needs at least one task");
  if (plan.criteria.length === 0) add("criteria_empty", "the plan needs at least one criterion");
  const longRunningCommand =
    /\b(?:python(?:3(?:\.\d+)?)?\s+-m\s+(?:http\.server|SimpleHTTPServer)|http-server\b|npx\s+(?:serve|http-server)\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|serve|start)\b|deno\s+task\s+(?:dev|serve|start)\b|vite\b|webpack\s+serve\b|php\s+-S\b|ruby\s+-run\s+-e\s+httpd\b|uvicorn\b|gunicorn\b|flask\s+run\b|rails\s+s(?:erver)?\b|ng\s+serve\b|--watch\b)/i;

  const taskIds = new Set<string>();
  for (const task of plan.tasks) {
    if (taskIds.has(task.id)) add("duplicate_task", `duplicate task id "${task.id}"`);
    taskIds.add(task.id);
    if (task.title === "") add("task_title", `task ${task.id} has no title`);
    if (task.description === "") add("task_description", `task ${task.id} has no description`);
    if (!Array.isArray(task.files)) add("task_files", `task ${task.id} files must be an array`);
    if (task.criteriaIds.length === 0) add("task_criteria", `task ${task.id} has no criteriaIds`);
  }
  const criterionById = new Map<string, RunCriterion>();
  for (const criterion of plan.criteria) {
    if (criterionById.has(criterion.id)) add("duplicate_criterion", `duplicate criterion id "${criterion.id}"`);
    criterionById.set(criterion.id, criterion);
    if (criterion.criterion === "") add("criterion_text", `criterion ${criterion.id} has no criterion text`);
    if (criterion.verify === "") add("criterion_verify", `criterion ${criterion.id} has no verify`);
    if (criterion.command !== undefined) {
      const command = criterion.command.trim();
      if (/^(true|:|exit\s+0|echo(\s+[^|&;<>]*)?)$/i.test(command)) {
        add("trivial_verify_command", `criterion ${criterion.id} command \`${command}\` cannot fail; use a real verification command`);
      }
      if (longRunningCommand.test(command)) {
        add(
          "verify_command_long_running",
          `criterion ${criterion.id} command \`${command}\` starts a long-running server or watch process and would time out; keep manual server/browser steps in verify and make the command a bounded check`,
        );
      }
    }
  }
  const protectedBy = new Map<string, string[]>();
  for (const task of plan.tasks) {
    for (const rawPath of task.protectedPaths) {
      const path = normalizeRepoPath(rawPath);
      protectedBy.set(path, [...(protectedBy.get(path) ?? []), task.id]);
    }
  }
  const protectedPaths = new Set(plan.protectedPaths);
  const allTaskFiles = new Set(plan.tasks.flatMap((task) => task.files));
  const taskById = new Map(plan.tasks.map((task) => [task.id, task]));
  const dependencyClosure = new Map<string, Set<string>>();
  for (const task of plan.tasks) {
    const closure = new Set<string>([task.id]);
    const queue = [...task.deps];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (closure.has(id)) continue;
      closure.add(id);
      for (const dep of taskById.get(id)?.deps ?? []) queue.push(dep);
    }
    dependencyClosure.set(task.id, closure);
  }
  const declaredFileDirs = Array.from(
    new Set(
      plan.tasks.flatMap((task) =>
        task.files.map((file) => {
          const slash = file.lastIndexOf("/");
          return slash >= 0 ? file.slice(0, slash) : "";
        }),
      ),
    ),
  ).filter((dir) => dir !== "");
  for (const rawCommand of plan.finalChecks) {
    const command = rawCommand.trim();
    if (command === "") continue;
    if (/^(true|:|exit\s+0|echo(\s+[^|&;<>]*)?)$/i.test(command)) {
      add("trivial_verify_command", `final check \`${command}\` cannot fail; use a real verification command`);
    }
    if (longRunningCommand.test(command)) {
      add(
        "verify_command_long_running",
        `final check \`${command}\` starts a long-running server or watch process and would time out; keep manual server/browser steps out of the command and use a bounded check`,
      );
    }
    for (const path of protectedPaths) {
      if (!commandUsesProtectedArtifact(command, path)) continue;
      add(
        "verify_uses_protected_artifact",
        `final check verifies with protected artifact "${path}" (\`${command}\`); remove the artifact reference from the verification command or drop "${path}" from protectedPaths`,
      );
    }
  }
  for (const task of plan.tasks) {
    for (const id of task.criteriaIds) {
      if (!criterionById.has(id)) {
        add("unknown_criterion", `task ${task.id} references unknown criterion "${id}"`);
      }
    }
    for (const dep of task.deps) {
      if (dep === task.id) add("self_dependency", `task ${task.id} depends on itself`);
      else if (!taskIds.has(dep)) add("unknown_dependency", `task ${task.id} depends on unknown task "${dep}"`);
    }
    for (const rawFile of task.files) {
      const file = normalizeRepoPath(rawFile);
      if (
        file === "" ||
        file.startsWith("/") ||
        /^[A-Za-z]:\//.test(file) ||
        file.split("/").includes("..")
      ) {
        add("task_file_path", `task ${task.id} lists file "${rawFile}" which must be relative to the project root`);
        continue;
      }
      if (protectedPaths.has(file)) {
        const owners = protectedBy.get(file) ?? [];
        const owner =
          owners.length === 0
            ? ""
            : owners.length === 1 && owners[0] === task.id
              ? " (this task protects it)"
              : ` (protected by task ${owners.join(", ")})`;
        add("task_protected_overlap", `task ${task.id} lists protected path "${file}" in files${owner}; workers must not edit protected paths (protectedPaths is plan-wide: the union of every task's protectedPaths)`);
      }
    }
    for (const id of task.criteriaIds) {
      const criterion = criterionById.get(id);
      if (criterion?.command === undefined) continue;
      for (const path of protectedPaths) {
        if (!commandUsesProtectedArtifact(criterion.command, path)) continue;
        add(
          "verify_uses_protected_artifact",
          `task ${task.id} verifies with protected artifact "${path}" (\`${criterion.command}\`); remove the artifact reference from the verification command or drop "${path}" from protectedPaths`,
        );
      }
      for (const referenced of commandFilePathTokens(criterion.command)) {
        const owners = plan.tasks.filter(
          (other) =>
            other.id !== task.id &&
            !pathCoveredBy(referenced, task.files) &&
            pathCoveredBy(referenced, other.files),
        );
        const preexisting = args.knownFiles !== undefined && (args.knownFiles.has(referenced) || pathCoveredBy(referenced, args.knownFiles.keys()));
        if (
          owners.length > 0 &&
          !preexisting &&
          !pathCoveredBy(referenced, protectedPaths) &&
          !owners.some((owner) => dependencyClosure.get(task.id)?.has(owner.id))
        ) {
          add(
            "criterion_command_unavailable",
            `task ${task.id} criterion ${criterion.id} command references "${referenced}" created by task ${owners.map((owner) => owner.id).join(", ")}, which is not a dependency of ${task.id}; move the criterion to a task after that file exists or add the dependency`,
          );
        }
        if (pathCoveredBy(referenced, allTaskFiles) || pathCoveredBy(referenced, protectedPaths)) continue;
        if (isArtifactPath(referenced) || isTestScopePath(referenced) || referenced.startsWith("node_modules/")) continue;
        if (isConfigOrDataScopePath(referenced)) continue;
        if (!declaredFileDirs.some((dir) => referenced === dir || referenced.startsWith(`${dir}/`))) continue;
        add(
          "verify_file_outside_task_files",
          `criterion ${criterion.id} command references "${referenced}" which is not covered by any task files; add it to a task's files (or a directory prefix) or remove the explicit file`,
        );
      }
    }
  }
  const uiFile = /^(?:components|assets)(?:\/|$)|\.[jt]sx$/;
  const uiTextSurface = /\b(?:thread message|chat message|feed entr(?:y|ies)|coordinator (?:wake|event)|CLI (?:command|output|subcommand)|command-line output|tool output|registerTool|notification|status line|user-visible|visible to the user)\b/i;
  for (const task of plan.tasks) {
    if (task.ui === true) continue;
    const editsUi = task.files.some((rawFile) => uiFile.test(normalizeRepoPath(rawFile)));
    const createsTextSurface = uiTextSurface.test(task.description);
    if (editsUi || createsTextSurface) {
      add(
        "task_ui_flag",
        `task ${task.id} ${editsUi ? "edits UI files" : "creates user-visible text output"} but is marked ui=false`,
      );
    }
  }
  if (args.knownFiles) {
    const known = args.knownFiles;
    for (const protectedPath of plan.protectedPaths) {
      if (protectedPath.includes("*")) continue;
      const exists =
        known.has(protectedPath) ||
        [...known.keys()].some((file) => file.startsWith(`${protectedPath}/`));
      if (!exists) {
        add("protected_path_missing", `protected path "${protectedPath}" does not exist in the checkout`);
      }
    }
    const seenCitations = new Set<string>();
    const citation = /([A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:ts|tsx|js|mjs|cjs|json|md|sh|py)):(\d+)/g;
    for (const criterion of plan.criteria) {
      for (const text of [criterion.criterion, criterion.verify]) {
        for (const match of text.matchAll(citation)) {
          const citedPath = normalizeRepoPath(match[1]);
          const lineNumber = Number(match[2]);
          const resolvedPath = resolveKnownFile(citedPath, known);
          const key = `${resolvedPath ?? citedPath}:${lineNumber}`;
          if (seenCitations.has(key)) continue;
          seenCitations.add(key);
          const lineCount = resolvedPath === undefined ? undefined : known.get(resolvedPath);
          if (lineCount === undefined) {
            add("criterion_citation_missing", `criterion ${criterion.id} cites ${citedPath}:${lineNumber} but ${citedPath} does not exist in the checkout`);
          } else if (lineCount >= 0 && (lineNumber < 1 || lineNumber > lineCount)) {
            add("criterion_citation_line", `criterion ${criterion.id} cites ${citedPath}:${lineNumber} but the file has ${lineCount} lines`);
          }
        }
      }
    }
  }
  const quotedCases = new Map<string, string[]>();
  for (const criterion of plan.criteria) {
    for (const name of new Set(quotedNames(criterion.verify))) {
      quotedCases.set(name, [...(quotedCases.get(name) ?? []), criterion.id]);
    }
  }
  for (const [name, ids] of quotedCases) {
    if (ids.length > 1) {
      add("criterion_shared_case", `criteria ${ids.join(", ")} name the same test case '${name}'; each criterion needs a distinct named assertion`);
    }
  }
  const covered = new Set(plan.tasks.flatMap((task) => task.criteriaIds));
  for (const criterion of plan.criteria) {
    if (!covered.has(criterion.id)) add("uncovered_criterion", `criterion "${criterion.id}" is not covered by any task`);
  }
  // Cycle detection.
  const byId = new Map(plan.tasks.map((task) => [task.id, task]));
  const color = new Map<string, 1 | 2>();
  const visit = (id: string, trail: string[]): void => {
    const current = color.get(id);
    if (current === 2) return;
    if (current === 1) {
      add("dependency_cycle", `dependency cycle: ${[...trail, id].join(" -> ")}`);
      return;
    }
    color.set(id, 1);
    for (const dep of byId.get(id)?.deps ?? []) {
      if (byId.has(dep)) visit(dep, [...trail, id]);
    }
    color.set(id, 2);
  };
  for (const task of plan.tasks) visit(task.id, []);

  // auto is only honest when every criterion is provable by a shell command.
  if (args.autonomy === "auto") {
    for (const criterion of plan.criteria) {
      if (criterion.command === undefined || criterion.command.trim() === "") {
        add(
          "auto_without_command",
          `autonomy auto requires a command for every criterion; "${criterion.id}" is judged (verify only)`,
        );
      }
    }
  }
  return issues;
}

const ARTIFACT_DIR_SEGMENTS = new Set(["dist", "build", "bin", "out", "target", "obj", "release", "debug"]);
const PATH_OPERAND_COMMANDS = new Set([
  "node", "nodejs", "deno", "bun", "python", "python3", "ruby", "perl", "bash", "sh", "zsh",
  "cp", "mv", "rm", "cat", "chmod", "chown", "install", "ln", "tar", "zip", "unzip", "awk", "sed", "jq",
  "file", "exec", "open", "xxd", "strings", "nm", "objdump", "readelf", "strip", "gcc", "g++", "clang",
  "rustc", "javac", "java", "dotnet", "mono", "cd", "pushd", "ls", "find", "stat", "readlink", "realpath",
]);

function isArtifactPath(path: string): boolean {
  const segments = path.split("/").filter((segment) => segment !== "");
  if (segments.length === 0) return false;
  return (
    ARTIFACT_DIR_SEGMENTS.has(segments[0] ?? "") ||
    /\.(exe|bin|out|o|so|dylib|class|jar|wasm|pyc)$/i.test(segments.at(-1) ?? "")
  );
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function segmentCommand(tokens: readonly string[]): string {
  let index = 0;
  while (index < tokens.length && isEnvAssignment(tokens[index] ?? "")) index += 1;
  if (["sudo", "command", "time", "env"].includes(tokens[index] ?? "")) {
    index += 1;
    while (index < tokens.length && (isEnvAssignment(tokens[index] ?? "") || (tokens[index] ?? "").startsWith("-"))) {
      index += 1;
    }
  }
  const raw = tokens[index] ?? "";
  return raw.split("/").pop() ?? raw;
}

function isScriptRunnerTarget(tokens: readonly string[], index: number): boolean {
  let start = 0;
  while (start < tokens.length && isEnvAssignment(tokens[start] ?? "")) start += 1;
  const cmd = (tokens[start] ?? "").split("/").pop() ?? "";
  if (["npm", "pnpm", "yarn", "bun"].includes(cmd)) {
    const runIndex = tokens.indexOf("run", start + 1);
    if (runIndex >= 0 && runIndex + 1 === index) return true;
    if (["exec", "x", "dlx"].includes(tokens[start + 1] ?? "")) return false;
    const operandIndex = tokens.findIndex((token, i) => i > start && !token.startsWith("-"));
    return operandIndex === index && !["run", "exec", "x", "dlx"].includes(tokens[operandIndex] ?? "");
  }
  if (cmd === "make") {
    const token = tokens[index] ?? "";
    return index > start && !token.startsWith("-") && !token.includes("/") && !token.includes(".");
  }
  return false;
}

function normalizedCommandToken(token: string): string {
  return token
    .replace(/^\d*[<>]+/, "")
    .replace(/^["']|["']$/g, "")
    .replace(/^\.\//, "")
    .replace(/[?#].*$/, "");
}

function commandUsesProtectedArtifact(command: string, path: string): boolean {
  if (!isArtifactPath(path)) return false;
  const pathHasExtension = /\.[^/]+$/.test(path.split("/").at(-1) ?? "");
  for (const segment of command.split(/(?:&&|\|\||[;|()\n])/)) {
    const tokens = segment.trim().split(/\s+/).filter((token) => token !== "");
    if (tokens.length === 0) continue;
    const cmd = segmentCommand(tokens);
    for (let index = 0; index < tokens.length; index += 1) {
      const raw = tokens[index] ?? "";
      if (isEnvAssignment(raw)) continue;
      const token = normalizedCommandToken(raw);
      if (token === "" || (token !== path && !token.startsWith(`${path}/`))) continue;
      if (isScriptRunnerTarget(tokens, index)) continue;
      if (token !== path) return true;
      if (raw.includes("/") || pathHasExtension || PATH_OPERAND_COMMANDS.has(cmd)) return true;
    }
  }
  return false;
}

export function canonicalTasksJson(tasks: RunTask[]): string {
  const canonical = tasks.map((task) => ({
    id: task.id,
    title: task.title,
    description: task.description,
    files: task.files,
    constraints: task.constraints,
    criteriaIds: task.criteriaIds,
    ui: task.ui,
    kind: task.kind ?? "",
    deps: task.deps,
    protectedPaths: task.protectedPaths,
  }));
  return JSON.stringify(canonical);
}

export function planVersionOf(tasks: RunTask[]): string {
  return createHash("sha256").update(canonicalTasksJson(tasks)).digest("hex");
}

export const ADOPTED_CHAIN_DEFAULT_DONE_WHEN =
  "Every adopted Kanvas card completes and the Goal result is accepted";

/** Old chain-adoption records stored this human sentence as doneWhen; it is not a shell command. */
export function isAdoptedChainDefaultDoneWhen(value: string): boolean {
  return value.trim() === ADOPTED_CHAIN_DEFAULT_DONE_WHEN;
}

export function finalChecksFrom(doneWhen: string, verifyDone: string[]): string[] {
  const seen = new Set<string>();
  const checks: string[] = [];
  for (const raw of [doneWhen.trim(), ...verifyDone]) {
    const cmd = raw.trim();
    if (cmd === "" || isAdoptedChainDefaultDoneWhen(cmd) || seen.has(cmd)) continue;
    seen.add(cmd);
    checks.push(cmd);
  }
  return checks;
}

/** Adapter: Goal packet (compact input format) -> one normalized RunPlan. */
/** Union of the files a plan's cards declare they expect to change. */
export function declaredTaskFiles(plan: Pick<RunPlan, "tasks"> | null | undefined): string[] {
  if (plan === null || plan === undefined) return [];
  const files: string[] = [];
  for (const task of plan.tasks) {
    for (const raw of task.files ?? []) {
      const file = normalizeRepoPath(raw);
      if (file !== "" && !files.includes(file)) files.push(file);
    }
  }
  return files;
}

/** Declared files for one task (card key). */
export function declaredFilesForTask(
  plan: Pick<RunPlan, "tasks"> | null | undefined,
  taskIdOrKey: string,
): string[] {
  const task = plan?.tasks.find((item) => item.id === taskIdOrKey);
  if (task === undefined) return [];
  const files: string[] = [];
  for (const raw of task.files ?? []) {
    const file = normalizeRepoPath(raw);
    if (file !== "" && !files.includes(file)) files.push(file);
  }
  return files;
}

export function fileOverlap(left: string[], right: string[]): string[] {
  const rightSet = new Set(right.map(normalizeRepoPath).filter((file) => file !== ""));
  const overlap: string[] = [];
  for (const raw of left) {
    const file = normalizeRepoPath(raw);
    if (file !== "" && rightSet.has(file) && !overlap.includes(file)) overlap.push(file);
  }
  return overlap;
}

export function goalPacketToPlan(args: {
  packet: {
    notes?: string;
    cards: Array<{
      key: string;
      title: string;
      desc: string;
      deps: string[];
      doneWhen: string;
      kind?: string;
      ui?: boolean;
      files?: string[];
    }>;
    protectedPaths?: string[];
    verifyDone?: string[];
  };
  doneWhen: string;
  planGeneration: number;
}): RunPlan {
  const { packet } = args;
  const cards = Array.isArray(packet.cards) ? packet.cards : [];
  if (cards.length === 0) throw new Error("the packet needs at least one card");
  const tasks: Record<string, unknown>[] = [];
  const criteria: Record<string, unknown>[] = [];
  for (const card of cards) {
    const key = trimString(card.key);
    const doneWhen = trimString(card.doneWhen);
    if (doneWhen === "") throw new Error(`card ${key} has no Done when command`);
    const criterionId = `c-${key}`;
    tasks.push({
      id: key,
      title: card.title,
      description: card.desc,
      files: stringArray(card.files),
      constraints: "",
      criteriaIds: [criterionId],
      ui: card.ui === true,
      kind: normalizeTaskKind(card.kind),
      deps: card.deps,
      protectedPaths: [],
    });
    criteria.push({
      id: criterionId,
      criterion: card.desc,
      verify: `\`${doneWhen}\` exits 0`,
      command: doneWhen,
    });
  }
  const verifyDone = stringArray(packet.verifyDone).filter((cmd) => cmd !== "");
  return normalizeRunPlan(
    {
      planGeneration: args.planGeneration,
      tasks,
      criteria,
      protectedPaths: stringArray(packet.protectedPaths),
      notes: packet.notes,
      verifyDone,
      finalChecks: finalChecksFrom(args.doneWhen, verifyDone),
    },
    { planGeneration: args.planGeneration },
  );
}

export function criteriaForTask(plan: RunPlan, taskIdOrKey: string): RunCriterion[] {
  const task = plan.tasks.find((item) => item.id === taskIdOrKey);
  if (task === undefined) return [];
  const byId = new Map(plan.criteria.map((criterion) => [criterion.id, criterion]));
  return task.criteriaIds.map((id) => byId.get(id)).filter((item): item is RunCriterion => item !== undefined);
}

export function taskCommands(plan: RunPlan, taskIdOrKey: string): string[] {
  const seen = new Set<string>();
  const commands: string[] = [];
  for (const criterion of criteriaForTask(plan, taskIdOrKey)) {
    const command = criterion.command?.trim() ?? "";
    if (command === "" || seen.has(command)) continue;
    seen.add(command);
    commands.push(command);
  }
  return commands;
}

export function cardCommands(
  run: Pick<RunRecordLike, "plan">,
  card: { key: string; doneWhen?: string; commands?: string[] },
): string[] {
  const fromCriteria = run.plan === null ? [] : taskCommands(run.plan, card.key);
  if (fromCriteria.length > 0) return fromCriteria;
  if (Array.isArray(card.commands) && card.commands.length > 0) return card.commands.filter((cmd) => cmd.trim() !== "");
  if (typeof card.doneWhen === "string" && card.doneWhen.trim() !== "") return [card.doneWhen.trim()];
  return [];
}

export function regressionCommands(
  run: Pick<RunRecordLike, "plan" | "cards">,
  currentKey: string,
): string[] {
  const seen = new Set<string>();
  const commands: string[] = [];
  const current = run.cards.find((card) => card.key === currentKey);
  const currentCommands = current === undefined ? [] : cardCommands(run, current);
  const greenCommands = run.cards
    .filter((card) => card.status === "green" && card.key !== currentKey)
    .flatMap((card) => cardCommands(run, card));
  for (const command of [...currentCommands, ...greenCommands]) {
    if (command === "" || seen.has(command)) continue;
    seen.add(command);
    commands.push(command);
  }
  return commands;
}

export function taskProof(plan: RunPlan | null, taskIdOrKey: string): ProofKind {
  if (plan === null) return "observed";
  const criteria = criteriaForTask(plan, taskIdOrKey);
  if (criteria.length === 0) return "observed";
  return criteria.every((criterion) => criterion.command !== undefined && criterion.command.trim() !== "")
    ? "observed"
    : "judged";
}

export function judgedCriteria(plan: RunPlan | null, taskIdOrKey: string): RunCriterion[] {
  if (plan === null) return [];
  return criteriaForTask(plan, taskIdOrKey).filter(
    (criterion) => criterion.command === undefined || criterion.command.trim() === "",
  );
}

export function buildRunPlanMarkdown(args: {
  objective: string;
  doneWhen: string;
  limits: string;
  definitionOfDone: string;
  plan: RunPlan;
  reviewPolicy?: "lenses" | "commands-only";
  label?: "Run" | "Goal";
  projectRules?: readonly ProjectRule[];
}): string {
  const { plan } = args;
  const label = args.label ?? "Run";
  const lines: string[] = [`# ${label}: ${cleanLine(args.objective)}`, ""];
  if (args.reviewPolicy !== undefined) {
    lines.push(
      args.reviewPolicy === "lenses"
        ? "**Review policy:** lenses (fresh review workflow required per task; worker records verdict, citations and lens results via `orchestrate_run_review`)"
        : "**Review policy:** commands-only (no review workflow; observed acceptance commands only)",
      "",
    );
  }
  if (args.doneWhen !== "") lines.push(`**Final verification command:** \`${cleanLine(args.doneWhen)}\``, "");
  if (args.limits !== "") lines.push(`**Constraints / non-goals:** ${args.limits.trim()}`, "");
  if (plan.notes !== "") lines.push("**Planner notes:**", "", plan.notes, "");
  if (args.definitionOfDone.trim() !== "") {
    lines.push("## Definition of Done (shared baseline)", "", args.definitionOfDone.trim(), "");
  }
  const rulesBlock = args.projectRules === undefined ? "" : plannerRulesCatalogBlock(args.projectRules);
  if (rulesBlock !== "") lines.push(rulesBlock, "");
  const byId = new Map(plan.criteria.map((criterion) => [criterion.id, criterion]));
  lines.push(`## Tasks & acceptance criteria (${plan.tasks.length})`, "");
  plan.tasks.forEach((task, index) => {
    lines.push(`### ${index + 1}. ${task.id}: ${task.title}`, "", task.description, "");
    lines.push(`- Depends on: ${task.deps.length === 0 ? "none" : task.deps.join(", ")}`);
    lines.push(`- Files: ${task.files.length === 0 ? "(verify-only / none declared)" : task.files.join(", ")}`);
    lines.push(`- UI: ${task.ui ? "yes" : "no"}`);
    if (task.kind !== "") lines.push(`- Kind: ${task.kind}`);
    if (task.constraints !== "") lines.push(`- Constraints: ${task.constraints}`);
    for (const id of task.criteriaIds) {
      const criterion = byId.get(id);
      if (criterion === undefined) continue;
      const command = criterion.command === undefined ? "" : ` — command \`${criterion.command.replace(/`/g, "\\`")}\``;
      lines.push(`- [${criterion.id}] ${criterion.criterion} — verify: ${criterion.verify}${command}`);
    }
    lines.push("");
  });
  lines.push("## Dependency graph", "", "```mermaid", "flowchart TD");
  const safeLabel = (task: RunTask): string => `${task.id}: ${task.title}`.replace(/["\n]/g, " ").slice(0, 48);
  for (const task of plan.tasks) lines.push(`  ${task.id}["${safeLabel(task)}"]`);
  for (const task of plan.tasks) for (const dep of task.deps) lines.push(`  ${dep} --> ${task.id}`);
  lines.push("```", "");
  if (plan.assumptions.length > 0) {
    lines.push("## Assumptions", "", ...plan.assumptions.map((item) => `- ${item}`), "");
  }
  if (plan.protectedPaths.length > 0) {
    lines.push("## Protected paths (workers must not edit)", "", ...plan.protectedPaths.map((path) => `- \`${path}\``), "");
  }
  if (plan.finalChecks.length > 0) {
    lines.push("## Final checks", "", ...plan.finalChecks.map((cmd) => `- \`${cmd.replace(/`/g, "\\`")}\``), "");
  }
  lines.push(
    "## How it runs",
    "",
    `Approving starts the ${label === "Goal" ? "goal" : "Run"} runner: each ready task runs in a fresh worker thread, then the runner guards protected paths, runs the task's commands and re-runs the commands of already green tasks. The runner records evidence and moves the Kanvas cards; workers never edit kanvas.json.`,
    "",
  );
  return lines.join("\n");
}

export function laneLockedReason(status: string): "lane_locked" | "run_terminal" | null {
  if (status === "complete" || status === "failed" || status === "cancelled") return "run_terminal";
  if (status === "planning" || status === "awaiting_approval") return null;
  return "lane_locked";
}

export function canReplan(run: Pick<RunRecordLike, "status" | "currentWorkerThreadId" | "cards">): boolean {
  if (run.currentWorkerThreadId !== null) return false;
  if (
    run.status !== "planning" &&
    run.status !== "awaiting_approval" &&
    run.status !== "running" &&
    run.status !== "paused"
  ) {
    return false;
  }
  return run.cards.every((card) => card.status === "pending" && card.everStarted !== true);
}

export function planningReset(run: {
  id: string;
  lane: RunLane;
  status: string;
  planGeneration: number;
}, lane: RunLane): { lane: RunLane; planGeneration: number; message: string; wasAwaiting: boolean } {
  const wasAwaiting = run.status === "awaiting_approval";
  const nextGeneration = run.planGeneration + 1;
  const message = wasAwaiting
    ? `Run ${run.id}: lane changed to ${lane}. The unapproved plan at planGeneration ${run.planGeneration} is void. Start ${lane} planning again and submit with planGeneration ${nextGeneration}; the old packet will be rejected.`
    : `Run ${run.id}: lane changed from ${run.lane} to ${lane} (planGeneration ${nextGeneration}). Discard any planning output from planGeneration ${run.planGeneration}; do not reuse it. Start ${lane} planning for run ${run.id} and submit with planGeneration ${nextGeneration}.`;
  return { lane, planGeneration: nextGeneration, message, wasAwaiting };
}

export function stalePlanMessage(args: { got: number; current: number; lane: RunLane | string }): string {
  return `Plan rejected: planGeneration ${args.got} is stale (current ${args.current}, lane ${args.lane}). Restart planning and resubmit.`;
}

export function planApprovedMessage(run: Pick<RunRecordLike, "id" | "planVersion">, cards: number): string {
  return `Run ${run.id}: plan approved (planVersion ${run.planVersion ?? "unknown"}). Execution is owned by the runner; do not spawn workers or update kanvas.json. Cards: ${cards}.`;
}

export function requestHashOf(text: string): string {
  const normalized = text.trim().replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ");
  return createHash("sha256").update(normalized).digest("hex");
}
