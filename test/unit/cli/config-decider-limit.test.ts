/** `devd config set block_decider.daily_usd`: a manager sets the daily limit of the decider. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);

function world() {
  const home = homeWith({
    projects: { devd: { repo: tempDir() } },
    operator: { enabled: true },
    block_decider: { projects: ["devd"], daily_usd: 5 },
  });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string, role: string) =>
  run(["config", "set", "block_decider.daily_usd", value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: role },
  });

test("an em session sets the limit and the projects stay", async () => {
  const w = world();
  const r = await set(w, "10", "em");
  expect(r.code).toBe(0);
  const decider = JSON.parse(readFileSync(w.file, "utf8")).block_decider;
  expect(decider).toEqual({ projects: ["devd"], daily_usd: 10 });
});

test("0 and a word are refused and the file stays", async () => {
  const w = world();
  const before = readFileSync(w.file, "utf8");
  for (const value of ["0", "ten"]) {
    const r = await set(w, value, "em");
    expect(r.code).not.toBe(0);
    expect(readFileSync(w.file, "utf8")).toBe(before);
  }
});

test("an Engineer session is refused and the file stays", async () => {
  const w = world();
  const before = readFileSync(w.file, "utf8");
  const r = await set(w, "10", "engineer");
  expect(r.code).not.toBe(0);
  expect(readFileSync(w.file, "utf8")).toBe(before);
});
