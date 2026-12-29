import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { type Config, devdHome, emTimezone, fixProjectOf, retroModelRef } from "../core/config.ts";
import { judgeCauses, MERGED, projectOfCard } from "../core/gap.ts";
import { trackerId } from "../core/ids.ts";
import { inQuietHours } from "../core/quiet-hours.ts";
import { type EventRow, PENDING_ROW_RUNTIME, type SessionRow, type Store } from "../core/store.ts";
import { measureLines } from "../metrics/gap-measures.ts";
import { patternReport } from "../metrics/patterns.ts";
import {
  MEASURE_DAYS,
  type RetroReport,
  retroMeasureLines,
  retroReport,
} from "../metrics/retro-measures.ts";
import {
  breaches,
  readSlowLoopInput,
  SLOW_LOOP_THRESHOLDS,
  type SlowLoop,
  slowLoopMeasures,
} from "../metrics/slow-loop.ts";
import { readSpend } from "../metrics/spend-read.ts";
import { fileOnce } from "../poll/gate-drift.ts";
import { describeLifecycleError, stopSessionLocked } from "../sessions/lifecycle.ts";
import { leftForLimit } from "../sessions/limit-quiet.ts";
import { DEVD_UPDATED_REFUSAL } from "../sessions/versions.ts";
import { describeCardError, openConnection } from "../trackers/cards.ts";
import { moveStage, moveToBacklog } from "../trackers/stage.ts";
import { isClosedType, type TrackerFactory } from "../trackers/tracker.ts";
import { TickCallError } from "./calls.ts";
import { deferHeldStart } from "./held-start.ts";
import { messageOf, recordError, type TickCtx } from "./pass.ts";
import type { ProblemRecord, RetroReviewFn, RetroReviewInput } from "./retro-types.ts";
import type { CommandResult } from "./types.ts";

const DAY_MS = 86_400_000;
const NAMES_DAYS = 28;
const BLOCKERS_DAYS = 7;
const TEXT_CHARS = 300;
/** The input file is cut, oldest blocker first, to stay under this many characters. */
export const MAX_INPUT_CHARS = 120_000;
/** One retro run may cost this many USD at list prices; the tick stops the session after it. */
const RETRO_CAP_USD = 5;
const DEFAULT_WEEKDAY = 0;
const DEFAULT_HOUR = 9;

/** The date, ISO week, ISO weekday (Monday 1 to Sunday 7) and hour of `now` in `zone`. */
function localTime(
  now: number,
  zone: string,
): { date: string; week: string; isoDay: number; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const date = Date.UTC(get("year"), get("month") - 1, get("day"));
  const isoDay = ((new Date(date).getUTCDay() + 6) % 7) + 1;
  // The week belongs to the year of its Thursday.
  const thursday = new Date(date + (4 - isoDay) * DAY_MS);
  const year = thursday.getUTCFullYear();
  const days = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / DAY_MS);
  const week = String(Math.floor(days / 7) + 1).padStart(2, "0");
  return {
    date: new Date(date).toISOString().slice(0, 10),
    week: `${year}-W${week}`,
    isoDay,
    hour: get("hour"),
  };
}

/**
 * The period to start a retro for at `now`, or null when it is not yet time: the calendar date
 * (`retro.every` `day`, the default) or the ISO week (`week`), in the owner's time zone.
 */
function retroPeriodDue(config: Config, now: number): string | null {
  if (config.retro?.enabled !== true) return null;
  const at = localTime(now, emTimezone(config));
  const hour = config.retro.hour ?? DEFAULT_HOUR;
  if ((config.retro.every ?? "day") === "day") return at.hour >= hour ? at.date : null;
  const day = config.retro.weekday ?? DEFAULT_WEEKDAY;
  const wanted = (day === 0 ? 7 : day) * 24 + hour;
  return at.isoDay * 24 + at.hour >= wanted ? at.week : null;
}

/** The period of a stored `retro.start` or `retro.summary`: `period`, else the `week` of an older row. */
const periodOf = (e: { readonly data: Readonly<Record<string, unknown>> }): string | null => {
  const { period, week } = e.data;
  if (typeof period === "string") return period;
  return typeof week === "string" ? week : null;
};

/** The input of one retro run. */
export type RetroInput = {
  readonly period: string;
  readonly names: readonly {
    readonly project: string;
    readonly kind: string;
    readonly resource: string;
    readonly blockers_28_days: number;
  }[];
  /** The loss patterns of the last 7 days, as `devd retro patterns --json` reports them. */
  readonly patterns: ReturnType<typeof patternReport>;
  /** The four groups of measures and the request measures; absent when the caller has no config. */
  readonly measures?: RetroReport;
  readonly blockers: readonly {
    readonly card: string;
    readonly project: string;
    readonly kind: string;
    readonly resource: string;
    readonly at: string;
    readonly text: string;
  }[];
};

type Filed = {
  readonly card: string;
  readonly project: string;
  readonly kind: string;
  readonly resource: string;
  readonly at: number;
  readonly text: string;
};

/** The blockers filed since `since`: each request with a cause, and each cannot-judge cause. */
function filedSince(store: Store, since: number): Filed[] {
  const needs = store.eventsOfKind({ since }, "owner_need.added").flatMap((e) => {
    const { card, kind, resource, what, project } = e.data;
    return typeof card === "string" && typeof kind === "string" && typeof resource === "string"
      ? [
          {
            card,
            project: typeof project === "string" ? project : "",
            kind,
            resource,
            at: e.at,
            text: typeof what === "string" ? what : "",
          },
        ]
      : [];
  });
  const verdicts = store
    .allPmvVerdicts()
    .filter((v) => v.at >= since)
    .flatMap((v) =>
      judgeCauses(v.criteria).map(({ project, kind, resource, evidence }) => ({
        card: v.card_id,
        project: project ?? projectOfCard(store, v.card_id),
        kind,
        resource,
        at: v.at,
        text: evidence ?? "",
      })),
    );
  return [...needs, ...verdicts].sort((a, b) => a.at - b.at);
}

