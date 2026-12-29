import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PROJECTS = ["a", "b", "c"];

function open(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

describe("the order of the projects in a pass", () => {
  test("the project that goes first changes from pass to pass, so each gets the exit batches in turn", async () => {
    const mod = await import("../../../src/tick/exit-cursor.ts").catch(() => null);
    expect(mod?.rotated).toBeDefined();
    if (mod === null) return;
    const store = open();
    // No pass is stored: the sorted order. Each stored pass moves the start by one.
    const firsts: string[] = [];
    for (let pass = 0; pass < 4; pass++) {
      firsts.push(mod.rotated(store, PROJECTS)[0] ?? "");
      store.appendEvent("tick.exit-cursor", { cursors: {}, turn: pass + 1 });
    }
    expect(firsts).toEqual(["a", "b", "c", "a"]);
    expect(mod.rotated(store, PROJECTS)).toEqual(["b", "c", "a"]);
    expect(mod.rotated(store, ["only"])).toEqual(["only"]);
    store.close();
  });
});
