import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(
  new URL("../skills/orchestrate/references/review-workflow.js", import.meta.url),
  "utf8",
);
const rawBody = source.slice(source.indexOf("const criteria"));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const defaultBindings = {
  "__PROVIDER__": "pi",
  "__MODEL__": "review-model",
  "__REASONING__": "medium",
  "__REASONING_CORRECTNESS__": "high",
  "__REASONING_STANDARDS__": "medium",
  "__REASONING_UI__": "medium",
  "__VERIFY_PROVIDER__": "pi",
  "__VERIFY_MODEL__": "verify-model",
  "__VERIFY_REASONING__": "low",
  "__ACCEPTANCE_PROVIDER__": "pi",
  "__ACCEPTANCE_MODEL__": "accept-model",
  "__ACCEPTANCE_REASONING__": "low",
};
const substitute = (bindings) =>
  Object.entries(bindings).reduce((text, [token, value]) => text.replaceAll(token, value), rawBody);

async function execute(args, agent, pipeline) {
  const runWorkflow = new AsyncFunction("args", "agent", "pipeline", substitute(defaultBindings));
  return runWorkflow(args, agent, pipeline ?? (async (items, first, second) => {
    const out = [];
    for (const item of items) {
      const value = await first(item);
      out.push(second ? await second(value, item) : value);
    }
    return out;
  }));
}

test("digest review mode proves command criteria deterministically, verifies findings, and routes per-stage reasoning/models", async () => {
  const calls = [];
  const agent = async (prompt, options) => {
    calls.push({ prompt, options });
    if (options.label === "review:correctness") {
      return {
        findings: [
          { severity: "high", file: "src/a.ts", summary: "bug", evidence: "line 1" },
        ],
        unverified: [],
      };
    }
    if (options.label === "review:standards") return { findings: [], unverified: [] };
    if (options.label === "verify:correctness") {
      return { verdicts: [{ index: 0, isReal: false, reason: "not a defect" }] };
    }
    if (options.label === "accept:all") {
      return {
        acceptance: [{ id: "C2", met: true, evidence: "digest shows the judged behavior" }],
        definitionOfDone: { met: true, evidence: "runner checks passed in digest" },
      };
    }
    throw new Error(`unexpected label ${options.label}`);
  };

  const result = await execute(
    {
      task: "Make the change",
      criteria: [
        { id: "C1", criterion: "command works", verify: "check-a", command: "check-a" },
        { id: "C2", criterion: "judged quality", verify: "read diff" },
      ],
      ui: false,
      lenses: ["correctness", "standards"],
      definitionOfDone: "tests pass and docs updated",
      evidence: {
        treeHash: "git:abc",
        digest: "DIGEST-EVIDENCE",
        commands: [{ criterionId: "C1", command: "check-a", exitCode: 0, outputTail: "ok" }],
      },
    },
    agent,
  );

  const reviewCalls = calls.filter((call) => call.options.label.startsWith("review:"));
  assert.equal(reviewCalls.length, 2);
  assert.deepEqual(
    reviewCalls.map((call) => [call.options.label, call.options.model, call.options.reasoningLevel]),
    [
      ["review:correctness", "review-model", "high"],
      ["review:standards", "review-model", "medium"],
    ],
  );
  assert.ok(reviewCalls.every((call) => call.prompt.includes("DIGEST-EVIDENCE")));
  assert.ok(reviewCalls.every((call) => /do NOT rerun runner verification commands/.test(call.prompt)));

  const verify = calls.find((call) => call.options.label === "verify:correctness");
  assert.equal(verify.options.model, "verify-model");
  assert.equal(verify.options.reasoningLevel, "low");
  assert.match(verify.prompt, /DIGEST-EVIDENCE/);

  const acceptance = calls.find((call) => call.options.label === "accept:all");
  assert.equal(acceptance.options.model, "accept-model");
  assert.equal(acceptance.options.reasoningLevel, "low");
  assert.match(acceptance.prompt, /Do NOT run commands or inspect files/);
  assert.match(acceptance.prompt, /Treat the runner commands in the digest as the complete configured check set/);
  assert.match(acceptance.prompt, /do NOT mark the shared DoD false merely because a check not listed there/);
  assert.match(acceptance.prompt, /DIGEST-EVIDENCE/);
  assert.equal(acceptance.prompt.includes('"C1"'), true, "proven command criteria are shown as already decided");
  assert.match(acceptance.prompt, /Criteria needing your judgment/);

  assert.equal(result.mode, "digest");
  assert.equal(result.treeHash, "git:abc");
  assert.deepEqual(result.findings, []);
  assert.equal(result.allMet, true);
  const c1 = result.acceptance.find((entry) => entry.id === "C1");
  assert.equal(c1.met, true);
  assert.match(c1.evidence, /Runner ran `check-a`/);
  const c2 = result.acceptance.find((entry) => entry.id === "C2");
  assert.equal(c2.met, true);
  assert.equal(result.definitionOfDone.met, true);
});

