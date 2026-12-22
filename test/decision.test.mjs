import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import {
  addOrchestrateInvocation,
  DECISION_ERROR_KINDS,
  decisionErrorCopy,
  decisionTooltipCopy,
  detectorActive,
  isOrchestrateInvocation,
  percent,
  stripOrchestrateInvocation,
  suggestionDelayMs,
  withOrchestrateCommandMention,
} from "../lib/decision-copy.ts";
import { DECISION_OPTIONS, decisionFromAnswer } from "../lib/decision.ts";

function resultText(result) {
  if (typeof result === "string") return result;
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

async function boot(settings = {}) {
  const fixture = {
    decisionBaseUrl: "https://decision.test/v1",
    decisionModel: "test-model",
    decisionApiKey: "",
    decisionThreshold: 0.7,
    decisionDetectorEnabled: true,
    ...settings,
  };
  const { bb, harness } = createFakePluginHost({ pluginId: "orchestrate" });
  await plugin(bb);
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  const { decisionApiKey, ...values } = fixture;
  await harness.behavior.callRpc("config_save", {
    values: { ...current, ...values },
    apiKey: decisionApiKey,
  });
  return harness;
}

function withFetch(responder, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init?.method, headers: init?.headers, body });
    return responder(body, calls.length);
  };
  return Promise.resolve()
    .then(() => run(calls))
    .finally(() => {
      globalThis.fetch = original;
    });
}

