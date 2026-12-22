import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { Button } from "@/components/ui/button";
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

const sameDomRange = (left: Range, right: Range): boolean =>
  left.startContainer === right.startContainer &&
  left.startOffset === right.startOffset &&
  left.endContainer === right.endContainer &&
  left.endOffset === right.endOffset;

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

/** Plan text with inline annotations. Controlled: the parent owns annotations and persistence. */
export function AnnotatedPlan({
  plan,
  annotations,
  onAnnotationsChange,
  disabled = false,
  leading,
  trailing,
  onEscapeIdle,
  className = "",
}: {
  plan: string;
  annotations: readonly Annotation[];
  onAnnotationsChange: (next: Annotation[]) => void;
  disabled?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  onEscapeIdle?: () => void;
  className?: string;
}) {
  const busy = disabled;
  const isCompactViewport = useIsCompactViewport();
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [editorMessage, setEditorMessage] = useState<string | null>(null);
  const [editorPosition, setEditorPosition] = useState<EditorPosition | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [marks, setMarks] = useState<ResolvedPlanMark[]>([]);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const nextAnnotationId = useRef(0);
  const nextEditorToken = useRef(0);
  const capturedSelectionRef = useRef(false);
  const touchPointerActiveRef = useRef(false);
  const touchSelectionChangedRef = useRef(false);
  const lastTouchInputAtRef = useRef(0);
  const touchSelectionTimerRef = useRef<number | null>(null);
  const captureSelectionRef = useRef<() => void>(() => {});
  const focusMarkRef = useRef<string | null>(null);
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
  const summaryId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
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
  const isRecentTouch = () =>
    lastTouchInputAtRef.current !== 0 && performance.now() - lastTouchInputAtRef.current < 500;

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
    onAnnotationsChange(result.annotations);
    focusMarkRef.current = result.id;
    closeEditor(null, "discard");
  };

  const removeAnnotation = (id: string) => {
    if (busy) return;
    const index = annotations.findIndex((annotation) => annotation.id === id);
    const remaining = annotations.length - 1;
    draftsRef.current.delete(`id:${id}`);
    onAnnotationsChange(removePlanAnnotation(annotations, id));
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
    const root = rootRef.current;
    if (box === null || root === null || editor === null) return;
    const rect = box.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    // Keep the editor inside this component, so it also works inside transformed dialogs.
    const bounds = { width: rootRect.width, height: rootRect.height };
    const rawSelection = anchorClientRect(editor.anchor);
    const selection =
      rawSelection === null
        ? null
        : {
            left: rawSelection.left - rootRect.left,
            right: rawSelection.right - rootRect.left,
            top: rawSelection.top - rootRect.top,
          };
    const placed = placeEditorNear(selection, rect, bounds);
    const next: EditorPosition = {
      left: placed.left,
      top: placed.top,
      maxWidth: Math.max(0, bounds.width - VIEWPORT_MARGIN * 2),
      maxHeight: Math.max(0, bounds.height - VIEWPORT_MARGIN * 2),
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

  // Escape closes the editor first, then the annotation summary; otherwise the parent may act.
  useEffect(() => {
    if (editor === null && !summaryOpen && onEscapeIdle === undefined) return;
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
      onEscapeIdle?.();
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [editor, summaryOpen, busy, onEscapeIdle]);

  useEffect(() => {
    if (annotations.length === 0) setSummaryOpen(false);
    if (editor?.editId != null && !annotations.some((item) => item.id === editor.editId)) {
      setEditor(null);
      setEditorMessage(null);
    }
    if (activeAnnotationId !== null && !annotations.some((item) => item.id === activeAnnotationId)) {
      setActiveAnnotationId(null);
    }
  }, [annotations, editor?.editId, activeAnnotationId]);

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
  }, [annotations, isCompactViewport, layoutVersion, plan]);

  useLayoutEffect(() => {
    if (editorKey === null) {
      setEditorPosition((previous) => (previous === null ? previous : null));
      return;
    }
    repositionRef.current();
    const observer = new ResizeObserver(() => repositionRef.current());
    if (rootRef.current !== null) observer.observe(rootRef.current);
    if (planRef.current !== null) observer.observe(planRef.current);
    if (planContentRef.current !== null) observer.observe(planContentRef.current);
    if (editorBoxRef.current !== null) observer.observe(editorBoxRef.current);
    return () => observer.disconnect();
  }, [annotations, busy, editorKey, editorMessage, isCompactViewport, layoutVersion, plan]);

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

  return (
    <div
      ref={rootRef}
      aria-busy={busy || undefined}
      className={`relative flex min-h-0 min-w-0 flex-1 flex-col gap-3 text-sm ${className}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {leading}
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
          {trailing}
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
            <PlanBody plan={plan} />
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
          className="absolute z-30 flex max-h-[calc(100vh-1rem)] w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 overflow-y-auto rounded-md border border-muted-foreground bg-background p-2 text-sm shadow-md"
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
    </div>
  );
}
