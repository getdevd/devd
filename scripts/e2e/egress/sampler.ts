/**
 * Samples /proc every 5 ms for the processes of one uid and logs {t, pid, start, exe, cgroup, argv}
 * the first time it sees each process, and {pid, start, end} when the process is gone. The checker uses it to find the systemd unit and the real
 * tool of each audited connect: audit records carry neither.
 *
 * usage: bun sampler.ts --uid <uid> --log <file>
 */
import { appendFileSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { systemClock } from "../../../src/core/clock.ts";

const { values } = parseArgs({ options: { uid: { type: "string" }, log: { type: "string" } } });
if (!values.uid || !values.log) {
  process.stderr.write("usage: sampler.ts --uid <uid> --log <file>\n");
  process.exit(2);
}
const uid = Number(values.uid);
const log = values.log;
/** Boot time in ms since the epoch, to turn a process start (clock ticks since boot) into a time. */
const bootMs = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1] ?? 0) * 1000;
const TICK_MS = 10; // CLK_TCK is 100 on Linux.
/** The live processes of the uid, by `pid:start`. */
const live = new Map<string, { pid: number; start: number; exe: string }>();

/** One row of a live process; every field is read before the row is used. */
function rowOf(name: string, ppid: number, start: number) {
  const cgroup = readFileSync(`/proc/${name}/cgroup`, "utf8").trim().split("::")[1] ?? "";
  const argv = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
  const exe = readlinkSync(`/proc/${name}/exe`);
  return { t: systemClock.now(), pid: Number(name), ppid, start, exe, cgroup, argv };
}

/**
 * Logs a process the first time it is seen, and again when it runs a new program: a process
 * caught between fork and exec has the exe of its parent, and a connect names the exe it was
 * made with. The process counts as live only after the row is written, so a transient read
 * error is retried at the next sample.
 */
function record(name: string, ppid: number, start: number, key: string): void {
  const known = live.get(key);
  if (known !== undefined && readlinkSync(`/proc/${name}/exe`) === known.exe) return;
  const row = rowOf(name, ppid, start);
  appendFileSync(log, `${JSON.stringify(row)}\n`);
  live.set(key, { pid: row.pid, start, exe: row.exe });
}

function sample(): void {
  const now = new Set<string>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (statSync(`/proc/${name}`).uid !== uid) continue;
      const fields = readFileSync(`/proc/${name}/stat`, "utf8").split(") ")[1]?.split(" ") ?? [];
      const start = bootMs + Number(fields[19] ?? 0) * TICK_MS;
      const key = `${name}:${start}`;
      now.add(key);
      record(name, Number(fields[1] ?? 0), start, key);
    } catch {
      // The process ended between the listing and the read.
    }
  }
  recordEnds(now);
}

/**
 * A process that is gone gets an end row: its lifetime is [start, end], so a reused pid is
 * never taken for it.
 */
function recordEnds(now: Set<string>): void {
  for (const [key, p] of live) {
    if (now.has(key)) continue;
    live.delete(key);
    appendFileSync(
      log,
      `${JSON.stringify({ pid: p.pid, start: p.start, end: systemClock.now() })}\n`,
    );
  }
}

function tick(): void {
  sample();
  systemClock.timer(5, tick);
}
tick();
