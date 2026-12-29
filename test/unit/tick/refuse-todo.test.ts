import { describe, expect, test } from "bun:test";
import { listCards, openConnection } from "../../../src/trackers/cards.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";

const GOOD =
  "## Goal\n\nMake it work.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
const NO_CRITERIA = "## Goal\n\nMake it work.\n";
const MALFORMED = "## Goal\n\nMake it work.\n\n## Acceptance criteria\n\nC1 | assert: it works\n";

/** The rig loads at run time, so this file loads on a base commit that has no rig and fails there on the assertion. */
async function rig(other = false) {
  const loaded = await import("../../helpers/refuse-todo-rig.ts").catch(() => null);
  expect(loaded).not.toBeNull();
  if (loaded === null) throw new Error("the rig is missing");
  return loaded.refuseRig(other);
}

describe("refuse todo", () => {
  test("refused cards go to Backlog with one comment and no blocker each", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    r.put("A-2", MALFORMED, true);
    r.put("A-3", GOOD, false);
    await r.pass();
    expect(r.ready()).toEqual([]);
    expect(r.comments()).toHaveLength(3);
    for (const id of ["A-1", "A-2", "A-3"]) {
      expect(r.store.cardStage(r.key(id))).toBe("backlog");
      expect(r.blockers(id)).toHaveLength(0);
      const why = r.why(id);
      expect(why).not.toBeNull();
      const said = r.comments().find((c) => c.op === "comment" && c.id === id);
      expect(said?.op === "comment" ? said.body : "").toContain(why?.detail ?? "<none>");
    }
  });

  test("an admissible card, a parked card and a card with a live Engineer stay", async () => {
    const r = await rig();
    r.put("A-1", GOOD, true);
    r.put("A-2", NO_CRITERIA, true);
    r.put("A-3", NO_CRITERIA, true);
    r.store.appendEvent("card.parked", { card: r.key("A-2"), project: "p", by: "operator" });
    r.store.insertSession({
      session_id: "s-live",
      name: "eng:A-3",
      role: "engineer",
      card_id: r.key("A-3"),
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    await r.pass();
    expect(r.ready().sort()).toEqual(["A-1", "A-2", "A-3"]);
    expect(r.comments()).toHaveLength(0);
    expect(r.store.listBlockers({ all: true })).toHaveLength(0);
  });

  test("a card at Done is not touched", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    r.store.setCardStage(r.key("A-1"), "todo", "done", "seed", { connection: "c" });
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("done");
    expect(r.comments()).toHaveLength(0);
  });

  test("a second pass writes nothing more; a failed move writes nothing until it works", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    r.put("A-2", NO_CRITERIA, true);
    r.fake.failOps.add("setState");
    await r.pass();
    expect(r.comments()).toHaveLength(0);
    expect(r.store.listBlockers({ all: true })).toHaveLength(0);
    r.fake.failOps.delete("setState");
    await r.pass();
    await r.pass();
    expect(r.comments()).toHaveLength(2);
    expect(r.store.listBlockers({ all: true })).toHaveLength(0);
  });

  test("a fixed card moved to Todo again stays in Todo", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    await r.pass();
    expect(r.ready()).toEqual([]);
    r.put("A-1", GOOD, true);
    r.store.setCardStage(r.key("A-1"), "backlog", "todo", "operator", { connection: "c" });
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("todo");
    expect(r.ready()).toEqual(["A-1"]);
    expect(r.blockers("A-1")).toHaveLength(0);
  });

  test("a comment that failed to post is sent on a later pass, once", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    r.fake.failOps.add("comment");
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("backlog");
    expect(r.blockers("A-1")).toHaveLength(0);
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(0);
    r.fake.failOps.delete("comment");
    const failed = r.comments().length;
    await r.pass();
    await r.pass();
    expect(r.comments()).toHaveLength(failed + 1);
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(1);
  });

  test("a project of another connection with the same team prefix does not hide the card", async () => {
    const r = await rig(true);
    r.put("A-1", NO_CRITERIA, true);
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("backlog");
    expect(r.ready()).toEqual([]);
  });

  test("a card sent back again gets a new comment and still no blocker", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    await r.pass();
    r.store.setCardStage(r.key("A-1"), "backlog", "todo", "operator", { connection: "c" });
    r.store.observeCardStage(r.key("A-1"), "todo");
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("backlog");
    expect(r.blockers("A-1")).toHaveLength(0);
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(2);
  });

  test("an open blocker of the same cause that another path opened is closed with its fact", async () => {
    const r = await rig();
    r.put("A-1", GOOD, false);
    const why = r.why("A-1");
    expect(why).not.toBeNull();
    r.store.openBlocker({
      card: r.key("A-1"),
      project: "p",
      cause: why?.cause ?? "",
      detail: "from another path",
      remedy_kind: "config",
      remedy: "devd review spec",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      stage: "todo",
      fixture: false,
      kind: "card",
      holder: "em",
    });
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("backlog");
    const b = r.blockers("A-1");
    expect(b).toHaveLength(1);
    expect(b[0]?.state).toBe("closed");
    expect(b[0]?.closing_fact).toBe("card is not startable work");
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(1);
  });

  test("a card outside the scope is left in Todo with no write and no listing", async () => {
    const r = await rig();
    r.scoped({ projects: ["P"] });
    r.put("A-1", NO_CRITERIA, true, { project: "other" });
    r.put("A-2", NO_CRITERIA, true);
    const { factory } = fakeFactory({ c: r.fake });
    const open = openConnection(r.config, "p", { K: "k" }, factory);
    if (!open.ok) throw new Error("no connection");
    const cache = { store: r.store, clock: r.clock };
    const listed = await listCards(cache, open.value, true);
    expect(listed.ok && listed.value.map((c) => c.id)).toEqual(["A-2"]);
    expect(r.ready()).toEqual(["A-2"]);
    expect(r.store.listCardStages().map((c) => c.card)).not.toContain("A-1");
    await r.pass();
    expect(r.store.cardStage(r.key("A-2"))).toBe("backlog");
    expect(r.store.cardStage(r.key("A-1"))).toBe("todo");
    const writes = r.fake.calls.filter((c) => "id" in c && c.id === "A-1" && c.op !== "card");
    expect(writes).toEqual([]);
    expect(r.blockers("A-1")).toHaveLength(0);
    expect(r.blockers("A-2")).toHaveLength(0);
    expect(r.store.eventsOfKind("blocker.opened")).toEqual([]);
    expect(r.ready()).toEqual([]);
  });

  test("with owns unset no card is picked up or moved, and each is still read", async () => {
    const r = await rig();
    r.scoped({ projects: ["P"] });
    const project = r.config.projects?.p;
    if (project === undefined) throw new Error("no project p");
    project.owns = undefined;
    r.store.useScope(r.config);
    r.put("A-1", NO_CRITERIA, true);
    expect(r.ready()).toEqual([]);
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("todo");
    expect(r.fake.calls.filter((c) => c.op !== "card")).toEqual([]);
  });
});