test("review workflow runs selected custom lenses with their configured prompt", async () => {
  const calls = [];
  const agent = async (prompt, options) => {
    calls.push({ prompt, options });
    if (options.label === "accept:all") {
      return {
        acceptance: [{ id: "C1", met: true, evidence: "judged ok" }],
        definitionOfDone: { met: true, evidence: "ok" },
      };
    }
    return { findings: [], unverified: [] };
  };
  await execute(
    {
      task: "Harden the login flow",
      criteria: [{ id: "C1", criterion: "safe login", verify: "read diff" }],
      definitionOfDone: "done",
      ui: false,
      lenses: ["correctness", "standards", "security"],
      customLenses: [{ name: "security", prompt: "Check authz boundaries and secret handling." }],
      evidence: { treeHash: "git:xyz", digest: "DIGEST", commands: [] },
    },
    agent,
  );
  const security = calls.find((call) => call.options.label === "review:security");
  assert.ok(security, "custom lens reviewer must be invoked");
  assert.match(security.prompt, /Check authz boundaries and secret handling\./);
  assert.match(security.prompt, /Harden the login flow/);
  assert.match(security.prompt, /DIGEST/);

  await assert.rejects(
    execute(
      {
        task: "T",
        criteria: [{ id: "C1", criterion: "ok", verify: "read" }],
        ui: false,
        lenses: ["security"],
        customLenses: [],
        evidence: { treeHash: "git:xyz", digest: "DIGEST", commands: [] },
      },
      agent,
    ),
    /unknown lens\(es\): security/,
  );
});

test("digest review mode never overrides a failing runner command with an agent verdict", async () => {
  const calls = [];
  const agent = async (prompt, options) => {
    calls.push({ prompt, options });
    if (options.label === "accept:all") {
      return {
        acceptance: [{ id: "C2", met: true, evidence: "judged ok" }],
        definitionOfDone: { met: true, evidence: "ok" },
      };
    }
    return { findings: [], unverified: [] };
  };
  const result = await execute(
    {
      task: "T",
      criteria: [
        { id: "C1", criterion: "command works", verify: "check-a", command: "check-a" },
        { id: "C2", criterion: "judged", verify: "read" },
      ],
      definitionOfDone: "done",
      lenses: ["correctness", "standards"],
      evidence: {
        treeHash: "git:def",
        digest: "D",
        commands: [{ command: "check-a", exitCode: 1, outputTail: "failed" }],
      },
    },
    agent,
  );
  assert.equal(result.acceptance.find((entry) => entry.id === "C1").met, false);
  assert.match(result.acceptance.find((entry) => entry.id === "C1").evidence, /exit 1/);
  assert.equal(result.allMet, false);
  assert.equal(result.commandFailed, true);
  assert.equal(result.acceptanceFailed, false, "command exit is runner proof, not a judged acceptance gap");
  assert.equal(calls.filter((call) => call.options.label === "review:*").length, 0);
});

test("full review mode keeps the legacy all-criteria acceptance call without digest proof", async () => {
  const calls = [];
  const agent = async (prompt, options) => {
    calls.push({ prompt, options });
    if (options.label === "accept:all") {
      return {
        acceptance: [
          { id: "C1", met: true, evidence: "ran check-a: ok" },
          { id: "C2", met: true, evidence: "read the method" },
        ],
        definitionOfDone: { met: true, evidence: "tests ran ok" },
      };
    }
    return { findings: [], unverified: [] };
  };
  const result = await execute(
    {
      task: "T",
      criteria: [
        { id: "C1", criterion: "command works", verify: "check-a", command: "check-a" },
        { id: "C2", criterion: "judged", verify: "read" },
      ],
      definitionOfDone: "done",
      ui: true,
      lenses: ["correctness", "standards", "ui"],
    },
    agent,
  );
  const reviewLabels = calls.filter((call) => call.options.label.startsWith("review:")).map((call) => call.options.label);
  assert.deepEqual(reviewLabels, ["review:correctness", "review:standards", "review:ui"]);
  const acceptance = calls.find((call) => call.options.label === "accept:all");
  assert.equal(acceptance.prompt.includes("Do NOT run commands or inspect files"), false);
  assert.match(acceptance.prompt, /"id":"C1"/);
  assert.match(acceptance.prompt, /"id":"C2"/);
  assert.equal(result.mode, "full");
  assert.equal(result.treeHash, null);
  assert.equal(result.allMet, true);
  assert.equal(result.acceptance.length, 2);
});

