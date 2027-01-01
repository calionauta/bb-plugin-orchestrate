import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DEFAULTS, configWithDefaults } from "../lib/config.ts";
import {
  applyExecutionDirectivesToPrompt,
  directiveDecisionCriteria,
  directiveDecisionQuestionName,
  executionDirectiveEnv,
  executionDirectiveEnvConflict,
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
    mode: "always",
    threshold: null,
    ...overrides,
  };
}

function envDirective(overrides = {}) {
  return {
    id: "build-env",
    label: "Build env",
    enabled: true,
    when: "Any task that edits code",
    action: { kind: "env", providerId: "pi", env: [{ name: "MODE", value: "build" }] },
    mode: "always",
    threshold: null,
    ...overrides,
  };
}

test("default config ships no execution directives", () => {
  assert.deepEqual(CONFIG_DEFAULTS.executionDirectives, []);
  assert.deepEqual(configWithDefaults(null).executionDirectives, []);
  assert.deepEqual(configWithDefaults({}).executionDirectives, []);
});

test("configWithDefaults preserves explicit empty and normalizes directives", () => {
  assert.deepEqual(configWithDefaults({ executionDirectives: [] }).executionDirectives, []);
  const config = configWithDefaults({
    executionDirectives: [
      {
        id: "TDD",
        label: " TDD ",
        enabled: true,
        when: " code changes ",
        action: { kind: "prepend-text", text: " Write a failing test first. " },
        mode: "alternative",
        threshold: 2,
      },
      { id: "bad id!", label: "x", enabled: true, when: "x", action: { kind: "prompt", text: "x" } },
      {
        id: "env",
        label: "Env",
        enabled: false,
        when: "build",
        action: { kind: "session-action", providerId: "Pi", env: [{ name: "MODULATOR_ROLE", value: "build" }] },
        mode: "always",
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
    mode: "alternative",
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
      mode: "always",
      threshold: null,
    },
    {
      id: "args",
      label: "Args",
      enabled: true,
      when: "arg task",
      action: { kind: "args", providerId: "pi", args: ["--foo", "bar"] },
      mode: "alternative",
      threshold: null,
    },
    {
      id: "setup",
      label: "Setup",
      enabled: true,
      when: "setup task",
      action: { kind: "setup", command: "source .venv/bin/activate" },
      mode: "complement",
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
      [prependDirective({ mode: "alternative" })],
      "worker",
    ),
    prompt,
  );
  assert.equal(
    applyExecutionDirectivesToPrompt(prompt, [envDirective()], "worker"),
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
      [prependDirective({ mode: "complement" })],
      new Set(["style"]),
    ),
    null,
  );
});

test("env directives choose plain vs Orchestrate stages by mode, per provider", () => {
  const always = envDirective();
  const complement = envDirective({ id: "worker-env", mode: "complement" });
  const alternative = envDirective({ id: "plain-env", mode: "alternative" });
  const directives = [always, complement, alternative];
  assert.deepEqual(executionDirectiveProviderIds(directives), ["pi"]);
  assert.deepEqual(
    executionDirectiveEnv(directives, { providerId: "pi", stage: "worker" }).map(
      (entry) => entry.directiveId,
    ),
    ["build-env", "worker-env"],
  );
  assert.deepEqual(
    executionDirectiveEnv(directives, { providerId: "pi" }).map((entry) => entry.directiveId),
    ["build-env", "plain-env"],
  );
  const isolatedOnly = envDirective({ id: "isolated-env", isolatedWorkspaceOnly: true });
  assert.deepEqual(executionDirectiveEnv([isolatedOnly], { providerId: "pi" }), []);
  assert.deepEqual(
    executionDirectiveEnv([isolatedOnly], { providerId: "pi", isolatedWorkspace: true }).map(
      (entry) => entry.name,
    ),
    ["MODE"],
  );
  const first = envDirective({ id: "first", mode: "alternative" });
  const second = envDirective({ id: "second", mode: "alternative" });
  assert.deepEqual(executionDirectiveEnvConflict([first, second]), {
    firstLabel: "Build env",
    secondLabel: "Build env",
    providerId: "pi",
    name: "MODE",
  });
  assert.equal(
    executionDirectiveEnvConflict([
      envDirective({ id: "plain", mode: "alternative" }),
      envDirective({ id: "worker", mode: "complement" }),
    ]),
    null,
  );
  assert.deepEqual(executionDirectiveEnv(directives, { providerId: "pi", stage: "plan" }), []);
  assert.deepEqual(executionDirectiveEnv(directives, { providerId: "pi", stage: "review" }), []);
  assert.deepEqual(executionDirectiveEnv(directives, { providerId: "pi", stage: "coordinator" }), []);
  assert.deepEqual(executionDirectiveEnv(directives, { providerId: "claude-code", stage: "worker" }), []);
  assert.deepEqual(
    executionDirectiveEnv([complement], { providerId: "pi" }),
    [],
    "complement never runs on plain threads",
  );
  assert.deepEqual(
    executionDirectiveEnv([alternative], { providerId: "pi", stage: "worker" }),
    [],
    "alternative never runs on Orchestrate workers",
  );
  assert.deepEqual(
    executionDirectiveEnv(directives, { providerId: "pi", orchestrateManaged: true }),
    [],
    "Orchestrate-managed threads without an execution stage never get plain-thread env",
  );
  const multi = {
    ...envDirective({ id: "multi" }),
    action: {
      kind: "env",
      providerId: "pi",
      env: [
        { name: "STRICT", value: "1" },
        { name: "TRACE", value: "1" },
      ],
    },
  };
  assert.deepEqual(
    executionDirectiveEnv([multi], { providerId: "pi", stage: "worker" }).map((entry) => entry.name),
    ["STRICT", "TRACE"],
  );
});

test("env directives do not need a match condition and ignore when at launch", () => {
  const out = normalizeExecutionDirectives([
    {
      id: "plain-env",
      label: "Plain env",
      enabled: true,
      when: "",
      action: { kind: "env", providerId: "pi", env: [{ name: "MODE", value: "build" }] },
      mode: "alternative",
      threshold: null,
    },
    {
      id: "no-mode",
      label: "No mode",
      enabled: true,
      when: "code edits",
      action: { kind: "prompt", text: "x" },
      threshold: null,
    },
    {
      id: "bad-mode",
      label: "Bad mode",
      enabled: true,
      when: "code edits",
      action: { kind: "prompt", text: "x" },
      mode: "plainThread",
      threshold: null,
    },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].mode, "alternative");
  assert.equal(
    executionDirectiveEnv(out, { providerId: "pi" }).map((entry) => entry.name).join(","),
    "MODE",
  );
});

test("decision question helpers stay stable for batched System One questions", () => {
  const directive = prependDirective();
  assert.equal(directiveDecisionQuestionName(0), "directive_0");
  const criteria = directiveDecisionCriteria(directive);
  assert.match(criteria.apply, /Any task that edits code/);
  assert.match(criteria.skip, /questions|planning/);
});

test("isolated workspace restriction normalizes only on env directives", () => {
  const [out] = normalizeExecutionDirectives([
    prependDirective({ id: "prompt", isolatedWorkspaceOnly: true }),
  ]);
  assert.equal(out.action.kind, "prompt");
  assert.equal(out.isolatedWorkspaceOnly, undefined);
});
