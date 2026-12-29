import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 10_000_000_000;
const MIN = 60_000;
const ages: [number, number][] = [
  [14, 59],
  [15, 0],
  [15, 1],
  [29, 59],
  [30, 0],
  [59, 59],
];

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(NOW);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  for (const [m, s] of ages) {
    const c = new FakeClock(NOW - m * MIN - s * 1000);
    const w = Store.open(dbPath, c);
    if (!w.ok) throw new Error("store");
    w.value.appendEvent("tick.error", { project: "p", card: "C-1", stage: "x", error: `e${m}` });
    w.value.close();
  }
  store.close();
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
      tracker: () => {
        throw new Error("not used");
      },
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: () => {
        throw new Error("not used");
      },
      runner: () => {
        throw new Error("not used");
      },
      git: () => {
        throw new Error("not used");
      },
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { cli, dbPath };
}

const count = async (t: ReturnType<typeof setup>, ...a: string[]) =>
  (await t.cli(["events", "--kind", "tick.error", "--count", ...a])).out;

describe("devd events", () => {
  test("windows include the since edge and exclude the until edge", async () => {
    const t = setup();
    expect(await count(t, "--since", "15m")).toBe("2\n");
    expect(await count(t, "--since", "30m", "--until", "15m")).toBe("3\n");
    expect(await count(t, "--since", "60m")).toBe("6\n");
    expect(await count(t, "--since", "1h")).toBe("6\n");
  });

  test("json is newest first and a missing field is null", async () => {
    const t = setup();
    const { Database } = await import("bun:sqlite");
    const db = new Database(t.dbPath);
    db.query("INSERT INTO events (at, kind, data) VALUES (?, 'tick.error', ?)").run(
      NOW - MIN,
      JSON.stringify({ project: "p", stage: "s", error: "boom" }),
    );
    db.close();
    const r = await t.cli(["events", "--kind", "tick.error", "--since", "5m", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual([
      {
        id: 7,
        kind: "tick.error",
        at: NOW - MIN,
        payload: { project: "p", card: null, stage: "s", error: "boom" },
      },
    ]);
    const all = JSON.parse(
      (await t.cli(["events", "--kind", "tick.error", "--since", "2h", "--json"])).out,
    );
    expect(all.map((e: { id: number }) => e.id)).toEqual([7, 1, 2, 3, 4, 5, 6]);
  });

  test("a kind with no events is 0 and []", async () => {
    const t = setup();
    const c = await t.cli(["events", "--kind", "none.here", "--since", "1h", "--count"]);
    expect([c.code, c.out]).toEqual([0, "0\n"]);
    const j = await t.cli(["events", "--kind", "none.here", "--since", "1h", "--json"]);
    expect([j.code, j.out]).toEqual([0, "[]\n"]);
  });

  test("a bad duration or window exits 1 and names the flag", async () => {
    const t = setup();
    const bad = async (flag: string, ...a: string[]) => {
      const r = await t.cli(["events", "--kind", "tick.error", ...a]);
      expect(r.code).toBe(1);
      expect(r.err.split("\n")[0]).toContain(flag);
    };
    await bad("--since", "--since", "5x");
    await bad("--since", "--since", "0m");
    await bad("--until", "--until", "30m", "--since", "15m");
    await bad("--until", "--since", "15m", "--until", "abc");
  });

  test("the store file is unchanged by a run", async () => {
    const t = setup();
    const before = new Bun.CryptoHasher("sha256").update(readFileSync(t.dbPath)).digest("hex");
    await t.cli(["events", "--kind", "tick.error", "--since", "1h", "--json"]);
    await t.cli(["events", "--kind", "tick.error", "--since", "5x"]);
    const after = new Bun.CryptoHasher("sha256").update(readFileSync(t.dbPath)).digest("hex");
    expect(after).toBe(before);
  });

  test("usage lists events", async () => {
    const t = setup();
    expect((await t.cli([])).err + (await t.cli(["--help"])).out).toContain("events --kind");
  });
});
