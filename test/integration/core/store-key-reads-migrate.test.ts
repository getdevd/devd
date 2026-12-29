/**
 * The key-read indexes are added to a store with HQ's row counts while another process
 * appends through `devd hq-store`; then two real `devd poll` processes read by key.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { UNIT_STOPPED } from "../../../src/sessions/done-cleanup.ts";
import { exec, execHeld } from "../../helpers/cli.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(REPO_ROOT, "src/cli/main.ts");
// HQ's row counts.
const EVENTS = 50_000;
const SESSIONS = 1_200;
const NOTICES = 30;
const APPENDS = 20;
// These processes run from source: they are the new code that migrates the store.
const SOURCE = { DEVD_ALLOW_SOURCE_MIGRATION: "1" };
// One devd process: its start and one pass over the HQ-sized store.
const PROCESS_MS = 10_000;
// The appends, one process each, alongside the migrating poll.
const APPENDER_MS = 30_000;
// Older than the 24 h gone window of the poll.
const OUTCOME_AGE_MS = 25 * 3_600_000;
const NEW_METHODS = ["eventWhere", "eventExists", "eachEventNewestFirst", "eventsOfKindSince"];

/** The migrations before the one that adds the key-read indexes: the schema of main. */
function oldMigrations() {
  const at = MIGRATIONS.findIndex((m) => m.indexes !== undefined);
  expect(at).toBeGreaterThan(0);
  return MIGRATIONS.slice(0, at);
}

