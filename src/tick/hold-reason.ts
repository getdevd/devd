import { z } from "zod";
import type { WaitStop } from "./open-wait.ts";
import type { TickCtx } from "./pass.ts";
import { stopCleared } from "./wait-stop.ts";

/** Why the resume of a cleared stop is held. A reason outside this list is never written. */
const HoldReasonSchema = z.enum([
  "stale-crash",
  "project-stopped",
  "auto-resume-off",
  "parked",
  "not-listed",
  "card-holds-session",
  "no-slot",
  "resume-backoff",
  "launch-settings",
  "prepare-refused",
  "resume-refused",
  "resume-refused-cap",
  "condition-no-longer-holds",
  "newer-stop",
  "card-landed",
  "read-budget-ended",
]);

export type HoldReason = z.infer<typeof HoldReasonSchema>;

/**
 * Writes one `tick.resume-held` for the reason of a held resume. With a stop, the record is once per
 * stop and reason, and only for a stop whose condition is seen to hold. With no stop (`stop` is null
 * in the record) it is once per session while the newest hold of the session has the same reason.
 * With no stop, `who` names the session and its card; without it nothing is written.
 * A repeat writes nothing and keeps `since`, the time of the first write. `detail` is free text.
 */
export function holdResume(
  ctx: TickCtx,
  stop: WaitStop | undefined,
  why: HoldReason,
  detail: string | null = null,
  who?: { readonly session: string; readonly card: string },
): void {
  const at = stop ?? who;
  if (at === undefined) return;
  if (stop !== undefined) {
    if (!stopCleared(ctx, stop.id)) return;
    if (ctx.store.eventExists("tick.resume-held", { stop: stop.id, why })) return;
  } else if (
    ctx.store.eventWhere("tick.resume-held", { session: at.session }, "newest")?.data.why === why
  )
    return;
  ctx.store.appendEvent("tick.resume-held", {
    stop: stop?.id ?? null,
    session: at.session,
    card: at.card,
    why,
    detail,
    since: ctx.life.clock.now(),
  });
}
