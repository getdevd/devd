/** A tick resume of an Engineer with a message records the tick, its rule and the stop id. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { type LifecycleDeps, resumeSessionLocked } from "../../../src/sessions/lifecycle.ts";
import { ID } from "../../helpers/launch-model.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = (stdout = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

describe("who resumed an engineer", () => {
  test("a tick resume that carries a message still holds by tick, the rule and the stop", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".claude"));
    const cwd = join(home, "wt");
    mkdirSync(cwd);
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: ID,
      name: "eng:C-1",
      role: "engineer",
      card_id: "C-1",
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd,
      status: "running",
      started_at: clock.now(),
    });
    store.recordSessionExit(ID, "stop");
    let launched = false;
    const exec = async (req: RunRequest) => {
      // The unit of a stopped row is not active until the resume launches it.
      if (req.cmd === "systemd-run") launched = true;
      return done(
        req.cmd === "claude"
          ? "1.0.0\n"
          : req.cmd === "systemctl"
            ? launched
              ? "active\n"
              : "inactive\n"
            : "",
      );
    };
    const runner = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      procDir: join(home, "proc"),
      model: "claude-opus-5-5",
      platform: "linux",
      env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
      sandbox: { passed: false },
      exec,
    });
    const deps: LifecycleDeps = {
      store,
      runner,
      runnerFor: () => runner,
      machines: {},
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      git: async () => err("no git in this test"),
    };
    const res = await resumeSessionLocked(
      { session: ID, message: "wait ended", env: {}, tickRule: "wait-resume", stopId: 7 },
      deps,
    );
    expect(res.ok).toBe(true);
    expect(
      store.eventsOfKind("session.resume").map((e) => [e.data.by, e.data.rule, e.data.stop]),
    ).toEqual([["tick", "wait-resume", 7]]);
    store.close();
  });
});
