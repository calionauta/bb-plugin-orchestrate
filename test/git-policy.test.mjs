import test from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DEFAULTS, configWithDefaults } from "../lib/config.ts";
import {
  GIT_BASELINE_COMMAND,
  GIT_CURRENT_BRANCH_COMMAND,
  GIT_STATUS_MARKER,
  gitBranchAheadCommand,
  gitBranchChangedPathsCommand,
  gitBranchCommand,
  gitBranchName,
  gitCheckoutCommand,
  gitCommitCommand,
  gitCommitMessage,
  gitCommitPaths,
  gitDeleteBranchCommand,
  gitPathDirty,
  gitPathsMatchRefCommand,
  gitPolicyError,
  gitPushCommand,
  gitRemoteDefaultBranchCommand,
  inheritedWorktreeNote,
  isNothingToCommit,
  lastOutputLine,
  normalizeRepoPath,
  GIT_STATUS_COMMAND,
  parseGitBaseline,
  parseGitBranchName,
  parseGitPathLines,
  parseGitRemoteDefaultBranch,
  parseGitStatusPaths,
  shellQuote,
} from "../lib/git-policy.ts";
import { worktreeNodeModulesLinkCommand } from "../lib/goal-workspace.ts";

test("git policy rejects push without a branch per Goal/Run", () => {
  assert.equal(gitPolicyError({ commit: "off", branch: "off", push: "off" }), null);
  assert.equal(gitPolicyError({ commit: "per-card", branch: "off", push: "off" }), null);
  assert.equal(gitPolicyError({ commit: "per-goal", branch: "goal", push: "off" }), null);
  assert.equal(gitPolicyError({ commit: "per-card", branch: "goal", push: "branch" }), null);
  assert.match(gitPolicyError({ commit: "off", branch: "goal", push: "pr" }) ?? "", /requires commits/);
  assert.equal(gitPolicyError({ commit: "per-card", branch: "goal", push: "pr" }), null);
  assert.match(gitPolicyError({ commit: "off", branch: "off", push: "branch" }) ?? "", /requires a branch per Goal\/Run/);
  assert.match(gitPolicyError({ commit: "off", branch: "off", push: "pr" }) ?? "", /requires a branch per Goal\/Run/);
});

