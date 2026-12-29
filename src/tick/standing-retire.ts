import { OPS_ADDRESS, type SessionRow } from "../core/store.ts";
import { stopSessionLocked } from "../sessions/lifecycle.ts";
import { recordError, type TickCtx } from "./pass.ts";

type RetireCtx = Pick<TickCtx, "store" | "life" | "tally" | "failed">;

/** How long a standing session may go with no message to it, and no longer run, before it is retired. */
const STANDING_IDLE_MS = 7 * 24 * 3_600_000;

/** The reason recorded on the stop. */
const STANDING_IDLE_REASON = "standing session idle 7 days";

/** The address that messages to a standing session carry. */
function addressOf(row: SessionRow): string {
  return row.role === "operator" ? OPS_ADDRESS : row.name;
}

/** True when no message has reached the session since the cutoff; null when the read failed. */
function idleSince(ctx: RetireCtx, row: SessionRow, cutoff: number): boolean | null {
  try {
    const newest = ctx.store.newestMessageWithPrefix(addressOf(row), "")?.created_at ?? null;
    return newest === null || newest < cutoff;
  } catch (e) {
    recordError(ctx, row.project ?? "", null, "row", `standing retire read: ${String(e)}`);
    return null;
  }
}

/** Stops the session with its reason; false when the stop failed. */
async function retire(ctx: RetireCtx, row: SessionRow): Promise<boolean> {
  const rule = { name: "standing-idle", why: STANDING_IDLE_REASON };
  const stopped = await stopSessionLocked(
    row.session_id,
    ctx.life,
    undefined,
    undefined,
    undefined,
    rule,
  );
  if (!stopped.ok) {
    recordError(ctx, row.project ?? "", null, "stop", `stop failed: ${stopped.error.kind}`);
    return false;
  }
  ctx.store.recordStopOfGone(row.session_id, "devd", STANDING_IDLE_REASON);
  return true;
}

/**
 * Rule: a running standing session (role tl, em or operator) is stopped when it has run for
 * 7 days and no message has been sent to its address for 7 days, or ever. It reads only the
 * message table. A message read that fails ends the pass with nothing stopped. One session is
 * stopped for each pass.
 */
export async function retireIdleStanding(ctx: RetireCtx, now: number): Promise<void> {
  const cutoff = now - STANDING_IDLE_MS;
  const idle: SessionRow[] = [];
  for (const row of ctx.store.runningSessions()) {
    if (row.role !== "tl" && row.role !== "em" && row.role !== "operator") continue;
    if (row.started_at > cutoff) continue;
    const found = idleSince(ctx, row, cutoff);
    // A failed read ends the pass: nothing is stopped on a partial read.
    if (found === null) return;
    if (found) idle.push(row);
  }
  for (const row of idle) if (await retire(ctx, row)) return;
}
