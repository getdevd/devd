import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../../src/core/clock.ts";
import { Config, type ReviewerSlot } from "../../../../src/core/config.ts";
import { MemoryLogger } from "../../../../src/core/log.ts";
import { err, ok, type Result } from "../../../../src/core/result.ts";
import type {
  Reviewer,
  ReviewerError,
  ReviewerFactory,
  ReviewerReply,
} from "../../../../src/gates/review/reviewer.ts";

/** The code under test, loaded in the test so a base without it fails by assertion. */
async function load() {
  const fallback = await import("../../../../src/gates/review/fallback.ts").catch(() => null);
  const config = await import("../../../../src/core/config.ts");
  expect(fallback?.fallbackReviewer).toBeDefined();
  expect(config.reviewersOf).toBeDefined();
  if (fallback === null) throw new Error("fallback module missing");
  return { ...fallback, reviewersOf: config.reviewersOf };
}

const reply = (message: string): ReviewerReply => ({ message, usage: null });
const quota: ReviewerError = {
  kind: "process-failed",
  detail: "429 Too Many Requests",
  usage: null,
};
const missing: ReviewerError = {
  kind: "process-failed",
  detail: "could not start codex: not found",
  usage: null,
};

/** A factory whose reviewers answer from `script` by `tool:model`, and count their calls. */
function factoryOf(script: Record<string, Result<ReviewerReply, ReviewerError>>) {
  const calls: string[] = [];
  const make: ReviewerFactory = (deps): Reviewer => ({
    model: deps.model,
    readsCheckout: false,
    review: async () => {
      const name = `${deps.tool}:${deps.model}`;
      calls.push(name);
      return script[name] ?? ok(reply(name));
    },
  });
  return { make, calls };
}

const deps = () => ({ clock: new FakeClock(0), logger: new MemoryLogger(new FakeClock(0)) });

describe("per-kind reviewer lists", () => {
  test("a kind with its own list uses it and a kind with none uses default", async () => {
    const { reviewersOf } = await load();
    const config = Config.parse({
      reviewers: {
        code: [{ tool: "codex", model: "c1" }],
        spec: [{ tool: "claude", model: "s1" }],
        default: [{ tool: "claude", model: "d1" }, { tool: "codex" }],
      },
    });
    expect(reviewersOf(config, "code")[0]).toEqual({ tool: "codex", model: "c1" });
    expect(reviewersOf(config, "spec")[0]).toEqual({ tool: "claude", model: "s1" });
    expect(reviewersOf(config, "pmv")[0]).toEqual({ tool: "claude", model: "d1" });
    expect(reviewersOf(config, "pmv")).toHaveLength(2);
  });

  test("the old keys make one default reviewer, and reviewers wins over them", async () => {
    const { reviewersOf } = await load();
    const old = Config.parse({ review_tool: "codex", review_model: "m" });
    expect(reviewersOf(old, "code")).toEqual([
      { tool: "codex", model: "m" },
      { tool: "claude", model: null },
    ]);
    const both = Config.parse({
      review_tool: "codex",
      review_model: "m",
      reviewers: { default: [{ tool: "claude", model: "x" }] },
    });
    expect(reviewersOf(both, "spec")).toEqual([
      { tool: "claude", model: "x" },
      { tool: "codex", model: null },
    ]);
  });
});

