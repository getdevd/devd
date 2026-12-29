/** A read of one source is complete only with distinct ids that are as many as `total_count`. */
import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { githubHost } from "../../../src/vcs/github.ts";

const SHA = "a".repeat(40);

const run = (id: number) => ({ id, name: `job-${id}`, status: "completed", conclusion: "success" });

/** `gh` answers the check-run pages given, and no status at all. */
async function readWith(pages: unknown) {
  const clock = new FakeClock(1);
  const answer = async (req: RunRequest) => {
    const runs = (req.args ?? []).some((a) => a.includes("check-runs"));
    const stdout = runs ? JSON.stringify(pages) : '[{"total_count":0,"statuses":[]}]';
    return ok({
      exitCode: 0,
      stdout,
      stderr: "",
      timedOut: false,
      pid: 1,
      signal: null,
      truncated: false,
      durationMs: 1,
    });
  };
  const host = githubHost({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    cwd: "/nonexistent",
    timeoutMs: () => 10_000,
    runOverride: answer,
  });
  return host.checksAt(SHA);
}

test("two pages that repeat one id and omit another are unreadable although the count fits", async () => {
  const res = await readWith([
    { total_count: 3, check_runs: [run(1), run(2)] },
    { total_count: 3, check_runs: [run(2)] },
  ]);
  expect(res.kind).toBe("unreadable");
  if (res.kind === "unreadable") expect(res.detail).toContain("repeated");
});

test("distinct ids that match the total are read", async () => {
  const res = await readWith([
    { total_count: 3, check_runs: [run(1), run(2)] },
    { total_count: 3, check_runs: [run(3)] },
  ]);
  expect(res.kind).toBe("read");
  if (res.kind === "read") expect(res.value.map((r) => r.id)).toEqual([1, 2, 3]);
});
