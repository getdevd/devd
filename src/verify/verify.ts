import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, hostname, loadavg } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import {
  Command,
  type ConfigError,
  causeAfterAnyTestFailure,
  describeConfigError,
  loadRepoConfig,
  type RepoConfig,
  RepoPath,
  repoConfigLocation,
  setupCommandOf,
} from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { type EventSink, localSink } from "../core/events.ts";
import type { CardId } from "../core/ids.ts";
import { acquireLock, describeLockError, type Lock, type LockError } from "../core/locks.ts";
import type { Logger } from "../core/log.ts";
import {
  blockedText,
  ensureNeeds,
  type NeedLedger,
  repoKeyOf,
  shellRunner,
  storeNeeds,
} from "../core/needs.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunOutput,
  type RunRequest,
  run,
} from "../core/run.ts";
import type { Store, VerifyStage } from "../core/store.ts";
import { isReportLine } from "../core/test-report.ts";
import { type LiveOutput, openLiveOutput, savedLine, saveOutput } from "../vcs/saved-output.ts";
import {
  branchPatchId,
  type CarryPlan,
  CarryRecord,
  CLEAN_REBASE_FILE,
  CleanRebase,
  planAfterCleanRebase,
  planFullCarry,
  planStaticCarry,
  readCarryFacts,
  type SkipLine,
  skipLines,
  VERIFY_RESULT_FILE,
} from "./carry.ts";
import {
  argvHash,
  mismatch,
  NO_STAMP_ENV,
  readStamp,
  type Setting,
  stampEnv,
  type TreeState,
} from "./gate-stamp.ts";
import { failedTestIds, type JunitReport, readJunit, type TestOutcome } from "./junit.ts";
import {
  describeLoad,
  describeSetting,
  FILE_JOBS_ENV,
  type GateLoad,
  JOBS_ENV,
  LOAD_ENV,
  LOAD_FILE,
  PID_ENV,
  readLoad,
  resolveFileJobs,
  resolveTestJobs,
  type SettingError,
  slowestOf,
} from "./load.ts";
import { processAlive, removeMarker, writeMarker } from "./marker.ts";
import { OVERRUN_ENV, OVERRUN_FILE, type Overrun, readOverruns } from "./overrun.ts";
import { checkTargeted, parseAffected, renderTargetedCmd, type TargetedError } from "./targeted.ts";
import {
  admissionWaitMs,
  GATE_GRACE_MS,
  GATE_WAIT_CAP_MS,
  gateKey,
  gateLimitMs,
  timedGate,
} from "./timed-gate.ts";

/** A declared fix: the command that runs the tests and the files that hold them. */
const FixCheck = z
  .strictObject({
    command: Command,
    test_files: z.array(RepoPath).min(1),
    /** Not used: the reports name the proving tests. Older check files and records hold it. */
    test_ids: z.unknown().optional(),
  })
  .transform(({ command, test_files }) => ({ command, test_files }));
type FixCheck = z.infer<typeof FixCheck>;

/** The fix check as the check file holds it: the command may come from the repo config. */
const FixCheckInput = z
  .strictObject({
    command: Command.optional(),
    test_files: z.array(RepoPath).min(1),
    test_ids: z.unknown().optional(),
  })
  .transform(({ command, test_files }) => ({ command, test_files }));
type FixCheckInput = z.infer<typeof FixCheckInput>;

const OneLine = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n]*$/, "one line");

/** The check file the Engineer writes: exactly one of `fix_check` and `no_behaviour`. */
const CheckFile = z.strictObject({
  fix_check: FixCheckInput.optional(),
  /** Why the card changes no behaviour, for example a refactor or a docs change. */
  no_behaviour: OneLine.optional(),
  /** Repo paths of the tests to run before the code review. Checked by `checkTargeted`. */
  targeted_tests: z.array(RepoPath).optional(),
});

export type Check = (
  | { readonly class: "fix_check"; readonly fix: FixCheck }
  | { readonly class: "no_behaviour"; readonly reason: string }
) & { readonly targeted?: readonly string[] };

/** A check file as read: its fix-check command is not yet resolved against the repo config. */
export type CheckInput = (
  | { readonly class: "fix_check"; readonly fix: FixCheckInput }
  | { readonly class: "no_behaviour"; readonly reason: string }
) & { readonly targeted?: readonly string[] };

/** Which test run of the fix check: the base checkout or the worktree at HEAD. */
type RunSide = "base" | "head";

const IdOutcome = z.enum(["passed", "assertion-failure", "failure", "error", "skipped"]);

/** Where run `n` of a tree saves its full base stage report, in the card's worktree run record. */
const baseReportFile = (tree: string, n: number) =>
  join(".devd", `base-stage-report-${tree}-${n}.txt`);

/** The JSON result stored for a card, base commit and tree. `devd ship` and `devd review` read it. */
const StepRecord = z.object({
  name: z.enum(["test", "e2e"]),
  status: z.enum(["ran", "skipped"]),
  duration_ms: z.number().nonnegative(),
});
export type StepRecord = z.infer<typeof StepRecord>;

/** Set in the environment of the e2e command: a step that verify starts never reads an earlier pass. */
export const VERIFY_RUNNING_ENV = "DEVD_VERIFY_RUNNING";

export const VerifyResult = z.strictObject({
  card_id: z.string(),
  base_commit: z.string(),
  head_commit: z.string(),
  tree_id: z.string(),
  passed: z.boolean(),
  error_code: z.string().nullable(),
  detail: z.string().nullable(),
  class: z.enum(["fix_check", "no_behaviour", "build_only"]),
  reason: z.string().nullable(),
  fix_check: FixCheck.nullable(),
  base_outcomes: z.record(z.string(), IdOutcome).nullable(),
  head_outcomes: z.record(z.string(), IdOutcome).nullable(),
  attempt: z.number().int().positive(),
  /** Time waiting for the machine's gate, and holding it to run the checks; apart. Null in an old row. */
  gate_wait_ms: z.number().nonnegative().nullable().default(null),
  run_ms: z.number().nonnegative().nullable().default(null),
  /** The cap on concurrent tests the run used: a number, or "unset" for the default. */
  test_jobs: z.string().nullable().default(null),
  /** What the test command measured: the load at start and finish, the own tree, foreign busy cores. */
  load: z.record(z.string(), z.string()).nullable().default(null),
  duration_ms: z.number().nonnegative(),
  verified_at: z.number().int().nonnegative(),
  /** Set when a clean rebase skipped a step. The merge guard reads it. Null otherwise. */
  carry: CarryRecord.nullable().default(null),
  /** The test files stage 1 ran as targeted tests; null for a result that has no list. */
  targeted_files: z.array(z.string()).nullable().default(null),
  /** The test files that the failed test run reported as failed; null when none was named. */
  failing_ids: z.array(z.string()).nullable().default(null),
  /**
   * Each step of the full stage as devd saw it. "ran" means devd started the command. A
   * repo script may still skip its own work, so "ran" is not proof that its tests ran.
   */
  steps: z.array(StepRecord).default([]),
});
export type VerifyResult = z.infer<typeof VerifyResult>;

type NoProofSubtype =
  | "absent-report"
  | "invalid-report"
  | "runner-failure"
  | "timeout"
  | "no-exit-or-signal"
  | "test-file-absent"
  | "unrelated-failure"
  | "unknown";

/** Stable, bounded diagnostics: list IDs without copying report bodies. */
function displayIds(ids: readonly string[]): string {
  const sorted = [...ids].sort();
  const shown = sorted.slice(0, 20).map((id) => {
    const chars = Array.from(id, (char) => (/[\p{Cc}\p{Cf}]/u.test(char) ? "�" : char));
    return chars.length > 200 ? `${chars.slice(0, 200).join("")}…[truncated]` : chars.join("");
  });
  return `${shown.join(", ")}${sorted.length > 20 ? ", …[list truncated]" : ""}`;
}

/** A card of several repositories: its worktrees and the key of its one review. */
type CardKey = {
  readonly baseCommit: string;
  readonly headTree: string;
  readonly parts: readonly {
    readonly key: string;
    readonly repo: string;
    readonly baseCommit: string;
    readonly headTree: string;
    /** The repo landed and its worktree holds the landed tree: it is owed no result. */
    readonly landed: boolean;
  }[];
};

export type VerifyError =
  | { readonly kind: "check-unreadable"; readonly path: string; readonly detail: string }
  | { readonly kind: "check-invalid"; readonly detail: string }
  | { readonly kind: "verify-input"; readonly name: string }
  | { readonly kind: "no-check" }
  | { readonly kind: "not-a-repo"; readonly detail: string }
  | { readonly kind: "repo-config"; readonly error: ConfigError }
  | { readonly kind: "git-failed"; readonly detail: string }
  | { readonly kind: "dirty-tree"; readonly files: readonly string[] }
  | {
      readonly kind: "lint-failed";
      readonly detail: string;
      readonly output: string;
      readonly outputPath?: string;
    }
  | {
      readonly kind: "tests-failed";
      readonly detail: string;
      readonly output: string;
      /** The file that holds all output of the failed run. */
      readonly outputPath?: string;
      /** The repo command that failed, when it was one. */
      readonly command?: string;
      /** The test files the run reported as failed; absent when it named none. */
      readonly failing?: readonly string[];
      /** The names of the tests that the full run's own report lists as failed. */
      readonly failedTests?: readonly string[];
    }
  | {
      readonly kind: "push-hook-failed";
      readonly detail: string;
      readonly output: string;
      readonly outputPath?: string;
    }
  | { readonly kind: "targeted-invalid"; readonly error: TargetedError }
  | {
      readonly kind: "targeted-failed";
      readonly detail: string;
      readonly output: string;
      readonly outputPath?: string;
      /** The test files the run reported as failed; absent when it named none. */
      readonly failing?: readonly string[];
    }
  | {
      /** A named hold, not a failure: every failing check also fails on the card's base. */
      readonly kind: "main-red";
      readonly detail: string;
      readonly checks: readonly string[];
    }
  | {
      readonly kind: "e2e-failed";
      readonly detail: string;
      readonly output: string;
      readonly outputPath?: string;
      /** The names of the tests that the e2e run's own report lists as failed. */
      readonly failedTests?: readonly string[];
    }
  | { readonly kind: "no-static-pass"; readonly repo?: string }
  | { readonly kind: "no-review-pass" }
  | {
      readonly kind: "cause-needed";
      readonly tree: string;
      /** The failed step and the file with all its output, when the failure event holds them. */
      readonly step?: string;
      readonly outputPath?: string;
    }
  | {
      readonly kind: "hq-failed";
      readonly detail: string;
      /** Set where HQ refuses the caller for an older devd or schema. */
      readonly cause?: "version-mismatch";
    }
  | { readonly kind: "host-loaded"; readonly output: string; readonly load?: GateLoad | null }
  | {
      readonly kind: "load";
      readonly reason: "load";
      readonly step: "lint" | "test";
      readonly output: string;
    }
  | { readonly kind: "invalid-setting"; readonly error: SettingError }
  | { readonly kind: "interrupted"; readonly detail: string; readonly output: string }
  | {
      readonly kind: "no-proof";
      readonly side: RunSide;
      readonly detail: string;
      /** Missing on historical records; never infer a subtype from old text. */
      readonly subtype?: NoProofSubtype;
    }
  | { readonly kind: "head-is-base"; readonly base: string }
  | {
      readonly kind: "passes-on-base";
      readonly ids: readonly string[];
      /** The `all output:` line of the kept output of the base run. */
      readonly saved?: string;
    }
  | {
      readonly kind: "fails-on-head";
      readonly outcomes: Readonly<Record<string, TestOutcome>>;
      /** The `all output:` line of the kept output of the HEAD run. */
      readonly saved?: string;
    }
  | { readonly kind: "tree-changed" }
  | { readonly kind: "rebase-conflict"; readonly detail: string }
  | { readonly kind: "rebase-refused"; readonly code: string; readonly detail: string }
  | {
      readonly kind: "gate-busy";
      readonly holderCard: string | null;
      readonly holderPid: number;
      readonly heldMs: number | null;
      readonly waitedMs: number;
    };

const HOST_LOADED_TEXT = "the host was too loaded to run the tests; rerun when it is quieter";

const SIDE_NAME: Readonly<Record<RunSide, string>> = { base: "base run", head: "HEAD run" };

/** A newline and the `all output:` line, or nothing. */
const withSaved = (saved: string | undefined) => (saved ? `\n${saved}` : "");

function describeTargeted(error: TargetedError): string {
  switch (error.kind) {
    case "no-targeted-cmd":
      return [
        "verify.targeted_cmd (with {files}) and verify.test_globs must be set in the repo config; run:",
        '  devd config set --project <name> verify.targeted_cmd "bun test {files}"',
        `  devd config set --project <name> verify.test_globs '["test/**/*.test.ts"]'`,
        "(arguments are split without shell expansion; use env VAR=x bun test {files} to set a variable)",
        "(use your own test command and globs if the repo does not run bun test)",
      ].join("\n");
    case "no-targeted-tests":
      return "the check file lists no targeted_tests";
    case "unknown-targeted-test":
      return `targeted test ${error.path} is not a tracked file that matches verify.test_globs`;
    case "fix-check-not-targeted":
      return `fix_check test file ${error.path} is not in targeted_tests`;
    default:
      return assertNever(error);
  }
}

/** The text after the error code. Command output is not part of it; see `output`. */
export function describeVerifyError(error: VerifyError): string {
  switch (error.kind) {
    case "check-unreadable":
      return `cannot read the check file ${error.path}: ${error.detail}`;
    case "check-invalid":
      return `invalid check file: ${error.detail}`;
    case "verify-input":
      return `refused verify-input: ${error.name}`;
    case "no-check":
      return "the check file declares neither fix_check nor no_behaviour";
    case "not-a-repo":
      return `not in a git worktree: ${error.detail}`;
    case "repo-config":
      return describeConfigError(error.error);
    case "git-failed":
      return error.detail;
    case "dirty-tree":
      return `the worktree has uncommitted or staged changes; commit them first: ${error.files.join(", ")}`;
    case "lint-failed":
    case "push-hook-failed":
    case "tests-failed":
    case "targeted-failed":
    case "e2e-failed":
    case "main-red":
      return error.detail;
    case "targeted-invalid":
      return describeTargeted(error.error);
    case "no-static-pass":
      return error.repo === undefined
        ? "no PASS stage 1 result for this base and tree; run devd verify first"
        : `no PASS stage 1 result for repo ${error.repo} of the card; run devd verify there first`;
    case "no-review-pass":
      return "no PASS code review for this base and tree; run devd review first";
    case "hq-failed":
      return error.detail;
    case "interrupted":
      return error.detail;
    case "cause-needed":
      return error.step === undefined
        ? `the full tests already failed on tree ${error.tree.slice(0, 12)}; find the cause, then record it with devd verify --cause "<cause>"`
        : `${error.step} already failed a verify; find the cause, then record it with devd verify --cause "<cause>"${causePath(error.outputPath)}`;
    case "host-loaded":
      return error.load == null
        ? HOST_LOADED_TEXT
        : `${HOST_LOADED_TEXT} (${describeLoad(error.load, null)})`;
    case "load":
      return `the ${error.step} step went over its budget while the host load was above its core count; it is not counted as a failure`;
    case "invalid-setting":
      return describeSetting(error.error);
    case "no-proof":
      return `no proof: ${SIDE_NAME[error.side]}: ${error.detail}`;
    case "head-is-base":
      return `HEAD is the base commit ${error.base.slice(0, 12)}: no commit is between them, so a fix check can prove nothing. Commit the work first. If the work is already on the default branch, pass --base <the commit before it>, or do not verify here`;
    case "passes-on-base":
      return `no test fails by assertion on the base commit, so the tests prove no fix (${error.ids.length} test(s) in the base report)${withSaved(error.saved)}`;
    case "fails-on-head":
      return `these tests do not pass on HEAD: ${displayIds(
        Object.entries(error.outcomes).map(([id, o]) => `${id} (${o})`),
      )}${withSaved(error.saved)}`;
    case "rebase-conflict":
    case "rebase-refused":
      return error.detail;
    case "tree-changed":
      return "a command changed tracked files or HEAD during the run, so the result would not belong to HEAD's tree";
    case "gate-busy":
      return `another verify holds the gate (${error.holderCard ?? "unknown card"}, pid ${error.holderPid}, held ${error.heldMs === null ? "unknown" : Math.round(error.heldMs / 1000)} s); gave up after ${error.waitedMs / 1000} s`;
    default:
      return assertNever(error);
  }
}

/** Errors in what the caller passed or set up, as opposed to a check that failed. */
export function isInputError(error: VerifyError): boolean {
  return (
    error.kind === "check-unreadable" ||
    error.kind === "check-invalid" ||
    error.kind === "verify-input" ||
    error.kind === "no-check" ||
    error.kind === "head-is-base" ||
    error.kind === "not-a-repo" ||
    error.kind === "repo-config" ||
    error.kind === "invalid-setting"
  );
}

