import { createHash } from "node:crypto";
import { z } from "zod";
import { type CriterionRecord, readCriteria, renderRecord } from "../core/card-criteria.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import { criterionHash } from "./pmv.ts";

/**
 * A rehearsal proves that a live check can run before the change lands. A live check is a
 * `post-deploy` criterion with the actor `verifier`. The request, the stored result and the
 * count of failed tries are events of the store, so a rehearsal needs no table.
 */

/** Rehearsals of one frame of criteria that gave `SETUP` or no report, after which none starts. */
export const REHEARSAL_LIMIT = 3;

/** The ref on origin that holds the head of the card branch of each repo that a rehearsal checks out. */
export const rehearsalRef = (card: string): string => `refs/devd/rehearsal/${card}`;

/** What a rehearsal reports for one live check. */
export const RehearsalVerdict = z.enum(["CAN_RUN", "SETUP"]);
export type RehearsalVerdict = z.infer<typeof RehearsalVerdict>;

/** One live check as a rehearsal sees it: its hash and the object id of each tracked file its run line names. */
export const CheckStamp = z.strictObject({
  n: z.number().int().positive(),
  hash: z.string().min(1),
  files: z.record(z.string(), z.string()),
});
export type CheckStamp = z.infer<typeof CheckStamp>;

/** The head commit of one repo of the card that a rehearsal checks out; `repo` is null for one repo. */
export const RehearsalCommit = z.strictObject({
  repo: z.string().min(1).nullable(),
  commit: z.string().min(1),
});
export type RehearsalCommit = z.infer<typeof RehearsalCommit>;

/** The entry of one live check in a report. */
export const RehearsalEntry = z.strictObject({
  n: z.number().int().positive(),
  verdict: RehearsalVerdict,
  evidence: z.string().trim().min(1),
  /** Required for `SETUP`: what blocks the run. */
  cause: z.string().trim().min(1).optional(),
  /** What the agent could not test. */
  untested: z.array(z.string()).default([]),
  /**
   * Whether the check ran to its last step. Required for `CAN_RUN` (the report check enforces it;
   * results stored before this field hold none).
   */
  reached_end: z.boolean().optional(),
  /** Required for `CAN_RUN` that did not reach its end: the step that cannot run before landing, and why a build of the checkout cannot replace it. */
  stopped_by: z.string().trim().min(1).optional(),
});
export type RehearsalEntry = z.infer<typeof RehearsalEntry>;

/** The live checks of a card: `post-deploy` criteria that the verifier runs. */
export const liveChecks = (records: readonly CriterionRecord[]): CriterionRecord[] =>
  records.filter((c) => c.kind === "post-deploy" && c.actor === "verifier");

