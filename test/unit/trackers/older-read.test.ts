import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import * as trackerCards from "../../../src/trackers/cards.ts";
import { moveStage } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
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

type Stage = Parameters<Store["setCardStage"]>[2];

function rig() {
  const clock = new FakeClock(NOW);
  const fake = new FakeTracker(STATES);
  fake.clock = clock;
  const { factory } = fakeFactory({ c: fake });
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const open = trackerCards.openConnection(CONFIG, "p", { K: "k" }, factory);
  if (!open.ok) throw new Error(open.error.kind);
  const cache = { store, clock };
  /** A card that devd wrote at `stage` and that the tracker shows in `shown`. */
  const seed = (id: string, stage: Stage, shown: string) => {
    fake.put(id, shown, `card ${id}`, "", { project: "p" });
    fake.updatedAt.set(id, NOW);
    store.setCardStage(id, "todo", stage, "seed");
    store.setWrittenStage(id, stage);
  };
  /** The card as a pass that read its list now holds it. */
  const snapshot = async (id: string) => {
    const read = await fake.card(LinearId.parse(id));
    if (!read.ok) throw new Error("no card");
    return read.value;
  };
  /** The row a read stored, with the card's version. */
  const remember = (card: Awaited<ReturnType<typeof snapshot>>) =>
    trackerCards.rememberRead(cache, open.value, card);
  const observedMoves = () =>
    store.eventsOfKind("card.moved").filter((e) => JSON.stringify(e).includes("observed"));
  const row = (id: string) => store.trackerCardRowsById(id).find((c) => c.connection === "c");
  return {
    row,
    clock,
    fake,
    store,
    open: open.value,
    cache,
    seed,
    snapshot,
    remember,
    observedMoves,
  };
}

const CASES: readonly (readonly [string, Stage, string, "todo" | "backlog", Stage])[] = [
  ["Canceled to Todo", "canceled", "Canceled", "todo", "todo"],
  ["Backlog to Todo", "backlog", "Backlog", "todo", "todo"],
  ["Todo to Backlog", "todo", "Todo", "backlog", "backlog"],
];

describe("an older read does not undo a move of devd", () => {
  for (const [name, from, shownFrom, to, expected] of CASES) {
    test(name, async () => {
      const r = rig();
      r.seed("A-1", from, shownFrom);
      const old = await r.snapshot("A-1");
      r.clock.advance(5_000);
      const moved = await moveStage(r.cache, r.open, "A-1", to, "test", {
        force: true,
        plainTodo: true,
      });
      expect(moved.failure).toBeNull();
      const before = r.store.eventsOfKind("card.moved").length;
      r.remember(old);
      expect(r.store.cardStage("A-1")).toBe(expected);
      expect(r.row("A-1")?.state_name).toBe(r.fake.cards.get("A-1")?.state.name);
      expect(r.store.eventsOfKind("card.moved")).toHaveLength(before);
      expect(r.observedMoves()).toHaveLength(0);
      expect(r.store.eventsOfKind("card.drift")).toHaveLength(0);
    });
  }

  test("a later cancel by a person is followed", async () => {
    const r = rig();
    r.seed("A-1", "canceled", "Canceled");
    await moveStage(r.cache, r.open, "A-1", "todo", "test", { force: true, plainTodo: true });
    r.clock.advance(5_000);
    const cancel = r.fake.cards.get("A-1")?.state;
    expect(cancel).toBeDefined();
    r.fake.put("A-1", "Canceled", "card A-1", "", { project: "p" });
    r.fake.updatedAt.set("A-1", r.clock.now());
    r.remember(await r.snapshot("A-1"));
    expect(r.store.cardStage("A-1")).toBe("canceled");
    expect(JSON.stringify(r.store.eventsOfKind("card.moved"))).toContain("observed-cancel");
  });

  test("a later move to the backlog by a person is followed", async () => {
    const r = rig();
    r.seed("A-1", "todo", "Todo");
    r.clock.advance(5_000);
    r.fake.put("A-1", "Backlog", "card A-1", "", { project: "p" });
    r.fake.updatedAt.set("A-1", r.clock.now());
    r.remember(await r.snapshot("A-1"));
    expect(r.store.cardStage("A-1")).toBe("backlog");
  });

  test("an equal version updates the cached row", async () => {
    const r = rig();
    r.seed("A-1", "todo", "Todo");
    r.remember(await r.snapshot("A-1"));
    r.fake.put("A-1", "Todo", "a new title", "", {
      project: "p",
      labels: ["a-label"],
      blockedBy: [{ id: LinearId.parse("A-9"), done: false, canceled: false }],
    });
    r.fake.updatedAt.set("A-1", NOW);
    r.remember(await r.snapshot("A-1"));
    expect(r.row("A-1")?.title).toBe("a new title");
    // The row's item holds the labels the scope rule reads; the blockers are read from the tracker.
    expect(r.row("A-1")?.item).toContain("a-label");
  });

  test("a cached row with no version takes the read", async () => {
    const r = rig();
    r.fake.put("A-1", "Todo", "card A-1", "", { project: "p" });
    r.remember(await r.snapshot("A-1"));
    expect(r.row("A-1")?.title).toBe("card A-1");
    r.fake.put("A-1", "Todo", "newer", "", { project: "p" });
    r.fake.updatedAt.set("A-1", NOW);
    r.remember(await r.snapshot("A-1"));
    expect(r.row("A-1")?.title).toBe("newer");
  });
});
