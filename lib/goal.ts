// Pure goal helpers shared by the Orchestrate goal runner, RPCs, CLI and tests.

export type GoalStatus =
  | "planning"
  | "awaiting_approval"
  | "running"
  | "paused"
  | "blocked"
  | "complete"
  | "failed"
  | "cancelled";

export type GoalCardStatus = "pending" | "running" | "green" | "blocked";

export type GoalCardSpec = {
  key: string;
  title: string;
  desc: string;
  deps: string[];
  doneWhen: string;
};

export type GoalPacket = {
  notes: string;
  cards: GoalCardSpec[];
  protectedPaths: string[];
  verifyDone: string[];
};

export type GoalCardState = GoalCardSpec & {
  id: string;
  status: GoalCardStatus;
  attempts: number;
  threadId: string | null;
  lastError: string | null;
  evidence: string | null;
};

export type GoalProtectedFile = {
  path: string;
  sha256: string | null;
  content: string | null;
  contentEncoding: "utf8" | "base64" | null;
};

export type GoalLocation = {
  hostId: string | null;
  rootPath: string;
  path: string;
};

export type GoalRecord = {
  id: string;
  projectId: string;
  location: GoalLocation;
  objective: string;
  doneWhen: string;
  limits: string;
  definitionOfDone: string;
  status: GoalStatus;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  originThreadId: string | null;
  plannerThreadId: string | null;
  plannerFeedback: string | null;
  packet: GoalPacket | null;
  planMarkdown: string | null;
  cards: GoalCardState[];
  protectedFiles: GoalProtectedFile[];
  finalChecks: string[];
  currentWorkerThreadId: string | null;
};

export type GoalCardView = {
  key: string;
  id: string;
  title: string;
  status: GoalCardStatus;
  attempts: number;
  lastError: string | null;
};

export type GoalView = {
  id: string;
  projectId: string;
  objective: string;
  doneWhen: string;
  limits: string;
  definitionOfDone: string;
  status: GoalStatus;
  error: string | null;
  planMarkdown: string | null;
  progress: { total: number; pending: number; running: number; green: number; blocked: number };
  cards: GoalCardView[];
  plannerThreadId: string | null;
  createdAt: number;
  updatedAt: number;
};

export const TRAILING_ISO = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, "Z");

const cleanLine = (value: string): string => value.replace(/\s+/g, " ").trim();

export function normalizeProtectedPath(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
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
    throw new Error(`protected path "${raw}" must be an explicit file, not a glob`);
  }
  return path;
}

/** Semantic validation: unique keys, known acyclic deps, normalized protected paths. */
export function normalizeGoalPacket(packet: GoalPacket): GoalPacket {
  const cards = packet.cards.map((card) => ({
    key: card.key.trim(),
    title: cleanLine(card.title),
    desc: card.desc.trim(),
    deps: card.deps.map((dep) => dep.trim()),
    doneWhen: card.doneWhen.trim(),
  }));
  if (cards.length === 0) throw new Error("the packet needs at least one card");
  if (cards.length > 40) throw new Error("the packet has more than 40 cards");
  const keys = new Set<string>();
  for (const card of cards) {
    if (keys.has(card.key)) throw new Error(`duplicate card key "${card.key}"`);
    keys.add(card.key);
    if (card.title === "") throw new Error(`card ${card.key} has no title`);
    if (card.desc === "") throw new Error(`card ${card.key} has no description`);
    if (card.doneWhen === "") throw new Error(`card ${card.key} has no Done when command`);
    if (new Set(card.deps).size !== card.deps.length) {
      throw new Error(`card ${card.key} repeats a dependency`);
    }
  }
  for (const card of cards) {
    for (const dep of card.deps) {
      if (dep === card.key) throw new Error(`card ${card.key} depends on itself`);
      if (!keys.has(dep)) throw new Error(`card ${card.key} depends on unknown card "${dep}"`);
    }
  }
  // Cycle detection with DFS colors.
  const byKey = new Map(cards.map((card) => [card.key, card]));
  const state = new Map<string, 1 | 2>();
  const visit = (key: string, trail: string[]): void => {
    const current = state.get(key);
    if (current === 2) return;
    if (current === 1) throw new Error(`dependency cycle: ${[...trail, key].join(" -> ")}`);
    state.set(key, 1);
    for (const dep of byKey.get(key)?.deps ?? []) visit(dep, [...trail, key]);
    state.set(key, 2);
  };
  for (const card of cards) visit(card.key, []);

  const protectedPaths: string[] = [];
  for (const raw of packet.protectedPaths) {
    const normalized = normalizeProtectedPath(raw);
    if (!protectedPaths.includes(normalized)) protectedPaths.push(normalized);
  }
  const verifyDone = packet.verifyDone.map((cmd) => cmd.trim()).filter((cmd) => cmd !== "");
  return { notes: packet.notes.trim(), cards, protectedPaths, verifyDone };
}

