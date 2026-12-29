import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../core/config.ts";
import { devdHome } from "../core/config.ts";
import type { EventRow, MessageRow, Store } from "../core/store.ts";
import { CLAIM_GRACE_MS, type GroomUnits, unitsReady } from "./groom-unit.ts";
import { asBlock, proposalOfAsk } from "./proposal.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** An ask older than this gets no decision. */
const ASK_MAX_AGE_MS = 2 * HOUR_MS;
/** No unit starts when less than this (USD) of the daily limit is left. */
const DECIDER_MIN_USD = 0.5;
/** The most (USD) one decider session may cost. */
const DECIDER_SESSION_USD = 1.5;
/** A unit that has no result after this long is failed, whatever the process manager says. */
export const UNIT_MAX_MS = 20 * 60_000;
const UNIT_RUNTIME_S = 900;
const SETENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** After this many acted decisions on one card, its next block goes to the tech lead. */
export const ACTED_PER_CARD = 3;

/** The state rows of the decider, and its decisions. */
const STATE = "block.decider";
const DECISION = "block.decision";

const isDecider = (e: EventRow): boolean => e.kind === STATE || e.data.mode === "decider";
const askOf = (e: EventRow): number | null => (typeof e.data.ask === "number" ? e.data.ask : null);
const costOf = (e: EventRow): number =>
  typeof e.data.cost_usd === "number" && Number.isFinite(e.data.cost_usd) ? e.data.cost_usd : 0;

/** The start of the UTC day of `ms`. */
const utcDayStart = (ms: number): number => ms - (ms % DAY_MS);

/** The decider events of the UTC day of `now` and the hours before it, oldest first. */
function deciderEvents(store: Pick<Store, "eventsOfKind">, now: number): EventRow[] {
  return store
    .eventsOfKind({ since: utcDayStart(now) - 3 * HOUR_MS }, STATE, DECISION)
    .filter(isDecider);
}

/** True for a state row that ends the unit of its ask: the result is routed, or the unit failed. */
const ends = (e: EventRow): boolean =>
  e.kind === STATE && (e.data.state === "done" || e.data.state === "failed");

/**
 * The cost (USD) of the decider in the UTC day of `now`: its decisions and its failed sessions.
 * A replay decision, and anything of another UTC day, is not counted.
 */
export function deciderSpentToday(store: Pick<Store, "eventsOfKind">, now: number): number {
  const start = utcDayStart(now);
  return deciderEvents(store, now)
    .filter((e) => e.at >= start && (e.kind !== STATE || e.data.state === "failed"))
    .reduce((sum, e) => sum + costOf(e), 0);
}

/** The money (USD) that is claimed and not yet stored: the limit of each unit with no result. */
function deciderReserved(events: readonly EventRow[]): number {
  const decided = new Set(events.filter((e) => e.kind === DECISION).map(askOf));
  const over = new Set(events.filter(ends).map(askOf));
  return events
    .filter(
      (e) =>
        e.kind === STATE &&
        e.data.state === "started" &&
        !decided.has(askOf(e)) &&
        !over.has(askOf(e)),
    )
    .reduce((sum, e) => sum + (typeof e.data.limit_usd === "number" ? e.data.limit_usd : 0), 0);
}

/**
 * True while the unit of the ask `ask` runs: it has a start row, no end row, and its time limit
 * has not passed. The tech lead is not woken for such an ask. A unit that ends with no result, or
 * passes its time limit, releases the ask on the next pass.
 */
export function deciderHolds(store: Pick<Store, "eventWhere">, ask: number, now: number): boolean {
  const started = store.eventWhere(STATE, { ask, state: "started" }, "newest");
  if (started === null || now - started.at > UNIT_MAX_MS) return false;
  return (
    store.eventWhere(STATE, { ask, state: "done" }, "newest") === null &&
    store.eventWhere(STATE, { ask, state: "failed" }, "newest") === null
  );
}

/** How many decisions of the card were given to its worker, by an answer or a card edit. */
export function actedOnCard(store: Pick<Store, "cardEventsOfKind">, card: string): number {
  return store
    .cardEventsOfKind(card, STATE)
    .filter((e) => e.data.state === "done" && e.data.acted === true).length;
}

/** What the tick step needs; a test gives its own. */
export type DeciderCtx = {
  readonly config: Pick<Config, "block_decider">;
  readonly store: Pick<
    Store,
    | "eventsOfKind"
    | "eventWhere"
    | "cardEventsOfKind"
    | "appendEvent"
    | "sessionAsksToLeads"
    | "proposalAsksToLeads"
    | "answerTo"
    | "getSession"
    | "atomically"
  >;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly life: { readonly clock: { now(): number } };
  readonly groomUnits?: GroomUnits | undefined;
};

const unitName = (ask: number): string => `devd-decider-${ask}`;
const unitDir = (env: DeciderCtx["env"], unit: string): string =>
  join(devdHome(env), "block-decider", unit);

/** True when the process manager lists the unit dead, after the grace time of its start. */
const isDead = (ctx: DeciderCtx, unit: string, age: number): boolean =>
  ctx.groomUnits?.form !== "detached" &&
  age > CLAIM_GRACE_MS &&
  ctx.groomUnits?.active(unit) === "dead";

