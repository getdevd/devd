import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { VerifyInput, VerifyOutcome } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

/** A build-only repo has no check file: `devd verify --card` alone must reach the verifier. */
test("devd verify --card without --check calls the verifier with no check path", async () => {
  const home = tempDir("verify-no-check-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  const inputs: VerifyInput[] = [];
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: markCheckout(home),
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async (input): Promise<VerifyOutcome> => {
      inputs.push(input);
      return { result: null, error: null };
    },
  };
  const code = await main(["verify", "--card", "A-1"], deps);
  expect(inputs).toHaveLength(1);
  expect(inputs[0]?.checkPath).toBeUndefined();
  expect(code).toBe(0);
});
