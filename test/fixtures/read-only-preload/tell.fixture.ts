/** Run by a parent test with DEVD_READ_ONLY=1 in the child env: the preload must have removed it. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const never = (): never => {
  throw new Error("never");
};

test("devd tell through main is not refused", async () => {
  const home = tempDir("devd-read-only-fixture-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ projects: {} }));
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("no store");
  opened.value.close();
  let err = "";
  const code = await main(["tell", "owner", "SUMMARY x"], {
    clock,
    // hygiene-allow machine-env: the child env is the one its parent test built with childEnv.
    env: { ...process.env, HOME: home },
    cwd: home,
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: never,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  });
  expect(err).toBe("");
  expect(code).toBe(0);
});
