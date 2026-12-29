/** `followupsToTell` reads the events of each card through the kind and card index. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { FOLLOWUPS_TO_TELL_SQL, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const raw = new Database(path);
  return { store: opened.value, raw, path };
}

describe("followupsToTell", () => {
  test("the event lookup searches events_kind_card_connection", () => {
    const { raw } = world();
    const lines = raw
      .query(`EXPLAIN QUERY PLAN ${FOLLOWUPS_TO_TELL_SQL}`)
      .all({ $connection: "c" })
      .map((r) => z.object({ detail: z.string() }).parse(r).detail);
    const search = lines.find((l) => l.includes("events_kind_card_connection"));
    expect(search).toContain("events_kind_card_connection");
    expect(search).toContain("kind=?");
    expect(search).toContain("<expr>=?");
  });

  test("returns the follow-ups of a done, blocked or judged card, oldest first", () => {
    const { store, raw } = world();
    const done = store.addFollowup("c", "C-1", "done card");
    const none = store.addFollowup("c", "C-2", "no event");
    const blocked = store.addFollowup("c", "C-3", "blocked card");
    const other = store.addFollowup("c", "C-4", "event of another card");
    const verdict = store.addFollowup("c", "C-5", "has a verdict");
    expect(none).toBeGreaterThan(done);
    expect(other).toBeGreaterThan(blocked);
    store.appendEvent("card.done", { card: "C-4x", connection: "c" });
    store.appendEvent("card.blocked", { card: "C-3", connection: "c" });
    store.appendEvent("card.done", { card: "C-1", connection: "c" });
    raw.run(
      `INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at)
       VALUES ('C-5', 'abc', 'PASS', '[]', 1)`,
    );
    expect(store.followupsToTell("c").map((f) => f.id)).toEqual([done, blocked, verdict]);
    expect(store.followupsToTell("other")).toEqual([]);
  });
});
