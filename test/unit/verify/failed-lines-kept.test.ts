import { describe, expect, test } from "bun:test";
import type { RunOutput } from "../../../src/core/run.ts";

async function failureOutput(out: RunOutput): Promise<string> {
  const mod = await import("../../../src/verify/verify.ts");
  expect(typeof mod.failureOutput).toBe("function");
  return mod.failureOutput("lint", out);
}

function run(stdout: string, exitCode: number): RunOutput {
  return {
    pid: 1,
    durationMs: 0,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
  };
}

const FAILED = "FAILED tests/a/test_x.py::test_bad - assert 1 == 2";
const teardown = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

function sixty(): string[] {
  return [...teardown(1, 4), FAILED, ...teardown(6, 60)];
}

describe("the evidence of a failed command", () => {
  for (const code of [1, 2]) {
    test(`keeps the FAILED line cut from the tail on exit ${code}`, async () => {
      const lines = sixty();
      const out = await failureOutput(run(lines.join("\n"), code));
      expect(out).toBe([FAILED, ...lines.slice(-30)].join("\n"));
    });
  }

  test("is the last 30 lines on exit 0", async () => {
    const lines = sixty();
    const out = await failureOutput(run(lines.join("\n"), 0));
    expect(out).toBe(lines.slice(-30).join("\n"));
  });

  test("keeps the first 50 of 52 FAILED lines and counts the rest", async () => {
    const failed = Array.from({ length: 52 }, (_, i) => `FAILED t::test_${i}`);
    const lines = [...failed, ...teardown(1, 100)];
    const out = (await failureOutput(run(lines.join("\n"), 1))).split("\n");
    expect(out.slice(0, 50)).toEqual(failed.slice(0, 50));
    expect(out[50]).toBe("and 2 more failed lines");
    expect(out.slice(51)).toEqual(lines.slice(-30));
  });

  test("is exactly the last 30 lines when no line starts with FAILED or ERROR", async () => {
    const lines = teardown(1, 80);
    const out = await failureOutput(run(lines.join("\n"), 1));
    expect(out).toBe(lines.slice(-30).join("\n"));
  });
});
