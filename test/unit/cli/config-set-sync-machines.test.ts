/** `devd config set release.sync_machines`: hq plus configured machines only. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const ssh = { host: "h", user: "u", key: "/k" };

function world() {
  const home = homeWith({
    machines: { a: { slots: 1, ssh }, b: { slots: 1, ssh } },
    projects: { devd: { repo: tempDir() } },
  });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string) =>
  run(["config", "set", "release.sync_machines", value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });

test("a list of hq and a configured machine is written", async () => {
  const w = world();
  expect((await set(w, '["hq","a"]')).code).toBe(0);
  const loaded = loadConfig(w.file);
  expect(loaded.ok && loaded.value.release?.sync_machines).toEqual(["hq", "a"]);
});

test("a name that is not in machines is refused and the file stays the same", async () => {
  const w = world();
  const before = readFileSync(w.file, "utf8");
  const r = await set(w, '["hq","nosuch"]');
  expect(r.code).toBe(2);
  expect(r.err).toContain("no machine named nosuch; allowed: hq, a, b");
  expect(readFileSync(w.file, "utf8")).toBe(before);
});

test("a list with no hq is refused and the file stays the same", async () => {
  const w = world();
  const before = readFileSync(w.file, "utf8");
  const r = await set(w, '["a","b"]');
  expect(r.code).toBe(2);
  expect(r.err).toContain("must include hq");
  expect(readFileSync(w.file, "utf8")).toBe(before);
});

test("a value that is not an array of names is refused", async () => {
  const w = world();
  expect((await set(w, "hq")).code).toBe(2);
});
