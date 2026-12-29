import type { MessageKind } from "../core/message-kinds.ts";
import type { CheckOutcome } from "../core/owner-need-check.ts";
import type { Refusal } from "../core/refusal.ts";
import type { DiskReading } from "../machines/disk.ts";
import type { Deployment } from "../pmv/landed-env.ts";
import type { HttpGet } from "../pmv/web-version.ts";
import type { WorkerClient } from "../remote/worker.ts";
import type { CheckResult } from "../vcs/code-host.ts";
import type { StartUnits } from "./start-unit.ts";

/** What a nested devd command returned, with its output captured. */
export type CommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

/** The nested commands `devd tick` runs. Each default calls `main` in this process. */
export type TickSeams = {
  /** `devd scan --tl <project> --json`. */
  readonly scan: (
    project: string,
    exitAfter?: string,
    exitBatches?: number,
    exitCarry?: readonly string[],
  ) => Promise<CommandResult>;
  /** `devd review raise-cap <card>`. */
  readonly raiseCap: (card: string) => Promise<CommandResult>;
  /** `devd spawn engineer --card <card> --project <p>`, run with `cwd` as the directory. */
  readonly spawn: (argv: readonly string[], cwd: string) => Promise<CommandResult>;
  /**
   * Where a session start runs as its own systemd unit, so the end of the pass does not cut it.
   * Absent, or not on Linux: the start stays a child of the pass.
   */
  readonly startUnits?: StartUnits;
  /**
   * Runs a need's check command on a machine. Throws when the machine cannot be reached.
   * Default: this process for HQ, else the worker's `check-run`.
   */
  readonly runCheck?: (machine: string, command: string) => Promise<CheckOutcome>;
  /**
   * Runs the capability checks of one machine and answers `true`, `false` or `unknown` for the
   * key of each item. A key left out counts as `unknown`. Absent: no capability is checked.
   */
  readonly capabilityRun?: (
    machine: string,
    items: readonly { readonly key: string; readonly command: string }[],
  ) => Promise<Readonly<Record<string, "true" | "false" | "unknown">>>;
  /** HQ's own disk reading; absent: HQ is not read. */
  readonly hostDisk?: () => { readonly percent: number; readonly availableBytes: number } | null;
  /** HQ's own 1-minute load and core count; absent: HQ is not read. */
  readonly hostLoad?: () => { readonly load1: number; readonly cores: number };
  /** The worker calls of the orphan check. */
  readonly worker: Pick<WorkerClient, "live" | "stopUnit"> &
    Partial<
      Pick<
        WorkerClient,
        "verifyLive" | "credentialCheck" | "checkRun" | "baseCheck" | "status" | "startReceipt"
      >
    > & {
      /** True when the machine answers and its devd is `version`. Never wakes a machine. */
      readonly usable?: (alias: string, version: string) => Promise<boolean>;
      /**
       * What `devd --version` over the transport says of the worker: `ok` when it prints HQ's
       * version, `old-version` when it prints another, else `no-answer`. Never wakes a machine.
       */
      readonly probe?: (
        alias: string,
        version: string,
      ) => Promise<"ok" | "old-version" | "no-answer">;
      /** The used percent of the worker root file system, or null when it cannot be read. */
      readonly diskUse?: (alias: string) => Promise<DiskReading | number | null>;
      /** Replaces the open card file of the machine with `text`; true when written. */
      readonly publishOpenCards?: (alias: string, text: string) => Promise<boolean>;
      /** Replaces the landed card file of the machine with `text`; true when written. */
      readonly publishLandedCards?: (alias: string, text: string) => Promise<boolean>;
    };
  /**
   * `git clone --branch main` of the origin of the repo at `repo` into the new directory
   * `dir`. With `at`, the clone is of that branch and its checkout is that commit.
   * Null on success, else the error text. Default: the git runner.
   */
  readonly clone?: (
    repo: string,
    dir: string,
    at?: { readonly branch: string; readonly commit: string },
  ) => Promise<string | null>;
  /**
   * The head commit of `branch` on the origin of the repo at `repo`, and the tree of that
   * commit. Null when the origin has no such branch. Throws on any other failure.
   * Default: the git runner. With `fresh` the origin is read again, not from the pass's cache.
   */
  readonly head?: (
    repo: string,
    branch: string,
    fresh?: boolean,
  ) => Promise<{ readonly commit: string; readonly tree: string } | null>;
  /**
   * Of the landing `commits`, those that are in the tag `v<version>` of the repo at `repo`.
   * Null when the tag is absent. Default: the git runner.
   */
  readonly inTag?: (
    repo: string,
    version: string,
    commits: readonly string[],
  ) => Promise<readonly string[] | null>;
  /**
   * Whether the tag `v<version>` of the repo at `repo` holds `commit`: the one deploy check of
   * the devd installed on HQ. Default: the git runner.
   */
  readonly deployed?: (repo: string, commit: string, version: string) => Promise<Deployment>;
  /** The version of the devd installed on this host; null when it cannot be read. */
  readonly installedVersion?: () => Promise<string | null>;
  /**
   * The GitHub CI results of the commit `commit` of the repo `repo` (its project slug). Throws
   * when the host cannot be read. `branch` is the branch the commit was pushed to: when the host
   * no longer holds `commit` (a rebase replaced it), the results are those of the head of the
   * branch's PR. Default: the code host of `devd ship`.
   */
  readonly ciResults?: (
    repo: string,
    commit: string,
    branch: string,
  ) => Promise<readonly CheckResult[]>;
  /** The log of the job behind check run `id` of the repo `repo`. Throws when it cannot be read. */
  readonly ciLog?: (repo: string, id: number) => Promise<string>;
  /**
   * True when the GitHub release `v<version>` is published with its files. False when there is
   * none, it is a draft, or a file is missing. Throws on any other failure. `repo` is the local
   * clone, used as the working directory. Default: `gh release view`.
   */
  readonly published?: (repo: string, version: string) => Promise<boolean>;
  /**
   * True when the branch holds a commit that the `landing` commit of the repo at `repo` does
   * not hold. A session on `machine` other than HQ has the branch in its worktree `cwd` there,
   * pushed or not. Default: the git runner on HQ and a read of the branch head on the machine.
   */
  readonly pastLanding?: (req: {
    readonly repo: string;
    readonly branch: string;
    readonly landing: string;
    readonly machine: string;
    readonly cwd: string;
  }) => Promise<boolean>;
  /**
   * True when `commit` is an ancestor of `deployed` in the repo at `repo`; null when the repo
   * lacks `deployed`. Default: the git runner.
   */
  readonly descends?: (repo: string, commit: string, deployed: string) => Promise<boolean | null>;
  /**
   * The commits that `head` holds in the repo at `repo`, with one git call: `git rev-list <head>`.
   * Null when the repo lacks `head` after one fetch. Throws when git fails. A commit in the set
   * is an ancestor of `head`: the answer `descends` gives, for each commit at once.
   */
  readonly reachable?: (repo: string, head: string) => Promise<ReadonlySet<string> | null>;
  /**
   * Fetches origin into the repo at `repo`, so the checks of a landing read what origin holds.
   * Throws the fetch error. Default: `git fetch origin` in the git runner.
   */
  readonly fetchOrigin?: (repo: string) => Promise<void>;
  /**
   * The commits of `head` after `since` in the repo at `repo` (all of them when `since` is
   * null): `git rev-list --count`. Null when the repo lacks `since`. Default: the git runner.
   */
  readonly commitsAfter?: (
    repo: string,
    head: string,
    since: string | null,
  ) => Promise<number | null>;
  /**
   * The paths that the landing `commit` changed in the repo at `repo`: `git diff --name-only -z
   * <commit>^ <commit>`. Throws when it cannot be read. Default: the git runner.
   */
  readonly changedPaths?: (repo: string, commit: string) => Promise<readonly string[]>;
  /**
   * The origin check of a card text (code only, no model): null when the text matches origin,
   * else the refusal. Default: `originRefusal` in the HQ checkouts.
   */
  readonly originCheck?: (card: string, project: string, text: string) => Promise<Refusal | null>;
  /** One GET of a landed environment's version page, with no credentials. Default: `fetchGet`. */
  readonly httpGet?: HttpGet;
};

/**
 * Runs `devd tell` in this process. `kind` is required, so a tick send with no kind does not
 * compile; the nested `devd tell` gets it inside the process. `sendAs` is the sender the
 * message is stored from; the tick's own caller when unset.
 */
export type TellFn = (
  argv: readonly string[],
  before: (() => void) | undefined,
  sendAs: "devd" | undefined,
  kind: MessageKind,
) => Promise<CommandResult>;

/** The seams a test may replace: those of `TickSeams`, and the `devd tell` a notice runs. */
export type TickTestSeams = Partial<TickSeams> & {
  readonly tell?: (argv: readonly string[], kind: MessageKind) => Promise<CommandResult>;
};

/** The exit read of one project in this pass: where it started, where it ended, which rows it gave. */
export type ExitRead = {
  readonly next: string;
  readonly rows: readonly { readonly card: string; readonly machine: string }[];
};
