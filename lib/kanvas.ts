// Pure Kanvas board helpers shared by the server routes and the tests.

export type KanvasTask = {
  id: string;
  title: string;
  state: string;
  group?: string;
  kind?: string;
  desc?: string;
  deps: string[];
};

export const FILE_REF = /^kanvas-files\/[0-9a-f]{16}\.(png|jpg|gif|webp)$/;
export const EXT_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
export const TYPE_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function isBoard(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const board = value as Record<string, unknown>;
  return Array.isArray(board.tasks) && Array.isArray(board.groups);
}

export function parseBoard(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`kanvas.json is not valid JSON: ${errorText(error)}`);
  }
  if (!isBoard(parsed)) {
    throw new Error("kanvas.json does not look like a Kanvas board (expected tasks and groups arrays).");
  }
  return parsed;
}

export function boardTasks(board: Record<string, unknown>): KanvasTask[] {
  const raw = board.tasks;
  if (!Array.isArray(raw)) return [];
  const tasks: KanvasTask[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const task = item as Record<string, unknown>;
    if (typeof task.id !== "string" || typeof task.title !== "string") continue;
    tasks.push({
      id: task.id,
      title: task.title,
      state: typeof task.state === "string" ? task.state : "unknown",
      ...(typeof task.group === "string" ? { group: task.group } : {}),
      ...(typeof task.kind === "string" && task.kind.trim() !== "" ? { kind: task.kind.trim() } : {}),
      ...(typeof task.desc === "string" && task.desc !== "" ? { desc: task.desc } : {}),
      deps: Array.isArray(task.deps) ? task.deps.filter((dep): dep is string => typeof dep === "string") : [],
    });
  }
  return tasks;
}

/** Dependency IDs of a task that are missing or not done yet (Kanvas treats such a todo card as blocked). */
export function kanvasUnmetDeps(board: Record<string, unknown>, task: KanvasTask): string[] {
  const byId = new Map(boardTasks(board).map((item) => [item.id.toUpperCase(), item]));
  return task.deps.filter((dep) => byId.get(dep.toUpperCase())?.state !== "done");
}

/** Best-effort timestamp of when a card started waiting for human attention (at/started/notes). */
export function kanvasTaskWaitingSince(board: Record<string, unknown>, taskId: string): number | null {
  const raw = board.tasks;
  if (!Array.isArray(raw)) return null;
  const wanted = taskId.toUpperCase();
  const task = raw.find((item): item is Record<string, unknown> => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    return typeof record.id === "string" && record.id.toUpperCase() === wanted;
  });
  if (task === undefined) return null;
  const parse = (value: unknown): number | null => {
    if (typeof value !== "string") return null;
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : null;
  };
  const times: number[] = [];
  const at = parse(task.at);
  if (at !== null) times.push(at);
  const started = task.started;
  if (typeof started === "object" && started !== null && !Array.isArray(started)) {
    const startedAt = parse((started as Record<string, unknown>).at);
    if (startedAt !== null) times.push(startedAt);
  }
  if (Array.isArray(task.notes)) {
    for (const note of task.notes) {
      if (typeof note !== "object" || note === null || Array.isArray(note)) continue;
      const noteAt = parse((note as Record<string, unknown>).at);
      if (noteAt !== null) times.push(noteAt);
    }
  }
  if (times.length === 0) return null;
  const state = typeof task.state === "string" ? task.state : "";
  return state === "proposed" ? Math.min(...times) : Math.max(...times);
}

/** Worker thread recorded on a Kanvas card's `started` claim, when the card was spawned by Orchestrate. */
export function kanvasTaskWorkerThread(board: Record<string, unknown>, taskId: string): string | null {
  const raw = board.tasks;
  if (!Array.isArray(raw)) return null;
  const wanted = taskId.toUpperCase();
  const task = raw.find((item): item is Record<string, unknown> => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    return typeof record.id === "string" && record.id.toUpperCase() === wanted;
  });
  if (task === undefined) return null;
  const started = task.started;
  if (typeof started !== "object" || started === null || Array.isArray(started)) return null;
  const threadId = (started as Record<string, unknown>).threadId;
  return typeof threadId === "string" && threadId.trim() !== "" ? threadId.trim() : null;
}

