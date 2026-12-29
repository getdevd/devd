import { expect, test } from "bun:test";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { preflight } from "../../../src/sessions/preflight.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

// One preflight call starts a few git children, each with a 60 s deadline.
const budget = 12 * 60_000 + 30_000;

test(
  "a git that cannot start is a failure in the report, not a crash",
  async () => {
    const t = await engineerRepo();
    const logger = new MemoryLogger(t.clock);
    const failures = await preflight(t.repo.dir, t.repo.dir, {
      clock: t.clock,
      logger,
      env: t.env,
      which: (c) => (c === "gh" ? null : `/usr/bin/${c}`),
      probe: fakeProbe(),
      version: TEST_VERSION,
      gitCmd: join(tempDir(), "no-such-git"),
    });
    // The git failure does not hide the machine checks that follow it.
    expect(failures.map((f) => [f.check, f.fix])).toEqual([
      ["repo", "install git"],
      ["tool:gh", "install gh"],
    ]);
  },
  budget,
);
