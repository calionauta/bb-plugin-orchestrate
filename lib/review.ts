// Pure review-efficiency helpers: bounded worktree digests, localized lenses,
// round caps, and configurable/adaptive reasoning levels.
import { createHash, randomBytes } from "node:crypto";

export type ReviewLens = string;
export type ReviewMode = "digest" | "full";

export type WorktreeSnapshot = {
  available: boolean;
  head: string;
  files: string[];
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
const SECTION_NAMES = ["HEAD", "HASH", "FILES", "DIFFSTAT", "DIFF", "UNTRACKED"] as const;
type SnapshotSection = (typeof SECTION_NAMES)[number];

const REASONING_LADDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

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
    `printf '%s\\n' '${marker("FILES")}'`,
    `(git diff --name-only HEAD 2>/dev/null; git ls-files --others --exclude-standard 2>/dev/null) | sort -u | head -80 | cut -c1-200`,
    `printf '%s\\n' '${marker("DIFFSTAT")}'`,
    `git diff --stat HEAD 2>/dev/null | tail -30 | cut -c1-240 || true`,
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
    FILES: [],
    DIFFSTAT: [],
    DIFF: [],
    UNTRACKED: [],
  };
  const markers = SECTION_NAMES.map((name) => ({ name, marker: marker(name) }));
  let current: SnapshotSection | null = null;
  for (const raw of body.split(/\r?\n/)) {
    const found = markers.find((candidate) => raw.trim() === candidate.marker);
    if (found !== undefined) {
      current = found.name;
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
  const diffStat = parts.DIFFSTAT.join("\n").trim();
  const diff = parts.DIFF.join("\n").trim();
  const untracked = parts.UNTRACKED.join("\n").trim();
  const canonical = [head, files.join("\n"), diffStat, diff, untracked].join("\0");
  return {
    available: head !== "" || fullHash !== "" || files.length > 0 || diff !== "",
    head,
    files,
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
}): string {
  const maxChars = args.maxChars ?? 16000;
  const lines: string[] = [];
  lines.push(`Tree: ${args.snapshot.treeHash}${args.snapshot.head === "" ? "" : ` (head ${args.snapshot.head.slice(0, 12)})`}`);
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
    lines.push("", `Diff stat:\n${args.snapshot.diffStat}`);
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
}): ReasoningPlan {
  const levels: Record<string, string> = {};
  const escalations: ReasoningPlan["escalations"] = [];
  const lensDefaults: Record<string, string> =
    args.round === 1
      ? { correctness: "high", standards: "medium", ui: "medium" }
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
    if (args.adaptive && args.lastReview !== null && (hasFinding || failedCommand)) {
      const priorSteps = prior.filter(
        (entry) => entry.stage !== "acceptance" && entry.lens === key,
      ).length;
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
  if (args.adaptive && args.lastReview?.acceptanceFailed === true) {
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
