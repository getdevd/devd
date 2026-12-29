/** `devd retro patterns`: the patterns of a stored week, as text and as JSON. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { PatternReport } from "../../../src/metrics/patterns.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * The helpers load when a test asks for them. A tree without the patterns module fails each
 * test by this assertion, not by an import error that ends the whole file.
 */
const loaded = await import("../../helpers/patterns-kit.ts").catch(() => null);
const kit = () => {
  expect(loaded).not.toBeNull();
  if (loaded === null) throw new Error("the patterns module does not exist");
  return loaded;
};

function home(): { dir: string; db: string } {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  return { dir, db: join(dir, ".devd", "devd.db") };
}

async function run(dir: string, argv: string[], now = kit().END) {
  let out = "";
  let err = "";
  const no = (what: string) => () => {
    throw new Error(what);
  };
  const deps: CliDeps = {
    clock: new FakeClock(now),
    env: { HOME: dir },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: no("tracker"),
    reviewer: no("reviewer"),
    verifyResults: no("verify"),
    runner: no("session"),
    git: no("git"),
    codeHost: no("ship"),
    readStdin: async () => "",
  };
  return { code: await main(argv, deps), out, err };
}

const at = () => new Date(kit().END).toISOString();

const json = async (dir: string, extra: string[] = []): Promise<PatternReport> =>
  JSON.parse((await run(dir, ["retro", "patterns", "--json", "--at", at(), ...extra])).out);

describe("devd retro patterns", () => {
  test("on an empty store prints no patterns", async () => {
    const h = home();
    const opened = Store.open(h.db, new FakeClock(kit().END));
    if (!opened.ok) throw new Error("store");
    opened.value.close();
    const r = await run(h.dir, ["retro", "patterns"]);
    expect([r.code, r.out, r.err]).toEqual([0, "no patterns\n", ""]);
  });

  test("--json holds at most 25 patterns whose sample rows exist", async () => {
    const h = home();
    const store = kit().loadPatternFixture(h.db, kit().patternFixture());
    const report = await json(h.dir);
    expect(report.patterns.length).toBeGreaterThan(5);
    expect(report.patterns.length).toBeLessThanOrEqual(25);
    for (const p of report.patterns) {
      expect(p.id).toMatch(/^[0-9a-f]{12}$/);
      expect(p.samples.length).toBeGreaterThanOrEqual(1);
      for (const s of p.samples) {
        const table = s.table === "events" ? "events" : "messages";
        const row = new (await import("bun:sqlite")).Database(h.db)
          .query(`SELECT id FROM ${table} WHERE id = ?`)
          .get(s.id);
        expect(row).not.toBeNull();
      }
    }
    store.close();
  });

  test("the id is the same on a copy with other names, and differs when the shape differs", async () => {
    const a = home();
    const b = home();
    kit().loadPatternFixture(a.db, kit().patternFixture(0)).close();
    kit().loadPatternFixture(b.db, kit().patternFixture(1)).close();
    const ids = (r: PatternReport) => r.patterns.map((p) => p.id);
    const first = await json(a.dir);
    expect(ids(await json(b.dir))).toEqual(ids(first));
    const gate = first.patterns.filter((p) => p.source === "gate time");
    expect(new Set(gate.map((p) => p.id)).size).toBe(gate.length);
  });

  test("shapeCost returns the count and cost of a pattern, and 0 for a window with no row", async () => {
    const h = home();
    const store = kit().loadPatternFixture(h.db, kit().patternFixture());
    const report = await json(h.dir);
    const week = 7 * 86_400_000;
    for (const p of report.patterns) {
      const got = kit().shapeCost(store, p.id, kit().END - week, kit().END);
      expect([p.id, got.count, got.cost]).toEqual([p.id, p.count, p.cost]);
    }
    const first = report.patterns[0]?.id ?? "";
    expect(kit().shapeCost(store, first, kit().END - 1000, kit().END)).toMatchObject({
      count: 0,
      cost: 0,
    });
    store.close();
  });

  test("--at gives the output of a run at that time; a later --at drops old rows", async () => {
    const h = home();
    kit().loadPatternFixture(h.db, kit().patternFixture()).close();
    const now = await json(h.dir);
    const later: PatternReport = JSON.parse(
      (
        await run(h.dir, [
          "retro",
          "patterns",
          "--json",
          "--at",
          new Date(kit().END + 30 * 86_400_000).toISOString(),
        ])
      ).out,
    );
    expect(now.patterns.length).toBeGreaterThan(0);
    expect(later.patterns).toEqual([]);
    expect((await json(h.dir, ["--days", "7"])).patterns).toEqual(now.patterns);
  });

  test("text output names each unit and the owner window figures", async () => {
    const h = home();
    kit().loadPatternFixture(h.db, kit().patternFixture()).close();
    const r = await run(h.dir, ["retro", "patterns", "--at", at()]);
    expect(r.out).toContain("idle slot-hours:");
    expect(r.out).toContain("145 of 241 messages");
    expect(r.out).toContain("45 repeats");
    expect(r.out).toContain("46 runs");
  });

  test("refuses a bad --at", async () => {
    expect((await run(home().dir, ["retro", "patterns", "--at", "yesterday"])).code).not.toBe(0);
  });
});
