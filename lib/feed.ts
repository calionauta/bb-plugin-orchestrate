// Pure feed-entry helpers shared by the Orchestrate server and tests.

export type FeedChangeType = "new" | "fix" | "routine";
export const FEED_CHANGE_TYPES: readonly FeedChangeType[] = ["new", "fix", "routine"];
export const FEED_SENTENCE_MAX = 200;
export const FEED_SCREENSHOT_MAX_BYTES = 10 * 1024 * 1024;

/** The finish-time note the worker agent writes: the sentence, the type it chose, an optional screenshot path. */
export type CardFeedDraft = {
  sentence: string;
  type: FeedChangeType;
  screenshot: string | null;
  at: number;
};

/** One entry as the feed route returns it. */
export type FeedEntryView = {
  id: string;
  projectId: string;
  at: number;
  cardId: string;
  cardTitle: string;
  runId: string;
  runLabel: string;
  sentence: string;
  type: FeedChangeType;
  threadId: string | null;
  hasScreenshot: boolean;
  /** "goal" on the aggregated row for one Goal/Run; "card" on a standalone Kanvas card run. */
  kind?: "goal" | "card";
  /** Goal/Run objective stored on newer card entries so the summary title survives archive. */
  runTitle?: string;
  cardCount?: number;
  /** Entry id whose stored image this row shows (a Goal row reuses its newest card screenshot). */
  screenshotId?: string | null;
};

export function feedEntryId(goalId: string, cardKey: string): string {
  return `${goalId}:${cardKey}`;
}

export function feedGoalEntryId(runId: string): string {
  return `${runId}:__goal__`;
}

/** The badge for a Goal row: its most common card type, ties favouring new, then fix. */
export function aggregateFeedType(entries: readonly { type: FeedChangeType }[]): FeedChangeType {
  const counts: Record<FeedChangeType, number> = { new: 0, fix: 0, routine: 0 };
  for (const entry of entries) counts[entry.type] += 1;
  let best: FeedChangeType = "new";
  for (const type of ["new", "fix", "routine"] as const) {
    if (counts[type] > counts[best]) best = type;
  }
  return best;
}

/** A Goal row's one-line summary: the lone card sentence, or every card sentence in order within the feed limit. */
export function summarizeFeedSentences(sentences: readonly string[]): string {
  const unique: string[] = [];
  for (const sentence of sentences) {
    const clean = normalizeFeedSentence(sentence);
    if (clean !== "" && !unique.includes(clean)) unique.push(clean);
  }
  if (unique.length === 0) return "";
  if (unique.length === 1) return unique[0];
  let text = `${unique.length} cards — `;
  for (let index = 0; index < unique.length; index += 1) {
    const part = unique[index];
    const separator = index === 0 ? "" : "; ";
    const room = FEED_SENTENCE_MAX - text.length - separator.length;
    if (room < 12) break;
    if (part.length <= room) {
      text += separator + part;
      continue;
    }
    text += `${separator}${part.slice(0, Math.max(0, room - 1)).trimEnd()}…`;
    return text;
  }
  return text.length < FEED_SENTENCE_MAX ? text : `${text.slice(0, FEED_SENTENCE_MAX - 1)}…`;
}

/** Collapses every finished card of one Goal/Run into the single Goal row the feed shows. */
export function summarizeGoalFeedEntries(
  entries: readonly FeedEntryView[],
  runTitle: string,
): FeedEntryView | null {
  if (entries.length === 0) return null;
  const ordered = [...entries].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const latest = ordered[ordered.length - 1];
  const withScreenshot = [...ordered].reverse().find((entry) => entry.hasScreenshot);
  const title = runTitle.trim() || latest.runTitle?.trim() || latest.cardTitle;
  return {
    id: feedGoalEntryId(latest.runId),
    projectId: latest.projectId,
    at: latest.at,
    cardId: latest.cardId,
    cardTitle: title,
    runId: latest.runId,
    runLabel: latest.runLabel,
    sentence: summarizeFeedSentences(ordered.map((entry) => entry.sentence)) || normalizeFeedSentence(title),
    type: aggregateFeedType(ordered),
    threadId: null,
    hasScreenshot: withScreenshot !== undefined,
    kind: "goal",
    cardCount: ordered.length,
    ...(withScreenshot === undefined ? {} : { screenshotId: withScreenshot.id }),
  };
}

