// Thin runner around the bb CLI for the operations the plugin SDK has no API for:
// creating/deleting a BB automation and starting/polling planning workflows. Production
// spawns the CLI; tests inject a fake.
import { execFile } from "node:child_process";

export type BbCliResult = { stdout: string; stderr: string };
export type BbCliOptions = { timeoutMs?: number; cwd?: string; env?: Record<string, string> };
export type BbCliRunner = (
  args: string[],
  timeoutMs?: number,
  cwd?: string,
  env?: Record<string, string>,
) => Promise<BbCliResult>;

const realRunner: BbCliRunner = (args, timeoutMs = 20_000, cwd, env) =>
  new Promise((resolve, reject) => {
    execFile(
      process.env.BB_CLI?.trim() || "bb",
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 1 << 20,
        ...(cwd === undefined ? {} : { cwd }),
        ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = `${stderr || stdout || error.message}`.trim().slice(0, 600);
          reject(new Error(`bb ${args.slice(0, 2).join(" ")} failed: ${detail}`));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

let runner: BbCliRunner = realRunner;

/** Test seam: the fake plugin host has no bb CLI to spawn. */
export function setBbCliRunnerForTests(next: BbCliRunner | null): void {
  runner = next ?? realRunner;
}

export function runBbCli(args: string[], options: BbCliOptions = {}): Promise<BbCliResult> {
  return runner(args, options.timeoutMs, options.cwd, options.env);
}