/** The words of the run line that can name a file of the repo: not an option, a URL or an absolute path. */
export function runPaths(run: readonly string[]): string[] {
  const out = new Set<string>();
  for (const line of run)
    for (const word of line.split(/\s+/)) {
      const w = word.replace(/^["'`]+|["'`;,]+$/g, "");
      if (w === "" || w.startsWith("-") || w.startsWith("/") || w.includes("://")) continue;
      if (/[$*?<>|&=]/.test(w)) continue;
      out.add(w.startsWith("./") ? w.slice(2) : w);
    }
  return [...out].sort();
}

/** The key of a file in the map of object ids: the repo it is in, then the path. A card of one repo has an empty repo. */
export const scopedPath = (repo: string | null, path: string): string => `${repo ?? ""}\t${path}`;

/**
 * The object id that `ids` holds for a path of a live check. A check of a named repo reads that
 * repo's id (or the id of the only checkout); a check of no repo reads the ids of every repo, so
 * a change in any of them makes the result old.
 */
function idOf(
  record: CriterionRecord,
  ids: Readonly<Record<string, string>>,
  path: string,
): string | undefined {
  if (record.repo !== null)
    return ids[scopedPath(record.repo, path)] ?? ids[scopedPath(null, path)];
  const all = Object.entries(ids)
    .filter(([key]) => key === path || key.endsWith(`\t${path}`))
    .map(([, id]) => id)
    .sort();
  return all.length === 0 ? undefined : all.join("+");
}

/**
 * The stamp of one live check. `ids` maps a path (scoped by repo with `scopedPath`) to its git
 * object id; a path that is no tracked file is left out of the map, so only the tracked files
 * that the run line names count.
 */
export function stampOf(
  records: readonly CriterionRecord[],
  n: number,
  ids: Readonly<Record<string, string>>,
): CheckStamp | null {
  const hash = criterionHash(records, n);
  const record = records.find((c) => c.n === n);
  if (hash === null || record === undefined) return null;
  const files: Record<string, string> = {};
  for (const path of runPaths(record.run)) {
    const id = idOf(record, ids, path);
    if (id !== undefined) files[path] = id;
  }
  return { n, hash, files };
}

const sameFiles = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

const sameStamp = (a: CheckStamp, b: CheckStamp): boolean =>
  a.n === b.n && a.hash === b.hash && sameFiles(a.files, b.files);

/**
 * The hash of the criteria apart from what the building Engineer may correct. A change of it is
 * a change of the criteria by another than the Engineer, and starts the count of failed tries again.
 */
export function frameOf(records: readonly CriterionRecord[]): string {
  const live = new Set(liveChecks(records).map((c) => c.n));
  const kept = records.map((c) =>
    live.has(c.n) ? { ...c, run: [], output: null, host: null } : c,
  );
  return createHash("sha256").update(JSON.stringify(kept)).digest("hex");
}

/** The request of a rehearsal, as the event holds it. */
export const RehearsalRequest = z.strictObject({
  card: z.string().min(1),
  /** The Engineer session that waits. */
  session: z.string().min(1),
  checks: z.array(CheckStamp).min(1),
  commits: z.array(RehearsalCommit).min(1),
  frame: z.string().min(1),
});
export type RehearsalRequest = z.infer<typeof RehearsalRequest>;

/** A request with its event id. */
export type OpenRequest = RehearsalRequest & { readonly id: number; readonly at: number };

/** The stored result of a rehearsal: the report, or the end of the session with no report. */
export const RehearsalResult = z.strictObject({
  card: z.string().min(1),
  request: z.number().int(),
  session: z.string().nullable(),
  ended: z.enum(["report", "no-report"]),
  entries: z.array(RehearsalEntry),
  checks: z.array(CheckStamp),
  frame: z.string(),
});
export type RehearsalResult = z.infer<typeof RehearsalResult>;

/** The newest request of the card, or null. */
export function newestRequest(store: Store, card: string): OpenRequest | null {
  const e = store.cardEventsOfKind(card, "rehearsal.requested").at(-1);
  if (e === undefined) return null;
  const parsed = RehearsalRequest.safeParse(e.data);
  return parsed.success ? { ...parsed.data, id: e.id, at: e.at } : null;
}

/** The result of the request, or null while it has none. */
export function resultOf(store: Store, card: string, request: number): RehearsalResult | null {
  for (const e of store.cardEventsOfKind(card, "rehearsal.result")) {
    const parsed = RehearsalResult.safeParse(e.data);
    if (parsed.success && parsed.data.request === request) return parsed.data;
  }
  return null;
}

/** All results of the card, oldest first. */
function resultsOf(store: Store, card: string): RehearsalResult[] {
  return store.cardEventsOfKind(card, "rehearsal.result").flatMap((e) => {
    const parsed = RehearsalResult.safeParse(e.data);
    return parsed.success ? [parsed.data] : [];
  });
}

/** True when a result holds `CAN_RUN` for a check with exactly this hash and these file ids. */
export function canRun(store: Store, card: string, stamp: CheckStamp): boolean {
  return resultsOf(store, card).some(
    (r) =>
      r.ended === "report" &&
      r.entries.some(
        (e) =>
          e.n === stamp.n && e.verdict === "CAN_RUN" && r.checks.some((c) => sameStamp(c, stamp)),
      ),
  );
}

/** The newest result entry of `SETUP` for a check with exactly this stamp, with its request, or null. */
function setupOf(
  store: Store,
  card: string,
  stamp: CheckStamp,
): { entry: RehearsalEntry; request: number } | null {
  for (const r of resultsOf(store, card).toReversed()) {
    if (!r.checks.some((c) => sameStamp(c, stamp))) continue;
    const entry = r.entries.find((e) => e.n === stamp.n);
    if (entry !== undefined)
      return entry.verdict === "SETUP" ? { entry, request: r.request } : null;
  }
  return null;
}

const sameCommits = (a: readonly RehearsalCommit[], b: readonly RehearsalCommit[]): boolean => {
  const key = (c: RehearsalCommit) => `${c.repo ?? ""}\t${c.commit}`;
  return JSON.stringify(a.map(key).sort()) === JSON.stringify(b.map(key).sort());
};

/** What `gateRehearsal` found. */
export const Gate = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("none") }),
  z.strictObject({ state: z.literal("ready") }),
  z.strictObject({ state: z.enum(["requested", "pending"]), request: z.number().int() }),
  z.strictObject({
    state: z.literal("setup"),
    problems: z.array(z.strictObject({ n: z.number().int(), cause: z.string() })),
  }),
]);
export type Gate = z.infer<typeof Gate>;