export type VerifyDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string>>;
  readonly store: Store;
  /** Runs repository-controlled commands under the worker's policy. */
  readonly execRepo?: typeof run;
  readonly snapshot?:
    | {
        readonly source: string;
        readonly gateId: string;
        readonly comparisonRoot?: string;
        readonly requireFreshFull?: boolean;
      }
    | undefined;
  /** Where the repo recipes are read: HQ's on a worker. Unset: the `store`. */
  readonly needs?: NeedLedger;
  /** The card's verify inputs: added to the environment of the test-class commands only. */
  readonly verifyInputs?: Readonly<Record<string, string>>;
  /** Where the attempt event goes; unset, the `store`. */
  readonly events?: EventSink;
  /** The directory of the per-machine locks. */
  readonly lockDir: string;
  /** Progress lines for the person running verify, for example that it waits for the gate. */
  readonly notice: (line: string) => void;
  /** One EM notice when this invocation exhausts its lock wait. */
  readonly onGateTimeout?: () => Promise<void>;
  /** The deadline of each git command, in ms. Default: 60 s. */
  readonly gitTimeoutMs?: number | undefined;
  /** Whether a process runs. Default: `process.kill(pid, 0)`. */
  readonly isAlive?: (pid: number) => boolean;
  /** The 1-minute load average. Default: `os.loadavg()[0]`. */
  readonly loadAverage?: () => number;
  /** Told when a run holds the gate and when it ends, so the event can split wait from run. */
  readonly gateProbe?: {
    readonly held: () => void;
    readonly done: (waitMs: number, runMs: number) => void;
  };
  /** The core count the load is compared with. Default: `os.availableParallelism()`. */
  readonly cores?: number;
  /** The name of this machine, for the attempt event. Default: `os.hostname()`. */
  readonly machineName?: string;
  /** The machine type, for the attempt event; null or unset when it is not known. */
  readonly machineType?: () => Promise<string | null>;
  /** The budgets in s of the lint and test steps. Default: the constants; a test lowers them. */
  readonly budgetsS?: { readonly lint?: number; readonly test?: number };
  /** The head, tree id and cleanliness of the worktree, for a gate-pass stamp. Default: git. */
  readonly treeState?: (root: string) => Promise<TreeState | null>;
  /** The version of the `bun` the commands run with. Default: `bun --version`. */
  readonly bunVersion?: () => Promise<string>;
  /**
   * Whether a PASS code review exists for a base and tree. Read only when the repo config
   * lets a clean rebase skip the review. Unset: no review PASS is known. Null: HQ did not
   * answer, so it is not known.
   */
  /** Whether a PASS review exists; `unknown` holds why HQ gave no answer. */
  readonly reviewPassed?: (
    card: string,
    base: string,
    tree: string,
  ) => Promise<boolean | { readonly unknown: string; readonly cause?: "version-mismatch" }>;
  /**
   * The worktrees and the review key of a card of several repositories; null for a card of
   * one repo. Unset: every card is a card of one repo.
   */
  readonly cardKey?: (card: string) => Promise<Result<CardKey | null, string>>;
  /**
   * Compares the failing test ids of a failed run with the base commit the card stands on.
   * `red` fails on the base too; `own` passes there. The text and the incident name the hold.
   * Unset, or null for a repo with no answer: no base check is made.
   */
  readonly baseRed?: (at: {
    readonly root: string;
    readonly config: RepoConfig;
    readonly base: string;
    readonly failing: readonly string[];
    readonly evidence: string;
  }) => Promise<BaseRedAnswer | null>;
  /**
   * Brings the card onto the current default branch before the gate, with the step
   * `devd ship` uses. A refusal ends the call before any gate step. Unset: no sync.
   */
  readonly syncDefault?: (
    card: string,
    cwd: string,
  ) => Promise<Result<unknown, { readonly code: string; readonly detail: string }>>;
};

/** The base check of a failed run: see `VerifyDeps.baseRed`. */
export type BaseRedAnswer = {
  readonly red: readonly string[];
  readonly own: readonly string[];
  /** The failing ids that fail on this old base while a later main commit passes them. */
  readonly stale: readonly string[];
  /** The text of the named hold, and the incident and the repo it names. */
  readonly text: string;
  readonly incident: string;
  readonly repo: string;
  /** The open repair card of the repo: its failures are its own and are never held. */
  readonly repair?: string | null;
};

export type VerifyInput = {
  readonly card: CardId;
  /** Absolute path of the check file. Stage 2 does not read it. */
  readonly checkPath?: string;
  /** `static` (stage 1, default) or `full` (stage 2). */
  readonly stage?: VerifyStage;
  /** A directory inside the worktree to verify. */
  readonly cwd: string;
  /** A commit to use as the base in place of the merge base with the default branch. */
  readonly base?: string;
};

/** What a call ends with: the stored result, if one was stored, and the error, if it failed. */
/** How stage 1 chose its tests; `line` is the one line it prints, null without `affected_cmd`. */
export type ScopeRecord = {
  readonly scope: "affected" | "check";
  readonly reason?: string;
  readonly line: string | null;
};

export type VerifyOutcome = {
  readonly result: VerifyResult | null;
  readonly error: VerifyError | null;
  /** How stage 1 chose its tests. Absent for a build-only repo and the full stage. */
  readonly scope?: ScopeRecord;
  /** True when a full run found a stored PASS for the tree and ran no command. */
  readonly fullReused?: boolean;
  /** What the test command measured in this call, for the log. Null when the gate did not run. */
  readonly gateLoad?: GateLoad | null;
  /** The stage this call ran. */
  readonly stage?: VerifyStage;
  /** A `--full` call that tried to carry stage 1: the line to print, carried or not. */
  readonly staticNote?: string;
  /** True when this call wrote the failure event itself (the setting is on). */
  readonly causeGate?: boolean;
  /** The key of the stage 1 row this call stored by carrying it; HQ needs that row too. */
  readonly carriedStatic?: { readonly base: string; readonly tree: string };
  /** What is still missing before ship, after a PASS. */
  readonly missing?: readonly string[];
  /** The names, not the values, of the card's verify inputs. Absent when it has none. */
  readonly inputs?: readonly string[];
};

/** The exit code `bun run test:gate` uses when the host stays loaded: no verdict on the tests. */
const HOST_LOADED_EXIT = 3;
/** The wall budget of the lint command, in s. It is the `LINT_BUDGET_S` of scripts/lint.sh. */
export const LINT_BUDGET_S = 60;
/** The hard ceiling of the test gate, in s. It is the `CEILING_S` of scripts/test-run.sh. */
export const GATE_CEILING_S = 600;
/** A section of the lint output that failed, for example `-- biome: FAIL`. */
const LINT_ERROR_LINE = /^-- .+: FAIL$/m;
const GIT_TIMEOUT_MS = 60_000;
/** The commands of the static stage: lint, targeted tests, and the fix checks on base and head. */
const STATIC_COMMANDS = 4;
/** Lines of command output kept for a lint or test failure. */
const OUTPUT_TAIL_LINES = 30;
/** The most `FAILED ` and `ERROR ` summary lines a failed command keeps besides its tail. */
const MAX_SUMMARY_LINES = 50;
/** The line the gate prints before its list of failures. */
const GATE_FAILED_MARKER = "test-run FAILED:";
const FAIL_LINE_PREFIX = "(fail) ";
const FAIL_CONTEXT_LINES = 10;
const MAX_GATE_LINES = 50;
const MAX_FAIL_BLOCKS = 20;
const NO_GATE_LIST = "the gate printed no failure list";
const NO_NAMED_TEST = "no failing test was named; the gate's failure list is above";

export function readCheck(path: string): Result<CheckInput, VerifyError> {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return err({
      kind: "check-unreadable",
      path,
      detail: e instanceof Error ? e.message : String(e),
    });
  }
  const parsed = CheckFile.safeParse(json);
  if (!parsed.success) return err({ kind: "check-invalid", detail: z.prettifyError(parsed.error) });
  const { fix_check: fix, no_behaviour: reason, targeted_tests: targeted } = parsed.data;
  const extra = targeted === undefined ? {} : { targeted };
  if (fix !== undefined && reason !== undefined) {
    return err({ kind: "check-invalid", detail: "declare fix_check or no_behaviour, not both" });
  }
  if (reason !== undefined) return ok({ class: "no_behaviour", reason, ...extra });
  if (fix === undefined) return err({ kind: "no-check" });
  return ok({ class: "fix_check", fix, ...extra });
}

/**
 * The command when neither the check file nor `verify.fix_check_cmd` gives one: the repo's
 * `verify.targeted_cmd` with the test files. A `bun test` command with no `--reporter-outfile`
 * also gets the JUnit reporter writing the `test_report` path, as the proof needs a report.
 */
function defaultFixCommand(
  config: {
    readonly test_report?: string | undefined;
    readonly verify?: { readonly targeted_cmd?: string | undefined } | undefined;
  },
  files: readonly string[],
): string[] {
  const template = config.verify?.targeted_cmd;
  const rendered = template === undefined ? null : renderTargetedCmd(template, files);
  if (rendered?.ok !== true) return [];
  const argv = rendered.value;
  const isBunTest = argv[0] === "bun" && argv[1] === "test";
  const named = argv.some((a) => a === "--reporter-outfile" || a.startsWith("--reporter-outfile="));
  if (!isBunTest || named || config.test_report === undefined) return argv;
  return [...argv, "--reporter=junit", `--reporter-outfile=${config.test_report}`];
}

/**
 * The check the run uses: a fix check with no command takes the repo's `verify.fix_check_cmd`
 * with `{files}` replaced by the test files. The result is an argument list; no shell reads it.
 */
export function resolveCheck(
  input: CheckInput,
  config: {
    readonly test_report?: string | undefined;
    readonly verify?:
      | {
          readonly fix_check_cmd?: string | undefined;
          readonly targeted_cmd?: string | undefined;
        }
      | undefined;
  },
): Result<Check, VerifyError> {
  if (input.class === "no_behaviour") return ok(input);
  const { command, test_files } = input.fix;
  const extra: { readonly targeted?: readonly string[] } =
    input.targeted === undefined ? {} : { targeted: input.targeted };
  if (command !== undefined) {
    return ok({ class: "fix_check", fix: { command, test_files }, ...extra });
  }
  const template = config.verify?.fix_check_cmd;
  const rendered = template === undefined ? null : renderTargetedCmd(template, test_files);
  const [program, ...args] =
    rendered?.ok === true ? rendered.value : defaultFixCommand(config, test_files);
  if (program === undefined) {
    return err({
      kind: "check-invalid",
      detail:
        "the check file has no fix_check.command and the repo config has no verify.fix_check_cmd or verify.targeted_cmd: set one of them",
    });
  }
  return ok({ class: "fix_check", fix: { command: [program, ...args], test_files }, ...extra });
}

/**
 * The end of a command's output. A non-zero run also keeps the `FAILED ` and `ERROR `
 * summary lines that fall before that end, so the evidence still names the test.
 */
function tail(out: Pick<RunOutput, "stdout" | "stderr" | "exitCode">): string {
  const lines = `${out.stdout}\n${out.stderr}`.trimEnd().split("\n");
  const last = lines.slice(-OUTPUT_TAIL_LINES);
  if (out.exitCode === 0) return last.join("\n");
  const earlier = lines
    .slice(0, Math.max(0, lines.length - OUTPUT_TAIL_LINES))
    .filter((l) => l.startsWith("FAILED ") || l.startsWith("ERROR "));
  const kept = earlier.slice(0, MAX_SUMMARY_LINES);
  if (earlier.length > kept.length) {
    kept.push(`and ${earlier.length - kept.length} more failed lines`);
  }
  return [...kept, ...last].join("\n");
}

/**
 * The end of a failed command's output for the refusal, then the line that names the file
 * holding all of it. The caller passes only a failed run.
 */
function keptOutput(
  ctx: Pick<Ctx, "deps" | "root" | "card">,
  out: RunOutput,
  text: string,
): string {
  return `${text}${savedLine(outputFile(ctx, out))}`.replace(/^\n/, "");
}

/** The file that holds all output of a failed run; one file per run, made on first ask. */
const savedFiles = new WeakMap<RunOutput, string | null>();
function outputFile(ctx: Pick<Ctx, "deps" | "root" | "card">, out: RunOutput): string | null {
  const live = livePaths.get(out);
  if (live !== undefined) return live;
  if (!savedFiles.has(out))
    savedFiles.set(out, saveOutput(ctx.deps, ctx.card ?? basename(ctx.root), out));
  return savedFiles.get(out) ?? null;
}

/** The `outputPath` field of an error for a failed run, or nothing. */
function pathField(
  ctx: Pick<Ctx, "deps" | "root" | "card">,
  out: RunOutput,
): { outputPath?: string } {
  const path = outputFile(ctx, out);
  return path === null ? {} : { outputPath: path };
}

/** The error of an interrupted command, with the file that holds all of its output. */
function keepInterrupted(ctx: Ctx, out: RunOutput, error: VerifyError): VerifyError {
  return "output" in error ? { ...error, output: keptOutput(ctx, out, error.output) } : error;
}

/** Everything one call works with once the worktree and its config are known. */
export type Ctx = {
  readonly gateId?: string;
  readonly admission?: { started: number | null };
  readonly deps: VerifyDeps;
  readonly root: string;
  /** The card the run is for; it names the file that keeps a failed step's output. */
  readonly card?: string;
  readonly config: RepoConfig;
  /** The cap on concurrent tests for the test command: null is the runner's default. */
  readonly jobs?: number | null;
};

/**
 * The capture of a repo command: verify reads the end of the output for the failure, and
 * scans all of it for an error marker, so it keeps the last 32 MiB of each stream.
 */
const REPO_OUTPUT: Pick<RunRequest, "keepOutput" | "maxOutputBytes"> = {
  keepOutput: "end",
  maxOutputBytes: 32 * 1024 * 1024,
};

/** SIGINT first at the timeout, so a test runner prints its failures before the kill. */
const TIMEOUT_GRACE_MS = 30_000;
function timeoutGrace(ctx: Pick<Ctx, "config">): Pick<RunRequest, "timeoutGraceMs"> {
  return causeAfterAnyTestFailure(ctx.config) ? { timeoutGraceMs: TIMEOUT_GRACE_MS } : {};
}

/** The live output file of each finished command run; a failure keeps it as its saved output. */
const livePaths = new WeakMap<RunOutput, string>();

/** The live output file of each verify run (one per deps object); null when it could not be made. */
const liveFiles = new WeakMap<object, LiveOutput | null>();

/**
 * Runs a repo command and appends its output to the file of the run while it runs. The
 * first command makes the file and prints its path to stderr once, so a reader finds it
 * during a long run.
 */
async function startLive(ctx: Pick<Ctx, "deps" | "root" | "card">, req: RunRequest) {
  let live = liveFiles.get(ctx.deps);
  if (live === undefined) {
    live = openLiveOutput(ctx.deps, ctx.card ?? basename(ctx.root));
    liveFiles.set(ctx.deps, live);
    if (live !== null)
      ctx.deps.notice(`devd verify: all command output is written to ${live.path}\n`);
  }
  if (live === null) return start(ctx, req, {}, ctx.deps.execRepo);
  const file = live;
  file.section(req.purpose);
  const res = await start(
    ctx,
    req,
    {
      onStdout: (t) => file.append("stdout", t),
      onStderr: (t) => file.append("stderr", t),
    },
    ctx.deps.execRepo,
  );
  if (res.ok) livePaths.set(res.value, file.path);
  return res;
}

/**
 * The environment of a test-class command (tests, targeted tests, fix check, e2e): the run's own
 * and the card's verify inputs. Unset when the card has no inputs, so nothing else changes.
 */
function inputsEnv(ctx: Pick<Ctx, "deps">): { env?: Record<string, string> } {
  const inputs = ctx.deps.verifyInputs;
  if (inputs === undefined || Object.keys(inputs).length === 0) return {};
  const { [OVERRUN_ENV]: _overrun, [LOAD_ENV]: _load, [PID_ENV]: _pid, ...env } = ctx.deps.env;
  return { env: { ...env, ...inputs } };
}

/** An environment without GIT_DIR and GIT_WORK_TREE, the variables that bind git to a session. */
function withoutGitBinding(env: Readonly<Record<string, string>>): Record<string, string> {
  const out = { ...env };
  delete out.GIT_DIR;
  delete out.GIT_WORK_TREE;
  return out;
}

function start(
  ctx: Pick<Ctx, "deps">,
  req: RunRequest,
  sinks: Pick<RunDeps, "onStdout" | "onStderr"> = {},
  exec = run,
  keepGitBinding = false,
) {
  // Only the repo's test command may see the overrun variable: an inherited one is dropped.
  const { [OVERRUN_ENV]: _overrun, [LOAD_ENV]: _load, [PID_ENV]: _pid, ...env } = ctx.deps.env;
  // The git binding stays only for a git command that devd runs in the worktree under verification.
  const own = req.env ?? env;
  const child = keepGitBinding ? own : withoutGitBinding(own);
  return exec({ ...req, env: child }, { clock: ctx.deps.clock, logger: ctx.deps.logger, ...sinks });
}

async function git(
  ctx: Pick<Ctx, "deps"> & { readonly root?: string },
  cwd: string,
  args: readonly string[],
): Promise<Result<string, string>> {
  const res = await start(
    ctx,
    {
      cmd: "git",
      args: [...args],
      purpose: `verify: git ${args[0] ?? ""}`,
      timeoutMs: ctx.deps.gitTimeoutMs ?? GIT_TIMEOUT_MS,
      cwd,
    },
    {},
    run,
    ctx.root === undefined || cwd === ctx.root,
  );
  if (!res.ok) return err(describeRunError(res.error));
  if (res.value.exitCode !== 0) {
    return err(`git ${args.join(" ")} failed: ${res.value.stderr.trim() || "no output"}`);
  }
  return ok(res.value.stdout.trim());
}

