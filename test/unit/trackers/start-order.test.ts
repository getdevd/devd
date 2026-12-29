import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type Connection, type RankKey } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import {
  listBacklog,
  listCards,
  openConnection,
  readOpenCards,
} from "../../../src/trackers/cards.ts";
import * as rank from "../../../src/trackers/rank.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Card = Parameters<typeof rank.compareCards>[0];

const card = (id: string, over: Partial<Card> = {}): Card => ({
  id: LinearId.parse(`MOX-${id}`),
  priority: 0,
  kind: null,
  blocks: [],
  milestone: null,
  milestoneOrder: null,
  projectId: null,
  createdAt: 100,
  ...over,
});

const gates = (started: boolean, open = true) => [{ id: LinearId.parse("MOX-900"), open, started }];

/** The start order of cards; empty where the function does not exist, so the base fails by assertion. */
const startIds = (cards: Card[]) => {
  try {
    return rank.startOrder(cards).map((c) => c.id);
  } catch {
    return [];
  }
};

describe("startOrder", () => {
  const blocker = card("1", { priority: 4, blocks: gates(true) });
  const started = card("2", { priority: 1, started: true });
  const pinned = card("3", { priority: 3 });
  const urgent = card("4", { priority: 1 });

  test("a blocker comes before a started card, a pinned card and a priority 1 card", () => {
    const ordered = rank.pinnedFirst(
      rank.orderReady([urgent, started, blocker, pinned], new Map()),
      [String(pinned.id)],
      new Set(),
    );
    expect(startIds(ordered)).toEqual([blocker.id, started.id, pinned.id, urgent.id]);
  });

  test("a blocks entry that is not started or not open gives no precedence", () => {
    for (const other of [
      card("1", { priority: 4, blocks: gates(false) }),
      card("1", { priority: 4, blocks: gates(true, false) }),
    ]) {
      const ordered = rank.orderReady([other, urgent, pinned], new Map());
      expect(startIds(ordered)).toEqual([urgent.id, pinned.id, other.id]);
    }
  });

  test("with the legacy keys and no blocker key, orderReady keeps the order of before", () => {
    const legacy: RankKey[] = ["urgent", "milestone", "bug", "priority", "unblocks", "age"];
    const cards = [
      card("1", { priority: 3, createdAt: 5 }),
      card("2", { priority: 1, createdAt: 9 }),
      card("3", { priority: 3, kind: "bug", createdAt: 7 }),
      card("4", { priority: 0, createdAt: 1 }),
    ];
    expect(rank.orderReady(cards, new Map(), legacy).map((c) => String(c.id))).toEqual([
      "MOX-2",
      "MOX-3",
      "MOX-1",
      "MOX-4",
    ]);
  });

  test("two blockers: a started one comes first, then the rank keys decide", () => {
    const plain = card("1", { priority: 1, blocks: gates(true) });
    const running = card("2", { priority: 4, blocks: gates(true), started: true });
    const other = card("3", { priority: 2, blocks: gates(true) });
    const ordered = rank.orderReady([plain, running, other], new Map());
    expect(startIds(ordered)).toEqual([running.id, plain.id, other.id]);
  });

  test("the default list starts with blocker", () => {
    expect(rank.DEFAULT_RANK_KEYS[0]).toBe("blocker");
  });

  test("a cycle of blocks reads one level and does not loop", () => {
    const a = card("1", { blocks: gates(true) });
    const b = card("2", { blocks: gates(true) });
    expect(startIds([a, b])).toEqual([a.id, b.id]);
  });
});

describe("rank config", () => {
  const base = { connections: {}, projects: {} };
  test("blocker is a rank key and a repeat is refused", () => {
    expect(Config.safeParse({ ...base, rank: { keys: ["blocker", "age"] } }).success).toBe(true);
    expect(
      Config.safeParse({ ...base, rank: { keys: ["blocker", "age", "blocker"] } }).success,
    ).toBe(false);
  });
});

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress", type: "started" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];

