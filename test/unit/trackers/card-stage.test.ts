import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import * as trackerCards from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The module is new: on a base without it the tests fail by assertion, not by an import error.
const stageModule = await import("../../../src/trackers/stage.ts").catch(() => null);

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

function rig() {
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(NOW);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  expect(stageModule?.applyStageProjections).toBeDefined();
  expect(typeof store.setCardStage).toBe("function");
  expect(trackerCards.viewOfCard).toBeDefined();
  if (stageModule === null) throw new Error("no stage module");
  const { applyStageProjections, moveStage, moveToBacklog } = stageModule;
  const open = trackerCards.openConnection(CONFIG, "p", { K: "k" }, factory);
  if (!open.ok) throw new Error(open.error.kind);
  const cache = { store, clock };
  /** A card at `stage` that devd last wrote as `stage`, while the tracker shows `shown`. */
  const seed = (id: string, stage: Parameters<Store["setCardStage"]>[2], shown: string) => {
    fake.put(id, shown, `card ${id}`, "", { project: "p" });
    store.setCardStage(id, "todo", stage, "seed");
    store.setWrittenStage(id, stage);
  };
  /** One poll pass: the tracker read of the card, then the projection stage. */
  const pass = async (id: string) => {
    await trackerCards.viewOfCard(cache, open.value, id);
    return applyStageProjections({
      store,
      clock,
      logger: { log: () => {} },
      config: CONFIG,
      env: { K: "k" },
      factory,
    });
  };
  const sends = () => fake.calls.filter((c) => c.op === "setState");
  const shown = (id: string) => fake.cards.get(id)?.state.name;
  return {
    dir,
    path,
    clock,
    fake,
    store,
    open: open.value,
    cache,
    seed,
    pass,
    sends,
    shown,
    applyStageProjections,
    moveStage,
    moveToBacklog,
  };
}

