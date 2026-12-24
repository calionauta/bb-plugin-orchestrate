// Pure parts of Orchestrate's optional System One decision model: what each
// decision kind asks, and how a choice answer becomes a validated outcome.
import { z } from "zod";
import type { DecisionErrorKind } from "./decision-copy.ts";

export const DECISION_KINDS = [
  "invocation",
  "preflight",
  "plan-review",
  "goal",
  "goal-plan",
  "planning-mode",
  "run-config",
] as const;

export type DecisionKind = (typeof DECISION_KINDS)[number];

export const decisionKindSchema = z.enum(DECISION_KINDS);

export interface DecisionOption {
  label: string;
  description: string;
}

export const DECISION_OPTIONS: Record<DecisionKind, readonly DecisionOption[]> = {
  invocation: [
    {
      label: "orchestrate",
      description:
        "Clearly multi-stage work: several files, modules or layers; architecture or interface decisions; migrations, auth/security, money or public contracts; genuinely unclear scope; or work that needs planning, delegation, independent review or verification. Not routine questions, reviews, inspections, status checks or simple one-file changes.",
    },
    {
      label: "direct",
      description:
        "Ordinary single-thread work: questions, explanations, reviews, inspections, status checks, small fixes, single-file changes, config/docs edits; the default for simple, clear, reversible requests.",
    },
  ],
  preflight: [
    {
      label: "direct",
      description:
        "One file, function, config or docs change; reversible; checks exist; no hard trigger; no interface or architecture decision.",
    },
    {
      label: "lite",
      description:
        "Bounded feature or bug in one module; reversible; at most two tasks; checks exist; no hard trigger; no new interface direction (an existing pattern is allowed).",
    },
    {
      label: "full",
      description:
        "Any hard trigger (migration, data deletion, auth/security, money, public contract, published content), more than two modules/layers or tasks, a new interface direction or comparison, genuine scope or architecture ambiguity, or uncertainty.",
    },
  ],
  "plan-review": [
    {
      label: "review_required",
      description:
        "The plan is risky, large, changes an interface/public contract, touches migrations/auth/security/money/data deletion, spans more than two tasks or modules, or has uncertain verification; a fresh independent reviewer should check it.",
    },
    {
      label: "review_not_required",
      description:
        "The plan is small, local, reversible, follows an existing pattern, has clear verification and no hard trigger; deterministic lint is enough.",
    },
  ],
  goal: [
    {
      label: "goal",
      description:
        "A multi-step objective with several interdependent deliverables or acceptance checks that benefits from an approved decomposition into verified Kanvas cards and a runner that continues, retries and blocks honestly.",
    },
    {
      label: "orchestrate",
      description:
        "One cohesive task best owned by a single delivery thread with shaping, planning, optional interface pick, workers and review; not multiple separately verified cards.",
    },
    {
      label: "direct",
      description:
        "A simple, local, reversible change with no need for planning, delegation, independent review or verified card decomposition.",
    },
  ],
  "goal-plan": [
    {
      label: "looks_ready",
      description:
        "The plan has concrete cards with clear dependencies, each card has a verifiable doneWhen check, protected paths are appropriate, and final verification covers the objective.",
    },
    {
      label: "needs_attention",
      description:
        "At least one card lacks a verifiable check, has unclear scope or dependencies, leaves protected files unguarded, or omits final verification for the objective.",
    },
  ],
  "planning-mode": [
    {
      label: "one-shot",
      description:
        "Small bounded change: one file or one module/layer, a single reversible task, an existing pattern to follow, clear verification, no hard trigger (migration, auth/security, money, data deletion, public contract) and no interface decision. Fast single planner pass is enough.",
    },
    {
      label: "structured",
      description:
        "Anything larger or less certain: more than one module/layer or task, a new interface direction, unclear or wide scope, a hard trigger, a multi-card Goal, or when unsure — the staged shape, critic, questions/interface gates and plan review pay for themselves.",
    },
  ],
  "run-config": [],
};

