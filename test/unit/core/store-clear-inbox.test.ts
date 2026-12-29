import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;
const SID = "11111111-1111-4111-8111-111111111111";
const ADDRS = ["tl:p", SID];

function open() {
  const path = join(tempDir(), "devd.db");
  const clock = new FakeClock(10 * DAY);
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  // A base without the method fails here by assertion, not by a type error mid-test.
  expect(typeof res.value.clearInbox).toBe("function");
  return { store: res.value, clock, path };
}

const tell = (s: Store, to: string, text: string, from = "owner") =>
  s.addMessage({ kind: "session-tell", type: "message", from, to, text });

/** The seeded inbox of criterion 1; ids by role. */
function seed() {
  const { store, clock, path } = open();
  const expired = tell(store, "tl:p", "old tell");
  clock.advance(DAY + 1);
  const polled = tell(store, "tl:p", "ready A", "poll");
  const polledAgain = tell(store, "tl:p", "ready A", "poll");
  const a = tell(store, "tl:p", "a");
  clock.advance(10);
  const b = tell(store, SID, "b");
  clock.advance(10);
  const c = tell(store, "tl:p", "c");
  const d = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: SID,
    text: "d?",
  });
  const acked = tell(store, "tl:p", "already acked");
  clock.advance(10);
  const other = tell(store, "tl:q", "other address");
  store.ackMessages([acked], ["tl:p"]);
  clock.advance(10);
  return { store, clock, path, expired, polled, polledAgain, a, b, c, d, acked, other };
}

const countRows = (path: string) => {
  const db = new Database(path, { strict: true });
  try {
    return z.object({ n: z.number() }).parse(db.query("SELECT COUNT(*) AS n FROM messages").get());
  } finally {
    db.close();
  }
};

describe("Store.clearInbox", () => {
  test("acks the pending messages except the kept one and leaves every other row", () => {
    const m = seed();
    const before = m.store.messagesOf(["tl:p", SID, "tl:q"]);
    const rows = countRows(m.path).n;
    const now = m.clock.now();
    const res = m.store.clearInbox(ADDRS, [m.c]);
    expect(res).toEqual({
      ok: true,
      value: {
        count: 4,
        oldest_at: before.find((x) => x.id === m.polledAgain)?.created_at ?? null,
        ids: [m.polledAgain, m.a, m.b, m.d],
        kept: [m.c],
      },
    });
    const after = m.store.messagesOf(["tl:p", SID, "tl:q"]);
    expect(countRows(m.path).n).toBe(rows);
    for (const row of after) {
      const was = before.find((x) => x.id === row.id);
      if (was === undefined) throw new Error(`row ${row.id} appeared`);
      expect({ ...row, acked_at: null }).toEqual({ ...was, acked_at: null });
      const cleared = [m.polledAgain, m.a, m.b, m.d].includes(row.id);
      if (cleared) expect(row.acked_at).toBe(now);
      else expect(row.acked_at).toBe(was.acked_at);
    }
    // Kept, hidden, already acked and other-address rows are as they were.
    const get = (id: number) => after.find((x) => x.id === id)?.acked_at;
    for (const id of [m.c, m.expired, m.polled, m.other]) expect(get(id)).toBeNull();
    expect(get(m.acked)).toBe(before.find((x) => x.id === m.acked)?.acked_at ?? -1);
    expect(m.store.pendingMessages(ADDRS).map((x) => x.id)).toEqual([m.c]);

    const events = m.store.eventsOfKind("inbox.cleared");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      at: now,
      data: {
        session: SID,
        address: "tl:p",
        count: 4,
        oldest_at: before.find((x) => x.id === m.polledAgain)?.created_at,
        kept: [m.c],
        ids: [m.polledAgain, m.a, m.b, m.d],
      },
    });
  });

  test("with an empty inbox it acks nothing, and still writes the event", () => {
    const { store } = open();
    const res = store.clearInbox(ADDRS, []);
    expect(res).toEqual({ ok: true, value: { count: 0, oldest_at: null, ids: [], kept: [] } });
    expect(store.eventsOfKind("inbox.cleared")[0]?.data).toMatchObject({
      count: 0,
      oldest_at: null,
      ids: [],
      kept: [],
    });
  });

  test("a keep id that is not pending refuses the call and changes nothing", () => {
    const m = seed();
    const bad = [m.acked, 9999, m.other, m.expired, m.polled];
    for (const id of bad) {
      const before = m.store.messagesOf(["tl:p", SID, "tl:q"]);
      expect(m.store.clearInbox(ADDRS, [m.a, id])).toEqual({
        ok: false,
        error: { kind: "not-pending", id },
      });
      expect(m.store.messagesOf(["tl:p", SID, "tl:q"])).toEqual(before);
      expect(m.store.eventsOfKind("inbox.cleared")).toEqual([]);
    }
  });

  test("restoreAcks puts acked_at back for the given ids only and stores an event", () => {
    const m = seed();
    const res = m.store.clearInbox(ADDRS, [m.c]);
    if (!res.ok) throw new Error("refused");
    m.store.restoreAcks(res.value.ids, ADDRS);
    expect(m.store.pendingMessages(ADDRS).map((x) => x.id)).toEqual([
      m.polledAgain,
      m.a,
      m.b,
      m.c,
      m.d,
    ]);
    expect(m.store.getMessage(m.acked)?.acked_at).not.toBeNull();
    expect(m.store.eventsOfKind("inbox.clear-undone")[0]?.data).toMatchObject({
      session: SID,
      count: 4,
      ids: [m.polledAgain, m.a, m.b, m.d],
    });
  });
});
