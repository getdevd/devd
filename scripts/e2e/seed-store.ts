/**
 * Fill a devd store with one card's passing set through devd's own store write functions:
 * an engineer session, a full verify, a review PASS, a landing and a pmv verdict.
 * The caller names the store path; this module never picks the live devd home.
 */
import { copyFileSync } from "node:fs";
import { systemClock } from "../../src/core/clock.ts";
import { CardId } from "../../src/core/ids.ts";
import { PmvVerdictInput, Store, VerificationRow } from "../../src/core/store.ts";

export interface SeedOpts {
  card: string;
  /** Landed commit (40 hex). */
  commit: string;
  /** Commit the verdict row names; defaults to `commit`. */
  pmvCommit?: string;
  pmv?: "PASS" | "FAIL";
  /** The session `name`; default `engineer-<card>`. */
  sessionName?: string;
  /** Mark the verify row as failed. */
  verifyPassed?: boolean;
  /** Record a `pmv.waived` event for the pmv commit. */
  waive?: boolean;
  /** The git tree of the landed commit; the verify and review rows are keyed on it. */
  tree: string;
  /** Also write a later, failed verify of the same tree. */
  laterVerifyFail?: boolean;
  /** Key the verify and review rows on this tree instead of `tree`. */
  rowsTree?: string;
}

export function seedStore(path: string, o: SeedOpts): { writers: string[] } {
  const opened = Store.open(path, systemClock);
  if (!opened.ok) throw new Error(`store open failed: ${opened.error.kind}`);
  const store = opened.value;
  const tree = o.rowsTree ?? o.tree;
  const base = "a".repeat(40);
  const id = CardId.parse(o.card);
  const writers = [
    "Store.open",
    "insertSession",
    "putVerification",
    "recordReviewVerdict",
    "recordLanding",
    "recordPmvVerdict",
  ];
  try {
    store.insertSession({
      session_id: `sess-${o.card}`,
      name: o.sessionName ?? `engineer-${o.card}`,
      role: "engineer",
      card_id: o.card,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: 1,
    });
    store.putVerification(
      VerificationRow.parse({
        card_id: o.card,
        base_commit: base,
        tree_id: tree,
        passed: o.verifyPassed ?? true,
        verified_at: 2,
        result: {},
      }),
    );
    if (o.laterVerifyFail) {
      store.putVerification(
        VerificationRow.parse({
          card_id: o.card,
          base_commit: "c".repeat(40),
          tree_id: tree,
          passed: false,
          verified_at: 3,
          result: {},
        }),
      );
    }
    store.recordReviewVerdict({
      card_id: o.card,
      base_commit: base,
      head_tree: tree,
      round: 1,
      verdict: "PASS",
      findings: "[]",
    });
    store.recordLanding(id, o.commit);
    store.recordPmvVerdict(
      PmvVerdictInput.parse({
        card_id: o.card,
        commit_sha: o.pmvCommit ?? o.commit,
        verdict: o.pmv ?? "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: o.pmv ?? "PASS", evidence: "e" }]),
      }),
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    if (o.waive) {
      store.appendEvent("pmv.waived", {
        card: o.card,
        commit: o.pmvCommit ?? o.commit,
        criterion: 1,
        reason: "a waiver for a test",
        by: "tl",
      });
      writers.push("appendEvent");
    }
  } finally {
    store.close();
  }
  return { writers };
}

/** Copy a closed store file next to itself; the copy is what the collector reads. */
export function copyStore(from: string, to: string): void {
  copyFileSync(from, to);
}
