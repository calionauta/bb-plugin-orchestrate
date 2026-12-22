import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const COMMENT_MAX = 4000;

/** The general comment, busy/error status and verdict actions shared by both plan review surfaces. */
export function PlanReviewResponse({
  comment,
  onCommentChange,
  busy,
  error,
  onCancel,
  cancelLabel = "Cancel",
  extraActions,
  onRequestChanges,
  requestDisabled,
  onApprove,
  approveLabel,
  busyLabel = "Submitting…",
  className,
}: {
  comment: string;
  onCommentChange: (value: string) => void;
  busy: boolean;
  error: string | null;
  onCancel: () => void | Promise<void>;
  cancelLabel?: string;
  extraActions?: ReactNode;
  onRequestChanges: () => void | Promise<void>;
  requestDisabled: boolean;
  onApprove: () => void | Promise<void>;
  approveLabel: string;
  busyLabel?: string;
  className?: string;
}) {
  const commentId = useId();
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
      {busy ? (
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {busyLabel}
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void onCancel()}>
          <Icon name="X" aria-hidden className="size-3.5" />
          {cancelLabel}
        </Button>
        {extraActions}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || requestDisabled}
          onClick={() => void onRequestChanges()}
          className="border-muted-foreground"
        >
          <Icon name="MessageSquare" aria-hidden className="size-3.5" />
          Request changes
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => void onApprove()}>
          <Icon name="Check" aria-hidden className="size-3.5" />
          {approveLabel}
        </Button>
      </div>
    </div>
  );
}
