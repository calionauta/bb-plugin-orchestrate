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
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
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
import { EXT_BY_TYPE, FILE_REF, TYPE_BY_EXT, boardTasks, kanvasReadyTasks, kanvasUnmetDeps, parseBoard } from "./lib/kanvas.ts";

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
});

// ---- plan review ---------------------------------------------------------
const annotationSchema = z.object({
  quote: z.string().trim().min(1).max(1000),
  note: z.string().trim().min(1).max(1000),
});

const reviewSchema = z
  .object({
    verdict: z.enum(["approved", "changes_requested"]),
    annotations: z.array(annotationSchema).max(30).default([]),
    comment: z.string().trim().max(4000).optional(),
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

  const settings = bb.settings.define({
    watchdogEnabled: {
      type: "boolean",
      label: "Watchdog enabled",
      description:
        "Resume a watched thread whose turn ended with no assistant output (thinking-only stop).",
      default: true,
    },
    maxResumeAttempts: {
      type: "number",
      label: "Max resume attempts per thread",
      description: "How many times the watchdog nudges the same thread before giving up.",
      default: 2,
    },
    resumePrompt: {
      type: "string",
      label: "Resume prompt",
      description: "Message sent when a watched thread ends a turn with no output.",
      experimental_multiline: true,
      default:
        "Your last turn ended with no output (no text and no tool call). Continue the task from where you stopped; if it is finished, report the result and the evidence.",
    },
    kanvasBoardPath: {
      type: "string",
      label: "Kanvas board folder override",
      description:
        "Optional folder holding kanvas.json. Leave empty to use kanvas.json at the selected project's default source folder.",
      default: "",
    },
  });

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
      .map((annotation, index) => `${index + 1}. "${annotation.quote}" -> ${annotation.note}`)
      .join("\n");

  // ---- Kanvas board -------------------------------------------------------
  type BoardLocation = { hostId: string | undefined; rootPath: string; path: string };

  async function boardLocation(projectId: string): Promise<BoardLocation> {
    const override = (await settings.get()).kanvasBoardPath.trim();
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
      const message = errorText(error);
      if (/does not exist|ENOENT|404/i.test(message)) {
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
    const cfg = await settings.get();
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
  }): Promise<SpawnResult> {
    const role = roleForSpawn(args.roleName, args.stage);
    const prompt =
      role.instructions !== "" ? `${role.instructions}\n\n${args.prompt}` : args.prompt;
    const { providerId, model, reasoningLevel } = await resolveRoleTuple(
      role,
      args.parentThreadId,
    );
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
    // Register synchronously, before any await: the child's turn may settle
    // before our next line resumes.
    registerWatch(threadId, role.name, args.parentThreadId, args.title ?? null);
    await enqueue(persistWatchState);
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
    roles_list: async () => ({ roles: await readRoles() }),
    roles_save: async ({ roles: next }) => ({ roles: await saveRoles(next) }),
    roles_defaults: () => defaultTuple(),
    stages_list: async () => ({ bindings: listStageBindings() }),
    stages_save: async ({ bindings }) => ({ bindings: await saveStageBindings(bindings) }),
    watch_list: async () => {
      const cfg = await settings.get();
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
      const cfg = await settings.get();
      return {
        watchdogEnabled: cfg.watchdogEnabled,
        maxResumeAttempts: maxAttemptsOf(cfg.maxResumeAttempts),
      };
    },
    watch_clear: async () => {
      return enqueue(async () => {
        const cleared = Object.keys(watched).length + Object.keys(orchestrators).length;
        watched = {};
        orchestrators = {};
        await persistWatchState();
        return { cleared };
      });
    },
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
    kanvas_init: async ({ projectId }) => {
      const location = await boardLocation(projectId);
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
    },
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
      const prompt = [
        `You are running the Kanvas card ${task.id} — ${task.title}. Work on this card only; do not start other cards.`,
        `Board: ${location.path}`,
        `Start it before anything else: ${kanvas} start ${task.id}`,
        `Read its description and every note: ${kanvas} show ${task.id}`,
        `If ${script} does not exist, use python3 ${join(location.rootPath, "kanvas.py")} with the same arguments.`,
        `The card description is the spec: make its stated acceptance check pass, rerun the checks of existing finished work so it cannot break, and never edit tests to make them pass.`,
        `If the card contradicts existing work or cannot be done honestly, do not fake it: record the conflict and options with ${kanvas} note ${task.id} "...", ask the human ${kanvas} ask ${task.id} "...", and pause it with ${kanvas} pause ${task.id}.`,
        `When done: ${kanvas} finish ${task.id} -m "<what changed, how you verified it, what the human should check>"`,
      ].join("\n");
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
      summary: "Roles, stage bindings, watchdog, plan review form and Kanvas board",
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
            const projectId = context.projectId ?? input.options.project;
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

    let changed = false;
    // Reconcile once: dropped threads can't ever settle again.
    for (const threadId of Object.keys(watched)) {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        const status = (thread as { status?: string }).status;
        if (status === "archived") {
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
  } catch (error) {
    bb.log.warn(
      `startup state load failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
