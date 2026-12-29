import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { type Config, devdHome, HQ_MACHINE } from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { engineerName, storedKey } from "../core/ids.ts";
import { acquireLock } from "../core/locks.ts";
import { type Logger, MemoryLogger } from "../core/log.ts";
import { repairCardOf } from "../core/repair-records.ts";
import type { Result } from "../core/result.ts";
import {
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
  spawnDetached,
} from "../core/run.ts";
import type { BaseRedRow, Store } from "../core/store.ts";
import { startBarred } from "../sessions/place.ts";
import { failingIds } from "../verify/verify.ts";
import type { TickCtx } from "./pass.ts";

/** The events of a red base. */
export const MAIN_RED_EVENT = "main.red";
export const MAIN_GREEN_EVENT = "main.green";
export const BASE_CHECK_TIMEOUT_EVENT = "base-check.timeout";
/** Two runs on one base that disagree on a test file: a flaky check, not a red base. */
export const VERIFY_FLAKY_EVENT = "verify.flaky";

/** The check file each card keeps in its worktree. */
const CHECK_FILE = ".devd/check.json";
/** The one named hold of a card that stands on a red base. */
export const MAIN_RED_HOLD = "main-red";

/** How the check ids ran on one commit. `none`: no run was possible, so nothing is known. */
export type CheckRun =
  | {
      readonly kind: "done";
      readonly failed: readonly string[];
      /** The file that holds the output of a run with failures; absent when none was kept. */
      readonly output?: string;
    }
  | { readonly kind: "timeout" }
  | { readonly kind: "none" };

/** Runs the check ids on a clean detached checkout of `commit`, with the repo's test command. */
type CheckRunner = (commit: string, ids: readonly string[]) => Promise<CheckRun>;

/** What a base check needs from the world; each part is a seam. */
export type BaseRedDeps = {
  /** The local store: the answers of the base runs are kept here, as a cache. */
  readonly store: Store;
  /**
   * Where incidents, `verify.flaky`, `base-check.timeout` and the messages to the EM are
   * written: HQ's store. Unset, the local store is HQ's.
   */
  readonly incidents?: IncidentLedger;
  /** The stable key of the repository: its origin, the same in every clone and worktree. */
  readonly repo: string;
  readonly runner: CheckRunner;
  /** True when `ancestor` is `of` or one of its ancestors. A failed read answers false. */
  readonly isAncestor: (ancestor: string, of: string) => Promise<boolean>;
  /**
   * Runs `body` alone among every process that checks this repo; unset, it runs at once. False
   * when the turn was not won in time: nothing ran, so nothing is known.
   */
  readonly exclusive?: (body: () => Promise<void>) => Promise<boolean>;
};

/** The name that a card, a status line and the digest use for an incident. */
export function incidentId(row: Pick<BaseRedRow, "repo" | "check_id">): string {
  return `${basename(row.repo.replace(/\.git$/, ""))}:${row.check_id}`;
}

/**
 * What the base check writes about an incident, and where. The store of HQ holds it all, so
 * HQ's tick and the EM see it; a worker reaches the same writes through `devd hq-store`.
 * Each write adds nothing when it is made twice.
 */
export type IncidentLedger = {
  /** The incident row of a check, open or released; null when none. */
  readonly row: (repo: string, check: string) => Promise<BaseRedRow | null>;
  /** The open incident rows of a repo. */
  readonly openRows: (repo: string) => Promise<BaseRedRow[]>;
  /** Opens the incident of a check that has no open one: its row, `main.red` and one message. */
  readonly open: (
    repo: string,
    commit: string,
    check: string,
    evidence: string,
    /** The last lines of the output of the failed base run: a file on a worker is not read on HQ. */
    tail?: string,
  ) => Promise<void>;
  /** The tracker id of the open repair card of a repo, or null. Unset: none is known. */
  readonly repairCard?: (repo: string) => Promise<string | null>;
  /** Notes once per (repo, commit, file) that two base runs disagree. */
  readonly flaky: (
    repo: string,
    commit: string,
    file: string,
    first: string,
    second: string,
  ) => Promise<void>;
  /** Notes once per (repo, commit) that a base run did not finish in time. */
  readonly timeout: (repo: string, commit: string, ids: readonly string[]) => Promise<void>;
};

/** Opens the incident of a check in `store`; false, with no write, when it is already open. */
export function openIncident(
  store: Store,
  repo: string,
  commit: string,
  check: string,
  evidence: string,
  tail = "",
): boolean {
  if (!store.openBaseRedRow(repo, commit, check, evidence)) return false;
  store.appendEvent(MAIN_RED_EVENT, { repo, commit, check, evidence, output: tail });
  store.addDevdMessage({
    kind: "session-tell",
    type: "message",
    from: "devd",
    to: "em",
    text: `main is red: ${check} fails on ${commit.slice(0, 12)} of ${basename(repo.replace(/\.git$/, ""))}; cards on that base wait; the test is fixed at once: devd files the urgent bug card for it and starts it first; no one needs to act; evidence: ${evidence === "" ? "none" : evidence}`,
  });
  return true;
}

/** Notes once per (repo, commit) in `store` that a base run did not finish in time. */
export function noteTimeoutIn(
  store: Store,
  repo: string,
  commit: string,
  ids: readonly string[],
): void {
  const noted = store
    .eventsOfKind(BASE_CHECK_TIMEOUT_EVENT)
    .some((e) => e.data.repo === repo && e.data.commit === commit);
  if (!noted) store.appendEvent(BASE_CHECK_TIMEOUT_EVENT, { repo, commit, ids: [...ids] });
}