async function gitStdin(
  ctx: Pick<Ctx, "deps" | "root">,
  args: readonly string[],
  stdin: string,
): Promise<Result<string, string>> {
  const res = await start(
    ctx,
    {
      cmd: "git",
      args: [...args],
      purpose: `verify: git ${args[0] ?? ""}`,
      timeoutMs: ctx.deps.gitTimeoutMs ?? GIT_TIMEOUT_MS,
      cwd: ctx.root,
      stdin,
    },
    {},
    run,
    true,
  );
  if (!res.ok) return err(describeRunError(res.error));
  if (res.value.exitCode !== 0) return err(`git ${args.join(" ")} failed`);
  return ok(res.value.stdout.trim());
}

async function gitOr(
  ctx: Pick<Ctx, "deps"> & { readonly root?: string },
  cwd: string,
  args: readonly string[],
): Promise<Result<string, VerifyError>> {
  const res = await git(ctx, cwd, args);
  return res.ok ? res : err({ kind: "git-failed", detail: res.error });
}

/** Tracked files with uncommitted or staged changes. Untracked files are not part of HEAD's tree. */
async function changedFiles(ctx: Ctx): Promise<Result<string[], VerifyError>> {
  const status = await gitOr(ctx, ctx.root, ["status", "--porcelain=v1", "--untracked-files=no"]);
  if (!status.ok) return status;
  return ok(status.value.split("\n").filter((l) => l.trim() !== ""));
}

type Keys = { readonly base: string; readonly head: string; readonly tree: string };

