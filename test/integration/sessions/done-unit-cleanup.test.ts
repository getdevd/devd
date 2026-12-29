/**
 * A session that ended as done leaves no unit, tmux server or child behind. The units here
 * are real systemd user units, started the way a session is (`claudeLaunch`'s unit and tmux
 * names and its systemd-run arguments) around a shell command in place of claude.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { type RunOutput, type RunRequest, run } from "../../../src/core/run.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { claudeLaunch, unitName } from "../../../src/sessions/claude/launch.ts";
import { tmuxName } from "../../../src/sessions/claude/pane.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { cleanDoneUnit } from "../../../src/sessions/done-cleanup.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import type { SessionRunnerFactory } from "../../../src/sessions/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { setup } from "../../helpers/worker-setup.ts";

const logger = new MemoryLogger(realClock);
const SYSTEMD_ENV: Record<string, string> = childEnv(tempDir(), {
  PATH: "/usr/bin:/bin",
  ...(process.env.XDG_RUNTIME_DIR === undefined
    ? {}
    : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS === undefined
    ? {}
    : { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }),
});

const sh = (cmd: string, args: string[], purpose: string) =>
  // hygiene-allow real-deadline: the 5 s limit of each systemd call; a unit that answers at once never reaches it.
  exec({ cmd, args, purpose, timeoutMs: 5_000, env: SYSTEMD_ENV });

/** Fails on a timeout, a signal or an exit code outside `codes`, so a tool error is never read as absence. */
const answered = (res: RunOutput, codes: readonly number[], what: string): number => {
  if (res.timedOut || res.signal !== null || res.exitCode === null || !codes.includes(res.exitCode))
    throw new Error(`${what} failed: exit ${res.exitCode}, signal ${res.signal}: ${res.stderr}`);
  return res.exitCode;
};

/** systemctl is-active: exit 0 for active, 3 for any other state it names (4: no such unit). */
const activeOf = async (unit: string) => {
  const res = await sh("systemctl", ["--user", "is-active", unit], "test: unit state");
  answered(res, [0, 3, 4], "systemctl is-active");
  return res.stdout.trim();
};
/** tmux has-session: exit 0 when up; exit 1 with the words of a missing server or session when down. */
const tmuxUp = async (sessionId: string) => {
  const res = await sh(
    "tmux",
    ["-L", tmuxName(sessionId), "has-session", "-t", tmuxName(sessionId)],
    "test: tmux server",
  );
  if (answered(res, [0, 1], "tmux has-session") === 0) return true;
  if (
    !/no server running|can't find session|error connecting to .*\(No such file or directory\)/.test(
      res.stderr,
    )
  )
    throw new Error(`tmux has-session failed for another reason: ${res.stderr}`);
  return false;
};
/** pgrep: exit 0 when a process matches, 1 when none does. */
const childUp = async (marker: string) => {
  const res = await sh("pgrep", ["-f", marker], "test: child process");
  return answered(res, [0, 1], "pgrep") === 0;
};

/** The marker of a session's child: a sleep with a number no other process uses. */
const markerOf = (n: number) => `${700_000 + n * 7 + (process.pid % 1000)}`;

const started: string[] = [];

/** Starts a unit like a session: its systemd-run arguments end in a tmux server with a shell child. */
async function startUnit(sessionId: string, marker: string): Promise<void> {
  const plan = claudeLaunch(
    {
      target: { role: "engineer", card: LinearId.parse("A-1") },
      cwd: tempDir(),
      rolePromptFile: "/nonexistent",
      firstMessage: "go",
      env: {},
      tools: { mcpServers: {}, allowedTools: [] },
    },
    { sessionId, model: "m" },
  );
  expect(plan.unit).toBe(unitName(sessionId));
  // Everything up to the tmux command stays; claude is replaced by a shell command.
  const at = plan.args.indexOf("env", plan.args.indexOf("new-session"));
  const args = [...plan.args.slice(0, at), "sh", "-c", `sleep ${marker}`];
  const res = await sh(plan.cmd, args, "test: start a session unit");
  expect(res.exitCode).toBe(0);
  started.push(plan.unit);
}

afterAll(async () => {
  for (const unit of started) await sh("systemctl", ["--user", "stop", unit], "test: clean up");
});

