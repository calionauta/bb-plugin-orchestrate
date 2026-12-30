import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { filterProjectsByName, highlightNameParts, sortProjectsByName } from "../lib/project-search.ts";

test("sortProjectsByName orders projects by name ignoring case and accents", () => {
  const projects = [
    { id: "1", name: "zeta" },
    { id: "2", name: "Água" },
    { id: "3", name: "Beta" },
    { id: "4", name: "alpha" },
  ];
  assert.deepEqual(
    sortProjectsByName(projects).map((project) => project.name),
    ["Água", "alpha", "Beta", "zeta"],
  );
  assert.equal(projects[0].name, "zeta", "does not mutate the input");
});

test("filterProjectsByName matches all tokens ignoring case and diacritics", () => {
  const projects = [
    { id: "1", name: "bb-plugin-orchestrate" },
    { id: "2", name: "São Paulo Kanvas" },
    { id: "3", name: "Orchestrate Docs" },
  ];
  assert.deepEqual(
    filterProjectsByName(projects, "ORCH").map((project) => project.id),
    ["1", "3"],
  );
  assert.deepEqual(
    filterProjectsByName(projects, "sao kanvas").map((project) => project.id),
    ["2"],
  );
  assert.deepEqual(
    filterProjectsByName(projects, "  ").map((project) => project.id),
    ["1", "2", "3"],
  );
  assert.deepEqual(filterProjectsByName(projects, "missing"), []);
});

test("highlightNameParts marks case- and accent-insensitive matches", () => {
  assert.deepEqual(highlightNameParts("Água", "agua"), [{ text: "Água", match: true }]);
  assert.deepEqual(highlightNameParts("bb-plugin-orchestrate", "ORCH"), [
    { text: "bb-plugin-", match: false },
    { text: "orch", match: true },
    { text: "estrate", match: false },
  ]);
  assert.deepEqual(highlightNameParts("timer.blood", ""), [{ text: "timer.blood", match: false }]);
});

test("project selector wires the searchable combobox with sorted options", () => {
  const page = readFileSync(fileURLToPath(new URL("../components/kanvas-page.tsx", import.meta.url)), "utf8");
  assert.match(page, /sortProjectsByName\(projects\)/);
  assert.ok(page.includes("pinned: true"));
  assert.ok(page.includes("<Combobox"));
  assert.ok(!page.includes('<SelectItem value={ALL_PROJECTS}'));

  const combobox = readFileSync(
    fileURLToPath(new URL("../components/ui/combobox.tsx", import.meta.url)),
    "utf8",
  );
  for (const needle of [
    "filterProjectsByName(",
    "option.pinned !== true",
    "window.setTimeout",
    "window.clearTimeout",
    "QUERY_DEBOUNCE_MS",
    "settleBeforeAction",
    'role="combobox"',
    'role="listbox"',
    'role="option"',
    "aria-activedescendant",
    "aria-selected",
    "aria-expanded",
    "aria-controls",
    "ResponsiveDrawerShell",
    "highlightNameParts",
    "w-[340px]",
  ]) {
    assert.ok(combobox.includes(needle), `combobox.tsx is missing ${needle}`);
  }
  assert.ok(!combobox.includes("useDeferredValue"), "filtering is debounced, not deferred");
});
