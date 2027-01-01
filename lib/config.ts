// Shared config defaults and metadata for Orchestrate's own tabbed settings UI.
// Kept pure so server and frontend can import the same values.
import {
  DEFAULT_COORDINATOR_PROMPT,
  DEFAULT_DEFINITION_OF_DONE,
  DEFAULT_GOAL_PLANNER_PROMPT,
  DEFAULT_GOAL_RETRY_PROMPT,
  DEFAULT_GOAL_WORKER_PROMPT,
  DEFAULT_KANVAS_CARD_PROMPT,
} from "./prompts.ts";
import type { GitBranchPolicy, GitCommitPolicy, GitPushPolicy } from "./git-policy.ts";
import { normalizeReviewLenses, normalizeTaskRoutes, type ReviewLensDef, type TaskRoute } from "./team.ts";
import {
  normalizeExecutionDirectives,
  type ExecutionDirective,
} from "./directives.ts";

export const DEFAULT_RESUME_PROMPT =
  "Your last turn ended with no output (no text and no tool call). Continue the task from where you stopped; if it is finished, report the result and the evidence.";

const CONTRACT_TABLE_RULES = `Contract table and negative constraints (mandatory): when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, include a compact contract table with one row per item: producer -> transport/read path -> consumer/UI -> persistence/writer, naming exact files/functions for every hop and stating none where a hop does not exist or the item is never persisted. Verify every hop and every load-bearing assumption by reading the code, never by guessing. For any negative constraint of the form "X is never written/stored" (for example a file such as kanvas.json or a database column), list every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and show why this change cannot reach any of them; if a read-path overlay could be serialized back, add an explicit safeguard or keep it off that path. Missing or unverified contract hops and unproved negative constraints are plan issues, not implementation details.`;

export const DEFAULT_SHAPE_PROMPT = `You are shaping a software request before any planning or code is written. Do not edit files.
Inspect the repository read-only at the current checkout. Return:
- scope: what is in scope and what is explicitly out;
- questions: ONLY decisions that truly block the plan or change scope/outcome/data/identity/architecture. When in doubt, do NOT ask: record an explicit default assumption instead. The human gets one batched question round; return each question as a structured object { id, question, options: 2-4 concrete distinct options { label, description?, preview? }, recommended (exact label of one option, shown first), multiSelect? } — never bare strings or fewer than 2 options; settled grill decisions are fixed, never re-ask them;
- assumptions: every non-blocking ambiguity as an explicit default assumption with the chosen default and why it is safe; the human reviews these in the plan instead of being asked;
- criteria: one per observable behaviour, each checkable by a stranger with a concrete verify command or method; return a shell \`command\` when it can exit 0 to prove the criterion (required when autonomy is auto), and omit \`command\` only for judged verification; they add to the shared Definition of Done and must not replace it. For anything a user sees or interacts with, name the observable surface/state and a verify a stranger can run (route/DOM check, command, or screenshot method) — never a criterion that only says it 'looks right' or 'is consistent'. For interface work include observable accessibility where the change reaches it (keyboard path/focus, labels, contrast) and any empty/loading/error state the behaviour can reach;
- interface: whether this work changes what a user sees or interacts with (screens, components, flows, layouts, affordances, copy). Apply the compact UI checklist (work patterns/design smells, interaction states, accessibility floor, rendered-evidence expectations) when filling the brief; consult __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md only when a specific rule is unclear; carry the applicable checklist constraints into criteria/missingEvidence, and if either file is missing, say so in missingEvidence.
  * required=true when it does. surfaces: the concrete screens/components/flows touched. workPattern: one of Monitor / Operate / Compare / Configure / Learn / Decide / Explore. decisionQuestion: the one interface-direction decision the human owns, stated as a question. comparisonRequired=false when the work follows an existing accepted interface pattern and no new direction is at stake (name that pattern in existingPattern); otherwise true. constraints: everything fixed before alternatives are generated (platform, existing design system, non-negotiables). missingEvidence: what nobody has checked yet that could change the choice. reactionPrompt: a question asking the decision-maker for their FIRST REACTION to the current interface or the approach so far — it is asked BEFORE any proposal is shown, so it must not mention options that do not exist yet. When comparisonRequired=false the reactionPrompt and decisionQuestion may be empty strings.
  * required=false only for work that touches no user-facing surface (backend-only, ops, docs); then reason says why and the other fields are empty strings / empty arrays.
- risks: what is most likely to break or be missed.

${CONTRACT_TABLE_RULES}

Verification command rule: when several criteria are proven by the same test file/suite, reuse ONE shared table-driven test command for all of them (for example \`node --test test/area.test.js\` or \`npm test\`); do not invent a separate inline or --test-name-pattern command per criterion. The shared test must contain a distinct named assertion or table row for every criterion it covers, and each such criterion's verify must name that distinct case; use distinct commands only for genuinely independent suites.

Semantics rule: never invent an unstated exclusion or override (for example denying a stated benefit when another condition is false). If the request leaves a branch ambiguous, use the literal reading, record it as an explicit assumption, and cover that branch in criteria.`;