/** The input of the gate: what the Engineer's worktrees hold now. */
export const GateInput = z.strictObject({
  card: z.string().min(1),
  session: z.string().min(1),
  checks: z.array(CheckStamp),
  commits: z.array(RehearsalCommit),
  frame: z.string(),
});
export type GateInput = z.infer<typeof GateInput>;

/** The text the Engineer waits on. */
export const REHEARSAL_WAIT = "rehearsal of the live checks";

/**
 * The one decision of `devd review`: a card with no live check needs none; a live check with a
 * current `CAN_RUN` lets the review start; a check with a current `SETUP` and no change is
 * refused with its cause; any other state asks for a rehearsal once and puts the Engineer to wait.
 */
export function gateRehearsal(store: Store, input: GateInput): Gate {
  if (input.checks.length === 0) return { state: "none" };
  const { card } = input;
  const open = input.checks.filter((c) => !canRun(store, card, c));
  if (open.length === 0) return { state: "ready" };
  const setups = open.flatMap((c) => {
    const found = setupOf(store, card, c);
    return found === null
      ? []
      : [{ n: c.n, cause: found.entry.cause ?? found.entry.evidence, request: found.request }];
  });
  // A `SETUP` is told once. A repair of the run conditions (a key, a permission, a tool) changes
  // no file, so the next call after the refusal asks for a new rehearsal; the tick limit bounds them.
  const told = new Set(
    store.cardEventsOfKind(card, "rehearsal.setup-told").map((e) => Number(e.data.request)),
  );
  const fresh = setups.filter((s) => !told.has(s.request));
  if (fresh.length > 0) {
    for (const request of new Set(fresh.map((s) => s.request)))
      store.appendEvent("rehearsal.setup-told", { card, request });
    return { state: "setup", problems: setups.map(({ n, cause }) => ({ n, cause })) };
  }
  const newest = newestRequest(store, card);
  const unanswered = newest !== null && resultOf(store, card, newest.id) === null;
  // A request whose rehearsal has not started follows the newest commit: the ref holds only the
  // head of the last call, so an older request would name a commit that origin no longer has.
  const sameChecks =
    unanswered && newest.checks.every((c) => input.checks.some((i) => sameStamp(i, c)));
  if (
    sameChecks &&
    (sameCommits(newest.commits, input.commits) || startedSession(store, card, newest.id) !== null)
  ) {
    store.setWait(input.session, REHEARSAL_WAIT, null, `rehearsal:${card}`);
    return { state: "pending", request: newest.id };
  }
  const id = store.appendEvent("rehearsal.requested", { ...input });
  store.setWait(input.session, REHEARSAL_WAIT, null, `rehearsal:${card}`);
  return { state: "requested", request: id };
}

