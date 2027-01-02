// Shared verification helpers: guarded command runs, protected-file snapshots/guards,
// regression dedupe and evidence text. Host IO is injected by the server.
import { createHash } from "node:crypto";

export type CommandResult = { command: string; exitCode: number; output: string };

export type VerificationFailureKind = "environment" | "card";

export type VerificationOutcome = {
  ok: boolean;
  evidence: string | null;
  failure: string | null;
  failureKind: VerificationFailureKind | null;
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

/** A command missing from the runner PATH is an environment blocker, not a worker mistake. */
export function isCommandNotFound(exitCode: number): boolean {
  return exitCode === 127;
}

export function commandNotFoundFailure(command: string, exitCode: number, output: string): string {
  return `Verification environment error: \`${command}\` exited ${exitCode} — the runner could not find the command in its PATH.\nInstall the project's toolchain and make it reachable on the runner PATH (for example symlink it into ~/.local/bin or /usr/local/bin, or use a full path in the check), then retry.\n${tailText(output, 1400)}`;
}

export function checkEvidenceText(
  results: CommandResult[],
  header = "Goal verification passed",
): string {
  if (results.length === 0) {
    return `${header}: no shell commands configured; judged criteria wait for a cited human acceptance.`.slice(0, 4000);
  }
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
  let failureKind: VerificationFailureKind = "card";
  let failure = await args.guard();
  if (failure === null) {
    for (const command of args.commands) {
      try {
        const result = await args.runCommand(command);
        results.push({ command, ...result });
        if (result.exitCode !== 0) {
          if (isCommandNotFound(result.exitCode)) {
            failureKind = "environment";
            failure = commandNotFoundFailure(command, result.exitCode, result.output);
          } else {
            failure = `Command \`${command}\` exited ${result.exitCode}.\n${tailText(result.output, 1400)}`;
          }
          break;
        }
      } catch (error) {
        failure = `Command \`${command}\` could not run: ${errorText(error)}`;
        break;
      }
    }
  }
  if (failure !== null) return { ok: false, evidence: null, failure, failureKind, results };
  return {
    ok: true,
    evidence: checkEvidenceText(results, args.header ?? "Goal verification passed"),
    failure: null,
    failureKind: null,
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
  /** Files under a directory, project-relative, when the protected path is a directory. */
  list?: (path: string) => Promise<{ files: string[]; truncated: boolean }>;
};

export const PROTECTED_DIR_MAX_FILES = 200;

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

function protectedReadError(path: string, error: unknown): ProtectedFileError {
  return new ProtectedFileError(
    `Protected path "${path}" could not be read as a regular file: ${errorText(error)}. Protected paths must be explicit files or directories relative to the project root.`,
    "goal_protected_not_file",
    "Protected paths must be files or directories of files relative to the project root.",
  );
}

export async function snapshotProtectedFiles(
  io: ProtectedFileIo,
  paths: string[],
  maxBytes: number,
): Promise<ProtectedFileSnapshot[]> {
  const snapshots: ProtectedFileSnapshot[] = [];
  const snapshot = async (path: string): Promise<void> => {
    let file: { content: string; contentEncoding: "utf8" | "base64" } | null;
    try {
      file = await io.read(path);
    } catch (error) {
      if (io.list === undefined) throw protectedReadError(path, error);
      let listed: { files: string[]; truncated: boolean };
      try {
        listed = await io.list(path);
      } catch {
        throw protectedReadError(path, error);
      }
      if (listed.files.length === 0 && !listed.truncated) {
        if (!/directory|EISDIR/i.test(errorText(error))) throw protectedReadError(path, error);
        throw new ProtectedFileError(
          `Protected path "${path}" is an empty directory; protect explicit files instead.`,
          "goal_protected_empty_directory",
        );
      }
      if (listed.truncated || listed.files.length > PROTECTED_DIR_MAX_FILES) {
        throw new ProtectedFileError(
          `Protected directory "${path}" has more than ${PROTECTED_DIR_MAX_FILES} files; protect explicit files instead.`,
          "goal_protected_too_many_files",
        );
      }
      for (const nested of [...listed.files].sort()) await snapshot(nested);
      return;
    }
    if (file === null) {
      snapshots.push({ path, sha256: null, content: null, contentEncoding: null });
      return;
    }
    const bytes = bytesOf(file.content, file.contentEncoding);
    if (bytes.length > maxBytes) {
      throw new ProtectedFileError(
        `Protected path "${path}" is ${bytes.length} bytes; protected files must be at most ${maxBytes} bytes so the runner can restore them. Remove it from protectedPaths or protect a smaller explicit file instead.`,
        "goal_protected_too_large",
      );
    }
    snapshots.push({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      content: file.content,
      contentEncoding: file.contentEncoding,
    });
  };
  for (const path of paths) await snapshot(path);
  return snapshots;
}

export async function guardProtectedFiles(
  io: ProtectedFileIo,
  guards: ProtectedFileSnapshot[],
  directories: string[] = [],
): Promise<string | null> {
  const failures: string[] = [];
  if (io.list !== undefined && directories.length > 0) {
    const known = new Set(guards.map((guard) => guard.path));
    for (const directory of directories) {
      let listed: { files: string[]; truncated: boolean };
      try {
        listed = await io.list(directory);
      } catch (error) {
        failures.push(`Could not check protected directory ${directory}: ${errorText(error)}`);
        continue;
      }
      for (const file of listed.files) {
        if (known.has(file)) continue;
        try {
          await io.remove(file);
          failures.push(`Protected path ${file} was created inside protected directory ${directory}; removed it because it did not exist when the plan was approved.`);
        } catch (error) {
          failures.push(`Protected path ${file} was created inside protected directory ${directory} and could not be removed: ${errorText(error)}`);
        }
      }
    }
  }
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
        failures.push(`Protected path ${guard.path} was modified; restored its approved baseline. Workers must not edit protected paths or restore them from another commit/branch.`);
      } catch (error) {
        failures.push(`Protected path ${guard.path} was modified and could not be restored: ${errorText(error)}`);
      }
      continue;
    }
    failures.push(`Protected path ${guard.path} was modified (too large to restore automatically). Workers must not edit protected paths or restore them from another commit/branch.`);
  }
  return failures.length === 0 ? null : failures.join("\n");
}
