// Shared verification helpers: guarded command runs, protected-file snapshots/guards,
// regression dedupe and evidence text. Host IO is injected by the server.
import { createHash } from "node:crypto";

export type CommandResult = { command: string; exitCode: number; output: string };

export type VerificationOutcome = {
  ok: boolean;
  evidence: string | null;
  failure: string | null;
  results: CommandResult[];
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const ANSI_ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const SPINNER_FRAME = /^[\u2801-\u28ff|/\\-]+$/;

/** Drop terminal cursor/progress rewrites so failure evidence keeps the actual output. */
export function cleanTerminalText(text: string): string {
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const segments = rawLine
      .split("\r")
      .map((segment) => segment.replace(ANSI_ESCAPE, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trimEnd())
      .filter((segment) => segment.trim() !== "");
    const useful = [...segments].reverse().find((segment) => !SPINNER_FRAME.test(segment.trim()));
    if (useful !== undefined) lines.push(useful);
  }
  return lines.join("\n").trim();
}

export function tailText(text: string, limit = 1200): string {
  const trimmed = cleanTerminalText(text);
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(trimmed.length - limit)}`;
}

export function checkEvidenceText(
  results: CommandResult[],
  header = "Goal verification passed",
): string {
  const lines = [`${header} (${results.length} check(s)):`];
  for (const result of results) {
    lines.push(`- \`${result.command}\` — exit ${result.exitCode}`);
    const tail = tailText(result.output, 500);
    if (tail !== "") {
      lines.push(`  ${tail.replace(/\n/g, "\n  ")}`);
    }
  }
  return lines.join("\n").slice(0, 4000);
}

/**
 * Guard protected files once, then run every command sequentially, stopping at the
 * first non-zero exit. Returns observed evidence on success or the exact failure text.
 */
export async function runVerification(args: {
  commands: string[];
  guard: () => Promise<string | null>;
  runCommand: (command: string) => Promise<{ exitCode: number; output: string }>;
  header?: string;
}): Promise<VerificationOutcome> {
  const results: CommandResult[] = [];
  let failure = await args.guard();
  if (failure === null) {
    for (const command of args.commands) {
      try {
        const result = await args.runCommand(command);
        results.push({ command, ...result });
        if (result.exitCode !== 0) {
          failure = `Command \`${command}\` exited ${result.exitCode}.\n${tailText(result.output, 1400)}`;
          break;
        }
      } catch (error) {
        failure = `Command \`${command}\` could not run: ${errorText(error)}`;
        break;
      }
    }
  }
  if (failure !== null) return { ok: false, evidence: null, failure, results };
  return {
    ok: true,
    evidence: checkEvidenceText(results, args.header ?? "Goal verification passed"),
    failure: null,
    results,
  };
}

export function dedupeCommands(commands: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of commands) {
    const command = raw.trim();
    if (command === "" || seen.has(command)) continue;
    seen.add(command);
    out.push(command);
  }
  return out;
}

/** Reject protected paths that point at the Kanvas board itself. */
export function assertProtectedPathsNotBoard(boardPath: string, paths: string[], resolvePath: (relative: string) => string): void {
  for (const path of paths) {
    if (resolvePath(path) === boardPath) {
      throw new Error(
        `Protected path "${path}" is the Kanvas board itself; the runner owns kanvas.json. Protect tests/checks instead.`,
      );
    }
  }
}

export type ProtectedFileSnapshot = {
  path: string;
  sha256: string | null;
  content: string | null;
  contentEncoding: "utf8" | "base64" | null;
};

export type ProtectedFileIo = {
  read: (path: string) => Promise<{ content: string; contentEncoding: "utf8" | "base64" } | null>;
  write: (path: string, content: string, contentEncoding: "utf8" | "base64") => Promise<void>;
  remove: (path: string) => Promise<void>;
};

export class ProtectedFileError extends Error {
  code: string;
  hint?: string;
  constructor(message: string, code: string, hint?: string) {
    super(message);
    this.name = "ProtectedFileError";
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }
}

const bytesOf = (content: string, encoding: "utf8" | "base64"): Buffer =>
  encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");

export async function snapshotProtectedFiles(
  io: ProtectedFileIo,
  paths: string[],
  maxBytes: number,
): Promise<ProtectedFileSnapshot[]> {
  const snapshots: ProtectedFileSnapshot[] = [];
  for (const path of paths) {
    let file: { content: string; contentEncoding: "utf8" | "base64" } | null;
    try {
      file = await io.read(path);
    } catch (error) {
      throw new ProtectedFileError(
        `Protected path "${path}" could not be read as a regular file: ${errorText(error)}`,
        "goal_protected_not_file",
        "Protected paths must be files relative to the project root, not directories.",
      );
    }
    if (file === null) {
      snapshots.push({ path, sha256: null, content: null, contentEncoding: null });
      continue;
    }
    const bytes = bytesOf(file.content, file.contentEncoding);
    if (bytes.length > maxBytes) {
      throw new ProtectedFileError(
        `Protected path "${path}" is ${bytes.length} bytes; protected files must be at most ${maxBytes} bytes so the runner can restore them.`,
        "goal_protected_too_large",
      );
    }
    snapshots.push({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      content: file.content,
      contentEncoding: file.contentEncoding,
    });
  }
  return snapshots;
}

export async function guardProtectedFiles(
  io: ProtectedFileIo,
  guards: ProtectedFileSnapshot[],
): Promise<string | null> {
  const failures: string[] = [];
  for (const guard of guards) {
    let currentSha: string | null = null;
    try {
      const file = await io.read(guard.path);
      if (file !== null) {
        currentSha = createHash("sha256").update(bytesOf(file.content, file.contentEncoding)).digest("hex");
      }
    } catch (error) {
      failures.push(`Could not check protected path ${guard.path}: ${errorText(error)}`);
      continue;
    }
    if (currentSha === guard.sha256) continue;
    if (guard.sha256 === null) {
      try {
        await io.remove(guard.path);
        failures.push(`Protected path ${guard.path} was created during the card; removed it because it did not exist when the plan was approved.`);
      } catch (error) {
        failures.push(`Protected path ${guard.path} was created during the card and could not be removed: ${errorText(error)}`);
      }
      continue;
    }
    if (guard.content !== null && guard.contentEncoding !== null) {
      try {
        await io.write(guard.path, guard.content, guard.contentEncoding);
        failures.push(`Protected path ${guard.path} was modified; restored its approved baseline. Workers must not edit protected paths.`);
      } catch (error) {
        failures.push(`Protected path ${guard.path} was modified and could not be restored: ${errorText(error)}`);
      }
      continue;
    }
    failures.push(`Protected path ${guard.path} was modified (too large to restore automatically). Workers must not edit protected paths.`);
  }
  return failures.length === 0 ? null : failures.join("\n");
}
