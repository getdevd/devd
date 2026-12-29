import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { type Deadline, startDeadline } from "../core/deadline.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import type { Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeRunError, GIT_PLAIN_VARIABLE, run } from "../core/run.ts";
import { GATE_GRACE_MS, GATE_WAIT_CAP_MS, gateKey } from "../verify/timed-gate.ts";
import { savedLine, saveOutput } from "./saved-output.ts";

type GitRequest = {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly stdin?: string;
  /** Keep the end of an output above the cap, not its start: a hook's failures come last. */
  readonly keepEnd?: boolean;
  /** The card the command is for; it names the file that keeps a failed command's output. */
  readonly card?: string;
  /** Ask for git as the repo has it: no hooks folder of devd. */
  readonly plain?: boolean;
  /** Save the full output of a failed run to a file, without changing how it is captured. */
  readonly save?: boolean;
};

export type GitOutput = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The file that holds all the captured output of a failed `keepEnd` command. */
  readonly saved?: string;
};

/** Runs one git command. A process that could not start or timed out is an error. */
export type GitRunner = (req: GitRequest) => Promise<Result<GitOutput, string>>;

type GitRunnerDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string>>;
  /** Called with each piece of a command's stdout as it is read. A test waits on it. */
  readonly onStdout?: (text: string) => void;
};

/** Builds a git runner. Tests pass one that records each call's working directory. */
export type GitRunnerFactory = (deps: GitRunnerDeps) => GitRunner;

/** The most of each stream of a failed command that its error keeps: the end of it. */
const LAST_OUTPUT_CHARS = 2_000;
/** How long a cut command may take to die and hand over its last output. */
const KILL_GRACE_MS = 3_000;

/** The end of what a command wrote on each stream. A hook writes its test output to stdout. */
export function lastOutput(out: { readonly stdout: string; readonly stderr: string }): string {
  // Each stream keeps its own end: a long stderr must not push out the hook's stdout.
  const ends = [out.stdout, out.stderr].map((t) => t.trim().slice(-LAST_OUTPUT_CHARS));
  return ends.filter((t) => t !== "").join("\n");
}

/** The error of a command cut at its time limit, with the end of what it wrote. */
export function timedOutText(op: string, last: string): string {
  return last === "" ? `git ${op} timed out` : `git ${op} timed out; its last output:\n${last}`;
}

/** What a late answer says: the runner's error, or the end of a finished command's output. */
function answerText(res: Result<GitOutput, string>): string {
  return res.ok ? lastOutput(res.value) : res.error;
}

/** The most of each stream kept for a `keepEnd` command: a test suite's whole output. */
const KEEP_END_BYTES = 32 * 1024 * 1024;

type Finished = GitOutput & { readonly timedOut: boolean };

/** The answer of a finished command; a failed `keepEnd` or `save` command also gets its output file. */
function answerOf(deps: GitRunnerDeps, req: GitRequest, out: Finished): Result<GitOutput, string> {
  const failed = out.timedOut || out.exitCode !== 0;
  const saved =
    (req.keepEnd === true || req.save === true) && failed
      ? saveOutput(deps, req.card ?? basename(req.cwd), out)
      : null;
  if (out.timedOut) return err(timedOutText(req.args[0] ?? "", lastOutput(out)) + savedLine(saved));
  const { exitCode, stdout, stderr } = out;
  return ok({ exitCode, stdout, stderr, ...(saved === null ? {} : { saved }) });
}

export function gitRunner(deps: GitRunnerDeps): GitRunner {
  return async (req) => {
    const res = await run(
      {
        cmd: "git",
        args: [...req.args],
        purpose: `ship: git ${req.args[0] ?? ""}`,
        timeoutMs: Math.max(1, req.timeoutMs),
        cwd: req.cwd,
        env: req.plain === true ? { ...deps.env, [GIT_PLAIN_VARIABLE]: "1" } : { ...deps.env },
        ...(req.stdin === undefined ? {} : { stdin: req.stdin }),
        keepOutput: req.keepEnd === true ? "end" : "start",
        ...(req.keepEnd === true ? { maxOutputBytes: KEEP_END_BYTES } : {}),
      },
      {
        clock: deps.clock,
        logger: deps.logger,
        ...(deps.onStdout === undefined ? {} : { onStdout: deps.onStdout }),
      },
    );
    if (!res.ok) return err(describeRunError(res.error));
    return answerOf(deps, req, res.value);
  };
}

/** The longest the conflict listing may take, and the abort after it. */
const LIST_MS = 5_000;
const ABORT_MS = 10_000;
const ABORT_FAILED: VcsError = {
  kind: "failed",
  detail: "git rebase --abort did not finish; the worktree may be inside a rebase",
};

export type VcsError = {
  readonly kind: "timed-out" | "failed" | "gate-busy";
  readonly detail: string;
};

