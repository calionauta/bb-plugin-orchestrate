---
name: orchestrate-grill-me
version: 1.1.0
description: Standalone grill-me interview before planning — clarify frontier decisions with bb AskUserQuestion in the current thread without starting a Run/Goal, then offer Thread Run, Board Goal, refine or stop through AskUserQuestion and pass the settled decisions via grill without re-interviewing.
---

# Orchestrate grill-me

Use when the human invokes `/orchestrate-grill-me` (or explicitly asks for a standalone grill-me interview before planning). This skill runs **only the grill interview** in the current thread. It does not edit files, write a plan, or start a Run/Goal unless the human explicitly chooses one of the execution options at the end.

## Rules

- Do not edit project files. Read the repo/context read-only first (`rg`, file reads, git status) to discover facts; never ask the human something the codebase or request already answers.
- Ask only **frontier decisions** that genuinely block or change scope, outcome, data, identity, architecture, UX direction, or acceptance. Non-blocking ambiguity becomes an explicit default assumption instead of a question. If no genuine frontier decision remains, skip `AskUserQuestion` and record that in the summary.
- Challenge contradictions and unstated assumptions with repo evidence; if an answer conflicts with a discovered fact, surface the conflict once instead of silently accepting it or guessing.
- Ask through bb's **`AskUserQuestion`** tool in this thread. If it is not loaded yet, discover it with `bb_search_tools` query `AskUserQuestion` (never `tool_search`). If it is unavailable, fails, times out, or the human cannot answer, report the blocker and stop; never invent or assume the answer.
- At most **2 rounds per interview cycle**, at most **10 questions per AskUserQuestion call**. Stop early when the frontier is settled.
- Use the real `AskUserQuestion` call shape: `{ questions: [{ header, question, options: [{ label, description? }], multiSelect? }] }`. Keep `header` short (≤12 chars). Give every question **2-4 concrete options**; put the recommended option **first** and append `(Recommended)` to its label (never send extra `id`/`recommended` fields). Never bare strings, fewer than 2 options, or duplicate labels. The plugin always offers `Other` for free text; preserve custom text verbatim.
- If the invocation has no request/objective, ask the human what they want to grill first; do not infer one from the repo.

## Interview flow

1. Restate the request briefly and read the relevant repo context read-only.
2. Build a compact design tree of the decisions that change the work; mark discoverable facts as facts and non-blocking choices as assumptions.
3. Round 1: ask the frontier decisions with `AskUserQuestion`. After the answers, add only newly surfaced frontier decisions for round 2 (if any); otherwise finish. If no genuine frontier decision exists, skip questioning and say so.
4. Finish with a compact thread summary:

```markdown
## Settled decisions
- [q1] <question> → <chosen answer> (record rejected alternatives/sacrifice when relevant)

## Assumptions
- <non-blocking default and why it is safe>

## Open risks / unverified
- <anything still unknown or unverified; omit the section if empty>
```

Do not start planning or create work in this step.

**Call discipline:** make each `AskUserQuestion` call your final action in the turn; when its result arrives, continue from the result. Do not add a separate waiting message or repeat the question in prose.

**Answer mapping:** `AskUserQuestion` keys answers by question text. Assign stable ids `q1…qN` in question order (fresh `q1…` for a restart) and map each result to `{ id, question, answer }`. If a `multiSelect` answer is an array, join selected labels with `, ` into one answer string. Preserve the exact chosen label or `Other` text.

## Final next step via AskUserQuestion

After posting the summary, call `AskUserQuestion` as the final action of the turn — never duplicate this offer as plain text. Use header `Next step` and this exact question:

```text
Grill complete. Want me to start execution with these decisions already passed via grill?
```

Options, in this order:

1. `Thread Run in this thread (Recommended)` — `Continues here and starts planning with these fixed decisions; its planned cards still appear on the board.`
2. `Board Goal` — `Board-managed planning and queue on the Kanvas board, using the same settled decisions.`
3. `Refine / ask more questions` — `Keep grilling before execution: ask more frontier questions, revisit a decision, or restart the grill.`
4. `Stop here` — `Keep the settled decisions as a summary; create no Run or Goal.`

