import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { checkHqUnits } from "../../../src/tick/hq-units.ts";
import { tickCtx } from "../../helpers/send-sites/tick-kit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

const reply = (stdout: string, exitCode: number, stderr = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  });

function setup() {
  const clock = new FakeClock(NOW);
  const calls: RunRequest[] = [];
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(tempDir(), "locks"),
    model: "claude-opus-5-5",
    env: { HOME: "/Users/u" },
    exec: async (req: RunRequest) => {
      calls.push(req);
      if (req.cmd === "systemctl")
        return err<RunError>({
          kind: "spawn-failed",
          executable: "systemctl",
          detail: "executable not found",
        });
      if (req.cmd === "ps") return reply("", 0);
      return reply("", 1, "no server running on the socket");
    },
  });
  return { clock, calls, runner };
}

describe("the macOS runner has no systemd", () => {
  test("the unit check runs `ps`, never `systemctl`, and records no tick error", async () => {
    const { clock, calls, runner } = setup();
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const base = tickCtx(store, clock);
    await checkHqUnits({ ...base, config: {}, life: { ...base.life, runner } });
    expect(calls.filter((c) => c.cmd === "systemctl")).toHaveLength(0);
    expect(calls.filter((c) => c.cmd === "ps").length).toBeGreaterThanOrEqual(1);
    expect(store.eventsOfKind("tick.error")).toHaveLength(0);
  });

  test.each(["stop", "status"])("%s names the tmux server from the id", async (m) => {
    const { calls, runner } = setup();
    const ref: SessionRef = {
      sessionId: "s-1",
      name: "devd-s-1",
      runtime: "claude",
      handle: "devd-session-s-1",
    };
    await (m === "stop" ? runner.stop(ref) : runner.status(ref));
    const tmux = calls.filter((c) => c.cmd === "tmux");
    expect(tmux.length).toBeGreaterThan(0);
    for (const c of tmux) {
      expect(c.args).toContain("devd-s-1");
      expect(c.args).not.toContain("devd-session-s-1");
    }
  });
});
