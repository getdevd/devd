import { z } from "zod";
import type { Store } from "../core/store.ts";
import { describeReviewerError, type Reviewer } from "../gates/review/reviewer.ts";
import { describeIssues } from "../gates/review/verdict.ts";

/** The version of the rubric below. A change to the rubric gets a new version. */
export const RUBRIC_VERSION = "1";

const Score = z.number().int().min(1).max(5);
const Reason = z.string().trim().min(1);

const Reply = z.strictObject({
  scope: Score,
  scope_reason: Reason,
  simplicity: Score,
  simplicity_reason: Reason,
  test_quality: Score,
  test_quality_reason: Reason,
});
type JudgeReply = z.infer<typeof Reply>;

/** The prompt holds the card text and the landed diff, and nothing else about the card. */
function judgePrompt(cardText: string, diff: string): string {
  return `You score a change that has landed, against the card it was made for.
Score three things from 1 (poor) to 5 (excellent), each with a short reason:
- scope: the change does what the card asks and no more. A file outside the card's files lowers the score; name each such file in the reason.
- simplicity: the change is no more complex than the card needs.
- test_quality: the tests prove the card's behaviour and fail without the change.

Answer with one JSON object and nothing else:
{"scope": <1-5>, "scope_reason": "<text>", "simplicity": <1-5>, "simplicity_reason": "<text>", "test_quality": <1-5>, "test_quality_reason": "<text>"}

=== CARD ===
${cardText}
=== DIFF ===
${diff}
=== END ===
`;
}

/** The judge reply schema sent to the provider. A hand-written twin of `Reply`; zod still checks the reply. */
export const JUDGE_SCHEMA = {
  type: "object",
  properties: {
    scope: { type: "integer", minimum: 1, maximum: 5 },
    scope_reason: { type: "string", minLength: 1 },
    simplicity: { type: "integer", minimum: 1, maximum: 5 },
    simplicity_reason: { type: "string", minLength: 1 },
    test_quality: { type: "integer", minimum: 1, maximum: 5 },
    test_quality_reason: { type: "string", minLength: 1 },
  },
  required: [
    "scope",
    "scope_reason",
    "simplicity",
    "simplicity_reason",
    "test_quality",
    "test_quality_reason",
  ],
  additionalProperties: false,
};

/** The structured reply as a score, or the reason it is not one. */
function parseJudgeReply(structured: unknown): JudgeReply | string {
  if (structured === undefined) return "the reply has no structured part";
  const parsed = Reply.safeParse(structured);
  if (parsed.success) return parsed.data;
  return `invalid reply: ${describeIssues(parsed.error)}`;
}

/**
 * Asks the reviewer to score a landed card and stores the answer. An error of any kind
 * stores null scores with the error text. This never throws.
 */
export async function judgeLanded(
  store: Store,
  reviewer: Reviewer,
  at: { readonly card: string; readonly cardText: string; readonly diff: string },
): Promise<void> {
  const nulls = {
    scope: null,
    simplicity: null,
    test_quality: null,
    scope_reason: null,
    simplicity_reason: null,
    test_quality_reason: null,
  };
  const base = { card_id: at.card, judge_model: reviewer.model, rubric_version: RUBRIC_VERSION };
  try {
    const res = await reviewer.review(judgePrompt(at.cardText, at.diff), { schema: JUDGE_SCHEMA });
    const parsed = res.ok
      ? parseJudgeReply(res.value.structured)
      : describeReviewerError(res.error);
    if (typeof parsed === "string") {
      store.recordQualityScore({ ...base, ...nulls, error: parsed });
    } else {
      store.recordQualityScore({ ...base, ...parsed, error: null });
    }
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    try {
      store.recordQualityScore({ ...base, ...nulls, error: why });
    } catch {
      // Advisory: a store that cannot take the score does not change the ship result.
    }
  }
}
