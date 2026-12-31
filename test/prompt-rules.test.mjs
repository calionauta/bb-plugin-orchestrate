import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_LITE_PLAN_PROMPT,
  DEFAULT_PLAN_CRITIQUE_PROMPT,
  DEFAULT_PLAN_PROMPT,
  DEFAULT_PLAN_REVIEW_PROMPT,
  DEFAULT_SHAPE_PROMPT,
  LEGACY_DEFAULT_PROMPT_HASHES,
  configWithDefaults,
  migrateLegacyPromptDefaults,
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

test("migrateLegacyPromptDefaults drops only untouched legacy defaults", () => {
  const oldDefault = "old default";
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const hashes = { shapePrompt: [digest(oldDefault)], planPrompt: [digest(oldDefault)] };
  const raw = { shapePrompt: oldDefault, planPrompt: "custom plan", litePlanPrompt: "custom lite" };
  const { config, migrated } = migrateLegacyPromptDefaults(raw, digest, hashes);
  assert.deepEqual(migrated, ["shapePrompt"]);
  assert.equal(config.shapePrompt, undefined);
  assert.equal(config.planPrompt, "custom plan");
  assert.equal(config.litePlanPrompt, "custom lite");
  assert.equal(raw.shapePrompt, oldDefault);
  assert.equal(configWithDefaults(config).shapePrompt, DEFAULT_SHAPE_PROMPT);
});

test("legacy prompt hash table covers released and previous branch defaults", () => {
  const expected = {
    shapePrompt: [
      "1574c7d938194c1dd73d06b5e5f728e921b2981f490ea2f17af204dd06d5050e",
      "b940004bbdc21f698ff064d4ef2e5ac39b41ceeb02c19cbc6e0ea7524b911655",
      "7644fd505a2a3fa0ddfdb3b030107bfaf40acd23713fccf53dcf6b1c89396980",
    ],
    planPrompt: [
      "d91b2c103f1b25e05123beb6de94157662435061008d13c3e150a12217c80862",
      "84f02470451d07c69ff29cdd9de48eaa9e75b8d673dcf68750dddc8c86608f6a",
      "cf20e96bb4cc96027bb284d27e6af5e9cf6366d1c1c2fd7083641713a7314d13",
      "bdbc76972ec98f71bfaf703d55cc8fc453a205158c7378585342b6473726f47c",
      "4a90bea4afce4974c36405593e3220cbb5b738ad9bd0e0c59b741a63fd492dae",
    ],
    planCritiquePrompt: [
      "4d0fba7d7e504587c0e31e2c4cc6582194c99bfba3400bec12f7673b2c394cbe",
      "9903f1103609259e859032e8e45cb3ea356a5feab03ec6c7c9392d27cfa86508",
      "542abd6f068690443c4860a7fc270e7ecdb4a244a2d091a439ceacc4b3c58627",
      "4233234e288a907544c6e74a06c4d23df8d21fe0b1bed6f43eae693e50bd99f0",
    ],
    litePlanPrompt: [
      "229267c39b367232c007964f5721cddeaa8400c570c1c49eaffd6a507ca71cba",
      "6d1957cda25a0f4bce0634b072fc1bf9ea61233ea24c791b825c88f5e83351b1",
      "d490537a427f7e35274c0700c6c437cb125b30fce5fdd1d67a64bab84e7b71a4",
      "a71d14b2794aea97d466f993ba3e20b256456f0cd516a3970d6a9e5f861c4470",
      "5b536e6b2450703025a8e793351217e3549abe40644546e56e270d3223eb5497",
    ],
    planReviewPrompt: [
      "66ed02d97e29967b9ec16c2477f603d79afc7972ef24fcb511a8c1733bbd85b4",
      "ab6d08b9ddc4a474838008a9a5f1f0f04d8b9ff7008fde0f0381cfce1a6b7994",
    ],
    interfaceProposalPrompt: ["27e299fe81e332b3c4f9ab01f26ea711c5721852d9c382c50a43d71568d5d177"],
    interfaceHybridPrompt: ["9fcc9478826c30d839dd4486b2ccb50e944d4cecb738116383622989dae6cfaa"],
    interfaceContrastPrompt: ["7f364aa4b54ada99146efbb5b66774adb43a420e6432dde44c39920adf591962"],
    goalPlannerPrompt: [
      "2d295c4dd07ccf1d19e8ac172300b67d0b7af512924011ddd4ad4963c1094d90",
      "440f98f0a56697122a9d78e0e09f7d8bc88b15c4c468b038ef681463a5440dc7",
    ],
    goalWorkerPrompt: ["80d85c91be8003ba1f6ab4056b55631014b7afe58db6e9c5bdd11d585f847d82"],
    kanvasCardPrompt: ["828263ce34650447970e91c87065d8ca0f99ccc5f91e31c1f7b0197bf1228dde"],
  };
  for (const [key, hashes] of Object.entries(expected)) {
    for (const hash of hashes) assert.ok(LEGACY_DEFAULT_PROMPT_HASHES[key]?.includes(hash), `${key}: ${hash}`);
  }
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
