import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { CardId } from "../core/ids.ts";
import { LOCK_POLL_MS } from "../core/locks.ts";
import type { Logger } from "../core/log.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import type { EventRow, SessionRow, Store, WorktreeRow } from "../core/store.ts";
import { isReportLine, testReportOf } from "../core/test-report.ts";
import type { Transport, TransportError } from "../remote/transport.ts";
import { cleanCodexAttemptCall } from "../remote/worker.ts";
import type { GitRunner } from "../vcs/git.ts";
import { type AdmissionDeps, type CardState, isDoneCard, readCardState } from "./admit.ts";
import {
  checkCodexStagingCleanup,
  discardCodexStaging,
  readCodexStagingRecord,
} from "./codex/staging-record.ts";
import { cleaned } from "./done-cleanup.ts";
import { usesCodexSession } from "./ref.ts";
import { describeSessionError, type SessionRunner } from "./runner.ts";
import { HQ, sessionsLock } from "./spawn.ts";
import { defaultBranch, mainCheckout, markArgs, worktreeBranch } from "./worktree.ts";

const GIT_TIMEOUT_MS = 60_000;

/**
 * `live`: the card's Engineer runs. `blocked`: it does not, and the latest attempt ended
 * with `card.blocked`. `done`: it ended with `card.done` (the removal has not run yet).
 * `ended`: it ended with neither. `missing`: the directory is gone.
 */
type WorktreeState = "live" | "blocked" | "done" | "ended" | "missing";

/** One recorded worktree as `devd worktree list` shows it. Counts are null when unknown. */
export type WorktreeView = {
  readonly card: string;
  readonly retained?: boolean;
  readonly machine: string;
  readonly state: WorktreeState;
  readonly age_ms: number;
  /** `git status --porcelain` lines. */
  readonly uncommitted: number | null;
  /** Commits on the card branch that are not on the default branch. */
  readonly unmerged_commits: number | null;
  readonly path: string;
  readonly branch: string;
  readonly created_at: number;
};

export type WorktreeDeps = {
  readonly store: Store;
  readonly runner: SessionRunner;
  /** The runner of a worker; a worker row's session status is read through it. */
  readonly runnerFor?: (machine: string) => SessionRunner;
  /** Reaches the workers; absent when no machines are configured. */
  readonly transport?: Transport;
  readonly clock: Clock;
  readonly git: GitRunner;
  readonly lockDir: string;
};

/** Whether a path is a directory on one machine. A failed check is an error, not "no". */
export type DirTest = (path: string) => Promise<Result<boolean, string>>;

const localDirTest: DirTest = async (path) => ok(isDirectory(path));

/** The text of a file on one machine; null when it cannot be read. */
export type ReadText = (path: string) => Promise<string | null>;

