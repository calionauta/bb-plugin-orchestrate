import test from "node:test";
import assert from "node:assert/strict";
import {
  EDITOR_GAP,
  VIEWPORT_MARGIN,
  placeEditorNear,
  planReviewFeedbackPayload,
  removePlanAnnotation,
  savePlanAnnotation,
} from "../lib/plan-editor.ts";

const anchor = (start, end, quote = "some quote") => ({
  start,
  end,
  quote,
  occurrence: 0,
  prefix: "",
  suffix: "",
});

test("editor opens to the right of the selection with a small gap", () => {
  const point = placeEditorNear(
    { left: 100, right: 200, top: 50 },
    { width: 320, height: 200 },
    { width: 1200, height: 800 },
  );
  assert.deepEqual(point, { left: 200 + EDITOR_GAP, top: 50 });
});

test("editor flips to the left when the right side overflows the viewport", () => {
  const point = placeEditorNear(
    { left: 850, right: 1000, top: 100 },
    { width: 320, height: 200 },
    { width: 1200, height: 800 },
  );
  assert.deepEqual(point, { left: 850 - EDITOR_GAP - 320, top: 100 });
});

test("editor stays fully inside the viewport at all edges", () => {
  const box = { width: 320, height: 200 };
  const viewport = { width: 1200, height: 800 };
  const low = placeEditorNear({ left: 100, right: 200, top: 700 }, box, viewport);
  assert.equal(low.top, 800 - 200 - VIEWPORT_MARGIN);
  assert.ok(low.top >= VIEWPORT_MARGIN && low.top + box.height <= viewport.height - VIEWPORT_MARGIN);
  const high = placeEditorNear({ left: 100, right: 200, top: -40 }, box, viewport);
  assert.equal(high.top, VIEWPORT_MARGIN);
  const edge = placeEditorNear({ left: 10, right: 490, top: 10 }, box, { width: 500, height: 800 });
  assert.equal(edge.left, VIEWPORT_MARGIN);
  assert.ok(edge.left + box.width <= 500 - VIEWPORT_MARGIN);
});

test("editor clamps into a narrow viewport and falls back when there is no selection rect", () => {
  const point = placeEditorNear(
    { left: 50, right: 300, top: 20 },
    { width: 320, height: 200 },
    { width: 340, height: 500 },
  );
  assert.equal(point.left, VIEWPORT_MARGIN);
  assert.ok(point.left + 320 <= 340 - VIEWPORT_MARGIN);
  assert.deepEqual(placeEditorNear(null, { width: 320, height: 200 }, { width: 1200, height: 800 }), {
    left: VIEWPORT_MARGIN,
    top: VIEWPORT_MARGIN,
  });
});

test("saving creates one trimmed annotation keyed by its range", () => {
  const result = savePlanAnnotation([], { anchor: anchor(10, 20), editId: null, note: "  Fix this  " }, "a1", 20);
  assert.equal(result.kind, "saved");
  assert.equal(result.created, true);
  assert.equal(result.id, "a1");
  assert.equal(result.annotations.length, 1);
  assert.equal(result.annotations[0].note, "Fix this");
  assert.equal(result.annotations[0].start, 10);
  assert.equal(result.annotations[0].end, 20);
});

test("saving the exact range of an existing annotation updates it instead of duplicating", () => {
  const first = savePlanAnnotation([], { anchor: anchor(10, 20), editId: null, note: "First" }, "a1", 20);
  const second = savePlanAnnotation(
    first.annotations,
    { anchor: anchor(10, 20), editId: null, note: "Updated" },
    "a2",
    20,
  );
  assert.equal(second.kind, "saved");
  assert.equal(second.created, false);
  assert.equal(second.id, "a1");
  assert.equal(second.annotations.length, 1);
  assert.equal(second.annotations[0].note, "Updated");
});

test("edit mode updates only the targeted annotation", () => {
  const one = savePlanAnnotation([], { anchor: anchor(10, 20), editId: null, note: "First" }, "a1", 20);
  const two = savePlanAnnotation(
    one.annotations,
    { anchor: anchor(40, 50), editId: null, note: "Second" },
    "a2",
    20,
  );
  const edited = savePlanAnnotation(
    two.annotations,
    { anchor: anchor(10, 20), editId: "a1", note: "Changed" },
    "a3",
    20,
  );
  assert.equal(edited.kind, "saved");
  assert.equal(edited.id, "a1");
  assert.equal(edited.created, false);
  assert.deepEqual(
    edited.annotations.map((item) => item.note),
    ["Changed", "Second"],
  );
  assert.deepEqual(
    removePlanAnnotation(edited.annotations, "a1").map((item) => item.id),
    ["a2"],
  );
});

test("the 20-annotation cap refuses a new save and keeps existing annotations", () => {
  let annotations = [];
  for (let index = 0; index < 20; index++) {
    const saved = savePlanAnnotation(
      annotations,
      { anchor: anchor(index * 10, index * 10 + 5), editId: null, note: `Note ${index + 1}` },
      `a${index + 1}`,
      20,
    );
    assert.equal(saved.kind, "saved");
    annotations = saved.annotations;
  }
  const refused = savePlanAnnotation(
    annotations,
    { anchor: anchor(500, 510), editId: null, note: "Note 21" },
    "a21",
    20,
  );
  assert.equal(refused.kind, "limit");
  assert.equal(refused.annotations, annotations);
  assert.equal(refused.annotations.length, 20);
  assert.equal(refused.annotations[19].note, "Note 20");
  const stillEditable = savePlanAnnotation(
    annotations,
    { anchor: anchor(0, 5), editId: "a1", note: "Edited at cap" },
    "a21",
    20,
  );
  assert.equal(stillEditable.kind, "saved");
  assert.equal(stillEditable.annotations.length, 20);
  assert.equal(stillEditable.annotations[0].note, "Edited at cap");
});

test("empty notes are ignored", () => {
  const result = savePlanAnnotation([], { anchor: anchor(10, 20), editId: null, note: "   " }, "a1", 20);
  assert.equal(result.kind, "empty");
  assert.equal(result.annotations.length, 0);
});

test("plan review feedback payload trims comments and omits empty fields", () => {
  const annotations = [{ ...anchor(0, 10, "quoted line"), id: "a1", note: "split this" }];
  assert.deepEqual(planReviewFeedbackPayload(annotations, "  keep the API  "), {
    annotations: [{ quote: "quoted line", note: "split this", occurrence: 0, prefix: "", suffix: "" }],
    comment: "keep the API",
  });
  assert.deepEqual(planReviewFeedbackPayload([], "   "), {});
  assert.deepEqual(planReviewFeedbackPayload([], "just a comment"), { comment: "just a comment" });
});
