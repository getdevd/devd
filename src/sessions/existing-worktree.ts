import { isAbsolute } from "node:path";
import { err, ok, type Result } from "../core/result.ts";
import type { GitRunner } from "../vcs/git.ts";

export type ExistingWorktree = { path: string; root: string; branch: string };

/** Read-only membership checks, usable on the owning host or through its git transport. */
export async function inspectExistingWorktree(
  root: string,
  path: string,
  git: GitRunner,
): Promise<Result<ExistingWorktree, string>> {
  if (!isAbsolute(path)) return err("an existing worktree needs an absolute path");
  const read = async (cwd: string, args: string[]): Promise<Result<string, string>> => {
    const result = await git({ cwd, args, timeoutMs: 5000 });
    if (!result.ok) return result;
    return result.value.exitCode === 0
      ? ok(result.value.stdout.trim())
      : err(result.value.stderr.trim() || `git ${args.join(" ")} failed`);
  };
  const top = await read(path, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) return top;
  if (top.value !== path)
    return err("the existing worktree path must be its canonical top-level directory");
  const primary = await read(root, ["rev-parse", "--show-toplevel"]);
  if (!primary.ok) return primary;
  if (primary.value === path) return err("the existing worktree cannot be the primary checkout");
  const common = await read(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common.ok) return common;
  const expected = await read(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!expected.ok) return expected;
  if (common.value !== expected.value)
    return err("the existing worktree does not belong to the selected configured clone");
  const branch = await read(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch.ok || branch.value === "")
    return err("the existing worktree needs an attached branch");
  return ok({ path, root: primary.value, branch: branch.value });
}
