/**
 * While the project's ready-low message stands, a slot wake names no groom pick: the TL already
 * has the whole groom list. Resume, ready and blocked picks still run, and the hold ends when the
 * ready count falls below the count of the message or the floor is 0. Age and a new TL session do
 * not end it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tlWakeReadLine } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { JsonlFileLogger } from "../../../src/core/log.ts";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { M1, MIN, world } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GROOM = ["A-4", "A-5", "A-6"];

/**
 * One ready card with an open ask (it cannot start, so the ready count is 0, below the floor of 5), three Backlog cards to
 * groom, and one ready-low message to the TL. `extraTodo` adds Todo cards and `before` runs
 * before the message.
 */
async function held(
  extraTodo: readonly string[] = [],
  before: (w: ReturnType<typeof world>) => void = () => {},
) {
  const w = world();
  // Sessions started before the message: they do not free its hold.
  before(w);
  w.fake.put("A-1", "Todo", "ready", "", M1);
  // An open ask to the EM keeps A-1 a ready card the slot wake does not name.
  w.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "em",
    text: "which size?",
    card_id: "A-1",
  });
  for (const id of extraTodo) w.fake.put(id, "Todo", id, "", M1);
  for (const id of GROOM) w.fake.put(id, "Backlog", id, "", M1);
  w.clock.advance(MIN);
  const told = w.told.length;
  await wakeReadyLow(w.ctx, "p");
  expect(w.told.length).toBe(told + 1);
  expect(w.told.at(-1)?.text).toContain("ready-low");
  return w;
}

const groomSent = (w: ReturnType<typeof world>) =>
  w.sent().filter((s) => s.kind === "groom").length;

describe("a groom pick while the ready-low message holds", () => {
  test("is not named while the message stands, acked or not", async () => {
    const w = await held();
    w.ackLast();
    for (const step of [0, 5, 5, 5, 5]) expect(await w.pass(step)).toBeNull();
    expect(groomSent(w)).toBe(0);
    expect(w.records).toHaveLength(5);
    for (const r of w.records) {
      expect(r.groom_held).toBe(true);
      expect(r.chosen).toBeNull();
      expect(r.picks.filter((p) => p.groom).map((p) => [p.card, p.excluded])).toEqual(
        GROOM.map((c) => [c, "groom-held"]),
      );
    }
  });

  test("is not named at any age while the message stands, not acked", async () => {
    const w = await held();
    for (const step of [0, 10, 18, 2, 600]) expect(await w.pass(step)).toBeNull();
    expect(groomSent(w)).toBe(0);
    expect(w.records.every((r) => r.groom_held)).toBe(true);
  });

  test("is named after the ready count drops below the message's count", async () => {
    const w = await held(["A-7"]);
    w.ackLast();
    // A-7 can start: the slot wake names it as a ready card, not as a groom pick.
    expect(await w.pass(10)).toBe("A-7");
    w.fake.put("A-7", "Done", "A-7", "", M1);
    w.fake.put("A-1", "Done", "ready", "", M1);
    expect(await w.pass(1)).toBe("A-4");
    expect(w.sent().at(-1)).toEqual(expect.objectContaining({ kind: "groom", cards: ["A-4"] }));
  });

  test("is not named after a ready card gets its first Engineer session, the count unchanged", async () => {
    const w = await held(["A-7"]);
    w.ackLast();
    w.clock.advance(31 * MIN);
    // A-7 stays a ready card in Todo: the count does not drop, so the state is the same.
    w.engineer("A-7", "running", "hq");
    expect(await w.pass(0)).toBeNull();
    expect(w.records.at(-1)?.groom_held).toBe(true);
  });

  test("is not named for a new TL session: the recipient is not part of the state", async () => {
    const w = await held();
    w.ackLast();
    w.clock.advance(5 * MIN);
    w.startTl();
    expect(await w.pass(0)).toBeNull();
    expect(await w.pass(26)).toBeNull();
  });

  test("leaves resume, ready and blocked picks to run", async () => {
    const resume = await held([], (w) => {
      w.fake.put("A-2", "In Progress", "x");
      w.engineer("A-2", null);
    });
    resume.ackLast();
    expect(await resume.pass(10)).toBe("A-2");
    expect(resume.sent().at(-1)).toEqual(expect.objectContaining({ kind: "resume" }));
    expect(resume.records.at(-1)?.groom_held).toBe(true);

    const ready = await held();
    ready.ackLast();
    ready.clock.advance(10 * MIN);
    ready.fake.put("A-3", "Todo", "x");
    expect(await ready.pass(0)).toBe("A-3");
    expect(ready.sent().at(-1)).toEqual(expect.objectContaining({ kind: "ready" }));
    expect(ready.records.at(-1)?.groom_held).toBe(true);

    const blocked = await held([], (w) => {
      w.fake.put("A-9", "Done", "dep");
      w.fake.put("A-8", "Backlog", "x", "", { ...M1, blockedByCards: ["A-9"] });
      w.engineer("A-8", "blocked");
    });
    blocked.ackLast();
    expect(await blocked.pass(10)).toBe("A-8");
    expect(blocked.sent().at(-1)).toEqual(
      expect.objectContaining({ kind: "blocked", cards: ["A-8"] }),
    );
    expect(blocked.records.at(-1)?.groom_held).toBe(true);
  });

  test("is named with no ready-low message, as before", async () => {
    const w = world();
    w.fake.put("A-1", "Backlog", "x", "", M1);
    w.fake.put("A-2", "Backlog", "y", "", M1);
    expect(await w.pass(0)).toBe("A-1");
    expect(w.records.at(-1)?.groom_held).toBe(false);
    w.ackLast();
    expect(await w.pass(29)).toBe("A-2");
  });

  test("is named when the ready floor is 0", async () => {
    const w = await held();
    w.ackLast();
    expect(await w.pass(10)).toBeNull();
    w.config.tick = { ...w.config.tick, ready_floor: 0 };
    expect(await w.pass(1)).toBe("A-4");
    expect(w.records.at(-1)?.groom_held).toBe(false);
  });

  test("is logged through the production tl_wake_read line", async () => {
    const w = await held();
    w.ackLast();
    expect(await w.pass(10)).toBeNull();
    const rec = w.records.at(-1);
    if (rec === undefined) throw new Error("no wake read");
    const path = join(tempDir(), "devd.log");
    new JsonlFileLogger(path, new FakeClock(1)).log(tlWakeReadLine(rec));
    const line = JSON.parse(readFileSync(path, "utf8").trim());
    expect(line.kind).toBe("tl_wake_read");
    expect(line.groom_held).toBe(true);
    expect(line.picks).toContainEqual({ card: "A-4", groom: true, excluded: "groom-held" });
  });
});