export function buildPlanMarkdown(args: {
  objective: string;
  doneWhen: string;
  limits: string;
  definitionOfDone?: string;
  packet: GoalPacket;
}): string {
  const { packet } = args;
  const lines: string[] = [`# Goal: ${cleanLine(args.objective)}`, ""];
  if (args.doneWhen !== "") lines.push(`**Final verification command:** \`${cleanLine(args.doneWhen)}\``, "");
  if (args.limits !== "") lines.push(`**Constraints / non-goals:** ${args.limits.trim()}`, "");
  if (packet.notes !== "") lines.push("**Planner notes:**", "", packet.notes, "");
  if (args.definitionOfDone?.trim()) {
    lines.push("## Definition of Done (shared baseline)", "", args.definitionOfDone.trim(), "");
  }

  lines.push(`## Acceptance criteria & cards (${packet.cards.length})`, "");
  packet.cards.forEach((card, index) => {
    const deps = card.deps.length === 0 ? "none" : card.deps.join(", ");
    lines.push(
      `### ${index + 1}. ${card.key}: ${card.title}`,
      "",
      card.desc,
      "",
      `- Depends on: ${deps}`,
      `- Done when: \`${card.doneWhen.replace(/`/g, "\\`")}\``,
      "",
    );
  });

  lines.push("## Dependency graph", "", "```mermaid", "flowchart TD");
  const safeLabel = (card: GoalCardSpec): string =>
    `${card.key}: ${card.title}`.replace(/["\n]/g, " ").slice(0, 48);
  for (const card of packet.cards) {
    lines.push(`  ${card.key}["${safeLabel(card)}"]`);
  }
  for (const card of packet.cards) {
    for (const dep of card.deps) lines.push(`  ${dep} --> ${card.key}`);
  }
  lines.push("```", "");

  if (packet.protectedPaths.length > 0) {
    lines.push("## Protected paths (workers must not edit)", "");
    for (const path of packet.protectedPaths) lines.push(`- \`${path}\``);
    lines.push("");
  }
  const finalChecks = finalChecksFor(args.doneWhen, packet);
  if (finalChecks.length > 0) {
    lines.push("## Final checks", "");
    for (const cmd of finalChecks) lines.push(`- \`${cmd.replace(/`/g, "\\`")}\``);
    lines.push("");
  }
  lines.push(
    "## How it runs",
    "",
    "Approving starts the goal runner: each ready card runs in a fresh worker thread, then the runner guards protected paths and runs the card's Done when command plus every already-green card's command. Two failed verifications block that card (the runner continues with independent cards), and verified cards call `kanvas` nothing themselves — the runner records evidence and moves the board card.",
    "",
  );
  return lines.join("\n");
}

export function finalChecksFor(doneWhen: string, packet: GoalPacket): string[] {
  const seen = new Set<string>();
  const checks: string[] = [];
  for (const cmd of [doneWhen.trim(), ...packet.verifyDone]) {
    if (cmd === "" || seen.has(cmd)) continue;
    seen.add(cmd);
    checks.push(cmd);
  }
  return checks;
}

export function suggestGoalPrefix(groupName: string, taken: string[]): string {
  const used = new Set(taken.map((id) => id.toUpperCase()));
  const meaningful = groupName.replace(/^Goal:\s*/i, "");
  const words = meaningful.toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  const candidates: string[] = [];
  if (words.length > 1) candidates.push(words.slice(0, 3).map((word) => word[0]).join(""));
  const first = words[0];
  if (first !== undefined) candidates.push(first.slice(0, 2), first.slice(0, 3));
  candidates.push("GO");
  for (const candidate of candidates) {
    if (!/^[A-Z][A-Z0-9]{0,5}$/.test(candidate)) continue;
    if (!used.has(candidate)) return candidate;
  }
  for (let n = 2; n < 100; n++) {
    const candidate = `G${n}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error("could not derive a free Kanvas group prefix");
}

/** Materialize packet cards into a Kanvas board object as approved todo cards. Mutates `board`. */
export function materializeGoalCards(
  board: Record<string, unknown>,
  args: { objective: string; packet: GoalPacket; now?: string },
): GoalCardState[] {
  if (!Array.isArray(board.groups)) board.groups = [];
  if (!Array.isArray(board.tasks)) board.tasks = [];
  const groups = board.groups as Array<{ id: string; name?: string }>;
  const tasks = board.tasks as Array<Record<string, unknown>>;
  const groupName = `Goal: ${cleanLine(args.objective).slice(0, 48)}`;
  let group = groups.find((item) => String(item.name ?? item.id).toLowerCase() === groupName.toLowerCase());
  if (group === undefined) {
    const prefix = suggestGoalPrefix(groupName, groups.map((item) => item.id));
    group = { id: prefix, name: groupName };
    groups.push(group);
  }
  const prefix = String(group.id);
  const highestExisting = tasks.reduce((highest, task) => {
    const match = /^[A-Za-z][A-Za-z0-9]*-(\d+)$/.exec(String(task.id ?? ""));
    if (match === null) return highest;
    const head = String(task.id).slice(0, String(task.id).lastIndexOf("-"));
    return head.toUpperCase() === prefix.toUpperCase() ? Math.max(highest, Number(match[1])) : highest;
  }, 0);
  const ids = new Map<string, string>();
  args.packet.cards.forEach((card, index) => {
    ids.set(card.key, `${prefix}-${String(highestExisting + index + 1).padStart(2, "0")}`);
  });
  const depended = new Set(args.packet.cards.flatMap((card) => card.deps));
  const now = args.now ?? TRAILING_ISO(new Date());
  const states: GoalCardState[] = [];
  for (const card of args.packet.cards) {
    const id = ids.get(card.key) as string;
    const leaf = !depended.has(card.key);
    const task: Record<string, unknown> = {
      id,
      title: card.title,
      state: "todo",
      group: prefix,
      deps: card.deps.map((dep) => ids.get(dep) as string),
      ...(leaf ? { yolo: true } : {}),
      at: now,
      by: "human",
      desc: `${card.desc}\n\nDone when: \`${card.doneWhen}\``,
      notes: [],
    };
    tasks.push(task);
    states.push({
      ...card,
      id,
      status: "pending",
      attempts: 0,
      threadId: null,
      lastError: null,
      evidence: null,
    });
  }
  return states;
}

