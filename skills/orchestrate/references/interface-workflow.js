export const meta = {
  name: "orchestrate-interface",
  description: "Generate breadth-scaled interface alternatives with ASCII wireframes and Mermaid flows, then a contrast brief for the human pick",
  phases: [
    { title: "Proposals", detail: "One fresh proposal per selected archetype" },
    { title: "Hybrid", detail: "Compose the proposals into a hybrid with its own wireframe" },
    { title: "Contrast", detail: "Trade-offs, scope coverage, provenance and the route" },
  ],
};

const tasks = Array.isArray(args.tasks) ? args.tasks : [];
const criteria = Array.isArray(args.criteria) ? args.criteria : [];
const iface = args.interface || {};
if (typeof args.request !== "string" || args.request.trim() === "") {
  throw new Error("orchestrate-interface requires args.request");
}
if (criteria.length === 0) {
  throw new Error("orchestrate-interface requires args.criteria");
}
if (typeof iface.decisionQuestion !== "string" || iface.decisionQuestion.trim() === "") {
  throw new Error("orchestrate-interface requires args.interface.decisionQuestion");
}
if (tasks.length === 0) {
  throw new Error("orchestrate-interface requires args.tasks (scope map ids for coverage)");
}

const taskIds = tasks.map((t) => t.id).filter(Boolean);
const previous = Array.isArray(args.previous) ? args.previous.filter(Boolean) : [];
const repair =
  args.repair && typeof args.repair === "object" && !Array.isArray(args.repair) ? args.repair : null;
const repairChallenge =
  repair && typeof repair.challenge === "string" && repair.challenge.trim() ? repair.challenge.trim() : "";
const repairIds = repair && Array.isArray(repair.ids) ? repair.ids.map(String) : [];
const breadth = [1, 2, 3, 4, 5].includes(Number(args.breadth)) ? Number(args.breadth) : 2;
const BY_BREADTH = {
  1: ["best"],
  2: ["A", "D"],
  3: ["A", "D", "E"],
  4: ["A", "B", "D", "E"],
  5: ["A", "B", "C", "D", "E"],
};
const picks = BY_BREADTH[breadth];
const usePrevious = previous.length > 0 && repairIds.length > 0;
const repairSet = new Set(repairIds);
const previousProposals = usePrevious ? previous.filter((p) => p && p.id !== "hybrid") : [];
const keptProposals = previousProposals.filter((p) => p.id === "best" || picks.includes(p.id));
const keptIds = new Set(keptProposals.map((p) => p.id));
const unknownRepair = usePrevious && repairIds.some((id) => id !== "hybrid" && id !== "best" && !keptIds.has(id));
const keptAfterRepair = unknownRepair ? [] : keptProposals;
const picksToGenerate = !usePrevious || unknownRepair
  ? picks
  : picks.filter((pick) => {
      if (pick === "best") {
        return repairSet.has("best") || keptProposals.some((p) => repairSet.has(p.id)) || keptProposals.length === 0;
      }
      return repairSet.has(pick) || !keptIds.has(pick);
    });
const repairBlock =
  usePrevious && repairChallenge
    ? "Repair only this option; other options are reused unchanged. Resolve: " + repairChallenge + "\n\n"
    : "";

