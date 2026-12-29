import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import * as cards from "../../../src/trackers/cards.ts";
import { type OpenConnection, openConnection, rememberRead } from "../../../src/trackers/cards.ts";
import type { TrackerCard } from "../../../src/trackers/tracker.ts";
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
  states: {
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
    canceled: "Canceled",
  },
} satisfies Connection;
const CONFIG: Config = {
  connections: { c: CONN },
  projects: { p: { repo: "/r", connection: "c" } },
};

function rig() {
  const clock = new FakeClock(NOW);
  const { factory } = fakeFactory({ c: new FakeTracker(STATES) });
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const calls = { upsert: 0, observe: 0 };
  const upsert = store.upsertTrackerCard.bind(store);
  const observe = store.observeCardStage.bind(store);
  store.upsertTrackerCard = (row) => {
    calls.upsert++;
    upsert(row);
  };
  store.observeCardStage = (card, stage) => {
    calls.observe++;
    return observe(card, stage);
  };
  const open = openConnection(CONFIG, "p", { K: "k" }, factory);
  if (!open.ok) throw new Error(open.error.kind);
  const logger = new MemoryLogger(clock);
  // Looked up by name, so a build without the hook fails on the assertions, not on the import.
  const hook: unknown = Reflect.get(cards, "setCardWriteLogger");
  if (typeof hook === "function") hook(logger);
  const card = (
    n: number,
    over: { title?: string; state?: TrackerCard["state"] } = {},
  ): TrackerCard => ({
    id: LinearId.parse(`A-${n}`),
    title: `card ${n}`,
    state: { id: "s-todo", name: "Todo" },
    url: `https://t/A-${n}`,
    rank: n,
    priority: 0,
    blockedBy: [],
    blockersComplete: true,
    milestone: null,
    project: null,
    createdAt: 0,
    milestoneOrder: null,
    kind: null,
    projectId: null,
    blocks: [],
    blocksComplete: true,
    ...over,
  });
  const read = (open2: OpenConnection, cards: TrackerCard[]) => {
    for (const c of cards) rememberRead({ store, clock }, open2, c);
  };
  return { store, clock, calls, open: open.value, card, read, logger };
}

describe("the card cache write", () => {
  test("a second pass over unchanged cards makes no write", () => {
    const r = rig();
    const cards = [1, 2, 3].map((n) => r.card(n));
    r.read(r.open, cards);
    expect(r.calls).toEqual({ upsert: 3, observe: 3 });
    r.clock.advance(60_000);
    r.read(r.open, cards);
    r.read(r.open, cards);
    expect(r.calls).toEqual({ upsert: 3, observe: 3 });
    expect(r.logger.lines.filter((l) => l.kind === "card_write")).toHaveLength(3);
  });

  test("a changed card is written once, however often it is read", () => {
    const r = rig();
    r.read(r.open, [r.card(1)]);
    const moved = r.card(1, { title: "new", state: { id: "s-progress", name: "In Progress" } });
    r.read(r.open, [moved]);
    r.read(r.open, [moved]);
    expect(r.calls.upsert).toBe(2);
    expect(r.store.trackerCardRow("A-1")?.title).toBe("new");
    expect(r.store.trackerCardRow("A-1")?.state_name).toBe("In Progress");
    const last = r.logger.lines.filter((l) => l.kind === "card_write").at(-1);
    expect(last?.kind === "card_write" && last.changed.map((c) => c.field)).toEqual([
      "title",
      "state_id",
      "state_name",
      "stage",
    ]);
  });

  test("a cancel reaches the stage though the cached fields match", () => {
    const r = rig();
    r.read(r.open, [r.card(1)]);
    const key = "A-1";
    r.store.setCardStage(key, "todo", "in_progress", "seed", { connection: "c" });
    r.store.setWrittenStage(key, "in_progress");
    r.store.observeCardStage(key, "in_progress");
    const canceled = r.card(1, { state: { id: "s-canceled", name: "Canceled", type: "canceled" } });
    // Cache the canceled fields first without the stage: the row matches, the observation not.
    r.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "card 1",
      state_id: "s-canceled",
      state_name: "Canceled",
      url: "https://t/A-1",
      refreshed_at: NOW,
      item: JSON.stringify({
        id: "A-1",
        project: null,
        projectId: null,
        milestone: null,
        milestoneId: null,
        labels: [],
      }),
    });
    const before = r.calls.upsert;
    // The store set the stage from the cached row; a later read showed an earlier stage.
    r.store.observeCardStage(key, "in_progress");
    r.read(r.open, [canceled]);
    // A stage-only change is one write: the upsert and the log line agree.
    expect(r.calls.upsert).toBe(before + 1);
    const last = r.logger.lines.filter((l) => l.kind === "card_write").at(-1);
    expect(last?.kind === "card_write" && last.changed).toEqual([
      { field: "stage", before: "in_progress", after: "canceled" },
    ]);
    expect(r.store.cardStage(key)).toBe("canceled");
    expect(r.store.cardTrackerRow(key)?.observed_stage).toBe("canceled");
  });

  test("a drift already counted is not written again", () => {
    const r = rig();
    const shown = { id: "s-progress", name: "In Progress" };
    r.read(r.open, [r.card(1, { state: shown })]);
    r.store.setCardStage("A-1", "todo", "in_review", "seed", { connection: "c" });
    r.store.setWrittenStage("A-1", "in_review");
    r.read(r.open, [r.card(1, { state: shown, title: "x" })]);
    const after = r.calls.observe;
    r.read(r.open, [r.card(1, { state: shown, title: "x" })]);
    expect(r.calls.observe).toBe(after);
    for (const l of r.logger.lines) {
      if (l.kind === "card_write") for (const c of l.changed) expect(c.before).not.toBe(c.after);
    }
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
  });
});
