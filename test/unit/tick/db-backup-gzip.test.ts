import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync, readdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { JsonlFileLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { dbSafetyDaily } from "../../../src/tick/db-safety.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The shared helper is replaced by a recorder, so the tests see each call the backup and log
// paths make. A dynamic import keeps a tree without the helper failing the assertions.
const SHARED = "../../../src/core/compress-later.ts";
const real: typeof import("../../../src/core/compress-later.ts") | null = await import(
  SHARED
).catch(() => null);
// The namespace points at the mock once it is set, so the real function is kept first.
const realCompress = real?.compressLater;
const LOG_DELAY = 5;
const helperCalls: { file: string; delaySeconds: number; verify: boolean }[] = [];
if (real !== null)
  mock.module(SHARED, () => ({
    ...real,
    compressLater: (file: string, o: { delaySeconds: number; verify: boolean }) => {
      helperCalls.push({ file, delaySeconds: o.delaySeconds, verify: o.verify });
    },
  }));
afterAll(() => {
  if (real !== null) mock.module(SHARED, () => real);
});

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 10, 3, 0, 0);

function world() {
  const dir = tempDir();
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const backupDir = join(dir, "backups");
  const jobs: string[] = [];
  const run = () =>
    dbSafetyDaily({
      store,
      backupDir,
      now: clock.now(),
      version: "1",
      compress: (f) => jobs.push(f.slice(backupDir.length + 1)),
    });
  const files = () => (existsSync(backupDir) ? readdirSync(backupDir).sort() : []);
  return { clock, store, backupDir, run, files, jobs };
}

const touch = (dir: string, name: string) => writeFileSync(join(dir, name), "x");

describe("backup compression jobs", () => {
  test("one job for the new file", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    expect(w.jobs).toHaveLength(1);
    expect(w.jobs[0]).toMatch(/^devd-\d{8}T\d{6}Z\.db$/);
  });

  test("one job for the new file and one for each kept plain file of an earlier step", () => {
    const w = world();
    expect(w.run()).toBe("ok");
    w.jobs.length = 0;
    w.clock.advance(DAY);
    expect(w.run()).toBe("ok");
    expect(w.jobs).toHaveLength(2);
  });

  test("with 5 mixed backups the newest 3 times stay; a plain and a gz of one time count once", () => {
    const w = world();
    w.run();
    w.jobs.length = 0;
    const d = w.backupDir;
    touch(d, "devd-20260101T000000Z.db");
    touch(d, "devd-20260102T000000Z.db.gz");
    touch(d, "devd-20260103T000000Z.db.gz");
    touch(d, "devd-20260103T000000Z.db");
    touch(d, "devd-20260104T000000Z.db.gz");
    touch(d, "notes.txt");
    w.clock.advance(DAY);
    w.run();
    // Times: the new one, 20261210 (first run), then 20260104; 20260103 and older go.
    const files = w.files();
    expect(files).toContain("notes.txt");
    expect(files).toContain("devd-20260104T000000Z.db.gz");
    expect(files.filter((n) => n.startsWith("devd-2026010") && !n.includes("0104"))).toEqual([]);
    expect(files.filter((n) => n.startsWith("devd-")).length).toBe(3);
  });

  test("a plain and a gz of one kept time count as one", () => {
    const w = world();
    w.run();
    const d = w.backupDir;
    touch(d, "devd-20260103T000000Z.db.gz");
    touch(d, "devd-20260103T000000Z.db");
    w.clock.advance(DAY);
    w.run();
    expect(w.files()).toContain("devd-20260103T000000Z.db.gz");
    expect(w.files()).toContain("devd-20260103T000000Z.db");
  });

  test("a copy that fails its check starts no job", () => {
    const w = world();
    // The backup is garbage, so `integrity_check` does not return ok.
    w.store.backupTo = (path: string) => writeFileSync(path, "not a database");
    expect(w.run()).toBe("failed");
    expect(w.jobs).toEqual([]);
    expect(w.files()).toEqual([]);
  });

  test("the default backup job calls the shared helper with no delay and gzip -t", () => {
    const w = world();
    helperCalls.length = 0;
    const result = dbSafetyDaily({
      store: w.store,
      backupDir: w.backupDir,
      now: w.clock.now(),
      version: "1",
    });
    expect(result).toBe("ok");
    expect(helperCalls).toHaveLength(1);
    expect(helperCalls[0]).toMatchObject({ delaySeconds: 0, verify: true });
    expect(helperCalls[0]?.file).toMatch(/devd-\d{8}T\d{6}Z\.db$/);
  });

  test("a rotated log calls the shared helper with the 5 s delay and no gzip -t", () => {
    const dir = tempDir();
    const log = join(dir, "devd.log");
    writeFileSync(log, "");
    truncateSync(log, 256 * 1024 * 1024);
    helperCalls.length = 0;
    new JsonlFileLogger(log, new FakeClock(T0)).log({
      kind: "tick_disk_pause",
      free_bytes: 1,
      critical_bytes: 2,
    });
    expect(helperCalls).toHaveLength(1);
    expect(helperCalls[0]).toMatchObject({ delaySeconds: 5, verify: false });
  });

  test("the shared helper runs gzip -t before it publishes a backup, and never for a log", () => {
    const scripts: string[] = [];
    const spawn = (cmd: string[]) => {
      scripts.push(cmd[2] ?? "");
      return { unref: () => {} };
    };
    realCompress?.("/x/devd-1.db", { delaySeconds: 0, verify: true }, spawn);
    realCompress?.("/x/devd.log.1", { delaySeconds: LOG_DELAY, verify: false }, spawn);
    expect(scripts).toHaveLength(2);
    const [backup = "", log = ""] = scripts;
    const checked = backup.indexOf('gzip -t "$tmp"');
    expect(checked).toBeGreaterThan(-1);
    expect(checked).toBeLessThan(backup.indexOf('mv "$tmp"'));
    expect(backup.indexOf('mv "$tmp"')).toBeLessThan(backup.indexOf('rm -f -- "$1"'));
    expect(backup.startsWith("sleep 0;")).toBe(true);
    expect(log).not.toContain("gzip -t");
    expect(log.startsWith(`sleep ${LOG_DELAY};`)).toBe(true);
  });
});