const proposalSchema = {
  type: "object",
  required: [
    "id",
    "archetype",
    "title",
    "summary",
    "workPattern",
    "philosophy",
    "breadboard",
    "wireframe",
    "flowKind",
    "flow",
    "distinctOn",
    "tradeoff",
    "smellAudit",
    "states",
    "scopeCoverage",
    "evidence",
  ],
  properties: {
    id: { type: "string" },
    archetype: { type: "string" },
    title: { type: "string" },
    summary: { type: "string" },
    workPattern: { type: "string" },
    philosophy: { type: "string" },
    breadboard: { type: "string" },
    wireframe: { type: "string" },
    flowKind: {
      type: "string",
      enum: ["none", "flowchart", "mindmap", "swimlane-beta", "sequenceDiagram", "stateDiagram-v2", "journey"],
    },
    flow: { type: "string" },
    distinctOn: { type: "array", items: { type: "string" } },
    tradeoff: {
      type: "object",
      required: ["pros", "cons", "acceptedSacrifice", "usabilityRisk", "effort"],
      properties: {
        pros: { type: "array", items: { type: "string" } },
        cons: { type: "array", items: { type: "string" } },
        acceptedSacrifice: { type: "string" },
        usabilityRisk: { type: "string" },
        effort: { type: "string" },
      },
    },
    smellAudit: {
      type: "array",
      items: {
        type: "object",
        required: ["smell", "verdict", "reason"],
        properties: {
          smell: { type: "string" },
          verdict: { type: "string", enum: ["avoids", "mitigates", "accepts"] },
          reason: { type: "string" },
        },
      },
    },
    states: {
      type: "array",
      items: {
        type: "object",
        required: ["component", "type", "applicable", "covered"],
        properties: {
          component: { type: "string" },
          type: { type: "string", enum: ["Interactive", "Display"] },
          applicable: { type: "array", items: { type: "string" } },
          covered: { type: "array", items: { type: "string" } },
        },
      },
    },
    scopeCoverage: {
      type: "object",
      required: ["served", "friction", "newScope"],
      properties: {
        served: { type: "array", items: { type: "string" } },
        friction: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "note"],
            properties: { id: { type: "string" }, note: { type: "string" } },
          },
        },
        newScope: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "reason"],
            properties: { id: { type: "string" }, reason: { type: "string" } },
          },
        },
      },
    },
    evidence: {
      type: "array",
      items: {
        type: "object",
        required: ["claim", "source"],
        properties: { claim: { type: "string" }, source: { type: "string" } },
      },
    },
  },
};

const hybridSchema = {
  type: "object",
  required: [...proposalSchema.required, "composes"],
  properties: {
    ...proposalSchema.properties,
    composes: { type: "array", items: { type: "string" } },
  },
};

const CONTEXT =
  "Request:\n" + args.request + "\n\n" +
  "Approved scope:\n" + (args.scope || "") + "\n\n" +
  "Acceptance criteria:\n" + JSON.stringify(criteria) + "\n\n" +
  "Delivery scope map (task ids, files, constraints, ui flag):\n" + JSON.stringify(tasks) + "\n\n" +
  "Interface decision question:\n" + iface.decisionQuestion + "\n\n" +
  "Fixed constraints (do not reopen them):\n" + JSON.stringify(iface.constraints || []) + "\n\n" +
  "Known missing evidence:\n" + JSON.stringify(iface.missingEvidence || []) + "\n\n" +
  "Surfaces touched:\n" + JSON.stringify(iface.surfaces || []) + "\n\n" +
  (Array.isArray(args.answers) && args.answers.length
    ? "Answers already given by the decision-maker (facts, not options):\n" + JSON.stringify(args.answers) + "\n\n"
    : "") +
  "Approved task id list:\n" + JSON.stringify(taskIds) + "\n\n";

const METHOD =
  "Interface decision loop (80/20) — the standard every proposal and the contrast follows:\n" +
  "- The human framed ONE decision question with fixed constraints, criteria and known missing evidence; never reopen a fixed constraint.\n" +
  "- Generate distinct directions, not three variations of one idea: each proposal differs from every other in at least TWO of: " +
  "interaction model, navigation structure, information architecture, primary metaphor, user agency, density strategy, " +
  "feedback model, temporal flow. Name the dimensions in distinctOn.\n" +
  "- Every proposal gives something up (acceptedSacrifice must be real). 'Best of all worlds' is rejected.\n" +
  "- An agent may recommend; it never approves. The decision-maker owns the pick.\n" +
  "- Keep the option set at 3-5 incl. the hybrid.\n" +
  "- Never create, edit or scratch/write files (including /tmp) to assemble your answer; read-only repo access is allowed. " +
  "Compose the structured result in your reply and return it once — no fragments, no scratch JSON.\n";

