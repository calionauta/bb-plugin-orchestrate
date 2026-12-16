// Pure Kanvas board helpers shared by the server routes and the tests.

export type KanvasTask = { id: string; title: string; state: string; group?: string; deps: string[] };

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

/** Todo cards that can be started now: every dependency is done. */
export function kanvasReadyTasks(board: Record<string, unknown>): KanvasTask[] {
  return boardTasks(board).filter(
    (task) => task.state === "todo" && kanvasUnmetDeps(board, task).length === 0,
  );
}
