import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { GROOMED, M1, world } from "../../helpers/tl-wake-world.ts";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function eligible() {
  const w = world();
  w.fake.put("A-1", "Backlog", "a backlog card", GROOMED, M1);
  return w;
}

describe("the ready-low wake leaves a card to the groom", () => {
  test("no wake is sent while a groom of the project is stored", async () => {
    const w = eligible();
    w.store.appendEvent("groom.state", { key: "groom:p", card: "A-1", sha: "x", status: "open" });
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toEqual([]);
  });

  test("no wake is sent for a card whose current text has an exit record", async () => {
    const w = eligible();
    w.store.appendEvent("groom.exit", { key: "groom-exit:A-1", sha: sha(GROOMED), exit: "split" });
    await wakeReadyLow(w.ctx, "p");
    expect(w.told).toEqual([]);
  });
});
