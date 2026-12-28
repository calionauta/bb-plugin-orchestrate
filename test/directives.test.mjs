import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DEFAULTS, configWithDefaults } from "../lib/config.ts";
import {
  DEFAULT_EXECUTION_DIRECTIVE,
  applyExecutionDirectivesToPrompt,
  directiveDecisionCriteria,
  directiveDecisionQuestionName,
  executionDirectiveEnv,
  executionDirectiveProviderIds,
  isExecutionDirectiveKindSupported,
  isOrchestrateExecutionStage,
  normalizeExecutionDirectives,
  plainThreadPrependBlock,
} from "../lib/directives.ts";

function prependDirective(overrides = {}) {
  return {
    id: "style",
    label: "Style guide",
    enabled: true,
    when: "Any task that edits code",
    action: { kind: "prompt", text: "Follow the repo style guide." },
    scopes: { plainThread: true, orchestrateExecution: true },
    threshold: null,
    ...overrides,
  };
}

test("default config ships the Modulator build env directive", () => {
  const config = configWithDefaults(null);
  const directive = config.executionDirectives.find((item) => item.id === "modulator-build");
  assert.ok(directive);
  assert.equal(directive.enabled, true);
  assert.equal(directive.label, "Modulator build");
  assert.equal(directive.action.kind, "env");
  assert.equal(directive.action.providerId, "pi");
  assert.deepEqual(directive.action.env, [{ name: "MODULATOR_ROLE", value: "build" }]);
  assert.equal(directive.scopes.plainThread, true);
  assert.equal(directive.scopes.orchestrateExecution, true);
  assert.deepEqual(CONFIG_DEFAULTS.executionDirectives[0], DEFAULT_EXECUTION_DIRECTIVE);
});

test("configWithDefaults preserves explicit empty and normalizes legacy and new directives", () => {
  assert.deepEqual(configWithDefaults({ executionDirectives: [] }).executionDirectives, []);
  const config = configWithDefaults({
    executionDirectives: [
      {
        id: "TDD",
        label: " TDD ",
        enabled: true,
        when: " code changes ",
        action: { kind: "prepend-text", text: " Write a failing test first. " },
        scopes: { plainThread: true, orchestrateExecution: false },
        threshold: 2,
      },
      { id: "bad id!", label: "x", enabled: true, when: "x", action: { kind: "prompt", text: "x" } },
      {
        id: "env",
        label: "Env",
        enabled: false,
        when: "build",
        action: { kind: "session-action", providerId: "Pi", envName: "MODULATOR_ROLE", envValue: "build" },
        scopes: { plainThread: true, orchestrateExecution: true },
        threshold: null,
      },
    ],
  });
  assert.equal(config.executionDirectives.length, 2);
  assert.deepEqual(config.executionDirectives[0], {
    id: "tdd",
    label: "TDD",
    enabled: true,
    when: "code changes",
    action: { kind: "prompt", text: "Write a failing test first." },
    scopes: { plainThread: true, orchestrateExecution: false },
    threshold: 1,
  });
  assert.deepEqual(config.executionDirectives[1].action, {
    kind: "env",
    providerId: "pi",
    env: [{ name: "MODULATOR_ROLE", value: "build" }],
  });
  assert.equal(normalizeExecutionDirectives("nope").length, 0);
});

test("new kinds normalize and unsupported launch kinds stay gated", () => {
  const out = normalizeExecutionDirectives([
    {
      id: "multi",
      label: "Multi",
      enabled: true,
      when: "env task",
      action: {
        kind: "env",
        providerId: "opencode",
        env: [
          { name: "MODE", value: "strict" },
          { name: "TRACE", value: "1" },
        ],
      },
      scopes: { plainThread: true, orchestrateExecution: true },
      threshold: null,
    },
    {
      id: "args",
      label: "Args",
      enabled: true,
      when: "arg task",
      action: { kind: "args", providerId: "pi", args: ["--foo", "bar"] },
      scopes: { plainThread: true, orchestrateExecution: false },
      threshold: null,
    },
    {
      id: "setup",
      label: "Setup",
      enabled: true,
      when: "setup task",
      action: { kind: "setup", command: "source .venv/bin/activate" },
      scopes: { plainThread: false, orchestrateExecution: true },
      threshold: null,
    },
  ]);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0].action, {
    kind: "env",
    providerId: "opencode",
    env: [
      { name: "MODE", value: "strict" },
      { name: "TRACE", value: "1" },
    ],
  });
  assert.deepEqual(out[1].action, { kind: "args", providerId: "pi", args: ["--foo", "bar"] });
  assert.deepEqual(out[2].action, { kind: "setup", command: "source .venv/bin/activate" });
  assert.equal(isExecutionDirectiveKindSupported("prompt"), true);
  assert.equal(isExecutionDirectiveKindSupported("env"), true);
  assert.equal(isExecutionDirectiveKindSupported("args"), false);
  assert.equal(isExecutionDirectiveKindSupported("setup"), false);
});

