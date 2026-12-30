// Deterministic, bounded contract digest injected into planner prompts so plans cite real
// symbols and line numbers instead of inventing APIs. No LLM, no clock, no randomness.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const CONTRACT_DIGEST_BUDGET_BYTES = 8000;
const MAX_DIGEST_FILES = 80;
const MAX_LINE_CHARS = 200;
const MAX_UNION_LINES = 40;
const OPEN_UNION = /^\s*export\s+type\s+[A-Za-z0-9_$]+\s*=\s*(?:\|)?\s*$/;

export type DigestFile = { path: string; content: string };

// Exported declarations and CLI registrations are the integration points plans invent wrongly.
const TYPE_DECLARATION = /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:type|interface|enum)\s+[A-Za-z0-9_$]+/;
const VALUE_DECLARATION = /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|let|class)\s+[A-Za-z0-9_$]+/;
const CLI_REGISTRATION = /\b(?:defineCli|cliCommand)\s*\(/;

type Kind = "cli" | "union" | "type" | "decl";
type Candidate = { line: number; lines: string[]; kind: Kind; taken: boolean; incomplete: boolean };
type Group = { path: string; items: Candidate[] };

function braceDelta(line: string): number {
  let depth = 0;
  for (const char of line) {
    if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") depth -= 1;
  }
  return depth;
}

function candidatesForFile(file: DigestFile): Candidate[] {
  const source = file.content.split(/\r?\n/);
  const out: Candidate[] = [];
  for (let index = 0; index < source.length; index += 1) {
    const line = source[index];
    if (CLI_REGISTRATION.test(line)) {
      out.push({
        line: index + 1,
        lines: [`${index + 1}: ${line.trim().slice(0, MAX_LINE_CHARS)}`],
        kind: "cli",
        taken: false,
        incomplete: false,
      });
      continue;
    }
    const isType = TYPE_DECLARATION.test(line);
    if (!isType && !VALUE_DECLARATION.test(line)) continue;
    const startLine = index + 1;
    // A declaration and its whole multi-line body are one atomic candidate: a fragment is worse than none.
    const lines = [`${startLine}: ${line.trim().slice(0, MAX_LINE_CHARS)}`];
    let incomplete = false;
    if (isType && OPEN_UNION.test(line)) {
      const body: string[] = [];
      let next = index + 1;
      let depth = 0;
      let closed = false;
      while (next < source.length && body.length < MAX_UNION_LINES) {
        const bodyLine = source[next];
        // At brace depth 0 only union members (`| ...`) continue the body; anything else means the
        // previous line ended the declaration even without a trailing semicolon.
        if (body.length > 0 && depth <= 0 && !/^\s*\|/.test(bodyLine)) {
          closed = true;
          break;
        }
        body.push(`${next + 1}: ${bodyLine.trim().slice(0, MAX_LINE_CHARS)}`);
        depth += braceDelta(bodyLine);
        next += 1;
        if (depth <= 0 && bodyLine.trimEnd().endsWith(";")) {
          closed = true;
          break;
        }
      }
      if (!closed && next >= source.length && depth <= 0 && body.length > 0) closed = true;
      if (closed) {
        lines.push(...body);
        index = next - 1;
      } else {
        // Body longer than the cap or unterminated: emit only the declaration line, never a fragment.
        incomplete = true;
      }
    }
    // Union declarations are the status/enum vocabulary plans invent; they outrank plain types and values.
    const kind: Kind = !isType ? "decl" : lines.length > 1 || line.includes("|") ? "union" : "type";
    out.push({ line: startLine, kind, lines, taken: false, incomplete });
  }
  return out;
}

/**
 * Pure renderer. Order of precedence: CLI registrations first across every file, then exported
 * declarations round-robin per file preferring type/interface/enum before functions/consts (unions
 * stay atomic). Output is grouped by sorted path, line-ordered and hard-capped by byte budget;
 * whenever anything is left out a truncation marker is appended.
 */
export function renderContractDigest(
  files: DigestFile[],
  budgetBytes: number = CONTRACT_DIGEST_BUDGET_BYTES,
): string {
  const sorted = [...files].sort((left, right) => left.path.localeCompare(right.path));
  const groups: Group[] = sorted.map((file) => ({ path: file.path, items: candidatesForFile(file) }));
  const marker = "...[contract digest truncated]";
  const limit = Math.max(0, budgetBytes - marker.length - 1);
  const openPaths = new Set<string>();
  let cost = 0;

  const take = (group: Group, item: Candidate): boolean => {
    const header = openPaths.has(group.path) ? 0 : group.path.length + 4; // "## " + path + "\n"
    const addition = item.lines.reduce((sum, line) => sum + line.length + 1, 0) + header;
    if (cost + addition > limit) return false;
    item.taken = true;
    openPaths.add(group.path);
    cost += addition;
    return true;
  };

  const takeKind = (kind: Kind): void => {
    for (const group of groups) {
      for (const item of group.items) {
        if (item.kind !== kind || item.taken) continue;
        take(group, item);
      }
    }
  };
  takeKind("cli");
  takeKind("union");

  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const group of groups) {
      const next = group.items.find((item) => item.kind === "type" && !item.taken)
        ?? group.items.find((item) => item.kind === "decl" && !item.taken);
      if (next === undefined) continue;
      if (!take(group, next)) continue;
      progressed = true;
    }
  }

  const truncated = groups.some(
    (group) => group.items.some((item) => !item.taken || item.incomplete),
  );
  const rendered = groups
    .filter((group) => group.items.some((item) => item.taken))
    .map((group) =>
      `## ${group.path}\n${group.items.filter((item) => item.taken).flatMap((item) => item.lines).join("\n")}`,
    )
    .join("\n")
    .trim();
  if (rendered === "") {
    if (!groups.some((group) => group.items.length > 0)) return "";
    return marker.slice(0, Math.max(0, Math.min(marker.length, budgetBytes)));
  }
  return truncated ? `${rendered}\n${marker}` : rendered;
}

/** Read `server.ts` plus `lib/*.ts` under the checkout and render the digest. */
export async function buildContractDigest(
  root: string,
  options: { budgetBytes?: number } = {},
): Promise<string> {
  const candidates: string[] = ["server.ts"];
  try {
    const entries = await readdir(join(root, "lib"));
    for (const entry of entries) {
      if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) candidates.push(`lib/${entry}`);
    }
  } catch {
    // No lib dir: fall back to server.ts only (or an empty digest).
  }
  candidates.sort((left, right) => left.localeCompare(right));
  const files: DigestFile[] = [];
  for (const relative of candidates.slice(0, MAX_DIGEST_FILES)) {
    try {
      const content = await readFile(join(root, relative), "utf8");
      files.push({ path: relative, content });
    } catch {
      // Unreadable file is skipped; the digest stays deterministic for what is readable.
    }
  }
  return renderContractDigest(files, options.budgetBytes ?? CONTRACT_DIGEST_BUDGET_BYTES);
}
