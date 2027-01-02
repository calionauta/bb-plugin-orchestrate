export const meta = {
  name: "orchestrate-plan-review",
  description: "One fresh read-only reviewer checks the plan packet against scope, criteria, tasks, assumptions and interface direction before implementation",
  phases: [
    { title: "Plan review", detail: "Approve or block the plan before any worker starts" },
  ],
};

const hasInlinePacket = typeof args.packet === "object" && args.packet !== null && !Array.isArray(args.packet);
if (!hasInlinePacket && (typeof args.planPath !== "string" || args.planPath.trim() === "")) {
  throw new Error("orchestrate-plan-review requires args.planPath (or args.packet): the plan-review packet JSON");
}
const packetInstruction = hasInlinePacket
  ? "The plan-review packet (JSON):\n" + JSON.stringify(args.packet, null, 2) + "\n"
  : "The plan-review packet is the JSON file at:\n" + args.planPath + "\n";

const result = await agent(
  (typeof args.prompts?.planReview === "string" && args.prompts.planReview.trim() !== ""
    ? args.prompts.planReview
    : `Review this plan BEFORE implementation. Do not edit files or spawn workers; read the repository read-only to check feasibility.
Read the plan-review packet in full (request, scope, criteria, tasks/scope map, assumptions, human answers, interface direction, definitionOfDone); \`planVersion\`, when present, is assigned by the server on submission and is not a local hash to verify.
Check that the plan respects the packet's shared Definition of Done baseline in addition to its task-specific criteria.
Approve only when every criterion is covered by tasks, task scope/files and interface direction are consistent with the criteria, assumptions are explicit and safe, and every criterion has a runnable verify. Runnable means the command exits on its own in bounded time (no foreground server, dev/serve or watch process — manual server/browser steps belong in verify with a scripted check as the command) and needs only files that already exist or are created by the criterion's task or its transitive deps; a command referencing a file owned by a task it does not depend on, or an ordering no dependency chain can satisfy, is blocking. Tasks keep implementation and its tests together (separate tasks only for disjoint/independent work, work too large for one worker, or an ordered update for a shared test file), no task file overlaps a protected path, and criteria proven by one test file/suite use one shared table-driven test command with a distinct named assertion or table row for every criterion it covers (each verify names its case). Criteria do not add an unstated exclusion or override; ambiguous branches are explicit assumptions covering both branches.
Bound repository reading: start from the files named in the packet's tasks and the skill/rule files they touch; do not survey unrelated modules unless a blocking claim depends on them. A blocking issue is one that would make implementation produce the wrong result, lose data, widen scope, leave a criterion unverifiable, create a test-only task, split one test file/suite across multiple verification commands, or treat a shared command's exit code as proof for criteria without a distinct named assertion, or has a criterion command that would not terminate or cannot run in its task's dependency order.
Contract checks (blocking): when the plan adds or changes persistent state, a schema/table/row, an RPC/HTTP request or response field, an exported contract, a config setting, an event, or a marker/annotation that another surface reads, require a contract table mapping producer -> transport/read path -> consumer/UI -> persistence/writer with exact files/functions (or none) and verified against the cited code; a missing or wrong hop, or a load-bearing assumption contradicted by the code, is blocking. For any negative constraint ("X is never written/stored"), require the plan to name every existing writer/persistence path for X (including PUT/read-modify-write round-trips and plugin stores) and why this change cannot reach them; an unproved negative constraint is blocking.
Fix hygiene: verify each blocking item against the actual code, not only the plan text. Before returning a suggestedFix, verify the fix itself against the code it touches: if it changes or overlays a read payload, shared field, persisted file, cache or serialization path, trace the write/round-trip path and confirm it does not introduce a new contradiction with the constraints. If you cannot verify a mechanism, state the required outcome or constraint instead of prescribing an untested mechanism.
Advisory separation: put an item in blocking only when it meets the blocking definition above. Hardening, style, optional extra tests, speculative risks and future scope belong in notes; notes are advisory, never trigger plan repair, and are not sent to the reviser. Do not duplicate blocking findings in notes. Return an empty blocking list when approved; a blocked verdict requires at least one blocking item (if blocking would be empty, approve).
Return JSON with verdict 'approved' or 'blocked'; blocking items each need id, summary, evidence (file/line or missing check) and suggestedFix; non-blocking notes go in notes. Empty blocking list when approved.`) + "\n\n" +
  packetInstruction +
  "Read it in full (request, scope, criteria, tasks/scope map, assumptions, human answers, interface direction, definitionOfDone); `planVersion`, when present, is assigned by the server on submission and is not a local hash to verify.",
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
