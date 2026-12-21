import assert from "node:assert/strict";
import test from "node:test";
import { anchorFor } from "../lib/plan-anchor.ts";
import {
  MARKER_GUTTER_LEFT,
  MARKER_MIN_SPACING,
  domRangeFromFlat,
  flatRangeFromDom,
  hitTestPlanMarks,
  measurePlanMarks,
  planDomModel,
  PlanMarks,
  samePlanMarks,
} from "../components/plan-review-marks.ts";

globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };

function makeDom(rootChildren) {
  const doc = {
    ordered: [],
    createRange() {
      return new FakeRange(doc);
    },
  };
  const refresh = () => {
    doc.ordered = [];
    const walk = (node) => {
      if (node.nodeType === 3) doc.ordered.push(node);
      else node.childNodes.forEach(walk);
    };
    walk(root);
  };
  const text = (data, rect) => ({
    nodeType: 3,
    data,
    parent: null,
    ownerDocument: doc,
    get parentElement() {
      return this.parent;
    },
    rect: rect ?? null,
  });
  const element = (tag, attrs = {}, children = []) => {
    const node = {
      nodeType: 1,
      tag,
      attrs,
      childNodes: [],
      parent: null,
      ownerDocument: doc,
      hasAttribute(name) {
        return Object.hasOwn(this.attrs, name);
      },
      closest(selector) {
        const name = selector.replace(/^\[|\]$/g, "");
        let current = this;
        while (current !== null) {
          if (current.nodeType === 1 && current.hasAttribute(name)) return current;
          current = current.parent;
        }
        return null;
      },
      contains(other) {
        let current = other;
        while (current !== null) {
          if (current === this) return true;
          current = current.parent;
        }
        return false;
      },
    };
    for (const child of children) {
      child.parent = node;
      node.childNodes.push(child);
    }
    return node;
  };
  const root = element("div", {}, rootChildren(element, text));
  refresh();
  return { doc, root };
}

class FakeRange {
  constructor(doc) {
    this.doc = doc;
    this.startNode = null;
    this.startOffset = 0;
    this.endNode = null;
    this.endOffset = 0;
  }
  setStart(node, offset) {
    this.startNode = node;
    this.startOffset = offset;
  }
  setEnd(node, offset) {
    this.endNode = node;
    this.endOffset = offset;
  }
  get startContainer() {
    return this.startNode;
  }
  get endContainer() {
    return this.endNode;
  }
  get collapsed() {
    return this.startNode === this.endNode && this.startOffset === this.endOffset;
  }
  key(node, offset) {
    return [this.doc.ordered.indexOf(node), offset];
  }
  compare(a, b) {
    return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
  }
  comparePoint(node, offset) {
    const point = this.key(node, offset);
    if (this.compare(point, this.key(this.startNode, this.startOffset)) < 0) return -1;
    if (this.compare(point, this.key(this.endNode, this.endOffset)) > 0) return 1;
    return 0;
  }
  getClientRects() {
    const rects = [];
    const start = this.key(this.startNode, this.startOffset);
    const end = this.key(this.endNode, this.endOffset);
    for (const node of this.doc.ordered) {
      const nodeStart = this.key(node, 0);
      const nodeEnd = this.key(node, node.data.length);
      if (this.compare(start, nodeEnd) >= 0 || this.compare(end, nodeStart) <= 0) continue;
      if (node.rect !== null) rects.push(node.rect);
    }
    return rects;
  }
}

// Build a plan: "Before. " then an opaque Mermaid subtree then two adjacent inline text nodes.
function setupPlan() {
  const container = {
    clientLeft: 1,
    clientTop: 2,
    scrollLeft: 10,
    scrollTop: 20,
    getBoundingClientRect: () => ({ left: 100, top: 50 }),
  };
  const built = makeDom((element, text) => {
    const before = text("Before. ", { left: 120, top: 80, width: 60, height: 20 });
    const mermaid = element("div", { "data-mermaid": "" }, [
      text("graph TD\nA-->B", { left: 120, top: 90, width: 90, height: 20 }),
    ]);
    const alpha = text("Alpha", { left: 120, top: 100, width: 50, height: 20 });
    const rest = text(" text", { left: 170, top: 100, width: 40, height: 20 });
    const paragraph = element("p", {}, [alpha, rest]);
    const planContent = element("div", {}, [before, mermaid, paragraph]);
    const markerLayer = element("div", { "data-plan-marks": "" }, [text("1", null)]);
    return [planContent, markerLayer];
  });
  return {
    doc: built.doc,
    planContent: built.root.childNodes[0],
    markerLayer: built.root.childNodes[1],
    container,
  };
}

test("DOM walk keeps text nodes in order, one separator per Mermaid subtree, and excludes the marks layer", () => {
  const { planContent } = setupPlan();
  const model = planDomModel(planContent);
  assert.deepEqual(
    model.segments.map((segment) => (segment.kind === "text" ? segment.text : "\uFFFC")),
    ["Before. ", "\uFFFC", "Alpha", " text"],
  );
  assert.equal(model.segments.filter((segment) => segment.kind === "separator").length, 1);
  assert.equal(model.entries.length, 3);
  assert.equal(model.entries[1].start, 9);
  assert.equal(model.entries[2].start, 14);
});

