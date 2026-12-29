/** Migration 151 gives a stored `unresolved_<id>` key the key of the one workspace that has the id. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import type { CardKeyWorld } from "../../../src/core/card-keys.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORLD: CardKeyWorld = {
  projectNamespace: new Map([["devd", "lower-workspace"]]),
  connectionNamespace: new Map([
    ["personal", "lower-workspace"],
    ["acmeco", "acme-ai"],
  ]),
  readers: (team) => (team === "ZZZ" ? ["lower-workspace"] : []),
};

function cache(db: Database, connection: string, id: string): void {
  db.query(
    `INSERT INTO tracker_cards (connection, linear_id, title, state_id, state_name, url, refreshed_at)
     VALUES (?, ?, 't', 's', 'Todo', 'u', 1)`,
  ).run(connection, id);
}

function need(db: Database, card: string): void {
  db.query("INSERT INTO events (at, kind, data) VALUES (1, 'owner_need.added', ?)").run(
    JSON.stringify({ card, what: "a key" }),
  );
}

test("a key without a workspace takes the one workspace that holds its id", () => {
  const path = join(tempDir(), "old.db");
  const db = new Database(path);
  db.run("PRAGMA foreign_keys = ON");
  const before = MIGRATIONS.length - 1;
  for (const m of MIGRATIONS.slice(0, before)) {
    db.run(m.sql);
    m.after?.(db, 10);
  }
  db.run(`PRAGMA user_version = ${before}`);
  cache(db, "personal", "AGX-108");
  cache(db, "personal", "AGX-9");
  cache(db, "acmeco", "AGX-9");
  for (const id of ["AGX-108", "AGX-9", "ZZZ-1"]) {
    need(db, `unresolved_${id}`);
    db.query("INSERT INTO cards (card_id, repo) VALUES (?, '/r')").run(`unresolved_${id}`);
  }
  db.close();

  const opened = Store.open(path, new FakeClock(20), { cardKeyWorld: WORLD });
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();

  const read = new Database(path, { readonly: true });
  const col = (sql: string) =>
    z
      .array(z.object({ v: z.string() }))
      .parse(read.query(sql).all())
      .map((r) => r.v);
  expect(
    col(
      "SELECT json_extract(data, '$.card') AS v FROM events WHERE kind = 'owner_need.added' ORDER BY id",
    ),
  ).toEqual(["lower-workspace_AGX-108", "unresolved_AGX-9", "unresolved_ZZZ-1"]);
  expect(col("SELECT card_id AS v FROM cards ORDER BY card_id")).toEqual([
    "lower-workspace_AGX-108",
    "unresolved_AGX-9",
    "unresolved_ZZZ-1",
  ]);
  read.close();
});