const localReadText: ReadText = async (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

type MachineDeps = {
  readonly git: GitRunner;
  readonly transport: Transport | undefined;
  /** The recorded power state of a machine, or undefined when none is recorded. */
  readonly power?: (machine: string) => string | undefined;
  /** Called with the label of a git call that was cut short. */
  readonly record?: (call: string) => void;
};

function describeTransportError(error: TransportError): string {
  switch (error.kind) {
    case "unknown-machine":
      return `unknown machine ${error.machine}`;
    case "timeout":
      return `no answer in ${error.timeoutMs} ms`;
    case "spawn-failed":
      return `cannot start ${error.executable}: ${error.detail}`;
    case "invalid-request":
    case "unreachable":
    case "key-rejected":
    case "host-key-changed":
      return error.detail;
    default:
      return assertNever(error);
  }
}

/** Runs argv on a worker. A transport error is an `err`, as when the local runner cannot run. */
async function execOn(
  machine: string,
  transport: Transport | undefined,
  argv: readonly string[],
  timeoutMs: number,
) {
  if (transport === undefined) return err(`no transport to reach ${machine}`);
  const res = await transport.exec(machine, argv, { timeoutMs });
  return res.ok ? ok(res.value) : err(`${machine}: ${describeTransportError(res.error)}`);
}

/**
 * The git runner for a machine: the local one for `HQ`; for a worker, `git -C <cwd> <args>`
 * runs there through the transport, which has no working directory option.
 */
export function runnerFor(machine: string, deps: MachineDeps): GitRunner {
  if (machine === HQ) return deps.git;
  return async (req) => {
    const state = deps.power?.(machine);
    // A machine that is not running is not called: ssh would wait to fail or time out.
    if (state === "stopped" || state === "stopping") {
      deps.record?.(`git.stopped:${machine}`);
      return err(`${machine} is ${state}: no git call was made`);
    }
    const res = await execOn(
      machine,
      deps.transport,
      ["git", "-C", req.cwd, ...req.args],
      req.timeoutMs,
    );
    if (!res.ok) return res;
    const { exitCode, stdout, stderr } = res.value;
    return ok({ exitCode, stdout, stderr });
  };
}

/** The file read for a machine: the file system for `HQ`, `cat` on a worker. */
export function readTextFor(machine: string, deps: MachineDeps): ReadText {
  if (machine === HQ) return localReadText;
  return async (path) => {
    const res = await execOn(machine, deps.transport, ["cat", "--", path], GIT_TIMEOUT_MS);
    return res.ok && res.value.exitCode === 0 ? res.value.stdout : null;
  };
}

/**
 * The test report that the repo config of a worktree names, read on the worktree's machine.
 * The config is kept out of git: a copy in the worktree wins, else the main checkout's.
 */
export async function testReportIn(
  worktree: string,
  root: string,
  readText: ReadText,
): Promise<string | undefined> {
  const own = await readText(join(worktree, ".devd", "config.json"));
  if (own !== null) return testReportOf(own);
  return testReportOf(await readText(join(root, ".devd", "config.json")));
}

/** The directory check for a machine: the file system for `HQ`, `test -d` on a worker. */
export function dirTestFor(machine: string, deps: MachineDeps): DirTest {
  if (machine === HQ) return localDirTest;
  return async (path) => {
    const res = await execOn(machine, deps.transport, ["test", "-d", path], GIT_TIMEOUT_MS);
    if (!res.ok) return res;
    const { exitCode, stderr } = res.value;
    if (exitCode === 0 || exitCode === 1) return ok(exitCode === 0);
    return err(`test -d ${path}: ${stderr.trim() || `exit ${exitCode}`}`);
  };
}

async function git(
  runner: GitRunner,
  cwd: string,
  args: readonly string[],
): Promise<Result<string, string>> {
  const res = await runner({ cwd, args, timeoutMs: GIT_TIMEOUT_MS });
  if (!res.ok) return res;
  if (res.value.exitCode !== 0) {
    const detail = res.value.stderr.trim() || `exit ${res.value.exitCode}`;
    return err(`git ${args.join(" ")}: ${detail}`);
  }
  return ok(res.value.stdout);
}

/** Whether `ref` names a commit in the repo at `root`. A git failure is an error, not "no". */
export async function refExists(
  runner: GitRunner,
  root: string,
  ref: string,
): Promise<Result<boolean, string>> {
  const args = ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`];
  const res = await runner({ cwd: root, args, timeoutMs: GIT_TIMEOUT_MS });
  if (!res.ok) return res;
  // --verify --quiet exits 1, with no output, when the ref does not exist.
  if (res.value.exitCode === 0 || res.value.exitCode === 1) return ok(res.value.exitCode === 0);
  return err(`git ${args.join(" ")}: ${res.value.stderr.trim() || `exit ${res.value.exitCode}`}`);
}

const lines = (text: string) => text.split("\n").filter((l) => l.trim() !== "");

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

const ORIGIN_HEAD = "refs/remotes/origin/HEAD";

/** The default branch's ref: origin's copy when there is one, else the local branch. */
async function defaultRef(
  runner: GitRunner,
  root: string,
  machine: string = HQ,
): Promise<Result<string, string>> {
  // A worker's repo config is not on this file system: its clone's origin/HEAD names the branch.
  if (machine !== HQ) {
    const head = await git(runner, root, ["symbolic-ref", "--quiet", ORIGIN_HEAD]);
    return head.ok ? ok(head.value.trim()) : head;
  }
  const branch = defaultBranch(root);
  if (!branch.ok) return branch;
  for (const ref of [`refs/remotes/origin/${branch.value}`, `refs/heads/${branch.value}`]) {
    const found = await refExists(runner, root, ref);
    if (!found.ok || found.value) return found.ok ? ok(ref) : found;
  }
  return err(`the repo has no branch ${branch.value}`);
}

/** What removing the worktree and its branch would lose. */
type AtRisk = { readonly changes: readonly string[]; readonly commits: readonly string[] };

/**
 * The worktree's uncommitted changes and the branch's commits that are not on the default
 * branch (origin's copy when there is one). Git runs from the main checkout; the status
 * reads the worktree with `-C`. A missing directory has no changes; a missing branch has
 * no commits.
 */
export async function atRisk(
  row: WorktreeRow,
  runner: GitRunner,
  dirTest: DirTest,
): Promise<Result<AtRisk, string>> {
  const root = mainCheckout(row.path, row.clone_root);
  if (!root.ok) return root;
  let changes: string[] = [];
  const present = await dirTest(row.path);
  if (!present.ok) return present;
  if (present.value) {
    const status = await git(runner, root.value, ["-C", row.path, "status", "--porcelain"]);
    if (!status.ok) return status;
    changes = lines(status.value);
  }
  const branchRef = `refs/heads/${row.branch}`;
  const hasBranch = await refExists(runner, root.value, branchRef);
  if (!hasBranch.ok) return hasBranch;
  if (!hasBranch.value) return ok({ changes, commits: [] });
  const base = await defaultRef(runner, root.value, row.machine);
  if (!base.ok) return base;
  const log = await git(runner, root.value, [
    "log",
    "--format=%h %s",
    `${base.value}..${branchRef}`,
  ]);
  return log.ok ? ok({ changes, commits: lines(log.value) }) : log;
}

/** Where a worktree stands against the default branch tip. */
export type TipState = {
  readonly head: string;
  readonly tip: string;
  readonly changes: readonly string[];
  /** Commits of HEAD that the tip lacks. */
  readonly ahead: number;
  /** Commits of the tip that HEAD lacks. */
  readonly behind: number;
};

/** Fetches the default branch from origin when the repo has one; a repo with no origin has none to fetch. */
async function fetchTip(
  root: string,
  machine: string,
  runner: GitRunner,
): Promise<Result<void, string>> {
  const origin = await runner({
    cwd: root,
    args: ["remote", "get-url", "origin"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  // A machine that cannot be reached is not a repo without an origin: the next call would fail too.
  if (!origin.ok) return origin;
  if (origin.value.exitCode !== 0) return ok(undefined);
  const branch = machine === HQ ? defaultBranch(root) : ok("");
  const named = branch.ok && branch.value !== "" ? [branch.value] : [];
  const fetched = await git(runner, root, ["fetch", "--quiet", "origin", ...named]);
  return fetched.ok ? ok(undefined) : fetched;
}

/**
 * The checked-out commit of the worktree, the current default branch tip (origin's copy
 * after a fetch when the repo has an origin), the uncommitted changes, and how far HEAD is
 * ahead of and behind the tip.
 */
export async function tipState(
  row: WorktreeRow,
  runner: GitRunner,
): Promise<Result<TipState, string>> {
  const root = mainCheckout(row.path, row.clone_root);
  if (!root.ok) return root;
  const fetched = await fetchTip(root.value, row.machine, runner);
  if (!fetched.ok) return fetched;
  const base = await defaultRef(runner, root.value, row.machine);
  if (!base.ok) return base;
  const inTree = ["-C", row.path];
  const status = await git(runner, root.value, [...inTree, "status", "--porcelain"]);
  const heads = await git(runner, root.value, [...inTree, "rev-parse", "HEAD", base.value]);
  const range = `HEAD...${base.value}`;
  const counts = await git(runner, root.value, [
    ...inTree,
    "rev-list",
    "--left-right",
    "--count",
    range,
  ]);
  if (!status.ok) return status;
  if (!heads.ok) return heads;
  if (!counts.ok) return counts;
  const [head, tip] = lines(heads.value).map((l) => l.trim());
  const [ahead, behind] = counts.value.trim().split(/\s+/).map(Number);
  if (head === undefined || tip === undefined || ahead === undefined || behind === undefined)
    return err("git gave no commits or counts");
  return ok({ head, tip, changes: lines(status.value), ahead, behind });
}

/**
 * Brings the kept worktree of a landed card to the default branch tip before its Engineer
 * resumes in it: a fetch, then a fast-forward, or a rebase when the branch has commits of its
 * own. Returns null when it is at the tip afterwards, else why it is not: a dirty worktree is
 * left alone, and a rebase that stops is aborted, so the branch is as it was.
 */
export async function bringToTip(row: WorktreeRow, runner: GitRunner): Promise<string | null> {
  const state = await tipState(row, runner);
  if (!state.ok) return state.error;
  if (state.value.changes.length > 0) return "the worktree has uncommitted changes";
  if (state.value.behind === 0) return null;
  const inTree = ["-C", row.path];
  const root = mainCheckout(row.path, row.clone_root);
  if (!root.ok) return root.error;
  const moved = await git(
    runner,
    root.value,
    state.value.ahead === 0
      ? [...inTree, "merge", "--ff-only", "--quiet", state.value.tip]
      : [...inTree, "rebase", state.value.tip],
  );
  if (moved.ok) return null;
  if (state.value.ahead > 0) await git(runner, root.value, [...inTree, "rebase", "--abort"]);
  return moved.error;
}

/** The card's latest Engineer session, or null when it never had one. */
export function engineerSession(store: Store, card: string): SessionRow | null {
  const rows = store.listSessions().filter((r) => r.role === "engineer" && r.card_id === card);
  // The verifier and the resumed Engineer share the card: the one that runs is the card's session.
  return rows.findLast((r) => r.status !== "gone") ?? rows.at(-1) ?? null;
}

/**
 * The `card.done` or `card.blocked` event that ended the session's latest attempt, or
 * null. An attempt starts at the session's start or at its latest resume and runs until
 * its exit; an event belongs to the attempt that was running when it was appended. The
 * events table's order, not the clock, places each event, so a block and a resume in the
 * same millisecond, or a block appended after the exit, are told apart.
 */
function attemptOutcome(store: Store, session: SessionRow | null): EventRow | null {
  if (session === null) return null;
  let running = true;
  let outcome: EventRow | null = null;
  for (const e of store.sessionEvents(session.session_id)) {
    if (e.kind === "session.resume") {
      running = true;
      outcome = null;
    } else if (e.kind === "session.exit") running = false;
    else if (running && (e.kind === "card.done" || e.kind === "card.blocked")) outcome = e;
  }
  return outcome;
}

/** Whether the session runs now, by its row and then by the runner. */
async function running(
  session: SessionRow | null,
  runner: SessionRunner | undefined,
): Promise<Result<boolean, string>> {
  if (session === null || session.status === "gone") return ok(false);
  if (runner === undefined) return err(`${session.name}: no runner for machine ${session.machine}`);
  const status = await runner.status({
    sessionId: session.session_id,
    name: session.name,
    runtime: session.runtime,
    handle: session.handle,
  });
  if (!status.ok) return err(`${session.name}: ${describeSessionError(status.error)}`);
  return ok(status.value === "running");
}

async function stateOf(
  row: WorktreeRow,
  deps: WorktreeDeps,
  warnings: string[],
): Promise<WorktreeState> {
  // Only this machine's directories can be tested; another machine's row takes the session's state.
  if (row.machine === HQ && !isDirectory(row.path)) return "missing";
  const session = engineerSession(deps.store, row.card_id);
  // A session on another machine never ran in this worktree: the row is an earlier attempt's.
  if (session !== null && session.machine !== row.machine) return "ended";
  const runner = row.machine === HQ ? deps.runner : deps.runnerFor?.(row.machine);
  const live = await running(session, runner);
  if (!live.ok) {
    // A session whose status cannot be read may still be running.
    warnings.push(live.error);
    return "live";
  }
  if (live.value) return "live";
  const outcome = attemptOutcome(deps.store, session);
  if (outcome === null) return "ended";
  return outcome.kind === "card.blocked" ? "blocked" : "done";
}

/**
 * `devd worktree list`: every recorded worktree with its state, age, uncommitted changes
 * and commits not on the default branch. It changes nothing; a check that fails is a
 * warning, and its count is null.
 */
export async function listWorktrees(
  deps: WorktreeDeps,
): Promise<{ readonly rows: WorktreeView[]; readonly warnings: string[] }> {
  const warnings: string[] = [];
  const rows: WorktreeView[] = [];
  for (const row of deps.store.listWorktrees()) {
    const state = await stateOf(row, deps, warnings);
    // Only this machine's worktrees can be read; another machine's have no counts.
    const read = row.machine === HQ ? await atRisk(row, deps.git, localDirTest) : null;
    if (read !== null && !read.ok) warnings.push(`${row.card_id}: ${read.error}`);
    const risk = read?.ok === true ? read.value : null;
    rows.push({
      card: row.card_id,
      ...(row.retained === true ? { retained: true } : {}),
      machine: row.machine,
      state,
      age_ms: deps.clock.now() - row.created_at,
      uncommitted: risk !== null && state !== "missing" ? risk.changes.length : null,
      unmerged_commits: risk?.commits.length ?? null,
      path: row.path,
      branch: row.branch,
      created_at: row.created_at,
    });
  }
  return { rows, warnings };
}

/**
 * Deletes the card's worktree and its local branch and forgets its row. Git runs from
 * the main checkout, never from inside the worktree. A directory that is already gone
 * is pruned from git's list instead.
 */
export async function removeWorktree(
  row: WorktreeRow,
  store: Store,
  runner: GitRunner,
  dirTest: DirTest = localDirTest,
  beforeForget?: () => Promise<Result<void, string>>,
): Promise<Result<void, string>> {
  if (row.retained === true)
    return err(
      "this inherited worktree is retained; remove it manually only after its owner releases it",
    );
  const root = mainCheckout(row.path, row.clone_root);
  if (!root.ok) return root;
  const present = await dirTest(row.path);
  if (!present.ok) return present;
  const removed = present.value
    ? await git(runner, root.value, ["worktree", "remove", "--force", row.path])
    : await git(runner, root.value, ["worktree", "prune"]);
  if (!removed.ok) return removed;
  const hasBranch = await refExists(runner, root.value, `refs/heads/${row.branch}`);
  if (!hasBranch.ok) return hasBranch;
  if (hasBranch.value) {
    const deleted = await git(runner, root.value, ["branch", "-D", row.branch]);
    if (!deleted.ok) return deleted;
  }
  if (beforeForget !== undefined) {
    const cleanup = await beforeForget();
    if (!cleanup.ok) return cleanup;
  }
  store.deleteWorktree(row.card_id, row.machine, row.repo_key ?? "");
  return ok(undefined);
}

export type RemoveError =
  | { readonly kind: "not-found"; readonly card: string; readonly machine?: string }
  | { readonly kind: "retained"; readonly card: string }
  | { readonly kind: "running"; readonly session: string }
  | { readonly kind: "status"; readonly detail: string }
  | { readonly kind: "at-risk"; readonly card: string; readonly risk: AtRisk }
  | { readonly kind: "lock"; readonly detail: string }
  | { readonly kind: "git"; readonly detail: string };

export function describeRemoveError(error: RemoveError, machine: string = HQ): string {
  switch (error.kind) {
    case "retained":
      return `${error.card} uses an inherited worktree that devd must retain`;
    case "not-found":
      return `card ${error.card} has no recorded worktree on ${error.machine ?? machine}`;
    case "running":
      return `refused: ${error.session} is running; run devd stop ${error.session} first`;
    case "status":
      return `refused: the Engineer may still run: ${error.detail}`;
    case "at-risk": {
      const { changes, commits } = error.risk;
      return [
        `refused: removing the worktree of ${error.card}${
          machine === HQ ? "" : ` on ${machine}`
        } would lose:`,
        ...(changes.length > 0 ? [`  ${changes.length} uncommitted change(s):`] : []),
        ...changes.map((c) => `    ${c}`),
        ...(commits.length > 0 ? [`  ${commits.length} commit(s) not on the default branch:`] : []),
        ...commits.map((c) => `    ${c}`),
        "Run again with --yes to remove it anyway.",
      ].join("\n");
    }
    case "lock":
      return `another devd session command is running: ${error.detail}`;
    case "git":
      return `could not remove the worktree${machine === HQ ? "" : ` on ${machine}`}: ${error.detail}`;
    default:
      return assertNever(error);
  }
}

/** The first worktree that would lose work. Every one is read before any is removed. */
export async function firstAtRisk(
  card: string,
  rows: readonly WorktreeRow[],
  runner: GitRunner,
  dirTest: DirTest = localDirTest,
): Promise<Extract<RemoveError, { kind: "git" | "at-risk" }> | null> {
  for (const r of rows) {
    const risk = await atRisk(r, runner, dirTest);
    if (!risk.ok) return { kind: "git", detail: risk.error };
    if (risk.value.changes.length > 0 || risk.value.commits.length > 0)
      return { kind: "at-risk", card, risk: risk.value };
  }
  return null;
}

/**
 * `devd worktree remove <card>`: deletes the card's worktree and branch. Refused while the
 * card's Engineer runs, by the runner's status: a killed Engineer whose row is still live
 * does not block the removal, and a status that cannot be read does. Refused without `yes` when uncommitted changes or commits not on
 * the default branch would be lost. A refusal changes nothing.
 */
export async function removeCardWorktree(
  card: string,
  yes: boolean,
  deps: WorktreeDeps,
  machine: string = HQ,
): Promise<Result<WorktreeRow, RemoveError>> {
  const lock = await sessionsLock(deps);
  if (!lock.ok) return err({ kind: "lock", detail: lock.error });
  try {
    const rows = deps.store.worktreesOf(card, machine);
    const [row] = rows;
    if (row === undefined) return err({ kind: "not-found", card, machine });
    const machineDeps = { git: deps.git, transport: deps.transport };
    const gitRunner = runnerFor(machine, machineDeps);
    const dirTest = dirTestFor(machine, machineDeps);
    if (rows.some((r) => r.retained === true)) return err({ kind: "retained", card });
    const session = engineerSession(deps.store, card);
    // A session on another machine never ran in this worktree.
    const sessionHere = session !== null && session.machine === machine ? session : null;
    const live = await running(
      sessionHere,
      machine === HQ ? deps.runner : deps.runnerFor?.(machine),
    );
    if (!live.ok) return err({ kind: "status", detail: live.error });
    if (live.value && sessionHere !== null)
      return err({ kind: "running", session: sessionHere.name });
    const refusal = yes ? null : await firstAtRisk(card, rows, gitRunner, dirTest);
    if (refusal !== null) return err(refusal);
    for (const r of rows) {
      const removed = await removeWorktree(r, deps.store, gitRunner, dirTest);
      if (!removed.ok) return err({ kind: "git", detail: removed.error });
    }
    return ok(row);
  } finally {
    lock.value.release();
  }
}

/** The reads of the ledger the cleanup makes; `LandedLedger` has them. */
type MergeTimes = {
  landingCommit(card: CardId): Promise<Result<string | null, string>>;
  repoLandings(
    card: string,
  ): Promise<Result<readonly { readonly repo_key: string; readonly commit_sha: string }[], string>>;
};

/** Whether the newest Engineer of the card is gone; the card state is read after this. */
function isLeftover(engineers: ReadonlyMap<string, SessionRow>, row: WorktreeRow): boolean {
  return engineers.get(row.card_id)?.status === "gone";
}

/** The untracked files that devd and its Engineers write into `.devd/` of a worktree. */
const DEVD_FILE =
  /^\?\? \.devd\/(setup-done|release\.md|junit\.xml|proposal\.md|clean-rebase\.json|handoff[\w.-]*\.md|base-stage-report-[0-9a-f]+-\d+\.txt|check(-[\w.-]+)?\.json|gate-[\w.-]+\.json|test-[\w.-]+\.tsv)$/;

/** The one file that the setup writes into every worktree, whatever the card state. */
const SETUP_MARK = "?? .devd/setup-done";

/**
 * Whether a status line is a file devd itself writes into a worktree; it is not work. Only a
 * Done card may also drop the other files that devd and its Engineers write: a Canceled card
 * keeps its worktree when one of them is there.
 */
function isDevdFile(line: string, done: boolean): boolean {
  return line === SETUP_MARK || (done && DEVD_FILE.test(line));
}

/**
 * Whether `git status --porcelain --untracked-files=all` shows only devd's own files and the
 * untracked test report. The repo config is read only when every other line is untracked.
 */
async function onlyDevdFiles(
  status: string,
  done: boolean,
  report: () => Promise<string | undefined>,
) {
  const rest = status
    .split("\n")
    .filter((l) => l !== "")
    .filter((l) => !isDevdFile(l, done));
  if (rest.length === 0) return true;
  if (rest.some((l) => !l.startsWith("?? "))) return false;
  const path = await report();
  return rest.every((l) => isReportLine(l, path));
}

/** The commits in `range`, read from the main checkout or, with `inTree`, from a worktree. */
async function commitsIn(
  runner: GitRunner,
  root: string,
  inTree: string | null,
  range: string,
): Promise<Result<number, string>> {
  const scope = inTree === null ? [] : ["-C", inTree];
  const log = await git(runner, root, [...scope, "log", "--format=%h %s", range]);
  return log.ok ? ok(lines(log.value).length) : log;
}

/**
 * Whether the tree's status shows a change that is not saved. A file the repository ignores is
 * build output or a cache by the repository's own rule, so it is not work.
 */
async function hasChanges(
  row: WorktreeRow,
  root: string,
  machine: MachineReads,
  done: boolean,
): Promise<Result<boolean, string>> {
  const present = await machine.dirTest(row.path);
  if (!present.ok || !present.value) return present;
  const args = ["-C", row.path, "status", "--porcelain", "--untracked-files=all"];
  const status = await git(machine.runner, root, args);
  if (!status.ok) return status;
  const report = () => testReportIn(row.path, root, machine.readText);
  return ok(!(await onlyDevdFiles(status.value, done, report)));
}

/** How a worktree's machine is read: its git, its directory check and its file read. */
type MachineReads = {
  readonly runner: GitRunner;
  readonly dirTest: DirTest;
  readonly readText: ReadText;
  /** Runs the removal step; the sweep holds the sessions lock around it. */
  readonly guard?: RemovalGuard;
};

/**
 * Whether `ref` holds work that `base` lacks. A commit count of 0 says no. A squash or rebase
 * landing leaves commits whose change `base` already holds: then a merge of `ref` into `base`
 * gives the tree of `base`. A conflict, a different tree or a git error counts as work.
 */
async function holdsWork(
  runner: GitRunner,
  root: string,
  inTree: string | null,
  base: string,
  ref: string,
): Promise<Result<boolean, string>> {
  const n = await commitsIn(runner, root, inTree, `${base}..${ref}`);
  if (!n.ok || n.value === 0) return n.ok ? ok(false) : n;
  const scope = inTree === null ? [] : ["-C", inTree];
  const merged = await git(runner, root, [...scope, "merge-tree", "--write-tree", base, ref]);
  if (!merged.ok) return ok(true);
  const tree = await git(runner, root, ["rev-parse", `${base}^{tree}`]);
  const baseTree = tree.ok ? tree.value.trim() : "";
  return ok(baseTree === "" || lines(merged.value)[0] !== baseTree);
}

/** The recorded landing of the row's own repository, or null. */
async function landingOf(
  row: WorktreeRow,
  ledger: MergeTimes,
): Promise<Result<string | null, string>> {
  const key = row.repo_key;
  if (key === undefined) return ledger.landingCommit(CardId.parse(row.card_id));
  const all = await ledger.repoLandings(row.card_id);
  if (!all.ok) return all;
  return ok(all.value.find((l) => l.repo_key === key)?.commit_sha ?? null);
}

/** The ledger of one machine's own store. */
function localLedger(store: Store): MergeTimes {
  return {
    landingCommit: async (card) => ok(store.landingCommit(card)),
    repoLandings: async (card) => ok(store.repoLandings(card)),
  };
}

/**
 * Whether `ref` has the same tree as the recorded landing: its content is then on the default
 * branch byte for byte. Null when there is no landing that the default ref holds. The default
 * branch moves on after a landing, so a merge into its tip can differ for a branch that landed
 * in full, and can be equal for a branch that reverted its own change later. A tree has
 * neither fault.
 */
async function landedExactly(
  runner: GitRunner,
  at: { readonly root: string; readonly inTree: string | null; readonly defaultBase: string },
  landing: string | null,
  ref: string,
): Promise<boolean | null> {
  if (landing === null) return null;
  const held = ["merge-base", "--is-ancestor", landing, at.defaultBase];
  const on = await runner({ cwd: at.root, args: held, timeoutMs: GIT_TIMEOUT_MS });
  if (!on.ok || on.value.exitCode !== 0) return null;
  const scope = at.inTree === null ? [] : ["-C", at.inTree];
  const trees = [...scope, "rev-parse", `${landing}^{tree}`, `${ref}^{tree}`];
  const res = await git(runner, at.root, trees);
  const [landed, own] = res.ok ? lines(res.value) : [];
  return landed !== undefined && landed === own;
}

/** The commit that `ref` names, in the main checkout or, with `inTree`, in a worktree; null on failure. */
async function revParse(
  runner: GitRunner,
  root: string,
  inTree: string | null,
  ref: string,
): Promise<string | null> {
  const scope = inTree === null ? [] : ["-C", inTree];
  const sha = await git(runner, root, [...scope, "rev-parse", ref]);
  return sha.ok ? sha.value.trim() : null;
}

/** The remote tip that `save` verified for a branch that exists; null when there is no save step. */
async function savedTip(
  exists: boolean,
  save: (() => Promise<Result<string | null, string>>) | undefined,
): Promise<Result<string | null, string>> {
  return exists && save !== undefined ? save() : ok(null);
}

/**
 * Whether `ref` holds work that is not saved: not on the remote tip that was just verified, and
 * not on the default branch, by the recorded landing or by the merge test.
 */
async function holdsUnsaved(
  runner: GitRunner,
  at: {
    readonly root: string;
    readonly base: string;
    readonly landing: string | null;
    readonly savedTip: string | null;
  },
  inTree: string | null,
  ref: string,
): Promise<Result<boolean, string>> {
  const { root, base, landing, savedTip } = at;
  const exact = await landedExactly(runner, { root, inTree, defaultBase: base }, landing, ref);
  const work = exact === null ? await holdsWork(runner, root, inTree, base, ref) : ok(!exact);
  // Work that the actual remote holds in full is saved there.
  if (!work.ok || !work.value || savedTip === null) return work;
  return ok((await revParse(runner, root, inTree, ref)) !== savedTip);
}

/**
 * The reason the worktree holds unsaved work, or null when it holds none. `landing` is the
 * recorded landing of the row's repository.
 */
async function unsavedWork(
  row: WorktreeRow,
  root: string,
  machine: MachineReads,
  landing: string | null,
  save?: () => Promise<Result<string | null, string>>,
): Promise<Result<string | null, string>> {
  const { runner, dirTest } = machine;
  // `save` is set only for a Done card, so it also says which files of devd are not work.
  const changed = await hasChanges(row, root, machine, save !== undefined);
  if (!changed.ok) return changed;
  if (changed.value) return ok("the worktree has changes that are not saved");
  const branchRef = `refs/heads/${row.branch}`;
  const hasBranch = await refExists(runner, root, branchRef);
  if (!hasBranch.ok) return hasBranch;
  const base = await defaultRef(runner, root, row.machine);
  if (!base.ok) return base;
  // Whether the work has landed or not, a Done branch goes only after the remote holds its tip.
  const saved = await savedTip(hasBranch.value, save);
  const at = { root, base: base.value, landing, savedTip: saved.ok ? saved.value : null };
  const holds = (inTree: string | null, ref: string) => holdsUnsaved(runner, at, inTree, ref);
  if (hasBranch.value) {
    const held = await holds(null, branchRef);
    if (!held.ok) return held;
    if (held.value) return ok(`the branch has commits not on ${base.value}`);
    if (!saved.ok) return ok(`the branch is not on the remote: ${saved.error}`);
  }
  return headUnsaved(row.path, dirTest, holds, base.value);
}

/** The reason the worktree's HEAD holds unsaved work, or null; a directory that is gone holds none. */
async function headUnsaved(
  path: string,
  dirTest: DirTest,
  holds: (inTree: string | null, ref: string) => Promise<Result<boolean, string>>,
  base: string,
): Promise<Result<string | null, string>> {
  const present = await dirTest(path);
  if (!present.ok || !present.value) return present.ok ? ok(null) : present;
  const head = await holds(path, "HEAD");
  if (!head.ok) return head;
  return ok(head.value ? `the worktree HEAD has commits not on ${base}` : null);
}

/**
 * Removes one leftover worktree when it holds no unsaved work. A directory that is already
 * gone is removed too, so a removal that stopped half way is finished. Returns null when
 * removed, else the reason it was kept.
 */
export async function removeIfSaved(
  row: WorktreeRow,
  store: Store,
  machine: MachineReads,
  ledger: MergeTimes = localLedger(store),
  beforeForget?: () => Promise<Result<void, string>>,
  save?: () => Promise<Result<string | null, string>>,
): Promise<Result<string | null, string>> {
  const { runner, dirTest, guard } = machine;
  const root = mainCheckout(row.path, row.clone_root);
  if (!root.ok) return root;
  const landing = await landingOf(row, ledger);
  if (!landing.ok) return landing;
  const unsaved = await unsavedWork(row, root.value, machine, landing.value, save);
  if (!unsaved.ok) return unsaved;
  if (unsaved.value !== null) return ok(unsaved.value);
  // The caller decided that an inherited worktree is released; removeWorktree refuses a held one.
  const remove = () =>
    removeWorktree({ ...row, retained: false }, store, runner, dirTest, beforeForget);
  const res = await (guard === undefined ? remove() : guard(remove));
  return res.ok ? ok(null) : res;
}

/** Runs the removal step of one row; the caller may hold a lock and check the row again around it. */
type RemovalGuard = (act: () => Promise<Result<void, string>>) => Promise<Result<void, string>>;

/**
 * True for a worker with no live session that is not recorded as stopped or stopping. The
 * refresh asks only a worker with a live session, so an idle one is judged by its power record.
 */
function idleAndOn(store: Store, machine: string): boolean {
  if (store.listSessions().some((s) => s.machine === machine && s.status !== "gone")) return false;
  return (store.getMachinePower(machine)?.state ?? "running") === "running";
}

/** A worker that may be asked: it answered this call's refresh, or it is idle and on. */
function askableWorker(store: Store, answered: readonly string[] | undefined) {
  const set = new Set(answered ?? []);
  return (machine: string) => set.has(machine) || idleAndOn(store, machine);
}

/**
 * The rows of cards whose Engineer is gone and whose card is over by `readCardState`,
 * on HQ and on the workers that can be asked: one in `answered`, or one with no live session
 * that is not recorded as stopped or stopping. A worker with a live session that did not
 * answer this call's refresh is not asked. A card that is open, landed or unknown keeps every
 * worktree, retained or not.
 */
function landedLeftovers(
  deps: AdmissionDeps & { readonly answered?: readonly string[] },
  warnings: string[],
): WorktreeRow[] {
  // One read of the sessions for all rows; the newest Engineer of a card comes last.
  const engineers = new Map<string, SessionRow>();
  for (const s of deps.store.listSessions())
    if (s.role === "engineer" && s.card_id !== null) engineers.set(s.card_id, s);
  const askable = askableWorker(deps.store, deps.answered);
  const states = new Map<string, CardState>();
  const leftovers: WorktreeRow[] = [];
  for (const row of deps.store.listWorktrees()) {
    if (row.machine !== HQ && !askable(row.machine)) continue;
    if (!isLeftover(engineers, row)) continue;
    let state = states.get(row.card_id);
    if (state === undefined) {
      state = readCardState(row.card_id, deps, warnings);
      states.set(row.card_id, state);
    }
    if (state === "over") leftovers.push(row);
  }
  return leftovers;
}

const LIST_PRESENT = 'for p in "$@"; do [ -d "$p" ] && printf "%s\\n" "$p"; done; ';
const BUILD_PRUNE = "docker builder prune -f --filter until=24h";
const IMAGE_PRUNE = "docker image prune -a -f --filter until=24h";

const COMPOSE_DIR = "com.docker.compose.project.working_dir";

/**
 * Runs `body` (the text of an `sh -c` script) under `timeout -s KILL` in the background, waits
 * for it, then sends KILL to its process group. GNU timeout kills every process of the step;
 * uutils timeout kills only its direct child. Both make `timeout` the leader of its own group,
 * so the group kill leaves nothing alive after the limit. Exit 1 only when the limit killed
 * the step (137 with GNU, 124 with uutils); a failed docker call stays silent.
 */
function limitedStep(limitS: number, body: string): string {
  return (
    `timeout -s KILL ${limitS} sh -c '${body}' sh "$@" >/dev/null 2>&1 & t=$!; { wait $t; } 2>/dev/null; r=$?; ` +
    `kill -KILL -$t 2>/dev/null; case $r in 124|137) false;; *) true;; esac`
  );
}
/**
 * Removes each container whose compose directory is gone: its owner cannot stop it through
 * compose any more, and it keeps its image from the prune. The arguments are the machine's
 * protected paths: a container whose directory is one of them, holds one or sits inside one is
 * never removed, even when the directory is missing. The directory is tested just before each
 * removal, so a stack in a directory that exists is never touched. Volumes stay. Prints
 * nothing. After `limitS` seconds, under the command timeout, every process of the step is
 * killed: SIGTERM would end only the shell and leave a docker call running.
 */
export function orphanContainers(limitS = 45): string {
  return limitedStep(
    limitS,
    `docker ps -aq --filter label=${COMPOSE_DIR} | while read -r c; do ` +
      `d=$(docker inspect -f "{{index .Config.Labels \\"${COMPOSE_DIR}\\"}}" "$c"); k=; ` +
      `for p in "$@"; do case "$d" in "$p"|"$p"/*) k=1;; esac; case "$p" in "$d"/*) k=1;; esac; done; ` +
      `[ -z "$k" ] && [ -n "$d" ] && [ ! -d "$d" ] && docker rm -f "$c"; done`,
  );
}

/** Prints each path that is a directory. */
export const PRESENT_SCRIPT = `${LIST_PRESENT}true`;

