import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { prepareWorktree, type WorktreeRunner } from "../../../src/sessions/setup.ts";

const WT = "/nonexistent-worker/devd-repos/app";

function fake(opts: { config?: string; lock?: boolean; marker?: boolean } = {}) {
  const calls: string[][] = [];
  let marker = opts.marker === true;
  const answers: [(argv: string[]) => boolean, () => { exitCode: number; stdout: string }][] = [
    [(a) => a[0] === "test" && a[2]?.endsWith("setup-done") === true, () => code(marker)],
    [(a) => a[0] === "test" && a[2]?.endsWith("bun.lock") === true, () => code(opts.lock)],
    [
      (a) => a[0] === "cat",
      () => ({ exitCode: opts.config === undefined ? 1 : 0, stdout: opts.config ?? "" }),
    ],
    [
      (a) => a.join(" ").includes(': > "$1"'),
      () => {
        marker = true;
        return code(true);
      },
    ],
  ];
  const runner: WorktreeRunner = async (argv) => {
    calls.push(argv);
    return answers.find(([m]) => m(argv))?.[1]() ?? code(true);
  };
  return { runner, calls, marked: () => marker };
}

const code = (ok: boolean | undefined) => ({ exitCode: ok === true ? 0 : 1, stdout: "" });

const deps = () => {
  const clock = new FakeClock(1);
  return { clock, logger: new MemoryLogger(clock) };
};

describe("prepareWorktree with a worker runner", () => {
  test("runs the config setup and writes the marker through the runner only", async () => {
    const f = fake({ config: '{"lint":["x"],"build_only":["x"],"setup":["touch","x"]}' });
    const res = await prepareWorktree(WT, deps(), WT, f.runner);
    expect(res.ok ? "" : res.error).toBe("");
    expect(f.calls.some((c) => c.includes("touch") && c.includes(WT))).toBe(true);
    expect(f.marked()).toBe(true);
    expect(existsSync("/nonexistent-worker")).toBe(false);
  });

  test("reads the lockfile through the runner when the config has no setup", async () => {
    const f = fake({ config: '{"lint":["x"],"build_only":["x"]}', lock: true });
    expect((await prepareWorktree(WT, deps(), WT, f.runner)).ok).toBe(true);
    expect(f.calls.some((c) => c.includes("install"))).toBe(true);
  });

  test("a marker already on the worker runs nothing", async () => {
    const f = fake({ marker: true });
    expect((await prepareWorktree(WT, deps(), WT, f.runner)).ok).toBe(true);
    expect(f.calls).toHaveLength(1);
  });
});
