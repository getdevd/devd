import { symptomOf } from "../core/card-sections.ts";
import { tickSymptomHours } from "../core/config.ts";
import { landingsFold } from "../core/folds/landings.ts";
import { issueListed } from "../core/issue-allowlist.ts";
import type { EventRow } from "../core/store.ts";
import { earlyCheck, symptomHeld, symptomWindowMs } from "../flow/accept.ts";
import { commentCard, type OpenConnection, readCard } from "../trackers/cards.ts";
import { moveStage } from "../trackers/stage.ts";
import { openBlocker } from "./blocker.ts";
import { connectionOf } from "./finish.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The longest a symptom query may run (ms). */
export const SYMPTOM_LIMIT_MS = 5_000;
const HOUR_MS = 60 * 60_000;

type Result = "fell" | "not-fell" | "unreadable";

/** The events of one kind by the `card.landed` id of the landing they name. */
function byLanding(events: readonly EventRow[]): Map<number, EventRow> {
  const out = new Map<number, EventRow>();
  for (const e of events) if (typeof e.data.landing === "number") out.set(e.data.landing, e);
  return out;
}

/** The query of a card that the pass reads: its newest replaced query, else `stored`. */
function queryOf(ctx: TickCtx, card: string, stored: string): string {
  const replaced = ctx.store.eventWhere("card.symptom-replaced", { card }, "newest");
  return typeof replaced?.data.query === "string" ? replaced.data.query : stored;
}

/**
 * The checks that settle their landing: a check older than the newest read of its landing does
 * not, because a replace wrote a new baseline after the unreadable one that the check recorded.
 */
export function settledChecks(
  reads: ReadonlyMap<number, EventRow>,
  checks: ReadonlyMap<number, EventRow>,
): Map<number, EventRow> {
  const out = new Map<number, EventRow>();
  for (const [landing, check] of checks) {
    const read = reads.get(landing);
    if (read === undefined || check.id > read.id) out.set(landing, check);
  }
  return out;
}

export { byLanding };

function resultOf(before: number | null, after: number | null): Result {
  if (before === null || after === null) return "unreadable";
  return after < before ? "fell" : "not-fell";
}

/** Comments, then moves the card to Todo with the cause of an unfallen symptom. False on a failure. */
async function reopen(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  card: string,
  landing: number,
  query: string,
  before: number,
  after: number,
): Promise<boolean> {
  const read = await readCard(open, card);
  if (!read.ok) {
    recordError(ctx, project, card, "card", `could not read ${card}: ${read.error.kind}`);
    return false;
  }
  const body = `The symptom number did not fall after this card landed.\nquery: \`${query}\`\nbefore: ${before}\nafter: ${after}`;
  // A retry after a failed move does not comment again: the event marks the comment of this landing.
  const commented = ctx.store
    .cardEventsOfKind(card, "card.symptom-commented")
    .some((e) => e.data.landing === landing);
  if (!commented) {
    const sent = await commentCard(open, card, body);
    if (!sent.ok) {
      recordError(ctx, project, card, "card", `could not comment on ${card}: ${sent.error.kind}`);
      return false;
    }
    ctx.store.appendEvent("card.symptom-commented", { card, landing });
  }
  const moved = await moveStage(
    { store: ctx.store, clock: ctx.life.clock },
    open,
    card,
    "todo",
    "symptom-unfallen",
    { currentId: read.value.id, extra: { actor: "tick" } },
  );
  if (moved.failure !== null) {
    const why = typeof moved.failure === "string" ? moved.failure : moved.failure.kind;
    recordError(ctx, project, card, "card", `could not move ${card} to Todo: ${why}`);
    return false;
  }
  return true;
}

/** Writes the baseline of one landing. A query that cannot be read gives a null `before`. */
async function baseline(
  ctx: TickCtx,
  card: string,
  landing: { id: number; commit: string | null },
  query: string,
): Promise<void> {
  const run = await ctx.store.symptomRun(query, ctx.life.clock.now(), SYMPTOM_LIMIT_MS);
  ctx.store.appendEvent("card.symptom-read", {
    card,
    landing: landing.id,
    commit: landing.commit,
    query,
    before: run.ok ? run.value : null,
    ...(run.ok ? {} : { detail: run.why }),
  });
}