describe("setCardStage and the projection", () => {
  test("a change writes one row, one event and one send; a stale `from` writes nothing", async () => {
    const r = rig();
    r.fake.put("A-1", "In Progress", "card", "", { project: "p" });
    r.store.setCardStage("A-1", "todo", "in_progress", "seed");
    r.store.setWrittenStage("A-1", "in_progress");
    const before = r.store.eventsOfKind("card.moved").length;
    const moved = await r.moveStage(r.cache, r.open, "A-1", "in_review", "test", {
      from: "in_progress",
    });
    expect(moved.changed).toBe(true);
    expect(r.store.listCardStages().filter((s) => s.card === "A-1")).toHaveLength(1);
    expect(r.store.cardStage("A-1")).toBe("in_review");
    expect(r.store.eventsOfKind("card.moved")).toHaveLength(before + 1);
    expect(r.sends()).toHaveLength(1);
    expect(r.shown("A-1")).toBe("In Review");
    expect(r.store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");

    const again = r.store.setCardStage("A-1", "in_progress", "in_review", "late");
    expect(again).toEqual({ changed: false, stage: "in_review" });
    expect(r.store.eventsOfKind("card.moved")).toHaveLength(before + 1);
  });

  test("a failed send leaves written_stage and keeps the stored stage", async () => {
    const r = rig();
    r.fake.put("A-1", "In Progress", "card", "", { project: "p" });
    r.store.setCardStage("A-1", "todo", "in_progress", "seed");
    r.store.setWrittenStage("A-1", "in_progress");
    r.fake.failOps.add("setState");
    const moved = await r.moveStage(r.cache, r.open, "A-1", "in_review", "test");
    expect(moved.failure).not.toBeNull();
    expect(r.store.cardStage("A-1")).toBe("in_review");
    expect(r.store.cardTrackerRow("A-1")?.written_stage).toBe("in_progress");
    // The next projection pass sends it.
    r.fake.failOps.clear();
    await r.pass("A-1");
    expect(r.shown("A-1")).toBe("In Review");
    expect(r.store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
  });
});

describe("the tracker stage is observed, never the truth", () => {
  test("fixture A: a stale In Progress card stays in_progress and sends nothing (A0)", async () => {
    const r = rig();
    r.seed("A-1", "in_progress", "In Progress");
    r.clock.advance(3 * 3_600_000);
    for (let i = 0; i < 100; i++) await r.pass("A-1");
    expect(r.store.cardStage("A-1")).toBe("in_progress");
    expect(r.sends()).toHaveLength(0);
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(0);
  });

  test("fixture A and B: a card a person moved to Todo is sent In Progress once", async () => {
    const r = rig();
    r.seed("A-1", "in_progress", "Todo");
    await trackerCards.viewOfCard(r.cache, r.open, "A-1");
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
    expect(r.store.cardTrackerRow("A-1")?.drift).toBe(1);
    expect(r.store.cardTrackerRow("A-1")?.observed_stage).toBe("todo");
    await r.applyStageProjections({
      store: r.store,
      clock: r.clock,
      logger: { log: () => {} },
      config: CONFIG,
      env: { K: "k" },
      factory: fakeFactory({ c: r.fake }).factory,
    });
    expect(r.sends()).toHaveLength(1);
    expect(r.shown("A-1")).toBe("In Progress");
    for (let i = 0; i < 100; i++) await r.pass("A-1");
    expect(r.store.cardStage("A-1")).toBe("in_progress");
    expect(r.sends()).toHaveLength(1);
    expect(r.store.cardTrackerRow("A-1")?.drift).toBe(0);
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
  });

  test("several reads of one disagreement record one drift event; a write-back resets it", async () => {
    const r = rig();
    r.seed("A-1", "in_progress", "Todo");
    for (let i = 0; i < 4; i++) await trackerCards.viewOfCard(r.cache, r.open, "A-1");
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
    expect(r.store.cardTrackerRow("A-1")?.drift).toBe(1);
    await r.pass("A-1");
    expect(r.shown("A-1")).toBe("In Progress");
    expect(r.store.cardTrackerRow("A-1")?.drift).toBe(0);
  });

  test("a write under the key reaches the row of a card stored under its bare id", () => {
    const r = rig();
    r.store.setCardStage("A-1", "todo", "in_progress", "seed");
    r.store.setWrittenStage("p_A-1", "in_progress");
    expect(r.store.cardTrackerRow("A-1")?.written_stage).toBe("in_progress");
    expect(r.store.listCardTrackers().map((t) => t.card)).toEqual(["A-1"]);
  });

  test("a backlog send that fails keeps the stored backlog stage, and the same command sends again", async () => {
    const r = rig();
    r.seed("A-1", "in_progress", "In Progress");
    r.fake.failOps.add("setState");
    const back = await r.moveToBacklog(r.cache, r.open, "A-1", "test");
    expect(back.ok).toBe(false);
    expect(r.store.cardStage("A-1")).toBe("backlog");
    expect(r.store.cardTrackerRow("A-1")?.written_stage).toBe("in_progress");
    r.fake.failOps.clear();
    const again = await r.moveToBacklog(r.cache, r.open, "A-1", "test");
    expect(again.ok).toBe(true);
    expect(r.shown("A-1")).toBe("Backlog");
    expect(r.store.cardTrackerRow("A-1")?.written_stage).toBe("backlog");
  });

  test("fixture C: a landed card at in_review shown as Todo is sent In Review", async () => {
    const r = rig();
    r.seed("A-1", "in_review", "Todo");
    r.store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    await r.pass("A-1");
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
    expect(r.sends()).toHaveLength(1);
    expect(r.shown("A-1")).toBe("In Review");
    expect(r.store.cardStage("A-1")).toBe("in_review");
  });

  test("a person's cancel sets the stage with the cause observed-cancel and sends nothing", async () => {
    const r = rig();
    r.seed("A-1", "in_progress", "Canceled");
    await r.pass("A-1");
    expect(r.store.cardStage("A-1")).toBe("canceled");
    expect(r.store.eventsOfKind("card.moved").at(-1)?.data.cause).toBe("observed-cancel");
    expect(r.sends()).toHaveLength(0);
    expect(r.store.cardTrackerRow("A-1")?.written_stage).toBe("canceled");
  });

  test("a Done that devd did not write leaves the stage and records one drift event", async () => {
    const r = rig();
    r.seed("A-1", "in_review", "Done");
    await trackerCards.viewOfCard(r.cache, r.open, "A-1");
    expect(r.store.cardStage("A-1")).toBe("in_review");
    expect(r.store.eventsOfKind("card.drift")).toHaveLength(1);
  });
});

describe("the one-time migration", () => {
  test("rows start from the newest card.moved, else from the cached tracker state", () => {
    const r = rig();
    const e = (card: string, state: string) =>
      r.store.appendEvent("card.moved", { card, state, connection: "c" });
    e("M-1", "in_progress");
    e("M-2", "in_review");
    e("M-3", "done");
    e("M-4", "done");
    e("M-4", "in_progress");
    e("M-4", "in_review");
    const cached = (linear_id: string, state_name: string) =>
      r.store.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse(linear_id),
        title: linear_id,
        state_id: "s",
        state_name,
        url: "",
        refreshed_at: NOW,
      });
    cached("M-5", "In Progress");
    cached("M-6", "Something Else");
    cached("M-1", "Done");
    r.store.close();
    const raw = new Database(r.path);
    raw.run("DROP TABLE card_stage");
    raw.run("DROP TABLE card_tracker");
    raw.run("PRAGMA user_version = 138");
    raw.close();
    const reopened = Store.open(r.path, r.clock);
    if (!reopened.ok) throw new Error(reopened.error.kind);
    const rows = new Map(reopened.value.listCardStages().map((s) => [s.card, s.stage]));
    expect(rows.get("M-1")).toBe("in_progress");
    expect(rows.get("M-2")).toBe("in_review");
    expect(rows.get("M-3")).toBe("done");
    expect(rows.get("M-4")).toBe("in_review");
    expect(rows.get("M-5")).toBe("in_progress");
    expect(rows.get("M-6")).toBe("todo");
    expect(rows.size).toBe(6);
    for (const s of reopened.value.listCardStages())
      expect(reopened.value.cardTrackerRow(s.card)).not.toBeNull();
    reopened.value.close();
  });
});

