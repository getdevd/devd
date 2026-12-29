import { existsSync, readFileSync } from "node:fs";
import { systemClock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { run } from "../../src/core/run.ts";
import { childEnv, recordChild } from "./env.ts";

/** Every real child here: the controlled environment, with a HOME that does not exist. */
const CHILD_ENV = childEnv("/nonexistent/devd-test-home");

/** Pids of every live process whose process group id is `pgid`. */
async function groupMembers(pgid: number): Promise<number[]> {
  // The real clock, so a hung ps fails at its timeout.
  const clock = systemClock;
  const res = await run(
    {
      cmd: "ps",
      args: ["-A", "-o", "pid=,pgid=,stat="],
      purpose: "test: list processes",
      timeoutMs: 30_000,
      env: CHILD_ENV,
    },
    { clock, logger: new MemoryLogger(clock), onSpawn: recordChild },
  );
  if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) throw new Error("ps failed");
  const pids: number[] = [];
  for (const line of res.value.stdout.split("\n")) {
    const [pid, group, stat] = line.trim().split(/\s+/);
    // A zombie (stat Z) has exited and holds no resources.
    if (Number(group) === pgid && stat !== undefined && !stat.startsWith("Z"))
      pids.push(Number(pid));
  }
  return pids;
}

/**
 * Polls `ps` until `pred` holds or one total deadline passes. Each poll waits a short
 * bounded interval so a slow machine is not flooded with `ps` processes.
 */
export async function pollGroup(
  pgid: number,
  pred: (members: number[]) => boolean,
  totalMs = 20_000,
): Promise<number[]> {
  const deadline = systemClock.now() + totalMs;
  let members = await groupMembers(pgid);
  while (!pred(members) && systemClock.now() < deadline) {
    await systemClock.sleep(25);
    members = await groupMembers(pgid);
  }
  return members;
}

export function killGroupQuietly(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * Pids of the live members of process group `pgid` whose command line contains `marker`:
 * the processes a test started and owns. A group id is reused only once all its members
 * are gone, so while one owned member lives the group is still the test's own.
 */
export async function ownedMembers(pgid: number, marker: string): Promise<number[]> {
  const clock = systemClock;
  const res = await run(
    {
      cmd: "ps",
      args: ["-ww", "-A", "-o", "pid=,pgid=,stat=,args="],
      purpose: "test: list processes with their command lines",
      timeoutMs: 30_000,
      env: CHILD_ENV,
    },
    { clock, logger: new MemoryLogger(clock), onSpawn: recordChild },
  );
  if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) throw new Error("ps failed");
  const pids: number[] = [];
  for (const line of res.value.stdout.split("\n")) {
    const [pid, group, stat, ...args] = line.trim().split(/\s+/);
    if (Number(group) !== pgid || stat === undefined || stat.startsWith("Z")) continue;
    if (args.join(" ").includes(marker)) pids.push(Number(pid));
  }
  return pids;
}

/** Polls until the group has no owned member left or one total deadline passes. */
export async function awaitOwnedGone(
  pgid: number,
  marker: string,
  totalMs = 20_000,
): Promise<number[]> {
  const deadline = systemClock.now() + totalMs;
  let members = await ownedMembers(pgid, marker);
  while (members.length > 0 && systemClock.now() < deadline) {
    await systemClock.sleep(25);
    members = await ownedMembers(pgid, marker);
  }
  return members;
}

/**
 * Kills group `pgid` only while it still holds a process the test owns. Returns whether
 * it sent the signal. ESRCH (the group is gone) is absence; any other error is thrown.
 */
export async function killOwnedGroup(pgid: number, marker: string): Promise<boolean> {
  if ((await ownedMembers(pgid, marker)).length === 0) return false;
  try {
    process.kill(-pgid, "SIGKILL");
    return true;
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ESRCH") return false;
    throw e;
  }
}

/**
 * Pids of every live process, in any group, whose command line contains one of `markers`.
 * One `ps` call, ended at `psTimeoutMs`.
 */
async function findByMarker(markers: string[], psTimeoutMs: number): Promise<number[]> {
  const clock = systemClock;
  const res = await run(
    {
      cmd: "ps",
      args: ["-ww", "-A", "-o", "pid=,stat=,args="],
      purpose: "test: find the processes a test owns by their command line",
      timeoutMs: psTimeoutMs,
      env: CHILD_ENV,
    },
    { clock, logger: new MemoryLogger(clock), onSpawn: recordChild },
  );
  if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) throw new Error("ps failed");
  const pids: number[] = [];
  for (const line of res.value.stdout.split("\n")) {
    const [pid, stat, ...args] = line.trim().split(/\s+/);
    if (stat === undefined || stat.startsWith("Z") || Number(pid) === process.pid) continue;
    const cmdline = args.join(" ");
    if (markers.some((m) => cmdline.includes(m))) pids.push(Number(pid));
  }
  return pids;
}

/**
 * Ends every live process whose command line contains one of `markers`, in any group, with
 * no help from the code under test. Each marker must be unique to the test. Returns how many
 * it ended. The one `ps` call it makes ends at `psTimeoutMs`.
 */
