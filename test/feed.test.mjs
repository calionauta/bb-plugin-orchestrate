import test from "node:test";
import assert from "node:assert/strict";
import {
  FEED_CHANGE_LABELS,
  FEED_SENTENCE_MAX,
  aggregateFeedType,
  countFeedTypes,
  feedDayKey,
  feedEntryId,
  feedGoalEntryId,
  feedImageType,
  feedSeenKey,
  feedSentenceFromMessage,
  filterFeedEntries,
  groupFeedByDay,
  latestFeedAt,
  normalizeFeedScreenshot,
  normalizeFeedSentence,
  splitFeedSinceLastLook,
  summarizeFeedSentences,
  summarizeGoalFeedEntries,
} from "../lib/feed.ts";

test("feed sentence is one collapsed line cut to the feed length", () => {
  assert.equal(normalizeFeedSentence("  Adds a feed tab\n  for the project. "), "Adds a feed tab for the project.");
  assert.equal(normalizeFeedSentence("x".repeat(FEED_SENTENCE_MAX + 20)).length, FEED_SENTENCE_MAX);
  assert.equal(feedSentenceFromMessage("\n\n  First real line  \nsecond"), "First real line");
});

test("feed screenshot paths stay inside the project and are images only", () => {
  assert.equal(normalizeFeedScreenshot("./screenshots/after.png"), "screenshots/after.png");
  assert.equal(normalizeFeedScreenshot("after.webp"), "after.webp");
  assert.equal(normalizeFeedScreenshot("/etc/passwd.png"), null);
  assert.equal(normalizeFeedScreenshot("../shot.png"), null);
  assert.equal(normalizeFeedScreenshot("shots/../../shot.png"), null);
  assert.equal(normalizeFeedScreenshot("shots/a\\b.png"), null);
  assert.equal(normalizeFeedScreenshot("shots/notes.txt"), null);
  assert.equal(normalizeFeedScreenshot(""), null);
});

test("feed image sniffing accepts PNG, JPEG, GIF and WebP only", () => {
  assert.equal(feedImageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), "image/png");
  assert.equal(feedImageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(feedImageType(Buffer.from("GIF89a")), "image/gif");
  assert.equal(feedImageType(Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ")), "image/webp");
  assert.equal(feedImageType(Buffer.from("<svg xmlns=...>")), null);
  assert.equal(feedEntryId("goal1", "a"), "goal1:a");
});

test("feed chips filter by change type and count each type", () => {
  const entries = [
    { id: "a", type: "new" },
    { id: "b", type: "fix" },
    { id: "c", type: "routine" },
    { id: "d", type: "fix" },
  ];
  assert.deepEqual(countFeedTypes(entries), { new: 1, fix: 2, routine: 1 });
  assert.deepEqual(filterFeedEntries(entries, []).map((e) => e.id), ["a", "b", "c", "d"]);
  assert.deepEqual(filterFeedEntries(entries, ["fix"]).map((e) => e.id), ["b", "d"]);
  assert.deepEqual(filterFeedEntries(entries, ["new", "routine"]).map((e) => e.id), ["a", "c"]);
  assert.equal(FEED_CHANGE_LABELS.new, "New or changed");
});

test("feed splits at the last-looked marker and groups by local day", () => {
  const now = new Date(2026, 11, 25, 15, 0, 0).getTime();
  const earlierToday = new Date(2026, 11, 25, 9, 0, 0).getTime();
  const yesterday = new Date(2026, 11, 24, 22, 0, 0).getTime();
  const older = new Date(2026, 11, 20, 8, 0, 0).getTime();
  const entries = [
    { id: "fresh", at: now - 60_000 },
    { id: "today", at: earlierToday },
    { id: "yesterday", at: yesterday },
    { id: "older", at: older },
  ];
  const { fresh, earlier } = splitFeedSinceLastLook(entries, earlierToday);
  assert.deepEqual(fresh.map((e) => e.id), ["fresh"]);
  assert.deepEqual(earlier.map((e) => e.id), ["today", "yesterday", "older"]);
  assert.deepEqual(splitFeedSinceLastLook(entries, null), { fresh: [], earlier: entries });
  assert.equal(latestFeedAt(entries), now - 60_000);
  assert.equal(latestFeedAt([]), null);

  const groups = groupFeedByDay(entries, now);
  assert.deepEqual(groups.map((g) => g.label), ["Today", "Yesterday", groups[2].label]);
  assert.deepEqual(groups.map((g) => g.entries.map((e) => e.id)), [
    ["fresh", "today"],
    ["yesterday"],
    ["older"],
  ]);
  assert.equal(feedDayKey(earlierToday), "2026-12-25");
  assert.equal(feedSeenKey("p1"), "orchestrate:feed-seen:p1");
});

test("goal rows summarize every finished card of one Goal and keep standalone cards separate", () => {
  assert.equal(feedGoalEntryId("goal1"), "goal1:__goal__");
  assert.equal(
    aggregateFeedType([{ type: "new" }, { type: "fix" }, { type: "fix" }]),
    "fix",
  );
  assert.equal(aggregateFeedType([{ type: "routine" }, { type: "new" }]), "new");
  assert.equal(summarizeFeedSentences(["Only this card."]), "Only this card.");
  assert.equal(summarizeFeedSentences(["First.", "First."]), "First.");

  const base = {
    projectId: "p1",
    runId: "goal1",
    runLabel: "Goal",
    runTitle: "Ship the feed change",
    threadId: null,
    hasScreenshot: false,
  };
  const card = (overrides) => ({
    ...base,
    id: "goal1:a",
    at: 100,
    cardId: "A",
    cardTitle: "Card A",
    sentence: "First card done.",
    type: "new",
    ...overrides,
  });
  const summary = summarizeGoalFeedEntries(
    [
      card({ id: "goal1:b", at: 300, cardId: "B", cardTitle: "Card B", sentence: "Second card done.", type: "fix" }),
      card({ id: "goal1:a", at: 100, hasScreenshot: true }),
    ],
    "Ship the feed change",
  );
  assert.equal(summary?.id, "goal1:__goal__");
  assert.equal(summary?.kind, "goal");
  assert.equal(summary?.cardTitle, "Ship the feed change");
  assert.equal(summary?.at, 300);
  assert.equal(summary?.cardCount, 2);
  assert.equal(summary?.type, "new");
  assert.equal(summary?.sentence, "2 cards — First card done.; Second card done.");
  assert.equal(summary?.hasScreenshot, true);
  assert.equal(summary?.screenshotId, "goal1:a");
  assert.equal(summary?.threadId, null);

  const truncated = summarizeFeedSentences(["A".repeat(150), "B".repeat(150)]);
  assert.equal(truncated.length <= FEED_SENTENCE_MAX, true);
  assert.equal(truncated.endsWith("…"), true);

  const single = summarizeGoalFeedEntries([card({})], "Only goal");
  assert.equal(single?.sentence, "First card done.");
  assert.equal(single?.cardCount, 1);
});
