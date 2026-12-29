import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { lastDeferred } from "../../../src/tick/fair.ts";
import { tempDir } from "../../helpers/tmp.ts";

function open(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("lastDeferred", () => {
  test("returns the cards and lanes of the newest event", () => {
    const store = open();
    store.appendEvent("tick.deferred", { cards: ["A"], lanes: ["x"] });
    store.appendEvent("tick.deferred", { cards: ["B"], lanes: ["y"] });
    store.appendEvent("tick.deferred", { cards: ["C", "D"], lanes: ["z"] });
    const got = lastDeferred(store);
    expect([...got.cards]).toEqual(["C", "D"]);
    expect([...got.lanes]).toEqual(["z"]);
  });

  test("returns empty sets with no event", () => {
    const got = lastDeferred(open());
    expect(got.cards.size).toBe(0);
    expect(got.lanes.size).toBe(0);
  });

  test("does not call eventsOfKind", () => {
    const store = open();
    store.appendEvent("tick.deferred", { cards: ["A"], lanes: [] });
    const calls: string[] = [];
    const double = new Proxy(store, {
      get(target, prop) {
        if (prop === "eventsOfKind") {
          return (kind: string) => {
            calls.push(kind);
            return [];
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const got = lastDeferred(double);
    expect(calls).toEqual([]);
    expect([...got.cards]).toEqual(["A"]);
  });
});
