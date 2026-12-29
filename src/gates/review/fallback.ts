import type { Clock } from "../../core/clock.ts";
import type { ReviewerSlot } from "../../core/config.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import {
  gateReadsCheckout,
  isRateLimited,
  LATEST_MODEL,
  quotaResetOf,
  type Reviewer,
  type ReviewerError,
  type ReviewerFactory,
  type ReviewerReply,
} from "./reviewer.ts";

/** Why a reviewer was passed over: its quota is spent, or its tool is not installed. */
type SkipReason = "rate-limited" | "missing-tool";

type Skipped = {
  readonly reviewer: string;
  readonly reason: SkipReason;
  /** When a quota stop ends, from the tool's own text; null when it states none. */
  readonly until?: Date | null;
};

/** What a review answered by a backup says: who stopped, until when, and who answered. */
export type FallbackNotice = {
  readonly review: string;
  readonly stopped: string;
  readonly until: Date | null;
  readonly answered: string;
};

/** The error of a call: any reviewer or one-shot error has a kind and a detail. */
type Failure = {
  readonly kind: string;
  readonly detail: string;
  readonly stderr?: string | undefined;
};

/** The error when every reviewer of the list was passed over. It holds no verdict. */
export type AllSkipped = {
  readonly kind: "all-skipped";
  readonly detail: string;
  readonly skipped: readonly Skipped[];
};

/** How a reviewer is named in a log line, an error and a result. */
/** A spawn failure, bare or behind the `process failed: ` prefix of the one-shot runner. */
const SPAWN_FAILED = /^(?:process failed: )?could not start /;

const slotName = (slot: ReviewerSlot): string => `${slot.tool}:${slot.model ?? LATEST_MODEL}`;

/**
 * Why a failed call moves on to the next reviewer; null for any other error, which stops.
 * Quota is what `isRateLimited` takes: a 429 or a tool's usage-limit text in detail or stderr; a missing tool is a process that could not start.
 */
function skipReason(error: Failure): SkipReason | null {
  const failed = error.kind === "process-failed" || error.kind === "once-failed";
  if (!failed) return null;
  if (SPAWN_FAILED.test(error.detail)) return "missing-tool";
  return isRateLimited({
    kind: "process-failed",
    detail: error.detail,
    ...(error.stderr === undefined ? {} : { stderr: error.stderr }),
  })
    ? "rate-limited"
    : null;
}

/**
 * The one fallback of every review kind. It calls `call` for the first reviewer of `slots`, and
 * only a quota stop or a missing tool moves it to the next; any other error, and any answer
 * (a FAIL verdict too), is returned as it is. `by` names the reviewer that answered. Each skip
 * writes one `review_fallback` log record. When every reviewer is skipped the error names each.
 */
export async function withFallback<T, E extends Failure>(
  kind: string,
  slots: readonly ReviewerSlot[],
  logger: Logger,
  call: (slot: ReviewerSlot) => Promise<Result<T, E>>,
  now?: () => number,
): Promise<
  Result<
    { readonly value: T; readonly by: ReviewerSlot; readonly skipped: readonly Skipped[] },
    E | AllSkipped
  >
> {
  const skipped: Skipped[] = [];
  for (const [i, slot] of slots.entries()) {
    const res = await call(slot);
    if (res.ok) {
      if (skipped.length > 0)
        logger.log({ kind: "review_answered", review: kind, by: slotName(slot) });
      return ok({ value: res.value, by: slot, skipped });
    }
    const reason = skipReason(res.error);
    if (reason === null) return err(res.error);
    const until =
      reason === "rate-limited"
        ? quotaResetOf(`${res.error.detail}\n${res.error.stderr ?? ""}`, new Date(now?.() ?? 0))
        : null;
    skipped.push({ reviewer: slotName(slot), reason, until });
    const next = slots[i + 1];
    if (next !== undefined)
      logger.log({
        kind: "review_fallback",
        review: kind,
        skipped: slotName(slot),
        reason,
        next: slotName(next),
      });
  }
  const names = skipped.map((s) => `${s.reviewer} (${s.reason})`).join(", ");
  return err({
    kind: "all-skipped",
    detail: `every reviewer was skipped: ${names}`,
    skipped,
  });
}