/** What a push needs to take the machine's test gate first. */
export type PushGate = {
  readonly lockDir: string;
  readonly clock: Clock;
  /** Said to the holder's waiters, and to this call's reader: `push <card>`. */
  readonly label: string;
  /** One line to the person who runs the call. */
  readonly notice?: (line: string) => void;
};

/** The result of a rebase: clean, or the files that conflicted. */
export type RebaseResult =
  | { readonly clean: true }
  | { readonly clean: false; readonly files: string[] };

/** One commit of the card branch, oldest first. */
export type BranchCommit = { readonly sha: string; readonly message: string };

/**
 * The git operations of `devd ship`, in one worktree. Each command may run only for
 * what is left of the call's deadline; one that does not answer in time is a
 * `timed-out` error. It is waited for one more second only, for its last output.
 */
export class ShipGit {
  /** The worktree's top-level directory. */
  readonly root: string;
  /** The repository's common git directory, shared by all its worktrees. */
  readonly commonDir: string;
  readonly #runner: GitRunner;
  readonly #deadline: Deadline;
  readonly #card: string | undefined;
  readonly #gate: PushGate | undefined;

  private constructor(
    root: string,
    commonDir: string,
    runner: GitRunner,
    deadline: Deadline,
    card?: string,
    gate?: PushGate,
  ) {
    this.#card = card;
    this.#gate = gate;
    this.root = root;
    this.commonDir = commonDir;
    this.#runner = runner;
    this.#deadline = deadline;
  }

  static async open(
    cwd: string,
    runner: GitRunner,
    deadline: Deadline,
    card?: string,
    gate?: PushGate,
  ): Promise<Result<ShipGit, VcsError>> {
    const probe = new ShipGit(cwd, "", runner, deadline, card, gate);
    const root = await probe.#text(["rev-parse", "--show-toplevel"]);
    if (!root.ok) return root;
    const common = await probe.#text(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (!common.ok) return common;
    return ok(new ShipGit(root.value, common.value, runner, deadline, card, gate));
  }