export async function killByMarker(
  markers: string | string[],
  psTimeoutMs = 30_000,
): Promise<number> {
  let ended = 0;
  for (const pid of await findByMarker([markers].flat(), psTimeoutMs)) {
    try {
      process.kill(pid, "SIGKILL");
      ended++;
    } catch {
      // already gone
    }
  }
  return ended;
}

/**
 * Polls until some live process has `marker` in its command line, or one total deadline
 * passes. Returns whether one has. A bound on a failure only.
 */
export async function awaitMarker(marker: string, totalMs = 20_000): Promise<boolean> {
  const deadline = systemClock.now() + totalMs;
  for (;;) {
    const left = deadline - systemClock.now();
    if (left <= 0) return false;
    // Each `ps` ends at the time left, so the whole wait stays within `totalMs`.
    if ((await findByMarker([marker], left)).length > 0) return true;
    await systemClock.sleep(Math.min(25, Math.max(1, deadline - systemClock.now())));
  }
}

/** A process a test started: its pid and the wall-clock second it started. */
export type Started = { readonly pid: number; readonly startedS: number };

/** How long `startedIn` waits for a fixture file by default, in seconds. A bound on a failure only. */
const STARTED_WAIT_S = 10;

/**
 * The "pid start-second" pairs a fixture wrote to `file`, one per line. The file may be
 * written by a process that has not run yet on a loaded host, so this waits at most
 * `timeoutS` real seconds for `count` lines. `exited` says whether the writer has ended: a
 * writer that has ended without the lines fails at once. Both failures name the file.
 */
export function startedIn(
  file: string,
  opts: { count?: number; timeoutS?: number; exited?: () => boolean } = {},
): Started[] {
  const count = opts.count ?? 1;
  const timeoutS = opts.timeoutS ?? STARTED_WAIT_S;
  const read = () => (existsSync(file) ? parseStarted(readFileSync(file, "utf8")) : []);
  const deadline = systemClock.now() + timeoutS * 1000;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const got = read();
    if (got.length >= count) return got;
    if (opts.exited?.() === true) {
      const again = read();
      if (again.length >= count) return again;
      throw new Error(`the process ended before it wrote ${count} line(s) to ${file}`);
    }
    if (systemClock.now() >= deadline)
      throw new Error(`${file} did not hold ${count} line(s) within ${timeoutS} s`);
    // hygiene-allow timing: a short nap between two reads of a file another process writes.
    Atomics.wait(nap, 0, 0, 25);
  }
}

/**
 * True when process `pid` has ended: it has no /proc entry or is a zombie. Reads /proc, so a
 * caller that blocks its event loop (as `startedIn` does) still sees an exit that is not yet
 * reaped. Where there is no /proc (macOS) only a reaped process is seen: kill 0 finds no
 * process, and an unreaped zombie still answers it.
 */
export function hasEnded(pid: number): boolean {
  if (!existsSync("/proc/self/stat")) return !signalable(pid);
  const entry = `/proc/${pid}/stat`;
  if (!existsSync(entry)) return true;
  const stat = readFileSync(entry, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
}

/**
 * True when a signal can reach `pid`: kill 0 says so without sending one. Only "no such
 * process" (ESRCH) is an answer of no; any other error is thrown.
 */
function signalable(pid: number): boolean {
  let gone = false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ESRCH")) throw e;
    gone = true;
  }
  return !gone;
}

function parseStarted(text: string): Started[] {
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const [pid, startedS] = l.trim().split(/\s+/).map(Number);
      return { pid: pid ?? 0, startedS: startedS ?? 0 };
    });
}

/**
 * True only when a process with this pid is alive and started within 2 s of
 * `startedS`: the same process, not one the system gave the pid to later. A zombie (stat
 * Z) has exited, so it is not running. A test that
 * checks a process was ended asks this, never a bare `kill -0`.
 *
 * The start time is the absolute one `ps` prints (lstart, read as UTC), so no clock is read
 * after the `ps` call and a slow host cannot move the answer.
 */
export async function stillRunning(p: Started): Promise<boolean> {
  const clock = systemClock;
  const res = await run(
    {
      cmd: "ps",
      args: ["-o", "stat=,lstart=", "-p", String(p.pid)],
      purpose: "test: is this process still running",
      timeoutMs: 30_000,
      env: childEnv("/nonexistent/devd-test-home", { TZ: "UTC", LC_ALL: "C" }),
    },
    { clock, logger: new MemoryLogger(clock), onSpawn: recordChild },
  );
  if (!res.ok || res.value.timedOut) throw new Error("ps failed");
  // "S Thu Dec 11 10:00:00 2026": the stat, the weekday, then month, day, time and year.
  const m = /^\s*[^\sZ]\S*\s+\S+\s+(\S+)\s+(\d+)\s+(\d+:\d+:\d+)\s+(\d{4})\s*$/.exec(
    res.value.stdout,
  );
  if (res.value.exitCode !== 0 || m === null) return false;
  const startedS = Date.parse(`${m[1]} ${m[2]} ${m[4]} ${m[3]} UTC`) / 1000;
  return Math.abs(startedS - p.startedS) <= 2;
}