/**
 * The input of the retro of `period`: each listed name per project and kind with the number of
 * blockers filed under it in the last 28 days, and each blocker of the last 7 days with the
 * first 300 characters of its text. The blocker list is cut oldest first to fit
 * `MAX_INPUT_CHARS`; the names, the patterns and the measures are never cut.
 */
export function retroInput(store: Store, period: string, now: number, config?: Config): RetroInput {
  const filed = filedSince(store, now - NAMES_DAYS * DAY_MS);
  const count = (project: string, kind: string, resource: string): number =>
    filed.filter(
      ({ project: p, kind: k, resource: r }) => p === project && k === kind && r === resource,
    ).length;
  const names = store.allGapResources().map(({ project, kind, name }) => ({
    project,
    kind,
    resource: name,
    blockers_28_days: count(project, kind, name),
  }));
  const recent = filed
    .filter((f) => f.at >= now - BLOCKERS_DAYS * DAY_MS)
    .map(({ card, project, kind, resource, at, text }) => ({
      card,
      project,
      kind,
      resource,
      at: new Date(at).toISOString(),
      text: text.slice(0, TEXT_CHARS),
    }));
  // Keep the newest blockers whose text fits beside the names; the oldest are cut first.
  const patterns = patternReport(store, now);
  const measures = config === undefined ? undefined : retroReport(store, config, now, MEASURE_DAYS);
  const fixed = { period, names, patterns, ...(measures === undefined ? {} : { measures }) };
  let room = MAX_INPUT_CHARS - JSON.stringify({ ...fixed, blockers: [] }).length;
  let kept = recent.length;
  while (kept > 0) {
    const next = recent[kept - 1];
    const size = JSON.stringify(next).length + 1;
    if (size > room) break;
    room -= size;
    kept -= 1;
  }
  const blockers = recent.slice(kept);
  return { ...fixed, blockers };
}

