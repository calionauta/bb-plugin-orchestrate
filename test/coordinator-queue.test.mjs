import test from "node:test";
import assert from "node:assert/strict";
import {
  COORDINATOR_CHECKIN_DEFAULT_MESSAGE,
  COORDINATOR_CHECKIN_MAX_MESSAGE,
  COORDINATOR_PROPOSAL_MAX_PENDING,
  addProposal,
  automationCreateArgs,
  automationDeleteArgs,
  automationIdFromCli,
  automationUpdateArgs,
  buildProposal,
  checkinPolicyFlags,
  coordinatorCheckinScript,
  normalizeCoordinatorPolicy,
  normalizeCheckins,
  normalizeCron,
  normalizeCheckinMessage,
  normalizeCheckinName,
  normalizeProposals,
  normalizeTimezone,
  openWorkDuplicate,
  proposalView,
  shellQuote,
} from "../lib/coordinator.ts";
import { intakeSpec } from "../lib/intake.ts";

test("proposals normalize, dedupe while pending, keep decided history and cap pending", () => {
  const now = 1_800_000_000_000;
  const first = addProposal(
    {},
    { projectId: "p1", threadId: "th_1", kind: "goal", objective: "Ship CLI", doneWhen: "exit 0", now },
  );
  assert.equal(first.created, true);
  assert.equal(first.store.p1.length, 1);
  assert.equal(first.proposal.threadId, "th_1");
  assert.equal(proposalView(first.proposal).doneWhen, "exit 0");

  const duplicate = addProposal(first.store, {
    projectId: "p1",
    threadId: "th_2",
    kind: "goal",
    objective: "  Ship   CLI ",
    doneWhen: "exit 0",
    now: now + 1000,
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.proposal.id, first.proposal.id);
  assert.equal(duplicate.store, first.store, "duplicate leaves the store untouched");

  const card = addProposal(first.store, {
    projectId: "p1",
    threadId: "th_1",
    kind: "card",
    text: "Login broken on Safari",
    title: "Safari login",
    taskKind: "bug",
    now: now + 2000,
  });
  assert.equal(card.created, true);
  assert.equal(card.proposal.kind, "card");
  assert.equal(card.proposal.taskKind, "bug");
  const sameCard = addProposal(card.store, {
    projectId: "p1",
    threadId: null,
    kind: "card",
    text: "Login broken on Safari",
    taskKind: "Bug",
    now: now + 3000,
  });
  assert.equal(sameCard.created, false, "same text dedupes even with different thread");
  assert.equal(sameCard.proposal.id, card.proposal.id);

  const dismissed = {
    ...card.store,
    p1: card.store.p1.map((item) =>
      item.id === card.proposal.id ? { ...item, status: "dismissed" } : item,
    ),
  };
  const refiled = addProposal(dismissed, {
    projectId: "p1",
    threadId: "th_1",
    kind: "card",
    text: "Login broken on Safari",
    now: now + 4000,
  });
  assert.equal(refiled.created, true, "dismissed proposals do not block a new filing");
  assert.notEqual(refiled.proposal.id, card.proposal.id);

  const normalized = normalizeProposals({
    p1: [
      null,
      { ...first.proposal, objective: "kept", status: "pending" },
      { ...first.proposal, status: "bogus" },
      { ...first.proposal, kind: "card", objective: undefined, text: "card text" },
    ],
    p2: "bad",
  });
  assert.deepEqual(Object.keys(normalized), ["p1"]);
  assert.equal(normalized.p1.length, 2);
  assert.equal(normalized.p1[1].text, "card text");
  assert.deepEqual(normalizeProposals("nope"), {});
});

test("pending proposal limit rejects more until the human decides", () => {
  let store = {};
  for (let i = 0; i < COORDINATOR_PROPOSAL_MAX_PENDING; i += 1) {
    store = addProposal(store, {
      projectId: "p1",
      threadId: null,
      kind: "card",
      text: `Feedback item ${i}`,
    }).store;
  }
  assert.throws(
    () => addProposal(store, { projectId: "p1", threadId: null, kind: "card", text: "One more" }),
    /Too many pending coordinator proposals/,
  );
  assert.throws(
    () => buildProposal({ projectId: "p1", threadId: null, kind: "goal", objective: "x" }),
    /at least 3 characters/,
  );
});

test("check-in helpers validate input, quote the script and build automation CLI args", () => {
  assert.equal(normalizeCron(" 0  9 * * 1-5 "), "0 9 * * 1-5");
  assert.throws(() => normalizeCron("0 9 * *"), /5 fields/);
  assert.throws(() => normalizeCron("x".repeat(101)), /1\.\.100/);
  assert.equal(normalizeTimezone("Europe/Lisbon"), "Europe/Lisbon");
  assert.throws(() => normalizeTimezone("Mars/Olympus"), /Unknown timezone/);
  assert.equal(normalizeCheckinMessage(undefined), COORDINATOR_CHECKIN_DEFAULT_MESSAGE);
  assert.equal(normalizeCheckinMessage("  Daily   check  "), "Daily   check");
  assert.equal(normalizeCheckinMessage("Line one\r\nLine two"), "Line one\nLine two");
  assert.equal(
    normalizeCheckinMessage("x".repeat(COORDINATOR_CHECKIN_MAX_MESSAGE)).length,
    COORDINATOR_CHECKIN_MAX_MESSAGE,
  );
  assert.throws(
    () => normalizeCheckinMessage("x".repeat(COORDINATOR_CHECKIN_MAX_MESSAGE + 1)),
    /too long/,
  );

  assert.equal(shellQuote("it's ok"), "'it'\\''s ok'");
  const noPolicy = { autoCreateGoals: false, autoApprovePlan: false, autonomy: "auto" };
  const script = coordinatorCheckinScript("proj_a", "Check it's fine", noPolicy);
  assert.equal(script, "bb orchestrate coordinator --project 'proj_a' --message 'Check it'\\''s fine'");
  assert.equal(
    coordinatorCheckinScript("proj_a", "Nightly", {
      autoCreateGoals: true,
      autoApprovePlan: true,
      autonomy: "supervised",
    }),
    "bb orchestrate coordinator --project 'proj_a' --message 'Nightly' --autoCreateGoals --autoApprovePlan --autonomy supervised",
  );
  assert.throws(
    () => coordinatorCheckinScript("proj_a", "x", { autoCreateGoals: false, autoApprovePlan: true, autonomy: "auto" }),
    /requires autoCreateGoals/,
  );

  const args = automationCreateArgs({
    projectId: "proj_a",
    name: "Coordinator check-in",
    cron: "0 9 * * *",
    timezone: "Europe/Lisbon",
    message: "Morning check-in",
    policy: noPolicy,
  });
  assert.deepEqual(args.slice(0, 6), ["automation", "create", "--project", "proj_a", "--name", "Coordinator check-in"]);
  assert.ok(args.includes("--timezone"));
  assert.ok(args.includes("Europe/Lisbon"));
  assert.equal(args[args.indexOf("--script") + 1], coordinatorCheckinScript("proj_a", "Morning check-in", noPolicy));
  assert.equal(args[args.indexOf("--interpreter") + 1], "bash");
  assert.equal(args.at(-1), "--json");
  assert.deepEqual(automationDeleteArgs("proj_a", "auto_1"), [
    "automation",
    "delete",
    "auto_1",
    "--project",
    "proj_a",
    "--yes",
    "--json",
  ]);
  const update = automationUpdateArgs({
    projectId: "proj_a",
    automationId: "auto_1",
    name: "Weekly review",
    cron: "0 9 * * 1",
    timezone: "UTC",
    message: "Weekly review",
    policy: noPolicy,
  });
  assert.deepEqual(update.slice(0, 6), ["automation", "update", "auto_1", "--project", "proj_a", "--name"]);
  assert.equal(update[update.indexOf("--cron") + 1], "0 9 * * 1");
  assert.equal(update[update.indexOf("--script") + 1], coordinatorCheckinScript("proj_a", "Weekly review", noPolicy));

  assert.equal(automationIdFromCli({ ok: true, automation: { id: "auto_1", name: "x" } }), "auto_1");
  assert.equal(automationIdFromCli({ data: { id: "auto_2" }, id: "wrong" }), "auto_2");
  assert.equal(automationIdFromCli({ result: { automationId: "auto_3" } }), "auto_3");
  assert.equal(automationIdFromCli({ ok: true }), null);
  assert.equal(automationIdFromCli("text"), null);

  const checkins = normalizeCheckins({
    p1: [
      { automationId: "auto_1", name: "Coordinator check-in", cron: "0 9 * * *", timezone: "UTC", message: "Daily", createdAt: 1, ...noPolicy },
      { automationId: "auto_2", name: "Weekly", cron: "0 9 * * 1", timezone: "UTC", message: "Weekly review", createdAt: 2, autoCreateGoals: true, autoApprovePlan: false, autonomy: "supervised" },
      { automationId: "auto_3", cron: "0 9 * * 2", timezone: "UTC", createdAt: 3, ...noPolicy },
      { automationId: "", name: "Bad", cron: "0 9 * * *", timezone: "UTC", message: "x", createdAt: 1, ...noPolicy },
      { automationId: "auto_4", name: "No policy", cron: "0 9 * * *", timezone: "UTC", message: "x", createdAt: 1 },
    ],
    p3: "bad",
  });
  assert.deepEqual(Object.keys(checkins), ["p1"]);
  assert.equal(checkins.p1.length, 2);
  assert.equal(checkins.p1[0].automationId, "auto_1");
  assert.equal(checkins.p1[1].name, "Weekly");
  assert.equal(checkins.p1[1].autoCreateGoals, true);
  assert.equal(checkins.p1[1].autonomy, "supervised");
  const multi = normalizeCheckins({
    p4: [{ automationId: "a4", name: "Multi", cron: "0 9 * * *", timezone: "UTC", message: "Line one\nLine two", createdAt: 1, ...noPolicy }],
  });
  assert.equal(multi.p4[0].message, "Line one\nLine two");

  assert.equal(normalizeCheckinName("", []), "Coordinator check-in");
  assert.equal(
    normalizeCheckinName("", [{ ...checkins.p1[0] }]),
    "Coordinator check-in 2",
  );
  assert.equal(
    normalizeCheckinName("", [
      { ...checkins.p1[0], automationId: "a", name: "Coordinator check-in" },
      { ...checkins.p1[0], automationId: "b", name: "Coordinator check-in 2" },
    ]),
    "Coordinator check-in 3",
  );
  assert.equal(
    normalizeCheckinName("", [{ ...checkins.p1[0], name: "Coordinator check-in" }], "auto_1"),
    "Coordinator check-in",
    "editing keeps a blank name on the default it already owns",
  );
  assert.throws(() => normalizeCheckinName("x".repeat(121), []), /too long/);
});

test("card proposals carry Kanvas deps: normalized, deduped, in the fingerprint and the view", () => {
  const now = 1_800_000_000_000;
  const base = { projectId: "p1", threadId: null, kind: "card", text: "Fix leftover review items", now };
  const withDeps = addProposal({}, { ...base, deps: [" ddc-08 ", "DDC-08", "ddc-07"] });
  assert.equal(withDeps.created, true);
  assert.deepEqual(withDeps.proposal.deps, ["DDC-08", "DDC-07"]);
  assert.deepEqual(proposalView(withDeps.proposal).deps, ["DDC-08", "DDC-07"]);

  const plain = addProposal(withDeps.store, { ...base, now: now + 1 });
  assert.equal(plain.created, true, "same text with different deps is not a duplicate");
  assert.equal(proposalView(plain.proposal).deps, null);

  const same = addProposal(plain.store, { ...base, deps: ["DDC-07", "DDC-08"], now: now + 2 });
  assert.equal(same.created, false);
  assert.equal(same.proposal.id, withDeps.proposal.id, "dep order does not matter for dedupe");

  assert.throws(() => buildProposal({ ...base, deps: ["not a card id"] }), /not a Kanvas card id/);
  assert.throws(
    () => buildProposal({ projectId: "p1", threadId: null, kind: "goal", objective: "Ship", deps: ["DDC-08"] }),
    /only apply to kind "card"/,
  );

  const restored = normalizeProposals({ p1: [{ ...withDeps.proposal, deps: ["DDC-08", "DDC-07"] }] });
  assert.deepEqual(restored.p1[0].deps, ["DDC-08", "DDC-07"]);
  const badDeps = normalizeProposals({ p1: [{ ...withDeps.proposal, deps: ["oops"] }] });
  assert.equal(badDeps.p1[0].deps, undefined, "malformed stored deps are dropped, the proposal is kept");
});

test("openWorkDuplicate matches open cards by marker/title and unfinished Goals by objective", () => {
  const cardProposal = { kind: "card", title: "Fix crash", text: "Fix crash on empty board" };
  const spec = intakeSpec({ text: cardProposal.text, title: cardProposal.title });
  const tasks = [
    { id: "KA-01", title: "Other title", desc: `${spec.marker}\nbody`, state: "todo" },
    { id: "KA-02", title: "Fix crash", desc: "no marker", state: "doing" },
    { id: "KA-03", title: "Fix crash", desc: spec.marker, state: "done" },
  ];
  assert.deepEqual(openWorkDuplicate(cardProposal, { tasks }), {
    kind: "card",
    id: "KA-01",
    title: "Other title",
    state: "todo",
  });
  assert.equal(openWorkDuplicate(cardProposal, { tasks: [tasks[2]] }), null, "done cards release the text");
  assert.equal(
    openWorkDuplicate({ kind: "card", title: "Different", text: "Other text" }, { tasks: [tasks[1]] }),
    null,
  );
  const goalProposal = { kind: "goal", title: "Ship approvals", objective: "Ship approvals smoothly" };
  const goals = [
    { id: "g1", objective: "Ship approvals smoothly", status: "running" },
    { id: "g2", objective: "Unrelated", status: "running" },
  ];
  assert.deepEqual(openWorkDuplicate(goalProposal, { goals }), {
    kind: "goal",
    id: "g1",
    title: "Ship approvals smoothly",
    state: "running",
  });
  assert.equal(openWorkDuplicate(goalProposal, { goals: [{ ...goals[0], status: "complete" }] }), null);
  assert.equal(openWorkDuplicate(goalProposal, { goals: [goals[1]] }), null);
});

test("check-in policy supports card auto-create, card auto-start and fresh run threads", () => {
  const legacy = { autoCreateGoals: false, autoApprovePlan: false, autonomy: "auto" };
  assert.deepEqual(normalizeCoordinatorPolicy(legacy), {
    autoCreateGoals: false,
    autoCreateCards: false,
    autoStartCards: false,
    autoApprovePlan: false,
    autonomy: "auto",
  });
  assert.deepEqual(checkinPolicyFlags(legacy), []);
  assert.deepEqual(
    checkinPolicyFlags({ ...legacy, autoCreateCards: true, autoStartCards: true }),
    ["--autoCreateCards", "--autoStartCards"],
  );
  assert.equal(
    coordinatorCheckinScript("p1", "Nightly", { ...legacy, autoCreateCards: true }, true),
    "bb orchestrate coordinator --project 'p1' --message 'Nightly' --autoCreateCards --freshThread",
  );
  assert.throws(
    () => normalizeCoordinatorPolicy({ ...legacy, autoStartCards: true }),
    /requires autoCreateCards/,
  );
  const checkins = normalizeCheckins({
    p1: [
      { automationId: "a1", name: "Legacy", cron: "0 9 * * *", timezone: "UTC", message: "Check", createdAt: 1, ...legacy },
      {
        automationId: "a2",
        name: "Cards",
        cron: "0 9 * * *",
        timezone: "UTC",
        message: "Check",
        createdAt: 2,
        ...legacy,
        autoCreateCards: true,
        autoStartCards: true,
        freshThread: true,
      },
    ],
  });
  assert.equal(checkins.p1[0].autoCreateCards, false);
  assert.equal(checkins.p1[0].freshThread, false);
  assert.equal(checkins.p1[1].autoCreateCards, true);
  assert.equal(checkins.p1[1].autoStartCards, true);
  assert.equal(checkins.p1[1].freshThread, true);
});
