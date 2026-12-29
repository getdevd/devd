import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { LinearId } from "../../../src/core/ids.ts";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { GROOMED, world } from "../../helpers/tl-wake-world.ts";

type World = ReturnType<typeof world>;

/** The worker has `slots` slots, all running an Engineer; `ready` cards are ready. */
function full(slots: number, ready: number, floor: number): World {
  const w = world();
  w.config.tick = { ready_floor: floor };
  const worker = w.config.machines?.w1;
  if (worker !== undefined) worker.slots = slots;
  for (let n = 0; n < slots; n++) w.engineer(`E-${n}`, "running");
  for (let n = 1; n <= ready; n++) w.fake.put(`R-${n}`, "Todo");
  return w;
}

const dispositions = (w: World) =>
  w.store.eventsWithKey("readylow.disposition", "readylow-disposition:p").map((e) => e.data);

describe("ready-low shortfall batch", () => {
  for (const slots of [6, 10]) {
    test(`${slots} full slots, target 3, one ready: names each candidate once`, async () => {
      const w = full(slots, 1, 3);
      for (const id of ["B-1", "B-2", "B-3", "B-4"]) w.fake.put(id, "Backlog", undefined, GROOMED);
      await wakeReadyLow(w.ctx, "p");
      expect(w.told).toHaveLength(1);
      expect(w.told[0]?.text).toContain("Groom in this order: B-1, B-2. Park");
      await wakeReadyLow(w.ctx, "p");
      expect(w.told).toHaveLength(1);
      // The ready count is the state: time does not make a second message.
      w.clock.advance(31 * 60_000);
      await wakeReadyLow(w.ctx, "p");
      expect(w.told).toHaveLength(1);
      w.clock.advance(31 * 60_000);
      await wakeReadyLow(w.ctx, "p");
      expect(w.told).toHaveLength(1);
    });
  }

  test("the batch is also limited by the configured slots", async () => {
    const w = full(1, 0, 5);
    for (const id of ["B-1", "B-2", "B-3"]) w.fake.put(id, "Backlog", undefined, GROOMED);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.text).toContain("Groom in this order: B-1. Park");
  });

  test("slots that cannot serve the project add no capacity", async () => {
    const w = full(6, 0, 3);
    w.fake.put("B-1", "Backlog", undefined, GROOMED);
    const worker = w.config.machines?.w1;
    if (worker !== undefined) {
      worker.repos = { other: ["/o"] };
      // Without an ssh user, no clone of the project can be named for a slot.
      delete worker.ssh;
    }
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(0);
  });

  test("a target already covered sends no batch, even when a card moves to In Review", async () => {
    const w = full(6, 3, 3);
    w.fake.put("B-1", "Backlog", undefined, GROOMED);
    w.fake.put("E-0", "In Review");
    await wakeReadyLow(w.ctx, "p");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(0);
  });

  test("an empty backlog records its reason once and sends nothing", async () => {
    const w = full(6, 0, 3);
    await wakeReadyLow(w.ctx, "p");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(0);
    const rows = dispositions(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reason).toBe("no candidate: the backlog is empty");
  });

  test("a hold, a blocker and a failed spec are recorded and never named", async () => {
    const w = full(6, 0, 3);
    w.fake.put("H-1", "Backlog", "held", "text\n\n## Hold\nwait");
    w.fake.put("D-1", "Backlog", "dep", GROOMED, {
      blockedBy: [{ id: LinearId.parse("X-1"), done: false }],
    });
    w.fake.put("F-1", "Backlog", "failed", "the text");
    w.store.addSpecReview({
      card_id: "F-1",
      round: 1,
      verdict: "FAIL",
      reply: "",
      draft_sha256: createHash("sha256").update("the text").digest("hex"),
      draft: null,
    });
    seedSpecState(w.store, "F-1", "FAIL", "the text", "failed");
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(0);
    expect(dispositions(w)).toHaveLength(1);
    const cards = JSON.stringify(dispositions(w)[0]?.cards);
    expect(cards).toContain('"card":"H-1","disposition":"waiting","reason":"owner hold');
    expect(cards).toContain('"card":"D-1","disposition":"waiting","reason":"dependency');
    expect(cards).toContain('"card":"F-1","disposition":"refused","reason":"failed spec');
    expect(dispositions(w)[0]?.reason).toBe("no candidate: every backlog card waits or is refused");
  });

  test("a named card is recorded as waiting for the lead's review", async () => {
    const w = full(6, 2, 3);
    w.fake.put("B-1", "Backlog", undefined, GROOMED);
    await wakeReadyLow(w.ctx, "p");
    expect(dispositions(w)[0]?.cards).toEqual([
      {
        card: "B-1",
        disposition: "waiting",
        reason: "named to the lead: awaits spec review and promotion to ready",
      },
    ]);
  });
});