test("git commands quote user text and sanitize branch names", () => {
  assert.equal(shellQuote("it's ok"), `'it'\\''s ok'`);
  assert.equal(gitBranchName("goal-abc123"), "orchestrate/goal-abc123");
  assert.equal(gitBranchName("goal/weird name"), "orchestrate/goal-weird-name");
  assert.equal(GIT_CURRENT_BRANCH_COMMAND, "git rev-parse --abbrev-ref HEAD");
  assert.equal(parseGitBranchName("main\n"), "main");
  assert.equal(parseGitBranchName("release/1.0+rc1"), "release/1.0+rc1");
  assert.equal(parseGitBranchName("user@host"), "user@host");
  assert.equal(parseGitBranchName("feature/ção"), "feature/ção");
  assert.equal(parseGitBranchName("HEAD\n"), null);
  assert.equal(parseGitBranchName(""), null);
  assert.equal(parseGitBranchName("fatal: not a git repository"), null);
  assert.equal(parseGitBranchName("bad..name"), null);
  assert.equal(gitBranchAheadCommand("main", "orchestrate/goal-g1"), "git rev-list --count 'main'..'orchestrate/goal-g1'");
  assert.equal(gitCheckoutCommand("main"), "git checkout 'main'");
  assert.equal(gitDeleteBranchCommand("orchestrate/goal-g1"), "git branch -d 'orchestrate/goal-g1'");
  assert.equal(
    gitBranchCommand("orchestrate/goal-g1"),
    `if git rev-parse --verify --quiet 'refs/heads/orchestrate/goal-g1' >/dev/null; then git checkout 'orchestrate/goal-g1'; else git checkout -b 'orchestrate/goal-g1'; fi`,
  );
  assert.equal(
    gitCommitCommand(["src/a.ts", "board path.json"], "orchestrate: g1 card a — T"),
    `git add -- 'src/a.ts' 'board path.json' && git commit -m 'orchestrate: g1 card a — T' && git rev-parse --short HEAD`,
  );
  assert.equal(
    gitPushCommand("orchestrate/goal-g1", "branch"),
    "git push -u origin 'orchestrate/goal-g1'",
  );
  assert.equal(
    gitPushCommand("orchestrate/goal-g1", "pr"),
    "git push -u origin 'orchestrate/goal-g1' && (gh pr list --head 'orchestrate/goal-g1' --state open --limit 1 --json url --jq '.[0].url' | grep . || gh pr create --fill --head 'orchestrate/goal-g1')",
  );
  assert.equal(
    gitBranchChangedPathsCommand("main", "orchestrate/goal-g1"),
    "git --literal-pathspecs -c core.quotePath=false diff --no-renames --name-only 'main...orchestrate/goal-g1'",
  );
  assert.match(gitRemoteDefaultBranchCommand(), /refs\/remotes\/origin\/HEAD/);
  assert.match(gitRemoteDefaultBranchCommand(), /refs\/remotes\/origin\/master/);
  assert.equal(
    gitPathsMatchRefCommand("origin/master", "orchestrate/goal-g1", ["docs/index.html", "docs/assets/site.css"]),
    "git --literal-pathspecs diff --quiet 'origin/master' 'orchestrate/goal-g1' -- 'docs/index.html' 'docs/assets/site.css'",
  );
  assert.equal(parseGitRemoteDefaultBranch("origin/master\n"), "origin/master");
  assert.equal(parseGitRemoteDefaultBranch("ok\n"), null);
  assert.deepEqual(parseGitPathLines("./docs/index.html\n\ndocs/index.html\ndocs/a.css\n"), ["docs/index.html", "docs/a.css"]);
  assert.equal(
    worktreeNodeModulesLinkCommand("/repo/"),
    "if [ ! -e node_modules ] && [ ! -L node_modules ] && [ -d '/repo/node_modules' ] && git check-ignore -q node_modules; then ln -s '/repo/node_modules' node_modules; fi",
  );
});

test("git baseline parses HEAD and porcelain dirty paths, including renames and untracked dirs", () => {
  const output = [
    "abc123def456",
    GIT_STATUS_MARKER,
    " M src/a.ts",
    "R  old.ts -> src/b.ts",
    " M \"src/with space.ts\"",
    "?? scratch/",
    "!! ignored.log",
  ].join("\n");
  const baseline = parseGitBaseline(output);
  assert.equal(baseline.head, "abc123def456");
  assert.deepEqual(baseline.dirty, ["src/a.ts", "src/b.ts", "src/with space.ts", "scratch/"]);
  assert.equal(gitPathDirty(baseline, "./src/a.ts"), true);
  assert.equal(gitPathDirty(baseline, "src/b.ts"), true);
  assert.equal(gitPathDirty(baseline, "scratch/file.txt"), true);
  assert.equal(gitPathDirty(baseline, "src/clean.ts"), false);
  assert.equal(gitPathDirty(null, "src/a.ts"), false);
  assert.match(GIT_BASELINE_COMMAND, /git status --porcelain/);
  assert.ok(GIT_BASELINE_COMMAND.includes(GIT_STATUS_MARKER));
  assert.deepEqual(parseGitBaseline("fatal: not a git repository"), { head: null, dirty: [] });
});

test("retry brief names inherited uncommitted files without re-listing duplicates", () => {
  assert.equal(inheritedWorktreeNote([]), null);
  assert.equal(inheritedWorktreeNote(["  ", ""]), null);
  const note = inheritedWorktreeNote(["src/a.ts", "src/a.ts", "src/b.ts"]);
  assert.match(note ?? "", /Uncommitted changes are already present/);
  assert.match(note ?? "", /`src\/a\.ts`, `src\/b\.ts`/);
  assert.doesNotMatch(note ?? "", /src\/a\.ts.*src\/a\.ts/);
  assert.match(note ?? "", /do not discard or overwrite unrelated changes/);
  const many = inheritedWorktreeNote(Array.from({ length: 22 }, (_, index) => `f${index}.ts`));
  assert.match(many ?? "", /\(\+2 more\)/);
});