export const AUTONOMY_OPTIONS: readonly DecisionOption[] = [
  {
    label: "supervised",
    description:
      "The runner pauses after each task's verification command passes so a human can accept or reject the result before the next task starts. Right when the request is risky, touches a shared surface, or acceptance is a judgement call.",
  },
  {
    label: "auto",
    description:
      "The runner continues through every ready task automatically after its command checks pass, without asking the human. Only valid when every acceptance criterion has a runnable command.",
  },
];

export type ChoiceQuestion = "invocation" | "lane" | "autonomy";

export const CHOICE_OPTIONS: Record<ChoiceQuestion, readonly DecisionOption[]> = {
  invocation: DECISION_OPTIONS.invocation,
  lane: DECISION_OPTIONS.preflight,
  autonomy: AUTONOMY_OPTIONS,
};

const KIND_INSTRUCTIONS: Record<DecisionKind, string> = {
  invocation:
    "Decide whether this request clearly warrants the Orchestrate multi-stage delivery workflow or is ordinary single-thread work. Choose orchestrate only when the request needs multiple coordinated stages (planning, delegated workers, independent review or verification), spans several files/modules/layers, involves architecture or interface decisions, or is risky or ambiguous. Choose direct for simple or routine asks such as questions, explanations, reviews, inspections, status checks, small fixes, and single-file or config/docs edits. When uncertain, choose direct.",
  preflight:
    "Choose the delivery topology for this task: direct, lite or full orchestrate. Use the observed signals in the state; do not invent repository facts. Any hard trigger, more than two tasks/modules/layers, a new interface direction, genuine scope or architecture ambiguity, or uncertainty requires full. When uncertain, choose full.",
  "plan-review":
    "Decide whether this plan needs a fresh independent LLM plan review in addition to deterministic lint. Choose review_required for risky, large, hard-trigger, interface-changing or uncertain plans. When uncertain, choose review_required.",
  goal:
    "Decide whether this objective should run as an Orchestrate Goal (approved decomposition into verified Kanvas cards with a runner), as one thread-owned orchestrated delivery, or as a direct change. Choose goal when several interdependent deliverables or checks are worth decomposing and verifying card by card. When uncertain between goal and orchestrate, choose orchestrate unless the objective clearly needs multiple verified cards.",
  "goal-plan":
    "Review this goal plan before human approval. Choose needs_attention if any card lacks a verifiable check, scope is unclear, dependencies look wrong, protected files are unguarded, or final verification misses the objective; otherwise choose looks_ready. When uncertain, choose needs_attention.",
  "planning-mode":
    "Choose the planning strategy for this Orchestrate request: one-shot or structured. Choose one-shot only for a small, local, reversible change in one file or module with an existing pattern, clear verification and no hard trigger. Choose structured for work spanning several modules/layers or tasks, a new interface decision, migrations/auth/security/money/data deletion or public contracts, unclear or wide scope, multi-card Goals, or uncertainty. When uncertain, choose structured.",
  "run-config":
    "Choose the implementation lane (lite or full) and the run autonomy (supervised or auto) for this Orchestrate request. Use the observed signals in the state; do not invent repository facts. Auto requires every acceptance criterion to have a runnable command; when uncertain choose supervised.",
};

export function questionInstructions(question: ChoiceQuestion, extra: string): string {
  if (question === "invocation") return decisionInstructions("invocation", extra);
  if (question === "lane") return decisionInstructions("preflight", extra);
  return (
    "Choose the run autonomy for this task. supervised pauses after each task verifies so a human accepts or rejects; auto runs every ready task without asking and is only valid when every criterion has a runnable command. When uncertain, choose supervised. Answer only from the provided state; do not invent facts outside it."
  );
}

export function decisionInstructions(kind: DecisionKind, extra: string): string {
  const base = `${KIND_INSTRUCTIONS[kind]} Answer only from the provided state; do not invent facts outside it.`;
  const trimmed = extra.trim();
  return trimmed === "" ? base : `${base} ${trimmed}`;
}

export const choiceAnswerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number().min(0).max(1),
  probabilities: z.record(z.string(), z.number()).optional(),
});

/** The System One response: one answer per question name; each is validated on its own. */
export const systemOneResponseSchema = z.object({
  answers: z.record(z.string(), z.unknown()),
});

