import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_LITE_PLAN_PROMPT,
  DEFAULT_PLAN_CRITIQUE_PROMPT,
  DEFAULT_PLAN_PROMPT,
  DEFAULT_PLAN_REVIEW_PROMPT,
  DEFAULT_SHAPE_PROMPT,
} from "../lib/config.ts";

const bundling = /Task bundling rule: bundle implementation and its tests in the same delivery task/;
const sharedCommand = /Verification command rule: when several criteria are proven by the same test file\/suite, reuse ONE shared table-driven test command/;

test("default workflow prompts bundle tests and share verification commands", () => {
  assert.match(DEFAULT_PLAN_PROMPT, bundling);
  assert.match(DEFAULT_PLAN_PROMPT, sharedCommand);
  assert.match(DEFAULT_LITE_PLAN_PROMPT, bundling);
  assert.match(DEFAULT_LITE_PLAN_PROMPT, sharedCommand);
  assert.match(DEFAULT_SHAPE_PROMPT, sharedCommand);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /A separate task whose main purpose is adding tests/);
  assert.match(DEFAULT_PLAN_CRITIQUE_PROMPT, /separate inline or --test-name-pattern commands/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /Tasks keep implementation and its tests together/);
  assert.match(DEFAULT_PLAN_REVIEW_PROMPT, /one shared table-driven test command/);
});

test("workflow fallback prompts mirror the bundling and command rules", async () => {
  const refs = new URL("../skills/orchestrate/references/", import.meta.url);
  const shape = await readFile(new URL("shape-workflow.js", refs), "utf8");
  const lite = await readFile(new URL("lite-plan-workflow.js", refs), "utf8");
  const plan = await readFile(new URL("plan-workflow.js", refs), "utf8");
  const review = await readFile(new URL("plan-review-workflow.js", refs), "utf8");
  assert.match(shape, sharedCommand);
  assert.match(lite, bundling);
  assert.match(lite, sharedCommand);
  assert.match(plan, bundling);
  assert.match(plan, sharedCommand);
  assert.match(plan, /A separate task whose main purpose is adding tests/);
  assert.match(review, /Tasks keep implementation and its tests together/);
});
