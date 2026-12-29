/** The purview is gone: no command, no reader, no writer, and the old table is ignored. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);

test("devd adopt and devd drop are unknown commands", async () => {
  const home = homeWith({});
  for (const name of ["adopt", "drop"]) {
    const r = await run([name, "MOX-1"], { home, clock, env: {} });
    expect(r.code).not.toBe(0);
    expect(r.err.toLowerCase()).toContain("unknown");
  }
});

test("a store that holds the old purview table opens, and the table is ignored", () => {
  const path = join(tempDir(), "devd.db");
  const first = Store.open(path, clock);
  if (!first.ok) throw new Error(first.error.kind);
  first.value.close();
  const raw = new Database(path);
  raw.run(
    "INSERT INTO purview (key, entered_by, added_by, at) VALUES ('MOX-1','created','cutover',1)",
  );
  raw.close();
  const again = Store.open(path, clock);
  expect(again.ok).toBe(true);
  if (!again.ok) return;
  // The test setup counts every card as in scope; the real check has no row of the old table to read.
  strictScope(again.value);
  expect(again.value.inScope("MOX-1")).toBe(false);
  expect(again.value.readyTrackerCards()).toEqual([]);
  again.value.close();
});

test("a fresh store has no cutover step that writes rows", () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("AGX-1"),
    title: "t",
    state_id: "s",
    state_name: "Todo",
    url: "",
    refreshed_at: 1,
  });
  opened.value.close();
  const raw = new Database(path);
  const rows = z
    .object({ n: z.number() })
    .parse(raw.query("SELECT COUNT(*) AS n FROM purview").get());
  raw.close();
  expect(rows.n).toBe(0);
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

test("no file under src names inPurview, purviewAdd or not-in-purview", () => {
  const found = sources(join(import.meta.dir, "../../../src")).filter((file) =>
    /inPurview|purviewAdd|not-in-purview/.test(readFileSync(file, "utf8")),
  );
  expect(found).toEqual([]);
});
