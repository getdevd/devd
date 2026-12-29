import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { acquireLock, describeLockError } from "../../core/locks.ts";
import { err, ok, type Result } from "../../core/result.ts";
import type { RunDeps, run } from "../../core/run.ts";
import { type GitRunnerFactory, gitRunner } from "../../vcs/git.ts";
import { publishCodexHandoff } from "./handoff.ts";
import { codexShippingDefault, git, privateGit, stagingEnv } from "./staging.ts";
import {
  readCodexStagingRecord,
  type StagingRecord,
  writeCodexCheckpoint,
  writeCodexStagingHead,
} from "./staging-record.ts";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LOCK_WAIT_MS = 60_000;

/** What one reconcile step needs. */
export type ReconcileInput = {
  readonly lockDir: string;
  readonly sessionId: string;
  readonly worktree: string;
  /** Runs a command in the sandbox, with writes to the private folder only and no network. */
  readonly sandboxed: typeof run;
  readonly deps: RunDeps;
  readonly env: NodeJS.ProcessEnv;
  readonly gitFactory?: GitRunnerFactory;
};

type Step = (args: readonly string[]) => Promise<Result<string, string>>;

/** A value that the trusted side reads from a git folder that the session can write. */
function commitId(value: string, like: string): Result<string, string> {
  return OBJECT_ID.test(value) && value.length === like.length
    ? ok(value)
    : err("the private folder gave a value that is not a commit id");
}

async function checkpointOf(lockDir: string, sessionId: string, fallback: string): Promise<string> {
  try {
    return (await readFile(join(lockDir, `codex-published-${sessionId}`), "utf8")).trim();
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return fallback;
    throw cause;
  }
}

/**
 * Brings the private git folder of a sandboxed session and its worktree to the same commit.
 *
 * P is the private branch, L the last published head (the checkpoint, else the head of the
 * staging record), W the worktree branch and U the `origin` default branch that the worktree
 * repository holds. A finished step leaves L and the record head equal to P. A step that was
 * cut is finished by the next call. One lock per session covers it.
 */
export async function reconcileCodexPrivate(
  input: ReconcileInput,
): Promise<Result<string, string>> {
  await mkdir(input.lockDir, { recursive: true, mode: 0o700 });
  const lock = await acquireLock(
    join(input.lockDir, `codex-reconcile-${input.sessionId}.lock`),
    { timeoutMs: LOCK_WAIT_MS },
    { clock: input.deps.clock, label: "codex reconcile" },
  );
  if (!lock.ok) return err(describeLockError(lock.error));
  try {
    return await reconcileLocked(input);
  } catch (cause) {
    return err(`cannot reconcile the private Git folder: ${String(cause)}`);
  } finally {
    lock.value.release();
  }
}

/** The heads and the git steps of one reconcile. */
type Heads = {
  readonly lockDir: string;
  readonly sessionId: string;
  readonly worktree: string;
  readonly directory: string;
  readonly recordHead: string;
  readonly record: StagingRecord;
  readonly ref: string;
  readonly L: string;
  readonly W: string;
  readonly P: string;
  readonly U: string | undefined;
  readonly heads: string;
  readonly priv: Step;
  readonly trusted: Step;
};

async function reconcileLocked(input: ReconcileInput): Promise<Result<string, string>> {
  const { lockDir, sessionId, worktree } = input;
  const found = await readCodexStagingRecord(lockDir, sessionId, worktree);
  if (!found.ok) return found;
  if (found.value === null) return ok("no private Git folder");
  const read = await readHeads(input, found.value);
  if (!read.ok) return read;
  const at = read.value;
  const finish = async (head: string): Promise<Result<string, string>> => {
    if ((await checkpointOf(lockDir, sessionId, at.recordHead)) !== head)
      await writeCodexCheckpoint(lockDir, sessionId, head);
    if (at.recordHead !== head) await writeCodexStagingHead(lockDir, sessionId, at.record, head);
    return ok(`private and worktree are on ${head}`);
  };
  if (at.P === at.W) return (await followPublication(at)) ?? finish(at.P);
  if (at.P === at.L) return (await followWorktree(at)) ?? finish(at.W);
  if (at.W !== at.L) return err(`the heads do not match: ${at.heads}`);
  return publish(input, at, finish);
}

/** The private folder gets the default branch, so a rebase there has a target to name. */
async function syncOrigin(
  priv: Step,
  originRef: string,
  upstream: string | undefined,
): Promise<Result<string, string>> {
  if (upstream === undefined) return ok("");
  const known = await priv(["rev-parse", "--verify", "--quiet", originRef]);
  if (known.ok && known.value === upstream) return ok("");
  return priv(["update-ref", originRef, upstream]);
}