export function goalCardIsLeaf(goal: GoalRecord, key: string): boolean {
  return !goal.cards.some((card) => card.deps.includes(key));
}

export function goalReadyCard(goal: GoalRecord): GoalCardState | null {
  const statusByKey = new Map(goal.cards.map((card) => [card.key, card.status]));
  return (
    goal.cards.find(
      (card) => card.status === "pending" && card.deps.every((dep) => statusByKey.get(dep) === "green"),
    ) ?? null
  );
}

export function goalNeedsFinalChecks(goal: GoalRecord): boolean {
  return goal.cards.length > 0 && goal.cards.every((card) => card.status === "green");
}

export function goalView(goal: GoalRecord): GoalView {
  const progress = { total: goal.cards.length, pending: 0, running: 0, green: 0, blocked: 0 };
  for (const card of goal.cards) progress[card.status] += 1;
  return {
    id: goal.id,
    projectId: goal.projectId,
    objective: goal.objective,
    doneWhen: goal.doneWhen,
    limits: goal.limits,
    definitionOfDone: goal.definitionOfDone,
    status: goal.status,
    error: goal.error,
    planMarkdown: goal.planMarkdown,
    progress,
    cards: goal.cards.map((card) => ({
      key: card.key,
      id: card.id,
      title: card.title,
      status: card.status,
      attempts: card.attempts,
      lastError: card.lastError,
    })),
    plannerThreadId: goal.plannerThreadId,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

export function goalSummary(goal: GoalRecord): string {
  const view = goalView(goal);
  const blocked = view.progress.blocked > 0 ? `, ${view.progress.blocked} blocked` : "";
  return `Goal "${cleanLine(goal.objective).slice(0, 80)}" — ${goal.status} (${view.progress.green}/${view.progress.total} verified${blocked})${goal.error ? `: ${goal.error}` : ""}`;
}

// Same canonical order and spacing as assets/kanvas.html `serialize` / kanvas.py `dumps`.
const STRING_ARRAY = /\[\n\s*("(?:[^"\\\n]|\\.)*"(?:,\n\s*"(?:[^"\\\n]|\\.)*")*)\n\s*\]/g;

function putKey(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function orderedObject(
  source: Record<string, unknown>,
  keys: string[],
  keep: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = source[key];
    const empty =
      value === null ||
      value === undefined ||
      value === "" ||
      (Array.isArray(value) && value.length === 0);
    if (keep.includes(key) || !empty) putKey(out, key, value === null || value === undefined ? "" : value);
  }
  for (const key of Object.keys(source)) {
    if (!keys.includes(key)) putKey(out, key, source[key]);
  }
  return out;
}

function canonicalBoard(board: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    kanvas: 1,
    title: typeof board.title === "string" ? board.title : "",
  };
  const groups = Array.isArray(board.groups) ? (board.groups as Array<Record<string, unknown>>) : [];
  out.groups = groups.map((group) => orderedObject(group, ["id", "name"], ["id", "name"]));
  const tasks = Array.isArray(board.tasks) ? (board.tasks as Array<Record<string, unknown>>) : [];
  out.tasks = tasks.map((task) => {
    const ordered = orderedObject(
      task,
      ["id", "title", "state", "group", "deps", "yolo", "at", "by", "desc", "notes", "started", "yolo_before"],
      ["id", "title", "state"],
    );
    if (Array.isArray(ordered.notes)) {
      ordered.notes = (ordered.notes as Array<Record<string, unknown>>).map((note) =>
        orderedObject(note, ["at", "by", "edited", "text"], ["at", "by", "text"]),
      );
    }
    return ordered;
  });
  for (const key of Object.keys(board)) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) putKey(out, key, board[key]);
  }
  return out;
}

export function serializeBoard(board: Record<string, unknown>): string {
  return (
    JSON.stringify(canonicalBoard(board), null, 2).replace(STRING_ARRAY, (_, items: string) =>
      `[${items.replace(/,\n\s*/g, ", ")}]`,
    ) + "\n"
  );
}

export function tailText(text: string, limit = 1200): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(trimmed.length - limit)}`;
}
