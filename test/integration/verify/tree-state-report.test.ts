import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { readTreeState } from "../../../src/verify/verify.ts";
import { childEnv } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The tree state that verify reads for a gate-pass stamp, in a real checkout. */
async function stateOf(repo: GitRepo, report: string) {
  const home = tempDir("tree-state-home-");
  const clock = new SupervisedClock(1_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return await readTreeState({
      deps: {
        clock,
        logger: new MemoryLogger(clock),
        env: childEnv(home),
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
      },
      root: repo.dir,
      config: RepoConfig.parse({ lint: ["true"], test: ["true"], test_report: report }),
    });
  } finally {
    store.value.close();
  }
}

describe("readTreeState and the untracked test report", () => {
  test("only the untracked report is clean; an untracked other.txt is not", async () => {
    const repo = await GitRepo.create({ "a.txt": "a" });
    repo.write(".devd-test-report.xml", "<testsuites/>");
    expect((await stateOf(repo, ".devd-test-report.xml"))?.clean).toBe(true);
    repo.write("other.txt", "o");
    expect((await stateOf(repo, ".devd-test-report.xml"))?.clean).toBe(false);
  });

  test("a report in a new folder is clean, also when the config path starts with ./", async () => {
    const repo = await GitRepo.create({ "a.txt": "a" });
    repo.write("reports/junit.xml", "<testsuites/>");
    expect((await stateOf(repo, "reports/junit.xml"))?.clean).toBe(true);
    expect((await stateOf(repo, "./reports/junit.xml"))?.clean).toBe(true);
    repo.write("reports/other.txt", "o");
    expect((await stateOf(repo, "reports/junit.xml"))?.clean).toBe(false);
  });

  test("a tracked, modified report is not clean", async () => {
    const repo = await GitRepo.create({ "a.txt": "a", ".devd-test-report.xml": "old" });
    repo.write(".devd-test-report.xml", "new");
    expect((await stateOf(repo, ".devd-test-report.xml"))?.clean).toBe(false);
  });
});
