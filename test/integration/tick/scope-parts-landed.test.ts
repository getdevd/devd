import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { currentPartsPaths } from "../../../src/tick/scope.ts";
import { budget } from "../../helpers/budget.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two clones of about 8 git commands each, a squash, and two reads of about 20 each.
setDefaultTimeout(budget({ git: 60 }));

/** A clone with the card worktree `devd/A-1` in a temp directory, with one commit that adds `file`. */
async function cardWorktree(file: string) {
  const clone = await GitRepo.create({ "seed.txt": "seed\n" });
  const before = await clone.git(["rev-parse", "main"]);
  const wt = tempDir();
  await clone.git(["worktree", "add", "-q", "-b", "devd/A-1", wt, "main"]);
  writeFileSync(join(wt, file), `${file}\n`);
  await clone.git(["-C", wt, "add", "-A"]);
  await clone.git(["-C", wt, "commit", "-q", "-m", `add ${file}`]);
  return { clone, wt, before };
}

test("currentPartsPaths: a repo that landed by squash and holds its landed tree adds no path", async () => {
  const a = await cardWorktree("a.txt");
  const b = await cardWorktree("b.txt");
  // Repo b landed by squash: main has a new commit with b's tree, so b's merge base is still
  // the old main and its own diff is not empty.
  await b.clone.git(["merge", "-q", "--squash", "devd/A-1"]);
  await b.clone.git(["commit", "-q", "-m", "squash of b"]);
  const treeB = await b.clone.git(["-C", b.wt, "rev-parse", "HEAD^{tree}"]);
  expect(await b.clone.git(["-C", b.wt, "merge-base", "main", "HEAD"])).toBe(b.before);
  const parts = [
    { key: "a", repo: a.wt },
    { key: "b", repo: b.wt },
  ];
  const clock = new FakeClock(0);
  const landing = { repo_key: "b", head_tree: treeB, base_commit: b.before };
  expect(await currentPartsPaths(parts, [landing], "A-1", clock)).toEqual(["a/a.txt"]);
  // The control: with no landing, b's change is read too.
  expect(await currentPartsPaths(parts, [], "A-1", clock)).toEqual(["a/a.txt", "b/b.txt"]);
});
