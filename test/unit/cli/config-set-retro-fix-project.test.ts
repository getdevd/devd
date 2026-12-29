/** `devd config set retro.fix_project`: the name of a configured project only. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);

function world() {
  const home = homeWith({ projects: { devd: { repo: tempDir() }, other: { repo: tempDir() } } });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string) =>
  run(["config", "set", "retro.fix_project", value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });

test("a configured project name is stored and loadConfig returns it", async () => {
  const w = world();
  expect((await set(w, "devd")).code).toBe(0);
  const loaded = loadConfig(w.file);
  expect(loaded.ok && loaded.value.retro?.fix_project).toBe("devd");
});

test("a name that is not a configured project is refused with the allowed names", async () => {
  const w = world();
  const before = readFileSync(w.file, "utf8");
  const r = await set(w, "nope");
  expect(r.code).toBe(2);
  expect(r.err).toContain("no project named nope; allowed: devd, other");
  expect(readFileSync(w.file, "utf8")).toBe(before);
});

test("--project is refused: the key is a machine key", async () => {
  const w = world();
  const r = await run(["config", "set", "retro.fix_project", "devd", "--project", "devd"], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });
  expect(r.code).toBe(2);
});
