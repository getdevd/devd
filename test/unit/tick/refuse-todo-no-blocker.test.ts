import { describe, expect, test } from "bun:test";

const NO_CRITERIA = "## Goal\n\nMake it work.\n";
const GOOD = "## Goal\n\nx\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";

/** The rig loads at run time, so this file loads on a base commit that has no rig and fails on the assertion. */
async function rig() {
  const loaded = await import("../../helpers/refuse-todo-rig.ts").catch(() => null);
  expect(loaded).not.toBeNull();
  if (loaded === null) throw new Error("the rig is missing");
  return loaded.refuseRig();
}

type Rig = Awaited<ReturnType<typeof rig>>;

const openAdmit = (r: Rig, id: string, cause: string) =>
  r.store.openBlocker({
    card: r.key(id),
    project: "p",
    cause,
    detail: "older detail",
    remedy_kind: "config",
    remedy: "change the config",
    recheck: JSON.stringify({ kind: "holder-answer" }),
    stage: "todo",
    fixture: false,
    kind: "card",
    holder: "tl:p",
  }).blocker;

const openOf = (r: Rig, id: string) => r.blockers(id).filter((b) => b.state !== "closed");

describe("refuse todo opens no blocker", () => {
  test("a refused Todo card goes to Backlog with one comment and no blocker", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("backlog");
    expect(r.blockers("A-1")).toHaveLength(0);
    expect(r.comments()).toHaveLength(1);
    await r.pass();
    expect(r.comments()).toHaveLength(1);
  });

  test("a failed comment is sent on a later pass", async () => {
    const r = await rig();
    r.put("A-1", NO_CRITERIA, true);
    r.fake.failOps.add("comment");
    await r.pass();
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(0);
    r.fake.failOps.delete("comment");
    await r.pass();
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(1);
    await r.pass();
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(1);
    expect(r.blockers("A-1")).toHaveLength(0);
  });

  for (const cause of ["admit.no-spec-pass", "admit.card-gap"]) {
    test(`an open ${cause} blocker of a Backlog card is closed`, async () => {
      const r = await rig();
      r.put("A-1", GOOD, true);
      r.store.setCardStage(r.key("A-1"), "todo", "backlog", "operator", { connection: "c" });
      const b = openAdmit(r, "A-1", cause);
      await r.pass();
      expect(openOf(r, "A-1")).toHaveLength(0);
      const closed = r.store.getBlocker(b.id);
      expect(closed?.state).toBe("closed");
    });

    test(`an open ${cause} blocker of a parked card is closed`, async () => {
      const r = await rig();
      r.put("A-1", NO_CRITERIA, true);
      r.store.appendEvent("card.parked", { card: r.key("A-1"), project: "p", reason: "wait" });
      openAdmit(r, "A-1", cause);
      await r.pass();
      expect(openOf(r, "A-1")).toHaveLength(0);
    });
  }

  test("a parked card with a ready text closes its admit blocker with the same fact", async () => {
    const r = await rig();
    r.put("A-1", GOOD, true);
    r.store.appendEvent("card.parked", { card: r.key("A-1"), project: "p", reason: "wait" });
    openAdmit(r, "A-1", "admit.no-spec-pass");
    await r.pass();
    const b = r.blockers("A-1");
    expect(b).toHaveLength(1);
    expect(b[0]?.state).toBe("closed");
    expect(b[0]?.closing_fact).toBe("card is not startable work");
  });

  test("a ready Todo card stays in Todo and its other blocker stays open", async () => {
    const r = await rig();
    r.put("A-1", GOOD, true);
    const other = r.store.openBlocker({
      card: r.key("A-1"),
      project: "p",
      cause: "ci.red",
      detail: "d",
      remedy_kind: "config",
      remedy: "fix",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      stage: "todo",
      fixture: false,
      kind: "card",
      holder: "tl:p",
    }).blocker;
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("todo");
    expect(r.store.getBlocker(other.id)?.state).not.toBe("closed");
    expect(r.comments()).toHaveLength(0);
  });
});
