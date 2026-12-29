import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { describeConfigError, loadRepoConfig } from "../core/config.ts";
import { parseCardKey } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeRunError, type RunDeps, run } from "../core/run.ts";
import type { Store } from "../core/store.ts";

/** The deadline of each git command, in ms, unless the caller sets one. */
export const GIT_TIMEOUT_MS = 60_000;

/** What the git commands need: `worktreeGitTimeoutMs` replaces the default deadline (a test hook). */
export type WorktreeDeps = RunDeps & {
  readonly worktreeGitTimeoutMs?: number | undefined;
  /** Replaces the git process (a test hook): gets the arguments after `-C <dir>`. */
  readonly worktreeGit?:
    | ((
        dir: string,
        args: readonly string[],
      ) => Promise<{ exitCode: number; stdout: string; stderr: string }>)
    | undefined;
};

export async function git(
  dir: string,
  args: readonly string[],
  deps: WorktreeDeps,
): Promise<Result<string, string>> {
  if (deps.worktreeGit !== undefined) {
    const out = await deps.worktreeGit(dir, args);
    if (out.exitCode === 0) return ok(out.stdout.trim());
    return err(`git ${args.join(" ")}: ${out.stderr.trim() || `exit ${out.exitCode}`}`);
  }
  const res = await run(
    {
      cmd: "git",
      args: ["-C", dir, ...args],
      purpose: `spawn: git ${args[0] ?? ""}`,
      timeoutMs: deps.worktreeGitTimeoutMs ?? GIT_TIMEOUT_MS,
    },
    deps,
  );
  if (!res.ok) return err(describeRunError(res.error));
  if (res.value.exitCode !== 0) {
    const detail = res.value.timedOut ? "timed out" : res.value.stderr.trim();
    return err(`git ${args.join(" ")}: ${detail || `exit ${res.value.exitCode}`}`);
  }
  return ok(res.value.stdout.trim());
}

/** The file in a worktree's git admin folder that names who made it; `scripts/disk-cleanup.sh` reads it. */
export const ORIGIN_FILE = "devd-origin";

/**
 * The files devd writes into a worktree's `.devd/` folder. They are untracked and belong to devd,
 * not to the card, so a worktree is made with them excluded from git: `git status --porcelain`
 * then shows only work the card did. `scripts/disk-cleanup.sh` holds the same list.
 */
export const DEVD_OWN_PATHS: readonly string[] = [
  "/.devd/junit.xml",
  "/.devd/setup-done",
  "/.devd/gate-admission.tsv",
  "/.devd/handoff.md",
  "/.devd/clean-rebase.json",
  "/.devd/card-proposed.md",
  "/.devd/check.json",
  "/.devd/check-*.json",
];

/**
 * The git arguments that write `owner=<owner>` to `<git admin folder>/devd-origin` of the
 * worktree the command runs in, and add `DEVD_OWN_PATHS` to the clone's `info/exclude` (git
 * reads that one file for every worktree of a clone; a line already there is not added again).
 * Git runs the alias with `sh`, so this works through any git runner, local or remote. The
 * mark is outside the working tree: it never makes the worktree dirty. `owner` is a card id or
 * a `role-*` name; any other text is refused.
 */
export function markArgs(owner: string): string[] {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(owner)) throw new Error(`bad worktree owner: ${owner}`);
  const paths = DEVD_OWN_PATHS.map((p) => `'${p}'`).join(" ");
  const exclude =
    `e="$(git rev-parse --path-format=absolute --git-path info/exclude)" && mkdir -p "$(dirname "$e")" && ` +
    `for p in ${paths}; do grep -qxF -- "$p" "$e" 2>/dev/null || printf '%s\\n' "$p" >>"$e"; done`;
  return [
    "-c",
    `alias.devd-mark=!printf 'owner=%s\\n' ${owner} >"$(git rev-parse --absolute-git-dir)/${ORIGIN_FILE}" && ${exclude}`,
    "devd-mark",
  ];
}

