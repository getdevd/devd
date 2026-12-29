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

function rig() {
  const clock = new FakeClock(NOW);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // The pass's own tracker, whose card reads are counted: it lists the cards but reads none alone.
  const bound = (target: object, prop: string | symbol): unknown => {
    const value = Reflect.get(target, prop);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const countedFactory: typeof factory = (...args) =>
    new Proxy(factory(...args), {
      get: (target, prop) =>
        prop === "card"
          ? () => {
              throw new Error("the counted tracker was asked for a single card");
            }
          : bound(target, prop),
    });
  const pass = (counted?: boolean) =>
    applyStageProjections({
      store,
      clock,
      logger: { log: () => {} },
      config: CONFIG,
      env: { K: "k" },
      factory: counted === true ? countedFactory : factory,
      ...(counted === true ? { readFactory: factory } : {}),
    });
  /** A card devd wrote `stage` for, observed at `at`; the tracker shows `shown`. */
  const seed = (id: string, shown: string, at: number | null) => {
    fake.put(id, shown, `card ${id}`, "", { project: "p" });
    store.setCardStage(id, "todo", "in_review", "seed", { connection: "c" });
    store.setWrittenStage(id, "in_review");
    if (at !== null) store.observeCardStage(id, "in_review");
  };
  const reads = () => fake.calls.filter((c) => c.op === "card").length;
  return { clock, fake, store, pass, seed, reads };
}

describe("the single-card read of an open card the poll's list did not refresh", () => {
  test("a card a person closed in the tracker is observed, and its drift is recorded", async () => {
    const r = rig();
    r.seed("A-1", "Done", NOW);
    r.clock.advance(10 * 60 * 1000);
    await r.pass();
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
    // The projection wrote the stage again, so the tracker shows it once more.
    expect(r.fake.cards.get("A-1")?.state.name).toBe("In Review");
    expect(r.store.cardStage("A-1")).toBe("in_review");
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
  });

  test("the cards come from the pass's list, not from single reads of the counted tracker", async () => {
    const r = rig();
    r.seed("A-1", "In Review", NOW);
    r.clock.advance(10 * 60 * 1000);
    await r.pass(true);
    expect(r.store.cardTrackerRow("A-1")?.observed_at).toBe(NOW + 10 * 60 * 1000);
  });

  test("a card observed a minute ago is not read", async () => {
    const r = rig();
    r.seed("A-1", "In Review", NOW);
    r.clock.advance(60 * 1000);
    await r.pass();
    expect(r.store.cardTrackerRow("A-1")?.observed_at).toBe(NOW);
  });

  test("at most 50 cards are observed in one pass, the oldest observation first", async () => {
    const r = rig();
    for (let n = 1; n <= 60; n++) {
      r.seed(`A-${n}`, "In Review", NOW);
      r.clock.advance(1000);
    }
    r.clock.advance(10 * 60 * 1000);
    const before = r.reads();
    await r.pass();
    // The pass's list holds every card, so no card is read alone.
    expect(r.reads() - before).toBe(0);
    expect(r.store.cardTrackerRow("A-1")?.observed_at).toBe(r.clock.now());
    expect(r.store.cardTrackerRow("A-60")?.observed_at).not.toBe(r.clock.now());
  });
});