/** Whether a doing card's last note is an unanswered worker question (`Question:` from Kanvas). */
export function kanvasTaskOpenQuestion(task: Record<string, unknown>): boolean {
  if (task.state !== "doing" || !Array.isArray(task.notes)) return false;
  const last = task.notes[task.notes.length - 1];
  if (typeof last !== "object" || last === null || Array.isArray(last)) return false;
  const note = last as Record<string, unknown>;
  return note.by !== "human" && typeof note.text === "string" && note.text.startsWith("Question:");
}

/** Todo cards that can be started now: every dependency is done. */
export function kanvasReadyTasks(board: Record<string, unknown>): KanvasTask[] {
  return boardTasks(board).filter(
    (task) => task.state === "todo" && kanvasUnmetDeps(board, task).length === 0,
  );
}

// ---- board writer helpers (pure serialization/materialization) -----------

export type MaterializeCard = {
  key: string;
  title: string;
  desc: string;
  deps: string[];
  /** Existing board card ids this card waits for (not keys of the batch). */
  depIds?: string[];
  kind?: string;
};

export type MaterializedCards = { prefix: string; ids: Record<string, string> };

export function suggestGroupPrefix(groupName: string, taken: string[]): string {
  const used = new Set(taken.map((id) => id.toUpperCase()));
  const meaningful = groupName.replace(/^(Goal|Run):\s*/i, "");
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

/** Materialize approved cards into a board as todo cards; mutates `board`. */
export function materializeCards(
  board: Record<string, unknown>,
  args: {
    groupName: string;
    cards: MaterializeCard[];
    now?: string;
    yoloLeaves?: boolean;
    state?: "todo" | "proposed";
    by?: "agent" | "human";
  },
): MaterializedCards {
  if (!Array.isArray(board.groups)) board.groups = [];
  if (!Array.isArray(board.tasks)) board.tasks = [];
  const groups = board.groups as Array<{ id: string; name?: string }>;
  const tasks = board.tasks as Array<Record<string, unknown>>;
  const groupName = args.groupName;
  let group = groups.find(
    (item) => normalizeRunGroupName(String(item.name ?? item.id)) === normalizeRunGroupName(groupName),
  );
  if (group === undefined) {
    const prefix = suggestGroupPrefix(groupName, groups.map((item) => item.id));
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
  const ids: Record<string, string> = {};
  args.cards.forEach((card, index) => {
    ids[card.key] = `${prefix}-${String(highestExisting + index + 1).padStart(2, "0")}`;
  });
  const depended = new Set(args.cards.flatMap((card) => card.deps));
  const now = args.now ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const state = args.state ?? "todo";
  for (const card of args.cards) {
    const id = ids[card.key] as string;
    const leaf = !depended.has(card.key);
    const task: Record<string, unknown> = {
      id,
      title: card.title,
      state,
      group: prefix,
      deps: [...card.deps.map((dep) => ids[dep] as string), ...(card.depIds ?? [])],
      ...(args.yoloLeaves === true && leaf && state === "todo" ? { yolo: true } : {}),
      at: now,
      by: args.by ?? "human",
      desc: card.desc,
      notes: [],
      ...(card.kind !== undefined && card.kind.trim() !== "" ? { kind: card.kind.trim() } : {}),
    };
    tasks.push(task);
  }
  return { prefix, ids };
}

export type KanvasChainCard = {
  id: string;
  title: string;
  desc: string;
  group: string | null;
  deps: string[];
  chainDeps: string[];
  state: string;
};

export type KanvasChainIssue = { code: string; message: string };

export type KanvasChainPlan = {
  ok: boolean;
  roots: string[];
  cards: KanvasChainCard[];
  skippedDone: string[];
  issues: KanvasChainIssue[];
};

/**
 * A chain is a root card plus its transitive dependents on the same board. Plan it without
 * mutating anything: root cards must be ready todo cards, chain cards must be todo, every other
 * dependency must already be done, and done dependents are skipped (but still traversed) so
 * adopting a chain never re-runs finished work or duplicates cards.
 */
export function planKanvasChain(
  board: Record<string, unknown>,
  rootIds: string[],
  opts: { maxCards?: number; activeCardIds?: Iterable<string> } = {},
): KanvasChainPlan {
  const maxCards = opts.maxCards ?? 40;
  const activeCardIds = new Set(
    Array.from(opts.activeCardIds ?? [], (id) => String(id).trim().toUpperCase()),
  );
  const tasks = Array.isArray(board.tasks) ? (board.tasks as Array<Record<string, unknown>>) : [];
  const make = (task: Record<string, unknown>): { id: string; state: string; deps: string[] } => ({
    id: String(task.id ?? ""),
    state: String(task.state ?? ""),
    deps: Array.isArray(task.deps) ? task.deps.map((dep) => String(dep)) : [],
  });
  const byUpper = new Map<string, Record<string, unknown>>();
  for (const task of tasks) byUpper.set(String(task.id ?? "").toUpperCase(), task);
  const issues: KanvasChainIssue[] = [];
  const seenIssue = new Set<string>();
  const issue = (code: string, message: string): void => {
    const key = `${code}\n${message}`;
    if (seenIssue.has(key)) return;
    seenIssue.add(key);
    issues.push({ code, message });
  };
  const startedOn = (task: Record<string, unknown>): boolean =>
    (task.started !== undefined && task.started !== null && typeof task.started === "object") ||
    activeCardIds.has(String(task.id ?? "").trim().toUpperCase());

  const roots: string[] = [];
  const rootSeen = new Set<string>();
  for (const raw of rootIds) {
    const wanted = raw.trim().toUpperCase();
    if (wanted === "" || rootSeen.has(wanted)) continue;
    rootSeen.add(wanted);
    const task = byUpper.get(wanted);
    if (task === undefined) {
      issue("card_not_found", `Kanvas card ${raw.trim()} was not found on this board.`);
      continue;
    }
    const { id, state, deps } = make(task);
    roots.push(id);
    if (state !== "todo") {
      issue("card_not_ready", `Kanvas card ${id} is ${state || "unknown"}; only todo cards can be adopted as roots.`);
      continue;
    }
    if (startedOn(task)) {
      issue(
        "card_active_worker",
        `Kanvas card ${id} has an active card worker (started); wait for it or stop it before adopting the chain.`,
      );
    }
    const unmet = deps.filter((dep) => byUpper.get(dep.toUpperCase())?.state !== "done");
    if (unmet.length > 0) {
      issue(
        "root_unmet_deps",
        `Kanvas card ${id} is not ready: unmet dependencies ${unmet.join(", ")}.`,
      );
    }
  }
  if (rootIds.filter((id) => id.trim() !== "").length === 0) {
    issue("no_roots", "Select at least one ready root card.");
  }
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    const { id, deps } = make(task);
    for (const dep of deps) {
      const list = dependents.get(dep.toUpperCase()) ?? [];
      list.push(id);
      dependents.set(dep.toUpperCase(), list);
    }
  }
  const inChain = new Map<string, Record<string, unknown>>();
  const skippedDone: string[] = [];
  const visited = new Set<string>();
  const queue = roots.map((id) => id.toUpperCase());
  for (const root of roots) {
    const task = byUpper.get(root.toUpperCase());
    if (task !== undefined && task.state === "todo") inChain.set(root.toUpperCase(), task);
  }
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const dependentId of dependents.get(current) ?? []) {
      const upper = dependentId.toUpperCase();
      const task = byUpper.get(upper);
      if (task === undefined) continue;
      const { id, state } = make(task);
      if (state === "done") {
        if (!skippedDone.includes(id)) skippedDone.push(id);
        queue.push(upper);
        continue;
      }
      if (state === "todo") {
        if (!inChain.has(upper)) inChain.set(upper, task);
        queue.push(upper);
        continue;
      }
      issue(
        "dependent_not_ready",
        `Kanvas card ${id} is ${state || "unknown"} and depends on the chain; finish or stop it before adopting (only todo/done dependents can join a chain).`,
      );
      queue.push(upper);
    }
  }

  const chainById = new Map<string, KanvasChainCard>();
  for (const [upper, task] of inChain) {
    const { id, state, deps } = make(task);
    if (startedOn(task)) {
      issue(
        "card_active_worker",
        `Kanvas card ${id} has an active card worker (started); wait for it or stop it before adopting the chain.`,
      );
    }
    const chainDeps: string[] = [];
    for (const dep of deps) {
      const depUpper = dep.toUpperCase();
      const depTask = byUpper.get(depUpper);
      if (inChain.has(depUpper)) {
        chainDeps.push(String(depTask?.id ?? dep));
        continue;
      }
      if (depTask === undefined) {
        issue("external_dep_missing", `Kanvas card ${id} depends on missing card ${dep}; fix the board before adopting.`);
      } else if (depTask.state !== "done") {
        issue(
          "external_dep_unmet",
          `Kanvas card ${id} depends on ${String(depTask.id)} (${String(depTask.state ?? "unknown")}), which is outside the chain and not done.`,
        );
      }
    }
    chainById.set(upper, {
      id,
      title: String(task.title ?? ""),
      desc: String(task.desc ?? ""),
      group: task.group === undefined || task.group === null || task.group === "" ? null : String(task.group),
      deps,
      chainDeps,
      state,
    });
  }
  if (chainById.size > maxCards) {
    issue("chain_too_large", `The chain has ${chainById.size} cards; a Goal supports at most ${maxCards} cards.`);
  }

  // Topological order (dependencies first) so plan task order matches the board dependency order.
  const ordered: KanvasChainCard[] = [];
  const color = new Map<string, 1 | 2>();
  const cycle: string[] = [];
  const visit = (upper: string, trail: string[]): void => {
    const state = color.get(upper);
    if (state === 2) return;
    if (state === 1) {
      if (cycle.length === 0) cycle.push(...trail, upper);
      return;
    }
    color.set(upper, 1);
    const card = chainById.get(upper);
    if (card !== undefined) {
      for (const dep of card.chainDeps) visit(dep.toUpperCase(), [...trail, upper]);
      ordered.push(card);
    }
    color.set(upper, 2);
  };
  for (const upper of chainById.keys()) visit(upper, []);
  if (cycle.length > 0) {
    issue(
      "dependency_cycle",
      `Dependency cycle among chain cards: ${cycle.map((upper) => chainById.get(upper)?.id ?? upper).join(" -> ")}.`,
    );
  }

  return { ok: issues.length === 0, roots, cards: ordered, skippedDone, issues };
}