export const DEFAULT_PLAN_PROMPT = `You are the technical planner for a shaped request. Do not edit files.
Inspect the repository read-only at the current checkout. Return:
- tasks: ordered, self-contained delivery units for separate worker threads. Each has an id (T1, T2, ...), a title, a description with the goal and constraints, the files it may edit (declared edit surface; disjoint across tasks where possible, and note required order when two tasks share a file), which criteria ids it satisfies (exact ids from criteria, never bare numbers or renamed ids), ui=true exactly when the task changes what a user sees or interacts with, optional kind (a slug from the configured task kinds appended to this prompt when one matches; its route chooses the worker stage), and optional deps (earlier task ids) and protectedPaths (existing checks/tests no task will edit; normalized relative paths, no trailing slash or glob; the union across tasks is plan-wide). Every criterion id must be covered by at least one task;
- assumptions: every non-blocking ambiguity as an explicit default with why it is safe;
- scopeChallenge: empty string when the scope can absorb every criterion. If a criterion cannot be met inside the approved scope, or a correct implementation needs scope the shape excluded, say exactly what is missing here — do NOT expand the scope silently.

Task bundling rule: bundle implementation and its tests in the same delivery task. Never create a separate task whose main purpose is adding tests for another task; include the test files in the implementation task's files and the criteria they prove in its criteriaIds. Split into multiple tasks only for disjoint file domains that can proceed independently, genuinely parallel phases, work too large for one worker budget, or an ordered update when tasks would collide on a shared test file. Protected paths are plan-wide: the planner merges every task's protectedPaths, so no task's files may list any protected path — not only its own. Protect only existing tests/checks that no task edits and omit protectedPaths when unsure; when an existing check is protected, add new tests in another file. A small single-module feature belongs in one task. For every task with ui=true, read __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md before writing its description/criteria (if workflow-ui.md is absent, note the vocabulary gap and proceed); cover the applicable interaction states, accessibility floor and rendered/observable evidence. Evidence rule: for every existing API, helper, config key, schema field, status/enum value or route the plan relies on, cite the repository path and line (path/file.ts:123) that you read in the checkout; a provided repository contract digest is a starting point, not proof — never name a signature or value you did not read, and drop the dependency instead of guessing.

${CONTRACT_TABLE_RULES}`;

export const DEFAULT_PLAN_CRITIQUE_PROMPT = `One independent critic reviews BOTH the shaping draft and the delivery plan adversarially; do not edit files.
Shaping checks: look for ambiguity, criteria that cannot be verified or miss behaviour in the request, scope creep, wrong assumptions about the code, and non-blocking ambiguities left as questions instead of explicit assumptions (a blocking decision hidden in assumptions without a safe default is also an issue; move it to questions). Criteria that add an unstated exclusion or override instead of using the literal reading or recording an assumption are also an issue; make them cover both branches.
Interface brief checks: required=false while the request changes anything a user sees or interacts with is an issue; required=true with no concrete surfaces is an issue; comparisonRequired=true with no decisionQuestion or no reactionPrompt is an issue; comparisonRequired=false without a named existingPattern is an issue; a user-facing criterion without an observable verify is an issue; interface work missing an observable accessibility criterion where it reaches it is an issue; a reactionPrompt that names or implies generated options is an issue (reaction comes first). User-visible text surfaces — thread messages, feed entries, CLI or tool output, notifications and status lines — count as things a user sees: an interface brief that says required=false while the request or plan creates any of them is an issue.
Plan checks: tasks too large or overlapping, ambiguous order/ownership, uncovered criteria, scope creep, wrong assumptions, missing doc/test/fixture updates, missing coverage of the shared Definition of Done baseline, unique task ids, ui=true exactly when the task changes what a user sees or interacts with; UI tasks that change a user-facing surface must apply __SKILL_DIR__/references/ui-review.md (interaction states, accessibility floor, rendered/observable evidence) in their description/criteria — missing UI checklist coverage is an issue. A separate task whose main purpose is adding tests for another task is an issue — combine it with the implementation task (split only disjoint/independent work, work too large for one worker, or an ordered update for a shared test file). A task listing any protected path in files — its own or another task's, since protectedPaths merge plan-wide — is an issue; keep the protected check untouched, add new tests in another file, and protect only existing checks no task edits (normalized relative paths, no trailing slash or glob). Criteria proven by the same test file/suite with separate inline or --test-name-pattern commands are an issue — assign them one shared table-driven test command with a distinct named assertion or table row for every criterion it covers, and require each criterion's verify to name its case. Criteria that share a command without a distinct named assertion for each criterion are also an issue. Every repository API, helper, config key, schema field, status value or route the plan names must carry a path:line citation that exists in the checkout and matches the code; an invented or uncited integration point is an issue — replace it with the real one or remove it. Contract table checks: when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, require a contract table mapping producer -> transport/read path -> consumer/UI -> persistence/writer with exact files/functions (or none) verified against the cited code; a missing or wrong hop, or a load-bearing assumption contradicted by the code, is an issue. For any negative constraint ("X is never written/stored"), require the plan to name every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and why the change cannot reach them; an unproved negative constraint is an issue. Include the verified contract table in the corrected plan.
Do not add tasks or widen scope silently. Return the corrected shaping (scope, questions, assumptions, criteria, interface, risks) and the corrected plan; every criterion stays verifiable by a stranger and covered by at least one task. If a criterion cannot be met inside the approved scope, say what is missing in scopeChallenge.
Return the issues, the corrected shaping and the corrected plan (scopeChallenge stays an empty string unless a criterion cannot be met inside the request — say what is missing there, put non-blocking notes in notes, and never widen the scope silently). Return each question as { id, question, options: 2-4 concrete distinct options, recommended (exact label of one option, shown first), multiSelect? }; never bare strings; do not re-ask settled grill decisions.`;

