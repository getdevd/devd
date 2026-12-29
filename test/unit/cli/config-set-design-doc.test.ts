/** `devd config set design_doc`: the connection must be a name in `connections`. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

function world() {
  const home = homeWith({
    connections: {
      personal: { kind: "linear", workspace: "w", team: "MOX", api_key_env: "K1", states: STATES },
    },
    projects: { devd: { repo: tempDir(), connection: "personal" } },
  });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string) =>
  run(["config", "set", "design_doc", value], { home: w.home, clock, env: { DEVD_ROLE: "tl" } });

test("a design_doc with a known connection is written and loaded", async () => {
  const w = world();
  const r = await set(w, '{"id":"d1","connection":"personal"}');
  expect(r.code).toBe(0);
  const loaded = loadConfig(w.file);
  expect(loaded.ok && loaded.value.design_doc).toEqual({ id: "d1", connection: "personal" });
});

test("a connection that is not in connections is refused and the file stays", async () => {
  const w = world();
  const before = readFileSync(w.file, "utf8");
  const r = await set(w, '{"id":"d1","connection":"nosuch"}');
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("no connection named nosuch");
  expect(readFileSync(w.file, "utf8")).toBe(before);
});
