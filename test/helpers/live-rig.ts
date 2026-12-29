/**
 * What the machine sweep tests that use real sessions share: a real tmux session on a socket of
 * its own, a real nohup process with no pane, the real Claude runner's listing of a machine, and
 * HQ with stub providers.
 */
import { afterEach, expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { ProviderConfig } from "../../src/core/config.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { ok, type Result } from "../../src/core/result.ts";
import type { RunDeps, RunRequest } from "../../src/core/run.ts";
import { Store } from "../../src/core/store.ts";
import { type SweepDeps, sweepMachines } from "../../src/machines/sweep.ts";
import type { MachineProvider, ProviderError } from "../../src/machines/types.ts";
import { createClaudeRunner } from "../../src/sessions/claude/runner.ts";
import type {
  MachineSession,
  SessionError,
  SessionRunnerFactory,
} from "../../src/sessions/runner.ts";
import { exec } from "./cli.ts";
import { childEnv, realDeps, tool } from "./env.ts";
import { tempDir } from "./tmp.ts";

export const MIN = 60_000;
export const ID_TMUX = "77777777-7777-4777-8777-777777777777";
export const ID_NOHUP = "88888888-8888-4888-8888-888888888888";

const gce = (instance: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "a@b.c",
});
const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };

/** The tmux sockets and nohup processes a test started, ended when the test is over. */
const cleanups: (() => Promise<void>)[] = [];

/** Ends what the tests of this file started, after each test; call it once at the top. */
export function endProcessesAfterEach(hookMs: number): void {
  afterEach(async () => {
    for (const end of cleanups.splice(0)) await end();
  }, hookMs);
}

/** Ends the process or server that the latest start made, before the test is over. */
export async function endLatest(): Promise<void> {
  await cleanups.pop()?.();
}

/**
 * A real tmux session `devd-<id>` on a socket of its own in the socket directory `dir`. The
 * socket has a short name: a socket path over 107 bytes does not work, and the gate's temp
 * directory is long.
 */
export async function startTmux(dir: string, id: string): Promise<void> {
  const env = childEnv(tempDir(), { TMUX_TMPDIR: dir });
  const name = `devd-${id}`;
  const socket = "s";
  const started = await exec({
    cmd: tool("tmux"),
    args: ["-L", socket, "new-session", "-d", "-s", name, "--", "sleep", "600"],
    purpose: "test: start a tmux session on its own socket",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 5_000,
    env,
  });
  if (started.exitCode !== 0) throw new Error(`tmux did not start: ${started.stderr}`);
  cleanups.push(async () => {
    await exec({
      cmd: tool("tmux"),
      args: ["-L", socket, "kill-server"],
      purpose: "test: end the tmux server",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 5_000,
      env,
    });
  });
}

/** Real time for the test's own waits; the sweep under test runs on a virtual clock. */
const REAL = realDeps({}).clock;

/** Polls `done` every 20 ms until it is true or `ms` of real time has passed. */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (let waited = 0; waited <= ms; waited += 20) {
    if (done()) return true;
    await REAL.sleep(20);
  }
  return done();
}

/** A file of a process; null once the process is gone. Any other failure is an error. */
const procFile = (pid: number, name: string): string | null => {
  try {
    return readFileSync(`/proc/${pid}/${name}`, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ESRCH"))
      return null;
    throw e;
  }
};

/**
 * How long the nohup process lives if cleanup never reaches it. It is one process that ends by
 * itself, so there is no child to supervise or reap besides the process itself.
 */
const NOHUP_LIFETIME_S = 60;

/**
 * A real process with no pane, started with nohup, that carries a session id. It is one
 * process: `env` and `nohup` replace themselves with `sleep`, so signalling its pid reaches all
 * of it. It ends by itself after a minute. This returns when the process's environment names the
 * session, and cleanup waits until the process has been reaped and its entry is gone.
 */
export async function startNohup(id: string): Promise<void> {
  const res = await exec({
    cmd: tool("sh"),
    args: [
      "-c",
      `nohup env DEVD_SESSION_ID=${id} DEVD_ROLE=engineer DEVD_CARD=X-1 sleep ${NOHUP_LIFETIME_S} >/dev/null 2>&1 & echo $!`,
    ],
    purpose: "test: start a nohup session with no pane",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 5_000,
    env: childEnv(tempDir()),
  });
  if (res.exitCode !== 0) throw new Error("nohup did not start");
  const pid = Number(res.stdout.trim());
  expect(Number.isInteger(pid) && pid > 1).toBe(true);
  cleanups.push(async () => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process is already gone.
    }
    expect(await until(() => procFile(pid, "stat") === null, 5_000)).toBe(true);
  });
  const named = () => procFile(pid, "environ")?.split("\0").includes(`DEVD_SESSION_ID=${id}`);
  expect(await until(() => named() === true, 5_000)).toBe(true);
}

