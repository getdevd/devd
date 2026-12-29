import { tickSessionStuckSeconds } from "../core/config.ts";
import type { SessionRow } from "../core/store.ts";
import { describeBusy, machineIdle } from "../machines/idle.ts";
import { openFindingBlocker } from "./blocker.ts";
import type { TickCtx } from "./pass.ts";

/** What the rule reads of a tick pass. The worker is the one that reads a machine for the VM stop. */
type StuckCtx = Pick<TickCtx, "store" | "config" | "life"> & {
  /** Runs a slow call with the sessions lock released: the worker takes that lock itself. */
  readonly unlocked?: TickCtx["unlocked"];
  readonly seams?: {
    readonly worker: Pick<TickCtx["seams"]["worker"], "live"> &
      Partial<Pick<TickCtx["seams"]["worker"], "status">>;
  };
};

/** A pane read: its hash and its last lines. */
type Pane = { readonly hash: string; readonly lines: readonly string[] };

/** Lines of the pane end that the cause is read from. */
const CAUSE_LINES = 5;
const CAUSE_CHARS = 240;
const FULL_DISK = /no space left on device|enospc|disk quota exceeded|disk (is )?full/i;
const FRAME = /[─│╭╮╰╯❯]/gu;

/** The cause of a stall as the pane shows it: a full disk by name, else its last lines. */
function stuckCause(lines: readonly string[]): string {
  const tail = lines
    .slice(-CAUSE_LINES * 4)
    .map((l) => l.replace(FRAME, " ").replace(/\s+/g, " ").trim())
    .filter((l) => l !== "")
    .slice(-CAUSE_LINES);
  const disk = tail.findLast((l) => FULL_DISK.test(l));
  if (disk !== undefined) return `the disk is full: ${disk.slice(0, CAUSE_CHARS)}`;
  const text = tail.join(" | ");
  return text === "" ? "the pane is empty" : `the pane shows: ${text.slice(-CAUSE_CHARS)}`;
}

/** True when the pane stood still, with no tool line, for `stuckMs`. */
function standsStuck(ctx: StuckCtx, row: SessionRow, pane: Pane, now: number, stuckMs: number) {
  const rec = ctx.store.auditStall(row.session_id);
  return (
    rec !== null &&
    rec.paneHash === pane.hash &&
    now - rec.since >= stuckMs &&
    (rec.busyAt === null || now - rec.busyAt >= stuckMs)
  );
}

/**
 * What the VM idle stop finds on the machine of a stuck session, from its own calculation
 * over the real store and the worker. The session is already in its stuck period.
 */
async function machineLine(ctx: StuckCtx, row: SessionRow): Promise<string> {
  const worker = ctx.seams?.worker;
  if (worker?.status === undefined) return "";
  const { live, status } = worker;
  try {
    const read = () =>
      machineIdle(
        {
          store: ctx.store,
          worker: { live, status },
          loadFraction: ctx.config.sweep?.load_fraction,
        },
        row.machine,
      );
    const look = await (ctx.unlocked?.(read) ?? read());
    return look.idle
      ? `The machine ${row.machine} is idle for the VM stop.`
      : `The machine ${row.machine} stays busy for the VM stop: ${describeBusy(look.evidence)}.`;
  } catch (e) {
    return `The idle state of ${row.machine} is unknown: ${e instanceof Error ? e.message : String(e)}.`;
  }
}

/** Sends the notice of the newest stuck period of a session to the EM and the TL, once each. */
async function notify(ctx: StuckCtx, row: SessionRow, stuckMs: number, cause: string) {
  const { store } = ctx;
  const period = store.eventWhere("tick.session-stuck", { session: row.session_id }, "newest");
  if (period === null) return;
  const minutes = Math.round(stuckMs / 60_000);
  const waited = minutes >= 1 ? `${minutes} minutes` : `${stuckMs / 1000} seconds`;
  const who = row.card_id === null ? row.name : `${row.name} (${row.card_id})`;
  const text = `${who} has made no pane change and run no tool for ${waited}: ${cause}. ${await machineLine(ctx, row)}`;
  // A session of a card with a known project is a blocker of that card: no message goes out.
  if (row.card_id !== null) {
    const opened = openFindingBlocker(store, row.project, {
      card: row.card_id,
      cause: "session-stuck",
      detail: text.trim(),
      check: { kind: "session-recovered", session: row.session_id },
    });
    if (opened) return;
  }
  const to = ["em", ...(row.project === null ? [] : [`tl:${row.project}`])];
  const sent = (addr: string) =>
    store
      .eventsOfKind("tick.session-stuck-notice")
      .some((e) => e.data.key === `${period.id}:${addr}`);
  if (to.every(sent)) return;
  for (const addr of to)
    store.sendOnce(
      "tick.session-stuck-notice",
      { key: `${period.id}:${addr}`, card: row.card_id ?? "" },
      {
        kind: addr.startsWith("tl:") ? "session-stuck-lead" : "session-stuck-em",
        type: "message",
        to: addr,
        text: text.trim(),
      },
    );
}

/**
 * Rule: a running Engineer session whose pane has not changed and that has shown no tool for
 * `tick.session_stuck_seconds` (default 30 minutes) is in a stuck period. The VM idle stop does
 * not count a stuck session as work. The first pass of a period writes `tick.session-stuck`;
 * then one notice goes to the EM and one to the TL with the cause read from the pane and the
 * idle state of the machine. A notice is stored once for each period and address, so a pass
 * that fails before it sends retries it. A pane change or a tool line ends the period with
 * `tick.session-recovered`, so a later stall is new. It runs after the stall check of the audit,
 * which keeps the pane hash and its time. A login, a tmux session or load outside devd is read
 * by the stop, not here, and still cancels it.
 */
export async function markStuckSessions(
  ctx: StuckCtx,
  sessions: readonly SessionRow[],
  panes: ReadonlyMap<string, Pane | null>,
): Promise<void> {
  const now = ctx.life.clock.now();
  const stuckMs = tickSessionStuckSeconds(ctx.config) * 1000;
  const open = ctx.store.stuckSessionIds();
  for (const row of sessions) {
    const pane = panes.get(row.session_id) ?? null;
    // A failed read changes nothing.
    if (row.role !== "engineer" || pane === null) continue;
    const stuck = standsStuck(ctx, row, pane, now, stuckMs);
    const was = open.has(row.session_id);
    if (!stuck) {
      if (was) ctx.store.appendEvent("tick.session-recovered", { session: row.session_id });
      continue;
    }
    const cause = stuckCause(pane.lines);
    if (!was)
      ctx.store.appendEvent("tick.session-stuck", {
        session: row.session_id,
        card: row.card_id,
        cause,
      });
    await notify(ctx, row, stuckMs, cause);
  }
}
