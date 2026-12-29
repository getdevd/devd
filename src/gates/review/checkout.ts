import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { devdTemp, pidOwner } from "../../core/devd-temp.ts";
import { err, ok, type Result } from "../../core/result.ts";
import { describeRunError, type RunDeps, run } from "../../core/run.ts";
import type { ChangeError, PartIds } from "./change.ts";

/** A checkout of the reviewed commit in a new temp directory, and how to remove it. */
export type ReviewCheckout = { readonly dir: string; readonly remove: () => void };

/**
 * The environment of the checkout's git commands: this process's environment without any
 * `GIT_*` variable (no `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG_PARAMETERS` and the like), and
 * no system or global config. The new repository is made from no template, so its config holds
 * only git init's defaults and it has no hooks: no hook, filter driver, line-ending setting or
 * fsmonitor can apply.
 */
function isolatedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}

/**
 * The attributes the checkout writes with: they take precedence over every `.gitattributes`
 * of the tree, so no file is converted (no line ending, ident or encoding change) and no
 * filter runs. Each file has its committed bytes.
 */
const NO_TRANSFORM = "* -text !eol -filter -ident !working-tree-encoding\n";

/** Runs isolated git in `dir`; a failure is a `git-failed` change error. */
async function git(
  dir: string,
  args: readonly string[],
  deps: RunDeps,
): Promise<Result<string, ChangeError>> {
  const command = args[0] ?? "";
  const res = await run(
    {
      cmd: "git",
      args: ["-C", dir, ...args],
      purpose: `review: checkout git ${command}`,
      timeoutMs: 60_000,
      env: isolatedEnv(),
    },
    deps,
  );
  if (!res.ok) return err({ kind: "git-failed", command, detail: describeRunError(res.error) });
  const out = res.value;
  if (out.exitCode !== 0) {
    const detail = out.timedOut ? "timed out" : out.stderr.trim() || `exit ${out.exitCode}`;
    return err({ kind: "git-failed", command, detail });
  }
  return ok(out.stdout.trim());
}

let fetchCounter = 0;

/**
 * Fetches the default branch of origin into `repo` and returns its commit, so a review reads
 * what origin holds and not a checkout that lags it. The fetch goes into a ref that only this
 * call uses (its name holds the process id and a counter), which the call reads and deletes;
 * `FETCH_HEAD` is one file per clone, so another fetch could rewrite it. A failure is the fetch
 * error with the hint to fetch by hand. The fetch uses the caller's own git config, which
 * holds its credentials.
 */
export async function fetchedReviewHead(
  repo: string,
  deps: RunDeps,
): Promise<Result<string, string>> {
  const hint = "run git fetch in the repo";
  fetchCounter += 1;
  const ref = `refs/devd-review/${process.pid}-${fetchCounter}`;
  const fetch = await run(
    {
      cmd: "git",
      args: ["-C", repo, "fetch", "--quiet", "--no-tags", "origin", `HEAD:${ref}`],
      purpose: "review: fetch origin",
      timeoutMs: 60_000,
    },
    deps,
  );
  if (!fetch.ok) return err(`git fetch origin failed: ${describeRunError(fetch.error)}; ${hint}`);
  if (fetch.value.exitCode !== 0) {
    const why = fetch.value.timedOut
      ? "timed out"
      : fetch.value.stderr.trim().split("\n")[0] || `exit ${fetch.value.exitCode}`;
    return err(`git fetch origin failed: ${why}; ${hint}`);
  }
  const head = await git(repo, ["rev-parse", "--verify", `${ref}^{commit}`], deps);
  await git(repo, ["update-ref", "-d", ref], deps);
  return head.ok ? ok(head.value) : err(`git fetch origin gave no commit; ${hint}`);
}

/**
 * Checks out `commit` of `repo` at `dir`: a new repository, made from no template, whose object
 * store borrows the repo's objects (git alternates), with HEAD detached at the commit. Symlinks
 * are written as plain files that hold the link text, so no path in the checkout leads out of
 * it. Only committed files are there, with their committed bytes, and nothing is written to
 * `repo`.
 */
async function checkoutAt(
  dir: string,
  repo: string,
  commit: string,
  deps: RunDeps,
): Promise<Result<void, ChangeError>> {
  const common = await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"], deps);
  if (!common.ok) return common;
  mkdirSync(dir, { recursive: true });
  const init = await git(dir, ["init", "-q", "--template="], deps);
  if (!init.ok) return init;
  const gitDir = join(dir, ".git");
  mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
  writeFileSync(
    join(gitDir, "objects", "info", "alternates"),
    `${join(common.value, "objects")}\n`,
  );
  mkdirSync(join(gitDir, "info"), { recursive: true });
  writeFileSync(join(gitDir, "info", "attributes"), NO_TRANSFORM);
  const out = await git(
    dir,
    ["-c", "core.symlinks=false", "checkout", "-q", "--detach", commit],
    deps,
  );
  return out.ok ? ok(undefined) : out;
}

/**
 * The checkout a reviewer reads: the commit `readChange` read, in a new temp directory. For a
 * card of several repositories it is a parent with each part's checkout at `<key>/`, the
 * prefix its diff uses. A failure removes the directory and is a change error.
 */
export async function makeCheckout(
  repo: string,
  change: {
    readonly headCommit: string;
    readonly parts?: readonly Pick<PartIds, "key" | "repo" | "headCommit">[];
  },
  deps: RunDeps,
  { sourceOnly = false } = {},
): Promise<Result<ReviewCheckout, ChangeError>> {
  // The checkout goes in a child folder: the marker file of devdTemp sits in the parent.
  const root = devdTemp("review-checkout", pidOwner());
  const dir = join(root, "checkout");
  mkdirSync(dir);
  const remove = () => rmSync(root, { recursive: true, force: true });
  const parts = change.parts?.map((p) => ({
    at: join(dir, p.key),
    repo: p.repo,
    commit: p.headCommit,
  })) ?? [{ at: dir, repo, commit: change.headCommit }];
  try {
    for (const p of parts) {
      const made = await checkoutAt(p.at, p.repo, p.commit, deps);
      if (!made.ok) {
        remove();
        return made;
      }
      if (sourceOnly) rmSync(join(p.at, ".git"), { recursive: true, force: true });
    }
  } catch (e) {
    remove();
    return err({ kind: "git-failed", command: "checkout", detail: String(e) });
  }
  return ok({ dir, remove });
}
