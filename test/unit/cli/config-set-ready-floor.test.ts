/** `devd config set tick.ready_floor`: a whole number of 0 or more. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);

function world() {
  const home = homeWith({ projects: { devd: { repo: tempDir() } } });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string) =>
  run(["config", "set", "tick.ready_floor", value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });
const stored = (w: ReturnType<typeof world>) => JSON.parse(readFileSync(w.file, "utf8"));

test("tick.ready_floor is written as a whole number", async () => {
  const w = world();
  expect((await set(w, "50")).code).toBe(0);
  expect(stored(w).tick.ready_floor).toBe(50);
  expect((await set(w, "0")).code).toBe(0);
  expect(stored(w).tick.ready_floor).toBe(0);
});

test("a value that is not a whole number of 0 or more is refused and the stored value stays", async () => {
  const w = world();
  expect((await set(w, "50")).code).toBe(0);
  const before = readFileSync(w.file, "utf8");
  for (const bad of ["abc", "1.5", "[]", '"5"']) {
    const r = await set(w, bad);
    expect(r.code).toBe(2);
    expect(readFileSync(w.file, "utf8")).toBe(before);
  }
});
