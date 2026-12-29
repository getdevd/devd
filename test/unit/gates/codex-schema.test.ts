import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";

test("schema reaches codex in its disposable directory and final JSON becomes structured", async () => {
  const schema = { type: "object", properties: { arbitrary: { type: "string" } } };
  let dir = "";
  const clock = new FakeClock();
  const reviewer = codexReviewerWith(async (req) => {
    dir = req.cwd ?? "";
    const args = req.args ?? [];
    const index = args.indexOf("--output-schema");
    expect(index).toBeGreaterThan(-1);
    const path = args[index + 1] ?? "";
    expect(path.startsWith(`${dir}/`)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(schema);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: '{"arbitrary":"yes"}' },
      }),
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
  const reply = await reviewer.review("prompt", { schema });
  expect(reply.ok && reply.value.structured).toEqual({ arbitrary: "yes" });
  expect(existsSync(dir)).toBe(false);
});

test("malformed final JSON is rejected; process errors retain usage and clean up", async () => {
  const clock = new FakeClock();
  let dir = "";
  let exitCode = 0;
  const reviewer = codexReviewerWith(async (req) => {
    dir = req.cwd ?? "";
    return ok({
      pid: 1,
      exitCode,
      signal: null,
      timedOut: false,
      stdout: [
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "not JSON" },
        }),
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3 },
        }),
      ].join("\n"),
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
  const result = await reviewer.review("prompt", { schema: { type: "object" } });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.detail).toContain("invalid structured JSON");
    expect(result.error.usage?.output_tokens).toBe(3);
  }
  expect(existsSync(dir)).toBe(false);
  exitCode = 1;
  const failure = await reviewer.review("prompt", { schema: { type: "object" } });
  expect(failure.ok).toBe(false);
  if (!failure.ok) expect(failure.error.usage?.output_tokens).toBe(3);
  expect(existsSync(dir)).toBe(false);
});

test("domain validation identifies invalid structured fields", async () => {
  const { specReviewError } = await import("../../../src/cli/review-spec-slow.ts");
  expect(specReviewError({ review_text: 1, untagged_slow_criteria: ["bad"] })).toContain(
    "review_text",
  );
  expect(specReviewError({ review_text: 1, untagged_slow_criteria: ["bad"] })).toContain(
    "untagged_slow_criteria",
  );
});

test("without a schema, a JSON message stays unchanged and unstructured", async () => {
  const clock = new FakeClock();
  const reviewer = codexReviewerWith(async (req) => {
    expect(req.args).not.toContain("--output-schema");
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: '{"answer":42}' },
      }),
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
  const result = await reviewer.review("prompt");
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.value.message).toBe('{"answer":42}');
    expect(result.value.structured).toBeUndefined();
  }
});

test("the codex --output-schema file holds the code review schema", async () => {
  const mod = await import("../../../src/gates/review/verdict.ts").catch(() => null);
  expect(mod?.VERDICT_SCHEMA).toBeDefined();
  const VERDICT_SCHEMA = mod?.VERDICT_SCHEMA ?? {};
  const clock = new FakeClock();
  let written: unknown;
  const reviewer = codexReviewerWith(async (req) => {
    const args = req.args ?? [];
    written = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1] ?? "", "utf8"));
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: '{"findings":[]}' },
      }),
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
  await reviewer.review("prompt", { schema: VERDICT_SCHEMA });
  expect(written).toEqual(VERDICT_SCHEMA);
});

test("the codex --output-schema file holds the judge schema", async () => {
  const mod = await import("../../../src/ship/quality-judge.ts").catch(() => null);
  expect(mod?.JUDGE_SCHEMA).toBeDefined();
  const JUDGE_SCHEMA = mod?.JUDGE_SCHEMA ?? {};
  const clock = new FakeClock();
  let written: unknown;
  const reviewer = codexReviewerWith(async (req) => {
    const args = req.args ?? [];
    written = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1] ?? "", "utf8"));
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: '{"findings":[]}' },
      }),
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
  await reviewer.review("prompt", { schema: JUDGE_SCHEMA });
  expect(written).toEqual(JUDGE_SCHEMA);
});
