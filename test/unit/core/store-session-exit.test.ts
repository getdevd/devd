import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "11111111-1111-4111-8111-111111111111";

function open(): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function session(over: Partial<NewSession> = {}): NewSession {
  return {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h1",
    cwd: "/w/A-1",
    status: "running",
    started_at: 7_000,
    ...over,
  };
}

const exits = (store: Store) => store.eventsOfKind("session.exit");

describe("recordSessionExit names the card in the exit event", () => {
  test("a session with a card carries it", () => {
    const store = open();
    store.insertSession(session());
    expect(store.recordSessionExit(ID, "done")).toBe(true);
    expect(exits(store).map((e) => e.data)).toEqual([
      { session: ID, name: "eng:A-1", card: "A-1", reason: "done" },
    ]);
  });

  test("a session with no card carries null", () => {
    const store = open();
    store.insertSession(session({ name: "tl:p1", role: "tl", card_id: null }));
    expect(store.recordSessionExit(ID, "done")).toBe(true);
    expect(exits(store)[0]?.data).toMatchObject({ card: null });
  });

  test("an unknown session returns false and writes no event", () => {
    const store = open();
    expect(store.recordSessionExit(ID, "done")).toBe(false);
    expect(exits(store)).toEqual([]);
  });
});
