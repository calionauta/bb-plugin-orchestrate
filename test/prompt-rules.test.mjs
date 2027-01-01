import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_LITE_PLAN_PROMPT,
  DEFAULT_PLAN_CRITIQUE_PROMPT,
  DEFAULT_PLAN_PROMPT,
  DEFAULT_PLAN_REVIEW_PROMPT,
  DEFAULT_SHAPE_PROMPT,
  configWithDefaults,
} from "../lib/config.ts";
import { DEFAULT_GOAL_PLANNER_PROMPT, DEFAULT_GOAL_WORKER_PROMPT, DEFAULT_KANVAS_CARD_PROMPT } from "../lib/prompts.ts";

const bundling = /Task bundling rule: bundle implementation and its tests in the same delivery task/;
const criteriaIds = /include the test files in the implementation task's files and the criteria they prove in its criteriaIds/;
const protectedFiles = /Protected paths are plan-wide: the planner merges every task's protectedPaths, so no task's files may list any protected path/;
const sharedCommand = /Verification command rule: when several criteria are proven by the same test file\/suite, reuse ONE shared table-driven test command/;
const mappedAssertion = /distinct named assertion or table row for every criterion/;
const semantics = /unstated exclusion or override/;

test("default workflow prompts bundle tests, map assertions, and guard semantics", () => {
  for (const prompt of [DEFAULT_PLAN_PROMPT, DEFAULT_LITE_PLAN_PROMPT]) {
    assert.match(prompt, bundling);
    assert.match(prompt, criteriaIds);
    assert.match(prompt, protectedFiles);
  }
  assert.doesNotMatch(DEFAULT_PLAN_PROMPT, sharedCommand);
  for (const prompt of [DEFAULT_SHAPE_PROMPT, DEFAULT_LITE_PLAN_PROMPT]) {
    assert.match(prompt, sharedCommand);
    assert.match(prompt, mappedAssertion);
    assert.match(prompt, /never invent an unstated exclusion or override/);
  }
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /protectedPaths merge plan-wide/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /A separate task whose main purpose is adding tests/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /separate inline or --test-name-pattern commands/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /distinct named assertion or table row for every criterion/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, semantics);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /test-only task/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /distinct named assertion or table row for every criterion/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, semantics);
});

test("creation prompts route UI work through the UI reference before code is written", async () => {
  for (const prompt of [
    DEFAULT_SHAPE_PROMPT,
    DEFAULT_PLAN_PROMPT,
    DEFAULT_LITE_PLAN_PROMPT,
    DEFAULT_PLAN_CRITIQUE_PROMPT,
    DEFAULT_GOAL_PLANNER_PROMPT,
  ]) {
    assert.match(prompt, /__SKILL_DIR__\/references\/ui-review\.md/);
  }
  for (const prompt of [DEFAULT_SHAPE_PROMPT, DEFAULT_PLAN_PROMPT, DEFAULT_LITE_PLAN_PROMPT, DEFAULT_GOAL_PLANNER_PROMPT]) {
    assert.match(prompt, /~\/\.agents\/workflow-ui\.md/);
  }
  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  for (const file of [
    "shape-workflow.js",
    "plan-workflow.js",
    "lite-plan-workflow.js",
    "one-shot-plan-workflow.js",
    "interface-workflow.js",
  ]) {
    const text = await readFile(new URL(file, refs), "utf8");
    assert.match(text, /__SKILL_DIR__\/references\/ui-review\.md/, file);
    assert.match(text, /workflow-ui\.md/, file);
  }
});

test("workflow fallback prompts mirror the default rules", async () => {
  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  const shape = await readFile(new URL("shape-workflow.js", refs), "utf8");
  const lite = await readFile(new URL("lite-plan-workflow.js", refs), "utf8");
  const plan = await readFile(new URL("plan-workflow.js", refs), "utf8");
  const review = await readFile(new URL("plan-review-workflow.js", refs), "utf8");
  assert.match(shape, sharedCommand);
  assert.match(shape, mappedAssertion);
  assert.match(shape, semantics);
  assert.match(lite, bundling);
  assert.match(lite, criteriaIds);
  assert.match(lite, protectedFiles);
  assert.match(lite, sharedCommand);
  assert.match(lite, mappedAssertion);
  assert.match(lite, semantics);
  assert.match(plan, bundling);
  assert.match(plan, criteriaIds);
  assert.match(plan, protectedFiles);
  assert.doesNotMatch(plan, sharedCommand);
  assert.match(plan, /A separate task whose main purpose is adding tests/);
  assert.match(review, /Tasks keep implementation and its tests together/);
  assert.match(review, /split one test file\/suite across multiple verification commands/);
  assert.match(review, /distinct named assertion or table row for every criterion/);
  assert.match(review, semantics);
});