/**
 * Removes the containers whose compose directory is gone (see `orphanContainers`; the
 * arguments are the protected paths), in the foreground. Then it starts a prune of the docker
 * build cache that no build used for a day, and on a worker where every session is gone also
 * of the images older than a day that no container uses. The prune is detached and its result
 * is not read. It runs after the worktrees are removed, so the containers of a worktree removed
 * in this pass go with it. It fails only when the container step does.
 */
export function cleanupScript(idle: boolean): string {
  const prune = idle ? `${BUILD_PRUNE}; ${IMAGE_PRUNE}` : BUILD_PRUNE;
  return `${orphanContainers()}; o=$?; (nohup sh -c '${prune}' >/dev/null 2>&1 &); [ "$o" -eq 0 ]`;
}

function notCleaned(
  machine: string,
  res: Awaited<ReturnType<typeof execOn>>,
  what = "worktrees",
): string | null {
  if (res.ok && res.value.exitCode === 0) return null;
  const why = res.ok ? res.value.stderr.trim() || `exit ${res.value.exitCode}` : res.error;
  return `${what} on ${machine} not cleaned: ${why}`;
}

/** True when one path is the other or holds it. */
const overlaps = (a: string, b: string) =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * The stack paths on `machine`. `held` is protected: the directory of each session that is
 * not gone, and the path of each kept row (retained, or of a card with such a session). `idle`
 * is the path of every other row.
 */
