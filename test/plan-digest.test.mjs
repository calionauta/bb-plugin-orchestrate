import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_DIGEST_BUDGET_BYTES,
  buildContractDigest,
  renderContractDigest,
} from "../lib/plan-digest.ts";

test("contract digest is deterministic with path:line citations and ignores noise", async () => {
  const root = await mkdtemp(join(tmpdir(), "plan-digest-"));
  try {
    await mkdir(join(root, "lib"));
    await writeFile(
      join(root, "lib", "b.ts"),
      'const hidden = 1;\nexport const BETA = "b";\nexport type Status =\n  | "a"\n  | "b";\n',
    );
    await writeFile(
      join(root, "lib", "a.ts"),
      'import x from "y";\nexport function alpha(n: number) { return n; }\n',
    );
    await writeFile(join(root, "server.ts"), 'cliCommand("demo", {});\n');
    const first = await buildContractDigest(root);
    const second = await buildContractDigest(root);
    assert.equal(first, second);
    assert.match(first, /## lib\/a\.ts\n2: export function alpha/);
    assert.match(first, /## lib\/b\.ts\n2: export const BETA/);
    assert.match(first, /3: export type Status =[\s\S]*4: \| "a"[\s\S]*5: \| "b"/);
    assert.match(first, /## server\.ts\n1: cliCommand\("demo"/);
    assert.ok(!first.includes("hidden"), "non-exported lines are omitted");
    assert.ok(first.indexOf("## lib/a.ts") < first.indexOf("## lib/b.ts"), "path order is deterministic");
    const missing = await buildContractDigest(join(root, "does-not-exist"));
    assert.equal(missing, "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("contract digest enforces the byte budget with a deterministic truncation marker", () => {
  const files = Array.from({ length: 40 }, (_, file) => ({
    path: `lib/file-${String(file).padStart(2, "0")}.ts`,
    content: Array.from({ length: 20 }, (_, line) => `export const V${line} = ${line};`).join("\n"),
  }));
  const digest = renderContractDigest(files, 500);
  assert.ok(digest.length <= 500, `digest length ${digest.length} exceeds budget 500`);
  assert.match(digest, /contract digest truncated/);
  assert.equal(digest, renderContractDigest([...files].reverse(), 500));
  assert.equal(renderContractDigest([]), "");
  assert.equal(CONTRACT_DIGEST_BUDGET_BYTES, 8000);
});
