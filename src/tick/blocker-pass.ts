import { existsSync } from "node:fs";
import { trackerIdOf } from "../core/ids.ts";
import { evidenceApproval } from "../core/spec-evidence.ts";
import { leadHolder, standInAddresses } from "../core/stand-in.ts";
import {
  ASK_BLOCKER,
  BLOCKER_MAX_EM,
  BLOCKER_MAX_TL,
  type BlockerClosingKind,
  type BlockerRow,
} from "../core/store.ts";
import { outsideDone } from "../flow/acceptance.ts";
import {
  BlockerCheck,
  deliverToEm,
  deliverToTl,
  escalateBlocker,
  PARKED_CLOSING_FACT,
} from "./blocker.ts";
import { connectionOf } from "./finish.ts";
import { readGroom, repairable } from "./groom-state.ts";
import { activeParks } from "./park.ts";
import { messageOf, recordError, type TickCtx } from "./pass.ts";
import { quickCheckOk } from "./store-check.ts";
import { capabilityFitPasses, verifierCheckPasses } from "./verify-landed.ts";

/**
 * The blockers that a pass acts on: those of a project in the config. A blocker of a project
 * that left the config stays open in the store and is skipped by every step.
 */
function activeBlockers(ctx: TickCtx): BlockerRow[] {
  const all = ctx.store.listBlockers();
  const config = ctx.config;
  if (config === undefined) return all;
  return all.filter((b) => Object.hasOwn(config.projects ?? {}, b.project));
}

type Closing = { readonly fact: string; readonly kind: BlockerClosingKind };

/** Whether the recorded check passes now. Calls no model. */
async function checkPasses(ctx: TickCtx, b: BlockerRow, check: BlockerCheck): Promise<boolean> {
  switch (check.kind) {
    case "holder-answer":
      return b.answer !== null && !b.owner.startsWith("tl:");
    case "path-exists":
      return existsSync(check.path);
    case "audit-recovered":
      return ctx.store.auditSent(check.key) === null;
    case "session-recovered": {
      const row = ctx.store.getSession(check.session);
      return (
        row === null || row.status === "gone" || !ctx.store.stuckSessionIds().has(check.session)
      );
    }
    case "verifier-moved":
      return verifierMoved(ctx, b);
    case "config-gap":
    case "deploy-shown":
      return verifierCheckPasses(ctx, check);
    case "capability-fit":
      return capabilityFitPasses(ctx, check);
    case "store-quick-check":
      return quickCheckOk(ctx.store.quickCheck());
    case "failure":
      return ctx.store.cardFailureStreak(b.card, check.stage) < check.threshold;
    default: {
      // The card text at its newest stored revision, never a local file.
      const text = ctx.store.latestCardText(b.card)?.description;
      if (text === undefined || ctx.seams.originCheck === undefined) return false;
      try {
        return (await ctx.seams.originCheck(b.card, b.project, text)) === null;
      } catch {
        return false;
      }
    }
  }
}

/** True when a verifier ran, a verdict came or the verification was reopened since the open. */
function verifierMoved(ctx: TickCtx, b: BlockerRow): boolean {
  const started = ctx.store
    .listSessions()
    .some((r) => r.card_id === b.card && r.verifier === true && r.started_at >= b.opened_at);
  if (started) return true;
  return ["pmv.verdict", "verify.reopened"].some((kind) =>
    ctx.store.cardEventsOfKind(b.card, kind).some((e) => e.at >= b.opened_at),
  );
}

/**
 * Whether a spec gate blocker no longer holds, read from the stored card state alone; null for
 * any other cause. A blocker opened before the state existed carries a stage check, so the
 * cause decides, not the recorded check.
 */
function specGateCleared(ctx: TickCtx, b: BlockerRow): boolean | null {
  if (b.cause === "admit.no-spec-pass")
    return (
      evidenceApproval(ctx.store, ctx.config ?? {}, b.card, b.project) ??
      ctx.store.specPassed(b.card)
    );
  if (b.cause === "spec-review.symptom") return ctx.store.specPassed(b.card);
  if (b.cause === "spec-review.unchanged") {
    const state = ctx.store.cardState(b.card);
    return state === null || state.substate !== "spec-failed";
  }
  return null;
}

