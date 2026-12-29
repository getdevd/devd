import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { bothStages } from "../../helpers/two-stage.ts";

/**
 * One full verify waits for at most 9 git commands at GIT_MS and 2 repo commands at
 * COMMAND_MS: 9 x 1 s + 2 x 2 s = 13 s. A refusal stops after 3 git commands (3 s). The
 * sandbox template builds once, in the first case, at 40 s at most. The longest chain is that
 * case: 40 s + 13 s = 53 s, and the whole file 53 s + 4 x 3 s = 65 s. Each case's deadline is
 * 60 s and the manifest budget is 70 s.
 */
const COMMAND_MS = 2_000;
const GIT_MS = 1_000;
const CASE_MS = 60_000;

async function run(env: Record<string, string>) {
  const repo = await SandboxRepo.create();
  const rec = join(repo.scratch, "rec");
  repo.config({
    test: ["sh", "-c", `printf '%s' "\${DEVD_TEST_RUN_FILE_JOBS-UNSET}" > '${rec}.filejobs'`],
    command_timeout_ms: COMMAND_MS,
  });
  let err = "";
  const deps: CliDeps = {
    clock: new SupervisedClock(1_000_000),
    env: { ...repo.env(), ...env },
    cwd: repo.dir,
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("devd verify never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("devd verify never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
    gitTimeoutMs: GIT_MS,
  };
  const code = await bothStages(
    ["verify", "--card", "MOX-1", "--check", repo.check({ no_behaviour: "a refactor" })],
    deps,
  );
  return { code, err, file: `${rec}.filejobs` };
}

describe("devd verify: DEVD_TEST_RUN_FILE_JOBS", () => {
  // The empty value and the parsing are unit-tested on resolveFileJobs.
  test(
    "a valid value reaches the test command",
    async () => {
      const res = await run({ DEVD_TEST_RUN_FILE_JOBS: "3" });
      expect(res.code).toBe(0);
      expect(readFileSync(res.file, "utf8")).toBe("3");
    },
    CASE_MS,
  );

  for (const bad of ["0", "-1", "2.5", "abc"]) {
    test(
      `${bad} is refused with exit 2, the name and the value; no test runs`,
      async () => {
        const res = await run({ DEVD_TEST_RUN_FILE_JOBS: bad });
        expect(res.code).toBe(2);
        expect(res.err).toContain("DEVD_TEST_RUN_FILE_JOBS");
        expect(res.err).toContain(`"${bad}"`);
        expect(existsSync(res.file)).toBe(false);
      },
      CASE_MS,
    );
  }
});
