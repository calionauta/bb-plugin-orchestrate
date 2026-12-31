// Pure review-efficiency helpers: bounded worktree digests, localized lenses,
// round caps, and configurable/adaptive reasoning levels.
import { createHash, randomBytes } from "node:crypto";

export type ReviewLens = string;
export type WorktreeSnapshot = {
  available: boolean;
  head: string;
  files: string[];
  fileHashes: Record<string, string>;
  fileHashesKnown: boolean;
  diffStat: string;
  diff: string;
  untracked: string;
  treeHash: string;
};

export type DigestCommandEvidence = {
  criterionId?: string;
  command: string;
  exitCode: number;
  outputTail: string;
};

export type DigestCriterion = {
  id: string;
  criterion: string;
  verify: string;
  command?: string | null;
};

export type ReviewFindingSummary = {
  lens: string;
  findings: number;
  blocking?: number;
};

export type ReviewOutcomeSummary = {
  verdict: "passed" | "fixed" | "failed";
  lenses: ReviewFindingSummary[];
  acceptanceFailed?: boolean;
};

export type EscalationRecord = {
  stage: string;
  lens?: string;
  from: string;
  to: string;
  trigger: string;
  round?: number;
  evidenceRef?: string;
  at?: number;
};

const SNAPSHOT_NONCE = randomBytes(8).toString("hex");
const SNAPSHOT_BEGIN = "ORCH_SNAPSHOT_BEGIN";
const SNAPSHOT_END = "ORCH_SNAPSHOT_END";
const SECTION_NAMES = ["HEAD", "HASH", "FILEHASH", "FILES", "DIFFSTAT", "DIFF", "UNTRACKED"] as const;
type SnapshotSection = (typeof SECTION_NAMES)[number];

const REASONING_LADDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const SNAPSHOT_FILES_LIMIT = 80;
const SNAPSHOT_FILEHASH_LIMIT = 200;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** One bounded shell command that captures tracked/untracked changes without writing the repo. */
export function worktreeSnapshotCommand(): string {
  const marker = (name: string): string => `@@${name}:${SNAPSHOT_NONCE}@@`;
  return [
    `printf '%s\\n' '${marker(SNAPSHOT_BEGIN)}'`,
    `printf '%s\\n' '${marker("HEAD")}'`,
    `git rev-parse HEAD 2>/dev/null || true`,
    `printf '%s\\n' '${marker("HASH")}'`,
    `{ git rev-parse HEAD 2>/dev/null || true; git diff --binary HEAD 2>/dev/null || true; git ls-files --others --exclude-standard 2>/dev/null | LC_ALL=C sort | while IFS= read -r f; do printf '%s\\0' "$f"; git hash-object -- "$f" 2>/dev/null || printf 'unreadable'; printf '\\n'; done; } | git hash-object --stdin 2>/dev/null || true`,
    `printf '%s\\n' '${marker("FILEHASH")}'`,
    `{ git diff --name-only HEAD 2>/dev/null; git ls-files --others --exclude-standard 2>/dev/null; } | LC_ALL=C sort -u | while IFS= read -r f; do [ -n "$f" ] || continue; h=$(git hash-object -- "$f" 2>/dev/null) || h=deleted; printf '%s\\t%s\\n' "$h" "$f"; done | head -${SNAPSHOT_FILEHASH_LIMIT}`,
    `printf '%s\\n' '${marker("FILES")}'`,
    `(git diff --name-only HEAD 2>/dev/null; git ls-files --others --exclude-standard 2>/dev/null) | sort -u | head -${SNAPSHOT_FILES_LIMIT} | cut -c1-200`,
    `printf '%s\\n' '${marker("DIFFSTAT")}'`,
    `{ git diff --stat HEAD 2>/dev/null; git ls-files --others --exclude-standard 2>/dev/null | while IFS= read -r f; do [ -n "$f" ] || continue; if [ -f "$f" ]; then printf ' %s | %s +\\n' "$f" "$(wc -l < "$f" 2>/dev/null | tr -d ' ')"; else printf ' %s | new\\n' "$f"; fi; done; } | tail -30 | cut -c1-240 || true`,
    `printf '%s\\n' '${marker("DIFF")}'`,
    `git diff --no-color HEAD 2>/dev/null | head -c 22000 || true`,
    `printf '\\n%s\\n' '${marker("UNTRACKED")}'`,
    `git ls-files --others --exclude-standard 2>/dev/null | head -12 | while IFS= read -r f; do case "$f" in *.png|*.jpg|*.jpeg|*.gif|*.webp|*.pdf|*.zip|*.lock) printf -- '--- %s (binary skipped)\\n' "$f";; *) printf -- '--- %s\\n' "$f"; head -c 800 "$f" 2>/dev/null; printf '\\n';; esac; done`,
    `printf '%s\\n' '${marker(SNAPSHOT_END)}'`,
  ].join("\n");
}

