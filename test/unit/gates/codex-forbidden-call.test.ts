import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunDeps, RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
// A namespace import loads on a commit without the group seam, so the test fails by assertion there.
import * as codex from "../../../src/gates/review/codex.ts";

const PGID = 4000;
const SENTINEL = 4242;
const nl = (o: unknown) => `${JSON.stringify(o)}\n`;

const FORBIDDEN = nl({ type: "error", message: "unsupported call: exec" });
const FORBIDDEN_FAILED = nl({ type: "turn.failed", error: { message: "unsupported call: exec" } });
const VALID = `{"findings": []}`;
const message = (text: string) =>
  nl({ type: "item.completed", item: { type: "agent_message", text } });
const DONE = nl({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });

type Rig = ReturnType<typeof rig>;

/**
 * A fake reviewer process and process group. `dieOn` is the signal that empties the group;
 * SIGKILL always does. `leaderExits` ends the process at once, leaving the group alive.
 */
function rig(opts: { dieOn?: "SIGTERM" | "SIGKILL"; leaderExits?: boolean } = {}) {
  const clock = new FakeClock();
  const calls: { pgid: number; signal: string; at: number }[] = [];
  let gone = false;
  let exit: () => void = () => {};
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  let sink: RunDeps | null = null;
  const stdout: string[] = [];
  const start = (_req: RunRequest, deps: RunDeps): Promise<Result<RunOutput, RunError>> => {
    sink = deps;
    deps.onSpawn?.(PGID);
    const out = (): Result<RunOutput, RunError> =>
      ok({
        pid: PGID,
        exitCode: gone ? null : 0,
        signal: gone ? "SIGTERM" : null,
        timedOut: false,
        stdout: stdout.join(""),
        stderr: "",
        truncated: false,
        durationMs: 0,
      });
    return opts.leaderExits ? Promise.resolve().then(out) : exited.then(out);
  };
  const groups: codex.GroupOps = {
    signal(pgid, signal) {
      calls.push({ pgid, signal, at: clock.now() });
      if (signal === "SIGKILL" || signal === (opts.dieOn ?? "SIGTERM")) {
        gone = true;
        exit();
      }
    },
    alive: () => !gone,
  };
  const logger = new MemoryLogger(clock);
  expect(codex.codexReviewerWith).toBeDefined();
  const reviewer = codex.codexReviewerWith(
    start,
    groups,
  )({ clock, logger, model: "latest", tool: "codex" });
  return {
    clock,
    calls,
    logger,
    review: () => reviewer.review("the prompt"),
    emit(chunk: string) {
      stdout.push(chunk);
      sink?.onStdout?.(chunk);
    },
    signals: () => calls.map((c) => c.signal),
  };
}

/** Starts a review that emits `chunks` at once. */
function run(r: Rig, ...chunks: string[]) {
  const pending = r.review();
  for (const c of chunks) r.emit(c);
  return pending;
}

/**
 * Like `run`, for a stream that holds a forbidden call: it asserts the group got SIGTERM
 * before it waits for the call to end, so a tree that never stops the group fails here
 * by assertion instead of waiting for a process that never ends.
 */
function stopped(r: Rig, ...chunks: string[]) {
  const pending = run(r, ...chunks);
  expect(r.signals()[0]).toBe("SIGTERM");
  return pending;
}

