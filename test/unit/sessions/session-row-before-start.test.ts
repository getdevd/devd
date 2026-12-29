/** A session's row is in the store before its first command can run, so its first tell is known. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { callerOf } from "../../../src/messages/address.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { spawnSession } from "../../../src/sessions/spawn.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A clock whose sleeps end at once, so the runner's start-up polls do not wait. */
class InstantClock extends FakeClock {
  override sleep(): Promise<void> {
    return Promise.resolve();
  }
}

const out = (stdout: string): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

function open(clock: FakeClock): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

test("the row of a new Planner session is stored when the runner launches its first command", async () => {
  const clock = new InstantClock(5_000);
  const store = open(clock);
  const dir = tempDir();
  mkdirSync(join(dir, "proc"));
  const logger = new MemoryLogger(clock);
  /** What the store held at the moment the launch ran: the session could run a command now. */
  const atLaunch: { known: boolean; hashed: boolean }[] = [];
  const exec = async (req: RunRequest) => {
    if (req.cmd === "systemd-run") {
      const args = req.args ?? [];
      const sessionId = args[args.indexOf("--session-id") + 1] ?? "";
      atLaunch.push({
        known: store.getSession(sessionId) !== null,
        hashed: store.sessionSecretHash(sessionId) !== null,
      });
    }
    return ok(out(req.cmd === "systemctl" ? "active\n" : req.cmd === "claude" ? "1.0.0\n" : ""));
  };
  const runner = createClaudeRunner({
    clock,
    logger,
    lockDir: join(dir, "locks"),
    procDir: join(dir, "proc"),
    model: "claude-opus-5-5",
    env: { HOME: join(dir, "home") },
    exec,
  });
  const res = await spawnSession(
    {
      target: { role: "planner", project: "p1", topic: "t" },
      prompt: undefined,
      cwd: tempDir(),
      env: {},
      project: "p1",
      repo: null,
    },
    { store, runner, clock, logger, lockDir: tempDir(), rolesDir: tempDir() },
  );
  expect(res.ok).toBe(true);
  expect(atLaunch).toHaveLength(1);
  expect(atLaunch[0]?.known).toBe(true);
  // A tell checks the secret hash too, so it must be stored with the row.
  expect(atLaunch[0]?.hashed).toBe(true);
  if (res.ok && "sessionId" in res.value) {
    expect(store.getSession(res.value.sessionId)?.handle).not.toBe("pending");
  }
});

test("a tell from a session id that was never started is still refused", () => {
  const store = open(new FakeClock(5_000));
  const caller = callerOf(
    { DEVD_SESSION_ID: "00000000-0000-4000-8000-0000000000a1", DEVD_SESSION_SECRET: "x" },
    store,
  );
  expect(caller.ok).toBe(false);
  expect(!caller.ok && caller.error).toContain("not a known session");
});
