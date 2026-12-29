# Spike results: goal isolation (CG-03) and post-land re-check (CG-05)

Date: 2026-12-29. Sources: `node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts`, `server.ts`.

## CG-03 — Can a plugin put a Goal in its own worktree?

**Verdict (2026-12-29, bb 0.52.1, host server-contabo): works with caveats — a plugin-spawned thread
runs in its own bb-managed git worktree with real isolation, but a reusable shared per-Goal worktree
is not yet possible through `hold: "plugin"` (reuse is refused HTTP 409) and `hold: "user"` was not
exercised.**

### Observed API surface (static, bb 0.52.1)

Read from `node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts` and `server.ts` before
any live spawn; `bb --version` = 0.52.1, `bb environment providers --json` includes `git-worktree`
(`pluginId: "environment-git-worktree"`).

- `createThreadEnvironmentArgsSchema` (`bb-plugin-sdk.d.ts:5546`): `managed-worktree` is
  `{ type: "host", hostId?, workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: string } | { kind: "default" } } }`
  (`bb-plugin-sdk.d.ts:5562-5569`); `{ type: "reuse", environmentId: string }` at
  `bb-plugin-sdk.d.ts:5547-5548`.
- `threads.spawn`: `spawn(args: ThreadSpawnArgs): Promise<ThreadSpawnResult>`
  (`bb-plugin-sdk.d.ts:23068`); `ThreadSpawnArgs` (`bb-plugin-sdk.d.ts:22582`) is
  `ThreadSpawnBaseArgs & ({ input; prompt?: never } | { input?: never; prompt: string })`.
- `environments.experimental_create`: `experimental_create(args: EnvironmentCreateArgs): Promise<EnvironmentCreateResult>`
  (`bb-plugin-sdk.d.ts:21222`, doc block marks it Experimental at `bb-plugin-sdk.d.ts:21221`).
- `hold`: `EnvironmentCreateArgs = EnvironmentCreateBaseArgs & ({ hold: "user" } | { hold: "plugin"; pluginId: string } | { hold: "thread"; threadId: string })`
  (`bb-plugin-sdk.d.ts:21200-21208`); the doc comment above it is at `bb-plugin-sdk.d.ts:21190-21199`:
  `hold: "plugin"` keeps the env for the plugin, threads cannot join it until handed to a thread from `create`.
  Plugin-bound SDK accepts `{hold:"user"}` or `{hold:"plugin"}` (pluginId omitted/always plugin-held,
  `bb-plugin-sdk.d.ts:26120-26127`); `hold:"thread"` is not accepted through the plugin-bound overload.
- `spawnRole` (`server.ts:12675-12687`): location defaults at `server.ts:12689`; environment built at
  `server.ts:12697-12704` as `project-default` or `{ type: "host", hostId, workspace: { type: "unmanaged", path: location.rootPath } }`
  — the shared checkout today. Inside `spawnRole`, `bb.sdk.threads.spawn({...})` at
  `server.ts:12733-12755`.
- `boardLocationOfGoal` (`server.ts:5671-5675`): `{ hostId, rootPath, path }` from `goal.location`;
  Goal worker spawn passes `location: boardLocationOfGoal(goal)` at `server.ts:8050` and calls
  `spawnRole` at `server.ts:8070-8078`. `prepareGoalGit` (`server.ts:7783`, called at `server.ts:8031`)
  guards a single active Goal per shared checkout (`server.ts:7788-7803`).

### Observed live run (2026-12-29, disposable project `cg03probe` / `proj_49hqg7cpac`, repo `~/tmp/cg03probe/cg03probe-repo`)

Method: probe plugin `cg03probe` called `bb.sdk.threads.spawn` / `bb.sdk.environments.experimental_create`
(`spawnMethod: "plugin-sdk"`), driven through `bb cg03probe spawn|env-create '<json>'`. The disposable
probe workspace under `~/tmp/cg03probe` was deleted in the cleanup; the ids and timings below are what the
probe recorded in `state.json` during the run.

Calls and ids:
```
threads.spawn({ projectId: "proj_49hqg7cpac", environment: { type: "host", hostId: "host_tdufjpy3x5",
  workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } },
  providerId: "pi", model: "new-api/harness-coding", reasoningLevel: "medium", title: "cg03probe-A", prompt: "..." })
=> threadA thr_25gvk22wpu, envA env_idc9nznnch,
   worktreeA ~/.bb/plugins/environment-git-worktree/host-data/worktrees/thr_25gvk22wpu-1/cg03probe-repo,
   branchA bb/cg03probe-a-thr_25gvk22wpu
threads.spawn({ ...same shape..., title: "cg03probe-B" })
=> threadB thr_qzz5pqqwj4, envB env_xxzzezdvqn,
   worktreeB ~/.bb/plugins/environment-git-worktree/host-data/worktrees/thr_qzz5pqqwj4-1/cg03probe-repo,
   branchB bb/cg03probe-b-thr_qzz5pqqwj4
```
- Git evidence: both worktrees share the repo's common git dir, each on a fresh branch
  `bb/<title-slug>-<threadId>` requested from the default branch (`baseBranch: { kind: "default" }`;
  base commit/merge-base was not recorded); `git worktree list` listed two distinct worktree paths.
