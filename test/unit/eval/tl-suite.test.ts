import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { TlOptions } from "../../../src/eval/tl.ts";
import { TlCase } from "../../../src/eval/tl-case.ts";
import { TlSuiteReport } from "../../../src/eval/tl-report.ts";
import { runTlSuite } from "../../../src/eval/tl-suite.ts";
import { testGuard } from "../../helpers/eval-guard.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("paired runner retains errors, role overrides, intermediate reports and missing usage", async () => {
  const root = tempDir();
  const cases = join(root, "cases");
  mkdirSync(cases);
  const c = TlCase.parse(
    JSON.parse(
      readFileSync(
        new URL("../../../evals/tl/cases/answer-from-approved-scope.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  writeFileSync(join(cases, "case.json"), JSON.stringify(c));
  const baseline = join(root, "base.md"),
    candidate = join(root, "candidate.md");
  writeFileSync(baseline, "baseline role");
  writeFileSync(candidate, "candidate role");
  const out = join(root, "report");
  const clock = new FakeClock();
  const observed: string[] = [],
    savedCounts: number[] = [];
  const startAgent: TlOptions["startAgent"] = async (request) => {
    const report = TlSuiteReport.parse(JSON.parse(readFileSync(join(out, "report.json"), "utf8")));
    expect(report.complete).toBe(false);
    savedCounts.push(report.trials.length);
    const args = request.args ?? [];
    const role = args[args.indexOf("--system-prompt") + 1] ?? "";
    observed.push(role);
    clock.advance(10);
    expect(request.env?.ANTHROPIC_API_KEY).toBeUndefined();
    // A runtime error with a result record: a call that ends with no result is charged the
    // whole budget, and the run would stop.
    if (observed.length === 3)
      return ok({
        pid: 123,
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0 }),
        stderr: "planted runtime error",
        truncated: false,
        durationMs: 10,
      });
    const configFile = args[args.indexOf("--mcp-config") + 1] ?? "";
    const config = z
      .object({ mcpServers: z.object({ eval: z.object({ args: z.array(z.string()) }) }) })
      .parse(JSON.parse(readFileSync(configFile, "utf8")));
    const log = config.mcpServers.eval.args.at(-1) ?? "";
    writeFileSync(log, `${c.reference.map((e) => JSON.stringify(e)).join("\n")}\n`);
    const stdout = [
      {
        type: "system",
        subtype: "init",
        claude_code_version: "test",
        tools: ["mcp__eval__devd", "mcp__eval__read_reference"],
      },
      {
        type: "result",
        is_error: false,
        total_cost_usd: 0,
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4,
        },
        modelUsage: { test: {} },
      },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    return ok({
      pid: 123,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 10,
    });
  };
  const report = await runTlSuite({
    cases,
    trials: 3,
    baselineRole: baseline,
    candidateRole: candidate,
    model: "test",
    out,
    startAgent,
    toolCommand: "unused",
    toolArgs: [],
    clock,
    env: { ANTHROPIC_API_KEY: "planted-test-value" },
    guard: testGuard(clock),
  });
  expect(observed).toEqual([
    "baseline role",
    "candidate role",
    "candidate role",
    "baseline role",
    "baseline role",
    "candidate role",
  ]);
  expect(savedCounts).toEqual([0, 1, 2, 3, 4, 5]);
  expect(report.complete).toBe(true);
  expect(report.trials).toHaveLength(6);
  expect(report.summaries.find((s) => s.variant === "candidate")).toMatchObject({
    attempts: 3,
    passed: 2,
    errors: 1,
    duration_ms: 30,
    tokens: { input_tokens: { known: 2, missing_attempts: 1, total: null, per_pass: null } },
  });
  expect(report.delta?.tokens.input_tokens).toBeNull();
  expect(report.delta?.trials_passed).toBe(-1);
  expect(report.cases[0]?.changed).toBe(false);
  expect(readdirSync(out).filter((p) => p.startsWith(c.name))).toHaveLength(6);
  expect(TlSuiteReport.parse(JSON.parse(readFileSync(join(out, "report.json"), "utf8")))).toEqual(
    report,
  );
});