/** True when two names of one project and kind exist: the pair a merge could join. */
function hasNamePair(input: RetroInput): boolean {
  const seen = new Set<string>();
  for (const n of input.names) {
    const { project, kind } = n;
    const key = `${project}\n${kind}`;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/** The input file of a period: `<devd home>/retro/<period>.json`. */
const retroInputFile = (home: string, period: string): string =>
  join(home, "retro", `${period}.json`);

/**
 * The lines of the summary message, from the same report as the stored event: the request
 * measures, one line per merge the session stored, then the four groups of measures.
 */
function retroSummaryText(
  store: Store,
  period: string,
  session: string | null,
  report: RetroReport,
): string {
  const merges = store
    .eventsOfKind(MERGED)
    .filter((e) => session !== null && e.data.by === session)
    .map(({ data: d }) => {
      const { kind, from, into, project, reason } = d;
      return `merged ${String(kind)} ${String(from)} into ${String(into)} (${String(project)}): ${String(reason)}`;
    });
  const lines = [
    `Retro ${period}.`,
    ...measureLines(report.requests),
    ...(merges.length === 0 ? ["no merges"] : merges),
    ...retroMeasureLines(report),
  ];
  return lines.join("\n");
}

/** What the retro step needs of the tick: the store, the config and three calls. */
export type RetroDeps = {
  readonly config: Config;
  readonly store: Store;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Runs `devd <argv>` as the spawn seam does, with the sessions lock released. */
  readonly spawn: (argv: readonly string[], cwd: string) => Promise<CommandResult>;
  /** Stops a session with a reason; the error text, or null when it stopped. */
  readonly stop: (row: SessionRow, rule: string, why: string) => Promise<string | null>;
  /** Records a failure of the step as a tick error. */
  readonly fail: (failure: string) => void;
  /** What the gate of the fix proposals needs; unset, no proposal is reviewed or filed. */
  readonly filing?: RetroFiling | undefined;
};

/** The calls of the gate of the fix proposals: the review, and the tracker the card goes to. */
type RetroFiling = {
  readonly review: RetroReviewFn;
  readonly tracker: TrackerFactory;
  readonly clock: Clock;
};

/** The question every review round of a proposal must answer, and the demand for its reason. */
const REVIEW_QUESTION =
  "Does this fix remove the cause that the problem record shows, or only the symptom? Answer `cause` or `symptom`.";
const REVIEW_DEMAND =
  "Give the reason with the answer: name the cause in the record and the change in the proposal that removes it. An answer with no reason fails.";

/** The deps of the real tick. */
export function retroDepsOf(ctx: TickCtx): RetroDeps {
  return {
    config: ctx.config,
    store: ctx.store,
    env: ctx.env,
    spawn: async (argv, cwd) => {
      const res = await ctx.unlocked(() => ctx.seams.spawn(argv, cwd));
      if (ctx.lockLost !== null) throw new Error(ctx.lockLost);
      // A held start is a wait: it costs no try, as a start the budget refused.
      deferHeldStart(res);
      return res;
    },
    stop: async (row, rule, why) => {
      const stopped = await stopSessionLocked(row.session_id, ctx.life, "stop", undefined, "tick", {
        name: rule,
        why,
      });
      return stopped.ok ? null : describeLifecycleError(stopped.error);
    },
    fail: (failure) => recordError(ctx, "", null, "spawn", failure),
    filing:
      ctx.retro === undefined
        ? undefined
        : { review: ctx.retro.review, tracker: ctx.tracker, clock: ctx.life.clock },
  };
}

/**
 * Stores the summary of a period once: the `retro.summary` event holds the period and the full
 * measures of the window that ends at `now`, from the same call that makes the message to the
 * EM. It does not depend on a model run, so it is stored whether the session ended, its start
 * failed, or no session was started.
 */
function storeSummary(ctx: RetroDeps, period: string, session: string | null): void {
  if (ctx.store.eventsOfKind("retro.summary").some((e) => periodOf(e) === period)) return;
  // The window ends at the time the event is stored, so `devd retro measures --at` repeats it.
  const now = ctx.store.now();
  const report = retroReport(ctx.store, ctx.config, now, MEASURE_DAYS);
  ctx.store.addMessageWithEvent(
    {
      type: "message",
      from: "devd",
      to: "em",
      kind: "retro-summary",
      text: retroSummaryText(ctx.store, period, session, report),
    },
    {
      kind: "retro.summary",
      data: z.record(z.string(), z.json()).parse({
        period,
        ...report,
        patterns: patternReport(ctx.store, now).patterns,
      }),
    },
  );
}

/** Stores the summary of each started retro whose session has ended and has none yet. */
function sendSummaries(ctx: RetroDeps): void {
  const done = new Set(ctx.store.eventsOfKind("retro.summary").map(periodOf));
  const open = ctx.store.eventsOfKind("retro.start").map(periodOf);
  if (open.every((p) => p === null || done.has(p))) return;
  const sessions = ctx.store.listSessions();
  for (const period of open) {
    if (period === null || done.has(period)) continue;
    const row = sessions.filter((r) => r.name === `retro:${period}`).at(-1);
    if (row === undefined || row.status === "running") continue;
    storeSummary(ctx, period, row.session_id);
  }
}

/** A retro that has idled this long has ended its turn; an interactive session does not exit. */
const IDLE_END_MS = 300_000;

/** Stops each running retro session that has been idle for `IDLE_END_MS`: its work is done. */
async function endIdle(ctx: RetroDeps, now: number): Promise<void> {
  for (const row of ctx.store.runningSessions()) {
    if (row.role !== "retro" || row.idle_since === null || now - row.idle_since < IDLE_END_MS)
      continue;
    if (leftForLimit({ store: ctx.store, clock: { now: () => now }, config: ctx.config }, row))
      continue;
    // A prompt taken after the read above clears idle_since: the mark reads it again.
    const marked = ctx.store.markStopping(row.session_id, () => {
      const now2 = ctx.store.getSession(row.session_id)?.idle_since ?? null;
      return now2 !== null && now - now2 >= IDLE_END_MS;
    });
    if (!marked) continue;
    const failure = await ctx.stop(row, "retro-done", "the retro ended its turn and went idle");
    if (failure !== null) {
      ctx.store.clearStopping(row.session_id);
      ctx.fail(`retro stop after idle failed: ${failure}`);
    }
  }
}

/** Stops each running retro session whose cost passed the cap. */
async function capSpend(ctx: RetroDeps, now: number): Promise<void> {
  for (const row of ctx.store.runningSessions()) {
    if (row.role !== "retro" || ctx.store.eventExists("retro.capped", { session: row.session_id }))
      continue;
    const { report } = readSpend(ctx.store, ctx.config, ctx.env, now, row.started_at);
    const cost = report.lines.filter((l) => l.role === "retro").reduce((n, l) => n + l.usd, 0);
    if (cost <= RETRO_CAP_USD) continue;
    const failure = await ctx.stop(
      row,
      "retro-cap",
      `the retro cost ${cost.toFixed(2)} USD; the cap is ${RETRO_CAP_USD} USD`,
    );
    if (failure !== null) {
      ctx.fail(`retro spend cap stop failed: ${failure}`);
      continue;
    }
    ctx.store.appendEvent("session.stop-reason", {
      session: row.session_id,
      actor: "tick",
      reason: "retro spend cap",
    });
    ctx.store.appendEvent("retro.capped", { session: row.session_id });
  }
}

const OPEN_DAYS = 7;
/** The tries of one start in a day (a session or one solver), each recorded. */
const START_TRIES = 3;
/** The solver sessions that start in one day. */
const SOLVERS_PER_DAY = 3;
/** The review rounds of one proposal before its problem is closed as `no-fix`. */
const REVIEW_ROUNDS = 3;
/** A solver session has a period such as `2026-12-10-p412`: the day and the problem. */
const SOLVER_NAME = /^retro:\d{4}-\d{2}-\d{2}-p\d+$/;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const json = (data: Record<string, unknown>) => z.record(z.string(), z.json()).parse(data);

/** The events of `kind` whose data names the problem, oldest first. */
const ofProblem = (store: Store, kind: string, problem: number): EventRow[] =>
  store.eventsOfKind(kind).filter((e) => e.data.problem === problem);

/**
 * The state a problem ended in: its newest `retro.card` event, or null while it has none. A
 * `no-project` end does not count once a project for the fix cards resolves.
 */
const closing = (ctx: { store: Store; config: Config }, problem: number): EventRow | null => {
  const last = ofProblem(ctx.store, "retro.card", problem).at(-1) ?? null;
  return last?.data.state === "no-project" && fixProjectOf(ctx.config) !== undefined ? null : last;
};

/** True for a start refused only because the share or the pass budget ended: it costs no try. */
const budgetRefusal = (e: unknown): boolean => e instanceof TickCallError && e.deferral;

/** True for a refusal because devd was updated: the next pass runs the new devd and starts. */
const updatedRefusal = (text: string): boolean => text.startsWith(DEVD_UPDATED_REFUSAL);

/**
 * The stored session of a start that an earlier pass stopped waiting for: the newest session of
 * this name that started after `since` and did not fail to start (a reservation left at the
 * handle `pending` is a failed start). Null when there is none.
 */
const lateSession = (store: Store, name: string, since: number): SessionRow | null => {
  const row = store.newestSessionNamed(name);
  if (row === null || row.started_at <= since) return null;
  return row.runtime === PENDING_ROW_RUNTIME ? null : row;
};

/** The `retro.problem` events, oldest first. */
const problemsOf = (store: Store): EventRow[] => store.eventsOfKind("retro.problem");

function recordOf(e: EventRow): ProblemRecord {
  const d = e.data;
  return {
    id: e.id,
    measure: str(d.measure),
    name: str(d.name),
    value: num(d.value),
    threshold: num(d.threshold),
    direction: d.direction === "lower" ? "lower" : "upper",
    window_end: str(d.end),
    evidence: Array.isArray(d.evidence) ? d.evidence.map(String) : [],
  };
}

/** The calendar date of `now` in the owner's zone once the configured hour has come, else null. */
function dailyDate(config: Config, now: number): string | null {
  if (config.retro?.enabled !== true) return null;
  const at = localTime(now, emTimezone(config));
  return at.hour >= (config.retro.hour ?? DEFAULT_HOUR) ? at.date : null;
}

/** True when the tracker says the card is Done or Canceled; false when it cannot be read. */
async function cardClosed(ctx: RetroDeps, card: string): Promise<boolean> {
  const project = fixProjectOf(ctx.config);
  if (project === undefined || ctx.filing === undefined) return false;
  const open = openConnection(ctx.config, project, ctx.env, ctx.filing.tracker);
  if (!open.ok) return false;
  try {
    const found = await open.value.tracker.card(trackerId(card));
    return found.ok && isClosedType(found.value.state.type);
  } catch {
    return false;
  }
}

/**
 * A problem is open when its fix card is not Done and not Canceled, or when it has no card and
 * is under 7 days old (a problem closed as `no-fix` or `no-project` has no card).
 */
async function problemOpen(ctx: RetroDeps, problem: EventRow, now: number): Promise<boolean> {
  const card = str(closing(ctx, problem.id)?.data.card);
  if (card !== "") return !(await cardClosed(ctx, card));
  return now - problem.at < OPEN_DAYS * DAY_MS;
}

/** The id of the open problem of a measure, or null. */
async function openProblemOf(ctx: RetroDeps, key: string, now: number): Promise<number | null> {
  for (const p of problemsOf(ctx.store)
    .filter((e) => e.data.measure === key)
    .reverse())
    if (await problemOpen(ctx, p, now)) return p.id;
  return null;
}

/**
 * Once a calendar day, at the configured hour and whatever `retro.every` says: computes the nine
 * measures of the 24 hours that end at `now`, stores them in one `retro.measures` event, and
 * stores one `retro.problem` for each measure over its threshold that has no open problem; an
 * open one gets a `retro.problem-seen` with the new value. It needs no model and no quiet hour.
 */
async function storeMeasures(ctx: RetroDeps, now: number): Promise<void> {
  const date = dailyDate(ctx.config, now);
  if (date === null || ctx.store.eventExists("retro.measures", { period: date })) return;
  const loop: SlowLoop = slowLoopMeasures(readSlowLoopInput(ctx.store, now), now);
  const over = breaches(loop, ctx.config.retro?.thresholds);
  const open = new Map<string, number | null>();
  for (const b of over) open.set(b.measure.key, await openProblemOf(ctx, b.measure.key, now));
  ctx.store.atomically(() => {
    if (ctx.store.eventExists("retro.measures", { period: date })) return;
    ctx.store.appendEvent("retro.measures", {
      period: date,
      end: loop.end,
      measures: z.array(z.json()).parse(JSON.parse(JSON.stringify(loop.measures))),
    });
    for (const { measure: m, value, threshold, evidence } of over) {
      const found = open.get(m.key) ?? null;
      if (found !== null) {
        ctx.store.appendEvent("retro.problem-seen", {
          problem: found,
          measure: m.key,
          value,
          end: loop.end,
        });
        continue;
      }
      ctx.store.appendEvent("retro.problem", {
        period: date,
        measure: m.key,
        name: m.name,
        value,
        threshold,
        direction: SLOW_LOOP_THRESHOLDS.find((t) => t.key === m.key)?.dir ?? "upper",
        end: loop.end,
        evidence: [...evidence],
      });
    }
  });
}

/** The tries of one start of the day that failed: `kind` is `session` or `solver`. */
const failedTries = (store: Store, match: Record<string, string | number>): number =>
  store
    .eventsOfKind("retro.start-failed")
    .filter((e) => Object.entries(match).every(([k, v]) => e.data[k] === v)).length;

/** Stores the start of a session of the period that an earlier pass left; true when it did. */
function recordLateStart(ctx: RetroDeps, period: string): boolean {
  const late = lateSession(ctx.store, `retro:${period}`, 0);
  if (late === null) return false;
  ctx.store.appendEvent("retro.start", { period, started_at: late.started_at });
  return true;
}

/**
 * Starts the retro session of the period (patterns and name merges) at the first tick at or
 * after the configured time, outside quiet hours. A start that fails is recorded and tried again
 * on later passes, 3 tries in all; after the third the summary is stored with no session.
 */
async function startPatternSession(ctx: RetroDeps, now: number): Promise<void> {
  const period = retroPeriodDue(ctx.config, now);
  if (period === null) return;
  if (inQuietHours(ctx.config, now)) return;
  if (ctx.store.eventsOfKind("retro.start", "retro.summary").some((e) => periodOf(e) === period))
    return;
  const tried = failedTries(ctx.store, { kind: "session", period });
  if (tried >= START_TRIES) {
    storeSummary(ctx, period, null);
    return;
  }
  const failed = (why: string): void => {
    ctx.store.appendEvent("retro.start-failed", {
      kind: "session",
      period,
      attempt: tried + 1,
      why,
    });
    ctx.fail(`retro start failed: ${why}`);
    if (tried + 1 >= START_TRIES) storeSummary(ctx, period, null);
  };
  try {
    if (retroModelRef(ctx.config) === undefined) {
      storeSummary(ctx, period, null);
      return;
    }
    const home = devdHome(ctx.env);
    const file = retroInputFile(home, period);
    const input = retroInput(ctx.store, period, now, ctx.config);
    // No pattern and no two names of one kind to compare: a model run has nothing to decide.
    if (input.patterns.patterns.length === 0 && !hasNamePair(input)) {
      storeSummary(ctx, period, null);
      return;
    }
    if (recordLateStart(ctx, period)) return;
    mkdirSync(join(home, "retro"), { recursive: true });
    writeFileSync(file, JSON.stringify(input, null, 2));
    const argv = [
      "spawn",
      "retro",
      "--period",
      period,
      "--prompt",
      `Start the retro for ${period}. Read ${file}.`,
    ];
    const res = await ctx.spawn(argv, home);
    if (updatedRefusal(res.stderr)) return;
    if (res.exitCode !== 0) {
      failed(`exit ${res.exitCode}: ${(res.stderr || res.stdout).trim().split("\n")[0] ?? ""}`);
      return;
    }
    ctx.store.appendEvent("retro.start", { period });
  } catch (e) {
    // A start the pass could not wait for runs on in its own unit: it costs no try.
    if (budgetRefusal(e)) return;
    failed(messageOf(e));
  }
}

/**
 * The first step of a retro pass: the summaries that are due, the stop of a retro over its cap or
 * idle for 5 minutes, the daily measures and problems, and the start of the pattern session.
 */
export async function retroStep(ctx: RetroDeps, now: number): Promise<void> {
  if (ctx.config.retro?.enabled !== true) return;
  sendSummaries(ctx);
  await capSpend(ctx, now);
  await endIdle(ctx, now);
  try {
    await storeMeasures(ctx, now);
  } catch (e) {
    ctx.fail(`retro measures failed: ${messageOf(e)}`);
  }
  await startPatternSession(ctx, now);
  queueSolve(ctx);
}

/**
 * Queues the slow loop of each retro period that has a stored summary and no queue event, newest
 * first, once: one `retro.solve-queued` event, no model call and no tracker call. `devd poll`
 * starts `devd retro solve --once` for a queued period.
 */
function queueSolve(ctx: RetroDeps): void {
  const queued = new Set(ctx.store.eventsOfKind("retro.solve-queued").map(periodOf));
  const periods = [...new Set(ctx.store.eventsOfKind("retro.summary").map(periodOf))]
    .filter((p): p is string => p !== null && !queued.has(p))
    .sort()
    .reverse();
  for (const period of periods) {
    ctx.store.atomicallyNow(() => {
      if (!ctx.store.eventExists("retro.solve-queued", { period }))
        ctx.store.appendEvent("retro.solve-queued", { period });
    });
  }
}

/** The values of the measure on each of the 7 days that end at the window end, newest first. */
function sevenDays(
  ctx: RetroDeps,
  key: string,
  end: number,
): { end: string; value: number | string; base: number }[] {
  const input = readSlowLoopInput(ctx.store, end, 6);
  return Array.from({ length: 7 }, (_, k) => {
    const at = end - k * DAY_MS;
    const m = slowLoopMeasures(input, at).measures.find((x) => x.key === key);
    return { end: new Date(at).toISOString(), value: m?.value ?? "not judged", base: m?.base ?? 0 };
  });
}

/** The rows an evidence id names: a message, a session or a card, as the measure counted it. */
function evidenceRows(store: Store, key: string, ids: readonly string[]): unknown[] {
  return ids.map((id) => {
    if (["tl_pending", "ask_share", "relayed", "owner_decisions"].includes(key)) {
      const m = store.getMessage(Number(id));
      return m === null
        ? { id }
        : {
            id,
            from: m.from_addr,
            to: m.to_addr,
            type: m.type,
            card: m.card_id ?? null,
            at: new Date(m.created_at).toISOString(),
            text: m.text.slice(0, TEXT_CHARS),
          };
    }
    if (["role_tokens", "engineer_context"].includes(key)) {
      const r = store.getSession(id);
      return r === null ? { id } : { id, name: r.name, role: r.role, card: r.card_id };
    }
    return { id };
  });
}

/** The input file of one solver and the name of its session period. */
function writeSolverInput(ctx: RetroDeps, home: string, date: string, problem: EventRow): string {
  const rec = recordOf(problem);
  const end = Date.parse(rec.window_end);
  const file = retroInputFile(home, `${date}-p${problem.id}`);
  mkdirSync(join(home, "retro"), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      {
        problem: rec,
        measure: {
          key: rec.measure,
          name: rec.name,
          direction: rec.direction,
          threshold: rec.threshold,
        },
        values_7_days: sevenDays(ctx, rec.measure, Number.isFinite(end) ? end : ctx.store.now()),
        evidence: evidenceRows(ctx.store, rec.measure, rec.evidence),
      },
      null,
      2,
    ),
  );
  return file;
}

const SOLVER_TASK =
  "Find the cause of this problem in the code of devd, and propose one fix of that cause as a card text in the card format. Write the card text to a file. The first line is the card title. Then hand it in: `devd retro propose --problem <id> --file <path> --type tactical|structural`. Mark it `tactical` for a defect in one rule or function, `structural` when it changes who does what, a role or a table of the store.";

/** The text a solver starts with: the input file and the task. */
function solverPrompt(file: string, problem: number, findings?: string): string {
  const head = `Retro problem ${problem}. Read ${file}. ${SOLVER_TASK.replace("<id>", String(problem))}`;
  return findings === undefined
    ? head
    : `${head}\n\nThe review returned your last proposal. Fix what it names and hand in a new proposal.\n\n${findings}`;
}

/**
 * The date of `now` when a solver may start: the retro is on, the retro model is set, it is not
 * quiet hours, no solver runs and fewer than 3 solvers started today (a restart counts too).
 * Null when none may start.
 */
function solverAdmitted(ctx: RetroDeps, now: number): string | null {
  if (ctx.config.retro?.enabled !== true) return null;
  if (retroModelRef(ctx.config) === undefined || inQuietHours(ctx.config, now)) return null;
  const date = localTime(now, emTimezone(ctx.config)).date;
  if (ctx.store.runningSessions().some((r) => r.role === "retro" && SOLVER_NAME.test(r.name)))
    return null;
  const started = ctx.store
    .eventsOfKind("retro.solver-start")
    .filter((e) => e.data.date === date).length;
  return started >= SOLVERS_PER_DAY ? null : date;
}

/**
 * Starts the solver of the oldest problem that has no solver, no card and is not closed: one
 * session of the role retro, one at a time, at most 3 starts a day, needing the retro model and
 * no quiet hour. A failed start is recorded and tried again on later passes (3 tries a day for
 * the problem, then the next day); it does not count toward the 3 starts.
 */
export async function retroSolverStep(ctx: RetroDeps, now: number): Promise<void> {
  if (ctx.config.retro?.enabled !== true) return;
  const date = localTime(now, emTimezone(ctx.config)).date;
  const triesOf = (id: number): number =>
    failedTries(ctx.store, { kind: "solver", problem: id, date });
  const problem = problemsOf(ctx.store).find(
    (p) =>
      !ctx.store.eventExists("retro.solver-start", { problem: p.id }) &&
      !ctx.store.eventExists("retro.proposal", { problem: p.id }) &&
      closing(ctx, p.id) === null &&
      triesOf(p.id) < START_TRIES,
  );
  if (problem === undefined) return;
  const tried = triesOf(problem.id);
  const period = `${date}-p${problem.id}`;
  const home = devdHome(ctx.env);
  // A start that an earlier pass stopped waiting for is recorded even while its session runs.
  const late = lateSession(ctx.store, `retro:${period}`, 0);
  if (late !== null) {
    ctx.store.appendEvent("retro.solver-start", {
      problem: problem.id,
      session: `retro:${period}`,
      file: retroInputFile(home, period),
      date,
      round: 1,
      started_at: late.started_at,
    });
    return;
  }
  if (solverAdmitted(ctx, now) === null) return;
  try {
    const file = writeSolverInput(ctx, home, date, problem);
    const res = await ctx.spawn(
      ["spawn", "retro", "--period", period, "--prompt", solverPrompt(file, problem.id)],
      home,
    );
    if (updatedRefusal(res.stderr)) return;
    if (res.exitCode !== 0)
      throw new Error(
        `exit ${res.exitCode}: ${(res.stderr || res.stdout).trim().split("\n")[0] ?? ""}`,
      );
    ctx.store.appendEvent("retro.solver-start", {
      problem: problem.id,
      session: `retro:${period}`,
      file,
      date,
      round: 1,
    });
  } catch (e) {
    if (budgetRefusal(e)) return;
    ctx.store.appendEvent("retro.start-failed", {
      kind: "solver",
      problem: problem.id,
      date,
      attempt: tried + 1,
      why: messageOf(e),
    });
    ctx.fail(`retro solver start failed: ${messageOf(e)}`);
  }
}

/** The title and the body of a proposal: the first line is the title. */
function splitProposal(text: string): { title: string; body: string } {
  const lines = text.trim().split("\n");
  const title = (lines[0] ?? "")
    .replace(/^#+\s*/, "")
    .trim()
    .slice(0, 200);
  return { title, body: lines.slice(1).join("\n").trim() };
}

/** Stores the end of a problem: its card or its state, and the message for the EM, in one step. */
function closeProblem(
  ctx: RetroDeps,
  problem: number,
  data: Record<string, unknown>,
  message?: Parameters<Store["addDevdMessage"]>[0],
): void {
  ctx.store.atomically(() => {
    ctx.store.appendEvent("retro.card", json({ problem, ...data }));
    if (message !== undefined) ctx.store.addDevdMessage(message);
  });
}

/** Files the card of a passed proposal, once for its problem; the card id, or null. */
async function fileProposal(
  ctx: RetroDeps,
  filing: RetroFiling,
  project: string,
  problem: EventRow,
  proposal: EventRow,
): Promise<string | null> {
  const { title, body } = splitProposal(str(proposal.data.text));
  const event = `retro.filed-p${problem.id}`;
  const warnings: string[] = [];
  const deps = {
    store: ctx.store,
    config: ctx.config,
    env: ctx.env,
    tracker: filing.tracker,
    warn: (line: string) => warnings.push(line),
  };
  const id = await fileOnce(deps, project, {
    check: "retro",
    event,
    card: { title, description: body },
    data: { problem: String(problem.id) },
  });
  for (const w of warnings) ctx.fail(w);
  // A write that an earlier pass made and did not record is found in the event.
  const recorded = ctx.store.eventWhere(event, { project }, "newest")?.data.card;
  return id ?? (typeof recorded === "string" ? recorded : null);
}

/** Moves the filed card to Todo (tactical) or Backlog (structural); a failure is a tick error. */
async function placeCard(
  ctx: RetroDeps,
  filing: RetroFiling,
  project: string,
  card: string,
  type: string,
): Promise<boolean> {
  const open = openConnection(ctx.config, project, ctx.env, filing.tracker);
  if (!open.ok) return false;
  const cache = { store: ctx.store, clock: filing.clock };
  if (type === "structural") {
    const back = await moveToBacklog(cache, open.value, trackerId(card), "retro");
    if (!back.ok) ctx.fail(`retro card ${card} not placed: ${back.error.kind}`);
    return back.ok;
  }
  const moved = await moveStage(cache, open.value, trackerId(card), "todo", "retro");
  if (moved.failure !== null) {
    const why =
      typeof moved.failure === "string" ? moved.failure : describeCardError(moved.failure);
    ctx.fail(`retro card ${card} not placed: ${why}`);
  }
  return moved.failure === null;
}

/** True when an open card already holds the cause, as the review named it. */
async function openCard(
  ctx: RetroDeps,
  filing: RetroFiling,
  project: string,
  card: string,
): Promise<boolean> {
  const open = openConnection(ctx.config, project, ctx.env, filing.tracker);
  if (!open.ok) return false;
  try {
    const found = await open.value.tracker.card(trackerId(card));
    return found.ok && !isClosedType(found.value.state.type);
  } catch {
    return false;
  }
}

/** The message for the EM about a problem that ended with no card. */
function noCardMessage(
  kind: "retro-no-fix" | "retro-no-project",
  text: string,
): Parameters<Store["addDevdMessage"]>[0] {
  return { kind, type: "message", from: "devd", to: "em", text };
}

/** Files the card of a proposal that passed review, or closes the problem with its reason. */
async function fileProblem(
  ctx: RetroDeps,
  filing: RetroFiling,
  problem: EventRow,
  proposal: EventRow,
  existing: string | null,
): Promise<void> {
  const project = fixProjectOf(ctx.config);
  if (project === undefined) {
    closeProblem(
      ctx,
      problem.id,
      { state: "no-project" },
      noCardMessage(
        "retro-no-project",
        `Retro problem ${problem.id} (${str(problem.data.measure)}) has a fix that passed review, but the config key retro.fix_project is not set, so no card was filed. Set the key to the project for the fix cards.`,
      ),
    );
    return;
  }
  if (existing !== null && (await openCard(ctx, filing, project, existing))) {
    closeProblem(ctx, problem.id, { state: "has-card", card: existing });
    return;
  }
  const type = str(proposal.data.type) === "structural" ? "structural" : "tactical";
  const card = await fileProposal(ctx, filing, project, problem, proposal);
  if (card === null) return;
  // The problem closes only when the card is in its state; a later pass places the same card.
  if (!(await placeCard(ctx, filing, project, card, type))) return;
  closeProblem(
    ctx,
    problem.id,
    { state: "filed", card, type },
    type === "structural"
      ? {
          kind: "retro-start-ask",
          type: "ask",
          from: "devd",
          to: "em",
          card_id: card,
          text: `The retro filed ${card} in Backlog for problem ${problem.id} (${str(problem.data.measure)}): ${splitProposal(str(proposal.data.text)).title}. It changes who does what, a role or a table of the store. Start this card?`,
        }
      : undefined,
  );
}

/** Returns the findings of a failed round to the solver: a message, or a new solver session. */
async function returnToSolver(
  ctx: RetroDeps,
  problem: EventRow,
  round: number,
  findings: string,
  now: number,
): Promise<void> {
  const solver = ofProblem(ctx.store, "retro.solver-start", problem.id).at(-1);
  const name = str(solver?.data.session);
  const row = ctx.store
    .listSessions()
    .filter((r) => r.name === name)
    .at(-1);
  const late = lateSession(ctx.store, name, solver?.at ?? 0);
  if (late !== null) {
    // A start that an earlier pass stopped waiting for: record it, even while it runs.
    ctx.store.appendEvent("retro.solver-start", {
      problem: problem.id,
      session: name,
      file: str(solver?.data.file),
      date: localTime(now, emTimezone(ctx.config)).date,
      round: round + 1,
      started_at: late.started_at,
    });
    return;
  }
  if (row !== undefined && row.status === "running") {
    ctx.store.addDevdMessage({
      kind: "retro-return",
      type: "message",
      from: "devd",
      to: row.session_id,
      text: `Review round ${round} of your proposal for retro problem ${problem.id} did not pass.\n${findings}`,
    });
    ctx.store.appendEvent("retro.return", { problem: problem.id, round, via: "message" });
    return;
  }
  // A restart passes the same checks as a first start.
  const today = solverAdmitted(ctx, now);
  if (today === null) return;
  const date = str(solver?.data.date);
  const tried = failedTries(ctx.store, { kind: "solver", problem: problem.id, date: today });
  if (tried >= START_TRIES) return;
  try {
    const home = devdHome(ctx.env);
    const period = name.replace(/^retro:/, "") || `${date}-p${problem.id}`;
    const file = str(solver?.data.file);
    const res = await ctx.spawn(
      ["spawn", "retro", "--period", period, "--prompt", solverPrompt(file, problem.id, findings)],
      home,
    );
    if (updatedRefusal(res.stderr)) return;
    if (res.exitCode !== 0)
      throw new Error(
        `exit ${res.exitCode}: ${(res.stderr || res.stdout).trim().split("\n")[0] ?? ""}`,
      );
    ctx.store.appendEvent("retro.solver-start", {
      problem: problem.id,
      session: `retro:${period}`,
      file,
      date: today,
      round: round + 1,
    });
  } catch (e) {
    if (budgetRefusal(e)) return;
    ctx.store.appendEvent("retro.start-failed", {
      kind: "solver",
      problem: problem.id,
      date: today,
      attempt: tried + 1,
      why: messageOf(e),
    });
    ctx.fail(`retro solver start failed: ${messageOf(e)}`);
  }
}

/** One review round of the newest proposal of a problem; the problem moves on by its verdict. */
async function reviewRound(
  ctx: RetroDeps,
  filing: RetroFiling,
  problem: EventRow,
  proposal: EventRow,
): Promise<void> {
  const reviews = ofProblem(ctx.store, "retro.review", problem.id);
  const round = reviews.length + 1;
  const input: RetroReviewInput = {
    problem: recordOf(problem),
    proposal: str(proposal.data.text),
    type: str(proposal.data.type) === "structural" ? "structural" : "tactical",
    round,
    question: REVIEW_QUESTION,
    demand: REVIEW_DEMAND,
    earlier: reviews.map((r) => str(r.data.findings)),
  };
  const got = await filing.review(input);
  if (!got.ok) {
    // A call that met a usage limit is a wait: no error and no round; a later pass reviews it.
    if (got.limited === true) return;
    ctx.fail(`retro review of problem ${problem.id} failed: ${got.reason}`);
    return;
  }
  // Only the answer `cause` with a reason passes; `symptom`, no answer and no reason fail.
  const passed = got.verdict === "PASS" && got.answer === "cause" && got.reason.trim() !== "";
  ctx.store.appendEvent("retro.review", {
    problem: problem.id,
    proposal: proposal.id,
    round,
    answer: got.answer,
    reason: got.reason,
    verdict: passed ? "PASS" : "FAIL",
    findings: got.findings,
    existing_card: got.existing_card,
    question: REVIEW_QUESTION,
  });
  if (passed) return;
  if (round >= REVIEW_ROUNDS) {
    closeProblem(
      ctx,
      problem.id,
      { state: "no-fix", findings: got.findings },
      noCardMessage(
        "retro-no-fix",
        `Retro problem ${problem.id} (${str(problem.data.measure)}) has no fix: ${REVIEW_ROUNDS} review rounds did not pass. The last findings:\n${got.findings}`,
      ),
    );
    return;
  }
}

/** True when a failed review round still has to go back to the solver. */
function returnPending(store: Store, problem: EventRow, review: EventRow): boolean {
  const round = num(review.data.round);
  return (
    round < REVIEW_ROUNDS &&
    !store.eventExists("retro.return", { problem: problem.id, round }) &&
    !store.eventExists("retro.solver-start", { problem: problem.id, round: round + 1 })
  );
}

/** The review of the newest proposal of one problem, if it has one. */
const reviewOf = (store: Store, problem: EventRow, proposal: EventRow): EventRow | undefined => {
  const review = ofProblem(store, "retro.review", problem.id).at(-1);
  return review?.data.proposal === proposal.id ? review : undefined;
};

/** One problem: review its newest proposal, then file it, or return the failed round. */
async function gateProblem(
  ctx: RetroDeps,
  filing: RetroFiling,
  problem: EventRow,
  now: number,
): Promise<void> {
  const proposal = ofProblem(ctx.store, "retro.proposal", problem.id).at(-1);
  if (proposal === undefined) return;
  let review = reviewOf(ctx.store, problem, proposal);
  if (review === undefined) {
    await reviewRound(ctx, filing, problem, proposal);
    review = reviewOf(ctx.store, problem, proposal);
  }
  if (review === undefined || closing(ctx, problem.id) !== null) return;
  if (review.data.verdict === "PASS")
    await fileProblem(ctx, filing, problem, proposal, str(review.data.existing_card) || null);
  else if (returnPending(ctx.store, problem, review))
    await returnToSolver(ctx, problem, num(review.data.round), str(review.data.findings), now);
}

/**
 * The gate of the fix proposals: for each open problem, files the card of a proposal whose newest
 * review passed, reviews a proposal that has no review yet, and returns a failed round to the
 * solver. Three failed rounds close the problem as `no-fix`.
 */
export async function retroGateStep(ctx: RetroDeps, now: number): Promise<void> {
  const filing = ctx.filing;
  if (ctx.config.retro?.enabled !== true || filing === undefined) return;
  for (const problem of problemsOf(ctx.store)) {
    if (closing(ctx, problem.id) !== null) continue;
    try {
      await gateProblem(ctx, filing, problem, now);
    } catch (e) {
      ctx.fail(`retro gate of problem ${problem.id} failed: ${messageOf(e)}`);
    }
  }
}

/** All three steps of a retro pass in order; the tick runs each under its own budget. */
export async function retroPass(ctx: RetroDeps, now: number): Promise<void> {
  await retroStep(ctx, now);
  await retroSolverStep(ctx, now);
  await retroGateStep(ctx, now);
}
