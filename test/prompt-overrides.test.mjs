import test from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG_DEFAULTS,
  exportPromptOverrides,
  parsePromptOverrides,
} from "../lib/config.ts";

test("exportPromptOverrides returns only customized prompt fields", () => {
  const exported = exportPromptOverrides({
    ...CONFIG_DEFAULTS,
    planPrompt: "custom plan prompt",
    definitionOfDone: "custom dod",
    decisionModel: "other-model",
  });
  assert.deepEqual(exported, { definitionOfDone: "custom dod", planPrompt: "custom plan prompt" });
  assert.deepEqual(exportPromptOverrides(CONFIG_DEFAULTS), {});
});

test("parsePromptOverrides accepts prompt keys only and validates values", () => {
  assert.deepEqual(parsePromptOverrides({ shapePrompt: "shaped", goalWorkerPrompt: "work" }), {
    shapePrompt: "shaped",
    goalWorkerPrompt: "work",
  });
  assert.throws(() => parsePromptOverrides({ notAKey: "x" }), /Unknown prompt key/);
  assert.throws(() => parsePromptOverrides({ shapePrompt: 1 }), /must be a string/);
  assert.throws(() => parsePromptOverrides({ shapePrompt: "x".repeat(60001) }), /longer than 60000/);
  assert.throws(() => parsePromptOverrides([]), /JSON object/);
});
