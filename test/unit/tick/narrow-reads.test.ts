/**
 * The narrow reads return what the wide reads they replace returned: the sessions of one name
 * in `listSessions` order, the first row of a card in `listTrackerCards` order, and the events
 * of one key. The Engineer check reads neither every session nor every act.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { hasEngineer } from "../../../src/tick/finish.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

function open(): Store {
  const o = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000));
  if (!o.ok) throw new Error(o.error.kind);
  return o.value;
}

function session(store: Store, id: string, name: string, machine: string, at: number) {
  store.insertSession({
    session_id: id,
    name,
    role: "engineer",
    card_id: name.slice(4),
    project: "p",
    machine,
    runtime: "fake",
    handle: id,
    cwd: "/r",
    status: "running",
    started_at: at,
  });
  store.recordSessionExit(id, null);
}

describe("sessionsNamed", () => {
  test("gives the rows of the name in listSessions order across two machines", () => {
    const store = open();
    session(store, "a", "eng:A-1", "w1", 5);
    session(store, "b", "eng:A-2", "w1", 1);
    session(store, "c", "eng:A-1", "hq", 5);
    session(store, "d", "eng:A-1", "w1", 2);
    session(store, "e", "eng:A-1", "hq", 9);
    const want = store.listSessions().filter((r) => r.name === "eng:A-1");
    expect(store.sessionsNamed("eng:A-1")).toEqual(want);
    expect(want.map((r) => r.session_id)).toEqual(["d", "a", "c", "e"]);
    expect(store.sessionsNamed("eng:A-1").findLast((r) => r.machine === "w1")?.session_id).toBe(
      "a",
    );
    expect(store.sessionsNamed("eng:Z-9")).toEqual([]);
  });
});

describe("trackerCardById", () => {
  test("gives the first row of the card in listTrackerCards order", () => {
    const store = open();
    for (const connection of ["c2", "c1"])
      store.upsertTrackerCard({
        connection,
        linear_id: LinearId.parse("MOX-1"),
        title: connection,
        state_name: "Todo",
        state_id: "s",
        url: "",
        refreshed_at: 1,
      });
    const want = store.listTrackerCards().find((c) => c.linear_id === "MOX-1");
    expect(store.trackerCardById("MOX-1")).toEqual(want);
    expect(store.trackerCardById("MOX-1")?.connection).toBe("c1");
    expect(store.trackerCardById("MOX-2")).toBeUndefined();
  });
});

describe("hasEngineer", () => {
  const reference = (store: Store, card: string) =>
    store.listSessions().some((r) => r.name === `eng:${card}`) ||
    store
      .eventsWithKey("tick.act", `spawn:${card}`)
      .some((e) => e.data.action === "spawn" && e.data.key === `spawn:${card}`);

  test("a session of the name on any machine, or only a spawn act of the key, counts", () => {
    const store = open();
    session(store, "a", "eng:A-1", "w1", 1);
    store.appendEvent("tick.act", { key: "spawn:A-2", action: "spawn", card: "A-2" });
    store.appendEvent("tick.act", { key: "spawn:A-3", action: "stop", card: "A-3" });
    store.appendEvent("tick.act", { key: "spawn:A-3x", action: "spawn", card: "A-3" });
    const cases: [string, boolean][] = [
      ["A-1", true],
      ["A-2", true],
      ["A-3", false],
      ["A-4", false],
    ];
    for (const [card, want] of cases) {
      expect(hasEngineer({ store }, card)).toBe(want);
      expect(reference(store, card)).toBe(want);
    }
  });
});