/** Reads the number again, reopens or blocks on a number that has not fallen, and records it. */
async function recheck(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  card: string,
  read: EventRow,
): Promise<void> {
  const query = queryOf(ctx, card, String(read.data.query));
  const before = typeof read.data.before === "number" ? read.data.before : null;
  const run = await ctx.store.symptomRun(query, ctx.life.clock.now(), SYMPTOM_LIMIT_MS);
  const after = run.ok ? run.value : null;
  const result = resultOf(before, after);
  if (result === "unreadable") {
    openBlocker(ctx.store, {
      card,
      project,
      cause: `symptom-unreadable.${card}`,
      detail: `the symptom query of ${card} could not be read: ${run.ok ? "the baseline was unreadable" : run.why}`,
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
    });
  } else if (result === "not-fell" && before !== null && after !== null) {
    const earlier = ctx.store
      .cardEventsOfKind(card, "card.symptom-checked")
      .some((e) => e.data.result === "not-fell" && !earlyCheck(ctx.store, e));
    if (earlier) {
      openBlocker(ctx.store, {
        card,
        project,
        cause: `symptom-unfallen.${card}`,
        detail: `the symptom number of ${card} did not fall again (${before} to ${after}): cancel the card or rewrite its symptom`,
        remedy: { kind: "self" },
        check: { kind: "holder-answer" },
      });
    } else if (
      !(await reopen(ctx, project, open, card, Number(read.data.landing), query, before, after))
    ) {
      // Nothing is written: the next pass reads and tries again.
      return;
    }
  }
  ctx.store.appendEvent("card.symptom-checked", {
    card,
    landing: read.data.landing ?? null,
    commit: read.data.commit ?? null,
    before,
    after,
    result,
  });
}

/**
 * Reads the symptom query again for a card that the symptom check holds, at most once an hour. A
 * number below the baseline ends the hold (the newest check then shows a fall) and closes the
 * card's symptom-done-no-landing blocker. A read that fails keeps the hold and stores a failure
 * event, which only paces the next read.
 */
async function reread(ctx: TickCtx, card: string, read: EventRow): Promise<void> {
  if (!symptomHeld(ctx.store, card)) return;
  const now = ctx.life.clock.now();
  if (now - lastReadAt(ctx, card) < HOUR_MS) return;
  const query = queryOf(ctx, card, String(read.data.query));
  const before = typeof read.data.before === "number" ? read.data.before : null;
  const run = await ctx.store.symptomRun(query, now, SYMPTOM_LIMIT_MS);
  const after = run.ok ? run.value : null;
  const result = resultOf(before, after);
  if (result === "unreadable") {
    ctx.store.appendEvent("card.symptom-reread-failed", {
      card,
      detail: run.ok ? "the baseline was unreadable" : run.why,
    });
    return;
  }
  ctx.store.appendEvent("card.symptom-checked", {
    card,
    landing: read.data.landing ?? null,
    commit: read.data.commit ?? null,
    before,
    after,
    result,
    reread: true,
  });
  if (result === "fell") closeDoneNoLanding(ctx, card, after);
}

/** When the symptom query of a card was last read, by a check or by a failed read. */
function lastReadAt(ctx: TickCtx, card: string): number {
  return Math.max(
    ctx.store.eventWhere("card.symptom-checked", { card }, "newest")?.at ?? 0,
    ctx.store.eventWhere("card.symptom-reread-failed", { card }, "newest")?.at ?? 0,
  );
}

/** Closes the open symptom-done-no-landing blocker of a card whose number fell. */
function closeDoneNoLanding(ctx: TickCtx, card: string, after: number | null): void {
  for (const b of ctx.store.listBlockers({ card }))
    if (b.cause === "symptom-done-no-landing" && b.closed_at === null)
      ctx.store.closeBlocker(b.id, `the symptom number fell to ${after}`, "self");
}

