import { expect, setDefaultTimeout, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { cardKeyOf } from "../../../src/gates/review/card-key.ts";
import { resumeContinuation } from "../../../src/sessions/resume-continuation.ts";
import { budget } from "../../helpers/budget.ts";
import { joinRepos } from "../../helpers/card-key.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { storeReview, storeVerify } from "../../helpers/ship-repo.ts";

// Two repos of about 6 git commands each, and two key reads of 4 per repo.
setDefaultTimeout(budget({ git: 30 }));

test("a card of two repos: the review at the card key, the verify results of the cwd repo by its repo key", async () => {
  const clock = new FakeClock(100);
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const repos = [];
  for (const key of ["a", "b"]) {
    const repo = await GitRepo.create({ "seed.txt": "seed\n" });
    await repo.git(["checkout", "-q", "-b", "work"]);
    repo.write(`${key}.txt`, `${key}\n`);
    await repo.commitAll(`change ${key}`);
    repos.push({
      key,
      dir: repo.dir,
      base: await repo.git(["merge-base", "main", "HEAD"]),
      tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
    });
  }
  joinRepos(store, "A-1", repos);
  const deps = { clock, logger: { log: () => {} } };
  const all = await cardKeyOf(store, "A-1", deps);
  if (!all.ok || all.value === null) throw new Error("no card key");
  storeReview(store, "A-1", { base: all.value.baseCommit, tree: all.value.headTree }, "PASS");
  const [a] = repos;
  if (a === undefined) throw new Error("no repo a");
  // A failed static verify of repo a, under its repo key only.
  storeVerify(store, "A-1", a, false, ["static"], "a");
  const text = await resumeContinuation("A-1", a.dir, store, clock);
  expect(text).toContain("Review: satisfied");
  expect(text).not.toContain("historical PASS");
  expect(text).toContain("Verification: unmet");
});
