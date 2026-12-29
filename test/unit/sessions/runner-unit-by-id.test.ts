import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const UNIT = `devd-session-${ID}`;
const pendingRef = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: "pending" };

function fixture(active: boolean) {
  const clock = new FakeClock(100_000);
  const requests: RunRequest[] = [];
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    model: "unused",
    lockDir: tempDir(),
    procDir: tempDir(),
    probeCurrent: () => true,
    exec: async (req: RunRequest) => {
      requests.push(req);
      const args = req.args ?? [];
      const unitArg = args[args.length - 1];
      const isActive = req.cmd === "systemctl" && args.includes("is-active");
      const stdout =
        isActive && active && unitArg === UNIT ? "active\n" : isActive ? "inactive\n" : "";
      return ok({
        pid: 1,
        durationMs: 1,
        stdout,
        stderr: "",
        exitCode: isActive && stdout !== "active\n" ? 3 : 0,
        signal: null,
        timedOut: false,
        truncated: false,
      });
    },
  });
  const systemctl = () =>
    requests
      .filter((r) => r.cmd === "systemctl")
      .map((r) => (r.args ?? []).filter((a) => a.startsWith("devd-session-") || a === "pending"));
  return { runner, systemctl };
}

describe("a row with handle `pending` names its unit by session id", () => {
  test("status reads the unit of the session id and a live unit reads running", async () => {
    const f = fixture(true);
    const status = await f.runner.status(pendingRef);
    expect(status).toEqual(ok("running"));
    expect(f.systemctl().flat()).toEqual([UNIT]);
  });

  test("stop calls systemctl with the unit of the session id", async () => {
    const f = fixture(true);
    await f.runner.stop(pendingRef);
    const units = f.systemctl().flat();
    expect(units).toContain(UNIT);
    expect(units).not.toContain("pending");
  });

  test("sweep reads the unit of the session id", async () => {
    const f = fixture(false);
    await f.runner.sweep?.(pendingRef);
    const units = f.systemctl().flat();
    expect(units).toEqual([UNIT]);
  });

  test("the strict probe reads the unit of the session id", async () => {
    const f = fixture(true);
    const res = await f.runner.probeLive?.({ ...pendingRef, startedAtMs: 1 }, { timeoutMs: 400 });
    expect(res).toEqual(ok(true));
    expect(f.systemctl().flat()).toEqual([UNIT]);
  });
});
