import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import {
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../../core/run.ts";
import type { Outside } from "../claude/outside-scan.ts";
import { tmuxName } from "../claude/pane.ts";

const EXEC_TIMEOUT_MS = 10_000;
const COMMAND_MAX = 120;
const AGENTS = new Set(["claude", "codex"]);

/** What tmux says when a socket has no server behind it. */
const NO_SERVER =
  /no server running on|error connecting to .*\((no such file or directory|connection refused)\)/i;

export type MacosOutsideDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
};

export type Proc = { readonly ppid: number; readonly comm: string };

/** The 1-minute load from the text of `sysctl -n vm.loadavg`, e.g. `{ 1.23 4.56 7.89 }`. */
export function parseLoad(text: string): Result<number, string> {
  const m = /^\{\s*(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s*\}$/.exec(text.trim());
  if (m?.[1] === undefined) return err(`vm.loadavg gave "${text.trim()}", not a load`);
  return ok(Number(m[1]));
}

/** The core count from the text of `sysctl -n hw.ncpu`. */
export function parseCores(text: string): Result<number, string> {
  const t = text.trim();
  const cores = /^\d+$/.test(t) ? Number(t) : Number.NaN;
  if (!Number.isInteger(cores) || cores < 1) return err(`hw.ncpu gave "${t}", not a core count`);
  return ok(cores);
}

/** The process table from the text of `ps -A -o pid=,ppid=,comm=`. */
export function parseTable(text: string): Result<Map<number, Proc>, string> {
  const table = new Map<number, Proc>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m === null) return err(`could not parse the process line "${line.trim()}"`);
    table.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] ?? "" });
  }
  if (table.size === 0) return err("ps listed no processes");
  return ok(table);
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
  );
}

/** Runs one command; its stdout, or why it failed. */
export async function stdoutOf(
  d: MacosOutsideDeps,
  cmd: string,
  args: string[],
  purpose: string,
): Promise<Result<RunOutput, string>> {
  const res = await (d.exec ?? run)(
    { cmd, args, env: definedEnv(d.env ?? {}), purpose, timeoutMs: EXEC_TIMEOUT_MS },
    { clock: d.clock, logger: d.logger },
  );
  if (!res.ok) return err(`could not run ${cmd}: ${res.error.kind}`);
  if (res.value.timedOut) return err(`${cmd} ${args.join(" ")} timed out`);
  if (res.value.exitCode !== 0)
    return err(
      `${cmd} ${args.join(" ")} failed: ${res.value.stderr.trim() || `exit ${res.value.exitCode}`}`,
    );
  return ok(res.value);
}

/** The pid of the tmux server behind `devd-<id>`; null when no server runs there. */
export async function serverPid(
  d: MacosOutsideDeps,
  id: string,
): Promise<Result<number | null, string>> {
  const res = await (d.exec ?? run)(
    {
      cmd: "tmux",
      args: ["-L", tmuxName(id), "display-message", "-p", "#{pid}"],
      env: definedEnv(d.env ?? {}),
      purpose: "worker live: find the tmux server of one session",
      timeoutMs: EXEC_TIMEOUT_MS,
    },
    { clock: d.clock, logger: d.logger },
  );
  if (!res.ok) return err(`could not run tmux for session ${id}: ${res.error.kind}`);
  const out = res.value;
  if (out.timedOut) return err(`tmux did not answer for session ${id}`);
  if (out.exitCode !== 0) {
    if (NO_SERVER.test(out.stderr)) return ok(null);
    return err(`tmux failed for session ${id}: ${out.stderr.trim() || `exit ${out.exitCode}`}`);
  }
  const pid = Number(out.stdout.trim().split("\n")[0]);
  if (!Number.isInteger(pid) || pid < 1) return err(`tmux gave no server pid for session ${id}`);
  return ok(pid);
}

/** Every process below `server` in the parent chain, in pid order; the server is not one. */
export function descendantsOf(table: Map<number, Proc>, server: number): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, p] of table) children.set(p.ppid, [...(children.get(p.ppid) ?? []), pid]);
  const found: number[] = [];
  const queue = [server];
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    for (const child of children.get(at) ?? []) {
      if (child === server || found.includes(child)) continue;
      found.push(child);
      queue.push(child);
    }
  }
  return found.sort((a, b) => a - b);
}

/** Whether `pid` descends from one of `servers`; an error when a parent is missing. */
function ownedBy(
  table: Map<number, Proc>,
  servers: Set<number>,
  pid: number,
): Result<boolean, string> {
  let at = pid;
  for (let hops = 0; hops <= table.size; hops++) {
    if (servers.has(at)) return ok(true);
    const cur = table.get(at);
    if (cur === undefined) break;
    if (cur.ppid === 0) return ok(false);
    at = cur.ppid;
  }
  return err(`could not read the parent chain of process ${pid}`);
}

/** The agent processes that no listed session owns, in pid order. */
export function foreignAgents(
  table: Map<number, Proc>,
  servers: Set<number>,
): Result<Outside["foreign"], string> {
  const foreign: Outside["foreign"] = [];
  for (const [pid, p] of table) {
    if (!AGENTS.has(p.comm.slice(p.comm.lastIndexOf("/") + 1))) continue;
    const owned = ownedBy(table, servers, pid);
    if (!owned.ok) return owned;
    if (!owned.value) foreign.push({ pid, command: p.comm.slice(0, COMMAND_MAX) });
  }
  return ok(foreign.sort((a, b) => a.pid - b.pid));
}

/**
 * The work this Mac runs outside the sessions named by `sessionIds`: the `claude` or `codex`
 * processes that do not descend from a session's tmux server, the 1-minute load and the core
 * count. Anything that cannot be read is an error, never an empty answer.
 */
export async function scanOutsideMacos(
  d: MacosOutsideDeps,
  sessionIds: readonly string[],
): Promise<Result<Outside, string>> {
  const ps = await stdoutOf(
    d,
    "ps",
    ["-A", "-o", "pid=,ppid=,comm="],
    "worker live: list processes",
  );
  if (!ps.ok) return ps;
  const table = parseTable(ps.value.stdout);
  if (!table.ok) return table;
  const servers = new Set<number>();
  for (const id of sessionIds) {
    const pid = await serverPid(d, id);
    if (!pid.ok) return pid;
    if (pid.value !== null) servers.add(pid.value);
  }
  const foreign = foreignAgents(table.value, servers);
  if (!foreign.ok) return foreign;
  const loadOut = await stdoutOf(d, "sysctl", ["-n", "vm.loadavg"], "worker live: read the load");
  if (!loadOut.ok) return loadOut;
  const load1 = parseLoad(loadOut.value.stdout);
  if (!load1.ok) return load1;
  const coresOut = await stdoutOf(d, "sysctl", ["-n", "hw.ncpu"], "worker live: count cores");
  if (!coresOut.ok) return coresOut;
  const cores = parseCores(coresOut.value.stdout);
  if (!cores.ok) return cores;
  return ok({ foreign: foreign.value, load1: load1.value, cores: cores.value });
}