export type ChoiceAnswer = z.infer<typeof choiceAnswerSchema>;

export type ChoiceOutcome = {
  question: ChoiceQuestion;
  choice: string;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: { label: string; probability: number }[];
  model: string;
  latencyMs: number;
};

export function outcomeFromChoiceAnswer(
  question: ChoiceQuestion,
  answer: ChoiceAnswer,
  threshold: number,
  model: string,
  latencyMs: number,
): ChoiceOutcome {
  const options = CHOICE_OPTIONS[question];
  if (!options.some((option) => option.label === answer.choice)) {
    throw new Error(`Decision model picked unknown option "${answer.choice}" for ${question}`);
  }
  const probabilities = options
    .map((option) => ({
      label: option.label,
      probability: answer.probabilities?.[option.label] ?? 0,
    }))
    .sort((a, b) => b.probability - a.probability);
  return {
    question,
    choice: answer.choice,
    confidence: answer.confidence,
    confident: answer.confidence >= threshold,
    threshold,
    probabilities,
    model,
    latencyMs,
  };
}

/** Missing or invalid per-question answers degrade to null, not a failed call. */
export function optionalOutcomeFromChoiceAnswer(
  question: ChoiceQuestion,
  answer: ChoiceAnswer | undefined,
  threshold: number,
  model: string,
  latencyMs: number,
): ChoiceOutcome | null {
  if (answer === undefined) return null;
  try {
    return outcomeFromChoiceAnswer(question, answer, threshold, model, latencyMs);
  } catch {
    return null;
  }
}

export type DecisionOutcome = {
  kind: DecisionKind;
  choice: string;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: { label: string; probability: number }[];
  model: string;
  latencyMs: number;
};

export function decisionFromAnswer(
  kind: DecisionKind,
  answer: ChoiceAnswer,
  threshold: number,
  model: string,
  latencyMs: number,
): DecisionOutcome {
  const options = DECISION_OPTIONS[kind];
  if (!options.some((option) => option.label === answer.choice)) {
    throw new Error(`Decision model picked unknown option "${answer.choice}"`);
  }
  const probabilities = options
    .map((option) => ({
      label: option.label,
      probability: answer.probabilities?.[option.label] ?? 0,
    }))
    .sort((a, b) => b.probability - a.probability);
  return {
    kind,
    choice: answer.choice,
    confidence: answer.confidence,
    confident: answer.confidence >= threshold,
    threshold,
    probabilities,
    model,
    latencyMs,
  };
}

export const decisionErrorSchema = z.object({
  kind: z.enum([
    "setup",
    "auth",
    "quota",
    "timeout",
    "network",
    "endpoint",
    "server",
    "response",
    "unknown",
  ] satisfies DecisionErrorKind[]),
  message: z.string(),
});

export const decisionOutcomeSchema = z.object({
  kind: decisionKindSchema,
  choice: z.string(),
  confidence: z.number().min(0).max(1),
  confident: z.boolean(),
  threshold: z.number().min(0).max(1),
  probabilities: z.array(z.object({ label: z.string(), probability: z.number() })),
  model: z.string(),
  latencyMs: z.number(),
});

export const choiceOutcomeSchema = z.object({
  question: z.enum(["invocation", "lane", "autonomy"]),
  choice: z.string(),
  confidence: z.number().min(0).max(1),
  confident: z.boolean(),
  threshold: z.number().min(0).max(1),
  probabilities: z.array(z.object({ label: z.string(), probability: z.number() })),
  model: z.string(),
  latencyMs: z.number(),
});

export const runConfigResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    invocation: decisionOutcomeSchema.optional(),
    lane: choiceOutcomeSchema.nullable(),
    autonomy: choiceOutcomeSchema.nullable(),
    model: z.string(),
    latencyMs: z.number(),
  }),
  z.object({ status: z.literal("error"), error: decisionErrorSchema }),
]);

export const decisionResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), decision: decisionOutcomeSchema }),
  z.object({ status: z.literal("error"), error: decisionErrorSchema }),
]);
