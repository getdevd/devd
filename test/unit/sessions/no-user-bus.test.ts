import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function list(stderr: string) {
  const home = tempDir();
  const clock = new FakeClock(1_000);
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    procDir: join(home, "proc"),
    model: "claude-opus-5-5",
    platform: "linux",
    env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
    newId: () => "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6",
    exec: async (_req: RunRequest) =>
      ok({
        pid: 1,
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr,
        truncated: false,
        durationMs: 1,
      } satisfies RunOutput),
  });
  return runner.loadedUnits?.();
}

test.each([
  "Failed to connect to bus: No medium found",
  "Failed to connect to user scope bus via local transport: No such file or directory",
])("no user session gives an empty list: %s", async (text) => {
  const res = await list(text);
  expect(res).toEqual(ok([]));
});

test("any other systemctl error still fails the list", async () => {
  const res = await list("Failed to list units: Access denied");
  expect(res?.ok).toBe(false);
});