/** Notes once per (repo, commit, file) in `store` that two base runs disagree: one event, one message. */
export function noteFlakyIn(
  store: Store,
  repo: string,
  commit: string,
  file: string,
  first: string,
  second: string,
): void {
  const noted = store
    .eventsOfKind(VERIFY_FLAKY_EVENT)
    .some((e) => e.data.repo === repo && e.data.commit === commit && e.data.file === file);
  if (noted) return;
  store.appendEvent(VERIFY_FLAKY_EVENT, { repo, commit, file, first, second });
  store.addDevdMessage({
    kind: "session-tell",
    type: "message",
    from: "devd",
    to: "em",
    text: `flaky check: ${file} failed once and passed once on ${commit.slice(0, 12)} of ${basename(repo.replace(/\.git$/, ""))}; main is not called red and no card is held; outputs: ${first || "none"}, ${second || "none"}`,
  });
}

/** The ledger of a store that is HQ's own: HQ itself, and a machine with no HQ. */
export function localIncidents(store: Store): IncidentLedger {
  return {
    row: async (repo, check) => store.baseRed(repo, check),
    openRows: async (repo) => store.openBaseRed(repo),
    open: async (repo, commit, check, evidence, tail) => {
      openIncident(store, repo, commit, check, evidence, tail);
    },
    repairCard: async (repo) => repairCardOf(store, repo),
    flaky: async (repo, commit, file, first, second) =>
      noteFlakyIn(store, repo, commit, file, first, second),
    timeout: async (repo, commit, ids) => noteTimeoutIn(store, repo, commit, ids),
  };
}

const ledgerOf = (deps: BaseRedDeps): IncidentLedger =>
  deps.incidents ?? localIncidents(deps.store);

/** Notes that a base run did not finish in time; stores no answer. */
async function noteTimeout(
  deps: BaseRedDeps,
  commit: string,
  ids: readonly string[],
): Promise<null> {
  await ledgerOf(deps).timeout(deps.repo, commit, ids);
  return null;
}

/** What the two base runs say: the ids that failed twice, that passed, and that did each once. */
type Settled = {
  readonly red: readonly string[];
  readonly green: readonly string[];
  readonly flaky: readonly string[];
};

/**
 * Runs the ids on the commit; each named failure runs once more. An id counts as red only when
 * both runs fail it. An id that fails once and passes once is flaky: it is noted and settled
 * as neither. The ids beside a failure are settled as nothing, since a test command that stops at
 * a failure did not run them. Null when a run gave no verdict, so nothing is known.
 */
async function confirmed(
  deps: BaseRedDeps,
  commit: string,
  ids: readonly string[],
): Promise<Settled | null> {
  const first = await deps.runner(commit, ids);
  if (first.kind === "timeout") return await noteTimeout(deps, commit, ids);
  if (first.kind !== "done") return null;
  if (first.failed.length === 0) return { red: [], green: ids, flaky: [] };
  const second = await deps.runner(commit, first.failed);
  if (second.kind === "timeout") return await noteTimeout(deps, commit, first.failed);
  if (second.kind !== "done") return null;
  const red = first.failed.filter((id) => second.failed.includes(id));
  const flaky = first.failed.filter((id) => !red.includes(id));
  for (const id of flaky)
    await ledgerOf(deps).flaky(deps.repo, commit, id, first.output ?? "", second.output ?? "");
  return { red, green: [], flaky };
}

/**
 * Answers one check on one commit from the store; the ids with no stored answer run once,
 * together, and each answer is stored. A run that times out records `base-check.timeout`
 * once per (repo, commit) and stores nothing; a run that could not be made stores nothing.
 * Returns the ids that fail on the commit, and the ids that this call found flaky.
 */
async function baseCheck(
  deps: BaseRedDeps,
  commit: string,
  ids: readonly string[],
): Promise<{ readonly failed: string[]; readonly flaky: readonly string[] }> {
  const { store, repo } = deps;
  let flaky: readonly string[] = [];
  const unknown = () => ids.filter((id) => store.baseCheck(repo, commit, id) === null);
  const runMissing = async (): Promise<void> => {
    // Read again once this process has its turn: another card may have run these ids.
    const missing = unknown();
    if (missing.length === 0) return;
    const answer = await confirmed(deps, commit, missing);
    for (const id of answer?.red ?? []) store.putBaseCheck(repo, commit, id, true);
    for (const id of answer?.green ?? []) store.putBaseCheck(repo, commit, id, false);
    flaky = answer?.flaky ?? [];
  };
  if (unknown().length > 0) {
    if (deps.exclusive === undefined) await runMissing();
    else await deps.exclusive(runMissing);
  }
  return { failed: ids.filter((id) => store.baseCheck(repo, commit, id) === true), flaky };
}

/**
 * Opens the incident of each red check that has none: one row, one `main.red` event and one
 * message. A check whose row is open adds nothing, whatever its commit.
 */
async function noteRed(
  deps: BaseRedDeps,
  commit: string,
  red: readonly string[],
  evidence: string,
): Promise<void> {
  for (const check of red) {
    if (await supersededBy(deps, commit, check)) continue;
    await ledgerOf(deps).open(deps.repo, commit, check, evidence, outputTail(evidence));
  }
}

/** How many lines of the failed base run the `main.red` event keeps. */
export const TAIL_LINES = 40;

/** The last lines of the output file of a failed run; empty when none is kept or it cannot be read. */
export function outputTail(path: string): string {
  if (path === "") return "";
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") lines.pop();
    return lines.slice(-TAIL_LINES).join("\n");
  } catch {
    return "";
  }
}

/** True when the check's incident was released by a commit that is `commit` or comes after it. */
async function supersededBy(deps: BaseRedDeps, commit: string, check: string): Promise<boolean> {
  const row = await ledgerOf(deps).row(deps.repo, check);
  if (row?.state !== "released" || row.released_by === null) return false;
  return deps.isAncestor(commit, row.released_by);
}

