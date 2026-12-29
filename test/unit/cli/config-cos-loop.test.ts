/** `devd config set chief_of_staff.loop_minutes`: an integer from 5 to 1440; 30 when unset. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_SET_KEYS } from "../../../src/cli/config.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import * as configModule from "../../../src/core/config.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const KEY = "chief_of_staff.loop_minutes";

function world() {
  const home = homeWith({ projects: { devd: { repo: tempDir() } } });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string) =>
  // A value that starts with "-" goes after "--", as the usage error says.
  run(value.startsWith("-") ? ["config", "set", KEY, "--", value] : ["config", "set", KEY, value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });
const minutes = (w: ReturnType<typeof world>) => {
  const loaded = loadConfig(w.file);
  if (!loaded.ok) throw new Error("config does not load");
  return configModule.chiefOfStaffLoopMinutes(loaded.value);
};

test("the key is settable, and is not em-only", () => {
  const entry = CONFIG_SET_KEYS.find((k) => k.key === KEY);
  expect(entry).toBeDefined();
  expect(entry?.emOnly).toBeUndefined();
});

test("a valid value is written and the loop interval follows it", async () => {
  expect(typeof configModule.chiefOfStaffLoopMinutes).toBe("function");
  const w = world();
  expect(minutes(w)).toBe(30);
  const r = await set(w, "10");
  expect(r.code).toBe(0);
  expect(JSON.parse(readFileSync(w.file, "utf8")).chief_of_staff.loop_minutes).toBe(10);
  expect(minutes(w)).toBe(10);
});

test("each bad value is refused with the key and the range, and the file is unchanged", async () => {
  const w = world();
  const before = readFileSync(w.file);
  for (const bad of ["0", "4", "1441", "-5", "1.5", "abc", ""]) {
    const r = await set(w, bad);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(KEY);
    expect(r.err).toContain("5 to 1440");
    expect(readFileSync(w.file).equals(before)).toBe(true);
  }
});
