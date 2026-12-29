import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { readCardState } from "../../../src/sessions/admit.ts";
import { listCards, type OpenConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-prog", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function rig() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const open: OpenConnection = { name: "c", connection, tracker: fake, redact: (t) => t };
  return { store, fake, list: () => listCards({ store, clock }, open, false) };
}

describe("the plain card list reads Done for the last 24 hours only", () => {
  test("Done is read with updatedAt and alone; the open states in full", async () => {
    const r = rig();
    const res = await r.list();
    expect(res.ok).toBe(true);
    const reads = r.fake.calls.filter((c) => c.op === "cardsInStates");
    expect(reads).toEqual([
      { op: "cardsInStates", stateIds: ["s-todo", "s-prog", "s-review"] },
      { op: "cardsInStates", stateIds: ["s-done"], updatedSince: NOW - 24 * HOUR },
    ]);
  });

  test("a card moved to Done in the last 24 hours is observed Done; devd's own stage does not follow", async () => {
    const r = rig();
    r.fake.put("A-1", "In Review");
    r.store.setCardStage("A-1", "todo", "in_review", "seed");
    r.store.setWrittenStage("A-1", "in_review");
    await r.list();
    const warnings: string[] = [];
    expect(readCardState("A-1", { store: r.store }, warnings)).toBe("open");
    r.fake.put("A-1", "Done");
    r.fake.updatedAt.set("A-1", NOW - HOUR);
    const res = await r.list();
    expect(res.ok && res.value.map((c) => String(c.id))).toEqual(["A-1"]);
    expect(r.store.trackerCardRow("A-1")?.state_name).toBe("Done");
    expect(r.store.cardTrackerRow("A-1")?.observed_stage).toBe("done");
    expect(r.store.cardTrackerRow("A-1")?.drift).toBe(1);
    expect(readCardState("A-1", { store: r.store }, warnings)).toBe("open");
  });

  test("a card Done for longer than 24 hours is not listed", async () => {
    const r = rig();
    r.fake.put("A-2", "Done");
    r.fake.updatedAt.set("A-2", NOW - 48 * HOUR);
    const res = await r.list();
    expect(res.ok && res.value).toEqual([]);
  });
});