const DIAGRAM_RULES =
  "Diagrams (at most one Mermaid per proposal; the ASCII wireframe is ALWAYS present):\n" +
  "- wireframe: non-empty ASCII fat-marker sketch or wireframe of the main surface, max ~80 columns: coarse regions and only the labels that carry the idea. No color, icons, spacing specs, visual design or emoji.\n" +
  "- breadboard: places and affordances in text — a place is a bounded area the user is in; an affordance is what the user touches or the system does. Blocking test: if the user can interact with what is behind it, it is a separate place; otherwise local state inside the same place. A name you cannot point at is not an affordance.\n" +
  "- flow: raw Mermaid source only when the decision is about navigation/IA/actors/states/order; otherwise flowKind='none' and flow='' when the wireframe alone carries it.\n" +
  "- flowKind picks the diagram that answers the question (one per option, short labels, no styling/classDef):\n" +
  "  * flowchart — places/navigation/breadboard: 'flowchart LR' (places as subgraph, control flow solid -->, data flow dashed -.->, navigation wires to the place not to a widget inside it) or 'flowchart TB' for order waves;\n" +
  "  * mindmap — information architecture, menu or sitemap hierarchy;\n" +
  "  * swimlane-beta — multi-actor or role handoff: 'swimlane-beta LR' with one subgraph per actor;\n" +
  "  * sequenceDiagram — time-ordered interaction, feedback and error paths;\n" +
  "  * stateDiagram-v2 — interaction states or lifecycle (idle/loading/empty/error/disabled coverage);\n" +
  "  * journey — multi-step experience where the dip between steps is the decision (scores are judgment).\n" +
  "- Minimal syntax templates (start with the matching header):\n" +
  "  flowchart: `flowchart LR` then `subgraph P1[Places]` / `A[Affordance]` / `end` then `A --> B`.\n" +
  "  mindmap: `mindmap` then 2-space indented hierarchy with a `((Root))` root.\n" +
  "  swimlane-beta: `swimlane-beta LR` then `subgraph Actor` / nodes / `end` then arrows.\n" +
  "  sequenceDiagram: `sequenceDiagram` then `participant U as User` / `U->>S: action` / `S-->>U: feedback`.\n" +
  "  stateDiagram-v2: `stateDiagram-v2` then `[*] --> Idle` / `Idle --> Loading : submit`.\n" +
  "  journey: `journey` then `title ...` / `section ...` / `step: 3: Actor`.\n" +
  "- If unsure of the Mermaid syntax, set flowKind='none' and let the ASCII wireframe/breadboard carry the decision; a broken diagram is worse than none.\n";

const contrastChallenge = [args.challenge, repairChallenge]
  .filter((v) => typeof v === "string" && v.trim())
  .join("\n\n");
const challengeBlock = (c) =>
  c && String(c).trim()
    ? "Open challenge this pass must resolve (from a prior contrast, review or the human):\n" + c + "\n\n"
    : "";

const RULES =
  "You are generating an interface proposal, not code. Do not edit files.\n" +
  "Apply this compact UI checklist without reading reference files in full: work patterns and 10 design smells, " +
  "interaction states, accessibility floor (keyboard/focus, labels, contrast), rendered-evidence expectations, " +
  "archetypes A-E and representations. Consult ~/.agents/workflow-ui.md or __SKILL_DIR__/references/ui-review.md " +
  "only when a specific rule is unclear; if absent, use the same vocabulary and say so in evidence.\n" +
  "Archetypes: A Conventional, B Paradigm shift, C Tech vanguard, D Radical simplicity, E Expert/command-first.\n" +
  "Rules:\n" +
  "- Name the work pattern first; the layout follows the work, not a default.\n" +
  "- smellAudit lists every applicable smell from the 10 with avoids/mitigates/accepts and why.\n" +
  "- states lists each key component as Interactive or Display, its applicable states and which are covered " +
  "(idle, hover, active, focus, disabled, loading, empty, error, overflow); Interactive coverage aims >= 6.\n" +
  "- scopeCoverage.served and friction ids MUST come from this task id list: " +
  JSON.stringify(taskIds) + ". " +
  "A need outside the approved map goes in newScope with a reason — never invent a task id.\n" +
  "- evidence: real sources only (repo file paths, existing design system references, or URLs actually fetched); " +
  "empty array when the proposal rests on the archetype library alone.\n";

const proposalPrompt =
  typeof args.prompts?.interfaceProposal === "string" && args.prompts.interfaceProposal.trim() !== ""
    ? args.prompts.interfaceProposal
    : RULES + METHOD + DIAGRAM_RULES +
      "\nGenerate exactly ONE proposal for the assigned archetype (or choose the best archetype when asked for \"best\"). Return the structured proposal only.";
