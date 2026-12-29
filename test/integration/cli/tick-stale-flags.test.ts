import { describe, expect, test } from "bun:test";
import { err } from "../../../src/core/result.ts";
import {
  at,
  H,
  kinds,
  NOW,
  ONE,
  stale,
  tl,
  told,
  uuid,
  world,
} from "../../helpers/tick-stale-world.ts";

describe("devd tick, stale started cards", () => {
  test("a failed listing clears nothing and keeps the original key", async () => {
    const w = await stale();
    w.fake.put("A-9", "Todo");
    w.db((s) => void s.appendEvent("card.landed", { card: "A-9", connection: "c" }));
    at(w, 5.83);
    // Only the listing of every started state fails; the ready listing still works.
    const listing = w.fake.cardsInStates.bind(w.fake);
    w.fake.cardsInStates = (ids) =>
      ids.length > 1
        ? Promise.resolve(err({ kind: "request-failed", detail: "the fake tracker is down" }))
        : listing(ids);
    await w.tick();
    // The stale listing and the parent-closes read of the open cards each record the failure.
    expect(w.events("tick.error").filter((e) => e.stage === "card")).toHaveLength(2);
    expect(kinds(w, "tick.stale-clear")).toEqual([]);
    // Only the landed-no-verifier notice for A-9 is told: no stale notice.
    expect(told(w).map((e) => e.text)).toEqual([
      "devd tick: A-9 has been landed for 30 minutes with no live verifier and is not Done; check devd pmv status or resume the verifier",
    ]);
    expect(
      w.events("tick.flag").some((e) => String(e.text).includes("landed with no closeout")),
    ).toBe(true);
    w.fake.cardsInStates = listing;
    at(w, 6);
    await w.tick();
    const seen = w.db((s) => s.eventsOfKind("tick.stale-seen")[0]?.id);
    // The stale notice and the landed-no-verifier notice for A-9.
    expect(told(w)).toHaveLength(2);
    expect(w.events("tick.flag").some((e) => e.key === `stale:A-1:${seen}`)).toBe(true);
  });

  /** The `tick.flag` events of one key, and its notices as level, address and time from the start. */
  const record = (w: ReturnType<typeof world>, key: string) =>
    w.db((s) => ({
      flags: s.eventsWithKey("tick.flag", key).map((e) => e.data.project),
      notices: s
        .eventsWithKey("tick.notice", key)
        .map((e) => [e.data.level, e.data.to, (e.at - NOW) / H]),
    }));
  const em = (w: ReturnType<typeof world>) =>
    w.db((s) =>
      s.insertSession({
        session_id: uuid(),
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "fake",
        handle: "em",
        cwd: w.home,
        status: "running",
        started_at: 1,
      }),
    );
  /** Moves a level up after each pass that holds the flag, so three passes tell three levels. */
  const EVERY_PASS = { ...ONE, tick: { escalate_after_ticks: 1 } };

  test("a card stale for three passes has one flag event, and each pass still escalates", async () => {
    const w = world(EVERY_PASS);
    tl(w);
    em(w);
    w.fake.put("A-1", "In Progress");
    await w.tick();
    for (const h of [6, 7, 8]) {
      at(w, h);
      await w.tick();
    }
    const seen = w.db((s) => s.eventsOfKind("tick.stale-seen")[0]?.id);
    expect(record(w, `stale:A-1:${seen}`)).toEqual({
      flags: ["p"],
      notices: [
        ["tl", "tl:p", 6],
        ["em", "em", 7],
        ["owner", "owner", 8],
      ],
    });
  });

  test("a landing with no closeout for three passes has one flag event, and each pass still escalates", async () => {
    const w = world(EVERY_PASS);
    tl(w);
    em(w);
    w.fake.put("A-9", "Done");
    const landed = w.db((s) => s.appendEvent("card.landed", { card: "A-9", connection: "c" }));
    for (const h of [1, 2, 3]) {
      at(w, h);
      await w.tick();
    }
    expect(record(w, String(landed))).toEqual({
      flags: ["p"],
      notices: [
        ["tl", "tl:p", 1],
        ["em", "em", 2],
        ["owner", "owner", 3],
      ],
    });
  });

  test("a new spell of a flagged card writes one flag event under a new key", async () => {
    const w = await stale();
    at(w, 6);
    await w.tick();
    at(w, 7);
    const id = w.seed("A-1", "running");
    await w.tick();
    w.db((s) => void s.recordSessionExit(id, "stop"));
    at(w, 8);
    await w.tick();
    for (const h of [14, 15]) {
      at(w, h);
      await w.tick();
    }
    const seen = w.db((s) => s.eventsOfKind("tick.stale-seen").map((e) => e.id));
    expect(seen).toHaveLength(2);
    expect(w.events("tick.flag").map((e) => e.key)).toEqual(seen.map((n) => `stale:A-1:${n}`));
  });
});