async function readHeads(
  input: ReconcileInput,
  record: StagingRecord,
): Promise<Result<Heads, string>> {
  const { lockDir, sessionId, worktree, deps } = input;
  const ref = `refs/heads/${record.branch}`;
  const L = await checkpointOf(lockDir, sessionId, record.head);
  if (!commitId(L, record.head).ok) return err("invalid publication checkpoint");
  const env = {
    ...stagingEnv(input.env),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  const trusted: Step = (args) => git(worktree, args, deps, env);
  const def = await codexShippingDefault(worktree, deps, input.env, input.gitFactory ?? gitRunner);
  if (!def.ok) return def;
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(def.value))
    return err("the default branch name is not safe");
  const originRef = `refs/remotes/origin/${def.value}`;
  const worktreeHead = await trusted(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!worktreeHead.ok) return worktreeHead;
  const W = worktreeHead.value;
  const upstream = await trusted(["rev-parse", "--verify", "--quiet", `${originRef}^{commit}`]);
  const U = upstream.ok ? upstream.value : undefined;

  const priv = privateGit(record.directory, input.sandboxed, deps, input.env);
  const symbolic = await priv(["symbolic-ref", "HEAD"]);
  if (!symbolic.ok || symbolic.value !== ref)
    return err("the private Git folder is not on the assigned branch");
  const privateHead = await priv(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!privateHead.ok) return privateHead;
  const checkedP = commitId(privateHead.value, W);
  if (!checkedP.ok) return checkedP;
  const P = checkedP.value;
  const synced = await syncOrigin(priv, originRef, U);
  if (!synced.ok) return synced;
  return ok({
    lockDir,
    sessionId,
    worktree,
    directory: record.directory,
    recordHead: record.head,
    record,
    ref,
    L,
    W,
    P,
    U,
    heads: `private ${P}, published ${L}, worktree ${W}`,
    priv,
    trusted,
  });
}

/** P is W: a publication moved the branch. The index follows when it still holds the tree of L. */
async function followPublication(at: Heads): Promise<Result<string, string> | null> {
  const { W, L, heads, trusted } = at;
  if (W === L) return null;
  if ((await trusted(["diff-index", "--cached", "--quiet", W, "--"])).ok) return null;
  const old = await trusted(["diff-index", "--cached", "--quiet", L, "--"]);
  if (!old.ok) return err(`the worktree index holds staged changes (${heads})`);
  const moved = await trusted(["read-tree", W]);
  return moved.ok ? null : moved;
}

/** P is L: the worktree moved (a rebase, or a commit made there), so the private folder follows. */
async function followWorktree(at: Heads): Promise<Result<string, string> | null> {
  // The index first: a step cut between the two writes is then repeated whole.
  const index = await at.priv(["read-tree", at.W]);
  if (!index.ok) return index;
  const branch = await at.priv(["update-ref", at.ref, at.W, at.L]);
  return branch.ok ? null : branch;
}

/**
 * The commit of the default branch that a rebased P starts at, or null. P has commits of its
 * own, that commit is in the history of U, and it is not older than the one that L starts at.
 * An amended head starts at the same commit as L and is published like a rebased one.
 */
async function rebasedBase(at: Heads): Promise<string | null> {
  const { L, P, U, priv, trusted } = at;
  if (U === undefined) return null;
  const own = await priv(["merge-base", P, U]);
  const checked = own.ok ? commitId(own.value, P) : own;
  if (!checked.ok || checked.value === P) return null;
  const from = checked.value;
  const older = await trusted(["merge-base", L, U]);
  if (!older.ok) return null;
  const inU = await trusted(["merge-base", "--is-ancestor", from, U]);
  const newer = await trusted(["merge-base", "--is-ancestor", older.value, from]);
  return inU.ok && newer.ok ? from : null;
}

/** Publishes P, which the session made on top of L or on a newer default branch than L's. */
async function publish(
  input: ReconcileInput,
  at: Heads,
  finish: (head: string) => Promise<Result<string, string>>,
): Promise<Result<string, string>> {
  const { L, P, U, heads, priv, trusted } = at;
  const unrelated = err<string>(
    `the private head does not descend from the published head (${heads})`,
  );
  if (U !== undefined) {
    // P with no commit of its own is the default branch or a part of it, not work of the card.
    const known = await trusted(["cat-file", "-e", `${P}^{commit}`]);
    if (known.ok && (await trusted(["merge-base", "--is-ancestor", P, U])).ok)
      return err(`the private head is in the history of the default branch (${heads})`);
  }
  let base = L;
  let approved: string | undefined;
  if (!(await priv(["merge-base", "--is-ancestor", L, P])).ok) {
    const from = await rebasedBase(at);
    if (from === null) return unrelated;
    base = from;
    approved = from;
  }
  const bundle = join(at.directory, `handoff-${P}.bundle`);
  await rm(bundle, { force: true });
  const made = await priv(["bundle", "create", bundle, at.ref, `^${base}`]);
  if (!made.ok) return err(`cannot bundle the private head: ${made.error}`);
  const published = await publishCodexHandoff(
    input.lockDir,
    input.sessionId,
    input.worktree,
    P,
    input.deps,
    input.env,
    undefined,
    approved,
  );
  if (!published.ok) return published;
  return finish(P);
}

/** True when the HEAD of the worktree holds a submodule entry. */
export async function codexHeadHoldsSubmodule(
  worktree: string,
  deps: RunDeps,
  inherited: NodeJS.ProcessEnv,
): Promise<Result<boolean, string>> {
  const listed = await git(worktree, ["ls-tree", "-r", "-z", "HEAD"], deps, {
    ...stagingEnv(inherited),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  if (!listed.ok) return listed;
  return ok(listed.value.split("\0").some((entry: string) => entry.startsWith("160000 ")));
}
