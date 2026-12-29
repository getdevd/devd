import { readdirSync, readFileSync, statSync } from "node:fs";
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
import type { MachineSession } from "../runner.ts";
import { tmuxName } from "./pane.ts";

const TMUX_TIMEOUT_MS = 10_000;

/**
 * What tmux says when a socket has no server behind it: no server, a socket file that is gone,
 * or one that refuses. Any other connection failure, such as a denied permission, may hide a
 * live session and is an error.
 */
const NO_SERVER =
  /no server running on|error connecting to .*\((no such file or directory|connection refused)\)/i;

export type ScanDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** Where processes are listed; a test points it at a directory of its own. */
  readonly procDir?: string | undefined;
};

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The directory tmux keeps its sockets in: `$TMUX_TMPDIR` or `/tmp`, then `tmux-<uid>`. */
function socketDir(env: ScanDeps["env"]): string {
  // devd-temp-allow: tmux keeps its sockets here; devd only reads the folder.
  const base = env.TMUX_TMPDIR === undefined || env.TMUX_TMPDIR === "" ? "/tmp" : env.TMUX_TMPDIR;
  return join(base, `tmux-${process.getuid?.() ?? 0}`);
}

/** The sockets in tmux's directory; none when the directory does not exist. */
function sockets(env: ScanDeps["env"]): Result<string[], string> {
  const dir = socketDir(env);
  try {
    return ok(readdirSync(dir).map((name) => join(dir, name)));
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return ok([]);
    return err(`could not read the tmux socket directory ${dir}: ${errorText(e)}`);
  }
}

/** The ids of the `devd-<id>` sessions on one socket, whatever the socket is called. */
async function onSocket(socket: string, d: ScanDeps): Promise<Result<string[], string>> {
  const exec = d.exec ?? run;
  const res = await exec(
    {
      cmd: "tmux",
      args: ["-S", socket, "list-sessions", "-F", "#{session_name}"],
      purpose: "worker live: list the tmux sessions on one socket",
      timeoutMs: TMUX_TIMEOUT_MS,
    },
    { clock: d.clock, logger: d.logger },
  );
  if (!res.ok) return err(`could not run tmux on ${socket}: ${describeRun(res.error)}`);
  const out = res.value;
  if (out.timedOut) return err(`tmux did not answer on ${socket} in ${TMUX_TIMEOUT_MS} ms`);
  if (out.exitCode !== 0) {
    // A socket file that outlived its server is not a session.
    if (NO_SERVER.test(out.stderr)) return ok([]);
    return err(`tmux failed on ${socket}: ${out.stderr.trim() || `exit ${out.exitCode}`}`);
  }
  const prefix = tmuxName("");
  return ok(
    out.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith(prefix) && l.length > prefix.length)
      .map((l) => l.slice(prefix.length)),
  );
}

function describeRun(e: RunError): string {
  return e.kind === "spawn-failed" ? e.detail : e.kind;
}

/** The session ids on every tmux socket. A socket that cannot be read fails the whole scan. */
async function tmuxSessions(d: ScanDeps): Promise<Result<MachineSession[], string>> {
  const found = sockets(d.env);
  if (!found.ok) return found;
  const ids = new Set<string>();
  for (const socket of found.value) {
    const res = await onSocket(socket, d);
    if (!res.ok) return res;
    for (const id of res.value) ids.add(id);
  }
  return ok([...ids].map((sessionId) => ({ sessionId, name: null })));
}

/** The value of one variable in a `/proc/<pid>/environ` text, which separates entries by NUL. */
function variable(environ: string, name: string): string | null {
  const prefix = `${name}=`;
  for (const entry of environ.split("\0")) {
    if (entry.startsWith(prefix)) return entry.slice(prefix.length);
  }
  return null;
}

/** The name `sessionName` gives a session of this role, as far as the environment tells. */
function nameFromEnv(environ: string): string | null {
  const role = variable(environ, "DEVD_ROLE");
  const card = variable(environ, "DEVD_CARD");
  const project = variable(environ, "DEVD_PROJECT");
  if (role === "em") return "em";
  if (role === "operator") return "ops";
  if (role === "tl" && project !== null) return `tl:${project}`;
  if (role === "engineer" && card !== null)
    return `${variable(environ, "DEVD_VERIFIER") === "1" ? "ver" : "eng"}:${card}`;
  return null;
}

const errorCode = (e: unknown): string | null =>
  e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : null;

/** Whether an error says the process is gone, so it cannot be a live session. */
const exited = (e: unknown): boolean => errorCode(e) === "ENOENT" || errorCode(e) === "ESRCH";

/**
 * Whether a process of this user refuses its own user the environment. The kernel does this
 * to a process that is not dumpable, such as `(sd-pam)`, which every systemd host runs. A
 * devd session is an ordinary child of devd's launch and is readable. Failing the scan on a
 * refusal would keep every such host busy for good.
 */
