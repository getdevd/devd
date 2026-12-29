import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import type { StartProcess } from "../../../src/gates/review/codex.ts";
import { isRateLimited } from "../../../src/gates/review/reviewer.ts";

type Fake = Awaited<ReturnType<StartProcess>>;

function out(over: Partial<RunOutput>): Fake {
  return ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 0,
    ...over,
  });
}

/** Reviews once through a fake start; returns the reply, the requests and whether each cwd existed. */
async function callWith(result: Fake, model = "claude-opus-5-5", calls = 1) {
  const claude = await import("../../../src/sessions/claude/reviewer.ts").catch(() => null);
  expect(claude?.claudeReviewerWith).toBeDefined();
  const seen: RunRequest[] = [];
  const existedDuring: boolean[] = [];
  const start = async (req: RunRequest) => {
    seen.push(req);
    existedDuring.push(existsSync(req.cwd ?? ""));
    return result;
  };
  const clock = new FakeClock();
  const reviewer = claude?.claudeReviewerWith(start)?.({
    clock,
    logger: new MemoryLogger(clock),
    model,
    tool: "claude",
  });
  const replies = [];
  for (let i = 0; i < calls; i++)
    replies.push(await reviewer?.review(i === 0 ? "the prompt" : "p"));
  return { seen, replies, reply: replies[0], existedDuring };
}

const GOOD = JSON.stringify({
  type: "result",
  is_error: false,
  result: "VERDICT: PASS",
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
});
const HEAD = [
  "--print",
  "--output-format",
  "json",
  "--no-session-persistence",
  "--tools",
  "",
  "--disable-slash-commands",
  "--strict-mcp-config",
];

describe("claudeReviewerWith", () => {
  test("starts claude once with the prompt on stdin in a temporary directory", async () => {
    const { seen, existedDuring } = await callWith(out({ stdout: GOOD }));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.cmd).toBe("claude");
    expect(seen[0]?.stdin).toBe("the prompt");
    expect(seen[0]?.args).toEqual([...HEAD, "--model", "claude-opus-5-5"]);
    expect(seen[0]?.cwd).toContain("/.devd/tmp/review/");
    expect(existedDuring).toEqual([true]);
    expect(existsSync(seen[0]?.cwd ?? "")).toBe(false);
  });

  test("model latest passes no --model", async () => {
    const { seen } = await callWith(out({ stdout: GOOD }), "latest");
    expect(seen[0]?.args).toEqual(HEAD);
  });

  test("an ok reply holds the result and the usage", async () => {
    const { reply } = await callWith(out({ stdout: GOOD }));
    expect(reply).toEqual(
      ok({
        message: "VERDICT: PASS",
        usage: {
          input_tokens: 10,
          cache_read_tokens: 3,
          cache_creation_tokens: 0,
          output_tokens: 5,
        },
      }),
    );
  });

  test("a rate-limited failure is process-failed with the result text", async () => {
    const stdout = '{"is_error":true,"result":"API Error: 429 Too Many Requests"}';
    const { reply } = await callWith(out({ exitCode: 1, stdout }));
    expect(reply?.ok).toBe(false);
    if (reply?.ok === false) {
      expect(reply.error.kind).toBe("process-failed");
      expect(reply.error.detail).toBe("API Error: 429 Too Many Requests");
      expect(isRateLimited(reply.error)).toBe(true);
    }
  });

  test("stdout that is not JSON gives no-message; a timeout gives timed-out", async () => {
    const bad = await callWith(out({ stdout: "not json" }));
    expect(bad.reply?.ok === false && bad.reply.error.kind).toBe("no-message");
    const slow = await callWith(out({ timedOut: true, exitCode: null }));
    expect(slow.reply?.ok === false && slow.reply.error.kind).toBe("timed-out");
  });

  test("is_error with exit 0 is process-failed; an empty or missing result is no-message", async () => {
    const flagged = await callWith(out({ stdout: '{"is_error":true,"result":"x"}' }));
    expect(flagged.reply?.ok === false && flagged.reply.error).toMatchObject({
      kind: "process-failed",
      detail: "x",
    });
    for (const stdout of ['{"is_error":false,"result":""}', '{"is_error":false}']) {
      const r = await callWith(out({ stdout }));
      expect(r.reply?.ok === false && r.reply.error.kind).toBe("no-message");
    }
  });

  test("a bad usage block gives usage null", async () => {
    const stdout = '{"is_error":false,"result":"VERDICT: PASS","usage":"bad"}';
    const { reply } = await callWith(out({ stdout }));
    expect(reply).toEqual(ok({ message: "VERDICT: PASS", usage: null }));
  });

  test("a usage block without input or output tokens gives usage null", async () => {
    for (const usage of [{ output_tokens: 5 }, { input_tokens: 10 }, {}]) {
      const stdout = JSON.stringify({ is_error: false, result: "VERDICT: PASS", usage });
      const { reply } = await callWith(out({ stdout }));
      expect(reply).toEqual(ok({ message: "VERDICT: PASS", usage: null }));
    }
  });

  test("a failed start is process-failed", async () => {
    const { reply } = await callWith(
      err({ kind: "spawn-failed", executable: "claude", detail: "no claude" }),
    );
    expect(reply?.ok === false && reply.error.kind).toBe("process-failed");
  });

  test("two calls use two directories, each removed after its call", async () => {
    const { seen, existedDuring } = await callWith(out({ stdout: GOOD }), "latest", 2);
    expect(seen[0]?.cwd).not.toBe(seen[1]?.cwd);
    expect(existedDuring).toEqual([true, true]);
    for (const req of seen) expect(existsSync(req.cwd ?? "")).toBe(false);
  });

  test("the directory is removed on every failure path", async () => {
    const results: Fake[] = [
      out({ timedOut: true }),
      err({ kind: "spawn-failed", executable: "claude", detail: "no claude" }),
      out({ stdout: "not json" }),
      out({ stdout: '{"is_error":true,"result":"x"}' }),
    ];
    for (const r of results) {
      const { seen } = await callWith(r);
      expect(existsSync(seen[0]?.cwd ?? "")).toBe(false);
    }
  });
});
