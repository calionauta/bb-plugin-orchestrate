import test from "node:test";
import assert from "node:assert/strict";
import {
  ANCHOR_CONTEXT_MAX,
  ANCHOR_MAX_NOTE_LENGTH,
  ANCHOR_MAX_QUOTE_LENGTH,
  ANCHOR_MIN_QUOTE_LENGTH,
  ANNOTATION_FORM_LIMIT,
  ANNOTATION_SERVER_LIMIT,
  SEPARATOR_CHAR,
  anchorFor,
  findExactRange,
  flatten,
  rangeKey,
  resolve,
  upsertExactRange,
} from "../lib/plan-anchor.ts";

const textSegment = (text) => ({ kind: "text", text });
const separator = { kind: "separator" };

test("shared anchor bounds and limits are exported", () => {
  assert.equal(ANCHOR_MIN_QUOTE_LENGTH, 3);
  assert.equal(ANCHOR_MAX_QUOTE_LENGTH, 1000);
  assert.equal(ANCHOR_MAX_NOTE_LENGTH, 1000);
  assert.equal(ANCHOR_CONTEXT_MAX, 60);
  assert.equal(ANNOTATION_FORM_LIMIT, 20);
  assert.equal(ANNOTATION_SERVER_LIMIT, 30);
});

test("two identical quotes resolve to different occurrences", () => {
  const segments = [textSegment("Repeat this. Other. Repeat this.")];
  const flat = flatten(segments);
  assert.equal(flat.text.length, 32);
  assert.equal(flat.text.slice(0, 12), "Repeat this.");
  assert.equal(flat.text.slice(20, 32), "Repeat this.");

  const first = anchorFor(segments, [0, 12]);
  const second = anchorFor(segments, [20, 32]);
  assert.equal(first.quote, "Repeat this.");
  assert.equal(second.quote, "Repeat this.");
  assert.equal(first.occurrence, 0);
  assert.equal(second.occurrence, 1);

  assert.deepEqual(resolve(segments, first), [0, 12]);
  assert.deepEqual(resolve(segments, second), [20, 32]);
  assert.deepEqual(resolve(segments, { quote: "Repeat this.", occurrence: 0 }), [0, 12]);
  assert.deepEqual(resolve(segments, { quote: "Repeat this.", occurrence: 1 }), [20, 32]);
  assert.equal(resolve(segments, { quote: "Repeat this." }), null, "quote-only is ambiguous");
  assert.equal(resolve(segments, { quote: "Repeat this.", occurrence: 2 }), null);
});

test("unique quote without occurrence still resolves as a legacy fallback", () => {
  const segments = [textSegment("Only one needle here.")];
  assert.deepEqual(resolve(segments, { quote: "needle" }), [9, 15]);
});

test("a selection spanning adjacent text segments maps to one contiguous range and back", () => {
  const segments = [textSegment("Click "), textSegment("here now"), textSegment(" to continue")];
  const flat = flatten(segments);
  assert.equal(flat.text, "Click here now to continue");
  assert.deepEqual(flat.ranges, [
    { start: 0, end: 6 },
    { start: 6, end: 14 },
    { start: 14, end: 26 },
  ]);

  const anchor = anchorFor(segments, [6, 17]);
  assert.equal(anchor.quote, "here now to");
  assert.equal(anchor.start, 6);
  assert.equal(anchor.end, 17);
  assert.deepEqual(resolve(segments, anchor), [6, 17]);
  assert.deepEqual(resolve(segments, { quote: anchor.quote, occurrence: anchor.occurrence }), [6, 17]);
});

test("a cross-block selection stores the flattened span without inserting newlines", () => {
  const segments = [textSegment("End of first paragraph."), textSegment("Start of second paragraph.")];
  const flat = flatten(segments);
  assert.equal(flat.text, "End of first paragraph.Start of second paragraph.");

  const anchor = anchorFor(segments, [13, 28]);
  assert.equal(anchor.quote, "paragraph.Start");
  assert.equal(anchor.quote.includes("\n"), false);
  assert.equal(anchor.start, 13);
  assert.equal(anchor.end, 28);
  assert.deepEqual(resolve(segments, anchor), [13, 28]);
});

test("text after a Mermaid separator keeps a stable, distinct position", () => {
  const segments = [textSegment("Before diagram."), separator, textSegment("After diagram.")];
  const flat = flatten(segments);
  assert.equal(flat.text, `Before diagram.${SEPARATOR_CHAR}After diagram.`);
  assert.deepEqual(flat.ranges, [{ start: 0, end: 15 }, null, { start: 16, end: 30 }]);

  const before = anchorFor(segments, [0, 15]);
  const after = anchorFor(segments, [16, 30]);
  assert.equal(before.quote, "Before diagram.");
  assert.equal(after.quote, "After diagram.");
  assert.equal(after.start, 16);
  assert.deepEqual(resolve(segments, before), [0, 15]);
  assert.deepEqual(resolve(segments, after), [16, 30]);
});

