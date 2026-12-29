/** `devd config set tick.start_without_tl`: boolean only, and the doc names the key. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);

function world() {
  const home = homeWith({ projects: { devd: { repo: tempDir() } } });
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "locks"));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  return { home, file: join(dir, "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string) =>
  run(["config", "set", "tick.start_without_tl", value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });

test("tick.start_without_tl stores true and refuses a non-boolean", async () => {
  const w = world();
  expect((await set(w, "true")).code).toBe(0);
  const written = readFileSync(w.file, "utf8");
  expect(JSON.parse(written).tick.start_without_tl).toBe(true);
  for (const bad of ["yes", "1", '"true"']) expect((await set(w, bad)).code).not.toBe(0);
  expect(readFileSync(w.file, "utf8")).toBe(written);
});

test("docs/hq-operations.md names tick.start_without_tl", () => {
  const doc = readFileSync(join(import.meta.dir, "../../../docs/hq-operations.md"), "utf8");
  expect(doc).toContain("tick.start_without_tl");
});
