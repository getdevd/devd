import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";

import { cleanDoneUnit } from "../../../src/sessions/done-cleanup.ts";
import { stopSession } from "../../../src/sessions/lifecycle.ts";
import type {
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
  StopPath,
} from "../../../src/sessions/runner.ts";
import { FakeProc } from "../../helpers/fake-proc.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The wait for the clean exit: well under the 30 s step budget of the tick. */
const EXIT_WAIT_MS = 10_000;
const ID = "6c1d0f2e-3a4b-4c5d-8e6f-0a1b2c3d4e5f";
const UNIT = `devd-session-${ID}`;
const REF: SessionRef = { sessionId: ID, name: "eng:A-1", runtime: "claude", handle: UNIT };

const SURVIVOR = 4_194_000;

/**
 * A fake process table with one process of the session, and a `process.kill` that records
 * each SIGKILL and removes the process from the table. No real process is touched.
 */
function withSurvivor() {
  const proc = new FakeProc();
  proc.set(SURVIVOR, { ppid: 1, pgrp: SURVIVOR, session: SURVIVOR });
  writeFileSync(join(proc.dir, String(SURVIVOR), "environ"), `DEVD_SESSION_ID=${ID}\0`);
  const killed: number[] = [];
  const spy = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (!existsSync(join(proc.dir, String(pid))))
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    if (signal === "SIGKILL") {
      killed.push(pid);
      proc.remove(pid);
    }
    return true;
  });
  return { proc, killed, restore: () => spy.mockRestore() };
}

function out(over: Partial<RunOutput> = {}): Result<RunOutput, never> {
  return ok({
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
}

/** A fake machine: one unit, its tmux pane, and the commands the runner sends to them. */
function machine(opts: { pane: boolean; exitEnds: boolean }) {
  const calls: string[] = [];
  const state = { active: true, presses: 0 };
  const tmux = (args: string[]) => {
    if (args.includes("capture-pane"))
      return opts.pane ? out() : out({ exitCode: 1, stderr: "no server running" });
    // claude exits on the second Ctrl-C of a round; it ignores a single press.
    if (args.includes("C-c") && ++state.presses % 2 === 0 && opts.exitEnds) state.active = false;
    return out();
  };
  const systemctl = (verb: string | undefined) => {
    if (verb === "stop") state.active = false;
    if (verb !== "is-active") return out();
    return state.active ? out({ stdout: "active\n" }) : out({ stdout: "inactive\n", exitCode: 3 });
  };
  const exec = async (req: RunRequest) => {
    const args = req.args ?? [];
    calls.push(`${req.cmd} ${args.join(" ")}`);
    return req.cmd === "tmux" ? tmux(args) : systemctl(args[1]);
  };
  const clock = new FakeClock(1_000_000);
  const home = tempDir();
  mkdirSync(join(home, "proc"));
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    procDir: join(home, "proc"),
    model: "claude-opus-5-5",
    platform: "linux",
    env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
    exec,
  });
  const count = (what: string) => calls.filter((c) => c.includes(what)).length;
  return { runner, calls, clock, count, state };
}