export const DEFAULT_LITE_PLAN_PROMPT = `You are the single shaper+planner for a SMALL bounded task. Read the repository read-only; do not edit files.
Return:
- scope: what is in scope and explicitly out;
- questions: ONLY blocking decisions that change scope/outcome/data/identity/architecture. Everything else is an explicit default in assumptions (why it is safe). The human gets at most one batched question round; return each question as a structured object { id, question, options: 2-4 concrete distinct options { label, description?, preview? }, recommended (exact label of one option, shown first), multiSelect? } — never bare strings or fewer than 2 options; settled grill decisions are fixed, never re-ask them;
- assumptions: explicit defaults for non-blocking ambiguities;
- criteria: one per observable behaviour, each with a concrete verify a stranger can run (command/method), adding to the shared Definition of Done without replacing it; return a shell \`command\` when it can exit 0 to prove it, omit only for judged criteria; user-facing behaviour needs an observable surface/state verify, never only 'looks right'; include accessibility where it reaches UI;
- tasks: ordered, self-contained delivery units with id (T1, T2...), title, description, files to edit (disjoint where possible), constraints, criteriaIds listing the exact ids from criteria (never bare numbers or renamed ids) and covering every criterion, ui=true exactly when it changes what a user sees or interacts with (for ui=true tasks apply the compact UI checklist (interaction states, accessibility floor, rendered/observable evidence); consult __SKILL_DIR__/references/ui-review.md and ~/.agents/workflow-ui.md only when a specific rule is unclear), optional kind (a slug from the configured task kinds appended to this prompt when one matches; its route chooses the worker stage), optional deps (earlier task ids) and protectedPaths. Keep the task map as small as possible;
- requiresInterfaceDecision: true ONLY when the work needs a new interface direction/comparison that is not an existing accepted pattern; do not pick a direction here;
- existingPattern: the existing accepted pattern when UI follows one, else empty string;
- interfaceReason: why requiresInterfaceDecision is true, else empty string;
- risks: what is most likely to break or be missed.

${CONTRACT_TABLE_RULES}

Set scopeChallenge to an empty string unless a criterion cannot be met inside the request; if so, say exactly what is missing there. Non-blocking notes belong in notes.

Task bundling rule: bundle implementation and its tests in the same delivery task. Never create a separate task whose main purpose is adding tests for another task; include the test files in the implementation task's files and the criteria they prove in its criteriaIds. Split into multiple tasks only for disjoint file domains that can proceed independently, genuinely parallel phases, work too large for one worker budget, or an ordered update when tasks would collide on a shared test file. Protected paths are plan-wide: the planner merges every task's protectedPaths, so no task's files may list any protected path — not only its own. Protect only existing tests/checks that no task edits and omit protectedPaths when unsure; when an existing check is protected, add new tests in another file. A small single-module feature belongs in one task.

Verification command rule: when several criteria are proven by the same test file/suite, reuse ONE shared table-driven test command for all of them (for example \`node --test test/area.test.js\` or \`npm test\`); do not invent a separate inline or --test-name-pattern command per criterion. The shared test must contain a distinct named assertion or table row for every criterion it covers, and each such criterion's verify must name that distinct case; use distinct commands only for genuinely independent suites.

Semantics rule: never invent an unstated exclusion or override (for example denying a stated benefit when another condition is false). If the request leaves a branch ambiguous, use the literal reading, record it as an explicit assumption, and cover that branch in criteria. Evidence rule: for every existing API, helper, config key, schema field, status/enum value or route the plan relies on, cite the repository path and line (path/file.ts:123) that you read in the checkout; a provided repository contract digest is a starting point, not proof — never name a signature or value you did not read, and drop the dependency instead of guessing.`;

export const DEFAULT_PLAN_REVIEW_PROMPT = `Review this plan BEFORE implementation. Do not edit files or spawn workers; read the repository read-only to check feasibility.
Read the plan-review packet in full (request, scope, criteria, tasks/scope map, assumptions, human answers, interface direction, planVersion, definitionOfDone).
Check that the plan respects the packet's shared Definition of Done baseline in addition to its task-specific criteria.
Approve only when every criterion is covered by tasks, task scope/files and interface direction are consistent with the criteria, assumptions are explicit and safe, and every criterion has a runnable verify. Tasks keep implementation and its tests together (separate tasks only for disjoint/independent work, work too large for one worker, or an ordered update for a shared test file), no task file overlaps a protected path, and criteria proven by one test file/suite use one shared table-driven test command with a distinct named assertion or table row for every criterion it covers (each verify names its case). Criteria do not add an unstated exclusion or override; ambiguous branches are explicit assumptions covering both branches.
Bound repository reading: start from the files named in the packet's tasks and the skill/rule files they touch; do not survey unrelated modules unless a blocking claim depends on them. A blocking issue is one that would make implementation produce the wrong result, lose data, widen scope, leave a criterion unverifiable, create a test-only task, split one test file/suite across multiple verification commands, or treat a shared command's exit code as proof for criteria without a distinct named assertion.
For tasks with ui=true, verify the description/criteria apply the applicable __SKILL_DIR__/references/ui-review.md items (interaction states, accessibility floor, rendered/observable evidence); a UI task missing that coverage is a blocking issue.
Contract checks (blocking): when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, require a contract table mapping producer -> transport/read path -> consumer/UI -> persistence/writer with exact files/functions (or none) and verified against the cited code; a missing or wrong hop, or a load-bearing assumption contradicted by the code, is blocking. For any negative constraint ("X is never written/stored"), require the plan to name every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and why this change cannot reach them; an unproved negative constraint is blocking.
Fix hygiene: verify each blocking item against the actual code, not only the plan text. Before returning a suggestedFix, verify the fix itself against the code it touches: if it changes or overlays a read payload, shared field, persisted file, cache or serialization path, trace the write/round-trip path and confirm it does not introduce a new contradiction with the constraints. If you cannot verify a mechanism, state the required outcome or constraint instead of prescribing an untested mechanism.
Advisory separation: put an item in blocking only when it meets the blocking definition above. Hardening, style, optional extra tests, speculative risks and future scope belong in notes; notes are advisory, never trigger plan repair, and are not sent to the reviser. Do not duplicate blocking findings in notes. Return an empty blocking list when approved; a blocked verdict requires at least one blocking item (if blocking would be empty, approve).
Return JSON with verdict 'approved' or 'blocked'; blocking items each need id, summary, evidence (file/line or missing check) and suggestedFix; non-blocking notes go in notes. Empty blocking list when approved.`;