/** The merge base with the default branch: its remote-tracking branch when there is one. */
async function baseCommit(ctx: Ctx, rev = "HEAD"): Promise<Result<string, VerifyError>> {
  const branch = ctx.config.default_branch;
  const remote = await git(ctx, ctx.root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/remotes/origin/${branch}^{commit}`,
  ]);
  const ref = remote.ok ? `refs/remotes/origin/${branch}` : `refs/heads/${branch}`;
  return gitOr(ctx, ctx.root, ["merge-base", rev, ref]);
}

/** The repo key of a worktree for its results, and the key of the review of its card. */
type Member = {
  readonly repoKey: string;
  readonly review: { readonly base: string; readonly tree: string };
  /** The other repos of the card: the key of the stage 1 result of each. */
  readonly peers: readonly { readonly key: string; readonly base: string; readonly tree: string }[];
};

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * A card of one repo: no repo key, and the review key is the worktree's own. A card of
 * several repos: the key of the repo at `root`, and the review key read now from every repo.
 */
async function memberOf(
  deps: VerifyDeps,
  card: CardId,
  root: string,
  k: Keys,
): Promise<Result<Member, VerifyError>> {
  const read = await deps.cardKey?.(card);
  if (read === undefined) return ok({ repoKey: "", review: k, peers: [] });
  if (!read.ok) return err({ kind: "git-failed", detail: read.error });
  const all = read.value;
  if (all === null) return ok({ repoKey: "", review: k, peers: [] });
  const own = all.parts.find(
    (part) => realPath(part.repo) === realPath(deps.snapshot?.source ?? root),
  );
  if (own === undefined)
    return err({ kind: "git-failed", detail: `${root} is not a worktree of ${card}` });
  const peers = all.parts
    .filter((part) => part !== own && !part.landed)
    .map((part) => ({ key: part.key, base: part.baseCommit, tree: part.headTree }));
  return ok({ repoKey: own.key, review: { base: all.baseCommit, tree: all.headTree }, peers });
}

async function keys(
  ctx: Ctx,
  baseOverride?: string,
  rev = "HEAD",
): Promise<Result<Keys, VerifyError>> {
  const head = await gitOr(ctx, ctx.root, ["rev-parse", rev === "HEAD" ? rev : `${rev}^{commit}`]);
  if (!head.ok) return head;
  if (rev !== "HEAD") {
    // `^{commit}` peels a tag to its commit: the object itself must be that commit.
    const object = await gitOr(ctx, ctx.root, ["rev-parse", "--verify", rev]);
    if (!object.ok) return object;
    if (object.value !== head.value)
      return err({ kind: "git-failed", detail: `${rev} is not a commit` });
  }
  const tree = await gitOr(ctx, ctx.root, ["rev-parse", `${rev}^{tree}`]);
  if (!tree.ok) return tree;
  const base = baseOverride === undefined ? await baseCommit(ctx, rev) : ok(baseOverride);
  if (!base.ok) return base;
  return ok({ base: base.value, head: head.value, tree: tree.value });
}

/**
 * The output of a test command that finished with a non-zero exit: the gate's failure
 * list, each failing test with the lines before it, then the end of stderr. Unknown test runners also retain a bounded stdout tail.
 */
/** A test file path in a test runner's output. */
const TEST_FILE = String.raw`\S+\.(?:test|spec)\.[cm]?[jt]sx?`;
const FAILED_FILE_LINES: readonly RegExp[] = [
  /^failed (?:unit|integration) file: (\S+) \(/,
  /^unit test failed: (\S+) > /,
];

/**
 * The test files that a failed run reported as failed, sorted. Sources, in the gate's own
 * words: its `failed unit file:`, `failed integration file:` and `unit test failed:` lines,
 * and, for a bare `bun test` run, each `(fail) ` line under the file header that precedes it.
 */
export function failingIds(stdout: string, stderr: string): string[] {
  const found = new Set<string>();
  const header = new RegExp(`^(${TEST_FILE}):$`);
  let file: string | null = null;
  for (const line of `${stdout}\n${stderr}`.split("\n")) {
    for (const re of FAILED_FILE_LINES) {
      const m = re.exec(line);
      if (m?.[1] !== undefined) found.add(m[1]);
    }
    const h = header.exec(line);
    if (h?.[1] !== undefined) file = h[1];
    else if (line.startsWith(FAIL_LINE_PREFIX) && file !== null) found.add(file);
  }
  return [...found].sort();
}

/** The `failing` field of a failed test run's error; nothing when it names no file or is no test run. */
function failingField(
  tests: boolean,
  out: Pick<RunOutput, "stdout" | "stderr">,
): { failing?: string[] } {
  const failing = tests ? failingIds(out.stdout, out.stderr) : [];
  return failing.length === 0 ? {} : { failing };
}

/** The failing ids a verify error carries, for the stored result; null when it names none. */
function failingOf(error: VerifyError | null): string[] | null {
  if (error === null || (error.kind !== "tests-failed" && error.kind !== "targeted-failed"))
    return null;
  return error.failing === undefined || error.failing.length === 0 ? null : [...error.failing];
}

function testFailureOutput(out: RunOutput): string {
  const sections: string[] = [];
  const outLines = out.stdout.trimEnd().split("\n");
  const start = outLines.findIndex((l) => l.startsWith(GATE_FAILED_MARKER));
  if (start < 0) {
    sections.push(NO_GATE_LIST);
  } else {
    const list = outLines.slice(start);
    sections.push(list.slice(0, MAX_GATE_LINES).join("\n"));
    if (list.length > MAX_GATE_LINES) {
      sections.push(`... and ${list.length - MAX_GATE_LINES} more lines`);
    }
  }
  const errLines = out.stderr.trimEnd().split("\n");
  const failAt: number[] = [];
  errLines.forEach((l, i) => {
    if (l.startsWith(FAIL_LINE_PREFIX)) failAt.push(i);
  });
  if (failAt.length === 0) {
    sections.push(NO_NAMED_TEST);
  } else {
    for (const i of failAt.slice(0, MAX_FAIL_BLOCKS)) {
      sections.push(errLines.slice(Math.max(0, i - FAIL_CONTEXT_LINES), i + 1).join("\n"));
    }
    if (failAt.length > MAX_FAIL_BLOCKS) {
      sections.push(`... and ${failAt.length - MAX_FAIL_BLOCKS} more failing tests`);
    }
  }
  if (start < 0 && failAt.length === 0 && out.stdout.trimEnd()) {
    sections.push(
      `stdout (last ${MAX_GATE_LINES} lines):`,
      outLines.slice(-MAX_GATE_LINES).join("\n"),
    );
  }
  sections.push(errLines.slice(-OUTPUT_TAIL_LINES).join("\n"));
  return sections.join("\n");
}

/** The output kept for a failed lint or test command. Only a finished test run changes. */
export function failureOutput(which: "lint" | "test", out: RunOutput): string {
  const finished = !out.timedOut && out.exitCode !== null && out.exitCode !== HOST_LOADED_EXIT;
  return which === "test" && finished && out.exitCode !== 0 ? testFailureOutput(out) : tail(out);
}

/** The line each step prints when its own budget kills it, and nothing else. */
const OVERRUN_LINE: Readonly<Record<"lint" | "test", RegExp>> = {
  lint: /^lint FAILED: over its \d+ s budget/m,
  test: /the gate passed its ceiling/,
};

/** True when the step ended because its budget ran out: the runner's timeout or its own kill. */
function endedOverBudget(
  which: "lint" | "test",
  out: Pick<RunOutput, "stdout" | "stderr" | "timedOut">,
): boolean {
  return (
    out.timedOut || OVERRUN_LINE[which].test(out.stdout) || OVERRUN_LINE[which].test(out.stderr)
  );
}

/** True when the step printed an error of its own: a failed lint section or a failed test. */
function reportsError(which: "lint" | "test", out: Pick<RunOutput, "stdout" | "stderr">): boolean {
  if (which === "lint") return LINT_ERROR_LINE.test(out.stdout) || LINT_ERROR_LINE.test(out.stderr);
  return out.stderr.split("\n").some((l) => l.startsWith(FAIL_LINE_PREFIX));
}

/**
 * The `load` error for a step that ended over its budget on a loaded host, else null.
 * `sampled` is the 1-minute load average taken when the budget ran out, or null when it
 * did not. `startSampled` is the load taken when the step started, or null when unknown.
 * Only a step that ended because its budget ran out can be `load`; any other non-zero
 * end, and any step that printed an error of its own, is a failure. A step is `load` only
 * when the host was already busy at its start: a low start load means the load is its own.
 */
export function overBudgetOnLoad(
  which: "lint" | "test",
  sampled: number | null,
  out: Pick<RunOutput, "stdout" | "stderr" | "exitCode" | "timedOut" | "signal">,
  cores: number,
  startSampled: number | null = null,
): VerifyError | null {
  if (sampled === null) return null;
  if (out.exitCode === 0 && !out.timedOut) return null;
  if (!endedOverBudget(which, out) || reportsError(which, out)) return null;
  if (!(sampled > cores)) return null;
  if (startSampled !== null && !(startSampled > cores / 2)) return null;
  return { kind: "load", reason: "load", step: which, output: tail(out) };
}

/** The text of a step killed at `command_timeout_ms`: the step's purpose, the limit and the host load. */
function timeoutDetail(ctx: Ctx, purpose: string): string {
  const cores = ctx.deps.cores ?? availableParallelism();
  let load: string;
  try {
    load = `host load ${(ctx.deps.loadAverage ?? (() => loadavg()[0] ?? 0))().toFixed(1)} on ${cores} cores`;
  } catch {
    load = "load unknown";
  }
  return `${purpose} timed out after ${ctx.config.command_timeout_ms} ms (limit command_timeout_ms; ${load})`;
}

/**
 * Reads the load when the step starts, and again when its budget runs out: it can fall while
 * the step is killed. `value` is null when the budget did not run out; `stop` ends the wait.
 */
function sampleAtBudget(deps: VerifyDeps, which: "lint" | "test") {
  const budgetS = deps.budgetsS?.[which] ?? (which === "lint" ? LINT_BUDGET_S : GATE_CEILING_S);
  const source = deps.loadAverage ?? (() => loadavg()[0] ?? 0);
  // A failed read counts as no load: it must not stop the step.
  const read = () => {
    try {
      return source();
    } catch {
      return 0;
    }
  };
  const start = read();
  let sampled: number | null = null;
  const stop = deps.clock.timer(budgetS * 1000, () => {
    sampled = read();
  });
  return { stop, value: () => sampled, start };
}

/** The error of a command that a signal ended without a timeout; null when it ended some other way. */
function interruptedBy(which: "lint" | "test", out: RunOutput): VerifyError | null {
  if (out.timedOut || out.exitCode !== null || out.signal === null) return null;
  return {
    kind: "interrupted",
    detail: `the ${which} command was killed by ${out.signal}`,
    output: failureOutput(which, out),
  };
}

/**
 * The head, tree id and cleanliness of the worktree. `.devd/` (the tools' own files) is not
 * counted, nor the untracked test report that the repo config names. Each untracked file is
 * listed on its own, so a report in a new folder shows as its own path.
 */
export async function readTreeState(ctx: Ctx): Promise<TreeState | null> {
  if (ctx.deps.treeState !== undefined) return ctx.deps.treeState(ctx.root);
  const head = await git(ctx, ctx.root, ["rev-parse", "HEAD"]);
  const tree = await git(ctx, ctx.root, ["rev-parse", "HEAD^{tree}"]);
  const args = ["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude).devd"];
  const status = await git(ctx, ctx.root, args);
  if (!head.ok || !tree.ok || !status.ok) return null;
  const report = ctx.config.test_report;
  const clean = status.value
    .split("\n")
    .every((line) => line.trim() === "" || isReportLine(line, report));
  return { head: head.value, tree: tree.value, clean };
}

/** How the command would run now, for comparing with a stamp. */
function settingNow(ctx: Ctx, which: "lint" | "test", bunVersion: string): Setting {
  const argv = ctx.config[which] ?? [];
  const env = ctx.deps.env;
  return {
    argv_hash: argvHash(argv),
    env: stampEnv(env),
    command_timeout_ms: ctx.config.command_timeout_ms,
    test_jobs: which === "test" ? (ctx.jobs ?? null) : null,
    path: env.PATH ?? "",
    bun_options: env.BUN_OPTIONS ?? "",
    executable: Bun.which(argv[0] ?? "", { PATH: env.PATH ?? "" }) ?? "",
    bun_version: bunVersion,
  };
}

/** The version `bun --version` prints, or "" when it cannot be read. */
async function bunVersionOf(ctx: Ctx): Promise<string> {
  const res = await start(ctx, {
    cmd: "bun",
    args: ["--version"],
    purpose: "verify: the bun version",
    timeoutMs: ctx.deps.gitTimeoutMs ?? GIT_TIMEOUT_MS,
    cwd: ctx.root,
  });
  return res.ok && res.value.exitCode === 0 ? res.value.stdout.trim() : "";
}

/**
 * The result of reusing a passing pre-run of the command, or undefined when the command must
 * run. A stamp is reused only when it matches the tree and every setting of the run. Its stored
 * run goes through the same interruption and load checks as a live one.
 */
async function reuseStamp(
  ctx: Ctx,
  which: "lint" | "test",
): Promise<{ error: VerifyError | null } | undefined> {
  // Existing stamps do not identify the sandbox or its filtered subprocess environment.
  if (ctx.deps.execRepo !== undefined || ctx.deps.env[NO_STAMP_ENV] === "1") return undefined;
  // A pre-run made without these inputs says nothing about a run with them.
  if (inputsEnv(ctx).env !== undefined) return undefined;
  const stamp = readStamp(ctx.root, which);
  if (stamp === null) return undefined;
  const now = await readTreeState(ctx);
  if (now === null) return undefined;
  const bunVersion = await (ctx.deps.bunVersion ?? (() => bunVersionOf(ctx)))();
  if (mismatch(stamp, now, settingNow(ctx, which, bunVersion)) !== null) return undefined;
  const out = stamp.run;
  const stored: RunOutput = { pid: 0, truncated: false, durationMs: 0, ...out };
  const error =
    interruptedBy(which, stored) ??
    overBudgetOnLoad(
      which,
      out.sampled,
      stored,
      ctx.deps.cores ?? availableParallelism(),
      out.startSampled ?? null,
    );
  if (error !== null) return { error };
  if (out.exitCode !== 0 || out.timedOut) return undefined;
  if (which === "test") {
    mkdirSync(dirname(join(ctx.root, OVERRUN_FILE)), { recursive: true });
    writeFileSync(join(ctx.root, OVERRUN_FILE), out.overrun);
    writeFileSync(join(ctx.root, LOAD_FILE), out.load);
  }
  return { error: null };
}

/** The environment of the test command: its overrun, load and job variables. Old lines are removed. */
function testEnv(ctx: Ctx): Record<string, string> {
  // Only the test command may write overrun lines, and only this run's lines count.
  const file = join(ctx.root, OVERRUN_FILE);
  rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true });
  const loadFile = join(ctx.root, LOAD_FILE);
  rmSync(loadFile, { force: true });
  const admissionFile = join(ctx.root, ".devd", "gate-admission.tsv");
  rmSync(admissionFile, { force: true });
  if (ctx.admission !== undefined) ctx.admission.started = ctx.deps.clock.now();
  const { [JOBS_ENV]: _jobs, [FILE_JOBS_ENV]: fileJobs, ...rest } = ctx.deps.env;
  return {
    ...rest,
    ...ctx.deps.verifyInputs,
    [OVERRUN_ENV]: file,
    DEVD_TEST_ADMISSION_FILE: admissionFile,
    [LOAD_ENV]: loadFile,
    [PID_ENV]: String(process.pid),
    ...(ctx.jobs == null ? {} : { [JOBS_ENV]: String(ctx.jobs) }),
    ...(fileJobs === undefined || fileJobs === "" ? {} : { [FILE_JOBS_ENV]: fileJobs }),
  };
}

/** The names a card's verify input may never set: the shell, the loader and devd's own variables. */
export const VERIFY_INPUT_DENY = {
  names: ["PATH", "HOME", "SHELL", "NODE_OPTIONS"],
  prefixes: ["BUN_CONFIG_", "DEVD_", "LD_"],
  /** Keys of the trusted config. A card never sets them, in any letter case. */
  config: ["command", "threshold", "budget", "check"],
};

const VERIFY_INPUT_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * The `## Verify inputs` section of a card: one `NAME=value` line per input, in order. The
 * first line that breaks a rule is refused by its name. A card with no section has no inputs.
 */
export function parseVerifyInputs(
  description: string | undefined,
): Result<Record<string, string>, string> {
  const inputs: Record<string, string> = {};
  let inSection = false;
  for (const raw of (description ?? "").split("\n")) {
    // The value keeps its spaces: only the line terminator goes.
    const text = raw.replace(/\r$/, "");
    const line = text.trim();
    if (/^#+\s/.test(line)) {
      inSection = /^##\s+Verify inputs$/.test(line);
      continue;
    }
    if (!inSection || line === "" || line.startsWith("```")) continue;
    const eq = text.indexOf("=");
    const name = eq < 0 ? line : text.slice(0, eq).trim();
    const refused =
      eq < 0 ||
      !VERIFY_INPUT_NAME.test(name) ||
      name in inputs ||
      VERIFY_INPUT_DENY.names.some((n) => n === name) ||
      VERIFY_INPUT_DENY.prefixes.some((p) => name.startsWith(p)) ||
      VERIFY_INPUT_DENY.config.some((k) => k === name.toLowerCase());
    if (refused) return err(name);
    inputs[name] = text.slice(eq + 1);
  }
  return ok(inputs);
}

const FAILED_KIND: Record<"lint" | "test", "lint-failed" | "tests-failed"> = {
  lint: "lint-failed",
  test: "tests-failed",
};

/**
 * Runs the repo's stored recipes before a command: the check, the install when the check
 * fails, and the check again. A need that stays missing blocks the command and is named.
 */
async function needsBlock(
  ctx: Ctx,
  kind: "lint-failed" | "tests-failed",
): Promise<VerifyError | null> {
  const blocked = await ensureNeeds(
    ctx.deps.needs ?? storeNeeds(ctx.deps.store),
    repoKeyOf(ctx.root),
    shellRunner(ctx.root, {
      ...ctx.deps,
      exec:
        ctx.deps.execRepo === undefined
          ? undefined
          : (req, deps) =>
              (ctx.deps.execRepo ?? run)({ ...req, env: withoutGitBinding(ctx.deps.env) }, deps),
    }),
  );
  return blocked === null ? null : { kind, detail: blockedText(blocked), output: "" };
}

/** Runs the repo's lint or test command in the worktree. */
export async function repoCommand(ctx: Ctx, which: "lint" | "test"): Promise<VerifyError | null> {
  return (await repoCommandRun(ctx, which)).error;
}

/** `repoCommand`, and whether devd reused a stamp instead of starting the command. */
async function repoCommandRun(
  ctx: Ctx,
  which: "lint" | "test",
): Promise<{ error: VerifyError | null; reused: boolean }> {
  const argv = ctx.config[which];
  const kind = FAILED_KIND[which];
  if (argv === undefined) {
    return {
      error: { kind, detail: "the repo config has no test command", output: "" },
      reused: false,
    };
  }
  if (
    which === "test" &&
    (argv.includes("--systemd-only") ||
      (argv.includes("--without-systemd") && ctx.deps.snapshot?.requireFreshFull !== true))
  ) {
    return {
      error: {
        kind,
        detail: "the test partition requires the paired DevD full verification",
        output: "",
      },
      reused: false,
    };
  }
  const reused = await reuseStamp(ctx, which);
  if (reused !== undefined) return { error: reused.error, reused: true };
  const blocked = await needsBlock(ctx, kind);
  if (blocked !== null) return { error: blocked, reused: false };
  return { error: await runRepoCommand(ctx, which, argv), reused: false };
}

async function runRepoCommand(
  ctx: Ctx,
  which: "lint" | "test",
  argv: readonly [string, ...string[]],
): Promise<VerifyError | null> {
  const kind = FAILED_KIND[which];
  const [cmd, ...args] = argv;
  const env = which === "test" ? testEnv(ctx) : undefined;
  const sample = sampleAtBudget(ctx.deps, which);
  const res = await startLive(ctx, {
    cmd,
    args,
    ...(env === undefined ? {} : { env }),
    ...(which === "test" ? { abortGraceMs: 15_000 } : {}),
    purpose: `verify: the repo's ${which} command`,
    ...REPO_OUTPUT,
    timeoutMs: ctx.config.command_timeout_ms,
    ...timeoutGrace(ctx),
    cwd: ctx.root,
  });
  sample.stop();
  if (!res.ok) return { kind, detail: describeRunError(res.error), output: "" };
  const out = res.value;
  const interrupted = interruptedBy(which, out);
  if (interrupted !== null) return keepInterrupted(ctx, out, interrupted);
  const loaded = overBudgetOnLoad(
    which,
    sample.value(),
    out,
    ctx.deps.cores ?? availableParallelism(),
    sample.start,
  );
  if (loaded !== null) return loaded;
  if (out.timedOut) {
    return {
      kind,
      detail: timeoutDetail(ctx, `verify: the repo's ${which} command`),
      output: keptOutput(ctx, out, failureOutput(which, out)),
      ...pathField(ctx, out),
    };
  }
  if (which === "test" && out.exitCode === HOST_LOADED_EXIT) {
    return { kind: "host-loaded", output: tail(out), load: readLoad(join(ctx.root, LOAD_FILE)) };
  }
  if (out.exitCode !== 0) {
    const how =
      out.exitCode === null ? `was killed by ${out.signal}` : `exited with code ${out.exitCode}`;
    const output = keptOutput(ctx, out, failureOutput(which, out));
    return {
      kind,
      detail: `the ${which} command ${how}`,
      output,
      command: argv.join(" "),
      ...failingField(which === "test", out),
      ...pathField(ctx, out),
    };
  }
  return null;
}

/** Runs the repo's `build_only` command in the worktree, under `command_timeout_ms`. */
export async function buildCommand(
  ctx: Ctx,
  argv: readonly [string, ...string[]],
): Promise<VerifyError | null> {
  const [cmd, ...args] = argv;
  const kind = "tests-failed";
  const res = await startLive(ctx, {
    cmd,
    args,
    purpose: "verify: the repo's build command",
    ...REPO_OUTPUT,
    timeoutMs: ctx.config.command_timeout_ms,
    cwd: ctx.root,
  });
  if (!res.ok) return { kind, detail: describeRunError(res.error), output: "" };
  const out = res.value;
  if (out.timedOut) {
    return {
      kind,
      detail: timeoutDetail(ctx, "verify: the repo's build command"),
      output: keptOutput(ctx, out, tail(out)),
    };
  }
  if (out.exitCode !== 0) {
    const how =
      out.exitCode === null ? `was killed by ${out.signal}` : `exited with code ${out.exitCode}`;
    return { kind, detail: `the build command ${how}`, output: keptOutput(ctx, out, tail(out)) };
  }
  return null;
}

/**
 * Runs the fix check's command in `dir` and reads the report it wrote. Any report
 * already at the path is removed first, so only this run's report can count.
 */
export async function reportRun(
  ctx: Ctx,
  side: RunSide,
  dir: string,
  fix: FixCheck,
  ran?: { out: RunOutput | null },
): Promise<Result<JunitReport, VerifyError>> {
  const noProof = (subtype: NoProofSubtype, detail: string) =>
    err<VerifyError>({ kind: "no-proof", side, subtype, detail });
  const testReport = ctx.config.test_report ?? "";
  const reportPath = join(dir, testReport);
  rmSync(reportPath, { recursive: true, force: true });
  mkdirSync(dirname(reportPath), { recursive: true });
  const [cmd, ...args] = fix.command;
  const res = await startLive(ctx, {
    cmd,
    args,
    purpose: `verify: the fix check, ${SIDE_NAME[side]}`,
    ...REPO_OUTPUT,
    timeoutMs: ctx.config.command_timeout_ms,
    cwd: dir,
    ...inputsEnv(ctx),
  });
  if (!res.ok)
    return noProof(
      "runner-failure",
      "the fix-check command could not start; rerun the fix-check command locally on the indicated checkout to inspect details",
    );
  const out = res.value;
  if (ran) ran.out = out;
  // A command that ran and did not pass keeps all of its output; the refusal names the file.
  const ranNoProof = (subtype: NoProofSubtype, detail: string) =>
    noProof(subtype, out.exitCode === 0 ? detail : keptOutput(ctx, out, detail));
  // The timeout text is the whole detail: it names the cause, so no `all output:` line follows.
  if (res.value.timedOut)
    return noProof(
      "timeout",
      `${timeoutDetail(ctx, `verify: the fix check, ${SIDE_NAME[side]}`)}; rerun the fix-check command locally on the indicated checkout to inspect details`,
    );
  if (res.value.exitCode === null && res.value.signal !== null)
    return err<VerifyError>({
      kind: "interrupted",
      detail: `the fix-check command was killed by ${res.value.signal}`,
      output: keptOutput(ctx, out, ""),
    });
  if (res.value.exitCode === null)
    return ranNoProof(
      "no-exit-or-signal",
      "the command ended without an exit code or signal; rerun the fix-check command locally on the indicated checkout to inspect details",
    );
  if (!existsSync(reportPath) || !statSync(reportPath).isFile()) {
    return ranNoProof(
      "absent-report",
      `the command exited with code ${res.value.exitCode} and wrote no report at ${testReport}; rerun the fix-check command locally on the indicated checkout to inspect details`,
    );
  }
  const report = readJunit(readFileSync(reportPath, "utf8"));
  if (!report.ok)
    return ranNoProof(
      "invalid-report",
      "the generated report is invalid; rerun the fix-check command locally on the indicated checkout to inspect details",
    );
  if (side === "head" && res.value.exitCode !== 0)
    ctx.deps.notice(
      `verify: candidate fix-check command exited with code ${res.value.exitCode}; the proving test outcomes are evaluated separately\n`,
    );
  return ok(report.value);
}

/** The failing test ids and suite problems, one per line, after the count line. Empty when none. */
function namesOf(ids: readonly string[], problems: readonly string[]): string {
  const lines = [...ids.map((id) => `  ${id}`), ...problems.map((p) => `  ${p}`)];
  return lines.length === 0 ? "" : `\nunrelated base failures:\n${lines.join("\n")}`;
}

/** The stage report of a base run: every test with its outcomes, then the suite problems. */
function stageReport(report: JunitReport): string {
  const lines = [...report.tests].map(([id, outcomes]) => `${outcomes.join(",")}\t${id}`);
  return `${[...lines, ...report.problems.map((p) => `problem\t${p}`)].join("\n")}\n`;
}

/** Writes the base stage report of one run under the worktree's run record and returns its path. */
export function saveStageReport(root: string, tree: string, report: JunitReport): string {
  // Each run takes the first free number, so a rerun never replaces an earlier printed path.
  let n = 1;
  while (existsSync(join(root, baseReportFile(tree, n)))) n += 1;
  const file = join(root, baseReportFile(tree, n));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, stageReport(report));
  return file;
}

/**
 * The proving tests of a base report: the ids of the tests whose every run fails by
 * assertion. A test with a pass among its runs proves nothing. A crash
 * or an error in a test, or an error on a suite (a setup or import error), makes the run no
 * proof. A report where no test fails by assertion proves no fix.
 */
export function provingTests(report: JunitReport): Result<readonly string[], VerifyError> {
  const proving: string[] = [];
  const others: string[] = [];
  const crashedIds: string[] = [];
  for (const [id, outcomes] of report.tests) {
    if (outcomes.some((o) => o === "failure" || o === "error")) crashedIds.push(id);
    else if (outcomes.length > 0 && outcomes.every((o) => o === "assertion-failure"))
      proving.push(id);
    else others.push(id);
  }
  const crashed = crashedIds.length;
  if (crashed > 0 || report.problems.length > 0)
    return err({
      kind: "no-proof",
      side: "base",
      subtype: "unrelated-failure",
      detail: `the report has unrelated failures: ${crashed}; suite problems: ${report.problems.length}; rerun the fix-check command locally on the indicated checkout to inspect details${namesOf(crashedIds, report.problems)}`,
    });
  if (proving.length === 0) return err({ kind: "passes-on-base", ids: others });
  return ok(proving);
}

/** The head outcome of each proving test: `passed` only when every run of it passed. */
function headOutcomes(ids: readonly string[], report: JunitReport): Record<string, TestOutcome> {
  const out: Record<string, TestOutcome> = {};
  for (const id of ids) {
    const all = report.tests.get(id);
    // A proving test that the head report does not hold did not run.
    out[id] = all === undefined ? "skipped" : (all.find((o) => o !== "passed") ?? "passed");
  }
  return out;
}

/** The directory of this repository's base checkouts, inside its git directory. */
async function baseCheckoutsDir(ctx: Ctx): Promise<Result<string, VerifyError>> {
  const common = await gitOr(ctx, ctx.root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  return common.ok ? ok(join(common.value.trim(), "devd-verify")) : common;
}

/**
 * Removes the base checkouts of this repository whose owner process is gone, or that
 * name no owner. A checkout whose owner runs is never touched.
 */
async function removeStaleCheckouts(ctx: Ctx, dir: string): Promise<void> {
  const alive = ctx.deps.isAlive ?? processAlive;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  let removed = false;
  for (const name of names) {
    const stale = join(dir, name);
    let pid: number | null = null;
    try {
      const text = readFileSync(join(stale, "owner.pid"), "utf8").trim();
      pid = /^[1-9][0-9]*$/.test(text) ? Number(text) : null;
    } catch {
      pid = null;
    }
    if (pid !== null && alive(pid)) continue;
    await git(ctx, ctx.root, ["worktree", "remove", "--force", join(stale, "checkout")]);
    rmSync(stale, { recursive: true, force: true });
    removed = true;
  }
  if (removed) await git(ctx, ctx.root, ["worktree", "prune"]);
}

/**
 * Links the root's packages into a base checkout. The base commit may track its own
 * node_modules; then the checkout already holds one and it is left as it is.
 */
export function linkRootModules(modules: string, link: string): boolean {
  if (!existsSync(modules)) return false;
  if (lstatSync(link, { throwIfNoEntry: false }) !== undefined) return false;
  symlinkSync(modules, link);
  return true;
}

/**
 * Makes a temporary detached checkout of the base commit in the repository's git directory,
 * puts HEAD's version of each declared test file in it, and runs the fix check there. The
 * checkout and its worktree entry are removed afterwards, whatever happened.
 */
export async function baseRun(
  ctx: Ctx,
  keys: Keys,
  fix: FixCheck,
  ran?: { out: RunOutput | null },
): Promise<Result<JunitReport, VerifyError>> {
  const dir = await baseCheckoutsDir(ctx);
  if (!dir.ok) return dir;
  await removeStaleCheckouts(ctx, dir.value);
  // Keep trusted checkout preparation outside the repository commands’ writable mounts.
  const parent = ctx.deps.snapshot?.comparisonRoot;
  const env = parent === undefined ? ctx.deps.env : { ...ctx.deps.env, DEVD_HOME: parent };
  const scratch = devdTemp("verify-base", pidOwner(), { env });
  writeFileSync(join(scratch, "owner.pid"), `${process.pid}\n`);
  const checkout = join(scratch, "checkout");
  const link = join(checkout, "node_modules");
  let linked = false;
  try {
    const added = await gitOr(ctx, ctx.root, [
      "-c",
      "core.hooksPath=/dev/null",
      "worktree",
      "add",
      "--detach",
      checkout,
      keys.base,
    ]);
    if (!added.ok) return added;
    try {
      for (const file of fix.test_files) {
        const type = await git(ctx, ctx.root, ["cat-file", "-t", `${keys.head}:${file}`]);
        if (!type.ok || type.value !== "blob") {
          return err({
            kind: "no-proof",
            side: "base",
            subtype: "test-file-absent",
            detail: `${file} is not a file in HEAD; inspect the declared test files`,
          });
        }
      }
      const copied = await gitOr(ctx, checkout, ["checkout", keys.head, "--", ...fix.test_files]);
      if (!copied.ok) return copied;
      const modules = join(ctx.root, "node_modules");
      linked = linkRootModules(modules, link);
      return await reportRun(ctx, "base", checkout, fix, ran);
    } finally {
      // Remove the link first so no removal can reach the root's packages.
      if (linked && lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(link);
      await git(ctx, ctx.root, ["worktree", "remove", "--force", checkout]);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    await git(ctx, ctx.root, ["worktree", "prune"]);
  }
}

type Verdict = {
  readonly error: VerifyError | null;
  readonly base: Record<string, TestOutcome> | null;
  readonly head: Record<string, TestOutcome> | null;
  /** The steps of the full stage, as they ran. */
  readonly steps?: readonly StepRecord[];
  /** Stage 1 of a repo that is not build-only: which tests its targeted call chose. */
  readonly scope?: ScopeRecord;
  /** Stage 1: the test files its targeted call chose. */
  readonly targeted?: readonly string[];
};

function withBaseRecipe(error: VerifyError, keys: Keys, fix: FixCheck): VerifyError {
  if (error.kind !== "no-proof") return error;
  const files = displayIds(fix.test_files);
  const recipe = `To reproduce: create a temporary detached checkout of base ${keys.base}; copy the declared test files (${files}; complete file list in the check file) from candidate ${keys.head}; link the root node_modules if present; run the declared fix-check command there, then remove the checkout.`;
  return { ...error, detail: `${error.detail} ${recipe}` };
}

export async function fixVerdict(ctx: Ctx, keys: Keys, fix: FixCheck): Promise<Verdict> {
  const baseRan: { out: RunOutput | null } = { out: null };
  const headRan: { out: RunOutput | null } = { out: null };
  // The `all output:` line of a run whose command failed; empty when it passed or never ran.
  const kept = (ran: { out: RunOutput | null }) =>
    ran.out && ran.out.exitCode !== 0 ? keptOutput(ctx, ran.out, "") : "";
  const baseRes = await baseRun(ctx, keys, fix, baseRan);
  if (!baseRes.ok)
    return { error: withBaseRecipe(baseRes.error, keys, fix), base: null, head: null };
  const proving = provingTests(baseRes.value);
  if (!proving.ok) {
    let error = proving.error;
    if (error.kind === "no-proof" && error.subtype === "unrelated-failure") {
      const file = saveStageReport(ctx.root, keys.tree, baseRes.value);
      error = {
        ...error,
        detail: `${error.detail}\nstage report: ${file}\n${kept(baseRan)}`,
      };
    } else if (error.kind === "passes-on-base") {
      const saved = kept(baseRan);
      if (saved) error = { ...error, saved };
    }
    return { error: withBaseRecipe(error, keys, fix), base: null, head: null };
  }
  const base: Record<string, TestOutcome> = Object.fromEntries(
    proving.value.map((id) => [id, "assertion-failure"]),
  );
  const headRes = await reportRun(ctx, "head", ctx.root, fix, headRan);
  if (!headRes.ok) return { error: headRes.error, base, head: null };
  const head = headOutcomes(proving.value, headRes.value);
  const failing = Object.entries(head).filter(([, o]) => o !== "passed");
  const saved = failing.length > 0 ? kept(headRan) : "";
  const error: VerifyError | null =
    failing.length > 0
      ? {
          kind: "fails-on-head",
          outcomes: Object.fromEntries(failing),
          ...(saved ? { saved } : {}),
        }
      : null;
  return { error, base, head };
}

const STEP_NAME: Record<"targeted-failed" | "e2e-failed" | "lint-failed", string> = {
  "targeted-failed": "targeted test",
  "e2e-failed": "e2e",
  "lint-failed": "setup",
};

/** The environment of the e2e command: the run's own, with the flag that stops it reading a pass. */
function e2eEnv(ctx: Ctx): Record<string, string> {
  const { [OVERRUN_ENV]: _overrun, [LOAD_ENV]: _load, [PID_ENV]: _pid, ...env } = ctx.deps.env;
  return { ...env, ...ctx.deps.verifyInputs, [VERIFY_RUNNING_ENV]: "1" };
}

/** Runs one repo command (setup, the targeted tests or the e2e command) in the worktree. */
export async function stepCommand(
  ctx: Ctx,
  argv: readonly string[],
  kind: "targeted-failed" | "e2e-failed" | "lint-failed",
): Promise<VerifyError | null> {
  const [cmd = "", ...args] = argv;
  const what = STEP_NAME[kind];
  const res = await startLive(ctx, {
    cmd,
    args,
    purpose: `verify: the ${what} command`,
    ...REPO_OUTPUT,
    timeoutMs: ctx.config.command_timeout_ms,
    ...timeoutGrace(ctx),
    cwd: ctx.root,
    ...(kind === "targeted-failed" ? inputsEnv(ctx) : {}),
    ...(kind === "e2e-failed" ? { env: e2eEnv(ctx) } : {}),
  });
  if (!res.ok) return { kind, detail: describeRunError(res.error), output: "" };
  const out = res.value;
  if (out.timedOut) {
    return {
      kind,
      detail: timeoutDetail(ctx, `verify: the ${what} command`),
      output: keptOutput(ctx, out, tail(out)),
      ...pathField(ctx, out),
    };
  }
  if (out.exitCode !== 0) {
    const how =
      out.exitCode === null ? `was killed by ${out.signal}` : `exited with code ${out.exitCode}`;
    return {
      kind,
      detail: `the ${what} command ${how}`,
      output: keptOutput(ctx, out, tail(out)),
      ...failingField(kind === "targeted-failed", out),
      ...pathField(ctx, out),
    };
  }
  return null;
}

/** The seconds `affected_cmd` may run. */
const AFFECTED_TIMEOUT_MS = 120_000;

/** The files the card changed against its base, deleted and renamed paths included. */
async function changedAgainstBase(ctx: Ctx, keys: Keys): Promise<string[] | null> {
  const res = await git(ctx, ctx.root, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    keys.base,
    keys.head,
  ]);
  return res.ok ? res.value.split("\0").filter((f) => f !== "") : null;
}

/** Runs `affected_cmd` on the changed files: its stdout, or why the scope is unknown. */
async function runAffected(
  ctx: Ctx,
  template: string,
  changed: readonly string[],
): Promise<Result<string, string>> {
  const argv = renderTargetedCmd(template, changed);
  const [cmd = "", ...args] = argv.ok ? argv.value : [];
  const res = await startLive(ctx, {
    cmd,
    args,
    purpose: "verify: the affected tests command",
    ...REPO_OUTPUT,
    timeoutMs: AFFECTED_TIMEOUT_MS,
    cwd: ctx.root,
    ...inputsEnv(ctx),
  });
  const why = (code: string) => err(`selector-failed (${code})`);
  if (!res.ok) return why("cannot start");
  if (res.value.timedOut) return why("timed out");
  if (res.value.exitCode !== 0) return why(`exit ${res.value.exitCode ?? res.value.signal}`);
  return ok(res.value.stdout);
}

/** The scope of a run and the test files its one targeted call runs. */
type Selection = { readonly scope: ScopeRecord; readonly list: readonly string[] };

const NO_AFFECTED_CMD: ScopeRecord = { scope: "check", reason: "no-affected-cmd", line: null };

/** Stage 1 without `affected_cmd`: the check file's list, as before. */
function checkSelection(
  check: Check,
  tracked: readonly string[],
  config: RepoConfig,
): Result<Selection, VerifyError> {
  const scope = NO_AFFECTED_CMD;
  if (check.class !== "fix_check") return ok({ scope, list: [] });
  const list = checkTargeted(check, tracked, config);
  if (!list.ok) return err({ kind: "targeted-invalid", error: list.error });
  return ok({ scope, list: list.value });
}

/** What `affected_cmd` chose for the diff: the test files, or why the scope is unknown. */
async function affectedFor(
  ctx: Ctx,
  keys: Keys,
  template: string,
  tracked: ReadonlySet<string>,
): Promise<{ files: readonly string[]; changed: number; reason: string | null }> {
  const changed = await changedAgainstBase(ctx, keys);
  if (changed === null) return { files: [], changed: 0, reason: "changed-files-unknown" };
  const out = await runAffected(ctx, template, changed);
  if (!out.ok) return { files: [], changed: changed.length, reason: out.error };
  const globs = ctx.config.verify?.test_globs ?? [];
  const parsed = parseAffected(out.value, ctx.root, tracked, globs);
  return parsed.known
    ? { files: parsed.files, changed: changed.length, reason: null }
    : { files: [], changed: changed.length, reason: parsed.reason };
}

/** Stage 1 with `affected_cmd`: the tests the diff affects joined with the check file's own. */
async function affectedSelection(
  ctx: Ctx,
  keys: Keys,
  check: Check,
  tracked: readonly string[],
  template: string,
): Promise<Result<Selection, VerifyError>> {
  const own = [
    ...(check.targeted ?? []),
    ...(check.class === "fix_check" ? check.fix.test_files : []),
  ];
  const trackedSet = new Set(tracked);
  const matchers = (ctx.config.verify?.test_globs ?? []).map((g) => new Bun.Glob(g));
  const bad = own.find((p) => !trackedSet.has(p) || !matchers.some((m) => m.match(p)));
  if (bad !== undefined) {
    return err({ kind: "targeted-invalid", error: { kind: "unknown-targeted-test", path: bad } });
  }
  const found = await affectedFor(ctx, keys, template, trackedSet);
  if (found.reason !== null) {
    const line = `scope: check: ${found.reason}`;
    const scope: ScopeRecord = { scope: "check", reason: found.reason, line };
    return ok({ scope, list: [...new Set(own)].sort() });
  }
  const line = `scope: affected: ${found.files.length} test file(s) from ${found.changed} changed file(s)`;
  const list = [...new Set([...found.files, ...own])].sort();
  return ok({ scope: { scope: "affected", line }, list });
}

/** The one targeted call on `list`; no command runs when the list is empty. */
async function runTargeted(ctx: Ctx, list: readonly string[]): Promise<VerifyError | null> {
  if (list.length === 0) return null;
  const argv = renderTargetedCmd(ctx.config.verify?.targeted_cmd ?? "", list);
  if (!argv.ok) return { kind: "targeted-invalid", error: argv.error };
  return stepCommand(ctx, argv.value, "targeted-failed");
}

/**
 * Stage 1: lint, the affected tests when the repo declares how to find them, the targeted
 * tests, then the fix check. It never runs the full test command.
 */
async function staticVerdict(ctx: Ctx, keys: Keys, check: Check): Promise<Verdict> {
  const template = ctx.config.verify?.affected_cmd;
  // Without `affected_cmd` the scope is known before any step runs, so a failure carries it.
  const early = template === undefined ? { scope: NO_AFFECTED_CMD } : {};
  const lint = await repoCommand(ctx, "lint");
  if (lint !== null) return { error: lint, base: null, head: null, ...early };
  let tracked: string[] = [];
  if (template !== undefined || check.class === "fix_check") {
    const files = await gitOr(ctx, ctx.root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
    if (!files.ok) return { error: files.error, base: null, head: null, ...early };
    tracked = files.value.split("\0");
  }
  const chosen =
    template === undefined
      ? checkSelection(check, tracked, ctx.config)
      : await affectedSelection(ctx, keys, check, tracked, template);
  if (!chosen.ok) return { error: chosen.error, base: null, head: null, ...early };
  const { scope, list } = chosen.value;
  const stop = (error: VerifyError): Verdict => ({
    error,
    base: null,
    head: null,
    scope,
    targeted: list,
  });
  const targeted = await runTargeted(ctx, list);
  if (targeted !== null) return stop(targeted);
  if (check.class === "fix_check")
    return { ...(await fixVerdict(ctx, keys, check.fix)), scope, targeted: list };
  return { error: null, base: null, head: null, scope, targeted: list };
}

/** Stage 1 of a build-only repo: lint, then the build command. No tests, no fix check. */
async function buildVerdict(ctx: Ctx, build: readonly [string, ...string[]]): Promise<Verdict> {
  const none = { base: null, head: null };
  const lint = await repoCommand(ctx, "lint");
  if (lint !== null) return { error: lint, ...none };
  return { error: await buildCommand(ctx, build), ...none };
}

/** A failed full run's error with the failed test names of the report that run wrote. */
function withFailedTests(ctx: Ctx, error: VerifyError): VerifyError {
  const report = ctx.config.test_report;
  if ((error.kind !== "tests-failed" && error.kind !== "e2e-failed") || report === undefined)
    return error;
  try {
    const read = readJunit(readFileSync(join(ctx.root, report), "utf8"));
    const names = read.ok ? failedTestIds(read.value) : [];
    return names.length === 0 ? error : { ...error, failedTests: names };
  } catch {
    return error;
  }
}

/** Stage 2: the full test command, then the e2e command when the repo config sets one. */
export async function fullVerdict(ctx: Ctx): Promise<Verdict> {
  const none = { base: null, head: null };
  const skipped = (name: StepRecord["name"]): StepRecord => ({
    name,
    status: "skipped",
    duration_ms: 0,
  });
  // Stage 1 built the tree; a build-only repo has no tests to run here.
  if (ctx.config.build_only !== undefined) {
    return { error: null, ...none, steps: [skipped("test"), skipped("e2e")] };
  }
  const timed = async (
    name: StepRecord["name"],
    step: () => Promise<{ error: VerifyError | null; reused: boolean }>,
  ): Promise<{ error: VerifyError | null; record: StepRecord }> => {
    const at = ctx.deps.clock.now();
    const { error, reused } = await step();
    // A reused stamp started no command: devd skipped the step.
    const record: StepRecord = reused
      ? skipped(name)
      : { name, status: "ran", duration_ms: ctx.deps.clock.now() - at };
    return { error, record };
  };
  const e2e = ctx.config.verify?.e2e_cmd;
  // Only a report this run writes may name a failed test: an old one goes first.
  const clearReport = () => {
    const report = ctx.config.test_report;
    if (report !== undefined) rmSync(join(ctx.root, report), { recursive: true, force: true });
  };
  clearReport();
  const test = await timed("test", () => repoCommandRun(ctx, "test"));
  if (test.error !== null) {
    return { error: withFailedTests(ctx, test.error), ...none, steps: [test.record] };
  }
  if (e2e === undefined) return { error: null, ...none, steps: [test.record, skipped("e2e")] };
  const argv = e2e.split(/\s+/).filter((t) => t !== "");
  clearReport();
  const ran = await timed("e2e", async () => ({
    error: await stepCommand(ctx, argv, "e2e-failed"),
    reused: false,
  }));
  return {
    error: ran.error === null ? null : withFailedTests(ctx, ran.error),
    ...none,
    steps: [test.record, ran.record],
  };
}

/** True when HEAD, its tree and the tracked files are still what the run started from. */
async function unchanged(ctx: Ctx, keys: Keys): Promise<Result<boolean, VerifyError>> {
  const changed = await changedFiles(ctx);
  if (!changed.ok) return changed;
  const head = await gitOr(ctx, ctx.root, ["rev-parse", "HEAD", "HEAD^{tree}"]);
  if (!head.ok) return head;
  return ok(changed.value.length === 0 && head.value === `${keys.head}\n${keys.tree}`);
}

async function openCtx(
  deps: VerifyDeps,
  cwd: string,
  card: string,
): Promise<Result<Ctx, VerifyError>> {
  const root = await git({ deps }, cwd, ["rev-parse", "--show-toplevel"]);
  if (!root.ok) return err({ kind: "not-a-repo", detail: root.error });
  const common = await git({ deps }, cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const location = repoConfigLocation(root.value, common.ok ? common.value : "");
  const config = loadRepoConfig(location.path, root.value);
  if (!config.ok) {
    if (config.error.kind === "missing") {
      return err({
        kind: "repo-config",
        error: {
          kind: "unreadable",
          path: config.error.path,
          detail: `the file does not exist; owning clone: ${location.owner ?? "unavailable"}; attempted: ${location.attempted.join(", ")}`,
        },
      });
    }
    return err({ kind: "repo-config", error: config.error });
  }
  const jobs = resolveTestJobs(deps.env, config.value.verify?.test_jobs);
  if (!jobs.ok) return err({ kind: "invalid-setting", error: jobs.error });
  const fileJobs = resolveFileJobs(deps.env);
  if (!fileJobs.ok) return err({ kind: "invalid-setting", error: fileJobs.error });
  return ok({
    deps,
    root: root.value,
    card,
    config: config.value,
    jobs: jobs.value,
    gateId: deps.snapshot?.gateId ?? gateKey(),
    admission: { started: null },
  });
}

/**
 * Takes the machine's verify gate, waiting for it up to `waitMs`, a bounded contention wait.
 * The wait is not part of any command budget.
 */
async function takeGate(
  card: CardId,
  deps: VerifyDeps,
  gateId: string,
  waitMs: number,
  limitMs: number,
): Promise<Result<Lock, LockError>> {
  mkdirSync(deps.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(deps.lockDir, `verify-gate-${gateId}.lock`),
    {
      timeoutMs: waitMs,
      followHolder: { graceMs: GATE_GRACE_MS, capMs: GATE_WAIT_CAP_MS },
    },
    {
      clock: deps.clock,
      label: card,
      limitMs,
      onWait: (holder) => {
        const who = holder?.label ?? "another verify";
        const detail =
          holder === null
            ? ""
            : ` (pid ${holder.pid}, ${Math.round((deps.clock.now() - holder.acquiredAt) / 1000)}s)`;
        deps.notice(`devd verify: waiting for the gate held by ${who}${detail}\n`);
      },
    },
  );
  return lock;
}

type Gated = {
  readonly v: Verdict;
  readonly overruns: Overrun[];
  readonly load: GateLoad | null;
  readonly waitMs: number;
  readonly runMs: number;
};

/**
 * Runs the repo's setup command; the failing verdict, or null when it passed or none is
 * set. The spawn installed for an older tree; a sync or a commit may have changed the
 * lockfile since. It runs under the gate, so no other verify reads a half-written install.
 */
async function setupVerdict(ctx: Ctx): Promise<Verdict | null> {
  const setup = setupCommandOf(ctx.config, ctx.root);
  const error = setup === null ? null : await stepCommand(ctx, setup, "lint-failed");
  return error === null ? null : { error, base: null, head: null };
}

/**
 * Takes the machine's gate, runs the checks while holding it, and reads what they wrote.
 * `settle` runs before the gate is released, so a result is stored while no other verify
 * can read the one it replaces.
 */
async function runGated<T>(
  ctx: Ctx,
  card: CardId,
  stage: VerifyStage,
  judge: () => Promise<Verdict>,
  settle: (gated: Gated) => Promise<T>,
): Promise<Result<T, VerifyError>> {
  const { deps } = ctx;
  const gateId = ctx.gateId ?? gateKey("", ctx.root);
  // Full: test and optional e2e.
  const commandCount =
    stage === "static" ? STATIC_COMMANDS : ctx.config.verify?.e2e_cmd === undefined ? 1 : 2;
  const setupCount = setupCommandOf(ctx.config, ctx.root) === null ? 0 : 1;
  const limitMs = gateLimitMs((commandCount + setupCount) * ctx.config.command_timeout_ms);
  // A bounded contention wait: the hold limit of this repo's static stage, its longest stage.
  const waitMs = gateLimitMs((STATIC_COMMANDS + setupCount) * ctx.config.command_timeout_ms);
  const result = await timedGate(
    {
      clock: deps.clock,
      limitMs,
      acquire: () => takeGate(card, deps, gateId, waitMs, limitMs),
      notice: deps.notice,
      excludedMs: () =>
        admissionWaitMs(
          join(ctx.root, ".devd", "gate-admission.tsv"),
          ctx.admission?.started ?? null,
          deps.clock.now(),
        ),
      onTimeout: deps.onGateTimeout ?? (async () => {}),
    },
    async () => {
      deps.gateProbe?.held();
      const runStarted = deps.clock.now();
      rmSync(join(ctx.root, LOAD_FILE), { force: true });
      const v = (await setupVerdict(ctx)) ?? (await judge());
      const overruns = v.error === null ? readOverruns(join(ctx.root, OVERRUN_FILE)) : [];
      const load = readLoad(join(ctx.root, LOAD_FILE));
      const done = deps.clock.now();
      const admission = Math.max(
        Math.round(Number(load?.gate_wait_s ?? 0) * 1000),
        admissionWaitMs(
          join(ctx.root, ".devd", "gate-admission.tsv"),
          ctx.admission?.started ?? null,
          done,
        ),
      );
      const admitted = Number.isFinite(admission) && admission > 0 ? admission : 0;
      return {
        v,
        overruns,
        load,
        waitMs: 0,
        runMs: Math.max(0, done - runStarted - admitted),
        admitted,
      };
    },
    async (g, expired, waitMs) => {
      if (expired) {
        g.v = {
          error: { kind: "interrupted", detail: `gate holder exceeded ${limitMs} ms`, output: "" },
          base: null,
          head: null,
        };
      }
      deps.gateProbe?.done(waitMs + g.admitted, g.runMs);
      return settle({ ...g, waitMs: waitMs + g.admitted });
    },
  );
  if (!result.ok) {
    const e = result.error;
    if (e.kind !== "held") return err({ kind: "git-failed", detail: describeLockError(e) });
    return err({
      kind: "gate-busy",
      holderCard: e.holderLabel,
      holderPid: e.holderPid,
      heldMs: e.holderSinceMs === null ? null : deps.clock.now() - e.holderSinceMs,
      waitedMs: e.waitedMs,
    });
  }
  return ok(result.value);
}

/**
 * After a clean rebase, the steps the repo config lets this verify skip. Null when the
 * config skips nothing, so the default reads no extra git state. Any failure reading the
 * earlier result runs everything. Rewrites the `.verify-result` skip lines.
 */
async function carryPlan(ctx: Ctx, card: CardId, k: Keys): Promise<CarryPlan | null> {
  const file = join(ctx.root, VERIFY_RESULT_FILE);
  rmSync(file, { force: true });
  const cfg = ctx.config.verify?.after_clean_rebase;
  if (cfg === undefined || (cfg.review === "run" && cfg.tests === "run")) return null;
  // A card of several repos runs every step: its earlier review key is not known here.
  const member = await memberOf(ctx.deps, card, ctx.root, k);
  if (!member.ok || member.value.repoKey !== "") return null;
  const row = ctx.deps.store.latestVerificationBefore(card, k.base, "static");
  const prior = row === null ? null : VerifyResult.safeParse(row.result);
  let earlier: Parameters<typeof readCarryFacts>[1] = null;
  if (row !== null && prior?.success) {
    // No answer from HQ counts as no PASS here: the review then runs again.
    const reviewed = (await ctx.deps.reviewPassed?.(card, row.base_commit, row.tree_id)) === true;
    earlier = {
      base: row.base_commit,
      head: prior.data.head_commit,
      tree: row.tree_id,
      origin: prior.data.carry?.carried_from,
      passed: row.passed,
      reviewPassed: reviewed,
    };
  }
  const gitText = async (args: readonly string[], stdin?: string) =>
    stdin === undefined ? git(ctx, ctx.root, args) : gitStdin(ctx, args, stdin);
  const facts = await readCarryFacts(gitText, earlier, k, readCleanRebase(ctx.root));
  if (!facts.ok) return null;
  // A carry applies to the review only: the full run covers the exact merged tree.
  const plan = planAfterCleanRebase(cfg, facts.value);
  return { ...plan, tests: "run", skips: plan.skips.filter((l) => l.step !== "tests") };
}

/**
 * After a clean rebase, the line that lets the full stage carry its earlier PASS, or null.
 * Any failure reading the earlier results or git runs the full stage.
 */
async function fullCarry(ctx: Ctx, card: CardId, k: Keys): Promise<SkipLine | null> {
  if (
    ctx.deps.snapshot?.requireFreshFull === true ||
    ctx.config.test?.some((arg) => arg === "--systemd-only" || arg === "--without-systemd")
  )
    return null;
  // A card of several repos runs every step: its earlier keys are not known here.
  const member = await memberOf(ctx.deps, card, ctx.root, k);
  if (!member.ok || member.value.repoKey !== "") return null;
  const row = ctx.deps.store.latestVerificationBefore(card, k.base, "static");
  const prior = row === null ? null : VerifyResult.safeParse(row.result);
  if (row === null || !prior?.success) return null;
  const fullRow = ctx.deps.store.getVerification(card, row.base_commit, row.tree_id, "full", "");
  const fullResult = fullRow === null ? null : VerifyResult.safeParse(fullRow.result);
  const earlier = {
    base: row.base_commit,
    head: prior.data.head_commit,
    tree: row.tree_id,
    origin: fullResult?.success ? fullResult.data.carry?.carried_from : undefined,
    passed: row.passed,
    reviewPassed: false,
    fullPassed: fullRow?.passed === true,
  };
  const gitText = async (args: readonly string[], stdin?: string) =>
    stdin === undefined ? git(ctx, ctx.root, args) : gitStdin(ctx, args, stdin);
  const facts = await readCarryFacts(gitText, earlier, k, readCleanRebase(ctx.root));
  return facts.ok ? planFullCarry(facts.value) : null;
}

/** What `devd ship` wrote after its last clean rebase; null when there is none or it is unreadable. */
function readCleanRebase(root: string): CleanRebase | null {
  try {
    const parsed = CleanRebase.safeParse(
      JSON.parse(readFileSync(join(root, CLEAN_REBASE_FILE), "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The lines of the `.verify-result` file that name no skipped `full` step. */
function keptLines(file: string): string {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("skipped full:"))
      .map((l) => `${l}\n`)
      .join("");
  } catch {
    return "";
  }
}

/** The record for a verify that skipped a step, and the `.verify-result` lines for it. */
async function carryRecord(
  ctx: Ctx,
  plan: CarryPlan | null,
  k: Keys,
  passed: boolean,
): Promise<CarryRecord | null> {
  const first = plan?.skips[0];
  if (plan === null || first === undefined) return null;
  mkdirSync(join(ctx.root, ".devd"), { recursive: true });
  const file = join(ctx.root, VERIFY_RESULT_FILE);
  // The full stage adds its line to the lines stage 1 wrote, and replaces an older `full` line.
  const kept = plan.skips.some((l) => l.step === "full") ? keptLines(file) : "";
  writeFileSync(file, kept + skipLines(plan.skips));
  const id = await branchPatchId(
    (args, stdin) => (stdin === undefined ? git(ctx, ctx.root, args) : gitStdin(ctx, args, stdin)),
    k.base,
    k.head,
  );
  if (!passed || !id.ok || id.value === null) return null;
  return {
    carried_from: first.carriedFrom,
    head: k.head,
    patch_id: id.value,
    skipped: plan.skips.map((s) => s.step),
    lint_passed: true,
    fix_check_passed: true,
  };
}

/** The check file stage 1 runs on; null for stage 2, which reads none. */
function checkFor(input: VerifyInput, stage: VerifyStage): Result<CheckInput | null, VerifyError> {
  if (stage === "full") return ok(null);
  if (input.checkPath === undefined) return err({ kind: "no-check" });
  return readCheck(input.checkPath);
}

/** The check of `checkFor` with its fix-check command resolved against the repo config. */
function resolved(
  read: Result<CheckInput | null, VerifyError>,
  config: RepoConfig,
): Result<Check | null, VerifyError> {
  if (!read.ok) return read;
  return read.value === null ? ok(null) : resolveCheck(read.value, config);
}

/** What stage 2 needs first: the stage 1 PASS for the key, and a PASS review for it. */
async function fullPrerequisites(
  ctx: Ctx,
  card: CardId,
  k: Keys,
): Promise<Result<VerifyResult, VerifyError>> {
  const { deps } = ctx;
  const member = await memberOf(deps, card, ctx.root, k);
  if (!member.ok) return member;
  const { repoKey, review, peers } = member.value;
  const row = deps.store.getVerification(card, k.base, k.tree, "static", repoKey);
  const parsed = row === null || !row.passed ? null : VerifyResult.safeParse(row.result);
  if (parsed === null || !parsed.success) return err({ kind: "no-static-pass" });
  // The review key does not change when a repo's stage 1 is run again and fails.
  const unverified = peers.find(
    (p) => deps.store.getVerification(card, p.base, p.tree, "static", p.key)?.passed !== true,
  );
  if (unverified !== undefined) return err({ kind: "no-static-pass", repo: unverified.key });
  const asked = deps.reviewPassed;
  const reviewed = asked === undefined ? false : await asked(card, review.base, review.tree);
  // A failed read is not "no PASS": the PASS may be on HQ.
  if (typeof reviewed !== "boolean")
    return err({
      kind: "hq-failed",
      detail: `HQ did not say whether a PASS code review exists: ${reviewed.unknown}`,
      ...(reviewed.cause === undefined ? {} : { cause: reviewed.cause }),
    });
  return reviewed ? ok(parsed.data) : err({ kind: "no-review-pass" });
}

/** What a carried stage 1 needs: the earlier result and the line that allows the carry. */
type StaticCarry = {
  readonly prior: VerifyResult;
  readonly skip: SkipLine;
  readonly fromBase: string;
  readonly fromTree: string;
  readonly branchFiles: number;
  readonly baseFiles: number;
};

/**
 * After a clean rebase, whether a `--full` call may take the stage 1 PASS of the tree before
 * it. Null: run as today. A repo that is build-only, a card of several repos, a rebase that
 * `devd ship` did not make and an earlier result that cannot be read all give null.
 */
async function staticCarryPlan(
  ctx: Ctx,
  card: CardId,
  k: Keys,
  buildOnly: boolean,
): Promise<StaticCarry | null> {
  if (buildOnly) return null;
  const member = await memberOf(ctx.deps, card, ctx.root, k);
  if (!member.ok || member.value.repoKey !== "") return null;
  const row = ctx.deps.store.latestVerificationBefore(card, k.base, "static");
  const parsed = row === null ? null : VerifyResult.safeParse(row.result);
  if (row === null || !parsed?.success) return null;
  const prior = parsed.data;
  // An earlier result with no list of targeted tests cannot run them again.
  if (ctx.config.verify?.targeted_cmd !== undefined && prior.targeted_files === null) return null;
  if (prior.class === "fix_check" && prior.fix_check === null) return null;
  const earlier = {
    base: row.base_commit,
    head: prior.head_commit,
    tree: row.tree_id,
    // Only a carried result names an older head; a result that ran stage 1 is its own source.
    origin: prior.carry?.skipped.includes("static") ? prior.carry.carried_from : undefined,
    passed: row.passed,
    reviewPassed: false,
    fixCheckFiles: prior.fix_check?.test_files ?? [],
  };
  const gitText = async (args: readonly string[], stdin?: string) =>
    stdin === undefined ? git(ctx, ctx.root, args) : gitStdin(ctx, args, stdin);
  const facts = await readCarryFacts(gitText, earlier, k, readCleanRebase(ctx.root));
  if (!facts.ok) return null;
  const skip = planStaticCarry(facts.value);
  if (skip === null) return null;
  return {
    prior,
    skip,
    fromBase: row.base_commit,
    fromTree: row.tree_id,
    branchFiles: facts.value.branchFiles.length,
    baseFiles: facts.value.baseFiles.length,
  };
}

/** The check an earlier stage 1 result ran on, rebuilt from the result. */
function checkOfResult(prior: VerifyResult): Check {
  if (prior.class === "fix_check" && prior.fix_check !== null)
    return { class: "fix_check", fix: prior.fix_check, targeted: prior.targeted_files ?? [] };
  return { class: "no_behaviour", reason: prior.reason ?? "" };
}

/** The stored fix check on the head: the head outcomes of its proving tests, or why it failed. */
async function fixOnHead(
  ctx: Ctx,
  fix: FixCheck,
  prior: VerifyResult,
): Promise<Result<Record<string, TestOutcome>, VerifyError>> {
  const ids = Object.keys(prior.base_outcomes ?? {});
  const report = await reportRun(ctx, "head", ctx.root, fix, { out: null });
  if (!report.ok) return report;
  const head = headOutcomes(ids, report.value);
  const failing = Object.entries(head).filter(([, o]) => o !== "passed");
  if (ids.length > 0 && failing.length === 0) return ok(head);
  return err({ kind: "fails-on-head", outcomes: Object.fromEntries(failing) });
}

/**
 * The narrow commands of stage 1 on the rebased tree: lint, the affected and targeted tests,
 * and the stored fix check on the head. `step` names the command that failed. The fix check
 * does not run on the base again: the patch is the same, and its base outcomes stay.
 */
async function carriedVerdict(
  ctx: Ctx,
  keys: Keys,
  prior: VerifyResult,
): Promise<{ readonly v: Verdict; readonly step: string | null }> {
  const stop = (error: VerifyError, step: string) => ({
    v: { error, base: null, head: null } satisfies Verdict,
    step,
  });
  const lint = await repoCommand(ctx, "lint");
  if (lint !== null) return stop(lint, "lint");
  const check = checkOfResult(prior);
  const fix = check.class === "fix_check" ? check.fix : null;
  const template = ctx.config.verify?.affected_cmd;
  let tracked: string[] = [];
  if (template !== undefined || fix !== null) {
    const files = await gitOr(ctx, ctx.root, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
    if (!files.ok) return stop(files.error, "targeted tests");
    tracked = files.value.split("\0");
  }
  const chosen =
    template === undefined
      ? checkSelection(check, tracked, ctx.config)
      : await affectedSelection(ctx, keys, check, tracked, template);
  if (!chosen.ok)
    return stop(chosen.error, template === undefined ? "targeted tests" : "affected tests");
  const { scope, list } = chosen.value;
  const targeted = await runTargeted(ctx, list);
  if (targeted !== null) return stop(targeted, "targeted tests");
  const head = fix === null ? ok(null) : await fixOnHead(ctx, fix, prior);
  if (!head.ok) return stop(head.error, "fix check");
  return { v: { error: null, base: null, head: head.value, scope, targeted: list }, step: null };
}

type StaticStep =
  | { readonly kind: "none" }
  | { readonly kind: "failed" | "carried"; readonly note: string }
  | { readonly kind: "error"; readonly error: VerifyError };

/** What a `--full` call says about its stage 1 carry: the line to print, and the row it stored. */
type StaticNotes = {
  static?: string;
  carried?: { base: string; tree: string };
  /** Set once the repo config and tree are known, so a failed test step can be recorded. */
  record?: (error: VerifyError | null) => void;
  causeGate?: boolean;
};

/** `carryStaticForFull`, with its line kept for the caller to print. */
async function staticCarryStep(
  ctx: Ctx,
  card: CardId,
  k: Keys & { readonly repoKey: string },
  buildOnly: boolean,
  run: {
    readonly stage: VerifyStage;
    readonly attemptNo: number;
    readonly started: number;
    readonly notes: StaticNotes;
  },
): Promise<{ readonly error: VerifyError | null; readonly carried: boolean }> {
  const step = await carryStaticForFull(ctx, card, k, buildOnly, run);
  if (step.kind === "error") return { error: step.error, carried: false };
  if (step.kind !== "none") run.notes.static = step.note;
  if (step.kind === "carried") run.notes.carried = { base: k.base, tree: k.tree };
  return { error: null, carried: step.kind === "carried" };
}

const STATIC_CARRIED_EVENT = "verify.static-carried";

/**
 * A `--full` call whose key has no stage 1 row: after a clean rebase that changed none of the
 * card's files, runs the narrow commands on the rebased tree and, when they pass, stores the
 * earlier stage 1 result at this key. The full stage then runs on the same tree.
 */
async function carryStaticForFull(
  ctx: Ctx,
  card: CardId,
  k: Keys & { readonly repoKey: string },
  buildOnly: boolean,
  run: { readonly stage: VerifyStage; readonly attemptNo: number; readonly started: number },
): Promise<StaticStep> {
  const { deps } = ctx;
  if (run.stage !== "full") return { kind: "none" };
  if (deps.store.getVerification(card, k.base, k.tree, "static", k.repoKey) !== null)
    return { kind: "none" };
  const plan = await staticCarryPlan(ctx, card, k, buildOnly);
  if (plan === null) return { kind: "none" };
  const failedStep: { name: string | null } = { name: null };
  const gated = await runGated<StaticStep>(
    ctx,
    card,
    "static",
    async () => {
      const r = await carriedVerdict(ctx, k, plan.prior);
      failedStep.name = r.step;
      return r.v;
    },
    async (g) => {
      if (g.v.error !== null) {
        const note = `stage 1: no carry: ${failedStep.name ?? "a command"} failed on the rebased tree\n`;
        return { kind: "failed", note };
      }
      const still = await unchanged(ctx, k);
      if (!still.ok) return { kind: "error", error: still.error };
      if (!still.value) return { kind: "error", error: { kind: "tree-changed" } };
      const skips = [plan.skip];
      const carry = await carryRecord(
        ctx,
        { review: "run", tests: "run", lint: "run", fix_check: "run", skips },
        k,
        true,
      );
      if (carry === null) return { kind: "none" };
      const now = deps.clock.now();
      const result: VerifyResult = {
        ...plan.prior,
        base_commit: k.base,
        head_commit: k.head,
        tree_id: k.tree,
        passed: true,
        error_code: null,
        detail: null,
        head_outcomes: g.v.head ?? plan.prior.head_outcomes,
        attempt: run.attemptNo,
        gate_wait_ms: g.waitMs,
        run_ms: g.runMs,
        test_jobs: ctx.jobs == null ? "unset" : String(ctx.jobs),
        load: g.load,
        duration_ms: now - run.started,
        verified_at: now,
        carry,
        targeted_files: g.v.targeted === undefined ? plan.prior.targeted_files : [...g.v.targeted],
        steps: [],
      };
      deps.store.putVerification(
        {
          card_id: card,
          base_commit: k.base,
          tree_id: k.tree,
          passed: true,
          verified_at: now,
          result: VerifyResult.parse(result),
        },
        "static",
        k.repoKey,
      );
      await (deps.events ?? localSink(deps.store)).append(STATIC_CARRIED_EVENT, {
        card,
        from_base: plan.fromBase,
        from_tree: plan.fromTree,
        base: k.base,
        tree: k.tree,
        carried_from: carry.carried_from,
        branch_files: plan.branchFiles,
        base_files: plan.baseFiles,
      });
      const from = carry.carried_from.slice(0, 12);
      const note = `stage 1: carried from ${from} (clean rebase; ${plan.baseFiles} files changed on ${ctx.config.default_branch}, none of the card's ${plan.branchFiles})\n`;
      return { kind: "carried", note };
    },
  );
  return gated.ok ? gated.value : { kind: "error", error: gated.error };
}

type Timing = { readonly waitMs: number; readonly runMs: number; readonly load: GateLoad | null };

/**
 * The result to store. Stage 2 keeps the class, fix check and outcomes of the stage 1
 * result it follows; only the verdict and the timing are its own.
 */
function resultOf(
  input: VerifyInput,
  deps: VerifyDeps,
  ctx: Ctx,
  k: Keys,
  facts: {
    readonly check: Check | null;
    readonly earlier: VerifyResult | null;
    readonly v: Verdict;
    readonly carry: CarryRecord | null;
    readonly timing: Timing;
    readonly attemptNo: number;
    readonly started: number;
    readonly buildOnly: boolean;
  },
): VerifyResult {
  const { check, earlier, v, timing } = facts;
  return {
    card_id: input.card,
    base_commit: k.base,
    head_commit: k.head,
    tree_id: k.tree,
    passed: v.error === null,
    error_code: v.error?.kind ?? null,
    detail: v.error === null ? null : describeVerifyError(v.error),
    class: earlier?.class ?? (facts.buildOnly ? "build_only" : (check?.class ?? "no_behaviour")),
    reason: earlier?.reason ?? (check?.class === "no_behaviour" ? check.reason : null),
    fix_check: earlier?.fix_check ?? (check?.class === "fix_check" ? check.fix : null),
    base_outcomes: earlier?.base_outcomes ?? v.base,
    head_outcomes: earlier?.head_outcomes ?? v.head,
    attempt: facts.attemptNo,
    gate_wait_ms: timing.waitMs,
    run_ms: timing.runMs,
    test_jobs: ctx.jobs == null ? "unset" : String(ctx.jobs),
    load: timing.load,
    duration_ms: deps.clock.now() - facts.started,
    verified_at: deps.clock.now(),
    carry: facts.carry,
    targeted_files: earlier?.targeted_files ?? (v.targeted === undefined ? null : [...v.targeted]),
    failing_ids: failingOf(v.error),
    steps: [...(v.steps ?? [])],
  };
}

/** The error that ends a run before its result is stored: the tree changed during the run. */
async function changedTree(ctx: Ctx, keys: Keys): Promise<VerifyError | null> {
  const still = await unchanged(ctx, keys);
  if (!still.ok) return still.error;
  return still.value ? null : { kind: "tree-changed" };
}

/** The base check of a failed run: null when no check is made or none could be. */
async function baseAnswer(
  ctx: Ctx,
  base: string,
  error: VerifyError | null,
): Promise<BaseRedAnswer | null> {
  const check = ctx.deps.baseRed;
  if (check === undefined || error === null) return null;
  if (error.kind !== "tests-failed" && error.kind !== "targeted-failed") return null;
  if (error.failing === undefined || error.failing.length === 0) return null;
  try {
    return await check({
      root: ctx.root,
      config: ctx.config,
      base,
      failing: error.failing,
      evidence: error.outputPath ?? "",
    });
  } catch {
    return null;
  }
}

/**
 * With a base check seam: the named hold of a failed run whose every failing test file also
 * fails on the card's base. Null when the run is the card's own failure, wholly or in part,
 * or names no failing file, or the check could not be made.
 */
async function baseHold(
  ctx: Ctx,
  card: CardId,
  base: string,
  error: VerifyError | null,
  checkPath: string | undefined,
): Promise<VerifyError | null> {
  const answer = await baseAnswer(ctx, base, error);
  if (answer === null) return null;
  // The repair card of the red base exists to fix it: each failure of its run counts as its own.
  if (answer.repair !== undefined && answer.repair !== null && answer.repair === card) return null;
  // A failure that only an old base explains is held without an incident: the card rebases.
  if (answer.red.length === 0) {
    if (answer.stale.length === 0 || answer.own.length > 0) return null;
    return { kind: "main-red", detail: answer.text, checks: [...answer.stale] };
  }
  // One `verify.held` event names the card, the base and the incident, for `devd card show`.
  await (ctx.deps.events ?? localSink(ctx.deps.store)).append(HELD_EVENT, {
    card,
    base,
    repo: answer.repo,
    incident: answer.incident,
    checks: [...answer.red],
    // The check file of this run, so the release can run the same gate again.
    ...(checkPath === undefined ? {} : { check_path: checkPath }),
  });
  // A failure that is partly the card's own is recorded as before.
  if (answer.own.length > 0) return null;
  return { kind: "main-red", detail: answer.text, checks: [...answer.red] };
}

/** The keys of HEAD, after checking that the worktree has no uncommitted change. */
async function cleanKeys(ctx: Ctx, base?: string): Promise<Result<Keys, VerifyError>> {
  const changed = await changedFiles(ctx);
  if (!changed.ok) return changed;
  if (changed.value.length > 0) return err({ kind: "dirty-tree", files: changed.value });
  return keys(ctx, base);
}

/**
 * The clean keys, with their tree noted in `checked`. Refused for a fix check with no commit
 * between base and HEAD: the base run would hold the fix, which is known before any command runs.
 */
async function provableKeys(
  ctx: Ctx,
  card: CardId,
  check: Check | null,
  checked: { tree: string | null },
  base?: string,
): Promise<Result<Keys & { readonly repoKey: string }, VerifyError>> {
  const k = await cleanKeys(ctx, base);
  if (!k.ok) return k;
  checked.tree = k.value.tree;
  if (check?.class === "fix_check" && k.value.base === k.value.head)
    return err({ kind: "head-is-base", base: k.value.base });
  // The result of a card of several repos is stored under the key of this repo.
  const member = await memberOf(ctx.deps, card, ctx.root, k.value);
  return member.ok ? ok({ ...k.value, repoKey: member.value.repoKey }) : member;
}

/** Rebases a clean card onto the default branch before the gate; the refusal, if any. */
async function syncBeforeGate(ctx: Ctx, input: VerifyInput): Promise<VerifyError | null> {
  if (ctx.deps.syncDefault === undefined || input.base !== undefined) return null;
  // Only a clean worktree is rebased; a dirty one fails in `cleanKeys` as before.
  const dirty = await changedFiles(ctx);
  if (!dirty.ok || dirty.value.length > 0) return null;
  const synced = await ctx.deps.syncDefault(input.card, input.cwd);
  if (synced.ok) return null;
  const { code, detail } = synced.error;
  return code === "rebase-conflict"
    ? { kind: "rebase-conflict", detail }
    : { kind: "rebase-refused", code, detail };
}

/** Opens the context; with a sync step, syncs first and opens it again on the rebased tree. */
async function openSynced(deps: VerifyDeps, input: VerifyInput): Promise<Result<Ctx, VerifyError>> {
  const first = await openCtx(deps, input.cwd, input.card);
  if (!first.ok || deps.syncDefault === undefined) return first;
  const synced = await syncBeforeGate(first.value, input);
  if (synced !== null) return err(synced);
  // The rebase may change the repo config and the files the gate runs: read them again.
  return openCtx(deps, input.cwd, input.card);
}

/** The carry of a stage: stage 1 may skip the review; the full stage may carry its PASS. */
async function carryFor(
  ctx: Ctx,
  card: CardId,
  stage: VerifyStage,
  buildOnly: boolean,
  k: Keys,
  carriedStatic: boolean,
): Promise<{ plan: CarryPlan | null; fullSkip: SkipLine | null }> {
  if (stage === "static") return { plan: await carryPlan(ctx, card, k), fullSkip: null };
  // A stage 1 carried in this call stands in for no full PASS: the full stage runs.
  const fullSkip = buildOnly || carriedStatic ? null : await fullCarry(ctx, card, k);
  const plan: CarryPlan | null =
    fullSkip === null
      ? null
      : { review: "run", tests: "skip", lint: "run", fix_check: "run", skips: [fullSkip] };
  return { plan, fullSkip };
}

/** The events of a counted full-stage `tests-failed` end and of a recorded cause. */
export const FULL_FAILED_EVENT = "verify.full-failed";
export const CAUSE_EVENT = "verify.cause";

/** The text that names the file with all output of the failed run, or nothing. */
export function causePath(path: string | undefined): string {
  return path === undefined ? "" : `; all output: ${path}`;
}

/** The failure event the card is held by: no cause came after it. Null when none holds it. */
function heldBy(ctx: Ctx, card: CardId, tree: string) {
  const events = ctx.deps.store.cardEventsOfKind(card, FULL_FAILED_EVENT, CAUSE_EVENT);
  // Setting on: the card's newest event on any tree. Off: the newest on this tree only.
  const last = causeAfterAnyTestFailure(ctx.config)
    ? events.findLast(() => true)
    : events.findLast((e) => e.data.tree === tree);
  return last?.kind === FULL_FAILED_EVENT ? last : null;
}

/** The refusal of a card held by a failure with no cause after it, or null. */
function causeHold(ctx: Ctx, card: CardId, tree: string): VerifyError | null {
  const held = heldBy(ctx, card, tree);
  if (held === null) return null;
  if (!causeAfterAnyTestFailure(ctx.config)) return { kind: "cause-needed", tree };
  const { step, output_path: path } = held.data;
  return {
    kind: "cause-needed",
    tree,
    ...(typeof step === "string" ? { step } : {}),
    ...(typeof path === "string" ? { outputPath: path } : {}),
  };
}

/** The step kinds that ran tests: a failure in one of them holds the card until a cause. */
const TEST_FAILURES: readonly VerifyError["kind"][] = [
  "tests-failed",
  "targeted-failed",
  "e2e-failed",
  "push-hook-failed",
];

/**
 * Writes the failure event of a failed test step, with the setting on. A hook that did not
 * start has no output file and writes none (the hook's own text is never read).
 */
function recordFailure(ctx: Ctx, card: CardId, tree: string, error: VerifyError | null): void {
  if (error === null || !TEST_FAILURES.includes(error.kind)) return;
  if (!causeAfterAnyTestFailure(ctx.config)) return;
  // No output file: the command did not start (a run error, or a hook that could not be read).
  if (!("outputPath" in error)) return;
  ctx.deps.store.appendEvent(FULL_FAILED_EVENT, {
    card,
    tree,
    step: error.kind,
    output_path: "outputPath" in error ? (error.outputPath ?? null) : null,
  });
}

/** The prerequisites of a full run that starts: refused while a failed tree has no cause. */
async function fullStart(
  ctx: Ctx,
  card: CardId,
  k: Keys,
): Promise<Result<VerifyResult, VerifyError>> {
  const prerequisites = await fullPrerequisites(ctx, card, k);
  if (!prerequisites.ok) return prerequisites;
  const held = causeHold(ctx, card, k.tree);
  return held === null ? prerequisites : err(held);
}

/**
 * The stored full PASS of this tree for this repo, when a repeat full run may return it: the
 * card has no verify inputs, the run is not one that must be fresh, and the PASS ran every
 * step the config now has. Null: run as usual.
 */
function fullReuse(
  ctx: Ctx,
  card: CardId,
  k: Keys & { readonly repoKey: string },
): VerifyResult | null {
  if (inputsEnv(ctx).env !== undefined || ctx.deps.snapshot?.requireFreshFull === true) return null;
  const stored = ctx.deps.store.getVerification(card, k.base, k.tree, "full", k.repoKey);
  const row = stored?.passed === true ? VerifyResult.safeParse(stored.result) : null;
  if (row?.success !== true) return null;
  // A PASS made before the config set an e2e command did not run it: run the full stage again.
  const e2eRan = row.data.steps.some((st) => st.name === "e2e" && st.status === "ran");
  return ctx.config.verify?.e2e_cmd === undefined || e2eRan ? row.data : null;
}

/** What a full run starts from: its stage 1 row, and a stored full PASS it may return. */
async function fullEntry(
  ctx: Ctx,
  card: CardId,
  k: Keys & { readonly repoKey: string },
  stage: VerifyStage,
  carriedStatic: boolean,
): Promise<Result<{ earlier: VerifyResult | null; reused: VerifyResult | null }, VerifyError>> {
  if (stage !== "full") return ok({ earlier: null, reused: null });
  const start = await fullStart(ctx, card, k);
  if (!start.ok) return start;
  // A stage 1 carried in this call stands in for no stored full PASS: the full stage runs.
  return ok({ earlier: start.value, reused: carriedStatic ? null : fullReuse(ctx, card, k) });
}

/** The scope field of an outcome, from the verdict of stage 1. */
const scopeOf = (v: Verdict): { scope?: ScopeRecord } =>
  v.scope === undefined ? {} : { scope: v.scope };

async function attempt(
  input: VerifyInput,
  deps: VerifyDeps,
  attemptNo: number,
  started: number,
  checked: { tree: string | null },
): Promise<VerifyOutcome> {
  const notes: StaticNotes = {};
  const outcome = await attemptStages(input, deps, attemptNo, started, checked, notes);
  notes.record?.(outcome.error);
  return {
    ...outcome,
    ...(notes.causeGate === true && outcome.error?.kind === "tests-failed"
      ? { causeGate: true }
      : {}),
    ...(notes.static === undefined ? {} : { staticNote: notes.static }),
    ...(notes.carried === undefined ? {} : { carriedStatic: notes.carried }),
  };
}

function checkOrNone(read: ReturnType<typeof checkFor>, config: RepoConfig) {
  return config.build_only === undefined ? resolved(read, config) : ok(null);
}

function failedOutcome(error: VerifyError, gateLoad: GateLoad | null = null): VerifyOutcome {
  return { result: null, error, ...(gateLoad === null ? {} : { gateLoad }) };
}

/** With the setting on: the refusal of a held card, else arms the record of a failed test step. */
function armCauseGate(
  ctx: Ctx,
  card: CardId,
  tree: string,
  notes: StaticNotes,
): VerifyError | null {
  if (!causeAfterAnyTestFailure(ctx.config)) return null;
  const held = causeHold(ctx, card, tree);
  if (held !== null) return held;
  notes.causeGate = true;
  notes.record = (error) => recordFailure(ctx, card, tree, error);
  return null;
}

async function attemptStages(
  input: VerifyInput,
  deps: VerifyDeps,
  attemptNo: number,
  started: number,
  checked: { tree: string | null },
  notes: StaticNotes,
): Promise<VerifyOutcome> {
  const failed = failedOutcome;
  const stage: VerifyStage = input.stage ?? "static";
  const read = checkFor(input, stage);
  const ctx = await openSynced(deps, input);
  if (!ctx.ok) return failed(read.ok ? ctx.error : read.error);
  // A build-only repo needs no check file: stage 1 builds, and stage 2 has no tests to run.
  const build = ctx.value.config.build_only;
  const check = checkOrNone(read, ctx.value.config);
  if (!check.ok) return failed(check.error);
  const k = await provableKeys(ctx.value, input.card, check.value, checked, input.base);
  if (!k.ok) return failed(k.error);
  const held = armCauseGate(ctx.value, input.card, k.value.tree, notes);
  if (held !== null) return failed(held);

  // A full call with no stage 1 row for this key may take the one of the tree before a clean
  // rebase. The full stage then runs: no stored or carried full PASS stands in for it.
  const step = await staticCarryStep(ctx.value, input.card, k.value, build !== undefined, {
    stage,
    attemptNo,
    started,
    notes,
  });
  if (step.error !== null) return failed(step.error);
  const carriedStatic = step.carried;
  const entry = await fullEntry(ctx.value, input.card, k.value, stage, carriedStatic);
  if (!entry.ok) return failed(entry.error);
  const { earlier, reused } = entry.value;
  if (reused !== null) return { result: reused, error: null, stage, fullReused: true };

  const { plan, fullSkip } = await carryFor(
    ctx.value,
    input.card,
    stage,
    build !== undefined,
    k.value,
    carriedStatic,
  );
  const judge = async (): Promise<Verdict> => {
    if (build !== undefined && stage === "static") return buildVerdict(ctx.value, build);
    if (check.value !== null) return staticVerdict(ctx.value, k.value, check.value);
    // The gate may have been held by a stage 1 run that replaced the PASS: read it again.
    const again = await fullPrerequisites(ctx.value, input.card, k.value);
    return again.ok ? fullVerdict(ctx.value) : { error: again.error, base: null, head: null };
  };
  let overruns: Overrun[] = [];
  const settle = async (g: Gated): Promise<VerifyOutcome> => {
    overruns = g.overruns;
    const kind = g.v.error?.kind;
    if (kind === "no-static-pass" || kind === "no-review-pass" || kind === "hq-failed") {
      return failed(g.v.error, g.load);
    }
    const stopped = await changedTree(ctx.value, k.value);
    if (stopped !== null) return failed(stopped, g.load);
    // Another repo of the card may have changed while the commands ran: read once more.
    const held = earlier === null ? null : await fullPrerequisites(ctx.value, input.card, k.value);
    if (held !== null && !held.ok) return failed(held.error, g.load);
    const carry =
      (fullSkip === null ? earlier?.carry : null) ??
      (await carryRecord(ctx.value, plan, k.value, g.v.error === null));
    const result = resultOf(input, deps, ctx.value, k.value, {
      check: check.value,
      earlier,
      v: g.v,
      carry,
      timing: { waitMs: g.waitMs, runMs: g.runMs, load: g.load },
      attemptNo,
      started,
      buildOnly: build !== undefined,
    });
    deps.store.putVerification(
      {
        card_id: input.card,
        base_commit: result.base_commit,
        tree_id: result.tree_id,
        passed: result.passed,
        verified_at: result.verified_at,
        result: VerifyResult.parse(result),
      },
      stage,
      k.value.repoKey,
    );
    // The failed run is stored with its failing ids; a failure of the base alone is a hold.
    const hold = await baseHold(ctx.value, input.card, k.value.base, g.v.error, input.checkPath);
    return {
      result,
      error: hold ?? g.v.error,
      gateLoad: g.load,
      stage,
      ...scopeOf(g.v),
    };
  };
  // A carried full PASS starts no command, so it takes no gate.
  const none: Gated = {
    v: {
      error: null,
      base: null,
      head: null,
      steps: [
        { name: "test", status: "skipped", duration_ms: 0 },
        { name: "e2e", status: "skipped", duration_ms: 0 },
      ],
    },
    overruns: [],
    load: null,
    waitMs: 0,
    runMs: 0,
  };
  const gated =
    fullSkip === null
      ? await runGated(ctx.value, input.card, stage, judge, settle)
      : ok(await settle(none));
  if (!gated.ok) return failed(gated.error);
  const outcome = gated.value;
  if (outcome.result === null || outcome.error !== null) return outcome;
  if (stage === "full") noticeOverruns(deps, overruns);
  return {
    ...outcome,
    missing: await missingBeforeShip(ctx.value, input.card, k.value, stage),
  };
}

/** What a ship still needs after a PASS of `stage`, as the commands that supply it. */
async function missingBeforeShip(
  ctx: Ctx,
  card: CardId,
  k: Keys,
  stage: VerifyStage,
): Promise<string[]> {
  const { deps } = ctx;
  const member = await memberOf(deps, card, ctx.root, k);
  // The card's repos cannot be read now: a ship reads them again and says why.
  if (!member.ok) return ["devd review"];
  const { repoKey, review } = member.value;
  const missing: string[] = [];
  if ((await deps.reviewPassed?.(card, review.base, review.tree)) !== true)
    missing.push("devd review");
  const full = deps.store.getVerification(card, k.base, k.tree, "full", repoKey);
  if (stage === "static" && full?.passed !== true) missing.push("devd verify --full");
  return missing;
}

/** After a passing verify: one notice line when the test command reported an overrun. */
function noticeOverruns(deps: VerifyDeps, overruns: readonly Overrun[]): void {
  if (overruns.length === 0) return;
  const clauses = overruns.map((o) => `${o.name} took ${o.seconds} s, target ${o.budget} s`);
  deps.notice(`devd verify: tests over target: ${clauses.join("; ")}\n`);
}

const ATTEMPT_EVENT = "verify.attempt";
/** The event of a verify held by a red base. */
export const HELD_EVENT = "verify.held";

type VerifyLogFields = {
  readonly card: string;
  readonly attempt: number;
  readonly outcome: "passed" | "failed" | "inconclusive";
  readonly duration_ms: number;
  readonly error_code: string | null;
  readonly gate_s: number | null;
  readonly slowest: { file: string; seconds: number }[];
  /** The tree id of the checked HEAD; null when git did not give one. */
  readonly tree: string | null;
  /** The stage the call ran: the stage of the verifications row a settled call stores. */
  readonly stage: VerifyStage;
  /** The side and subtype of a no-proof error, as `side:subtype`; null for every other end. */
  readonly no_proof: string | null;
  /**
   * The proving test ids whose head outcome is `passed`, from the result the call stores.
   * Absent when the call stored no result or has more than `HEAD_PASSED_MAX` such ids.
   */
  readonly head_passed?: string[];
  /** The machine that ran the verify. Absent in an event written before this field. */
  readonly machine?: string;
  /** The machine type; absent when unknown. */
  readonly machine_type?: string;
  readonly cpus?: number;
  /** The 1-minute load when the verify started. */
  readonly load_start?: number;
  /** The highest 1-minute load seen while the verify ran. */
  readonly load_peak?: number;
  /** The time spent at the gate; 0 when the run ended before it. */
  readonly gate_wait_ms: number;
  /** The time the checks ran while the gate was held; null when the run ended before it. */
  readonly run_ms: number | null;
  /** The names, never the values, of the card's verify inputs. Absent when it has none. */
  readonly inputs?: string[];
  /** Stage 1 of a repo that is not build-only: how it chose its tests. */
  readonly scope?: "affected" | "check";
  /** Why the scope is `check`: `no-affected-cmd`, or the reason the diff's tests are unknown. */
  readonly scope_reason?: string;
  /** True when a full run found a stored PASS for the tree and ran no command. */
  readonly full_reused?: boolean;
  /** The names of the tests a failed full run's report lists as failed, at most 50. */
  readonly failed_tests?: string[];
};

/** How often the 1-minute load is sampled while a verify runs. */
export const LOAD_SAMPLE_MS = 10_000;

/** Reads the 1-minute load at start and every `LOAD_SAMPLE_MS` until `stop`. */
function sampleLoad(deps: VerifyDeps) {
  const source = deps.loadAverage ?? (() => loadavg()[0] ?? 0);
  const read = (): number | null => {
    try {
      const v = source();
      return Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  };
  const first = read();
  let peak = first;
  let cancel: () => void = () => {};
  let stopped = false;
  const sample = () => {
    if (stopped) return;
    const v = read();
    if (v !== null && (peak === null || v > peak)) peak = v;
    cancel = deps.clock.timer(LOAD_SAMPLE_MS, sample);
  };
  cancel = deps.clock.timer(LOAD_SAMPLE_MS, sample);
  return {
    stop: () => {
      stopped = true;
      cancel();
      return first === null || peak === null ? {} : { load_start: first, load_peak: peak };
    },
  };
}

/** The machine fields of the attempt event; the type is best effort and never fails a verify. */
async function machineFields(deps: VerifyDeps) {
  let type: string | null = null;
  try {
    type = (await deps.machineType?.()) ?? null;
  } catch {}
  return {
    machine: deps.machineName ?? hostname(),
    ...(type === null || type === "" ? {} : { machine_type: type }),
    cpus: deps.cores ?? availableParallelism(),
  };
}

/** The most proving test ids a `verify.attempt` event names. */
const HEAD_PASSED_MAX = 200;

/** The `head_passed` field of a call's event: absent without a result or above the cap. */
function headPassedOf(result: VerifyResult | null): { head_passed?: string[] } {
  if (result === null) return {};
  const ids = Object.entries(result.head_outcomes ?? {})
    .filter(([, outcome]) => outcome === "passed")
    .map(([id]) => id)
    .sort();
  return ids.length > HEAD_PASSED_MAX ? {} : { head_passed: ids };
}

/** The `failed_tests` field of a failed full run's event; none when the run named no test. */
function failedTestsField(error: VerifyError | null): { failed_tests?: string[] } {
  if (error?.kind !== "tests-failed" && error?.kind !== "e2e-failed") return {};
  return error.failedTests === undefined ? {} : { failed_tests: [...error.failedTests] };
}

/** The tree id of HEAD in the verified worktree; null when git does not give one. */
async function headTree(deps: VerifyDeps, cwd: string): Promise<string | null> {
  const tree = await git({ deps }, cwd, ["rev-parse", "HEAD^{tree}"]);
  return tree.ok && tree.value !== "" ? tree.value : null;
}

function gateSecondsOf(load: GateLoad | null | undefined): number | null {
  const run = load?.run_s;
  return run !== undefined && /^[0-9]+(\.[0-9]+)?$/.test(run) ? Number(run) : null;
}

/** The code a verify error is recorded and printed under; a refused rebase keeps ship's code. */
export function errorCodeOf(error: VerifyError): string {
  return error.kind === "rebase-refused" ? error.code : error.kind;
}

function noProofOf(error: VerifyError | null): string | null {
  return error?.kind === "no-proof" ? `${error.side}:${error.subtype ?? "unknown"}` : null;
}

function outcomeOf(error: VerifyError | null): VerifyLogFields["outcome"] {
  if (error === null) return "passed";
  return error.kind === "host-loaded" || error.kind === "load" ? "inconclusive" : "failed";
}

/** One attempt with the card's verify inputs in the environment of the repo commands. */
async function attemptWithInputs(
  input: VerifyInput,
  deps: VerifyDeps,
  parsed: Result<Record<string, string>, string>,
  attemptNo: number,
  started: number,
  checked: { tree: string | null },
): Promise<VerifyOutcome> {
  if (!parsed.ok) return { result: null, error: { kind: "verify-input", name: parsed.error } };
  const names = Object.keys(parsed.value);
  if (names.length === 0) return attempt(input, deps, attemptNo, started, checked);
  const withInputs = { ...deps, verifyInputs: parsed.value };
  return { ...(await attempt(input, withInputs, attemptNo, started, checked)), inputs: names };
}

/** The scope fields of the attempt event; none when stage 1 did not choose its tests. */
function scopeFields(scope: ScopeRecord | undefined): {
  scope?: "affected" | "check";
  scope_reason?: string;
} {
  if (scope === undefined) return {};
  return {
    scope: scope.scope,
    ...(scope.reason === undefined ? {} : { scope_reason: scope.reason }),
  };
}

/**
 * `devd verify`: runs the repo's lint and test commands, then the declared check, on a
 * clean worktree, and stores the result by card, base commit and HEAD's tree. Every
 * call is counted as an attempt for the card and logged with its outcome.
 */
export async function verifyCard(input: VerifyInput, deps: VerifyDeps): Promise<VerifyOutcome> {
  const started = deps.clock.now();
  // The load is read from the moment the gate is taken: the wait is not a run.
  const timing: {
    sampler: ReturnType<typeof sampleLoad> | null;
    waitMs: number;
    runMs: number | null;
  } = { sampler: null, waitMs: 0, runMs: null };
  const run: VerifyDeps = {
    ...deps,
    gateProbe: {
      held: () => {
        timing.sampler ??= sampleLoad(deps);
      },
      done: (waitMs, runMs) => {
        timing.waitMs = waitMs;
        timing.runMs = runMs;
      },
    },
  };
  const attemptNo = deps.store.countCardEvents(ATTEMPT_EVENT, input.card) + 1;
  // The tree HEAD has before the checks; the keys of the attempt replace it once they are read.
  // A refused input runs no command, not even git.
  const parsed = parseVerifyInputs(deps.store.latestCardText(input.card)?.description);
  const names = parsed.ok ? Object.keys(parsed.value) : [];
  const checked = { tree: parsed.ok ? await headTree(deps, input.cwd) : null };
  // Best effort: marker I/O never changes the outcome of a verify.
  try {
    writeMarker(deps.lockDir, input.card, process.pid, started);
  } catch {}
  let outcome: VerifyOutcome;
  let loads: { load_start?: number; load_peak?: number } = {};
  try {
    outcome = await attemptWithInputs(input, run, parsed, attemptNo, started, checked);
  } finally {
    loads = timing.sampler?.stop() ?? {};
    try {
      removeMarker(deps.lockDir, input.card);
    } catch {}
  }
  const machine = await machineFields(deps);
  const record: VerifyLogFields = {
    card: input.card,
    attempt: attemptNo,
    outcome: outcomeOf(outcome.error),
    duration_ms: deps.clock.now() - started,
    error_code: outcome.error === null ? null : errorCodeOf(outcome.error),
    gate_s: gateSecondsOf(outcome.gateLoad),
    slowest: slowestOf(outcome.gateLoad ?? null),
    tree: checked.tree,
    stage: input.stage ?? "static",
    no_proof: noProofOf(outcome.error),
    ...headPassedOf(outcome.result),
    ...(names.length === 0 ? {} : { inputs: names }),
    ...scopeFields(outcome.scope),
    ...(outcome.fullReused === true ? { full_reused: true } : {}),
    ...failedTestsField(outcome.error),
    ...machine,
    ...loads,
    gate_wait_ms: timing.waitMs,
    run_ms: timing.runMs,
  };
  // A hold is not an attempt: it adds no attempt event, no log line and no count to the card.
  if (outcome.error?.kind === "main-red") return outcome;
  await (deps.events ?? localSink(deps.store)).append(ATTEMPT_EVENT, record);
  const {
    gate_s: _gate,
    slowest: _slowest,
    tree: _tree,
    stage: _stage,
    no_proof: _noProof,
    head_passed: _headPassed,
    machine: _machine,
    machine_type: _machineType,
    cpus: _cpus,
    load_start: _loadStart,
    load_peak: _loadPeak,
    scope: _scope,
    scope_reason: _scopeReason,
    full_reused: _fullReused,
    failed_tests: _failedTests,
    gate_wait_ms: _gateWait,
    run_ms: _runMs,
    ...logged
  } = record;
  deps.logger.log({ kind: "verify", ...logged });
  return outcome;
}

/** The answer of `hasFullPass`: a PASS for the head tree, its own or carried, or the reason there is none. */
export type HasPass =
  | { readonly pass: true; readonly text: string }
  | {
      readonly pass: false;
      readonly text: string;
    };

/**
 * Whether a full verify PASS holds for the head tree of the card's worktree at `cwd`: a stored
 * one, or one `planFullCarry` carries over a clean rebase. It reads the store and runs git
 * reads only: it writes nothing and takes no gate lock. With `commit`, it answers for the tree
 * of that commit instead of HEAD.
 */
export async function hasFullPass(
  deps: VerifyDeps,
  card: CardId,
  cwd: string,
  commit?: string,
): Promise<HasPass> {
  const no = (text: string): HasPass => ({ pass: false, text });
  if (deps.env[VERIFY_RUNNING_ENV] === "1")
    return no("a verify is running this step: it never reads an earlier pass");
  const ctx = await openCtx(deps, cwd, card);
  if (!ctx.ok) return no(`cannot read the repo: ${describeVerifyError(ctx.error)}`);
  const k = await keys(ctx.value, undefined, commit);
  if (!k.ok) return no(`cannot read the head: ${describeVerifyError(k.error)}`);
  const member = await memberOf(deps, card, ctx.value.root, k.value);
  if (!member.ok) return no(describeVerifyError(member.error));
  const row = deps.store.getVerification(
    card,
    k.value.base,
    k.value.tree,
    "full",
    member.value.repoKey,
  );
  if (row !== null) {
    if (!row.passed) return no(`the full verify of tree ${k.value.tree} failed`);
    const stored = VerifyResult.safeParse(row.result);
    const from = stored.success ? stored.data.carry?.carried_from : undefined;
    return from === undefined
      ? { pass: true, text: "pass: own" }
      : { pass: true, text: `pass: carried from ${from}` };
  }
  const line = await fullCarry(ctx.value, card, k.value);
  if (line !== null) return { pass: true, text: `pass: carried from ${line.carriedFrom}` };
  return no(`no full verify PASS for tree ${k.value.tree} on base ${k.value.base}`);
}
