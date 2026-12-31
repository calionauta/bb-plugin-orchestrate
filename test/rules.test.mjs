import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RULES_PROMPT_CHARS,
  MAX_RULE_TEXT,
  houseCheckCommands,
  matchingRules,
  normalizeProjectRules,
  parseProjectRule,
  plannerRulesCatalogBlock,
  projectRulesPromptBlock,
  ruleMatchesScope,
} from "../lib/rules.ts";

test("parseProjectRule validates type, scope and caps", () => {
  const constraint = parseProjectRule({
    type: "constraint",
    label: "Tests",
    text: "Run node --test before finishing",
    scope: { kind: "files", prefix: "./tests/" },
  });
  assert.equal(constraint.ok, true);
  assert.deepEqual(constraint.rule.scope, { kind: "files", prefix: "tests" });

  const kindRule = parseProjectRule({
    type: "check",
    label: "UI check",
    command: "npm run typecheck",
    scope: { kind: "kind", kindName: "UI Docs" },
  });
  assert.equal(kindRule.ok, true);
  assert.deepEqual(kindRule.rule.scope, { kind: "kind", value: "ui-docs" });

  const always = parseProjectRule({ type: "constraint", text: "keep diffs small" });
  assert.equal(always.ok, true);
  assert.deepEqual(always.rule.scope, { kind: "always" });

  assert.equal(parseProjectRule({ type: "constraint", text: "" }).ok, false);
  assert.equal(parseProjectRule({ type: "check", command: "" }).ok, false);
  assert.equal(parseProjectRule({ type: "check", command: "a\nb" }).ok, false);
  assert.equal(parseProjectRule({ type: "constraint", text: "x".repeat(MAX_RULE_TEXT + 1) }).ok, false);
  assert.equal(parseProjectRule({ type: "unknown", text: "x" }).ok, false);
  assert.equal(parseProjectRule({ type: "constraint", text: "x", scope: { kind: "bogus" } }).ok, false);
});

test("scope matching is normalized and respects disabled rules", () => {
  const all = parseProjectRule({ type: "constraint", text: "all" });
  const ui = parseProjectRule({ type: "constraint", text: "ui", scope: { kind: "kind", kindName: "UI" } });
  const files = parseProjectRule({ type: "constraint", text: "files", scope: { kind: "files", prefix: "src/ui" } });
  const off = parseProjectRule({ type: "constraint", text: "off", enabled: false, scope: { kind: "always" } });
  assert.ok(all.ok && ui.ok && files.ok && off.ok);
  const rules = [all.rule, ui.rule, files.rule, off.rule];

  assert.equal(ruleMatchesScope(ui.rule, { kind: "" }), false);
  assert.equal(ruleMatchesScope(ui.rule, { kind: "ui" }), true);
  assert.equal(ruleMatchesScope(files.rule, { files: ["src/ui/button.tsx"] }), true);
  assert.equal(ruleMatchesScope(files.rule, { files: ["src/util.ts"] }), false);
  assert.equal(ruleMatchesScope(files.rule, { files: ["src/ui-kit/a.ts"] }), false);

  const matched = matchingRules(rules, { kind: "UI", files: ["src/ui/a.ts"] });
  assert.deepEqual(matched.map((rule) => rule.text), ["all", "ui", "files"]);
});

test("prompt blocks keep the hard character cap including newline separators", () => {
  const make = (text) => ({ type: "constraint", label: "R", text, scope: { kind: "always" } });
  for (const block of [projectRulesPromptBlock, plannerRulesCatalogBlock]) {
    for (let count = 1; count <= 12; count += 1) {
      const rules = normalizeProjectRules(Array.from({ length: count }, () => make("x".repeat(MAX_RULE_TEXT))));
      const currentLength = block(rules, { files: [] }).length;
      const linePrefix = "- [all cards] R: ";
      const textLength = MAX_RULES_PROMPT_CHARS - currentLength - linePrefix.length;
      if (textLength < 1 || textLength > MAX_RULE_TEXT) continue;
      const tuned = [...rules, ...normalizeProjectRules([make("x".repeat(textLength))])];
      const output = block(tuned, { files: [] });
      assert.ok(
        output.length <= MAX_RULES_PROMPT_CHARS,
        `${block.name} exceeded cap (${output.length}) at count ${count}`,
      );
    }
  }
});

test("prompt blocks inject only matching constraints and checks", () => {
  const rules = normalizeProjectRules([
    { type: "constraint", label: "Docs", text: "Update README when flags change", scope: { kind: "always" } },
    { type: "tool", text: "dropped" },
    { type: "check", label: "Types", command: "npm run typecheck", scope: { kind: "files", prefix: "src" } },
    { type: "constraint", label: "UI", text: "Keep focus rings", scope: { kind: "kind", value: "ui" } },
  ]);
  assert.equal(rules.length, 3);

  const worker = projectRulesPromptBlock(rules, { kind: "", files: ["src/a.ts"] });
  assert.match(worker, /Docs: Update README/);
  assert.match(worker, /Types: check: `npm run typecheck`/);
  assert.doesNotMatch(worker, /Keep focus rings/);

  assert.deepEqual(houseCheckCommands(rules, { kind: "ui", files: ["src/a.ts"] }), ["npm run typecheck"]);
  assert.deepEqual(houseCheckCommands(rules, { kind: "ui", files: [] }), []);
  assert.equal(projectRulesPromptBlock([], { files: [] }), "");

  const catalog = plannerRulesCatalogBlock(rules);
  assert.match(catalog, /Project rules/);
  assert.match(catalog, /Keep focus rings/);
  assert.match(catalog, /npm run typecheck/);
});
