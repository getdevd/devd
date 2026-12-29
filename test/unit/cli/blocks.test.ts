import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000);
  const store = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error("store");
    return s.value;
  };
  function block(card: string, reason: string) {
    const s = store();
    s.appendEvent("card.blocked", { card, session: "s1", reason });
    s.close();
    clock.advance?.(1);
  }
  function raw(kind: string, data: string) {
    store().close();
    const db = new Database(dbPath);
    db.query("INSERT INTO events (at, kind, data) VALUES (1, ?, ?)").run(kind, data);
    db.close();
  }
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { block, raw, cli, dbPath, home };
}

const ids = (out: string) => [...out.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));

describe("devd blocks", () => {
  test("prints blocks newest first with full reasons, skipping other kinds", async () => {
    const t = setup();
    const long = "x".repeat(3000);
    t.block("A-1", long);
    t.block("B-1", "line one\nline two");
    t.raw("card.done", JSON.stringify({ card: "A-1" }));
    t.block("A-1", "third");
    const r = await t.cli(["blocks"]);
    expect(r.code).toBe(0);
    expect(ids(r.out)).toEqual([4, 2, 1]);
    expect(r.out).toContain(long);
    expect(r.out).toContain("line one\nline two\n\n");
    expect(r.out).toMatch(/^#4 \S+Z A-1 s1\nthird\n\n/);
  });

  test("--limit, --card and usage errors", async () => {
    const t = setup();
    t.block("A-1", "a");
    t.block("B-1", "b");
    t.block("A-1", "c");
    expect(ids((await t.cli(["blocks", "--limit", "2"])).out)).toEqual([3, 2]);
    expect(ids((await t.cli(["blocks", "--card", "A-1"])).out)).toEqual([3, 1]);
    expect(await t.cli(["blocks", "--card", "Z-9"])).toMatchObject({ code: 0, out: "no blocks\n" });
    for (const bad of ["0", "101", "x"]) {
      const r = await t.cli(["blocks", "--limit", bad]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("usage: devd blocks");
    }
  });

  test("--json has exactly the keys, and an empty array with no blocks", async () => {
    const t = setup();
    expect(await t.cli(["blocks", "--json"])).toMatchObject({ code: 0, out: "[]\n" });
    t.block("A-1", "why");
    const r = await t.cli(["blocks", "--json"]);
    const rows = JSON.parse(r.out);
    expect(Object.keys(rows[0]).sort()).toEqual(["at", "card", "id", "reason", "session"]);
  });

  test("skips malformed rows and counts them on stderr", async () => {
    const t = setup();
    t.block("A-1", "ok");
    t.raw("card.blocked", "not json");
    t.raw("card.blocked", JSON.stringify({ card: "A-1", session: "s" }));
    const r = await t.cli(["blocks"]);
    expect(r.err).toBe("skipped 2\n");
    expect(ids(r.out)).toEqual([1]);
  });

  test("filters and skips before the limit", async () => {
    const t = setup();
    for (let i = 0; i < 4; i++) {
      t.block("A-1", `a${i}`);
      t.block("B-1", `b${i}`);
    }
    t.raw("card.blocked", "bad");
    t.raw("card.blocked", "{");
    t.block("B-1", "b4");
    t.block("B-1", "b5");
    const two = await t.cli(["blocks", "--card", "A-1", "--limit", "2"]);
    expect(two.code).toBe(0);
    expect(ids(two.out)).toEqual([7, 5]);
    expect(ids((await t.cli(["blocks"])).out)).toHaveLength(5);
    expect(ids((await t.cli(["blocks", "--limit", "10"])).out)).toHaveLength(10);
  });

  test("a store that cannot open exits 1", async () => {
    const t = setup();
    writeFileSync(t.dbPath, "this is not a database file, just text".repeat(20));
    const r = await t.cli(["blocks"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not open the database");
  });

  test("no arguments lists blocks in usage", async () => {
    const r = await setup().cli([]);
    expect(r.err + r.out).toContain("blocks [--card");
  });
});