const refused = (e: unknown): boolean => errorCode(e) === "EACCES" || errorCode(e) === "EPERM";

/**
 * The environment text of one process of this user: null when it is another user's process,
 * has ended, or refuses its own user; an error for any other failure to read it.
 */
function environOf(proc: string, entry: string): Result<string | null, string> {
  const dir = join(proc, entry);
  try {
    if (statSync(dir).uid !== process.getuid?.()) return ok(null);
    return ok(readFileSync(join(dir, "environ"), "utf8"));
  } catch (e) {
    if (exited(e) || refused(e)) return ok(null);
    return err(`could not read the environment of process ${entry}: ${errorText(e)}`);
  }
}

/**
 * The sessions with a process on this machine, by the `DEVD_SESSION_ID` every session's
 * environment carries. This finds a session that has no tmux pane, such as one started with
 * nohup. A process of another user is not a session of this user, and one that ended during
 * the scan is gone. A process of this user that cannot be read, for a reason other than those
 * two and a refusal, fails the scan.
 */
function processSessions(d: ScanDeps): Result<MachineSession[], string> {
  const proc = d.procDir ?? "/proc";
  let entries: string[];
  try {
    entries = readdirSync(proc);
  } catch (e) {
    return err(`could not list the processes in ${proc}: ${errorText(e)}`);
  }
  const found = new Map<string, MachineSession>();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const read = environOf(proc, entry);
    if (!read.ok) return read;
    const environ = read.value;
    if (environ === null) continue;
    const id = variable(environ, "DEVD_SESSION_ID");
    if (id === null || id === "") continue;
    found.set(id, { sessionId: id, name: nameFromEnv(environ) });
  }
  return ok([...found.values()]);
}

/**
 * Every devd session on this machine, from the machine itself and not from a session row:
 * a `devd-<id>` session on any tmux socket, and any process whose environment names a
 * session. Anything that cannot be read fails the scan, so the list is never shorter than
 * the truth.
 */
export async function scanLiveSessions(d: ScanDeps): Promise<Result<MachineSession[], string>> {
  const tmux = await tmuxSessions(d);
  if (!tmux.ok) return tmux;
  const procs = processSessions(d);
  if (!procs.ok) return procs;
  const byId = new Map<string, MachineSession>();
  for (const s of [...tmux.value, ...procs.value]) {
    const had = byId.get(s.sessionId);
    byId.set(s.sessionId, { sessionId: s.sessionId, name: s.name ?? had?.name ?? null });
  }
  return ok([...byId.values()]);
}

/** Whether a file of one process of this user says it belongs to the session; null when it cannot be read. */
function readProc(
  proc: string,
  entry: string,
  file: string,
  read: (path: string) => string,
): Result<string | null, string> {
  try {
    return ok(read(join(proc, entry, file)));
  } catch (e) {
    if (exited(e) || refused(e)) return ok(null);
    return err(`could not read ${file} of process ${entry}: ${errorText(e)}`);
  }
}

/** Whether the process is of another user, or has ended: it cannot be killed by this user. */
function foreign(proc: string, entry: string): boolean {
  try {
    return statSync(join(proc, entry)).uid !== process.getuid?.();
  } catch {
    return true;
  }
}

/** Whether one process belongs to the session: by its environment, or else by its cgroup. */
function belongs(
  proc: string,
  entry: string,
  sessionId: string,
  unit: string,
  read: (path: string) => string,
): Result<boolean, string> {
  // An unreadable environment proves nothing: the cgroup is read on its own.
  const environ = readProc(proc, entry, "environ", read);
  if (!environ.ok) return environ;
  if (environ.value !== null && variable(environ.value, "DEVD_SESSION_ID") === sessionId)
    return ok(true);
  const cgroup = readProc(proc, entry, "cgroup", read);
  if (!cgroup.ok) return cgroup;
  return ok(cgroup.value?.includes(`/${unit}.service`) ?? false);
}

/**
 * The pids of this user's processes that belong to one session: those in the unit's cgroup
 * and those whose environment names the session id. A process that ended during the scan is
 * skipped; any other unreadable process fails the scan, so the list is never shorter than
 * the truth.
 */
export function sessionPids(
  d: Pick<ScanDeps, "procDir"> & {
    /** Reads one file of a process; a test injects a refusal. Default: the file's text. */
    readonly readFile?: ((path: string) => string) | undefined;
  },
  sessionId: string,
  unit: string,
): Result<number[], string> {
  const read = d.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const proc = d.procDir ?? "/proc";
  let entries: string[];
  try {
    entries = readdirSync(proc);
  } catch (e) {
    return err(`could not list the processes in ${proc}: ${errorText(e)}`);
  }
  const pids: number[] = [];
  for (const entry of entries.filter((e) => /^\d+$/.test(e) && !foreign(proc, e))) {
    const mine = belongs(proc, entry, sessionId, unit, read);
    if (!mine.ok) return mine;
    if (mine.value) pids.push(Number(entry));
  }
  return ok(pids);
}