test("digest review mode flags judged and DoD gaps as acceptanceFailed", async () => {
  const agent = async (prompt, options) => {
    if (options.label === "accept:all") {
      return {
        acceptance: [{ id: "C2", met: false, evidence: "digest shows the judged item missing" }],
        definitionOfDone: { met: true, evidence: "ok" },
      };
    }
    return { findings: [], unverified: [] };
  };
  const result = await execute(
    {
      task: "T",
      criteria: [
        { id: "C1", criterion: "command works", verify: "check-a", command: "check-a" },
        { id: "C2", criterion: "judged", verify: "read" },
      ],
      definitionOfDone: "done",
      lenses: ["correctness", "standards"],
      evidence: {
        treeHash: "git:abc",
        digest: "D",
        commands: [{ command: "check-a", exitCode: 0, outputTail: "ok" }],
      },
    },
    agent,
  );
  assert.equal(result.allMet, false);
  assert.equal(result.commandFailed, false);
  assert.equal(result.acceptanceFailed, true);
});

test("verified medium/low findings become non-blocking backlog without failing allMet", async () => {
  const prompts = [];
  const agent = async (prompt, options) => {
    prompts.push(prompt);
    if (options.label === "review:ui") {
      return {
        findings: [
          { severity: "medium", file: "src/ui.tsx", summary: "minor polish", evidence: "line 3" },
        ],
        unverified: [],
      };
    }
    if (options.label === "verify:ui") {
      return { verdicts: [{ index: 0, isReal: true, reason: "verified" }] };
    }
    if (options.label === "accept:all") {
      return { definitionOfDone: { met: true, evidence: "digest ok" } };
    }
    return { findings: [], unverified: [] };
  };
  const result = await execute(
    {
      task: "T",
      criteria: [{ id: "C1", criterion: "command works", verify: "check-a", command: "check-a" }],
      definitionOfDone: "done",
      ui: true,
      lenses: ["correctness", "standards", "ui"],
      evidence: {
        treeHash: "git:abc",
        digest: "D",
        commands: [{ command: "check-a", exitCode: 0, outputTail: "ok" }],
      },
    },
    agent,
  );
  assert.equal(result.findings.length, 0);
  assert.deepEqual(result.backlog.map((item) => [item.lens, item.severity]), [["ui", "medium"]]);
  assert.equal(result.allMet, true);
  assert.ok(prompts.some((prompt) => prompt.includes("Finding severity policy")));
  assert.ok(prompts.some((prompt) => prompt.includes("fake/tautological/mock-only test used to satisfy an acceptance criterion")));
});

test("workflow backlog stays within the server cap and field limits", async () => {
  const findings = Array.from({ length: 35 }, (_, index) => ({
    severity: "medium",
    file: "src/a.ts",
    summary: `item ${index} ${"x".repeat(1400)}`,
    evidence: `evidence ${"y".repeat(2300)}`,
  }));
  const agent = async (prompt, options) => {
    if (options.label === "review:correctness") return { findings, unverified: [] };
    if (options.label === "verify:correctness") {
      return { verdicts: findings.map((_, index) => ({ index, isReal: true, reason: "verified" })) };
    }
    if (options.label === "accept:all") return { definitionOfDone: { met: true, evidence: "ok" } };
    return { findings: [], unverified: [] };
  };
  const result = await execute(
    {
      task: "T",
      criteria: [{ id: "C1", criterion: "command works", verify: "check-a", command: "check-a" }],
      definitionOfDone: "done",
      lenses: ["correctness", "standards"],
      evidence: { treeHash: "git:abc", digest: "D", commands: [{ command: "check-a", exitCode: 0, outputTail: "ok" }] },
    },
    agent,
  );
  assert.equal(result.backlog.length, 30);
  assert.ok(result.backlog.every((item) => item.summary.length <= 1200 && item.evidence.length <= 2000));
});

test("verified high findings stay blocking and are not counted as backlog", async () => {
  const agent = async (prompt, options) => {
    if (options.label === "review:correctness") {
      return {
        findings: [
          { severity: "high", file: "src/a.ts", summary: "reachable bug", evidence: "line 1" },
        ],
        unverified: [],
      };
    }
    if (options.label === "verify:correctness") {
      return { verdicts: [{ index: 0, isReal: true, reason: "reproduced" }] };
    }
    return { findings: [], unverified: [] };
  };
  const result = await execute(
    {
      task: "T",
      criteria: [{ id: "C1", criterion: "command works", verify: "check-a", command: "check-a" }],
      definitionOfDone: "done",
      lenses: ["correctness", "standards"],
      evidence: {
        treeHash: "git:abc",
        digest: "D",
        commands: [{ command: "check-a", exitCode: 0, outputTail: "ok" }],
      },
    },
    agent,
  );
  assert.equal(result.findings.length, 1);
  assert.equal(result.backlog.length, 0);
  assert.equal(result.allMet, false);
});

test("review workflow options are literal placeholders with no args-driven model selection", () => {
  assert.equal(/\.provider\b/.test(rawBody), false);
  assert.equal(/reasoningLevels|args\.models/.test(rawBody), false);
  for (const token of Object.keys(defaultBindings)) assert.ok(rawBody.includes(token), token);
});
