import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describeConfigError, loadRepoConfig, repoConfigPath } from "../../core/config.ts";
import { devdTemp, pidOwner } from "../../core/devd-temp.ts";
import { parseCardKey } from "../../core/ids.ts";
import { err, ok, type Result } from "../../core/result.ts";
import { describeRunError, type RunDeps, run } from "../../core/run.ts";
import type { GitRunnerFactory } from "../../vcs/git.ts";
import { GIT_TIMEOUT_MS } from "../worktree.ts";

/** A card branch: `devd/<id>`, or a card key, which `worktreeBranch` gives a keyed card. */
function isCardBranchRef(ref: string): boolean {
  if (!ref.startsWith("refs/heads/")) return false;
  const name = ref.slice("refs/heads/".length);
  return ref.startsWith("refs/heads/devd/") || parseCardKey(name) !== null;
}

/** True for a branch name that a card branch has: `devd/<id>`, or a card key. */
export function isCardBranchName(name: string): boolean {
  return /^devd\/.+/.test(name) || parseCardKey(name) !== null;
}

/** A private index and object store for one launch. The canonical checkout remains linked. */
export type CodexStaging = {
  readonly directory: string;
  readonly head: string;
  readonly branch: string;
};

export async function git(
  cwd: string,
  args: readonly string[],
  deps: RunDeps,
  env: Record<string, string>,
  options?: { preserveHookConfig: true },
): Promise<Result<string, string>> {
  const output = await run(
    {
      cmd: "git",
      args: [
        "-C",
        cwd,
        ...(options?.preserveHookConfig ? [] : ["-c", "core.hooksPath=/dev/null"]),
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      cwd,
      env,
      timeoutMs: GIT_TIMEOUT_MS,
      purpose: "prepare private Codex Git staging",
    },
    deps,
  );
  if (!output.ok) return err(describeRunError(output.error));
  if (output.value.timedOut) return err("private Git staging timed out");
  if (output.value.exitCode !== 0) return err(output.value.stderr.trim() || "Git failed");
  return ok(output.value.stdout.trim());
}

/** A git command on the private folder, given as the git folder; it returns trimmed output. */
export type PrivateGit = (args: readonly string[]) => Promise<Result<string, string>>;

/**
 * Runs git with the private folder as git folder through `exec`, which is a sandboxed runner:
 * the session can write the config of that folder, so a program that the config names must
 * run inside the sandbox. Reads of the worktree objects go through the alternates.
 */
export function privateGit(
  directory: string,
  exec: typeof run,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv,
): PrivateGit {
  const env = {
    ...stagingEnv(inheritedEnv),
    GIT_DIR: directory,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  return async (args) => {
    const output = await exec(
      {
        cmd: "git",
        args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
        cwd: directory,
        env,
        timeoutMs: GIT_TIMEOUT_MS,
        purpose: "run git on the private Codex folder in the sandbox",
      },
      deps,
    );
    if (!output.ok) return err(describeRunError(output.error));
    if (output.value.timedOut) return err("private Git timed out");
    if (output.value.exitCode !== 0) return err(output.value.stderr.trim() || "Git failed");
    return ok(output.value.stdout.trim());
  };
}

/**
 * Seed an empty repository from the canonical HEAD without running checkout hooks or reading
 * configuration from an earlier attempt. Its alternates provide existing objects read-only.
 * New objects, refs and the index belong to the private directory.
 */
export async function prepareCodexStaging(
  worktree: string,
  directory: string,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv = process.env,
): Promise<Result<CodexStaging, string>> {
  const env = stagingEnv(inheritedEnv);
  const refs = await git(worktree, ["symbolic-ref", "HEAD"], deps, env);
  if (!refs.ok) return refs;
  if (!isCardBranchRef(refs.value)) return err("expected an assigned devd branch");
  const branch = refs.value.slice("refs/heads/".length);
  const info = await git(
    worktree,
    [
      "rev-parse",
      "--show-object-format",
      "HEAD",
      "--path-format=absolute",
      "--git-path",
      "objects",
    ],
    deps,
    env,
  );
  if (!info.ok) return info;
  const [format, head, objects, extra] = info.value.split("\n");
  if (
    (format !== "sha1" && format !== "sha256") ||
    head === undefined ||
    head.length !== (format === "sha1" ? 40 : 64) ||
    !/^[0-9a-f]+$/.test(head) ||
    objects === undefined ||
    !objects.startsWith("/") ||
    extra !== undefined
  )
    return err("cannot identify the canonical Git objects");
  const admin = await git(worktree, ["rev-parse", "--absolute-git-dir"], deps, env);
  if (!admin.ok) return admin;
  try {
    // Only the coordinator can decide whether the private index is safe to retire.
    await writeFile(join(admin.value, "devd-codex-staging"), "", { mode: 0o600 });
    await mkdir(directory, { mode: 0o700 });
  } catch (cause) {
    return err(`cannot create private Git staging: ${String(cause)}`);
  }
  const staged = await seedStaging(worktree, directory, format, branch, head, objects, deps, env);
  if (!staged.ok) await rm(directory, { recursive: true, force: true }).catch(() => {});
  return staged;
}

async function seedStaging(
  worktree: string,
  directory: string,
  format: "sha1" | "sha256",
  branch: string,
  head: string,
  objects: string,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<CodexStaging, string>> {
  const init = await git(
    worktree,
    [
      "init",
      "--bare",
      "--template=",
      `--object-format=${format}`,
      `--initial-branch=${branch}`,
      directory,
    ],
    deps,
    env,
  );
  if (!init.ok) return init;
  try {
    await writeFile(join(directory, "objects", "info", "alternates"), `${objects}\n`, {
      flag: "wx",
    });
  } catch (cause) {
    return err(`cannot link canonical Git objects: ${String(cause)}`);
  }
  const update = await git(
    worktree,
    ["--git-dir", directory, "update-ref", `refs/heads/${branch}`, head],
    deps,
    env,
  );
  if (!update.ok) return update;
  const index = await git(worktree, ["--git-dir", directory, "read-tree", head], deps, env);
  return index.ok ? ok({ directory, head, branch }) : index;
}

/** Ignore inherited repository, index, object, and command-line config selection. */
export function stagingEnv(inheritedEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inheritedEnv)) {
    if (!key.startsWith("GIT_") && value !== undefined) env[key] = value;
  }
  return env;
}

/** Compare the private index with the published tree using trusted checkout configuration. */
export async function checkCodexStagedChanges(
  worktree: string,
  index: string,
  published: string,
  deps: RunDeps,
  env: NodeJS.ProcessEnv,
): Promise<Result<void, string>> {
  const checked = await git(
    worktree,
    ["diff-index", "--cached", "--no-ext-diff", "--no-textconv", "--quiet", published, "--"],
    deps,
    { ...stagingEnv(env), GIT_INDEX_FILE: index },
  );
  return checked.ok
    ? ok(undefined)
    : err("private Git index could not be verified against the publication");
}

/** Run in the Engineer sandbox, where only the private index and checkout can change. */
export async function rebaseCodexStaging(
  worktree: string,
  staging: CodexStaging,
  plan: { readonly head: string; readonly base: string; readonly upstream: string },
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv,
): Promise<Result<string, string>> {
  const env = {
    ...stagingEnv(inheritedEnv),
    GIT_DIR: staging.directory,
    GIT_WORK_TREE: worktree,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
  };
  const ref = `refs/heads/${staging.branch}`;
  const active = await git(worktree, ["symbolic-ref", "HEAD"], deps, env);
  if (!active.ok || active.value !== ref) return err("private checkout is on a different branch");
  const head = await git(worktree, ["rev-parse", "--verify", ref], deps, env);
  if (!head.ok || head.value !== plan.head) return err("private checkout changed before rebase");
  const clean = await git(worktree, ["status", "--porcelain", "--untracked-files=no"], deps, env);
  if (!clean.ok) return clean;
  if (clean.value !== "") return err("commit or set aside checkout changes before rebasing");
  const rebased = await git(
    worktree,
    ["rebase", "--no-autostash", "--onto", plan.upstream, plan.base],
    deps,
    env,
  );
  if (!rebased.ok) return rebased;
  return git(worktree, ["rev-parse", "--verify", ref], deps, env);
}

/** Export the assigned branch's new commits as data for the trusted worker to validate. */
export async function exportCodexStaging(
  worktree: string,
  staging: CodexStaging,
  bundlePath: string,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv = process.env,
): Promise<Result<string, string>> {
  const env = {
    ...stagingEnv(inheritedEnv),
    GIT_DIR: staging.directory,
    GIT_WORK_TREE: worktree,
  };
  const ref = `refs/heads/${staging.branch}`;
  const current = await git(worktree, ["rev-parse", "--verify", ref], deps, env);
  if (!current.ok) return current;
  if (current.value === staging.head) return err("private Git staging has no new commits");
  const ancestor = await git(
    worktree,
    ["merge-base", "--is-ancestor", staging.head, current.value],
    deps,
    env,
  );
  if (!ancestor.ok) return err("private Git staging no longer descends from the assigned head");
  const bundle = await git(
    worktree,
    ["bundle", "create", bundlePath, ref, `^${staging.head}`],
    deps,
    env,
  );
  if (!bundle.ok) return bundle;
  const advertised = await git(worktree, ["bundle", "list-heads", bundlePath], deps, env);
  if (advertised.ok && advertised.value === `${current.value} ${ref}`) return ok(current.value);
  return err("private Git branch changed during export");
}

/**
 * Publish data from a worker-owned bundle file under the assignment's lifecycle lock.
 * The caller supplies the checkout and starting ref from its authenticated attempt record.
 */
export async function publishCodexStaging(
  worktree: string,
  assignment: Pick<CodexStaging, "head" | "branch">,
  bundlePath: string,
  expectedCommit: string,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv = process.env,
  approvedUpstream?: string,
): Promise<Result<string, string>> {
  if (!bundlePath.startsWith("/")) return err("expected an absolute worker bundle path");
  const env = {
    ...stagingEnv(inheritedEnv),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const ref = `refs/heads/${assignment.branch}`;
  const checkedOut = await git(worktree, ["symbolic-ref", "HEAD"], deps, env);
  if (!checkedOut.ok) return checkedOut;
  if (!isCardBranchRef(ref) || checkedOut.value !== ref)
    return err("worker checkout does not match the assigned branch");
  const matchesId = (id: string) =>
    /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(id) && id.length === assignment.head.length;
  if (!matchesId(assignment.head)) return err("invalid assigned Git head");
  const advertised = await git(worktree, ["bundle", "list-heads", bundlePath], deps, env);
  if (!advertised.ok) return advertised;
  const head = advertised.value.split(" ", 1)[0] ?? "";
  if (!matchesId(head) || advertised.value !== `${head} ${ref}`)
    return err("bundle must advertise only the assigned branch");
  if (head !== expectedCommit) return err("bundle does not match the authenticated handoff");

  const current = await git(worktree, ["rev-parse", "--verify", ref], deps, env);
  if (!current.ok) return current;
  if (current.value !== assignment.head && current.value !== head)
    return err("assigned Git head changed before publication");

  const verified = await importCodexBundle(
    worktree,
    bundlePath,
    ref,
    assignment.head,
    head,
    deps,
    env,
    approvedUpstream,
  );
  if (!verified.ok) return verified;
  return advanceCodexCheckout(worktree, ref, assignment.head, current.value, head, deps, env);
}

async function importCodexBundle(
  worktree: string,
  bundlePath: string,
  ref: string,
  base: string,
  head: string,
  deps: RunDeps,
  env: Record<string, string>,
  approvedUpstream?: string,
): Promise<Result<void, string>> {
  // unbundle validates prerequisites and imports objects without updating any ref.
  const unpacked = await git(worktree, ["bundle", "unbundle", bundlePath], deps, env);
  if (!unpacked.ok) return unpacked;
  if (unpacked.value !== `${head} ${ref}`) return err("bundle changed during import");
  const commit = await git(worktree, ["cat-file", "-t", head], deps, env);
  if (!commit.ok) return commit;
  if (commit.value !== "commit") return err("bundle branch must point directly to a commit");
  const ancestor = await git(worktree, ["merge-base", "--is-ancestor", base, head], deps, env);
  if (!ancestor.ok) {
    const moved =
      approvedUpstream === undefined
        ? null
        : await git(worktree, ["merge-base", "--is-ancestor", approvedUpstream, head], deps, env);
    if (moved?.ok !== true) return err("bundle does not descend from the assigned Git head");
  }
  const connected = await git(
    worktree,
    ["fsck", "--connectivity-only", "--no-reflogs", "--no-dangling", head],
    deps,
    env,
  );
  if (!connected.ok) return err("bundle commit has missing reachable Git objects");
  const submodules = await refuseNewSubmodules(worktree, base, approvedUpstream, head, deps, env);
  if (!submodules.ok) return submodules;
  return validateCodexIndex(worktree, head, deps, env);
}

/** The submodule entries (path to commit) that `to` adds or changes against `from`. */
async function changedSubmodules(
  worktree: string,
  from: string,
  to: string,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<Map<string, string>, string>> {
  const raw = await git(
    worktree,
    ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", from, to],
    deps,
    env,
  );
  if (!raw.ok) return raw;
  const fields = raw.value.split("\0");
  const changed = new Map<string, string>();
  // Git's own raw format: `:<old mode> <new mode> <old id> <new id> <status>`, then the path.
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = (fields[i] ?? "").split(" ");
    if (meta[1] === "160000") changed.set(fields[i + 1] ?? "", meta[3] ?? "");
  }
  return ok(changed);
}

/**
 * A commit may keep a submodule entry that the published head or the approved upstream holds.
 * One that neither holds is new: trusted git would run the config of its folder.
 */
async function refuseNewSubmodules(
  worktree: string,
  base: string,
  upstream: string | undefined,
  head: string,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<void, string>> {
  const againstBase = await changedSubmodules(worktree, base, head, deps, env);
  if (!againstBase.ok) return againstBase;
  const againstUpstream =
    upstream === undefined ? null : await changedSubmodules(worktree, upstream, head, deps, env);
  if (againstUpstream !== null && !againstUpstream.ok) return againstUpstream;
  for (const [path, commit] of againstBase.value)
    if (againstUpstream === null || againstUpstream.value.get(path) === commit)
      return err(`the commit adds or changes the submodule entry ${JSON.stringify(path)}`);
  return ok(undefined);
}

async function validateCodexIndex(
  worktree: string,
  head: string,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<void, string>> {
  let directory: string;
  try {
    directory = devdTemp("codex-index", pidOwner(), { env });
  } catch (cause) {
    return err(`cannot prepare publication index: ${String(cause)}`);
  }
  try {
    const index = await git(worktree, ["read-tree", head], deps, {
      ...env,
      GIT_INDEX_FILE: join(directory, "index"),
    });
    return index.ok ? ok(undefined) : index;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function advanceCodexCheckout(
  worktree: string,
  ref: string,
  base: string,
  current: string,
  head: string,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<string, string>> {
  if (current === head) {
    const alreadyPublished = await git(
      worktree,
      ["diff-index", "--cached", "--quiet", head, "--"],
      deps,
      env,
    );
    if (alreadyPublished.ok) return ok(head);
  }
  const originalIndex = await git(
    worktree,
    ["diff-index", "--cached", "--quiet", base, "--"],
    deps,
    env,
  );
  if (!originalIndex.ok) return err("assigned checkout has staged changes");
  if (current === base) {
    // The reflog keeps the old head of the branch, which a rebased head replaces.
    const moved = await git(
      worktree,
      ["update-ref", "--create-reflog", "--no-deref", ref, head, base],
      deps,
      env,
    );
    if (!moved.ok) return moved;
  }

  // No -u: worktree files, including edits outside the commit, must survive.
  // A retry with the same bundle can finish after a failure between the ref and index writes.
  const index = await git(worktree, ["read-tree", head], deps, env);
  return index.ok ? ok(head) : index;
}

/** Take the shipping anchor from the coordinator's repository settings. */
export async function codexShippingDefault(
  repository: string,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv,
  gitFactory: GitRunnerFactory,
): Promise<Result<string, string>> {
  const lookup = gitFactory({ ...deps, env: stagingEnv(inheritedEnv) });
  const result = await lookup({
    cwd: repository,
    args: ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (!result.ok || result.value.exitCode !== 0)
    return err("cannot identify the shipping repository");
  const [root, common] = result.value.stdout.trim().split("\n");
  if (!root || !common) return err("cannot identify the shipping repository");
  const config = loadRepoConfig(repoConfigPath(root, common));
  return config.ok ? ok(config.value.default_branch) : err(describeConfigError(config.error));
}

/** Regenerate the transfer from published worker objects, not an attempt's upload bundle. */
export async function exportPublishedCodexBranch(
  worktree: string,
  branch: string,
  commit: string,
  defaultBranch: string,
  bundlePath: string,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv,
): Promise<Result<string, string>> {
  const env = { ...stagingEnv(inheritedEnv), GIT_NO_REPLACE_OBJECTS: "1" };
  const ref = `refs/heads/${branch}`;
  const upstream = `refs/remotes/origin/${defaultBranch}`;
  const current = await git(worktree, ["rev-parse", "--verify", ref], deps, env);
  if (!current.ok || current.value !== commit) return err("published branch changed before export");
  const base = await git(worktree, ["merge-base", commit, upstream], deps, env);
  if (!base.ok) return err("cannot find a shared default-branch base for the published revision");
  const bundle = await git(
    worktree,
    ["bundle", "create", bundlePath, ref, `^${base.value}`],
    deps,
    env,
  );
  if (!bundle.ok) return bundle;
  const listed = await git(worktree, ["bundle", "list-heads", bundlePath], deps, env);
  return listed.ok && listed.value === `${commit} ${ref}`
    ? base
    : err("published branch changed during export");
}

/** Create a disposable checkout using the trusted local repository's objects and upstream. */
export async function openCodexShipCheckout(
  repository: string,
  assignment: Pick<CodexStaging, "branch" | "head">,
  commit: string,
  bundle: Uint8Array,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv,
  defaultBranch: string,
): Promise<Result<{ cwd: string; commonDir: string; cleanup: () => Promise<void> }, string>> {
  const env = {
    ...stagingEnv(inheritedEnv),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const ref = `refs/heads/${assignment.branch}`;
  if (!isCardBranchRef(ref) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(assignment.head))
    return err("invalid Codex shipping assignment");
  let directory: string | undefined;
  let keep = false;
  try {
    const source = await git(repository, ["rev-parse", "--show-toplevel"], deps, env);
    if (!source.ok) return source;
    const common = await git(
      repository,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      deps,
      env,
    );
    if (!common.ok) return common;
    const upstream = await readCodexShipUpstream(repository, deps, inheritedEnv);
    if (!upstream.ok) return upstream;
    const config = await readFile(repoConfigPath(source.value, common.value));
    const scratch = devdTemp("codex-ship", pidOwner(), { env });
    directory = scratch;
    const cwd = join(scratch, "checkout");
    const imported = join(scratch, "handoff.bundle");
    await writeFile(imported, bundle, { mode: 0o600, flag: "wx" });
    const prepared = await initializeCodexShipCheckout(
      {
        repository,
        scratch,
        cwd,
        source: source.value,
        upstream: upstream.value,
        ref,
        head: assignment.head,
        defaultBranch,
      },
      deps,
      env,
      inheritedEnv,
    );
    if (!prepared.ok) return prepared;
    const applied = await publishCodexStaging(
      cwd,
      assignment,
      imported,
      commit,
      deps,
      inheritedEnv,
    );
    if (!applied.ok) return applied;
    const checkout = await git(cwd, ["checkout-index", "--all"], deps, env);
    if (!checkout.ok) return checkout;
    const settings = join(cwd, ".devd");
    await mkdir(settings, { recursive: true });
    if (!(await lstat(settings)).isDirectory()) return err("invalid repository settings directory");
    await writeFile(join(settings, "config.json"), config, { mode: 0o600, flag: "wx" });
    const info = join(cwd, ".git", "info");
    await mkdir(info, { recursive: true });
    await writeFile(join(info, "exclude"), "/.devd/config.json\n", { mode: 0o600, flag: "a" });
    keep = true;
    return ok({
      cwd,
      commonDir: common.value,
      cleanup: () => rm(scratch, { recursive: true, force: true }),
    });
  } catch (cause) {
    return err(`cannot prepare Codex shipping checkout: ${String(cause)}`);
  } finally {
    if (!keep && directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

async function readCodexShipUpstream(
  repository: string,
  deps: RunDeps,
  inheritedEnv: NodeJS.ProcessEnv,
): Promise<Result<{ url: string; helper?: string }, string>> {
  const env = stagingEnv(inheritedEnv);
  const hook = await git(
    repository,
    ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"],
    deps,
    env,
    { preserveHookConfig: true },
  );
  if (!hook.ok) return hook;
  try {
    await access(hook.value, constants.X_OK);
    return err("Codex shipping cannot run the repository's configured pre-push hook");
  } catch (cause) {
    if (
      !(
        cause instanceof Error &&
        "code" in cause &&
        (cause.code === "ENOENT" || cause.code === "ENOTDIR" || cause.code === "EACCES")
      )
    )
      return err("cannot inspect the repository's pre-push hook");
  }
  const remote = await git(repository, ["remote", "get-url", "origin"], deps, env);
  if (!remote.ok) return remote;
  const url = remote.value;
  const push = await git(repository, ["remote", "get-url", "--push", "--all", "origin"], deps, env);
  if (!push.ok) return push;
  if (push.value !== url) return err("Codex shipping requires one push URL matching the fetch URL");
  if (!url.startsWith("https://") && !url.startsWith("http://")) return ok({ url });
  const helper = await git(
    repository,
    ["config", "--get-urlmatch", "credential.helper", url],
    deps,
    env,
  );
  return ok({ url, ...(helper.ok && helper.value ? { helper: helper.value } : {}) });
}

/** Copy only the trusted source's matching helper into the Mac-only temporary checkout. */
async function configureShipCredential(
  cwd: string,
  helper: string | undefined,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<void, string>> {
  if (helper === undefined) return ok(undefined);
  const configured = await git(cwd, ["config", "--local", "credential.helper", helper], deps, env);
  return configured.ok
    ? ok(undefined)
    : err("cannot configure the temporary checkout's Git credentials");
}

async function initializeCodexShipCheckout(
  {
    repository,
    scratch,
    cwd,
    source,
    upstream,
    ref,
    head,
    defaultBranch,
  }: {
    repository: string;
    scratch: string;
    cwd: string;
    source: string;
    upstream: { url: string; helper?: string };
    ref: string;
    head: string;
    defaultBranch: string;
  },
  deps: RunDeps,
  env: Record<string, string>,
  inheritedEnv: NodeJS.ProcessEnv,
): Promise<Result<void, string>> {
  const prepared = await prepareShippingRepo(
    { scratch, cwd, source, upstream: upstream.url },
    deps,
    env,
  );
  if (!prepared.ok) return prepared;
  const identity = await copyShipGitIdentity(repository, cwd, deps, env, inheritedEnv);
  if (!identity.ok) return identity;
  const access = await configureShipCredential(cwd, upstream.helper, deps, env);
  if (!access.ok) return access;
  const anchor = await verifyShippingAnchor(repository, cwd, defaultBranch, head, deps, env);
  if (!anchor.ok) return anchor;
  return seedShippingBranch(cwd, ref, head, deps, env);
}

/** Bind the worker's prerequisite to the configured repository's default branch. */
async function verifyShippingAnchor(
  repository: string,
  scratch: string,
  branch: string,
  base: string,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<void, string>> {
  const ref = `refs/remotes/origin/${branch}`;
  const known = await git(repository, ["merge-base", "--is-ancestor", base, ref], deps, env);
  if (known.ok) return ok(undefined);
  const fetched = await git(
    scratch,
    ["fetch", "--no-tags", "origin", `refs/heads/${branch}`],
    deps,
    env,
  );
  if (!fetched.ok) return err("cannot read the configured default branch for Codex shipping");
  const ancestor = await git(
    scratch,
    ["merge-base", "--is-ancestor", base, "FETCH_HEAD"],
    deps,
    env,
  );
  return ancestor.ok ? ok(undefined) : err("Codex shipping base is outside the default branch");
}

async function seedShippingBranch(
  cwd: string,
  ref: string,
  head: string,
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<void, string>> {
  for (const args of [
    ["update-ref", "--no-deref", ref, head],
    ["symbolic-ref", "HEAD", ref],
    ["read-tree", head],
  ]) {
    const prepared = await git(cwd, args, deps, env);
    if (!prepared.ok) return prepared;
  }
  return ok(undefined);
}

async function prepareShippingRepo(
  {
    scratch,
    cwd,
    source,
    upstream,
  }: {
    scratch: string;
    cwd: string;
    source: string;
    upstream: string;
  },
  deps: RunDeps,
  env: Record<string, string>,
): Promise<Result<void, string>> {
  const cloned = await git(
    scratch,
    ["clone", "--shared", "--no-checkout", "--template=", "--", source, cwd],
    deps,
    env,
  );
  if (!cloned.ok) return cloned;
  for (const args of [
    ["remote", "set-url", "origin", upstream],
    ["config", "--local", "core.hooksPath", "/dev/null"],
    ["config", "--local", "core.fsmonitor", "false"],
  ]) {
    const prepared = await git(cwd, args, deps, env);
    if (!prepared.ok) return prepared;
  }
  return ok(undefined);
}

async function copyShipGitIdentity(
  repository: string,
  cwd: string,
  deps: RunDeps,
  env: Record<string, string>,
  inheritedEnv: NodeJS.ProcessEnv,
): Promise<Result<void, string>> {
  // Read identity only from the configured repository, before the worker's files are present.
  for (const key of ["user.name", "user.email"]) {
    const identity = await git(
      repository,
      ["config", "--get", key],
      deps,
      stagingEnv(inheritedEnv),
    );
    if (!identity.ok || identity.value === "") continue;
    const copied = await git(cwd, ["config", "--local", key, identity.value], deps, env);
    if (!copied.ok) return copied;
  }
  return ok(undefined);
}