export function parseWorktreeSnapshot(output: string): WorktreeSnapshot {
  const beginMatch = output.match(/@@ORCH_SNAPSHOT_BEGIN(?::([0-9a-f]+))?@@/);
  const nonce = beginMatch?.[1] ?? "";
  const marker = (name: string): string => (nonce === "" ? `@@${name}@@` : `@@${name}:${nonce}@@`);
  const beginMarker = marker(SNAPSHOT_BEGIN);
  const endMarker = marker(SNAPSHOT_END);
  const begin = beginMatch === null ? -1 : output.indexOf(beginMarker, beginMatch.index ?? 0);
  const end = output.lastIndexOf(endMarker);
  if (begin < 0 || end < 0 || end <= begin) {
    return {
      available: false,
      head: "",
      files: [],
      fileHashes: {},
      fileHashesKnown: false,
      diffStat: "",
      diff: "",
      untracked: "",
      treeHash: `nogit:${sha256(output).slice(0, 16)}`,
    };
  }
  const body = output.slice(begin + beginMarker.length, end).replace(/^\r?\n/, "");
  const parts: Record<SnapshotSection, string[]> = {
    HEAD: [],
    HASH: [],
    FILEHASH: [],
    FILES: [],
    DIFFSTAT: [],
    DIFF: [],
    UNTRACKED: [],
  };
  const seenSections = new Set<SnapshotSection>();
  const markers = SECTION_NAMES.map((name) => ({ name, marker: marker(name) }));
  let current: SnapshotSection | null = null;
  for (const raw of body.split(/\r?\n/)) {
    const found = markers.find((candidate) => raw.trim() === candidate.marker);
    if (found !== undefined) {
      current = found.name;
      seenSections.add(found.name);
      continue;
    }
    if (current !== null) parts[current].push(raw);
  }
  const head = parts.HEAD.join("\n").trim();
  const fullHash = parts.HASH.join("\n").trim();
  const files = [
    ...new Set(
      parts.FILES
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    ),
  ].sort();
  const fileHashes: Record<string, string> = {};
  for (const raw of parts.FILEHASH) {
    const tab = raw.indexOf("\t");
    if (tab <= 0) continue;
    const hash = raw.slice(0, tab).trim();
    const file = raw.slice(tab + 1).trim();
    if (hash !== "" && file !== "") fileHashes[file] = hash;
  }
  const diffStat = parts.DIFFSTAT.join("\n").trim();
  const diff = parts.DIFF.join("\n").trim();
  const untracked = parts.UNTRACKED.join("\n").trim();
  const canonical = [head, files.join("\n"), diffStat, diff, untracked].join("\0");
  return {
    available: head !== "" || fullHash !== "" || files.length > 0 || diff !== "",
    head,
    files,
    fileHashes,
    fileHashesKnown: seenSections.has("FILEHASH"),
    diffStat,
    diff,
    untracked,
    treeHash: fullHash !== "" ? `git:${fullHash}` : head !== "" ? `git:${sha256(canonical)}` : `nogit:${sha256(canonical).slice(0, 16)}`,
  };
}

function truncateMiddle(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit < 80) return text.slice(0, limit);
  const budget = limit - 48;
  const head = Math.max(0, Math.floor(budget * 0.7));
  const tail = Math.max(0, budget - head);
  const omitted = Math.max(0, text.length - head - tail);
  const out = `${text.slice(0, head)}\n…[truncated ${omitted} chars]…\n${text.slice(text.length - tail)}`;
  return out.length <= limit ? out : out.slice(0, limit);
}