function stackPaths(store: Store, machine: string): { held: string[]; idle: string[] } {
  const live = store.listSessions().filter((s) => s.machine === machine && s.status !== "gone");
  const liveCards = new Set(live.flatMap((s) => (s.card_id === null ? [] : [s.card_id])));
  const rows = store.listWorktrees().filter((w) => w.machine === machine);
  const idle = (w: WorktreeRow) => w.retained !== true && !liveCards.has(w.card_id);
  const held = [...live.map((s) => s.cwd), ...rows.filter((w) => !idle(w)).map((w) => w.path)];
  return { held, idle: rows.filter(idle).map((w) => w.path) };
}

/**
 * The worktree paths on `machine` whose containers may be stopped: rows not retained, of a card
 * with no session other than gone on the machine. A path is kept when it holds or sits inside a
 * protected path: the directory of such a session, or a kept row's worktree.
 */
export function idleStackPaths(store: Store, machine: string): string[] {
  const { held, idle } = stackPaths(store, machine);
  return idle.filter((path) => !held.some((p) => overlaps(p, path)));
}

/**
 * Stops each running container whose compose directory is one of the arguments or under one,
 * unless a process runs in that argument path (a gate or push): its working directory is the
 * path or under it, read from `$DEVD_PROC` (default `/proc`) when the stop runs. This script,
 * its parents and its children do not count. A process whose directory cannot be read is
 * ignored: a gate runs under our user, so its directory is readable. A ` (deleted)` suffix is
 * dropped. Nothing is removed, so a resumed Engineer starts its stack again. Prints nothing.
 * After `limitS` seconds, under the command timeout, every process of the step is killed.
 */
