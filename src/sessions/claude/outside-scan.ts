import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
import { tmuxName } from "./pane.ts";

const EXEC_TIMEOUT_MS = 10_000;
const COMMAND_MAX = 120;
const AGENTS = new Set(["claude", "codex"]);

/** What tmux says when a socket has no server behind it. */
const NO_SERVER =
  /no server running on|error connecting to .*\((no such file or directory|connection refused)\)/i;

export type OutsideDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  /** devd's environment, for the tmux lookup (it names the socket directory). */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** Where processes are listed; a test points it at a directory of its own. */
  readonly procDir?: string | undefined;
  /** Where the load average is read; a test points it at a file of its own. */
  readonly loadavgPath?: string | undefined;
  /** How a file of the process directory is read; a test makes it throw. */
  readonly readText?: ((path: string) => string) | undefined;
};

type ReadText = (path: string) => string;
const readUtf8: ReadText = (path) => readFileSync(path, "utf8");

/** Work on the machine that no devd 1.5 session owns. */
export type Outside = {
  readonly foreign: { pid: number; command: string }[];
  readonly load1: number;
  readonly cores: number;
};

type Proc = { readonly ppid: number; readonly comm: string };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const gone = (e: unknown): boolean =>
  e instanceof Error && "code" in e && (e.code === "ENOENT" || e.code === "ESRCH");

/** `comm` and parent pid from the text of `/proc/<pid>/stat`, whose name field may hold spaces. */
function parseStat(text: string): Proc | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const rest = text
    .slice(close + 1)
    .trim()
    .split(" ");
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? { ppid, comm: text.slice(open + 1, close) } : null;
}

/** Every process of the machine. A process that ends during the read is skipped. */
function processTable(proc: string, read: ReadText): Result<Map<number, Proc>, string> {
  let entries: string[];
  try {
    entries = readdirSync(proc);
  } catch (e) {
    return err(`could not list the processes in ${proc}: ${errorText(e)}`);
  }
  const table = new Map<number, Proc>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const parsed = parseStat(read(join(proc, entry, "stat")));
      if (parsed === null) return err(`could not parse the state of process ${entry}`);
      table.set(Number(entry), parsed);
    } catch (e) {
      if (gone(e)) continue;
      return err(`could not read the state of process ${entry}: ${errorText(e)}`);
    }
  }
  return ok(table);
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
  );
}

/**
 * The command line of one process, cut to 120 characters; its executable name when the line is
 * empty. Null when the process ended. A line that cannot be read for any other reason is an error.
 */
function commandOf(
  proc: string,
  pid: number,
  comm: string,
  read: ReadText,
): Result<string | null, string> {
  try {
    const text = read(join(proc, String(pid), "cmdline"))
      .split("\0")
      .join(" ")
      .trim();
    return ok((text === "" ? comm : text).slice(0, COMMAND_MAX));
  } catch (e) {
    if (gone(e)) return ok(null);
    return err(`could not read the command line of process ${pid}: ${errorText(e)}`);
  }
}

