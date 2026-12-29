import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

describe("store join of stage rows", () => {
  test("a pair is joined once and an unresolved row stays", () => {
    const path = join(tempDir(), "devd.db");
    const first = Store.open(path, new FakeClock(NOW));
    if (!first.ok) throw new Error(first.error.kind);
    first.value.close();
    const raw = new Database(path);
    const row = (card: string, stage: string, written: string, drift = 0) => {
      raw.run("INSERT INTO card_stage (card, stage, seq, set_at) VALUES (?, ?, 1, ?)", [
        card,
        stage,
        NOW,
      ]);
      raw.run(
        "INSERT INTO card_tracker (card, written_stage, drift, drift_since) VALUES (?, ?, ?, ?)",
        [card, written, drift, drift > 0 ? NOW : null],
      );
    };
    row("A-1", "todo", "todo", 1);
    row("w_A-1", "done", "todo");
    row("unresolved_A-1", "todo", "todo");
    raw.run("PRAGMA user_version = 146");
    raw.close();

    const events = () => {
      const db = new Database(path, { readonly: true });
      const n = db
        .query<{ data: string }, []>(
          "SELECT data FROM events WHERE kind = 'store.stage-rows-joined'",
        )
        .all();
      db.close();
      return n;
    };
    for (const pass of [1, 2]) {
      const opened = Store.open(path, new FakeClock(NOW + pass));
      if (!opened.ok) throw new Error(opened.error.kind);
      const s = opened.value;
      expect(
        s
          .listCardStages()
          .map((c) => c.card)
          .sort(),
      ).toEqual(["unresolved_A-1", "w_A-1"]);
      expect(
        s
          .listCardTrackers()
          .map((c) => c.card)
          .sort(),
      ).toEqual(["unresolved_A-1", "w_A-1"]);
      const joined = s.cardTrackerRow("w_A-1");
      expect(s.cardStage("w_A-1")).toBe("done");
      expect(joined?.written_stage).toBe("done");
      expect(joined?.drift).toBe(0);
      expect(s.cardStage("unresolved_A-1")).toBe("todo");
      s.close();
      expect(events()).toHaveLength(1);
      expect(JSON.parse(events()[0]?.data ?? "{}").card).toBe("w_A-1");
    }
  });
});