test("workflow reference scripts parse as JavaScript after placeholder substitution", async () => {
  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  for (const name of [
    "shape-workflow.js",
    "lite-plan-workflow.js",
    "plan-workflow.js",
    "one-shot-plan-workflow.js",
    "interface-workflow.js",
    "plan-review-workflow.js",
  ]) {
    const source = await readFile(new URL(name, refs), "utf8");
    const body = source.replace(/\b__[A-Z_]+__\b/g, "replaced").replace(/^export\s+/m, "");
    assert.doesNotThrow(
      () => new Function(`return (async () => {\n${body}\n})`),
      `${name} must be valid JavaScript`,
    );
  }
});

test("one-shot workflow appends configured task kinds to the planner prompt", async () => {
  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  const source = await readFile(new URL("one-shot-plan-workflow.js", refs), "utf8");
  const body = source.replace(/^export\s+/m, "");
  let captured = null;
  const agent = async (prompt) => {
    captured = prompt;
    return {};
  };
  const run = new Function("args", "agent", `return (async () => {\n${body}\n})()`);
  await run(
    {
      request: "Add a status badge",
      prompts: { taskKinds: "Configured task kinds:\n- ui (Changes visible UI components or flows) -> stage worker" },
    },
    agent,
  );
  assert.match(captured, /Add a status badge/);
  assert.match(captured, /Configured task kinds:\n- ui \(Changes visible UI components or flows\) -> stage worker/);
});

test("planner and critique prompts require path:line evidence and treat user-visible text as interface surfaces", async () => {
  assert.match(DEFAULT_PLAN_PROMPT, /Evidence rule: for every existing API/);
  assert.match(DEFAULT_PLAN_PROMPT, /path\/file\.ts:123/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /path:line citation/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /User-visible text surfaces/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /thread messages, feed entries, CLI or tool output/);
  assert.match(DEFAULT_LITE_PLAN_PROMPT, /Evidence rule: for every existing API/);
  assert.match(DEFAULT_GOAL_PLANNER_PROMPT, /Evidence rule: for every existing API/);
  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  const source = await readFile(new URL("plan-workflow.js", refs), "utf8");
  assert.match(source, /Evidence rule: for every existing API/);
  assert.match(source, /args\.contractDigest/);
  assert.match(source, /User-visible text surfaces/);
  for (const script of ["lite-plan-workflow.js", "one-shot-plan-workflow.js"]) {
    const workflowSource = await readFile(new URL(script, refs), "utf8");
    assert.match(workflowSource, /Evidence rule: for every existing API/, `${script} must carry the evidence rule`);
    assert.match(workflowSource, /args\.contractDigest/, `${script} must render args.contractDigest`);
  }
});

test("creation prompts ask for the UI flag and point structured shaping at the design vocabulary", () => {
  assert.match(DEFAULT_GOAL_PLANNER_PROMPT, /ui \(REQUIRED boolean; true when the card changes what a user sees or interacts with/);
  assert.match(DEFAULT_GOAL_PLANNER_PROMPT, /every card that changes a visible or interactive surface sets ui:true/);
  assert.match(DEFAULT_SHAPE_PROMPT, /~\/\.agents\/workflow-ui\.md/);
});

test("planner and reviewer prompts require contract tables, writer proofs, and advisory separation", async () => {
  for (const prompt of [DEFAULT_SHAPE_PROMPT, DEFAULT_PLAN_PROMPT, DEFAULT_LITE_PLAN_PROMPT]) {
    assert.match(prompt, /Contract table and negative constraints \(mandatory\)/);
    assert.match(prompt, /producer -> transport\/read path -> consumer\/UI -> persistence\/writer/);
    assert.match(prompt, /every existing writer\/persistence path/);
  }
  for (const prompt of [DEFAULT_PLAN_CRITIQUE_PROMPT, DEFAULT_PLAN_REVIEW_PROMPT]) {
    assert.match(prompt, /contract table mapping producer -> transport\/read path -> consumer\/UI -> persistence\/writer/);
    assert.match(prompt, /every existing writer\/persistence path/);
  }
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /Fix hygiene: verify each blocking item against the actual code/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /verify the fix itself against the code it touches/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /notes are advisory, never trigger plan repair/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /blocked verdict requires at least one blocking item/);
  assert.match(DEFAULT_GOAL_PLANNER_PROMPT, /record in notes a compact contract table/);

  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  for (const file of ["shape-workflow.js", "lite-plan-workflow.js", "plan-workflow.js", "one-shot-plan-workflow.js"]) {
    const text = await readFile(new URL(file, refs), "utf8");
    assert.match(text, /Contract table and negative constraints \(mandatory\)/, file);
  }
  const planWorkflow = await readFile(new URL("plan-workflow.js", refs), "utf8");
  assert.match(planWorkflow, /Contract table checks:/);
  const planReview = await readFile(new URL("plan-review-workflow.js", refs), "utf8");
  assert.match(planReview, /Fix hygiene: verify each blocking item against the actual code/);
  assert.match(planReview, /Advisory separation:/);
});