export function buildReviewDigest(args: {
  snapshot: WorktreeSnapshot;
  commands: DigestCommandEvidence[];
  criteria: DigestCriterion[];
  maxChars?: number;
  scopeLabel?: string;
}): string {
  const maxChars = args.maxChars ?? 16000;
  const lines: string[] = [];
  lines.push(`Tree: ${args.snapshot.treeHash}${args.snapshot.head === "" ? "" : ` (head ${args.snapshot.head.slice(0, 12)})`}`);
  if (args.scopeLabel !== undefined && args.scopeLabel.trim() !== "") {
    lines.push(`Review scope: ${args.scopeLabel.trim()}`);
  }
  lines.push(
    `Changed files (${args.snapshot.files.length}): ${args.snapshot.files.length === 0 ? "(none or unavailable)" : args.snapshot.files.slice(0, 60).join(", ")}${args.snapshot.files.length > 60 ? ` …(+${args.snapshot.files.length - 60})` : ""}`,
  );
  lines.push("");
  lines.push("Runner verification on this tree (authoritative — do NOT rerun these commands or re-check protected paths):");
  if (args.commands.length === 0) {
    lines.push("- (no runner command results)");
  } else {
    for (const row of args.commands) {
      const label = row.criterionId === undefined ? "" : `[criterion ${row.criterionId}] `;
      lines.push(`- ${label}\`${row.command}\` — exit ${row.exitCode}${row.outputTail.trim() === "" ? "" : `\n  ${tailLines(row.outputTail.trim(), 500).replace(/\n/g, "\n  ")}`}`);
    }
  }
  const commandCriteria = args.criteria.filter((c) => (c.command ?? "").trim() !== "");
  if (commandCriteria.length > 0) {
    lines.push("Command-backed criteria (proven by the runner exit codes above; judge only criteria without a command + the shared DoD):");
    for (const criterion of commandCriteria) {
      lines.push(`- [${criterion.id}] ${criterion.criterion} — command \`${(criterion.command ?? "").trim()}\``);
    }
  }
  if (args.snapshot.diffStat !== "") {
    lines.push("", `Diff stat (tracked diffs and untracked files):\n${args.snapshot.diffStat}`);
  }
  if (args.snapshot.diff !== "") {
    lines.push("", "Diff (review only these changes):", "```diff", args.snapshot.diff, "```");
  } else if (!args.snapshot.available) {
    lines.push("", "Diff unavailable: the runner could not read a git worktree snapshot. Review only declared task files and do not scan the whole repository.");
  }
  if (args.snapshot.untracked.trim() !== "") {
    lines.push("", "Untracked/new files (sampled):", "```", args.snapshot.untracked, "```");
  }
  return truncateMiddle(lines.join("\n"), maxChars);
}

function tailLines(text: string, limit: number): string {
  return text.length <= limit ? text : `…${text.slice(text.length - limit)}`;
}

export type ReviewRisk = "low" | "normal" | "high";

const HIGH_RISK_REVIEW_RE = /\b(migrat(?:e|ion)|database|\bsql\b|\bauth\b|auth(?:enticat|oriz)|security|payments?|billing|secrets?|credentials?|breaking change|public contract|api contract|data loss|permissions?|access control|concurr(?:ent|ency)?|race condition|delete (?:data|file|record)|drop (?:table|column))\b/i;
const LOW_RISK_REVIEW_FILE_RE = /\.(md|mdx|txt|rst|adoc|png|jpg|jpeg|gif|webp|ico|lock|json|ya?ml|toml|ini)$/i;
const LOW_RISK_REVIEW_PATH_RE = /(^|\/)(docs?|documentation|dist|build|coverage|generated|vendor)\//i;
const TEST_REVIEW_FILE_RE = /(^|\/)(__tests__|test|tests|spec)\/|\.(test|spec)\.[^/]+$/i;
const SENSITIVE_REVIEW_FILE_RE = /(^|\/)(auth|security|payments?|billing|migrations?|schemas?)\/|\.(sql|env|pem|key)$/i;

/** Classify review effort from declared files, task kind and scope text. */
export function reviewRiskLevel(args: {
  kind?: string;
  files?: readonly string[];
  ui?: boolean;
  task?: string;
}): ReviewRisk {
  const files = (args.files ?? []).map((file) => file.trim()).filter((file) => file !== "");
  const text = `${args.kind ?? ""} ${args.task ?? ""}`;
  if (HIGH_RISK_REVIEW_RE.test(text)) return "high";
  if (files.some((file) => SENSITIVE_REVIEW_FILE_RE.test(file))) return "high";
  if (files.length > 0) {
    const allLow = files.every((file) => LOW_RISK_REVIEW_FILE_RE.test(file) || LOW_RISK_REVIEW_PATH_RE.test(file));
    const allTests = files.every((file) => TEST_REVIEW_FILE_RE.test(file));
    if (allLow || allTests) return "low";
  }
  if (files.length > 4) return "high";
  if (files.length === 0 && /^\s*(docs?|documentation|chore|format|style)\b/i.test(args.kind ?? "")) return "low";
  return "normal";
}

