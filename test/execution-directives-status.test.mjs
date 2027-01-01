import test from "node:test";
import assert from "node:assert/strict";
import { executionRulesStatus } from "../lib/execution-directives-status.ts";

const decision = { configured: true, health: { state: "ok" } };
const rules = {
  configured: true,
  plainThread: [{ id: "modulator-build", label: "Modulator build", actionKind: "env" }],
  orchestrateExecution: [{ id: "modulator-build", label: "Modulator build", actionKind: "env" }],
};

test("execution rules status reports isolated workspace launch rules separately", () => {
  const status = executionRulesStatus(decision, {
    configured: true,
    plainThread: [{ id: "isolated-env", label: "Isolated env", actionKind: "env", isolatedWorkspaceOnly: true }],
    orchestrateExecution: [],
  });
  assert.equal(status.state, "On");
  assert.match(status.summary, /Isolated env/);
  assert.match(status.summary, /isolated worktrees only/);
  assert.doesNotMatch(status.summary, /plain threads at session launch/);
});

test("execution rules status reports On independently of detector state", () => {
  const status = executionRulesStatus(decision, rules);
  assert.equal(status.state, "On");
  assert.equal(status.active, true);
  assert.match(status.summary, /Modulator build/);
  assert.match(status.summary, /Independent of the detector toggle/);
});

test("plain launch env rules stay On without a decision model", () => {
  const status = executionRulesStatus(
    { configured: false, health: { state: "not_configured" } },
    {
      configured: false,
      plainThread: [{ id: "plain-env", label: "Plain env", actionKind: "env" }],
      orchestrateExecution: [],
    },
  );
  assert.equal(status.state, "On");
  assert.equal(status.active, true);
  assert.match(status.summary, /session launch/);
  assert.doesNotMatch(status.summary, /Decision API key/);
});

test("execution rules status covers disabled, workers-only, not-set-up and health-error states", () => {
  assert.equal(
    executionRulesStatus(decision, { configured: true, plainThread: [], orchestrateExecution: [] }).state,
    "Off",
  );
  assert.equal(
    executionRulesStatus(decision, {
      configured: true,
      plainThread: [],
      orchestrateExecution: [{ id: "x", label: "Worker rule", actionKind: "prompt" }],
    }).state,
    "Workers only",
  );
  assert.equal(
    executionRulesStatus(
      { ...decision, configured: false },
      {
        ...rules,
        configured: false,
        plainThread: [{ id: "style", label: "Style", actionKind: "prompt" }],
      },
    ).state,
    "Not set up",
  );
  assert.equal(
    executionRulesStatus(
      { ...decision, health: { state: "error" } },
      {
        ...rules,
        plainThread: [{ id: "style", label: "Style", actionKind: "prompt" }],
      },
    ).state,
    "Unavailable",
  );
  assert.equal(executionRulesStatus(null, rules).state, "Loading");
});
