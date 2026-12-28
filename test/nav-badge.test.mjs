import test from "node:test";
import assert from "node:assert/strict";
import {
  NAV_BADGE_STYLE,
  badgeKindFor,
  decorateNavBadges,
  mountNavBadgeStyle,
} from "../lib/nav-badge-dom.ts";

test("nav badge CSS keeps count circular black/white and the working dot bottom-right", () => {
  assert.match(NAV_BADGE_STYLE, /\[data-orchestrate-badge="count"\] > span/);
  assert.match(NAV_BADGE_STYLE, /background-color: #000/);
  assert.match(NAV_BADGE_STYLE, /color: #fff/);
  assert.match(NAV_BADGE_STYLE, /background-color: var\(--success, #10b981\)/);
  assert.match(NAV_BADGE_STYLE, /box-shadow: 0 0 0 1\.5px var\(--sidebar, transparent\)/);
  assert.match(NAV_BADGE_STYLE, /border-radius: 9999px/);
  assert.match(
    NAV_BADGE_STYLE,
    /html\[data-orchestrate-working="true"\] \[data-orchestrate-nav-button\]::after/,
  );
  assert.match(NAV_BADGE_STYLE, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(NAV_BADGE_STYLE, /data-nav-badge-tone/);
});

test("badgeKindFor separates an empty dot from a text count", () => {
  assert.equal(badgeKindFor("3"), "count");
  assert.equal(badgeKindFor(""), "dot");
  assert.equal(badgeKindFor("  "), "dot");
  assert.equal(badgeKindFor(null), "dot");
});

function fakeElement(tagName, { text = "", children = [] } = {}) {
  const attributes = new Map();
  return {
    tagName,
    textContent: text,
    children,
    parentElement: null,
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    querySelector(selector) {
      if (selector === "button") return children.find((child) => child.tagName === "BUTTON") ?? null;
      if (selector === ":scope > span") return children.find((child) => child.tagName === "SPAN") ?? null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'span[aria-hidden="true"]') {
        const found = [];
        const visit = (node) => {
          for (const child of node.children ?? []) {
            if (child.getAttribute("aria-hidden") === "true") found.push(child);
            visit(child);
          }
        };
        visit(this);
        return found;
      }
      return [];
    },
    contains(other) {
      return children.includes(other);
    },
    closest() {
      return null;
    },
  };
}

test("decorateNavBadges tags rail/list items, buttons and count/dot badges", () => {
  const railCount = fakeElement("SPAN", { text: "3" });
  railCount.setAttribute("aria-hidden", "true");
  railCount.children.push(fakeElement("SPAN", { text: "3" }));
  const railButton = fakeElement("BUTTON", { children: [railCount] });
  const railItem = fakeElement("SPAN", { children: [railButton] });

  const listDot = fakeElement("SPAN", { text: "" });
  listDot.setAttribute("aria-hidden", "true");
  listDot.children.push(fakeElement("SPAN"));
  const listButton = fakeElement("BUTTON", { children: [] });
  const listItem = fakeElement("DIV", { children: [listButton, listDot] });

  const marked = [];
  const doc = {
    querySelectorAll(selector) {
      if (selector.includes("data-nav-rail-item")) return [railItem];
      if (selector.includes("data-sidebar-navigation-item")) return [listItem];
      if (selector.includes("a[href*=")) return [];
      if (selector.includes("button[aria-label")) return [];
      return marked;
    },
  };
  decorateNavBadges(doc);
  assert.equal(railItem.getAttribute("data-orchestrate-nav-item"), "rail");
  assert.equal(railButton.getAttribute("data-orchestrate-nav-button"), "rail");
  assert.equal(railCount.getAttribute("data-orchestrate-badge"), "count");
  assert.equal(listItem.getAttribute("data-orchestrate-nav-item"), "list");
  assert.equal(listButton.getAttribute("data-orchestrate-nav-button"), "list");
  assert.equal(listDot.getAttribute("data-orchestrate-badge"), "dot");
});

test("decorateNavBadges keeps the anchor button when the wrapper was already seen", () => {
  const anchor = fakeElement("A");
  const wrapper = fakeElement("DIV", { children: [anchor] });
  anchor.parentElement = wrapper;
  const doc = {
    querySelectorAll(selector) {
      if (selector.includes("data-nav-rail-item")) return [];
      if (selector.includes("data-sidebar-navigation-item")) return [wrapper];
      if (selector.includes("a[href*=")) return [anchor];
      if (selector.includes("button[aria-label")) return [];
      return [];
    },
  };
  decorateNavBadges(doc);
  assert.equal(wrapper.getAttribute("data-orchestrate-nav-item"), "list");
  assert.equal(anchor.getAttribute("data-orchestrate-nav-button"), "list");
});

test("mountNavBadgeStyle injects and removes its style element", () => {
  const appended = [];
  let removed = false;
  const style = {
    textContent: "",
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    remove() {
      removed = true;
    },
  };
  const doc = {
    createElement: (tag) => {
      assert.equal(tag, "style");
      return style;
    },
    head: {
      append: (node) => appended.push(node),
    },
  };
  const dispose = mountNavBadgeStyle(doc);
  assert.equal(appended.length, 1);
  assert.equal(style.textContent, NAV_BADGE_STYLE);
  assert.equal(style.attributes["data-orchestrate-nav-badge"], "");
  dispose();
  assert.equal(removed, true);
});
