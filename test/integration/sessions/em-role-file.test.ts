/**
 * The real start path of `devd spawn` writes the EM role file, and with `operator.enabled` the
 * operator's, under the devd home's roles directory. Each file holds the text of roles/em.md.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/cli.ts";
import { FakeSessionRunner, inProcessDevd } from "../../helpers/fake-runner.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

/** Starts the session of `role` with a stub runner, in a temporary devd home. */
async function start(role: "em" | "operator", operatorOn: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { p1: { repo: repo.dir } },
      ...(operatorOn ? { operator: { enabled: true } } : {}),
    }),
  );
  writeRepoConfig(repo.dir);
  const clock = new SupervisedClock(1_000_000);
  const box = { dir: tempDir(), ports: new FakeSlotPorts() };
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    PATH: "/usr/bin:/bin",
    HOME: home,
    DEVD_BOX_DIR: box.dir,
    DEVD_BOX_MAX_CHILDREN: "9",
  };
  const base = {
    clock,
    cwd: repo.dir,
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("this test never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("this test never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("this test never reaches a code host");
    },
  };
  const runner = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("a session never starts another session here");
      },
    }),
  );
  const factory = runner.factory();
  let out = "";
  const deps: CliDeps = {
    ...base,
    env,
    slotPorts: () => box.ports,
    runner: (runnerDeps) => factory(runnerDeps),
    readStdin: async () => "",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      out += t;
    },
  };
  const code = await main(["spawn", role], deps);
  return { code, out, file: join(home, ".devd", "roles", `${role}.md`) };
}

describe("the role file that a session start writes", () => {
  const role = readFileSync(join(REPO_ROOT, "roles/em.md"), "utf8");

  for (const [name, operatorOn] of [
    ["em", false],
    ["operator", true],
  ] satisfies ["em" | "operator", boolean][]) {
    test(`the ${name} start holds the text of roles/em.md`, async () => {
      const s = await start(name, operatorOn);
      expect(s.code).toBe(0);
      expect(role.length).toBeLessThanOrEqual(20_000);
      expect(readFileSync(s.file, "utf8")).toContain(role);
      expect(statSync(s.file).isFile()).toBe(true);
    });
  }
});
