import test from "node:test";
import assert from "node:assert/strict";
import {
  CONFIG_DEFAULTS,
  exportPromptOverrides,
  parseLegacyConfigRows,
  parsePromptOverrides,
  unknownConfigOverrides,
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

test("parseLegacyConfigRows keeps removed prompt overrides and skips malformed rows", () => {
  assert.deepEqual(
    parseLegacyConfigRows([
      { key: "shapePrompt", value: JSON.stringify("legacy shape") },
      { key: "oldRemovedPrompt", value: JSON.stringify("keep me") },
      { key: "broken", value: "{not json" },
      { key: "nullRow", value: "null" },
    ]),
    { shapePrompt: "legacy shape", oldRemovedPrompt: "keep me" },
  );
});

test("unknownConfigOverrides keeps removed/unknown keys for save round-trips", () => {
  assert.deepEqual(
    unknownConfigOverrides({ planPrompt: "x", reviewMode: "full", oldRemovedPrompt: "keep me" }),
    { oldRemovedPrompt: "keep me" },
  );
  assert.deepEqual(unknownConfigOverrides(null), {});
  assert.deepEqual(unknownConfigOverrides([]), {});
});
