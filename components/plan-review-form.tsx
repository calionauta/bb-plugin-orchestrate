import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { register as registerMermaid, render as renderMermaid } from "pele/core";
import flowchart from "pele/diagrams/flowchart";
import sequence from "pele/diagrams/sequence";
import klass from "pele/diagrams/class";
import state from "pele/diagrams/state";
import er from "pele/diagrams/er";
import gantt from "pele/diagrams/gantt";
import pie from "pele/diagrams/pie";
import journey from "pele/diagrams/journey";
import mindmap from "pele/diagrams/mindmap";
import timeline from "pele/diagrams/timeline";
import quadrantChart from "pele/diagrams/quadrantChart";
import gitGraph from "pele/diagrams/gitGraph";
import xychart from "pele/diagrams/xychart";
import kanban from "pele/diagrams/kanban";
import { Markdown } from "@get-bb/plugin-sdk/app";
import type { JsonValue, PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import {
  ANCHOR_MAX_NOTE_LENGTH,
  ANNOTATION_FORM_LIMIT,
  anchorFor,
  findExactRange,
  resolve,
  type PlanAnchor,
} from "@/lib/plan-anchor";
import {
  VIEWPORT_MARGIN,
  placeEditorNear,
  removePlanAnnotation,
  savePlanAnnotation,
  type PlanReviewAnnotation,
} from "@/lib/plan-editor";
import { isNonImeKey } from "../lib/ime-keyboard";
import {
  PlanMarks,
  domRangeFromFlat,
  flatRangeFromDom,
  hitTestPlanMarks,
  measurePlanMarks,
  planDomModel,
  samePlanMarks,
  type ResolvedPlanMark,
} from "./plan-review-marks";

registerMermaid(
  flowchart,
  sequence,
  klass,
  state,
  er,
  gantt,
  pie,
  journey,
  mindmap,
  timeline,
  quadrantChart,
  gitGraph,
  xychart,
  kanban,
);

type Annotation = PlanReviewAnnotation;
type EditorDraft = { anchor: PlanAnchor; editId: string | null; note: string; token: number };
type EditorPosition = { left: number; top: number; maxWidth: number; maxHeight: number };
type PlanPayload = { plan: string; title?: string };

const sameDomRange = (left: Range, right: Range): boolean =>
  left.startContainer === right.startContainer &&
  left.startOffset === right.startOffset &&
  left.endContainer === right.endContainer &&
  left.endOffset === right.endOffset;

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

function parsePayload(payload: JsonValue): PlanPayload | string {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return "The review payload is not an object.";
  const source = payload as Record<string, JsonValue>;
  if (typeof source.plan !== "string" || source.plan.trim() === "") return "The review payload has no plan.";
  return { plan: source.plan, ...(typeof source.title === "string" ? { title: source.title } : {}) };
}

export type PlanSegment = { kind: "md" | "mermaid"; text: string };

export function splitMermaid(source: string): PlanSegment[] {
  const lines = source.split("\n");
  const segments: PlanSegment[] = [];
  let buffer: string[] = [];
  const flush = () => {
    if (buffer.length > 0) {
      segments.push({ kind: "md", text: buffer.join("\n") });
      buffer = [];
    }
  };
  for (let index = 0; index < lines.length; index++) {
    const open = /^\s*(`{3,}|~{3,})\s*mermaid\s*$/i.exec(lines[index]);
    if (open === null) {
      buffer.push(lines[index]);
      continue;
    }
    const fence = open[1];
    const close = new RegExp("^\\s*" + fence[0] + "{" + fence.length + ",}\\s*$");
    const body: string[] = [];
    let end = index + 1;
    for (; end < lines.length && !close.test(lines[end]); end++) body.push(lines[end]);
    if (end >= lines.length) {
      buffer.push(lines[index], ...body);
      break;
    }
    flush();
    segments.push({ kind: "mermaid", text: body.join("\n") });
    index = end;
  }
  flush();
  return segments;
}

function MermaidDiagram({ source }: { source: string }) {
  const rendered = useMemo(() => {
    try {
      return { svg: renderMermaid(source).svg };
    } catch {
      return { svg: null };
    }
  }, [source]);
  if (rendered.svg === null) {
    return (
      <pre data-mermaid="" className="overflow-x-auto rounded-md border border-border p-2 text-xs">
        {source}
      </pre>
    );
  }
  return (
    <div
      data-mermaid=""
      className="pele-diagram my-2 flex justify-center overflow-x-auto"
      style={{
        // Map Pele's theme variables onto BB's tokens.
        ["--pele-bg" as string]: "var(--background)",
        ["--pele-fg" as string]: "var(--foreground)",
        ["--pele-muted" as string]: "var(--muted-foreground)",
        ["--pele-line" as string]: "var(--border)",
        ["--pele-surface" as string]: "var(--card)",
        ["--pele-surface-alt" as string]: "var(--accent)",
        ["--pele-border" as string]: "var(--border)",
      }}
      dangerouslySetInnerHTML={{ __html: rendered.svg }}
    />
  );
}

export function PlanBody({ plan }: { plan: string }) {
  const segments = useMemo(() => splitMermaid(plan), [plan]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "mermaid" ? (
          <MermaidDiagram key={index} source={segment.text} />
        ) : (
          <Markdown key={index} content={segment.text} />
        ),
      )}
    </>
  );
}

/** Pending interaction renderer: plan in the thread composer with contextual annotations. */
export function PlanReviewForm({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = parsePayload(interaction.payload);
  const planSource = typeof parsed === "string" ? "" : parsed.plan;
  const planTitle = typeof parsed === "string" ? "" : (parsed.title ?? "");
  const isCompactViewport = useIsCompactViewport();
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [editorMessage, setEditorMessage] = useState<string | null>(null);
  const [editorPosition, setEditorPosition] = useState<EditorPosition | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [marks, setMarks] = useState<ResolvedPlanMark[]>([]);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const nextAnnotationId = useRef(0);
  const nextEditorToken = useRef(0);
  const submittingRef = useRef(false);
  const focusAfterErrorRef = useRef<HTMLElement | null>(null);
  const capturedSelectionRef = useRef(false);
  const touchPointerActiveRef = useRef(false);
  const touchSelectionChangedRef = useRef(false);
  const isRecentTouch = () =>
    lastTouchInputAtRef.current !== 0 && performance.now() - lastTouchInputAtRef.current < 500;
  const lastTouchInputAtRef = useRef(0);
  const touchSelectionTimerRef = useRef<number | null>(null);
  const captureSelectionRef = useRef<() => void>(() => {});
  const focusMarkRef = useRef<string | null>(null);
  const maximizeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreMaximizeFocusRef = useRef(false);
  const restoreFocusFrameRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const draftsRef = useRef(new Map<string, string>());
  const lastCapturedRangeRef = useRef<Range | null>(null);
  const editorBoxRef = useRef<HTMLFormElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const summaryToggleRef = useRef<HTMLButtonElement>(null);
  const summaryPanelRef = useRef<HTMLDivElement>(null);
  const focusSummaryEntryRef = useRef<number | null>(null);
  const repositionRef = useRef<() => void>(() => {});
  const noteFieldId = useId();
  const quoteFieldId = useId();
  const editorMessageId = useId();
  const commentFieldId = useId();
  const summaryId = useId();
  const planRef = useRef<HTMLDivElement>(null);
  const planContentRef = useRef<HTMLDivElement>(null);
  const setPlanNode = useCallback((node: HTMLDivElement | null) => {
    if (planRef.current === node) return;
    planRef.current = node;
    setLayoutVersion((value) => value + 1);
  }, []);
  const setPlanContentNode = useCallback((node: HTMLDivElement | null) => {
    if (planContentRef.current === node) return;
    planContentRef.current = node;
    setLayoutVersion((value) => value + 1);
  }, []);
  const setEditorBoxNode = useCallback((node: HTMLFormElement | null) => {
    if (editorBoxRef.current === node) return;
    editorBoxRef.current = node;
    setLayoutVersion((value) => value + 1);
  }, []);
  const editorKey =
    editor === null
      ? null
      : `${editor.editId ?? `new:${editor.anchor.start}:${editor.anchor.end}`}:${editor.token}`;
  const editorOpen = editor !== null;
  const summaryVisible = annotations.length > 0 && summaryOpen;

  const focusMarker = (id: string) => {
    planRef.current
      ?.querySelector<HTMLButtonElement>(`[data-annotation-id="${id}"]`)
      ?.focus();
  };

  const draftKeyFor = (anchor: PlanAnchor, editId: string | null) =>
    editId !== null ? `id:${editId}` : `range:${anchor.start}:${anchor.end}`;

  const stashDraft = () => {
    if (editor === null) return;
    const key = draftKeyFor(editor.anchor, editor.editId);
    const saved =
      editor.editId !== null
        ? (annotations.find((annotation) => annotation.id === editor.editId)?.note ?? "")
        : "";
    if (editor.note === saved) draftsRef.current.delete(key);
    else if (editor.note.trim() !== "") draftsRef.current.set(key, editor.note);
    else draftsRef.current.delete(key);
  };

  const closeEditor = (
    focus: "marker" | "plan" | "toggle" | null = "plan",
    draft: "stash" | "discard" = "stash",
  ) => {
    if (busy) return;
    const editId = editor?.editId ?? null;
    if (editor !== null) {
      const key = draftKeyFor(editor.anchor, editor.editId);
      if (draft === "discard") draftsRef.current.delete(key);
      else stashDraft();
    }
    setEditor(null);
    setEditorMessage(null);
    setActiveAnnotationId(null);
    if (focus === "marker" && editId !== null) focusMarker(editId);
    else if (focus === "toggle") (summaryToggleRef.current ?? planRef.current)?.focus();
    else if (focus === "plan") planRef.current?.focus();
  };

  const anchorClientRect = (anchor: PlanAnchor): DOMRect | null => {
    const content = planContentRef.current;
    if (content === null) return null;
    const model = planDomModel(content);
    const range = resolve(model.segments, anchor);
    if (range === null) return null;
    const domRange = domRangeFromFlat(model, range);
    if (domRange === null) return null;
    const rect = domRange.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) return rect;
    for (const candidate of Array.from(domRange.getClientRects())) {
      if (candidate.width > 0 || candidate.height > 0) return candidate;
    }
    return null;
  };

  const revealAnchorInPlan = (anchor: PlanAnchor) => {
    const container = planRef.current;
    const selection = anchorClientRect(anchor);
    if (container === null || selection === null) return;
    const view = container.getBoundingClientRect();
    if (selection.top >= view.top && selection.bottom <= view.bottom) return;
    container.scrollTop += selection.top - view.top - 24;
  };

  const openAnnotation = (id: string) => {
    if (busy) return;
    const annotation = annotations.find((item) => item.id === id);
    if (annotation === undefined) return;
    revealAnchorInPlan(annotation);
    if (editor !== null && editor.editId === id) {
      setActiveAnnotationId(id);
      noteRef.current?.focus();
      return;
    }
    stashDraft();
    setActiveAnnotationId(id);
    const note = draftsRef.current.get(`id:${id}`) ?? annotation.note;
    setEditor({ anchor: annotation, editId: id, note, token: ++nextEditorToken.current });
    setEditorMessage(null);
  };

  const captureSelection = () => {
    if (busy) return;
    const content = planContentRef.current;
    if (content === null) return;
    const selection = window.getSelection();
    if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return;
    capturedSelectionRef.current = true;
    const domRange = selection.getRangeAt(0);
    lastCapturedRangeRef.current = domRange.cloneRange();
    const startInside = content.contains(domRange.startContainer);
    const endInside = content.contains(domRange.endContainer);
    if (!startInside || !endInside) return;
    const model = planDomModel(content);
    const range = flatRangeFromDom(model, content, domRange);
    if (range === null) return;
    const anchor = anchorFor(model.segments, range);
    if (anchor === null) return;
    const existing = findExactRange(annotations, [anchor.start, anchor.end]);
    if (existing !== undefined) {
      openAnnotation(existing.id);
      return;
    }
    if (
      editor !== null &&
      editor.editId === null &&
      editor.anchor.start === anchor.start &&
      editor.anchor.end === anchor.end
    ) {
      noteRef.current?.focus();
      return;
    }
    stashDraft();
    const note = draftsRef.current.get(`range:${anchor.start}:${anchor.end}`) ?? "";
    setActiveAnnotationId(null);
    setEditor({ anchor, editId: null, note, token: ++nextEditorToken.current });
    setEditorMessage(null);
  };
  captureSelectionRef.current = captureSelection;

  const captureSelectionIfChanged = () => {
    if (busy) return;
    const content = planContentRef.current;
    if (content === null) return;
    const selection = window.getSelection();
    if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return;
    const last = lastCapturedRangeRef.current;
    if (last !== null && sameDomRange(selection.getRangeAt(0), last)) return;
    captureSelection();
  };

  const saveEditor = () => {
    if (busy || editor === null) return;
    const result = savePlanAnnotation(
      annotations,
      { anchor: editor.anchor, editId: editor.editId, note: editor.note },
      `a${nextAnnotationId.current + 1}`,
      ANNOTATION_FORM_LIMIT,
    );
    if (result.kind === "empty") return;
    if (result.kind === "limit") {
      setEditorMessage(
        `You can save at most ${ANNOTATION_FORM_LIMIT} annotations. Remove one before adding another.`,
      );
      return;
    }
    if (result.created) nextAnnotationId.current += 1;
    draftsRef.current.delete(draftKeyFor(editor.anchor, editor.editId));
    setAnnotations(result.annotations);
    focusMarkRef.current = result.id;
    closeEditor(null, "discard");
  };

  const removeAnnotation = (id: string) => {
    if (busy) return;
    const index = annotations.findIndex((annotation) => annotation.id === id);
    const remaining = annotations.length - 1;
    draftsRef.current.delete(`id:${id}`);
    setAnnotations((previous) => removePlanAnnotation(previous, id));
    setEditorMessage(null);
    if (activeAnnotationId === id) setActiveAnnotationId(null);
    const editingThis = editor !== null && editor.editId === id;
    if (editingThis) {
      if (summaryVisible && remaining > 0) {
        focusSummaryEntryRef.current = Math.min(Math.max(index, 0), remaining - 1);
        closeEditor("plan", "discard");
      } else {
        closeEditor(remaining > 0 ? "toggle" : "plan", "discard");
      }
      return;
    }
    if (editor !== null) {
      noteRef.current?.focus();
      return;
    }
    if (remaining === 0) planRef.current?.focus();
    else if (summaryVisible) focusSummaryEntryRef.current = Math.min(Math.max(index, 0), remaining - 1);
    else summaryToggleRef.current?.focus();
  };

  const repositionEditor = () => {
    const box = editorBoxRef.current;
    if (box === null || editor === null) return;
    const rect = box.getBoundingClientRect();
    const visualViewport = window.visualViewport;
    const viewport = visualViewport
      ? {
          width: visualViewport.width,
          height: visualViewport.height,
          offsetLeft: visualViewport.offsetLeft,
          offsetTop: visualViewport.offsetTop,
        }
      : {
          width: document.documentElement.clientWidth || window.innerWidth,
          height: window.innerHeight,
          offsetLeft: 0,
          offsetTop: 0,
        };
    const rawSelection = anchorClientRect(editor.anchor);
    const selection =
      rawSelection === null
        ? null
        : {
            left: rawSelection.left - viewport.offsetLeft,
            right: rawSelection.right - viewport.offsetLeft,
            top: rawSelection.top - viewport.offsetTop,
          };
    const placed = placeEditorNear(selection, rect, viewport);
    const next: EditorPosition = {
      left: placed.left + viewport.offsetLeft,
      top: placed.top + viewport.offsetTop,
      maxWidth: Math.max(0, viewport.width - VIEWPORT_MARGIN * 2),
      maxHeight: Math.max(0, viewport.height - VIEWPORT_MARGIN * 2),
    };
    setEditorPosition((previous) =>
      previous !== null &&
      previous.left === next.left &&
      previous.top === next.top &&
      previous.maxWidth === next.maxWidth &&
      previous.maxHeight === next.maxHeight
        ? previous
        : next,
    );
  };
  repositionRef.current = repositionEditor;

  // Escape closes the editor first, then the annotation summary, then restores a maximized review.
  useEffect(() => {
    if (editor === null && !summaryOpen && !maximized) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isNonImeKey(event, "Escape")) return;
      event.preventDefault();
      event.stopPropagation();
      if (busy) return;
      if (editor !== null) {
        closeEditor(editor.editId !== null ? "marker" : "plan");
        return;
      }
      if (summaryOpen) {
        const focusInside = summaryPanelRef.current?.contains(document.activeElement) ?? false;
        setSummaryOpen(false);
        if (focusInside) summaryToggleRef.current?.focus();
        return;
      }
      restoreMaximizeFocusRef.current = true;
      setMaximized(false);
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [editor, summaryOpen, maximized, busy]);

  // The portal remounts the header on maximize/restore, so move focus back to the toggle.
  const setMaximizeButtonNode = useCallback((node: HTMLButtonElement | null) => {
    maximizeButtonRef.current = node;
    if (restoreFocusFrameRef.current !== null) {
      cancelAnimationFrame(restoreFocusFrameRef.current);
      restoreFocusFrameRef.current = null;
    }
    if (node === null || !restoreMaximizeFocusRef.current) return;
    restoreMaximizeFocusRef.current = false;
    const focusTarget = () => {
      const target = maximizeButtonRef.current;
      if (target !== null && target.isConnected) target.focus({ preventScroll: true });
    };
    focusTarget();
    restoreFocusFrameRef.current = requestAnimationFrame(() => {
      restoreFocusFrameRef.current = null;
      focusTarget();
    });
  }, []);

  useEffect(() => {
    if (annotations.length === 0) setSummaryOpen(false);
  }, [annotations.length]);

  // Removing an entry from the open summary keeps keyboard focus in the remaining list.
  useEffect(() => {
    const index = focusSummaryEntryRef.current;
    if (index === null) return;
    focusSummaryEntryRef.current = null;
    if (!summaryVisible) return;
    const editButtons = summaryPanelRef.current?.querySelectorAll<HTMLButtonElement>(
      "[data-summary-entry]",
    );
    if (editButtons === undefined || editButtons.length === 0) return;
    editButtons[Math.min(index, editButtons.length - 1)]?.focus();
  }, [annotations, summaryVisible]);

  useEffect(() => {
    const cancelTouchTimer = () => {
      if (touchSelectionTimerRef.current !== null) {
        window.clearTimeout(touchSelectionTimerRef.current);
        touchSelectionTimerRef.current = null;
      }
    };
    const scheduleTouchCapture = () => {
      if (touchPointerActiveRef.current || lastTouchInputAtRef.current === 0) return;
      cancelTouchTimer();
      touchSelectionTimerRef.current = window.setTimeout(() => {
        touchSelectionTimerRef.current = null;
        if (touchPointerActiveRef.current || lastTouchInputAtRef.current === 0) return;
        const selection = window.getSelection();
        if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return;
        const currentRange = selection.getRangeAt(0);
        const captured = lastCapturedRangeRef.current;
        if (captured !== null && sameDomRange(currentRange, captured)) return;
        captureSelectionRef.current();
      }, 300);
    };
    const onSelectionChange = () => {
      if (touchPointerActiveRef.current) touchSelectionChangedRef.current = true;
      const selection = window.getSelection();
      const range =
        selection !== null && selection.rangeCount > 0 && !selection.isCollapsed
          ? selection.getRangeAt(0)
          : null;
      const last = lastCapturedRangeRef.current;
      if (last !== null && (range === null || !sameDomRange(range, last))) {
        lastCapturedRangeRef.current = null;
      }
      if (range === null || touchPointerActiveRef.current || lastTouchInputAtRef.current === 0) {
        return;
      }
      if (last !== null && sameDomRange(range, last)) return;
      scheduleTouchCapture();
    };
    const onPointerDown = (event: PointerEvent) => {
      touchSelectionChangedRef.current = false;
      if (event.pointerType === "mouse") {
        lastTouchInputAtRef.current = 0;
        touchPointerActiveRef.current = false;
        cancelTouchTimer();
        return;
      }
      touchPointerActiveRef.current = true;
      lastTouchInputAtRef.current = performance.now();
      cancelTouchTimer();
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (event.pointerType === "mouse") return;
      touchPointerActiveRef.current = false;
      lastTouchInputAtRef.current = performance.now();
      if (touchSelectionChangedRef.current) scheduleTouchCapture();
    };
    const onKeyDown = () => {
      lastTouchInputAtRef.current = 0;
      cancelTouchTimer();
    };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerEnd, true);
    document.addEventListener("pointercancel", onPointerEnd, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerEnd, true);
      document.removeEventListener("pointercancel", onPointerEnd, true);
      document.removeEventListener("keydown", onKeyDown, true);
      cancelTouchTimer();
    };
  }, []);

  useLayoutEffect(() => {
    const container = planRef.current;
    const content = planContentRef.current;
    if (container === null || content === null) return;
    const markInputs = annotations.map((annotation) => ({ id: annotation.id, anchor: annotation }));
    const recompute = () => {
      const next = measurePlanMarks(container, content, markInputs);
      setMarks((previous) => (samePlanMarks(previous, next) ? previous : next));
    };
    recompute();
    const observer = new ResizeObserver(recompute);
    observer.observe(container);
    observer.observe(content);
    return () => observer.disconnect();
  }, [annotations, maximized, isCompactViewport, layoutVersion, planSource]);

  useLayoutEffect(() => {
    if (editorKey === null) {
      setEditorPosition((previous) => (previous === null ? previous : null));
      return;
    }
    repositionRef.current();
    const observer = new ResizeObserver(() => repositionRef.current());
    if (planRef.current !== null) observer.observe(planRef.current);
    if (planContentRef.current !== null) observer.observe(planContentRef.current);
    if (editorBoxRef.current !== null) observer.observe(editorBoxRef.current);
    return () => observer.disconnect();
  }, [annotations, busy, editorKey, editorMessage, error, isCompactViewport, layoutVersion, maximized, planSource, planTitle]);

  useEffect(() => {
    if (!editorOpen) return;
    const onViewportChange = () => repositionRef.current();
    const visualViewport = window.visualViewport;
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    visualViewport?.addEventListener("resize", onViewportChange);
    visualViewport?.addEventListener("scroll", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      visualViewport?.removeEventListener("resize", onViewportChange);
      visualViewport?.removeEventListener("scroll", onViewportChange);
    };
  }, [editorOpen]);

  useEffect(() => {
    if (editorKey === null) return;
    const note = noteRef.current;
    if (note === null) return;
    note.focus();
    if (note.ownerDocument.activeElement === note) return undefined;
    const frame = requestAnimationFrame(() => note.focus());
    return () => cancelAnimationFrame(frame);
  }, [editorKey]);

  // After saving, return focus to the saved annotation's highlight marker.
  useEffect(() => {
    const id = focusMarkRef.current;
    if (id === null) return;
    const marker = planRef.current?.querySelector<HTMLButtonElement>(`[data-annotation-id="${id}"]`);
    if (marker === null || marker === undefined) return;
    focusMarkRef.current = null;
    marker.focus();
  }, [annotations, marks]);

  const pickAnnotationAt = (clientX: number, clientY: number) => {
    if (busy) return;
    const container = planRef.current;
    if (container === null || marks.length === 0) return;
    const id = hitTestPlanMarks(marks, container, clientX, clientY);
    if (id !== null) openAnnotation(id);
  };

  const captureFocusAfterError = () => {
    const active = document.activeElement;
    focusAfterErrorRef.current =
      active instanceof HTMLElement && rootRef.current?.contains(active) ? active : null;
  };

  // Restore focus to the triggering control after submitting disables and then re-enables it.
  useEffect(() => {
    if (busy || error === null) return;
    const target = focusAfterErrorRef.current;
    focusAfterErrorRef.current = null;
    if (target !== null && target.isConnected) target.focus();
    else planRef.current?.focus();
  }, [busy, error]);

  const answer = async (value: JsonValue) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    captureFocusAfterError();
    setBusy(true);
    setError(null);
    try {
      await submit(value);
      setMaximized(false);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
      submittingRef.current = false;
    }
  };

  const closeAndCancel = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    captureFocusAfterError();
    setBusy(true);
    setError(null);
    try {
      await cancel();
      setMaximized(false);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
      submittingRef.current = false;
    }
  };

  const approve = () => answer({ verdict: "approved" });
  const requestChanges = () => {
    const trimmedComment = comment.trim();
    void answer({
      verdict: "changes_requested",
      // Client-only id/range stay local; the wire keeps quote, note and locator.
      annotations: annotations.map((annotation) => ({
        quote: annotation.quote,
        note: annotation.note,
        occurrence: annotation.occurrence,
        ...(annotation.prefix === undefined ? {} : { prefix: annotation.prefix }),
        ...(annotation.suffix === undefined ? {} : { suffix: annotation.suffix }),
      })),
      ...(trimmedComment === "" ? {} : { comment: trimmedComment }),
    });
  };
  const canRequestChanges = annotations.length > 0 || comment.trim() !== "";

  if (typeof parsed === "string") {
    return (
      <p role="alert" className="text-sm text-destructive">
        {parsed}
      </p>
    );
  }

  const body = (
    <div
      ref={rootRef}
      aria-busy={busy || undefined}
      className={
        maximized
          ? "flex min-h-0 flex-1 flex-col gap-3 text-sm"
          : "flex max-h-[70vh] min-h-0 flex-col gap-3 text-sm"
      }
    >
      {maximized ? (
        <DialogDescription className="sr-only">
          Review the plan, add annotations, and choose a verdict.
        </DialogDescription>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {maximized ? (
          <DialogTitle className="text-sm font-medium">{parsed.title ?? "Plan review"}</DialogTitle>
        ) : (
          <span className="font-medium">{parsed.title ?? "Plan review"}</span>
        )}
        <span className="order-last w-full text-xs text-muted-foreground sm:order-none sm:w-auto">
          Select text in the plan to comment on it.
        </span>
        <span className="ml-auto flex items-center gap-1">
          {annotations.length > 0 ? (
            <Button
              ref={summaryToggleRef}
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={summaryVisible}
              aria-controls={summaryVisible ? summaryId : undefined}
              disabled={busy}
              onClick={() => setSummaryOpen((value) => !value)}
            >
              <Icon name="LayoutList" aria-hidden className="size-3.5" />
              Annotations ({annotations.length})
            </Button>
          ) : null}
          <Button
            ref={setMaximizeButtonNode}
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              restoreMaximizeFocusRef.current = true;
              setMaximized((value) => !value);
            }}
            aria-label={maximized ? "Restore plan review" : "Maximize plan review"}
          >
            <Icon name={maximized ? "Minimize2" : "Maximize2"} aria-hidden className="size-3.5" />
            {maximized ? "Restore" : "Maximize"}
          </Button>
        </span>
      </div>

      <div
        className={
          isCompactViewport
            ? "relative flex min-h-[min(20rem,60vh)] min-w-0 flex-1"
            : "relative flex min-h-0 min-w-0 flex-1"
        }
      >
        <div
          ref={setPlanNode}
          role="region"
          aria-label="Plan"
          data-testid="plan-view"
          tabIndex={0}
          onMouseDown={() => {
            if (isRecentTouch()) return;
            capturedSelectionRef.current = false;
          }}
          onPointerUp={(event) => {
            if (event.pointerType === "mouse") return;
            capturedSelectionRef.current = false;
            if (touchSelectionChangedRef.current) captureSelectionIfChanged();
          }}
          onMouseUp={() => {
            if (isRecentTouch()) return;
            captureSelectionIfChanged();
          }}
          onKeyUp={(event) => {
            if (event.shiftKey) return;
            captureSelectionIfChanged();
          }}
          onClick={(event) => {
            if (capturedSelectionRef.current) {
              capturedSelectionRef.current = false;
              return;
            }
            pickAnnotationAt(event.clientX, event.clientY);
          }}
          className="relative min-h-8 min-w-0 flex-1 overflow-y-auto rounded-md border border-muted-foreground bg-background py-2 pl-8 pr-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div ref={setPlanContentNode} className="min-w-0">
            <PlanBody plan={parsed.plan} />
          </div>
          <PlanMarks
            marks={marks}
            activeId={activeAnnotationId}
            onPick={openAnnotation}
            disabled={busy}
          />
        </div>

        {summaryVisible ? (
          <div
            ref={summaryPanelRef}
            id={summaryId}
            role="region"
            aria-label="Annotation summary"
            className={
              isCompactViewport
                ? "absolute inset-x-2 bottom-2 z-20 flex max-h-[70%] min-w-0 flex-col gap-2 overflow-y-auto rounded-md border border-muted-foreground bg-background p-2 text-sm shadow-md"
                : "absolute right-2 top-2 z-20 flex max-h-[calc(100%-1rem)] w-64 max-w-[calc(100%-1rem)] min-w-0 flex-col gap-2 overflow-y-auto rounded-md border border-muted-foreground bg-background p-2 text-sm shadow-md"
            }
          >
            <p className="text-xs font-medium text-muted-foreground">
              Annotations ({annotations.length})
            </p>
            <ul className="flex flex-col gap-2">
              {annotations.map((annotation, index) => (
                <li key={annotation.id} className="rounded-md border border-muted-foreground p-2">
                  <button
                    type="button"
                    disabled={busy}
                    data-summary-entry
                    aria-label={`Edit annotation ${index + 1}: “${annotation.quote}” — ${annotation.note}`}
                    className="block w-full cursor-pointer rounded-sm text-left transition-colors hover:bg-muted/50 active:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => openAnnotation(annotation.id)}
                  >
                    <span className="flex items-start gap-2">
                      <span
                        aria-hidden
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] font-medium leading-none text-primary-foreground"
                      >
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 block text-xs text-muted-foreground underline underline-offset-2">
                          “{annotation.quote}”
                        </span>
                        <span className="mt-1 block whitespace-pre-wrap text-sm">
                          {annotation.note}
                        </span>
                      </span>
                    </span>
                    <span className="mt-1 flex items-center justify-end gap-1 text-xs text-muted-foreground">
                      <Icon name="Edit" aria-hidden className="size-3.5" />
                      Edit
                    </span>
                  </button>
                  <div className="mt-1 flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove annotation ${index + 1}`}
                      disabled={busy}
                      onClick={() => removeAnnotation(annotation.id)}
                    >
                      <Icon name="Trash2" aria-hidden className="size-3.5" />
                      Remove
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {editor !== null ? (
        <form
          ref={setEditorBoxNode}
          aria-label={editor.editId === null ? "Add annotation" : "Edit annotation"}
          onSubmit={(event) => {
            event.preventDefault();
            saveEditor();
          }}
          style={{
            left: editorPosition?.left ?? VIEWPORT_MARGIN,
            top: editorPosition?.top ?? VIEWPORT_MARGIN,
            ...(editorPosition === null
              ? {}
              : { maxWidth: editorPosition.maxWidth, maxHeight: editorPosition.maxHeight }),
          }}
          className="fixed z-50 flex max-h-[calc(100vh-1rem)] w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 overflow-y-auto rounded-md border border-muted-foreground bg-background p-2 text-sm shadow-md"
        >
          <div className="flex items-start justify-between gap-2">
            <p
              id={quoteFieldId}
              className="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap text-xs text-muted-foreground"
            >
              “{editor.anchor.quote}”
            </p>
            {editor.editId !== null ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="Close editor"
                disabled={busy}
                onClick={() => closeEditor("marker")}
                className="-mr-1 -mt-1 h-7 w-7 shrink-0 px-0"
              >
                <Icon name="X" aria-hidden className="size-3.5" />
              </Button>
            ) : null}
          </div>
          <label htmlFor={noteFieldId} className="text-xs font-medium">
            Note
          </label>
          <Textarea
            ref={noteRef}
            id={noteFieldId}
            aria-describedby={
              editorMessage !== null ? `${quoteFieldId} ${editorMessageId}` : quoteFieldId
            }
            autoFocus
            value={editor.note}
            onChange={(event) => {
              const value = event.target.value;
              setEditor((previous) => (previous === null ? previous : { ...previous, note: value }));
            }}
            rows={3}
            maxLength={ANCHOR_MAX_NOTE_LENGTH}
            placeholder="What should change here?"
            disabled={busy}
            className="border-muted-foreground"
          />
          {editorMessage !== null ? (
            <p id={editorMessageId} role="alert" className="text-xs text-destructive">
              {editorMessage}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-3">
            {editor.editId !== null ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`Remove annotation ${
                  annotations.findIndex((annotation) => annotation.id === editor.editId) + 1
                }`}
                disabled={busy}
                onClick={() => {
                  if (editor.editId !== null) removeAnnotation(editor.editId);
                }}
              >
                <Icon name="Trash2" aria-hidden className="size-3.5" />
                Remove
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => closeEditor("plan", "discard")}
              >
                <Icon name="X" aria-hidden className="size-3.5" />
                Discard
              </Button>
            )}
            <Button type="submit" size="sm" disabled={busy || editor.note.trim() === ""}>
              <Icon name="Check" aria-hidden className="size-3.5" />
              Save
            </Button>
          </div>
        </form>
      ) : null}

      <div className="flex flex-col gap-2 rounded-md border border-muted-foreground p-2">
        <label htmlFor={commentFieldId} className="text-xs font-medium">
          General comment
        </label>
        <Textarea
          id={commentFieldId}
          disabled={busy}
          maxLength={4000}
          className="resize-y border-muted-foreground text-sm"
          placeholder="Optional general comment"
          rows={2}
          value={comment}
          onChange={(event) => setComment(event.target.value)}
        />
        {busy ? (
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
            Submitting…
          </p>
        ) : null}
        {error !== null ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { void closeAndCancel(); }}>
            <Icon name="X" aria-hidden className="size-3.5" />
            Cancel
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !canRequestChanges}
            onClick={requestChanges}
            className="border-muted-foreground"
          >
            <Icon name="MessageSquare" aria-hidden className="size-3.5" />
            Request changes
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={approve}>
            <Icon name="Check" aria-hidden className="size-3.5" />
            Approve plan
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <Dialog
      open={maximized}
      onOpenChange={(open) => {
        if (open) {
          setMaximized(true);
          return;
        }
        if (busy) return;
        restoreMaximizeFocusRef.current = true;
        setMaximized(false);
      }}
    >
      {maximized ? (
        <DialogContent
          hideCloseButton
          style={{ animation: "none" }}
          aria-modal={isCompactViewport ? undefined : "true"}
          className={
            isCompactViewport
              ? "flex h-full min-h-0 flex-col gap-3 overflow-hidden px-4 py-4 text-sm"
              : "left-0 top-0 flex h-dvh max-h-dvh w-screen max-w-none translate-x-0 translate-y-0 grid-cols-1 gap-0 overflow-hidden rounded-none border-0 p-4 text-sm shadow-none sm:rounded-none data-[state=closed]:animate-none data-[state=open]:animate-none"
          }
          compactContentClassName="inset-0 mt-0 h-dvh max-h-dvh rounded-none rounded-t-none border-0 shadow-none [&>[data-persistent-drawer-handle]]:hidden"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            maximizeButtonRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          {body}
        </DialogContent>
      ) : (
        body
      )}
    </Dialog>
  );
}