function setup(keys?: string[]) {
  const fake = new FakeTracker(STATES);
  const config = Config.parse({
    connections: { c: connection },
    projects: { p: { repo: "r", connection: "c" } },
    ...(keys === undefined ? {} : { rank: { keys } }),
  });
  const open = openConnection(config, "p", { K: "key" }, fakeFactory({ c: fake }).factory);
  if (!open.ok) throw new Error(open.error.kind);
  return { fake, open: open.value };
}

async function withStore<T>(run: (cache: { store: Store; clock: FakeClock }) => Promise<T>) {
  const clock = new FakeClock();
  const store = Store.open(join(tempDir(), "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return await run({ store: store.value, clock });
  } finally {
    store.value.close();
  }
}

const linkBlocker = (fake: FakeTracker, blocker: string, needing: string) =>
  fake.addBlocks(LinearId.parse(blocker), LinearId.parse(needing));

const KEY_SETS: (string[] | undefined)[] = [undefined, ["urgent", "priority", "age"]];

describe("the readers apply the start order", () => {
  for (const keys of KEY_SETS) {
    const label = keys === undefined ? "default keys" : "keys urgent, priority, age";

    test(`ready list: a Todo blocker comes before a priority 1 card (${label})`, async () => {
      const { fake, open } = setup(keys);
      fake.put("A-1", "In Progress");
      fake.put("A-2", "Todo", "B", "", { priority: 4, createdAt: 9 });
      fake.put("A-3", "Todo", "U", "", { priority: 1, createdAt: 1 });
      await linkBlocker(fake, "A-2", "A-1");
      const got = await withStore((cache) => listCards(cache, open, true));
      expect(got.ok && got.value.map((c) => c.id)).toEqual(["A-2", "A-3"]);
    });

    test(`backlog list: a Backlog blocker comes first (${label})`, async () => {
      const { fake, open } = setup(keys);
      fake.put("A-1", "In Progress");
      fake.put("A-2", "Backlog", "B", "", { priority: 4, createdAt: 9 });
      fake.put("A-3", "Backlog", "U", "", { priority: 1, createdAt: 1 });
      await linkBlocker(fake, "A-2", "A-1");
      const got = await withStore((cache) => listBacklog(cache, open));
      expect(got.ok && got.value.map((c) => c.id)).toEqual(["A-2", "A-3"]);
    });

    test(`reader order: B, then started S, then U (${label})`, async () => {
      const { fake, open } = setup(keys);
      fake.put("A-1", "In Progress", "X", "", { priority: 3 });
      fake.put("A-2", "Todo", "B", "", { priority: 4, createdAt: 9 });
      fake.put("A-3", "In Progress", "S", "", { priority: 4, createdAt: 9 });
      fake.put("A-4", "Todo", "U", "", { priority: 1, createdAt: 1 });
      await linkBlocker(fake, "A-2", "A-1");
      const order = await withStore(async (cache) => {
        const read = await readOpenCards(cache, open);
        if (!read.ok) throw new Error("read failed");
        const ready = await read.value.ready();
        const all = await read.value.order(["A-4", "A-3", "A-2"]);
        return { ready: ready.ok && ready.value.map((c) => c.id), all };
      });
      expect(order.ready).toEqual(["A-2", "A-4"]);
      expect(order.all.ok && order.all.value).toEqual(["A-2", "A-3", "A-4"]);
    });
  }
});

describe("the tracker derives outgoing blocks from its links", () => {
  test("addBlocks fills blocks with open and started; no link, no entry", async () => {
    const { fake } = setup();
    fake.put("A-1", "In Progress");
    fake.put("A-2", "Todo");
    fake.put("A-3", "Done");
    expect((await fake.card(LinearId.parse("A-2"))).ok).toBe(true);
    await linkBlocker(fake, "A-2", "A-1");
    await linkBlocker(fake, "A-2", "A-3");
    const read = await fake.card(LinearId.parse("A-2"));
    expect(read.ok && read.value.blocks).toEqual([
      { id: LinearId.parse("A-1"), open: true, started: true },
      { id: LinearId.parse("A-3"), open: false, started: false },
    ]);
    const other = await fake.card(LinearId.parse("A-1"));
    expect(other.ok && other.value.blocks).toEqual([]);
  });
});
