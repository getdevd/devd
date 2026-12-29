import { join } from "node:path";
import type { Config } from "../core/config.ts";
import { cardRefSafe, isUnresolvedKey } from "../core/ids.ts";
import { selectRepository } from "../core/repositories.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { SessionRow, Store, WorktreeRow } from "../core/store.ts";
import { isReportLine } from "../core/test-report.ts";
import type { Transport } from "../remote/transport.ts";
import type { StartReply, WorkerClient } from "../remote/worker.ts";
import type { GitRunner } from "../vcs/git.ts";
import { pushIsOfRepo } from "./landed-push.ts";
import { type Placement, placeEngineer, reachableMachines } from "./place.ts";
import { sessionAddress, usesCodexSession } from "./ref.ts";
import { mainCheckout, markArgs, worktreeBranch } from "./worktree.ts";
import { dirTestFor, type ReadText, readTextFor, runnerFor, testReportIn } from "./worktrees.ts";

const GIT_TIMEOUT_MS = 60_000;

/** A session started on another machine than the one it ran on. */
export type Moved = {
  readonly handle: string;
  readonly cwd: string;
  readonly branch: string;
  /** The sha256 of the secret the new session got; the raw secret stays on its machine. */
  readonly secretHash: string;
  /** Lines for the command's output, such as the start from the default branch. */
  readonly notes: readonly string[];
};

/** What a resume on another host needs from the machines. Tests give fakes. */
export type Relocator = {
  /** The machines that answer now. */
  reachable(): Promise<ReadonlySet<string>>;
  /** Warnings about work that stays in the old worktree. */
  oldWork(row: SessionRow): Promise<string[]>;
  /**
   * Makes the worktree on the new machine from the card's remote branch and starts the
   * session in it. A failure removes the worktree it made and starts nothing.
   */
  start(row: SessionRow, to: Placement, prompt: string): Promise<Result<Moved, string>>;
};

export type RelocateDeps = {
  readonly machines: Parameters<typeof reachableMachines>[1];
  readonly transport: Transport;
  readonly worker: WorkerClient;
  readonly git: GitRunner;
  readonly version: string;
  /** Every `worktrees` row: the source row gives the branch, the destination rows give the paths that are taken. */
  readonly worktreeRows?: () => readonly WorktreeRow[];
  /**
   * The head that the newest `ship.pushed` of the session's card and repo recorded, when a
   * `card.landed` came after it. Origin at one of these heads holds no unlanded work.
   */
  readonly landedHeads?: (row: SessionRow) => readonly string[];
  /** The card text to send: the saved copy, else the tracker's. An error names the card. */
  readonly cardText: (
    card: string,
    project: string | null,
  ) => Result<CardBrief, string> | Promise<Result<CardBrief, string>>;
};

export type CardBrief = {
  readonly connection: string;
  readonly title: string;
  readonly description: string;
};

type Out = { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string };

async function run(git: GitRunner, cwd: string, args: readonly string[]) {
  return git({ cwd, args, timeoutMs: GIT_TIMEOUT_MS });
}

/** The output of a git call that must exit 0, or why it did not. */
async function must(
  git: GitRunner,
  cwd: string,
  args: readonly string[],
): Promise<Result<Out, string>> {
  const res = await run(git, cwd, args);
  if (!res.ok) return err(`git ${args.join(" ")}: ${res.error}`);
  if (res.value.exitCode !== 0)
    return err(`git ${args.join(" ")}: ${res.value.stderr.trim() || `exit ${res.value.exitCode}`}`);
  return ok(res.value);
}

/** Whether the card branch is on origin. Only a clean "no match" (exit 2) is absent. */
async function remoteBranch(
  git: GitRunner,
  repo: string,
  branch: string,
): Promise<Result<boolean, string>> {
  const args = ["ls-remote", "--exit-code", "--heads", "origin", branch];
  const res = await run(git, repo, args);
  if (!res.ok) return err(`git ${args.join(" ")}: ${res.error}`);
  if (res.value.exitCode === 0) return ok(true);
  if (res.value.exitCode === 2) return ok(false);
  return err(`git ${args.join(" ")}: ${res.value.stderr.trim() || `exit ${res.value.exitCode}`}`);
}

