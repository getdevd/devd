/** The types the retro review shares between the tick pass, the review call and the retro step. */

/** A problem as the retro stored it. */
export type ProblemRecord = {
  readonly id: number;
  readonly measure: string;
  readonly name: string;
  readonly value: number;
  readonly threshold: number;
  readonly direction: "upper" | "lower";
  readonly window_end: string;
  readonly evidence: readonly string[];
};

/** The input of one review round of one proposal. */
export type RetroReviewInput = {
  readonly problem: ProblemRecord;
  readonly proposal: string;
  readonly type: "tactical" | "structural";
  readonly round: number;
  readonly question: string;
  readonly demand: string;
  /** The findings of the earlier rounds, oldest first. */
  readonly earlier: readonly string[];
};

/** What one review round gave back. */
export type RetroReview =
  | {
      readonly ok: true;
      readonly verdict: "PASS" | "FAIL";
      /** The answer to the question; null when the reply gave none. */
      readonly answer: "cause" | "symptom" | null;
      readonly reason: string;
      readonly findings: string;
      /** An open card that already removes this cause, when the review names one. */
      readonly existing_card: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      /** The call met a usage limit: a wait, not a failure. */
      readonly limited?: true;
    };

/** The review call of one round of one proposal. */
export type RetroReviewFn = (input: RetroReviewInput) => Promise<RetroReview>;