describe("a forbidden tool call stops the reviewer's own group", () => {
  test("SIGTERM at receipt, SIGKILL at 10 s when the group ignores it; no verdict", async () => {
    const r = rig({ dieOn: "SIGKILL" });
    const pending = run(r, FORBIDDEN);
    expect(r.calls).toEqual([{ pgid: PGID, signal: "SIGTERM", at: 0 }]);
    r.clock.advance(9_999);
    expect(r.signals()).toEqual(["SIGTERM"]);
    r.clock.advance(1);
    expect(r.calls.at(-1)).toEqual({ pgid: PGID, signal: "SIGKILL", at: 10_000 });
    const res = await pending;
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("process-failed");
    expect(res.error.forbidden).toEqual({
      reason: "forbidden tool call",
      event_type: "error",
      tool: "exec",
    });
    expect(res.error.detail).toBe("forbidden tool call: error event, tool exec");
  });

  test("a group that ends on SIGTERM is not killed later", async () => {
    const r = rig({ dieOn: "SIGTERM" });
    const res = await stopped(r, FORBIDDEN);
    expect(res.ok).toBe(false);
    r.clock.advance(60_000);
    expect(r.signals()).toEqual(["SIGTERM"]);
  });

  test("the leader exits first and a descendant ignores SIGTERM: killed at the 10 s deadline", async () => {
    const r = rig({ dieOn: "SIGKILL", leaderExits: true });
    const res = await stopped(r, FORBIDDEN);
    expect(r.calls).toEqual([
      { pgid: PGID, signal: "SIGTERM", at: 0 },
      { pgid: PGID, signal: "SIGKILL", at: 10_000 },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.forbidden?.event_type).toBe("error");
  });

  test("only the reviewer's group is signalled, never another process", async () => {
    const r = rig({ dieOn: "SIGKILL", leaderExits: true });
    await stopped(r, FORBIDDEN);
    expect(r.calls.every((c) => c.pgid === PGID)).toBe(true);
    expect(r.calls.some((c) => c.pgid === SENTINEL || c.pgid <= 1)).toBe(false);
  });

  test("a turn.failed event with the prefix stops it like an error event", async () => {
    const r = rig();
    const res = await stopped(r, FORBIDDEN_FAILED);
    expect(r.signals()).toEqual(["SIGTERM"]);
    expect(res.ok === false && res.error.forbidden?.event_type).toBe("turn.failed");
  });

  test("the failure record and the log hold no text of the message", async () => {
    const r = rig();
    const secret = nl({ type: "error", message: "unsupported call: sk-test-123 more sk-test-123" });
    const res = await stopped(r, secret);
    expect(res.ok === false && res.error.forbidden?.tool).toBe("unknown");
    expect(JSON.stringify(res)).not.toContain("sk-test-123");
    expect(JSON.stringify(r.logger.lines)).not.toContain("sk-test-123");
  });
});

describe("events that are not a forbidden call keep their outcome", () => {
  test("an agent message that quotes the phrase, then a normal finish, is not stopped", async () => {
    const r = rig({ leaderExits: true });
    const res = await run(r, message(`${VALID} unsupported call: exec`), DONE);
    expect(r.calls).toEqual([]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.message).toContain("unsupported call: exec");
  });

  test("a message without the prefix is not stopped, and a failed exit keeps its text", async () => {
    const r = rig({ leaderExits: true });
    const res = await run(r, nl({ type: "error", message: "rate limited" }));
    expect(r.calls).toEqual([]);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.forbidden).toBeUndefined();
    expect(res.error.kind).toBe("no-message");
    expect(res.error.detail).toBe("rate limited");
  });

  test("an unknown event type is skipped, and a run with no final message fails closed", async () => {
    const r = rig({ leaderExits: true });
    const res = await run(r, nl({ type: "tool.call", message: "unsupported call: exec" }));
    expect(r.calls).toEqual([]);
    expect(res.ok === false && res.error.kind).toBe("no-message");
  });

  test("a completed result without a tool call passes through unchanged", async () => {
    const r = rig({ leaderExits: true });
    const res = await run(r, message(VALID), DONE);
    expect(res).toEqual({
      ok: true,
      value: {
        message: VALID,
        usage: {
          input_tokens: 1,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 1,
        },
      },
    });
  });
});

describe("precedence of a verdict and a forbidden call", () => {
  test("a valid verdict accepted before the forbidden event keeps its verdict; the group is stopped", async () => {
    const r = rig();
    const res = await stopped(r, message(VALID), FORBIDDEN);
    expect(r.signals()).toEqual(["SIGTERM"]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.message).toBe(VALID);
  });

  test("a forbidden event before any verdict wins, whatever follows it", async () => {
    const r = rig();
    const res = await stopped(r, FORBIDDEN, message(VALID));
    expect(res.ok).toBe(false);
  });

  test("provisional text and an invalid findings item never win", async () => {
    for (const text of ["I will check the file first", `{"findings": [{"severity": "major"}]}`]) {
      const r = rig();
      const res = await stopped(r, message(text), FORBIDDEN);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.forbidden?.tool).toBe("exec");
    }
  });
});

describe("the detector reads complete newline-ended lines", () => {
  test("an event split over two chunks stops the group after the second chunk", async () => {
    const r = rig();
    const cut = FORBIDDEN.length - 10;
    const pending = r.review();
    r.emit(FORBIDDEN.slice(0, cut));
    expect(r.calls).toEqual([]);
    r.emit(FORBIDDEN.slice(cut));
    expect(r.signals()).toEqual(["SIGTERM"]);
    expect((await pending).ok).toBe(false);
  });

  test("two events in one chunk, the forbidden one second, stop the group", async () => {
    const r = rig();
    const res = await stopped(r, message("working") + FORBIDDEN);
    expect(r.signals()).toEqual(["SIGTERM"]);
    expect(res.ok).toBe(false);
  });

  test("a forbidden event without its newline is not acted on", async () => {
    const r = rig({ leaderExits: true });
    await run(r, FORBIDDEN.trimEnd());
    expect(r.calls).toEqual([]);
  });
});