test("DOM selection spanning inline formatting maps to one contiguous range and back", () => {
  const { planContent, doc } = setupPlan();
  const model = planDomModel(planContent);
  const alpha = doc.ordered.find((node) => node.data === "Alpha");
  const rest = doc.ordered.find((node) => node.data === " text");
  const selection = doc.createRange();
  selection.setStart(alpha, 2);
  selection.setEnd(rest, 2);
  const flat = flatRangeFromDom(model, planContent, selection);
  assert.deepEqual(flat, [11, 16]);
  const back = domRangeFromFlat(model, flat);
  assert.equal(back.startNode, alpha);
  assert.equal(back.startOffset, 2);
  assert.equal(back.endNode, rest);
  assert.equal(back.endOffset, 2);
});

test("selections outside content or inside a Mermaid subtree are rejected", () => {
  const { planContent, doc } = setupPlan();
  const model = planDomModel(planContent);
  const mermaidText = doc.ordered.find((node) => node.data.startsWith("graph"));
  const alpha = doc.ordered.find((node) => node.data === "Alpha");
  const insideMermaid = doc.createRange();
  insideMermaid.setStart(mermaidText, 0);
  insideMermaid.setEnd(mermaidText, 5);
  assert.equal(flatRangeFromDom(model, planContent, insideMermaid), null);
  const outside = doc.createRange();
  outside.setStart(alpha, 0);
  outside.setEnd(alpha, 3);
  assert.equal(flatRangeFromDom(model, { contains: () => false }, outside), null);
});

test("Mermaid separator-crossing selection cannot become an anchor", () => {
  const { planContent, doc } = setupPlan();
  const model = planDomModel(planContent);
  const [before, mermaidText, alpha] = doc.ordered;
  void mermaidText;
  const selection = doc.createRange();
  selection.setStart(before, 0);
  selection.setEnd(alpha, 5);
  const flat = flatRangeFromDom(model, planContent, selection);
  assert.ok(flat !== null && flat[0] < 8 && flat[1] > 9);
  assert.equal(anchorFor(model.segments, flat), null);
});

test("measurePlanMarks offsets rects into container coordinates and skips unresolved anchors without mutating input", () => {
  const { planContent, container } = setupPlan();
  const model = planDomModel(planContent);
  const alphaAnchor = anchorFor(model.segments, [9, 14]);
  const unresolved = { quote: "Missing quote", start: 0, end: 13, occurrence: 0 };
  const annotations = [
    { id: "bad", anchor: unresolved },
    { id: "alpha", anchor: alphaAnchor },
  ];
  const marks = measurePlanMarks(container, planContent, annotations);
  assert.equal(annotations.length, 2);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].id, "alpha");
  assert.equal(marks[0].index, 2);
  assert.deepEqual(marks[0].rects, [{ left: 29, top: 68, width: 50, height: 20 }]);
  assert.equal(marks[0].marker.left, MARKER_GUTTER_LEFT);
});

test("identical ranges get distinct stacked gutter markers and hit-testing picks the shortest overlap", () => {
  const { planContent, container } = setupPlan();
  const model = planDomModel(planContent);
  const annotations = [
    { id: "long", anchor: anchorFor(model.segments, [9, 19]) },
    { id: "short", anchor: anchorFor(model.segments, [9, 14]) },
    { id: "dup", anchor: anchorFor(model.segments, [9, 14]) },
  ];
  const marks = measurePlanMarks(container, planContent, annotations);
  assert.equal(marks.length, 3);
  const tops = marks.map((mark) => mark.marker.top);
  for (let i = 0; i < tops.length; i++) {
    assert.equal(marks[i].marker.left, MARKER_GUTTER_LEFT);
    for (let j = 0; j < i; j++) {
      assert.ok(Math.abs(tops[i] - tops[j]) >= MARKER_MIN_SPACING, "markers must not stack");
    }
  }
  assert.equal(marks[0].connector, null);
  assert.equal(marks[1].connector?.height, MARKER_MIN_SPACING);
  assert.equal(marks[2].connector?.height, MARKER_MIN_SPACING * 2);
  // "Alpha" client box is 120..170 x 100..120; the shortest overlapping range wins there.
  assert.equal(hitTestPlanMarks(marks, container, 125, 105), "short");
  // " text" only overlaps the long range.
  assert.equal(hitTestPlanMarks(marks, container, 185, 105), "long");
  assert.equal(hitTestPlanMarks(marks, container, 50, 50), null);
});

