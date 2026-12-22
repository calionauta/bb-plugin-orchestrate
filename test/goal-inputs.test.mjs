import test from "node:test";
import assert from "node:assert/strict";
import {
  GOAL_ATTACHMENT_MAX_BYTES,
  GOAL_ATTACHMENT_MAX_COUNT,
  GOAL_OBJECTIVE_MAX,
  GOAL_PLAN_INPUT_MAX,
  diffGoalInputs,
  emptyGoalInputs,
  goalInputsFromView,
  mergeGoalInputs,
  moveGoalObjectiveOverflowToPlan,
  normalizeGoalInputs,
  startingMaterialPromptBlock,
  utf8ByteLength,
  validateGoalInputs,
} from "../lib/goal-inputs.ts";

test("goal inputs normalize trims, sanitize attachment names and validate all bounds", () => {
  const raw = {
    objective: "  Ship the editor  ",
    doneWhen: "  npm run check  ",
    limits: "  no new deps  ",
    planInput: "  1. Extract component\n2. Add annotations  ",
    attachments: [{ name: "C:\\docs\\..\\plan.md", content: "details" }],
  };
  const normalized = normalizeGoalInputs(raw);
  assert.equal(normalized.objective, "Ship the editor");
  assert.equal(normalized.doneWhen, "npm run check");
  assert.equal(normalized.limits, "no new deps");
  assert.equal(normalized.planInput, "1. Extract component\n2. Add annotations");
  assert.deepEqual(normalized.attachments, [{ name: "plan.md", content: "details" }]);
  assert.equal(validateGoalInputs(raw), null);

  assert.match(validateGoalInputs({ objective: "  " }), /3\.\.600/);
  assert.match(validateGoalInputs({ objective: "x".repeat(GOAL_OBJECTIVE_MAX + 1) }), /3\.\.600/);
  assert.match(validateGoalInputs({ objective: "outcome", planInput: "x".repeat(GOAL_PLAN_INPUT_MAX + 1) }), /20000/);
  assert.match(
    validateGoalInputs({ objective: "outcome", doneWhen: "x".repeat(1001) }),
    /1000/,
  );
  assert.match(validateGoalInputs({ objective: "outcome", attachments: [{ name: "a.md", content: "" }] }), /empty/);
  assert.match(
    validateGoalInputs({ objective: "outcome", attachments: [{ name: "a.bin", content: "abc\u0000def" }] }),
    /binary/,
  );
  const many = Array.from({ length: GOAL_ATTACHMENT_MAX_COUNT + 1 }, (_, i) => ({
    name: `f${i}.md`,
    content: "x",
  }));
  assert.match(validateGoalInputs({ objective: "outcome", attachments: many }), /at most 5/);
  const big = "é".repeat(Math.floor(GOAL_ATTACHMENT_MAX_BYTES / 2) + 2);
  assert.match(
    validateGoalInputs({ objective: "outcome", attachments: [{ name: "big.md", content: big }] }),
    /larger than 64 KB/,
  );
  const half = "x".repeat(50 * 1024);
  assert.match(
    validateGoalInputs({
      objective: "outcome",
      attachments: [1, 2, 3].map((i) => ({ name: `part${i}.md`, content: half })),
    }),
    /keep all attached files within 128 KB/,
  );
  assert.equal(utf8ByteLength("é"), 2);
});

test("goal inputs merge patches and diff only changed fields", () => {
  const base = {
    ...emptyGoalInputs(),
    objective: "Old outcome",
    doneWhen: "check-old",
    planInput: "Old plan",
    attachments: [{ name: "a.md", content: "A" }],
  };
  const merged = mergeGoalInputs(base, { objective: "New outcome", planInput: "New plan" });
  assert.equal(merged.objective, "New outcome");
  assert.equal(merged.doneWhen, "check-old");
  assert.equal(merged.planInput, "New plan");
  assert.deepEqual(merged.attachments, base.attachments);
  assert.deepEqual(diffGoalInputs(base, merged), { objective: "New outcome", planInput: "New plan" });
  assert.equal(diffGoalInputs(base, { ...base, objective: "  Old outcome  " }), null);
  assert.deepEqual(diffGoalInputs(base, { ...base, attachments: [] }), { attachments: [] });

  const legacyView = goalInputsFromView({ objective: "Legacy", doneWhen: "", limits: "" });
  assert.equal(legacyView.planInput, "");
  assert.deepEqual(legacyView.attachments, []);
});

test("starting material prompt block fences content safely and preserves every attachment", () => {
  assert.equal(startingMaterialPromptBlock({ planInput: "  ", attachments: [] }), "");
  const block = startingMaterialPromptBlock({
    planInput: "Step 1\n```js\nnoop()\n```",
    attachments: [{ name: "spec.md", content: "Use ```fences``` inside\n" }],
  });
  assert.match(block, /not the approved plan contract/);
  assert.match(block, /preserve every stated requirement/i);
  assert.match(block, /### Pasted plan\/spec/);
  assert.match(block, /Step 1/);
  assert.match(block, /### Attached file: spec\.md/);
  assert.match(block, /````text\nUse ```fences``` inside\n````/);
});

test("goal overflow moves into starting plan/spec only when both sides fit", () => {
  const objective = `${"x".repeat(600)}\n\nExtra detailed requirement`;
  const moved = moveGoalObjectiveOverflowToPlan({
    objective,
    doneWhen: "npm test",
    limits: "",
    planInput: "Existing notes",
    attachments: [],
  });
  assert.notEqual(moved, null);
  assert.equal(moved.objective.length, 600);
  assert.equal(moved.planInput, "Existing notes\n\nExtra detailed requirement");
  assert.equal(moved.doneWhen, "npm test");

  assert.equal(
    moveGoalObjectiveOverflowToPlan({
      objective: `${"x".repeat(600)}${"y".repeat(20001)}`,
      doneWhen: "",
      limits: "",
      planInput: "",
      attachments: [],
    }),
    null,
  );
  assert.equal(
    moveGoalObjectiveOverflowToPlan({
      objective: "short goal",
      doneWhen: "",
      limits: "",
      planInput: "",
      attachments: [],
    }),
    null,
  );
});
