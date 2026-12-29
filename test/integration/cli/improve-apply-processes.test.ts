import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two apply processes run one after the other, each with a 5 s run deadline: 10 s at most,
// plus the proposal setup, inside the 12 s file budget.
setDefaultTimeout(11_000);
const RUN_MS = 5_000;
const WORKER = join(import.meta.dir, "improve-apply.worker.ts");

test("apply in two processes leaves one Todo card and the same id both times", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "personal",
          team: "A",
          api_key_env: "DEVD_TEST_KEY_ONE",
          states: {
            ready: "Ready",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: {
        p1: { repo: "/r/example-handle2/one", connection: "one", owns: { teams: ["A"] } },
      },
    }),
  );
  const never = () => {
    throw new Error("never reached");
  };
  const cli = async (argv: string[]) => {
    let out = "";
    const code = await main(argv, {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: never,
      reviewer: never,
      verifyResults: storedVerifyResults,
      runner: never,
      git: never,
      codeHost: never,
      readStdin: async () => "",
    });
    return { code, out };
  };
  const added = await cli([
    "improve",
    "add",
    "--title",
    "Shorter prompts",
    "--goal",
    "Cut tokens",
    "--criterion",
    "A is fast",
    "--criterion",
    "B is small",
  ]);
  const id = added.out.trim();
  await cli(["improve", "approve", id, "--by", "owner"]);

  const dir = tempDir();
  const start = async (n: number) => {
    const stateFile = join(dir, `state-${n}`);
    const res = await run(
      {
        cmd: process.execPath,
        args: [WORKER, home, id, "p1", stateFile],
        purpose: "run one improve apply command",
        timeoutMs: RUN_MS,
        env: childEnv(home),
      },
      { clock: realClock, logger: new MemoryLogger(realClock) },
    );
    if (!res.ok) throw new Error(res.error.kind);
    return { out: res.value.stdout, code: res.value.exitCode, stateFile };
  };
  const first = await start(1);
  expect(first.code).toBe(0);
  expect(first.out).toBe("FAKE-100\n");
  const cards = JSON.parse(readFileSync(first.stateFile, "utf8"));
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ id: "FAKE-100", title: "Shorter prompts", state: "Todo" });
  expect(cards[0].description).toContain("Cut tokens");
  expect(cards[0].description).toContain("1. A is fast\n2. B is small");

  const second = await start(2);
  expect(second.code).toBe(0);
  expect(second.out).toBe("FAKE-100\n");
  expect(JSON.parse(readFileSync(second.stateFile, "utf8"))).toEqual([]);
  expect(() => readFileSync(`${second.stateFile}.creates`)).toThrow();
});
