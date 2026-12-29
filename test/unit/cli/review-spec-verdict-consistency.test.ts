import { expect, test } from "bun:test";
import { specReviewVerdict } from "../../../src/cli/review-spec-slow.ts";

test("a structured verdict cannot contradict the reviewer's explicit verdict", () => {
  const reply = (verdict: string, review_text: string) => ({
    verdict,
    review_text,
    untagged_slow_criteria: [],
    real_run_criteria: [],
    long_wait_criteria: [],
  });
  expect(specReviewVerdict(reply("PASS", "VERDICT: FAIL\n- [low] finding"))).toBeNull();
  expect(specReviewVerdict(reply("FAIL", "VERDICT: PASS\nLooks good"))).toBeNull();
  expect(specReviewVerdict(reply("PASS", "VERDICT: PASS\nLooks good"))).toBe("PASS");
  expect(specReviewVerdict(reply("FAIL", "VERDICT: FAIL\n- finding"))).toBe("FAIL");
});
