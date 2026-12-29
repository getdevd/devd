import { dirname } from "node:path";
import type { Clock } from "../../src/core/clock.ts";
import { err, ok, type Result } from "../../src/core/result.ts";
import type {
  BranchRule,
  CheckResult,
  CheckState,
  CodeHost,
  CodeHostError,
  CodeHostFactory,
  MergeMessage,
  NewPullRequest,
  Protection,
  PrState,
  PullRequest,
  Read,
} from "../../src/vcs/code-host.ts";
import { exec } from "./cli.ts";
import { childEnv } from "./env.ts";

type FakePr = {
  number: number;
  url: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  mergedAt: number | null;
  /** The head and diff size at merge time; while open both are read from the remote. */
  mergedHead: string | null;
  mergedFiles: number | null;
  /** The base branch tip when it merged; null while open. */
  mergeCommit: string | null;
  /** The clock's time when the PR opened. */
  createdAt: number;
};

export type HostCall =
  | { readonly op: "findPr"; readonly branch: string }
  | { readonly op: "openPr"; readonly branch: string; readonly base: string }
  | { readonly op: "prState"; readonly pr: number }
  | { readonly op: "checksAt"; readonly sha: string }
  | { readonly op: "branchRules"; readonly branch: string }
  | { readonly op: "branchProtection"; readonly branch: string }
  | { readonly op: "merge"; readonly pr: number; readonly headSha: string };

/**
 * An in-memory code host over a local bare remote: a PR's head is the remote branch's
 * tip, as on a real host. Tests set check results with `setCheck`. `afterOp` runs after
 * an operation took effect and may replace its answer, to play a lost response or a
 * teammate acting at that moment. `stall` makes one operation never answer.
 */
