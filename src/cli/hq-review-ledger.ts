import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import {
  FindingReplyRow,
  FindingWaiverRow,
  ReviewBudget,
  ReviewVerdictRow,
  type Store,
} from "../core/store.ts";
import type { FallbackNotice } from "../gates/review/fallback.ts";
import { fallbackNotice, tellOf } from "../gates/review/fallback-notice.ts";
import { HqLedgerError, type ReviewLedger } from "../gates/review/gate.ts";
import { EXIT_HQ_MISMATCH } from "./deps.ts";
import { type HqCall, hqStore } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";

/**
 * The review ledger of a worker: each call runs the op of the same name on HQ's store.
 * A failure throws `HqLedgerError`; it never turns into an empty budget or a verdict.
 */
export function hqReviewLedger(call: HqCall, clock: Clock): ReviewLedger {
  const ask = async (name: string, input: unknown): Promise<unknown> => {
    const res = await hqStore(call, clock, HQ_OPS, name, input);
    if (res.ok) return res.value;
    switch (res.error.kind) {
      case "hq-down":
        throw new HqLedgerError("unreachable", res.error.message);
      case "may-have-run":
        throw new HqLedgerError("may-have-run", res.error.message);
      default:
        throw new HqLedgerError(
          "rejected",
          res.error.message,
          res.error.kind === "failed" && res.error.exitCode === EXIT_HQ_MISMATCH,
        );
    }
  };
  const waive: ReviewLedger["waiveFinding"] = async (input) => {
    const res = await hqStore(call, clock, HQ_OPS, "waiveFinding", input);
    if (res.ok) {
      const { passed } = z
        .strictObject({
          passed: z.strictObject({ base_commit: z.string(), head_tree: z.string() }).nullable(),
        })
        .parse(res.value);
      return { kind: "waived", passed };
    }
    switch (res.error.kind) {
      case "refused":
        return { kind: "refused", why: res.error.message };
      case "hq-down":
        throw new HqLedgerError("unreachable", res.error.message);
      case "may-have-run":
        throw new HqLedgerError("may-have-run", res.error.message);
      default:
        throw new HqLedgerError("rejected", res.error.message);
    }
  };
  const reply: ReviewLedger["recordFindingReply"] = async (input) => {
    const res = await hqStore(call, clock, HQ_OPS, "recordFindingReply", input);
    if (res.ok) {
      const { after_row } = z.strictObject({ after_row: z.number().int() }).parse(res.value);
      return { kind: "recorded", after_row };
    }
    switch (res.error.kind) {
      case "refused":
        return { kind: "refused", why: res.error.message };
      case "hq-down":
        throw new HqLedgerError("unreachable", res.error.message);
      case "may-have-run":
        throw new HqLedgerError("may-have-run", res.error.message);
      default:
        throw new HqLedgerError("rejected", res.error.message);
    }
  };
  return {
    waiveFinding: waive,
    pendingWaiversForCard: async (card) =>
      z.array(FindingWaiverRow).parse(await ask("pendingWaiversForCard", { card })),
    recheckWaiver: async (card, finding, kept) => {
      await ask("recheckWaiver", { card, finding, kept });
      return { kind: "rechecked" };
    },
    recordFindingReply: reply,
    findingRepliesForCard: async (card) =>
      z.array(FindingReplyRow).parse(await ask("findingRepliesForCard", { card })),
    findingWaiversForCard: async (card) =>
      z.array(FindingWaiverRow).parse(await ask("findingWaiversForCard", { card })),
    reviewBudget: async (card) => ReviewBudget.parse(await ask("reviewBudget", { card })),
    hasVerdictAtOtherBase: async (card, base) =>
      z.boolean().parse(await ask("hasVerdictAtOtherBase", { card, base })),
    latestReviewVerdictForCard: async (card) =>
      ReviewVerdictRow.nullable().parse(await ask("latestReviewVerdictForCard", { card })),
    reviewVerdictsForCard: async (card) =>
      z.array(ReviewVerdictRow).parse(await ask("reviewVerdictsForCard", { card })),
    carriedVerdictsForCard: async (card) =>
      z.array(ReviewVerdictRow).parse(await ask("carriedVerdictsForCard", { card })),
    recordNoVerdictAttempt: async (card) => {
      await ask("recordNoVerdictAttempt", { card });
    },
    recordReviewVerdict: async (row) => {
      await ask("recordReviewVerdict", { row });
    },
    reviewPassed: async (card, base, tree) =>
      z.boolean().parse(await ask("reviewPassed", { card, base, tree })),
    markRebased: async (card) => {
      await ask("markRebased", { card });
    },
    carryReview: async (card, from, to) =>
      z.boolean().parse(await ask("carryReview", { card, from, to })),
  };
}

/**
 * Where a fallback notice is stored. A worker sends it to HQ, which holds the messages and keeps
 * the one-per-day rule; a review on HQ itself stores it in its own store. An error is dropped:
 * the review is answered, and a missing note is not a failed review.
 */
export function fallbackNoticeOf(
  call: HqCall | null,
  clock: Clock,
  store: Store,
): (n: FallbackNotice) => void | Promise<void> {
  if (call === null) return fallbackNotice(store, clock);
  return async (n) => {
    try {
      await hqStore(call, clock, HQ_OPS, "reviewFallbackNotice", tellOf(n, clock.now()));
    } catch {
      // A note that cannot be sent is only a missing note.
    }
  };
}
