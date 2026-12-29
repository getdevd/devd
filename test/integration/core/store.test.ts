import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type CardRow, LATEST_SCHEMA_VERSION, MIGRATIONS, Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { MAX_WORKERS, raceWorkers } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Every real child here: the controlled environment, with a HOME that does not exist. */
const CHILD_ENV = childEnv("/nonexistent/devd-test-home");

function card(id: string, extra: Partial<CardRow> = {}): CardRow {
  return {
    card_id: CardId.parse(id),
    repo: "example-handle2/sandbox",
    card_class: null,
    spawn_time: null,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    ...extra,
  };
}

function openOrThrow(path: string, clock = new FakeClock()): Store {
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

describe("store migrations", () => {
  test("migrations are numbered 1..N with no gaps, so they apply forward only", () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(
      Array.from({ length: MIGRATIONS.length }, (_, i) => i + 1),
    );
    expect(LATEST_SCHEMA_VERSION).toBe(MIGRATIONS.length);
  });

  test("a fresh database reaches the latest schema version", () => {
    const store = openOrThrow(join(tempDir(), "sub", "devd.db"));
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
    store.close();
  });

  test("a database at an older version is migrated forward and keeps its rows", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true });
    const first = MIGRATIONS[0];
    if (first === undefined) throw new Error("no migrations");
    db.run(first.sql);
    db.run("PRAGMA user_version = 1");
    db.run("INSERT INTO cards (card_id, repo) VALUES ('OLD-1', 'r')");
    db.close();
    const store = openOrThrow(path);
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(store.listCards().map((c) => c.card_id)).toEqual([CardId.parse("OLD-1")]);
    store.close();
  });

  test("closing and reopening keeps inserted rows", () => {
    const path = join(tempDir(), "devd.db");
    const clock = new FakeClock(42_000);
    const a = openOrThrow(path, clock);
    a.upsertCard(card("A-1", { card_class: "1-3", input_tokens: 0, wall_time_ms: 1_800_000 }));
    a.appendEvent("card.spawned", { card: "A-1" });
    a.close();
    const b = openOrThrow(path, clock);
    expect(b.listCards()).toEqual([
      card("A-1", { card_class: "1-3", input_tokens: 0, wall_time_ms: 1_800_000 }),
    ]);
    expect(b.listEvents()).toEqual([
      { id: 1, at: 42_000, kind: "card.spawned", data: { card: "A-1" } },
    ]);
    b.close();
  });

  test("a database marked with a newer version is refused, and its file is byte-identical afterwards", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true });
    db.run("CREATE TABLE future (x TEXT)");
    db.run("INSERT INTO future VALUES ('kept')");
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    db.close();
    const before = readFileSync(path);
    const res = Store.open(path, new FakeClock());
    expect(res).toEqual({
      ok: false,
      error: {
        kind: "schema-too-new",
        found: LATEST_SCHEMA_VERSION + 1,
        supported: LATEST_SCHEMA_VERSION,
      },
    });
    const after = readFileSync(path);
    expect(Buffer.compare(before, after)).toBe(0);
    // No journal or WAL file was left behind either: nothing touched the database.
    expect(readdirSync(dirname(path))).toEqual(["devd.db"]);
  });
});