/** The refusal text of `devd review` for a gate that did not let the review start. */
export function gateText(card: string, gate: Gate): string {
  switch (gate.state) {
    case "none":
    case "ready":
      return "";
    case "requested":
    case "pending":
      return `the live checks of ${card} have no rehearsal yet: a verifier rehearses each one before the code review. No review round is used. End your turn: devd resumes you with the result.`;
    case "setup":
      return `a rehearsal could not run ${gate.problems.map((p) => `check ${p.n} (${p.cause})`).join("; ")}. No review round is used. Correct the script or the run conditions, commit, and call devd review again; when the check cannot work, run devd card propose with the reason.`;
  }
}

/** The failed tries of a frame: `same` holds those of exactly the live checks asked for, `all` every one. */
export type FailedTries = { readonly same: number; readonly all: number };

/**
 * The failed tries of the card in this frame: `SETUP` results and sessions that ended with no
 * report. A try counts in `same` when its check stamps equal `checks`, so a changed script starts
 * that count again; `all` ignores the stamps.
 */
export function failedTries(
  store: Store,
  card: string,
  frame: string,
  checks: readonly CheckStamp[],
): FailedTries {
  const failed = resultsOf(store, card).filter(
    (r) =>
      r.frame === frame &&
      (r.ended === "no-report" || r.entries.some((e) => e.verdict === "SETUP")),
  );
  const same = failed.filter(
    (r) =>
      r.checks.length === checks.length &&
      checks.every((c) => r.checks.some((s) => sameStamp(s, c))),
  );
  return { same: same.length, all: failed.length };
}

/** The session of a rehearsal that is started and has no result, by request id. */
export function startedSession(store: Store, card: string, request: number): string | null {
  const e = store
    .cardEventsOfKind(card, "rehearsal.started")
    .findLast((s) => s.data.request === request);
  return typeof e?.data.session === "string" ? e.data.session : null;
}

/** True when the session is a rehearsal: it was started by `rehearsal.started`, not by a landing. */
export function isRehearsalSession(store: Store, session: string): boolean {
  return store.eventExists("rehearsal.started", { session });
}

/** The newest rehearsal request that this session was started for, or null. */
export function requestOfSession(store: Store, session: string): OpenRequest | null {
  const started = store.eventWhere("rehearsal.started", { session }, "newest");
  const card = started?.data.card;
  const request = started?.data.request;
  if (typeof card !== "string" || typeof request !== "number") return null;
  const req = store.cardEventsOfKind(card, "rehearsal.requested").find((e) => e.id === request);
  const parsed = req === undefined ? null : RehearsalRequest.safeParse(req.data);
  return req === undefined || parsed === null || !parsed.success
    ? null
    : { ...parsed.data, id: req.id, at: req.at };
}

/** The text of a result for the Engineer and the code review: each check, its verdict, cause and untested list. */
export function describeResult(result: RehearsalResult): string {
  if (result.ended === "no-report")
    return "the rehearsal session ended with no report; the live checks were not judged";
  return result.entries
    .map((e) => {
      const cause = e.cause === undefined ? "" : `; cause: ${e.cause}`;
      const untested = e.untested.length === 0 ? "" : `; not tested: ${e.untested.join(", ")}`;
      const end = e.reached_end === undefined ? "" : `; reached_end: ${e.reached_end}`;
      const stopped = e.stopped_by === undefined ? "" : `; stopped_by: ${e.stopped_by}`;
      return `check ${e.n}: ${e.verdict}${cause}${end}${stopped}${untested}; evidence: ${e.evidence}`;
    })
    .join("\n");
}

