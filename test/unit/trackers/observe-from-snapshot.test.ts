import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;
const CONFIG: Config = {
  connections: { c: CONN },
  projects: { p: { repo: "/r", connection: "c" } },
};

describe("the stage observation takes its cards from the pass's list", () => {
  test("50 due cards in the list make no single card read, and a cancel by a person is taken", async () => {
    const clock = new FakeClock(NOW);
    const fake = new FakeTracker(STATES);
    const { factory } = fakeFactory({ c: fake });
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    for (let n = 1; n <= 50; n++) {
      const id = `A-${n}`;
      // A person canceled the card in the tracker; the others are as devd wrote them.
      fake.put(id, n === 7 ? "Canceled" : "In Review", `card ${id}`, "", { project: "p" });
      store.setCardStage(id, "todo", "in_review", "seed", { connection: "c" });
      store.setWrittenStage(id, "in_review");
      store.observeCardStage(id, "in_review");
    }
    clock.advance(10 * 60 * 1000);
    const before = fake.calls.filter((c) => c.op === "card").length;
    await applyStageProjections({
      store,
      clock,
      logger: { log: () => {} },
      config: CONFIG,
      env: { K: "k" },
      factory,
    });
    expect(fake.calls.filter((c) => c.op === "card").length - before).toBe(0);
    for (let n = 1; n <= 50; n++)
      expect(store.cardTrackerRow(`A-${n}`)?.observed_at).toBe(clock.now());
    expect(store.cardStage("A-7")).toBe("canceled");
    expect(store.cardStage("A-8")).toBe("in_review");
  });
});