/** The result of the base check of a failed run. */
type Classified = {
  /** The failing ids that also fail on the base. */
  readonly red: readonly string[];
  /** The failing ids that pass on the base, here or on HQ: the card's own failures. */
  readonly own: readonly string[];
  /** The failing ids that fail on an old base, while a later main commit passes them. */
  readonly stale: readonly string[];
};

/**
 * Compares the failing ids of a failed run with the base commit the card stands on. A red id
 * opens its incident once; an id that passes on the base is the card's own failure.
 */
async function classifyFailure(
  deps: BaseRedDeps,
  base: string,
  failing: readonly string[],
  evidence: string,
): Promise<Classified> {
  if (failing.length === 0) return { red: [], own: [], stale: [] };
  const { failed } = await baseCheck(deps, base, failing);
  const red: string[] = [];
  const stale: string[] = [];
  const own = failing.filter((id) => !failed.includes(id));
  for (const id of failed) {
    if (!(await supersededBy(deps, base, id))) red.push(id);
    // HQ passed the check on this very base: there is no newer base to rebase on.
    else if ((await ledgerOf(deps).row(deps.repo, id))?.released_by === base) own.push(id);
    else stale.push(id);
  }
  if (red.length > 0) await noteRed(deps, base, red, evidence);
  return { red, stale, own };
}

/** The text a held card sees. It names the incident and says nothing needs doing. */
export function holdText(row: Pick<BaseRedRow, "repo" | "check_id" | "base_commit">): string {
  return `${incidentId(row)} fails on main at ${row.base_commit.slice(0, 12)}; this card is held, not failed; nothing to fix: devd re-gates it when a later main commit passes`;
}

/** The text of a card that stands on an old red base: main passes the check again. */
function staleText(row: BaseRedRow | null): string {
  if (row === null) return "";
  return `${incidentId(row)} failed on this base, and main passes it again at ${(row.released_by ?? "").slice(0, 12)}; this card is held, not failed; nothing to fix: rebase on main and run devd verify again`;
}

/**
 * An exclusive turn among the processes of this machine that check one repo, by a file lock in
 * the devd locks folder. False when the turn was not won within the limit: nothing ran.
 */
function repoLock(
  repo: string,
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
  limitMs: number,
): NonNullable<BaseRedDeps["exclusive"]> {
  const dir = join(devdHome(env), "locks");
  const path = join(
    dir,
    `base-red-${createHash("sha1").update(repo).digest("hex").slice(0, 16)}.lock`,
  );
  return async (body) => {
    mkdirSync(dir, { recursive: true });
    const lock = await acquireLock(path, { timeoutMs: limitMs }, { clock, label: "base check" });
    if (!lock.ok) return false;
    try {
      await body();
      return true;
    } finally {
      lock.value.release();
    }
  };
}

/** One repo of the pass: its key, its newest main commit and its seams. */
export type RepoWorld = BaseRedDeps & {
  /** The newest commit of origin's default branch, or null when it cannot be read. */
  readonly newest: () => Promise<string | null>;
  /** Starts the gate of one released card in its worktree; false when none was started. */
  readonly regate?: (card: string) => boolean;
};

/**
 * The tick step. For each open incident, runs the failing checks once on the newest main commit,
 * also when the row already names that commit: a row that a worker opened has no answer here yet,
 * and a hold that only a newer commit ends would stop every newer commit. An answer that is
 * stored is not run again. A check that passes releases its row, with one `main.green` event; so
 * does one that fails once and passes once on the commit that its row names. A check that still
 * fails moves its row to the commit, with no message. A run that did not finish leaves the row as
 * it was.
 */
export async function baseRedPass(store: Store, worlds: readonly RepoWorld[]): Promise<void> {
  for (const world of worlds) {
    for (const hold of missedHolds(store).filter((h) => h.repo === world.repo)) {
      recordGreen(world, hold.check, hold.commit, [hold.card]);
      tellReleased(world, hold.commit, [hold.card]);
    }
    retryRegates(world);
  }
  for (const world of worlds) {
    const rows = store.openBaseRed(world.repo);
    if (rows.length === 0) continue;
    const newest = await world.newest();
    if (newest === null) continue;
    const due = await rowsToCheck(world, rows, newest);
    if (due.length === 0) continue;
    for (const row of due) {
      // One check a run: a test command that stops at a failure says nothing of the files after it.
      const { flaky } = await baseCheck(world, newest, [row.check_id]);
      // Main moved while the check ran: the next pass checks the new commit.
      if ((await world.newest()) !== newest) break;
      settleRow(world, row, newest, flaky.includes(row.check_id));
    }
  }
}

/** How long after a release a card that has not been gated yet is tried again. */
const REGATE_WINDOW_MS = 24 * 3600 * 1000;

/** A card of a recent release that no verify has finished since. */
type DueRegate = { readonly repo: string; readonly card: string };

/**
 * The cards of a release of the last day that no verify has finished since: the gate could not
 * start then (no worktree yet, the host deferred it) or died before it ended.
 */
function dueRegates(store: Store): DueRegate[] {
  const since = store.now() - REGATE_WINDOW_MS;
  const greens = store.eventsOfKind({ since }, MAIN_GREEN_EVENT);
  // Most passes have no release in the last day: then no attempt is read.
  if (greens.length === 0) return [];
  const attempts = store.eventsOfKind({ since }, "verify.attempt");
  const due: DueRegate[] = [];
  for (const green of greens) {
    const { repo, cards } = green.data;
    if (typeof repo !== "string" || !Array.isArray(cards)) continue;
    for (const card of cards) {
      if (typeof card !== "string") continue;
      if (!attempts.some((a) => a.data.card === card && a.at >= green.at)) due.push({ repo, card });
    }
  }
  return due;
}

/** Tries the due gates of one repo again. */
function retryRegates(world: RepoWorld): void {
  if (world.regate === undefined) return;
  for (const due of dueRegates(world.store)) if (due.repo === world.repo) world.regate(due.card);
}

