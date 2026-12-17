// Pure occurrence-exact annotation anchor model, shared by the plan-review UI
// and the server contract. No DOM, React or Node-only APIs.

export const ANCHOR_MIN_QUOTE_LENGTH = 3;
export const ANCHOR_MAX_QUOTE_LENGTH = 1000;
export const ANCHOR_MAX_NOTE_LENGTH = 1000;
export const ANCHOR_CONTEXT_MAX = 60;
export const ANNOTATION_FORM_LIMIT = 20;
export const ANNOTATION_SERVER_LIMIT = 30;

// Placeholder character one Mermaid block occupies in flattened text. It keeps
// positions distinct; separators themselves are tracked structurally by ranges.
export const SEPARATOR_CHAR = "\uFFFC";

export type PlanSegment = { kind: "text"; text: string } | { kind: "separator" };
export type SegmentRange = { start: number; end: number };
export type FlattenedPlan = { text: string; ranges: Array<SegmentRange | null> };
export type TextRange = readonly [number, number];

// Additive, optional wire locator. Advisory context only; never gates acceptance.
export type AnchorLocator = { occurrence?: number; prefix?: string; suffix?: string };

// Client-side canonical anchor: stored [start, end) over flattened text plus
// the derived locator. The wire payload keeps only quote and locator.
export type PlanAnchor = {
  quote: string;
  start: number;
  end: number;
  occurrence: number;
  prefix?: string;
  suffix?: string;
};

export type AnchorCandidate = { quote: string; start?: number; end?: number } & AnchorLocator;
export type RangeSpan = { start: number; end: number };

export function flatten(segments: readonly PlanSegment[]): FlattenedPlan {
  let text = "";
  const ranges: Array<SegmentRange | null> = [];
  for (const segment of segments) {
    if (segment.kind === "separator") {
      text += SEPARATOR_CHAR;
      ranges.push(null);
    } else {
      const start = text.length;
      text += segment.text;
      ranges.push({ start, end: text.length });
    }
  }
  return { text, ranges };
}

const isWhitespace = (char: string): boolean => /\s/.test(char);

// Separator offsets come from the segment ranges, never from character inspection,
// so a real U+FFFC in plan text stays ordinary content.
function separatorPositions(flat: FlattenedPlan): number[] {
  const positions: number[] = [];
  let offset = 0;
  for (const range of flat.ranges) {
    if (range === null) {
      positions.push(offset);
      offset += SEPARATOR_CHAR.length;
    } else {
      offset = range.end;
    }
  }
  return positions;
}

const crossesSeparator = (separators: readonly number[], start: number, end: number): boolean =>
  separators.some((position) => position >= start && position < end);

// All exact occurrences of quote that do not cross a separator, in text order.
function findOccurrences(text: string, quote: string, separators: readonly number[]): number[] {
  const positions: number[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(quote, from);
    if (at === -1) break;
    if (!crossesSeparator(separators, at, at + quote.length)) positions.push(at);
    from = at + 1;
  }
  return positions;
}

function validQuote(quote: string): boolean {
  return quote.length >= ANCHOR_MIN_QUOTE_LENGTH && quote.length <= ANCHOR_MAX_QUOTE_LENGTH;
}

// Locator context clipped to 60 chars and stopped at separator boundaries so the
// opaque placeholder never leaks into wire text.
function contextAround(text: string, separators: readonly number[], start: number, end: number) {
  let prefixStart = Math.max(0, start - ANCHOR_CONTEXT_MAX);
  for (const position of separators) {
    if (position >= prefixStart && position < start) prefixStart = position + 1;
  }
  let suffixEnd = Math.min(text.length, end + ANCHOR_CONTEXT_MAX);
  for (const position of separators) {
    if (position >= end && position < suffixEnd) {
      suffixEnd = position;
      break;
    }
  }
  return { prefix: text.slice(prefixStart, start), suffix: text.slice(end, suffixEnd) };
}

export function anchorFor(segments: readonly PlanSegment[], range: TextRange): PlanAnchor | null {
  const flat = flatten(segments);
  const { text } = flat;
  const separators = separatorPositions(flat);
  let [start, end] = range;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end > text.length || start >= end) return null;
  if (crossesSeparator(separators, start, end)) return null;
  while (start < end && isWhitespace(text[start])) start++;
  while (end > start && isWhitespace(text[end - 1])) end--;
  const quote = text.slice(start, end);
  if (!validQuote(quote)) return null;
  const occurrence = findOccurrences(text, quote, separators).indexOf(start);
  if (occurrence < 0) return null;
  const { prefix, suffix } = contextAround(text, separators, start, end);
  return {
    quote,
    start,
    end,
    occurrence,
    ...(prefix === "" ? {} : { prefix }),
    ...(suffix === "" ? {} : { suffix }),
  };
}

function canonicalMatch(flat: FlattenedPlan, separators: readonly number[], anchor: AnchorCandidate): TextRange | null {
  const { text } = flat;
  const { start, end, quote } = anchor;
  if (typeof start !== "number" || typeof end !== "number") return null;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end > text.length || start >= end) return null;
  if (end - start !== quote.length) return null;
  if (crossesSeparator(separators, start, end)) return null;
  if (text.slice(start, end) !== quote) return null;
  return [start, end];
}

export function resolve(segments: readonly PlanSegment[], anchor: AnchorCandidate): TextRange | null {
  const flat = flatten(segments);
  const { text } = flat;
  const separators = separatorPositions(flat);
  if (typeof anchor.quote !== "string" || !validQuote(anchor.quote)) return null;
  const canonical = canonicalMatch(flat, separators, anchor);
  if (canonical !== null) return canonical;
  const occurrences = findOccurrences(text, anchor.quote, separators);
  if (anchor.occurrence === undefined) {
    return occurrences.length === 1 ? [occurrences[0], occurrences[0] + anchor.quote.length] : null;
  }
  if (!Number.isInteger(anchor.occurrence) || anchor.occurrence < 0) return null;
  const start = occurrences[anchor.occurrence];
  return start === undefined ? null : [start, start + anchor.quote.length];
}

// Client-only key for one-annotation-per-exact-range deduplication; never serialized.
export function rangeKey(range: TextRange): string {
  return `${range[0]}:${range[1]}`;
}

export function findExactRange<T extends RangeSpan>(items: readonly T[], range: TextRange): T | undefined {
  const [start, end] = range;
  return items.find((item) => item.start === start && item.end === end);
}

export function upsertExactRange<T extends RangeSpan>(items: readonly T[], item: T): T[] {
  const index = items.findIndex((existing) => existing.start === item.start && existing.end === item.end);
  if (index === -1) return [...items, item];
  const next = items.slice();
  next[index] = item;
  return next;
}