const hybridPrompt =
  typeof args.prompts?.interfaceHybrid === "string" && args.prompts.interfaceHybrid.trim() !== ""
    ? args.prompts.interfaceHybrid
    : RULES + METHOD + DIAGRAM_RULES +
      "\nCompose ONE hybrid recommendation AFTER reading all proposals in the context. Set id=\"hybrid\" and archetype=\"Hybrid\". " +
      "It must carry its OWN composed wireframe (non-empty ASCII) and, when flow matters, its own Mermaid flow — " +
      "a hybrid written only as prose is not reviewable. Name the proposals it composes in `composes` (their ids) and say what it gives up. " +
      "Return the structured hybrid only.";
const contrastPrompt =
  typeof args.prompts?.interfaceContrast === "string" && args.prompts.interfaceContrast.trim() !== ""
    ? args.prompts.interfaceContrast
    : "You are the contrast / convergence pass over interface proposals. You did not write them. Do not edit files. Never create scratch files (including /tmp) or return fragments; compose the structured result once. Read ~/.agents/workflow-ui.md for the vocabulary and __SKILL_DIR__/references/ui-review.md for the accessibility floor and interaction-state checklist if needed.\nDo the convergence work:\n- restate the decision question and the fixed constraints (never reopen a fixed constraint);\n- name the evaluation criteria the alternatives will be judged by;\n- for each option record: id, title, accepted sacrifice, scope served, scope friction, newScope ids, wireframeReady (non-empty ASCII), flowReady (empty or valid Mermaid for flowKind);\n- check the proposals against the distinctness rule: if two options differ in fewer than two of the fixed dimensions (interaction model, navigation structure, information architecture, primary metaphor, user agency, density strategy, feedback model, temporal flow), name the collision in tradeoffs, put the colliding option ids in repairIds, and route repair-brief with the ids in challenge \u2014 near-duplicates are not real alternatives;\n- validate each option's flowKind (allowed: none, flowchart, mindmap, swimlane-beta, sequenceDiagram, stateDiagram-v2, journey): when it is not none, flow must be non-empty and start with the matching header (flowchart / mindmap / swimlane-beta / sequenceDiagram / stateDiagram-v2 / journey); when it is none, flow must be empty; every option must carry a non-empty ASCII wireframe \u2014 list offending option ids in repairIds and route repair-brief;\n- write a readable trade-offs comparison (not a pros/cons dump of every option);\n- comparison diagram: when the criteria give evidenced axes or scores, set comparisonKind to quadrantChart (two criteria as axes, each option as `Option A: [x, y]` with x,y in 0..1) or radar-beta (an `axis` per criterion plus a `curve` per option), and put the raw Mermaid source in comparisonDiagram starting with that header (`quadrantChart` or `radar-beta`); otherwise comparisonKind='none' and comparisonDiagram='' \u2014 a mismatched or empty diagram when comparisonKind is not none lists the offending option ids in repairIds and routes repair-brief. Scores are judgment from the recorded criteria, never invented precision \u2014 prefer a table when they cannot be grounded;\n- missingEvidence: what still is not known and could change the choice;\n- recommendation: which option you would recommend and why \u2014 the agent may recommend, never approve; the human owns the pick;\n- provenance: which model reasoned this (use the model named in the context), how many proposals, which archetypes, and that no first reaction was shown to the generators;\n- route, exactly one of:\n  * pick-ready \u2014 options are comparable and can be shown to the human now;\n  * human-decision-required \u2014 a question must be answered by the human before options can be compared (put the question in challenge);\n  * research-needed \u2014 missing evidence blocks the comparison (name it in challenge);\n  * shape-required \u2014 the decision is really a product commitment/scope change shape must settle (name it in challenge);\n  * scope-map-challenge \u2014 every viable option needs newScope ids the approved map does not contain (name the ids and why in challenge);\n  * repair-brief \u2014 an option is missing its wireframe, names a task id not in the map, uses a flowKind outside the allowed list, or its flow header does not match its flowKind (list the ids to regenerate in repairIds and say what to fix in challenge).\n- routeReason: one sentence.\nCheck scope coverage ids against the approved task id list in the context below.";

