import { createHash } from "node:crypto";
import type { Config } from "../core/config.ts";
import { CardId, engineerName, exemptCard, storedKey } from "../core/ids.ts";
import type { SessionRow } from "../core/store.ts";
import { runnerOf, stopSessionLocked } from "../sessions/lifecycle.ts";
import { leftForLimitOf } from "../sessions/limit-quiet.ts";
import { refOf } from "../sessions/ref.ts";
import { cardLabel } from "./card-label.ts";
import { NO_PROGRESS_CAUSE, recordPark } from "./park.ts";
import { recordAct, recordError, type TickCtx } from "./pass.ts";

/** Minutes without progress after which an Engineer is stopped, unless the config says otherwise. */
const WATCHDOG_MINUTES = 30;

/** The set time in minutes; 0 means the rule is off. */
const watchdogMinutes = (config: Config): number => config.watchdog?.minutes ?? WATCHDOG_MINUTES;

/** Minutes with no tool call and no output after which an Engineer is stopped, unless the config says otherwise. */
const IDLE_MINUTES = 10;

/** The idle limit in minutes; 0 means the idle rule is off. */
export const idleMinutes = (config: Config | undefined): number =>
  config?.watchdog?.idle_minutes ?? IDLE_MINUTES;

/** Minutes an idle Engineer has after its nudge before the stop, unless the config says otherwise. */
export const nudgeMinutes = (config: Config | undefined): number =>
  config?.watchdog?.nudge_minutes ?? 5;

/** Idle stops of one card in a row that park the card, unless the config says otherwise. */
export const idleRepeatLimit = (config: Config | undefined): number =>
  config?.watchdog?.idle_repeat_limit ?? 3;

/** The stop and park reason, in the words the TL and the owner list show. */
const noProgressReason = (minutes: number): string => `no progress for ${minutes} minutes`;

/** What the rule reads of a pass. */
type WatchdogCtx = Pick<TickCtx, "config" | "store" | "life" | "failed" | "tally">;

const PANE_LINES = 200;
const READ_MS = 5000;

/** The branch head in the Engineer's worktree and a hash of its pane; null for a part that cannot be read. */
async function activityOf(
  ctx: WatchdogCtx,
  row: SessionRow,
): Promise<{ head: string | null; pane: string | null }> {
  const git = row.machine === "hq" ? ctx.life.git : ctx.life.gitOn?.(row.machine);
  const [head, pane] = await Promise.all([
    git === undefined
      ? null
      : git({ cwd: row.cwd, args: ["rev-parse", "HEAD"], timeoutMs: READ_MS })
          .then((r) => (r.ok && r.value.exitCode === 0 ? r.value.stdout.trim() : null))
          .catch(() => null),
    runnerOf(row, ctx.life)
      .pane(refOf(row), PANE_LINES, { timeoutMs: READ_MS })
      .then((r) => (r.ok ? createHash("sha256").update(r.value).digest("hex") : null))
      .catch(() => null),
  ]);
  return { head, pane };
}

/**
 * Restarts the clock of an Engineer whose branch head or pane text differs from the last one
 * seen. The first read only sets the baseline (`session.activity-baseline`, no progress); a
 * later change is a `session.activity-seen` event, which counts as progress. An unreadable
 * part never counts as a change.
 */
export async function noteActivity(ctx: WatchdogCtx, row: SessionRow): Promise<void> {
  const seen = await activityOf(ctx, row);
  const last = ctx.store.eventWhere(
    ["session.activity-baseline", "session.activity-seen"],
    { session: row.session_id },
    "newest",
  );
  const was = last?.data ?? {};
  const head = seen.head ?? (typeof was.head === "string" ? was.head : null);
  const pane = seen.pane ?? (typeof was.pane === "string" ? was.pane : null);
  if (last !== null && head === (was.head ?? null) && pane === (was.pane ?? null)) return;
  const kind = last === null ? "session.activity-baseline" : "session.activity-seen";
  ctx.store.appendEvent(kind, { session: row.session_id, head, pane });
}

/** When the Engineer last made progress: its newest stored progress, else its newest start. */
export function lastProgress(ctx: WatchdogCtx, row: SessionRow): number {
  return Math.max(ctx.store.progressAt(row.session_id) ?? 0, row.started_at, row.resumed_at ?? 0);
}

/**
 * Rule: stops each running Engineer with no progress for `watchdog.minutes`, parks its card
 * with the reason and tells the TL once. An open `devd waiting` window and an exempt card
 * hold the rule. The tick resumes nothing of a parked card; a TL or EM `devd resume` does,
 * and starts the clock again. The stop comes first, so a stop that fails leaves no park and
 * the next pass tries again; a stopped session is no longer running, so no later pass acts.
 */