describe("the source reads no tracker stage outside the store and the trackers", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  const src = join(import.meta.dir, "../../../src");
  const all = files(src).map((p) => ({
    p: p.slice(src.length + 1),
    text: readFileSync(p, "utf8"),
  }));
  const outside = all.filter((f) => f.p !== "core/store.ts" && !f.p.startsWith("trackers/"));

  test("no file outside them reads state_name or calls a tracker move", () => {
    expect(outside.filter((f) => f.text.includes("state_name")).map((f) => f.p)).toEqual([]);
    const importsMove = (text: string) =>
      [
        ...text.matchAll(
          /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"[^"]*trackers\/(?:cards|pending)\.ts"/g,
        ),
      ].some((m) => /\b(moveCard|moveCardAside|moveCardVia|returnCard)\b/.test(m[1] ?? ""));
    expect(outside.filter((f) => importsMove(f.text)).map((f) => f.p)).toEqual([]);
    expect(outside.filter((f) => /\.setState\(/.test(f.text)).map((f) => f.p)).toEqual([]);
  });

  test("the removed names have no match in src", () => {
    for (const name of [
      "returnStaleToTodo",
      "returnCardToTodo",
      "cardStageName",
      "returnStale",
      "card.move-pending",
    ])
      expect(all.filter((f) => f.text.includes(name)).map((f) => f.p)).toEqual([]);
  });
});
