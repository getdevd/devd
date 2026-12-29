/** A usage limit keeps its text in the failure of a Claude one-shot call and of the evidence reviewer. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { FakeProc } from "../../helpers/fake-proc.ts";
import { tempDir } from "../../helpers/tmp.ts";

const LIMIT = "You've hit your limit ∙ resets 3pm (UTC)";
const limitJson = (text: string) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: true, result: text });
const run = (over: Partial<RunOutput>) =>
  ok<RunOutput>({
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

describe("the one-shot call of the Claude runner", () => {
  const req = {
    prompt: "p",
    schema: z.object({ a: z.number() }),
    cwd: "/work",
    // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
    timeoutMs: 9_000,
  };
  const once = (reply: Partial<RunOutput>) => {
    const clock = new FakeClock(1);
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100 });
    return createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(tempDir(), "locks"),
      procDir: proc.dir,
      model: "claude-opus-5-5",
      env: { HOME: tempDir() },
      exec: async (_r, deps) => {
        deps.onSpawn?.(100);
        return run(reply);
      },
    }).once(req);
  };
  const detail = (res: Awaited<ReturnType<typeof once>>) =>
    !res.ok && res.error.kind === "once-failed" ? res.error.detail : "";

  test("names the limit result on stdout of a failed exit with empty stderr", async () => {
    const res = await once({ exitCode: 1, stdout: limitJson(LIMIT) });
    expect(detail(res)).toBe(`process failed: the call reported an error: ${LIMIT}`);
  });

  test("names an error result of exit 0 the same way, cut to 300 characters", async () => {
    const res = await once({ exitCode: 0, stdout: limitJson("x".repeat(400)) });
    expect(detail(res)).toBe(`process failed: the call reported an error: ${"x".repeat(300)}`);
  });

  test("keeps the stderr of a failed exit that printed no result", async () => {
    const res = await once({ exitCode: 1, stderr: "boom\n", stdout: "" });
    expect(detail(res)).toBe("process failed: boom");
  });
});

describe("the evidence reviewer", () => {
  const evidence = { url: "http://127.0.0.1:1/x", discovered: () => false };
  const call = async (stdout: string) => {
    const clock = new FakeClock(1);
    const reviewer = claudeReviewerWith(async () => run({ stdout }))({
      clock,
      logger: new MemoryLogger(clock),
      model: "latest",
      tool: "claude",
    });
    return reviewer.review("p", { checkout: tempDir(), evidence });
  };

  test("returns the limit text when a limit result stops the call before the tools connect", async () => {
    const res = await call(limitJson(LIMIT));
    expect(!res.ok && res.error.detail).toBe(LIMIT);
  });

  test("keeps the discovery error for a good answer with no discovery", async () => {
    const good = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
    });
    const res = await call(good);
    expect(!res.ok && res.error.detail).toContain("evidence tools were not connected");
  });
});
