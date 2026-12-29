import { JOB_DEFERRED_EVENT, resourceGate } from "../machines/resource-gate.ts";
import type { TickCtx } from "./pass.ts";

/**
 * Rule: a `devd verify` that gave up waiting for the resource gate stored a `job.deferred` event
 * with its session. When the gate of that machine is `ok` again, the session gets one message
 * and the wait is ended with a `reason: null` event, so no session is told twice.
 */
export function deferredWake(ctx: TickCtx): void {
  const waiting = new Map<string, { session: string; machine: string; card: string }>();
  for (const e of ctx.store.eventsOfKind(JOB_DEFERRED_EVENT)) {
    const key = String(e.data.key);
    if (e.data.reason === null) waiting.delete(key);
    else if (e.data.job === "verify" && typeof e.data.session === "string")
      waiting.set(key, {
        session: e.data.session,
        machine: String(e.data.machine),
        card: String(e.data.card),
      });
  }
  for (const [key, w] of waiting) {
    if (resourceGate(ctx.store, w.machine, "verify").result !== "ok") continue;
    const row = ctx.store.getSession(w.session);
    ctx.store.atomicallyNow(() => {
      if (row !== null && row.status !== "gone")
        ctx.store.addDevdMessage({
          kind: "wait-ended",
          type: "message",
          from: "devd",
          to: row.name,
          card_id: w.card,
          text: `devd: ${w.machine} is free again. Run devd verify for ${w.card} now.`,
        });
      ctx.store.appendEvent(JOB_DEFERRED_EVENT, {
        key,
        job: "verify",
        card: w.card,
        machine: w.machine,
        reason: null,
      });
    });
  }
}
