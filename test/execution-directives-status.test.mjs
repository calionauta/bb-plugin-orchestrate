import test from "node:test";
import assert from "node:assert/strict";
import { executionRulesStatus } from "../lib/execution-directives-status.ts";

const decision = { configured: true, health: { state: "ok" } };
const rules = {
  configured: true,
  plainThread: [{ id: "modulator-build", label: "Modulator build" }],
  orchestrateExecution: [{ id: "modulator-build", label: "Modulator build" }],
};

test("execution rules status reports On independently of detector state", () => {
  const status = executionRulesStatus(decision, rules);
  assert.equal(status.state, "On");
  assert.equal(status.active, true);
  assert.match(status.summary, /Modulator build/);
  assert.match(status.summary, /Independent of the detector toggle/);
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
      orchestrateExecution: [{ id: "x", label: "Worker rule" }],
    }).state,
    "Workers only",
  );
  assert.equal(
    executionRulesStatus({ ...decision, configured: false }, { ...rules, configured: false }).state,
    "Not set up",
  );
  assert.equal(
    executionRulesStatus({ ...decision, health: { state: "error" } }, rules).state,
    "Unavailable",
  );
  assert.equal(executionRulesStatus(null, rules).state, "Loading");
});