/** Removes a closed database's -wal and -shm files, whether the close left them or not. */
function removeSideFiles(path: string): void {
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

describe("a WAL database that was closed cleanly", () => {
  test("a store closed and opened again keeps its schema and rows", () => {
    const path = join(tempDir(), "devd.db");
    const first = openOrThrow(path);
    first.upsertCard(card("A-1"));
    first.close();
    // Linux removes the -wal and -shm files at a clean close; macOS keeps them. Remove
    // them here, so the reopen takes the same path on every system.
    removeSideFiles(path);
    const again = openOrThrow(path);
    expect(again.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(again.listCards()).toEqual([card("A-1")]);
    again.close();
  });

  test("when the read-only open fails, the version comes from the file header and a newer schema is still refused untouched", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true });
    db.run("CREATE TABLE future (x TEXT)");
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    db.close();
    removeSideFiles(path);
    const before = readFileSync(path);
    // The read-only open fails, as it does in a read-only directory: only the header
    // fallback can tell the version. Without it the result is open-failed.
    let opens = 0;
    const res = Store.open(path, new FakeClock(), {
      openReader: () => {
        opens++;
        throw new Error("unable to open database file");
      },
    });
    expect(opens).toBe(1);
    expect(res).toEqual({
      ok: false,
      error: {
        kind: "schema-too-new",
        found: LATEST_SCHEMA_VERSION + 1,
        supported: LATEST_SCHEMA_VERSION,
      },
    });
    expect(Buffer.compare(before, readFileSync(path))).toBe(0);
  });

  test("in a read-only directory, a cleanly closed WAL database with a newer schema is refused untouched", () => {
    const dir = tempDir();
    const path = join(dir, "devd.db");
    const db = new Database(path, { create: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE future (x TEXT)");
    db.run(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    removeSideFiles(path);
    const before = readFileSync(path);
    // Whether SQLite can open the file read-only here depends on the system and the
    // user (root ignores the mode); the test above proves the fallback itself. This one
    // proves only the outcome on a real read-only directory.
    chmodSync(dir, 0o555);
    try {
      expect(Store.open(path, new FakeClock())).toEqual({
        ok: false,
        error: {
          kind: "schema-too-new",
          found: LATEST_SCHEMA_VERSION + 1,
          supported: LATEST_SCHEMA_VERSION,
        },
      });
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(Buffer.compare(before, readFileSync(path))).toBe(0);
  });
});

describe("a newer schema whose version is only in the WAL file", () => {
  test("is refused, and neither the database nor its WAL file changes", async () => {
    const dir = tempDir();
    const path = join(dir, "devd.db");
    const made = await exec({
      cmd: process.execPath,
      args: [join(import.meta.dir, "store-wal.worker.ts"), path, String(LATEST_SCHEMA_VERSION + 1)],
      purpose: "test: leave a WAL with committed frames",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 30_000,
      env: CHILD_ENV,
    });
    expect(made.signal).toBe("SIGKILL");
    const wal = `${path}-wal`;
    expect(statSync(wal).size).toBeGreaterThan(0);
    const before = { db: readFileSync(path), wal: readFileSync(wal) };

    const res = Store.open(path, new FakeClock());
    expect(res).toEqual({
      ok: false,
      error: {
        kind: "schema-too-new",
        found: LATEST_SCHEMA_VERSION + 1,
        supported: LATEST_SCHEMA_VERSION,
      },
    });
    expect(existsSync(wal)).toBe(true);
    expect({
      db: Buffer.compare(before.db, readFileSync(path)),
      wal: Buffer.compare(before.wal, readFileSync(wal)),
    }).toEqual({ db: 0, wal: 0 });
  }, 30_000);
});

describe("a newer schema committed between the version check and the writable open", () => {
  test("is refused, and neither the database nor its WAL file changes", async () => {
    // A template: a newer schema whose committed frames are only in the WAL.
    const template = join(tempDir(), "template.db");
    const made = await exec({
      cmd: process.execPath,
      args: [
        join(import.meta.dir, "store-wal.worker.ts"),
        template,
        String(LATEST_SCHEMA_VERSION + 1),
      ],
      purpose: "test: leave a WAL with committed frames",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 30_000,
      env: CHILD_ENV,
    });
    expect(made.signal).toBe("SIGKILL");
    const files = {
      db: readFileSync(template),
      wal: readFileSync(`${template}-wal`),
      shm: readFileSync(`${template}-shm`),
    };
    expect(files.wal.length).toBeGreaterThan(0);

    // The target starts as an empty database, which passes the read-only check.
    const path = join(tempDir(), "devd.db");
    writeFileSync(path, "");
    let injected = false;
    const res = Store.open(path, new FakeClock(), {
      // Another process commits the newer schema in the window.
      beforeWritableOpen: () => {
        writeFileSync(path, files.db);
        writeFileSync(`${path}-wal`, files.wal);
        writeFileSync(`${path}-shm`, files.shm);
        injected = true;
      },
    });
    expect(injected).toBe(true);
    expect(res).toEqual({
      ok: false,
      error: {
        kind: "schema-too-new",
        found: LATEST_SCHEMA_VERSION + 1,
        supported: LATEST_SCHEMA_VERSION,
      },
    });
    expect(existsSync(`${path}-wal`)).toBe(true);
    expect({
      db: Buffer.compare(files.db, readFileSync(path)),
      wal: Buffer.compare(files.wal, readFileSync(`${path}-wal`)),
    }).toEqual({ db: 0, wal: 0 });
  }, 30_000);
});

describe("a database that a peer is still creating", () => {
  function cantOpen(): Error {
    return Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });
  }

  class FailingReader extends Database {
    override run(): never {
      throw cantOpen();
    }
  }

  test("a read-only open that fails with CANTOPEN a few times is retried", () => {
    const path = join(tempDir(), "devd.db");
    openOrThrow(path).close();
    writeFileSync(`${path}-wal`, "");
    let calls = 0;
    const res = Store.open(path, new FakeClock(), {
      openReader: (p) => {
        calls++;
        if (calls <= 3) throw cantOpen();
        return new Database(p, { readonly: true });
      },
    });
    expect(res.ok).toBe(true);
    expect(calls).toBe(4);
    if (res.ok) res.value.close();
  });

  test("a read that fails with CANTOPEN is retried", () => {
    const path = join(tempDir(), "devd.db");
    openOrThrow(path).close();
    writeFileSync(`${path}-wal`, "");
    let calls = 0;
    const res = Store.open(path, new FakeClock(), {
      openReader: (p) => {
        calls++;
        if (calls <= 2) return new FailingReader(p, { readonly: true });
        return new Database(p, { readonly: true });
      },
    });
    expect(res.ok).toBe(true);
    expect(calls).toBe(3);
    if (res.ok) res.value.close();
  });

  test("a path whose parent is not a directory fails at once", () => {
    const parent = join(tempDir(), "not-a-dir");
    writeFileSync(parent, "x");
    let calls = 0;
    const res = Store.open(join(parent, "devd.db"), new FakeClock(), {
      openReader: () => {
        calls++;
        throw cantOpen();
      },
    });
    expect(res).toMatchObject({ ok: false, error: { kind: "open-failed" } });
    expect(calls).toBe(0);
  });

  test("an unreadable file fails at once, without retries", () => {
    if (process.getuid?.() === 0) return;
    const path = join(tempDir(), "devd.db");
    openOrThrow(path).close();
    writeFileSync(`${path}-wal`, "");
    chmodSync(path, 0o000);
    let calls = 0;
    const res = Store.open(path, new FakeClock(), {
      openReader: () => {
        calls++;
        throw cantOpen();
      },
    });
    chmodSync(path, 0o600);
    expect(res).toMatchObject({ ok: false, error: { kind: "open-failed" } });
    expect(calls).toBe(1);
  });
});

const WORKER = join(import.meta.dir, "store-open.worker.ts");
const OPENERS = MAX_WORKERS;

const WorkerLine = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), version: z.number() }),
  z.strictObject({ ok: z.literal(false), error: z.unknown() }),
]);

