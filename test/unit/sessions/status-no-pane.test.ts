import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { tmuxName } from "../../../src/sessions/claude/pane.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { idleStopStep } from "../../../src/sessions/idle-stop.ts";
import { refreshSessions } from "../../../src/sessions/lifecycle.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const NOW = 1_000_000;
const REF = (age: number) => ({
  sessionId: ID,
  name: "eng:A-1",
  runtime: "claude",
  handle: "u",
  startedAtMs: NOW - age,
});

const out = (over: Partial<RunOutput> = {}): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
    ...over,
  });

function setup(tmux: Result<RunOutput, RunError>, unit = "active\n") {
  const home = tempDir();
  const clock = new FakeClock(NOW);
  const requests: RunRequest[] = [];
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    model: "claude-opus-5-5",
    env: { HOME: home },
    sandbox: { passed: false },
    exec: async (req) => {
      requests.push(req);
      return req.cmd === "tmux" ? tmux : out({ stdout: unit });
    },
  });
  return { runner, requests };
}

const missing = (stderr: string) => out({ exitCode: 1, stderr });

describe("status of an active unit", () => {
  test("a missing tmux session past the grace reads no-pane, by the exact argv", async () => {
    for (const stderr of [
      "can't find session: x",
      "no server running on /run/x",
      "error connecting to /run/x (No such file or directory)",
    ]) {
      const s = setup(missing(stderr));
      expect(await s.runner.status(REF(61_000))).toEqual(ok("no-pane"));
      const tmux = s.requests.find((r) => r.cmd === "tmux");
      expect(tmux?.args).toEqual(["-L", tmuxName(ID), "has-session", "-t", tmuxName(ID)]);
    }
  });

  test("shares the deadline and abort signal with both reads", async () => {
    const clock = new FakeClock(NOW);
    const controller = new AbortController();
    const seen: { timeout: number; signal: AbortSignal | undefined }[] = [];
    const runner = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(tempDir(), "locks"),
      model: "test",
      env: {},
      sandbox: { passed: false },
      exec: async (req, deps) => {
        seen.push({ timeout: req.timeoutMs, signal: deps.signal });
        if (req.cmd === "systemctl") clock.advance(400);
        return req.cmd === "systemctl" ? out({ stdout: "active" }) : missing("no server running");
      },
    });
    expect(
      // hygiene-allow real-deadline: fake exec returns immediately and the injected clock advances virtually.
      await runner.status(REF(61_000), { timeoutMs: 1000, signal: controller.signal }),
    ).toEqual(ok("no-pane"));
    expect(seen.map((v) => v.timeout)).toEqual([1000, 600]);
    expect(seen.every((v) => v.signal === controller.signal)).toBe(true);
  });

  test("a live tmux session reads running", async () => {
    expect(await setup(out()).runner.status(REF(61_000))).toEqual(ok("running"));
  });

  test("an unclear tmux read reads running", async () => {
    const bad: Result<RunOutput, RunError>[] = [
      out({ exitCode: null, timedOut: true }),
      err({ kind: "spawn-failed", executable: "tmux", detail: "not found" }),
      missing("something odd happened"),
    ];
    for (const tmux of bad)
      expect(await setup(tmux).runner.status(REF(61_000))).toEqual(ok("running"));
  });

  test("a unit started 10 s ago has a start grace", async () => {
    const s = setup(missing("no server running"));
    expect(await s.runner.status(REF(10_000))).toEqual(ok("running"));
  });
});

describe("a session in the no-pane state", () => {
  for (const viaIdle of [false, true])
    test(`two passes record one crash exit, stop the unit once and free the slot${viaIdle ? " through idle stop" : ""}`, async () => {
      const dir = tempDir();
      const clock = new FakeClock(NOW);
      const opened = Store.open(join(dir, "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      const runner = new StubRunner();
      store.insertSession({
        session_id: ID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "hq",
        runtime: "fake",
        handle: ID,
        cwd: dir,
        status: "running",
        started_at: 1_000,
      });
      runner.status_.set(ID, "no-pane");
      const deps = {
        store,
        runner,
        clock,
        lockDir: join(dir, "locks"),
        rolesDir: join(dir, "roles"),
      };
      const running = () => store.listSessions().filter((r) => r.status !== "gone");
      // Placement reads the rows of a worker machine, so the row is shown on one.
      const place = () =>
        placeEngineer({
          machines: {
            w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p1: ["/c1"] } },
          },
          project: "p1",
          running: store.listSessions().map((r) => ({ ...r, machine: "w1" })),
          reachable: new Set(["w1"]),
        });
      const sweep = await import("../../../src/machines/sweep.ts");
      const keep = () => sweep.keepReason?.({ config: {}, store }, "hq");
      expect(keep()).toBe("it has a running session");
      expect(place().ok).toBe(false);
      if (viaIdle) await idleStopStep(ID, deps);
      else await refreshSessions(deps);
      await refreshSessions(deps);
      const exits = store.listEvents().filter((e) => e.kind === "session.exit");
      expect(exits).toHaveLength(1);
      expect(exits[0]?.data.reason).toBe("crash");
      expect(runner.stops).toEqual([ID]);
      // The one exit notice to the TL; a second pass sends none.
      expect(
        store.messagesOf(["tl:p1"]).filter((m) => m.text.startsWith("A-1 ended")),
      ).toHaveLength(1);
      expect(store.getSession(ID)).toMatchObject({ status: "gone", exit_reason: null });
      expect(running()).toHaveLength(0);
      expect(keep()).toBeNull();
      expect(place().ok).toBe(true);
    });
});
