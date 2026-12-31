import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("orchestrate skill and worker prompts keep worktrees out of ~/tmp and protect every environment before cleanup", async () => {
  const skill = await readFile(new URL("../skills/orchestrate/SKILL.md", import.meta.url), "utf8");
  const matches = skill.match(/Never create a worktree under `~\/tmp`|Worktree isolation never lives under `~\/tmp`/g) ?? [];
  assert.equal(matches.length, 2, "rule must appear in workflow obligations and worker brief obligations");
  assert.equal((skill.match(/bb environment list --json/g) ?? []).length, 2);
  assert.equal((skill.match(/protect the `path`, `additionalPaths` and `branchName` of EVERY environment in any project or status, not only ready\/active or your own/g) ?? []).length, 2);
});

test("kanvas card and goal worker default prompts forbid ~/tmp worktrees and deleting ANY thread's environment folder", async () => {
  const prompts = await import("../lib/prompts.ts");
  for (const prompt of [prompts.DEFAULT_GOAL_WORKER_PROMPT, prompts.DEFAULT_KANVAS_CARD_PROMPT]) {
    assert.match(prompt, /Never create a worktree under `~\/tmp` and never delete the folder any thread's environment points at/);
    assert.match(prompt, /bb environment list --json/);
    assert.match(prompt, /protect the `path`, `additionalPaths` and `branchName` of EVERY environment in any project or status, not only ready\/active or your own/);
  }
});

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

test("orchestrate skill routes planning through the shared planning runner instead of shell workflows", async () => {
  const skill = await readFile(new URL("../skills/orchestrate/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /orchestrate_planning_start\(/);
  assert.match(skill, /orchestrate_planning_get\(/);
  assert.match(skill, /orchestrate_planning_answer_questions\(/);
  assert.match(skill, /orchestrate_planning_interface_pick\(/);
  assert.match(skill, /orchestrate_planning_revise\(/);
  assert.match(skill, /orthogonal to `lane`, `reviewPolicy` and `autonomy`/);
  assert.match(skill, /one-shot/);
  assert.doesNotMatch(
    skill,
    /\$SKILL_DIR\/references\/(shape|plan|lite-plan|one-shot-plan|interface|plan-review)-workflow\.js/,
  );
});
