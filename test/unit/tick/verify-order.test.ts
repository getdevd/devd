/** With one free HQ verifier slot, the landing that starts is chosen by start order, then wait, then id. */
import { describe, expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-progress", name: "In Progress", type: "started" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];
const MIN = 60_000;

/** A world whose tracker holds the cards, and which lands them in the order given. */
function orderWorld(cards: Record<string, { priority?: number }>) {
  const w = world();
  const fake = new FakeTracker(STATES);
  Object.assign(w.ctx, { tracker: fakeFactory({ c: fake }).factory });
  const text = w.store.latestCardText("A-1");
  for (const [id, extra] of Object.entries(cards)) {
    fake.put(id, "In Review", `card ${id}`, "", extra);
    w.store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: text?.description ?? "",
      saved_at: 1,
    });
  }
  const land = (id: string, tick = true) => {
    const card = CardId.parse(id);
    const session = crypto.randomUUID();
    w.store.insertSession({
      session_id: session,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: session,
      cwd: "/r",
      status: "running",
      started_at: 1_000,
    });
    w.runner.status_.set(session, "running");
    w.store.recordMerge({
      card_id: card,
      repo: Object.values(w.ctx.config.projects ?? {})[0]?.repo ?? "",
      merge_time: 1,
      card_class: "1-3",
    });
    if (tick) w.clock.advance(MIN);
    w.store.appendEvent("card.landed", {
      card: id,
      connection: "c",
      seq: 1,
      commit: C1,
      repos: [],
    });
    w.store.recordLanding(card, C1);
  };
  const reopen = (id: string) => {
    w.clock.advance(MIN);
    w.store.appendEvent("verify.reopened", { card: id, reason: "r", by: "t" });
  };
  const first = async (): Promise<string | undefined> => {
    await w.run();
    const argv = w.spawned[0];
    return argv?.[argv.indexOf("--card") + 1];
  };
  return { w, fake, land, reopen, first };
}

describe("the landing a free verifier slot takes", () => {
  test("(a) the rank keys decide between two non-blocking landings", async () => {
    const t = orderWorld({ "A-1": { priority: 3 }, "A-2": { priority: 1 } });
    t.land("A-1");
    t.land("A-2");
    expect(await t.first()).toBe("A-2");
  });

  test("(b) equal rank: the older wait goes first, not the lower id", async () => {
    const t = orderWorld({ "A-2": {}, "A-9": {} });
    t.land("A-9");
    t.land("A-2");
    expect(await t.first()).toBe("A-9");
  });

  test("(c) a reopen restarts the wait of the older landing", async () => {
    const t = orderWorld({ "A-3": {}, "A-4": {} });
    t.land("A-3");
    t.land("A-4");
    t.reopen("A-3");
    expect(await t.first()).toBe("A-4");
  });

  test("(d) a blocker landing goes before an older non-blocker of equal rank", async () => {
    const t = orderWorld({ "A-5": {}, "A-6": {}, "A-7": {} });
    await t.fake.addBlocks(LinearId.parse("A-6"), LinearId.parse("A-7"));
    t.land("A-5");
    t.land("A-6");
    expect(await t.first()).toBe("A-6");
  });

  test("(e) equal rank and equal wait: the lower id goes first", async () => {
    const t = orderWorld({ "A-2": {}, "A-8": {} });
    t.land("A-8");
    t.land("A-2", false);
    expect(await t.first()).toBe("A-2");
  });

  test("(f) a started landing goes before a higher-priority card that is not started", async () => {
    const t = orderWorld({ "A-1": { priority: 1 }, "A-2": { priority: 4 } });
    t.fake.put("A-1", "Todo", "card A-1", "", { priority: 1 });
    t.land("A-1");
    t.land("A-2");
    expect(await t.first()).toBe("A-2");
  });

  test("a card that cannot be read is ordered as a non-blocker and does not stop the pass", async () => {
    const t = orderWorld({ "A-1": {} });
    t.land("A-2");
    t.land("A-1");
    expect(await t.first()).toBe("A-1");
  });
});
