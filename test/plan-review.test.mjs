import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

function resultText(result) {
  if (typeof result === "string") return result;
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

async function pendingForm(harness) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const pending = harness.inspection.pendingInteractions;
    if (pending.length > 0) return pending[0];
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("no pending interaction appeared");
}

async function boot() {
  const { bb, harness } = createFakePluginHost({ pluginId: "orchestrate" });
  await plugin(bb);
  return harness;
}

test("orchestrate_plan_review returns the human's annotations", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan\n\n- Do X" });
  const pending = await pendingForm(harness);
  assert.equal(pending.rendererId, "plan-review");
  assert.deepEqual(pending.payload, { plan: "# Plan\n\n- Do X" });

  harness.behavior.submitInteraction(pending.id, {
    verdict: "changes_requested",
    annotations: [{ quote: "Do X", note: "Do Y instead" }],
  });
  const text = resultText(await call);
  assert.match(text, /NOT approved/);
  assert.match(text, /Do Y instead/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review approval returns the proceed instruction", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", {
    plan: "# Plan",
    title: "My plan",
  });
  const pending = await pendingForm(harness);
  assert.equal(pending.title, "My plan");
  harness.behavior.submitInteraction(pending.id, { verdict: "approved" });
  assert.match(resultText(await call), /Plan approved/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review cancellation is an error the agent can act on", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.cancelInteraction(pending.id);
  assert.match(resultText(await call), /ended without a verdict/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review fails fast on an empty changes_requested", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, { verdict: "changes_requested" });
  await assert.rejects(call, /outside the contract/i);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review rejects an empty plan before asking the human", async () => {
  const harness = await boot();
  await assert.rejects(harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "   " }));
  assert.equal(harness.inspection.pendingInteractions.length, 0);
  await harness.lifecycle.dispose();
});
