import { describe, expect, test } from "bun:test";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";

const USAGE = "usage: devd verify --card <id> --check <file>\n";

async function verify(args: readonly string[]) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`a flag error never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: {},
    cwd: "/nowhere",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
  };
  const code = await main(["verify", ...args], deps);
  return { code, out, err };
}

describe("devd verify flags", () => {
  test.each([
    ["no --card", ["--check", "f.json"]],
    ["no flags", []],
  ])("%s prints the usage line and exits 2", async (_name, args) => {
    const res = await verify(args);
    expect(res).toEqual({ code: 2, out: "", err: USAGE });
  });

  test.each([
    ["an invalid card id", ["--card", "", "--check", "f.json"]],
    ["an empty --check", ["--card", "A-1", "--check", ""]],
  ])("%s keeps the schema diagnostic", async (_name, args) => {
    const res = await verify(args);
    expect(res.code).toBe(2);
    expect(res.err).toContain("devd verify: ✖");
    expect(res.err).toContain(USAGE);
    expect(res.err).not.toBe(USAGE);
  });
});