/** Base cap applies to normal tasks; high-risk work gets at least two localized rounds. */
export function reviewRoundCapForRisk(baseCap: number, risk: ReviewRisk): number {
  const base = Math.max(1, Math.min(4, Math.floor(baseCap)));
  return risk === "high" ? Math.max(2, base) : base;
}

/** Keep very small low-risk cards from paying the full worker budget by default. */
export function workerBudgetForRisk(
  risk: ReviewRisk,
  configured: { turns: number; minutes: number },
): { turns: number; minutes: number } {
  const turnsCap = risk === "low" ? 12 : risk === "normal" ? 30 : configured.turns;
  const minutesCap = risk === "low" ? 8 : risk === "normal" ? 20 : configured.minutes;
  return {
    turns: Math.min(configured.turns, turnsCap),
    minutes: Math.min(configured.minutes, minutesCap),
  };
}

export function requiredLenses(taskUi: boolean, extraLenses: readonly string[] = []): ReviewLens[] {
  const lenses: ReviewLens[] = ["correctness", "standards"];
  if (taskUi) lenses.push("ui");
  for (const extra of extraLenses) {
    const lens = extra.trim();
    if (lens !== "" && !lenses.includes(lens)) lenses.push(lens);
  }
  return lenses;
}

export function affectedLenses(files: string[], taskUi: boolean, extraLenses: readonly string[] = []): ReviewLens[] {
  const required = requiredLenses(taskUi, extraLenses);
  const changed = files.map((file) => file.trim().toLowerCase()).filter((file) => file !== "");
  if (changed.length === 0) return required;
  const affected = new Set<ReviewLens>();
  for (const file of changed) {
    if (/\.(css|scss|sass|less|html|htm|svg|mdx)$/.test(file)) {
      if (taskUi) affected.add("ui");
      continue;
    }
    if (/\.(tsx|jsx|vue|svelte)$/.test(file)) {
      affected.add("correctness");
      affected.add("standards");
      if (taskUi) affected.add("ui");
      continue;
    }
    if (/\.(md|txt|rst)$/.test(file)) continue;
    affected.add("correctness");
    affected.add("standards");
  }
  if (affected.size === 0) {
    return taskUi ? ["ui"] : ["standards"];
  }
  const codeAffected = affected.has("correctness") || affected.has("standards");
  if (codeAffected) {
    for (const lens of required) {
      if (!["correctness", "standards", "ui"].includes(lens)) affected.add(lens);
    }
  }
  return required.filter((lens) => affected.has(lens));
}

export type ReviewRoundPlan =
  | { ok: true; round: number; lenses: ReviewLens[]; confirm: boolean }
  | { ok: false; reason: string };

export function planReviewRound(args: {
  roundCap: number;
  taskUi: boolean;
  files: string[];
  priorRounds: number;
  lastReview: ReviewOutcomeSummary | null;
  extraLenses?: readonly string[];
}): ReviewRoundPlan {
  const cap = Math.max(1, Math.min(4, Math.floor(args.roundCap)));
  const round = Math.max(0, Math.floor(args.priorRounds)) + 1;
  const extraLenses = args.extraLenses ?? [];
  const required = requiredLenses(args.taskUi, extraLenses);
  if (round === 1) {
    return { ok: true, round, lenses: required, confirm: false };
  }
  const affected = affectedLenses(args.files, args.taskUi, extraLenses);
  const blockLenses = (args.lastReview?.lenses ?? [])
    .filter((lens) => (lens.blocking ?? 0) > 0)
    .map((lens) => lens.lens)
    .filter((lens): lens is ReviewLens => required.includes(lens as ReviewLens));
  const findingLenses = (args.lastReview?.lenses ?? [])
    .filter((lens) => lens.findings > 0)
    .map((lens) => lens.lens)
    .filter((lens): lens is ReviewLens => required.includes(lens as ReviewLens));

  if (round > cap) {
    if (round === cap + 1 && args.lastReview?.verdict === "failed") {
      return { ok: true, round, lenses: required, confirm: false };
    }
    if (
      round !== cap + 1 ||
      args.lastReview?.verdict !== "fixed" ||
      blockLenses.length === 0
    ) {
      return {
        ok: false,
        reason: `Review round cap reached (${cap} round(s) configured; requested round ${round}).`,
      };
    }
    const confirmLenses = blockLenses.filter((lens) => affected.includes(lens));
    return {
      ok: true,
      round,
      lenses: confirmLenses.length > 0 ? confirmLenses : blockLenses,
      confirm: true,
    };
  }

  const baseLenses = findingLenses.length > 0 ? findingLenses : affected;
  const localized = baseLenses.filter((lens) => affected.includes(lens));
  const lenses = localized.length > 0 ? localized : baseLenses.length > 0 ? baseLenses : affected;
  return { ok: true, round, lenses: lenses.length > 0 ? lenses : required, confirm: false };
}

