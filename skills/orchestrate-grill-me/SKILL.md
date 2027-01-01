---
name: orchestrate-grill-me
version: 1.0.0
description: Standalone grill-me interview before planning — clarify frontier decisions with bb AskUserQuestion in the current thread without starting a Run/Goal, then optionally offer a Thread Run or Board Goal with those decisions already passed via grill.
---

# Orchestrate grill-me

Use when the human invokes `/orchestrate-grill-me` (or explicitly asks for a standalone grill-me interview before planning). This skill runs **only the grill interview** in the current thread. It does not edit files, write a plan, or start a Run/Goal unless the human explicitly chooses one of the options at the end.

## Rules

- Do not edit project files. Read the repo/context read-only first (`rg`, file reads, git status) to discover facts; never ask the human something the codebase or request already answers.
- Ask only **frontier decisions** that genuinely block or change scope, outcome, data, identity, architecture, UX direction, or acceptance. Non-blocking ambiguity becomes an explicit default assumption instead of a question. If no genuine frontier decision remains, skip `AskUserQuestion` and record that in the summary.
- Challenge contradictions and unstated assumptions with repo evidence; if an answer conflicts with a discovered fact, surface the conflict once instead of silently accepting it or guessing.
- Ask through bb's **`AskUserQuestion`** tool in this thread. If it is not loaded yet, discover it with `bb_search_tools` query `AskUserQuestion` (never `tool_search`). If it is unavailable, fails, times out, or the human cannot answer, report the blocker and stop; never invent or assume the answer.
- At most **2 rounds**, at most **10 questions per call**. Stop early when the frontier is settled.
- Each question is structured: `{ id, question, options: [2-4 concrete options], recommended: exact label of one option (shown first as Recommended), multiSelect? }`. Use concrete option labels with optional description/preview; never bare strings, fewer than 2 options, or duplicate labels.
- If the invocation has no request/objective, ask the human what they want to grill first; do not infer one from the repo.

## Interview flow

1. Restate the request briefly and read the relevant repo context read-only.
2. Build a compact design tree of the decisions that change the work; mark discoverable facts as facts and non-blocking choices as assumptions.
3. Round 1: ask the frontier decisions with `AskUserQuestion`. After the answers, add only newly surfaced frontier decisions for round 2 (if any); otherwise finish.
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

## Optional next step — only after the summary and only if the human chooses

Ask this in English, once, and wait for the human's explicit choice:

```text
Grill complete. Want me to start execution with these decisions already passed via `grill`?

1. Thread Run in this thread (recommended — continues here; its planned cards still appear on the board)
2. Board Goal (board-managed planning and queue, using the same settled decisions)

I won't create either unless you choose.
```

Map the interview answers to settled rounds:

```json
{
  "rounds": [
    { "index": 1, "answers": [{ "id": "q1", "question": "...", "answer": "..." }] }
  ],
  "answeredAt": 0
}
```

Use `Date.now()` for `answeredAt`; preserve the exact chosen option labels (for multiSelect, join the selected labels with `, ` into one answer string) and at most 2 rounds with contiguous `index` starting at 1.

- If the human chooses **1 (Thread Run)**: load Orchestrate tools with `bb_search_tools` query `orchestrate` (never `tool_search`); create the Run from this thread with `orchestrate_run({ objective, grill: true, grillRounds: settledRounds.rounds, ... })` and continue with the regular `orchestrate` skill from its lane/planning flow. The server stores the grill as already answered, and `orchestrate_planning_start` inherits those fixed decisions from the Run record without re-asking; if you pass `grill` explicitly, pass the same settled rounds. If tools cannot be loaded, report the blocker instead of falling back to an un-answered `--grill` Run that would repeat the interview.
- If the human chooses **2 (Board Goal)**: load Orchestrate tools with `bb_search_tools` query `orchestrate`; call `orchestrate_goal({ objective, grill: true, grillRounds: settledRounds.rounds, ... })`. The server marks the grill answered at creation and starts board-managed planning with those fixed decisions, without spawning a question host or re-asking the interview. If the tool cannot be loaded, report the blocker; do not fall back to an un-answered `--grill` Goal that would repeat the interview.
- If the human declines, is ambiguous, or does not choose: stop after the summary; create nothing.
