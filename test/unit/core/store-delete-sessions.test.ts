import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const LIMIT = "2026-01-10T00:00:00.000Z";
const L = Date.parse(LIMIT);
const KINDS = ["session.exit", "card.done", "card.blocked"];
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function open() {
  const path = join(tempDir(), "devd.db");
  const res = Store.open(path, new FakeClock(L));
  if (!res.ok) throw new Error(res.error.kind);
  const store = res.value;
  // A base without the method fails here by assertion, not by a type error mid-test.
  expect(typeof store.deleteSessions).toBe("function");
  const raw = new Database(path, { strict: true });
  for (const [i, id] of [A, B, C].entries()) {
    store.insertSession({
      session_id: id,
      name: `eng:${i}`,
      role: "engineer",
      card_id: `X-${i}`,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: L - 1000,
    });
    raw.run("UPDATE sessions SET status = 'gone' WHERE session_id = ?", [id]);
  }
  const event = (kind: string, id: string, at: number) =>
    raw.run("INSERT INTO events (at, kind, data) VALUES (?, ?, ?)", [
      at,
      kind,
      JSON.stringify({ session: id }),
    ]);
  const ids = () => store.listSessions().map((s) => s.session_id);
  const pruned = () => store.eventsOfKind("sessions.pruned");
  return { store, raw, event, ids, pruned };
}

/** Asserts the call threw and left all three rows and no pruned event. */
function untouched(t: ReturnType<typeof open>, ...call: [string[], string]) {
  expect(() => t.store.deleteSessions(...call)).toThrow();
  expect(t.ids().sort()).toEqual([A, B, C]);
  expect(t.pruned()).toEqual([]);
}