/** The stored event that ends a card blocker's cause, as the `ending event: ` fact, or null. */
function endingEvent(ctx: TickCtx, b: BlockerRow): Closing | null {
  // A need and a blocker that the owner holds ask for a decision: no stored event answers them.
  if (b.kind !== "card" || b.owner === "owner") return null;
  const stage = ctx.store.cardStage(b.card);
  if (stage === "canceled") return ended(`card-${stage}`, "card-ended");
  // A Done set outside devd that devd has not accepted does not count (as in close-blocked);
  // the other ending events are still read.
  const name = ctx.config?.projects?.[b.project]?.connection ?? "";
  if (stage === "done" && !outsideDone(ctx.store, b.card, name))
    return ended(`card-${stage}`, "card-ended");
  const since = (...kinds: string[]) =>
    ctx.store.cardEventsOfKind(b.card, ...kinds).filter((e) => e.at > b.opened_at);
  if (b.cause.startsWith("pmv.") && since("pmv.verdict").length > 0)
    return ended("verdict", "tl-fix");
  if (
    b.cause.startsWith("spec-review.") &&
    since("spec.review").some((e) => e.data.result === "PASS")
  )
    return ended("spec-pass", "tl-fix");
  if (
    b.cause.startsWith("card-failed.spawn") &&
    ctx.store.listSessions().some((r) => r.card_id === b.card && r.started_at > b.opened_at)
  )
    return ended("session-start", "tl-fix");
  return null;
}

const ended = (event: string, kind: BlockerClosingKind): Closing => ({
  fact: `ending event: ${event}`,
  kind,
});

