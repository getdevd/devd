import { stopEscalateMinutes } from "../core/config.ts";
import { stopConditionText } from "../core/wait-until.ts";
import { openBlocker } from "./blocker.ts";
import { TickDeferred } from "./calls.ts";
import { holdResume } from "./hold-reason.ts";
import { openWaitStops, replacedStops, type WaitStop } from "./open-wait.ts";
import { isParked } from "./park.ts";
import { recordError, type TickCtx } from "./pass.ts";
import { type Reading, readLocal, readStop } from "./wait-condition.ts";
import { wakeText } from "./wait-stop.ts";

type Satisfied = Extract<Reading, { state: "satisfied" }>;

/** The resume of one stopped session, bound to the stop it was decided for. */
export type ResumeFn = (
  ctx: TickCtx,
  project: string,
  s: { session: import("../core/store.ts").SessionRow; card: string; key: string; stop: WaitStop },
  message: string,
  cause: "message",
) => Promise<void>;

/** What the newest read of an overdue stop found: the condition is unmet, unreadable or held. */
type Overdue =
  | { readonly reading: "unmet" }
  | { readonly reading: "unreadable"; readonly why: string }
  | { readonly reading: "held"; readonly hold: string };

/** The one table of who must do what for a stop that is unmet, by condition kind. */
function unmetActor(
  ctx: TickCtx,
  project: string,
  stop: WaitStop,
): { actor: string; action: string } {
  const tl = `the TL of ${project}`;
  const condition = stop.condition;
  if (condition === null)
    return { actor: tl, action: "fix the stop, which has no typed condition" };
  const { kind, ref } = condition;
  switch (kind) {
    case "command":
      return { actor: "the Engineer", action: `finish or abandon the command ${ref}` };
    case "dependency":
      return { actor: tl, action: `finish or drop the dependency card ${ref}` };
    case "deploy":
      return { actor: tl, action: `ship the commit to ${ref} or say why not` };
    case "reply":
      return {
        actor: ctx.store.getMessage(Number(ref))?.to_addr ?? `the addressee of ask ${ref}`,
        action: `answer ask ${ref}`,
      };
    case "need":
      return { actor: "the owner", action: `meet the need ${ref}` };
    case "time":
      return { actor: "the verifier", action: "wait until the time" };
    case "rehearsal":
      return {
        actor: tl,
        action: `start the rehearsal of the live checks of ${ref} or say why not`,
      };
  }
}

/** The actor and action for the reading of an overdue stop. */
function whoMust(ctx: TickCtx, project: string, stop: WaitStop, o: Overdue) {
  if (o.reading === "unmet") return unmetActor(ctx, project, stop);
  const tl = `the TL of ${project}`;
  return o.reading === "unreadable"
    ? { actor: tl, action: `fix the read error: ${o.why}` }
    : { actor: tl, action: `clear the hold ${o.hold}` };
}

/** True when the stop is older than `tick.escalate_minutes`. */
const isOverdue = (ctx: TickCtx, stop: WaitStop): boolean =>
  ctx.life.clock.now() - stop.at > stopEscalateMinutes(ctx.config) * 60_000;

/**
 * Opens the one blocker of a stop that has stayed unmet, unreadable or held past
 * `tick.escalate_minutes` of its start. The blocker changes no stop, session or card. A stop
 * that had a blocker before, open or closed, gets no second one.
 */
function escalateOverdue(ctx: TickCtx, project: string, stop: WaitStop, o: Overdue): void {
  const now = ctx.life.clock.now();
  if (!isOverdue(ctx, stop) || ctx.store.eventExists("tick.stop-closed", { stop: stop.id })) return;
  const cause = `stop-overdue.${stop.id}`;
  if (ctx.store.listBlockers({ card: stop.card, all: true }).some((b) => b.cause === cause)) return;
  const condition = stop.condition === null ? "none" : stopConditionText(stop.condition);
  const { actor, action } = whoMust(ctx, project, stop, o);
  const reading =
    o.reading === "unreadable"
      ? `unreadable (${o.why})`
      : o.reading === "held"
        ? `held (${o.hold})`
        : "unmet";
  openBlocker(ctx.store, {
    card: stop.card,
    project: stop.project ?? project,
    cause,
    detail: `${stop.card} stopped for "${stop.reason}" (${stop.rule}); condition ${condition} is ${reading} ${Math.floor((now - stop.at) / 60_000)} minutes after the stop. ${actor} must ${action}.`,
    remedy: { kind: "self", text: `${actor} must ${action}` },
    check: { kind: "holder-answer" },
  });
}

/** Closes each open overdue blocker of the project whose stop is no longer open. */
function closeEnded(ctx: TickCtx, project: string, open: ReadonlySet<number>): void {
  for (const b of ctx.store.listBlockers()) {
    const id = /^stop-overdue\.(\d+)$/.exec(b.cause)?.[1];
    if (id === undefined || b.project !== project || open.has(Number(id))) continue;
    ctx.store.closeBlocker(b.id, `stop ${id} is closed`, "self");
  }
}