/** Run card status → Kanvas state projection (Kanvas has no blocked state). */
export function kanvasStateForCard(status: string): "todo" | "doing" | "review" | "done" {
  switch (status) {
    case "running":
      return "doing";
    case "awaiting_review":
      return "review";
    case "green":
      return "done";
    default:
      return "todo";
  }
}

export function addBoardTaskNote(
  task: Record<string, unknown>,
  text: string,
  by: "agent" | "human" = "agent",
): void {
  const notes = Array.isArray(task.notes) ? (task.notes as Array<Record<string, unknown>>) : [];
  notes.push({ at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), by, text });
  task.notes = notes;
}

/** Append a state transition to the task's audit history (who, when, and the thread when known). */
export function recordBoardTaskMove(
  task: Record<string, unknown>,
  from: string,
  to: string,
  by: "agent" | "human",
  thread?: string,
): void {
  if (from === "" || from === to) return;
  const history = Array.isArray(task.history) ? (task.history as Array<Record<string, unknown>>) : [];
  const entry: Record<string, unknown> = {
    at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    by,
    from,
    to,
  };
  if (thread !== undefined && thread !== "") entry.thread = thread;
  history.push(entry);
  task.history = history;
}

/** Match legacy "Goal: <objective>" / "Run: <objective>" group names with the neutral ones. */
export function normalizeRunGroupName(name: string): string {
  return name.replace(/^(Goal|Run):\s*/i, "").trim().toLowerCase();
}

export function isLegacyRunGroupName(name: string): boolean {
  return /^(Goal|Run):\s/i.test(name);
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
      ["id", "title", "state", "group", "deps", "yolo", "at", "by", "desc", "notes", "started", "yolo_before", "history"],
      ["id", "title", "state"],
    );
    if (Array.isArray(ordered.notes)) {
      ordered.notes = (ordered.notes as Array<Record<string, unknown>>).map((note) =>
        orderedObject(note, ["at", "by", "edited", "text"], ["at", "by", "text"]),
      );
    }
    if (Array.isArray(ordered.history)) {
      ordered.history = (ordered.history as Array<Record<string, unknown>>).map((entry) =>
        orderedObject(entry, ["at", "by", "from", "to", "thread"], ["at", "by", "from", "to"]),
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