/** The repo's default branch: the repo config's `default_branch`, else main. */
export function defaultBranch(root: string): Result<string, string> {
  const path = join(root, ".devd", "config.json");
  const config = existsSync(path) ? loadRepoConfig(path) : null;
  if (config !== null && !config.ok) return err(describeConfigError(config.error));
  return ok(config?.value.default_branch ?? "main");
}

/** The ref a new card branch starts from: the default branch, origin's copy when there is one. */
async function baseRef(root: string, deps: WorktreeDeps): Promise<Result<string, string>> {
  const found = defaultBranch(root);
  if (!found.ok) return found;
  const branch = found.value;
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
    if ((await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], deps)).ok)
      return ok(ref);
  }
  return err(`the repo has no branch ${branch} to start the card from`);
}

/**
 * Fetches the default branch from origin into its tracking ref, so the base is origin's
 * current head. A repo with no origin has nothing to fetch; any other failure is returned.
 */
async function fetchOrigin(root: string, deps: WorktreeDeps): Promise<Result<string, string>> {
  const branch = defaultBranch(root);
  if (!branch.ok) return branch;
  const remotes = await git(root, ["remote"], deps);
  if (!remotes.ok) return remotes;
  if (!remotes.value.split("\n").includes("origin")) return ok("");
  const b = branch.value;
  return git(root, ["fetch", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`], deps);
}

/**
 * The branch of a new worktree: the card key itself (D6). A value that is not a key (an
 * older bare id) keeps the old `devd/<card>` name. A worktree made before keys keeps the
 * `branch` of its `worktrees` row; callers with a row use `storedBranch`.
 */
export function worktreeBranch(card: string): string {
  return parseCardKey(card) === null ? `devd/${card}` : card;
}

/** The path a new worktree of the card gets in the clone `root`. */
export function builtWorktreePath(root: string, card: string): string {
  return join(root, ".devd", "worktrees", card);
}

/** The branch a card's worktree on a machine has: its row's, else the one a new worktree gets. */
export function storedBranch(store: Store, card: string, machine: string): string {
  return store.getWorktree(card, machine)?.branch ?? worktreeBranch(card);
}

/**
 * The clone of a worktree path in the layout below, `<clone>/.devd/worktrees/<name>`, from the
 * path alone with no disk read; null for any other path. A path of another machine is fine.
 */
export function layoutRoot(worktree: string): string | null {
  const root = resolve(worktree, "..", "..", "..");
  return join(root, ".devd", "worktrees", basename(worktree)) === worktree ? root : null;
}

/** The main checkout a card worktree belongs to: the inverse of the layout below. */
export function mainCheckout(worktree: string, recordedRoot?: string): Result<string, string> {
  if (recordedRoot !== undefined) return ok(recordedRoot);
  const root = layoutRoot(worktree);
  if (root !== null) return ok(root);
  // Git records linked-worktree membership itself, including worktrees created outside DevD.
  try {
    const pointer = readFileSync(join(worktree, ".git"), "utf8").trim();
    if (pointer.startsWith("gitdir: ")) {
      const gitDir = resolve(worktree, pointer.slice(8));
      const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
      const commonDir = realpathSync(resolve(gitDir, common));
      if (basename(commonDir) === ".git") return ok(dirname(commonDir));
    }
  } catch {
    /* A missing or invalid git pointer is not a linked checkout. */
  }
  return err(`${worktree} is not a linked worktree`);
}

/**
 * The card's worktree, `<repo>/.devd/worktrees/<card>` on branch `devd/<card>`, made from
 * the default branch when it does not exist yet. `cwd` may be anywhere in the repo or in
 * one of its worktrees: the main checkout is found from git's common directory.
 */
export async function cardWorktree(
  cwd: string,
  card: string,
  deps: WorktreeDeps,
  at?: StoredWorktree,
): Promise<Result<string, string>> {
  const made = await makeCardWorktree(cwd, card, deps, at);
  return made.ok ? ok(made.value.path) : made;
}

/** The path and branch that a card's `worktrees` row holds; they replace the ones built from its key. */
export type StoredWorktree = { readonly path: string; readonly branch: string };

/** A card's worktree and what the call that returned it made: `undoCardWorktree` removes that. */
export type MadeWorktree = {
  readonly path: string;
  /** The main checkout of the clone. */
  readonly root: string;
  readonly branch: string;
  readonly madeWorktree: boolean;
  readonly madeBranch: boolean;
};

/** The real path of the clone that `cwd` is in: two paths into one clone give one root. */
export async function cloneRoot(cwd: string, deps: WorktreeDeps): Promise<Result<string, string>> {
  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], deps);
  return common.ok ? ok(realpathSync(dirname(common.value))) : common;
}

/**
 * Writes the mark in the worktree just made. When that fails the worktree would be unmarked, and
 * the cleanup would keep it for good, so it is removed again (and the branch too when `branch` is
 * set) and the failure is returned.
 */
async function markOrUndo(
  path: string,
  root: string,
  card: string,
  branch: string | null,
  deps: WorktreeDeps,
): Promise<Result<void, string>> {
  const marked = await git(path, markArgs(card), deps);
  if (marked.ok) return ok(undefined);
  await git(root, ["worktree", "remove", "--force", path], deps);
  if (branch !== null) await git(root, ["branch", "-D", branch], deps);
  return err(`could not mark the worktree ${path}: ${marked.error}`);
}

/** `cardWorktree`, with what this call made. */
export async function makeCardWorktree(
  cwd: string,
  card: string,
  deps: WorktreeDeps,
  at?: StoredWorktree,
): Promise<Result<MadeWorktree, string>> {
  const cloned = await cloneRoot(cwd, deps);
  if (!cloned.ok) return cloned;
  const root = cloned.value;
  const { path, branch } = at ?? {
    path: builtWorktreePath(root, card),
    branch: worktreeBranch(card),
  };
  const found = { path, root, branch, madeWorktree: false, madeBranch: false };
  if (existsSync(path)) {
    const top = await git(path, ["rev-parse", "--show-toplevel"], deps);
    if (top.ok && realpathSync(top.value) === path) return ok(found);
    return err(`${path} exists but is not a worktree`);
  }
  const exists = await git(
    root,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    deps,
  );
  if (exists.ok) {
    const added = await git(root, ["worktree", "add", path, branch], deps);
    if (!added.ok) return added;
    const marked = await markOrUndo(path, root, card, null, deps);
    if (!marked.ok) return marked;
    return ok({ ...found, madeWorktree: true });
  }
  // A new branch starts at the current head of origin's default branch, not at an old local ref.
  const fetched = await fetchOrigin(root, deps);
  if (!fetched.ok) return fetched;
  const base = await baseRef(root, deps);
  if (!base.ok) return base;
  const added = await git(root, ["worktree", "add", "-b", branch, path, base.value], deps);
  if (!added.ok) return added;
  const marked = await markOrUndo(path, root, card, branch, deps);
  if (!marked.ok) return marked;
  return ok({ ...found, madeWorktree: true, madeBranch: true });
}

/** Removes the worktree and the branch that `makeCardWorktree` made; what it found stays. */
export async function undoCardWorktree(
  made: MadeWorktree,
  deps: WorktreeDeps,
): Promise<Result<void, string>> {
  if (made.madeWorktree) {
    const removed = await git(made.root, ["worktree", "remove", "--force", made.path], deps);
    if (!removed.ok) return removed;
  }
  if (made.madeBranch) {
    const deleted = await git(made.root, ["branch", "-D", made.branch], deps);
    if (!deleted.ok) return deleted;
  }
  return ok(undefined);
}