/** Runs `escalateOverdue`; a failure is recorded and never stops the step. */
function escalateSafely(ctx: TickCtx, project: string, stop: WaitStop, o: Overdue): void {
  try {
    escalateOverdue(ctx, project, stop, o);
  } catch (e) {
    recordError(ctx, project, stop.card, "stop", e);
  }
}

/** Writes `tick.stop-cleared` once for the stop, the first time its condition is seen to hold. */
function noteCleared(ctx: TickCtx, stop: WaitStop, read: Satisfied): void {
  if (ctx.store.eventExists("tick.stop-cleared", { stop: stop.id })) return;
  ctx.store.appendEvent("tick.stop-cleared", {
    stop: stop.id,
    session: stop.session,
    card: stop.card,
    rule: stop.rule,
    source: read.source,
    since: read.since ?? ctx.life.clock.now(),
    evidence: read.evidence,
  });
}

/** What a read of the stop found; null when the stop is not to be resumed this pass. */
async function satisfiedRead(
  ctx: TickCtx,
  project: string,
  stop: WaitStop,
): Promise<Satisfied | null> {
  const read = await readStop(ctx, project, stop);
  if (read.state === "satisfied") return read;
  escalateSafely(
    ctx,
    project,
    stop,
    read.state === "unreadable" ? { reading: "unreadable", why: read.why } : { reading: "unmet" },
  );
  return null;
}

/**
 * A parked card is left alone, but a satisfied stop of it is named: the hold is written
 * from the store only (no tracker or environment call). An overdue stop of it is read in full to
 * name its reading. A Done or canceled card has no open stop: its card end ended its sessions.
 * Returns true when the card is left alone.
 */
async function holdLeftAlone(ctx: TickCtx, project: string, stop: WaitStop): Promise<boolean> {
  if (!isParked(ctx.store, stop.card, project, ctx.config)) return false;
  const why = "parked";
  const local = readLocal(ctx.store, ctx.life.clock.now(), stop);
  if (local?.state === "satisfied") {
    noteCleared(ctx, stop, local);
    holdResume(ctx, stop, why, "the card is parked");
  }
  if (!isOverdue(ctx, stop)) return true;
  // A condition the store cannot answer is read once the stop is overdue, to name its reading.
  const read = local ?? (await readStop(ctx, project, stop));
  escalateSafely(
    ctx,
    project,
    stop,
    read.state === "satisfied"
      ? { reading: "held", hold: why }
      : read.state === "unreadable"
        ? { reading: "unreadable", why: read.why }
        : { reading: "unmet" },
  );
  return true;
}

/**
 * A stop that a newer stop of its session replaced is never resumed: the newer stop holds the
 * session. When its condition holds, it is cleared and named with a `newer-stop` hold, once.
 */
async function holdReplaced(ctx: TickCtx, project: string): Promise<void> {
  for (const stop of replacedStops(ctx)) {
    if (stop.project !== null && stop.project !== project) continue;
    try {
      // A condition that reads the tracker or the environment is read in full.
      const read =
        readLocal(ctx.store, ctx.life.clock.now(), stop) ?? (await readStop(ctx, project, stop));
      if (read.state !== "satisfied") continue;
      noteCleared(ctx, stop, read);
      holdResume(ctx, stop, "newer-stop", "a newer stop holds the session");
    } catch (e) {
      if (e instanceof TickDeferred) throw e;
      recordError(ctx, project, stop.card, "stop", e);
    }
  }
}

/**
 * The level-triggered resume. Each pass, for each session stopped for a typed condition, reads the
 * condition from the current state. The first pass that finds it satisfied writes
 * `tick.stop-cleared` once, then resumes the session: a gate that holds the resume leaves the stop
 * open, and a later pass tries again. A parked or an owner-held card is left alone; a stop of a parked card whose
 * condition the store answers is cleared and held with a named reason.
 */
export async function resumeCleared(
  ctx: TickCtx,
  project: string,
  resume: ResumeFn,
): Promise<void> {
  const stops = [...openWaitStops(ctx).values()];
  closeEnded(ctx, project, new Set(stops.map((x) => x.id)));
  await holdReplaced(ctx, project);
  for (const stop of stops) {
    if (!stop.exited) continue;
    const session = ctx.store.getSession(stop.session);
    if (session?.project !== project || session.state !== "stopped") continue;
    if (await holdLeftAlone(ctx, project, stop)) continue;
    const read = await satisfiedRead(ctx, project, stop);
    if (read === null) continue;
    noteCleared(ctx, stop, read);
    await resume(
      ctx,
      project,
      { session, card: stop.card, key: `wait-resume:${stop.id}`, stop },
      wakeText(ctx, session, stop, read.source),
      "message",
    );
    // A resume that a gate held leaves the stop open: the newest hold names why.
    const held = ctx.store.eventWhere("tick.resume-held", { stop: stop.id }, "newest");
    if (held !== null && !ctx.store.eventExists("session.resume", { stop: stop.id }))
      escalateSafely(ctx, project, stop, { reading: "held", hold: String(held.data.why) });
  }
  // A stop the tick closed in this pass ends its open overdue blocker in the same pass.
  closeEnded(ctx, project, new Set([...openWaitStops(ctx).values()].map((x) => x.id)));
}