export function stopStacksScript(limitS = 45): string {
  const busy = [
    `R=\${DEVD_PROC:-/proc}; skip=" $$ $PPID "; q=$PPID;`,
    `while [ -r "$R/$q/status" ]; do`,
    `q=$(while read -r k v; do [ "$k" = PPid: ] && echo "$v"; done < "$R/$q/status");`,
    `[ "\${q:-0}" -gt 1 ] 2>/dev/null || break; skip="$skip$q "; done;`,
    `busy() { case "$nb" in *"|$1|"*) return 1;; esac; case "$bz" in *"|$1|"*) return 0;; esac;`,
    `read -r me _ < /proc/self/stat; for e in "$R"/[0-9]*; do n=\${e#"$R"/}; pp=;`,
    `case "$skip" in *" $n "*) continue;; esac;`,
    `w=$(readlink "$e/cwd" 2>/dev/null) || continue; w=\${w% (deleted)};`,
    `case "$w" in "$1"|"$1"/*) ;; *) continue;; esac;`,
    `[ -r "$e/status" ] && while read -r k v; do [ "$k" = PPid: ] && pp=$v; done < "$e/status";`,
    `[ "$pp" = $$ ] || [ "$pp" = "$me" ] && continue; bz="$bz|$1|"; return 0; done; nb="$nb|$1|"; return 1; };`,
  ].join(" ");
  return limitedStep(
    limitS,
    `${busy} docker ps -q --filter label=${COMPOSE_DIR} | while read -r c; do ` +
      `d=$(docker inspect -f "{{index .Config.Labels \\"${COMPOSE_DIR}\\"}}" "$c"); ` +
      `for p in "$@"; do case "$d" in "$p"|"$p"/*) busy "$p" || docker stop "$c"; break;; esac; done; done`,
  );
}