/** Tells `notice` that a backup answered after a quota stop; nothing when no skip was quota. */
async function noticeOf(
  res: { readonly by: ReviewerSlot; readonly skipped: readonly Skipped[] },
  notice: ((n: FallbackNotice) => void | Promise<void>) | undefined,
  review: string,
): Promise<void> {
  const stopped = res.skipped.find((k) => k.reason === "rate-limited");
  if (stopped === undefined) return;
  await notice?.({
    review,
    stopped: stopped.reviewer,
    until: stopped.until ?? null,
    answered: slotName(res.by),
  });
}

/**
 * A Reviewer that runs `slots` through `withFallback`. It reads a checkout only when every
 * reviewer of the list does, so the prompt is one every reviewer can use. A list that ends
 * with every reviewer skipped gives a `process-failed` error that names each.
 */
export function fallbackReviewer(
  kind: string,
  slots: readonly ReviewerSlot[],
  make: ReviewerFactory,
  deps: {
    readonly clock: Clock;
    readonly logger: Logger;
    /** Called once per review that a backup answered after a quota stop. */
    readonly notice?: ((n: FallbackNotice) => void | Promise<void>) | undefined;
    /** The CLI version of a tool, for a reply that has no version of its own. */
    readonly version?:
      | ((tool: ReviewerSlot["tool"]) => string | null | Promise<string | null>)
      | undefined;
  },
): Reviewer {
  const built = slots.map((slot) => ({
    slot,
    reviewer: make({ ...deps, tool: slot.tool, model: slot.model ?? LATEST_MODEL }),
  }));
  const [first] = built;
  // The model a reviewer really runs, which a slot with no model leaves to the reviewer.
  const answerer = (b: (typeof built)[number]): ReviewerSlot => ({
    tool: b.slot.tool,
    model: b.reviewer.model,
  });
  const versioned = async (value: ReviewerReply, b: (typeof built)[number]) => {
    const version = value.model_version ?? (await deps.version?.(b.slot.tool)) ?? undefined;
    return {
      ...value,
      by: answerer(b),
      ...(version === undefined ? {} : { model_version: version }),
    };
  };
  return {
    get model() {
      return first?.reviewer.model ?? LATEST_MODEL;
    },
    firstTool: first?.slot.tool,
    readsCheckout: built.length > 0 && built.every((b) => b.reviewer.readsCheckout),
    readsCheckoutInGate: built.length > 0 && built.every((b) => gateReadsCheckout(b.reviewer)),
    async review(prompt, options) {
      // A list of one has no next reviewer: the reviewer's own answer or error is returned as
      // it is, so the wait, usage and detail the gate reads from it stay.
      const [only] = built;
      if (only !== undefined && built.length === 1) {
        const one = await only.reviewer.review(prompt, options);
        return one.ok ? ok(await versioned(one.value, only)) : one;
      }
      const res = await withFallback(
        kind,
        slots,
        deps.logger,
        async (slot) => {
          const one = built.find((b) => b.slot === slot);
          if (one === undefined) throw new Error("reviewer slot not built");
          return one.reviewer.review(prompt, options);
        },
        () => deps.clock.now(),
      );
      if (res.ok) {
        await noticeOf(res.value, deps.notice, kind);
        const by = built.find((b) => b.slot === res.value.by);
        if (by === undefined) return ok({ ...res.value.value, by: res.value.by });
        return ok(await versioned(res.value.value, by));
      }
      const e = res.error;
      if (e.kind !== "all-skipped") return err(e);
      // A list that was stopped by quota is still a quota stop for the gate, which keeps its
      // review round; a list of missing tools is a plain failure.
      const quota = e.skipped.some((s) => s.reason === "rate-limited");
      const detail = quota ? `429 Too Many Requests: ${e.detail}` : e.detail;
      return err({ kind: "process-failed", detail, usage: null } satisfies ReviewerError);
    },
  };
}
