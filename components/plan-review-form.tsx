import { useCallback, useEffect, useRef, useState } from "react";
import type { JsonValue, PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import type { PlanReviewAnnotation } from "@/lib/plan-editor";
import { planReviewFeedbackPayload } from "@/lib/plan-editor";
import { AnnotatedPlan } from "./plan-annotations";
import { PlanReviewResponse, type PlanReviewPending } from "./plan-review-response";

export { PlanBody, splitMermaid } from "./plan-annotations";

type Annotation = PlanReviewAnnotation;
type PlanPayload = { plan: string; title?: string };

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

function parsePayload(payload: JsonValue): PlanPayload | string {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return "The review payload is not an object.";
  const source = payload as Record<string, JsonValue>;
  if (typeof source.plan !== "string" || source.plan.trim() === "") return "The review payload has no plan.";
  return { plan: source.plan, ...(typeof source.title === "string" ? { title: source.title } : {}) };
}

export function PlanReviewForm({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = parsePayload(interaction.payload);
  const isCompactViewport = useIsCompactViewport();
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [comment, setComment] = useState("");
  const [pending, setPending] = useState<PlanReviewPending | null>(null);
  const busy = pending !== null;
  const [error, setError] = useState<string | null>(null);
  const [maximized, setMaximized] = useState(false);
  const submittingRef = useRef(false);
  const focusAfterErrorRef = useRef<HTMLElement | null>(null);
  const maximizeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreMaximizeFocusRef = useRef(false);
  const restoreFocusFrameRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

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
    else rootRef.current?.querySelector<HTMLElement>('[data-testid="plan-view"]')?.focus();
  }, [busy, error]);

  const answer = async (value: JsonValue, action: PlanReviewPending) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    captureFocusAfterError();
    setPending(action);
    setError(null);
    try {
      await submit(value);
      setMaximized(false);
    } catch (cause) {
      setError(errorMessage(cause));
      setPending(null);
      submittingRef.current = false;
    }
  };

  const closeAndCancel = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    captureFocusAfterError();
    setPending("cancel");
    setError(null);
    try {
      await cancel();
      setMaximized(false);
    } catch (cause) {
      setError(errorMessage(cause));
      setPending(null);
      submittingRef.current = false;
    }
  };

  const approve = () => answer({ verdict: "approved" }, "approve");
  const requestChanges = () => {
    void answer({ verdict: "changes_requested", ...planReviewFeedbackPayload(annotations, comment) }, "changes");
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
      <AnnotatedPlan
        plan={parsed.plan}
        annotations={annotations}
        onAnnotationsChange={setAnnotations}
        disabled={busy}
        leading={
          maximized ? (
            <DialogTitle className="text-sm font-medium">{parsed.title ?? "Plan review"}</DialogTitle>
          ) : (
            <span className="font-medium">{parsed.title ?? "Plan review"}</span>
          )
        }
        trailing={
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
        }
        onEscapeIdle={
          maximized
            ? () => {
                if (busy) return;
                restoreMaximizeFocusRef.current = true;
                setMaximized(false);
              }
            : undefined
        }
      />

      <PlanReviewResponse
        comment={comment}
        onCommentChange={setComment}
        busy={busy}
        pending={pending}
        error={error}
        onCancel={closeAndCancel}
        onRequestChanges={requestChanges}
        requestDisabled={!canRequestChanges}
        onApprove={approve}
        approveLabel="Approve plan"
      />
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
