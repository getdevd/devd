import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { parseVerdict } from "../../../src/gates/review/verdict.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";

const SCHEMA = { type: "object", properties: { n: { type: "array", items: { type: "integer" } } } };

async function call(stdout: string, schema?: object) {
  const seen: RunRequest[] = [];
  const clock = new FakeClock();
  const reviewer = claudeReviewerWith(async (req) => {
    seen.push(req);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 0,
    });
  })({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "claude" });
  const reply = await reviewer.review("p", schema === undefined ? undefined : { schema });
  return { seen, reply };
}

const usage = { input_tokens: 1, output_tokens: 1 };

describe("claude reviewer structured output", () => {
  test("a schema is passed as --json-schema and structured_output is returned", async () => {
    const stdout = JSON.stringify({
      result: "VERDICT: PASS",
      usage,
      structured_output: { n: [3] },
    });
    const { seen, reply } = await call(stdout, SCHEMA);
    const args = seen[0]?.args ?? [];
    expect(args[args.indexOf("--json-schema") + 1]).toBe(JSON.stringify(SCHEMA));
    expect(reply?.ok && reply.value.structured).toEqual({ n: [3] });
    expect(reply?.ok && reply.value.message).toBe("VERDICT: PASS");
  });

  test("a no-schema Claude code review keeps its actual result and findings", async () => {
    const result = JSON.stringify({
      verdict: "FAIL",
      findings: [
        {
          severity: "major",
          file: "src/sum.ts",
          line: 2,
          problem: "subtracts b",
          fix: "add b",
          criterion_ref: null,
          decided_ref: null,
          prior_ref: null,
          caused_by_fix: false,
          unrequested_edit: false,
          evidence: null,
          also: [],
        },
      ],
    });
    const { seen, reply } = await call(JSON.stringify({ result, usage }));
    expect(seen[0]?.args).not.toContain("--json-schema");
    expect(reply.ok).toBe(true);
    if (!reply.ok) throw new Error("Claude result was rejected");
    expect(reply.value.message).toBe(result);
    expect(parseVerdict(reply.value.message)).toMatchObject({
      verdict: { verdict: "FAIL", findings: [{ problem: "subtracts b" }] },
    });
  });

  test("no schema passes no --json-schema", async () => {
    const stdout = JSON.stringify({ result: "VERDICT: PASS", usage });
    const { seen } = await call(stdout);
    expect(seen[0]?.args).not.toContain("--json-schema");
  });
});
