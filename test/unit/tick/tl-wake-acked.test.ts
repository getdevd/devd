/**
 * A recently created slot wake that the current TL session acked suppresses the same card and
 * kind: the next eligible card is named instead. An unacked wake, a new TL session, another
 * kind, or a tell that printed no message id leaves the repeat as it was.
 */
import { describe, expect, test } from "bun:test";
import { connectionOf } from "../../../src/tick/finish.ts";
import { candidates } from "../../../src/tick/tl-wake.ts";
import { M1, MIN, world } from "../../helpers/tl-wake-world.ts";

describe("an acked slot wake", () => {
  test.each([
    [29, 29, null],
    [30, 30, "A-1"],
    [31, 31, "A-1"],
    [31, 1, "A-1"],
  ])("at message age %i minutes and ack age %i minutes", async (age, ackAge, named) => {
    const w = world();
    w.fake.put("A-1", "Todo", "x");
    expect(await w.pass(0)).toBe("A-1");
    w.clock.advance((age - ackAge) * MIN);
    w.ackLast();
    expect(await w.pass(ackAge)).toBe(named);
  });

  test("suppresses a recent groom wake for the same TL session", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    w.ackLast();
    expect(await w.pass(29)).toBeNull();
    expect(w.sent()).toEqual([
      expect.objectContaining({ kind: "groom", cards: ["A-1"], message: w.told[0]?.id }),
    ]);
    // The log shows what the wake would have named without the drop.
    const rec = w.records.at(-1);
    expect(rec?.answered).toEqual([{ card: "A-1", kind: "groom" }]);
    expect(rec?.chosen_without_answered).toEqual({ card: "A-1", kind: "groom" });
    expect(rec?.chosen).toBeNull();
  });

  test("the groom cap fills with the next card", async () => {
    const w = world();
    for (const id of ["A-1", "A-2", "A-3"]) {
      w.fake.put(id, "Todo", id);
      w.engineer(id, "running", "hq");
    }
    w.fake.put("A-4", "Backlog", "x", "", M1);
    w.fake.put("A-5", "Backlog", "y", "", M1);
    expect(await w.pass(0)).toBe("A-4");
    w.ackLast();
    w.clock.advance(29 * MIN);
    const open = connectionOf(w.ctx, "p");
    if (open === null) throw new Error("no connection");
    const picks = await candidates(w.ctx, open, ["w1"], "p");
    expect(picks?.map((p) => [p.card, p.groom === true])).toEqual([["A-5", true]]);
    expect(await w.pass(0)).toBe("A-5");
  });

  test("an unacked wake is repeated", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    expect(await w.pass(61)).toBe("A-1");
    expect(w.records.at(-1)?.answered).toEqual([]);
  });

  test("a new TL session gets the wake again", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    w.ackLast();
    w.clock.advance(MIN);
    w.startTl();
    expect(await w.pass(61)).toBe("A-1");
  });

  test("a wake of another kind for the same card is sent", async () => {
    const w = world();
    w.fake.put("A-9", "Todo", "dep");
    w.engineer("A-9", "running", "hq");
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    w.ackLast();
    w.fake.put("A-1", "Backlog", "x", "", { ...M1, blockedByCards: ["A-9"] });
    w.engineer("A-1", "blocked");
    w.fake.put("A-9", "Done", "dep");
    expect(await w.pass(29)).toBe("A-1");
    expect(w.sent().at(-1)).toEqual(expect.objectContaining({ kind: "blocked", cards: ["A-1"] }));
  });

  test("after acked groom and blocked wakes, a groom pick of the card is not named", async () => {
    const w = world();
    w.fake.put("A-9", "Todo", "dep");
    w.engineer("A-9", "running", "hq");
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    w.ackLast();
    w.fake.put("A-1", "Backlog", "x", "", { ...M1, blockedByCards: ["A-9"] });
    w.engineer("A-1", "blocked");
    w.fake.put("A-9", "Done", "dep");
    expect(await w.pass(20)).toBe("A-1");
    w.ackLast();
    w.engineer("A-1", null);
    expect(await w.pass(1)).toBeNull();
    expect(w.sent().map((s) => s.kind)).toEqual(["groom", "blocked"]);
  });

  test("a blocked pick records kind blocked, also when it is a resume or a groom pick", async () => {
    const resume = world();
    resume.fake.put("A-9", "Done", "dep");
    resume.fake.put("A-1", "In Progress", "x", "", { blockedByCards: ["A-9"] });
    resume.engineer("A-1", "blocked");
    expect(await resume.pass(0)).toBe("A-1");
    expect(resume.told[0]?.text).toContain("Resume it there");
    expect(resume.sent()).toEqual([expect.objectContaining({ kind: "blocked", cards: ["A-1"] })]);

    const groom = world();
    groom.fake.put("A-9", "Done", "dep");
    groom.fake.put("A-1", "Backlog", "x", "", { ...M1, blockedByCards: ["A-9"] });
    groom.engineer("A-1", "blocked");
    expect(await groom.pass(0)).toBe("A-1");
    expect(groom.told[0]?.text).toContain("needs grooming");
    expect(groom.sent()).toEqual([expect.objectContaining({ kind: "blocked", cards: ["A-1"] })]);
  });

  test("a tell that prints no message id records nothing and the wake repeats", async () => {
    const w = world();
    w.mode.printId = false;
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    expect(w.sent()).toEqual([]);
    w.ackLast();
    expect(await w.pass(61)).toBe("A-1");
  });

  test("an ack made during the tracker reads drops the card", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    expect(await w.passDuring(29, () => w.ackLast())).toBeNull();
  });

  test("a TL session started during the tracker reads gets the acked card again", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    w.ackLast();
    w.clock.advance(MIN);
    expect(await w.passDuring(61, () => w.startTl())).toBe("A-1");
  });

  test("the log lists every acked card before the groom cap", async () => {
    const w = world();
    Object.assign(w.config, { tick: { groom_wakes_per_hour: 3 } });
    // Three ready cards with an open ask fill the ready list to 3 and are not named: the cap
    // leaves room for one groom pick.
    for (const id of ["A-1", "A-2", "A-3"]) {
      w.fake.put(id, "Todo", id, "", M1);
      w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: `eng:${id}`,
        to: "owner",
        text: "q",
        card_id: id,
      });
    }
    w.fake.put("A-4", "Backlog", "x", "", M1);
    w.fake.put("A-5", "Backlog", "y", "", M1);
    w.fake.put("A-6", "Backlog", "z", "", M1);
    expect(await w.pass(0)).toBe("A-4");
    w.ackLast();
    expect(await w.pass(1)).toBe("A-5");
    w.ackLast();
    expect(await w.pass(15)).toBe("A-6");
    const rec = w.records.at(-1);
    expect(rec?.answered).toEqual([
      { card: "A-4", kind: "groom" },
      { card: "A-5", kind: "groom" },
    ]);
    expect(rec?.chosen_without_answered).toEqual({ card: "A-4", kind: "groom" });
    expect(rec?.picks).toEqual([{ card: "A-6", groom: true, excluded: null }]);
    expect(w.records[0]?.picks).toEqual([{ card: "A-4", groom: true, excluded: null }]);
  });
});
