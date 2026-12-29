import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok } from "../../src/core/result.ts";
import type { readChange } from "../../src/gates/review/change.ts";
import { worktreeBranch } from "../../src/sessions/worktree.ts";
import { tempDir } from "./tmp.ts";

/**
 * A repo directory with the worktree of `card` in `.devd/worktrees/`, and a change reader
 * that reports `paths` as the diff of that branch. No git runs. No paths: no change.
 */
export function cardBranch(
  card: string,
  paths: readonly string[],
): { cwd: string; readChange: typeof readChange } {
  const cwd = tempDir();
  const tree = join(cwd, ".devd", "worktrees", card);
  mkdirSync(tree, { recursive: true });
  // A worktree's `.git` file names its admin directory, whose HEAD names the card branch.
  const admin = join(cwd, ".git", "worktrees", card);
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, "HEAD"), `ref: refs/heads/${worktreeBranch(card)}\n`);
  writeFileSync(join(tree, ".git"), `gitdir: ${admin}\n`);
  const reader: typeof readChange = async () =>
    paths.length === 0
      ? err({ kind: "empty" })
      : ok({
          baseCommit: "b",
          headCommit: "h",
          headTree: "t",
          diff: paths.map((p) => `diff --git a/${p} b/${p}\n`).join(""),
          files: [],
          omitted: [],
        });
  return { cwd, readChange: reader };
}
