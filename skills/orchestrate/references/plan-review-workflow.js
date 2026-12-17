export const meta = {
  name: "orchestrate-plan-review",
  description: "One fresh read-only reviewer checks the plan packet against scope, criteria, tasks, assumptions and interface direction before implementation",
  phases: [
    { title: "Plan review", detail: "Approve or block the plan before any worker starts" },
  ],
};

if (typeof args.planPath !== "string" || args.planPath.trim() === "") {
  throw new Error("orchestrate-plan-review requires args.planPath: path to the plan-review packet JSON");
}

const result = await agent(
  "Review this plan BEFORE implementation. Do not edit files or spawn workers; read the repository read-only to check feasibility.\n\n" +
  "The plan-review packet is the JSON file at:\n" + args.planPath + "\n" +
  "Read it in full (request, scope, criteria, tasks/scope map, assumptions, human answers, interface direction, planVersion).\n\n" +
  "Approve only when every criterion is covered by tasks, task scope/files and interface direction are consistent with the criteria, " +
  "assumptions are explicit and safe, and every criterion has a runnable verify.\n" +
  "A blocking issue is one that would make implementation produce the wrong result, lose data, widen scope, or leave a criterion unverifiable.\n\n" +
  "Return JSON with verdict 'approved' or 'blocked'; blocking items each need id, summary, evidence (file/line or missing check) and suggestedFix; " +
  "non-blocking notes go in notes. Empty blocking list when approved.",
  {
    label: "plan-review",
    phase: "Plan review",
    provider: "__PROVIDER__",
    model: "__MODEL__",
    reasoningLevel: "__REASONING__",
    schema: {
      type: "object",
      required: ["verdict", "blocking", "notes"],
      properties: {
        verdict: { type: "string", enum: ["approved", "blocked"] },
        blocking: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "summary", "evidence", "suggestedFix"],
            properties: {
              id: { type: "string" },
              summary: { type: "string" },
              evidence: { type: "string" },
              suggestedFix: { type: "string" },
            },
          },
        },
        notes: { type: "array", items: { type: "string" } },
      },
    },
  },
);

return result;
