import test from "node:test";
import assert from "node:assert/strict";
import { shellCommandProblem } from "../lib/shell-command.ts";

test("shellCommandProblem accepts shell commands and rejects prose", () => {
  assert.equal(shellCommandProblem(""), null);
  assert.equal(shellCommandProblem("npm test"), null);
  assert.equal(shellCommandProblem("npm test && node --test tests/a.test.mjs"), null);
  const problem = shellCommandProblem(
    "npm test/node --test verde e: (1) o passo de pessoas não oferece Cliente/Testemunha; (2) novo fluxo",
  );
  assert.match(problem ?? "", /syntax error|unexpected/i);
});
