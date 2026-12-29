import { PENDING_ROW_RUNTIME, type SessionRow } from "../core/store.ts";
import { cleanEnds } from "../sessions/clean-end.ts";
import { runnerOf, unitCheck } from "../sessions/lifecycle.ts";
import {
  isPendingRemoteStart,
  isStartingLocally,
  LAUNCH_GRACE_MS,
  statusRefOf,
} from "../sessions/ref.ts";
import { type ScanReads, scanReads } from "../sessions/runner.ts";
import { reconcileRemoteStart } from "../sessions/spawn.ts";
import { messageOf, recordError, type TickCtx } from "./pass.ts";

/** The pane lines one read asks for; the rule uses only whether the pane exists. */
const PANE_LINES = 1;

/** The event that holds a row's first read of a dead process, keyed by session id. */
const SEEN = "tick.dead-seen";
/** The event that voids that first read: a later read did not agree. */
const CLEAR = "tick.dead-clear";

/** What one tick's reads say of a row: its process ended, it lives, or nothing could be told. */
type Fact = "dead" | "live" | "unknown";

/** The fact a row's reads give: a stopped status read or a gone pane ends it; a failed read says nothing. */
function factOf(reads: ScanReads | null): Fact {
  if (reads === null || !reads.status.ok) return "unknown";
  if (reads.status.value !== "running") return "dead";
  const pane = reads.pane;
  if (pane === undefined) return "unknown";
  if (pane.ok) return "live";
  return pane.error.kind === "pane-failed" && pane.error.gone === true ? "dead" : "unknown";
}

/**
 * True for a row left at the handle `pending` by a start that was killed while it took a slot: it
 * is older than the launch grace, and no read says its unit lives (a failed read counts as no
 * answer). Only a local reservation has this runtime, so no remote machine is guessed at.
 */
function abandonedStart(row: SessionRow, now: number, read: ScanReads | null): boolean {
  return (
    row.runtime === PENDING_ROW_RUNTIME &&
    row.handle === "pending" &&
    now - row.started_at >= LAUNCH_GRACE_MS &&
    (read === null || factOf(read) !== "live")
  );
}

/** True when an earlier tick of the row's current run read it dead and nothing has voided that. */
function seenBefore(ctx: TickCtx, row: SessionRow): boolean {
  const last = ctx.store.eventsWithKey(SEEN, row.session_id).at(-1);
  if (last === undefined) return false;
  const cleared = ctx.store.eventsWithKey(CLEAR, row.session_id).at(-1);
  if (cleared !== undefined && cleared.id > last.id) return false;
  return last.at >= (row.resumed_at ?? row.started_at);
}

/** Reads every machine's running rows, one call per machine; a failed call leaves its rows unread. */
async function readRows(
  ctx: TickCtx,
  rows: readonly SessionRow[],
): Promise<Map<string, ScanReads>> {
  const byMachine = new Map<string, SessionRow[]>();
  for (const row of rows) byMachine.set(row.machine, [...(byMachine.get(row.machine) ?? []), row]);
  const out = new Map<string, ScanReads>();
  await Promise.all(
    [...byMachine.values()].map(async (group) => {
      const first = group[0];
      if (first === undefined) return;
      try {
        const res = await scanReads(
          runnerOf(first, ctx.life),
          group.map(statusRefOf),
          PANE_LINES,
          ctx.life.clock,
        );
        if (res.ok) for (const r of res.value) out.set(r.sessionId, r);
      } catch {
        // The machine's rows stay unread: no row is ended on a failed call.
      }
    }),
  );
  return out;
}

/** Check pending launches independently across machines, keeping calls to one worker sequential. */
async function reconcilePendingStarts(ctx: TickCtx, running: readonly SessionRow[]): Promise<void> {
  const read = ctx.seams.worker.startReceipt;
  if (read === undefined) return;
  const before = ctx.life.clock.now() - 5_000;
  const byMachine = new Map<string, SessionRow[]>();
  for (const row of running) {
    if (!isPendingRemoteStart(row) || row.started_at > before) continue;
    const group = byMachine.get(row.machine) ?? [];
    group.push(row);
    byMachine.set(row.machine, group);
  }
  await Promise.all(
    [...byMachine.values()].map(async (group) => {
      for (const row of group) await reconcileRemoteStart(row, ctx.life, read);
    }),
  );
}

/**
 * Ends every `running` session row whose process is gone on two ticks in a row: the pane
 * read says the pane is gone, or the status read says `stopped`. The first such read is kept as
 * a `tick.dead-seen` event; any other read of the row in a later tick voids it with
 * `tick.dead-clear`. The row ends with exit reason `ended` when its transcript closed its last turn, else null. Only the row changes.
 */
export async function endDeadRows(ctx: TickCtx): Promise<void> {
  try {
    const running = ctx.store
      .listSessions()
      .filter((row) => row.state === "running" && row.substate === "active");
    await reconcilePendingStarts(ctx, running);
    const now = ctx.life.clock.now();
    const rows = running.filter(
      (row) => !isPendingRemoteStart(row) && !isStartingLocally(row, now),
    );
    const reads = await readRows(ctx, rows);
    for (const row of rows) {
      const read = reads.get(row.session_id) ?? null;
      if (abandonedStart(row, now, read)) {
        ctx.store.recordSessionExit(row.session_id, null);
        continue;
      }
      const fact = factOf(read);
      const seen = seenBefore(ctx, row);
      if (fact === "dead" && seen) {
        // The worker's own list wins: a unit it still holds keeps its row, and the next
        // two reads decide again.
        if ((await unitCheck(row, ctx.life, "endDeadRows")) === "absent") {
          // A transcript that closed its last turn is a clean end, not a crash.
          const clean = await cleanEnds([row], new Map(), { ...ctx.life, store: ctx.store });
          ctx.store.recordSessionExit(row.session_id, clean.get(row.session_id) ?? null);
        } else ctx.store.appendEvent(CLEAR, { key: row.session_id });
      } else if (fact === "dead") {
        ctx.store.appendEvent(SEEN, { key: row.session_id });
      } else if (seen) {
        ctx.store.appendEvent(CLEAR, { key: row.session_id });
      }
    }
  } catch (e) {
    recordError(ctx, "", null, "row", messageOf(e));
  }
}
