import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { branchPathsOf, currentBranchPaths } from "../../../src/tick/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "lower-workspace_AGX-4";
const clock = new FakeClock(1);

/** A worktree directory at `path` whose admin HEAD names `branch`. */
function tree(path: string, branch: string): void {
  mkdirSync(path, { recursive: true });
  const admin = join(path, ".admin");
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "HEAD"), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(path, ".git"), `gitdir: ${admin}\n`);
}

const row = (path: string, branch: string, repo_key = "") => ({
  card_id: A,
  machine: "hq",
  path,
  branch,
  created_at: 1,
  repo_key,
});

const readerOf = (byPath: Record<string, string>) => async (cwd: string) =>
  ok({
    baseCommit: "b",
    headCommit: "h",
    headTree: "t",
    diff: `diff --git a/${byPath[cwd]} b/${byPath[cwd]}\n`,
    files: [],
    omitted: [],
  });

describe("scope lookup with a stored row", () => {
  test("the row's path is read before a direct directory", async () => {
    const root = tempDir();
    const stored = join(root, "stored");
    const session = join(root, "session");
    tree(stored, "feature/own");
    tree(session, "feature/own");
    const read = readerOf({ [stored]: "src/stored.ts", [session]: "src/session.ts" });
    const rows = [row(stored, "feature/own")];
    expect(await currentBranchPaths([], A, clock, read, [session], rows)).toEqual([
      "src/stored.ts",
    ]);
  });

  test("an unreadable stored worktree refuses and is not replaced by a direct directory", async () => {
    const root = tempDir();
    const stored = join(root, "stored");
    const session = join(root, "session");
    tree(stored, "other-branch");
    tree(session, "feature/own");
    const read = readerOf({ [stored]: "src/stored.ts", [session]: "src/session.ts" });
    const rows = [row(stored, "feature/own")];
    const result = await branchPathsOf([], A, clock, read, [session], rows);
    expect(result.paths).toBeNull();
    expect(result.refused).toContain(A);
  });

  test("a direct directory is read for a card with no row", async () => {
    const root = tempDir();
    const session = join(root, "session");
    tree(session, `${A}`);
    const read = readerOf({ [session]: "src/session.ts" });
    expect(await currentBranchPaths([], A, clock, read, [session], [])).toEqual(["src/session.ts"]);
  });
});

describe("two rows for one key and machine", () => {
  test("the refusal names both rows", async () => {
    const root = tempDir();
    const p1 = join(root, "wt-1");
    const p2 = join(root, "wt-2");
    tree(p1, "x");
    tree(p2, "y");
    const rows = [row(p1, "x", "r1"), row(p2, "y", "r2")];
    const read = readerOf({ [p1]: "src/1.ts", [p2]: "src/2.ts" });
    const result = await branchPathsOf([], A, clock, read, [], rows);
    expect(result.paths).toBeNull();
    expect(result.refused).toContain(p1);
    expect(result.refused).toContain(p2);
    expect(result.refused).toContain(A);
  });
});
