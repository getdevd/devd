import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): Store {
  const s = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
  if (!s.ok) throw new Error(s.error.kind);
  expect(typeof s.value.beginPassReads).toBe("function");
  return s.value;
}

describe("reads remembered for one tick pass", () => {
  test("an event written in the pass shows in the next read of its kind and card", () => {
    const s = open();
    s.beginPassReads();
    expect(s.hasCardDone("A-1")).toBe(false);
    expect(s.eventsOfKind("session.stop-reason")).toHaveLength(0);
    s.appendEvent("card.done", { card: "A-1" });
    s.appendEvent("session.stop-reason", { session: "s1" });
    expect(s.hasCardDone("A-1")).toBe(true);
    expect(s.eventsOfKind("session.stop-reason")).toHaveLength(1);
    s.endPassReads();
  });

  test("a read repeats from memory: a write behind the store's back is not seen until the pass ends", () => {
    const path = join(tempDir(), "devd.db");
    const a = Store.open(path, new FakeClock(1_800_000_000_000));
    const b = Store.open(path, new FakeClock(1_800_000_000_000));
    if (!a.ok || !b.ok) throw new Error("open");
    expect(typeof a.value.beginPassReads).toBe("function");
    a.value.beginPassReads();
    expect(a.value.eventsOfKind("tick.beat")).toHaveLength(0);
    expect(a.value.hasCardDone("A-1")).toBe(false);
    b.value.appendEvent("tick.beat", {});
    b.value.appendEvent("card.done", { card: "A-1" });
    expect(a.value.eventsOfKind("tick.beat")).toHaveLength(0);
    expect(a.value.hasCardDone("A-1")).toBe(false);
    a.value.endPassReads();
    expect(a.value.eventsOfKind("tick.beat")).toHaveLength(1);
    expect(a.value.hasCardDone("A-1")).toBe(true);
  });

  test("a caller may change the list it got without changing the next answer", () => {
    const s = open();
    s.appendEvent("tick.beat", {});
    s.beginPassReads();
    s.eventsOfKind("tick.beat").pop();
    expect(s.eventsOfKind("tick.beat")).toHaveLength(1);
    s.endPassReads();
  });

  test("a delete clears what was remembered", () => {
    const s = open();
    s.appendEvent("tick.run", {});
    s.beginPassReads();
    expect(s.eventsOfKind("tick.run")).toHaveLength(1);
    s.pruneEvents(1_800_000_000_000 + 30 * 24 * 3600 * 1000);
    expect(s.eventsOfKind("tick.run")).toHaveLength(0);
    s.endPassReads();
  });
});
