import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { GROOMED, MIN, world } from "../../helpers/tl-wake-world.ts";

const HOUR = 60 * MIN;
type World = ReturnType<typeof world>;

/** Floor 5 and six slots, no ready card; the backlog holds `cards`, in this order. */
function backlog(...cards: string[]): World {
  const w = world();
  w.ctx.config.tick = { ready_floor: 5 };
  const worker = w.ctx.config.machines?.w1;
  if (worker !== undefined) worker.slots = 6;
  for (const id of cards) w.fake.put(id, "Backlog", undefined, GROOMED);
  return w;
}

/** A ready-low message of the project that named `batch`, sent `ago` ms before now. */
function act(w: World, batch: string, ago: number, ready = 0): string {
  const attempt = crypto.randomUUID();
  w.ctx.store.appendEvent("tick.act", {
    key: "readylow:p",
    attempt,
    card: batch.split(",")[0] ?? "",
    session: null,
    action: "tlwake",
    at: w.ctx.life.clock.now() - ago,
    ready,
    batch,
  });
  return attempt;
}

const groomed = (w: World) =>
  w.told.map((t) => /Groom in this order: (.*?)\. Park/.exec(t.text)?.[1]);
const acts = (w: World) =>
  w.ctx.store.eventsWithKey("tick.act", "readylow:p").filter((e) => e.data.action === "tlwake");

describe("a ready-low message names a card once per text version", () => {
  test("a reordered batch of named cards sends nothing and lists them as waiting", async () => {
    // The tracker lists A-1 before B-2; the earlier message named them in the other order.
    const w = backlog("B-2", "A-1");
    act(w, "B-2,A-1", HOUR);
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toHaveLength(0);
    expect(acts(w)).toHaveLength(1);
    const last = w.ctx.store.eventsWithKey("readylow.disposition", "readylow-disposition:p").at(-1);
    const cards = z
      .array(z.object({ card: z.string(), disposition: z.string(), reason: z.string() }))
      .parse(last?.data.cards);
    expect(cards.map((c) => [c.card, c.disposition, c.reason]).sort()).toEqual([
      ["A-1", "waiting", "named to the lead within 24 hours"],
      ["B-2", "waiting", "named to the lead within 24 hours"],
    ]);
  });

  test("a new candidate is named alone, and its act holds only it", async () => {
    const w = backlog("A-1", "C-3");
    act(w, "A-1,B-2", HOUR);
    await wakeReadyLow(w.ctx, "p");
    expect(groomed(w)).toEqual(["C-3"]);
    expect(acts(w).at(-1)?.data.batch).toBe("C-3");
  });

  test("an edit of the card text after the act names it again", async () => {
    const w = backlog("A-1");
    act(w, "A-1,B-2", HOUR);
    w.ctx.store.appendEvent("card.text-rev", { card: "A-1", hash: "h", rev: 2 });
    await wakeReadyLow(w.ctx, "p");
    expect(groomed(w)).toEqual(["A-1"]);
  });

  test("an act older than 24 hours does not count", async () => {
    const w = backlog("A-1");
    // The ready count dropped since the act, so the same-batch hold does not apply.
    act(w, "A-1", 25 * HOUR, 1);
    await wakeReadyLow(w.ctx, "p");
    expect(groomed(w)).toEqual(["A-1"]);
  });

  test("an act whose tell failed does not count", async () => {
    const w = backlog("A-1");
    const attempt = act(w, "A-1", HOUR);
    w.ctx.store.appendEvent("tlwake.failed", { key: "readylow:p", attempt });
    await wakeReadyLow(w.ctx, "p");
    expect(groomed(w)).toEqual(["A-1"]);
  });

  test("a named card does not take a place of the shortfall", async () => {
    const w = backlog("A-1", "C-3");
    w.ctx.config.tick = { ready_floor: 1 };
    act(w, "A-1", HOUR);
    await wakeReadyLow(w.ctx, "p");
    expect(groomed(w)).toEqual(["C-3"]);
  });

  test("a card of an older act counts, not only the latest act", async () => {
    const w = backlog("A-1", "C-3");
    act(w, "A-1", 2 * HOUR);
    act(w, "B-2", HOUR);
    await wakeReadyLow(w.ctx, "p");
    expect(groomed(w)).toEqual(["C-3"]);
  });
});