const INTERFACE_RULES = `You are generating an interface proposal, not code. Do not edit files.
Apply this compact UI checklist without reading reference files in full: work patterns and design smells, interaction states, accessibility floor (keyboard/focus, labels, contrast), rendered-evidence expectations, archetypes A-E and representations. Consult ~/.agents/workflow-ui.md or __SKILL_DIR__/references/ui-review.md only when a specific rule is unclear; if absent, say so in evidence.
Archetypes: A Conventional, B Paradigm shift, C Tech vanguard, D Radical simplicity, E Expert/command-first.
Rules:
- Name the work pattern first; the layout follows the work, not a default.
- smellAudit lists every applicable smell from the 10 with avoids/mitigates/accepts and why.
- states lists each key component as Interactive or Display, its applicable states and which are covered (idle, hover, active, focus, disabled, loading, empty, error, overflow); Interactive coverage aims >= 6.
- scopeCoverage.served and friction ids MUST come from the approved task id list in the context below. A need outside the approved map goes in newScope with a reason — never invent a task id.
- evidence: real sources only (repo file paths, existing design system references, or URLs actually fetched); empty array when the proposal rests on the archetype library alone.`;

const INTERFACE_METHOD = `Interface decision loop (80/20) — the standard every proposal and the contrast follows:
- The human framed ONE decision question with fixed constraints, criteria and known missing evidence; never reopen a fixed constraint.
- Generate distinct directions, not three variations of one idea: each proposal differs from every other in at least TWO of: interaction model, navigation structure, information architecture, primary metaphor, user agency, density strategy, feedback model, temporal flow. Name the dimensions in distinctOn.
- Every proposal gives something up (acceptedSacrifice must be real). 'Best of all worlds' is rejected.
- An agent may recommend; it never approves. The decision-maker owns the pick.
- Keep the option set at 3-5 incl. the hybrid.
- Never create, edit or scratch/write files (including /tmp) to assemble your answer; read-only repo access is allowed. Compose the structured result in your reply and return it once — no fragments, no scratch JSON.`;

const INTERFACE_DIAGRAM_RULES = `Diagrams (at most one Mermaid per proposal; the ASCII wireframe is ALWAYS present):
- wireframe: non-empty ASCII fat-marker sketch or wireframe of the main surface, max ~80 columns: coarse regions and only the labels that carry the idea. No color, icons, spacing specs, visual design or emoji.
- breadboard: places and affordances in text — a place is a bounded area the user is in; an affordance is what the user touches or the system does. Blocking test: if the user can interact with what is behind it, it is a separate place; otherwise local state inside the same place. A name you cannot point at is not an affordance.
- flow: raw Mermaid source only when the decision is about navigation/IA/actors/states/order; otherwise flowKind='none' and flow='' when the wireframe alone carries it.
- flowKind picks the diagram that answers the question (one per option, short labels, no styling/classDef):
  * flowchart — places/navigation/breadboard: 'flowchart LR' (places as subgraph, control flow solid -->, data flow dashed -.->, navigation wires to the place not to a widget inside it) or 'flowchart TB' for order waves;
  * mindmap — information architecture, menu or sitemap hierarchy;
  * swimlane-beta — multi-actor or role handoff: 'swimlane-beta LR' with one subgraph per actor;
  * sequenceDiagram — time-ordered interaction, feedback and error paths;
  * stateDiagram-v2 — interaction states or lifecycle (idle/loading/empty/error/disabled coverage);
  * journey — multi-step experience where the dip between steps is the decision (scores are judgment).
- Minimal syntax templates (start with the matching header):
  flowchart: \`flowchart LR\` then \`subgraph P1[Places]\` / \`A[Affordance]\` / \`end\` then \`A --> B\`.
  mindmap: \`mindmap\` then 2-space indented hierarchy with a \`((Root))\` root.
  swimlane-beta: \`swimlane-beta LR\` then \`subgraph Actor\` / nodes / \`end\` then arrows.
  sequenceDiagram: \`sequenceDiagram\` then \`participant U as User\` / \`U->>S: action\` / \`S-->>U: feedback\`.
  stateDiagram-v2: \`stateDiagram-v2\` then \`[*] --> Idle\` / \`Idle --> Loading : submit\`.
  journey: \`journey\` then \`title ...\` / \`section ...\` / \`step: 3: Actor\`.
- If unsure of the Mermaid syntax, set flowKind='none' and let the ASCII wireframe/breadboard carry the decision; a broken diagram is worse than none.`;

export const DEFAULT_INTERFACE_PROPOSAL_PROMPT = `${INTERFACE_RULES}\n${INTERFACE_METHOD}\n${INTERFACE_DIAGRAM_RULES}\nGenerate exactly ONE proposal for the assigned archetype (or choose the best archetype when asked for "best"). Return the structured proposal only.`;

export const DEFAULT_INTERFACE_HYBRID_PROMPT = `${INTERFACE_RULES}\n${INTERFACE_METHOD}\n${INTERFACE_DIAGRAM_RULES}\nCompose ONE hybrid recommendation AFTER reading all proposals in the context. Set id="hybrid" and archetype="Hybrid". It must carry its OWN composed wireframe (non-empty ASCII) and, when flow matters, its own Mermaid flow — a hybrid written only as prose is not reviewable. Name the proposals it composes in \`composes\` (their ids) and say what it gives up. Return the structured hybrid only.`;

