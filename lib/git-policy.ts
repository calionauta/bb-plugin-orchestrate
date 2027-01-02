import { normalizeRepoPath } from "./repo-path.ts";

export { normalizeRepoPath };

export type GitCommitPolicy = "off" | "per-card" | "per-goal";
export type GitBranchPolicy = "off" | "goal";
export type GitPushPolicy = "off" | "branch" | "pr";

export type GoalGitPolicy = {
  commit: GitCommitPolicy;
  branch: GitBranchPolicy;
  push: GitPushPolicy;
};

export type GitBaseline = {
  head: string | null;
  dirty: string[];
};

export type GitCommitRecord = {
  at: number;
  cardKey: string | null;
  sha: string | null;
  message: string;
};

export type GoalGitState = {
  policy: GoalGitPolicy;
  /** True once the baseline/branch were captured at the first card start. */
  prepared?: boolean;
  /** True when another active Goal/Run in the same project owns Git delivery. */
  disabled?: boolean;
  baseline: GitBaseline | null;
  branch: string | null;
  /** Branch checked out before the Goal branch was created; the checkout returns here when the Goal ends. */
  baseBranch?: string | null;
  commits: GitCommitRecord[];
  pushed: GitPushPolicy | null;
  notes: string[];
};

export const GIT_POLICY_OFF: GoalGitPolicy = { commit: "off", branch: "off", push: "off" };

export const GIT_STATUS_MARKER = "__ORCHESTRATE_GIT_STATUS__";

export const GIT_STATUS_COMMAND = "git status --porcelain";

export const GIT_CURRENT_BRANCH_COMMAND = "git rev-parse --abbrev-ref HEAD";

export function parseGitBranchName(output: string): string | null {
  const line = output.trim().split(/\r?\n/)[0]?.trim() ?? "";
  // Git branch names may hold '+', '@', '=' and non-ASCII; reject only whitespace, control chars and ref syntax.
  if (
    line === "" ||
    line === "HEAD" ||
    /[\s\u0000-\u001f\u007f~^:?*\[\]\\]/.test(line) ||
    line.includes("@{") ||
    line.includes("..")
  ) {
    return null;
  }
  return line;
}

export const GIT_BASELINE_COMMAND = `git rev-parse HEAD 2>/dev/null; printf '%s\\n' '${GIT_STATUS_MARKER}'; git status --porcelain`;

export function gitPolicyError(policy: GoalGitPolicy): string | null {
  if (policy.push !== "off" && policy.branch !== "goal") {
    return 'Git push requires a branch per Goal/Run: set "Branch per Goal/Run" to "goal" or turn push off.';
  }
  if (policy.push === "pr" && policy.commit === "off") {
    return 'Git push "pr" requires commits: set commits to per-card or per-goal.';
  }
  return null;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function gitBranchName(goalId: string): string {
  const slug = goalId.replace(/^goal[-/]/, "").replace(/[^A-Za-z0-9._-]/g, "-");
  return `orchestrate/goal-${slug}`;
}

export function gitCheckoutCommand(branch: string): string {
  return `git checkout ${shellQuote(branch)}`;
}

/** Safe delete: refuses a branch with unmerged commits. */
export function gitDeleteBranchCommand(branch: string): string {
  return `git branch -d ${shellQuote(branch)}`;
}

export function gitBranchAheadCommand(base: string, branch: string): string {
  return `git rev-list --count ${shellQuote(base)}..${shellQuote(branch)}`;
}

function unquotePorcelain(path: string): string {
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) {
    return path.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return path;
}

export function parseGitStatusPaths(output: string): string[] {
  const dirty: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.length < 4) continue;
    if (line.slice(0, 2) === "!!") continue;
    let rest = line.slice(3);
    const arrow = rest.indexOf(" -> ");
    if (arrow !== -1) rest = rest.slice(arrow + 4);
    const isDir = /\/"?$/.test(rest.trim());
    const path = normalizeRepoPath(unquotePorcelain(rest.trim()));
    if (path === "") continue;
    const entry = isDir ? `${path}/` : path;
    if (!dirty.includes(entry)) dirty.push(entry);
  }
  return dirty;
}

/** Prompt line for a retry worker that inherits uncommitted changes in a shared checkout. */
export function inheritedWorktreeNote(paths: string[]): string | null {
  const unique = [...new Set(paths.map((path) => path.trim()).filter((path) => path !== ""))];
  if (unique.length === 0) return null;
  const shown = unique.slice(0, 20).map((path) => `\`${path}\``).join(", ");
  const more = unique.length > 20 ? ` (+${unique.length - 20} more)` : "";
  return `Uncommitted changes are already present in this checkout (possibly from the previous attempt): ${shown}${more}. Inspect them with \`git status\`/\`git diff\` and continue from relevant work; do not discard or overwrite unrelated changes.`;
}