export async function stopNoProgress(ctx: WatchdogCtx, project: string): Promise<void> {
  const minutes = watchdogMinutes(ctx.config);
  if (minutes <= 0) return;
  const exempt = ctx.config.watchdog?.exempt_cards;
  const now = ctx.life.clock.now();
  try {
    await stopIdle(ctx, project, minutes, exempt, now);
  } finally {
    // The follow-up starts from the stored exit, not from the answer of the stop call: a stop
    // that answered in time and one that answered in an earlier pass are handled alike, and a
    // deferral of this pass's stop does not skip it.
    for (const f of pendingFollowUps(ctx, project, minutes)) {
      ctx.store.atomicallyNow(() => {
        ctx.store.appendEvent("session.stop-reason", {
          session: f.session,
          actor: "tick",
          reason: f.reason,
        });
        recordPark(ctx.store, {
          card: f.card,
          project,
          reason: f.reason,
          by: "tick",
          until: null,
          cause: NO_PROGRESS_CAUSE,
        });
        ctx.store.addDevdMessage({
          kind: "engineer-no-progress",
          type: "message",
          from: "tick",
          to: `tl:${project}`,
          text: `${cardLabel(ctx.config, f.card)}: Engineer stopped and card parked: ${f.reason}. Run devd resume ${engineerName(storedKey(f.card))} to start it again, or rewrite the card.`,
        });
      });
      recordAct(ctx, project, {
        key: `no-progress:${f.session}:${f.exit}`,
        card: f.card,
        session: f.session,
        action: "stop",
      });
    }
  }
}

/** Stops each running Engineer with no progress for `minutes`. */
async function stopIdle(
  ctx: WatchdogCtx,
  project: string,
  minutes: number,
  exempt: readonly string[] | undefined,
  now: number,
): Promise<void> {
  for (const row of ctx.store.runningSessions().filter((r) => r.verifier !== true)) {
    const card = row.card_id;
    if (row.role !== "engineer" || row.project !== project || card === null) continue;
    if (exemptCard(exempt, card) || row.wait_reason != null) continue;
    if (leftForLimitOf(ctx, row)) continue;
    await noteActivity(ctx, row);
    // A running verify of the card is progress. Its close stores progress, so the clock
    // restarts at that time.
    if (ctx.store.openVerifies(CardId.parse(card)).length > 0) continue;
    if (now - lastProgress(ctx, row) < minutes * 60_000) continue;
    const reason = noProgressReason(minutes);
    // A stop that the worker answers late ends this call with a deferral; the next pass
    // finds the stored exit (`followUpLateStops`) and makes the park and the message.
    const stopped = await stopSessionLocked(row.session_id, ctx.life, "stop", "tick", "tick", {
      name: "no-progress",
      why: reason,
    });
    if (!stopped.ok) {
      recordError(ctx, project, card, "stop", `stop failed: ${stopped.error.kind}`);
    }
  }
}

/** Stages whose card gets no park and no message after a no-progress stop. */
const NO_FOLLOW_UP_STAGES: readonly string[] = ["done", "canceled", "backlog"];

type FollowUp = { session: string; card: string; exit: number; reason: string };

/**
 * The follow-ups that wait: each gone Engineer session of the project whose newest exit has the
 * rule no-progress and has no park of that cause after it. A card that landed, a card at stage
 * done, canceled or backlog, and a session that is not the newest builder session of its card
 * have none.
 */
function pendingFollowUps(ctx: WatchdogCtx, project: string, minutes: number): FollowUp[] {
  const found: FollowUp[] = [];
  const seen = new Set<string>();
  ctx.store.eachEventNewestFirst("session.exit", { rule: "no-progress" }, (e) => {
    const session = e.data.session;
    if (typeof session !== "string" || seen.has(session)) return true;
    seen.add(session);
    if (ctx.store.latestExitOf(session)?.id !== e.id) return true;
    const card = followUpCard(ctx, project, session);
    if (card === null || parkedAfter(ctx, project, card, e.id)) return true;
    const why = typeof e.data.why === "string" ? e.data.why : noProgressReason(minutes);
    found.push({ session, card, exit: e.id, reason: why });
    return true;
  });
  return found;
}

/** The card of a gone builder Engineer session that may get a follow-up, or null. */
function followUpCard(ctx: WatchdogCtx, project: string, session: string): string | null {
  const row = ctx.store.getSession(session);
  const card = row?.card_id ?? null;
  if (row === null || card === null || row.status !== "gone") return null;
  if (row.role !== "engineer" || row.verifier === true || row.project !== project) return null;
  if (ctx.store.newestEngineerSession(card, true)?.session_id !== session) return null;
  if (ctx.store.landingCommit(CardId.parse(card)) !== null) return null;
  return NO_FOLLOW_UP_STAGES.includes(ctx.store.cardStage(card)) ? null : card;
}

/** True when a park of the cause no-progress came after the event `after`. */
function parkedAfter(ctx: WatchdogCtx, project: string, card: string, after: number): boolean {
  let parked = false;
  ctx.store.eachEventNewestFirst(
    "card.parked",
    { card, project },
    (p) => {
      parked = p.data.cause === NO_PROGRESS_CAUSE;
      return !parked;
    },
    after,
  );
  return parked;
}
