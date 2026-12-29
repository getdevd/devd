import { describe, expect, test } from "bun:test";
import { isRateLimited, type ReviewerError } from "../../../src/gates/review/reviewer.ts";

function error(kind: ReviewerError["kind"], detail: string): ReviewerError {
  return { kind, detail, usage: null };
}

describe("isRateLimited", () => {
  const cases: [string, ReviewerError, boolean][] = [
    [
      "the 429 status in a codex failure",
      error("process-failed", "exceeded retry limit, last status: 429 Too Many Requests"),
      true,
    ],
    ["a bare 429", error("process-failed", "429"), true],
    ["429 before a full stop", error("process-failed", "error 429."), true],
    ["Too Many Requests", error("process-failed", "Too Many Requests"), true],
    ["too many requests in lower case", error("process-failed", "too many requests"), true],
    ["a cut-off phrase", error("process-failed", "status: 429 Too Many"), true],
    ["a timeout", error("timed-out", "no answer in 900000 ms"), false],
    ["no-message with a 429 in the detail", error("no-message", "last status: 429"), false],
    ["no-message with the phrase", error("no-message", "Too Many Requests"), false],
    ["4290", error("process-failed", "status: 4290"), false],
    ["1429", error("process-failed", "status: 1429"), false],
    ["a detail with no such text", error("process-failed", "exit code 1"), false],
  ];
  for (const [name, input, expected] of cases) {
    test(`${expected ? "true" : "false"} for ${name}`, () => {
      expect(isRateLimited(input)).toBe(expected);
    });
  }
});
