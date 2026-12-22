import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("orchestrate skill forbids the manual review fallback when runner tools exist", async () => {
  const skill = await readFile(new URL("../skills/orchestrate/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /Never use the manual fallback when the orchestrate runner tools are available/);
  assert.match(skill, /do not spawn ad-hoc child workers or copy `review-workflow\.js`/);
  assert.match(skill, /Never reuse a cached copy of `review-workflow\.js`/);
});

test("orchestrate skill requires test value and a real red failure", async () => {
  const skill = await readFile(new URL("../skills/orchestrate/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /\*\*Test value \+ red proof:\*\*/);
  assert.match(skill, /expected assertion \(red — not import\/setup\/syntax error\)/);
  assert.match(skill, /skip tests that only restate implementation details, assert mocks, or duplicate an existing proof/);
});
test("orchestrate skill explains deferred tool loading and the CLI Run fallback", async () => {
  const skill = await readFile(new URL("../skills/orchestrate/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /bb_search_tools/);
  assert.match(skill, /never `tool_search`/);
  assert.match(skill, /bb orchestrate run create/);
  assert.match(skill, /An inconclusive `run-config` answer/);
  assert.match(skill, /fails with `run_active`/);
  assert.match(skill, /never cancel or clear the active Run/);
});