test("inverted annotation order stacks markers by vertical line order while preserving numbering and connectors", () => {
  const container = {
    clientLeft: 0,
    clientTop: 0,
    scrollLeft: 0,
    scrollTop: 0,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  };
  const { doc, root } = makeDom((element, text) => {
    const upper = element("p", {}, [text("Upper", { left: 0, top: 100, width: 50, height: 20 })]);
    const lower = element("p", {}, [text("Lower", { left: 0, top: 120, width: 50, height: 20 })]);
    return [element("div", {}, [upper, lower]), element("div", { "data-plan-marks": "" }, [])];
  });
  const planContent = root.childNodes[0];
  const model = planDomModel(planContent);
  const annotations = [
    { id: "lower", anchor: anchorFor(model.segments, [5, 10]) },
    { id: "upper", anchor: anchorFor(model.segments, [0, 5]) },
  ];
  const marks = measurePlanMarks(container, planContent, annotations);
  assert.deepEqual(marks.map((mark) => [mark.id, mark.index]), [
    ["lower", 1],
    ["upper", 2],
  ]);
  assert.equal(marks[0].marker.top, 160);
  assert.deepEqual(marks[0].connector, { left: MARKER_GUTTER_LEFT + 11, top: 130, height: 30 });
  assert.equal(marks[1].marker.top, 110);
  assert.equal(marks[1].connector, null);
  assert.ok(marks[1].marker.top < marks[0].marker.top, "upper-line marker must stay above lower-line marker");
  assert.equal(hitTestPlanMarks(marks, container, 10, 130), "lower");
  assert.equal(hitTestPlanMarks(marks, container, 10, 110), "upper");
});

test("PlanMarks disables marker buttons while busy and keeps numbered labels and visible focus styling", () => {
  const marks = [
    {
      id: "alpha",
      index: 1,
      span: 5,
      quote: "Alpha",
      rects: [{ left: 0, top: 0, width: 50, height: 20 }],
      marker: { left: MARKER_GUTTER_LEFT, top: 10 },
      connector: null,
    },
  ];
  const busyTree = PlanMarks({ marks, activeId: null, onPick: () => {}, disabled: true });
  const busyButton = busyTree.props.children.find((child) => child.type === "button");
  assert.equal(busyButton.props.disabled, true);
  assert.equal(busyButton.props["aria-label"], "Annotation 1");
  assert.equal(busyButton.props.children, "1");
  assert.match(busyButton.props.className, /focus-visible:ring-offset-2/);
  assert.match(busyButton.props.className, /border-primary/);
  const activeTree = PlanMarks({ marks, activeId: "alpha", onPick: () => {} });
  const activeButton = activeTree.props.children.find((child) => child.type === "button");
  assert.equal(activeButton.props.disabled, false);
  assert.equal(activeButton.props["aria-pressed"], true);
});

test("PlanMarks gives inactive highlights a >=3:1 theme-token boundary distinct from active", () => {
  const marks = [
    {
      id: "alpha",
      index: 1,
      span: 5,
      quote: "Alpha",
      rects: [{ left: 0, top: 0, width: 50, height: 20 }],
      marker: { left: MARKER_GUTTER_LEFT, top: 10 },
      connector: { left: 0, top: 20, height: 10 },
    },
  ];
  const inactiveBox = PlanMarks({ marks, activeId: null, onPick: () => {} }).props.children.find(
    (child) => child.type === "span" && child.props.style?.width === 50,
  );
  assert.match(inactiveBox.props.className, /border-muted-foreground/);
  assert.match(inactiveBox.props.className, /ring-muted-foreground/);
  assert.doesNotMatch(inactiveBox.props.className, /border-transparent|ring-primary/);
  const activeBox = PlanMarks({ marks, activeId: "alpha", onPick: () => {} }).props.children.find(
    (child) => child.type === "span" && child.props.style?.width === 50,
  );
  assert.match(activeBox.props.className, /border-primary/);
  assert.match(activeBox.props.className, /ring-primary\/50/);
  assert.notEqual(inactiveBox.props.className, activeBox.props.className);
});

test("samePlanMarks keeps the previous mark array when geometry and identity are unchanged", () => {
  const mark = (overrides = {}) => ({
    id: "alpha",
    index: 1,
    span: 5,
    quote: "Alpha",
    rects: [
      { left: 10, top: 20, width: 30, height: 16 },
      { left: 0, top: 40, width: 12, height: 16 },
    ],
    marker: { left: MARKER_GUTTER_LEFT, top: 50 },
    connector: null,
    ...overrides,
  });
  const base = [mark()];
  assert.equal(samePlanMarks(base, [mark()]), true);
  assert.equal(samePlanMarks(base, []), false);
  assert.equal(samePlanMarks(base, [mark({ id: "beta" })]), false);
  assert.equal(samePlanMarks(base, [mark({ quote: "Alpho" })]), false);
  assert.equal(samePlanMarks(base, [mark({ marker: { left: MARKER_GUTTER_LEFT, top: 51 } })]), false);
  assert.equal(samePlanMarks(base, [mark({ rects: [mark().rects[0]] })]), false);
  assert.equal(
    samePlanMarks(base, [mark({ rects: [mark().rects[0], { left: 0, top: 40, width: 13, height: 16 }] })]),
    false,
  );
});
