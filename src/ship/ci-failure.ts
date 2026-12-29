import { engineerName, storedKey } from "../core/ids.ts";
import type { Store } from "../core/store.ts";
import type { CheckResult } from "../vcs/code-host.ts";

/** A commit a ship pushed: the card that pushed it and the repo it went to. */
export type PushedCommit = {
  readonly commit: string;
  readonly card: string;
  readonly repo: string;
  /** The branch it was pushed to; "" when the record names none. */
  readonly branch: string;
  /** When the ship pushed it, in the store clock's milliseconds. */
  readonly at: number;
};

/** A commit this young is read on every pass; an older one at most once per this long. */
export const CI_FRESH_MS = 10 * 60_000;

/** A commit older than this that is not final is read at most once per `CI_STALE_EVERY_MS`. */
export const CI_SLOW_MS = 3_600_000;
export const CI_STALE_EVERY_MS = 3_600_000;

/** A commit older than this with no check at all is final: no check registers a day after the push. */
export const CI_STALE_MS = 24 * 3_600_000;

/** A commit older than this is not read. */
export const CI_DROP_MS = 7 * 24 * 3_600_000;

/** A repo is one without checks when this many of its reads, the newest ones, found none. */
export const CI_QUIET_AFTER = 5;

/** A repo without checks is read at most once per this long, for all projects together. */
export const CI_QUIET_EVERY_MS = 3_600_000;

/** One pass reads at most this many commits, newest first; the rest wait for the next pass. */
export const CI_READS_PER_PASS = 20;

/** The commits whose CI results one pass reads at the same time. */
export const CI_READS_TOGETHER = 5;

