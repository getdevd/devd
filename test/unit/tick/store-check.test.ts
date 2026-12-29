import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "store-check";
const INTERVAL_MS = 10 * 60 * 1000;

/** The module is loaded at run time, so a tree without it fails by assertion, not at import. */
async function load() {
  const mod = await import("../../../src/tick/store-check.ts").catch(() => null);
  expect(mod).not.toBeNull();
  return mod?.checkLiveStore ?? (() => "missing");
}

function rig(): { store: Store; clock: FakeClock } {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("open");
  return { store: opened.value, clock };
}

const BAD = ["*** in database main ***", "Page 7: btreeInitPage() returns error code 11"];

describe("the live store check", () => {
  test("a failing quick_check opens one blocker for the TL, and a repeat adds none", async () => {
    const checkLiveStore = await load();
    const { store, clock } = rig();
    for (let i = 0; i < 3; i++) {
      expect(checkLiveStore(store, "proj", () => BAD)).toBe("damaged");
      clock.advance(INTERVAL_MS + 1);
    }
    const open = store.listBlockers({ card: CARD });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ owner: "tl:proj", project: "proj", state: "open" });
    expect(open[0]?.detail).toContain("Page 7");
    store.close();
  });

  test("a quick_check that throws counts as a failed check and opens the blocker", async () => {
    const checkLiveStore = await load();
    const { store } = rig();
    const unreadable = () => {
      throw new Error("database disk image is malformed");
    };
    expect(checkLiveStore(store, "proj", unreadable)).toBe("damaged");
    const open = store.listBlockers({ card: CARD });
    expect(open).toHaveLength(1);
    expect(open[0]?.detail).toContain("malformed");
    store.close();
  });

  test("a passing check opens none", async () => {
    const checkLiveStore = await load();
    const { store } = rig();
    expect(checkLiveStore(store, "proj", () => ["ok"])).toBe("ok");
    expect(store.listBlockers({ card: CARD })).toEqual([]);
    store.close();
  });

  test("it runs at the interval, not in every pass", async () => {
    const checkLiveStore = await load();
    const { store, clock } = rig();
    let runs = 0;
    const check = () => {
      runs++;
      return ["ok"];
    };
    checkLiveStore(store, "proj", check);
    clock.advance(INTERVAL_MS - 1);
    expect(checkLiveStore(store, "proj", check)).toBe("skipped");
    clock.advance(1);
    checkLiveStore(store, "proj", check);
    expect(runs).toBe(2);
    store.close();
  });

  test("the default check reads the live file of the store", async () => {
    const checkLiveStore = await load();
    const { store } = rig();
    expect(checkLiveStore(store, "proj")).toBe("ok");
    store.close();
  });
});
