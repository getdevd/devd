import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** `devd <argv>` with a config that has a project and two workers but no claude_model. */
async function devd(argv: readonly string[]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const ssh = { host: "h", user: "u", key: "/k" };
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      projects: { p1: { repo: home } },
      machines: { w1: { slots: 1, ssh, repos: { p1: ["/r"] } }, w2: { slots: 1, ssh } },
    }),
  );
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

test("an Engineer with --machine and no --worktree parses", async () => {
  const res = await devd(["spawn", "engineer", "--card", "MOX-9", "--machine", "w2"]);
  expect(res.err).not.toContain("--machine requires --worktree");
  // The flags parsed: the next check, the missing model, is what stops it.
  expect(res.err).toContain("devd spawn: set claude_model");
  expect(res.code).toBe(EXIT_USAGE);
});

test("--machine for the EM or a TL is refused", async () => {
  for (const argv of [
    ["spawn", "em", "--machine", "w2"],
    ["spawn", "tl", "--project", "p1", "--machine", "w2"],
  ]) {
    const res = await devd(argv);
    expect(res.code).toBe(EXIT_USAGE);
    expect(res.err).toContain("--machine and --worktree apply to an Engineer only");
  }
});