export function escalateReasoning(base: string, steps: number): string {
  const normalized = base.trim().toLowerCase();
  if (steps <= 0 || normalized === "") return base.trim();
  const index = (REASONING_LADDER as readonly string[]).indexOf(normalized);
  if (index < 0) return base.trim();
  return REASONING_LADDER[Math.min(REASONING_LADDER.length - 1, index + steps)];
}

/** The single generalist runs at the highest active focus level, never a dead per-lens level. */
export function generalistReasoningLevel(
  levels: Record<string, string>,
  lenses: readonly string[],
  fallback: string,
): string {
  let best = fallback.trim();
  let bestIndex = (REASONING_LADDER as readonly string[]).indexOf(best.toLowerCase());
  for (const lens of lenses) {
    const value = (levels[lens] ?? "").trim();
    if (value === "") continue;
    const index = (REASONING_LADDER as readonly string[]).indexOf(value.toLowerCase());
    if (index > bestIndex) {
      best = value;
      bestIndex = index;
    }
  }
  return best || fallback;
}

export type ReasoningPlan = {
  levels: Record<string, string>;
  escalations: Array<{ stage: string; lens?: string; from: string; to: string; trigger: string }>;
};

export function resolveReasoningPlan(args: {
  round: number;
  lensKeys: string[];
  reviewOverride?: string | null;
  roleReasoning?: string | null;
  verifyOverride?: string | null;
  verifyRoleReasoning?: string | null;
  acceptanceOverride?: string | null;
  acceptanceRoleReasoning?: string | null;
  adaptive: boolean;
  maxSteps: number;
  lastReview: ReviewOutcomeSummary | null;
  escalations?: EscalationRecord[];
  confirm?: boolean;
}): ReasoningPlan {
  const levels: Record<string, string> = {};
  const escalations: ReasoningPlan["escalations"] = [];
  const lensDefaults: Record<string, string> =
    args.round === 1
      ? { correctness: "medium", standards: "medium", ui: "medium" }
      : { correctness: "medium", standards: "low", ui: "low" };
  const stageDefault =
    (args.reviewOverride ?? "").trim() !== ""
      ? (args.reviewOverride ?? "").trim()
      : (args.roleReasoning ?? "").trim() !== ""
        ? (args.roleReasoning ?? "").trim()
        : null;
  const prior = args.escalations ?? [];
  const maxSteps = Math.max(0, Math.floor(args.maxSteps));

  for (const key of args.lensKeys) {
    const base = stageDefault ?? lensDefaults[key] ?? (args.round === 1 ? "medium" : "low");
    let steps = 0;
    const finding = args.lastReview?.lenses.find((lens) => lens.lens === key);
    const hasFinding = (finding?.findings ?? 0) > 0;
    const failedCommand = key === "correctness" && args.lastReview?.verdict === "failed";
    const priorSteps = prior.filter(
      (entry) => entry.stage !== "acceptance" && entry.lens === key,
    ).length;
    // Escalate only on a repeated failure: confirmation round or failed runner command after round 1.
    // A first-round finding is handled at the base level; do not pay an extra rung on every finding.
    if (
      args.adaptive &&
      args.lastReview !== null &&
      ((args.confirm === true && (hasFinding || failedCommand)) ||
        (failedCommand && args.round > 1) ||
        (hasFinding && args.round > 1))
    ) {
      steps = Math.min(maxSteps, priorSteps + 1);
    }
    const level = steps > 0 ? escalateReasoning(base, steps) : base;
    levels[key] = level;
    if (level !== base) {
      escalations.push({
        stage: args.round === 1 ? "review" : "review-delta",
        lens: key,
        from: base,
        to: level,
        trigger: failedCommand ? "runner_command_failed" : "verified_finding",
      });
    }
  }

  const verifyBase =
    (args.verifyOverride ?? "").trim() !== ""
      ? (args.verifyOverride ?? "").trim()
      : (args.verifyRoleReasoning ?? "").trim() !== ""
        ? (args.verifyRoleReasoning ?? "").trim()
        : "low";
  levels.verify = verifyBase;

  const acceptanceBase =
    (args.acceptanceOverride ?? "").trim() !== ""
      ? (args.acceptanceOverride ?? "").trim()
      : (args.acceptanceRoleReasoning ?? "").trim() !== ""
        ? (args.acceptanceRoleReasoning ?? "").trim()
        : "low";
  let acceptanceLevel = acceptanceBase;
  if (args.adaptive && args.lastReview?.acceptanceFailed === true && args.round > 1) {
    const priorSteps = prior.filter((entry) => entry.stage === "acceptance").length;
    const steps = Math.min(maxSteps, priorSteps + 1);
    acceptanceLevel = escalateReasoning(acceptanceBase, steps);
    if (acceptanceLevel !== acceptanceBase) {
      escalations.push({
        stage: "acceptance",
        from: acceptanceBase,
        to: acceptanceLevel,
        trigger: "acceptance_failed",
      });
    }
  }
  levels.acceptance = acceptanceLevel;
  return { levels, escalations };
}

