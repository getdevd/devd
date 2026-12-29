import { describe, expect, test } from "bun:test";

const NO_CRITERIA = "## Goal\n\nMake it work.\n";

/** The rig loads at run time, so this file loads on a base commit that has no rig. */
async function rig() {
  const loaded = await import("../../helpers/refuse-todo-rig.ts").catch(() => null);
  expect(loaded).not.toBeNull();
  if (loaded === null) throw new Error("the rig is missing");
  const r = await loaded.refuseRig();
  r.put("A-1", NO_CRITERIA, true);
  const sendBack = () => {
    r.store.setCardStage(r.key("A-1"), "backlog", "todo", "operator", { connection: "c" });
    r.store.observeCardStage(r.key("A-1"), "todo");
  };
  return { ...r, sendBack };
}

describe("refuse todo comments once for each send-back", () => {
  test("the first refusal gives one comment, one owed event and one commented event", async () => {
    const r = await rig();
    await r.pass();
    expect(r.comments()).toHaveLength(1);
    expect(r.store.eventsOfKind("card.comment-owed")).toHaveLength(1);
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(1);
    await r.pass();
    expect(r.comments()).toHaveLength(1);
  });

  test("a second send-back gets its own comment", async () => {
    const r = await rig();
    await r.pass();
    r.sendBack();
    await r.pass();
    expect(r.store.cardStage(r.key("A-1"))).toBe("backlog");
    expect(r.comments()).toHaveLength(2);
    expect(r.store.eventsOfKind("card.comment-owed")).toHaveLength(2);
    expect(r.blockers("A-1")).toHaveLength(0);
  });

  test("a failed post is retried once, then no more", async () => {
    const r = await rig();
    r.fake.failOps.add("comment");
    await r.pass();
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(0);
    r.fake.failOps.delete("comment");
    await r.pass();
    const calls = r.comments().length;
    await r.pass();
    expect(r.store.eventsOfKind("card.commented")).toHaveLength(1);
    expect(r.store.eventsOfKind("card.comment-owed")).toHaveLength(1);
    expect(r.comments()).toHaveLength(calls);
  });
});
