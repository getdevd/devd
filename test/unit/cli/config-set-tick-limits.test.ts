import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "55555555-5555-4555-8555-555555555555";
const clock = new FakeClock(1_700_000_000_000);
const EM = { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: SID };

function world(tick?: object) {
  const home = homeWith({ projects: { devd: { repo: tempDir() } }, ...(tick ? { tick } : {}) });
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "locks"));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: SID,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  opened.value.close();
  return { home, dir, file: join(dir, "config.json") };
}
type W = ReturnType<typeof world>;
const set = (w: W, key: string, value: string) =>
  run(["config", "set", key, value], { home: w.home, clock, env: EM });
const baks = (w: W) => readdirSync(w.dir).filter((f) => f.includes(".bak-"));

describe("config set tick limits", () => {
  test("a whole number above 0 is written", async () => {
    const w = world();
    expect((await set(w, "tick.reads_per_pass", "30")).code).toBe(0);
    expect(JSON.parse(readFileSync(w.file, "utf8")).tick.reads_per_pass).toBe(30);
  });

  test("0, -5, 1.5 and abc are refused; the file and the backups stay", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const had = baks(w).length;
    for (const bad of ["0", "-5", "1.5", "abc"]) {
      const r = await set(w, "tick.reads_per_pass", bad);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("tick.reads_per_pass");
      expect(readFileSync(w.file, "utf8")).toBe(before);
    }
    expect(baks(w).length).toBe(had);
  });

  test("the rows plus stage reserve sum is checked against the pass budget", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const r = await set(w, "tick.rows_budget_ms", "140000");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("140000");
    expect(r.err).toContain("15000");
    expect(r.err).toContain("150000");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    const w2 = world({ rows_budget_ms: 100000 });
    const before2 = readFileSync(w2.file, "utf8");
    const r2 = await set(w2, "tick.pass_budget_ms", "100000");
    expect(r2.code).not.toBe(0);
    expect(r2.err).toContain("100000");
    expect(readFileSync(w2.file, "utf8")).toBe(before2);
  });

  test("the usage text lists the nine keys", async () => {
    const r = await run(["config"], { home: world().home, clock, env: EM });
    for (const k of [
      "pass_budget_ms",
      "reads_per_pass",
      "tells_per_pass",
      "groom_ms",
      "groom_reads",
      "slow_stages_ms",
      "rows_budget_ms",
      "tracker_reserve_ms",
      "stage_reserve_ms",
    ])
      expect(r.out + r.err).toContain(`tick.${k}`);
  });
});
