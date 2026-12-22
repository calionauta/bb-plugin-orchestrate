// Pure annotation-save and editor-placement logic for the plan-review form.
import { findExactRange, type PlanAnchor } from "./plan-anchor.ts";

export type PlanReviewAnnotation = PlanAnchor & { id: string; note: string };
export type WirePlanAnnotation = {
  quote: string;
  note: string;
  occurrence?: number | undefined;
  prefix?: string | undefined;
  suffix?: string | undefined;
};

/** Strip client-only ids/ranges before sending annotations over RPC or into prompts. */
export function wirePlanAnnotations(annotations: readonly PlanReviewAnnotation[]): WirePlanAnnotation[] {
  return annotations.map((annotation) => ({
    quote: annotation.quote,
    note: annotation.note,
    ...(annotation.occurrence === undefined ? {} : { occurrence: annotation.occurrence }),
    ...(annotation.prefix === undefined ? {} : { prefix: annotation.prefix }),
    ...(annotation.suffix === undefined ? {} : { suffix: annotation.suffix }),
  }));
}

/** The feedback fields shared by plan-review request-changes calls (annotations + trimmed comment). */
export function planReviewFeedbackPayload(
  annotations: readonly PlanReviewAnnotation[],
  comment: string,
): { annotations?: WirePlanAnnotation[]; comment?: string } {
  const trimmed = comment.trim();
  return {
    ...(annotations.length === 0 ? {} : { annotations: wirePlanAnnotations(annotations) }),
    ...(trimmed === "" ? {} : { comment: trimmed }),
  };
}

export type SaveAnnotationResult =
  | { kind: "empty"; annotations: readonly PlanReviewAnnotation[] }
  | { kind: "limit"; annotations: readonly PlanReviewAnnotation[] }
  | { kind: "saved"; annotations: PlanReviewAnnotation[]; id: string; created: boolean };

export function savePlanAnnotation(
  annotations: readonly PlanReviewAnnotation[],
  input: { anchor: PlanAnchor; editId: string | null; note: string },
  nextId: string,
  limit: number,
): SaveAnnotationResult {
  const note = input.note.trim();
  if (note === "") return { kind: "empty", annotations };
  if (input.editId !== null) {
    const id = input.editId;
    if (!annotations.some((annotation) => annotation.id === id)) {
      return { kind: "empty", annotations };
    }
    return {
      kind: "saved",
      id,
      created: false,
      annotations: annotations.map((annotation) =>
        annotation.id === id ? { ...annotation, note } : annotation,
      ),
    };
  }
  const existing = findExactRange(annotations, [input.anchor.start, input.anchor.end]);
  if (existing !== undefined) {
    return {
      kind: "saved",
      id: existing.id,
      created: false,
      annotations: annotations.map((annotation) =>
        annotation.id === existing.id ? { ...annotation, note } : annotation,
      ),
    };
  }
  if (annotations.length >= limit) return { kind: "limit", annotations };
  const annotation: PlanReviewAnnotation = { ...input.anchor, id: nextId, note };
  return { kind: "saved", id: nextId, created: true, annotations: [...annotations, annotation] };
}

export function removePlanAnnotation(
  annotations: readonly PlanReviewAnnotation[],
  id: string,
): PlanReviewAnnotation[] {
  return annotations.filter((annotation) => annotation.id !== id);
}

export const EDITOR_GAP = 8;
export const VIEWPORT_MARGIN = 8;

// Place the editor beside the selection and keep it fully inside the viewport.
export function placeEditorNear(
  selection: { left: number; right: number; top: number } | null,
  box: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  if (selection === null) return { left: VIEWPORT_MARGIN, top: VIEWPORT_MARGIN };
  let left = selection.right + EDITOR_GAP;
  if (left + box.width > viewport.width - VIEWPORT_MARGIN) {
    left = selection.left - EDITOR_GAP - box.width;
  }
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - box.width - VIEWPORT_MARGIN);
  const maxTop = Math.max(VIEWPORT_MARGIN, viewport.height - box.height - VIEWPORT_MARGIN);
  return {
    left: Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft),
    top: Math.min(Math.max(VIEWPORT_MARGIN, selection.top), maxTop),
  };
}