export class FakeCodeHost implements CodeHost {
  readonly calls: HostCall[] = [];
  readonly prs: FakePr[] = [];
  /** Check results; a later one has a greater id. */
  readonly checkRuns: CheckResult[] = [];
  /** When true (default), a commit with no set result reads as one green run; false: it reads as no check. */
  defaultCheck = true;
  /** What `branchRules` and `branchProtection` answer. */
  rules: BranchRule[] = [];
  protection: Read<Protection> | { readonly kind: "none" } = { kind: "none" };
  readonly #remote: string;
  readonly #clock: Clock;
  afterOp: ((op: HostCall["op"]) => Promise<CodeHostError | null>) | null = null;
  stall: HostCall["op"] | null = null;
  #stalled = () => {};
  readonly #stallReached = new Promise<void>((resolve) => {
    this.#stalled = resolve;
  });
  /** When set, a merge is only queued: the PR stays open until `landQueued`. */
  queueMerges = false;
  /** Branches whose merge commit the host reports as the mapped value (null: not yet). */
  readonly #held = new Map<string, string | null>();

  constructor(remote: string, clock: Clock) {
    this.#remote = remote;
    this.#clock = clock;
  }

  factory(): CodeHostFactory {
    return () => this;
  }

  async #git(args: readonly string[], purpose: string) {
    return exec({
      cmd: "git",
      args: ["--git-dir", this.#remote, ...args],
      purpose,
      timeoutMs: 30_000,
      env: childEnv(dirname(this.#remote)),
    });
  }

  /** The branch's tip on the remote; "" only when the branch does not exist (exit 1). */
  async #head(branch: string): Promise<string> {
    const ref = `refs/heads/${branch}`;
    const res = await this.#git(
      ["rev-parse", "--verify", "--quiet", ref],
      "test: fake host reads a branch",
    );
    if (res.exitCode === 1 && !res.timedOut && res.stdout === "") return "";
    if (res.exitCode !== 0)
      throw new Error(`fake host: git rev-parse ${ref} failed: ${res.stderr}`);
    return res.stdout.trim();
  }

  async #changedFiles(base: string, headSha: string): Promise<number> {
    const res = await this.#git(
      ["diff", "--name-only", `refs/heads/${base}`, headSha],
      "test: fake host counts changed files",
    );
    if (res.exitCode !== 0) throw new Error(`fake host: git diff failed: ${res.stderr}`);
    return res.stdout.split("\n").filter((l) => l !== "").length;
  }

  async #view(pr: FakePr): Promise<PullRequest> {
    const headSha = pr.mergedHead ?? (await this.#head(pr.branch));
    return {
      number: pr.number,
      url: pr.url,
      state: pr.state,
      headSha,
      body: pr.body,
      mergedAt: pr.mergedAt,
      mergeCommit: this.#held.has(pr.branch) ? (this.#held.get(pr.branch) ?? null) : pr.mergeCommit,
      changedFiles: pr.mergedFiles ?? (await this.#changedFiles(pr.base, headSha)),
      createdAt: pr.createdAt,
    };
  }

  async #after<T>(op: HostCall["op"], value: T): Promise<Result<T, CodeHostError>> {
    const replaced = this.afterOp === null ? null : await this.afterOp(op);
    return replaced === null ? ok(value) : err(replaced);
  }

  async #enter(call: HostCall): Promise<void> {
    this.calls.push(call);
    if (this.stall === call.op) {
      this.#stalled();
      await new Promise(() => {});
    }
  }

  /** Resolves once a call has reached the operation set in `stall`, where it hangs. */
  whenStalled(): Promise<void> {
    return this.#stallReached;
  }

  count(op: HostCall["op"]): number {
    return this.calls.filter((c) => c.op === op).length;
  }

  pr(): FakePr {
    const pr = this.prs[0];
    if (pr === undefined) throw new Error("fake host: no PR");
    return pr;
  }

  /** Records a check result on `headSha` (default: the PR's current head). */
  async setCheck(name: string, state: CheckState, headSha?: string): Promise<void> {
    const sha = headSha ?? (await this.#view(this.pr())).headSha;
    this.checkRuns.push({
      source: "check-run",
      id: this.checkRuns.length + 1,
      name,
      state,
      sha,
    });
  }

  async findPr(branch: string): Promise<Result<PullRequest | null, CodeHostError>> {
    await this.#enter({ op: "findPr", branch });
    const pr = [...this.prs].reverse().find((p) => p.branch === branch && p.state !== "closed");
    return this.#after("findPr", pr === undefined ? null : await this.#view(pr));
  }

  async openPr(req: NewPullRequest): Promise<Result<PullRequest, CodeHostError>> {
    await this.#enter({ op: "openPr", branch: req.branch, base: req.base });
    const number = this.prs.length + 1;
    const pr: FakePr = {
      number,
      url: `https://code.example.test/pull/${number}`,
      branch: req.branch,
      base: req.base,
      title: req.title,
      body: req.body,
      state: "open",
      mergedAt: null,
      mergedHead: null,
      mergedFiles: null,
      mergeCommit: null,
      createdAt: this.#clock.now(),
    };
    this.prs.push(pr);
    return this.#after("openPr", await this.#view(pr));
  }

  async prState(pr: number): Promise<Read<PrState>> {
    await this.#enter({ op: "prState", pr });
    const found = this.prs.find((p) => p.number === pr);
    if (found === undefined) return { kind: "unreadable", detail: "no such PR" };
    const view = await this.#view(found);
    return {
      kind: "read",
      value: {
        headSha: view.headSha,
        mergeStateStatus: "CLEAN",
        reviewDecision: "",
        autoMerge: false,
        state: view.state,
        mergedBy: null,
        mergeCommit: view.mergeCommit,
      },
    };
  }

  async checksAt(sha: string): Promise<Read<CheckResult[]>> {
    await this.#enter({ op: "checksAt", sha });
    const value = this.checkRuns.filter((c) => c.sha === sha);
    // A repo with CI shows a green run for a commit no test has set a result on.
    if (value.length === 0 && this.defaultCheck) {
      value.push({ source: "check-run", id: 1, name: "ci", state: "success", sha });
    }
    const replaced = this.afterOp === null ? null : await this.afterOp("checksAt");
    if (replaced !== null) return { kind: "unreadable", detail: replaced.detail };
    return { kind: "read", value };
  }

  async branchRules(branch: string): Promise<Read<BranchRule[]>> {
    await this.#enter({ op: "branchRules", branch });
    return { kind: "read", value: [...this.rules] };
  }

  async branchProtection(branch: string) {
    await this.#enter({ op: "branchProtection", branch });
    return this.protection;
  }

  async merge(
    number: number,
    headSha: string,
    _message: MergeMessage,
  ): Promise<Result<PullRequest, CodeHostError>> {
    await this.#enter({ op: "merge", pr: number, headSha });
    const pr = this.prs.find((p) => p.number === number);
    if (pr === undefined) return err({ kind: "request-failed", detail: "no such PR" });
    const view = await this.#view(pr);
    if (view.headSha !== headSha) {
      return err({ kind: "head-changed", detail: `the PR head is ${view.headSha}` });
    }
    if (!this.queueMerges) await this.#land(pr, view, this.#clock.now());
    return this.#after("merge", await this.#view(pr));
  }

  async #land(pr: FakePr, view: PullRequest, mergedAt: number | null): Promise<void> {
    pr.mergeCommit = await this.#head(pr.base);
    pr.mergedFiles = view.changedFiles;
    pr.state = "merged";
    pr.mergedAt = mergedAt;
    pr.mergedHead = view.headSha;
  }

  /** The host finishes a queued merge, reporting `mergedAt` (null: not reported yet). */
  async landQueued(mergedAt: number | null): Promise<void> {
    const pr = this.pr();
    await this.#land(pr, await this.#view(pr), mergedAt);
  }

  /**
   * Plays a slow or odd host: after the merge the branch's PR reports `reported` as its
   * merge commit (null: none yet) until `releaseMergeCommit`.
   */
  holdMergeCommit(branch: string, reported: string | null = null): void {
    this.#held.set(branch, reported);
  }

  releaseMergeCommit(branch: string): void {
    this.#held.delete(branch);
  }
}