// ---- Review scope, drift reuse, retry budget and worker feedback helpers ----

export type ReviewScopeMeta = {
  verdict?: string;
  treeHash?: string | null;
  head?: string;
  scopeFiles?: string[];
  scopeHashes?: Record<string, string>;
  changedFiles?: string[];
  citations?: string[];
  backlog?: Array<{ file?: string; summary?: string; evidence?: string }>;
  lenses?: Array<{ lens: string; findings: number; blocking?: number }>;
};

function normalizeReviewPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function citationPaths(text: string, snapshotFiles: readonly string[]): string[] {
  const out: string[] = [];
  for (const file of snapshotFiles) {
    if (file !== "" && text.includes(file)) out.push(normalizeReviewPath(file));
  }
  const re = /(?:^|[^A-Za-z0-9_.-])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9_-]{1,12})(?::\d+(?::\d+)?)?/g;
  for (const match of text.matchAll(re)) {
    const candidate = normalizeReviewPath(match[1]);
    if (candidate.includes("/") || snapshotFiles.includes(candidate)) out.push(candidate);
  }
  return out;
}

/** Files relevant to a review round: declared task files, cited/backlog files, and related new files. */
export function reviewFocusFiles(args: {
  taskFiles: readonly string[];
  snapshot: WorktreeSnapshot;
  lastReview?: ReviewScopeMeta | null;
}): string[] {
  const focus = new Set<string>();
  const taskFiles = args.taskFiles.map(normalizeReviewPath).filter((file) => file !== "");
  if (taskFiles.length === 0) {
    return [...new Set(args.snapshot.files.map(normalizeReviewPath).filter((file) => file !== ""))].sort();
  }
  const last = args.lastReview ?? null;
  const priorHashes = last?.scopeHashes ?? {};
  const hasPriorHashes = Object.keys(priorHashes).length > 0;
  if (hasPriorHashes) {
    // Delta/confirmation only needs files whose content changed since the last reviewed tree.
    for (const [file, oldHash] of Object.entries(priorHashes)) {
      const normalized = normalizeReviewPath(file);
      if (normalized === "") continue;
      const currentHash = args.snapshot.fileHashes[normalized] ?? "HEAD";
      if (currentHash !== oldHash) focus.add(normalized);
    }
  } else {
    for (const file of taskFiles) focus.add(file);
    for (const file of last?.scopeFiles ?? []) {
      const normalized = normalizeReviewPath(file);
      if (normalized !== "") focus.add(normalized);
    }
  }
  if (last?.changedFiles !== undefined) {
    const previous = new Set(last.changedFiles.map(normalizeReviewPath));
    for (const file of args.snapshot.files) {
      const normalized = normalizeReviewPath(file);
      if (normalized !== "" && !previous.has(normalized)) focus.add(normalized);
    }
  }
  if (!hasPriorHashes) {
    for (const item of args.lastReview?.backlog ?? []) {
      if (item.file !== undefined && item.file.trim() !== "") focus.add(normalizeReviewPath(item.file));
    }
    for (const citation of args.lastReview?.citations ?? []) {
      for (const file of citationPaths(citation, args.snapshot.files)) focus.add(file);
    }
  }
  const taskDirs = taskFiles
    .map((file) => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ""))
    .filter((dir) => dir !== "");
  for (const match of args.snapshot.untracked.matchAll(/^--- (.+?)(?: \(binary skipped\))?$/gm)) {
    const file = normalizeReviewPath(match[1]);
    const changedSincePrior =
      !hasPriorHashes ||
      priorHashes[file] === undefined ||
      (args.snapshot.fileHashes[file] ?? "HEAD") !== priorHashes[file];
    if (
      changedSincePrior &&
      (taskFiles.length === 0 ||
        taskFiles.includes(file) ||
        taskDirs.some((dir) => file.startsWith(`${dir}/`)))
    ) {
      focus.add(file);
    }
  }
  if (focus.size === 0 && !hasPriorHashes) {
    for (const file of args.snapshot.files) focus.add(normalizeReviewPath(file));
  }
  return [...focus].filter((file) => file !== "").sort();
}

