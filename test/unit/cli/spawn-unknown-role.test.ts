import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function devd(argv: readonly string[]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000_000),
    env: { HOME: home },
    cwd: home,
    out: () => {},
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
  return { code: await main(argv, deps), err };
}

test("devd spawn groomer exits non-zero with an unknown-role message", async () => {
  const res = await devd(["spawn", "groomer", "--project", "P", "--card", "A-1"]);
  expect(res.code).toBe(EXIT_USAGE);
  expect(res.err).toContain("devd spawn: ");
  expect(res.err).toContain('expected one of "em"|"tl"|"engineer"');
  expect(res.err).not.toContain("a groomer needs");
});

test("devd groom is unknown to the router and its help text", async () => {
  const res = await devd(["groom", "end", "--project", "P"]);
  expect(res.code).toBe(EXIT_USAGE);
  expect(res.err).toContain('devd: unknown command "groom"');
  expect(res.err).not.toMatch(/^\s+groom /m);
});
