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

test("orchestrate_plan_review keeps legacy {quote, note} annotations readable", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan\n\n- Do X" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, {
    verdict: "changes_requested",
    annotations: [{ quote: "Do X", note: "Do Y instead" }],
  });
  const text = resultText(await call);
  assert.match(text, /1\. "Do X" -> Do Y instead/);
  assert.doesNotMatch(text, /\[/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review preserves an optional locator and forwards it to the planner", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan\n\nFirst. Repeat this. Other." });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, {
    verdict: "changes_requested",
    annotations: [
      { quote: "Repeat this.", note: "Clarify", occurrence: 1, prefix: "First. ", suffix: " Other." },
    ],
  });
  const text = resultText(await call);
  assert.match(text, /"Repeat this\." \[occurrence 1, prefix "First\. ", suffix " Other\."\] -> Clarify/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review rejects out-of-bounds locator fields", async () => {
  const invalidLocators = [
    { occurrence: -1 },
    { occurrence: 0.5 },
    { prefix: "A".repeat(61) },
    { suffix: "B".repeat(61) },
  ];
  for (const locator of invalidLocators) {
    const harness = await boot();
    const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
    const pending = await pendingForm(harness);
    harness.behavior.submitInteraction(pending.id, {
      verdict: "changes_requested",
      annotations: [{ quote: "Do X", note: "Fix it", ...locator }],
    });
    await assert.rejects(call, /outside the contract/i);
    await harness.lifecycle.dispose();
  }
});

test("orchestrate_plan_review distinguishes equal quotes by their locators", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, {
    verdict: "changes_requested",
    annotations: [
      { quote: "Repeat this.", note: "First fix", occurrence: 0, prefix: "Alpha. ", suffix: " Between." },
      { quote: "Repeat this.", note: "Second fix", occurrence: 1, prefix: "Beta. ", suffix: " End." },
    ],
  });
  const text = resultText(await call);
  assert.match(text, /"Repeat this\." \[occurrence 0, prefix "Alpha\. ", suffix " Between\."\] -> First fix/);
  assert.match(text, /"Repeat this\." \[occurrence 1, prefix "Beta\. ", suffix " End\."\] -> Second fix/);
  assert.notEqual(
    text.split("\n").find((line) => line.includes("First fix")),
    text.split("\n").find((line) => line.includes("Second fix")),
  );
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review rejects a whitespace-only general comment", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, { verdict: "changes_requested", comment: "   " });
  await assert.rejects(call, /outside the contract/i);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review accepts a legacy non-empty short quote on the wire", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, {
    verdict: "changes_requested",
    annotations: [{ quote: "Do", note: "Fix it" }],
  });
  const text = resultText(await call);
  assert.match(text, /1\. "Do" -> Fix it/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review accepts an empty general comment on approval", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, { verdict: "approved", comment: "" });
  assert.match(resultText(await call), /Plan approved/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review accepts an annotated changes_requested with an empty general comment", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, {
    verdict: "changes_requested",
    annotations: [{ quote: "Do X", note: "Fix it" }],
    comment: "",
  });
  const text = resultText(await call);
  assert.match(text, /1\. "Do X" -> Fix it/);
  assert.doesNotMatch(text, /General comment:/);
  await harness.lifecycle.dispose();
});

test("orchestrate_plan_review still rejects changes_requested with no annotations and no comment", async () => {
  const harness = await boot();
  const call = harness.behavior.callAgentTool("orchestrate_plan_review", { plan: "# Plan" });
  const pending = await pendingForm(harness);
  harness.behavior.submitInteraction(pending.id, { verdict: "changes_requested" });
  await assert.rejects(call, /outside the contract/i);
  await harness.lifecycle.dispose();
});
