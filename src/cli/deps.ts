import { z } from "zod";
import { type Clock, systemClock } from "../core/clock.ts";
import type { Connection, GateConfig, ReviewTool } from "../core/config.ts";
import { type Logger, MemoryLogger } from "../core/log.ts";
import type { ProviderHolds } from "../core/provider-hold.ts";
import { err, ok, type Result } from "../core/result.ts";
import type {
  RunDeps,
  RunError,
  RunOutput,
  RunRequest,
  runSync,
  spawnDetached,
} from "../core/run.ts";
import type { SlotPorts } from "../core/slot-ports.ts";
import type { Store } from "../core/store.ts";
import { cliVersionReader } from "../gates/review/cli-version.ts";
import { codexReviewer } from "../gates/review/codex.ts";
import type { ReviewDeps } from "../gates/review/gate.ts";
import type { ReviewerFactory } from "../gates/review/reviewer.ts";
import type { VerifyResults } from "../gates/review/verify-results.ts";
import { storedVerifyResults } from "../gates/review/verify-results.ts";
import type { ProviderFactory } from "../machines/provider.ts";
import type { PassCloud } from "../machines/types.ts";
import type { HttpGet } from "../pmv/web-version.ts";
import type { PassReads } from "../remote/pass-reads.ts";
import type { Transport } from "../remote/transport.ts";
import type { SandboxProgram } from "../sessions/claude/sandbox.ts";
import type { LifecycleDeps } from "../sessions/lifecycle.ts";
import type { MachineProbe, Tool } from "../sessions/machine.ts";
import type { SessionRunnerFactory } from "../sessions/runner.ts";
import type { GroomSeams } from "../tick/groom-state.ts";
import type { GroomUnits } from "../tick/groom-unit.ts";
import type { TickCtx } from "../tick/pass.ts";
import type { RetroReviewFn } from "../tick/retro-types.ts";
import type { TickTestSeams } from "../tick/types.ts";
import { trackerByKind } from "../trackers/file.ts";
import { linearTrackerLogging, type RawSend } from "../trackers/linear.ts";
import { type EventSink, scopedFactory } from "../trackers/scope.ts";
import type { TrackerFactory } from "../trackers/tracker.ts";
import type { CodeHostFactory } from "../vcs/code-host.ts";
import type { GitRunnerFactory } from "../vcs/git.ts";
import { gitRunner } from "../vcs/git.ts";
import { githubHost } from "../vcs/github.ts";
import type { verifyCard } from "../verify/verify.ts";
import { type HqAhead, newHqAhead } from "./hq-ahead.ts";
import type { HqOps } from "./hq-ops.ts";
import type { MemoryGuardIo } from "./memory-guard.ts";

/** A tool `devd init` checks. */
export type InitTool = "tmux" | "bun" | "strace" | Tool;

/** What `devd init` needs from the machine. Tests pass a fake, so no real tool is run. */
export type InitRunner = {
  readonly os: "linux" | "darwin";
  /** Whether the tool is on PATH. */
  readonly has: (tool: InitTool | SandboxProgram | "apt-get" | "dnf") => boolean;
  /** Runs `claude auth status`; true only when it exits 0. */
  readonly claudeLoggedIn: () => Promise<boolean>;
  /** Runs one command (gh or git) to the end; `code` is null when it did not start. */
  readonly run: (
    argv: readonly string[],
  ) => Promise<{ code: number | null; stdout: string; stderr?: string }>;
};

/** What `devd init` needs to ask for and check a tracker key. Tests pass fakes: no live call. */
export type InitKeyIo = {
  /** Asks for the key of the named variable; returns what the user typed. */
  readonly prompt: (name: string) => Promise<string>;
  /** Releases stdin once init is done with the prompt. */
  readonly close?: (() => void) | undefined;
  /** True when a person can type at stdin; absent counts as a terminal. */
  readonly isTTY?: (() => boolean) | undefined;
  /** One read with the key; null when it works, else the error text. */
  readonly read: (connection: Connection, key: string) => Promise<string | null>;
};

/** A team, project, milestone or state as the init step sees it. A team also has its key. @public */
export type InitLinearItem = {
  readonly id: string;
  readonly name: string;
  readonly key?: string | undefined;
};