describe("a stop exits claude cleanly first", () => {
  test("a unit that ends after the exit keys gets no systemctl stop and no kill", async () => {
    const m = machine({ pane: true, exitEnds: true });
    const paths: StopPath[] = [];
    const res = await m.runner.stop(REF, (p) => paths.push(p));
    expect(res).toEqual(ok("stopped"));
    expect(paths).toEqual([{ path: "exit" }]);
    expect(m.count("systemctl --user stop")).toBe(0);
    expect(m.calls.findIndex((c) => c.includes("send-keys"))).toBeLessThan(
      m.calls.findIndex((c) => c.includes("is-active")),
    );
    expect(m.calls.filter((c) => c.includes("send-keys") && c.endsWith("C-c"))).toHaveLength(2);
  });

  test("a unit that stays after the wait gets systemctl stop, after the whole wait", async () => {
    const m = machine({ pane: true, exitEnds: false });
    const start = m.clock.now();
    const paths: StopPath[] = [];
    expect(await m.runner.stop(REF, (p) => paths.push(p))).toEqual(ok("stopped"));
    expect(m.clock.now() - start).toBeGreaterThanOrEqual(EXIT_WAIT_MS);
    expect(m.count("systemctl --user stop")).toBe(1);
    expect(paths).toEqual([{ path: "term" }]);
  });

  test("slow key presses cannot push systemctl stop past the wait", async () => {
    const clock = new FakeClock(1_000_000);
    const home = tempDir();
    mkdirSync(join(home, "proc"));
    const sent: number[] = [];
    let stopAt = 0;
    const runner = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(home, "locks"),
      procDir: join(home, "proc"),
      model: "claude-opus-5-5",
      platform: "linux",
      env: {},
      exec: async (req) => {
        const args = req.args ?? [];
        if (req.cmd === "tmux" && args.includes("C-c")) {
          // A slow tmux: each press uses all the time its request is given.
          sent.push(req.timeoutMs ?? 0);
          clock.advance(Math.min(9_000, req.timeoutMs ?? 0));
          return out();
        }
        if (args[1] === "stop") stopAt = clock.now();
        return args[1] === "is-active" ? out({ stdout: "active\n" }) : out();
      },
    });
    const start = clock.now();
    await runner.stop(REF);
    expect(sent.length).toBeGreaterThan(0);
    // Each press is given only what is left of the wait.
    expect(Math.max(...sent)).toBeLessThanOrEqual(EXIT_WAIT_MS);
    expect(sent.at(-1) ?? 0).toBeLessThan(EXIT_WAIT_MS);
    expect(stopAt - start).toBeLessThanOrEqual(EXIT_WAIT_MS + 1_000);
  });

  test("a pane that cannot be read goes to the stop with no exit keys", async () => {
    const m = machine({ pane: false, exitEnds: true });
    const paths: StopPath[] = [];
    await m.runner.stop(REF, (p) => paths.push(p));
    expect(m.count("send-keys")).toBe(0);
    expect(m.count("systemctl --user stop")).toBe(1);
    expect(paths).toEqual([{ path: "term" }]);
  });

  test("a process that survives the exit and the stop is killed, and counted", async () => {
    const world = withSurvivor();
    try {
      const clock = new FakeClock(1_000_000);
      const runner = createClaudeRunner({
        clock,
        logger: new MemoryLogger(clock),
        lockDir: join(tempDir(), "locks"),
        procDir: world.proc.dir,
        model: "claude-opus-5-5",
        platform: "linux",
        env: {},
        // The pane cannot be read, so the stop goes to systemctl, which leaves the survivor.
        exec: async (req) =>
          req.cmd === "tmux"
            ? out({ exitCode: 1, stderr: "no server running" })
            : out({ stdout: req.args?.[1] === "stop" ? "" : "active\n" }),
      });
      const paths: StopPath[] = [];
      expect(await runner.stop(REF, (p) => paths.push(p))).toEqual(ok("stopped"));
      expect(paths).toEqual([{ path: "kill", survivors: 1 }]);
      expect(world.killed).toEqual([SURVIVOR]);
    } finally {
      world.restore();
    }
  });

  test("no file is removed before the unit has ended", async () => {
    const dir = tempDir();
    const locks = join(dir, "locks");
    mkdirSync(locks);
    const file = join(locks, `secret-${ID}`);
    await Bun.write(file, "x");
    const calls: string[] = [];
    const clock = new FakeClock(1_000_000);
    let active = true;
    const runner = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: locks,
      procDir: join(dir, "proc"),
      model: "claude-opus-5-5",
      platform: "linux",
      env: {},
      exec: async (req) => {
        const args = req.args ?? [];
        if (args.includes("C-c")) {
          calls.push(`typed:${await Bun.file(file).exists()}`);
          active = false;
        }
        if (args[1] === "is-active")
          return active ? out({ stdout: "active\n" }) : out({ stdout: "inactive\n", exitCode: 3 });
        return out();
      },
    });
    mkdirSync(join(dir, "proc"));
    await runner.stop(REF);
    // The file is there at every key press; it goes only after the unit has ended.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c === "typed:true")).toBe(true);
    expect(await Bun.file(file).exists()).toBe(false);
  });
});

/** A runner that reports the path of its stop, as the real one does. */
class Reporting extends StubRunner {
  readonly took: StopPath | undefined;
  constructor(took: StopPath | undefined) {
    super();
    this.took = took;
  }
  override async stop(
    s: SessionRef,
    report?: (p: StopPath) => void,
  ): Promise<Result<StopOutcome, SessionError>> {
    if (this.took !== undefined) report?.(this.took);
    return super.stop(s);
  }
}