/** Marks a unit with no result as failed. A stored decision has its own cost, so it costs nothing more. */
function failUnit(ctx: DeciderCtx, e: EventRow, dead: boolean, decided: boolean): void {
  const limit = typeof e.data.limit_usd === "number" ? e.data.limit_usd : DECIDER_SESSION_USD;
  ctx.store.appendEvent(STATE, {
    ask: askOf(e),
    state: "failed",
    reason: dead ? "the unit ended with no result" : "the unit ran past its time limit",
    cost_usd: decided ? 0 : limit,
    limit_usd: limit,
  });
}

/** Marks each unit that has run too long, or that the manager lists dead, as failed. Returns true while one runs. */
function settleRunning(ctx: DeciderCtx, events: readonly EventRow[], now: number): boolean {
  const over = new Set(events.filter(ends).map(askOf));
  const decided = new Set(events.filter((e) => e.kind === DECISION).map(askOf));
  let running = false;
  for (const e of events) {
    const ask = askOf(e);
    if (e.kind !== STATE || e.data.state !== "started" || ask === null || over.has(ask)) continue;
    const dead = isDead(ctx, unitName(ask), now - e.at);
    if (!dead && now - e.at <= UNIT_MAX_MS) running = true;
    else failUnit(ctx, e, dead, decided.has(ask));
  }
  return running;
}

/**
 * True while the block of an ask is open. A proposal is open until it is closed, so an answer in
 * words does not settle it; any other ask is settled by its first answer.
 */
function isOpenBlock(ctx: DeciderCtx, ask: MessageRow): boolean {
  if (ask.message_kind === "card-proposal") return proposalOfAsk(ctx.store, ask)?.status === "open";
  return ctx.store.answerTo(ask.id) === null;
}

/** The oldest ask that the decider may decide, or null. */
function nextAsk(
  ctx: DeciderCtx,
  projects: readonly string[],
  events: readonly EventRow[],
  now: number,
): MessageRow | null {
  const seen = new Set(
    events
      .filter((e) => e.kind === DECISION || (e.kind === STATE && e.data.state !== "skipped"))
      .map(askOf),
  );
  const since = now - ASK_MAX_AGE_MS;
  const asks = [
    ...ctx.store.sessionAsksToLeads(since),
    ...ctx.store.proposalAsksToLeads(since),
  ].sort((a, b) => a.id - b.id);
  for (const raw of asks) {
    const ask = asBlock(ctx.store, raw);
    if (seen.has(ask.id) || !projects.includes(ask.to_addr.slice("tl:".length))) continue;
    if (ctx.store.getSession(ask.from_addr)?.role !== "engineer") continue;
    if (!isOpenBlock(ctx, ask)) continue;
    if (ask.card_id != null && actedOnCard(ctx.store, ask.card_id) >= ACTED_PER_CARD) continue;
    return ask;
  }
  return null;
}

/**
 * The tick step of the block decider. It starts one background unit for the oldest new block of a
 * listed project, so the pass never waits for a model. One unit runs at a time. With less than
 * `DECIDER_MIN_USD` of the daily limit left, no unit starts and the ask is noted once as not run.
 */
export function blockDeciderStep(ctx: DeciderCtx): void {
  const cfg = ctx.config.block_decider;
  const units = ctx.groomUnits;
  if (cfg === undefined || units === undefined || !unitsReady(units)) return;
  const now = ctx.life.clock.now();
  if (settleRunning(ctx, deciderEvents(ctx.store, now), now)) return;
  const events = deciderEvents(ctx.store, now);
  const ask = nextAsk(ctx, cfg.projects, events, now);
  if (ask === null) return;
  const claimed = ctx.store.atomically(() => {
    const fresh = deciderEvents(ctx.store, now);
    const left = cfg.daily_usd - deciderSpentToday(ctx.store, now) - deciderReserved(fresh);
    if (left < DECIDER_MIN_USD) return { left, limit: 0 };
    const limit = Math.min(left, DECIDER_SESSION_USD);
    // The state row comes first: a unit that never ends is then found and failed by a later pass.
    ctx.store.appendEvent(STATE, {
      ask: ask.id,
      state: "started",
      unit: unitName(ask.id),
      limit_usd: limit,
    });
    return { left, limit };
  });
  const { left, limit } = claimed;
  if (left < DECIDER_MIN_USD) {
    const noted = events.some(
      (e) => e.kind === STATE && e.data.state === "skipped" && askOf(e) === ask.id,
    );
    if (!noted)
      ctx.store.appendEvent(STATE, {
        ask: ask.id,
        state: "skipped",
        reason: "cost",
        left_usd: Math.max(left, 0),
      });
    return;
  }
  const unit = unitName(ask.id);
  const dir = unitDir(ctx.env, unit);
  const env = Object.fromEntries(
    Object.entries(ctx.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  let launched = false;
  try {
    mkdirSync(dir, { recursive: true });
    // Each variable goes by name, so no value is in the argument list.
    launched = units.launch({
      unit,
      args: [
        "--user",
        "--unit",
        unit,
        "--collect",
        "--same-dir",
        `--property=RuntimeMaxSec=${UNIT_RUNTIME_S}`,
        ...Object.keys(env)
          .filter((k) => SETENV_NAME.test(k))
          .flatMap((k) => ["--setenv", k]),
        "devd",
        "block-decider",
        "run",
        "--ask",
        String(ask.id),
        "--budget-usd",
        limit.toFixed(4),
        dir,
      ],
      env,
      cwd: devdHome(ctx.env),
    });
  } catch {
    launched = false;
  }
  if (!launched)
    ctx.store.appendEvent(STATE, {
      ask: ask.id,
      state: "failed",
      reason: "the unit did not start",
      cost_usd: 0,
      limit_usd: limit,
    });
}
