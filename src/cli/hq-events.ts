import type { Clock } from "../core/clock.ts";
import type { EventSink } from "../core/events.ts";
import { type HqCall, hqStore } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";

/** The failures after which HQ may not hold the event: the call did not answer. */
const NO_ANSWER: ReadonlySet<string> = new Set(["transport", "may-have-run", "hq-down"]);

/**
 * The event sink of a worker: each event goes to HQ's store. An event is a log entry, so a
 * failed call writes one warning line and never fails the command. By default it is never
 * retried: a lost reply may mean HQ already holds the event. `retryWaitsMs` is for an event
 * whose readers take a repeat as one: a call with no answer is sent again after each wait.
 */
export function hqEventSink(
  call: HqCall,
  clock: Clock,
  warn: (line: string) => void,
  retryWaitsMs: readonly number[] = [],
): EventSink {
  const send = async (kind: string, data: unknown): Promise<string | null> => {
    for (let attempt = 0; ; attempt++) {
      const res = await hqStore(call, clock, HQ_OPS, "appendEvent", { kind, data });
      if (res.ok) return null;
      const wait = retryWaitsMs[attempt];
      if (wait === undefined || !NO_ANSWER.has(res.error.kind)) return res.error.message;
      await clock.sleep(wait);
    }
  };
  return {
    append: async (kind, data) => {
      try {
        const failure = await send(kind, data);
        if (failure !== null) warn(`could not record ${kind} on HQ: ${failure}\n`);
      } catch (e) {
        warn(`could not record ${kind} on HQ: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    },
  };
}
