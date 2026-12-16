# bb-plugin-orchestrate

A BB plugin for multi-stage orchestration: configurable provider/model/reasoning roles, stage bindings, role-based thread spawns and a passive silent-turn watchdog.

## What it owns

- **Orchestrate page** in the sidebar (`/plugins/orchestrate/orchestration`, one entry) — two tabs: **Kanvas** (default: board, project and card pickers, Run card) and **Flow** (the execution guide, role profiles, stage bindings and watched threads).
- **Goal mode** — in a project with a Kanvas board, the toolbar **Goal** button takes one
  objective (plus optional `--doneWhen` check command and limits), spawns a `plan`-stage thread to
  decompose it into Kanvas cards, shows the plan in the plan-review dialog (Mermaid included)
  for approval or change comments, then runs the cards sequentially, verifying each card's
  `Done when` command plus the commands of already-green cards (regression) and restoring any
  protected files a worker touched. A compact Goal bar above the board shows status and actions
  (Review plan, Pause/Resume, Retry blocked, Stop, Dismiss). State lives in plugin kv `goals`,
  cards live in the project's `kanvas.json`.
- **Settings → Plugins → Orchestrate** — the plugin's scalar config fields (`watchdogEnabled`, `maxResumeAttempts`, `resumePrompt`, `kanvasBoardPath`, `goalPlannerPrompt`, `goalWorkerPrompt`, `goalRetryPrompt`, `kanvasCardPrompt`). Rich editors (Pipeline, Roles, watched threads) live only in the Flow tab; no duplicated controls.
- **Roles** — named profiles holding a provider, model, reasoning level and optional extra instructions. A role can also be set to `inherit`: use the orchestrating thread's provider/model/reasoning at spawn time.
- **Stages** — the stops in the orchestration flow. Each stage is bound to a role, so changing the role at a stage changes the next run without editing the delivery skill.
- **Spawn** — spawn a child thread by role name or by stage (`orchestrate_spawn({role|stage, prompt})`, `bb orchestrate spawn`), with the bound tuple and role instructions applied.
- **Watchdog** — event-driven and passive: it resumes a watched thread whose turn ended with no assistant output, up to `maxResumeAttempts`, then stops and notifies the parent.
- **Plan review** — `orchestrate_plan_review({plan, title?})` opens a pending form in the thread composer: Markdown with Mermaid (pele SVG), contextual annotations, Maximize/Esc, Approve / Request changes / Cancel, and the overlay closes on any verdict. `bb orchestrate plan-review --plan <markdown>` exercises it from the CLI.
- **Kanvas board** — the Kanvas tab serves the selected project's `kanvas.json` (or the `kanvasBoardPath` override) through host-aware `bb.sdk.files` routes. The board store long-polls `/watch` (local watcher; re-check fallback) instead of a 1 s re-read and tells the page when the board changed. The toolbar lists **ready** `todo` cards (unmet dependencies excluded) with a **Run card** button that spawns a child at the `worker` stage and records `kanvasCardId`; the run prompt keeps the card honest (one card, never edit tests, `ask`/`note`/`pause` when blocked).
- **CLI** — `bb orchestrate roles | stages | role-set | role-remove | stage-set | spawn | watch | watch-clear | plan-review | goal | goal-status | goal-approve | goal-request-changes | goal-pause | goal-resume | goal-stop | goal-retry-blocked | goal-clear`.
- **Agent tools** — `orchestrate_roles`, `orchestrate_stage`, `orchestrate_spawn`, `orchestrate_watch`, `orchestrate_plan_review`, `orchestrate_goal`, `orchestrate_goal_packet`.
- **Bundled skill** — `skills/orchestrate-delivery/` ships with the plugin (BB reads `skills/`, scope `plugin`): the delivery procedure that consumes the bindings — `SKILL.md` plus `references/` (workflow scripts, `plan-lint.sh`, coding-standards and UI review checklists). The skill resolves its own directory at runtime (`f="$(bb skill list --json | jq -r 'first(.skills[] | select(.name=="orchestrate-delivery" and .scope=="plugin") | .filePath) // empty')"; SKILL_DIR=$(dirname "$f")`). For the UI lens it also reads the host's `~/.agents/workflow-ui.md` when present (work patterns / smells / interaction states vocabulary, installed by the host blueprint's `scripts/sync-workflow-reference.sh`, vendored from stelow `docs/workflow-ui.md` under a sha256 pin) and reports the vocabulary gap in `unverified` when absent.