/** The Linear calls the init step makes. A call that fails throws an Error with the tracker's message. */
export type InitLinearApi = {
  readonly workspace: () => Promise<string>;
  readonly teams: () => Promise<readonly InitLinearItem[]>;
  readonly createTeam: (name: string) => Promise<InitLinearItem>;
  readonly projects: (teamId: string) => Promise<readonly InitLinearItem[]>;
  readonly createProject: (teamId: string, name: string) => Promise<InitLinearItem>;
  readonly milestones: (projectId: string) => Promise<readonly InitLinearItem[]>;
  readonly states: (teamId: string) => Promise<readonly InitLinearItem[]>;
  readonly createState: (teamId: string, name: string, type: string) => Promise<InitLinearItem>;
};

/** What `devd init` needs to pick or create the Linear team, project and states. Tests pass fakes. */
export type InitLinearIo = {
  /** Asks one question; returns what the user typed (empty skips the step). */
  readonly ask: (question: string) => Promise<string>;
  readonly api: (apiKey: string) => InitLinearApi;
  readonly close?: (() => void) | undefined;
};

/** What `devd init` needs to ask about linger. Tests pass fakes: no real prompt. */
export type InitLingerIo = {
  /** True when a person can answer; a run without a TTY counts as no. */
  readonly isTTY: () => boolean;
  /** Asks the yes or no question; true only for a yes. */
  readonly confirm: (question: string) => Promise<boolean>;
};

/** What `devd repo add` needs from the machine. Tests pass fakes. */
export type RepoAddIo = {
  /** Runs the written config's setup, lint and tests in `root`; the tests must write `config.test_report`. */
  readonly gate?:
    | ((
        root: string,
        config: GateConfig,
      ) => Promise<{ readonly ok: boolean; readonly detail: string }>)
    | undefined;
  /** Replaces the config's `command_timeout_ms` for the gate run (a test hook). */
  readonly timeoutMs?: number | undefined;
  /** The branch the remote's HEAD points at, or null when there is none. */
  readonly remoteHead?: ((root: string) => Promise<string | null>) | undefined;
  readonly isTTY?: (() => boolean) | undefined;
  /** The output of `<cmd> --version`, or null when the tool is missing (a test hook). */
  readonly version?: ((cmd: string) => Promise<string | null>) | undefined;
  /** Asks a yes or no question; true only for a yes. */
  readonly confirm?: ((question: string) => Promise<boolean>) | undefined;
  /** Asks for one line of text (the release policy). */
  readonly ask?: ((question: string) => Promise<string>) | undefined;
};

/** Everything a command touches outside its own code, so tests can replace it. */
/** The calls that start a job outside the poll; a test gives fakes. */
export type PollJobSeams = {
  readonly platform?: string;
  readonly run?: typeof runSync;
  readonly spawn?: typeof spawnDetached;
};

