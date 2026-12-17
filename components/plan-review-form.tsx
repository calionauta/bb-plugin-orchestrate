import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { ANNOTATION_FORM_LIMIT, anchorFor, resolve, type PlanAnchor } from "@/lib/plan-anchor";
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

type Annotation = PlanAnchor & { id: string; note: string };
type PlanPayload = { plan: string; title?: string };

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
  const [pending, setPending] = useState<PlanAnchor | null>(null);
  const [note, setNote] = useState("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [marks, setMarks] = useState<ResolvedPlanMark[]>([]);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const nextAnnotationId = useRef(0);
  const planRef = useRef<HTMLDivElement>(null);
  const planContentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!maximized) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMaximized(false);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [maximized]);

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

  const captureSelection = () => {
    const content = planContentRef.current;
    if (content === null) return;
    const selection = window.getSelection();
    if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return;
    const model = planDomModel(content);
    const range = flatRangeFromDom(model, content, selection.getRangeAt(0));
    if (range === null) return;
    const anchor = anchorFor(model.segments, range);
    if (anchor === null) return;
    setPending(anchor);
    setNote("");
  };

  const addAnnotation = () => {
    const trimmed = note.trim();
    if (pending === null || trimmed === "") return;
    const annotation: Annotation = {
      ...pending,
      id: `a${++nextAnnotationId.current}`,
      note: trimmed,
    };
    setAnnotations((previous) => [...previous, annotation].slice(0, ANNOTATION_FORM_LIMIT));
    setPending(null);
    setNote("");
  };

  const revealAnnotation = (anchor: PlanAnchor) => {
    const container = planRef.current;
    const content = planContentRef.current;
    if (container === null || content === null) return;
    const model = planDomModel(content);
    const range = resolve(model.segments, anchor);
    if (range === null) return;
    const domRange = domRangeFromFlat(model, range);
    if (domRange === null) return;
    domRange.startContainer.parentElement?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(domRange);
  };

  const pickAnnotationAt = (clientX: number, clientY: number) => {
    const container = planRef.current;
    if (container === null || marks.length === 0) return;
    const id = hitTestPlanMarks(marks, container, clientX, clientY);
    if (id !== null) setActiveAnnotationId(id);
  };

  // Any verdict resolves the interaction, so the maximized overlay closes right away.
  const answer = async (value: JsonValue) => {
    if (busy) return;
    setMaximized(false);
    setBusy(true);
    setError(null);
    try {
      await submit(value);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  };

  const closeAndCancel = () => {
    if (busy) return;
    setMaximized(false);
    setBusy(true);
    setError(null);
    Promise.resolve(cancel()).catch((cause) => {
      setError(errorMessage(cause));
      setBusy(false);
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
      className={
        maximized
          ? "fixed inset-0 z-50 flex flex-col gap-3 bg-background p-4 text-sm"
          : "flex max-h-[70vh] min-h-0 flex-col gap-3 text-sm"
      }
    >
      <div className="flex items-center gap-2">
        <span className="font-medium">{parsed.title ?? "Plan review"}</span>
        <span className="hidden text-xs text-muted-foreground sm:inline">
          Select text in the plan to comment on it.
        </span>
        <span className="ml-auto">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setMaximized((value) => !value)}
            aria-label={maximized ? "Restore plan review" : "Maximize plan review"}
          >
            <Icon name={maximized ? "Minimize2" : "Maximize2"} aria-hidden className="size-3.5" />
            {maximized ? "Restore" : "Maximize"}
          </Button>
        </span>
      </div>

      <div className="flex min-h-0 flex-1 gap-3">
        <div
          ref={planRef}
          data-testid="plan-view"
          onMouseUp={captureSelection}
          onKeyUp={captureSelection}
          onClick={(event) => pickAnnotationAt(event.clientX, event.clientY)}
          className="relative min-h-8 min-w-0 flex-1 overflow-y-auto rounded-md border border-border bg-background py-2 pl-8 pr-3"
        >
          <div ref={planContentRef}>
            <PlanBody plan={parsed.plan} />
          </div>
          <PlanMarks marks={marks} activeId={activeAnnotationId} onPick={setActiveAnnotationId} />
        </div>

        <aside
          aria-label="Annotations"
          className="flex w-64 shrink-0 flex-col gap-2 overflow-y-auto border-l border-border pl-3"
        >
          {pending !== null ? (
            <form
              className="flex flex-col gap-1 rounded-md border border-border p-2"
              onSubmit={(event) => {
                event.preventDefault();
                addAnnotation();
              }}
            >
              <p className="line-clamp-2 text-xs text-muted-foreground">“{pending.quote}”</p>
              <textarea
                autoFocus
                aria-label="Annotation"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                rows={2}
                placeholder="What should change here?"
                className="w-full resize-y rounded-md border border-input bg-background px-2 py-1 text-sm"
              />
              <div className="flex justify-end gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setPending(null);
                    setNote("");
                  }}
                >
                  <Icon name="X" aria-hidden className="size-3.5" />
                  Discard
                </Button>
                <Button type="submit" size="sm" disabled={note.trim() === ""}>
                  <Icon name="Plus" aria-hidden className="size-3.5" />
                  Add annotation
                </Button>
              </div>
            </form>
          ) : null}

          {annotations.map((annotation, index) => (
            <div key={annotation.id} className="rounded-md border border-border p-2">
              <button
                type="button"
                className="line-clamp-2 text-left text-xs text-muted-foreground underline-offset-2 hover:underline"
                onClick={() => revealAnnotation(annotation)}
              >
                “{annotation.quote}”
              </button>
              <p className="mt-1 whitespace-pre-wrap text-sm">{annotation.note}</p>
              <div className="mt-1 flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setAnnotations((previous) => previous.filter((_, at) => at !== index))}
                >
                  <Icon name="Trash2" aria-hidden className="size-3.5" />
                  Remove
                </Button>
              </div>
            </div>
          ))}

          <textarea
            aria-label="General comment"
            className="w-full resize-y rounded-md border border-input bg-background px-2 py-1 text-sm"
            placeholder="General comment (optional)"
            rows={2}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
        </aside>
      </div>

      <div className="flex items-center gap-2">
        {error !== null ? (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        ) : null}
        <span className="ml-auto" />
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
  );

  return maximized ? createPortal(body, document.body) : body;
}
