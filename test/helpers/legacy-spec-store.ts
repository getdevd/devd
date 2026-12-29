import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";
import { tempDir } from "./tmp.ts";

/**
 * A store that was made before the spec gate had its own state: it holds the saved text of card
 * `A-1` and one spec review row for each draft, and opens on the migration that backfills the
 * state. The newest draft with a verdict decides, as admission decided before.
 */
export function legacyStore(
  text: string,
  drafts: readonly string[],
  verdict: "PASS" | "FAIL" = "PASS",
  card = "A-1",
): Store {
  const path = join(tempDir(), "d.db");
  const first = Store.open(path, new FakeClock(1_000));
  if (!first.ok) throw new Error(first.error.kind);
  first.value.close();
  const db = new Database(path, { strict: true });
  db.run("DROP TABLE card_state");
  db.run("DROP TABLE state_log");
  db.run("PRAGMA user_version = 134");
  db.query(
    "INSERT INTO card_texts (card_id, connection, title, description, saved_at) VALUES ($card, 'c', 't', $text, 1)",
  ).run({ card, text });
  drafts.forEach((draft, i) => {
    db.query(
      `INSERT INTO spec_reviews (card_id, round, verdict, reply, draft_sha256, draft, at)
       VALUES ($card, $round, $verdict, '', $hash, $draft, 1)`,
    ).run({
      card,
      round: i + 1,
      verdict,
      hash: createHash("sha256").update(draft).digest("hex"),
      draft,
    });
  });
  db.close();
  const reopened = Store.open(path, new FakeClock(1_000));
  if (!reopened.ok) throw new Error(reopened.error.kind);
  return reopened.value;
}