/** The fact that ends the blocker now, read by devd itself, or null. Calls no model. */
async function closing(ctx: TickCtx, b: BlockerRow): Promise<Closing | null> {
  const event = endingEvent(ctx, b);
  if (event !== null) return event;
  // A park takes the card out of work: its spec review blocker asks for an edit nobody makes.
  if (b.cause.startsWith("spec-review.") && activeParks(ctx.store).has(b.card))
    return { fact: PARKED_CLOSING_FACT, kind: "self" };
  const gate = specGateCleared(ctx, b);
  if (gate !== null)
    return gate
      ? { fact: "spec gate state allows it", kind: b.remedy_kind === "self" ? "self" : "tl-fix" }
      : null;
  const parsed = BlockerCheck.safeParse(safeJson(b.recheck));
  if (!parsed.success || !(await checkPasses(ctx, b, parsed.data))) return null;
  const kind =
    parsed.data.kind === "holder-answer"
      ? "em-answer"
      : b.remedy_kind === "self"
        ? "self"
        : "tl-fix";
  return { fact: "check passes", kind };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Closes each blocker whose ending fact holds. */
async function closeFixed(ctx: TickCtx): Promise<void> {
  // The spec gate blockers read the store alone: they go first, so a slow check of another
  // blocker (a network read) can neither delay them nor use up the step's budget before them.
  const blockers = activeBlockers(ctx);
  const ordered = [
    ...blockers.filter((b) => specGateCleared(ctx, b) !== null),
    ...blockers.filter((b) => specGateCleared(ctx, b) === null),
  ];
  for (const b of ordered) {
    // One blocker whose check fails must not leave the later ones open.
    try {
      const done = await closing(ctx, b);
      if (done !== null) ctx.store.closeBlocker(b.id, done.fact, done.kind);
    } catch (e) {
      recordError(ctx, b.project, b.card, "record", `blocker ${b.id}: ${messageOf(e)}`);
    }
  }
}

/** The addresses the chief of staff reads as its own on this install; none with a tech lead. */
const standInOf = (ctx: TickCtx): readonly string[] =>
  ctx.config === undefined ? [] : standInAddresses(ctx.config);

/** An EM answer: the blocker closes, goes back to the TL once, or stays with the EM. */
function applyAnswers(ctx: TickCtx): void {
  const standIn = standInOf(ctx);
  for (const b of activeBlockers(ctx)) {
    if (b.state !== "open" || b.substate !== "answered" || b.answer === null) continue;
    // No tech lead exists to take it back: the blocker stays with `em`.
    if (leadHolder(standIn, b.project) === "em") continue;
    // The check ran in `closeFixed`: a blocker that is still here still fails.
    if (b.tl_deliveries >= BLOCKER_MAX_TL) continue;
    const answer = b.answer;
    ctx.store.atomicallyNow(() => {
      ctx.store.moveBlocker(b.id, b.seq, "open", `tl:${b.project}`, "answer");
      deliverToTl(ctx.store, b.id, answer);
    });
  }
}

/** Delivers each open blocker that the TL has not been given yet. */
function deliverFirst(ctx: TickCtx): void {
  const standIn = standInOf(ctx);
  for (const b of activeBlockers(ctx)) {
    // Where no tech lead exists, `em` holds the blocker from its opening: one message to it.
    const alone =
      leadHolder(standIn, b.project) === "em" &&
      b.owner === "em" &&
      b.kind !== ASK_BLOCKER &&
      b.em_deliveries === 0;
    const first = alone || (b.owner.startsWith("tl:") && b.tl_deliveries === 0);
    if (b.state === "open" && b.substate !== "answered" && first) {
      // The groom of the card repairs a card-edit blocker first; the TL hears of it when the groom exits.
      const groom = readGroom(ctx.store, b.project);
      if (
        repairable(b, b.project, standIn) &&
        groom?.status === "open" &&
        trackerIdOf(groom.card) === trackerIdOf(b.card)
      )
        continue;
      if (alone) deliverToEm(ctx.store, b.id);
      else deliverToTl(ctx.store, b.id);
    }
  }
}

/** Escalates a blocker by devd, with the reason; the TL did not end its part. */
async function escalateByDevd(ctx: TickCtx, b: BlockerRow, reason: string): Promise<void> {
  const open = connectionOf(ctx, b.project);
  if (open === null) return;
  const done = await escalateBlocker(ctx.store, open.tracker, b.id, reason, {
    by: "devd",
    byDevd: true,
  });
  if (!done.ok) recordError(ctx, b.project, b.card, "escalate", `blocker ${b.id}: ${done.error}`);
}

/** Puts a blocker that came back from the EM and missed again with the EM, with no message. */
function backToEm(ctx: TickCtx, b: BlockerRow): void {
  ctx.store.atomicallyNow(() => {
    ctx.store.moveBlocker(b.id, b.seq, "open", "em", "tl-failure");
    ctx.store.appendEvent("blocker.tl-failure", { blocker: b.id, card: b.card });
  });
}

/**
 * The missed deadlines. A blocker of a TL moves to overdue (one `blocker.missed` event), then
 * `escalateBlocker` gives it to the EM once; a comment that fails leaves it overdue with the TL,
 * and the next pass tries again with no second event. A blocker of the EM or the owner becomes
 * overdue and moves nowhere. No session is stopped or started.
 */
async function missedDeadlines(ctx: TickCtx): Promise<void> {
  const now = ctx.life.clock.now();
  const missed = activeBlockers(ctx).filter(
    (b) =>
      b.state === "open" &&
      b.substate !== "answered" &&
      !b.fixture &&
      b.deadline_at !== null &&
      b.deadline_at <= now,
  );
  for (const b of missed) {
    if (!b.owner.startsWith("tl:")) {
      if (b.substate === "open") ctx.store.moveBlocker(b.id, b.seq, "overdue", b.owner, "deadline");
      continue;
    }
    // The EM has had its one delivery, or its answer was used up: the refusal of
    // `escalateBlocker` is a normal end state, so the blocker goes back to the EM with no call.
    if (
      b.em_deliveries >= BLOCKER_MAX_EM ||
      (b.answer !== null && b.tl_deliveries >= BLOCKER_MAX_TL)
    ) {
      backToEm(ctx, b);
      continue;
    }
    if (b.substate === "open") {
      ctx.store.atomicallyNow(() => {
        ctx.store.moveBlocker(b.id, b.seq, "overdue", b.owner, "deadline");
        ctx.store.appendEvent("blocker.missed", { blocker: b.id, card: b.card, miss: 1 });
      });
    }
    // A read quota deferral is a wait: `recordError` notes it as `tick.read-deferred`, this
    // blocker is tried in the next pass and the later blockers still run. Any other error is
    // stored for this blocker alone.
    try {
      await escalateByDevd(ctx, b, "the TL missed the deadline");
    } catch (e) {
      recordError(ctx, b.project, b.card, "escalate", e);
    }
  }
}

/**
 * The blocker step of a pass: closes each blocker whose fact holds, gives each new one to its
 * TL once, applies the EM's answers and acts on the missed deadlines. Nothing is sent again
 * before a deadline, and nothing about a blocker that waits on the EM.
 */
export async function blockerPass(ctx: TickCtx): Promise<void> {
  try {
    const tried = activeBlockers(ctx).length;
    await closeFixed(ctx);
    applyAnswers(ctx);
    deliverFirst(ctx);
    await missedDeadlines(ctx);
    // One event per completed step: the evidence that the step ran and how many blockers it held.
    ctx.store.appendEvent("tick.blocker", { tried });
  } catch (e) {
    recordError(ctx, "", null, "record", messageOf(e));
  }
}