  async #run(
    args: readonly string[],
    stdin?: string,
    keepEnd = false,
    save = false,
    deadline: Deadline = this.#deadline,
  ): Promise<Result<GitOutput, VcsError>> {
    const what = `git ${args[0] ?? ""}`;
    if (deadline.expired()) return err({ kind: "timed-out", detail: `no time left for ${what}` });
    const req = {
      cwd: this.root,
      args,
      timeoutMs: deadline.remainingMs(),
      keepEnd,
      save,
      ...(this.#card === undefined ? {} : { card: this.#card }),
    };
    const pending = this.#runner(stdin === undefined ? req : { ...req, stdin });
    const res = await deadline.within(pending);
    if (!res.done) {
      // The runner cuts the command at the same limit; its answer holds the command's last output.
      const cut = await startDeadline(KILL_GRACE_MS).within(pending);
      const last = cut.done ? answerText(cut.value) : "";
      const detail = `${what} did not answer in time${last === "" ? "" : `: ${last}`}`;
      return err({ kind: "timed-out", detail });
    }
    return res.value.ok ? ok(res.value.value) : err({ kind: "failed", detail: res.value.error });
  }

  /** stdout of a command that must exit 0, trimmed. */
  async #text(args: readonly string[], stdin?: string): Promise<Result<string, VcsError>> {
    const res = await this.#run(args, stdin, false, true);
    if (!res.ok) return res;
    if (res.value.exitCode !== 0) {
      const detail = res.value.stderr.trim() || `exit ${res.value.exitCode}`;
      return err({
        kind: "failed",
        detail: `git ${args.join(" ")}: ${detail}${savedLine(res.value.saved)}`,
      });
    }
    return ok(res.value.stdout.trim());
  }

  /** The checked-out branch, or null on a detached HEAD. */
  async branch(): Promise<Result<string | null, VcsError>> {
    const res = await this.#run(["symbolic-ref", "--short", "-q", "HEAD"]);
    if (!res.ok) return res;
    return ok(res.value.exitCode === 0 ? res.value.stdout.trim() : null);
  }

  /**
   * The URL of the `origin` remote, or null when git says there is no such remote (exit 2).
   * Any other exit code, and exit 0 with no text, is a failed read.
   */
  async originUrl(): Promise<Result<string | null, VcsError>> {
    const res = await this.#run(["remote", "get-url", "origin"]);
    if (!res.ok) return res;
    const { exitCode, stdout, stderr } = res.value;
    if (exitCode === 2) return ok(null);
    const url = stdout.trim();
    if (exitCode === 0 && url !== "") return ok(url);
    const wrote =
      [stderr.trim(), url].filter((t) => t !== "").join(" | ") || (exitCode === 0 ? "no text" : "");
    return err({
      kind: "failed",
      detail: `git remote get-url origin in ${this.root} exited ${exitCode}${wrote === "" ? "" : `: ${wrote}`}`,
    });
  }

  /** The commit a ref names, or null when there is no such ref. */
  async resolve(ref: string): Promise<Result<string | null, VcsError>> {
    const res = await this.#run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (!res.ok) return res;
    return ok(res.value.exitCode === 0 ? res.value.stdout.trim() : null);
  }

  async revParse(rev: string): Promise<Result<string, VcsError>> {
    return this.#text(["rev-parse", "--verify", rev]);
  }

  /** Tracked files with uncommitted or staged changes. Untracked files are not part of HEAD. */
  async changes(): Promise<Result<string[], VcsError>> {
    const res = await this.#text(["status", "--porcelain=v1", "--untracked-files=no"]);
    return res.ok ? ok(res.value.split("\n").filter((l) => l.trim() !== "")) : res;
  }

  async mergeBase(a: string, b: string): Promise<Result<string, VcsError>> {
    return this.#text(["merge-base", a, b]);
  }

  async isAncestor(ancestor: string, of: string): Promise<Result<boolean, VcsError>> {
    const res = await this.#run(["merge-base", "--is-ancestor", ancestor, of]);
    if (!res.ok) return res;
    if (res.value.exitCode === 0 || res.value.exitCode === 1) return ok(res.value.exitCode === 0);
    return err({
      kind: "failed",
      detail: `git merge-base --is-ancestor: ${res.value.stderr.trim()}`,
    });
  }

  /** The commits on `head` since `base`, oldest first, with their full messages. */
  async commitsSince(base: string, head: string): Promise<Result<BranchCommit[], VcsError>> {
    const res = await this.#text(["log", "--reverse", "--format=%H%x1f%B%x1e", `${base}..${head}`]);
    if (!res.ok) return res;
    const commits: BranchCommit[] = [];
    for (const record of res.value.split("\x1e")) {
      const [sha, message] = record.replace(/^\n/, "").split("\x1f");
      if (sha !== undefined && sha !== "" && message !== undefined) commits.push({ sha, message });
    }
    return ok(commits);
  }

  async message(rev: string): Promise<Result<string, VcsError>> {
    return this.#text(["log", "-1", "--format=%B", rev]);
  }

  /**
   * Replaces HEAD by one commit of `tree` on `parent` with `message`. The index and the
   * worktree are not touched (the tree is HEAD's), and the branch moves only while it
   * still points at `expectedHead`.
   */
  async squash(
    tree: string,
    parent: string,
    message: string,
    expectedHead: string,
  ): Promise<Result<string, VcsError>> {
    const commit = await this.#text(["commit-tree", tree, "-p", parent, "-F", "-"], message);
    if (!commit.ok) return commit;
    const moved = await this.#text([
      "update-ref",
      "-m",
      "squash",
      "HEAD",
      commit.value,
      expectedHead,
    ]);
    return moved.ok ? commit : moved;
  }

  /** Whether the repo has an `origin` remote. */
  async hasOrigin(): Promise<Result<boolean, VcsError>> {
    const res = await this.#run(["config", "--get", "remote.origin.url"]);
    return res.ok ? ok(res.value.exitCode === 0) : res;
  }

  async fetch(): Promise<Result<void, VcsError>> {
    const res = await this.#text(["fetch", "--quiet", "origin"]);
    return res.ok ? ok(undefined) : res;
  }

  /**
   * Moves the commits after `upstream` onto `onto`. On a conflict the unmerged paths are
   * listed (sorted; empty when the listing fails), then the rebase is aborted and the
   * branch is left as it was.
   */
  async rebase(onto: string, upstream: string): Promise<Result<RebaseResult, VcsError>> {
    const res = await this.#run(["rebase", "--quiet", "--onto", onto, upstream]);
    if (!res.ok) return res;
    if (res.value.exitCode === 0) return ok({ clean: true });
    // The listing is capped so a slow one leaves time for the abort, and the abort runs
    // on its own bounded time, so the branch never stays inside a rebase.
    const listed = await this.#bounded(["diff", "--name-only", "--diff-filter=U"], LIST_MS);
    const files =
      listed !== null
        ? listed
            .split("\n")
            .filter((f) => f !== "")
            .sort()
        : [];
    const aborted = await this.#bounded(["rebase", "--abort"], ABORT_MS);
    return aborted !== null ? ok({ clean: false, files }) : err(ABORT_FAILED);
  }

  /**
   * stdout of a command that must exit 0, or null. It has `capMs` of its own, not what is
   * left of the call's deadline, so it can run after the deadline expired.
   */
  async #bounded(args: readonly string[], capMs: number): Promise<string | null> {
    const res = await this.#runner({ cwd: this.root, args, timeoutMs: capMs }).catch(() => null);
    return res?.ok && res.value.exitCode === 0 ? res.value.stdout.trim() : null;
  }

  /**
   * Runs the push under the machine's test gate, when this call has one, because the repo's
   * pre-push hook runs its tests. The wait is not paid from the call's deadline; after it the
   * push gets a fresh deadline of the same size, and that size is the hold limit in the record.
   */
  async #gatedPush(push: readonly string[]): Promise<Result<GitOutput, VcsError>> {
    const gate = this.#gate;
    if (gate === undefined) return this.#run(push, undefined, true);
    const total = this.#deadline.totalMs;
    mkdirSync(gate.lockDir, { recursive: true });
    const waitStarted = gate.clock.now();
    const held = await acquireLock(
      join(gate.lockDir, `verify-gate-${gateKey()}.lock`),
      { timeoutMs: total, followHolder: { graceMs: GATE_GRACE_MS, capMs: GATE_WAIT_CAP_MS } },
      {
        clock: gate.clock,
        label: gate.label,
        limitMs: total,
        onWait: (holder) => {
          const who = holder?.label ?? "another verify";
          const detail =
            holder === null
              ? ""
              : ` (pid ${holder.pid}, ${Math.round((gate.clock.now() - holder.acquiredAt) / 1000)} s)`;
          gate.notice?.(
            `devd ship: ${this.#card ?? gate.label}: waiting for the gate held by ${who}${detail}\n`,
          );
        },
      },
    );
    if (!held.ok) {
      return err({
        kind: "gate-busy",
        detail:
          held.error.kind === "held"
            ? `the gate is held by ${held.error.holderLabel ?? "another verify"} (pid ${held.error.holderPid}); gave up after ${Math.round(held.error.waitedMs / 1000)} s; nothing was pushed`
            : describeLockError(held.error),
      });
    }
    try {
      this.#deadline.extend(gate.clock.now() - waitStarted);
      return await this.#run(push, undefined, true, false, this.#deadline.renew());
    } finally {
      held.value.release();
    }
  }

  /**
   * Pushes the commit `commit` (an object id, never the live HEAD, which may have moved)
   * to `branch` on origin, only while the remote branch is still at `expected` (null:
   * the branch must not exist yet). The refusal text, with a hook's output, is the error.
   */
  async pushWithLease(
    branch: string,
    expected: string | null,
    commit: string,
  ): Promise<Result<void, VcsError>> {
    const ref = `refs/heads/${branch}`;
    const push = [
      "push",
      `--force-with-lease=${ref}:${expected ?? ""}`,
      "origin",
      `${commit}:${ref}`,
    ];
    const res = await this.#gatedPush(push);
    if (!res.ok) return res;
    if (res.value.exitCode === 0) return ok(undefined);
    // A pre-push hook writes to stdout; the refusal keeps the end of both streams.
    const detail = lastOutput(res.value) || `exit ${res.value.exitCode}`;
    return err({ kind: "failed", detail: `git push: ${detail}${savedLine(res.value.saved)}` });
  }

  /**
   * The patch id of the change from `base` to `head`, or null when the diff is empty.
   * The diff has no context lines, so a changed line next to the card's edit does not
   * change the id. `--verbatim` keeps whitespace, so a space change in a string does.
   */
  async patchId(base: string, head: string): Promise<Result<string | null, VcsError>> {
    const diff = await this.#text(["diff", "-U0", base, head]);
    if (!diff.ok) return diff;
    if (diff.value === "") return ok(null);
    const id = await this.#text(["patch-id", "--verbatim"], `${diff.value}\n`);
    if (!id.ok) return id;
    const first = id.value.split(/\s+/)[0] ?? "";
    return ok(first === "" ? null : first);
  }

  /** The diff from `from` to `to`, byte for byte. */
  async diff(from: string, to: string): Promise<Result<string, VcsError>> {
    const res = await this.#run(["diff", from, to], undefined, false, true);
    if (!res.ok) return res;
    if (res.value.exitCode !== 0) {
      const detail = res.value.stderr.trim() || `exit ${res.value.exitCode}`;
      return err({ kind: "failed", detail: `git diff: ${detail}${savedLine(res.value.saved)}` });
    }
    return ok(res.value.stdout);
  }

  /** The paths that differ between two commits. */
  async changedPaths(from: string, to: string): Promise<Result<string[], VcsError>> {
    const res = await this.#text(["diff", "--name-only", "-z", from, to]);
    return res.ok ? ok(res.value.split("\0").filter((p) => p !== "")) : res;
  }

  /** The number of files that differ between two commits. */
  async changedFiles(from: string, to: string): Promise<Result<number, VcsError>> {
    const res = await this.#text(["diff", "--name-only", "-z", from, to]);
    return res.ok ? ok(res.value.split("\0").filter((p) => p !== "").length) : res;
  }
}