export function parseGitBaseline(output: string): GitBaseline {
  const lines = output.split(/\r?\n/);
  const markerIndex = lines.findIndex((line) => line.trim() === GIT_STATUS_MARKER);
  const headLines = markerIndex === -1 ? lines.slice(0, 1) : lines.slice(0, markerIndex);
  const head =
    headLines.map((line) => line.trim()).find((line) => /^[0-9a-f]{7,64}$/i.test(line)) ?? null;
  const statusLines = markerIndex === -1 ? [] : lines.slice(markerIndex + 1);
  return { head, dirty: parseGitStatusPaths(statusLines.join("\n")) };
}

export function gitPathDirty(baseline: GitBaseline | null, path: string): boolean {
  if (baseline === null) return false;
  const target = normalizeRepoPath(path);
  return baseline.dirty.some((entry) => {
    const isDir = entry.endsWith("/");
    const dirtyPath = normalizeRepoPath(entry);
    if (dirtyPath === target) return true;
    return isDir && target.startsWith(`${dirtyPath}/`);
  });
}

export function gitBranchCommand(branch: string): string {
  const quoted = shellQuote(branch);
  return `if git rev-parse --verify --quiet ${shellQuote(`refs/heads/${branch}`)} >/dev/null; then git checkout ${quoted}; else git checkout -b ${quoted}; fi`;
}

export function gitCommitPaths(args: {
  files: string[];
  boardPath?: string | null;
  baseline: GitBaseline | null;
}): { paths: string[]; skipped: string[] } {
  const paths: string[] = [];
  const skipped: string[] = [];
  const add = (raw: string, checkBaseline: boolean): void => {
    const path = normalizeRepoPath(raw);
    if (path === "") return;
    if (checkBaseline && gitPathDirty(args.baseline, path)) {
      if (!skipped.includes(path)) skipped.push(path);
      return;
    }
    if (!paths.includes(path)) paths.push(path);
  };
  for (const file of args.files) add(file, true);
  if (args.boardPath !== undefined && args.boardPath !== null) add(args.boardPath, false);
  return { paths, skipped };
}

export function gitCommitMessage(args: {
  goalId: string;
  cardKey?: string | null;
  title?: string;
  objective?: string;
}): string {
  const clean = (value: string): string => value.replace(/\s+/g, " ").trim();
  if (args.cardKey !== undefined && args.cardKey !== null && args.cardKey !== "") {
    return `orchestrate: ${args.goalId} card ${args.cardKey} — ${clean(args.title ?? "")}`.trim();
  }
  return `orchestrate: ${args.goalId} goal — ${clean(args.objective ?? "").slice(0, 72)}`.trim();
}

export function gitCommitCommand(paths: string[], message: string): string {
  return `git add -- ${paths.map(shellQuote).join(" ")} && git commit -m ${shellQuote(message)} && git rev-parse --short HEAD`;
}

export function gitPushCommand(branch: string, push: GitPushPolicy): string {
  const quoted = shellQuote(branch);
  if (push === "pr") {
    return `git push -u origin ${quoted} && (gh pr list --head ${quoted} --state open --limit 1 --json url --jq '.[0].url' | grep . || gh pr create --fill --head ${quoted})`;
  }
  return `git push -u origin ${quoted}`;
}

export function parseGitPathLines(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const path = normalizeRepoPath(line.trim());
    if (path !== "" && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

export function gitBranchChangedPathsCommand(base: string, branch: string): string {
  return `git --literal-pathspecs -c core.quotePath=false diff --no-renames --name-only ${shellQuote(`${base}...${branch}`)}`;
}

export function gitRemoteDefaultBranchCommand(): string {
  return `if branch=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null); then printf '%s\\n' "$branch"; elif git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null; then printf '%s\\n' origin/main; elif git rev-parse --verify --quiet refs/remotes/origin/master >/dev/null; then printf '%s\\n' origin/master; fi`;
}

export function parseGitRemoteDefaultBranch(output: string): string | null {
  const ref = output.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return /^origin\/[^\s]+$/.test(ref) ? ref : null;
}

export function gitPathsMatchRefCommand(ref: string, branch: string, paths: string[]): string {
  return `git --literal-pathspecs diff --quiet ${shellQuote(ref)} ${shellQuote(branch)} -- ${paths.map(shellQuote).join(" ")}`;
}

export function isNothingToCommit(output: string): boolean {
  return /nothing to commit|nothing added to commit|no changes added to commit/i.test(output);
}

export function lastOutputLine(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.at(-1) ?? "";
}