Handle the answer:

- **Thread Run:** load Orchestrate tools with `bb_search_tools` query `orchestrate` (never `tool_search`); create the Run from this thread with `orchestrate_run({ objective, grill: true, grillRounds: finalRounds, ... })` and continue with the regular `orchestrate` skill from its lane/planning flow. The server stores the grill as already answered, and `orchestrate_planning_start` inherits those fixed decisions from the Run record without re-asking; if you pass `grill` explicitly, pass the same settled rounds. If tools cannot be loaded, report the blocker instead of falling back to an un-answered `--grill` Run that would repeat the interview.
- **Board Goal:** load Orchestrate tools with `bb_search_tools` query `orchestrate`; call `orchestrate_goal({ objective, grill: true, grillRounds: finalRounds, ... })`. The server marks the grill answered at creation and starts board-managed planning with those fixed decisions, without spawning a question host or re-asking the interview. If the tool cannot be loaded, report the blocker; do not fall back to an un-answered `--grill` Goal that would repeat the interview.
- **Stop here:** create nothing; reply briefly that the settled summary stays in the thread and no Run or Goal was created.
- **Refine / ask more questions:** create nothing. Ask one follow-up via `AskUserQuestion` with header `Refine` and question `What should I refine before starting execution?`:
  1. `Ask more frontier questions (Recommended)` — `Find new frontier decisions or unresolved assumptions not covered by the settled decisions.`
  2. `Revisit a settled decision` — `Reopen one or more settled decisions and replace their answers.`
  3. `Restart grill from scratch` — `Run a fresh two-round grill over the original request; the new summary supersedes the old one.`
  4. `Stop here` — `Keep the current summary; create no Run or Goal.`
- **Other / ambiguous text:** if the custom text clearly names a direct choice (Thread Run, Board Goal, refine, restart, stop), honor it as if that option was selected; otherwise ask one short clarification via `AskUserQuestion` with the relevant options. Never create a Run or Goal from vague `Other` text.

Refine behavior, without creating anything until the human chooses an execution option on the re-offered final gate:

- **Ask more frontier questions:** identify only decisions not already settled (or newly surfaced by the answers), ask up to two rounds (≤10 questions per call) with the same `AskUserQuestion` rules, then post the updated summary preserving prior settled decisions and adding the new ones; call the final next-step `AskUserQuestion` again.
- **Revisit a settled decision:** if the human did not name the decision in `Other` text, ask which settled decisions to revisit via `AskUserQuestion` (options limited to 4; use `multiSelect` and batches when needed). Re-ask only those decisions with concrete updated options, replace those answers, keep all other settled decisions fixed, post the updated summary, and call the final next-step `AskUserQuestion` again.
- **Restart grill from scratch:** run a fresh two-round grill over the original request with fresh `q1…` ids; keep the old transcript but post the new summary as the one that supersedes the old one for handoff, then call the final next-step `AskUserQuestion` again.
- **Stop here:** end with the current summary and create nothing.
- Do not start another refine cycle unless the human explicitly chooses Refine again.

## Packing final rounds for handoff

Before creating a Thread Run or Board Goal, pack all final settled answers from the current summary into:

```json
{
  "rounds": [
    { "index": 1, "answers": [{ "id": "q1", "question": "...", "answer": "..." }] }
  ]
}
```

- At most **2 rounds**, at most **20 answers per round**, total at most **40 decisions** (the server schema). Preserve answer order; split or merge rounds as needed to fit. Assumptions and risks are not answers and stay in the summary only.
- If the settled decisions exceed the schema capacity, ask the human via `AskUserQuestion` which decisions to merge or drop before creating anything; never silently overflow or truncate.
- Pass only the `rounds` array as `grillRounds` to `orchestrate_run` or `orchestrate_goal`; the server records `grill.status = "answered"` with its own timestamp. Do not delete or re-interview those decisions in the regular `orchestrate` flow.
