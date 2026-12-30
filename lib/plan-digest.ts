// Deterministic, bounded contract digest injected into planner prompts so plans cite real
// symbols and line numbers instead of inventing APIs. No LLM, no clock, no randomness.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const CONTRACT_DIGEST_BUDGET_BYTES = 8000;
const MAX_DIGEST_FILES = 80;
const MAX_FILE_CHARS = 400_000;
const MAX_LINE_CHARS = 200;

export type DigestFile = { path: string; content: string };

// Exported declarations and CLI command registrations are the integration points plans invent wrongly.
const DECLARATION = /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+[A-Za-z0-9_$]+/;
const CLI_REGISTRATION = /\b(?:defineCli|cliCommand)\s*\(/;

function digestLines(file: DigestFile): string[] {
  const lines = file.content.split(/\r?\n/);
  const hits: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!DECLARATION.test(line) && !CLI_REGISTRATION.test(line)) continue;
    hits.push(`${index + 1}: ${line.trim().slice(0, MAX_LINE_CHARS)}`);
    // `export type X =` with a multi-line string-union body: include the union members' lines.
    if (/^\s*export\s+type\s+[A-Za-z0-9_$]+\s*=\s*$/.test(line)) {
      let next = index + 1;
      while (next < lines.length && next <= index + 12 && /^\s*\|/.test(lines[next])) {
        hits.push(`${next + 1}: ${lines[next].trim().slice(0, MAX_LINE_CHARS)}`);
        next += 1;
      }
      index = next - 1;
    }
  }
  return hits;
}

/** Pure renderer: sorted by path, line-ordered, and hard-capped by byte budget. */
export function renderContractDigest(
  files: DigestFile[],
  budgetBytes: number = CONTRACT_DIGEST_BUDGET_BYTES,
): string {
  const sorted = [...files].sort((left, right) => left.path.localeCompare(right.path));
  const chunks: string[] = [];
  let size = 0;
  let truncated = false;
  for (const file of sorted) {
    const hits = digestLines(file);
    if (hits.length === 0) continue;
    const chunk = `## ${file.path}\n${hits.join("\n")}\n`;
    if (size + chunk.length > budgetBytes) {
      const marker = "\n...[contract digest truncated]\n";
      const remaining = budgetBytes - size - marker.length;
      if (remaining > 24) chunks.push(`${chunk.slice(0, remaining)}${marker}`);
      else chunks.push(marker.trimStart());
      truncated = true;
      break;
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  const digest = chunks.join("").trim();
  return truncated ? digest : digest;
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
      if (content.length > MAX_FILE_CHARS) continue;
      files.push({ path: relative, content });
    } catch {
      // Unreadable file is skipped; the digest stays deterministic for what is readable.
    }
  }
  return renderContractDigest(files, options.budgetBytes ?? CONTRACT_DIGEST_BUDGET_BYTES);
}