async function openConcurrently(path: string) {
  const outs = await raceWorkers(
    WORKER,
    Array.from({ length: OPENERS }, () => [path]),
    join(tempDir(), "barrier"),
  );
  return outs.map((o) => ({
    exitCode: o.exitCode,
    line: WorkerLine.safeParse(JSON.parse(o.stdout.trim() || "null")).data ?? o.stderr,
  }));
}

describe("store migrations under concurrent openers", () => {
  test("several processes opening one fresh database all succeed at the latest version", async () => {
    const path = join(tempDir(), "devd.db");
    const results = await openConcurrently(path);
    expect(results).toEqual(
      Array.from({ length: OPENERS }, () => ({
        exitCode: 0,
        line: { ok: true, version: LATEST_SCHEMA_VERSION },
      })),
    );
  }, 60_000);

  test("several processes upgrading one older database all succeed, and its rows survive", async () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true });
    const first = MIGRATIONS[0];
    if (first === undefined) throw new Error("no migrations");
    db.run(first.sql);
    db.run("PRAGMA user_version = 1");
    db.run("INSERT INTO cards (card_id, repo) VALUES ('OLD-1', 'r')");
    db.close();
    const results = await openConcurrently(path);
    expect(results).toEqual(
      Array.from({ length: OPENERS }, () => ({
        exitCode: 0,
        line: { ok: true, version: LATEST_SCHEMA_VERSION },
      })),
    );
    const store = openOrThrow(path);
    expect(store.listCards().map((c) => c.card_id)).toEqual([CardId.parse("OLD-1")]);
    store.close();
  }, 60_000);
});
