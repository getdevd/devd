import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The first test starts two real command processes, each with an 8 s deadline: 16 s at most,
// plus the fixture setup, inside the 20 s file budget.
setDefaultTimeout(19_000);
const RUN_MS = 8_000;
const ENTRY = join(import.meta.dir, "../../../src/cli/main.ts");

async function rig() {
  const fixture = await import("../../helpers/replay-fixture.ts").catch(() => null);
  expect(fixture?.seedReplayStore).toBeDefined();
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  fixture?.seedReplayStore(join(home, ".devd", "devd.db"), fixture?.BASE_FIXTURE ?? []);
  const never = () => {
    throw new Error("never reached");
  };
  const cli = async (argv: string[]) => {
    let out = "";
    let err = "";
    const code = await main(argv, {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: never,
      reviewer: never,
      verifyResults: storedVerifyResults,
      runner: never,
      git: never,
      codeHost: never,
      readStdin: async () => "",
    });
    return { code, out, err };
  };
  const real = async (argv: string[]) => {
    const res = await run(
      {
        cmd: process.execPath,
        args: [ENTRY, ...argv],
        purpose: "run one replay set command",
        timeoutMs: RUN_MS,
        env: childEnv(home),
      },
      { clock: realClock, logger: new MemoryLogger(realClock) },
    );
    if (!res.ok) throw new Error(res.error.kind);
    return { code: res.value.exitCode, out: res.value.stdout, err: res.value.stderr };
  };
  return { home, cli, real };
}

test("create then show lists the first three manifests in order", async () => {
  const { real } = await rig();
  const made = await real(["replay", "set", "create", "--name", "s1", "--size", "3"]);
  expect(made.code).toBe(0);
  const shown = await real(["replay", "set", "show", "s1"]);
  expect(shown.code).toBe(0);
  const ids = shown.out
    .split("\n")
    .slice(2)
    .filter((l) => l !== "")
    .map((l) => l.split("  ")[0]);
  expect(ids).toEqual(["a1", "b1", "c1"]);
});

test("a bad size or a repeated name stores nothing new", async () => {
  const { home, cli } = await rig();
  for (const bad of ["0", "-1", "2.5", "abc"]) {
    const r = await cli(["replay", "set", "create", "--name", "x", `--size=${bad}`]);
    expect(r.code).not.toBe(0);
  }
  const spaced = await cli(["replay", "set", "create", "--name", "x", "--size", "-1"]);
  expect(spaced.code).not.toBe(0);
  const big = await cli(["replay", "set", "create", "--name", "x", "--size", "11"]);
  expect(big.code).not.toBe(0);
  expect(big.err).toBe("shortfall: need 11, have 10; a: 6, b: 3, c: 1\n");
  expect(readdirSync(join(home, ".devd")).includes("replay-sets")).toBe(false);
  await cli(["replay", "set", "create", "--name", "x", "--size", "2"]);
  const again = await cli(["replay", "set", "create", "--name", "x", "--size", "4"]);
  expect(again.code).not.toBe(0);
  const shown = await cli(["replay", "set", "show", "x"]);
  expect(shown.out).toContain("size 2");
});