export function reviewScopeFiles(args: {
  taskFiles: readonly string[];
  snapshot: WorktreeSnapshot;
  lastReview?: ReviewScopeMeta | null;
  focusFiles?: readonly string[];
}): string[] {
  const files = new Set<string>();
  for (const file of args.taskFiles) {
    const normalized = normalizeReviewPath(file);
    if (normalized !== "") files.add(normalized);
  }
  for (const file of args.lastReview?.scopeFiles ?? []) {
    const normalized = normalizeReviewPath(file);
    if (normalized !== "") files.add(normalized);
  }
  for (const file of args.focusFiles ?? []) {
    const normalized = normalizeReviewPath(file);
    if (normalized !== "") files.add(normalized);
  }
  if (files.size === 0) {
    for (const file of args.snapshot.files) {
      const normalized = normalizeReviewPath(file);
      if (normalized !== "") files.add(normalized);
    }
  }
  return [...files].sort();
}

function filterUnifiedDiffByFiles(diff: string, focus: Set<string>): string {
  if (!/^diff --git /m.test(diff)) return diff;
  const chunks: string[][] = [];
  let chunk: string[] | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (chunk !== null) chunks.push(chunk);
      chunk = [line];
    } else if (chunk !== null) {
      chunk.push(line);
    }
  }
  if (chunk !== null) chunks.push(chunk);
  const kept: string[] = [];
  for (const lines of chunks) {
    const header = lines[0] ?? "";
    const bMatch = header.match(/^diff --git a\/(.*?) b\/(.+)$/);
    const plus = lines.find((line) => line.startsWith("+++ b/"));
    const minus = lines.find((line) => line.startsWith("--- a/"));
    const candidates = [
      bMatch?.[2],
      plus?.slice("+++ b/".length),
      minus?.slice("--- a/".length),
    ]
      .filter((value): value is string => value !== undefined && value !== "" && value !== "/dev/null")
      .map(normalizeReviewPath);
    if (candidates.some((file) => focus.has(file))) kept.push(lines.join("\n"));
  }
  return kept.join("\n");
}

function filterUntrackedByFiles(untracked: string, focus: Set<string>): string {
  if (!/^--- /m.test(untracked)) return untracked;
  const chunks: string[][] = [];
  let chunk: string[] | null = null;
  for (const line of untracked.split("\n")) {
    if (line.startsWith("--- ")) {
      if (chunk !== null) chunks.push(chunk);
      chunk = [line];
    } else if (chunk !== null) {
      chunk.push(line);
    }
  }
  if (chunk !== null) chunks.push(chunk);
  const kept: string[] = [];
  for (const lines of chunks) {
    const header = (lines[0] ?? "").replace(/^--- /, "").replace(/ \(binary skipped\)$/, "");
    if (focus.has(normalizeReviewPath(header))) kept.push(lines.join("\n"));
  }
  return kept.join("\n");
}

/** Narrow a snapshot to the review focus files so delta/confirmation rounds read less context. */
export function scopeWorktreeSnapshot(snapshot: WorktreeSnapshot, focusFiles: readonly string[]): WorktreeSnapshot {
  const focus = new Set(focusFiles.map(normalizeReviewPath).filter((file) => file !== ""));
  if (!snapshot.available || focus.size === 0) return snapshot;
  const matches = (file: string): boolean => focus.has(normalizeReviewPath(file));
  const files = snapshot.files.filter(matches);
  const diff = filterUnifiedDiffByFiles(snapshot.diff, focus);
  const untracked = filterUntrackedByFiles(snapshot.untracked, focus);
  const diffStat = snapshot.diffStat
    .split("\n")
    .filter((line) => {
      const bar = line.indexOf("|");
      return bar !== -1 && matches(normalizeReviewPath(line.slice(0, bar).trim()));
    })
    .join("\n");
  const fileHashes: Record<string, string> = {};
  for (const [file, hash] of Object.entries(snapshot.fileHashes)) {
    if (matches(file)) fileHashes[file] = hash;
  }
  return { ...snapshot, files, diffStat, diff, untracked, fileHashes };
}