describe("deleteSessions", () => {
  test("deletes the given rows, logs one count event and returns the count", () => {
    const t = open();
    for (const id of [A, B, C]) {
      t.raw.run("UPDATE sessions SET resumed_at = ? WHERE session_id = ?", [L - 500, id]);
      for (const kind of KINDS) t.event(kind, id, L - 100);
    }
    expect(t.store.deleteSessions([A, B], LIMIT)).toBe(2);
    expect(t.ids()).toEqual([C]);
    const ev = t.pruned();
    expect(ev).toHaveLength(1);
    expect(ev[0]?.data).toEqual({ count: 2 });
  });

  test("a row set to running before the call stops the whole call", () => {
    const t = open();
    t.raw.run("UPDATE sessions SET status = 'running' WHERE session_id = ?", [A]);
    untouched(t, [B, A], LIMIT);
  });

  test("resumed_at at the limit passes and one millisecond later throws", () => {
    const t = open();
    t.raw.run("UPDATE sessions SET resumed_at = ? WHERE session_id = ?", [L + 1, A]);
    untouched(t, [B, A], LIMIT);
    t.raw.run("UPDATE sessions SET resumed_at = ? WHERE session_id = ?", [L, A]);
    expect(t.store.deleteSessions([A], LIMIT)).toBe(1);
  });

  test.each(KINDS)("%s: events decide by instant, per session", (kind) => {
    const t = open();
    t.event(kind, B, L + 5000);
    t.event(kind, A, L);
    expect(t.store.deleteSessions([A], LIMIT)).toBe(1);
    // Newer event inserted first, older second.
    t.event(kind, C, L + 1);
    t.event(kind, C, L - 1);
    expect(() => t.store.deleteSessions([C], LIMIT)).toThrow();
    expect(t.ids().sort()).toEqual([B, C]);
    expect(t.pruned()).toHaveLength(1);
  });

  test.each(KINDS)("%s: mixed UTC offsets are compared as instants", (kind) => {
    // 04:00+05:00 is 23:00Z the day before; as text it sorts after the 'Z' limit text.
    const limit = "2026-01-09T23:30:00Z";
    const lim = Date.parse(limit);
    const t = open();
    t.raw.run("UPDATE sessions SET started_at = ?", [lim - 1000]);
    // The +05:00 text sorts after the Z text, but its instant (23:00Z) is the earlier one.
    const textMax = Date.parse("2026-01-10T04:00:00+05:00"); // 23:00Z
    const timeMax = Date.parse("2026-01-09T23:45:00Z");
    expect("2026-01-10T04:00:00+05:00" > "2026-01-09T23:45:00Z").toBe(true);
    expect(textMax).toBeLessThan(timeMax);
    // The newer instant goes in first. The newest instant is after the limit: refused.
    t.event(kind, A, timeMax);
    t.event(kind, A, textMax);
    expect(() => t.store.deleteSessions([A], limit)).toThrow();
    // Same pair, inserted the other way round: still refused.
    t.event(kind, B, textMax);
    t.event(kind, B, timeMax);
    expect(() => t.store.deleteSessions([B], limit)).toThrow();
    // Both instants are before a later limit: the pair passes.
    expect(t.store.deleteSessions([A, B], "2026-01-10T00:00:00Z")).toBe(2);
    expect(t.ids()).toEqual([C]);
  });

  test("a start after the limit throws; the same moment in another offset passes", () => {
    const t = open();
    t.raw.run("UPDATE sessions SET started_at = ? WHERE session_id = ?", [L + 1, A]);
    untouched(t, [A], LIMIT);
    t.raw.run("UPDATE sessions SET started_at = ? WHERE session_id = ?", [L, A]);
    expect(t.store.deleteSessions([A], "2026-01-10T05:00:00.000+05:00")).toBe(1);
  });

  test("an unknown id throws and names the id", () => {
    const t = open();
    expect(() => t.store.deleteSessions([A, "nope"], LIMIT)).toThrow("nope");
    expect(t.ids().sort()).toEqual([A, B, C]);
    expect(t.pruned()).toEqual([]);
  });

  test("a failing event append rolls the delete back", () => {
    const t = open();
    t.raw.run(
      `CREATE TRIGGER no_pruned BEFORE INSERT ON events WHEN NEW.kind = 'sessions.pruned'
       BEGIN SELECT RAISE(ABORT, 'injected'); END`,
    );
    untouched(t, [A, B], LIMIT);
  });

  test("an empty list returns 0; a repeated id counts once", () => {
    const t = open();
    expect(t.store.deleteSessions([], LIMIT)).toBe(0);
    expect(t.ids()).toHaveLength(3);
    expect(t.pruned()).toEqual([]);
    expect(t.store.deleteSessions([A, A], LIMIT)).toBe(1);
    expect(t.ids().sort()).toEqual([B, C]);
    expect(t.pruned()[0]?.data).toEqual({ count: 1 });
  });

  test("events of a deleted session stay", () => {
    const t = open();
    t.event("session.exit", A, L - 5);
    t.event("card.done", A, L - 4);
    expect(t.store.deleteSessions([A], LIMIT)).toBe(1);
    expect(t.store.sessionEvents(A).map((e) => e.kind)).toEqual(["session.exit", "card.done"]);
  });

  test("invalid times fail closed", () => {
    const t = open();
    untouched(t, [A], "not a time");
    // The columns are integers, so an unparseable time is one outside the Date range.
    const bad = 8_700_000_000_000_000;
    t.raw.run("UPDATE sessions SET started_at = ? WHERE session_id = ?", [bad, A]);
    untouched(t, [A], LIMIT);
    t.raw.run("UPDATE sessions SET started_at = ? WHERE session_id = ?", [L, A]);
    t.raw.run("UPDATE sessions SET resumed_at = ? WHERE session_id = ?", [bad, A]);
    untouched(t, [A], LIMIT);
    t.raw.run("UPDATE sessions SET resumed_at = NULL WHERE session_id = ?", [A]);
    t.event("card.done", A, bad);
    untouched(t, [A], LIMIT);
  });
});