function world(runner: StubRunner) {
  const dir = tempDir("devd-clean-exit-");
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: UNIT,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  const deps = { store, runner, clock, lockDir: join(dir, "locks"), rolesDir: dir, git: NO_GIT };
  const exits = () => store.eventsOfKind("session.exit");
  return { store, deps, exits, clock };
}

describe("the exit event records the path", () => {
  const TOOK: [StopPath, Record<string, unknown>][] = [
    [{ path: "exit" }, { path: "exit" }],
    [{ path: "term" }, { path: "term" }],
    [
      { path: "kill", survivors: 2 },
      { path: "kill", survivors: 2 },
    ],
  ];
  test.each(TOOK)("a stop that took %j writes %j", async (took, want) => {
    const w = world(new Reporting(took));
    const res = await stopSession(ID, w.deps);
    expect(res.ok).toBe(true);
    expect(w.exits()).toHaveLength(1);
    expect(w.exits()[0]?.data).toMatchObject(want);
  });

  test("a unit that ended by itself is recorded with path ended", () => {
    const w = world(new Reporting(undefined));
    w.store.recordSessionExit(ID, null);
    expect(w.exits()[0]?.data.path).toBe("ended");
  });
});

describe("a kill needs proof that the unit ended", () => {
  type State = "no-pane" | "running" | "error";
  const STATES: State[] = ["no-pane", "running", "error"];
  const sweepOf = (state: State, procDir: string) => {
    const clock = new FakeClock(1_000_000);
    return createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: join(tempDir(), "locks"),
      procDir,
      model: "claude-opus-5-5",
      platform: "linux",
      env: {},
      exec: async (req) => {
        const args = req.args ?? [];
        if (req.cmd === "tmux" && state === "running") return out();
        if (req.cmd === "tmux")
          return out({ exitCode: 1, stderr: "error connecting to the tmux socket (No such file)" });
        if (args[1] === "is-active")
          return state === "error"
            ? out({ exitCode: null, timedOut: true })
            : out({ stdout: "active\n" });
        return out();
      },
    });
  };

  test.each(STATES)("sweep of a unit that reads %s sends no SIGKILL", async (state) => {
    const world = withSurvivor();
    try {
      // `no-pane` needs a unit past its start grace.
      const res = await sweepOf(state, world.proc.dir).sweep?.({ ...REF, startedAtMs: 1 });
      if (state !== "error") expect(res).toEqual(ok(0));
      expect(world.killed).toEqual([]);
    } finally {
      world.restore();
    }
  });

  test("sweep of a unit that reads stopped kills what the scan finds", async () => {
    const world = withSurvivor();
    try {
      const clock = new FakeClock(1_000_000);
      const runner = createClaudeRunner({
        clock,
        logger: new MemoryLogger(clock),
        lockDir: join(tempDir(), "locks"),
        procDir: world.proc.dir,
        model: "claude-opus-5-5",
        platform: "linux",
        env: {},
        exec: async (req) =>
          req.args?.[1] === "is-active" ? out({ stdout: "inactive\n", exitCode: 3 }) : out(),
      });
      expect(await runner.sweep?.(REF)).toEqual(ok(1));
      expect(world.killed).toEqual([SURVIVOR]);
    } finally {
      world.restore();
    }
  });

  test("cleanDoneUnit on a no-pane unit calls stop, sweeps nothing and writes no check event", async () => {
    class NoPane extends StubRunner {
      readonly calls: string[] = [];
      active = true;
      override async status(): Promise<Result<SessionStatus, SessionError>> {
        this.calls.push("status");
        return ok(this.active ? "no-pane" : "stopped");
      }
      override async stop(): Promise<Result<StopOutcome, SessionError>> {
        this.calls.push("stop");
        return ok("stopped"); // the unit stays active: the stop did not end it
      }
      override async sweep(): Promise<Result<number, SessionError>> {
        this.calls.push("sweep");
        return ok(1);
      }
    }
    const runner = new NoPane();
    const w = world(runner);
    w.store.recordSessionExit(ID, "done");
    const result = await cleanDoneUnit(ID, { ...w.deps, hq: "hq" });
    expect(result).toBe("failed");
    expect(runner.calls).toContain("stop");
    expect(runner.calls).not.toContain("sweep");
    expect(w.store.eventsOfKind("session.done-unit-checked")).toHaveLength(0);
  });
});