/** The transport deadline of one stop call; the calls run in parallel, so it bounds the step. */
const STOP_TIMEOUT_MS = 50_000;

/**
 * Stops the stacks of cards with no live session on each worker that the probe found, or
 * that may be asked (see `askableWorker`). A worker whose probe failed is not asked again. A
 * landed leftover's path is named only when the probe found it. The calls run in parallel.
 */
async function stopIdleStacks(
  leftovers: readonly WorktreeRow[],
  present: ReadonlyMap<string, ReadonlySet<string>>,
  deps: MachineDeps & { readonly store: Store; readonly answered?: readonly string[] },
  warnings: string[],
): Promise<void> {
  const askable = askableWorker(deps.store, deps.answered);
  const probed = new Set(leftovers.map((r) => r.machine));
  const leftoverPaths = new Set(leftovers.map((r) => `${r.machine}\0${r.path}`));
  const machines = new Set(deps.store.listWorktrees().map((w) => w.machine));
  const calls: Promise<string | null>[] = [];
  for (const machine of machines) {
    if (machine === HQ) continue;
    const found = present.get(machine);
    if (found === undefined && (probed.has(machine) || !askable(machine))) continue;
    const paths = idleStackPaths(deps.store, machine).filter(
      (p) => !leftoverPaths.has(`${machine}\0${p}`) || (found?.has(p) ?? false),
    );
    if (paths.length === 0) continue;
    const argv = ["sh", "-c", stopStacksScript(), "sh", ...paths];
    calls.push(
      execOn(machine, deps.transport, argv, STOP_TIMEOUT_MS).then((res) =>
        notCleaned(machine, res),
      ),
    );
  }
  for (const bad of await Promise.all(calls)) if (bad !== null) warnings.push(bad);
}

/**
 * Removes the containers whose compose directory is gone on every worker that may be asked
 * (see `askableWorker`), named in the store's session, worktree or machine-power rows. A
 * worker whose probe answered gets the full clean-up; a worker whose probe failed is not asked
 * again; any other gets only the container step. HQ is never asked. The calls run in parallel,
 * and one that fails is a warning.
 */
async function cleanWorkers(
  leftovers: readonly WorktreeRow[],
  present: ReadonlyMap<string, ReadonlySet<string>>,
  deps: MachineDeps & { readonly store: Store; readonly answered?: readonly string[] },
  warnings: string[],
): Promise<void> {
  const { store } = deps;
  const askable = askableWorker(store, deps.answered);
  const probed = new Set(leftovers.map((r) => r.machine));
  const sessions = store.listSessions();
  const busy = new Set(sessions.flatMap((s) => (s.status === "gone" ? [] : [s.machine])));
  const machines = new Set([
    ...present.keys(),
    ...sessions.map((s) => s.machine),
    ...store.listWorktrees().map((w) => w.machine),
    ...store.listMachinePower().map((m) => m.machine),
  ]);
  const calls: Promise<string | null>[] = [];
  for (const machine of machines) {
    if (machine === HQ) continue;
    const full = present.has(machine);
    if (!full && (probed.has(machine) || !askable(machine))) continue;
    const script = full ? cleanupScript(!busy.has(machine)) : orphanContainers();
    const argv = ["sh", "-c", script, "sh", ...new Set(stackPaths(store, machine).held)];
    const limit = full ? GIT_TIMEOUT_MS : STOP_TIMEOUT_MS;
    calls.push(
      execOn(machine, deps.transport, argv, limit).then((res) =>
        notCleaned(machine, res, "orphan containers"),
      ),
    );
  }
  for (const bad of await Promise.all(calls)) if (bad !== null) warnings.push(bad);
}

/**
 * The row paths that exist, per worker, read by one command on each. A worker whose command
 * fails is a warning and has no entry.
 */
async function presentOnWorkers(
  rows: readonly WorktreeRow[],
  deps: MachineDeps & { readonly store: Store },
  warnings: string[],
): Promise<Map<string, Set<string>>> {
  const byMachine = new Map<string, string[]>();
  for (const row of rows)
    if (row.machine !== HQ)
      byMachine.set(row.machine, [...(byMachine.get(row.machine) ?? []), row.path]);
  const present = new Map<string, Set<string>>();
  for (const [machine, paths] of byMachine) {
    const argv = ["sh", "-c", PRESENT_SCRIPT, "sh", ...paths];
    const res = await execOn(machine, deps.transport, argv, GIT_TIMEOUT_MS);
    const bad = notCleaned(machine, res);
    if (bad !== null) warnings.push(bad);
    else if (res.ok) present.set(machine, new Set(lines(res.value.stdout)));
  }
  return present;
}