export const FEED_CHANGE_LABELS: Record<FeedChangeType, string> = {
  new: "New or changed",
  fix: "Fix",
  routine: "Routine",
};

/** localStorage key holding when the human last opened a project's feed. */
export function feedSeenKey(projectId: string): string {
  return `orchestrate:feed-seen:${projectId}`;
}

/** Chips narrow the feed to the selected change types; no selection means everything. */
export function filterFeedEntries<T extends { type: FeedChangeType }>(
  entries: readonly T[],
  types: readonly FeedChangeType[],
): T[] {
  if (types.length === 0) return [...entries];
  return entries.filter((entry) => types.includes(entry.type));
}

export function countFeedTypes(
  entries: readonly { type: FeedChangeType }[],
): Record<FeedChangeType, number> {
  const counts: Record<FeedChangeType, number> = { new: 0, fix: 0, routine: 0 };
  for (const entry of entries) counts[entry.type] += 1;
  return counts;
}

/** Splits entries into the ones added after the stored marker and the rest. */
export function splitFeedSinceLastLook<T extends { at: number }>(
  entries: readonly T[],
  lastSeenAt: number | null,
): { fresh: T[]; earlier: T[] } {
  if (lastSeenAt === null) return { fresh: [], earlier: [...entries] };
  const fresh: T[] = [];
  const earlier: T[] = [];
  for (const entry of entries) (entry.at > lastSeenAt ? fresh : earlier).push(entry);
  return { fresh, earlier };
}

/** The newest entry time, stored as the next visit's "since you last looked" marker. */
export function latestFeedAt(entries: readonly { at: number }[]): number | null {
  let latest: number | null = null;
  for (const entry of entries) if (latest === null || entry.at > latest) latest = entry.at;
  return latest;
}

export type FeedDayGroup<T> = { key: string; label: string; entries: T[] };

export function feedDayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function feedDayLabel(at: number, now: number): string {
  const key = feedDayKey(at);
  if (key === feedDayKey(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === feedDayKey(yesterday.getTime())) return "Yesterday";
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Groups newest-first entries into consecutive local days. */
export function groupFeedByDay<T extends { at: number }>(
  entries: readonly T[],
  now: number = Date.now(),
): FeedDayGroup<T>[] {
  const groups: FeedDayGroup<T>[] = [];
  let current: FeedDayGroup<T> | null = null;
  for (const entry of entries) {
    const key = feedDayKey(entry.at);
    if (current === null || current.key !== key) {
      current = { key, label: feedDayLabel(entry.at, now), entries: [] };
      groups.push(current);
    }
    current.entries.push(entry);
  }
  return groups;
}

/** One plain line, whitespace collapsed, cut to the feed's length. */
export function normalizeFeedSentence(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, FEED_SENTENCE_MAX);
}

/** The first non-empty line of a worker's final message, as a fallback sentence. */
export function feedSentenceFromMessage(text: string): string {
  const line = text.split(/\r?\n/).map((item) => item.trim()).find((item) => item !== "") ?? "";
  return normalizeFeedSentence(line);
}

/** A repo-relative path inside the project, or null when it could escape the project or is not an image. */
export function normalizeFeedScreenshot(value: string): string | null {
  const path = value.trim().replace(/^\.\//, "");
  if (path === "" || path.startsWith("/") || path.includes("\\")) return null;
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  if (!/\.(png|jpe?g|gif|webp)$/i.test(path)) return null;
  return path;
}

/** The content type of PNG, JPEG, GIF or WebP bytes; null for anything else (SVG stays out: it can carry scripts). */
export function feedImageType(bytes: Uint8Array): string | null {
  const starts = (prefix: number[], offset = 0): boolean =>
    prefix.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || starts([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}
