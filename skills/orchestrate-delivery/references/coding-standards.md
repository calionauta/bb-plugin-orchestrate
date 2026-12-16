# Coding standards review checklist

The standards lens of `references/review-workflow.js`. Read it before reviewing
a change. It is a digest of `stelow-workflow-coding-standards` with the
context-conditioned rules from `~/.agents/workflow.md` §5.5.

## Principles

- **KISS** — the boring solution; no clever indirection, no premature helper.
  Prefer fewer branches, early returns, one obvious path.
- **DRY** — wait for the third repetition before abstracting. Duplicated logic
  that already diverges or diverges next change is not DRY-worthy; flag real
  logic/config duplication, not similar-looking lines.
- **SOLID** — applied where the code already has abstractions: a single
  responsibility per unit, one reason to change, dependencies pointing away
  from details. Do not demand an interface for a single implementation or a new
  layer for a two-line function.
- **SoC (backend / multi-layer)** — handler does not query the database or hold
  business rules; business logic sits in services/repositories/helpers. Do not
  apply SoC where the workflow contract says LoB wins (frontend/template).
- **Locality of Behavior — LoB (frontend / templates)** — behavior lives next to
  the markup that owns it; prefer the framework's declarative attributes over
  custom JS; keep client logic minimal. Do not demand a separate file for a
  behavior that only its template uses.
- **Convention over Configuration** — follows the framework/language's naming,
  defaults and directory conventions; configuration only where it deviates, and
  then explicitly.
- **Fail Fast** — invalid state, input or config is rejected at the boundary
  with a clear error, not carried and discovered later. Error handling that
  prevents data loss is never "too defensive".
- **YAGNI / Progressive Disclosure** — no option, flag or layer for a future
  nobody asked for; essential path simple, advanced path deferred.

## Rules that bound the review

- **Size limits are linter configuration, not a contract** — if the repo's
  linter/formatter config sets limits, the linter enforces them; do not invent
  numeric thresholds here.
- **Review the diff, not the repo.** Pre-existing deviations outside the
  declared edit surface are reported as pre-existing, not as findings.
- **No refactor requests smuggled into a bug fix.** Note a structural gap as a
  low-severity observation or scope suggestion; it does not block unless it
  breaks correctness.
- **Every finding names a principle, a file and a line** (or function), and
  what a maintainer would see. A style preference with no principle behind it
  is not a finding.