const proposalsRaw = await parallel(
  picks.map((pick) => () => {
    const kept =
      pick !== "best"
        ? keptAfterRepair.find((p) => p.id === pick)
        : keptAfterRepair.length === 1
          ? keptAfterRepair[0]
          : null;
    if (kept && !picksToGenerate.includes(pick)) return kept;
    return agent(
      proposalPrompt + "\n\n" + challengeBlock(args.challenge) + repairBlock + CONTEXT +
      "Generate exactly ONE proposal" +
      (pick === "best"
        ? ": choose the single archetype among A-E that best fits this work pattern; set id/archetype to that letter and say which one you chose."
        : " for archetype " + pick + " (id = \"" + pick + "\").") +
      "\nReturn the structured proposal only.",
      {
        label: "interface:" + pick,
        phase: "Proposals",
        provider: "__PROVIDER__",
        model: "__MODEL__",
        reasoningLevel: "__REASONING__",
        schema: proposalSchema,
      },
    );
  }),
);

const proposals = proposalsRaw.filter(Boolean);
if (proposals.length === 0) {
  throw new Error("orchestrate-interface produced no proposals");
}

let hybrid = null;
const previousHybrid = usePrevious
  ? previous.find((p) => p && p.id === "hybrid") || null
  : null;
const hybridRepair = repairSet.has("hybrid");
if (proposals.length > 1) {
  if (usePrevious && previousHybrid && !hybridRepair && picksToGenerate.length === 0) {
    hybrid = previousHybrid;
  } else {
    hybrid = await agent(
      hybridPrompt + "\n\n" + challengeBlock(args.challenge) +
      (hybridRepair
        ? "\nRepair the hybrid recommendation only; the proposals above are preserved. Resolve: " + repairChallenge + "\n\n"
        : "") +
      CONTEXT +
      "Proposals generated (do not renumber or rename them):\n" + JSON.stringify(proposals) + "\n\n" +
      "Return the structured hybrid only.",
      {
        label: "interface:hybrid",
        phase: "Hybrid",
        provider: "__PROVIDER__",
        model: "__MODEL__",
        reasoningLevel: "__REASONING__",
        schema: hybridSchema,
      },
    );
  }
}

const allOptions = hybrid ? [...proposals, hybrid] : [...proposals];

const contrast = await agent(
  contrastPrompt + "\n\n" + challengeBlock(contrastChallenge) + CONTEXT +
  "Proposals (JSON, each with its own wireframe/flow/states/scopeCoverage):\n" + JSON.stringify(allOptions) + "\n\n" +
  "Model for provenance: __MODEL__\n" +
  "Approved task id list: " + JSON.stringify(taskIds) + "\n",
  {
    label: "interface:contrast",
    phase: "Contrast",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: [
        "decisionQuestion",
        "fixedConstraints",
        "evaluationCriteria",
        "options",
        "tradeoffs",
        "comparisonKind",
        "comparisonDiagram",
        "missingEvidence",
        "recommendation",
        "provenance",
        "route",
        "routeReason",
        "repairIds",
        "challenge",
      ],
      properties: {
        decisionQuestion: { type: "string" },
        fixedConstraints: { type: "array", items: { type: "string" } },
        evaluationCriteria: { type: "array", items: { type: "string" } },
        options: {
          type: "array",
          items: {
            type: "object",
            required: [
              "id",
              "title",
              "acceptedSacrifice",
              "scopeServed",
              "scopeFriction",
              "newScope",
              "wireframeReady",
              "flowReady",
            ],
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              acceptedSacrifice: { type: "string" },
              scopeServed: { type: "array", items: { type: "string" } },
              scopeFriction: { type: "array", items: { type: "string" } },
              newScope: { type: "array", items: { type: "string" } },
              wireframeReady: { type: "boolean" },
              flowReady: { type: "boolean" },
            },
          },
        },
        tradeoffs: { type: "string" },
        comparisonKind: { type: "string", enum: ["none", "quadrantChart", "radar-beta"] },
        comparisonDiagram: { type: "string" },
        missingEvidence: { type: "array", items: { type: "string" } },
        recommendation: {
          type: "object",
          required: ["option", "reason"],
          properties: { option: { type: "string" }, reason: { type: "string" } },
        },
        provenance: { type: "string" },
        route: {
          type: "string",
          enum: [
            "pick-ready",
            "human-decision-required",
            "shape-required",
            "research-needed",
            "scope-map-challenge",
            "repair-brief",
          ],
        },
        routeReason: { type: "string" },
        repairIds: { type: "array", items: { type: "string" } },
        challenge: { type: "string" },
      },
    },
  },
);

return {
  breadth,
  archetypes: picks,
  proposals,
  hybrid,
  contrast,
};
