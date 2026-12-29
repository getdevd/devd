import { describe, expect, test } from "bun:test";
import { hqPublished } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { tempDir } from "../../helpers/tmp.ts";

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

function seam(result: RunOutput, env: Record<string, string> = {}) {
  const calls: { args: readonly string[]; cwd?: string; timeoutMs: number }[] = [];
  const home = tempDir();
  const p = hqPublished(
    { env: { HOME: home, ...env }, clock: new FakeClock(1) },
    { log_path: `${home}/log`, release: { repo: "owner/repo" } },
    async (req) => {
      calls.push({
        args: req.args ?? [],
        ...(req.cwd === undefined ? {} : { cwd: req.cwd }),
        timeoutMs: req.timeoutMs,
      });
      return ok(result);
    },
  );
  return { p, calls };
}

describe("published seam", () => {
  test("true when the release exists", async () => {
    const { p, calls } = seam(out({}));
    expect(await p("/r/devd", "1.2.3")).toBe(true);
    expect(calls).toEqual([
      {
        args: ["release", "view", "v1.2.3", "--repo", "owner/repo"],
        cwd: "/r/devd",
        timeoutMs: 10_000 * 2,
      },
    ]);
  });
  test("false when the release is not found", async () => {
    const s = seam(out({ exitCode: 1, stderr: "release not found" }));
    expect(await s.p("/r", "1.2.3")).toBe(false);
  });
  test("throws on any other failure", async () => {
    await expect(seam(out({ exitCode: 1, stderr: "HTTP 401" })).p("/r", "1")).rejects.toThrow();
    await expect(seam(out({ exitCode: null, timedOut: true })).p("/r", "1")).rejects.toThrow();
    const home = tempDir();
    const p = hqPublished(
      { env: { HOME: home }, clock: new FakeClock(1) },
      { log_path: `${home}/l`, release: { repo: "owner/repo" } },
      async () => err({ kind: "spawn-failed", executable: "gh", detail: "x" }),
    );
    await expect(p("/r", "1")).rejects.toThrow();
  });
  test("uses DEVD_RELEASE_REPO", async () => {
    const s = seam(out({}), { DEVD_RELEASE_REPO: "a/b" });
    await s.p("/r", "1.2.3");
    expect(s.calls[0]?.args).toContain("a/b");
  });
});
