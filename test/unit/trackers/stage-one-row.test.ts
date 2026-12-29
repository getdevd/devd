import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import * as trackerCards from "../../../src/trackers/cards.ts";
import { applyStageProjections, moveStage } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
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

beforeEach(() => setBareIdCompat(false));
afterEach(() => setBareIdCompat(true));

function rig() {
  const path = join(tempDir(), "devd.db");
  const clock = new FakeClock(NOW);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const open = trackerCards.openConnection(CONFIG, "p", { K: "k" }, factory);
  if (!open.ok) throw new Error(open.error.kind);
  const cache = { store, clock };
  const raw = new Database(path);
  const row = (card: string, stage: string, written: string | null, drift = 0) => {
    raw.run("INSERT INTO card_stage (card, stage, seq, set_at) VALUES (?, ?, 1, ?)", [
      card,
      stage,
      NOW,
    ]);
    raw.run(
      "INSERT INTO card_tracker (card, written_stage, observed_stage, observed_at, drift, drift_since) VALUES (?, ?, 'todo', ?, ?, ?)",
      [card, written, NOW, drift, drift > 0 ? NOW : null],
    );
  };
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
  return { store, fake, open: open.value, cache, row, pass, sends };
}

describe("one stage row per tracker card", () => {
  test("a pair of rows sends no write", async () => {
    const r = rig();
    r.fake.put("A-1", "Done", "card", "", { project: "p" });
    r.row("A-1", "todo", "todo", 1);
    r.row("w_A-1", "done", "todo");
    await r.pass("A-1");
    await r.pass("A-1");
    expect(r.sends()).toHaveLength(0);
    expect(r.store.listCardStages().filter((s) => s.card.endsWith("A-1"))).toHaveLength(1);
  });

  test("a real stage change is written once, also for a joined pair", async () => {
    const r = rig();
    r.fake.put("A-2", "Todo", "card", "", { project: "p" });
    r.fake.put("A-3", "Todo", "card", "", { project: "p" });
    r.row("w_A-2", "todo", "todo");
    r.row("A-3", "todo", "todo", 1);
    r.row("w_A-3", "done", "todo");
    for (const id of ["A-2", "A-3"]) {
      await r.pass(id);
      r.fake.calls.length = 0;
      const key = `w_${id}`;
      // A keyless access stores the stage and sends nothing: the next pass sends it.
      const keyless: Parameters<typeof moveStage>[1] = {
        name: "c",
        connection: CONN,
        keyless: true,
      };
      await moveStage(r.cache, keyless, id, "in_progress", "test", {
        from: r.store.cardStage(key),
      });
      expect(r.sends()).toHaveLength(0);
      await r.pass(id);
      expect(r.sends()).toHaveLength(1);
      expect(r.fake.cards.get(id)?.state.name).toBe("In Progress");
      await r.pass(id);
      await r.pass(id);
      expect(r.sends()).toHaveLength(1);
    }
  });
});
