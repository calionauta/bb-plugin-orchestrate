# Spike results: goal isolation (CG-03) and post-land re-check (CG-05)

Date: 2026-12-29. Sources: `node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts`, `server.ts`.

## CG-03 — Can a plugin put a Goal in its own worktree?

**Answer: yes in the API surface, unproven against a live bb host.**

- Thread creation accepts a per-thread environment with a managed worktree:
  `createThreadEnvironmentArgsSchema` (SDK types, line 5549) includes
  `{ type: "host", hostId, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } | { kind: "named", name } } }`
  alongside the `unmanaged { path }` variant the plugin uses today.
- `environments.experimental_create` exists for plugins (`EnvironmentsArea`, line 21222; `EnvironmentCreateBaseArgs`, line 21161): defaults to the Worktree provider, `hold: "plugin" | "user" | "thread"`; the plugin-bound SDK fixes `hold: "plugin"` to the calling plugin (line 26117). It is marked **experimental** ("see docs/api_to_audit.md"), i.e. subject to change.
- Today the plugin hardcodes the shared checkout: `spawnRole` builds
  `{ type: "host", hostId, workspace: { type: "unmanaged", path: location.rootPath } }`
  (`server.ts` ~12694), and every worker / review / fix thread of a Goal inherits that same folder.
  `prepareGoalGit` disables Git delivery when another active Goal shares the checkout (`server.ts` ~7803).

**Why this is not built yet:** the fake host in tests cannot exercise a real worktree provider, and the only
plugin-facing creation call is `experimental_*`. Building CG-04 (parallel worker slots) on top of an
unverified worktree path would make the safe default depend on an experimental API.

**Next step (one small live spike, ~1 iteration):** in a dev bb environment, spawn a thread with
`environment.workspace.type = "managed-worktree"` via the plugin's `threads.spawn`, confirm the folder is a
worktree on a new branch, that two such threads don't see each other's edits, and that archiving the thread
cleans it. If that works, the feature scope is: `goalIsolation: "shared" | "worktree"` (default `shared`),
`spawnRole` takes the environment of the Goal instead of deriving it per thread, and only then CG-04 unlocks.

## CG-05 — Re-check after landing/push

**Answer: not applicable to the current design; revisit if landing becomes automatic.**

- Git delivery in orchestrate is commit-only inside the Goal's checkout (`runGoalGitCommit`, `server.ts` ~7838);
  the checks that pass are the ones that produced the working tree that gets committed. `git push` (branch/PR
  policy) pushes that same commit — there is no rebase, merge queue or force-update by the runner, so the
  playbook's failure mode ("a clean-looking rebase dropped an import") has no step to occur in.
- The merge to the base branch is done by the human (GitHub PR), outside the plugin.

**Next step:** none now. If push+PR ever auto-rebases (for example `gh pr update-branch`) or two Goals land on
one branch automatically, add a post-land verify on the base branch and file a P1 card on failure.