const hqRow = (sessionId: string, machine: string, name: string): NewSession => ({
  session_id: sessionId,
  name,
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine,
  runtime: "claude",
  handle: unitName(sessionId),
  cwd: "/w",
  status: "running",
  started_at: 5_000,
});

// Real systemd user units exist only on Linux, where workers run; macOS has no systemd.
describe.skipIf(process.platform !== "linux")("a done session on a real unit", () => {
  test("ending it as done leaves no unit, tmux server or child; another session runs on", async () => {
    const one = "aaaaaaaa-0000-4000-8000-00000000d001";
    const two = "aaaaaaaa-0000-4000-8000-00000000d002";
    const [m1, m2] = [markerOf(1), markerOf(2)];
    await startUnit(one, m1);
    await startUnit(two, m2);
    expect(await activeOf(unitName(one))).toBe("active");
    expect(await tmuxUp(one)).toBe(true);
    expect(await childUp(m1)).toBe(true);

    const clock = new FakeClock(1_000_000);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession(hqRow(one, "hq", "eng:A-1"));
    store.insertSession(hqRow(two, "hq", "eng:A-2"));
    store.recordSessionExit(one, "done");
    const runner = createClaudeRunner({
      clock: realClock,
      logger,
      lockDir: tempDir(),
      model: "m",
      env: SYSTEMD_ENV,
    });
    const res = await cleanDoneUnit(one, { store, runner, clock: realClock, logger, hq: "hq" });
    expect(res).toBe("cleaned");
    expect(await activeOf(unitName(one))).not.toBe("active");
    expect(await tmuxUp(one)).toBe(false);
    expect(await childUp(m1)).toBe(false);
    expect(await activeOf(unitName(two))).toBe("active");
    expect(await tmuxUp(two)).toBe(true);
    expect(await childUp(m2)).toBe(true);
    expect(store.eventsOfKind("session.done-unit-stopped")).toHaveLength(1);
  });

  test("a stop sent through the remote runner and the worker verb reaches systemctl", async () => {
    const sid = "aaaaaaaa-0000-4000-8000-00000000d003";
    const marker = markerOf(3);
    await startUnit(sid, marker);
    // The worker runs the production runner over a recording exec.
    const execs: RunRequest[] = [];
    const recording = (req: RunRequest, deps: Parameters<typeof run>[1]) => {
      execs.push(req);
      // hygiene-allow no-timeout: the request is the runner's own and carries its timeout.
      return run(req, deps);
    };
    const factory: SessionRunnerFactory = (deps) =>
      createClaudeRunner({ ...deps, env: { ...deps.env, ...SYSTEMD_ENV }, exec: recording });
    const w = await setup({ runner: factory });
    w.inStore((s) => {
      s.insertSession(hqRow(sid, "hq", "eng:A-1"));
      s.recordSessionExit(sid, "done");
    });
    // HQ reaches the worker through the same `devd worker <verb>` entry point as over ssh.
    const transport = {
      async exec(_alias: string, argv: readonly string[], opts: { stdin?: string }) {
        const out = await w.cli(argv.slice(1), opts.stdin ?? "");
        return ran(out.code, out.out, out.err);
      },
    };
    const clock = new FakeClock(1_000_000);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession(hqRow(sid, "m1", "eng:A-1"));
    store.recordSessionExit(sid, "done");
    const local = createClaudeRunner({
      clock: realClock,
      logger,
      lockDir: tempDir(),
      model: "m",
      env: SYSTEMD_ENV,
    });
    const res = await cleanDoneUnit(sid, {
      store,
      runner: local,
      runnerFor: (alias) => runnerFor(alias, workerClient(transport), local),
      clock: realClock,
      logger,
      hq: "hq",
    });
    expect(res).toBe("cleaned");
    // The stop reached the unit through the worker: the exit keys ended it, so no systemctl stop ran.
    const keys = execs.filter((r) => r.cmd === "tmux" && r.args?.includes("C-c"));
    expect(keys.length).toBeGreaterThanOrEqual(1);
    const stops = execs.filter((r) => r.cmd === "systemctl" && r.args?.includes("stop"));
    expect(stops).toEqual([]);
    expect(await activeOf(unitName(sid))).not.toBe("active");
    expect(await childUp(marker)).toBe(false);
  });
});