/** What the sweep needs to clear the private git folder of an Engineer on HQ. */
type LocalReads = {
  readonly env: NodeJS.ProcessEnv;
  readonly logger: Logger;
  /** The runner of this machine, which scans for the session. */
  readonly runner: SessionRunner;
};
type LocalPrivate = {
  readonly lockDir: string;
  readonly clock: Clock;
  /** Without it a row with a private folder is kept. */
  readonly reads?: LocalReads | undefined;
};

/**
 * The check and the removal of the private git folder of the newest ordinary Engineer of an HQ
 * row, for Claude and Codex alike. A row whose session has no staging record is cleaned as before.
 * The session must be gone and absent from a strict scan of this machine, as the proof that no
 * process can still write; the check runs only while the worktree exists.
 */
async function prepareLocalPrivateCleanup(
  row: WorktreeRow,
  deps: { readonly store: Store },
  local: LocalPrivate,
): Promise<Result<(() => Promise<Result<void, string>>) | undefined, string>> {
  const engineer = deps.store
    .listSessions()
    .findLast(
      (session) =>
        session.role === "engineer" &&
        session.card_id === row.card_id &&
        session.machine === HQ &&
        session.cwd === row.path &&
        session.verifier !== true &&
        session.tester !== true,
    );
  // A record is named by a UUID; any other session id cannot have one.
  if (engineer === undefined || !/^[0-9a-f-]{36}$/.test(engineer.session_id)) return ok(undefined);
  const record = await readCodexStagingRecord(local.lockDir, engineer.session_id, row.path);
  if (!record.ok) return err(record.error);
  if (record.value === null) return ok(undefined);
  if (engineer.status !== "gone") return err("the private git folder's session is not gone");
  const reads = local.reads;
  if (reads === undefined)
    return err("no scan of this machine's sessions proves that the session has ended");
  const scan = reads.runner.machineSessionsStrict ?? reads.runner.machineSessions;
  const shown = await scan.call(reads.runner);
  if (!shown.ok)
    return err(`the scan of this machine's sessions failed: ${describeSessionError(shown.error)}`);
  if (shown.value.some((session) => session.sessionId === engineer.session_id))
    return err("the private git folder's session is still running");
  const id = engineer.session_id;
  if (isDirectory(row.path)) {
    const checked = await checkCodexStagingCleanup(
      local.lockDir,
      id,
      row.path,
      { clock: local.clock, logger: reads.logger },
      reads.env,
    );
    if (!checked.ok) return err(checked.error);
  }
  return ok(() => discardCodexStaging(local.lockDir, id, row.path));
}

async function prepareRemoteCodexCleanup(
  row: WorktreeRow,
  present: boolean,
  deps: MachineDeps & { readonly store: Store },
  local: LocalPrivate,
): Promise<Result<(() => Promise<Result<void, string>>) | undefined, string>> {
  if (row.machine === HQ) return prepareLocalPrivateCleanup(row, deps, local);
  const engineer = deps.store
    .listSessions()
    .findLast(
      (session) =>
        session.role === "engineer" &&
        session.card_id === row.card_id &&
        session.machine === row.machine &&
        session.cwd === row.path &&
        session.verifier !== true &&
        session.tester !== true,
    );
  if (engineer === undefined || !usesCodexSession(engineer)) return ok(undefined);
  const transport = deps.transport;
  const attemptHash = deps.store.sessionSecretHash(engineer.session_id);
  if (
    engineer.status !== "gone" ||
    engineer.exit_reason !== "done" ||
    !cleaned(engineer, deps.store) ||
    transport === undefined ||
    attemptHash === null
  )
    return err("Codex completion and unit cleanup have not been confirmed");
  const checkWorker = async (check: boolean) => {
    const result = await cleanCodexAttemptCall(transport, row.machine, {
      session_id: engineer.session_id,
      attempt_hash: attemptHash,
      check,
    });
    if (!result.ok) return err(result.error.detail);
    return result.value.result === "cleaned" ? ok(undefined) : err(result.value.reason);
  };
  const checked = present ? await checkWorker(true) : ok(undefined);
  return checked.ok ? ok(() => checkWorker(false)) : checked;
}

/** The tip that the actual remote holds for a branch, read with ls-remote; null when it has none. */
async function remoteTip(
  runner: GitRunner,
  root: string,
  branch: string,
): Promise<Result<string | null, string>> {
  const res = await git(runner, root, ["ls-remote", "origin", `refs/heads/${branch}`]);
  if (!res.ok) return res;
  const [first] = lines(res.value);
  return ok(first === undefined ? null : (first.split(/\s+/)[0] ?? null));
}

/**
 * Makes sure the actual remote holds the full tip of a Done card's branch: reads the remote,
 * pushes when its tip differs, and reads it again. A tracking ref or the mere existence of a
 * remote branch is no proof. Returns the tip held, or null when there is no local branch.
 */
