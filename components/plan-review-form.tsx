import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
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
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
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
import { usePortalScopeProps } from "@/lib/portal-scope";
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
  const portalScopeProps = usePortalScopeProps();
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [editor, setEditor] = useState<EditorDraft | null>(null);
  const [editorMessage, setEditorMessage] = useState<string | null>(null);
  const [editorPosition, setEditorPosition] = useState<{ left: number; top: number } | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [marks, setMarks] = useState<ResolvedPlanMark[]>([]);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const nextAnnotationId = useRef(0);
  const nextEditorToken = useRef(0);
  const submittingRef = useRef(false);
  const capturedSelectionRef = useRef(false);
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
  const commentFieldId = useId();
  const summaryId = useId();
  const planRef = useRef<HTMLDivElement>(null);
  const planContentRef = useRef<HTMLDivElement>(null);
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
    focus: "marker" | "plan" | null = "plan",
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
    if (focus === "marker" && editId !== null) focusMarker(editId);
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

  const captureKeyboardSelection = () => {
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
    setActiveAnnotationId(result.id);
    closeEditor(null, "discard");
  };

  const removeAnnotation = (id: string) => {
    if (busy) return;
    draftsRef.current.delete(`id:${id}`);
    setAnnotations((previous) => removePlanAnnotation(previous, id));
    setEditorMessage(null);
    if (editor !== null && editor.editId === id) closeEditor("plan", "discard");
    else if (editor !== null) noteRef.current?.focus();
    else planRef.current?.focus();
    if (activeAnnotationId === id) setActiveAnnotationId(null);
  };

  const repositionEditor = () => {
    const box = editorBoxRef.current;
    if (box === null || editor === null) return;
    const rect = box.getBoundingClientRect();
    const viewport = {
      width: document.documentElement.clientWidth || window.innerWidth,
      height: window.innerHeight,
    };
    const next = placeEditorNear(anchorClientRect(editor.anchor), rect, viewport);
    setEditorPosition((previous) =>
      previous !== null && previous.left === next.left && previous.top === next.top ? previous : next,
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
      setMaximized(false);
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [editor, summaryOpen, maximized, busy]);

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
    const onSelectionChange = () => {
      const last = lastCapturedRangeRef.current;
      if (last === null) return;
      const selection = window.getSelection();
      if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
        lastCapturedRangeRef.current = null;
        return;
      }
      if (!sameDomRange(selection.getRangeAt(0), last)) lastCapturedRangeRef.current = null;
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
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
  });

  useLayoutEffect(() => {
    if (editor === null) {
      setEditorPosition((previous) => (previous === null ? previous : null));
      return;
    }
    repositionRef.current();
  });

  useEffect(() => {
    if (!editorOpen) return;
    const onViewportChange = () => repositionRef.current();
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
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

  // Any verdict resolves the interaction, so the maximized overlay closes right away.
  const answer = async (value: JsonValue) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setMaximized(false);
    setBusy(true);
    setError(null);
    try {
      await submit(value);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
      submittingRef.current = false;
    }
  };

  const closeAndCancel = () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setMaximized(false);
    setBusy(true);
    setError(null);
    Promise.resolve(cancel()).catch((cause) => {
      setError(errorMessage(cause));
      setBusy(false);
      submittingRef.current = false;
    });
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
      {...(maximized ? portalScopeProps : {})}
      role={maximized ? "dialog" : undefined}
      aria-label={maximized ? "Plan review (maximized)" : undefined}
      aria-busy={busy || undefined}
      className={
        maximized
          ? "fixed inset-0 z-50 flex flex-col gap-3 bg-background p-4 text-sm"
          : "flex max-h-[70vh] min-h-0 flex-col gap-3 text-sm"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{parsed.title ?? "Plan review"}</span>
        <span className="hidden text-xs text-muted-foreground sm:inline">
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
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setMaximized((value) => !value)}
            aria-label={maximized ? "Restore plan review" : "Maximize plan review"}
          >
            <Icon name={maximized ? "Minimize2" : "Maximize2"} aria-hidden className="size-3.5" />
            {maximized ? "Restore" : "Maximize"}
          </Button>
        </span>
      </div>

      <div className="relative flex min-h-0 flex-1">
        <div
          ref={planRef}
          data-testid="plan-view"
          tabIndex={0}
          onMouseDown={() => {
            capturedSelectionRef.current = false;
          }}
          onMouseUp={captureSelection}
          onKeyUp={(event) => {
            if (event.shiftKey) return;
            captureKeyboardSelection();
          }}
          onClick={(event) => {
            if (capturedSelectionRef.current) {
              capturedSelectionRef.current = false;
              return;
            }
            pickAnnotationAt(event.clientX, event.clientY);
          }}
          className="relative min-h-8 min-w-0 flex-1 overflow-y-auto rounded-md border border-border bg-background py-2 pl-8 pr-3 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <div ref={planContentRef}>
            <PlanBody plan={parsed.plan} />
          </div>
          <PlanMarks marks={marks} activeId={activeAnnotationId} onPick={openAnnotation} />
        </div>

        {summaryVisible ? (
          <div
            ref={summaryPanelRef}
            id={summaryId}
            role="region"
            aria-label="Annotation summary"
            className="absolute right-2 top-2 z-20 flex max-h-[calc(100%-1rem)] w-64 max-w-[calc(100%-1rem)] flex-col gap-2 overflow-y-auto rounded-md border border-border bg-background p-2 text-sm shadow-md"
          >
            <p className="text-xs font-medium text-muted-foreground">
              Annotations ({annotations.length})
            </p>
            <ul className="flex flex-col gap-2">
              {annotations.map((annotation, index) => (
                <li key={annotation.id} className="rounded-md border border-border p-2">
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
                      onClick={() => {
                        const remaining = annotations.length - 1;
                        if (remaining > 0) focusSummaryEntryRef.current = Math.min(index, remaining - 1);
                        removeAnnotation(annotation.id);
                      }}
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
          ref={editorBoxRef}
          aria-label={editor.editId === null ? "Add annotation" : "Edit annotation"}
          onSubmit={(event) => {
            event.preventDefault();
            saveEditor();
          }}
          style={{
            left: editorPosition?.left ?? VIEWPORT_MARGIN,
            top: editorPosition?.top ?? VIEWPORT_MARGIN,
          }}
          className="fixed z-50 flex max-h-[calc(100vh-1rem)] w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 overflow-y-auto rounded-md border border-border bg-background p-2 text-sm shadow-md"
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

      <div className="flex flex-col gap-2 rounded-md border border-border p-2">
        <label htmlFor={commentFieldId} className="text-xs font-medium">
          General comment
        </label>
        <Textarea
          id={commentFieldId}
          disabled={busy}
          maxLength={4000}
          className="resize-y text-sm"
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
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={closeAndCancel}>
            <Icon name="X" aria-hidden className="size-3.5" />
            Cancel
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !canRequestChanges}
            onClick={requestChanges}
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

  return maximized ? createPortal(body, document.body) : body;
}
