import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { applyStageProjections, moveStageVia } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "todo", name: "Todo" },
  { id: "doing", name: "In Progress" },
  { id: "review", name: "In Review" },
  { id: "done", name: "Done" },
];
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const config = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "A", api_key_env: "KEY_ONE", states },
    two: { kind: "linear", workspace: "w", team: "A", api_key_env: "KEY_TWO", states },
  },
  projects: { p1: { repo: "x/one", connection: "one" }, p2: { repo: "x/two", connection: "two" } },
} satisfies Config;
const A1 = LinearId.parse("A-1");

function setup() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const one = new FakeTracker(STATES);
  const two = new FakeTracker(STATES);
  one.put("A-1", "In Progress");
  two.put("A-1", "In Progress");
  const { factory } = fakeFactory({ one, two });
  const run = (env: Record<string, string | undefined> = { KEY_ONE: "k1", KEY_TWO: "k2" }) =>
    applyStageProjections({ store, clock, logger: new MemoryLogger(clock), config, env, factory });
  const setStates = (t: FakeTracker) => t.calls.filter((c) => c.op === "setState");
  return { store, one, two, run, setStates };
}

/** A card at `stage` that devd stored and has not yet told the tracker. */
function stored(t: ReturnType<typeof setup>, to: "in_review" | "in_progress" | "todo") {
  t.store.setCardStage("A-1", "todo", to, "test", { connection: "one" });
}

describe("applyStageProjections", () => {
  test("sends a stored stage once and records what it wrote", async () => {
    const t = setup();
    stored(t, "in_review");
    expect(await t.run()).toEqual([]);
    expect(t.one.cards.get("A-1")?.state.name).toBe("In Review");
    expect(t.store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
    const calls = t.one.calls.length;
    expect(await t.run()).toEqual([]);
    expect(t.setStates(t.one)).toHaveLength(1);
    expect(t.one.calls.length).toBe(calls);
  });

  test("a failed send warns, keeps the stored stage and is sent again", async () => {
    const t = setup();
    stored(t, "in_review");
    t.one.failOps.add("setState");
    const warnings = await t.run();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not move A-1");
    expect(t.store.cardStage("A-1")).toBe("in_review");
    expect(t.store.cardTrackerRow("A-1")?.written_stage).toBeNull();
    t.one.failOps.clear();
    expect(await t.run()).toEqual([]);
    expect(t.store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
  });

  test("a missing key warns and leaves the stage to send", async () => {
    const t = setup();
    stored(t, "in_review");
    const warnings = await t.run({});
    expect(warnings[0]).toContain("KEY_ONE");
    expect(t.store.cardTrackerRow("A-1")?.written_stage).toBeNull();
  });

  test("a review with a key leaves a card that landed on the connection alone", async () => {
    const t = setup();
    t.one.put("A-1", "Done");
    t.two.put("A-1", "In Progress");
    t.store.appendEvent("card.landed", { card: "A-1", connection: "one" });
    const cache = {
      store: t.store,
      clock: new FakeClock(1),
      logger: new MemoryLogger(new FakeClock(1)),
    };
    const { factory } = fakeFactory({ one: t.one, two: t.two });
    const open = (name: "one" | "two") => {
      const built = buildConnection(
        {},
        { name, connection: config.connections[name] },
        { KEY_ONE: "k1", KEY_TWO: "k2" },
        factory,
      );
      if (!built.ok) throw new Error(built.error.kind);
      return built.value;
    };
    expect(await moveStageVia(cache, open("one"), A1, "in_review", "review")).toBeNull();
    expect(t.setStates(t.one)).toHaveLength(0);
    expect(t.one.cards.get("A-1")?.state.name).toBe("Done");
    // The same card id on the other connection has not landed and moves.
    expect(await moveStageVia(cache, open("two"), A1, "in_review", "review")).toBeNull();
    expect(t.two.cards.get("A-1")?.state.name).toBe("In Review");
  });
});
