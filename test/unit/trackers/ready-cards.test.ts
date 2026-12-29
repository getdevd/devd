import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { listCards, openConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two real Linear `issues` responses (scrubbed) for cards A-1 and A-2, where A-1 blocks A-2:
// "open" with A-1 in Backlog, "blocker_done" after A-1 moved to Done.
const FIXTURE = "test/fixtures/linear/ready-cards.json";
// A real read of a card with 11 completed blockers: the first page of 10 is full and
// hasNextPage is true.
const PAGES = "test/fixtures/linear/blocker-pages.json";
// Written by hand in the same shape, because a canceled blocker is not in the captures.
const CANCELED = "test/fixtures/linear/canceled-blocker.json";

async function readyIds(fake: FakeTracker): Promise<string[]> {
  const connection: Connection = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "K",
    states: { ready: "Ready", in_progress: "Ready", in_review: "Ready", done: "Ready" },
  };
  const config: Config = {
    connections: { c: connection },
    projects: { p: { repo: "r", connection: "c" } },
  };
  const open = openConnection(config, "p", { K: "key" }, fakeFactory({ c: fake }).factory);
  if (!open.ok) throw new Error(open.error.kind);
  const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  try {
    const res = await listCards({ store: store.value, clock: new FakeClock() }, open.value, true);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value.map((c) => `${c.id} ${"rank" in c ? c.rank : "none"}`);
  } finally {
    store.value.close();
  }
}

const Capture = z.record(
  z.string(),
  z.object({ data: z.object({ issues: z.object({ nodes: z.array(z.unknown()) }) }) }),
);

function nodesOf(read: Read): unknown[] {
  const Page = z.object({ data: z.object({ issues: z.object({ nodes: z.array(z.unknown()) }) }) });
  const load = (file: string) => Page.parse(JSON.parse(readFileSync(file, "utf8")));
  if (read === "full_page") return load(PAGES).data.issues.nodes;
  if (read === "canceled") return load(CANCELED).data.issues.nodes;
  return Capture.parse(JSON.parse(readFileSync(FIXTURE, "utf8")))[read]?.data.issues.nodes ?? [];
}

/** Parses one read through the adapter's schema and card mapping. */
type Read = "open" | "blocker_done" | "full_page" | "canceled";

async function parsed(read: Read) {
  const linear = await import("../../../src/trackers/linear.ts");
  // Before the adapter parsed these fields, neither export existed.
  expect(Object.keys(linear)).toContain("toCard");
  const { Issue, toCard } = linear;
  const nodes = nodesOf(read);
  return nodes.map((n) => {
    const raw = Issue.parse(n);
    return { raw, card: toCard(raw) };
  });
}

function fakeWith(cards: Awaited<ReturnType<typeof parsed>>) {
  const fake = new FakeTracker([{ id: "s-ready", name: "Ready" }]);
  for (const f of cards)
    fake.cards.set(f.card.id, { ...f.card, state: { id: "s-ready", name: "Ready" } });
  return fake;
}