/** Empty (with no note) when origin already holds `head`; else null, or a note when unreadable. */
async function originHolds(
  git: GitRunner,
  cwd: string,
  where: string,
  head: string,
  listing: string,
): Promise<string[] | null> {
  const remote = listing.trim().split(/\s+/)[0] ?? "";
  if (remote === head) return [];
  const anc = await run(git, cwd, ["merge-base", "--is-ancestor", head, remote]);
  if (!anc.ok) return [`could not read the old worktree ${where}: ${anc.error}`];
  return anc.value.exitCode === 0 ? [] : null;
}

/** The rejected line of a failed push, as one line; else the first error line; else the last line. */
function pushRefusal(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const pick =
    lines.find((l) => l.startsWith("! [")) ??
    lines.find((l) => /^(error|fatal):/.test(l)) ??
    lines.at(-1) ??
    "";
  return pick.replace(/\s+/g, " ");
}

/**
 * Pushes the card branch from the old worktree, on the old machine, when origin lacks it or
 * holds an older or different head. No force, except a lease on the head that landed. Ok holds notes for reads that failed while the
 * branch is on origin; an absent branch with an unreadable worktree pushes nothing, so the
 * new machine's own check refuses. A push failure or timeout is an error.
 */
async function pushOldBranch(
  git: GitRunner,
  cwd: string,
  where: string,
  branch: string,
  landed: readonly string[] = [],
): Promise<Result<string[], string>> {
  const lsArgs = ["ls-remote", "--exit-code", "--heads", "origin", branch];
  const listed = await run(git, cwd, lsArgs);
  if (!listed.ok) return ok([`could not check origin from ${where}: ${listed.error}`]);
  const code = listed.value.exitCode;
  if (code !== 0 && code !== 2)
    return ok([
      `could not check origin from ${where}: ${listed.value.stderr.trim() || `exit ${code}`}`,
    ]);
  const absent = code === 2;
  const headArgs = ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`];
  const read = await must(git, cwd, headArgs);
  const head = read.ok ? read.value.stdout.trim() : "";
  if (head === "") {
    if (absent) return ok([]);
    return ok([
      `could not read the old worktree ${where}: ${read.ok ? `no branch ${branch}` : read.error}`,
    ]);
  }
  if (!absent) {
    const behind = await originHolds(git, cwd, where, head, listed.value.stdout);
    if (behind !== null) return ok(behind);
  }
  return pushBranch(git, cwd, where, branch, leaseOf(absent ? "" : listed.value.stdout, landed));
}

/** The head of origin when it is a head that landed, else null: no lease, no force. */
function leaseOf(listing: string, landed: readonly string[]): string | null {
  const remote = listing.trim().split(/\s+/)[0] ?? "";
  return remote !== "" && landed.includes(remote) ? remote : null;
}

/**
 * The push, with no force. Origin at a head that landed holds no unlanded work: `lease` is that
 * head, and the push replaces it only while origin still holds it.
 */
async function pushBranch(
  git: GitRunner,
  cwd: string,
  where: string,
  branch: string,
  lease: string | null,
): Promise<Result<string[], string>> {
  const force = lease === null ? [] : [`--force-with-lease=refs/heads/${branch}:${lease}`];
  const pushed = await run(git, cwd, [
    "push",
    "--no-verify",
    ...force,
    "origin",
    `${branch}:${branch}`,
  ]);
  if (!pushed.ok)
    return err(`could not push ${branch} from ${where}: ${pushed.error}; nothing was started`);
  if (pushed.value.exitCode !== 0) {
    const why = pushRefusal(pushed.value.stderr) || `exit ${pushed.value.exitCode}`;
    return err(`could not push ${branch} from ${where}: ${why}; nothing was started`);
  }
  return ok([]);
}

/** The heads that landed for the card; none when the dependency is absent. */
function landedOf(deps: RelocateDeps, row: SessionRow): readonly string[] {
  return deps.landedHeads?.(row) ?? [];
}

/**
 * The head of the newest `ship.pushed` of the session's card in its own repository, when a
 * `card.landed` of the card came after it; else none. A head pushed from another repository of
 * the card is never named: origin of this repository holds no work of that push.
 */
export function landedHeadsOf(store: Store, config: Config, row: SessionRow): readonly string[] {
  const card = row.card_id;
  const repo =
    row.project === null || card === null
      ? undefined
      : selectRepository(config, row.project, row.repo_key ?? undefined);
  if (card === null || repo === undefined || !repo.ok) return [];
  const last = store.eventsOfKind("card.landed").findLast((e) => e.data.card === card)?.id ?? 0;
  const want = {
    key: repo.value.key ?? row.repo_key ?? undefined,
    path: repo.value.path,
    cardRepos: store.cardRepos(card).length,
  };
  const pushed = store
    .eventsOfKind("ship.pushed")
    .findLast((e) => e.data.card === card && pushIsOfRepo(e.data, want));
  return pushed !== undefined && pushed.id < last && typeof pushed.data.commit === "string"
    ? [pushed.data.commit]
    : [];
}

function roleWord(row: SessionRow): string {
  return row.verifier === true ? "Verifier" : row.tester === true ? "Tester" : "Engineer";
}

/** The first message of a session that starts again on a new machine: no conversation moves. */
export function movedMessage(row: SessionRow, to: string, message: string): string {
  const branch = worktreeBranch(row.card_id ?? "");
  return [
    `You are the ${roleWord(row)} for card ${row.card_id ?? ""}, on branch ${branch}. You were on ${row.machine}, which had no free slot. You now run on ${to}, in a new worktree made from branch ${branch}. Your earlier conversation did not move; read the branch history and the card to see where you stopped.`,
    message,
  ].join("\n\n");
}

/**
 * The first message of a session that starts a new conversation, because its earlier one hit
 * the context limit or its conversation file is gone. It stays on its machine, in its worktree.
 */
export function freshConversationMessage(
  row: SessionRow,
  message: string,
  cause: "context-limit" | "file-gone" = "context-limit",
): string {
  const why =
    cause === "file-gone"
      ? "The file of your earlier conversation is gone from this machine, so it cannot continue."
      : "Your earlier conversation was stopped at the context limit.";
  // A session without a card has no card, branch or worktree to name.
  if (row.card_id === null) {
    return [
      `You are the chief of staff. ${why} You now run in a new conversation. Your earlier conversation did not move; read your handoff notes and your open messages to see where you stopped.`,
      message,
    ].join("\n\n");
  }
  const branch = worktreeBranch(row.card_id);
  return [
    `You are the ${roleWord(row)} for card ${row.card_id ?? ""}, on branch ${branch}. ${why} You now run in a new conversation, in the same worktree. Your earlier conversation did not move; read the card, the branch history and your handoff notes to see where you stopped.`,
    message,
  ].join("\n\n");
}

type Site = {
  readonly git: GitRunner;
  readonly repo: string;
  readonly path: string;
  readonly branch: string;
};

/**
 * Makes the card's worktree at `site.path` from origin's card branch. A branch that is
 * absent there, or any remote error, fails and makes nothing.
 */
async function makeWorktree(site: Site, card: string): Promise<Result<string[], string>> {
  const { git, repo, path, branch } = site;
  const onRemote = await remoteBranch(git, repo, branch);
  if (!onRemote.ok) return onRemote;
  if (!onRemote.value)
    return err(`card ${card} has no branch ${branch} on origin; nothing was started`);
  const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  const fetched = await must(git, repo, ["fetch", "origin", refspec]);
  if (!fetched.ok) return fetched;
  const added = await must(git, repo, ["worktree", "add", "-b", branch, path, `origin/${branch}`]);
  if (added.ok) {
    const marked = await must(git, path, markArgs(card));
    if (marked.ok) return ok([]);
    const undone = await removeWorktree(site);
    return err(`${marked.error}${undone}`);
  }
  const left = await removeWorktree(site);
  return err(`${added.error}${left}`);
}

/** Removes a worktree this resume made, and its branch. Returns a note for each step that failed. */
async function removeWorktree({ git, repo, path, branch }: Site): Promise<string> {
  const notes: string[] = [];
  for (const args of [
    ["worktree", "remove", "--force", path],
    ["branch", "-D", branch],
  ]) {
    const res = await must(git, repo, args);
    if (!res.ok) notes.push(res.error);
  }
  return notes.length === 0 ? "" : `; the partial worktree may remain: ${notes.join("; ")}`;
}

/** The worker's start. A failure says whether the worktree may be removed: not while a session may run in it. */
async function startOnWorker(
  deps: RelocateDeps,
  row: SessionRow,
  to: Placement,
  prompt: string,
  card: string,
  cardText: CardBrief,
): Promise<Result<Extract<StartReply, { result: "started" | "already-running" }>, Failure>> {
  const started = await deps.worker.start(to.machine, {
    attempt: row.session_id,
    card,
    project: row.project ?? "",
    ...(row.repo_key === undefined ? {} : { repo_key: row.repo_key }),
    repo_path: to.repoPath ?? "",
    prompt,
    // The moved session keeps the tools and the model its spawn chose.
    ...(row.extra_tools === undefined ? {} : { extra_tools: row.extra_tools }),
    ...(row.launch_model === undefined ? {} : { model: row.launch_model }),
    ...(row.verifier === true ? { verifier: true } : {}),
    ...(row.tester === true ? { tester: true } : {}),
    brief: "",
    card_text: cardText,
  });
  if (!started.ok) {
    const sure = started.error.kind === "not-run" || (await endedThere(deps, to, row));
    return err({
      cleanup: sure,
      text: sure
        ? `could not start on ${to.machine}: ${started.error.detail}`
        : `could not confirm the start on ${to.machine}; it may be running there: ${started.error.detail}`,
    });
  }
  if (started.value.result === "failed")
    return err({
      cleanup: true,
      text: `could not start on ${to.machine}: ${started.value.reason}`,
    });
  return ok(started.value);
}

/** After an uncertain start, stops any session the call began. True when none runs on the machine now. */
async function endedThere(deps: RelocateDeps, to: Placement, row: SessionRow): Promise<boolean> {
  try {
    const stopped = await deps.worker.stop(to.machine, row.session_id);
    return (
      stopped.ok &&
      (stopped.value.result === "stopped" ||
        stopped.value.result === "already-gone" ||
        stopped.value.result === "unknown")
    );
  } catch {
    return false;
  }
}

/** Whether nothing is at `path` on the machine yet. */
async function pathIsFree(
  deps: RelocateDeps,
  machine: string,
  path: string,
  session: string,
): Promise<Result<true, string>> {
  const there = await dirTestFor(machine, { git: deps.git, transport: deps.transport })(path);
  if (!there.ok) return err(`could not check ${machine}:${path}: ${there.error}`);
  if (there.value)
    return err(
      `${machine}:${path} already exists; nothing was started; if it holds the session's work, run devd session rehome ${session} --machine ${machine}`,
    );
  return ok(true);
}

