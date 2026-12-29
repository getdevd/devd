import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { cardProject, finishedAt } from "../../../src/core/gap.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { cardFinished } from "../../../src/core/owner-need.ts";
import { Store, type TrackerCardRow } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { cardsToObserve, cardsToProject } from "../../../src/trackers/stage.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CONFIG: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
    d: {
      kind: "linear",
      workspace: "w",
      team: "B",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/r", connection: "d" } },
};

/** Counts the rows that each cache read of the store returns, and what a whole-cache read costs. */
const counts = { rows: 0, whole: 0 };
let wholeCostMs = 0;
let clock: FakeClock;
const spies: { mockRestore: () => void }[] = [];
const unpatch = () => {
  for (const s of spies.splice(0)) s.mockRestore();
};
afterEach(unpatch);

function countReads(): void {
  unpatch();
  const P = Store.prototype;
  const tally = (out: TrackerCardRow | TrackerCardRow[] | undefined) => {
    counts.rows += Array.isArray(out) ? out.length : out === undefined ? 0 : 1;
  };
  const whole = P.listTrackerCards;
  const byId = P.trackerCardById;
  const rowsById = P.trackerCardRowsById;
  const row = P.trackerCardRow;
  spies.push(
    spyOn(P, "listTrackerCards").mockImplementation(function (this: Store) {
      const out = whole.call(this);
      tally(out);
      counts.whole += 1;
      clock.advance(wholeCostMs);
      return out;
    }),
    spyOn(P, "trackerCardById").mockImplementation(function (this: Store, id: string) {
      const out = byId.call(this, id);
      tally(out);
      return out;
    }),
    spyOn(P, "trackerCardRowsById").mockImplementation(function (this: Store, id: string) {
      const out = rowsById.call(this, id);
      tally(out);
      return out;
    }),
    spyOn(P, "trackerCardRow").mockImplementation(function (this: Store, id: string) {
      const out = row.call(this, id);
      tally(out);
      return out;
    }),
  );
}

/** A store with `cards` cached cards (each on connection c; the first `twice` also on d) and `stages` stages that want a write. */
function rig(cards: number, stages: number, twice = 0) {
  clock = new FakeClock(NOW);
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let i = 1; i <= cards; i++) {
    const id = LinearId.parse(`A-${i}`);
    const row = {
      linear_id: id,
      title: "t",
      state_id: "s",
      state_name: "Todo",
      url: "",
      refreshed_at: NOW + i,
    };
    store.upsertTrackerCard({ ...row, connection: "c" });
    if (i <= twice) store.upsertTrackerCard({ ...row, connection: "d", refreshed_at: NOW + i + 1 });
  }
  for (let i = 1; i <= stages; i++) {
    store.setWrittenStage(`A-${i}`, "todo");
    store.setCardStage(`A-${i}`, "todo", "in_progress", "seed");
  }
  // Caching a card also gives it a stage row; a cached card with no stage of its own is the common case.
  const raw = new Database(path);
  raw.run(
    "DELETE FROM card_tracker WHERE card IN (SELECT card FROM card_stage WHERE stage = 'todo')",
  );
  raw.run("DELETE FROM card_stage WHERE stage = 'todo'");
  raw.close();
  counts.rows = 0;
  counts.whole = 0;
  wholeCostMs = 0;
  countReads();
  return store;
}

describe("the reads of the tracker card cache", () => {
  test("cardsToProject and cardsToObserve read at most 2 rows per stage, with no whole-cache read", () => {
    const store = rig(2000, 300);
    expect(cardsToProject(store)).toHaveLength(300);
    cardsToObserve(store, NOW + 10 * 60_000);
    expect(counts.whole).toBe(0);
    expect(counts.rows).toBeLessThanOrEqual(1200);
    const small = counts.rows;

    const big = rig(4000, 600);
    cardsToProject(big);
    cardsToObserve(big, NOW + 10 * 60_000);
    expect(counts.whole).toBe(0);
    expect(counts.rows).toBeLessThanOrEqual(2 * small);
    // The two rigs write 6,600 rows one by one: 13-24 s on a loaded host, so the default 10 s is too short.
  }, 120_000);

  test("the keyed reads answer as the whole-cache reads did, for 300 cards", () => {
    const store = rig(400, 0, 50);
    const cfg = CONFIG;
    for (let i = 1; i <= 300; i++) store.setCardStage(`A-${i}`, "todo", "done", "seed");
    const whole = store.listTrackerCards();
    counts.rows = 0;
    counts.whole = 0;
    for (let i = 1; i <= 300; i++) {
      const id = `A-${i}`;
      const held = whole.filter((r) => r.linear_id === id);
      const names = new Set(held.map((r) => r.connection));
      const want = Object.entries(cfg.projects ?? {}).filter(([, p]) =>
        names.has(p.connection ?? ""),
      );
      expect(cardProject(store, cfg, id)).toBe(want.length === 1 ? (want[0]?.[0] ?? null) : null);
      expect(finishedAt(store, cfg, "p", id) !== undefined).toBe(
        held.some((r) => r.connection === "c"),
      );
      expect(cardFinished(store, cfg, id, "q")).toBe(held.some((r) => r.connection === "d"));
    }
    expect(counts.whole).toBe(0);
    // Each of the three reads at most the (one or two) rows of its card.
    expect(counts.rows).toBeLessThanOrEqual(3 * 2 * 300);
    // A card that the cache lacks gives the empty answers.
    expect(cardProject(store, cfg, "A-9999")).toBeNull();
    expect(finishedAt(store, cfg, "p", "A-9999")).toBeUndefined();
    expect(cardFinished(store, cfg, "A-9999", "p")).toBe(false);
  });

  test("sendEmNotice reads the rows of its card only, and names the one connection that holds it", () => {
    const store = rig(400, 0, 50);
    for (let i = 51; i <= 350; i++) expect(store.sendEmNotice(`A-${i}`)).toBe(true);
    expect(counts.whole).toBe(0);
    expect(counts.rows).toBeLessThanOrEqual(300);
    expect(store.eventsOfKind("card.em-notified").at(0)?.data.connection).toBe("c");
    expect(store.sendEmNotice("A-1")).toBe(true);
    expect(store.eventsOfKind("card.em-notified").at(-1)?.data.connection).toBeNull();
  });

  test("a tracker call over 300 cards is timed by its wait, not by cache reads", async () => {
    const store = rig(2000, 300);
    wholeCostMs = 25;
    const fake = new FakeTracker([{ id: "s", name: "Todo" }]);
    const calls = new TickCalls(clock, { budgetMs: 600_000, callMs: 300_000 });
    const timed: { label: string; ms: number }[] = [];
    calls.onCall = (c) => timed.push(c);
    let states = 0;
    const call = calls.call("tracker.states", async () => {
      states += 1;
      await clock.sleep(100);
      return fake.states();
    });
    // The pass step works over the cards while the call is in flight.
    cardsToProject(store);
    cardsToObserve(store, NOW + 10 * 60_000);
    await call;
    expect(states).toBe(1);
    expect(timed).toHaveLength(1);
    expect(timed[0]?.ms).toBeLessThan(1000);
  });
});