/** Stable per-file hashes for the paths a review is responsible for. */
export function snapshotScopeHashes(snapshot: WorktreeSnapshot, scopeFiles: readonly string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const raw of scopeFiles) {
    const file = normalizeReviewPath(raw);
    if (file === "") continue;
    hashes[file] = snapshot.fileHashesKnown ? (snapshot.fileHashes[file] ?? "HEAD") : "unknown";
  }
  return hashes;
}

/**
 * Reuse a passed review when the tree drifted only outside the reviewed scope:
 * same HEAD, same scope-file content hashes, and no newly appearing changed paths.
 */
export function canReusePassedReview(review: ReviewScopeMeta | null | undefined, snapshot: WorktreeSnapshot): boolean {
  if (review === null || review === undefined || review.verdict !== "passed") return false;
  if (!snapshot.available || !snapshot.fileHashesKnown || snapshot.head === "") return false;
  if (snapshot.files.length >= SNAPSHOT_FILES_LIMIT || Object.keys(snapshot.fileHashes).length >= SNAPSHOT_FILEHASH_LIMIT) {
    return false;
  }
  if (review.head === undefined || review.head === "" || review.head !== snapshot.head) return false;
  if ((review.scopeFiles ?? []).length === 0 || review.scopeHashes === undefined) return false;
  if (Object.values(review.scopeHashes).some((hash) => hash === "unknown")) return false;
  if (review.changedFiles === undefined) return false;
  const oldFiles = new Set(review.changedFiles.map(normalizeReviewPath));
  if (snapshot.files.some((file) => !oldFiles.has(normalizeReviewPath(file)))) return false;
  for (const raw of review.scopeFiles ?? []) {
    const file = normalizeReviewPath(raw);
    const stored = review.scopeHashes[raw] ?? review.scopeHashes[file];
    const current = snapshot.fileHashes[file] ?? "HEAD";
    if (stored === undefined || stored !== current) return false;
  }
  return true;
}

/** Fresh retry starts with a clean review context; localized cap retry resumes at the confirmation round. */
export function lastReviewForPlanning<T>(
  priorRounds: number,
  current: T | null | undefined,
  history: readonly T[] | undefined,
): T | null {
  if ((priorRounds ?? 0) <= 0) return null;
  if (current !== null && current !== undefined) return current;
  const list = history ?? [];
  return list.length > 0 ? list[list.length - 1] : null;
}

export function retryReviewBudget(args: {
  lastError: string | null | undefined;
  priorRounds: number;
  roundCap: number;
  lastReview: ReviewScopeMeta | null | undefined;
}): { localized: boolean; reviewRounds: number } {
  const cap = Math.max(1, Math.min(4, Math.floor(args.roundCap)));
  const capError = /^Review round cap reached\b/i.test((args.lastError ?? "").trim());
  const last = args.lastReview;
  const blocking = last?.verdict === "fixed" && (last.lenses ?? []).some((lens) => (lens.blocking ?? 0) > 0);
  if (!capError || !blocking || args.priorRounds < cap) {
    return { localized: false, reviewRounds: 0 };
  }
  return { localized: true, reviewRounds: cap };
}

/** Runner/infrastructure messages that a worker cannot fix; keep them on the board, not in worker feedback. */
export function isRunnerInfraFailure(error: string | null | undefined): boolean {
  const text = (error ?? "").trim();
  if (text === "") return false;
  return /^(?:Verification environment error|Review round cap reached|Review tree changed after a passed verdict|Review handoff restarted too many times|Autonomy auto requires a command for every criterion|Could not (?:prepare|send|spawn|resume) (?:the review handoff|a fresh review worker|worker thread|the retry prompt))\b/i.test(
    text,
  );
}

export function workerFeedbackError(error: string | null | undefined): string | null {
  if (error === null || error === undefined || error.trim() === "") return null;
  return isRunnerInfraFailure(error) ? null : error;
}
