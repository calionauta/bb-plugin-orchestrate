// Thin runner around the bb CLI for the one operation the plugin SDK has no API for:
// creating/deleting a BB automation. Production spawns the CLI; tests inject a fake.
import { execFile } from "node:child_process";

export type BbCliResult = { stdout: string; stderr: string };
export type BbCliRunner = (args: string[], timeoutMs?: number) => Promise<BbCliResult>;

const realRunner: BbCliRunner = (args, timeoutMs = 20_000) =>
  new Promise((resolve, reject) => {
    execFile(
      process.env.BB_CLI?.trim() || "bb",
      args,
      { timeout: timeoutMs, maxBuffer: 1 << 20 },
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

export function runBbCli(args: string[]): Promise<BbCliResult> {
  return runner(args);
}
