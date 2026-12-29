import { CardId } from "../core/ids.ts";
import { cardOwnerNeeds } from "../core/owner-need.ts";
import type { MessageRow, SessionRow, Store } from "../core/store.ts";
import { stopSessionLocked } from "../sessions/lifecycle.ts";
import { leftForLimitOf } from "../sessions/limit-quiet.ts";
import { heldBy } from "../sessions/target.ts";
import { pauseIdleVerifier, toolFree } from "./finish.ts";
import { gateJob } from "./job-gate.ts";
import { NO_PROGRESS_CAUSE, recordUnpark, TICK_UNPARK } from "./park.ts";
import { recordAct, recordBlocker, recordError, recordErrorOnce, type TickCtx } from "./pass.ts";
import type { ResumeEngineer } from "./verify-landed.ts";

const READ_MS = 5000;
/** A message must wait this long (ms) unread by an idle verifier before devd hands it on. */
const HANDOFF_AFTER_MS = 5 * 60_000;

/** The newest session of the card that is no verifier: the Engineer that owns its code. */
function implementationEngineer(store: Store, card: string): SessionRow | undefined {
  return store
    .engineerRowsOf(card)
    .filter((r) => r.verifier !== true)
    .at(-1);
}

/** The branch tree of the Engineer's worktree now; null when it cannot be read. */
async function currentTree(ctx: TickCtx, row: SessionRow): Promise<string | null> {
  const git = row.machine === "hq" ? ctx.life.git : ctx.life.gitOn?.(row.machine);
  if (git === undefined) return null;
  try {
    const r = await git({ cwd: row.cwd, args: ["rev-parse", "HEAD^{tree}"], timeoutMs: READ_MS });
    return r.ok && r.value.exitCode === 0 ? r.value.stdout.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The newest `session.stop-reason` event of the session when it is an idle stop of the tick made
 * in the session's current run; else null. An idle mark from before a resume does not count.
 */
function idleMark(store: Store, session: SessionRow) {
  const newest = store.eventWhere("session.stop-reason", { session: session.session_id }, "newest");
  if (newest === null || newest.data.actor !== "tick") return null;
  const reason = newest.data.reason;
  if (typeof reason !== "string" || !reason.startsWith("idle ")) return null;
  return newest.at >= Math.max(session.started_at, session.resumed_at ?? 0) ? newest : null;
}

/** The text that sends a reviewed Engineer to its next gate. */
function stepMessage(card: string, step: "verify" | "ship", tree: string): string {
  const head =
    `devd: your code review passed for tree ${tree.slice(0, 12)} and the card has no landing. ` +
    `Your session stopped before the next step. You own it.`;
  const run =
    step === "ship"
      ? `Run devd ship ${card} --follow.`
      : `Run devd verify --card ${card} --check .devd/check.json, then devd verify --full --card ${card}, then devd ship ${card} --follow.`;
  return `${head} ${run} Every gate stays; devd skips none of them.`;
}

/**
 * Rule: an Engineer that devd stopped for no progress or idleness, whose card holds a PASS
 * review for the branch as it is now, owns the next step (verify, then ship). devd lifts its own
 * no-progress park and resumes that Engineer once per step. A review that failed or is stale, or
 * a branch that cannot be read, is a blocker that names its owner and evidence; devd resumes
 * nothing then. A card held by an owner need or by an operator park, a running verify and a
 * landed card are left alone. The once-key lives in the store, so a restart repeats nothing.
 */
export async function recoverReviewed(
  ctx: TickCtx,
  project: string,
  resume: ResumeEngineer,
): Promise<void> {
  const { store } = ctx;
  const cards = new Set(
    store
      .listSessions()
      .filter((r) => r.role === "engineer" && r.verifier !== true && r.project === project)
      .flatMap((r) => (r.card_id === null ? [] : [r.card_id])),
  );
  for (const card of cards) {
    try {
      await recoverCard(ctx, project, card, resume);
    } catch (e) {
      recordError(ctx, project, card, "resume", e);
    }
  }
}

/** The stopped Engineer of a card devd may recover, and whether devd lifts a park of its own; else null. */
export function recoverable(
  ctx: Pick<TickCtx, "store">,
  project: string,
  card: string,
): { session: SessionRow; ours: boolean; id: CardId } | null {
  const { store } = ctx;
  const session = implementationEngineer(store, card);
  if (session === undefined || session.status !== "gone") return null;
  const latest = store.latestParkEvent(card, project);
  const parked = latest?.kind === "card.parked";
  const ours = parked && latest.data.by === "tick" && latest.data.cause === NO_PROGRESS_CAUSE;
  // Another park or an owner need is a hold that devd does not lift.
  if ((parked && !ours) || cardOwnerNeeds(store, card).length > 0) return null;
  const idleStop =
    session.exit_reason === "stop" &&
    idleMark(store, session) !== null &&
    store.latestReviewVerdictForCard(card)?.verdict === "PASS";
  if (!parked && session.exit_reason !== "idle" && !idleStop) return null;
  const id = CardId.safeParse(card);
  if (!id.success || store.landingCommit(id.data) !== null) return null;
  if (store.openVerifies(id.data).length > 0) return null;
  return { session, ours, id: id.data };
}

/** A resumed Engineer that idled out again at the same tree and step: one blocker, no resume. */
function idledAgain(
  ctx: TickCtx,
  project: string,
  session: SessionRow,
  card: string,
  step: string,
  tree: string,
): void {
  const mark = idleMark(ctx.store, session);
  const done = ctx.store
    .eventsOfKind("tick.recovered")
    .filter((e) => e.data.card === card && e.data.tree === tree && e.data.step === step)
    .at(-1);
  if (mark !== null && done !== undefined && mark.id > done.id)
    recordBlocker(
      ctx,
      project,
      card,
      `tl:${project}`,
      `the Engineer idled again after the ${step} resume at tree ${tree}`,
    );
}

async function recoverCard(
  ctx: TickCtx,
  project: string,
  card: string,
  resume: ResumeEngineer,
): Promise<void> {
  const { store } = ctx;
  const found = recoverable(ctx, project, card);
  const verdict = found === null ? null : store.latestReviewVerdictForCard(card);
  if (found === null || verdict === null) return;
  const { session, ours, id } = found;
  const owner = `tl:${project}`;
  const seen = `review ${verdict.verdict} at tree ${verdict.head_tree.slice(0, 12)}`;
  if (store.cardRepos(card).length > 1)
    return recordBlocker(
      ctx,
      project,
      card,
      owner,
      `${seen}; a card of several repositories has no single tree to compare, so devd does not resume it`,
    );
  const tree = await currentTree(ctx, session);
  if (tree === null)
    return recordBlocker(
      ctx,
      project,
      card,
      owner,
      `the branch tree in ${session.cwd} could not be read; ${seen}`,
    );
  if (verdict.verdict !== "PASS" || verdict.head_tree !== tree) {
    const state = verdict.verdict === "PASS" ? "stale" : verdict.verdict;
    return recordBlocker(
      ctx,
      project,
      card,
      owner,
      `latest review is ${state}: it covers tree ${verdict.head_tree.slice(0, 12)}, the branch is at tree ${tree.slice(0, 12)}; the Engineer must fix and review again`,
    );
  }
  const full = store.getVerification(id, verdict.base_commit, tree, "full");
  const step = full?.passed === true ? "ship" : "verify";
  const key = `recover:${card}:${tree}:${step}`;
  if (store.hasTickAct(key)) return idledAgain(ctx, project, session, card, step, tree);
  // A verify run on a machine that the gate holds back waits for a later pass.
  if (step === "verify" && !gateJob(ctx, { kind: "verify", card, machines: [session.machine] }))
    return;
  if (ours) recordUnpark(store, card, project, TICK_UNPARK);
  await resume(project, { session, card, key }, stepMessage(card, step, tree));
  if (store.hasTickAct(key))
    store.appendEvent("tick.recovered", {
      card,
      project,
      step,
      owner: session.name,
      session: session.session_id,
      tree,
    });
}

/**
 * The messages an idle verifier holds, read or not, from senders that may give it work. The caller
 * takes only the edit requests; any other message is left for the verifier.
 */
function requestsAtVerifier(ctx: TickCtx, row: SessionRow): MessageRow[] {
  const addrs = heldBy(row);
  const now = ctx.life.clock.now();
  const idleSince = row.idle_since;
  if (idleSince === null || row.wait_reason != null) return [];
  const runStart = Math.max(row.started_at, row.resumed_at ?? 0);
  return ctx.store
    .messagesOf(addrs)
    .filter(
      (m) =>
        addrs.includes(m.to_addr) &&
        (m.type === "message" || m.type === "ask") &&
        !m.from_addr.startsWith("tick") &&
        !addrs.includes(m.from_addr) &&
        m.created_at >= runStart &&
        m.created_at < idleSince &&
        now - m.created_at >= HANDOFF_AFTER_MS &&
        !ctx.store.hasTickAct(`verify-edit:${m.id}`),
    );
}

/**
 * Rule: a verifier may not edit the card's code. A message that starts with `edit request:` and
 * that an idle verifier holds, read or not, goes to the implementation Engineer once; the
 * verifier's copy is acked. Any other message is left unacked for the verifier. Two steps then
 * repeat on each pass until they hold: the Engineer is resumed (once, by its key) and the
 * verifier's slot is released when it is safe, with the landing paused. The next landing starts
 * verification again.
 */
export async function handOffVerifierEdits(
  ctx: TickCtx,
  project: string,
  resume: ResumeEngineer,
): Promise<void> {
  for (const row of ctx.store.runningSessions()) {
    const card = row.card_id;
    if (row.verifier !== true || row.project !== project || card === null) continue;
    try {
      deliverWaiting(ctx, project, row, card);
    } catch (e) {
      recordError(ctx, project, card, "resume", e);
    }
  }
  await finishHandoffs(ctx, project, resume);
}

/** The marker that makes a message an edit request. Devd reads no intent from other text. */
const EDIT_MARKER = /^\s*edit request:/i;

/** True when the message starts with the edit-request marker. */
function asksForEdit(m: MessageRow): boolean {
  return EDIT_MARKER.test(m.text);
}

/**
 * Hands each edit request (a message starting with `edit request:`) that an idle verifier holds to
 * the card's Engineer and acks it. Other messages are not touched: they stay unacked until the
 * verifier reads and acks them.
 */
function deliverWaiting(ctx: TickCtx, project: string, row: SessionRow, card: string): void {
  const waiting = requestsAtVerifier(ctx, row).filter(asksForEdit);
  if (waiting.length === 0) return;
  const engineer = implementationEngineer(ctx.store, card);
  if (engineer === undefined) {
    recordErrorOnce(ctx, project, card, "resume", `${card} has no Engineer to take an edit`);
    return;
  }
  for (const m of waiting) deliver(ctx, project, row, engineer, card, m);
}

/** Sends one request to the Engineer, acks the verifier's copy and records the handoff, together. */
function deliver(
  ctx: TickCtx,
  project: string,
  verifier: SessionRow,
  engineer: SessionRow,
  card: string,
  m: MessageRow,
): void {
  const { store } = ctx;
  const text =
    `devd: the verifier of this card cannot edit the code, so it passes this request to you. ` +
    `From ${m.from_addr}:\n${m.text}\nMake any edit in your worktree, then run devd verify, ` +
    `devd review and devd ship. The next landing starts verification again.`;
  store.atomicallyNow(() => {
    store.addDevdMessage({
      kind: "verify-edit-handoff",
      type: "message",
      from: "tick",
      to: engineer.session_id,
      text,
    });
    store.ackMessages([m.id], heldBy(verifier));
    store.appendEvent("verify.edit-handoff", {
      card,
      project,
      message: m.id,
      from: m.from_addr,
      verifier: verifier.session_id,
      engineer: engineer.session_id,
    });
    recordAct(ctx, project, {
      key: `verify-edit:${m.id}`,
      card,
      session: verifier.session_id,
      action: "skip",
    });
  });
}

/**
 * Completes each recorded handoff of the project that is not complete: resumes a stopped Engineer
 * and releases a verifier that still holds a slot. Both repeat while their condition fails.
 */
async function finishHandoffs(
  ctx: TickCtx,
  project: string,
  resume: ResumeEngineer,
): Promise<void> {
  for (const h of ctx.store.eventsOfKind("verify.edit-handoff")) {
    const card = typeof h.data.card === "string" ? h.data.card : null;
    if (card === null || h.data.project !== project) continue;
    try {
      const verifier = ctx.store.getSession(String(h.data.verifier));
      // A verifier that started again after the handoff is working on the fix: leave it.
      const started = Math.max(verifier?.started_at ?? 0, verifier?.resumed_at ?? 0);
      if (verifier !== null && verifier.status !== "gone" && started <= h.at)
        await releaseVerifier(ctx, project, verifier, card, `verify-edit-released:${h.id}`);
      await resumeForHandoff(ctx, project, card, String(h.data.message), resume);
    } catch (e) {
      recordError(ctx, project, card, "resume", e);
    }
  }
}

/** Resumes the stopped Engineer of a handed request, once; a running Engineer already has it. */
async function resumeForHandoff(
  ctx: TickCtx,
  project: string,
  card: string,
  message: string,
  resume: ResumeEngineer,
): Promise<void> {
  const key = `verify-edit-resume:${message}`;
  const engineer = implementationEngineer(ctx.store, card);
  if (ctx.store.hasTickAct(key) || engineer === undefined) return;
  if (engineer.status !== "gone")
    return void recordAct(ctx, project, {
      key,
      card,
      session: engineer.session_id,
      action: "skip",
    });
  await resume(
    project,
    { session: engineer, card, key },
    "devd: an edit request waits for you from the verifier. Read devd inbox and act on it.",
  );
}

/** Stops an idle verifier that has nothing left to read, and pauses its landing. */
async function releaseVerifier(
  ctx: TickCtx,
  project: string,
  row: SessionRow,
  card: string,
  key: string,
): Promise<void> {
  const { store } = ctx;
  const addrs = heldBy(row);
  if (store.hasTickAct(key)) return;
  if (row.wait_reason != null || row.idle_since === null || leftForLimitOf(ctx, row)) return;
  if (
    store.unansweredAsksFrom(addrs).length > 0 ||
    store.pendingMessages(addrs).some((m) => m.from_addr !== "tick")
  )
    return;
  if (!(await toolFree(ctx, row))) return;
  const stopped = await stopSessionLocked(row.session_id, ctx.life, "idle", undefined, undefined, {
    name: "idle",
    why: "the verifier handed an edit request to the Engineer and has nothing to do",
    onConfirmedStop: () => pauseIdleVerifier(ctx, row, card),
  });
  if (!stopped.ok) recordError(ctx, project, card, "stop", `release failed: ${stopped.error.kind}`);
  else recordAct(ctx, project, { key, card, session: row.session_id, action: "stop" });
}
