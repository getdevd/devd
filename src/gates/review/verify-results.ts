import { CardId } from "../../core/ids.ts";
import type { Store } from "../../core/store.ts";
import { VerifyResult } from "../../verify/verify.ts";

/** A `no_behaviour` check that `devd verify` stored for one (card, base commit, HEAD tree id). */
export type VerifyNote =
  | { readonly class: "no_behaviour"; readonly reason: string; readonly passed: boolean }
  | { readonly class: "build_only"; readonly passed: boolean };

/** Reads stored `devd verify` results. The review prompt uses a `no_behaviour` reason. */
export interface VerifyResults {
  find(card: string, baseCommit: string, headTree: string): VerifyNote | null;
}

/**
 * Reads the `devd verify` result stored for exactly this card, base commit and HEAD
 * tree id. Only a `no_behaviour` or `build_only` result gives a note; a fix_check result, or none, gives
 * null.
 */
export const storedVerifyResults = (store: Store): VerifyResults => ({
  find: (card, baseCommit, headTree) => {
    const row = store.getVerification(CardId.parse(card), baseCommit, headTree, "static");
    if (row === null) return null;
    const result = VerifyResult.parse(row.result);
    if (result.class === "build_only") return { class: "build_only", passed: result.passed };
    if (result.class !== "no_behaviour" || result.reason === null) return null;
    return { class: "no_behaviour", reason: result.reason, passed: result.passed };
  },
});
