import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { openConnection, rememberRead } from "../../../src/trackers/cards.ts";
import type { TrackerCard } from "../../../src/trackers/tracker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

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
  const clock = new FakeClock(1_800_000_000_000);
  const { factory } = fakeFactory({ c: new FakeTracker(STATES) });
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  let upserts = 0;
  const upsert = store.upsertTrackerCard.bind(store);
  store.upsertTrackerCard = (row) => {
    upserts++;
    upsert(row);
  };
  const open = openConnection(CONFIG, "p", { K: "k" }, factory);
  if (!open.ok) throw new Error(open.error.kind);
  const card = (over: Partial<TrackerCard> = {}): TrackerCard => ({
    id: LinearId.parse("A-1"),
    title: "card",
    state: { id: "s-todo", name: "Todo" },
    url: "https://t/A-1",
    rank: 1,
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
  const read = (c: TrackerCard) => rememberRead({ store, clock }, open.value, c);
  const held = () => JSON.parse(store.trackerCardRow("A-1")?.item ?? "{}").updatedAt;
  const title = () => store.trackerCardRow("A-1")?.title;
  return { read, card, held, title, upserts: () => upserts };
}

describe("a read with no update time", () => {
  test("makes no write and keeps the held time", () => {
    const r = rig();
    r.read(r.card({ updatedAt: 5000 }));
    expect(r.upserts()).toBe(1);
    r.read(r.card());
    expect(r.upserts()).toBe(1);
    expect(r.held()).toBe(5000);
  });

  test("writes a changed title and keeps the held time", () => {
    const r = rig();
    r.read(r.card({ updatedAt: 5000 }));
    r.read(r.card({ title: "new title" }));
    expect(r.upserts()).toBe(2);
    expect(r.title()).toBe("new title");
    expect(r.held()).toBe(5000);
  });

  test("a newer time writes and an older time is ignored", () => {
    const r = rig();
    r.read(r.card({ updatedAt: 5000 }));
    r.read(r.card({ updatedAt: 6000 }));
    expect(r.upserts()).toBe(2);
    r.read(r.card({ updatedAt: 4000, title: "old" }));
    expect(r.upserts()).toBe(2);
    expect(r.held()).toBe(6000);
  });

  test("a card with no time on either side is written only when a field differs", () => {
    const r = rig();
    r.read(r.card());
    r.read(r.card());
    expect(r.upserts()).toBe(1);
    r.read(r.card({ title: "x" }));
    expect(r.upserts()).toBe(2);
  });
});
