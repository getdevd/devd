import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 10_000_000_000;
const MIN = 60_000;
const errors = [...Array.from({ length: 8 }, () => "key missing"), "other", "old"];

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
  errors.forEach((error, i) => {
    // "other" is newer than all eight equal errors, so only the count can put "key missing" first.
    const age = error === "old" ? 90 * MIN : error === "other" ? MIN / 2 : (i + 1) * MIN;
    const w = Store.open(dbPath, new FakeClock(NOW - age));
    if (!w.ok) throw new Error("store");
    w.value.appendEvent("tick.error", { project: "p", card: null, stage: "card", error });
    w.value.close();
  });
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

describe("devd events --group", () => {
  test("lists each text with its count, most frequent first, inside the window", async () => {
    const t = setup();
    const r = await t.cli(["events", "--kind", "tick.error", "--since", "60m", "--group"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("8\tkey missing\n1\tother\n");
  });

  test("another kind is refused", async () => {
    const t = setup();
    const r = await t.cli(["events", "--kind", "tick.run", "--since", "60m", "--group"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--group");
  });
});