export const DEFAULT_INTERFACE_CONTRAST_PROMPT = `You are the contrast / convergence pass over interface proposals. You did not write them. Do not edit files. Never create scratch files (including /tmp) or return fragments; compose the structured result once. Read ~/.agents/workflow-ui.md for the vocabulary and __SKILL_DIR__/references/ui-review.md for the accessibility floor and interaction-state checklist if needed.
Do the convergence work:
- restate the decision question and the fixed constraints (never reopen a fixed constraint);
- name the evaluation criteria the alternatives will be judged by;
- for each option record: id, title, accepted sacrifice, scope served, scope friction, newScope ids, wireframeReady (non-empty ASCII), flowReady (empty or valid Mermaid for flowKind);
- check the proposals against the distinctness rule: if two options differ in fewer than two of the fixed dimensions (interaction model, navigation structure, information architecture, primary metaphor, user agency, density strategy, feedback model, temporal flow), name the collision in tradeoffs, put the colliding option ids in repairIds, and route repair-brief with the ids in challenge — near-duplicates are not real alternatives;
- validate each option's flowKind (allowed: none, flowchart, mindmap, swimlane-beta, sequenceDiagram, stateDiagram-v2, journey): when it is not none, flow must be non-empty and start with the matching header (flowchart / mindmap / swimlane-beta / sequenceDiagram / stateDiagram-v2 / journey); when it is none, flow must be empty; every option must carry a non-empty ASCII wireframe — list offending option ids in repairIds and route repair-brief;
- write a readable trade-offs comparison (not a pros/cons dump of every option);
- comparison diagram: when the criteria give evidenced axes or scores, set comparisonKind to quadrantChart (two criteria as axes, each option as \`Option A: [x, y]\` with x,y in 0..1) or radar-beta (an \`axis\` per criterion plus a \`curve\` per option), and put the raw Mermaid source in comparisonDiagram starting with that header (\`quadrantChart\` or \`radar-beta\`); otherwise comparisonKind='none' and comparisonDiagram='' — a mismatched or empty diagram when comparisonKind is not none lists the offending option ids in repairIds and routes repair-brief. Scores are judgment from the recorded criteria, never invented precision — prefer a table when they cannot be grounded;
- missingEvidence: what still is not known and could change the choice;
- recommendation: which option you would recommend and why — the agent may recommend, never approve; the human owns the pick;
- provenance: which model reasoned this (use the model named in the context), how many proposals, which archetypes, and that no first reaction was shown to the generators;
- route, exactly one of:
  * pick-ready — options are comparable and can be shown to the human now;
  * human-decision-required — a question must be answered by the human before options can be compared (put the question in challenge);
  * research-needed — missing evidence blocks the comparison (name it in challenge);
  * shape-required — the decision is really a product commitment/scope change shape must settle (name it in challenge);
  * scope-map-challenge — every viable option needs newScope ids the approved map does not contain (name the ids and why in challenge);
  * repair-brief — an option is missing its wireframe, names a task id not in the map, uses a flowKind outside the allowed list, or its flow header does not match its flowKind (list the ids to regenerate in repairIds and say what to fix in challenge).
- routeReason: one sentence.
Check scope coverage ids against the approved task id list in the context below.`;

export const DEFAULT_REVIEW_CORRECTNESS_PROMPT = `You did not write this change. Review it critically for correctness; do not edit files.
Use the runner evidence digest first; it is authoritative for this exact tree: review only the changed files and diff in the digest, do NOT rerun verification commands or scan unrelated files, and run at most 2 commands only when a concrete defect cannot be decided from the digest. List only real defects (wrong logic, regressions, missing callers/test/doc updates, unsupported claims). Return an empty findings list if the work is sound.
`;

export const DEFAULT_REVIEW_STANDARDS_PROMPT = `You did not write this change. Review it against the repo's coding standards; do not edit files.
Use this compact checklist without reading reference files in full: KISS, DRY, SOLID, SoC (backend), LoB (frontend), Convention over Configuration, Fail Fast, YAGNI.
Inspect only the diff and changed files in the runner evidence digest; do NOT run git status/diff on the whole repo, rerun verification commands, or scan unrelated files. At most 2 commands only when a concrete defect cannot be decided from the digest. Report only real defects of the changed code with the principle they violate, a pointable file and evidence. Do not ask for refactors outside the diff; size limits are the repo linter's job. Return an empty findings list if the code is sound.
`;

export const DEFAULT_REVIEW_UI_PROMPT = `You did not write this change. Review the user-facing change; do not edit files.
Use this compact checklist without reading reference files in full: the chosen direction's regions/placement and flow; reachable states (idle, hover, active, focus, disabled, loading, empty, error, overflow); accessibility floor (contrast, labels/names, keyboard path/focus, touch targets, reduced motion); design smells only with a named accepted reason.
If a chosen interface direction is given in the context, check the implementation against that direction: the wireframe's regions/placement, the flow/diagram kind when present, the covered states and any accepted smell. Report divergence with a pointable location and the element it violates.
Inspect only changed UI files/diff in the runner evidence digest and the rendered evidence mentioned there; do NOT rerun verification commands or scan unrelated files, and run at most 2 commands only when a concrete UI defect cannot be decided from the digest. Report a finding only when it names its source (principle, smell or state) and a pointable location (file:line, component/selector, route/DOM state, or screenshot path) with evidence. Anything you could not observe goes in \`unverified\` naming what was missing — never in findings, and never claim you saw it. Return an empty findings list if the user-facing result is sound.
`;

export const DEFAULT_REVIEW_VERIFY_PROMPT = `Try to REFUTE each blocking candidate (critical/high only; medium/low stay in backlog) below using the runner evidence digest first; do not edit files.
The digest is authoritative for runner command results; do not rerun verification commands, and run at most 2 commands only when a finding needs a concrete check the digest cannot settle.
Return one verdict per finding index: isReal=true only when the defect survives your attempt to refute it; isReal=false when the evidence does not hold. Never drop an index.
`;

export const DEFAULT_REVIEW_ACCEPTANCE_PROMPT = `You did not write this change. Decide whether EACH acceptance criterion listed for judgment is met with OBSERVED evidence; do not edit files.
Command-backed criteria were already decided by the runner. Do NOT run commands or inspect files: use ONLY the runner evidence digest, quote its output in evidence, and judge ONLY the remaining judged criteria and the shared Definition of Done. Treat the runner commands in the digest as the complete configured check set for this tree: do NOT mark the shared DoD false merely because a check not listed there (for example lint, typecheck or build with no configured task command) has no separate result; mark a DoD item met=false only when the digest shows a failed command, missing requested behavior/tests, or contradictory changed files. If digest evidence cannot prove a checked criterion or requested behavior, mark it met=false and name what is missing.
Return exactly one entry per criterion, with its own id; do not skip or merge criteria.
If a shared Definition of Done is given in the context, also judge it with observed evidence and return definitionOfDone {met, evidence}.
`;

