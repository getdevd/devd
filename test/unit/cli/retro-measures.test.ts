/** `devd retro measures`: four groups of measures and the request group, on an empty store and on the fixture. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { fixture } from "../../helpers/retro-fixture.parser.ts";
import { loadRetroFixture } from "../../helpers/retro-store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const AT = new Date(fixture.end).toISOString();

const worker = { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { "repo-a": ["/r"] } };

function home(): { dir: string; db: string } {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: {},
      machines: { m1: worker, m2: worker },
    }),
  );
  return { dir, db: join(dir, ".devd", "devd.db") };
}

async function run(dir: string, argv: string[], now = fixture.end) {
  let out = "";
  let err = "";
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
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: () => {
      throw new Error("no verify");
    },
    runner: () => {
      throw new Error("no session");
    },
    git: () => {
      throw new Error("no git");
    },
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out, err };
}

const GROUPS = ["autonomy:", "throughput:", "efficiency:", "tokens:"];

describe("devd retro measures", () => {
  test("on an empty store prints no data for each measure and the request group of gap measures", async () => {
    const h = home();
    const opened = Store.open(h.db, new FakeClock(fixture.end));
    if (!opened.ok) throw new Error("store");
    opened.value.close();
    const r = await run(h.dir, ["retro", "measures"]);
    expect([r.code, r.err]).toEqual([0, ""]);
    const lines = r.out.split("\n");
    const measureLines = lines.filter((l) => l.startsWith("  "));
    expect(measureLines.length).toBeGreaterThan(30);
    for (const l of measureLines) expect(l).toContain("no data");
    for (const l of lines.slice(1, lines.indexOf("requests:")))
      expect(l).not.toMatch(/(^|[^\w.])0([^\w.]|$)/);
    for (const g of GROUPS) expect(lines).toContain(g);
    const gap = await run(h.dir, ["gap", "measures"]);
    expect(lines.slice(lines.indexOf("requests:") + 1, -1)).toEqual(gap.out.trimEnd().split("\n"));
  });

  test("on the fixture prints four named groups, the request group and the fixture's numbers", async () => {
    const h = home();
    loadRetroFixture(h.db, fixture).close();
    const r = await run(h.dir, ["retro", "measures", "--at", AT]);
    expect([r.code, r.err]).toEqual([0, ""]);
    const lines = r.out.split("\n");
    for (const g of GROUPS) expect(lines).toContain(g);
    expect(lines).toContain("requests:");
    expect(lines).toContain("  owner_prompt_count (count): 9 | daily no data 3 no data 2 0 0 4");
    expect(lines).toContain(
      "  gate_hours (hours): 8.75 | daily no data 1.5 no data 5.5 0 0.25 1.5",
    );
  });

  test("--json holds the same numbers, and --days 3 differs in the 7-day values", async () => {
    const h = home();
    loadRetroFixture(h.db, fixture).close();
    const json = JSON.parse((await run(h.dir, ["retro", "measures", "--json", "--at", AT])).out);
    const value = (j: typeof json, name: string) =>
      j.groups
        .flatMap((g: { measures: { name: string; value: number | null }[] }) => g.measures)
        .find((m: { name: string }) => m.name === name)?.value;
    for (const [group, measures] of Object.entries(fixture.expected)) {
      expect(json.groups.map((g: { name: string }) => g.name)).toContain(group);
      for (const [name, want] of Object.entries(measures))
        expect([name, value(json, name)]).toEqual([name, want]);
    }
    expect(json.top_sessions.value).toEqual(fixture.top_sessions.value);
    expect(json.requests.days).toBe(7);
    const three = JSON.parse(
      (await run(h.dir, ["retro", "measures", "--json", "--days", "3", "--at", AT])).out,
    );
    expect(three.days).toBe(3);
    expect(value(three, "owner_prompt_count")).not.toBe(value(json, "owner_prompt_count"));
    expect(three.requests.days).toBe(3);
    const text = (await run(h.dir, ["retro", "measures", "--days", "3", "--at", AT])).out;
    expect(text).toContain("  owner_prompt_count (count): 4 | daily 0 0 4");
  });

  test("refuses a bad --at and a bad --days", async () => {
    const h = home();
    expect((await run(h.dir, ["retro", "measures", "--at", "yesterday"])).code).not.toBe(0);
    expect((await run(h.dir, ["retro", "measures", "--days", "0"])).code).not.toBe(0);
  });
});