export type CliDeps = {
  readonly clock: Clock;
  /**
   * The CLI version of a review tool, stored with the review's call. `main.ts` sets the real
   * reader; unset, no version is stored.
   */
  readonly toolVersion?: ((tool: ReviewTool) => Promise<string | null>) | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether the user's own Codex is logged in; unset: `codex login status` (a test hook). */
  readonly codexLogin?: (() => Promise<boolean>) | undefined;
  /** The directory the command was started in. */
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /**
   * Progress and warning lines that are not the command's result. They go to stderr, but the
   * failure recorder does not read them. Unset: `err`. Write through `noticeOf`.
   */
  readonly notice?: ((text: string) => void) | undefined;
  /**
   * Takes the one-line reason of a gate command's failure that the command prints on stdout.
   * Set only by the failure recorder; it is the recorded line. Write through `reportFailure`.
   */
  readonly failure?: ((reason: string) => void) | undefined;
  /**
   * Called when the command's own result is recorded by another process, so the recorder of
   * this call writes nothing. Set only by the recorder; a detached verify calls it.
   */
  readonly handedOff?: (() => void) | undefined;
  /** Finds an executable on the given PATH without starting it. */
  readonly which: (command: string, path: string) => string | null;
  /** The budget of one gone check, for both callers (a test hook). Default: `GONE_PASS_BUDGET_MS`. */
  readonly goneBudgetMs?: number | undefined;
  /** The deadline of each git command a worker start runs for the worktree, in ms (a test hook). Default: 60 s. */
  readonly worktreeGitTimeoutMs?: number | undefined;
  /** Builds the tracker adapter for a connection. Tests pass a fake. */
  readonly tracker: TrackerFactory;
  /** What this `devd poll` pass reads of its machines, read once. Only the poll sets it. */
  readonly reads?: PassReads | undefined;
  /** The cloud states of the machines, read once in this pass. Only the poll sets it. */
  readonly cloud?: PassCloud | undefined;
  /** Builds the code reviewer. Tests pass a fake. */
  readonly reviewer: ReviewerFactory;
  /** The holds of providers that met a usage limit. Unset: none is read or stored. */
  readonly holds?: ProviderHolds | undefined;
  /** The reviewer factory with no hold applied: the tick's probe of a held provider uses it. */
  readonly probeReviewer?: ReviewerFactory | undefined;
  /** Builds the reviewer that scores a landed card. Unset, `devd ship` scores nothing. */
  readonly judge?: ReviewerFactory | undefined;
  /** Starts the claude process of `devd eval tl|em|engineer`; unset: the real claude. Tests pass a fake. */
  readonly evalAgent?:
    | ((request: Omit<RunRequest, "cmd">, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** Starts the docker processes of `devd eval engineer`; unset: `run`. Tests pass a fake. */
  readonly evalDocker?:
    | ((request: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** Starts the codex processes of a paid eval (login check, judge); unset: `run`. Tests pass a fake. */
  readonly evalCodex?:
    | ((request: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** Reads what `devd verify` stored, for the review prompt. */
  readonly verifyResults: (store: Store) => VerifyResults;
  /** Builds the session runner. Tests pass the fake runner. */
  readonly runner: SessionRunnerFactory;
  /** Builds the code host `devd ship` opens, checks and merges PRs on. Tests pass a fake. */
  readonly codeHost: CodeHostFactory;
  /** Builds the git runner `devd done` and `devd worktree` use. Tests pass a recording one. */
  readonly git: GitRunnerFactory;
  /** Reads the committed change `devd review` scores; default: the real git read (a test hook). */
  readonly readChange?: ReviewDeps["readChange"] | undefined;
  /** Reads a text file for `devd followup file --body-file`; default: `readFileSync` (a test hook). */
  readonly readFile?: ((path: string) => string) | undefined;
  /** The failures of preflight and its setup phase, as refusal lines (a test hook). Default: the real checks. */
  readonly preflightFailures?: (() => Promise<readonly string[]>) | undefined;
  /** Runs the git commands of a spec review's fresh checkout in place of git (a test hook). */
  readonly specGitExec?: RunDeps["runOverride"] | undefined;
  /** Reads all of stdin; hooks get their input there. */
  readonly readStdin: () => Promise<string>;
  /**
   * The state of this process after HQ refused a call because HQ runs a newer schema. One
   * object per process; `realCliDeps` makes it. Unset (tests): calls are passed as they are.
   */
  readonly hqAhead?: HqAhead | undefined;
  /** The GET `devd pmv` sends to a web environment's version URL. Default: `fetchGet`. Tests pass a fake. */
  readonly httpGet?: HttpGet | undefined;
  /** Writes the `devd review spec --out` file. Default: `writeFileSync`. Tests replace it. */
  readonly writeFile?: ((path: string, text: string) => void) | undefined;
  /** Runs one verify for `devd verify`. Default: `verifyCard`. Tests pass a fake. */
  readonly verifyCard?: typeof verifyCard | undefined;
  /** The host platform (`process.platform` names); default: this process's (a test hook). */
  readonly platform?: string | undefined;
  /** Test seams of the slow loop: the process check and the start of the detached child. */
  readonly retroSolve?:
    | {
        readonly alive?: (p: { readonly pid: number; readonly started: string | null }) => boolean;
        readonly start?: (env: Readonly<Record<string, string>>) => { readonly pid: number | null };
      }
    | undefined;
  /** Test seams of the hourly clean-up of landed worktrees: the process check and the start of the child. */
  readonly worktreeSweep?:
    | {
        readonly alive?: (p: { readonly pid: number; readonly started: string | null }) => boolean;
        readonly start?: (token: string) => { readonly pid: number | null };
      }
    | undefined;
  /** Test seams of the long jobs the poll starts: the platform and the process calls. */
  readonly pollJob?: PollJobSeams | undefined;
  /** The deadline of each git command `devd verify` runs, in ms (a test hook). Default: 60 s. */
  readonly gitTimeoutMs?: number;
  /** What the machine checks ask the host (platform, user, claude, linger). Default: the real host. */
  readonly probe?: MachineProbe | undefined;
  /** The running devd's version; default: this binary's. Tests inject one. */
  readonly version?: string | undefined;
  /**
   * True for a command HQ started on this machine outside a session (a rerun of the post-merge
   * check): it reads and writes HQ's store like a session does.
   */
  readonly hqRun?: boolean | undefined;
  /** True when this process runs under an sshd session (a test hook). Default: reads /proc. */
  readonly underSshd?: (() => boolean) | undefined;
  /** The fetch of the HTTP owner transport (a test hook). Default: the global fetch. */
  readonly ownerFetch?: typeof fetch | undefined;
  /** Runs a command on a machine of the config. Default: SSH, or locally for `hq`. */
  readonly transport?: Transport | undefined;
  /** Runs the worktree setup command and, in the sandbox, the repo commands of verify. Default: the real process runner. */
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /**
   * The host side of the box slot ledger (its lock and liveness probes). Without it an
   * Engineer start takes no slot; `main.ts` always sets it.
   */
  readonly slotPorts?: ((logger: Logger) => SlotPorts) | undefined;
  /** Builds the provider of a machine that has a `provider` block. Default: `providerFor`. */
  readonly providers?: ProviderFactory | undefined;
  /** The machine's system time zone name; default: `Intl`'s (a test hook). */
  readonly systemTimeZone?: (() => string) | undefined;
  /** Looks up the time zone and city of this machine's IP address. Unset in tests that do not look up. */
  readonly timezoneLookup?:
    | (() => Promise<Result<{ timezone: string; city: string }, string>>)
    | undefined;
  /** Tool lookup and `claude auth status` for `devd init`; default: the real machine (a test hook). */
  readonly initRunner?: InitRunner | undefined;
  /** The reads of the swap, earlyoom and slice cap checks; default: the real machine (a test hook). */
  readonly memoryGuard?: MemoryGuardIo | undefined;
  /** Key prompt and key read for `devd init`; default: stdin and one tracker read (a test hook). */
  readonly initKeyIo?: InitKeyIo | undefined;
  /** Team and project prompts and the Linear calls for `devd init`; default: stdin and @linear/sdk (a test hook). */
  readonly initLinearIo?: InitLinearIo | undefined;
  /** TTY check and linger question for `devd init`; default: stdin (a test hook). */
  readonly initLingerIo?: InitLingerIo | undefined;
  /** Waits for the user's Enter in `devd machine bootstrap`; default: one line of stdin (a test hook). */
  readonly waitEnter?: (() => Promise<void>) | undefined;
  /** Gate runner, remote read and confirmation for `devd repo add`; default: the real ones (a test hook). */
  readonly repoAdd?: RepoAddIo | undefined;
  /** The ops `devd hq-store` serves; default `HQ_OPS`. A test passes its own table. */
  readonly hqOps?: HqOps | undefined;
  /** Scope of an in-process, single-card local supervisor. */
  readonly localSupervision?: { card: string; project: string };
  /** True inside a tick pass, which holds the sessions lock: delivery does not recover sessions. */
  readonly noRecover?: boolean | undefined;
  /** In-process only: the sender name a tick tell stores in place of the caller (`devd`). */
  readonly sendAs?: "devd" | undefined;
  /** In-process only: the kind a tick tell stores. A session cannot set it; the flag is for no-session calls. */
  readonly messageKind?: import("../core/message-kinds.ts").MessageKind | undefined;
  /** Starts a detached recovery for one durable message; throws on launch failure. */
  readonly detachRecovery?:
    | ((
        id: number,
        address: string,
        env: CliDeps["env"],
        clock: CliDeps["clock"],
        onCredentialUnavailable?: () => void,
      ) => void)
    | undefined;
  /** Replaces `recoverFor` in the delivery step of `tell` and `ask` (a test hook). */
  readonly recoverFor?:
    | ((address: string, life: LifecycleDeps, env: CliDeps["env"]) => Promise<string[]>)
    | undefined;
  /**
   * `devd tick` test hooks. `seams` replaces the nested commands it runs (scan, raise-cap);
   * by default each is `main`, in this process. `store` wraps the store its rules read.
   */
  readonly tick?:
    | {
        readonly seams?: TickTestSeams | undefined;
        /** The free bytes of the file system of a path; default `statfs`. The tick disk gate reads it. */
        readonly freeBytes?: ((path: string) => number | null) | undefined;
        readonly store?: ((store: Store) => Store) | undefined;
        /** Called with the context of each pass, for a test that changes its lock state. */
        readonly ctx?: ((ctx: TickCtx) => void) | undefined;
        /** The calls of the tick groom. With these test hooks set and no `groom`, the groom does nothing. */
        readonly groom?: GroomSeams | undefined;
        /** The unit calls of the tick groom. With these test hooks set and no `groomUnits`, the groom does nothing. */
        readonly groomUnits?: GroomUnits | undefined;
        /** The review call of the retro's fix proposals. With these test hooks set and no `retro`, no proposal is reviewed. */
        readonly retro?: RetroReviewFn | undefined;
      }
    | undefined;
};

const LOOKUP_URL = "https://ipapi.co/json/";
const LOOKUP_DEADLINE_MS = 3_000;

const LookupBody = z.object({ timezone: z.string(), city: z.string() });

/** One GET to ipapi.co; one deadline covers the request and the whole body. @public */
export function ipapiLookup(fetchImpl: typeof fetch, clock: Clock): CliDeps["timezoneLookup"] {
  return async () => {
    const abort = new AbortController();
    const cancel = clock.timer(LOOKUP_DEADLINE_MS, () => abort.abort());
    const aborted = new Promise<never>((_, reject) => {
      abort.signal.addEventListener("abort", () => reject(new Error("deadline")));
    });
    try {
      const request = (async () => {
        const res = await fetchImpl(LOOKUP_URL, { signal: abort.signal });
        return { status: res.status, body: await res.text() };
      })();
      const { status, body } = await Promise.race([request, aborted]);
      if (status < 200 || status > 299) return err(`ipapi.co answered status ${status}`);
      const parsed = LookupBody.safeParse(JSON.parse(body));
      return parsed.success ? ok(parsed.data) : err("ipapi.co gave an unexpected answer");
    } catch {
      return err(
        abort.signal.aborted ? "ipapi.co gave no answer in 3 s" : "ipapi.co request failed",
      );
    } finally {
      cancel();
    }
  };
}

/**
 * The deps of the real `devd` binary; `main.ts` passes `fetch`, a test passes a fake.
 * The Claude runner and slot probes come from the caller: only the entry point wires them.
 */
export function realCliDeps(
  fetchImpl: typeof fetch,
  claude: Pick<CliDeps, "runner" | "slotPorts">,
  clock: Clock = systemClock,
  tracking: {
    readonly logger?: Logger;
    readonly rawSend?: RawSend;
    /** Where a refused tracker write is recorded; unset: the write is refused and not recorded. */
    readonly events?: EventSink;
  } = {},
): CliDeps {
  const hqAhead = newHqAhead();
  return {
    clock,
    env: process.env,
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    which: (command, path) => Bun.which(command, { PATH: path }),
    tracker: scopedFactory(
      trackerByKind(linearTrackerLogging(tracking.logger, clock, tracking.rawSend), clock),
      tracking.events ?? (() => undefined),
    ),
    reviewer: codexReviewer,
    judge: codexReviewer,
    verifyResults: storedVerifyResults,
    ...claude,
    codeHost: githubHost,
    git: gitRunner,
    readStdin: () => {
      hqAhead.stdinRead = true;
      return Bun.stdin.text();
    },
    hqAhead,
    systemTimeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    timezoneLookup: ipapiLookup(fetchImpl, clock),
    toolVersion: cliVersionReader(undefined, {
      clock,
      logger: tracking.logger ?? new MemoryLogger(clock),
    }),
  };
}

/** Exit codes: 0 success, 1 a check failed, 2 bad usage or input, 3 (verify) the host was too loaded to judge. */
/** The writer for progress and warning lines: `deps.notice`, else `deps.err`. */
export function noticeOf(deps: Pick<CliDeps, "err" | "notice">): (text: string) => void {
  return deps.notice ?? deps.err;
}

/** Gives the failure recorder the reason of a failure printed on stdout; nothing when no recorder is set. */
export function reportFailure(deps: Pick<CliDeps, "failure">, reason: string): void {
  deps.failure?.(reason);
}

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
/** A write failed and nothing was kept: the sender still holds the message and may retry. */
export const EXIT_RETRY = 75;
/** `devd verify` could not judge the tests because the host was too loaded; rerun it later. */
export const EXIT_HOST_LOADED = 3;

/** `devd review` refusals and outcomes; stable, so callers can branch on them. */
export const EXIT_REVIEW_CAP_REACHED = 3;
export const EXIT_REVIEW_NO_VERDICT_LIMIT = 4;
export const EXIT_REVIEW_NO_VERDICT = 5;
/** The review model rate limited the call. It used no attempt and no round. */
export const EXIT_REVIEW_RATE_LIMITED = 6;
/** HQ refused a call because the caller sent another protocol or schema version. */
export const EXIT_HQ_MISMATCH = 8;
