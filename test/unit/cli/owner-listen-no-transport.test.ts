import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { listenCommand } from "../../../src/cli/poll.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("devd poll --listen with no transport prints one line and exits 0 at once", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
  );
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`${what} must not run`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_800_000_000_000),
    env: { HOME: home },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    codeHost: never("code host"),
    git: gitRunner,
    readStdin: async () => "",
  };
  expect(await listenCommand(deps, () => false)).toBe(0);
  expect(out).toBe("no owner transport configured\n");
});