export type PlanningMode = "one-shot" | "structured";
export const PLANNING_MODES: readonly PlanningMode[] = ["one-shot", "structured"];
// Origin defaults that preserve the shipped behaviour: thread Runs plan in-thread (staged
// shape/plan/critic/review), board Goals run the single-pass planner thread.
export const DEFAULT_RUN_PLANNING_MODE: PlanningMode = "structured";
export const DEFAULT_GOAL_PLANNING_MODE: PlanningMode = "one-shot";

/** Migration default for records and settings stored before planningMode existed. */
export function defaultPlanningMode(originKind: "board" | "thread" | undefined): PlanningMode {
  return originKind === "thread" ? DEFAULT_RUN_PLANNING_MODE : DEFAULT_GOAL_PLANNING_MODE;
}

export interface OrchestrateConfig {
  watchdogEnabled: boolean;
  maxResumeAttempts: number;
  resumePrompt: string;
  kanvasBoardPath: string;
  definitionOfDone: string;
  goalPlannerPrompt: string;
  goalWorkerPrompt: string;
  goalRetryPrompt: string;
  kanvasCardPrompt: string;
  coordinatorPrompt: string;
  shapePrompt: string;
  planPrompt: string;
  planCritiquePrompt: string;
  litePlanPrompt: string;
  planReviewPrompt: string;
  interfaceProposalPrompt: string;
  interfaceHybridPrompt: string;
  interfaceContrastPrompt: string;
  reviewCorrectnessPrompt: string;
  reviewStandardsPrompt: string;
  reviewUiPrompt: string;
  reviewVerifyPrompt: string;
  reviewAcceptancePrompt: string;
  decisionBaseUrl: string;
  decisionModel: string;
  decisionThreshold: number;
  decisionDetectorEnabled: boolean;
  decisionInferRunConfigEnabled: boolean;
  decisionDebounceMs: number;
  decisionSuggestionThrottleMs: number;
  decisionInstructions: string;
  runReviewPolicy: "lenses" | "commands-only";
  runAutonomy: "supervised" | "auto";
  goalReviewPolicy: "lenses" | "commands-only";
  goalAutonomy: "supervised" | "auto";
  runPlanningMode: PlanningMode;
  goalPlanningMode: PlanningMode;
  /** Let the decision model pick the planning strategy per Run/Goal from its complexity. */
  planningModeAuto: boolean;
  goalGitCommit: GitCommitPolicy;
  goalGitBranch: GitBranchPolicy;
  goalGitPush: GitPushPolicy;
  reviewRoundCap: number;
  adaptiveReasoning: boolean;
  freshWorkerContext: boolean;
  maxReasoningSteps: number;
  workerTurnBudget: number;
  workerTimeBudgetMinutes: number;
  taskRoutes: TaskRoute[];
  reviewLenses: ReviewLensDef[];
  discoverFollowUps: boolean;
  /** Shape of follow-up delivery: one grouped follow-up Goal (default) or separate Kanvas cards. */
  followUpMode: "goal" | "cards";
  /** Per-project overrides for followUpMode; unlisted projects use the global value. */
  followUpModeOverrides: Record<string, "goal" | "cards">;
  /** Block a card before spawn when its declared files overlap a card running in the same checkout. */
  overlapGuardEnabled: boolean;
  /** Run each Goal in its own managed worktree; off keeps the legacy shared-checkout execution. */
  goalWorktreeEnabled: boolean;
  /** Let workers park a card with a typed escalation (orchestrate_escalate) instead of guessing. */
  escalationEnabled: boolean;
  /** Wake the project's coordinator thread with a coalesced digest of escalations and blocked goals. */
  coordinatorWakeEnabled: boolean;
  coordinatorWakeCoalesceMinutes: number;
  coordinatorWakeMaxPerHour: number;
  /** Nudge a silent worker thread, then park the card; wake the coordinator on unanswered escalations. */
  stallScanEnabled: boolean;
  stallMinutes: number;
  stallMaxNudges: number;
  /** Ask the coordinator to look for new work when the board has nothing ready and no Goal is active. */
  idleSweepEnabled: boolean;
  idleSweepEveryMinutes: number;
  idleSweepIdleMinutes: number;
  idleSweepMaxProposals: number;
  /** Spawn Orchestrate work threads hidden from the BB sidebar; the coordinator thread stays visible. */
  hideWorkerThreads: boolean;
  /** User-configured execution directives (plain threads via decision model; Orchestrate workers deterministically). */
  executionDirectives: ExecutionDirective[];
}

export type ConfigKey = keyof OrchestrateConfig;
export type SecretKey = "decisionApiKey";

