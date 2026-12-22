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
  let group = groups.find((item) => String(item.name ?? item.id).toLowerCase() === groupName.toLowerCase());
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
      deps: card.deps.map((dep) => ids[dep] as string),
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

/** Run card status → Kanvas state projection (Kanvas has no blocked state). */
export function kanvasStateForCard(status: string, leaf: boolean): "todo" | "doing" | "review" | "done" {
  switch (status) {
    case "running":
    case "awaiting_review":
      return status === "awaiting_review" ? "review" : "doing";
    case "green":
      return leaf ? "review" : "done";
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
