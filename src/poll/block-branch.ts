import type { Clock } from "../core/clock.ts";
import { err, ok, type Result } from "../core/result.ts";
import { type RunDeps, run } from "../core/run.ts";
import { makeCheckout, type ReviewCheckout } from "../gates/review/checkout.ts";
import type { Transport, TransportError } from "../remote/transport.ts";

/** The time limit of the whole read of one worker worktree. */
const BRANCH_READ_MS = 30_000;
/** The most bytes of one git output that the read keeps. */
const MAX_OUTPUT_BYTES = 8_000_000;
/** Where the default branch can be: the first that shares a merge base with the worktree is used. */
const DEFAULT_REFS = ["origin/HEAD", "origin/main", "main", "origin/master", "master"];

/** What the worktree of a worker session holds: the branch with its uncommitted changes. */
export type WorkerBranch =
  | {
      readonly status: "ok";
      readonly mergeBase: string;
      readonly head: string;
      /** `git diff --binary` of the worktree against the merge base: committed and uncommitted changes of tracked files. */
      readonly diff: string;
      readonly changedFiles: readonly string[];
      readonly untracked: readonly string[];
    }
  | { readonly status: "missing"; readonly reason: string };

function describeTransportError(e: TransportError): string {
  if ("detail" in e) return `${e.kind}: ${e.detail}`;
  return e.kind === "timeout" ? `no answer within ${e.timeoutMs} ms` : e.kind;
}

export type BranchDeps = {
  readonly transport: Transport;
  readonly clock: Clock;
};

const lines = (text: string): string[] => text.split("\n").filter((l) => l !== "");

/**
 * Reads the worktree of a worker session, `cwd` on `machine`, with read-only git commands: the
 * merge base with the default branch, the head, the diff of the worktree against the merge base
 * and the names of the untracked files. It writes nothing there: `GIT_OPTIONAL_LOCKS=0` keeps git
 * from refreshing the index. The whole read ends after `BRANCH_READ_MS`; a call that fails gives
 * `missing` with the reason.
 */
export async function readWorkerBranch(
  deps: BranchDeps,
  w: { readonly machine: string; readonly cwd: string },
): Promise<WorkerBranch> {
  const start = deps.clock.now();
  const missing = (reason: string): WorkerBranch => ({ status: "missing", reason });
  const git = async (
    ...args: string[]
  ): Promise<{ ok: true; out: string } | { ok: false; why: string }> => {
    const left = BRANCH_READ_MS - (deps.clock.now() - start);
    if (left <= 0) return { ok: false, why: `no answer within ${BRANCH_READ_MS} ms` };
    const res = await deps.transport.exec(
      w.machine,
      ["env", "GIT_OPTIONAL_LOCKS=0", "git", "-C", w.cwd, ...args],
      { timeoutMs: Math.ceil(left), maxOutputBytes: MAX_OUTPUT_BYTES },
    );
    if (!res.ok) return { ok: false, why: describeTransportError(res.error) };
    if (res.value.timedOut) return { ok: false, why: `no answer within ${BRANCH_READ_MS} ms` };
    if (res.value.exitCode !== 0)
      return { ok: false, why: res.value.stderr.trim() || `git exited ${res.value.exitCode}` };
    return { ok: true, out: res.value.stdout };
  };
  const head = await git("rev-parse", "HEAD");
  if (!head.ok)
    return missing(`the worktree of the worker cannot be read on ${w.machine}: ${head.why}`);
  let mergeBase: string | null = null;
  for (const ref of DEFAULT_REFS) {
    const base = await git("merge-base", "HEAD", ref);
    if (base.ok && base.out.trim() !== "") {
      mergeBase = base.out.trim();
      break;
    }
  }
  if (mergeBase === null)
    return missing("the worktree of the worker has no merge base with the default branch");
  const diff = await git("diff", "--binary", mergeBase);
  if (!diff.ok) return missing(`git could not make the diff of the worker worktree: ${diff.why}`);
  const names = await git("diff", "--name-only", mergeBase);
  const untracked = await git("ls-files", "--others", "--exclude-standard");
  return {
    status: "ok",
    mergeBase,
    head: head.out.trim(),
    diff: diff.out,
    changedFiles: names.ok ? lines(names.out) : [],
    untracked: untracked.ok ? lines(untracked.out) : [],
  };
}

/** A checkout of `repo` at `mergeBase` with the worker diff applied, and how to remove it. */
export async function checkoutWithPatch(
  repo: string,
  mergeBase: string,
  patch: string,
  deps: RunDeps,
): Promise<Result<ReviewCheckout, string>> {
  const made = await makeCheckout(repo, { headCommit: mergeBase }, deps);
  if (!made.ok) return err(`the checkout at the merge base failed: ${made.error.kind}`);
  if (patch === "") return ok(made.value);
  const applied = await run(
    {
      cmd: "git",
      args: ["-C", made.value.dir, "apply", "--binary", "--whitespace=nowarn", "-"],
      purpose: "block shadow: apply the worker diff",
      timeoutMs: 60_000,
      stdin: patch,
    },
    deps,
  );
  if (applied.ok && applied.value.exitCode === 0) return ok(made.value);
  made.value.remove();
  return err("the diff of the worker does not apply at the merge base");
}