/** The card text for the worker; a brief without a title or a description is refused. */
async function briefOf(
  deps: RelocateDeps,
  card: string,
  project: string | null,
): Promise<Result<CardBrief, string>> {
  const text = await deps.cardText(card, project);
  if (!text.ok) return text;
  if (text.value.title.trim() === "" || text.value.description.trim() === "")
    return err(`card ${card} has no card text to send; nothing was started`);
  return text;
}

export type RehomeDeps = {
  readonly machines: Parameters<typeof reachableMachines>[1] | undefined;
  readonly transport: Transport;
  readonly git: GitRunner;
};

/** What git says about one card worktree. */
type Reading = { readonly branch: string; readonly head: string; readonly ahead: number };

/** Reads a worktree's branch, head and commits ahead of the default branch (origin's HEAD). Runs no git write. */
async function readWorktree(
  git: GitRunner,
  cwd: string,
  where: string,
): Promise<Result<Reading, string>> {
  const read = async (args: readonly string[]) => {
    const res = await must(git, cwd, args);
    return res.ok ? ok(res.value.stdout.trim()) : err(`${where}: ${res.error}`);
  };
  const branch = await read(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch.ok) return branch;
  const head = await read(["rev-parse", "HEAD"]);
  if (!head.ok) return head;
  const base = await read(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (!base.ok) return base;
  const count = await read(["rev-list", "--count", `${base.value}..HEAD`]);
  if (!count.ok) return count;
  const ahead = Number(count.value);
  if (!Number.isInteger(ahead) || ahead < 0)
    return err(`${where}: git rev-list gave "${count.value}", not a count`);
  return ok({ branch: branch.value, head: head.value, ahead });
}

/** The card worktree on `machine`: its path, or why it cannot be found. */
async function findWorktree(
  deps: RehomeDeps,
  machine: string,
  project: string,
  card: string,
): Promise<Result<string, string>> {
  const clones = deps.machines?.[machine]?.repos?.[project] ?? [];
  if (clones.length === 0) return err(`${machine} has no clone for project ${project}`);
  const test = dirTestFor(machine, { git: deps.git, transport: deps.transport });
  for (const clone of clones) {
    const candidate = join(clone, ".devd", "worktrees", card);
    const there = await test(candidate);
    if (!there.ok) return err(`could not check ${machine}:${candidate}: ${there.error}`);
    if (there.value) return ok(candidate);
  }
  return err(`${machine} has no worktree for card ${card}`);
}

/** Refuses when the work on the two machines does not allow the row to move. */
function judgeHeads(
  from: { machine: string; cwd: string; r: Reading },
  to: { machine: string; r: Reading },
): string | null {
  if (from.r.ahead > 0 && to.r.ahead > 0)
    return `both worktrees hold commits ahead of the default branch: ${from.machine} at ${from.r.head}, ${to.machine} at ${to.r.head}; nothing was changed`;
  if (from.r.ahead > 0)
    return `${from.machine}:${from.cwd} holds ${from.r.ahead} commit(s) ahead of the default branch (head ${from.r.head}) and ${to.machine} holds none; nothing was changed`;
  return null;
}

/** Whether the target's commits build on the recorded head. Null when they do. */
async function divergence(
  git: GitRunner,
  path: string,
  from: { machine: string; r: Reading },
  to: { machine: string; r: Reading },
): Promise<string | null> {
  const isAncestor = (older: string, newer: string) =>
    run(git, path, ["merge-base", "--is-ancestor", older, newer]);
  let base = await isAncestor(from.r.head, to.r.head);
  // A target with no commit of its own may be behind the recorded head, which is not a fork.
  if (base.ok && base.value.exitCode === 1 && to.r.ahead === 0)
    base = await isAncestor(to.r.head, from.r.head);
  if (!base.ok) return `${to.machine}:${path}: git merge-base: ${base.error}`;
  if (base.value.exitCode === 0) return null;
  if (base.value.exitCode === 1)
    return `histories diverge: ${from.machine} at ${from.r.head}, ${to.machine} at ${to.r.head}; nothing was changed`;
  return `${to.machine}:${path}: git merge-base: ${base.value.stderr.trim() || `exit ${base.value.exitCode}`}`;
}

/**
 * Checks that the session's work is on `machine` and that the recorded machine holds none
 * the target lacks. Returns the worktree path on `machine`. Reads only: it deletes no
 * worktree and runs no git write, and any doubt is a refusal.
 */
export async function checkRehome(
  deps: RehomeDeps,
  row: SessionRow,
  machine: string,
): Promise<Result<string, string>> {
  if (usesCodexSession(row)) return err(`the Codex conversation must stay on ${row.machine}`);
  const parsed = cardRefSafe(row.card_id);
  if (row.role !== "engineer" || !parsed.success)
    return err(`${sessionAddress(row)} is not an Engineer session with a card`);
  if (row.status !== "gone") return err(`${sessionAddress(row)} is not gone; stop it first`);
  if (machine === row.machine) return err(`${sessionAddress(row)} is already on ${machine}`);
  if (machine === "hq") return err("rehome to hq is not supported");
  const branch = worktreeBranch(parsed.data);
  const path = await findWorktree(deps, machine, row.repo_key ?? row.project ?? "", parsed.data);
  if (!path.ok) return path;
  const there = { git: deps.git, transport: deps.transport };
  const targetGit = runnerFor(machine, there);
  const target = await readWorktree(targetGit, path.value, `${machine}:${path.value}`);
  if (!target.ok) return target;
  if (target.value.branch !== branch)
    return err(`${machine}:${path.value} holds ${target.value.branch}, not ${branch}`);
  const old = await readWorktree(
    runnerFor(row.machine, there),
    row.cwd,
    `${row.machine}:${row.cwd}`,
  );
  if (!old.ok) return old;
  const from = { machine: row.machine, cwd: row.cwd, r: old.value };
  const to = { machine, r: target.value };
  const refused = judgeHeads(from, to) ?? (await divergence(targetGit, path.value, from, to));
  return refused === null ? ok(path.value) : err(refused);
}

async function cleanFailedStart(failure: Failure, site: Site): Promise<Result<never, string>> {
  const left = failure.cleanup ? await removeWorktree(site) : "";
  return err(`${failure.text}${left}`);
}

/**
 * Whether the status of the old worktree shows a change. The untracked test report that the
 * repo config names is not one; the config is read only when the status is not empty.
 */
async function holdsChanges(row: SessionRow, status: string, readText: ReadText) {
  const changed = status.split("\n").filter((line) => line.trim() !== "");
  if (changed.length === 0) return false;
  const root = mainCheckout(row.cwd, row.clone_root);
  const report = await testReportIn(row.cwd, root.ok ? root.value : row.cwd, readText);
  return changed.some((line) => !isReportLine(line, report));
}

type Failure = { readonly cleanup: boolean; readonly text: string };

/**
 * Where the card's worktree goes on the destination (D2): the path is built from the key and is
 * refused when a worktree row of that machine holds it; the branch is the one of the source row.
 */
function siteOf(
  rows: readonly WorktreeRow[],
  row: SessionRow,
  machine: string,
  repo: string,
  card: string,
): Result<{ path: string; branch: string }, string> {
  if (isUnresolvedKey(card)) return err(`${card} is in the unresolved namespace; it is not moved`);
  const path = join(repo, ".devd", "worktrees", card);
  const taken = rows.find((r) => r.machine === machine && r.path === path);
  if (taken !== undefined)
    return err(`${machine}:${path} is held by the worktree row of ${taken.card_id}`);
  const key = row.repo_key ?? "";
  const own = rows.find(
    (r) => r.card_id === card && r.machine === row.machine && (r.repo_key ?? "") === key,
  );
  return ok({ path, branch: own?.branch ?? worktreeBranch(card) });
}

/** The destination `Site` of a move: placed by `siteOf`, and its path must not exist yet. */
async function freeSite(
  deps: RelocateDeps,
  rows: readonly WorktreeRow[],
  row: SessionRow,
  machine: string,
  repo: string,
  card: string,
): Promise<Result<Site, string>> {
  const placed = siteOf(rows, row, machine, repo, card);
  if (!placed.ok) return placed;
  const free = await pathIsFree(deps, machine, placed.value.path, row.name);
  if (!free.ok) return free;
  return ok({
    git: runnerFor(machine, { git: deps.git, transport: deps.transport }),
    repo,
    ...placed.value,
  });
}

export function createRelocator(deps: RelocateDeps): Relocator {
  const { transport } = deps;
  const there = { git: deps.git, transport };
  const gitOn = (machine: string) => runnerFor(machine, there);
  const worktreeRows = () => deps.worktreeRows?.() ?? [];
  return {
    async reachable() {
      return (await reachableMachines(transport, deps.machines ?? {}, deps.version)).reachable;
    },

    async oldWork(row) {
      const git = gitOn(row.machine);
      const where = `${row.machine}:${row.cwd}`;
      const warnings: string[] = [];
      const args = ["status", "--porcelain", "--untracked-files=all"];
      const status = await must(git, row.cwd, args);
      if (!status.ok) warnings.push(`could not check the old worktree ${where}: ${status.error}`);
      else if (await holdsChanges(row, status.value.stdout, readTextFor(row.machine, there)))
        warnings.push(`uncommitted work stays in the old worktree ${where}; it was not moved`);
      const ahead = await must(git, row.cwd, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
      if (!ahead.ok) warnings.push(`could not check the old worktree ${where}: ${ahead.error}`);
      else if (Number(ahead.value.stdout.trim()) > 0)
        warnings.push(`unpushed commits stay in the old worktree ${where}; they were not moved`);
      return warnings;
    },

    async start(row, to, prompt) {
      if (usesCodexSession(row)) return err(`the Codex conversation must stay on ${row.machine}`);
      const parsed = cardRefSafe(row.card_id);
      if (!parsed.success || to.repoPath === null)
        return err(`${sessionAddress(row)} has no card or ${to.machine} has no clone to start in`);
      const card = parsed.data;
      const site = await freeSite(deps, worktreeRows(), row, to.machine, to.repoPath, card);
      if (!site.ok) return site;
      const text = await briefOf(deps, card, row.project);
      if (!text.ok) return text;
      const pushed = await pushOldBranch(
        gitOn(row.machine),
        row.cwd,
        `${row.machine}:${row.cwd}`,
        site.value.branch,
        landedOf(deps, row),
      );
      if (!pushed.ok) return pushed;
      const made = await makeWorktree(site.value, card);
      if (!made.ok) return made;
      made.value.push(...pushed.value);
      // The worker finds the worktree at its path and starts the session in it.
      const started = await startOnWorker(deps, row, to, prompt, card, text.value);
      if (!started.ok) return cleanFailedStart(started.error, site.value);
      const { handle, cwd, branch, secret_hash } = started.value;
      return ok({ handle, cwd, branch, secretHash: secret_hash, notes: made.value });
    },
  };
}

/**
 * Whether stopping `alias` would strand a gone Engineer on it: a resume would find no free
 * slot on its own machine or on any other running machine. Pure; the caps are unchanged.
 */
export function stopStrands(input: {
  readonly alias: string;
  readonly machines: Parameters<typeof reachableMachines>[1];
  readonly sessions: readonly SessionRow[];
  readonly running: ReadonlySet<string>;
  readonly maxEngineers?: number | undefined;
}): boolean {
  const { alias, machines, sessions } = input;
  const live = sessions.filter((r) => r.status !== "gone");
  const latest = new Map<string, SessionRow>();
  for (const r of sessions) if (r.machine === alias && r.role === "engineer") latest.set(r.name, r);
  const waiting = [...latest.values()].filter(
    (r) => r.status === "gone" && r.exit_reason !== "done" && r.exit_reason !== "stop",
  );
  return waiting.some((row) => {
    const placed = placeEngineer({
      machines,
      project: row.repo_key ?? row.project ?? "",
      running: live,
      reachable: input.running,
      excludeHq: true,
      maxEngineers: input.maxEngineers,
    });
    // A missing clone or an unreachable machine is not a full one; only a full one strands.
    return !placed.ok && /: full \(|engineer cap/.test(placed.error);
  });
}