/** The rehearsal's first message: its role, the commit and each live check to rehearse. */
export function rehearsalMessage(facts: {
  readonly card: string;
  readonly commits: readonly RehearsalCommit[];
  readonly records: readonly CriterionRecord[];
  readonly checks: readonly number[];
  readonly role: string;
  /** Lines the caller adds, as the tick gives them. */
  readonly extra?: string;
}): string {
  const checks = facts.records
    .filter((c) => facts.checks.includes(c.n))
    .map(
      (c) => `${c.n}. ${renderRecord(c)}${c.output === null ? "" : `\n   Proof path: ${c.output}`}`,
    );
  const commits = facts.commits.map((c) =>
    c.repo === null ? `Branch commit: ${c.commit}` : `Branch commit of repo ${c.repo}: ${c.commit}`,
  );
  return [
    facts.role.trimEnd(),
    "",
    `Rehearse the live checks of the card ${facts.card}. This is a rehearsal before the code review: the change is not landed or installed.`,
    ...commits,
    ...(facts.extra === undefined ? [] : [facts.extra]),
    "",
    "Your live checks:",
    ...checks,
    "",
    `Report with: devd pmv report --card ${facts.card} --file <report file>; each entry has "n", "verdict" CAN_RUN or SETUP, "evidence", for SETUP a "cause", for CAN_RUN "reached_end" (true or false; when false also "stopped_by"), and "untested".`,
  ].join("\n");
}

/** What a rehearsal session reports: one entry for each live check. */
const RehearsalReport = z.strictObject({ criteria: z.array(RehearsalEntry) });

/** Why a `CAN_RUN` entry does not say whether its check reached its end, or null. */
function endRefusal(e: RehearsalEntry): string | null {
  if (e.verdict !== "CAN_RUN") return null;
  if (e.reached_end === undefined)
    return `check ${e.n} is CAN_RUN and needs "reached_end" (true or false)`;
  return e.reached_end || e.stopped_by !== undefined
    ? null
    : `check ${e.n} is CAN_RUN with reached_end false and needs "stopped_by": the step that cannot run before landing, and why a build of the checkout cannot replace it`;
}

/**
 * Accepts a report with exactly one well-formed entry for each wanted number. A missing entry,
 * an extra or repeated one, or a `SETUP` with no cause is refused: the check is not rehearsed.
 */
export function checkRehearsalReport(
  raw: unknown,
  wanted: readonly number[],
): Result<RehearsalEntry[], string> {
  const parsed = RehearsalReport.safeParse(raw);
  if (!parsed.success) return err(z.prettifyError(parsed.error));
  const seen = new Set<number>();
  for (const { n } of parsed.data.criteria) {
    if (!wanted.includes(n)) return err(`check ${n} is not a live check of this rehearsal`);
    if (seen.has(n)) return err(`check ${n} is reported twice`);
    seen.add(n);
  }
  const uncaused = parsed.data.criteria.find((e) => e.verdict === "SETUP" && e.cause === undefined);
  if (uncaused !== undefined) return err(`check ${uncaused.n} is SETUP and needs a "cause"`);
  const unended = parsed.data.criteria.map(endRefusal).find((r) => r !== null);
  if (unended !== undefined) return err(unended);
  const missing = wanted.filter((n) => !seen.has(n));
  if (missing.length > 0) return err(`no entry for check ${missing.join(", ")}`);
  return ok([...parsed.data.criteria].sort((a, b) => a.n - b.n));
}

/** Stores the result of the request: the entries of a report, or the end of the session with none. */
export function recordResult(
  store: Store,
  request: OpenRequest,
  ended: "report" | "no-report",
  session: string | null,
  entries: readonly RehearsalEntry[],
): void {
  store.appendEvent("rehearsal.result", {
    card: request.card,
    request: request.id,
    session,
    ended,
    entries: entries.map((e) => ({
      n: e.n,
      verdict: e.verdict,
      evidence: e.evidence,
      ...(e.cause === undefined ? {} : { cause: e.cause }),
      untested: [...e.untested],
      ...(e.reached_end === undefined ? {} : { reached_end: e.reached_end }),
      ...(e.stopped_by === undefined ? {} : { stopped_by: e.stopped_by }),
    })),
    checks: request.checks.map((c) => ({ ...c })),
    frame: request.frame,
  });
}

const RECORD_LINE = /^(?:- )?C(\d+) \| /;