/** The open rows to check on `newest`: not one of a newer commit, nor one that failed there already. */
async function rowsToCheck(
  world: RepoWorld,
  rows: readonly BaseRedRow[],
  newest: string,
): Promise<BaseRedRow[]> {
  const due: BaseRedRow[] = [];
  for (const row of rows) {
    const settled =
      row.base_commit === newest
        ? world.store.baseCheck(world.repo, newest, row.check_id) === true
        : await world.isAncestor(newest, row.base_commit);
    if (!settled) due.push(row);
  }
  return due;
}

/** Moves or releases one row from the stored answer of its check on `newest`; no answer: no change. */
function settleRow(world: RepoWorld, row: BaseRedRow, newest: string, flaky: boolean): void {
  const { store, repo } = world;
  // The row can be released and opened again at another commit while the check runs. The read and
  // the write are one transaction, so an older answer never settles the newer row.
  const unchanged = () => {
    const now = store.baseRed(repo, row.check_id);
    return now?.state === "open" && now.base_commit === row.base_commit;
  };
  const failed = store.baseCheck(repo, newest, row.check_id);
  // A row at this commit whose check failed once and passed once here is flaky: main is not red.
  if (failed === null && !(flaky && row.base_commit === newest)) return;
  if (failed) {
    if (row.base_commit === newest) return;
    store.atomicallyNow(() => {
      if (unchanged()) store.moveBaseRed(repo, row.check_id, newest, row.evidence);
    });
    return;
  }
  // The cards that this incident holds are read before the release ends their hold; `missedHolds`
  // finds a card that this read does not see.
  const held = store.atomicallyNow(() => {
    if (!unchanged()) return null;
    const cards = store.baseRedHeldCards(repo, row.check_id);
    if (!store.releaseBaseRed(repo, row.check_id, newest)) return null;
    // A card with another check that is still red stays held.
    const free = cards.filter((card) => store.baseRedHoldOf(card) === null);
    recordGreen(world, row.check_id, newest, free);
    return free;
  });
  if (held !== null) tellReleased(world, newest, held);
}

/** Records that a check passes on `commit`, which ends the hold of `cards`. */
function recordGreen(world: RepoWorld, check: string, commit: string, cards: string[]): void {
  world.store.appendEvent(MAIN_GREEN_EVENT, { repo: world.repo, commit, check, cards });
}

/** The message that a card held by a red main gets when main is green again. */
export const releasedText = (commit: string): string =>
  `main is green again at ${commit.slice(0, 12)}: fetch, rebase on origin main and run devd verify again; the hold on this card has ended`;

/** Starts the gate of each released card on a rebased tree and tells its Engineer once. */
function tellReleased(world: RepoWorld, commit: string, cards: readonly string[]): void {
  for (const card of cards) {
    world.regate?.(card);
    world.store.addDevdMessage({
      kind: "session-tell",
      type: "message",
      from: "devd",
      to: engineerName(storedKey(card)),
      text: releasedText(commit),
    });
  }
}

/** A card held on a check that was released on the same commit; no later release names the card. */
const MissedHold = z.object({
  repo: z.string(),
  check: z.string(),
  commit: z.string(),
  card: z.string(),
});
type MissedHold = z.infer<typeof MissedHold>;

/** True when no verify of the card passed since its hold and no red check holds it now. */
function stillWaits(store: Store, card: string, hold: number): boolean {
  const passed = store
    .cardEventsOfKind(card, "verify.attempt")
    .some((e) => e.id > hold && e.data.outcome === "passed");
  return !passed && store.baseRedHoldOf(card) === null;
}

/**
 * The cards held in the last day on a commit where their check was released, with no later
 * release that names the card and no other red check that holds it: a worker opens the row and stores the hold in two calls, so a release can miss
 * it. The answer depends on the cards that the releases name, not on when a hold was stored, so
 * a hold that one pass misses is found by the next.
 */
function missedHolds(store: Store): MissedHold[] {
  const since = store.now() - REGATE_WINDOW_MS;
  const greens = store.eventsOfKind({ since }, MAIN_GREEN_EVENT);
  if (greens.length === 0) return [];
  const missed = new Map<string, MissedHold>();
  for (const { id, data } of store.eventsOfKind({ since }, "verify.held")) {
    for (const check of Array.isArray(data.checks) ? data.checks : []) {
      const hold = MissedHold.safeParse({ ...data, check, commit: data.base });
      if (!hold.success) continue;
      const { repo, commit, card } = hold.data;
      const inRepo = greens.filter((g) => g.data.repo === repo);
      const released = inRepo.some((g) => g.data.commit === commit && g.data.check === check);
      const names = (cards: unknown) => Array.isArray(cards) && cards.includes(card);
      const told = inRepo.some((g) => g.id > id && names(g.data.cards));
      if (released && !told && stillWaits(store, card, id))
        missed.set(`${repo} ${card}`, hold.data);
    }
  }
  return [...missed.values()];
}

/** How long a started gate is left alone before the pass starts it again. */
const REGATE_RETRY_MS = 10 * 60 * 1000;

/**
 * The first folder that can run the gate of a card: it exists, and either the recorded check
 * file exists or the folder holds its own `.devd/check.json`. A folder that cannot is passed over.
 */
export function gateSite(
  places: readonly string[],
  recorded: string | null,
): { readonly cwd: string; readonly check: string } | null {
  for (const cwd of places) {
    if (!existsSync(cwd)) continue;
    if (recorded !== null && existsSync(recorded)) return { cwd, check: recorded };
    const own = join(cwd, CHECK_FILE);
    if (existsSync(own)) return { cwd, check: own };
  }
  return null;
}

/**
 * Starts `devd verify` for a released card as a detached process in its worktree: the folder of
 * its Engineer session, else `.devd/worktrees/<card>` of a project repo. The check file is the one
 * the card was held with, else `.devd/check.json` of the worktree. The verify rebases the tree on main and stores the result, with no Engineer action.
 * False when no such worktree is here, or a start is younger than the retry limit.
 */
