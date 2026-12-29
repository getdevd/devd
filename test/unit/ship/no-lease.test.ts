import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SRC = join(import.meta.dir, "..", "..", "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

test("no source file imports the lease module", () => {
  const files = sources(SRC);
  expect(files.length).toBeGreaterThan(100);
  const imports = files.filter((f) => /from\s+"[^"]*\/lease(\.ts)?"/.test(readFileSync(f, "utf8")));
  expect(imports).toEqual([]);
});

test("the migrations of the store, as src holds them, name ship_leases only to drop it", () => {
  const readers = sources(SRC).filter((f) => {
    const text = readFileSync(f, "utf8");
    return /ship_leases/.test(text) && !f.endsWith(join("core", "store.ts"));
  });
  expect(readers).toEqual([]);
  const store = readFileSync(join(SRC, "core", "store.ts"), "utf8");
  const uses = store
    .split("\n")
    .filter((l) => l.includes("ship_leases") && !/CREATE TABLE|DROP TABLE/.test(l));
  expect(uses).toEqual([]);
});

test("a migrated database has no ship_leases table", () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(0));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  const db = new Database(path, { readonly: true });
  try {
    const names = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => String(Object.values(r ?? {})[0]));
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => n.startsWith("ship_lease"))).toEqual([]);
  } finally {
    db.close();
  }
});