## Roles vs stages

Roles are reusable profiles, not autonomous steps. Stage bindings choose which role runs at each stop. The bundled `orchestrate-delivery` skill consumes the bindings: workflow scripts get the resolved tuple for a stage (`__PROVIDER__` / `__MODEL__` / `__REASONING__` and `__SKILL_DIR__` are substituted before validation), while spawned threads get the bound role's tuple and instructions.

Execution order in a full run:

1. `shape` → planning role. Read-only workflow draft of scope, blocking questions, assumptions, criteria and interface brief.
2. `plan` → planning role. Read-only workflow task map; one independent critic in the same workflow reviews shaping and plan.
3. `interface` (only if required) → planning role. Proposals, hybrid and contrast brief for the human to pick.
4. `plan-review` → plan-review role. Deterministic lint always; one fresh workflow reviewer runs only for risky, large or interface-changing plans.
5. `worker` → worker role. A spawned `pi` thread implements each task (or the whole scope in the lite lane), runs checks and starts review.
6. `review` → review role. Fresh workflow lenses on the worker's change (correctness, coding standards, UI when relevant), batched finding verification and batched acceptance checks.
7. `verify` — reserved verification stage (currently bound to the review role); the orchestrating thread confirms evidence and closes.

So `planning` (shape/plan/interface) and `plan-review` work against the plan; `worker` and `review` work against the worker's implementation. The lite lane uses one planning agent, deterministic lint only, one worker and the same batched review — no interface round and no LLM plan review.

## Watchdog

The watchdog is passive until a thread it watched settles with no assistant output (a silent stop). It records watched children and parent orchestrators in `bb.storage.kv`, resumes them with a configurable `resumePrompt` up to `maxResumeAttempts`, drops records on success/failure/archive/delete, and notifies the parent once when the cap is reached. It uses no services or timers. Configure it with:

```
bb plugin config orchestrate
bb plugin config orchestrate set maxResumeAttempts 2
```

## Local development

```
npm install
bb plugin build
bb plugin install .
bb plugin reload orchestrate
```

## UI components

`components/ui/` is vendored source you own (the shadcn model): edit the
files freely — they never update out from under you. Add more from the BB
component registry (the full shadcn set, version-matched to your BB install
via the pinned ref in `components.json`):

```
npx shadcn add @bb/select @bb/table
```

Run `npm install` once before `bb plugin build` — the vendored components'
npm deps bundle into your dist. React, and BB-shimmed packages like the
radix portal primitives and `sonner` (`import { toast } from "sonner"`
reaches BB's own toaster), are provided by the BB app at runtime and never
bundled. Every shimmed package is declared in `devDependencies` at the
host's version so those imports typecheck; keep them there (never in
`dependencies`, which would bundle a second copy), and `bb plugin types`
repins declared packages alongside the SDK; unused packages may be removed. Ship `dist/` (npm tarball or committed for
git installs) so people installing your plugin never need npm.

## Manifest

`package.json` is the plugin manifest. Notable fields:

- `bb.server` — backend entry (required).
- `bb.app` — frontend entry. Delete it, `app.tsx`, `components/`,
  `hooks/`, and `lib/` for a headless plugin.
- `bb.skills` — skill roots; omitted here, so BB reads `skills/`. Each
  directory with a `SKILL.md` is one skill, named after the directory.
