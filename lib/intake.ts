// Pure intake helpers: deterministic spec for turning free-form feedback/text
// into one proposed Kanvas card with an idempotent marker.
import { createHash } from "node:crypto";

export type IntakeSpec = {
  key: string;
  marker: string;
  title: string;
  desc: string;
};

export const INTAKE_GROUP = "Intake";
export const INTAKE_MAX_TEXT = 3800;
const MAX_TITLE = 140;
// Marker + newline headroom above INTAKE_MAX_TEXT; longer text is rejected, never clipped.
const MAX_DESC = INTAKE_MAX_TEXT + 64;

const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();
const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

export function intakeSpec(input: { text: string; title?: string }): IntakeSpec {
  const text = typeof input.text === "string" ? input.text.replace(/\r\n/g, "\n").trim() : "";
  if (text === "") throw new Error("Intake text must not be empty.");
  if (text.length > INTAKE_MAX_TEXT) {
    throw new Error(`Intake text is too long (${text.length} > ${INTAKE_MAX_TEXT} characters); split it into smaller cards.`);
  }
  const fingerprint = createHash("sha256").update(oneLine(text)).digest("hex").slice(0, 12);
  const marker = `[orchestrate-intake:${fingerprint}]`;
  const firstLine = text.split("\n").find((line) => line.trim() !== "") ?? text;
  const rawTitle = oneLine((input.title ?? "").trim() || firstLine).replace(/^[#>*\-\s]+/, "");
  const title = clip(rawTitle === "" ? "Intake" : rawTitle, MAX_TITLE);
  return {
    key: `in-${fingerprint}`,
    marker,
    title,
    desc: `${marker}\n${clip(text, MAX_DESC)}`,
  };
}