test("identical quotes on either side of a Mermaid separator do not collide", () => {
  const segments = [textSegment("Repeat."), separator, textSegment("Repeat.")];
  const flat = flatten(segments);
  assert.equal(flat.text, `Repeat.${SEPARATOR_CHAR}Repeat.`);

  const left = anchorFor(segments, [0, 7]);
  const right = anchorFor(segments, [8, 15]);
  assert.equal(left.occurrence, 0);
  assert.equal(right.occurrence, 1);
  assert.deepEqual(resolve(segments, { quote: "Repeat.", occurrence: 0 }), [0, 7]);
  assert.deepEqual(resolve(segments, { quote: "Repeat.", occurrence: 1 }), [8, 15]);
});

test("edge whitespace trimming adjusts offsets and keeps inner whitespace", () => {
  const segments = [textSegment("  padded   quote  ")];
  const anchor = anchorFor(segments, [0, 18]);
  assert.equal(anchor.quote, "padded   quote");
  assert.equal(anchor.start, 2);
  assert.equal(anchor.end, 16);
  assert.deepEqual(resolve(segments, anchor), [2, 16]);
  assert.deepEqual(resolve(segments, { quote: anchor.quote, occurrence: anchor.occurrence }), [2, 16]);
});

test("repeated resolve is deterministic and prefers the canonical range while it matches", () => {
  const segments = [textSegment("  padded   quote  ")];
  const anchor = anchorFor(segments, [0, 18]);
  assert.deepEqual(resolve(segments, anchor), [2, 16]);
  assert.deepEqual(resolve(segments, anchor), [2, 16]);
  assert.deepEqual(resolve(segments, anchor), [2, 16]);

  const canonical = { quote: "one", start: 0, end: 3, occurrence: 1 };
  assert.deepEqual(resolve([textSegment("one two one")], canonical), [0, 3]);
});

test("resolve falls back to quote plus occurrence when the stored range no longer matches", () => {
  const segments = [textSegment("abc XYZ def XYZ")];
  assert.equal(flatten(segments).text.slice(0, 3), "abc");
  assert.deepEqual(resolve(segments, { quote: "XYZ", start: 0, end: 3, occurrence: 1 }), [12, 15]);
  assert.deepEqual(resolve(segments, { quote: "XYZ", start: 0, end: 3, occurrence: 0 }), [4, 7]);
  assert.equal(resolve(segments, { quote: "XYZ", start: 0, end: 3, occurrence: 5 }), null);
});

test("out-of-range, reversed and non-integer ranges are rejected", () => {
  const segments = [textSegment("valid plan text")];
  assert.equal(anchorFor(segments, [-1, 3]), null);
  assert.equal(anchorFor(segments, [0, 16]), null);
  assert.equal(anchorFor(segments, [10, 5]), null);
  assert.equal(anchorFor(segments, [5, 5]), null);
  assert.equal(anchorFor(segments, [0.5, 5]), null);
  assert.equal(anchorFor(segments, [0, 4.5]), null);
});

test("too-short and too-long selections are rejected at the exact bounds", () => {
  assert.equal(anchorFor([textSegment("ab")], [0, 2]), null);
  assert.equal(anchorFor([textSegment(" ab ")], [0, 4]), null);
  assert.equal(anchorFor([textSegment("  a  ")], [0, 5]), null);
  const shortest = anchorFor([textSegment("abc")], [0, 3]);
  assert.equal(shortest.quote, "abc");

  const maxText = "a".repeat(ANCHOR_MAX_QUOTE_LENGTH);
  assert.equal(anchorFor([textSegment(maxText)], [0, ANCHOR_MAX_QUOTE_LENGTH]).quote.length, 1000);
  const tooLong = "a".repeat(ANCHOR_MAX_QUOTE_LENGTH + 1);
  assert.equal(anchorFor([textSegment(tooLong)], [0, ANCHOR_MAX_QUOTE_LENGTH + 1]), null);
});

test("separator-crossing ranges and separator-only ranges are rejected", () => {
  const segments = [textSegment("Before diagram."), separator, textSegment("After diagram.")];
  assert.equal(anchorFor(segments, [10, 18]), null);
  assert.equal(anchorFor(segments, [15, 16]), null);
  assert.equal(anchorFor(segments, [15, 30]), null);
  assert.equal(anchorFor(segments, [14, 17]), null);
});