const okAnswer = (choice, confidence = 0.86, probabilities = null) =>
  new Response(
    JSON.stringify({
      answers: {
        decision: {
          type: "choice",
          choice,
          confidence,
          probabilities: probabilities ?? { [choice]: confidence },
        },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

test("invocation detection and stripping are conservative and preserve mentions", () => {
  for (const text of [
    "/orchestrate fix the bug",
    "please use orchestrate to plan this",
    "orchestrate this migration",
    "plan with orchestrate: add export",
  ]) {
    assert.equal(isOrchestrateInvocation(text), true, text);
  }
  for (const text of [
    "implement the decision model in orchestrate",
    "orchestrate a meeting tomorrow",
    "fix the typo",
  ]) {
    assert.equal(isOrchestrateInvocation(text), false, text);
  }

  assert.equal(stripOrchestrateInvocation("/orchestrate fix X", []).text, "fix X");
  assert.equal(stripOrchestrateInvocation("use orchestrate to add tests", []).text, "add tests");
  assert.equal(stripOrchestrateInvocation("use orchestrate: add tests", []).text, "add tests");
  assert.equal(stripOrchestrateInvocation("please orchestrate this: add tests", []).text, "add tests");

  const input = "use orchestrate to fix @file bug";
  const from = input.indexOf("@file");
  const mention = { from, to: from + 5, target: "file" };
  const stripped = stripOrchestrateInvocation(input, [mention]);
  assert.equal(stripped.text, "fix @file bug");
  assert.equal(stripped.mentions.length, 1);
  assert.equal(stripped.text.slice(stripped.mentions[0].from, stripped.mentions[0].to), "@file");
  assert.equal(stripped.mentions[0].target, "file");

  const added = addOrchestrateInvocation("fix @file bug", [
    { from: 4, to: 9, target: "file" },
  ]);
  assert.equal(added.text, "/orchestrate fix @file bug");
  assert.equal(added.text.slice(added.mentions[0].from, added.mentions[0].to), "@file");
  assert.equal(added.mentions[0].target, "file");
  assert.equal(addOrchestrateInvocation("  fix bug", []).text, "/orchestrate fix bug");
});

test("typed /orchestrate gets the skill command mention so deferred-skill providers expand it", () => {
  assert.equal(withOrchestrateCommandMention("fix /orchestrate bug", []), null);
  assert.equal(withOrchestrateCommandMention("/orchestratex fix bug", []), null);
  const mentioned = withOrchestrateCommandMention("/orchestrate fix bug", []);
  assert.deepEqual(mentioned, {
    text: "/orchestrate fix bug",
    mentions: [
      {
        kind: "command",
        trigger: "/",
        name: "orchestrate",
        source: "skill",
        origin: "user",
        label: "orchestrate",
        argumentHint: null,
        from: 0,
        to: 12,
      },
    ],
  });
  assert.equal(withOrchestrateCommandMention("/orchestrate fix bug", mentioned.mentions), null);
  assert.equal(
    withOrchestrateCommandMention("/orchestrate fix bug", [{ from: 0, to: 5, kind: "thread" }]),
    null,
  );
});

test("decision parsing validates the choice and computes confidence", () => {
  const outcome = decisionFromAnswer(
    "invocation",
    {
      type: "choice",
      choice: "direct",
      confidence: 0.82,
      probabilities: { orchestrate: 0.18, direct: 0.82 },
    },
    0.7,
    "jev-latest",
    123,
  );
  assert.equal(outcome.kind, "invocation");
  assert.equal(outcome.choice, "direct");
  assert.equal(outcome.confident, true);
  assert.equal(outcome.threshold, 0.7);
  assert.equal(outcome.model, "jev-latest");
  assert.equal(outcome.latencyMs, 123);
  assert.equal(outcome.probabilities[0].label, "direct");
  assert.equal(outcome.probabilities[0].probability, 0.82);
  assert.equal(outcome.probabilities[1].label, "orchestrate");
  assert.throws(
    () =>
      decisionFromAnswer(
        "invocation",
        { type: "choice", choice: "banana", confidence: 0.9 },
        0.7,
        "m",
        1,
      ),
    /unknown option/i,
  );
  assert.equal(DECISION_OPTIONS["goal"].length, 3);
  assert.equal(percent(0.826), "83%");
});

test("decision error copy covers every kind with a clear hint", () => {
  for (const kind of DECISION_ERROR_KINDS) {
    const copy = decisionErrorCopy({ kind, message: "raw" });
    assert.ok(copy.title.length > 5, kind);
    assert.ok(copy.hint.length > 5, kind);
  }
  assert.equal(decisionErrorCopy({ kind: "setup", message: "x" }).settings, true);
  assert.equal(decisionErrorCopy({ kind: "auth", message: "x" }).settings, true);
  assert.equal(decisionErrorCopy({ kind: "timeout", message: "x" }).settings, false);
  assert.match(decisionErrorCopy({ kind: "setup", message: "x" }).hint, /Orchestrate works without it/);
  for (const kind of DECISION_ERROR_KINDS) {
    const copy = decisionTooltipCopy({ kind, message: "raw upstream payload" });
    assert.ok(copy.title.length > 0 && copy.title.length <= 48);
    assert.ok(copy.hint.length > 0 && copy.hint.length <= 72);
    assert.ok(!`${copy.title} ${copy.hint}`.includes("raw upstream payload"));
  }
});

test("without a key Orchestrate works normally and the decision tools explain setup", async () => {
  const harness = await boot();
  await withFetch(
    async () => {
      throw new Error("fetch must not be called without a key");
    },
    async (calls) => {
      const config = await harness.behavior.callRpc("decision_config", null);
      assert.equal(config.configured, false);
      assert.equal(config.apiKeySet, false);
      assert.equal(config.detectorEnabled, true);
      assert.equal(config.debounceMs, 3000);
      assert.equal(config.throttleMs, 15000);
      assert.equal(config.health.state, "unknown");

      const invocation = await harness.behavior.callRpc("decision_invocation", {
        text: "/orchestrate fix X",
      });
      assert.equal(invocation.status, "error");
      assert.equal(invocation.error.kind, "setup");

      const check = await harness.behavior.callRpc("decision_check", null);
      assert.equal(check.ok, false);
      assert.equal(check.error.kind, "setup");

      const tool = JSON.parse(
        resultText(
          await harness.behavior.callAgentTool("orchestrate_decide", {
            kind: "preflight",
            subject: "fix typo",
          }),
        ),
      );
      assert.equal(tool.status, "error");
      assert.equal(tool.error.kind, "setup");
      assert.match(tool.hint, /Orchestrate works without it/);

      const cli = await harness.behavior.runCli(["decide", "preflight", "fix", "typo"]);
      assert.equal(cli.exitCode, 1);
      assert.match(cli.stdout, /needs setup/i);
      assert.match(cli.stdout, /Orchestrate works without it/);
      assert.equal(calls.length, 0);
    },
  );
  await harness.lifecycle.dispose();
});

test("configured decision model is called, health is tracked and the API key stays private", async () => {
  const harness = await boot({
    decisionApiKey: "secret-key",
    decisionInstructions: "Prefer lite.",
  });
  await withFetch(
    (body) => {
      if (body.state.prompt.startsWith("Connection test")) return okAnswer("orchestrate", 0.9);
      return okAnswer("direct", 0.86, { direct: 0.86, orchestrate: 0.14 });
    },
    async (calls) => {
      const config = await harness.behavior.callRpc("decision_config", null);
      assert.equal(config.configured, true);
      assert.equal(config.detectorEnabled, true);
      assert.equal(config.apiKeySet, true);
      assert.equal(config.baseUrl, "https://decision.test/v1");
      assert.ok(!JSON.stringify(config).includes("secret-key"));

      const outcome = await harness.behavior.callRpc("decision_invocation", { text: "fix typo" });
      assert.equal(outcome.status, "ok");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://decision.test/v1/systemone");
      assert.equal(calls[0].method, "POST");
      assert.equal(calls[0].headers.authorization, "Bearer secret-key");
      assert.equal(calls[0].body.model, "test-model");
      assert.equal(calls[0].body.state.prompt, "fix typo");
      assert.equal(calls[0].body.questions.decision.type, "choice");
      assert.match(calls[0].body.questions.decision.instructions, /orchestrate/i);
      assert.match(calls[0].body.questions.decision.instructions, /Prefer lite\./);
      assert.ok(calls[0].body.questions.decision.criteria.orchestrate);
      assert.ok(calls[0].body.questions.decision.criteria.direct);
      assert.equal(outcome.decision.choice, "direct");
      assert.equal(outcome.decision.confident, true);
      assert.equal(outcome.decision.probabilities.length, 2);
      assert.ok(outcome.decision.latencyMs >= 0);

      const after = await harness.behavior.callRpc("decision_config", null);
      assert.equal(after.health.state, "ok");
      assert.ok(after.health.checkedAt > 0);

      const check = await harness.behavior.callRpc("decision_check", null);
      assert.equal(check.ok, true);
      assert.ok(check.latencyMs >= 0);
      assert.equal(calls.length, 2);
    },
  );
  await harness.lifecycle.dispose();
});

test("confidence below the threshold is not treated as confident", async () => {
  const harness = await boot({ decisionApiKey: "secret-key", decisionThreshold: 0.8 });
  await withFetch(
    () => okAnswer("direct", 0.65, { direct: 0.65, orchestrate: 0.35 }),
    async () => {
      const outcome = await harness.behavior.callRpc("decision_invocation", { text: "fix typo" });
      assert.equal(outcome.status, "ok");
      assert.equal(outcome.decision.confident, false);
      assert.equal(outcome.decision.threshold, 0.8);
    },
  );
  await harness.lifecycle.dispose();
});

test("goal, preflight and goal-plan decisions carry the right state and stay advisory", async () => {
  const harness = await boot({ decisionApiKey: "secret-key" });
  await withFetch(
    (body) => {
      if (body.questions.decision.criteria.goal) return okAnswer("orchestrate", 0.74);
      if (body.questions.decision.criteria.full) return okAnswer("full", 0.81);
      if (body.questions.decision.criteria.looks_ready) return okAnswer("needs_attention", 0.77);
      return okAnswer("review_required", 0.72);
    },
    async (calls) => {
      const goal = await harness.behavior.callRpc("decision_goal", {
        objective: "Ship export",
        doneWhen: "npm test",
        limits: "No deps",
      });
      assert.equal(goal.status, "ok");
      assert.equal(goal.decision.choice, "orchestrate");
      assert.equal(calls[0].body.state.objective, "Ship export");
      assert.match(calls[0].body.state.additional_context, /Final verification command: npm test/);
      assert.match(calls[0].body.state.additional_context, /Constraints \/ non-goals: No deps/);

      const plan = "1. Add tests\n2. Ship export";
      const goalPlan = await harness.behavior.callRpc("decision_goal_plan", { plan });
      assert.equal(goalPlan.status, "ok");
      assert.equal(goalPlan.decision.choice, "needs_attention");
      assert.equal(calls[1].body.state.plan, plan);

      const tool = JSON.parse(
        resultText(
          await harness.behavior.callAgentTool("orchestrate_decide", {
            kind: "preflight",
            subject: "Add CSV export",
            context: "touches 3 modules; no tests yet",
          }),
        ),
      );
      assert.equal(tool.status, "ok");
      assert.equal(tool.decision.choice, "full");
      assert.equal(tool.advisory, true);
      assert.match(tool.note, /Advisory only/);
      assert.equal(calls[2].body.state.request, "Add CSV export");
      assert.equal(calls[2].body.state.observed_signals, "touches 3 modules; no tests yet");

      const review = await harness.behavior.runCli([
        "decide",
        "plan-review",
        "small refactor",
        "--context",
        "triggers=none; tasks=1",
        "--json",
      ]);
      assert.equal(review.exitCode, 0, review.stderr);
      const parsed = JSON.parse(review.stdout);
      assert.equal(parsed.status, "ok");
      assert.equal(parsed.decision.choice, "review_required");
      assert.equal(calls[3].body.state.plan_summary, "small refactor");
      assert.equal(calls[3].body.state.deterministic_context, "triggers=none; tasks=1");

      const plain = await harness.behavior.runCli(["decide", "preflight", "Add", "export"]);
      assert.equal(plain.exitCode, 0, plain.stderr);
      assert.match(plain.stdout, /Advisory only/);
      assert.match(plain.stdout, /Confidence: 81%/);
    },
  );
  await harness.lifecycle.dispose();
});

test("decision failures map to clear kinds and keep the plugin usable", async () => {
  const harness = await boot({ decisionApiKey: "secret-key" });
  const cases = [
    ["auth", async () => new Response("denied", { status: 401 }), /API key/],
    ["quota", async () => new Response("slow down", { status: 429 }), /quota/],
    ["endpoint", async () => new Response("bad model", { status: 400 }), /refused/],
    ["server", async () => new Response("oops", { status: 500 }), /failed/],
    ["response", async () => new Response("not json", { status: 200 }), /decision model/],
    [
      "response",
      async () =>
        new Response(
          JSON.stringify({
            answers: { decision: { type: "choice", choice: "banana", confidence: 0.9 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      /decision model/,
    ],
    ["network", async () => Promise.reject(new TypeError("fetch failed")), /endpoint/],
    ["network", async () => Promise.reject(new Error("EAI_AGAIN resolve failed")), /endpoint/],
    [
      "timeout",
      async () => Promise.reject(new DOMException("Timed out", "TimeoutError")),
      /timeout|time/i,
    ],
  ];
  for (const [kind, responder, cliPattern] of cases) {
    await withFetch(responder, async () => {
      const outcome = await harness.behavior.callRpc("decision_invocation", { text: "fix typo" });
      assert.equal(outcome.status, "error", kind);
      assert.equal(outcome.error.kind, kind);
      const config = await harness.behavior.callRpc("decision_config", null);
      assert.equal(config.health.state, "error");
      assert.equal(config.health.error.kind, kind);
      const cli = await harness.behavior.runCli(["decide", "invocation", "fix typo"]);
      assert.equal(cli.exitCode, 1);
      assert.match(cli.stdout, cliPattern);
      assert.match(cli.stdout, /Hint:/);
    });
  }
  const status = await harness.behavior.runCli(["decide-check", "--json"]);
  assert.equal(status.exitCode, 1);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.error.kind);
  await harness.lifecycle.dispose();
});

test("decision settings expose the detector toggle and reset/validation defaults", async () => {
  const harness = await boot({ decisionApiKey: "secret-key", decisionDetectorEnabled: false });
  const config = await harness.behavior.callRpc("decision_config", null);
  assert.equal(config.detectorEnabled, false);
  assert.equal(config.configured, true);
  await harness.lifecycle.dispose();
});

test("decision timing settings expose safe defaults and cannot go below the system minimum", async () => {
  const harness = await boot({ decisionApiKey: "secret-key" });
  const current = (await harness.behavior.callRpc("config_get", null)).values;
  await assert.rejects(
    harness.behavior.callRpc("config_save", {
      values: { ...current, decisionDebounceMs: 10, decisionSuggestionThrottleMs: 50 },
    }),
    /validation/i,
  );
  const saved = await harness.behavior.callRpc("config_save", {
    values: { ...current, decisionDebounceMs: 150, decisionSuggestionThrottleMs: 3000 },
  });
  assert.equal(saved.values.decisionDebounceMs, 150);
  assert.equal(saved.values.decisionSuggestionThrottleMs, 3000);
  const config = await harness.behavior.callRpc("decision_config", null);
  assert.equal(config.debounceMs, 150);
  assert.equal(config.throttleMs, 3000);
  await harness.lifecycle.dispose();
});

test("suggestion throttle delays the next check and never beats the debounce minimum", () => {
  assert.equal(suggestionDelayMs({ now: 1000, lastStartedAt: 0, throttleMs: 5000, debounceMs: 300 }), 4000);
  assert.equal(suggestionDelayMs({ now: 4500, lastStartedAt: 0, throttleMs: 5000, debounceMs: 300 }), 500);
  assert.equal(suggestionDelayMs({ now: 6000, lastStartedAt: 0, throttleMs: 5000, debounceMs: 300 }), 300);
  assert.equal(suggestionDelayMs({ now: 5900, lastStartedAt: 0, throttleMs: 5000, debounceMs: 300 }), 300);
});

test("detector active needs a configured model and the detector enabled", () => {
  assert.equal(detectorActive(null), false);
  assert.equal(detectorActive({ configured: false, detectorEnabled: true }), false);
  assert.equal(detectorActive({ configured: true, detectorEnabled: false }), false);
  assert.equal(detectorActive({ configured: true, detectorEnabled: true }), true);
});

const multiAnswer = (answers) =>
  new Response(JSON.stringify({ answers }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

test("decision_run_config asks invocation, lane and autonomy in one system_one round trip and degrades per question", async () => {
  const harness = await boot({
    decisionApiKey: "secret-key",
    decisionInstructions: "Prefer lite.",
  });
  await withFetch(
    () =>
      multiAnswer({
        invocation: { type: "choice", choice: "orchestrate", confidence: 0.88, probabilities: { orchestrate: 0.88, direct: 0.12 } },
        lane: { type: "choice", choice: "lite", confidence: 0.81, probabilities: { lite: 0.81, direct: 0.05, full: 0.14 } },
        autonomy: { type: "choice", choice: "supervised", confidence: 0.76, probabilities: { supervised: 0.76, auto: 0.24 } },
      }),
    async (calls) => {
      const result = await harness.behavior.callRpc("decision_run_config", {
        text: "/orchestrate add export",
      });
      assert.equal(result.status, "ok");
      assert.equal(calls.length, 1, "one request carries every question");
      const questions = calls[0].body.questions;
      assert.deepEqual(Object.keys(questions).sort(), ["autonomy", "invocation", "lane"]);
      assert.equal(calls[0].body.state.prompt, "/orchestrate add export");
      assert.match(questions.invocation.instructions, /Prefer lite\./);
      assert.match(questions.lane.instructions, /Prefer lite\./);
      assert.doesNotMatch(questions.autonomy.instructions, /Prefer lite\./);
      assert.ok(questions.lane.criteria.lite && questions.lane.criteria.full && questions.lane.criteria.direct);
      assert.ok(questions.autonomy.criteria.supervised && questions.autonomy.criteria.auto);
      assert.equal(result.invocation.kind, "invocation");
      assert.equal(result.invocation.choice, "orchestrate");
      assert.equal(result.lane.question, "lane");
      assert.equal(result.lane.choice, "lite");
      assert.equal(result.lane.confident, true);
      assert.equal(result.autonomy.question, "autonomy");
      assert.equal(result.autonomy.choice, "supervised");
      assert.equal(result.autonomy.confident, true);
    },
  );
  await withFetch(
    () =>
      multiAnswer({
        invocation: { type: "choice", choice: "direct", confidence: 0.8 },
        lane: { type: "choice", choice: "full", confidence: 0.75 },
        autonomy: { type: "choice", choice: "banana", confidence: 0.9 },
      }),
    async () => {
      const result = await harness.behavior.callRpc("decision_run_config", {
        text: "/orchestrate rename helper",
      });
      assert.equal(result.status, "ok");
      assert.equal(result.lane.choice, "full");
      assert.equal(result.autonomy, null, "invalid per-question answer degrades to null");
    },
  );
  await withFetch(
    () =>
      multiAnswer({
        invocation: { type: "choice", choice: "banana", confidence: 0.9 },
        lane: { type: "choice", choice: "full", confidence: 0.75 },
        autonomy: { type: "choice", choice: "auto", confidence: 0.72 },
      }),
    async () => {
      const result = await harness.behavior.callRpc("decision_run_config", { text: "/orchestrate x" });
      assert.equal(result.status, "ok");
      assert.equal(result.invocation, undefined, "invalid invocation degrades alone");
      assert.equal(result.lane.choice, "full");
      assert.equal(result.autonomy.choice, "auto");
    },
  );
  await withFetch(
    () => multiAnswer({}),
    async () => {
      const result = await harness.behavior.callRpc("decision_run_config", { text: "/orchestrate x" });
      assert.equal(result.status, "error");
      assert.equal(result.error.kind, "response");
    },
  );
  await withFetch(
    (body) =>
      multiAnswer({
        lane: { type: "choice", choice: "lite", confidence: 0.8 },
        autonomy: { type: "choice", choice: "supervised", confidence: 0.7 },
      }),
    async (calls) => {
      const result = await harness.behavior.runCli([
        "decide",
        "run-config",
        "Add small export",
        "--context",
        "one module; tests exist",
        "--json",
      ]);
      assert.equal(result.exitCode, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.status, "ok");
      assert.equal(parsed.lane.choice, "lite");
      assert.equal(parsed.autonomy.choice, "supervised");
      assert.equal(calls[0].body.questions.invocation, undefined);
      assert.equal(calls[0].body.questions.lane.type, "choice");
      assert.equal(calls[0].body.state.request, "Add small export");
      assert.equal(calls[0].body.state.observed_signals, "one module; tests exist");
    },
  );
  await harness.lifecycle.dispose();
});

test("run-config inference toggle is separate from detector and effective only when configured", async () => {
  const off = await boot({
    decisionApiKey: "secret-key",
    decisionDetectorEnabled: true,
    decisionInferRunConfigEnabled: false,
  });
  const offConfig = await off.behavior.callRpc("decision_config", null);
  assert.equal(offConfig.detectorEnabled, true);
  assert.equal(offConfig.inferRunConfigEnabled, false);
  assert.equal(offConfig.inferRunConfigEffective, false);
  await off.lifecycle.dispose();

  const detectorOff = await boot({
    decisionApiKey: "secret-key",
    decisionDetectorEnabled: false,
    decisionInferRunConfigEnabled: true,
  });
  const detectorOffConfig = await detectorOff.behavior.callRpc("decision_config", null);
  assert.equal(detectorOffConfig.inferRunConfigEnabled, true);
  assert.equal(detectorOffConfig.inferRunConfigEffective, false);
  await detectorOff.lifecycle.dispose();

  const unconfigured = await boot({
    decisionApiKey: "",
    decisionDetectorEnabled: true,
    decisionInferRunConfigEnabled: true,
  });
  const unconfiguredConfig = await unconfigured.behavior.callRpc("decision_config", null);
  assert.equal(unconfiguredConfig.inferRunConfigEnabled, true);
  assert.equal(unconfiguredConfig.inferRunConfigEffective, false);
  await unconfigured.lifecycle.dispose();

  const on = await boot({
    decisionApiKey: "secret-key",
    decisionDetectorEnabled: true,
    decisionInferRunConfigEnabled: true,
  });
  const onConfig = await on.behavior.callRpc("decision_config", null);
  assert.equal(onConfig.configured, true);
  assert.equal(onConfig.inferRunConfigEffective, true);
  await on.lifecycle.dispose();
});
