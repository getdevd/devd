import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { dbSafetyDaily, integrityOk } from "../../../src/tick/db-safety.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 10, 3, 0, 0);

function world() {
  const dir = tempDir();
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const backupDir = join(dir, "backups");
  const run = (version: string) =>
    dbSafetyDaily({ store, backupDir, now: clock.now(), version, compress: () => {} });
  const files = () => (existsSync(backupDir) ? readdirSync(backupDir).sort() : []);
  return { clock, store, backupDir, run, files };
}

test("the step follows the clock, not the version", () => {
  const w = world();
  expect(w.run("A")).toBe("ok");
  expect(w.files()).toHaveLength(1);
  w.clock.advance(MIN);
  expect(w.run("B")).toBe("skipped");
  expect(w.files()).toHaveLength(1);
  w.clock.advance(5 * HOUR + 58 * MIN);
  expect(w.run("B")).toBe("skipped");
  expect(w.files()).toHaveLength(1);
  w.clock.advance(MIN);
  expect(w.run("B")).toBe("ok");
  expect(w.files()).toHaveLength(2);
});

test("a run keeps the new file and the 2 newest older ones and checks the new file only", () => {
  const w = world();
  const old = ["devd-20261201T000000Z.db", "devd-20261202T000000Z.db", "devd-20261203T000000Z.db"];
  // Older files that are not databases: a check on them would fail the run.
  mkdirSync(w.backupDir, { recursive: true });
  for (const n of old) writeFileSync(join(w.backupDir, n), "not a database");
  expect(w.run("A")).toBe("ok");
  const files = w.files();
  expect(files).toHaveLength(3);
  expect(files).toContain(old[2] ?? "");
  expect(files).toContain(old[1] ?? "");
  expect(files).not.toContain(old[0] ?? "");
  // A check of an older file would fail it and tell the owner; the new file passed its check.
  const fresh = files.filter((f) => !old.includes(f));
  expect(fresh).toHaveLength(1);
  expect(integrityOk(join(w.backupDir, fresh[0] ?? ""))).toBe(true);
  expect(w.store.messagesOf(["em", "owner"])).toEqual([]);
});
