import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_DIGEST_BUDGET_BYTES,
  buildContractDigest,
  listRepoFiles,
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

test("contract digest keeps large files and server.ts inside the budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "plan-digest-big-"));
  try {
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "lib", "aaa.ts"), "export const A = 1;\n");
    await writeFile(join(root, "lib", "zzz.ts"), "export const Z = 2;\n");
    const filler = "// filler line\n".repeat(30_000); // > 400KB, above any per-file cap
    await writeFile(
      join(root, "server.ts"),
      `${filler}export function huge() {}\ncliCommand("sync-guard", {}\n);\n`,
    );
    const digest = await buildContractDigest(root);
    assert.ok(digest.length <= CONTRACT_DIGEST_BUDGET_BYTES, `digest too big: ${digest.length}`);
    assert.match(digest, /## server\.ts/);
    assert.match(digest, /cliCommand\("sync-guard"/);
    assert.match(digest, /## lib\/aaa\.ts\n1: export const A/);
    assert.match(digest, /## lib\/zzz\.ts\n1: export const Z/);
    assert.ok(digest.indexOf("## lib/aaa.ts") < digest.indexOf("## lib/zzz.ts"));
    assert.ok(digest.indexOf("## lib/zzz.ts") < digest.indexOf("## server.ts"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("union declarations stay atomic and exported types are not crowded out", () => {
  const goalLines = [
    ...Array.from({ length: 20 }, (_, index) => `export function fn${index}() {}`),
    "export type GoalStatus =",
    ...Array.from({ length: 10 }, (_, index) => `  | "status-${index}"`),
    "  ;",
    "export const AFTER = 1;",
  ];
  const digest = renderContractDigest([{ path: "lib/goal.ts", content: goalLines.join("\n") }]);
  assert.match(digest, /21: export type GoalStatus =/);
  for (let index = 0; index < 10; index += 1) {
    assert.ok(digest.includes(`| "status-${index}"`), `union member status-${index} missing`);
  }
  assert.match(digest, /33: export const AFTER = 1;/);
  assert.ok(!digest.includes("truncated"), "everything fits the default budget so no marker is needed");
  // Under a tight budget the type declaration is preferred over earlier functions, stays whole,
  // and the omitted declarations are reported by the truncation marker.
  const tight = renderContractDigest([{ path: "lib/goal.ts", content: goalLines.join("\n") }], 400);
  assert.ok(tight.includes("export type GoalStatus ="));
  for (let index = 0; index < 10; index += 1) {
    assert.ok(tight.includes(`| "status-${index}"`), `tight budget dropped union member status-${index}`);
  }
  assert.ok(tight.includes("truncated"));
  assert.ok(!tight.includes("fn19"));
  assert.ok(tight.length <= 400);
});

test("multi-line and object-literal unions stay whole; over-cap bodies never fragment", () => {
  const objectUnion = [
    "export type Action =",
    "  | { kind: \"a\"; payload: string }",
    "  | {",
    "      kind: \"b\";",
    "      size: number;",
    "    };",
    "export const AFTER_OBJECT = 1;",
  ].join("\n");
  const objectDigest = renderContractDigest([{ path: "lib/actions.ts", content: objectUnion }]);
  assert.match(objectDigest, /2: \| \{ kind: "a"; payload: string \}/);
  assert.match(objectDigest, /kind: "b";/);
  assert.match(objectDigest, /size: number;/);
  assert.match(objectDigest, /7: export const AFTER_OBJECT = 1;/);

  const members21 = [
    "export type Big =",
    ...Array.from({ length: 21 }, (_, index) => (index === 20 ? `  | "m${index}";` : `  | "m${index}"`)),
  ].join("\n");
  const bigDigest = renderContractDigest([{ path: "lib/big.ts", content: members21 }]);
  for (let index = 0; index < 21; index += 1) {
    assert.ok(bigDigest.includes(`| "m${index}"`), `21-member union lost m${index}`);
  }

  const huge = [
    "export type Huge =",
    ...Array.from({ length: 50 }, (_, index) => (index === 49 ? `  | "h${index}";` : `  | "h${index}"`)),
  ].join("\n");
  const hugeDigest = renderContractDigest([{ path: "lib/huge.ts", content: huge }]);
  assert.match(hugeDigest, /1: export type Huge =/);
  assert.ok(!hugeDigest.includes('| "h0"'), "over-cap union must not emit a partial fragment");
  assert.match(hugeDigest, /truncated/);
});

test("contract digest marks truncation even when nothing fits the budget", () => {
  const files = [{ path: "lib/a.ts", content: "export const A = 1;\n" }];
  const digest = renderContractDigest(files, 10);
  assert.ok(digest.length > 0 && digest.length <= 10);
  assert.equal(renderContractDigest([], 10), "");
});

test("contract digest includes config keys, schemas, RPC contracts, HTTP routes and tools", () => {
  const serverSource = [
    "const configViewSchema = z.object({",
    "  watchdogEnabled: z.boolean(),",
    "  nested: z.object({ inner: z.string() }),",
    "});",
    "",
    "export const rpcContract = defineRpcContract({",
    "  roles_save: {",
    "    input: z.object({ model: z.string() }),",
    "  },",
    "});",
    "",
    'bb.http.route("GET", "/feed", async () => {});',
    'bb.http.route("POST", "/file", async () => {});',
    "bb.agents.registerTool({",
    '  name: "orchestrate_roles",',
    "  parameters: z.object({}),",
    "});",
  ].join("\n");
  const configSource = [
    "export const CONFIG_DEFAULTS: OrchestrateConfig = {",
    "  watchdogEnabled: true,",
    "  maxResumeAttempts: 2,",
    "  nested: {",
    "    inner: 1,",
    "  },",
    "};",
  ].join("\n");
  const digest = renderContractDigest([
    { path: "server.ts", content: serverSource },
    { path: "lib/config.ts", content: configSource },
  ]);
  assert.match(digest, /configViewSchema keys:.*watchdogEnabled/);
  assert.match(digest, /rpcContract keys:.*roles_save/);
  assert.match(digest, /route GET \/feed/);
  assert.match(digest, /route POST \/file/);
  assert.match(digest, /tool orchestrate_roles/);
  assert.match(digest, /CONFIG_DEFAULTS keys:.*watchdogEnabled.*maxResumeAttempts/);
});

test("contract digest reserves server.ts at the file cap and marks omitted or unreadable files", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "digest-cap-"));
  try {
    await mkdir(join(root, "lib"));
    await writeFile(join(root, "server.ts"), "export const CONFIG = { feedRoute: true };\n");
    for (let index = 0; index < 79; index += 1) {
      await writeFile(join(root, "lib", `f${String(index).padStart(2, "0")}.ts`), `export const V${index} = ${index};\n`);
    }
    const below = await buildContractDigest(root, { budgetBytes: 100000 });
    assert.match(below, /## server\.ts/);
    assert.doesNotMatch(below, /truncated/);
    await writeFile(join(root, "lib", "f79.ts"), "export const V79 = 79;\n");
    const atCap = await buildContractDigest(root, { budgetBytes: 100000 });
    assert.match(atCap, /## server\.ts/);
    assert.match(atCap, /truncated/);
    await writeFile(join(root, "lib", "f80.ts"), "export const V80 = 80;\n");
    const above = await buildContractDigest(root, { budgetBytes: 100000 });
    assert.match(above, /## server\.ts/);
    assert.match(above, /truncated/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("repo file index counts lines without a phantom trailing line and fails when incomplete", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestrate-index-"));
  try {
    await mkdir(join(root, "lib"), { recursive: true });
    await writeFile(join(root, "lib", "empty.ts"), "");
    await writeFile(join(root, "lib", "one.ts"), "a\n");
    await writeFile(join(root, "lib", "two.ts"), "a\nb");
    await writeFile(join(root, "lib", "pixels.bin"), Buffer.from([0, 1, 2, 3]));
    const files = await listRepoFiles(root);
    assert.equal(files.get("lib/empty.ts"), 0);
    assert.equal(files.get("lib/one.ts"), 1);
    assert.equal(files.get("lib/two.ts"), 2);
    assert.equal(files.get("lib/pixels.bin"), -1);
    await assert.rejects(listRepoFiles(join(root, "absent")), /ENOENT/);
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
