import { HQ_MACHINE } from "../core/config.ts";
import { suppressedNeed } from "../core/gap.ts";
import { engineerName, storedKey } from "../core/ids.ts";
import {
  closeNeedsOfFinishedCards,
  credentialIsSet,
  markNeedToldEm,
  meetOwnerNeed,
  needReplyWords,
  type OwnerNeed,
  openMissingNeedBlockers,
  toldEmNeedIds,
  unmetOwnerNeeds,
  unsettledMetNeeds,
  waitingOnOwner,
} from "../core/owner-need.ts";
import { CHECK_CALL_MS, type CheckOutcome, runCheck } from "../core/owner-need-check.ts";
import type { AutoResumeCause, SessionRow } from "../core/store.ts";
import { stopSessionLocked } from "../sessions/lifecycle.ts";
import { recordAct, recordError, type TickCtx } from "./pass.ts";
import { tellEm } from "./tell-em.ts";

/** Resumes one session; the rule hands in the tick's own resume step. */
export type ResumeStep = (
  ctx: TickCtx,
  project: string,
  s: { session: SessionRow; card: string; key: string },
  message: string,
  cause: AutoResumeCause,
) => Promise<void>;

const live = (r: SessionRow): boolean => r.status === "running" || r.status === "waiting-in-hook";

const engineerOf = (ctx: TickCtx, card: string): SessionRow | undefined =>
  ctx.store
    .sessionsNamed(engineerName(storedKey(card)))
    .filter((r) => r.verifier !== true)
    .findLast(() => true);

/**
 * True when `project` owns the need: the project the need records, else the project of the
 * card's Engineer. A need whose owner cannot be found is open to any project; with no
 * Engineer there is nothing to stop or resume.
 */
function forProject(ctx: TickCtx, n: OwnerNeed, project: string): boolean {
  const owner = n.project ?? engineerOf(ctx, n.card)?.project ?? null;
  return owner === null || owner === project;
}

const hasAct = (ctx: TickCtx, key: string, action: "stop" | "resume"): boolean =>
  ctx.store.hasTickActAfter(0, key, action);

/** True when the variable is set in the credentials file of the need's machine. */
async function variableIsSet(ctx: TickCtx, n: OwnerNeed): Promise<boolean> {
  if (n.env === null) return false;
  if (n.machine === HQ_MACHINE) return credentialIsSet(n.env, ctx.env);
  const check = ctx.seams.worker.credentialCheck;
  if (check === undefined) return false;
  // A machine that fails or times out gives no answer: the need stays held and the next pass
  // asks again. The stop step must still run for every held card.
  try {
    const res = await check(n.machine, { name: n.env });
    return res.ok && res.value.result === "ok" && res.value.set;
  } catch {
    return false;
  }
}

/** Runs the check of a need on its machine; throws when the machine gives no answer. */
async function runNeedCheck(ctx: TickCtx, machine: string, command: string): Promise<CheckOutcome> {
  if (ctx.seams.runCheck !== undefined) return ctx.seams.runCheck(machine, command);
  // A check on HQ runs through the pass deadlines too, so six slow ones cannot use up the pass.
  if (machine === HQ_MACHINE) {
    const here = () => runCheck(command, ctx.life.clock);
    return ctx.calls === undefined ? here() : ctx.calls.call("ownerCheck hq", here, CHECK_CALL_MS);
  }
  const call = ctx.seams.worker.checkRun;
  if (call === undefined) throw new Error("check-run is not available");
  const res = await call(machine, { command });
  if (!res.ok || res.value.result !== "ok") throw new Error("the machine gave no answer");
  return { exit: res.value.exit, timedOut: res.value.timed_out };
}

/** True when the need's check command exits 0. A failure, a timeout or no answer is false. */
async function checkPasses(ctx: TickCtx, n: OwnerNeed): Promise<boolean> {
  if (n.check === null) return false;
  try {
    const out = await runNeedCheck(ctx, n.machine, n.check);
    return !out.timedOut && out.exit === 0;
  } catch {
    return false;
  }
}

/**
 * True when a call may go to the machine: HQ, or a worker the store does not record as stopped
 * or stopping. A stopped worker would only wait for the ssh timeout; its need stays unmet and
 * the pass after the worker runs checks it. A machine with no power row counts as running.
 */
const callable = (power: ReadonlyMap<string, string>, machine: string): boolean =>
  machine === HQ_MACHINE || (power.get(machine) ?? "running") === "running";

/**
 * A need with a variable is met when the variable is set on its machine; a need with a check,
 * when the check exits 0. The early step reads the credentials file of HQ, which is cheap. The
 * late step makes a call for each need, a variable of another machine or any check, so it runs
 * after the stops.
 */
async function meetByEnv(ctx: TickCtx, project: string, late: boolean): Promise<void> {
  const power = new Map(ctx.store.listMachinePower().map((r) => [r.machine, r.state]));
  for (const n of unmetOwnerNeeds(ctx.store)) {
    if (n.env === null && n.check === null) continue;
    if (!callable(power, n.machine)) continue;
    const early = n.check === null && n.machine === HQ_MACHINE;
    if (early === late || !forProject(ctx, n, project)) continue;
    if (n.env === null ? await checkPasses(ctx, n) : await variableIsSet(ctx, n))
      meetOwnerNeed(ctx.store, n.id, "devd");
  }
}

