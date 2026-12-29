/**
 * `devd review` as its own process: the production wiring (codex Reviewer, system
 * clock), with a fake tracker that holds card A-1 so no request leaves the machine.
 */
import { writeFileSync } from "node:fs";
import { main } from "../../../src/cli/router.ts";
import { systemClock } from "../../../src/core/clock.ts";
import { run } from "../../../src/core/run.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";

/**
 * What `devd review` and its `codex` child see. Both get the controlled PATH and HOME the test
 * gave, the harness markers and the stub's directory. Only `devd review` also gets the tracker key
 * named in the config; `codex` does not need it. Any other variable of the parent stays out.
 */
const CHILD = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "NO_COLOR",
  "TERM",
  "DEVD_TEST_RUN",
  "CODEX_STUB_DIR",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
];
const pick = (names: readonly string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
};
const childEnv = pick(CHILD);
const env = pick([...CHILD, "DEVD_TEST_KEY_ONE"]);

const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
tracker.put("A-1", "Todo", process.env.REVIEW_TEST_TITLE ?? "", process.env.REVIEW_TEST_GOAL ?? "");

type Deps = Parameters<typeof main>[1];
/** A test reads this file to see the env that `main` receives: it is written from the argument itself. */
function seen(given: Deps): Deps {
  const dump = process.env.REVIEW_TEST_ENV_DUMP;
  if (dump !== undefined) writeFileSync(dump, JSON.stringify(given.env));
  return given;
}

const code = await main(
  Bun.argv.slice(2),
  seen({
    clock: systemClock,
    env,
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    which: (command, path) => Bun.which(command, { PATH: path }),
    tracker: fakeFactory({ one: tracker }).factory,
    // `run` copies the ambient env of this process when a request has none.
    reviewer: codexReviewerWith((req, d) =>
      run({ ...req, env: childEnv, timeoutMs: req.timeoutMs }, d),
    ),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  }),
);
process.exitCode = code;