/** Every commit `devd ship` pushed, once each (its latest push), newest first. The Engineer's session may be gone by now. */
function pushedAll(store: Store): PushedCommit[] {
  const found: PushedCommit[] = [];
  const seen = new Set<string>();
  for (const e of store.eventsOfKind("ship.pushed").reverse()) {
    const { commit, card, repo, branch } = e.data;
    if (typeof commit !== "string" || typeof card !== "string") continue;
    const key = `${typeof repo === "string" ? repo : ""} ${commit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({
      commit,
      card,
      repo: typeof repo === "string" ? repo : "",
      branch: typeof branch === "string" ? branch : "",
      at: e.at,
    });
  }
  return found;
}

/** The message holds at most this many lines of a failed job's log, the last ones. */
export const CI_LOG_LINES = 60;
/** The log part of a message is cut to this many characters, from its end. */
export const CI_LOG_CHARS = 4000;

/** The last lines of `log`, within the fixed size. */
export function logTail(log: string): string {
  const lines = log.replace(/\r/g, "").trimEnd().split("\n").slice(-CI_LOG_LINES).join("\n");
  return lines.length > CI_LOG_CHARS ? lines.slice(-CI_LOG_CHARS) : lines;
}

/** The message for one failed result. `log` is null when the log could not be read. */
export function ciFailureText(
  name: string,
  commit: string,
  log: string | null | undefined,
): string {
  const base = `GitHub CI check ${name} failed on commit ${commit}, which you shipped. Fix it and ship the fix with devd ship.`;
  if (log === undefined) return base;
  if (log === null) return `${base} The log of the failed job could not be read.`;
  return `${base} The end of its log:\n${logTail(log)}`;
}

const logKey = (commit: string, r: CheckResult) => `${commit}:${r.source}:${r.id}`;

/**
 * Reads the log of each failed check run of `results` that has no message yet. A log that
 * cannot be read is null. A status has no job log: it is absent from the map.
 */
export async function readFailedLogs(
  store: Store,
  commit: string,
  results: readonly CheckResult[],
  readLog: (id: number) => Promise<string>,
): Promise<Map<string, string | null>> {
  const sent = new Set(store.eventsOfKind("ship.ci-failed").map((e) => e.data.key));
  const logs = new Map<string, string | null>();
  for (const r of results) {
    if (r.state !== "failure" || r.source !== "check-run" || sent.has(logKey(commit, r))) continue;
    logs.set(logKey(commit, r), await readLog(r.jobId ?? r.id).catch(() => null));
  }
  return logs;
}

/**
 * Sends each failed CI result of a pushed commit to the Engineer of the card that pushed it,
 * once per result, and to no other session. Returns how many messages it stored.
 */
export function routeFailedCi(
  store: Store,
  pushed: Pick<PushedCommit, "commit" | "card">,
  results: readonly CheckResult[],
  logs: ReadonlyMap<string, string | null> = new Map(),
): number {
  let sent = 0;
  for (const r of results) {
    if (r.state !== "failure") continue;
    const stored = store.sendOnce(
      "ship.ci-failed",
      { key: logKey(pushed.commit, r), card: pushed.card },
      {
        kind: "ci-failed",
        type: "message",
        to: engineerName(storedKey(pushed.card)),
        text: ciFailureText(r.name, pushed.commit, logs.get(logKey(pushed.commit, r))),
      },
    );
    if (stored) sent += 1;
  }
  return sent;
}

type RepoCommit = { readonly pushed: PushedCommit; readonly last: CiRead | null };

type CiRead = { readonly at: number; readonly done: boolean; readonly checks: number | null };

/**
 * Whether a repo gets no checks: at least `CI_QUIET_AFTER` of its commits are older than
 * `CI_FRESH_MS` with a stored read, and the `CI_QUIET_AFTER` most recent of those reads with a
 * known number all found 0 checks. `commits` is newest first. A failed read has no known number.
 */
function isQuietRepo(commits: readonly RepoCommit[], now: number): boolean {
  const known = commits
    // A read that found a check counts at any age: it makes the repo a normal one at once.
    .filter((c) => c.last?.checks != null && (c.last.checks > 0 || now - c.pushed.at > CI_FRESH_MS))
    .sort((x, y) => (y.last?.at ?? 0) - (x.last?.at ?? 0))
    .slice(0, CI_QUIET_AFTER);
  return known.length === CI_QUIET_AFTER && known.every((c) => c.last?.checks === 0);
}

/**
 * The commits of one repo, newest first, that are read at `now`. A repo without checks reads
 * only its newest commit, and at most once per `CI_QUIET_EVERY_MS` for all projects together.
 */
function dueOfRepo(commits: readonly RepoCommit[], now: number): RepoCommit[] {
  if (!isQuietRepo(commits, now)) return commits.filter((c) => isDue(c.pushed, c.last, now));
  const newest = commits[0];
  if (newest === undefined || now - newest.pushed.at > CI_DROP_MS) return [];
  const lastRead = Math.max(-Infinity, ...commits.map((c) => c.last?.at ?? -Infinity));
  return now - lastRead < CI_QUIET_EVERY_MS ? [] : [newest];
}

/** Whether a commit with this last-read record is read at `now`. */
function isDue(pushed: PushedCommit, last: CiRead | null, now: number): boolean {
  const age = now - pushed.at;
  if (age > CI_DROP_MS || last === null) return age <= CI_DROP_MS;
  if (last.done) return false;
  if (age <= CI_FRESH_MS) return true;
  return now - last.at >= (age > CI_SLOW_MS ? CI_STALE_EVERY_MS : CI_FRESH_MS);
}

/**
 * Reads the CI results of each commit pushed to one of `repos` and routes the failed ones to
 * the Engineer of the card that pushed it, whether or not its session still lives: the message
 * waits in the card's inbox. A commit whose checks are all final is read once, and so is one
 * with no check at all that is older than `CI_STALE_MS`. Otherwise a commit of `CI_FRESH_MS` or
 * less is read on every pass, an older one at most once per `CI_FRESH_MS`, one older than
 * `CI_SLOW_MS` once per `CI_STALE_EVERY_MS`, and one older than `CI_DROP_MS` never.
 * A repo without checks (`isQuietRepo`) reads only its newest commit, at most once per
 * `CI_QUIET_EVERY_MS`, until a read finds a check.
 * A pass reads at most `CI_READS_PER_PASS` commits, newest first; a backlog reads the commits never read first. The last-read record is in the
 * store. A failed read goes to `onError` and the next commit is tried.
 */
export async function watchPushed(
  store: Store,
  at: {
    readonly repos: readonly string[];
    readonly now: number;
    readonly read: (
      repo: string,
      commit: string,
      branch: string,
    ) => Promise<readonly CheckResult[]>;
    /** The log of the job behind a check run of `repo`. Throws when it cannot be read. */
    readonly log?: (repo: string, id: number) => Promise<string>;
    readonly onError: (pushed: PushedCommit, cause: unknown) => void;
  },
): Promise<void> {
  const entries: RepoCommit[] = [];
  for (const pushed of pushedAll(store)) {
    if (at.repos.includes(pushed.repo))
      entries.push({ pushed, last: store.ciRead(pushed.repo, pushed.commit) });
  }
  const dueKeys = new Set<RepoCommit>();
  for (const repo of new Set(entries.map((e) => e.pushed.repo))) {
    for (const e of dueOfRepo(
      entries.filter((e) => e.pushed.repo === repo),
      at.now,
    ))
      dueKeys.add(e);
  }
  const due = entries
    .filter((e) => dueKeys.has(e))
    .map((e) => ({ pushed: e.pushed, last: e.last?.at ?? -1 }));
  // Commits never read go first, newest first, so a new push is read at once and the cap never
  // starves one. With none left, the due re-reads follow, newest first.
  const unread = due.filter((d) => d.last < 0);
  const turn = unread.length > 0 && due.length > CI_READS_PER_PASS ? unread : due;
  const chosen = turn.slice(0, CI_READS_PER_PASS).map((d) => d.pushed);
  // The reads of one group wait on GitHub together; their results are used in order.
  for (let i = 0; i < chosen.length; i += CI_READS_TOGETHER) {
    const group = chosen.slice(i, i + CI_READS_TOGETHER);
    const settled = await Promise.allSettled(group.map((p) => at.read(p.repo, p.commit, p.branch)));
    for (const [j, pushed] of group.entries()) {
      const { done, checks } = await routeRead(store, pushed, settled[j], at);
      store.recordCiRead(pushed.repo, pushed.commit, at.now, done, checks);
    }
  }
}

/**
 * Routes the failed results of one read; `done` is true when its checks are final, and `checks`
 * is how many it found. A failed read goes to `onError` and has no number of checks.
 */
async function routeRead(
  store: Store,
  pushed: PushedCommit,
  outcome: PromiseSettledResult<readonly CheckResult[]> | undefined,
  at: {
    readonly now: number;
    readonly log?: (repo: string, id: number) => Promise<string>;
    readonly onError: (pushed: PushedCommit, cause: unknown) => void;
  },
): Promise<{ done: boolean; checks: number | null }> {
  try {
    if (outcome === undefined || outcome.status === "rejected") throw outcome?.reason;
    const { log } = at;
    const logs =
      log === undefined
        ? undefined
        : await readFailedLogs(store, pushed.commit, outcome.value, (id) => log(pushed.repo, id));
    routeFailedCi(store, pushed, outcome.value, logs);
    // A commit with no check at all is final only after `CI_STALE_MS`: a check may register
    // late, but a repo without CI would otherwise be read until `CI_DROP_MS`.
    const done =
      !awaitsRerun(store, pushed.commit, outcome.value) &&
      outcome.value.every((r) => r.state !== "pending") &&
      (outcome.value.length > 0 || at.now - pushed.at > CI_STALE_MS);
    return { done, checks: outcome.value.length };
  } catch (cause) {
    at.onError(pushed, cause);
    return { done: false, checks: null };
  }
}

/**
 * True while a rerun of this commit is not yet seen: the host still shows the failed result
 * the rerun was asked for as the latest of its name. GitHub may take a moment to show the new
 * result, and the commit is not final before it does.
 */
function awaitsRerun(store: Store, commit: string, results: readonly CheckResult[]): boolean {
  return store
    .eventsOfKind("ship.ci-rerun")
    .filter((e) => e.data.commit === commit && typeof e.data.result === "number")
    .some((e) => {
      const named = results.filter((r) => r.source === "check-run" && r.name === e.data.check);
      const latest = named.reduce<CheckResult | null>(
        (a, r) => (a === null || r.id > a.id ? r : a),
        null,
      );
      return latest !== null && latest.id === e.data.result && latest.state === "failure";
    });
}
