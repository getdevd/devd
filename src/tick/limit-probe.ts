import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import {
  DEFAULT_PROBE_MINUTES,
  dueProbes,
  moveProbe,
  releaseHold,
  stillHeld,
} from "../core/provider-hold.ts";
import type { Store } from "../core/store.ts";
import { usageLimitLine } from "../gates/review/held.ts";
import type { ReviewerFactory } from "../gates/review/reviewer.ts";
import { LATEST_MODEL } from "../gates/review/reviewer.ts";

/** The prompt of a probe: the smallest call that shows whether the provider answers. */
export const PROBE_PROMPT = "Reply with the word ok.";
/** A probe is cut here, so one slow provider cannot hold the pass. */
const PROBE_TIMEOUT_MS = 25_000;

/**
 * Rule: a provider held with no reset time is called once at its `probe_at`, through the tool's
 * own reviewer with no hold applied. A reply releases the hold; a usage-limit text keeps it and
 * moves `probe_at` on by the interval; any other failure also releases it, because a hold only
 * saves calls and must not outlive its evidence. A hold with a known reset is never probed.
 */
export async function limitProbe(ctx: {
  readonly limitProbe?: ReviewerFactory | undefined;
  readonly config: Pick<Config, "hq" | "tick">;
  readonly life: { readonly clock: Clock };
  readonly store: Store;
  readonly logger?: Logger | undefined;
}): Promise<void> {
  if (ctx.limitProbe === undefined || ctx.config.hq !== undefined) return;
  const minutes = ctx.config.tick?.limit_probe_minutes ?? DEFAULT_PROBE_MINUTES;
  const clock = ctx.life.clock;
  for (const hold of dueProbes(ctx.store, clock.now())) {
    const reviewer = ctx.limitProbe({
      model: LATEST_MODEL,
      tool: hold.tool,
      clock,
      logger: ctx.logger ?? { log: () => undefined },
    });
    const res = await reviewer.review(PROBE_PROMPT, { timeoutMs: PROBE_TIMEOUT_MS });
    // The check and the write are one transaction: a hold or a release that another process
    // stored while the probe ran is newer than the evidence of this call and stays.
    ctx.store.atomicallyNow(() => {
      if (!stillHeld(ctx.store, hold)) return;
      if (res.ok) releaseHold(ctx.store, hold.tool, "probe-ok");
      else if (usageLimitLine(`${res.error.detail}\n${res.error.stderr ?? ""}`) !== null)
        moveProbe(ctx.store, hold, clock.now() + minutes * 60_000);
      else releaseHold(ctx.store, hold.tool, "probe-failed-open");
    });
  }
}