- Isolation: agent turns in threadA and threadB each wrote a marker file in their own cwd
  (`.cg03probe-a` / `.cg03probe-b`); each marker existed only in its own worktree and neither appeared
  in the other worktree nor in the shared checkout (markers observed ~7.4s after spawn).
- Timings / reuse: cold environment ready ≈7.7s (`timings.coldMs = 7701`, single sample including
  first poll). Reuse answer: **denied** for `hold: "plugin"` —
  `environments.experimental_create({ projectId, hostId, hold: "plugin", provider: { id: "git-worktree", inputs: { branch: { kind: "default" }, folders: [] } }, wait: true })`
  created `env_4sdnud9z67` (worktree `.../env_4sdnud9z67-1/cg03probe-repo`, branch
  `bb/env_4sdnud9z67`, ready in ~2s), but
  `threads.spawn({ environment: { type: "reuse", environmentId: "env_4sdnud9z67" }, ... })`
  returned `HTTP 409: Environment env_4sdnud9z67 is held by cg03probe`. So reuse across threads was not
  observed; cost is one fresh worktree + branch per thread (A, B, plus the probe env). The joinable
  `hold: "user"` form remains unexercised.
- Archive teardown: `bb thread archive thr_25gvk22wpu --json` set envA lifecycle to
  `phase: "retiring"`, `retireAt: 1798553885639` (archive time 1798553585557, ~300s later); for the
  next 60s envA stayed `status: "ready"` and the worktree folder + branch remained. At `retireAt`
  (observed at 1798553890297) envA became `status: "destroyed"`, `teardown.status: "removed"`, the
  worktree folder was gone from disk and `git worktree list`, and branch `bb/cg03probe-a-thr_25gvk22wpu`
  was deleted from the repo. threadB was left active.
- Failure mode: `threads.spawn` with
  `{ workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "cg03probe-missing-branch" } } }`
  returns success (thread `thr_ztzxmwf6cd` created, `status: "starting"`) and fails asynchronously:
  `status: "error"`, `runtime.failure: "provisioning"`, `envId: null`, system/error event
  `thread_provisioning_failed` with detail `git worktree add --detach .../thr_ztzxmwf6cd-1/cg03probe-repo cg03probe-missing-branch failed: fatal: invalid reference: cg03probe-missing-branch`.
  No env row, worktree or branch was left behind.
- Caveat: this run used the plugin SDK via a probe plugin, not a direct CLI path, and the shared
  reuse path (`hold: "user"`) is still unobserved.

### Cleanup ownership

The `environment-git-worktree` provider owns the worktree and its `bb/...` branch. Archiving the
thread schedules teardown: the environment moves to `lifecycle.phase: "retiring"` with `retireAt`
≈300s after archive, then is destroyed and removes both the worktree folder and the branch. While an
environment is held (for example `hold: "plugin"`), releasing/destroying that hold is the plugin's
responsibility; there is no explicit plugin-side cleanup call exercised in this spike. Everything
about pre-creating a shared environment (`environments.experimental_create`) stays **experimental**
and unvalidated for the join path.

### Not implemented in this Goal — follow-up outline

This Goal is a spike only; no plugin behaviour changed. Next, if a shared Goal worktree is wanted:
add `goalIsolation: "shared" | "worktree"` (default `shared`), make `spawnRole` accept the Goal's
environment (instead of deriving a per-thread environment as at `server.ts:12697-12704`), then use
that shared environment for parallel worker slots once `hold: "user"` reuse is confirmed live.
Goal-level shared-worktree reuse remains unvalidated until that path is exercised.

## CG-05 — Re-check after landing/push

**Answer: not applicable to the current design; revisit if landing becomes automatic.**

- Git delivery in orchestrate is commit-only inside the Goal's checkout (`runGoalGitCommit`, `server.ts` ~7838);
  the checks that pass are the ones that produced the working tree that gets committed. `git push` (branch/PR
  policy) pushes that same commit — there is no rebase, merge queue or force-update by the runner, so the
  playbook's failure mode ("a clean-looking rebase dropped an import") has no step to occur in.
- The merge to the base branch is done by the human (GitHub PR), outside the plugin.

**Next step:** none now. If push+PR ever auto-rebases (for example `gh pr update-branch`) or two Goals land on
one branch automatically, add a post-land verify on the base branch and file a P1 card on failure.
