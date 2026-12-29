import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { type CheckExec, runCheck } from "../../../src/core/owner-need-check.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";

const out = (o: Partial<RunOutput>): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  truncated: false,
  durationMs: 1,
  ...o,
});

test("runCheck runs sh -c with a 30 second limit and no input, and gives the exit code", async () => {
  const seen: RunRequest[] = [];
  const exec: CheckExec = async (req) => {
    seen.push(req);
    return ok(out({ exitCode: 3 }));
  };
  expect(await runCheck("test -f /x", new FakeClock(0), exec)).toEqual({
    exit: 3,
    timedOut: false,
  });
  expect(seen).toHaveLength(1);
  // hygiene-allow real-deadline: the limit in the request of a stubbed run; nothing waits.
  expect(seen[0]).toMatchObject({ cmd: "sh", args: ["-c", "test -f /x"], timeoutMs: 30_000 });
  expect(seen[0]?.stdin).toBeUndefined();
});

test("runCheck reports a timeout and a command that did not start", async () => {
  const clock = new FakeClock(0);
  const timed: CheckExec = async () => ok(out({ exitCode: null, timedOut: true }));
  expect(await runCheck("true", clock, timed)).toEqual({ exit: null, timedOut: true });
  const failed: CheckExec = async () =>
    err({ kind: "spawn-failed", executable: "sh", detail: "no sh" });
  expect(await runCheck("true", clock, failed)).toEqual({ exit: null, timedOut: false });
});
