import { engineerName, storedKey } from "../core/ids.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { readSpend, utcDayStart } from "../metrics/spend-read.ts";
import { describeLifecycleError, stopSessionLocked } from "../sessions/lifecycle.ts";
import { cardLabel } from "./card-label.ts";
import { budgetEnded, messageOf, recordAct, recordError, type TickCtx } from "./pass.ts";

/** The stop reason a card over its cap gets; it shows in the stop list of the EM digest. */
const CARD_CAP_REASON = "card spend cap";

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * Rule: stops the Engineer of each running card whose cost has passed `spend.card_usd`, once per
 * card. It tells the TL and lists one request for the owner, then stops the session with the
 * reason "card spend cap". A stop with a reason is not a crash, so no rule resumes it: only an
 * owner or EM order does, and a card resumed that way is not stopped again. The two messages
 * come first and are stored once by key, so a failed stop is retried without a second message.
 * Unset `spend.card_usd`: nothing is read and nothing stops.
 */
export async function cardSpendCap(ctx: TickCtx, project: string): Promise<void> {
  const cap = ctx.config.spend?.card_usd;
  if (cap === undefined) return;
  const rows = ctx.store
    .runningSessions()
    .filter(
      (r) =>
        r.role === "engineer" && r.verifier !== true && r.project === project && r.card_id !== null,
    );
  if (rows.length === 0) return;
  const now = ctx.life.clock.now();
  const { report } = readSpend(ctx.store, ctx.config, ctx.env, now, 0);
  for (const row of rows) {
    if (budgetEnded(ctx)) return;
    const card = row.card_id ?? "";
    const cost = report.by_card.get(card) ?? 0;
    if (cost <= cap || ctx.store.eventExists("tick.spend-stopped", { card })) continue;
    try {
      const key = `card-cap:${card}`;
      const line = `${cardLabel(ctx.config, card)} cost ${usd(cost)} at list prices; the card cap is ${usd(cap)}`;
      ctx.store.sendOnce(
        "tick.spend-cap-told",
        { key, card },
        {
          kind: "spend-cap-card",
          type: "message",
          to: `tl:${project}`,
          text: `${engineerName(storedKey(card))} was stopped: ${CARD_CAP_REASON}. ${line}. It resumes only by an owner or EM order.`,
        },
      );
      ctx.store.sendOnce(
        "tick.spend-cap-owner",
        { key, card },
        {
          kind: "spend-cap-owner",
          type: "ask",
          to: "owner",
          class: "money",
          card_id: card,
          text: `ACTION: ${line}. Its Engineer is stopped. Say resume to let it go on, or leave it stopped.`,
        },
      );
      const stopped = await stopSessionLocked(row.session_id, ctx.life, "stop", undefined, "tick", {
        name: "spend-cap",
        why: line,
      });
      if (!stopped.ok) {
        recordError(
          ctx,
          project,
          card,
          "stop",
          `spend cap stop failed: ${describeLifecycleError(stopped.error)}`,
        );
        continue;
      }
      ctx.store.appendEvent("session.stop-reason", {
        session: row.session_id,
        actor: "tick",
        reason: CARD_CAP_REASON,
      });
      ctx.store.appendEvent("tick.spend-stopped", { card, session: row.session_id });
      recordAct(ctx, project, { key, card, session: row.session_id, action: "stop" });
    } catch (e) {
      recordError(ctx, project, card, "stop", e);
    }
  }
}

/**
 * True when the cost of the UTC day has passed `spend.day_usd`: no new Engineer starts. The first
 * pass of the day that sees it tells the owner once. Running Engineers are never stopped here.
 * Unset `spend.day_usd`: false, and nothing is read.
 */
export function dayCapHeld(
  ctx: Pick<TickCtx, "config" | "env" | "store" | "failed" | "tally"> & {
    readonly life: { readonly clock: { now(): number } };
  },
  project: string,
): boolean {
  const cap = ctx.config.spend?.day_usd;
  if (cap === undefined) return false;
  const now = ctx.life.clock.now();
  const day = new Date(utcDayStart(now)).toISOString().slice(0, 10);
  let report: ReturnType<typeof readSpend>["report"];
  try {
    report = readSpend(ctx.store, ctx.config, ctx.env, now, utcDayStart(now)).report;
  } catch (e) {
    // The remaining allowance is unknown: new automatic starts wait, and the pass says why.
    try {
      ctx.store.appendEvent("tick.deferral", {
        project,
        card: null,
        stage: "spawn",
        error: `allowance unknown: the day's spend could not be read (${messageOf(e)}); new starts wait`,
      });
    } catch {
      // A note that cannot be written is only a missing note.
    }
    return true;
  }
  if (report.total_usd <= cap) return false;
  try {
    ctx.store.sendOnce(
      "tick.spend-day-told",
      { key: `day-cap:${day}`, card: project },
      {
        kind: "spend-day-cap",
        type: "message",
        to: "owner",
        text: `FYI: the cost of ${day} is ${usd(report.total_usd)} at list prices; the day cap is ${usd(cap)}. No new Engineer starts today. Running ones go on.`,
      },
    );
  } catch (e) {
    recordError(ctx, project, null, "record", e);
  }
  return true;
}

/**
 * True when the card cap stopped this session after its latest (re)start. A session that had
 * already ended on its own is stopped with no exit reason, which the crash rule would resume;
 * this keeps it down until an owner or EM order resumes it.
 */
export function stoppedByCardCap(
  store: Pick<Store, "eventsOfKind" | "sessionAttempt">,
  row: SessionRow,
): boolean {
  const stop = store
    .eventsOfKind("tick.spend-stopped")
    .findLast((e) => e.data.session === row.session_id);
  return stop !== undefined && stop.id > store.sessionAttempt(row.session_id);
}
