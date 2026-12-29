import { expect, setDefaultTimeout, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { partsDigest, reviewKeyOf } from "../../../src/gates/review/change.ts";
import { budget } from "../../helpers/budget.ts";
import { GitRepo } from "../../helpers/git-repo.ts";

// Two repos of about 6 git commands each, and three key reads of 8.
setDefaultTimeout(budget({ git: 40 }));

const clock = new FakeClock(0);
const deps = { clock, logger: new MemoryLogger(clock) };

/** A repo on branch `work` with one commit past main; returns it and main's commit before. */
async function repoWith(file: string) {
  const repo = await GitRepo.create({ "seed.txt": "seed\n" });
  const before = await repo.git(["rev-parse", "main"]);
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write(file, `${file}\n`);
  await repo.commitAll(`change ${file}`);
  return { repo, before };
}

test("a repo at its landed tree keys at the landing base; a moved repo keys at its merge base", async () => {
  const a = await repoWith("a.txt");
  const b = await repoWith("b.txt");
  // Repo b landed directly: main is its HEAD, so its merge base is its HEAD.
  await b.repo.git(["update-ref", "refs/heads/main", "HEAD"]);
  const headB = await b.repo.git(["rev-parse", "HEAD"]);
  const treeB = await b.repo.git(["rev-parse", "HEAD^{tree}"]);
  const landing = { repo_key: "b", head_tree: treeB, base_commit: b.before };
  const parts = [
    { key: "a", repo: a.repo.dir },
    { key: "b", repo: b.repo.dir },
  ];
  const key = await reviewKeyOf(parts, [landing], deps);
  if (!key.ok) throw new Error(key.error.kind);
  const [partA, partB] = key.value.parts;
  expect(partA).toMatchObject({ key: "a", baseCommit: a.before, landed: false });
  expect(partB).toMatchObject({ key: "b", baseCommit: b.before, headTree: treeB, landed: true });
  expect(key.value.baseCommit).toBe(
    partsDigest([
      ["a", a.before],
      ["b", b.before],
    ]),
  );
  // The raw merge base of b differs, so the landing step is what makes the key.
  expect(headB).not.toBe(b.before);
  // A landing of another repo key, or with another tree, does not apply.
  const other = await reviewKeyOf(parts, [{ ...landing, repo_key: "a" }], deps);
  if (!other.ok) throw new Error(other.error.kind);
  expect(other.value.parts[1]).toMatchObject({ baseCommit: headB, landed: false });
  // Repo b moves on from its landed tree: its merge base again.
  b.repo.write("b.txt", "later\n");
  await b.repo.commitAll("a later change in b");
  const moved = await reviewKeyOf(parts, [landing], deps);
  if (!moved.ok) throw new Error(moved.error.kind);
  expect(moved.value.parts[1]).toMatchObject({ baseCommit: headB, landed: false });
});
