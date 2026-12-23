import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  GOAL_ATTACHMENT_MAX_BYTES,
  GOAL_ATTACHMENT_MAX_COUNT,
  GOAL_ATTACHMENTS_TOTAL_MAX_BYTES,
  GOAL_DONE_WHEN_MAX,
  GOAL_LIMITS_MAX,
  GOAL_OBJECTIVE_MAX,
  GOAL_OBJECTIVE_MIN,
  GOAL_PLAN_INPUT_MAX,
  formatBytes,
  moveGoalObjectiveOverflowToPlan,
  sanitizeGoalAttachmentName,
  utf8ByteLength,
  validateGoalAttachment,
  type GoalAttachment,
  type GoalInputValues,
} from "@/lib/goal-inputs";

export function GoalInputsFields({
  value,
  onChange,
  disabled = false,
}: {
  value: GoalInputValues;
  onChange: (patch: Partial<GoalInputValues>) => void;
  disabled?: boolean;
}) {
  const fieldId = useId();
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const objectiveLength = value.objective.trim().length;
  const doneWhenLength = value.doneWhen.trim().length;
  const limitsLength = value.limits.trim().length;
  const planLength = value.planInput.trim().length;
  const objectiveOver = objectiveLength > GOAL_OBJECTIVE_MAX;
  const doneWhenOver = doneWhenLength > GOAL_DONE_WHEN_MAX;
  const limitsOver = limitsLength > GOAL_LIMITS_MAX;
  const planOver = planLength > GOAL_PLAN_INPUT_MAX;
  const exceedsObjective = value.objective.trim().length > GOAL_OBJECTIVE_MAX;
  const movedInputs = exceedsObjective ? moveGoalObjectiveOverflowToPlan(value) : null;
  const attachedBytes = value.attachments.reduce(
    (total, attachment) => total + utf8ByteLength(attachment.content),
    0,
  );

  const addFiles = async (files: FileList | null) => {
    if (files === null || files.length === 0) return;
    setFileError(null);
    setFileBusy(true);
    try {
      const next = [...value.attachments];
      const issues: string[] = [];
      let totalBytes = attachedBytes;
      for (const file of Array.from(files)) {
        if (next.length >= GOAL_ATTACHMENT_MAX_COUNT) {
          issues.push(`Only ${GOAL_ATTACHMENT_MAX_COUNT} files can be attached; ignore "${file.name}".`);
          continue;
        }
        if (file.size > GOAL_ATTACHMENT_MAX_BYTES) {
          issues.push(
            `"${file.name}" is ${formatBytes(file.size)}; each file must be at most ${formatBytes(GOAL_ATTACHMENT_MAX_BYTES)}.`,
          );
          continue;
        }
        if (totalBytes + file.size > GOAL_ATTACHMENTS_TOTAL_MAX_BYTES) {
          issues.push(
            `"${file.name}" would exceed the ${formatBytes(GOAL_ATTACHMENTS_TOTAL_MAX_BYTES)} total attachment limit.`,
          );
          continue;
        }
        let content: string;
        try {
          content = await file.text();
        } catch {
          issues.push(`"${file.name}" could not be read as text.`);
          continue;
        }
        const attachment: GoalAttachment = {
          name: sanitizeGoalAttachmentName(file.name),
          content,
        };
        const issue = validateGoalAttachment(attachment);
        if (issue !== null) {
          issues.push(issue);
          continue;
        }
        next.push(attachment);
        totalBytes += utf8ByteLength(content);
      }
      if (issues.length > 0) setFileError(issues.join(" "));
      if (next.length !== value.attachments.length) onChange({ attachments: next });
    } finally {
      setFileBusy(false);
    }
  };

  return (
    <div className="grid gap-3">
      <div className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={`${fieldId}-objective`} className="text-xs font-medium text-foreground">
            Goal
          </label>
          <span
            aria-hidden
            className={`text-[11px] tabular-nums ${objectiveOver ? "text-destructive" : "text-muted-foreground"}`}
          >
            {objectiveLength}/{GOAL_OBJECTIVE_MAX}
          </span>
        </div>
        <Textarea
          id={`${fieldId}-objective`}
          rows={3}
          required
          aria-invalid={objectiveOver || undefined}
          placeholder="What should exist when this is done?"
          value={value.objective}
          disabled={disabled}
          onChange={(event) => onChange({ objective: event.target.value })}
          className="text-xs"
        />
        <p className="text-xs leading-relaxed text-muted-foreground">
          Keep the goal short ({GOAL_OBJECTIVE_MIN}–{GOAL_OBJECTIVE_MAX} characters). Put a detailed
          plan or specification in the starting plan/spec below.
        </p>
        {!exceedsObjective ? null : movedInputs !== null ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-destructive">Goal is over {GOAL_OBJECTIVE_MAX} characters.</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => onChange({ objective: movedInputs.objective, planInput: movedInputs.planInput })}
              className="border-muted-foreground"
            >
              <Icon name="ArrowDown" aria-hidden className="size-3.5" />
              Move overflow to starting plan/spec
            </Button>
          </div>
        ) : (
          <p className="text-xs leading-relaxed text-destructive">
            The extra text would exceed the starting plan/spec limit too; shorten the goal or move
            part of it manually.
          </p>
        )}
      </div>

      <div className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={`${fieldId}-done-when`} className="text-xs font-medium text-foreground">
            Final verification command (optional)
          </label>
          <span
            aria-hidden
            className={`text-[11px] tabular-nums ${doneWhenOver ? "text-destructive" : "text-muted-foreground"}`}
          >
            {doneWhenLength}/{GOAL_DONE_WHEN_MAX}
          </span>
        </div>
        <Input
          id={`${fieldId}-done-when`}
          aria-invalid={doneWhenOver || undefined}
          placeholder="e.g. npm test"
          value={value.doneWhen}
          disabled={disabled}
          onChange={(event) => onChange({ doneWhen: event.target.value })}
          className="h-8 font-mono text-xs"
        />
        <p className="text-xs leading-relaxed text-muted-foreground">
          One shell command run from the project root (not an acceptance description); exit 0 proves
          the whole goal after every card is green. Per-card acceptance checks are drafted by the
          planner. Invalid shell syntax is rejected before the goal starts.
        </p>
      </div>

      <div className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={`${fieldId}-limits`} className="text-xs font-medium text-foreground">
            Constraints / non-goals (optional)
          </label>
          <span
            aria-hidden
            className={`text-[11px] tabular-nums ${limitsOver ? "text-destructive" : "text-muted-foreground"}`}
          >
            {limitsLength}/{GOAL_LIMITS_MAX}
          </span>
        </div>
        <Textarea
          id={`${fieldId}-limits`}
          rows={2}
          aria-invalid={limitsOver || undefined}
          placeholder="Scope boundaries, design constraints, things not to change…"
          value={value.limits}
          disabled={disabled}
          onChange={(event) => onChange({ limits: event.target.value })}
          className="text-xs"
        />
        <p className="text-xs leading-relaxed text-muted-foreground">
          Advisory guidance for the planner. Protected files are proposed in the plan and enforced by
          the runner.
        </p>
      </div>

      <div className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={`${fieldId}-plan`} className="text-xs font-medium text-foreground">
            Starting plan / spec (optional)
          </label>
          <span
            aria-hidden
            className={`text-[11px] tabular-nums ${planOver ? "text-destructive" : "text-muted-foreground"}`}
          >
            {planLength}/{GOAL_PLAN_INPUT_MAX}
          </span>
        </div>
        <Textarea
          id={`${fieldId}-plan`}
          rows={4}
          aria-invalid={planOver || undefined}
          placeholder="Paste a detailed plan, spec, acceptance criteria, or references. The planner refines it against the repo."
          value={value.planInput}
          disabled={disabled}
          onChange={(event) => onChange({ planInput: event.target.value })}
          className="min-h-24 resize-y font-mono text-xs"
        />
        <p className="text-xs leading-relaxed text-muted-foreground">
          Starting material, not an approved plan: the planner checks it against the repo, fills gaps,
          and drafts cards and Definition of Done for you to review before anything runs.
        </p>
      </div>

      <div className="grid gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={`${fieldId}-files`} className="text-xs font-medium text-foreground">
            Plan files (optional)
          </label>
          <span className="text-[11px] text-muted-foreground">
            {value.attachments.length}/{GOAL_ATTACHMENT_MAX_COUNT} files · {formatBytes(attachedBytes)}/
            {formatBytes(GOAL_ATTACHMENTS_TOTAL_MAX_BYTES)}
          </span>
        </div>
        <input
          id={`${fieldId}-files`}
          type="file"
          multiple
          disabled={disabled || fileBusy}
          accept=".md,.markdown,.txt,.json,.jsonl,.yaml,.yml,.toml,.xml,.csv,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.css,.html,.sh,.cfg,.ini,.log,.sql,text/*"
          aria-describedby={`${fieldId}-files-help`}
          className="block w-full cursor-pointer rounded-md border border-input bg-background px-2 py-1.5 text-xs file:mr-2 file:cursor-pointer file:rounded file:border-0 file:bg-muted file:px-2 file:py-1 file:text-xs file:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          onChange={(event) => {
            const picker = event.currentTarget;
            void addFiles(picker.files).finally(() => {
              picker.value = "";
            });
          }}
        />
        <p id={`${fieldId}-files-help`} className="text-xs leading-relaxed text-muted-foreground">
          Text files only: up to {GOAL_ATTACHMENT_MAX_COUNT} files, {formatBytes(GOAL_ATTACHMENT_MAX_BYTES)}{" "}
          each, {formatBytes(GOAL_ATTACHMENTS_TOTAL_MAX_BYTES)} total. PDFs and images are not parsed;
          paste the relevant text instead.
        </p>
        {fileBusy ? (
          <p role="status" className="text-xs text-muted-foreground">
            Reading files…
          </p>
        ) : null}
        {fileError !== null ? (
          <p role="alert" className="text-xs leading-relaxed text-destructive">
            {fileError}
          </p>
        ) : null}
        {value.attachments.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {value.attachments.map((attachment, index) => (
              <li
                key={`${attachment.name}-${index}`}
                className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2 py-1 text-xs"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Icon name="Paperclip" aria-hidden className="size-3.5 shrink-0" />
                  <span className="truncate" title={attachment.name}>
                    {attachment.name}
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {formatBytes(utf8ByteLength(attachment.content))}
                  </span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={disabled || fileBusy}
                  aria-label={`Remove ${attachment.name}`}
                  onClick={() =>
                    onChange({ attachments: value.attachments.filter((_, item) => item !== index) })
                  }
                  className="h-6 shrink-0 px-1.5 text-[11px]"
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

export type { GoalInputValues };
