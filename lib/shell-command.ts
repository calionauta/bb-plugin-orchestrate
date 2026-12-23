import { spawnSync } from "node:child_process";

/**
 * Syntax-check one shell command with `bash -n` (parse only, never executes).
 * Returns null when valid or when bash is unavailable, so hosts without bash never block.
 */
export function shellCommandProblem(command: string): string | null {
  const cmd = command.trim();
  if (cmd === "") return null;
  const result = spawnSync("bash", ["-n"], { input: cmd, encoding: "utf8" });
  if (result.error !== undefined) return null;
  if (result.status === 0) return null;
  const lines = (result.stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const detail =
    lines.find((line) => /syntax error|unexpected/i.test(line)) ??
    lines[0] ??
    "bash rejected the command syntax";
  return detail.replace(/^bash: (?:-c: )?(?:line \d+: )?/, "");
}
