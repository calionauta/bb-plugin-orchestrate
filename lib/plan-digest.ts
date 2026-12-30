// Deterministic, bounded contract digest injected into planner prompts so plans cite real
// symbols and line numbers instead of inventing APIs. No LLM, no clock, no randomness.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const CONTRACT_DIGEST_BUDGET_BYTES = 8000;
const MAX_DIGEST_FILES = 80;
const MAX_HITS_PER_FILE = 8;
const MAX_LINE_CHARS = 200;

export type DigestFile = { path: string; content: string };

// Exported declarations and CLI command registrations are the integration points plans invent wrongly.
const DECLARATION = /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+[A-Za-z0-9_$]+/;
const CLI_REGISTRATION = /\b(?:defineCli|cliCommand)\s*\(/;

type Candidate = { line: number; text: string; cli: boolean; taken: boolean };
type Group = { path: string; items: Candidate[] };

function candidatesForFile(file: DigestFile): Candidate[] {
  const lines = file.content.split(/\r?\n/);
  const out: Candidate[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const cli = CLI_REGISTRATION.test(line);
    if (!cli && !DECLARATION.test(line)) continue;
    out.push({
      line: index + 1,
      text: `${index + 1}: ${line.trim().slice(0, MAX_LINE_CHARS)}`,
      cli,
      taken: false,
    });
    // `export type X =` with a multi-line string-union body: include the union members' lines.
    if (/^\s*export\s+type\s+[A-Za-z0-9_$]+\s*=\s*$/.test(line)) {
      let next = index + 1;
      while (next < lines.length && next <= index + 12 && /^\s*\|/.test(lines[next])) {
        out.push({
          line: next + 1,
          text: `${next + 1}: ${lines[next].trim().slice(0, MAX_LINE_CHARS)}`,
          cli: false,
          taken: false,
        });
        next += 1;
      }
      index = next - 1;
    }
  }
  return out;
}

/**
 * Pure renderer. CLI registrations are taken first across every file, then exported declarations
 * round-robin per file (max 8 per file), so `server.ts` and every `lib/*.ts` get representation
 * regardless of file size or alphabetical position. Output is grouped by sorted path, line-ordered
 * and hard-capped by byte budget; when anything is left out a truncation marker is appended.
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
  let truncated = false;

  const take = (group: Group, item: Candidate): boolean => {
    const header = openPaths.has(group.path) ? 0 : group.path.length + 4; // "## " + path + "\n"
    const addition = item.text.length + 1 + header;
    if (cost + addition > limit) return false;
    item.taken = true;
    openPaths.add(group.path);
    cost += addition;
    return true;
  };

  for (const group of groups) {
    for (const item of group.items) {
      if (!item.cli || item.taken) continue;
      if (!take(group, item)) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  outer: for (let round = 0; round < MAX_HITS_PER_FILE; round += 1) {
    let added = false;
    for (const group of groups) {
      const usedDeclarations = group.items.filter((item) => item.taken && !item.cli).length;
      if (usedDeclarations >= MAX_HITS_PER_FILE) continue;
      const next = group.items.find((item) => !item.cli && !item.taken);
      if (next === undefined) continue;
      added = true;
      if (!take(group, next)) {
        truncated = true;
        break outer;
      }
    }
    if (!added) break;
  }

  const rendered = groups
    .filter((group) => group.items.some((item) => item.taken))
    .map((group) => `## ${group.path}\n${group.items.filter((item) => item.taken).map((item) => item.text).join("\n")}`)
    .join("\n")
    .trim();
  if (rendered === "") return "";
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
