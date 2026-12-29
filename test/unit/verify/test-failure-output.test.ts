import { describe, expect, test } from "bun:test";
import type { RunOutput } from "../../../src/core/run.ts";

type Which = "lint" | "test";

/** Loaded inside each test so a base without the function fails by assertion. */
async function failureOutput(which: Which, out: RunOutput): Promise<string> {
  const mod = await import("../../../src/verify/verify.ts");
  expect(typeof mod.failureOutput).toBe("function");
  return mod.failureOutput(which, out);
}

const GATE = "test-run FAILED:";
const NO_NAME = "no failing test was named; the gate's failure list is above";

function run(over: Partial<RunOutput>): RunOutput {
  return {
    pid: 1,
    durationMs: 0,
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    ...over,
  };
}

const lines = (n: number, from = 1, tag = "e") =>
  Array.from({ length: n }, (_, i) => `${tag}${from + i}`);

describe("failureOutput for a finished failing test run", async () => {
  test("shows the gate list, the failing test with context, then the stderr tail", async () => {
    const err = lines(200);
    err[49] = "(fail) a > b";
    const out = await failureOutput(
      "test",
      run({ stdout: `ok\n${GATE}\n  x\n  y\n`, stderr: err.join("\n") }),
    );
    const expected = [GATE, "  x", "  y", ...err.slice(39, 50), ...err.slice(170, 200)].join("\n");
    expect(out).toBe(expected);
  });

  test("prints 20 blocks and counts the rest", async () => {
    const err: string[] = [];
    for (let i = 1; i <= 25; i++) err.push(`(fail) t${i}`);
    const out = await failureOutput("test", run({ stdout: GATE, stderr: err.join("\n") }));
    const blocks: string[] = [];
    for (let i = 0; i < 20; i++) blocks.push(err.slice(Math.max(0, i - 10), i + 1).join("\n"));
    expect(out).toBe(
      [GATE, ...blocks, "... and 5 more failing tests", ...err.slice(-30)].join("\n"),
    );
  });

  test("bounds a long gate list and many failing tests under 400 lines", async () => {
    const err: string[] = [];
    for (let i = 0; i < 1000; i++) err.push(`line${i}`);
    for (let k = 0; k < 40; k++) err[100 + k * 20 + 10] = `(fail) t${k}`;
    const stdout = [GATE, ...lines(119, 1, "g")].join("\n");
    const out = await failureOutput("test", run({ stdout, stderr: err.join("\n") }));
    expect(out.split("\n").length).toBeLessThan(400);
    expect(out).toContain("... and 70 more lines");
    expect(out).toContain("... and 20 more failing tests");
  });

  test("names no test when there is no (fail) line", async () => {
    const stdout = `${GATE}\ntest/x.test.ts left 1 process(es) running`;
    const err = lines(40);
    expect(await failureOutput("test", run({ stdout, stderr: err.join("\n") }))).toBe(
      [GATE, "test/x.test.ts left 1 process(es) running", NO_NAME, ...err.slice(-30)].join("\n"),
    );
  });

  test("keeps generic failure details on stdout ahead of teardown output", async () => {
    const stdout = [
      ...lines(200, 1, "progress"),
      "FAILED example/test_batches.py::test_batches",
      ...lines(36, 1, "teardown"),
    ].join("\n");
    const out = await failureOutput("test", run({ stdout, stderr: "cleanup finished" }));
    expect(out).toContain("FAILED example/test_batches.py::test_batches");
    expect(out).toContain("teardown36");
    expect(out).toContain("cleanup finished");
    expect(out).not.toContain("progress1\n");
    expect(out.split("\n").length).toBeLessThanOrEqual(54);
  });

  test("says so when there is neither", async () => {
    const err = lines(40);
    expect(await failureOutput("test", run({ stdout: "hi", stderr: err.join("\n") }))).toBe(
      [
        "the gate printed no failure list",
        NO_NAME,
        "stdout (last 50 lines):",
        "hi",
        ...err.slice(-30),
      ].join("\n"),
    );
  });
});

describe("failureOutput keeps the old tail for other failures", async () => {
  const stdout = `${GATE}\n${lines(5, 1, "o").join("\n")}`;
  const stderr = ["(fail) a > b", ...lines(60)].join("\n");
  const old = `${stdout}\n${stderr}`.split("\n").slice(-30).join("\n");
  const cases: [string, "lint" | "test", Partial<RunOutput>][] = [
    ["a lint failure", "lint", {}],
    ["a timeout", "test", { timedOut: true, exitCode: null }],
    ["a killed run", "test", { exitCode: null, signal: "SIGKILL" }],
    ["host-loaded", "test", { exitCode: 3 }],
  ];
  for (const [name, which, over] of cases) {
    test(name, async () => {
      expect(await failureOutput(which, run({ stdout, stderr, ...over }))).toBe(old);
    });
  }
});