/**
 * Opens one blocker for a card that the symptom check reopened and whose Engineer then ended done
 * with no landing after the reopen: the accept flow holds the card out of Done, so nothing else
 * would report it. A card with any open blocker gets none.
 */
function reportDoneNoLanding(ctx: TickCtx, project: string, card: string): void {
  const reopen = ctx.store
    .cardEventsOfKind(card, "card.moved")
    .filter((e) => e.data.cause === "symptom-unfallen")
    .at(-1);
  if (reopen === undefined) return;
  const done = ctx.store.cardEventsOfKind(card, "card.done").at(-1);
  if (done === undefined || done.id < reopen.id) return;
  if ((ctx.store.newestLandingLenient(card)?.id ?? 0) > reopen.id) return;
  const check = ctx.store.eventWhere("card.symptom-checked", { card }, "newest");
  if (check !== null && check.id > reopen.id && check.data.result === "fell") return;
  if (ctx.store.listBlockers({ card }).length > 0) return;
  openBlocker(ctx.store, {
    card,
    project,
    cause: "symptom-done-no-landing",
    detail: `${card} was reopened because its symptom number did not fall, then its Engineer ended done with no new landing: cancel the card or rewrite its symptom`,
    remedy: { kind: "self", text: "cancel the card or rewrite its symptom" },
    check: { kind: "holder-answer" },
  });
}

/** One card of the pass: its baseline, or its check once the hours have passed. */
async function symptomOfCard(
  ctx: TickCtx,
  project: string,
  open: OpenConnection,
  card: string,
  seen: { reads: Map<number, EventRow>; checks: Map<number, EventRow> },
): Promise<void> {
  const landing = ctx.store.newestLandingLenient(card);
  if (landing === null) return;
  if (seen.checks.has(landing.id)) {
    const read = seen.reads.get(landing.id);
    if (read !== undefined) await reread(ctx, card, read);
    return;
  }
  const now = ctx.life.clock.now();
  const read = seen.reads.get(landing.id);
  if (read !== undefined) {
    // A baseline that a replace wrote starts its own window; any other read counts from the landing.
    const since = read.data.replaces === undefined ? landing.at : Math.max(landing.at, read.at);
    const wait = Math.max(
      tickSymptomHours(ctx.config) * HOUR_MS,
      symptomWindowMs(queryOf(ctx, card, String(read.data.query))),
    );
    if (now - since >= wait) await recheck(ctx, project, open, card, read);
    return;
  }
  const text = ctx.store.latestCardText(card);
  const found = text === null ? null : symptomOf(text.description);
  if (found?.kind === "symptom")
    await baseline(ctx, card, landing, queryOf(ctx, card, found.symptom.query));
}

/**
 * Rule: for each landing of a card whose text holds a symptom, writes one `card.symptom-read` with
 * the query's number, and once `tick.symptom_hours` have passed since the landing, one
 * `card.symptom-checked`. A number that has not fallen returns the card to Todo once, with a
 * comment; a second one opens a blocker for the TL. A query that cannot be read opens a blocker.
 * A reopened card whose Engineer ended done with no later landing opens one blocker.
 */
export async function symptomPass(ctx: TickCtx, project: string): Promise<void> {
  const open = connectionOf(ctx, project);
  if (open === null) return;
  const landed = ctx.store.fold(landingsFold).get(open.name)?.landed;
  if (landed === undefined) return;
  const reads = byLanding(ctx.store.eventsOfKind("card.symptom-read"));
  const checks = settledChecks(reads, byLanding(ctx.store.eventsOfKind("card.symptom-checked")));
  // A not-fell check from before the window of its query ended does not settle its landing.
  for (const [landing, check] of checks) if (earlyCheck(ctx.store, check)) checks.delete(landing);
  const seen = { reads, checks };
  for (const [card] of landed) {
    if (!issueListed(ctx.config, project, card)) continue;
    try {
      await symptomOfCard(ctx, project, open, card, seen);
      reportDoneNoLanding(ctx, project, card);
    } catch (e) {
      recordError(ctx, project, card, "card", e);
    }
  }
}