/** The saved output of the newest verify of a card on a worker that is not newer than the ask. */
export type WorkerVerifyOutput =
  | {
      readonly status: "ok";
      readonly text: string;
      /** When the verify of the output started, in ms; with `exact` false, the start second only. */
      readonly at: number;
      readonly exact: boolean;
    }
  | { readonly status: "missing"; readonly reason: string };

/** The same rule as `devdTemp` uses for the folder name of an owner. */
const folderPart = (text: string): string => {
  const clean = text.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  return clean === "" ? "_" : clean;
};

/** One output file that the listing names: when it was started or last written, and whether that is exact (ms). */
type ListedOutput = { readonly at: number; readonly exact: boolean; readonly path: string };

/** What one line of the listing says: the start second, and the finer times when they are known. */
function parseListed(
  line: string,
): (ListedOutput & { readonly created: number; readonly started: boolean }) | null {
  const m = /^(\d+) (\d*) ([\d.]*) (.+)$/.exec(line);
  if (m === null) return null;
  const created = Number(m[1]);
  const written = m[3] === "" ? Number.NaN : Math.floor(Number(m[3]) * 1000);
  const hasStart = m[2] !== "";
  const exact = hasStart || Number.isFinite(written);
  const at = hasStart ? Number(m[2]) : exact ? written : created * 1000;
  return { at, exact, path: m[4] ?? "", created, started: hasStart };
}

/** The newest listed output that was started at or before `at` (ms), or null. */
function newestOutput(listing: string, at: number): ListedOutput | null {
  let best: ListedOutput | null = null;
  for (const line of lines(listing)) {
    const one = parseListed(line);
    // A start time to the millisecond is compared as it is; the rest, by the whole second.
    if (one === null || one.created * 1000 > at || (one.started && one.at > at)) continue;
    if (best === null || one.at >= best.at) best = one;
  }
  return best;
}

/**
 * Reads the newest saved verify output of `card` on `machine`, from the folder `push-output` of
 * the devd temp root there, whose marker says it was made at or before `at` (ms). Read only: it
 * lists the folders, then reads one file. A call that fails gives `missing` with the reason.
 */
export async function readWorkerVerifyOutput(
  deps: BranchDeps,
  w: { readonly machine: string; readonly card: string; readonly at: number },
): Promise<WorkerVerifyOutput> {
  const missing = (reason: string): WorkerVerifyOutput => ({ status: "missing", reason });
  const call = async (
    argv: string[],
  ): Promise<{ ok: true; out: string } | { ok: false; why: string }> => {
    const res = await deps.transport.exec(w.machine, argv, {
      timeoutMs: BRANCH_READ_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
    if (!res.ok) return { ok: false, why: describeTransportError(res.error) };
    if (res.value.timedOut) return { ok: false, why: `no answer within ${BRANCH_READ_MS} ms` };
    if (res.value.exitCode !== 0)
      return {
        ok: false,
        why: res.value.stderr.trim() || `exit code ${res.value.exitCode}`,
      };
    return { ok: true, out: res.value.stdout };
  };
  const dir = `"\${DEVD_HOME:-$HOME/.devd}/tmp/push-output/${folderPart(w.card)}"`;
  // The marker gives the start of the verify to the millisecond (`created_ms`). A marker from an
  // older devd has the second only: then the time of the last write of the file is used, with
  // fractions from GNU `stat -c %.3Y` or BSD `stat -f %Fm`. With neither, only the second is known.
  const script = `for t in ${dir}/t-*; do [ -f "$t/output.txt" ] || continue; c=$(sed -n 's/^created=//p' "$t/.devd-temp" 2>/dev/null | head -n 1); m=$(sed -n 's/^created_ms=//p' "$t/.devd-temp" 2>/dev/null | head -n 1); w=$(stat -c %.3Y "$t/output.txt" 2>/dev/null || stat -f %Fm "$t/output.txt" 2>/dev/null); echo "$c $m $w $t/output.txt"; done; exit 0`;
  const listed = await call(["sh", "-c", script]);
  if (!listed.ok)
    return missing(`the saved verify output cannot be listed on ${w.machine}: ${listed.why}`);
  const best = newestOutput(listed.out, w.at);
  if (best === null)
    return missing("no saved verify output of the card from before the ask on the worker");
  const read = await call(["cat", best.path]);
  if (!read.ok) return missing(`the saved verify output cannot be read: ${read.why}`);
  return { status: "ok", text: read.out, at: best.at, exact: best.exact };
}
