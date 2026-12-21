// Highlight/marker layer over PlanBody's unmutated output.
// Mechanism (probed): a positioned overlay mirror. Rects come from
// Range.getClientRects() over the plan DOM, so a React re-render never drops a
// mark as in-place text-node wrapping would. The overlay is a sibling of the
// walked content, so injected markers never enter anchored segments, and it
// lives inside the scrolling container with scroll-content coordinates, so
// scroll, maximize/restore and resize only need a re-measure.
import { createElement, type MouseEvent, type ReactElement } from "react";
import {
  SEPARATOR_CHAR,
  resolve,
  type PlanAnchor,
  type PlanSegment,
  type TextRange,
} from "../lib/plan-anchor.ts";

const MERMAID_ATTR = "data-mermaid";
export const MARKER_GUTTER_LEFT = 2;
export const MARKER_MIN_SPACING = 30;

export type DomTextEntry = { node: Text; start: number; end: number };
export type PlanDomModel = { segments: PlanSegment[]; entries: DomTextEntry[] };

export type PlanMarkInput = { id: string; anchor: PlanAnchor };
export type PlanMarkRect = { left: number; top: number; width: number; height: number };
export type ResolvedPlanMark = {
  id: string;
  index: number;
  span: number;
  quote: string;
  rects: PlanMarkRect[];
  marker: { left: number; top: number };
  connector: { left: number; top: number; height: number } | null;
};

/** Walk the plan content into anchorable text segments plus their DOM nodes. */
export function planDomModel(content: HTMLElement): PlanDomModel {
  const segments: PlanSegment[] = [];
  const entries: DomTextEntry[] = [];
  let offset = 0;

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node as Text;
      const value = text.data;
      if (value.length === 0) return;
      segments.push({ kind: "text", text: value });
      entries.push({ node: text, start: offset, end: offset + value.length });
      offset += value.length;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    // A Mermaid diagram (rendered SVG or fallback source) is opaque.
    if (element.hasAttribute(MERMAID_ATTR)) {
      segments.push({ kind: "separator" });
      offset += SEPARATOR_CHAR.length;
      return;
    }
    for (const child of Array.from(element.childNodes)) visit(child);
  };
  visit(content);
  return { segments, entries };
}

function insideMermaid(node: Node, content: HTMLElement): boolean {
  const element =
    node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const mermaid = element?.closest(`[${MERMAID_ATTR}]`) ?? null;
  return mermaid !== null && content.contains(mermaid);
}

