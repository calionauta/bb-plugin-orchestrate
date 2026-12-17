# UI review checklist

Read this before reviewing any change that affects what a user sees or
interacts with, together with `~/.agents/workflow-ui.md` (work patterns,
design smells, interaction states — the vocabulary this checklist audits, not
restated here). If `~/.agents/workflow-ui.md` is missing on the host, do not
invent the vocabulary — report the gap in `unverified`. It is the UI lens of
`references/review-workflow.js`; the general correctness and coding-standards
lenses stay separate.

Compiled from: `~/.agents/workflow-ui.md` (work patterns, design smells,
interaction states — the vocabulary `~/.agents/workflow.md` §5.4 points at),
`growth.design/psychology` (the four decision-cycle categories: users filter
information, seek meaning, act within time, store in memory), the 19 principles
named in the skill's design brief, and the WCAG-level basics from
`stelow-workflow-ux-critique`.

## How to apply it

- **Applicability first.** A principle applies only when the changed surface has
  the element it governs (a hit target, a choice set, a multi-step flow, a list).
  Do not cite a principle with no matching element.
- **A finding names its source and its place.** Every finding carries the
  principle/smell/state it violates and a pointable location: `file:line`,
  component + selector, a route/DOM state, or a screenshot path. A name you
  cannot point at is not a finding.
- **Observation beats inspection.** Prefer the rendered page (screenshot, DOM
  snapshot, keyboard pass, viewport widths) over reading JSX. If no render is
  available, put it in `unverified` — never turn "I cannot see it" into a
  finding, and never claim you saw it.
- **Review the change, not the product.** A pre-existing issue outside the
  touched surface is reported as pre-existing, not as a defect of this change.
- **Match the chosen direction.** When the task carries a human-picked interface
  option, check the implementation against its wireframe, flow/diagram kind,
  states and accepted smells; report divergence as a finding with the violated
  element, not a preference.
- **No renderer mandate.** Name what must be verified, not which tool must do it.

## 1. Pattern, smells and states (vocabulary in `~/.agents/workflow-ui.md`)

The names and thresholds live in `~/.agents/workflow-ui.md`, read alongside
this checklist; when that file is missing, report the vocabulary gap in
`unverified` rather than guessing names. Review rules on top of it:

- The proposal names its **work pattern**, and the changed layout follows it —
  a layout that contradicts the declared pattern is a finding.
- **Design smells** that shipped without being named and accepted in the
  proposal are findings; an accepted smell is not re-reported.
- **Interaction states**: a state the flow can reach and the change omits is a
  finding; blanket state coverage on every control regardless of need is
  itself a smell.

## 2. Accessibility floor (only where the changed surface reaches it)

- Text contrast ≥ 4.5:1 (≥ 3:1 for large text / UI boundaries); not color alone
  for state or error.
- Keyboard reachable and operable in logical order; visible focus indicator;
  no focus trap except an intentional modal.
- Inputs have labels and programmatic names; errors are announced and tied to
  the field; images/icons that carry meaning have `alt`/accessible name.
- `prefers-reduced-motion` respected for non-essential animation.
- Touch targets ≥ 24×24 CSS px (WCAG 2.2 minimum; 44×44 recommended).

## 3. Interaction laws (19 principles)

Grouped by the decision-cycle category they affect (`growth.design/psychology`).
Each line: the law — the audit question. Apply a principle only when the changed
surface has the element it governs; a principle with no matching element is not
a finding.

**Information (what users filter in or out)**
- Aesthetic-Usability Effect — does polish mask a usability defect? Never accept
  "it looks nice" as evidence that a flow works.
- Fitts's Law — are primary targets close, large enough, and spaced from
  destructive neighbors?
- Hick's Law — is there one obvious primary action, with competing choices
  bounded or defaulted?
- Jakob's Law — does it follow platform/framework conventions the user already
  knows, or re-invent them without a reason?
- Pareto Principle — is the 20% core task the most prominent path, not buried
  under rare options?
- Tesler's Law — is irreducible complexity absorbed by the system (sensible
  defaults, progressive disclosure) instead of left on the user?
- Von Restorff Effect — is exactly one thing asking to be noticed per view
  (one primary CTA), not five competing highlights?

**Meaning (how users interpret and group)**
- Law of Common Region — are related items grouped inside a clear boundary
  (card/panel/section), without orphaned controls?
- Law of Prägnanz — are icons, shapes and labels readable as one simple form,
  not ambiguous or noisy?
- Law of Proximity — does spacing express grouping (label near its field,
  destructive action away from primary)?
- Law of Similarity — do elements that look alike behave alike (same style =
  same action, nowhere two primaries dressed differently)?
- Law of Uniform Connectedness — are related elements visibly connected
  (alignment, connectors, shared container) rather than only logically?
- Occam's Razor — can this screen, step, field or option be removed with the
  same outcome?

**Time (acting under pressure)**
- Doherty Threshold — does every async action show feedback (loading/skeleton/
  optimistic state) fast enough that neither side waits on the other; no dead
  clicks?
- Parkinson's Law — does any step/field exist only because it was easy to add,
  inflating the task?
- Postel's Law — is input tolerant (formats, whitespace, paste, case) while
  output is canonical and predictable; are errors specific and recoverable?

**Memory (what survives the interaction)**
- Miller's Law — are choices/fields chunked into ~5–9 items, nothing carried
  in the user's head across steps?
- Serial Position Effect — are the most important items placed first/last where
  they will be remembered (nav, lists, onboarding)?
- Zeigarnik Effect — are interrupted or incomplete tasks surfaced/resumable
  (progress, draft, resume), instead of silently lost?

Additional checks from the site's expanded list when the surface supports them:
Visual Hierarchy (weight order matches task order: title → primary action →
content), Progressive Disclosure (advanced options deferred, not hidden essential),
Signifiers (the affordance says what it does), Feedback Loop (the system says
what happened), Recognition over Recall (visible options over remembered
commands), Default Bias (the default is the safe/desired choice), Cognitive Load
(no unnecessary steps or memory), Chunking / Peak-End Rule (long flows have a
clear peak and a clean ending).

## 4. Evidence checklist for the reviewer

- diff of the changed components/templates/styles;
- rendered evidence if the worker provided it (screenshot path, DOM snapshot,
  route + viewport);
- the chosen interface direction when the task has one (wireframe, flow, states);
- the states touched: idle, focus, disabled, loading, empty, error, overflow;
- keyboard tab order and focus visibility on the changed controls;
- one viewport narrow enough to trigger overflow (e.g. 360px) when layout
  changed.

Anything on this list you could not observe goes in `unverified`, naming what
is missing.