test("commit paths protect pre-existing dirty files but always include the runner-owned board path", () => {
  const baseline = { head: "abc", dirty: ["src/dirty.ts", "scratch"] };
  const plan = gitCommitPaths({
    files: ["./src/dirty.ts", "src/clean.ts", "src/clean.ts/"],
    boardPath: "kanvas.json",
    baseline,
  });
  assert.deepEqual(plan.paths, ["src/clean.ts", "kanvas.json"]);
  assert.deepEqual(plan.skipped, ["src/dirty.ts"]);
  // Board path is runner-owned: even when it was dirty at baseline it is committed.
  const boardDirty = gitCommitPaths({
    files: ["src/clean.ts"],
    boardPath: "kanvas.json",
    baseline: { head: "abc", dirty: ["kanvas.json"] },
  });
  assert.deepEqual(boardDirty.paths, ["src/clean.ts", "kanvas.json"]);
  assert.deepEqual(boardDirty.skipped, []);
  assert.deepEqual(normalizeRepoPath("./a/b.ts/"), "a/b.ts");
  assert.equal(normalizeRepoPath("a\\b.ts"), "a/b.ts");
});

test("status paths parse plain porcelain output without a marker", () => {
  assert.equal(GIT_STATUS_COMMAND, "git status --porcelain");
  assert.deepEqual(parseGitStatusPaths(" M src/a.ts\n?? new/\nR  old.ts -> new.ts\n"), [
    "src/a.ts",
    "new/",
    "new.ts",
  ]);
});

test("commit messages and output helpers", () => {
  assert.equal(
    gitCommitMessage({ goalId: "goal-1", cardKey: "a", title: "Card A" }),
    "orchestrate: goal-1 card a — Card A",
  );
  assert.equal(
    gitCommitMessage({ goalId: "goal-1", objective: "Ship   it\nnow with a very long objective that should be cut" }),
    "orchestrate: goal-1 goal — Ship it now with a very long objective that should be cut",
  );
  assert.equal(gitCommitMessage({ goalId: "goal-1", objective: "x".repeat(120) }).length, "orchestrate: goal-1 goal — ".length + 72);
  assert.equal(isNothingToCommit("[main abc] nothing to commit, working tree clean"), true);
  assert.equal(isNothingToCommit("create mode 100644 a.ts"), false);
  assert.equal(lastOutputLine("[main abc] msg\n\ndeadbee\n"), "deadbee");
  assert.equal(lastOutputLine(""), "");
});

test("config defaults keep git delivery off and coerce push off without a Goal branch", () => {
  assert.equal(CONFIG_DEFAULTS.goalGitCommit, "off");
  assert.equal(CONFIG_DEFAULTS.goalGitBranch, "off");
  assert.equal(CONFIG_DEFAULTS.goalGitPush, "off");
  const coerced = configWithDefaults({ goalGitBranch: "off", goalGitPush: "branch" });
  assert.equal(coerced.goalGitPush, "off");
  const kept = configWithDefaults({
    goalGitCommit: "per-goal",
    goalGitBranch: "goal",
    goalGitPush: "pr",
  });
  assert.equal(kept.goalGitCommit, "per-goal");
  assert.equal(kept.goalGitBranch, "goal");
  assert.equal(kept.goalGitPush, "pr");
  const cleaned = configWithDefaults({ goalGitCommit: "bogus" });
  assert.equal(cleaned.goalGitCommit, "off");
  const prWithoutCommit = configWithDefaults({
    goalGitCommit: "off",
    goalGitBranch: "goal",
    goalGitPush: "pr",
  });
  assert.equal(prWithoutCommit.goalGitPush, "off");
});
