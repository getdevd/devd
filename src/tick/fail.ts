import { openFindingBlocker } from "./blocker.ts";
import { TICK_CALL_DEADLINE_MS } from "./calls.ts";
import { recordAct, recordError, type TickCtx } from "./pass.ts";

/** What a failure message needs of the pass. */
export type FailCtx = Pick<TickCtx, "store" | "tally" | "failed"> & Partial<Pick<TickCtx, "tell">>;

const ONE_LINE = /\s+/g;

/** The text of a failure message: it names the card, the code and the error text. */
const failLine = (card: string, code: string, error: string): string =>
  `devd tick: ${card} failed ${code}: ${error.replace(ONE_LINE, " ").trim()}`;

/** The pass budget a failure tell needs: the tell deadline and a reserve for the session-alive check. */
const ALIVE_RESERVE_MS = 10_000;
const FAIL_TELL_BUDGET_MS = TICK_CALL_DEADLINE_MS + ALIVE_RESERVE_MS;
/** The most failure tells one pass admits. */
const FAIL_TELLS_PER_PASS = 3;

/** True when the `fail:<card>:<code>` act is written. */
const hasFailAct = (ctx: Pick<FailCtx, "store">, card: string, code: string): boolean =>
  ctx.store.hasTickAct(`fail:${card}:${code}`);

/**
 * Admits `card` to a failure tell: it has no act, the pass has admitted fewer than
 * `FAIL_TELLS_PER_PASS` (`admitted`), and the pass budget holds the tell and its reserve.
 * The act is written before the tell starts, so a tell that is cut off is not sent again.
 * Returns true when the card is admitted; `sendFailure` then sends the tell.
 */
export function admitFailure(
  ctx: FailCtx & Partial<Pick<TickCtx, "calls">>,
  project: string,
  card: string,
  code: string,
  admitted: number,
): boolean {
  if (ctx.tell === undefined || admitted >= FAIL_TELLS_PER_PASS) return false;
  if ((ctx.calls?.remainingMs() ?? Number.POSITIVE_INFINITY) < FAIL_TELL_BUDGET_MS) return false;
  if (hasFailAct(ctx, card, code)) return false;
  return recordAct(ctx, project, {
    key: `fail:${card}:${code}`,
    card,
    session: null,
    action: "fail",
  });
}

/** Sends the tell of an admitted card. An error is a `tick.error`; the act stays. */
export async function sendFailure(
  ctx: FailCtx,
  project: string,
  card: string,
  code: string,
  error: string,
  to = `tl:${project}`,
): Promise<void> {
  // The failure is the blocker of the card; no message is sent, whatever address was meant.
  try {
    openFindingBlocker(ctx.store, project, {
      card,
      cause: `card-failed.${code}`,
      detail: failLine(card, code, error),
    });
  } catch (e) {
    recordError(ctx, project, card, "record", e);
  }
  void to;
}

/**
 * Tells the project's TL once that `code` failed for `card`. The `fail:<card>:<code>` act
 * key makes a second call, in this tick or a later one, a no-op. A tell that fails is a
 * `tick.error` and leaves no act, so the next tick tries it again.
 */
export async function tellFailure(
  ctx: FailCtx,
  project: string,
  card: string,
  code: string,
  error: string,
  /** `deferral`: a failed send is a `tick.deferral` note, not a `tick.error`. */
  onSendFail: "error" | "deferral" = "error",
): Promise<void> {
  const key = `fail:${card}:${code}`;
  if (ctx.store.hasTickAct(key)) return;
  try {
    openFindingBlocker(ctx.store, project, {
      card,
      cause: `card-failed.${code}`,
      detail: failLine(card, code, error),
    });
  } catch (e) {
    if (onSendFail === "error") recordError(ctx, project, card, "record", e);
    return;
  }
  recordAct(ctx, project, { key, card, session: null, action: "fail" });
}

/** A deferral at one stage that lasts longer than this is reported to the TL. */
const DEFERRAL_REPORT_AFTER_MS = 30 * 60_000;

/** A lock wait in a refusal varies by a millisecond between passes: two texts differing only in it are one. */
const sameText = (a: unknown, b: string): boolean =>
  typeof a === "string" && a.replace(WAIT_MS, "# ms") === b.replace(WAIT_MS, "# ms");
const WAIT_MS = /\d+ ms\b/g;

/**
 * Tells the TL once when `card` stays deferred at `stage` with the same refusal text for more than
 * 30 minutes. The episode is the unbroken run of `tick.deferral` notes of that stage and text,
 * ended by a `tick.act` that is not a failure report, or by a note of another text. Call it after
 * the pass wrote the note. The act key names the first-seen time, so one episode gives one message.
 */
export async function reportDeferral(
  ctx: FailCtx,
  project: string,
  card: string,
  stage: string,
  text: string,
  now: number,
): Promise<void> {
  let first: number | null = null;
  let count = 0;
  try {
    const events = ctx.store.cardEventsOfKind(card, "tick.deferral", "tick.act");
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e === undefined) break;
      if (e.kind === "tick.act") {
        if (e.data.action === "fail") continue;
        break;
      }
      if (e.data.stage !== stage) continue;
      if (sameText(e.data.error, text) === false) break;
      first = e.at;
      count++;
    }
  } catch {
    return;
  }
  if (first === null || now - first <= DEFERRAL_REPORT_AFTER_MS) return;
  const since = new Date(first).toISOString();
  await tellFailure(
    ctx,
    project,
    card,
    `deferral-${stage}-${first}`,
    `deferred at stage ${stage} since ${since} (first seen), ${count} deferrals: ${text}`,
    "deferral",
  );
}
