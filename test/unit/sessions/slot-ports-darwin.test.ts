import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { hostSlotPorts } from "../../../src/sessions/claude/slot-ports.ts";
import type { LingerCheck } from "../../../src/sessions/machine.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

const exited = (exitCode: number, stdout: string): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

/** A host whose `display-message` prints `stdout` with `exitCode`; records each cmd. */
function ports(platform: string, exitCode: number, stdout: string) {
  const cmds: string[] = [];
  const exec = async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    cmds.push(req.cmd);
    if (req.cmd === "systemctl") return exited(0, "4242\n");
    return exited(exitCode, stdout);
  };
  const host = hostSlotPorts({
    clock: new FakeClock(1_000),
    logger: new MemoryLogger(new FakeClock(1_000)),
    env: { HOME: tempDir() },
    exec,
    platform,
  });
  return { host, cmds };
}

describe("slot ledger server pid", () => {
  test("server pid null on darwin runs no systemctl", async () => {
    const { host, cmds } = ports("darwin", 1, "");
    expect(await host.serverPid(SESSION_ID)).toBeNull();
    expect(cmds).toEqual(["tmux"]);
  });

  test("server pid ok on darwin reads the display-message pid", async () => {
    const { host, cmds } = ports("darwin", 0, "777\n");
    expect(await host.serverPid(SESSION_ID)).toBe(777);
    expect(cmds).toEqual(["tmux"]);
  });
});

const HQ = { host: "hq.tail.net", user: "me", key: "~/.ssh/hq" };

/** CliDeps whose every process fails to start, on a HOME with a config and a project. */
function deps(platform: string): CliDeps {
  const home = tempDir();
  const project = tempDir();
  mkdirSync(join(home, ".devd"));
  mkdirSync(join(project, ".claude"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ hq: HQ }));
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  return {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: project,
    out: () => {},
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    probe: fakeProbe({ platform }),
    version: TEST_VERSION,
    exec: async () => err({ kind: "spawn-failed", executable: "x", detail: "no process" }),
  };
}

const FAILED_LINGER: LingerCheck = { state: "fail", user: "tester", detail: "linger is off" };

async function reports(platform: string) {
  const mod = await import("../../../src/cli/doctor.ts");
  expect(mod.workerReport).toBeDefined();
  expect(mod.doctorReport).toBeDefined();
  const { workerReport, doctorReport } = mod;
  const d = deps(platform);
  const machine = {
    clock: d.clock,
    logger: new MemoryLogger(new FakeClock(1_000)),
    env: d.env,
    which: d.which,
    probe: fakeProbe({ platform }),
    version: TEST_VERSION,
  };
  const worker = await workerReport(HQ, machine, FAILED_LINGER, d, tempDir());
  const doctor = await doctorReport(d, FAILED_LINGER);
  return { text: `${JSON.stringify(worker)}\n${doctor.lingerDetail}`, worker, doctor };
}

describe("doctor fix lines", () => {
  test("doctor darwin names tmux or launchctl, never loginctl or systemd-run", async () => {
    const { worker, doctor, text } = await reports("darwin");
    expect(worker.linger.fix ?? "").toMatch(/tmux|launchctl/);
    expect(worker.session_path.fix ?? "").toMatch(/tmux|launchctl/);
    expect(doctor.lingerDetail).toMatch(/tmux|launchctl/);
    expect(text).not.toContain("loginctl");
    expect(text).not.toContain("systemd-run");
  });

  test("doctor linux keeps loginctl enable-linger and the systemctl fallback", async () => {
    const { worker, doctor } = await reports("linux");
    expect(worker.linger.fix).toBe("sudo loginctl enable-linger $USER");
    expect(doctor.lingerDetail).toContain("loginctl enable-linger");
    const { host, cmds } = ports("linux", 1, "");
    expect(await host.serverPid(SESSION_ID)).toBe(4242);
    expect(cmds).toEqual(["tmux", "systemctl"]);
  });
});
