import type { Clock } from "../../core/clock.ts";
import {
  activeHold,
  type HeldTool,
  holdFromSignal,
  isHeldTool,
  type ProviderHolds,
  refusalDetail,
} from "../../core/provider-hold.ts";
import { err, type Result } from "../../core/result.ts";
import type { Store } from "../../core/store.ts";
import type { SessionError, SessionRunner } from "../../sessions/runner.ts";
import { quotaResetOf, type Reviewer, type ReviewerFactory } from "./reviewer.ts";

/** The usage-limit texts of the two tools, as `isRateLimited` reads them (without its 429 case). */
const LIMIT_TEXT =
  /you['\u2019]ve hit your (?:usage )?limit|usage limit reached|limit reached\s*[∙·]\s*resets/i;

/** The first line of `text` that holds a tool's usage-limit text, or null when none does. */
export function usageLimitLine(text: string): string | null {
  const line = text.split("\n").find((l) => LIMIT_TEXT.test(l));
  return line === undefined ? null : line.trim();
}

/**
 * The holds of one devd home, in its store. With `hq` in the config, or when the store cannot be
 * opened, nothing is read and nothing is stored: the call goes on as it did before.
 */
export function storeHolds(given: {
  readonly store: () => Pick<Store, "appendEvent" | "eachEventNewestFirst"> | null;
  readonly clock: Clock;
  readonly hq: boolean;
  readonly probeMinutes: number;
}): ProviderHolds {
  return {
    active(tool) {
      if (given.hq || !isHeldTool(tool)) return null;
      try {
        const store = given.store();
        return store === null ? null : activeHold(store, tool, given.clock.now());
      } catch {
        return null;
      }
    },
    note(tool, text, source) {
      const line = usageLimitLine(text);
      if (given.hq || !isHeldTool(tool) || line === null) return;
      try {
        const store = given.store();
        if (store === null) return;
        const now = given.clock.now();
        holdFromSignal(store, {
          tool,
          line,
          reset: quotaResetOf(text, new Date(now))?.getTime() ?? null,
          now,
          source,
          probeMinutes: given.probeMinutes,
        });
      } catch {
        // A hold only saves calls; a failed write never changes the call that saw the limit.
      }
    },
  };
}

/**
 * Wraps a reviewer factory so a reviewer of a held tool starts no process while its hold is
 * active, and so a call that fails with the tool's usage-limit text stores the hold. A tool that
 * is never held (`vertex`, `openrouter`) gets its reviewer as it is. The hold is read when a call
 * begins: a call that started before the hold was stored is not stopped.
 */
export function heldReviewerFactory(inner: ReviewerFactory, holds: ProviderHolds): ReviewerFactory {
  return (deps) => {
    const reviewer = inner(deps);
    if (!isHeldTool(deps.tool)) return reviewer;
    const tool = deps.tool;
    const held: Reviewer = {
      get model() {
        return reviewer.model;
      },
      get readsCheckout() {
        return reviewer.readsCheckout;
      },
      get firstTool() {
        return reviewer.firstTool;
      },
      get readsCheckoutInGate() {
        return reviewer.readsCheckoutInGate ?? reviewer.readsCheckout;
      },
      async review(prompt, options) {
        const hold = holds.active(tool);
        if (hold !== null)
          return err({ kind: "process-failed", detail: refusalDetail(hold), usage: null });
        const res = await reviewer.review(prompt, options);
        if (!res.ok && res.error.kind === "process-failed")
          holds.note(tool, `${res.error.detail}\n${res.error.stderr ?? ""}`, "review");
        return res;
      },
    };
    return held;
  };
}

/**
 * Wraps the `once` of a runner for `tool` in the same way: a held tool answers a `once-failed`
 * error that names the tool and the time, with no process started, and a failure whose detail
 * holds the usage-limit text stores the hold.
 */
export function heldOnce(
  tool: HeldTool,
  runner: Pick<SessionRunner, "once">,
  holds: ProviderHolds,
): Pick<SessionRunner, "once"> {
  return {
    async once(req) {
      const hold = holds.active(tool);
      if (hold !== null) {
        const refused: Result<never, SessionError> = err({
          kind: "once-failed",
          detail: refusalDetail(hold),
        });
        return refused;
      }
      const res = await runner.once(req);
      if (!res.ok && res.error.kind === "once-failed") holds.note(tool, res.error.detail, "once");
      return res;
    },
  };
}