describe("captured Linear responses", () => {
  test("rank equals sortOrder, and the ranks are distinct", async () => {
    // The sortOrder values as written in each capture, not read back through the adapter.
    const expected: Record<"open" | "blocker_done", Record<string, number>> = {
      open: { "A-2": -406360, "A-1": -405321 },
      blocker_done: { "A-2": -406360, "A-1": -72239 },
    };
    const reads: ("open" | "blocker_done")[] = ["open", "blocker_done"];
    for (const read of reads) {
      const all = await parsed(read);
      expect(Object.fromEntries(all.map((f) => [f.card.id, f.card.rank]))).toEqual(expected[read]);
    }
  });

  test("blockedBy reads the blocker, done only once it is completed", async () => {
    const blocked = async (read: Read) =>
      (await parsed(read)).find((f) => f.card.id === "A-2")?.card.blockedBy;
    expect(await blocked("open")).toEqual([
      { id: LinearId.parse("A-1"), done: false, canceled: false },
    ]);
    expect(await blocked("blocker_done")).toEqual([
      { id: LinearId.parse("A-1"), done: true, canceled: false },
    ]);
  });

  test("with the blocker open only the blocker is ready; once done both are", async () => {
    expect(await readyIds(fakeWith(await parsed("open")))).toEqual(["A-1 -405321"]);
    expect((await readyIds(fakeWith(await parsed("blocker_done")))).sort()).toEqual([
      "A-1 -72239",
      "A-2 -406360",
    ]);
  });

  test("a full page of done blockers with a next page is dropped", async () => {
    const all = await parsed("full_page");
    expect(all[0]?.card.id).toBe(LinearId.parse("A-1"));
    expect(all[0]?.card.blockedBy.length).toBe(10);
    expect(all[0]?.card.blockedBy.every((b) => b.done)).toBe(true);
    expect(all[0]?.card.blockersComplete).toBe(false);
    expect(await readyIds(fakeWith(all))).toEqual([]);
  });

  test("a canceled blocker counts as done and the card is kept", async () => {
    const all = await parsed("canceled");
    expect(all[0]?.card.blockedBy).toEqual([
      { id: LinearId.parse("A-30"), done: true, canceled: true },
    ]);
    expect(await readyIds(fakeWith(all))).toEqual(["A-4 -2"]);
  });

  test("a blocker and a blocked card in Linear's duplicate type are closed", async () => {
    const { Issue, toCard } = await import("../../../src/trackers/linear.ts");
    const node = z.record(z.string(), z.unknown()).parse(structuredClone(nodesOf("canceled")[0]));
    const page = { hasNextPage: false, endCursor: null };
    const issue = Issue.parse({
      ...node,
      inverseRelations: {
        nodes: [{ type: "blocks", issue: { identifier: "A-30", state: { type: "duplicate" } } }],
        pageInfo: page,
      },
      relations: {
        nodes: [
          { type: "blocks", relatedIssue: { identifier: "A-31", state: { type: "duplicate" } } },
        ],
        pageInfo: page,
      },
    });
    const card = toCard(issue);
    expect(card.blockedBy).toEqual([{ id: LinearId.parse("A-30"), done: true, canceled: false }]);
    expect(card.blocks).toEqual([{ id: LinearId.parse("A-31"), open: false, started: false }]);
  });

  test("a done blocker and an open one drop the card; no blocker keeps it", async () => {
    const fake = new FakeTracker([{ id: "s-ready", name: "Ready" }]);
    const blocker = (done: boolean) => ({ id: LinearId.parse("A-20"), done });
    fake.put("A-1", "Ready", "x", "", { rank: 1, blockedBy: [blocker(true), blocker(false)] });
    fake.put("A-2", "Ready", "x", "", { rank: 2, blockedBy: [blocker(true)] });
    fake.put("A-3", "Ready", "x", "", { rank: 3 });
    expect(await readyIds(fake)).toEqual(["A-2 2", "A-3 3"]);
  });
});

describe("ready cards by priority", () => {
  test("priority first (1 to 4, none last), then older, then id; rank does not order", async () => {
    const fake = new FakeTracker([{ id: "s-ready", name: "Ready" }]);
    fake.put("A-1", "Ready", "x", "", { rank: 1, createdAt: 1 });
    fake.put("A-2", "Ready", "x", "", { rank: 9, priority: 3, createdAt: 2 });
    fake.put("A-3", "Ready", "x", "", { rank: 5, priority: 1, createdAt: 9 });
    fake.put("A-4", "Ready", "x", "", { rank: 2, priority: 1, createdAt: 3 });
    fake.put("A-5", "Ready", "x", "", { rank: 3, priority: 2, createdAt: 4 });
    fake.put("A-6", "Ready", "x", "", { rank: 4, priority: 4, createdAt: 5 });
    fake.put("A-31", "Ready", "x", "", { rank: 1, priority: 4, createdAt: 8 });
    fake.put("A-30", "Ready", "x", "", { rank: 10, priority: 4, createdAt: 8 });
    const ids = (await readyIds(fake)).map((s) => s.split(" ")[0]);
    expect(ids).toEqual(["A-4", "A-3", "A-5", "A-2", "A-6", "A-30", "A-31", "A-1"]);
  });
});
