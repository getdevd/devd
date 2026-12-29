/** Schema 143 gives the backlog its own stage and labels each card that was sent there. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Row = { card: string; stage: string; seq: number; set_at: number };

test("a todo card sent to the backlog becomes backlog; nothing else changes", () => {
  const path = join(tempDir(), "old.db");
  const old = new Database(path);
  for (const m of MIGRATIONS.slice(0, 142)) {
    old.run(m.sql);
    m.after?.(old, 10);
  }
  old.run("PRAGMA user_version = 142");
  const stage = old.query("INSERT INTO card_stage (card, stage, seq, set_at) VALUES (?, ?, ?, ?)");
  stage.run("A-1", "todo", 3, 111);
  stage.run("A-2", "todo", 4, 222);
  stage.run("A-3", "todo", 5, 333);
  stage.run("A-4", "in_progress", 6, 444);
  const tracker = old.query(
    "INSERT INTO card_tracker (card, written_stage, drift) VALUES (?, ?, 0)",
  );
  tracker.run("A-1", "backlog");
  tracker.run("A-2", "todo");
  tracker.run("A-4", "backlog");
  // The old table refuses the new stage.
  expect(() => stage.run("A-9", "backlog", 1, 1)).toThrow();
  const events = old.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()?.n;
  old.close();

  const rows = (s: Store): Row[] =>
    s.listCardStages().map(({ card, stage, seq, set_at }) => ({ card, stage, seq, set_at }));
  const opened = Store.open(path, new FakeClock(10));
  if (!opened.ok) throw new Error(opened.error.kind);
  const first = rows(opened.value);
  expect(first).toEqual([
    { card: "A-1", stage: "backlog", seq: 3, set_at: 111 },
    { card: "A-2", stage: "todo", seq: 4, set_at: 222 },
    { card: "A-3", stage: "todo", seq: 5, set_at: 333 },
    { card: "A-4", stage: "in_progress", seq: 6, set_at: 444 },
  ]);
  expect(opened.value.eventsOfKind("card.moved")).toHaveLength(0);
  opened.value.close();

  const again = Store.open(path, new FakeClock(10));
  if (!again.ok) throw new Error(again.error.kind);
  expect(rows(again.value)).toEqual(first);
  expect(again.value.eventsOfKind("card.moved")).toHaveLength(0);
  expect(events).toBe(0);
  again.value.close();
});
