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

const bundling = /Task bundling rule: bundle implementation and its tests in the same delivery task/;
const criteriaIds = /include the test files in the implementation task's files and the criteria they prove in its criteriaIds/;
const protectedFiles = /Never list a protected path in the same task's files/;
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
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /A separate task whose main purpose is adding tests/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /separate inline or --test-name-pattern commands/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /distinct named assertion or table row for every criterion/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, semantics);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /test-only task/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /distinct named assertion or table row for every criterion/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, semantics);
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

test("legacy prompt hash table covers all five changed defaults", () => {
  for (const key of ["shapePrompt", "planPrompt", "planCritiquePrompt", "litePlanPrompt", "planReviewPrompt"]) {
    assert.ok(LEGACY_DEFAULT_PROMPT_HASHES[key]?.length > 0, key);
  }
});