test("execution stages exclude every planning, review, verification and coordination stage", () => {
  assert.equal(isOrchestrateExecutionStage("worker"), true);
  assert.equal(isOrchestrateExecutionStage("worker-ui"), true);
  assert.equal(isOrchestrateExecutionStage(undefined), false);
  for (const stage of [
    "shape",
    "plan",
    "plan-review",
    "interface",
    "review",
    "review-delta",
    "verify",
    "acceptance",
    "coordinator",
  ]) {
    assert.equal(isOrchestrateExecutionStage(stage), false, stage);
  }
});

test("prompt directives are injected deterministically into worker prompts only", () => {
  const directive = prependDirective();
  const prompt = "Implement the card.";
  const workerPrompt = applyExecutionDirectivesToPrompt(prompt, [directive], "worker");
  assert.match(workerPrompt, /^## Execution directives \(Orchestrate\)/);
  assert.match(workerPrompt, /### Style guide\nFollow the repo style guide\./);
  assert.ok(workerPrompt.endsWith(prompt));
  assert.equal(applyExecutionDirectivesToPrompt(prompt, [directive], "plan"), prompt);
  assert.equal(applyExecutionDirectivesToPrompt(prompt, [directive], "plan-review"), prompt);
  assert.equal(applyExecutionDirectivesToPrompt(prompt, [directive], "review"), prompt);
  assert.equal(
    applyExecutionDirectivesToPrompt(prompt, [prependDirective({ enabled: false })], "worker"),
    prompt,
  );
  assert.equal(
    applyExecutionDirectivesToPrompt(
      prompt,
      [prependDirective({ scopes: { plainThread: true, orchestrateExecution: false } })],
      "worker",
    ),
    prompt,
  );
  assert.equal(
    applyExecutionDirectivesToPrompt(prompt, [{ ...DEFAULT_EXECUTION_DIRECTIVE }], "worker"),
    prompt,
    "env directives do not alter prompt text",
  );
});

test("plain thread prompt block requires a matched directive and the plain scope", () => {
  const directive = prependDirective();
  assert.equal(
    plainThreadPrependBlock([directive], new Set(["style"])),
    "## Execution directives (Orchestrate)\n### Style guide\nFollow the repo style guide.",
  );
  assert.equal(plainThreadPrependBlock([directive], new Set()), null);
  assert.equal(
    plainThreadPrependBlock(
      [prependDirective({ scopes: { plainThread: false, orchestrateExecution: true } })],
      new Set(["style"]),
    ),
    null,
  );
});

test("env directives apply all variables to execution workers and matched plain threads, per provider", () => {
  const directives = [
    DEFAULT_EXECUTION_DIRECTIVE,
    {
      id: "multi",
      label: "Multi",
      enabled: true,
      when: "tasks needing two vars",
      action: {
        kind: "env",
        providerId: "pi",
        env: [
          { name: "MODE", value: "strict" },
          { name: "TRACE", value: "1" },
        ],
      },
      scopes: { plainThread: true, orchestrateExecution: true },
      threshold: null,
    },
  ];
  assert.deepEqual(executionDirectiveProviderIds(directives), ["pi"]);
  assert.deepEqual(
    executionDirectiveEnv([DEFAULT_EXECUTION_DIRECTIVE], { providerId: "pi", stage: "worker" }).map(
      (entry) => [entry.name, entry.value],
    ),
    [["MODULATOR_ROLE", "build"]],
  );
  assert.deepEqual(
    executionDirectiveEnv(directives, { providerId: "pi", stage: "worker" }).map((entry) => entry.name),
    ["MODULATOR_ROLE", "MODE", "TRACE"],
  );
  assert.deepEqual(executionDirectiveEnv(directives, { providerId: "pi", stage: "plan" }), []);
  assert.deepEqual(executionDirectiveEnv(directives, { providerId: "pi", stage: "review" }), []);
  assert.deepEqual(executionDirectiveEnv(directives, { providerId: "claude-code", stage: "worker" }), []);
  assert.deepEqual(
    executionDirectiveEnv([DEFAULT_EXECUTION_DIRECTIVE], {
      providerId: "pi",
      plainMatchedIds: new Set(["modulator-build"]),
    }).map((entry) => entry.name),
    ["MODULATOR_ROLE"],
  );
  assert.deepEqual(
    executionDirectiveEnv([DEFAULT_EXECUTION_DIRECTIVE], {
      providerId: "pi",
      plainMatchedIds: new Set(["other"]),
      stage: "coordinator",
    }),
    [],
  );
});

test("decision question helpers stay stable for batched System One questions", () => {
  const directive = prependDirective();
  assert.equal(directiveDecisionQuestionName(0), "directive_0");
  const criteria = directiveDecisionCriteria(directive);
  assert.match(criteria.apply, /Any task that edits code/);
  assert.match(criteria.skip, /questions|planning/);
});
