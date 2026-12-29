import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

// test/unit/core runs with card keys: the test setup turns the bare-id compat off.

const conn = (workspace: string): Connection => ({
  kind: "linear",
  workspace,
  team: "X",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
});
const config = {
  connections: { ca: conn("ws-a"), cb: conn("ws-b") },
  projects: {
    pa: { repo: "/a", connection: "ca", owns: { teams: ["X"] } },
    pb: { repo: "/b", connection: "cb", owns: { teams: ["X"] } },
  },
};
const ITEM = JSON.stringify({ id: "X-1", project: null, milestone: null, labels: [] });

type Stage = "backlog" | "todo" | "done";

/** A store with a card X-1 in two workspaces: stored stages and observed stages as given. */
function world(
  stored: { a?: Stage; b?: Stage; bare?: Stage },
  observed: { a?: Stage; b?: Stage } = {},
) {
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const opened = Store.open(path, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.useScope(config);
  const raw = new Database(path);
  const pairs: [string, string][] = [
    ["ca", "a"],
    ["cb", "b"],
  ];
  for (const [c, name] of pairs)
    store.upsertTrackerCard({
      connection: c,
      linear_id: LinearId.parse("X-1"),
      title: name,
      state_id: "s",
      state_name: "Todo",
      url: "u",
      refreshed_at: 1,
      item: ITEM,
    });
  const put = (card: string, stage: Stage | undefined, seen: Stage | undefined) => {
    if (stage !== undefined)
      raw.run("INSERT INTO card_stage (card, stage, seq, set_at) VALUES (?, ?, 1, 1)", [
        card,
        stage,
      ]);
    if (stage !== undefined || seen !== undefined)
      raw.run("INSERT INTO card_tracker (card, observed_stage, drift) VALUES (?, ?, 0)", [
        card,
        seen ?? null,
      ]);
  };
  put("ws-a_X-1", stored.a, observed.a);
  put("ws-b_X-1", stored.b, observed.b);
  if (stored.bare !== undefined) put("X-1", stored.bare, undefined);
  const conns = (rows: { connection: string }[]) => rows.map((r) => r.connection);
  return { store, conns };
}

describe("a card is read at the stage of its own workspace", () => {
  const swaps: [Stage, Stage][] = [
    ["todo", "done"],
    ["done", "todo"],
  ];
  for (const [a, b] of swaps) {
    test(`ws-a ${a}, ws-b ${b}`, () => {
      const w = world({ a, b }, { a, b });
      const other = (s: Stage) => (s === "todo" ? "done" : "todo");
      expect(w.conns(w.store.trackerCardsAt("todo"))).toEqual([a === "todo" ? "ca" : "cb"]);
      expect(w.conns(w.store.trackerCardsAt("done"))).toEqual([a === "done" ? "ca" : "cb"]);
      expect(other(a)).toBe(b);
      expect(w.conns(w.store.readyTrackerCards())).toEqual(a === "todo" ? ["ca"] : ["cb"]);
    });
  }

  test("both stored at todo: the observed stage of each workspace decides", () => {
    const first = world({ a: "todo", b: "todo" }, { a: "todo", b: "backlog" });
    expect(first.conns(first.store.readyTrackerCards())).toEqual(["ca"]);
    const w = world({ a: "todo", b: "todo" }, { a: "backlog", b: "todo" });
    expect(w.conns(w.store.readyTrackerCards())).toEqual(["cb"]);
  });

  test("a bare stage row counts when no key row has the id", () => {
    const dir = tempDir();
    const path = join(dir, "devd.db");
    const opened = Store.open(path, new FakeClock(1_800_000_000_000));
    if (!opened.ok) throw new Error("store");
    opened.value.useScope(config);
    opened.value.upsertTrackerCard({
      connection: "ca",
      linear_id: LinearId.parse("X-1"),
      title: "t",
      state_id: "s",
      state_name: "Todo",
      url: "u",
      refreshed_at: 1,
    });
    new Database(path).run(
      "INSERT OR REPLACE INTO card_stage (card, stage, seq, set_at) VALUES ('X-1', 'done', 1, 1)",
    );
    expect(opened.value.trackerCardsAt("done")).toHaveLength(1);
    expect(opened.value.trackerCardsAt("todo")).toHaveLength(0);
  });
});
