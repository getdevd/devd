/** Schema 122 rewrites every stored card id to `<namespace>_<id>` by the rules of D7. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import type { CardKeyWorld } from "../../../src/core/card-keys.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { parseCardKey } from "../../../src/core/ids.ts";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PERSONAL = "lower-workspace";
const ACMECO = "acme-ai";

const WORLD: CardKeyWorld = {
  projectNamespace: new Map([
    ["devd", PERSONAL],
    ["project-two-demo", ACMECO],
  ]),
  connectionNamespace: new Map([
    ["personal", PERSONAL],
    ["acmeco", ACMECO],
  ]),
  readers: (team) => {
    if (team === "MOX") return [PERSONAL];
    if (team === "FRX") return [ACMECO];
    if (team === "AGX") return [ACMECO, PERSONAL];
    return [];
  },
};

const R1 = "/repo/r1";
const S = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function session(
  db: Database,
  n: number,
  card: string,
  project: string | null,
  status: string,
  cwd = "/x",
): void {
  db.query(
    `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle, cwd,
       status, started_at)
     VALUES ($id, $name, 'engineer', $card, $project, 'hq', 'claude', $id, $cwd, $status, 1)`,
  ).run({ id: S(n), name: `eng:${card}`, card, project, cwd, status });
}

function review(db: Database, card: string): void {
  db.query(
    `INSERT INTO spec_reviews (card_id, round, verdict, reply, draft_sha256, at)
     VALUES (?, 1, 'PASS', 'ok', 'x', 1)`,
  ).run(card);
}

function cached(db: Database, connection: string, id: string): void {
  db.query(
    `INSERT INTO tracker_cards (connection, linear_id, title, state_id, state_name, url, refreshed_at)
     VALUES (?, ?, 't', 's', 'Todo', 'u', 1)`,
  ).run(connection, id);
}

function oldStore(live: boolean): string {
  const path = join(tempDir(), "old.db");
  const db = new Database(path);
  db.run("PRAGMA foreign_keys = ON");
  for (const m of MIGRATIONS.slice(0, 121)) {
    db.run(m.sql);
    m.after?.(db, 10);
  }
  db.run("PRAGMA user_version = 121");
  session(db, 1, "MOX-5", "devd", "running");
  review(db, "MOX-5");
  db.query("INSERT INTO cards (card_id, repo) VALUES ('MOX-5', ?)").run(R1);
  cached(db, "acmeco", "AGX-41");
  session(db, 2, "AGX-41", "project-two-demo", "running");
  review(db, "AGX-41");
  cached(db, "personal", "AGX-7");
  cached(db, "acmeco", "AGX-7");
  session(db, 3, "AGX-7", "devd", "gone", `${R1}/.devd/worktrees/AGX-7`);
  session(db, 4, "AGX-7", live ? "project-two-demo" : null, "running", "/other");
  db.query("INSERT INTO cards (card_id, repo) VALUES ('AGX-7', ?)").run(R1);
  db.query(
    `INSERT INTO events (at, kind, data) VALUES (1, 'x.y', '{"card":"AGX-7","project":"devd"}')`,
  ).run();
  db.query(
    `INSERT INTO messages (type, from_addr, to_addr, text, created_at)
     VALUES ('message', 'tl:devd', 'eng:AGX-7', 'hi', 1)`,
  ).run();
  db.query(
    `INSERT INTO gaps (project, cause_kind, resource, state, cards) VALUES ('devd', 'k', 'r', 'open', ?)`,
  ).run(JSON.stringify(["AGX-7", "MOX-1"]));
  db.query(
    `INSERT INTO worktrees (card_id, machine, path, branch, created_at)
     VALUES ('AGX-7', 'hq', ?, 'devd/AGX-7', 1)`,
  ).run(`${R1}/.devd/worktrees/AGX-7`);
  db.query("INSERT INTO cards (card_id, repo) VALUES ('ZZZ-1', ?)").run(R1);
  session(db, 5, "legacy_x", "devd", "gone");
  review(db, "legacy_x");
  db.close();
  return path;
}

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(20), { cardKeyWorld: WORLD });
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function rows(path: string, sql: string): Record<string, unknown>[] {
  const db = new Database(path, { readonly: true });
  try {
    return z.array(z.record(z.string(), z.unknown())).parse(db.query(sql).all());
  } finally {
    db.close();
  }
}

test("D7 gives each card the key its evidence names and leaves the rest unresolved", () => {
  const path = oldStore(true);
  const counts = Object.fromEntries(
    rows(
      path,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).map((t) => [
      String(t.name),
      Number(rows(path, `SELECT count(*) AS n FROM "${String(t.name)}"`)[0]?.n),
    ]),
  );
  open(path).close();
  const after = (sql: string) => rows(path, sql).map((r) => Object.values(r)[0]);
  expect(after("SELECT card_id FROM spec_reviews ORDER BY card_id")).toEqual([
    `${ACMECO}_AGX-41`,
    `${PERSONAL}_MOX-5`,
    "unresolved_legacy_x",
  ]);
  expect(after(`SELECT name FROM sessions WHERE session_id = '${S(5)}'`)).toEqual([
    "eng:unresolved_legacy_x",
  ]);
  expect(after(`SELECT card_id FROM sessions WHERE session_id = '${S(3)}'`)).toEqual([
    `${PERSONAL}_AGX-7`,
  ]);
  expect(after(`SELECT name FROM sessions WHERE session_id = '${S(4)}'`)).toEqual([
    `eng:${ACMECO}_AGX-7`,
  ]);
  expect(after("SELECT card_id FROM cards ORDER BY card_id")).toEqual([
    `${PERSONAL}_MOX-5`,
    "unresolved_AGX-7",
    "unresolved_ZZZ-1",
  ]);
  expect(after("SELECT json_extract(data, '$.card') FROM events WHERE kind = 'x.y'")).toEqual([
    "unresolved_AGX-7",
  ]);
  expect(after("SELECT to_addr FROM messages")).toEqual(["eng:unresolved_AGX-7"]);
  expect(after("SELECT cards FROM gaps")).toEqual([
    JSON.stringify(["unresolved_AGX-7", `${PERSONAL}_MOX-1`]),
  ]);
  expect(after("SELECT card_id || ' ' || path || ' ' || branch FROM worktrees")).toEqual([
    `${PERSONAL}_AGX-7 ${R1}/.devd/worktrees/AGX-7 devd/AGX-7`,
  ]);
  expect(after("SELECT linear_id FROM tracker_cards ORDER BY linear_id")).toEqual([
    "AGX-41",
    "AGX-7",
    "AGX-7",
  ]);
  for (const sql of [
    "SELECT card_id FROM cards",
    "SELECT card_id FROM sessions",
    "SELECT card_id FROM worktrees",
  ])
    for (const v of after(sql)) expect(parseCardKey(String(v))).not.toBeNull();
  // Counts: every table as before, `events` one more.
  const now = Object.fromEntries(
    Object.keys(counts).map((t) => [
      t,
      Number(rows(path, `SELECT count(*) AS n FROM "${t}"`)[0]?.n),
    ]),
  );
  expect(now).toEqual({ ...counts, events: (counts.events ?? 0) + 1 });
  const audit = JSON.parse(
    String(rows(path, "SELECT data FROM events WHERE kind = 'store.card-keys-migrated'")[0]?.data),
  );
  expect(Object.keys(audit.inferred)).toEqual(["AGX-41"]);
  expect(audit.unresolved["unresolved_AGX-7"]).toBeGreaterThan(0);
  expect(audit.before.events).toBe(counts.events);
});

test("a second open changes nothing", () => {
  const path = oldStore(true);
  open(path).close();
  const snapshot = rows(path, "SELECT * FROM events ORDER BY id");
  open(path).close();
  expect(rows(path, "SELECT * FROM events ORDER BY id")).toEqual(snapshot);
});

test("a live session with no project fails the open and leaves the old schema", () => {
  const path = oldStore(false);
  const opened = Store.open(path, new FakeClock(20), { cardKeyWorld: WORLD });
  expect(opened.ok).toBe(false);
  expect(rows(path, "PRAGMA user_version")[0]?.user_version).toBe(121);
  expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(122);
});