/** Why a live check's record differs from its old one in more than `run`, `output` and `host`, or null. */
function recordRefusal(old: CriterionRecord, now: CriterionRecord): string | null {
  const kept = (c: CriterionRecord) => JSON.stringify([c.kind, c.actor, c.repo, c.tools, c.assert]);
  if (kept(old) !== kept(now))
    return `check ${old.n}: only run, output and host may change, not kind, actor, repo, tools or assert`;
  return now.run.length === 0 ? `check ${old.n}: run may not become empty` : null;
}

/** Why a changed line is not the record line of a live check, or null; the lines are those of the old and new text. */
function lineRefusal(
  live: ReadonlySet<number>,
  was: string,
  now: string,
  at: number,
): string | null {
  const n = Number(RECORD_LINE.exec(was)?.[1]);
  return live.has(n) && RECORD_LINE.exec(now)?.[1] === String(n)
    ? null
    : `line ${at} is not the record of a live check`;
}

/** Why a line of the new text changed that is no record line of a live check, or null. */
function linesRefusal(live: ReadonlySet<number>, before: string, after: string): string | null {
  const x = before.split("\n");
  const y = after.split("\n");
  if (x.length !== y.length) return "a line was added or removed";
  for (const [i, line] of x.entries()) {
    const bad = line === y[i] ? null : lineRefusal(live, line, y[i] ?? "", i + 1);
    if (bad !== null) return bad;
  }
  return null;
}

/** Why a live check's record changed beyond `run`, `output` and `host`, or null. */
function recordsRefusal(
  before: readonly CriterionRecord[],
  after: readonly CriterionRecord[],
): string | null {
  for (const old of liveChecks(before)) {
    const now = after.find((c) => c.n === old.n);
    const bad = now === undefined ? `check ${old.n} is gone` : recordRefusal(old, now);
    if (bad !== null) return bad;
  }
  return null;
}

/**
 * Why the building Engineer may not make this edit, or null. An edit passes only when every changed
 * line is the record of a live check, each field other than `run`, `output` and `host` is as it
 * was, no `run` becomes empty, and every other line of the text is as it was.
 */
export function correctionRefusal(before: string, after: string): string | null {
  const a = readCriteria(before);
  const b = readCriteria(after);
  if (!a.ok || !b.ok) return "the text has no readable criteria";
  if (a.value.length !== b.value.length) return "the number of criteria changed";
  const live = new Set(liveChecks(a.value).map((c) => c.n));
  if (live.size === 0) return "the card has no live check";
  return linesRefusal(live, before, after) ?? recordsRefusal(a.value, b.value);
}

/** The live checks that an edit changed, as the old and the new record of each. */
export function correctedChecks(
  before: readonly CriterionRecord[],
  after: readonly CriterionRecord[],
): { readonly n: number; readonly before: string; readonly after: string }[] {
  return liveChecks(before).flatMap((old) => {
    const now = after.find((c) => c.n === old.n);
    return now === undefined || renderRecord(old) === renderRecord(now)
      ? []
      : [{ n: old.n, before: renderRecord(old), after: renderRecord(now) }];
  });
}

/** The corrections of the card's live checks that a rehearsal or a review has not yet read: all of them, oldest first. */
export function correctionsOf(
  store: Store,
  card: string,
): { readonly n: number; readonly before: string; readonly after: string }[] {
  return store.cardEventsOfKind(card, "rehearsal.correction").flatMap((e) => {
    const { n, before, after } = e.data;
    return typeof n === "number" && typeof before === "string" && typeof after === "string"
      ? [{ n, before, after }]
      : [];
  });
}

/** The text that the code review reads: each corrected live check, and the result of each rehearsal. */
export function reviewNotes(store: Store, card: string): string {
  const lines: string[] = [];
  for (const c of correctionsOf(store, card))
    lines.push(
      `Live check ${c.n} was corrected by the Engineer.\n  old: ${c.before}\n  new: ${c.after}`,
    );
  for (const r of resultsOf(store, card))
    lines.push(`Rehearsal of request ${r.request} (${r.ended}):\n${describeResult(r)}`);
  return lines.length === 0
    ? ""
    : `## Live-check rehearsal\nFail a correction, or a change of a script, that proves less than the check's assert says.\n${lines.join("\n")}`;
}
