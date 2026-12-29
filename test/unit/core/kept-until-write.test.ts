import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { HQ_MACHINE } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { openWaitStops } from "../../../src/tick/open-wait.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  const path = join(home, ".devd", "devd.db");
  return { store: open(path), path };
}

let n = 0;
function session(store: Store, card: string): string {
  n += 1;
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  store.insertSession({
    session_id: id,
    name: `s${n}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: HQ_MACHINE,
    runtime: "fake",
    handle: id,
    cwd: "/w",
    status: "gone",
    started_at: 1000 + n,
  });
  return id;
}

function stop(store: Store, s: string, card: string): number {
  return store.appendEvent("tick.wait-stop", { session: s, card, until: null, reason: "x" });
}

/** The runs of the read: each run lists the sessions once. */
function counter(store: Store): () => number {
  const spy = spyOn(store, "listSessions");
  return () => spy.mock.calls.length;
}
const keys = (store: Store) => [...openWaitStops({ store }).keys()].sort();

describe("keptUntilWrite", () => {
  test("20 calls run the read once, and each write is seen by the next call", () => {
    const { store, path } = rig();
    const a = session(store, "A-1");
    const first = stop(store, a, "A-1");
    store.beginPassReads();
    const runs = counter(store);
    for (let i = 0; i < 20; i++) expect(keys(store)).toEqual([a]);
    expect(runs()).toBe(1);

    const fresh = () => {
      const other = open(path);
      const k = keys(other);
      other.close();
      return k;
    };
    const b = session(store, "A-2");
    const second = stop(store, b, "A-2");
    expect(keys(store)).toEqual(fresh());
    expect(keys(store)).toEqual([a, b].sort());
    store.appendEvent("session.resume", { session: a, by: "tick", rule: "wait", stop: first });
    expect(keys(store)).toEqual(fresh());
    expect(keys(store)).toEqual([b]);
    store.appendEvent("tick.stop-closed", {
      stop: second,
      session: b,
      card: "A-2",
      reason: "verdict-fail",
    });
    expect(keys(store)).toEqual([]);
    const c = session(store, "A-1");
    stop(store, c, "A-1");
    stop(store, a, "A-1");
    expect(keys(store)).toEqual(fresh());
    expect(keys(store)).toEqual([c]);
    store.endCard("A-1", "done");
    expect(keys(store)).toEqual(fresh());
    expect(keys(store)).toEqual([]);
    store.endPassReads();
  });

  test("a write of another store makes the next call run the read again", () => {
    const { store, path } = rig();
    const a = session(store, "A-1");
    const b = session(store, "A-2");
    stop(store, b, "A-2");
    store.beginPassReads();
    const runs = counter(store);
    expect(keys(store)).toEqual([b]);
    const other = open(path);
    stop(other, a, "A-1");
    other.close();
    expect(keys(store)).toEqual([b]);
    expect(runs()).toBe(2);
    store.endPassReads();
    store.beginPassReads();
    expect(keys(store)).toEqual([a, b].sort());
    store.endPassReads();
  });

  test("a returned map is a copy", () => {
    const { store } = rig();
    const a = session(store, "A-1");
    stop(store, a, "A-1");
    store.beginPassReads();
    openWaitStops({ store }).delete(a);
    expect(keys(store)).toEqual([a]);
    store.endPassReads();
  });

  test("inside a transaction and outside a pass the read runs each time", () => {
    const { store } = rig();
    const a = session(store, "A-1");
    stop(store, a, "A-1");
    const runs = counter(store);
    for (let i = 0; i < 3; i++) keys(store);
    expect(runs()).toBe(3);
    store.beginPassReads();
    store.atomicallyNow(() => {
      for (let i = 0; i < 3; i++) keys(store);
    });
    expect(runs()).toBe(6);
    store.endPassReads();
  });
});