/** Runs the scan's tmux command with a controlled child environment and the installed tmux. */
async function scanExec(req: RunRequest, _deps: RunDeps) {
  return ok(
    await exec({
      ...req,
      cmd: req.cmd === "tmux" ? tool("tmux") : req.cmd,
      timeoutMs: req.timeoutMs,
      // The machine's own tmux directory, so the scan never reads the host's tmux server.
      env: childEnv(tempDir(), tmuxDirOf(req)),
    }),
  );
}

/** A default-socket tmux request without a tmux directory would read the host's tmux server: refuse it. */
const tmuxDirOf = (req: RunRequest): Record<string, string> => {
  const dir = req.env?.TMUX_TMPDIR;
  const defaultSocket = req.cmd === "tmux" && req.args?.[0] === "list-sessions";
  if (!defaultSocket) return dir === undefined ? {} : { TMUX_TMPDIR: dir };
  if (dir === undefined) throw new Error("scanExec: a tmux request needs TMUX_TMPDIR");
  return { TMUX_TMPDIR: dir };
};

/** A process directory with no process in it: a host that runs no session of its own. */
export const emptyProcDir = () => {
  const dir = join(tempDir(), "proc");
  mkdirSync(dir);
  return dir;
};

/** A load file for a host with a low, fixed load, so a test never reads the real one. */
const quietLoad = () => {
  const path = join(tempDir(), "loadavg");
  writeFileSync(path, "0.10 0.10 0.10 1/100 1\n");
  return path;
};

/** The real Claude runner of a machine whose tmux sockets are in `tmuxDir` and processes in `procDir`. */
const runnerOn = (tmuxDir: string, procDir: string | undefined) =>
  createClaudeRunner({
    clock: realDeps({}).clock,
    logger: realDeps({}).logger,
    exec: scanExec,
    lockDir: tempDir(),
    model: "m",
    env: { TMUX_TMPDIR: tmuxDir },
    loadavgPath: quietLoad(),
    ...(procDir === undefined ? {} : { procDir }),
  });

/** The runner a `devd worker` verb builds on a machine, with that machine's tmux and process directories. */
export const runnerFactoryOn =
  (tmuxDir: string, procDir: string): SessionRunnerFactory =>
  (d) =>
    // The worker's clock is virtual; the tmux child runs against a real one.
    createClaudeRunner({
      ...d,
      clock: REAL,
      exec: scanExec,
      env: { ...d.env, TMUX_TMPDIR: tmuxDir },
      procDir,
      loadavgPath: quietLoad(),
    });

export type Listing = () => Promise<Result<MachineSession[], SessionError>>;

/** The real listing of a machine, as the worker answers `live` with it. */
export const listingOn =
  (tmuxDir: string, procDir: string | undefined): Listing =>
  () =>
    runnerOn(tmuxDir, procDir).machineSessions();

export type Worker = SweepDeps["worker"];

/** HQ with the machines `aliases`, a stub provider each, and a store and clock of its own. */
export function hq(aliases: string[], worker: Worker) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const stopped: string[] = [];
  const providers: SweepDeps["providers"] = (config) => {
    const provider: MachineProvider = {
      async start() {
        return ok(undefined);
      },
      async stop(): Promise<Result<void, ProviderError>> {
        stopped.push(config.instance);
        return ok(undefined);
      },
      async status() {
        return ok({ state: "running", raw: "RUNNING" });
      },
      async identity() {
        return ok({ id: config.instance, probe: ["true"] });
      },
    };
    return provider;
  };
  const warnings: string[] = [];
  const machines = {
    hq: { slots: 4 },
    ...Object.fromEntries(
      aliases.map((alias) => [alias, { slots: 1, ssh: SSH, provider: gce(`${alias}-instance`) }]),
    ),
  };
  const deps: SweepDeps = {
    // One idle minute keeps the stop at two polls, which keeps the real-process tests short.
    config: { machines, sweep: { idle_minutes: 1 } },
    store,
    clock,
    providers,
    logger: new MemoryLogger(clock),
    worker,
    lockDir: tempDir(),
    warn: (l) => warnings.push(l),
  };
  return { clock, store, stopped, warnings, poll: () => sweepMachines(deps) };
}