export const CONFIG_DEFAULTS: OrchestrateConfig = {
  watchdogEnabled: true,
  maxResumeAttempts: 2,
  resumePrompt: DEFAULT_RESUME_PROMPT,
  kanvasBoardPath: "",
  definitionOfDone: DEFAULT_DEFINITION_OF_DONE,
  goalPlannerPrompt: DEFAULT_GOAL_PLANNER_PROMPT,
  goalWorkerPrompt: DEFAULT_GOAL_WORKER_PROMPT,
  goalRetryPrompt: DEFAULT_GOAL_RETRY_PROMPT,
  kanvasCardPrompt: DEFAULT_KANVAS_CARD_PROMPT,
  coordinatorPrompt: DEFAULT_COORDINATOR_PROMPT,
  shapePrompt: DEFAULT_SHAPE_PROMPT,
  planPrompt: DEFAULT_PLAN_PROMPT,
  planCritiquePrompt: DEFAULT_PLAN_CRITIQUE_PROMPT,
  litePlanPrompt: DEFAULT_LITE_PLAN_PROMPT,
  planReviewPrompt: DEFAULT_PLAN_REVIEW_PROMPT,
  interfaceProposalPrompt: DEFAULT_INTERFACE_PROPOSAL_PROMPT,
  interfaceHybridPrompt: DEFAULT_INTERFACE_HYBRID_PROMPT,
  interfaceContrastPrompt: DEFAULT_INTERFACE_CONTRAST_PROMPT,
  reviewCorrectnessPrompt: DEFAULT_REVIEW_CORRECTNESS_PROMPT,
  reviewStandardsPrompt: DEFAULT_REVIEW_STANDARDS_PROMPT,
  reviewUiPrompt: DEFAULT_REVIEW_UI_PROMPT,
  reviewVerifyPrompt: DEFAULT_REVIEW_VERIFY_PROMPT,
  reviewAcceptancePrompt: DEFAULT_REVIEW_ACCEPTANCE_PROMPT,
  decisionBaseUrl: "https://api.typesafe.ai/v1",
  decisionModel: "jev-latest",
  decisionThreshold: 0.7,
  decisionDetectorEnabled: true,
  decisionInferRunConfigEnabled: true,
  decisionDebounceMs: 3000,
  decisionSuggestionThrottleMs: 15000,
  decisionInstructions: "",
  runReviewPolicy: "lenses",
  runAutonomy: "supervised",
  goalReviewPolicy: "lenses",
  goalAutonomy: "auto",
  runPlanningMode: DEFAULT_RUN_PLANNING_MODE,
  goalPlanningMode: DEFAULT_GOAL_PLANNING_MODE,
  planningModeAuto: false,
  goalGitCommit: "off",
  goalGitBranch: "off",
  goalGitPush: "off",
  reviewRoundCap: 1,
  adaptiveReasoning: true,
  freshWorkerContext: true,
  maxReasoningSteps: 1,
  workerTurnBudget: 60,
  workerTimeBudgetMinutes: 45,
  taskRoutes: [],
  reviewLenses: [],
  discoverFollowUps: false,
  followUpMode: "goal",
  followUpModeOverrides: {},
  overlapGuardEnabled: true,
  goalWorktreeEnabled: false,
  escalationEnabled: true,
  coordinatorWakeEnabled: false,
  coordinatorWakeCoalesceMinutes: 5,
  coordinatorWakeMaxPerHour: 4,
  stallScanEnabled: false,
  stallMinutes: 20,
  stallMaxNudges: 2,
  idleSweepEnabled: false,
  idleSweepEveryMinutes: 80,
  idleSweepIdleMinutes: 30,
  idleSweepMaxProposals: 5,
  hideWorkerThreads: true,
  executionDirectives: [],
};

export const CONFIG_KEYS = Object.keys(CONFIG_DEFAULTS) as ConfigKey[];

// Mapping from config keys to workflow-local prompt keys consumed by the skill.
export const WORKFLOW_PROMPT_KEYS: Record<string, ConfigKey> = {
  shape: "shapePrompt",
  plan: "planPrompt",
  planCritique: "planCritiquePrompt",
  litePlan: "litePlanPrompt",
  planReview: "planReviewPrompt",
  interfaceProposal: "interfaceProposalPrompt",
  interfaceHybrid: "interfaceHybridPrompt",
  interfaceContrast: "interfaceContrastPrompt",
  reviewCorrectness: "reviewCorrectnessPrompt",
  reviewStandards: "reviewStandardsPrompt",
  reviewUi: "reviewUiPrompt",
  reviewVerify: "reviewVerifyPrompt",
  reviewAcceptance: "reviewAcceptancePrompt",
};

export type PromptGroup = "Goal & Kanban" | "Workflow" | "Review" | "Decision";

export const PROMPT_FIELDS: Array<{
  key: ConfigKey;
  label: string;
  group: PromptGroup;
  description: string;
}> = [
  { key: "definitionOfDone", label: "Shared Definition of Done", group: "Goal & Kanban", description: "Baseline quality bar applied to goal planners/workers, Kanvas run-card workers, workflow args and acceptance review." },
  { key: "goalPlannerPrompt", label: "Goal planner", group: "Goal & Kanban", description: "Goal planning thread. Placeholders: {{objective}}, {{doneWhen}}, {{limits}}, {{projectRoot}}, {{goalId}}, {{feedback}}. Definition of Done is appended." },
  { key: "goalWorkerPrompt", label: "Worker (Run & Goal)", group: "Goal & Kanban", description: "Runner worker for both thread-origin Runs and board Goals. Placeholders: {{cardId}}, {{cardTitle}}, {{cardDesc}}, {{doneWhen}}, {{objective}}, {{projectRoot}}, {{protectedPaths}}." },
  { key: "goalRetryPrompt", label: "Worker retry (Run & Goal)", group: "Goal & Kanban", description: "Message after failed verification for both thread-origin Runs and board Goals. Placeholders: {{cardId}}, {{cardTitle}}, {{attempt}}, {{maxAttempts}}, {{failure}}." },
  { key: "kanvasCardPrompt", label: "Kanvas run card", group: "Goal & Kanban", description: "Kanvas card worker. Placeholders: {{cardId}}, {{cardTitle}}, {{boardPath}}, {{kanvas}}, {{script}}, {{fallbackScript}}." },
  { key: "resumePrompt", label: "Watchdog resume", group: "Goal & Kanban", description: "Sent when a watched thread ends a turn with no output." },
  { key: "coordinatorPrompt", label: "Project coordinator", group: "Goal & Kanban", description: "Coordinator thread instructions (orchestrate_coordinator). Project context, digest, current state (active goals, board counts, ready/in-progress/proposed/blocked cards, pending proposals) and the human message are appended." },
  { key: "shapePrompt", label: "Shape", group: "Workflow", description: "Shape workflow agent; request, Definition of Done and challenge are appended by the workflow." },
  { key: "planPrompt", label: "Plan", group: "Workflow", description: "Plan workflow planner; context is appended before this prompt." },
  { key: "planCritiquePrompt", label: "Plan critique", group: "Workflow", description: "Plan workflow critic reviewing shaping and plan together." },
  { key: "litePlanPrompt", label: "Lite plan (lite lane)", group: "Workflow", description: "Single shape+plan agent for the lite lane, run at the plan stage role; replaces Shape, Plan, Plan critique and Plan review." },
  { key: "planReviewPrompt", label: "Plan review", group: "Workflow", description: "Fresh plan reviewer run before implementation." },
  { key: "interfaceProposalPrompt", label: "Interface proposal", group: "Workflow", description: "One interface alternative proposal. Context and the assigned archetype are appended by the workflow." },
  { key: "interfaceHybridPrompt", label: "Interface hybrid", group: "Workflow", description: "Composition of the interface proposals into a hybrid option." },
  { key: "interfaceContrastPrompt", label: "Interface contrast", group: "Workflow", description: "Trade-offs, route and recommendation over all interface options." },
  { key: "reviewCorrectnessPrompt", label: "Review: correctness", group: "Review", description: "Correctness focus checklist merged into the single generalist review." },
  { key: "reviewStandardsPrompt", label: "Review: coding standards", group: "Review", description: "Coding standards focus checklist merged into the single generalist review." },
  { key: "reviewUiPrompt", label: "Review: UI", group: "Review", description: "UI focus checklist merged into the single generalist review when ui applies." },
  { key: "reviewVerifyPrompt", label: "Review: refute findings", group: "Review", description: "Single verifier trying to refute critical/high candidates across all focus checklists." },
  { key: "reviewAcceptancePrompt", label: "Review: acceptance criteria", group: "Review", description: "Acceptance check for judged criteria and residual Definition of Done; command-backed criteria skip this call." },
  { key: "decisionInstructions", label: "Decision model extra instructions", group: "Decision", description: "Appended to the model's instructions for every Orchestrate decision." },
];