test("resolve rejects invalid quotes and occurrences", () => {
  const segments = [textSegment("valid plan text")];
  assert.equal(resolve(segments, { quote: "va", occurrence: 0 }), null);
  assert.equal(resolve(segments, { quote: "a".repeat(1001), occurrence: 0 }), null);
  assert.equal(resolve(segments, { quote: "valid", occurrence: -1 }), null);
  assert.equal(resolve(segments, { quote: "valid", occurrence: 0.5 }), null);
  assert.equal(resolve(segments, { quote: "valid", occurrence: 4 }), null);
  assert.deepEqual(resolve(segments, { quote: "valid", start: -1, end: 4, occurrence: 0 }), [0, 5]);
  assert.deepEqual(resolve(segments, { quote: "valid", start: 0, end: 4, occurrence: 0 }), [0, 5]);
  assert.equal(resolve(segments, { quote: "missing", occurrence: 0 }), null);
});

test("a real U+FFFC in plan text is content, not a separator", () => {
  const segments = [textSegment("abc\uFFFCdef")];
  const flat = flatten(segments);
  assert.equal(flat.text, "abc\uFFFCdef");
  assert.deepEqual(flat.ranges, [{ start: 0, end: 7 }]);

  const anchor = anchorFor(segments, [2, 5]);
  assert.equal(anchor.quote, "c\uFFFCd");
  assert.deepEqual(resolve(segments, anchor), [2, 5]);
  assert.deepEqual(resolve(segments, { quote: "c\uFFFCd", occurrence: 0 }), [2, 5]);
});

test("locator context stops at Mermaid separators and never leaks the sentinel", () => {
  const segments = [
    textSegment("Before diagram."),
    separator,
    textSegment("After diagram. More words here."),
  ];
  const flat = flatten(segments);
  const anchor = anchorFor(segments, [16, 30]);
  assert.equal(anchor.quote, "After diagram.");
  assert.equal(anchor.prefix, undefined);
  assert.equal(anchor.suffix, " More words here.");
  assert.equal(JSON.stringify(anchor).includes(SEPARATOR_CHAR), false);

  const later = anchorFor(segments, [31, 41]);
  assert.equal(later.quote, "More words");
  assert.equal(later.prefix, "After diagram. ");
  assert.equal(JSON.stringify(later).includes(SEPARATOR_CHAR), false);
});

test("locator context clips to 60 chars and is omitted at plan edges", () => {
  const segments = [textSegment("A".repeat(100) + "TARGET" + "B".repeat(100))];
  const anchor = anchorFor(segments, [100, 106]);
  assert.equal(anchor.quote, "TARGET");
  assert.equal(anchor.prefix, "A".repeat(ANCHOR_CONTEXT_MAX));
  assert.equal(anchor.suffix, "B".repeat(ANCHOR_CONTEXT_MAX));

  const atStart = anchorFor([textSegment("TARGET" + "B".repeat(100))], [0, 6]);
  assert.equal("prefix" in atStart, false);
  assert.equal(atStart.suffix, "B".repeat(ANCHOR_CONTEXT_MAX));

  const atEnd = anchorFor([textSegment("A".repeat(100) + "TARGET")], [100, 106]);
  assert.equal(atEnd.prefix, "A".repeat(ANCHOR_CONTEXT_MAX));
  assert.equal("suffix" in atEnd, false);
});

test("exact-range helper enforces one annotation per range without merging overlaps", () => {
  const items = [
    { start: 0, end: 5, note: "first" },
    { start: 5, end: 9, note: "second" },
  ];
  assert.equal(rangeKey([0, 5]), "0:5");
  assert.notEqual(rangeKey([0, 5]), rangeKey([0, 6]));
  assert.equal(findExactRange(items, [0, 5]), items[0]);
  assert.equal(findExactRange(items, [5, 9]), items[1]);
  assert.equal(findExactRange(items, [2, 7]), undefined, "partial overlap is a different range");

  const replaced = upsertExactRange(items, { start: 0, end: 5, note: "edited" });
  assert.equal(replaced.length, 2);
  assert.equal(replaced[0].note, "edited");
  assert.equal(items[0].note, "first", "input is not mutated");

  const appended = upsertExactRange(items, { start: 2, end: 7, note: "overlap" });
  assert.equal(appended.length, 3);
  assert.equal(new Set(appended.map((item) => rangeKey([item.start, item.end]))).size, 3);
});

test("anchors carry no serialized range key", () => {
  const anchor = anchorFor([textSegment("valid plan text")], [0, 5]);
  assert.equal("key" in anchor, false);
  assert.equal("rangeKey" in anchor, false);
  assert.doesNotMatch(JSON.stringify(anchor), /rangeKey/);
});
