import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("standalone orchestrate-grill-me skill runs only the interview and offers Run or Goal only after the summary", async () => {
  const skill = await readFile(
    new URL("../skills/orchestrate-grill-me/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /^---\nname: orchestrate-grill-me\n/m);
  assert.match(skill, /\/orchestrate-grill-me/);
  assert.match(skill, /does not edit files, write a plan, or start a Run\/Goal unless the human explicitly chooses/);
  assert.match(skill, /`AskUserQuestion`/);
  assert.match(skill, /`bb_search_tools`/);
  assert.match(skill, /never `tool_search`/);
  assert.match(skill, /At most \*\*2 rounds\*\*, at most \*\*10 questions per call\*\*/);
  assert.match(skill, /2-4 concrete options/);
  assert.match(skill, /recommended: exact label of one option/);
  assert.match(skill, /already passed via `grill`/);
  assert.match(skill, /1\. Thread Run in this thread/);
  assert.match(skill, /2\. Board Goal/);
  assert.match(skill, /I won't create either unless you choose\./);
  assert.match(skill, /grillRounds: settledRounds\.rounds/);
  assert.match(skill, /skip `AskUserQuestion` and record that in the summary/);
  assert.match(skill, /multiSelect, join the selected labels with `, `/);
  assert.match(skill, /inherits those fixed decisions from the Run record/);
  assert.match(skill, /do not fall back to an un-answered `--grill` Goal/);
});