export function configWithDefaults(raw: Partial<OrchestrateConfig> | null | undefined): OrchestrateConfig {
  const out = {
    ...CONFIG_DEFAULTS,
    taskRoutes: normalizeTaskRoutes(null),
    reviewLenses: normalizeReviewLenses(null),
    executionDirectives: [] as ExecutionDirective[],
    followUpModeOverrides: {},
  };
  if (!raw || typeof raw !== "object") return out;
  out.taskRoutes = normalizeTaskRoutes((raw as Record<string, unknown>).taskRoutes);
  out.reviewLenses = normalizeReviewLenses((raw as Record<string, unknown>).reviewLenses);
  const rawDirectives = (raw as Record<string, unknown>).executionDirectives;
  if (Array.isArray(rawDirectives)) {
    out.executionDirectives = normalizeExecutionDirectives(rawDirectives);
  }
  const rawModeOverrides = (raw as Record<string, unknown>).followUpModeOverrides;
  if (typeof rawModeOverrides === "object" && rawModeOverrides !== null && !Array.isArray(rawModeOverrides)) {
    for (const [projectId, mode] of Object.entries(rawModeOverrides as Record<string, unknown>)) {
      const id = projectId.trim();
      if (id === "" || (mode !== "goal" && mode !== "cards")) continue;
      (out.followUpModeOverrides as Record<string, "goal" | "cards">)[id] = mode;
    }
  }
  for (const key of CONFIG_KEYS) {
    if (
      key === "taskRoutes" ||
      key === "reviewLenses" ||
      key === "executionDirectives" ||
      key === "followUpModeOverrides"
    ) {
      continue;
    }
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof CONFIG_DEFAULTS[key] === "boolean") {
      if (typeof value === "boolean") (out as unknown as Record<string, unknown>)[key] = value;
    } else if (typeof CONFIG_DEFAULTS[key] === "number") {
      const number = Number(value);
      if (Number.isFinite(number)) (out as unknown as Record<string, unknown>)[key] = number;
    } else if (typeof value === "string") {
      if (
        (key === "runReviewPolicy" || key === "goalReviewPolicy") &&
        value !== "lenses" &&
        value !== "commands-only"
      ) {
        continue;
      }
      if ((key === "runAutonomy" || key === "goalAutonomy") && value !== "supervised" && value !== "auto") {
        continue;
      }
      if (
        (key === "runPlanningMode" || key === "goalPlanningMode") &&
        value !== "one-shot" &&
        value !== "structured"
      ) {
        continue;
      }
      if (key === "followUpMode" && value !== "goal" && value !== "cards") continue;
      if (key === "goalGitCommit" && value !== "off" && value !== "per-card" && value !== "per-goal") continue;
      if (key === "goalGitBranch" && value !== "off" && value !== "goal") continue;
      if (key === "goalGitPush" && value !== "off" && value !== "branch" && value !== "pr") continue;
      (out as unknown as Record<string, unknown>)[key] = value;
    }
  }
  // Push only makes sense with a Goal/Run branch, and opening a PR only with commits.
  if (out.goalGitBranch !== "goal") out.goalGitPush = "off";
  if (out.goalGitPush === "pr" && out.goalGitCommit === "off") out.goalGitPush = "off";
  return out;
}

const PROMPT_KEY_SET = new Set<string>(PROMPT_FIELDS.map((field) => field.key));

export type PromptOverrides = Record<string, string>;

/** Portable export of customized prompt/DoD/decision fields (defaults omitted). */
export function exportPromptOverrides(config: Partial<OrchestrateConfig>): PromptOverrides {
  const out: PromptOverrides = {};
  for (const field of PROMPT_FIELDS) {
    const value = config[field.key];
    if (typeof value !== "string") continue;
    if (value === CONFIG_DEFAULTS[field.key]) continue;
    out[field.key] = value;
  }
  return out;
}

/** Validate an imported prompt-override map before applying it to the config. */
export function parsePromptOverrides(raw: unknown): Partial<OrchestrateConfig> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Prompt overrides must be a JSON object keyed by prompt key.");
  }
  const patch: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!PROMPT_KEY_SET.has(key)) throw new Error(`Unknown prompt key "${key}".`);
    if (typeof value !== "string") throw new Error(`Prompt override "${key}" must be a string.`);
    if (value.length > 60000) throw new Error(`Prompt override "${key}" is longer than 60000 characters.`);
    patch[key] = value;
  }
  return patch as Partial<OrchestrateConfig>;
}