function startRegate(
  store: Store,
  env: Readonly<Record<string, string | undefined>>,
  roots: readonly string[],
): (card: string) => boolean {
  const dir = join(devdHome(env), "locks");
  return (card) => {
    const places = [
      ...store.engineerCwds(card),
      ...roots.map((root) => join(root, ".devd", "worktrees", card)),
    ];
    const site = gateSite(places, store.heldCheckPath(card));
    if (site === null) return false;
    const { cwd, check } = site;
    mkdirSync(dir, { recursive: true });
    const mark = join(dir, `regate-${createHash("sha1").update(card).digest("hex").slice(0, 16)}`);
    if (existsSync(mark) && store.now() - statSync(mark).mtimeMs < REGATE_RETRY_MS) return false;
    writeFileSync(mark, "");
    const source = process.argv[1]?.endsWith(".ts") === true;
    const self = [process.execPath, ...(source ? [process.argv[1] ?? ""] : [])];
    const child = spawnDetached([...self, "verify", "--card", card, "--check", check], {
      env: definedOnly(env),
      cwd,
    });
    child.unref();
    return true;
  };
}

/** The part of `run` that the real runner and its git calls use; a test passes a fake. */
export type Exec = (
  cmd: string,
  args: readonly string[],
  opts: { readonly cwd: string; readonly timeoutMs: number; readonly purpose: string },
) => Promise<RunOutput | null>;

