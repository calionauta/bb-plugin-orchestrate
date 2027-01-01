import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("standalone orchestrate-grill-me skill uses AskUserQuestion for the interview and final gate with refine/restart options", async () => {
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
  assert.match(skill, /2 rounds per interview cycle/);
  assert.match(skill, /10 questions per AskUserQuestion call/);
  assert.match(skill, /\{ questions: \[\{ header, question, options: \[\{ label, description\? \}\], multiSelect\? \}\] \}/);
  assert.match(skill, /append `\(Recommended\)` to its label/);
  assert.match(skill, /The plugin always offers `Other` for free text/);
  assert.match(skill, /skip `AskUserQuestion` and record that in the summary/);
  assert.match(skill, /Challenges? contradictions|Challenge contradictions/);
  assert.match(skill, /join selected labels with `, `/);
  assert.match(skill, /make each `AskUserQuestion` call your final action in the turn/);
  assert.match(skill, /Do not add a separate waiting message/);
  assert.match(skill, /never duplicate this offer as plain text/);
  assert.match(skill, /header `Next step`/);
  assert.match(skill, /Grill complete\. Want me to start execution with these decisions already passed via grill\?/);
  assert.match(skill, /`Thread Run in this thread \(Recommended\)`/);
  assert.match(skill, /`Board Goal`/);
  assert.match(skill, /`Refine \/ ask more questions`/);
  assert.match(skill, /`Stop here`/);
  assert.match(skill, /`What should I refine before starting execution\?`/);
  assert.match(skill, /`Ask more frontier questions \(Recommended\)`/);
  assert.match(skill, /`Revisit a settled decision`/);
  assert.match(skill, /`Restart grill from scratch`/);
  assert.match(skill, /ask one short clarification via `AskUserQuestion`/);
  assert.match(skill, /grillRounds: finalRounds/);
  assert.match(skill, /At most \*\*2 rounds\*\*, at most \*\*20 answers per round\*\*/);
  assert.match(skill, /never silently overflow or truncate/);
  assert.match(skill, /un-answered `--grill` Run/);
  assert.match(skill, /un-answered `--grill` Goal/);
});