- `bb.name` and `bb.description` — required human-facing identity.
- `keywords` and `bbMarketplace` — the public marketplace listing; see
  [Publish](#publish). BB ignores both when it loads the plugin.
- `bb.branding` — required; declare `icon` as a BB icon name or a
  plugin-relative compact SVG, or declare `logo.light` (with optional
  `logo.dark`). Logo assets must be relative `.svg`, `.png`, or
  `.webp` files.
- `engines.bb` — supported bb app version range.
- `engines.bbPluginSdk` — the lowest plugin SDK you need (scaffold:
  `>=0.6.255`). BB reads this as a floor, not a ceiling: a later
  SDK in the same major still loads your plugin.
- `dependencies` — every package your source imports that BB does not provide.
  `bb plugin build` inlines them into `dist/`, and git installs resolve this
  list alone, so a build-required package here rather than in
  `devDependencies` is what keeps your plugin installable. `devDependencies`
  is for types and tooling only (BB shims React, the portal primitives, and
  `@get-bb/plugin-sdk` at runtime — never bundle them).

Run `bb plugin build` before publishing git/npm installs. It writes
`dist/server.js` + `server.meta.json` and `app.js` / `app.css` /
`app.meta.json`. Each `*.meta.json` stamps SDK major/version,
`artifactFormatVersion`, `pluginId`, `pluginVersion`, and
`builtWith` so managed installs can verify the artifacts. `app.meta.json`
also lists `runtimeSlots`, the shimmed host modules the bundle imports.

## Store listing

Two texts describe the plugin in the store. `bb.description` in package.json
is the one-sentence hook on every browse card and the lead paragraph on the
detail page; keep it under about 140 characters. `PLUGIN_OVERVIEW.md` is the
same claim at length, shown in an Overview section under that paragraph.
Rewrite the scaffold's copy for your plugin, and update it whenever
`bb.description` changes, so the two never disagree.

The public marketplace reads this file from your release. Keep it under 4000
characters (aim for 700 to 1800) and use headings, paragraphs, emphasis, code,
blockquotes, lists, thematic breaks, and absolute https links only — raw HTML,
images, tables, footnotes, and task lists are rejected. Do not open with a
`#` title or repeat `bb.description` verbatim; the page shows both
directly above.

## Publish

Listing on the public marketplace is self-service, and listings are not
reviewed by BB:

1. Set `bbMarketplace.category` in package.json to a marketplace category
   (`bb plugin publish --check` lists them). It is optional but
   recommended: without one, people browsing by category miss the plugin.
   Optionally add
   `secondaryCategories` (up to 3) and `screenshots` (up to 6 relative
   PNG, JPEG, or WebP paths, at least 1200 px wide and at most 2 MiB each).
   Other `keywords` become search tags.
2. Run `bb plugin publish --check`. It checks everything the marketplace
   checks and prints the exact next steps. It never pushes or publishes.
3. GitHub: give the public repository the `bb-plugin` topic, then push a
   release tag such as `v0.1.0` (the `v` is required). npm: keep
   `bb-plugin` in `keywords` and run `npm publish`.

The listing appears within about 30 minutes. To update it, release a new
version the same way.

## Install

From this directory (`bb plugin new` already ran the install; a fresh clone
needs it):

```
npm install
bb plugin install .
```

After editing sources, reload:

```
bb plugin reload orchestrate
```

Or let `bb plugin dev` rebuild and reload on every save.

## Configure

```
bb plugin config orchestrate
bb plugin config orchestrate set showDone false
bb plugin config orchestrate set kanvasBoardPath ""
bb plugin reload orchestrate
```

`kanvasBoardPath` defaults to empty: the Kanvas page then reads `kanvas.json` from the selected
project's default source folder. Set it to a folder to pin one board for every project (useful for
testing a board outside a project).

Runtime agent prompts are settings too, stored by BB's settings DB with plugin defaults:

- `goalPlannerPrompt` — placeholders `{{objective}}`, `{{doneWhen}}`, `{{limits}}`, `{{projectRoot}}`, `{{goalId}}`, `{{feedback}}`.
- `goalWorkerPrompt` — placeholders `{{cardId}}`, `{{cardTitle}}`, `{{cardDesc}}`, `{{doneWhen}}`, `{{objective}}`, `{{projectRoot}}`, `{{protectedPaths}}`.
- `goalRetryPrompt` — placeholders `{{cardId}}`, `{{cardTitle}}`, `{{attempt}}`, `{{maxAttempts}}`, `{{failure}}`.
- `kanvasCardPrompt` — placeholders `{{cardId}}`, `{{cardTitle}}`, `{{boardPath}}`, `{{kanvas}}`, `{{script}}`, `{{fallbackScript}}`.

Placeholder sets are validated on save (missing or unknown placeholders are rejected). Reset any
prompt to the plugin default by clearing the field (empty string) or with
`bb plugin config orchestrate unset <key>`. Stage prompts stay
per role: the Flow tab's role **instructions** field is saved in the plugin kv store, not duplicated
as a global setting. `resumePrompt` (watchdog) follows the same settings/reset behavior.

