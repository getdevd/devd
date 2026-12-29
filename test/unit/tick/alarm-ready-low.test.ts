/** ready-low is sent when the ready count of the project is new, and never because of age. */

import { describe, expect, test } from "bun:test";
import type { MessageRow, Store } from "../../../src/core/store.ts";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { GROOMED, M1, MIN, world } from "../../helpers/tl-wake-world.ts";

/** The `alarm.state` events of one kind and subject, oldest first. */
const alarmEvents = (store: Store, kind: string, subject?: string) =>
  store
    .eventsOfKind("alarm.state")
    .filter((e) => e.data.kind === kind && (subject === undefined || e.data.subject === subject));

/** The stored messages of one kind, oldest first: those an alarm event names, or those to `to`. */
function messagesOfKind(store: Store, kind: string, to?: string): MessageRow[] {
  const rows =
    to === undefined
      ? alarmEvents(store, kind).map((e) => store.getMessage(Number(e.data.message)))
      : store.messagesOf([to]);
  return rows.filter((m): m is MessageRow => m !== null && m.message_kind === kind);
}

/** Two ready cards under a floor of 5, a worker with room, and 12 Backlog cards that can be named. */
function shortWorld() {
  const w = world();
  const machine = w.config.machines?.w1;
  if (machine !== undefined) machine.slots = 6;
  for (const id of ["R-1", "R-2"]) w.fake.put(id, "Todo", id, GROOMED, M1);
  for (let n = 1; n <= 12; n++) w.fake.put(`B-${n}`, "Backlog", `b${n}`, GROOMED, M1);
  return w;
}

const sent = (w: ReturnType<typeof world>) => messagesOfKind(w.store, "ready-low", "tl:p");

describe("ready-low alarm", () => {
  test("200 passes over 12 hours send one message; a lower count sends one more", async () => {
    const w = shortWorld();
    for (let i = 0; i < 200; i++) {
      await wakeReadyLow(w.ctx, "p");
      w.clock.advance(Math.floor((12 * 60 * MIN) / 200));
    }
    expect(sent(w)).toHaveLength(1);
    const events = alarmEvents(w.store, "ready-low", "p");
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toMatchObject({ state: "2", message: sent(w)[0]?.id });

    // The count falls to 1: one more message, then none while it stays.
    w.fake.put("R-2", "Done", "R-2", GROOMED, M1);
    for (let i = 0; i < 20; i++) {
      await wakeReadyLow(w.ctx, "p");
      w.clock.advance(30 * MIN);
    }
    expect(sent(w)).toHaveLength(2);
    expect(alarmEvents(w.store, "ready-low", "p").at(-1)?.data.state).toBe("1");

    // The count reaches the floor, which ends the state; a new fall sends once more.
    for (let n = 1; n <= 4; n++) w.fake.put(`F-${n}`, "Todo", `f${n}`, GROOMED, M1);
    await wakeReadyLow(w.ctx, "p");
    expect(alarmEvents(w.store, "ready-low", "p").at(-1)?.data.cleared).toBe(true);
    expect(sent(w)).toHaveLength(2);
    for (let n = 1; n <= 4; n++) w.fake.put(`F-${n}`, "Done", `f${n}`, GROOMED, M1);
    for (let i = 0; i < 10; i++) {
      await wakeReadyLow(w.ctx, "p");
      w.clock.advance(30 * MIN);
    }
    expect(sent(w)).toHaveLength(3);
  });

  test("a message is stored with the alarm event in one write, with its kind and recipient", async () => {
    const w = shortWorld();
    await wakeReadyLow(w.ctx, "p");
    const [m] = sent(w);
    expect(m?.to_addr).toBe("tl:p");
    expect(m?.text).toContain("ready-low: 2 ready, floor 5");
    expect(w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "tlwake")).toHaveLength(
      1,
    );
  });

  test("a held message stays held for 48 hours, acked or open, every 5 minutes", async () => {
    for (const ack of [false, true]) {
      const w = shortWorld();
      await wakeReadyLow(w.ctx, "p");
      const [first] = sent(w);
      if (ack && first !== undefined)
        expect(w.store.ackMessages([first.id], ["tl:p"]).ok).toBe(true);
      for (let i = 0; i < (48 * 60) / 5; i++) {
        w.clock.advance(5 * MIN);
        await wakeReadyLow(w.ctx, "p");
      }
      expect(sent(w)).toHaveLength(1);
    }
  });
});
