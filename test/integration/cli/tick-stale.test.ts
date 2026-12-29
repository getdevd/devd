import { describe, expect, test } from "bun:test";
import { CardId } from "../../../src/core/ids.ts";
import { recordPark, recordUnpark } from "../../../src/tick/park.ts";
import { at, stale, told } from "../../helpers/tick-stale-world.ts";

describe("devd tick, stale started cards", () => {
  const cases: [string, (w: Awaited<ReturnType<typeof stale>>) => void][] = [
    ["a running row", (w) => void w.seed("A-1", "running")],
    [
      "a waiting-in-hook row",
      (w) => {
        const id = w.seed("A-1", "waiting-in-hook");
        expect(w.db((s) => s.getSession(id)?.status)).toBe("waiting-in-hook");
      },
    ],
    [
      "a landing",
      (w) =>
        w.db((s) =>
          s.recordMerge({
            card_id: CardId.parse("A-1"),
            repo: "r",
            merge_time: 5,
            card_class: "1-3",
          }),
        ),
    ],
    ["a card.done event", (w) => w.db((s) => void s.appendEvent("card.done", { card: "A-1" }))],
    ["a blocked exit", (w) => void w.seed("A-1", "gone", "p", 5_000, "blocked")],
    ["a null exit reason", (w) => void w.seed("A-1", "gone", "p", 5_000, null)],
    [
      "a park",
      (w) =>
        w.db(
          (s) =>
            void recordPark(s, {
              card: "A-1",
              project: "p",
              reason: "run elsewhere",
              by: "em",
              until: null,
            }),
        ),
    ],
    ["the ready state", (w) => w.fake.put("A-1", "Todo")],
    ["the done state", (w) => w.fake.put("A-1", "Done")],
  ];
  test("a park of another project does not stop the notice; an unpark brings it back", async () => {
    const w = await stale();
    const park = (project: string) =>
      w.db((s) => void recordPark(s, { card: "A-1", project, reason: "x", by: "em", until: null }));
    park("q");
    at(w, 6.2);
    await w.tick();
    expect(told(w)).toHaveLength(1);
    const v = await stale();
    v.db(
      (s) => void recordPark(s, { card: "A-1", project: "p", reason: "x", by: "em", until: null }),
    );
    at(v, 6.2);
    await v.tick();
    expect(told(v)).toEqual([]);
    v.db((s) => void recordUnpark(s, "A-1", "p", "em"));
    await v.tick();
    at(v, 12.5);
    await v.tick();
    expect(told(v)).toHaveLength(1);
  });

  for (const [name, change] of cases) {
    test(`${name} means no notice`, async () => {
      const w = await stale();
      at(w, 6.2);
      change(w);
      await w.tick();
      expect(told(w)).toEqual([]);
    });
  }
});