/** The variables of `env` that have a value. */
function definedOnly(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/** The process runner `realExec` calls; a test passes its own. */
export type ExecRunner = (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;

/** Runs a command with the real `run`; null when it could not start. */
function realExec(
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
  logger: Logger,
  runOverride?: ExecRunner,
): Exec {
  const clean = definedOnly(env);
  const runner = runOverride ?? run;
  return async (cmd, args, opts) => {
    const res = await runner(
      {
        cmd,
        args: [...args],
        cwd: opts.cwd,
        env: clean,
        purpose: opts.purpose,
        timeoutMs: opts.timeoutMs,
        keepOutput: "end",
        maxOutputBytes: 32 * 1024 * 1024,
      },
      { clock, logger },
    );
    return res.ok ? res.value : null;
  };
}

/** Exit code of the test gate when the host stayed loaded: no verdict on the tests. */
const HOST_LOADED_EXIT = 3;

/**
 * The ids that are files on `commit`: an id that is not cannot fail there. Null when a git
 * read failed, so nothing is known: a failed read is never an absent test.
 */
async function idsOn(
  exec: Exec,
  root: string,
  commit: string,
  ids: readonly string[],
): Promise<string[] | null> {
  const present: string[] = [];
  for (const id of ids) {
    const seen = await exec("git", ["ls-tree", "--name-only", commit, "--", id], {
      cwd: root,
      timeoutMs: 60_000,
      purpose: "base check: read a test file on the base commit",
    });
    if (seen === null || seen.exitCode !== 0) return null;
    if (seen.stdout.trim() !== "") present.push(id);
  }
  return present;
}

/**
 * What a finished run says about the ids. Exit 0: all pass. Exit non-zero: the failures it
 * names. A host-loaded or killed run, or a failure that names none of the ids, is not known.
 */
function judgeRun(out: RunOutput, present: readonly string[]): CheckRun {
  if (out.timedOut) return { kind: "timeout" };
  if (out.exitCode === 0) return { kind: "done", failed: [] };
  if (out.exitCode === null || out.exitCode === HOST_LOADED_EXIT) return { kind: "none" };
  const named = failingIds(out.stdout, out.stderr).filter((id) => present.includes(id));
  if (named.length > 0) return { kind: "done", failed: named };
  // An exit that names no test file is not known, even when one file ran.
  return { kind: "none" };
}

const NO_VERDICT: CheckRun = { kind: "none" };

/**
 * The check id of a red main that no failed test file names: the whole suite. A run of this id
 * is the repo's full test command with no ids, and exit 0 is the pass.
 */
export const WHOLE_SUITE_CHECK = "full-suite";

/** The verdict of one whole-suite run: exit 0 passes, a non-zero exit fails the whole suite. */
function judgeWholeSuite(out: RunOutput): CheckRun {
  if (out.timedOut) return { kind: "timeout" };
  if (out.exitCode === 0) return { kind: "done", failed: [] };
  if (out.exitCode === null || out.exitCode === HOST_LOADED_EXIT) return NO_VERDICT;
  return { kind: "done", failed: [WHOLE_SUITE_CHECK] };
}

/** Where a detached checkout of a commit is made, and what runs there. */
type CheckoutSite = {
  readonly root: string;
  readonly exec: Exec;
  readonly scratchEnv: Readonly<Record<string, string | undefined>>;
};

/**
 * Makes a detached checkout of `commit` in the git directory of `site.root`, links the root's
 * packages in, runs `body` there and removes the checkout. Null when the checkout was not made.
 */
async function withCheckout<T>(
  site: CheckoutSite,
  commit: string,
  body: (checkout: string) => Promise<T>,
): Promise<T | null> {
  const { root, exec } = site;
  const env = definedOnly(site.scratchEnv);
  const scratch = devdTemp("base-red", pidOwner(), { env });
  const checkout = join(scratch, "checkout");
  let linked = false;
  try {
    const added = await exec(
      "git",
      ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", checkout, commit],
      { cwd: root, timeoutMs: 120_000, purpose: "base check: detached checkout of the base" },
    );
    if (added?.exitCode !== 0) return null;
    linked = linkModules(join(root, "node_modules"), join(checkout, "node_modules"));
    return await body(checkout);
  } finally {
    // Remove the link first so no removal can reach the root's packages.
    if (linked) rmSync(join(checkout, "node_modules"), { force: true });
    await dropCheckout(exec, root, checkout);
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The real runner: a detached checkout of the commit in the git directory of `root`, the
 * root's packages linked in, and the repo's test command with the ids as its arguments.
 */
export function checkoutRunner(opts: {
  readonly root: string;
  readonly testCmd: readonly [string, ...string[]];
  readonly exec: Exec;
  readonly timeoutMs: number;
  readonly scratchEnv: Readonly<Record<string, string | undefined>>;
  /** Runs the test command in the checkout; unset, `exec` does. The git commands stay on `exec`. */
  readonly testExec?: Exec;
}): CheckRunner {
  const { root, exec } = opts;
  const testExec = opts.testExec ?? exec;
  return async (commit, ids) => {
    if (ids.length === 1 && ids[0] === WHOLE_SUITE_CHECK) {
      const [cmd, ...args] = opts.testCmd;
      const whole = await withCheckout(opts, commit, async (cwd) => {
        const out = await testExec(cmd, args, {
          cwd,
          timeoutMs: opts.timeoutMs,
          purpose: "base check: the whole suite on the base commit",
        });
        if (out === null) return NO_VERDICT;
        const judged = judgeWholeSuite(out);
        return judged.kind === "done" && judged.failed.length > 0
          ? {
              ...judged,
              output: keepOutput(opts.scratchEnv, commit, `${out.stdout}\n${out.stderr}`),
            }
          : judged;
      });
      return whole ?? NO_VERDICT;
    }
    const present = await idsOn(exec, root, commit, ids);
    if (present === null) return { kind: "none" };
    if (present.length === 0) return { kind: "done", failed: [] };
    const [cmd, ...args] = opts.testCmd;
    const judged = await withCheckout(opts, commit, async (cwd) => {
      const out = await testExec(cmd, [...args, ...present], {
        cwd,
        timeoutMs: opts.timeoutMs,
        purpose: "base check: the failing tests on the base commit",
      });
      if (out === null) return NO_VERDICT;
      const judged = judgeRun(out, present);
      if (judged.kind !== "done") return judged;
      return {
        ...judged,
        output: keepOutput(opts.scratchEnv, commit, `${out.stdout}\n${out.stderr}`),
      };
    });
    return judged ?? { kind: "none" };
  };
}

/** Keeps the output of a failed base run in a devd temp folder; the path, or "" when not written. */
function keepOutput(
  env: Readonly<Record<string, string | undefined>>,
  commit: string,
  text: string,
): string {
  try {
    const dir = devdTemp("base-check-output", pidOwner(), { env, maxAgeS: 7 * 24 * 3600 });
    const path = join(dir, `${commit.slice(0, 12)}.txt`);
    writeFileSync(path, text);
    return path;
  } catch {
    return "";
  }
}

/** One run of a shell command on a base commit: its exit code (null when killed) and its output. */
export type BaseRun = {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
};

/**
 * Runs one shell command in a clean detached checkout of `commit`, with the same checkout,
 * linked packages, scratch environment and time limit as the base check. Null when the
 * checkout or the command could not start.
 */
export async function runOnBase(
  opts: CheckoutSite & { readonly timeoutMs: number },
  commit: string,
  command: string,
): Promise<BaseRun | null> {
  const ran = await withCheckout(opts, commit, async (cwd) => {
    const out = await opts.exec("sh", ["-c", command], {
      cwd,
      timeoutMs: opts.timeoutMs,
      purpose: "card reproduce: the failing command on the base commit",
    });
    return out === null
      ? null
      : { exitCode: out.exitCode, timedOut: out.timedOut, output: `${out.stdout}${out.stderr}` };
  });
  return ran;
}

/** The newest commit of origin's `branch` in the repo at `root`, fetched first; null when unread. */
export function newestOfBranch(exec: Exec, root: string, branch: string) {
  return newestMain(exec, root, branch)();
}

/** The real `Exec` over `run`, for a command that is not part of a tick pass. */
export function execOf(
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
  logger: Logger,
  runOverride?: ExecRunner,
): Exec {
  return realExec(env, clock, logger, runOverride);
}

/** Links the root's packages into a checkout that has none; true when it made the link. */
function linkModules(modules: string, link: string): boolean {
  if (!existsSync(modules) || lstatSync(link, { throwIfNoEntry: false }) !== undefined)
    return false;
  symlinkSync(modules, link);
  return true;
}

/** Removes a detached checkout and its worktree entry. */
async function dropCheckout(exec: Exec, root: string, checkout: string): Promise<void> {
  await exec("git", ["worktree", "remove", "--force", checkout], {
    cwd: root,
    timeoutMs: 120_000,
    purpose: "base check: remove the detached checkout",
  });
  await exec("git", ["worktree", "prune"], {
    cwd: root,
    timeoutMs: 60_000,
    purpose: "base check: prune the worktree list",
  });
}

/** The stable key of the repo at `root`: its origin URL, else its common git directory. */
export async function repoKeyOf(exec: Exec, root: string): Promise<string | null> {
  const origin = await exec("git", ["remote", "get-url", "origin"], {
    cwd: root,
    timeoutMs: 60_000,
    purpose: "base check: read the origin of the repo",
  });
  if (origin?.exitCode === 0 && origin.stdout.trim() !== "") return origin.stdout.trim();
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: root,
    timeoutMs: 60_000,
    purpose: "base check: read the git directory of the repo",
  });
  return common?.exitCode === 0 && common.stdout.trim() !== "" ? common.stdout.trim() : null;
}

/** Whether `ancestor` is `of` or one of its ancestors, by `git merge-base --is-ancestor`. */
function gitAncestor(exec: Exec, root: string): BaseRedDeps["isAncestor"] {
  return async (ancestor, of) => {
    if (ancestor === of) return true;
    const out = await exec("git", ["merge-base", "--is-ancestor", ancestor, of], {
      cwd: root,
      timeoutMs: 60_000,
      purpose: "base check: is a commit an ancestor of the red commit",
    });
    return out?.exitCode === 0;
  };
}

/** Where a repo of the pass keeps its newest main commit: fetched, then read. */
function newestMain(exec: Exec, root: string, branch: string): () => Promise<string | null> {
  return async () => {
    const fetched = await exec("git", ["fetch", "--quiet", "origin", branch], {
      cwd: root,
      timeoutMs: 120_000,
      purpose: "base check: fetch the default branch",
    });
    if (fetched?.exitCode !== 0) return null;
    const head = await exec("git", ["rev-parse", `origin/${branch}^{commit}`], {
      cwd: root,
      timeoutMs: 60_000,
      purpose: "base check: read the newest commit of the default branch",
    });
    return head?.exitCode === 0 && head.stdout.trim() !== "" ? head.stdout.trim() : null;
  };
}

/**
 * The seams of one repo for the release rule: its runner, ancestor test, repo lock and newest
 * main commit. `tickWorlds` and the ship both build the world here.
 */
export function repoWorld(opts: {
  readonly store: Store;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  readonly exec: Exec;
  readonly key: string;
  readonly root: string;
  readonly testCmd: readonly [string, ...string[]];
  readonly defaultBranch: string;
  readonly timeoutMs: number;
  readonly regate?: (card: string) => boolean;
  /** Runs the check somewhere else than on `root`: see `workerRunner`. */
  readonly runner?: CheckRunner;
}): RepoWorld {
  const { exec, root, key } = opts;
  return {
    store: opts.store,
    repo: key,
    runner:
      opts.runner ??
      checkoutRunner({
        root,
        testCmd: opts.testCmd,
        exec,
        timeoutMs: opts.timeoutMs,
        scratchEnv: opts.env,
      }),
    isAncestor: gitAncestor(exec, root),
    exclusive: repoLock(key, opts.env, opts.clock, 2 * opts.timeoutMs),
    ...(opts.regate === undefined ? {} : { regate: opts.regate }),
    newest: newestMain(exec, root, opts.defaultBranch),
  };
}

/** What the tick needs to run a check on a worker: its `base-check` call and the machine start. */
export type WorkerSeams = {
  readonly baseCheck?: TickCtx["seams"]["worker"]["baseCheck"] | undefined;
  readonly ensure?: TickCtx["life"]["ensure"] | undefined;
};

/** A machine other than HQ that holds a clone of the project, and whether it runs. */
export type CheckSite = {
  readonly alias: string;
  readonly root: string;
  readonly running: boolean;
  /** False for a stopped machine that no spawn may start: the check then waits for it. */
  readonly startable: boolean;
};

/**
 * The machine that runs the second check of a project: a worker with a clone of it, a running
 * one before a stopped one that can be started, before one that cannot. A stopped machine that
 * cannot be started still holds the check: it never falls back to HQ. Null when no machine other than HQ has a clone.
 */
export function checkSite(
  ctx: { readonly config: Config; readonly store: Pick<Store, "getMachinePower"> },
  project: string,
): CheckSite | null {
  const sites: CheckSite[] = [];
  for (const [alias, machine] of Object.entries(ctx.config.machines ?? {})) {
    const root = machine.repos?.[project]?.[0];
    if (alias === HQ_MACHINE || root === undefined) continue;
    const running = (ctx.store.getMachinePower(alias)?.state ?? "running") === "running";
    sites.push({ alias, root, running, startable: !startBarred(ctx.config.machines, alias) });
  }
  return sites.find((s) => s.running) ?? sites.find((s) => s.startable) ?? sites[0] ?? null;
}

/**
 * Runs the check on a worker with its `base-check` call, because the time limits are measured on
 * workers and HQ is slower. A stopped machine is started and the row stays as it is until a
 * later pass. A call that fails or gets no answer is `none`.
 */
export function workerRunner(
  site: CheckSite,
  seams: WorkerSeams,
  opts: {
    readonly testCmd: readonly [string, ...string[]];
    readonly timeoutMs: number;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): CheckRunner {
  return async (commit, ids) => {
    if (!site.running) {
      if (site.startable) await seams.ensure?.(site.alias).catch(() => undefined);
      return NO_VERDICT;
    }
    try {
      const res = await seams.baseCheck?.(site.alias, {
        root: site.root,
        test_cmd: [...opts.testCmd],
        commit,
        ids: [...ids],
        timeout_ms: opts.timeoutMs,
      });
      if (res === undefined || !res.ok || res.value.result !== "ok") return NO_VERDICT;
      const { run, tail } = res.value;
      if (run.kind !== "done") return run;
      if (run.failed.length === 0) return run;
      return { ...run, output: keepOutput(opts.env, commit, tail) };
    } catch {
      return NO_VERDICT;
    }
  };
}

/** What the worlds of a pass need of the tick context. */
export type WorldCtx = Pick<TickCtx, "config" | "store" | "env" | "logger"> & {
  /** The process runner of the checks that run on HQ; a test passes its own. */
  readonly runner?: ExecRunner;
  readonly life: Pick<TickCtx["life"], "clock" | "ensure">;
  readonly seams: { readonly worker: Pick<TickCtx["seams"]["worker"], "baseCheck"> };
};

/** The runner on a worker with a clone of the project; undefined when none: HQ runs it, as the card gate does. */
function siteRunner(
  ctx: WorldCtx,
  project: string,
  testCmd: readonly [string, ...string[]],
  timeoutMs: number,
): CheckRunner | undefined {
  const site = checkSite(ctx, project);
  if (site === null) return undefined;
  const seams = { baseCheck: ctx.seams.worker.baseCheck, ensure: ctx.life.ensure };
  return workerRunner(site, seams, { testCmd, timeoutMs, env: ctx.env });
}

/** The worlds of a pass for the repos that have an open incident, from the project config. */
export async function tickWorlds(
  ctx: WorldCtx,
  loadRepo: (root: string) => {
    readonly test?: readonly [string, ...string[]] | undefined;
    readonly default_branch: string;
  } | null,
): Promise<RepoWorld[]> {
  // A repo is in the pass while it has an open incident, or a released card still to be gated or told.
  const wanted = new Set([
    ...ctx.store.openBaseRed().map((r) => r.repo),
    ...dueRegates(ctx.store).map((d) => d.repo),
    ...missedHolds(ctx.store).map((h) => h.repo),
  ]);
  if (wanted.size === 0) return [];
  const exec = realExec(
    ctx.env,
    ctx.life.clock,
    ctx.logger ?? new MemoryLogger(ctx.life.clock),
    ctx.runner,
  );
  const timeoutMs = (ctx.config.tick?.base_red_timeout_seconds ?? 600) * 1000;
  const worlds: RepoWorld[] = [];
  const seen = new Set<string>();
  for (const [name, project] of Object.entries(ctx.config.projects ?? {})) {
    const root = project.repo;
    if (root === undefined) continue;
    const key = await repoKeyOf(exec, root);
    if (key === null || seen.has(key) || !wanted.has(key)) continue;
    seen.add(key);
    const repoConfig = loadRepo(root);
    if (repoConfig?.test === undefined) continue;
    const runner = siteRunner(ctx, name, repoConfig.test, timeoutMs);
    worlds.push(
      repoWorld({
        store: ctx.store,
        env: ctx.env,
        clock: ctx.life.clock,
        exec,
        key,
        root,
        testCmd: repoConfig.test,
        defaultBranch: repoConfig.default_branch,
        timeoutMs,
        regate: startRegate(ctx.store, ctx.env, [root]),
        ...(runner === undefined ? {} : { runner }),
      }),
    );
  }
  return worlds;
}

/** What `devd verify` asks of the base check: a failed run, and the base it stood on. */
export type BaseRedAsk = {
  readonly base: string;
  readonly failing: readonly string[];
  readonly evidence: string;
};

/** The answer of the base check: see `VerifyDeps.baseRed`. */
export type BaseRedReply = {
  red: string[];
  own: string[];
  stale: string[];
  text: string;
  incident: string;
  repo: string;
  /** The tracker id of the open repair card of the repo; null when none or HQ did not say. */
  repair: string | null;
};

/** Compares the failing ids of one failed run with its base and names the incident, if any. */
export async function baseRedReply(deps: BaseRedDeps, at: BaseRedAsk): Promise<BaseRedReply> {
  const done = await classifyFailure(deps, at.base, at.failing, at.evidence);
  const first = done.red[0] ?? done.stale[0];
  const row = first === undefined ? null : await ledgerOf(deps).row(deps.repo, first);
  const text = done.red.length > 0 && row !== null ? holdText(row) : staleText(row);
  return {
    red: [...done.red],
    own: [...done.own],
    stale: [...done.stale],
    text,
    incident: row === null ? "" : incidentId(row),
    repo: deps.repo,
    repair: await repairOfRepo(deps),
  };
}

/** The open repair card of the repo; a failed read gives none, so the card is held as before. */
async function repairOfRepo(deps: BaseRedDeps): Promise<string | null> {
  try {
    return (await ledgerOf(deps).repairCard?.(deps.repo)) ?? null;
  } catch {
    return null;
  }
}

/**
 * The base check of `devd verify`: the failing ids of a failed run against the base commit
 * the card stands on. Null when the repo has no origin to key the incident by or no test command.
 */
export function verifyBaseRed(opts: {
  readonly store: Store;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly timeoutMs: number;
  /** HQ's ledger on a worker; unset, the local store is HQ's. */
  readonly incidents?: IncidentLedger;
  /** Where the one warning line goes when HQ does not take the check. */
  readonly warn?: (line: string) => void;
  /** Runs the git and test commands; unset, the real ones. A test passes a stand-in. */
  readonly exec?: Exec;
  /** Runs the test command of the base check, e.g. in a sandbox; unset, `exec` does. */
  readonly testRun?: ExecRunner;
}): (
  at: BaseRedAsk & {
    readonly root: string;
    readonly config: { readonly test?: readonly [string, ...string[]] | undefined };
  },
) => Promise<BaseRedReply | null> {
  const exec = opts.exec ?? realExec(opts.env, opts.clock, opts.logger);
  const testExec =
    opts.testRun === undefined
      ? undefined
      : realExec(opts.env, opts.clock, opts.logger, opts.testRun);
  return async (at) => {
    const repo = await repoKeyOf(exec, at.root);
    if (repo === null || at.config.test === undefined) return null;
    return await warnedReply(
      {
        store: opts.store,
        ...(opts.incidents === undefined ? {} : { incidents: opts.incidents }),
        repo,
        runner: checkoutRunner({
          root: at.root,
          testCmd: at.config.test,
          exec,
          ...(testExec === undefined ? {} : { testExec }),
          timeoutMs: opts.timeoutMs,
          scratchEnv: opts.env,
        }),
        isAncestor: gitAncestor(exec, at.root),
        exclusive: repoLock(repo, opts.env, opts.clock, 2 * opts.timeoutMs),
      },
      at,
      opts.warn,
    );
  };
}

/**
 * `baseRedReply`, but when HQ does not take the incident the card is not held, since no tick
 * would end that hold: one warning line names the reason and the answer is null.
 */
export async function warnedReply(
  deps: BaseRedDeps,
  at: BaseRedAsk,
  warn?: (line: string) => void,
): Promise<BaseRedReply | null> {
  try {
    return await baseRedReply(deps, at);
  } catch (e) {
    warn?.(
      `devd verify: HQ did not take the red base check (${e instanceof Error ? e.message : String(e)}); the card is not held and the run counts as failed\n`,
    );
    return null;
  }
}