/** The pid of the tmux server behind `devd-<id>`; null when no server runs there. */
async function serverPid(d: OutsideDeps, id: string): Promise<Result<number | null, string>> {
  const res = await (d.exec ?? run)(
    {
      cmd: "tmux",
      args: ["-L", tmuxName(id), "list-sessions", "-F", "#{pid}"],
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

/**
 * The tmux sessions on the default socket, which a person's own work uses; devd sessions
 * each have a socket of their own. One entry per session, with the server pid.
 */
async function personalTmux(d: OutsideDeps): Promise<Result<Outside["foreign"], string>> {
  const res = await (d.exec ?? run)(
    {
      cmd: "tmux",
      args: ["list-sessions", "-F", "#{pid} #{session_name}"],
      // TMUX would point tmux at the socket of the session devd runs in, not the default one.
      env: { ...definedEnv(d.env ?? {}), TMUX: "" },
      purpose: "worker live: find tmux sessions outside devd",
      timeoutMs: EXEC_TIMEOUT_MS,
    },
    { clock: d.clock, logger: d.logger },
  );
  if (!res.ok) return err(`could not run tmux: ${res.error.kind}`);
  const out = res.value;
  if (out.timedOut) return err("tmux did not answer");
  if (out.exitCode !== 0) {
    if (NO_SERVER.test(out.stderr)) return ok([]);
    return err(`tmux failed: ${out.stderr.trim() || `exit ${out.exitCode}`}`);
  }
  const found: Outside["foreign"] = [];
  for (const line of out.stdout.split("\n")) {
    const m = /^(\d+) (.+)$/.exec(line.trim());
    if (m?.[1] !== undefined && m[2] !== undefined)
      found.push({ pid: Number(m[1]), command: `tmux session ${m[2]}`.slice(0, COMMAND_MAX) });
  }
  return ok(found);
}

async function coreCount(d: OutsideDeps): Promise<Result<number, string>> {
  const res = await (d.exec ?? run)(
    { cmd: "nproc", args: [], purpose: "worker live: count cores", timeoutMs: EXEC_TIMEOUT_MS },
    { clock: d.clock, logger: d.logger },
  );
  if (!res.ok) return err(`could not run nproc: ${res.error.kind}`);
  if (res.value.timedOut || res.value.exitCode !== 0) return err("nproc failed");
  const text = res.value.stdout.trim();
  const cores = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(cores) || cores < 1) return err(`nproc gave "${text}", not a core count`);
  return ok(cores);
}

function loadOne(path: string): Result<number, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    return err(`could not read ${path}: ${errorText(e)}`);
  }
  const first = text.trim().split(/\s+/)[0] ?? "";
  const load = /^\d+(\.\d+)?$/.test(first) ? Number(first) : Number.NaN;
  if (!Number.isFinite(load) || load < 0) return err(`${path} gave "${first}", not a load`);
  return ok(load);
}

/**
 * Whether the process `pid` descends from one of `servers`. An error when a parent in its
 * chain is missing from the table, so its owner is unknown.
 */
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

/** The pids of the tmux servers of the sessions, or why they are unknown. */
async function serverPids(
  d: OutsideDeps,
  sessionIds: readonly string[],
): Promise<Result<Set<number>, string>> {
  const servers = new Set<number>();
  for (const id of sessionIds) {
    const pid = await serverPid(d, id);
    if (!pid.ok) return pid;
    if (pid.value !== null) servers.add(pid.value);
  }
  return ok(servers);
}

/** The agent processes that no listed session owns, in pid order. */
function foreignAgents(
  proc: string,
  read: ReadText,
  table: Map<number, Proc>,
  servers: Set<number>,
): Result<Outside["foreign"], string> {
  const foreign: Outside["foreign"] = [];
  for (const [pid, p] of table) {
    if (!AGENTS.has(p.comm)) continue;
    const owned = ownedBy(table, servers, pid);
    if (!owned.ok) return owned;
    if (owned.value) continue;
    const command = commandOf(proc, pid, p.comm, read);
    if (!command.ok) return command;
    if (command.value !== null) foreign.push({ pid, command: command.value });
  }
  return ok(foreign.sort((a, b) => a.pid - b.pid));
}

/**
 * The work this machine runs outside the devd 1.5 sessions named by `sessionIds`: each
 * `claude` or `codex` process that does not descend from the tmux server of one of them,
 * each tmux session on the default socket (a person's own work), and the 1-minute load with the core count. Anything that cannot be read, including the
 * parent chain of an agent process, is an error, never an empty answer.
 */
export async function scanOutside(
  d: OutsideDeps,
  sessionIds: readonly string[],
): Promise<Result<Outside, string>> {
  const proc = d.procDir ?? "/proc";
  const read = d.readText ?? readUtf8;
  const table = processTable(proc, read);
  if (!table.ok) return table;
  const servers = await serverPids(d, sessionIds);
  if (!servers.ok) return servers;
  const foreign = foreignAgents(proc, read, table.value, servers.value);
  if (!foreign.ok) return foreign;
  const personal = await personalTmux(d);
  if (!personal.ok) return personal;
  const load1 = loadOne(d.loadavgPath ?? "/proc/loadavg");
  if (!load1.ok) return load1;
  const cores = await coreCount(d);
  if (!cores.ok) return cores;
  return ok({
    foreign: [...foreign.value, ...personal.value],
    load1: load1.value,
    cores: cores.value,
  });
}