/** Stops each live Engineer of a card with an unmet need, once. */
async function stopHeld(ctx: TickCtx, project: string): Promise<void> {
  for (const n of unmetOwnerNeeds(ctx.store)) {
    if (!forProject(ctx, n, project)) continue;
    const session = engineerOf(ctx, n.card);
    if (session === undefined || !live(session)) continue;
    const key = `owner-need-stop:${n.id}:${session.session_id}`;
    if (hasAct(ctx, key, "stop")) continue;
    const stopped = await stopSessionLocked(
      session.session_id,
      ctx.life,
      undefined,
      undefined,
      undefined,
      { name: "owner-need", why: waitingOnOwner(n) },
    );
    if (!stopped.ok) {
      recordError(ctx, project, n.card, "stop", `stop failed: ${stopped.error.kind}`);
      continue;
    }
    const reason = waitingOnOwner(n);
    ctx.store.recordStopOfGone(session.session_id, "devd", reason);
    ctx.store.appendEvent("session.stop-reason", {
      session: session.session_id,
      actor: "devd",
      reason,
    });
    recordAct(ctx, project, { key, card: n.card, session: session.session_id, action: "stop" });
  }
}

/** Tells the TL once that a need the owner met is settled; false when the tell failed. */
async function releaseMet(ctx: TickCtx, project: string, need: OwnerNeed): Promise<boolean> {
  const told = await ctx.tell(
    [
      "tell",
      `tl:${project}`,
      `The owner need of ${need.card} is met: ${need.what}. The Engineer resumes.`,
    ],
    undefined,
    undefined,
    "owner-need-met",
  );
  if (told.exitCode === 0) return true;
  recordError(ctx, project, need.card, "record", `tell tl:${project} failed`);
  return false;
}

/** Resumes the stopped Engineer of a met need once; false when the resume is not recorded. */
async function resumeOnce(
  ctx: TickCtx,
  project: string,
  met: {
    readonly need: OwnerNeed;
    readonly answer: string | null;
    readonly closedReason: string | null;
    readonly withdrawn: boolean;
  },
  session: SessionRow,
  resume: ResumeStep,
): Promise<boolean> {
  const { need, answer } = met;
  const key = `owner-need-resume:${need.id}`;
  if (hasAct(ctx, key, "resume")) return true;
  const message = met.withdrawn
    ? `The tech lead withdrew the owner need ${need.id} ("${need.what}"): ${met.closedReason}. This is not a yes of the owner. Work from the current card text.`
    : met.closedReason !== null
      ? `The owner need ${need.id} ("${need.what}") was closed: ${met.closedReason}. Continue the card without the need.`
      : answer === null
        ? `The owner met the need "${need.what}". Continue the card.`
        : `owner need ${need.id} is met: ${answer}`;
  await resume(ctx, project, { session, card: need.card, key }, message, "owner-need");
  return hasAct(ctx, key, "resume");
}

/**
 * A met need resumes its Engineer and tells the TL once. It is settled only after the resume went
 * to a stopped session: while the session is live, a later tick finds the need again. A need that
 * devd granted (it has an answer) tells nobody: the answer is the resume message.
 */
async function releaseMetNeeds(ctx: TickCtx, project: string, resume: ResumeStep): Promise<void> {
  const unmet = new Set(unmetOwnerNeeds(ctx.store).map((n) => n.card));
  for (const met of unsettledMetNeeds(ctx.store)) {
    const { need, answer, closedReason } = met;
    if (!forProject(ctx, need, project) || unmet.has(need.card)) continue;
    const session = engineerOf(ctx, need.card);
    if (session !== undefined && live(session)) continue;
    if (session !== undefined && !(await resumeOnce(ctx, project, met, session, resume))) continue;
    if (answer === null && closedReason === null && !(await releaseMet(ctx, project, need)))
      continue;
    ctx.store.appendEvent("owner_need.settled", { need: need.id, card: need.card });
  }
}

/**
 * Tells the EM once about each new need that is held by the owner. The line gives the need id as
 * `need:<id>` for the pop-up's `metadata.source`, and the reply words: the label of the option
 * that means done or yes is one of them. The owner sees only the needs that code routes to them.
 */
async function tellEmOfNew(ctx: TickCtx, project: string): Promise<void> {
  const told = toldEmNeedIds(ctx.store);
  for (const n of unmetOwnerNeeds(ctx.store)) {
    if (told.has(n.id) || !forProject(ctx, n, project)) continue;
    if (suppressedNeed(ctx.store, n)) continue;
    // A need that code routes to the TL or the EM is not for the owner: the EM is not told.
    if (n.holder !== "owner") continue;
    const line = `New owner need ${n.id} for ${n.card}: ${n.what}. Close it with \`devd owner-need close ${n.id} --reason <text>\` if it is moot. Ask the owner with AskUserQuestion: one question, metadata.source \`need:${n.id}\`, and the label of the done or yes option is one reply word of the need: ${needReplyWords(n).join(", ")}.`;
    if (await tellEm(ctx, project, n.card, line, "owner-need-new")) markNeedToldEm(ctx.store, n);
  }
}

/** The owner-need rule: runs before any start or resume, so a held card gets neither. */
export async function holdOwnerNeeds(
  ctx: TickCtx,
  project: string,
  resume: ResumeStep,
): Promise<void> {
  closeNeedsOfFinishedCards(ctx.store, ctx.config);
  openMissingNeedBlockers(ctx.store);
  await tellEmOfNew(ctx, project);
  await meetByEnv(ctx, project, false);
  await stopHeld(ctx, project);
  // A slow check can use up the pass budget; the stops are done before it starts.
  await meetByEnv(ctx, project, true);
  await releaseMetNeeds(ctx, project, resume);
}
