// Pure goal/Run input model shared by the Goal dialog, RPCs, CLI and planner.
// A goal starts from intent, from a detailed plan/spec, or from both; attached
// text files and a long plan input are starting material for the planner, never
// the approved plan itself.

export const GOAL_OBJECTIVE_MIN = 3;
export const GOAL_OBJECTIVE_MAX = 600;
export const GOAL_DONE_WHEN_MAX = 1000;
export const GOAL_LIMITS_MAX = 1000;
export const GOAL_PLAN_INPUT_MAX = 20000;
export const GOAL_ATTACHMENT_MAX_COUNT = 5;
export const GOAL_ATTACHMENT_MAX_BYTES = 64 * 1024;
export const GOAL_ATTACHMENTS_TOTAL_MAX_BYTES = 128 * 1024;

export type GoalAttachment = { name: string; content: string };

export type GoalInputValues = {
  objective: string;
  doneWhen: string;
  limits: string;
  planInput: string;
  attachments: GoalAttachment[];
};

export type GoalInputPatch = Partial<GoalInputValues>;

export type GoalInputsViewShape = {
  objective: string;
  doneWhen: string;
  limits: string;
  planInput?: string;
  attachments?: readonly GoalAttachment[];
};

export function emptyGoalInputs(): GoalInputValues {
  return { objective: "", doneWhen: "", limits: "", planInput: "", attachments: [] };
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function sanitizeGoalAttachmentName(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return cleaned === "" ? "attachment.txt" : cleaned;
}

export function normalizeGoalInputs(input: Partial<GoalInputValues>): GoalInputValues {
  return {
    objective: (input.objective ?? "").trim(),
    doneWhen: (input.doneWhen ?? "").trim(),
    limits: (input.limits ?? "").trim(),
    planInput: (input.planInput ?? "").trim(),
    attachments: (input.attachments ?? []).map((attachment) => ({
      name: sanitizeGoalAttachmentName(attachment.name ?? ""),
      content: attachment.content ?? "",
    })),
  };
}

/**
 * Move pasted text beyond the short objective limit into the starting plan/spec.
 * Returns null when the objective fits or the combined plan/spec would exceed its limit.
 */
export function moveGoalObjectiveOverflowToPlan(input: GoalInputValues): GoalInputValues | null {
  const objective = input.objective.trim();
  if (objective.length <= GOAL_OBJECTIVE_MAX) return null;
  const overflow = objective.slice(GOAL_OBJECTIVE_MAX).trim();
  const planInput =
    input.planInput.trim() === "" ? overflow : `${input.planInput.trimEnd()}\n\n${overflow}`;
  if (planInput.length > GOAL_PLAN_INPUT_MAX) return null;
  return normalizeGoalInputs({ ...input, objective: objective.slice(0, GOAL_OBJECTIVE_MAX), planInput });
}

export function goalInputsFromView(view: GoalInputsViewShape): GoalInputValues {
  return normalizeGoalInputs({
    objective: view.objective,
    doneWhen: view.doneWhen,
    limits: view.limits,
    planInput: view.planInput ?? "",
    attachments: view.attachments ? [...view.attachments] : [],
  });
}

export function validateGoalAttachment(attachment: GoalAttachment): string | null {
  if (attachment.name.trim() === "") return "Attachment name is required.";
  if (attachment.content.includes("\0")) {
    return `Attachment "${attachment.name}" looks binary; attach a text plan/spec file (Markdown, text, JSON, YAML).`;
  }
  if (attachment.content.trim() === "") {
    return `Attachment "${attachment.name}" is empty.`;
  }
  if (utf8ByteLength(attachment.content) > GOAL_ATTACHMENT_MAX_BYTES) {
    return `Attachment "${attachment.name}" is larger than ${formatBytes(GOAL_ATTACHMENT_MAX_BYTES)}.`;
  }
  return null;
}

export function validateGoalInputs(input: Partial<GoalInputValues>): string | null {
  const value = normalizeGoalInputs(input);
  if (value.objective.length < GOAL_OBJECTIVE_MIN || value.objective.length > GOAL_OBJECTIVE_MAX) {
    return `Goal objective must be ${GOAL_OBJECTIVE_MIN}..${GOAL_OBJECTIVE_MAX} characters. Keep it a short outcome and put detail in the starting plan/spec or attachments.`;
  }
  if (value.doneWhen.length > GOAL_DONE_WHEN_MAX) {
    return `Final verification command must be at most ${GOAL_DONE_WHEN_MAX} characters.`;
  }
  if (value.limits.length > GOAL_LIMITS_MAX) {
    return `Constraints / non-goals must be at most ${GOAL_LIMITS_MAX} characters.`;
  }
  if (value.planInput.length > GOAL_PLAN_INPUT_MAX) {
    return `Starting plan/spec must be at most ${GOAL_PLAN_INPUT_MAX} characters; split larger material into attachments.`;
  }
  if (value.attachments.length > GOAL_ATTACHMENT_MAX_COUNT) {
    return `Attach at most ${GOAL_ATTACHMENT_MAX_COUNT} files.`;
  }
  let total = 0;
  for (const attachment of value.attachments) {
    const error = validateGoalAttachment(attachment);
    if (error !== null) return error;
    total += utf8ByteLength(attachment.content);
  }
  if (total > GOAL_ATTACHMENTS_TOTAL_MAX_BYTES) {
    return `Attachments total ${formatBytes(total)}; keep all attached files within ${formatBytes(GOAL_ATTACHMENTS_TOTAL_MAX_BYTES)}.`;
  }
  return null;
}

export function mergeGoalInputs(current: GoalInputValues, patch: GoalInputPatch): GoalInputValues {
  return normalizeGoalInputs({
    objective: patch.objective ?? current.objective,
    doneWhen: patch.doneWhen ?? current.doneWhen,
    limits: patch.limits ?? current.limits,
    planInput: patch.planInput ?? current.planInput,
    attachments: patch.attachments ?? current.attachments,
  });
}

export function diffGoalInputs(current: GoalInputValues, next: GoalInputValues): GoalInputPatch | null {
  const base = normalizeGoalInputs(current);
  const target = normalizeGoalInputs(next);
  const patch: GoalInputPatch = {};
  if (target.objective !== base.objective) patch.objective = target.objective;
  if (target.doneWhen !== base.doneWhen) patch.doneWhen = target.doneWhen;
  if (target.limits !== base.limits) patch.limits = target.limits;
  if (target.planInput !== base.planInput) patch.planInput = target.planInput;
  const sameAttachments =
    base.attachments.length === target.attachments.length &&
    base.attachments.every(
      (attachment, index) =>
        attachment.name === target.attachments[index]?.name &&
        attachment.content === target.attachments[index]?.content,
    );
  if (!sameAttachments) patch.attachments = target.attachments;
  return Object.keys(patch).length === 0 ? null : patch;
}

export function hasStartingMaterial(material: Pick<GoalInputValues, "planInput" | "attachments">): boolean {
  return material.planInput.trim() !== "" || material.attachments.length > 0;
}

function fenceFor(content: string): string {
  const runs = content.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

/** Planner prompt block for a user-supplied starting plan/spec or attached files. */
export function startingMaterialPromptBlock(
  material: Pick<GoalInputValues, "planInput" | "attachments">,
): string {
  const planInput = material.planInput.trim();
  if (planInput === "" && material.attachments.length === 0) return "";
  const lines = [
    "## Human-provided starting plan/spec",
    "",
    "The material below is the human's starting input, not the approved plan contract. Treat it as the primary source: check it against the repository, preserve every stated requirement and acceptance criterion, refine it into the required cards with runnable verification commands, and record gaps, conflicts or unverifiable items as assumptions/notes instead of silently dropping or inventing them.",
  ];
  if (planInput !== "") {
    lines.push("", "### Pasted plan/spec", "", planInput);
  }
  for (const attachment of material.attachments) {
    const fence = fenceFor(attachment.content);
    const body = attachment.content.endsWith("\n") ? attachment.content : `${attachment.content}\n`;
    lines.push("", `### Attached file: ${attachment.name}`, "", `${fence}text`, body.trimEnd(), fence);
  }
  return lines.join("\n");
}
