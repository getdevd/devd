/** The cached folds are dropped when card ids are rewritten, and by schema 144. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { type CardKeyWorld, migrateCardKeys } from "../../../src/core/card-keys.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { encodeFoldState } from "../../../src/core/fold-state.parser.ts";
import { landingsFold } from "../../../src/core/folds/landings.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { pendingCards } from "../../../src/tick/done.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NS = "lower-workspace";
const WORLD: CardKeyWorld = {
  projectNamespace: new Map([["devd", NS]]),
  connectionNamespace: new Map([["personal", NS]]),
  readers: () => [NS],
};
const SESSION = "00000000-0000-4000-8000-000000000001";

function staleFold(db: Database, card: string, id: number): void {
  const state = new Map([
    ["personal", { landed: new Map([[card, id]]), finished: new Map<string, number>() }],
  ]);
  db.query(
    "INSERT INTO event_folds (name, version, last_id, state) VALUES ('landings', ?, ?, ?)",
  ).run(landingsFold.version, id, encodeFoldState(landingsFold.encode(state)));
}

function rows(path: string, sql: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query(sql).all();
  } finally {
    db.close();
  }
}

/** A store at `version` with a landing event and a `landings` fold row of the same card. */
function oldStore(version: number, eventCard: string, foldCard: string, bare: boolean): string {
  const path = join(tempDir(), "old.db");
  const db = new Database(path);
  for (const m of MIGRATIONS.slice(0, version)) {
    db.run(m.sql);
    m.after?.(db, 10);
  }
  db.run(`PRAGMA user_version = ${version}`);
  if (bare) {
    db.query(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle, cwd,
         status, started_at)
       VALUES (?, 'eng:MOX-5', 'engineer', 'MOX-5', 'devd', 'hq', 'claude', 'h', '/x', 'running', 1)`,
    ).run(SESSION);
    db.query("INSERT INTO cards (card_id, repo) VALUES ('MOX-5', '/repo')").run();
  }
  db.query(`INSERT INTO events (at, kind, data) VALUES (1, 'card.landed', ?)`).run(
    JSON.stringify({ card: eventCard, connection: "personal", seq: 1, commit: "a".repeat(40) }),
  );
  db.query(`INSERT INTO events (at, kind, data) VALUES (2, 'x.cards', ?)`).run(
    JSON.stringify({ cards: [eventCard] }),
  );
  staleFold(db, foldCard, 1);
  db.close();
  return path;
}

test("schema 144 drops a fold row keyed by a bare id", () => {
  const path = oldStore(143, `${NS}_MOX-5`, "MOX-5", false);
  const opened = Store.open(path, new FakeClock(20));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const landed = [...(store.fold(landingsFold).get("personal")?.landed.keys() ?? [])];
  expect(landed).toEqual([`${NS}_MOX-5`]);
  expect(pendingCards({ store }, "personal")).toEqual([`${NS}_MOX-5`]);
  store.close();
});

test("the card-key migration alone leaves no fold row", () => {
  const path = oldStore(121, "MOX-5", "MOX-5", true);
  const db = new Database(path);
  expect(migrateCardKeys(db, WORLD, "test", 20)).not.toBeNull();
  db.close();
  expect(rows(path, "SELECT * FROM event_folds")).toEqual([]);
  const opened = Store.open(path, new FakeClock(21), { cardKeyWorld: WORLD });
  if (!opened.ok) throw new Error(opened.error.kind);
  expect([...(opened.value.fold(landingsFold).get("personal")?.landed.keys() ?? [])]).toEqual([
    `${NS}_MOX-5`,
  ]);
  opened.value.close();
});

test("a card-key migration that throws after its first statement changes nothing", () => {
  const path = oldStore(121, "MOX-5", "MOX-5", true);
  const db = new Database(path);
  // The first rewrite (`$.card`) runs; the second (`$.cards`) aborts.
  db.run(`CREATE TRIGGER boom BEFORE UPDATE ON events
    WHEN json_type(NEW.data, '$.cards') = 'array'
    BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  db.close();
  const events = rows(path, "SELECT id, kind, data FROM events ORDER BY id");
  const folds = rows(path, "SELECT * FROM event_folds ORDER BY name");
  expect(folds.length).toBeGreaterThan(0);
  expect(Store.open(path, new FakeClock(20), { cardKeyWorld: WORLD }).ok).toBe(false);
  expect(rows(path, "SELECT id, kind, data FROM events ORDER BY id")).toEqual(events);
  expect(rows(path, "SELECT * FROM event_folds ORDER BY name")).toEqual(folds);
});