async function saveBranchOnRemote(
  row: WorktreeRow,
  runner: GitRunner,
): Promise<Result<string | null, string>> {
  const root = mainCheckout(row.path, row.clone_root);
  if (!root.ok) return root;
  const origin = await runner({
    cwd: root.value,
    args: ["remote", "get-url", "origin"],
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (!origin.ok) return origin;
  if (origin.value.exitCode !== 0) return err("the repo has no origin to hold the branch");
  const ref = `refs/heads/${row.branch}`;
  const found = await refExists(runner, root.value, ref);
  if (!found.ok || !found.value) return found.ok ? ok(null) : found;
  const local = await git(runner, root.value, ["rev-parse", ref]);
  if (!local.ok) return local;
  const tip = local.value.trim();
  const before = await remoteTip(runner, root.value, row.branch);
  if (!before.ok) return before;
  if (before.value === tip) return ok(tip);
  const pushed = await git(runner, root.value, ["push", "origin", `${ref}:${ref}`]);
  if (!pushed.ok) return pushed;
  const after = await remoteTip(runner, root.value, row.branch);
  if (!after.ok) return after;
  return after.value === tip ? ok(tip) : err(`the remote does not hold ${tip} for ${row.branch}`);
}

/** Whether the row's branch still exists in its repo; a git failure counts as yes, so nothing is lost. */
async function branchRemains(row: WorktreeRow, deps: MachineDeps): Promise<boolean> {
  const root = mainCheckout(row.path, row.clone_root);
  if (!root.ok) return false;
  const found = await refExists(
    runnerFor(row.machine, deps),
    root.value,
    `refs/heads/${row.branch}`,
  );
  return !found.ok || found.value;
}

/** The step that puts a Done card's branch on the remote; a failed push writes its one event. */
function branchSaver(row: WorktreeRow, deps: MachineDeps & { readonly store: Store }) {
  return async () => {
    const runner = runnerFor(row.machine, deps);
    const saved = await saveBranchOnRemote(row, runner);
    if (!saved.ok) await reportPushFailure(row, runner, deps.store, saved.error);
    return saved;
  };
}

/** Writes one event for a failed push; a later pass at the same card, branch and tip writes none. */
async function reportPushFailure(
  row: WorktreeRow,
  runner: GitRunner,
  store: Store,
  error: string,
): Promise<void> {
  const root = mainCheckout(row.path, row.clone_root);
  const tip = root.ok
    ? await git(runner, root.value, ["rev-parse", `refs/heads/${row.branch}`])
    : root;
  const data = { card: row.card_id, branch: row.branch, tip: tip.ok ? tip.value.trim() : "" };
  if (!store.eventExists("worktree.branch-push-failed", data))
    store.appendEvent("worktree.branch-push-failed", { ...data, error });
}

/**
 * Removes one landed leftover. `paths` holds the directories that exist on the row's worker,
 * or null for an HQ row. A worker row whose directory is gone is only deleted from the store.
 */
async function sweepLeftover(
  row: WorktreeRow,
  paths: Set<string> | null,
  deps: MachineDeps & { readonly store: Store },
  ledger: MergeTimes,
  removed: string[],
  warnings: string[],
  guard: RemovalGuard,
  local: LocalPrivate,
): Promise<void> {
  const present = paths === null || paths.has(row.path);
  const prepared = await prepareRemoteCodexCleanup(row, present, deps, local);
  if (!prepared.ok) {
    warnings.push(`${row.card_id}: kept: ${prepared.error}`);
    return;
  }
  const cleanup = prepared.value;
  const done = isDoneCard(row.card_id, deps.store);
  // A Done card's branch may remain after its directory is gone: it is pushed and deleted below.
  if (cleanup === undefined && !present && !(done && (await branchRemains(row, deps)))) {
    const forgotten = await guard(async () => {
      deps.store.deleteWorktree(row.card_id, row.machine, row.repo_key ?? "");
      return ok(undefined);
    });
    if (!forgotten.ok) warnings.push(`${row.card_id}: ${forgotten.error}`);
    return;
  }
  const save = done ? branchSaver(row, deps) : undefined;
  const res = await removeIfSaved(
    row,
    deps.store,
    {
      runner: runnerFor(row.machine, deps),
      dirTest: dirTestFor(row.machine, deps),
      readText: readTextFor(row.machine, deps),
      guard,
    },
    ledger,
    cleanup,
    save,
  );
  if (!res.ok) warnings.push(`${row.card_id}: ${res.error}`);
  else if (res.value === null) {
    // A row whose directory was already gone is only forgotten, as before.
    if (present) removed.push(row.card_id);
  } else warnings.push(`${row.card_id}: kept: ${res.value}`);
}

/** Whether the row is still a landed leftover: it is stored, its Engineer is gone and its card is over. */
function stillLeftover(row: WorktreeRow, deps: AdmissionDeps): boolean {
  const stored = deps.store
    .listWorktrees()
    .some(
      (w) =>
        w.card_id === row.card_id &&
        w.machine === row.machine &&
        (w.repo_key ?? "") === (row.repo_key ?? ""),
    );
  if (!stored) return false;
  const engineers = new Map<string, SessionRow>();
  for (const s of deps.store.listSessions())
    if (s.role === "engineer" && s.card_id !== null) engineers.set(s.card_id, s);
  return isLeftover(engineers, row) && readCardState(row.card_id, deps, []) === "over";
}

/**
 * Removes the worktree and branch of each card that landed and is over (Done or Canceled),
 * whose Engineer session is gone and whose worktree holds no unsaved work. The merge time,
 * the landing and the card state are read from the local store, so only HQ runs it. A kept
 * worktree is a warning. The reads of git and of the workers hold no lock. The sessions lock is
 * held for one step at a time: the stop of idle stacks, one removal (after it checks that the row
 * is still a leftover), the worker clean-up. Before it takes the lock again it waits one lock
 * poll interval, so a session start that waits gets the lock. A removal that fails is a
 * warning; the other cards are still processed.
 */
export async function removeLandedWorktrees(
  deps: Pick<WorktreeDeps, "store" | "git" | "clock" | "lockDir"> & {
    /** Reaches a worker machine's git. */
    readonly transport: Transport | undefined;
    /** The worker machines that answered this call's session refresh. A worker with no live session that is on is also asked. */
    readonly answered?: readonly string[];
    /** This machine's runner, environment and logger, which the private git folder check needs. */
    readonly local?: LocalReads;
  },
): Promise<{ readonly removed: string[]; readonly warnings: string[] }> {
  const removed: string[] = [];
  const warnings: string[] = [];
  const ledger = localLedger(deps.store);
  let lockLost = false;
  let first = true;
  // Runs `act` under the sessions lock, which is free again when it returns.
  const locked = async <T>(act: () => Promise<T>): Promise<Result<T, string>> => {
    if (lockLost) return err("the sessions lock was not taken");
    if (!first) await deps.clock.sleep(LOCK_POLL_MS);
    first = false;
    const lock = await sessionsLock(deps);
    if (!lock.ok) {
      lockLost = true;
      warnings.push(`worktrees not cleaned: ${lock.error}`);
      return err(lock.error);
    }
    try {
      return ok(await act());
    } finally {
      lock.value.release();
    }
  };
  const leftovers = landedLeftovers(deps, warnings);
  const present = await presentOnWorkers(leftovers, deps, warnings);
  // Before the removals, so a worktree removed below still has its stack stopped.
  await locked(() => stopIdleStacks(leftovers, present, deps, warnings));
  for (const row of leftovers) {
    if (lockLost) break;
    const paths = row.machine === HQ ? null : present.get(row.machine);
    if (paths === undefined) continue;
    const guard: RemovalGuard = async (act) => {
      const res = await locked(async () =>
        stillLeftover(row, deps) ? act() : err("kept: the card or its worktree changed meanwhile"),
      );
      return res.ok ? res.value : res;
    };
    const local = { reads: deps.local, lockDir: deps.lockDir, clock: deps.clock };
    await sweepLeftover(row, paths, deps, ledger, removed, warnings, guard, local);
  }
  await locked(() => cleanWorkers(leftovers, present, deps, warnings));
  return { removed, warnings };
}

/**
 * Makes the worktree of a reopened card on a new branch at the default branch tip, not at an old
 * session commit. The clone may be behind origin, as a worker's is: the tip is fetched first.
 */
async function recreateAtTip(
  runner: GitRunner,
  root: string,
  cwd: string,
  branch: string,
  card: string,
): Promise<Result<boolean, string>> {
  const fetched = await fetchTip(root, HQ, runner);
  if (!fetched.ok) return fetched;
  const base = await defaultRef(runner, root);
  if (!base.ok) return base;
  const pruned = await git(runner, root, ["worktree", "prune"]);
  if (!pruned.ok) return pruned;
  const made = await git(runner, root, ["worktree", "add", "-b", branch, cwd, base.value]);
  if (!made.ok) return made;
  return markOrRemove(runner, root, cwd, card);
}

/**
 * Makes the missing worktree of a gone Engineer again, on its card branch at the branch
 * head, so the resume can go on. A path that exists is never touched, whatever it holds.
 * A reopened card with no branch gets a new one at the default branch tip.
 * Returns true when it made the worktree and false when the path already exists; an error
 * names the path and the branch when neither exists, and git's reason when git fails.
 */
export async function recreateWorktree(
  row: Pick<SessionRow, "cwd" | "card_id">,
  runner: GitRunner,
  reopened = false,
  cloneRoot?: string,
): Promise<Result<boolean, string>> {
  if (isDirectory(row.cwd)) return ok(false);
  const card = row.card_id;
  if (card === null) return ok(false);
  // A path outside a repo's worktree directory has no repo to make it in: the resume refuses it as missing.
  const root = mainCheckout(row.cwd, cloneRoot);
  if (!root.ok) return ok(false);
  const branch = worktreeBranch(card);
  const found = await refExists(runner, root.value, `refs/heads/${branch}`);
  if (!found.ok) return found;
  if (!found.value) {
    if (!reopened) return err(`worktree ${row.cwd} is missing and branch ${branch} does not exist`);
    return recreateAtTip(runner, root.value, row.cwd, branch, card);
  }
  // The path is gone, but git may still list it, and then it refuses to add the branch again.
  const pruned = await git(runner, root.value, ["worktree", "prune"]);
  if (!pruned.ok) return pruned;
  const added = await git(runner, root.value, ["worktree", "add", row.cwd, branch]);
  if (!added.ok) return added;
  return markOrRemove(runner, root.value, row.cwd, card);
}

/** Marks the worktree just made; on failure removes it again, as it would stay unmarked for good. */
async function markOrRemove(
  runner: GitRunner,
  root: string,
  cwd: string,
  card: string,
): Promise<Result<boolean, string>> {
  const marked = await git(runner, cwd, markArgs(card));
  if (marked.ok) return ok(true);
  await git(runner, root, ["worktree", "remove", "--force", cwd]);
  return err(`could not mark the worktree ${cwd}: ${marked.error}`);
}
