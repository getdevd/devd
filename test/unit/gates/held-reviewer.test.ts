/** A held provider starts no process, and a call that meets a usage limit stores the hold. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { activeHold } from "../../../src/core/provider-hold.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { fallbackReviewer } from "../../../src/gates/review/fallback.ts";
import { heldOnce, heldReviewerFactory, storeHolds } from "../../../src/gates/review/held.ts";
import { isRateLimited, type ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { codexOnce } from "../../../src/sessions/codex/once.ts";
import { FakeProc } from "../../helpers/fake-proc.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T10 = Date.UTC(2026, 11, 24, 10, 0, 0);
const CLAUDE_LIMIT = "You've hit your limit ∙ resets 3pm (UTC)";
const CODEX_LIMIT =
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Dec 25th, 2026 3:05 PM.";

function world() {
  const clock = new FakeClock(T10);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const holds = storeHolds({ store: () => store, clock, hq: false, probeMinutes: 30 });
  const deps = (tool: "claude" | "codex" | "vertex") => ({
    clock,
    logger: new MemoryLogger(clock),
    model: "latest",
    tool,
  });
  return { clock, store, holds, deps };
}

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
const limitJson = (text: string) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: true, result: text });

describe("a wrapped reviewer while its tool is held", () => {
  test("returns a quota error that names the tool and the time, and calls nothing", async () => {
    const w = world();
    w.holds.note("claude", CLAUDE_LIMIT, "review");
    const inner = new FakeReviewer(() => ok({ message: "x", usage: null }));
    const reviewer = heldReviewerFactory(inner.factory(), w.holds)(w.deps("claude"));
    const res = await reviewer.review("p");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(isRateLimited(res.error)).toBe(true);
    expect(res.error.detail).toBe(
      "provider claude is held until 2026-12-24T15:00:00.000Z: usage limit reached",
    );
    expect(inner.prompts).toHaveLength(0);
  });

  test("lets withFallback move to the next reviewer", async () => {
    const w = world();
    w.holds.note("claude", CLAUDE_LIMIT, "review");
    const claude = new FakeReviewer(() => ok({ message: "claude", usage: null }));
    const codex = new FakeReviewer(() => ok({ message: "codex", usage: null }));
    const make: ReviewerFactory = (d) => (d.tool === "claude" ? claude : codex);
    const reviewer = fallbackReviewer(
      "spec",
      [
        { tool: "claude", model: "latest" },
        { tool: "codex", model: "latest" },
      ],
      heldReviewerFactory(make, w.holds),
      { clock: w.clock, logger: new MemoryLogger(w.clock) },
    );
    const res = await reviewer.review("p");
    expect(res.ok && res.value.message).toBe("codex");
    expect(claude.prompts).toHaveLength(0);
  });

  test("does not stop vertex", async () => {
    const w = world();
    w.holds.note("claude", CLAUDE_LIMIT, "review");
    const vertex = new FakeReviewer(() => ok({ message: "v", usage: null }));
    const res = await heldReviewerFactory(vertex.factory(), w.holds)(w.deps("vertex")).review("p");
    expect(res.ok).toBe(true);
  });
});

describe("a wrapped call that meets a limit", () => {
  const failing = (
    tool: "claude" | "codex" | "vertex",
    detail: string,
    kind: "process-failed" | "timed-out" = "process-failed",
  ) => {
    const w = world();
    const inner = new FakeReviewer(() => err({ kind, detail, usage: null }));
    const reviewer = heldReviewerFactory(inner.factory(), w.holds)(w.deps(tool));
    return { w, reviewer };
  };

  test("stores the Claude reset with source review", async () => {
    const { w, reviewer } = failing("claude", CLAUDE_LIMIT);
    await reviewer.review("p");
    expect(w.store.eventsOfKind("provider.held")).toHaveLength(1);
    expect(activeHold(w.store, "claude", T10)).toMatchObject({
      until: Date.UTC(2026, 11, 24, 15, 0, 0),
      source: "review",
    });
  });

  test("stores the full date of the Codex text for codex", async () => {
    const { w, reviewer } = failing("codex", CODEX_LIMIT);
    await reviewer.review("p");
    const hold = activeHold(w.store, "codex", T10);
    expect(hold?.until).toBe(new Date(2026, 11, 25, 15, 5).getTime());
    expect(hold?.text.startsWith("You've hit your usage limit")).toBe(true);
  });

  test("stores nothing for a timeout, or a 429 from vertex", async () => {
    const t = failing("claude", "no answer in 5 ms", "timed-out");
    await t.reviewer.review("p");
    const v = failing("vertex", "429 Too Many Requests");
    await v.reviewer.review("p");
    expect(t.w.store.eventsOfKind("provider.held")).toHaveLength(0);
    expect(v.w.store.eventsOfKind("provider.held")).toHaveLength(0);
  });

  test("stores an unknown reset for `Claude usage limit reached` in json and stream-json", async () => {
    for (const checkout of [undefined, tempDir()]) {
      const w = world();
      const stdout =
        checkout === undefined
          ? limitJson("Claude usage limit reached")
          : `${JSON.stringify({ type: "system", subtype: "init" })}\n${limitJson("Claude usage limit reached")}\n`;
      const factory = claudeReviewerWith(async () => run({ exitCode: 1, stdout }));
      const reviewer = heldReviewerFactory(factory, w.holds)(w.deps("claude"));
      const res = await reviewer.review("p", checkout === undefined ? {} : { checkout });
      expect(res.ok).toBe(false);
      expect(activeHold(w.store, "claude", T10)).toMatchObject({ until: null, source: "review" });
    }
  });
});

describe("the evidence reviewer", () => {
  const evidence = { url: "http://127.0.0.1:1/x", discovered: () => false };
  const call = async (stdout: string) => {
    const w = world();
    const factory = claudeReviewerWith(async () => run({ stdout }));
    const reviewer = heldReviewerFactory(factory, w.holds)(w.deps("claude"));
    const res = await reviewer.review("p", { checkout: tempDir(), evidence });
    return { w, res };
  };

  test("returns the limit text and stores a hold when a limit result stops the call", async () => {
    const { w, res } = await call(limitJson(CLAUDE_LIMIT));
    expect(!res.ok && res.error.detail).toBe(CLAUDE_LIMIT);
    expect(activeHold(w.store, "claude", T10)?.until).toBe(Date.UTC(2026, 11, 24, 15, 0, 0));
  });

  test("keeps the discovery error for a good answer with no discovery", async () => {
    const good = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
    });
    const { w, res } = await call(good);
    expect(!res.ok && res.error.detail).toContain("evidence tools were not connected");
    expect(w.store.eventsOfKind("provider.held")).toHaveLength(0);
  });
});

describe("the one-shot calls", () => {
  const Schema = z.object({ a: z.number() });
  // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
  const req = { prompt: "p", schema: Schema, cwd: "/work", timeoutMs: 9_000 };

  function claudeRunner(w: ReturnType<typeof world>, reply: Parameters<typeof run>[0]) {
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100 });
    const seen: RunRequest[] = [];
    const runner = createClaudeRunner({
      clock: w.clock,
      logger: new MemoryLogger(w.clock),
      lockDir: join(tempDir(), "locks"),
      procDir: proc.dir,
      model: "claude-opus-5-5",
      env: { HOME: tempDir() },
      exec: async (r, deps) => {
        seen.push(r);
        deps.onSpawn?.(100);
        return run(reply);
      },
    });
    return { runner: heldOnce("claude", runner, w.holds), seen };
  }

  test("onceResult reads the limit result on stdout of a failed exit with empty stderr", async () => {
    const w = world();
    const { runner } = claudeRunner(w, { exitCode: 1, stdout: limitJson(CLAUDE_LIMIT) });
    const res = await runner.once(req);
    expect(!res.ok && res.error.kind === "once-failed" && res.error.detail).toBe(
      `process failed: the call reported an error: ${CLAUDE_LIMIT}`,
    );
    expect(res.ok === false && "detail" in res.error && res.error.detail).toContain(
      "resets 3pm (UTC)",
    );
  });

  test("the claude wrapper stores the hold, then calls the inner once zero times", async () => {
    const w = world();
    const { runner, seen } = claudeRunner(w, { exitCode: 1, stdout: limitJson(CLAUDE_LIMIT) });
    await runner.once(req);
    expect(seen).toHaveLength(1);
    expect(activeHold(w.store, "claude", T10)?.source).toBe("once");
    const second = await runner.once(req);
    expect(seen).toHaveLength(1);
    expect(!second.ok && second.error.kind === "once-failed" && second.error.detail).toBe(
      "provider claude is held until 2026-12-24T15:00:00.000Z: usage limit reached",
    );
  });

  test("an error result with exit 0 gives the same detail", async () => {
    const w = world();
    const { runner } = claudeRunner(w, { exitCode: 0, stdout: limitJson("x".repeat(400)) });
    const res = await runner.once(req);
    expect(!res.ok && res.error.kind === "once-failed" && res.error.detail).toBe(
      `process failed: the call reported an error: ${"x".repeat(300)}`,
    );
  });

  test("codexOnce returns the usage-limit detail, stores the hold and then starts nothing", async () => {
    const w = world();
    let starts = 0;
    const runner = codexOnce({
      clock: w.clock,
      logger: new MemoryLogger(w.clock),
      env: {},
      model: "latest",
      holds: w.holds,
      exec: async () => {
        starts++;
        return run({ exitCode: 1, stderr: `${CODEX_LIMIT}\n` });
      },
    });
    const first = await runner.once(req);
    expect(!first.ok && first.error.kind === "once-failed" && first.error.detail).toContain(
      "usage limit",
    );
    expect(activeHold(w.store, "codex", T10)?.source).toBe("once");
    const second = await runner.once(req);
    expect(starts).toBe(1);
    expect(!second.ok && second.error.kind === "once-failed" && second.error.detail).toContain(
      "provider codex is held until",
    );
  });
});
