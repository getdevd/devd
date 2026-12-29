import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunDeps, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { boundedRun, GATE_RUN_BOUND_MS } from "../../helpers/gate-bound.ts";

test("the bound is a fixed, finite number above the 4 s a loaded host needed", () => {
  expect(Number.isFinite(GATE_RUN_BOUND_MS)).toBe(true);
  expect(GATE_RUN_BOUND_MS).toBeGreaterThan(4_000);
  expect(GATE_RUN_BOUND_MS).toBeLessThanOrEqual(30_000);
  expect(GATE_RUN_BOUND_MS).toBe(20_000);
});

test("a fake hung child is pending just before the bound and fails at the bound", async () => {
  const clock = new FakeClock();
  let asked = 0;
  // Stands in for run(): the child never ends, so only the timeout ends the call.
  const hung = (input: RunRequest, deps: RunDeps) =>
    new Promise<ReturnType<typeof ok<RunOutput>>>((resolve) => {
      asked = input.timeoutMs;
      deps.clock.timer(input.timeoutMs, () =>
        resolve(
          ok({
            pid: 2,
            exitCode: null,
            signal: "SIGKILL",
            timedOut: true,
            stdout: "",
            stderr: "",
            truncated: false,
            durationMs: input.timeoutMs,
          }),
        ),
      );
    });
  let state = "pending";
  const call = boundedRun({ cmd: "x", purpose: "test: hung" }, hung, {
    clock,
    logger: new MemoryLogger(clock),
    onSpawn: () => {},
  }).then(
    () => {
      state = "resolved";
    },
    () => {
      state = "rejected";
    },
  );
  clock.advance(19_000);
  await Promise.resolve();
  await Promise.resolve();
  expect(asked).toBe(20_000);
  expect(state).toBe("pending");
  clock.advance(999);
  await Promise.resolve();
  await Promise.resolve();
  expect(state).toBe("pending");
  clock.advance(1);
  await call;
  expect(state).toBe("rejected");
});