/** A store at main's schema with HQ's row counts in the tables the poll reads by key. */
function buildOldStore(path: string): void {
  const db = new Database(path, { strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  const now = realClock.now();
  const before = oldMigrations();
  for (const m of before) {
    db.run(m.sql);
    m.after?.(db, now);
  }
  db.run(`PRAGMA user_version = ${before.length}`);
  const ev = db.query("INSERT INTO events (at, kind, data) VALUES (?, ?, ?)");
  const ses = db.query(
    `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
       cwd, status, started_at, final_usage_at, exit_reason)
     VALUES (?, ?, 'engineer', ?, 'p1', 'hq', 'fake', 'h', '/w', 'gone', ?, ?, 'done')`,
  );
  const card = db.query(
    `INSERT INTO tracker_cards (connection, linear_id, title, state_id, state_name, url, refreshed_at)
     VALUES ('c', ?, 't', 's', 'Done', 'u', 1)`,
  );
  const msg = db.query(
    `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at)
     VALUES ('message', 'tl:p1', 'em', ?, ?, NULL)`,
  );
  db.transaction(() => {
    const kinds = [
      (i: number) => ["tick.error", { project: `p${i % 7}`, error: "e", card: null }],
      (i: number) => ["tick.run", { project: `p${i % 7}`, error_events: i % 3, unreachable: [] }],
      (i: number) => ["card.landed", { card: `A-${i}`, connection: "c" }],
      (i: number) => ["tick.act", { key: `k${i}`, session: `s${i}` }],
      (i: number) => ["spec.cap-reminded", { card: `A-${i}`, notice: i, message: i }],
      (i: number) => ["verify.attempt", { card: `A-${i}`, outcome: "passed", gate_s: 60 }],
      (i: number) => ["card.done", { card: `A-${i}`, session: `s${i}` }],
      (i: number) => ["session.start", { session: `s${i}`, card: `A-${i}` }],
    ];
    for (let i = 0; i < EVENTS - SESSIONS - 2 * NOTICES; i++) {
      const [kind, data] = kinds[i % kinds.length]?.(i) ?? ["x.y", {}];
      // The rows end over a day ago: the tick.error window holds none, so the tick does not pause,
      // and no card outcome is inside the gone window, so the poll starts no status child for a
      // gone session. It still reads each gone session's outcome by key, which this test counts.
      ev.run(now - OUTCOME_AGE_MS - (EVENTS - i) * 1_000, String(kind), JSON.stringify(data));
    }
    for (let i = 0; i < SESSIONS; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      ses.run(id, `eng:A-${i}`, `A-${i}`, now - 3_600_000 + i, now - 3_000_000 + i);
      // As on HQ, the unit of each done session was stopped, so the done cleanup skips it.
      ev.run(now - 3_000_000 + i, UNIT_STOPPED, JSON.stringify({ session: id }));
    }
    for (let i = 0; i < 2_137; i++) card.run(`A-${i}`);
    // Spec-cap notices whose reminder is recent: each poll reads one reminder per notice by key.
    for (let n = 1; n <= NOTICES; n++) {
      msg.run(`notice ${n}`, now - 7_200_000);
      ev.run(now - 7_200_000, "spec.cap-noticed", JSON.stringify({ card: `N-${n}`, message: n }));
      ev.run(
        now - 60_000,
        "spec.cap-reminded",
        JSON.stringify({ card: `N-${n}`, notice: n, message: 0 }),
      );
    }
  })();
  db.close();
}

const devd = (home: string, args: readonly string[]) => ({
  cmd: process.execPath,
  args: [MAIN, ...args],
  purpose: `test: devd ${args[0]}`,
  env: childEnv(home, SOURCE),
  cwd: REPO_ROOT,
});

const EventsRead = z.object({
  kind: z.literal("events_read"),
  methods: z.record(z.string(), z.number()),
  zod_rows: z.number(),
});

/** The `events_read` records of the poll log, oldest first. */
function eventsRead(log: string) {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.includes('"events_read"'))
    .map((l) => EventsRead.parse(JSON.parse(l)));
}

test("indexes are added while appends land, and a poll reads at most 500 rows by key", async () => {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { p1: { repo: "/r/o/p1" } },
      machines: { hq: pinnedHq(4) },
    }),
  );
  const path = join(dir, "devd.db");
  buildOldStore(path);

  // The appends run one after the other in their own process, while a poll opens and migrates.
  const script = `for i in $(seq 1 ${APPENDS}); do "$0" "$1" hq-store appendEvent "{\\"kind\\":\\"test.append\\",\\"data\\":{\\"i\\":$i}}" || exit 1; done`;
  const appender = execHeld({
    cmd: "sh",
    args: ["-c", script, process.execPath, MAIN],
    purpose: "test: devd hq-store appends",
    timeoutMs: APPENDER_MS,
    env: childEnv(home, SOURCE),
    cwd: REPO_ROOT,
  });
  const migrate = await exec({ ...devd(home, ["poll"]), timeoutMs: PROCESS_MS });
  const appended = await appender.done;
  expect([appended.exitCode, appended.stderr]).toEqual([0, ""]);
  const replies = appended.stdout.trim().split("\n");
  expect(replies).toHaveLength(APPENDS);
  for (const r of replies) expect(JSON.parse(r)).toMatchObject({ ok: true });
  expect(migrate.exitCode).toBe(0);

  const raw = new Database(path, { readonly: true });
  const stored = z
    .array(z.object({ i: z.number() }))
    .parse(
      raw
        .query(
          "SELECT json_extract(data, '$.i') AS i FROM events WHERE kind = 'test.append' ORDER BY id",
        )
        .all(),
    )
    .map((r) => r.i);
  const version = z
    .object({ user_version: z.number() })
    .parse(raw.query("PRAGMA user_version").get());
  const indexes = z
    .array(z.object({ name: z.string() }))
    .parse(raw.query("SELECT name FROM sqlite_master WHERE type = 'index'").all())
    .map((r) => r.name);
  raw.close();
  expect(stored).toEqual(Array.from({ length: APPENDS }, (_, i) => i + 1));
  expect(version.user_version).toBe(MIGRATIONS.length);
  for (const m of MIGRATIONS) for (const ix of m.indexes ?? []) expect(indexes).toContain(ix.name);

  const first = await exec({ ...devd(home, ["poll"]), timeoutMs: PROCESS_MS });
  expect(first.exitCode).toBe(0);
  const opened = Store.open(path, realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (let i = 0; i < 50; i++) {
    const kinds = ["tick.run", "tick.error", "card.done", "tick.act", "verify.attempt"];
    const kind = kinds[i % kinds.length] ?? "tick.run";
    opened.value.appendEvent(kind, { project: "p1", card: `A-${i}`, error_events: 1, n: i });
  }
  opened.value.close();
  const second = await exec({ ...devd(home, ["poll"]), timeoutMs: PROCESS_MS });
  expect(second.exitCode).toBe(0);

  const records = eventsRead(join(dir, "devd.log"));
  expect(records).toHaveLength(3);
  const last = records.at(-1);
  if (last === undefined) throw new Error("no events_read record");
  const keyed = NEW_METHODS.reduce((n, m) => n + (last.methods[m] ?? 0), 0);
  // The done cleanup reads one stop row of each done session by key.
  expect(keyed).toBeLessThanOrEqual(500 + SESSIONS);
  // One reminder row per notice and one stop row per done session, read by key; the old code
  // read every reminder of the kind and every event of each session.
  // The audit reads the state of its idle-slot wait by key once per pass.
  // The gone check reads the newest card outcome by key once for each gone Engineer row that
  // it has not yet checked, HQ rows included, so each session may add one more read.
  expect(last.methods.eventWhere).toBeGreaterThanOrEqual(NOTICES + SESSIONS + 1);
  expect(last.methods.eventWhere).toBeLessThanOrEqual(NOTICES + 2 * SESSIONS + 1);
  expect(last.methods.sessionEvents ?? 0).toBe(0);
  expect(last.zod_rows).toBe(0);
  // Setup, then the appender limit, which covers the migrating poll, then two poll limits.
}, 55_000);
