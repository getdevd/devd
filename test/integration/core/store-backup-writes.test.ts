import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { integrityOk } from "../../../src/tick/db-safety.ts";
import { execHeld } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DISK_FLOOR_BYTES = 1024 ** 3;

function open(dir: string) {
  const r = Store.open(join(dir, "devd.db"), new FakeClock(Date.UTC(2026, 11, 10)), {
    freeBytes: () => DISK_FLOOR_BYTES * 2,
  });
  if (!r.ok) throw new Error(r.error.kind);
  return r.value;
}

describe("backup under writes", () => {
  test("a backup made while another connection writes passes integrity_check", async () => {
    const dir = tempDir();
    const store = open(dir);
    store.atomicallyNow(() => {
      for (let i = 0; i < 20000; i++) store.appendEvent("seed", { i, pad: "x".repeat(200) });
    });
    const writer = execHeld({
      cmd: "bun",
      args: [
        join(import.meta.dir, "../../helpers/backup-writer.worker.ts"),
        join(dir, "devd.db"),
        join(dir, "STOP"),
      ],
      purpose: "write rows while the store is backed up",
      cwd: dir,
      env: childEnv(dir),
      // hygiene-allow real-deadline: a hang guard on a local writer that ends when STOP exists.
      timeoutMs: 60000,
    });
    const file = join(dir, "copy.db");
    const reader = new Database(join(dir, "devd.db"), { readonly: true });
    const rows = () =>
      reader
        .query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind='proof.row'")
        .get()?.n ?? 0;
    // The writer has committed before the backup starts, and it goes on during it. The wait ends
    // when the writer exits or after a bound, and the writer is stopped on every path.
    let exited: string | null = null;
    void writer.done.then((o) => {
      exited = o.stdout;
    });
    let before = 0;
    let after = 0;
    try {
      for (let i = 0; i < 200000 && exited === null && rows() === 0; i++)
        await new Promise((r) => setImmediate(r));
      expect(exited).toBeNull();
      before = rows();
      expect(before).toBeGreaterThan(0);
      store.backupTo(file);
      after = rows();
    } finally {
      writeFileSync(join(dir, "STOP"), "");
      await writer.done;
      reader.close();
    }
    const w = JSON.parse((await writer.done).stdout.trim());
    expect(w.error).toBe("");
    expect(after - before).toBeGreaterThanOrEqual(1);
    const copy = new Database(file, { readonly: true });
    const inCopy =
      copy.query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE kind='proof.row'").get()
        ?.n ?? 0;
    copy.close();
    expect(inCopy).toBeGreaterThanOrEqual(before);
    expect(inCopy).toBeLessThanOrEqual(after);
    expect(integrityOk(file)).toBe(true);
    const c = new Database(file, { readonly: true });
    expect(c.query("SELECT count(*) AS n FROM events WHERE kind='seed'").get()).toEqual({
      n: 20000,
    });
    c.close();
  });
});
