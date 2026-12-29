import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import { describeReviewerError } from "../../../src/gates/review/reviewer.ts";
import { codexOnce } from "../../../src/sessions/codex/once.ts";

const TOO_LARGE =
  "Error: Input exceeds the maximum length of 1048576 characters (code: input_too_large)";

const exited = (stderr: string, stdout = ""): RunOutput => ({
  pid: 1,
  exitCode: 1,
  signal: null,
  timedOut: false,
  stdout,
  stderr,
  truncated: false,
  durationMs: 1,
});

/** The detail the reviewer gives for a codex process that ended with `out`. */
async function reviewerDetail(out: RunOutput): Promise<string> {
  const clock = new FakeClock();
  const reviewer = codexReviewerWith(async () => ok(out))({
    clock,
    logger: new MemoryLogger(clock),
    model: "latest",
    tool: "codex",
  });
  const res = await reviewer.review("prompt");
  if (res.ok) throw new Error("the review did not fail");
  expect(res.error.kind).toBe("process-failed");
  return describeReviewerError(res.error).replace(/^process-failed: /, "");
}

/** The detail the one-shot runner gives for a codex process that ended with `out`. */
async function onceDetail(out: RunOutput): Promise<string> {
  const clock = new FakeClock();
  const runner = codexOnce({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "latest",
    exec: async () => ok(out),
  });
  const res = await runner.once({
    prompt: "check",
    cwd: "/scratch",
    timeoutMs: 321,
    schema: z.object({ pass: z.boolean() }),
  });
  if (res.ok) throw new Error("the call did not fail");
  return res.error.kind === "once-failed" ? res.error.detail : res.error.kind;
}

const consumers: { name: string; detailOf: (out: RunOutput) => Promise<string> }[] = [
  { name: "the reviewer", detailOf: reviewerDetail },
  { name: "the one-shot runner", detailOf: onceDetail },
];

describe.each(consumers)("a codex exit 1 seen by $name", ({ detailOf }) => {
  test("holds the last non-empty stderr line", async () => {
    const detail = await detailOf(exited(`reading prompt from stdin\n${TOO_LARGE}\n\n`));
    expect(detail).toBe(`exit code 1: ${TOO_LARGE}`);
  });

  test("adds nothing when stderr is empty", async () => {
    expect(await detailOf(exited(""))).toBe("exit code 1");
    expect(await detailOf(exited("\n  \n"))).toBe("exit code 1");
  });

  test("cuts a long stderr line to 300 characters", async () => {
    const detail = await detailOf(exited(`${"e".repeat(400)}\n`));
    expect(detail).toBe(`exit code 1: ${"e".repeat(300)}`);
  });

  test("keeps the failure the JSON events describe first", async () => {
    const events = JSON.stringify({ type: "error", message: "stream disconnected" });
    const detail = await detailOf(exited(`${TOO_LARGE}\n`, events));
    expect(detail).toBe(`stream disconnected: ${TOO_LARGE}`);
  });
});
