import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";
import type { FixtureManifest } from "../helpers/replay-fixture.ts";
import { tempDir } from "../helpers/tmp.ts";

/** The fixture helper, loaded in the test so a base without it fails by assertion. */
async function loadFixture() {
  const mod = await import("../helpers/replay-fixture.ts").catch(() => null);
  expect(mod?.seedReplayStore).toBeDefined();
  if (mod === null) throw new Error("replay fixture helper missing");
  return mod;
}

/** The module under test, loaded inside the test so a base without it fails by assertion. */
async function loadSet() {
  const mod = await import("../../src/replay/set.ts").catch(() => null);
  expect(mod?.selectReplaySet).toBeDefined();
  if (mod === null) throw new Error("replay set module missing");
  return mod;
}

async function candidatesOf(fixture: readonly FixtureManifest[]) {
  const db = join(tempDir(), "devd.db");
  (await loadFixture()).seedReplayStore(db, fixture);
  const opened = Store.open(db, new FakeClock(1));
  if (!opened.ok) throw new Error("open");
  try {
    expect(typeof opened.value.replayCandidates).toBe("function");
    return { db, found: opened.value.replayCandidates() };
  } finally {
    opened.value.close();
  }
}

async function pick(fixture: readonly FixtureManifest[], size: number): Promise<string[]> {
  const { selectReplaySet } = await loadSet();
  const sel = selectReplaySet((await candidatesOf(fixture)).found, size);
  if (!sel.ok) throw new Error(sel.shortfall);
  return sel.chosen.map((c) => c.manifest.run_id);
}

test("size 6 takes one of each class in turn, newest landing first", async () => {
  const { BASE_FIXTURE: base } = await loadFixture();
  expect(await pick(base, 6)).toEqual(["a1", "b1", "c1", "a2", "b2", "a3"]);
});

test("size 8 breaks the tie by manifest id for any insertion order", async () => {
  const { BASE_FIXTURE: base } = await loadFixture();
  const want = ["a1", "b1", "c1", "a2", "b2", "a3", "b3", "a4"];
  let order = [...base];
  for (let i = 0; i < 5; i++) {
    order = [...order.slice(i + 3), ...order.slice(0, i + 3)].reverse();
    expect(await pick(order, 8)).toEqual(want);
  }
});

test("a missing blob, a mismatched sha256 and an unlanded card are never selected", async () => {
  const { BASE_FIXTURE: base } = await loadFixture();
  const newest: FixtureManifest[] = [
    { id: "a9", cls: "a", landedAt: 900, blob: "missing" },
    { id: "a8", cls: "a", landedAt: 800, blob: "bad" },
    { id: "a7", cls: "a", landedAt: 700, landed: false },
  ];
  expect(await pick([...newest, ...base], 10)).toEqual([
    "a1",
    "b1",
    "c1",
    "a2",
    "b2",
    "a3",
    "b3",
    "a4",
    "a5",
    "a6",
  ]);
});

test("a created set keeps the original content and the selection inputs", async () => {
  const { BASE_FIXTURE: base } = await loadFixture();
  const { ReplaySetStore, selectReplaySet } = await loadSet();
  const dir = tempDir();
  const { db, found } = await candidatesOf(base);
  const sel = selectReplaySet(found, 3);
  if (!sel.ok) throw new Error("shortfall");
  new ReplaySetStore(join(dir, "sets")).create("s", 3, sel.chosen);
  const raw = new Database(db);
  raw.run("UPDATE run_manifests SET card_description = 'edited'");
  raw.run("DELETE FROM role_blobs");
  raw.close();
  const set = new ReplaySetStore(join(dir, "sets")).get("s");
  expect(set?.size).toBe(3);
  expect(set?.rule).toBe(
    "group by card class; each group newest landing first, ties by manifest id ascending; take one from each group in turn, classes in name order, until K",
  );
  expect(set?.items.map((i) => [i.manifest_id, i.landed_at])).toEqual([
    ["a1", 600],
    ["b1", 300],
    ["c1", 50],
  ]);
  expect(set?.items[0]?.card_description).toBe("description a1");
  expect(set?.items[0]?.first_message).toBe("first a1");
  expect(set?.items[0]?.blobs["engineer.md"]?.content).toBe("role text of a1");
});

test("a shortfall names the need, the total and each class", async () => {
  const { BASE_FIXTURE: base } = await loadFixture();
  const { selectReplaySet } = await loadSet();
  const few = base.filter((m) => ["a1", "a2", "a3", "b1", "c1"].includes(m.id));
  const sel = selectReplaySet((await candidatesOf(few)).found, 10);
  expect(sel).toEqual({ ok: false, shortfall: "shortfall: need 10, have 5; a: 3, b: 1, c: 1" });
});

test("only a positive whole number is a size", async () => {
  const { parseSize } = await loadSet();
  expect(parseSize("3")).toBe(3);
  for (const bad of ["0", "-1", "2.5", "abc", "", "1e3", " 3"]) expect(parseSize(bad)).toBeNull();
});

test("a second create of the same name is refused and the first set stays", async () => {
  const { BASE_FIXTURE: base } = await loadFixture();
  const { ReplaySetStore, selectReplaySet } = await loadSet();
  const sets = new ReplaySetStore(join(tempDir(), "sets"));
  const sel = selectReplaySet((await candidatesOf(base)).found, 2);
  if (!sel.ok) throw new Error("shortfall");
  sets.create("s", 2, sel.chosen);
  expect(() => sets.create("s", 1, sel.chosen.slice(0, 1))).toThrow("already exists");
  expect(sets.get("s")?.items.length).toBe(2);
  expect(sets.names()).toEqual(["s"]);
});
