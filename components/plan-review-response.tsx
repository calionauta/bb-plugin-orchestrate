import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const COMMENT_MAX = 4000;

export type PlanReviewPending = "cancel" | "changes" | "approve";

/** The general comment, error and verdict actions shared by both plan review surfaces. */
export function PlanReviewResponse({
  comment,
  onCommentChange,
  busy,
  pending = null,
  error,
  onCancel,
  cancelLabel = "Cancel",
  extraActions,
  onRequestChanges,
  requestDisabled,
  onApprove,
  approveLabel,
  approveDisabled = false,
  className,
}: {
  comment: string;
  onCommentChange: (value: string) => void;
  /** Disables the review controls while any action is in flight. */
  busy: boolean;
  /** Which button started the in-flight request, so it can show its own progress. */
  pending?: PlanReviewPending | null;
  error: string | null;
  onCancel: () => void | Promise<void>;
  cancelLabel?: string;
  extraActions?: ReactNode;
  onRequestChanges: () => void | Promise<void>;
  requestDisabled: boolean;
  onApprove: () => void | Promise<void>;
  approveLabel: string;
  approveDisabled?: boolean;
  className?: string;
}) {
  const commentId = useId();
  const icon = (action: PlanReviewPending, idle: "X" | "MessageSquare" | "Check") => (
    <Icon
      name={pending === action ? "Loader" : idle}
      aria-hidden
      className={cn("size-3.5", pending === action && "animate-spin")}
    />
  );
  return (
    <div className={cn("flex flex-col gap-2 rounded-md border border-muted-foreground p-2", className)}>
      <label htmlFor={commentId} className="text-xs font-medium">
        General comment
      </label>
      <Textarea
        id={commentId}
        disabled={busy}
        maxLength={COMMENT_MAX}
        className="resize-y border-muted-foreground text-sm"
        placeholder="Optional general comment"
        rows={2}
        value={comment}
        onChange={(event) => onCommentChange(event.target.value)}
      />
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          aria-busy={pending === "cancel" || undefined}
          onClick={() => void onCancel()}
        >
          {icon("cancel", "X")}
          {pending === "cancel" ? "Closing…" : cancelLabel}
        </Button>
        {extraActions}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || requestDisabled}
          aria-busy={pending === "changes" || undefined}
          onClick={() => void onRequestChanges()}
          className="border-muted-foreground"
        >
          {icon("changes", "MessageSquare")}
          {pending === "changes" ? "Sending…" : "Request changes"}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || approveDisabled}
          aria-busy={pending === "approve" || undefined}
          onClick={() => void onApprove()}
        >
          {icon("approve", "Check")}
          {pending === "approve" ? "Approving…" : approveLabel}
        </Button>
      </div>
    </div>
  );
}
