/** A caller's shorter limit for one review call reaches the reviewer's child process. */
import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { codexReviewerWith, type StartProcess } from "../../../src/gates/review/codex.ts";
import type { ReviewerFactory, ReviewOptions } from "../../../src/gates/review/reviewer.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";

/** The reviewers' own limit of one call. */
const OWN_LIMIT_MS = 15 * 60_000;
/** A limit shorter than the reviewers' own. */
const SHORT_MS = 175_000;
/** A limit longer than the reviewers' own. */
const LONG_MS = 20 * 60_000;

/** The limit each call gave its child, and the replies, when every child times out. */
async function limits(make: (start: StartProcess) => ReviewerFactory) {
  const seen: (number | undefined)[] = [];
  const clock = new FakeClock();
  const reviewer = make(async (req) => {
    seen.push(req.timeoutMs);
    return ok({
      pid: 1,
      exitCode: null,
      signal: null,
      timedOut: true,
      stdout: "",
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
  const calls: (ReviewOptions | undefined)[] = [
    undefined,
    { timeoutMs: SHORT_MS },
    { timeoutMs: LONG_MS },
  ];
  const replies = [];
  for (const options of calls) replies.push(await reviewer.review("prompt", options));
  return { seen, replies };
}

const REVIEWERS: [string, (start: StartProcess) => ReviewerFactory][] = [
  ["codex", (start) => codexReviewerWith(start)],
  ["claude", (start) => claudeReviewerWith(start)],
];

describe("a review call's limit", () => {
  for (const [name, make] of REVIEWERS)
    test(`the ${name} reviewer gives its child the smaller of timeoutMs and its own limit`, async () => {
      const { seen, replies } = await limits(make);
      expect(seen).toEqual([OWN_LIMIT_MS, SHORT_MS, OWN_LIMIT_MS]);
      const second = replies[1];
      expect(second?.ok).toBe(false);
      if (second !== undefined && !second.ok) {
        expect(second.error.kind).toBe("timed-out");
        expect(second.error.detail).toBe(`no answer in ${SHORT_MS} ms`);
      }
    });
});