## Kanvas board and plan review

- `assets/kanvas.html` is vendored upstream Kanvas HTML (its own header, filters and undo bar are upstream
  UI); `lib/kanvas-html.ts` swaps its local Python store for the plugin's `bbStore` (projectId query
  parameter, `/board`, `/watch`, `/file`) and posts `orchestrate:kanvas-changed` to the page. The page
  chrome around it (sidebar entry, Kanvas/Flow tabs, project and card pickers, Run card, refresh) is this
  plugin, built from BB's vendored shadcn components (`components/ui/`). See `assets/README.md` for provenance.
- The Kanvas page needs the project's Kanvas files (`kanvas.json` and
  `.agents/skills/kanvas/kanvas.py`, e.g. from `kanvas init`). When a project has no
  `kanvas.json`, the tab offers **Create Kanvas board**: it writes the same template as
  `kanvas init` (`kanvas.json` with `{kanvas:1, title:<folder>, groups:[], tasks:[]}`), installs
  `.agents/skills/kanvas/{kanvas.py,kanvas.html,SKILL.md}` plus `.claude/skills/kanvas/SKILL.md`,
  and creates `AGENTS.md` only when missing (existing files are never overwritten; when `AGENTS.md`
  lacks the skill line the toast tells you the line to add). Commit `kanvas.json` and `.agents/`
  with the project, as Kanvas recommends.
- The Flow tab has a Pipeline section (lanes stacked in execution order, one aligned row per
  stage with its bound role selectable in a fixed right-hand column) and Roles / Watchdog
  editors built from BB's registry components (Card, Badge, Select, Checkbox, Textarea,
  EmptyState, Button). Section actions (Save bindings, Save roles, refresh/stop watchdog) sit
  in each section heading; the Watchdog section reads `watchdogEnabled`/`maxResumeAttempts`
  from `orchestrate_config` (single source: Settings → Plugins → Orchestrate).
- Plan review renders Mermaid with the `pele` dependency (bundled into `dist/app.js`).
- **Goal mode** details: `goal_create` initializes Kanvas when the project has no board, spawns
  a `plan`-stage thread, and stores the goal until the planner calls
  `orchestrate_goal_packet`. Approval materializes cards on the board (group `Goal: <objective>`,
  leaves get `yolo: true`), snapshots protected files, and starts the sequential runner:
  workers are `worker`-stage threads with no watchdog entry; after each worker settles, the runner
  re-reads protected files (restoring the approved baseline, removing a protected path that did
  not exist at approval, or failing), runs the card's
  `Done when` and the `Done when` of every green card via `bb.sdk.terminals` on the project host,
  retries the same worker once on failure, then blocks the card and continues independent cards.
  Blocked goals can be retried with `goal_retry_blocked`; final checks (`doneWhen` plus
  `verifyDone`) run once all cards are green. On plugin restart, a running worker becomes paused
  (the stale thread is stopped) and can be resumed; a planner that never started is respawned, and
  an idle/error/archived planner fails fast instead of leaving the goal stuck in planning.
  The Goal bar uses the same plan renderer as the plan-review form. Protected paths must be explicit
  regular files (no globs, directories or `kanvas.json`) of at most 200 KB; the runner output is
  written back in Kanvas's canonical JSON layout.

## Tests

```
node --test test/*.test.mjs
```

## Types & API reference

The plugin API ships as the npm package `@get-bb/plugin-sdk`, pinned to an
exact version in `devDependencies` (`0.6.255` — the SDK of the BB
that scaffolded this plugin). After `npm install`, the full surface is on disk
at:

```
node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts      # backend
node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk-app.d.ts  # frontend
```

Your editor and `tsc` resolve `@get-bb/plugin-sdk` there through ordinary node
resolution — no path mapping. These are readable declarations: open them for an
exact signature.

The SDK surface grows with every BB release, so the pin has to track the BB you
actually run:

```
bb plugin types          # sync this plugin's SDK surface to the running BB
bb plugin types --check  # CI: fail when it does not match
```

Ask BB to write plugins for you: the `bb-plugin-authoring` skill documents
the whole surface with examples.

Confused by the API, or need something the types don't explain? Clone the BB
repo and read the source: <https://github.com/get-bb/bb>.