describe("withFallback", () => {
  const slots: readonly ReviewerSlot[] = [
    { tool: "codex", model: "a" },
    { tool: "claude", model: "b" },
  ];

  test("a quota stop runs the second reviewer, once per kind", async () => {
    const { fallbackReviewer } = await load();
    for (const kind of ["code", "spec", "pmv"]) {
      const { make, calls } = factoryOf({ "codex:a": err(quota) });
      const d = deps();
      const res = await fallbackReviewer(kind, slots, make, d).review("p");
      expect(res.ok && res.value.message).toBe("claude:b");
      expect(calls).toEqual(["codex:a", "claude:b"]);
    }
  });

  test("a once-style failure of the first runs the second", async () => {
    const { withFallback } = await load();
    const d = deps();
    const seen: string[] = [];
    const res = await withFallback("pmv", slots, d.logger, async (slot) => {
      seen.push(slot.tool);
      return slot.tool === "codex"
        ? err({ kind: "once-failed", detail: "429 Too Many Requests" })
        : ok("answer");
    });
    expect(res.ok && res.value.by.model).toBe("b");
    expect(res.ok && res.value.value).toBe("answer");
    expect(seen).toEqual(["codex", "claude"]);
  });

  test("a claude one-shot spawn failure on the pmv path runs the second", async () => {
    const { withFallback } = await load();
    const d = deps();
    const res = await withFallback("pmv", slots, d.logger, async (slot) =>
      slot.tool === "codex"
        ? err({ kind: "once-failed", detail: "process failed: could not start claude: ENOENT" })
        : ok("answer"),
    );
    expect(res.ok && res.value.value).toBe("answer");
    expect(d.logger.lines.filter((l) => l.kind === "review_answered")).toHaveLength(1);
  });

  test("a failure that only mentions a start error is not a missing tool", async () => {
    const { withFallback } = await load();
    const seen: string[] = [];
    const res = await withFallback("pmv", slots, deps().logger, async (slot) => {
      seen.push(slot.tool);
      return err({ kind: "once-failed", detail: "process failed: server could not start x" });
    });
    expect(res.ok).toBe(false);
    expect(seen).toEqual(["codex"]);
  });

  test("a list of one returns the reviewer's own error and model", async () => {
    const { fallbackReviewer } = await load();
    const { make } = factoryOf({ "codex:a": err(quota) });
    const one = fallbackReviewer("code", slots.slice(0, 1), make, deps());
    const res = await one.review("p");
    expect(res).toEqual(err(quota));
  });

  test("a missing tool runs the second reviewer", async () => {
    const { fallbackReviewer } = await load();
    const { make, calls } = factoryOf({ "codex:a": err(missing) });
    const res = await fallbackReviewer("spec", slots, make, deps()).review("p");
    expect(res.ok && res.value.message).toBe("claude:b");
    expect(calls).toEqual(["codex:a", "claude:b"]);
  });

  test("a FAIL verdict or another error never calls the second", async () => {
    const { fallbackReviewer } = await load();
    const fail = factoryOf({ "codex:a": ok(reply("VERDICT: FAIL")) });
    const first = await fallbackReviewer("code", slots, fail.make, deps()).review("p");
    expect(first.ok && first.value.message).toBe("VERDICT: FAIL");
    expect(fail.calls).toEqual(["codex:a"]);
    const other: ReviewerError = { kind: "timed-out", detail: "429 later", usage: null };
    const broke = factoryOf({ "codex:a": err(other) });
    const second = await fallbackReviewer("code", slots, broke.make, deps()).review("p");
    expect(second.ok).toBe(false);
    expect(broke.calls).toEqual(["codex:a"]);
  });

  test("every reviewer skipped is one error naming each and its reason", async () => {
    const { fallbackReviewer } = await load();
    const { make } = factoryOf({ "codex:a": err(missing), "claude:b": err(quota) });
    const res = await fallbackReviewer("code", slots, make, deps()).review("p");
    expect(res.ok).toBe(false);
    const detail = res.ok ? "" : res.error.detail;
    expect(detail).toContain("codex:a (missing-tool)");
    expect(detail).toContain("claude:b (rate-limited)");
  });

  test("the result names the answerer and the log holds one fallback event", async () => {
    const { fallbackReviewer } = await load();
    const { make } = factoryOf({ "codex:a": err(quota) });
    const d = deps();
    const res = await fallbackReviewer("spec", slots, make, d).review("p");
    expect(res.ok && res.value.by?.model).toBe("b");
    const events = d.logger.lines.filter((l) => l.kind === "review_fallback");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      review: "spec",
      skipped: "codex:a",
      reason: "rate-limited",
    });
  });
});

describe("callers", () => {
  test("no file of src/cli calls a reviewer factory of src/gates/review", async () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts")) files.push(path);
      }
    };
    walk(join(import.meta.dir, "../../../../src/cli"));
    const call = /\b(codexReviewer|claudeReviewer)\s*\(|\bdeps\.(reviewer|judge)\s*\(/;
    expect(files.filter((f) => call.test(readFileSync(f, "utf8")))).toEqual([]);
  });
});
