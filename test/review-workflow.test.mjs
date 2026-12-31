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
  __PROVIDER__: "pi",
  __MODEL__: "review-model",
  __REASONING__: "medium",
  __VERIFY_PROVIDER__: "pi",
  __VERIFY_MODEL__: "verify-model",
  __VERIFY_REASONING__: "low",
  __ACCEPTANCE_PROVIDER__: "pi",
  __ACCEPTANCE_MODEL__: "accept-model",
  __ACCEPTANCE_REASONING__: "low",
};
const substitute = (bindings) =>
  Object.entries(bindings).reduce((text, [token, value]) => text.replaceAll(token, value), rawBody);

async function execute(args, agent, pipeline) {
  const runWorkflow = new AsyncFunction("args", "agent", "pipeline", substitute(defaultBindings));
  return runWorkflow(
    args,
    agent,
    pipeline ??
      (async (items, first, second) => {
        const out = [];
        for (const item of items) {
          const value = await first(item);
          out.push(second ? await second(value, item) : value);
        }
        return out;
      }),
  );
}

test("generalist reviewer verifies blocking findings only and leaves medium/low as backlog", async () => {
  const calls = [];
  const agent = async (prompt, options) => {
    calls.push({ prompt, options });
    if (options.label === "review:generalist") {
      return {
        findings: [
          { severity: "high", file: "src/a.ts", summary: "bug", evidence: "line 1", lens: "correctness" },
          { severity: "medium", file: "src/b.ts", summary: "style", evidence: "line 2", lens: "standards" },
        ],
        unverified: [],
      };
    }
    if (options.label === "verify:findings") {
      return { verdicts: [{ index: 0, isReal: true, reason: "confirmed" }] };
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
  assert.equal(reviewCalls.length, 1, "the generalist replaces one agent per lens");
  assert.equal(reviewCalls[0].options.label, "review:generalist");
  assert.equal(reviewCalls[0].options.model, "review-model");
  assert.equal(reviewCalls[0].options.reasoningLevel, "medium");
  assert.match(reviewCalls[0].prompt, /### Focus: correctness/);
  assert.match(reviewCalls[0].prompt, /### Focus: standards/);
  assert.match(reviewCalls[0].prompt, /DIGEST-EVIDENCE/);
  assert.match(reviewCalls[0].prompt, /do NOT rerun runner verification commands/);
  assert.match(reviewCalls[0].prompt, /report each defect once/i);

  const verifyCalls = calls.filter((call) => call.options.label.startsWith("verify:"));
  assert.equal(verifyCalls.length, 1, "one global verifier instead of one per lens");
  assert.equal(verifyCalls[0].options.label, "verify:findings");
  assert.equal(verifyCalls[0].options.model, "verify-model");
  assert.equal(verifyCalls[0].options.reasoningLevel, "low");
  assert.match(verifyCalls[0].prompt, /Blocking findings only/);
  assert.match(verifyCalls[0].prompt, /"severity":"high"/);
  assert.equal(verifyCalls[0].prompt.includes("style"), false, "medium/low findings are not sent to the verifier");

  const acceptance = calls.find((call) => call.options.label === "accept:all");
  assert.equal(acceptance.options.model, "accept-model");
  assert.match(acceptance.prompt, /DIGEST-EVIDENCE/);
  assert.equal(acceptance.prompt.includes('"C1"'), true, "proven command criteria are already decided");
  assert.match(acceptance.prompt, /Criteria needing your judgment/);

  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].lens, "correctness");
  assert.equal(result.backlog.length, 1);
  assert.equal(result.backlog[0].lens, "standards");
  assert.equal(result.backlog[0].severity, "medium");
  assert.equal(result.allMet, false);
  assert.deepEqual(result.telemetry, {
    reviewerAgents: 1,
    verifierAgents: 1,
    acceptanceAgents: 1,
    verificationCandidates: 1,
    skippedBacklogVerifications: 1,
  });
});

test("command-only criteria skip the acceptance agent and prove DoD from runner evidence", async () => {
  const calls = [];
  const agent = async (_prompt, options) => {
    calls.push(options.label);
    if (options.label === "review:generalist") return { findings: [], unverified: [] };
    throw new Error(`unexpected label ${options.label}`);
  };
  const result = await execute(
    {
      task: "T",
      criteria: [{ id: "C1", criterion: "command works", verify: "check-a", command: "check-a" }],
      definitionOfDone: "tests pass",
      lenses: ["correctness", "standards"],
      evidence: {
        treeHash: "git:abc",
        digest: "DIGEST",
        commands: [{ command: "check-a", exitCode: 0, outputTail: "ok" }],
      },
    },
    agent,
  );
  assert.deepEqual(calls, ["review:generalist"]);
  assert.equal(result.allMet, true);
  assert.equal(result.definitionOfDone.met, true);
  assert.equal(result.commandFailed, false);
  assert.equal(result.acceptanceFailed, false);
  assert.equal(result.telemetry.acceptanceAgents, 0);
});

test("digest review mode never overrides a failing runner command with an agent verdict", async () => {
  const calls = [];
  const agent = async (_prompt, options) => {
    calls.push(options.label);
    if (options.label === "review:generalist") return { findings: [], unverified: [] };
    if (options.label === "accept:all") {
      return {
        acceptance: [{ id: "C2", met: true, evidence: "judged ok" }],
        definitionOfDone: { met: true, evidence: "ok" },
      };
    }
    throw new Error(`unexpected label ${options.label}`);
  };
  const result = await execute(
    {
      task: "T",
      criteria: [
        { id: "C1", criterion: "command works", verify: "check-a", command: "check-a" },
        { id: "C2", criterion: "judged", verify: "read" },
      ],
      definitionOfDone: "done",
      lenses: ["correctness"],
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
  assert.equal(result.acceptanceFailed, false);
});

test("generalist merges custom lens focus text into one reviewer call and rejects unknown lenses", async () => {
  const calls = [];
  const agent = async (prompt, options) => {
    calls.push({ prompt, options });
    return { findings: [], unverified: [] };
  };
  const result = await execute(
    {
      task: "Harden login",
      criteria: [{ id: "C1", criterion: "safe login", verify: "read diff" }],
      definitionOfDone: "done",
      ui: false,
      lenses: ["correctness", "standards", "security"],
      customLenses: [{ name: "security", prompt: "Check authz boundaries and secret handling." }],
      evidence: { treeHash: "git:xyz", digest: "DIGEST", commands: [] },
    },
    agent,
  );
  assert.equal(calls.filter((call) => call.options.label.startsWith("review:")).length, 1);
  assert.match(calls[0].prompt, /Check authz boundaries and secret handling\./);
  assert.match(calls[0].prompt, /### Focus: security/);
  assert.deepEqual(result.lenses, ["correctness", "standards", "security"]);
  await assert.rejects(
    execute(
      {
        task: "T",
        criteria: [{ id: "C1", criterion: "ok", verify: "read" }],
        lenses: ["unknown"],
        evidence: { treeHash: "git:xyz", digest: "DIGEST", commands: [] },
      },
      agent,
    ),
    /unknown lens\(es\): unknown/,
  );
});

test("missing verifier verdicts become unverified and never blocking findings", async () => {
  const agent = async (_prompt, options) => {
    if (options.label === "review:generalist") {
      return {
        findings: [{ severity: "critical", file: "a.ts", summary: "bug", evidence: "e", lens: "correctness" }],
        unverified: [],
      };
    }
    if (options.label === "verify:findings") return { verdicts: [] };
    if (options.label === "accept:all") return { definitionOfDone: { met: true, evidence: "ok" } };
    throw new Error(`unexpected label ${options.label}`);
  };
  const result = await execute(
    {
      task: "T",
      criteria: [{ criterion: "judged", id: "C1", verify: "read" }],
      definitionOfDone: "done",
      lenses: ["correctness"],
      evidence: { treeHash: "git:1", digest: "D", commands: [] },
    },
    agent,
  );
  assert.equal(result.findings.length, 0);
  assert.match(result.unverified[0].item, /no verifier verdict/);
  assert.equal(result.allMet, false, "unverified findings must block allMet");
});

test("model-provided lens labels are normalized and cannot escape focus keys", async () => {
  const agent = async (_prompt, options) => {
    if (options.label === "review:generalist") {
      return {
        findings: [{ severity: "high", file: "a.ts", summary: "bug", evidence: "e", lens: "security" }],
        unverified: [],
      };
    }
    if (options.label === "verify:findings") return { verdicts: [{ index: 0, isReal: true, reason: "ok" }] };
    if (options.label === "accept:all") return { definitionOfDone: { met: true, evidence: "ok" } };
    throw new Error(`unexpected label ${options.label}`);
  };
  const result = await execute(
    {
      task: "T",
      criteria: [{ criterion: "judged", id: "C1", verify: "read" }],
      definitionOfDone: "done",
      lenses: ["correctness"],
      evidence: { treeHash: "git:1", digest: "D", commands: [] },
    },
    agent,
  );
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].lens, "correctness");
});

test("high-risk review adds an independent second pass and deduplicates merged findings", async () => {
  const reviewCalls = [];
  const agent = async (_prompt, options) => {
    if (options.label.startsWith("review:")) {
      reviewCalls.push(options.label);
      if (options.label === "review:generalist") {
        return {
          findings: [
            { severity: "high", file: "src/a.ts", summary: "same defect", evidence: "line 1", lens: "correctness" },
            { severity: "medium", file: "src/b.ts", summary: "polish", evidence: "line 2", lens: "standards" },
          ],
          unverified: [],
        };
      }
      return {
        findings: [
          { severity: "high", file: "src/a.ts", summary: "same defect", evidence: "line 1", lens: "ui" },
          { severity: "high", file: "src/c.ts", summary: "missed edge", evidence: "line 3", lens: "correctness" },
        ],
        unverified: [],
      };
    }
    if (options.label === "verify:findings") {
      return { verdicts: [{ index: 0, isReal: true, reason: "confirmed" }, { index: 1, isReal: true, reason: "confirmed" }] };
    }
    throw new Error(`unexpected label ${options.label}`);
  };
  const result = await execute(
    {
      task: "High-risk change",
      criteria: [{ id: "C1", criterion: "works", verify: "check-a", command: "check-a" }],
      risk: "high",
      lenses: ["correctness", "standards"],
      evidence: { treeHash: "git:1", digest: "DIGEST", commands: [{ criterionId: "C1", command: "check-a", exitCode: 0, outputTail: "ok" }] },
    },
    agent,
  );
  assert.deepEqual(reviewCalls, ["review:generalist", "review:generalist:2"]);
  assert.equal(result.telemetry.reviewerAgents, 2);
  assert.equal(result.telemetry.verificationCandidates, 2, "duplicate high finding across passes is verified once");
  assert.equal(result.findings.length, 2);
  assert.equal(result.allMet, false);
});

test("review workflow options are literal placeholders with no args-driven model selection", () => {
  assert.equal(/\.provider\b/.test(rawBody), false);
  assert.equal(/reasoningLevels|args\.models/.test(rawBody), false);
  for (const token of Object.keys(defaultBindings)) assert.ok(rawBody.includes(token), token);
});
