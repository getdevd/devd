import { verifierRepository } from "../core/repositories.ts";
import { FIX_ROUND_CAP, type SessionRow } from "../core/store.ts";
import {
  type FailedTries,
  failedTries,
  isRehearsalSession,
  newestRequest,
  type OpenRequest,
  REHEARSAL_LIMIT,
  recordResult,
  requestOfSession,
  resultOf,
  startedSession,
} from "../pmv/rehearsal.ts";
import { openFindingBlocker } from "./blocker.ts";
import { recordError, type TickCtx } from "./pass.ts";

/** The cards of the project that have a rehearsal request with no result, newest request of each. */
/** What the rule reads: the store, the config and the failure tally. */
export type RehearsalCtx = Pick<TickCtx, "store" | "config" | "failed" | "tally">;

/** Starts the rehearsal session of a request in `repo`; true when it started. */
export type StartRehearsal = (request: OpenRequest, repo: string) => Promise<boolean>;

/** Stops a session; true when it stopped. */
export type StopRehearsal = (row: SessionRow) => Promise<boolean>;

/**
 * Stops each running rehearsal session of the project whose request has a stored result. A session
 * with no stored result stays. A stop that fails is tried again on the next pass.
 */
async function endStored(ctx: RehearsalCtx, project: string, stop: StopRehearsal): Promise<void> {
  for (const row of ctx.store.runningSessions()) {
    try {
      if (row.project !== project || !isRehearsalSession(ctx.store, row.session_id)) continue;
      const request = requestOfSession(ctx.store, row.session_id);
      if (request === null || resultOf(ctx.store, request.card, request.id) === null) continue;
      await stop(row);
    } catch (e) {
      recordError(ctx, project, row.card_id, "stop", e);
    }
  }
}

function openRequests(ctx: RehearsalCtx, project: string): OpenRequest[] {
  const cards = new Set(
    ctx.store.eventsOfKind("rehearsal.requested").map((e) => String(e.data.card)),
  );
  const out: OpenRequest[] = [];
  for (const card of cards) {
    const request = newestRequest(ctx.store, card);
    if (request === null || resultOf(ctx.store, card, request.id) !== null) continue;
    if (ctx.store.getSession(request.session)?.project !== project) continue;
    out.push(request);
  }
  return out;
}

/** True while the card's building Engineer still runs: the wait stop has not freed its slot yet. */
const engineerRuns = (ctx: RehearsalCtx, card: string): boolean =>
  ctx.store
    .runningSessions()
    .some((r) => r.role === "engineer" && r.card_id === card && r.verifier !== true);

/**
 * The rehearsal rule. For each open request: a rehearsal session that ended with no report gets a
 * result that says so (the Engineer is then resumed by its `rehearsal` stop); a request with no
 * session starts one once the Engineer has stopped, unless `REHEARSAL_LIMIT` tries of the same
 * checks (same hash and files) or `FIX_ROUND_CAP` tries of the frame gave `SETUP` or no report, when the tech lead gets one ask and none starts.
 */
export async function rehearsals(
  ctx: RehearsalCtx,
  project: string,
  start: StartRehearsal,
  stop: StopRehearsal = async () => true,
): Promise<void> {
  await endStored(ctx, project, stop);
  for (const request of openRequests(ctx, project)) {
    const { card } = request;
    try {
      const started = startedSession(ctx.store, card, request.id);
      if (started !== null) {
        const row = ctx.store.getSession(started);
        if (row === null || row.state !== "running")
          recordResult(ctx.store, request, "no-report", started, []);
        continue;
      }
      if (limitHolds(ctx, project, request)) continue;
      if (engineerRuns(ctx, card)) continue;
      const repo = verifierRepository(ctx.config, ctx.store, card, null);
      if (repo === undefined) {
        recordError(ctx, project, card, "spawn", "no rehearsal: the card's repository is unknown");
        continue;
      }
      await start(request, repo);
    } catch (e) {
      recordError(ctx, project, card, "spawn", e);
    }
  }
}

/** True when the failed tries stop the request; the tech lead then gets the ask. */
function limitHolds(ctx: RehearsalCtx, project: string, request: OpenRequest): boolean {
  const tries = failedTries(ctx.store, request.card, request.frame, request.checks);
  if (tries.same < REHEARSAL_LIMIT && tries.all < FIX_ROUND_CAP) return false;
  askTl(ctx, project, request, tries);
  return true;
}

/** One ask to the tech lead for a request that the limit holds back: one blocker for each card and cause. */
function askTl(ctx: RehearsalCtx, project: string, request: OpenRequest, tries: FailedTries): void {
  const { card } = request;
  const why =
    tries.same >= REHEARSAL_LIMIT
      ? `${tries.same} rehearsals of the same live checks gave a setup problem or no report, so no more start until a script changes`
      : `${tries.all} rehearsals of its live checks gave a setup problem or no report, so no more start`;
  openFindingBlocker(ctx.store, project, {
    card,
    cause: "rehearsal limit",
    detail: `${card}: ${why}. Read the results with devd events --kind rehearsal.result, then correct the live checks with devd card edit, or say why they cannot work.`,
  });
}