// First offset in a text node whose point is not before the selection start.
function firstInside(range: Range, node: Text, length: number): number {
  if (range.comparePoint(node, length) < 0) return -1;
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (range.comparePoint(node, mid) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

// Last offset in a text node whose point is not after the selection end.
function lastInside(range: Range, node: Text, length: number): number {
  if (range.comparePoint(node, 0) > 0) return -1;
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (range.comparePoint(node, mid) > 0) high = mid - 1;
    else low = mid;
  }
  return low;
}

/** Map a DOM selection to a flattened plan range; reject outside/Mermaid text. */
export function flatRangeFromDom(
  model: PlanDomModel,
  content: HTMLElement,
  domRange: Range,
): TextRange | null {
  if (domRange.collapsed) return null;
  if (!content.contains(domRange.startContainer) || !content.contains(domRange.endContainer)) return null;
  if (insideMermaid(domRange.startContainer, content) || insideMermaid(domRange.endContainer, content)) {
    return null;
  }
  let start = -1;
  let end = -1;
  for (const entry of model.entries) {
    const length = entry.end - entry.start;
    const first = firstInside(domRange, entry.node, length);
    const last = lastInside(domRange, entry.node, length);
    if (first < 0 || last < 0 || last <= first) continue;
    if (start < 0) start = entry.start + first;
    end = entry.start + last;
  }
  if (start < 0 || end <= start) return null;
  return [start, end];
}

/** Map a flattened plan range back to a DOM Range over the plan text nodes. */
export function domRangeFromFlat(model: PlanDomModel, range: TextRange): Range | null {
  const [start, end] = range;
  let startEntry: DomTextEntry | null = null;
  let endEntry: DomTextEntry | null = null;
  for (const entry of model.entries) {
    if (start >= entry.start && start < entry.end) startEntry = entry;
    if (end > entry.start && end <= entry.end) endEntry = entry;
  }
  if (startEntry === null || endEntry === null) return null;
  const domRange = startEntry.node.ownerDocument.createRange();
  domRange.setStart(startEntry.node, start - startEntry.start);
  domRange.setEnd(endEntry.node, end - endEntry.start);
  return domRange;
}

/** Resolve anchors to overlay rects relative to the container's padding box. */
export function measurePlanMarks(
  container: HTMLElement,
  content: HTMLElement,
  annotations: readonly PlanMarkInput[],
): ResolvedPlanMark[] {
  const model = planDomModel(content);
  const view = container.getBoundingClientRect();
  const originX = view.left + container.clientLeft - container.scrollLeft;
  const originY = view.top + container.clientTop - container.scrollTop;
  const pending: Array<{ mark: ResolvedPlanMark; idealTop: number; order: number }> = [];
  annotations.forEach((annotation, order) => {
    const range = resolve(model.segments, annotation.anchor);
    if (range === null) return;
    const domRange = domRangeFromFlat(model, range);
    if (domRange === null) return;
    const rects: PlanMarkRect[] = [];
    for (const raw of Array.from(domRange.getClientRects())) {
      if (raw.width <= 0 || raw.height <= 0) continue;
      rects.push({
        left: raw.left - originX,
        top: raw.top - originY,
        width: raw.width,
        height: raw.height,
      });
    }
    if (rects.length === 0) return;
    const idealTop = rects[0].top + rects[0].height / 2;
    pending.push({
      idealTop,
      order,
      mark: {
        id: annotation.id,
        index: order + 1,
        span: range[1] - range[0],
        quote: annotation.anchor.quote,
        rects,
        marker: { left: MARKER_GUTTER_LEFT, top: idealTop },
        connector: null,
      },
    });
  });
  // Markers sit in the left gutter in vertical/line order, stacking downward on a connector on collision.
  const placedMarkerTops: number[] = [];
  const placementOrder = [...pending].sort(
    (left, right) => left.idealTop - right.idealTop || left.order - right.order,
  );
  for (const entry of placementOrder) {
    let markerTop = entry.idealTop;
    while (placedMarkerTops.some((top) => Math.abs(top - markerTop) < MARKER_MIN_SPACING)) {
      markerTop += MARKER_MIN_SPACING;
    }
    placedMarkerTops.push(markerTop);
    entry.mark.marker.top = markerTop;
    entry.mark.connector =
      markerTop === entry.idealTop
        ? null
        : {
            left: MARKER_GUTTER_LEFT + 11,
            top: entry.idealTop,
            height: markerTop - entry.idealTop,
          };
  }
  return pending.map((entry) => entry.mark);
}

export function samePlanMarks(a: readonly ResolvedPlanMark[], b: readonly ResolvedPlanMark[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((mark, i) => {
    const other = b[i];
    if (other === undefined) return false;
    if (
      mark.id !== other.id ||
      mark.index !== other.index ||
      mark.span !== other.span ||
      mark.quote !== other.quote ||
      mark.marker.left !== other.marker.left ||
      mark.marker.top !== other.marker.top ||
      mark.rects.length !== other.rects.length
    ) {
      return false;
    }
    return mark.rects.every((rect, j) => {
      const pair = other.rects[j];
      return (
        pair !== undefined &&
        rect.left === pair.left &&
        rect.top === pair.top &&
        rect.width === pair.width &&
        rect.height === pair.height
      );
    });
  });
}

/** Annotation id under a pointer, choosing the shortest overlapping range. */
export function hitTestPlanMarks(
  marks: readonly ResolvedPlanMark[],
  container: HTMLElement,
  clientX: number,
  clientY: number,
): string | null {
  const view = container.getBoundingClientRect();
  const x = clientX - view.left - container.clientLeft + container.scrollLeft;
  const y = clientY - view.top - container.clientTop + container.scrollTop;
  let best: ResolvedPlanMark | null = null;
  for (const mark of marks) {
    const hit = mark.rects.some(
      (rect) => x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height,
    );
    if (!hit) continue;
    if (best === null || mark.span < best.span) best = mark;
  }
  return best === null ? null : best.id;
}

export type PlanMarksProps = {
  marks: readonly ResolvedPlanMark[];
  activeId: string | null;
  onPick: (id: string) => void;
  disabled?: boolean;
};

/** Overlay layer: translucent highlight boxes plus numbered marker buttons. */
export function PlanMarks({ marks, activeId, onPick, disabled = false }: PlanMarksProps): ReactElement {
  const children = [];
  for (const mark of marks) {
    const active = mark.id === activeId;
    mark.rects.forEach((rect, index) => {
      children.push(
        createElement("span", {
          key: `${mark.id}:box:${index}`,
          "aria-hidden": true,
          className: `pointer-events-none absolute rounded-[2px] border-b-2 ${
            active
              ? "border-primary bg-primary/25 ring-1 ring-primary/50"
              : "border-muted-foreground bg-primary/15 ring-1 ring-muted-foreground"
          }`,
          style: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        }),
      );
    });
    if (mark.connector !== null) {
      children.push(
        createElement("span", {
          key: `${mark.id}:connector`,
          "aria-hidden": true,
          className: "pointer-events-none absolute w-0.5 bg-primary/50",
          style: {
            left: mark.connector.left,
            top: mark.connector.top,
            height: mark.connector.height,
          },
        }),
      );
    }
    children.push(
      createElement(
        "button",
        {
          key: `${mark.id}:marker`,
          type: "button",
          "aria-label": `Annotation ${mark.index}`,
          "aria-pressed": active,
          disabled,
          title: `Annotation ${mark.index}: ${mark.quote}`,
          "data-annotation-id": mark.id,
          onClick: (event: MouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onPick(mark.id);
          },
          className: `pointer-events-auto absolute flex size-6 max-md:pointer-coarse:size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-primary bg-primary leading-none text-primary-foreground shadow-sm transition-all hover:bg-primary/90 active:bg-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-60 ${
            active ? "scale-110 font-bold text-[11px] ring-2 ring-primary/50" : "font-medium text-[11px]"
          }`,
          style: { left: mark.marker.left, top: mark.marker.top },
        },
        String(mark.index),
      ),
    );
  }
  return createElement(
    "div",
    {
      "data-plan-marks": "",
      className: "pointer-events-none absolute left-0 top-0 z-10 h-0 w-0",
    },
    children,
  );
}
