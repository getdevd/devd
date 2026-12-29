import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../../core/run.ts";
import type { MachineSession } from "../runner.ts";
import { hashSessionSecret } from "../secret.ts";
import { descendantsOf, parseTable, serverPid, stdoutOf } from "./outside-scan.ts";

const PS_TIMEOUT_MS = 10_000;

export type PsScanDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  /** Starts a process. Tests pass a fake, so no real `ps` runs. */
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** The user whose processes are listed. Default: this process's user. */
  readonly uid?: number | undefined;
  /** Where the `members-<id>` registry files are. Without it the registry is not read. */
  readonly lockDir?: string | undefined;
};

/** One process: its pid and the line of text after it (the command, then the environment). */
type PsLine = { readonly pid: number; readonly text: string };

/**
 * The value of the LAST whole token `name=<value>` in a line. `ps -E` prints the environment
 * after the arguments with no marker between them, so the last token is the environment's
 * and text in the arguments never wins. A token inside another word does not count.
 */
function lastToken(text: string, name: string): string | null {
  const prefix = `${name}=`;
  let value: string | null = null;
  for (const token of text.split(/\s+/)) {
    if (token.startsWith(prefix) && token.length > prefix.length)
      value = token.slice(prefix.length);
  }
  return value;
}

/** Match the live process's own attempt secret; PID/start-second reuse alone is insufficient. */
export function processAttemptMatches(
  output: string,
  start: string,
  sessionId: string,
  hash: string,
): boolean {
  const line = output.trim();
  if (line.includes("\n") || !line.startsWith(`${start} `)) return false;
  const text = line.slice(start.length);
  const secret = lastToken(text, "DEVD_SESSION_SECRET");
  return (
    lastToken(text, "DEVD_SESSION_ID") === sessionId &&
    secret !== null &&
    /^[a-f0-9]{64}$/.test(secret) &&
    hashSessionSecret(secret) === hash
  );
}

/** The name `sessionName` gives a session of this role, as far as the environment tells. */
function nameFromLine(text: string): string | null {
  const role = lastToken(text, "DEVD_ROLE");
  const card = lastToken(text, "DEVD_CARD");
  const project = lastToken(text, "DEVD_PROJECT");
  if (role === "em") return "em";
  if (role === "tl" && project !== null) return `tl:${project}`;
  if (role === "engineer" && card !== null)
    return `${lastToken(text, "DEVD_VERIFIER") === "1" ? "ver" : "eng"}:${card}`;
  return null;
}

function parse(stdout: string): PsLine[] {
  const lines: PsLine[] = [];
  for (const raw of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(raw);
    if (m?.[1] !== undefined) lines.push({ pid: Number(m[1]), text: m[2] ?? "" });
  }
  return lines;
}

/**
 * Every process of this user with its command and environment; a `ps` that fails is an error.
 * With `strict`, an output that the run cut short is an error too, as the list may omit a session.
 */
async function listProcesses(d: PsScanDeps, strict = false): Promise<Result<PsLine[], string>> {
  const exec = d.exec ?? run;
  const uid = d.uid ?? process.getuid?.() ?? 0;
  const res = await exec(
    {
      cmd: "ps",
      args: ["-E", "-ww", "-o", "pid=,command=", "-U", String(uid)],
      purpose: "session: list the processes with their environment",
      timeoutMs: PS_TIMEOUT_MS,
    },
    { clock: d.clock, logger: d.logger },
  );
  if (!res.ok) return err(`could not run ps: ${describeRunError(res.error)}`);
  if (res.value.timedOut) return err(`ps did not answer in ${PS_TIMEOUT_MS} ms`);
  if (res.value.exitCode !== 0) {
    const why = res.value.stderr.trim();
    return err(`ps failed: ${why || `exit ${res.value.exitCode ?? res.value.signal}`}`);
  }
  if (strict && res.value.truncated) return err("the ps output was cut short");
  return ok(parse(res.value.stdout));
}

/** The registry lines of a session; a missing file has none. */
function readRegistry(lockDir: string, sessionId: string): Result<PsLine[], string> {
  try {
    return ok(parse(readFileSync(join(lockDir, `members-${sessionId}`), "utf8")));
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return ok([]);
    return err(`could not read the registry: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** One launch's registered pid and start time; never use another attempt's registry. */
export function attemptMember(
  lockDir: string,
  sessionId: string,
  hash: string,
): Result<{ readonly pid: number; readonly start: string } | null, string> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return err("invalid attempt identity");
  try {
    const text = readFileSync(join(lockDir, `members-${sessionId}-${hash}`), "utf8").trim();
    const member = /^(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/.exec(
      text,
    );
    if (member === null || member[1] === undefined || member[2] === undefined)
      return err("invalid or ambiguous process registry");
    const pid = Number(member[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return err("invalid registered pid");
    return ok({ pid, start: member[2] });
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return ok(null);
    return err(
      `could not read the attempt registry: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** The `lstart` of a pid now, or "" when the process is gone. */
async function startOf(d: PsScanDeps, pid: number): Promise<Result<string, string>> {
  const exec = d.exec ?? run;
  const res = await exec(
    {
      cmd: "ps",
      args: ["-o", "lstart=", "-p", String(pid)],
      purpose: "session: check a registered process",
      timeoutMs: PS_TIMEOUT_MS,
    },
    { clock: d.clock, logger: d.logger },
  );
  if (!res.ok) return err(`could not run ps: ${describeRunError(res.error)}`);
  if (res.value.timedOut) return err(`ps did not answer in ${PS_TIMEOUT_MS} ms`);
  // `ps -p` exits 1 with no output for a pid that is gone.
  return ok(res.value.stdout.trim());
}

/**
 * The pids in `<lockDir>/members-<id>` whose `lstart` still equals the recorded one. A pid that
 * is gone, or that another process now holds, is dropped.
 */
async function registryPids(d: PsScanDeps, sessionId: string): Promise<Result<number[], string>> {
  if (d.lockDir === undefined) return ok([]);
  const lines = readRegistry(d.lockDir, sessionId);
  if (!lines.ok) return lines;
  const pids: number[] = [];
  for (const line of lines.value) {
    const now = await startOf(d, line.pid);
    if (!now.ok) return now;
    if (now.value !== "" && now.value === line.text.trim()) pids.push(line.pid);
  }
  return ok(pids);
}

/** A process of the session's tmux tree and its start time at the read. */
export type TreeMember = { readonly pid: number; readonly start: string };

/**
 * Every descendant of the session's tmux server with its start time now. macOS hides the
 * environment of its own programs (`/bin/sh`, `sleep`), but the parent chain is visible for
 * all of them. No server is no descendants; a failed read is an error.
 */
export async function treeMembers(
  d: PsScanDeps & { readonly env?: Readonly<Record<string, string | undefined>> | undefined },
  sessionId: string,
): Promise<Result<TreeMember[], string>> {
  const server = await serverPid(d, sessionId);
  if (!server.ok) return server;
  if (server.value === null) return ok([]);
  const ps = await stdoutOf(
    d,
    "ps",
    ["-A", "-o", "pid=,ppid=,comm="],
    "session: list the process table",
  );
  if (!ps.ok) return ps;
  const table = parseTable(ps.value.stdout);
  if (!table.ok) return table;
  const members: TreeMember[] = [];
  for (const pid of descendantsOf(table.value, server.value)) {
    const start = await startOf(d, pid);
    if (!start.ok) return start;
    if (start.value !== "") members.push({ pid, start: start.value });
  }
  return ok(members);
}

/** The members whose start time is still the one read; a gone or reused pid is dropped. */
export async function sameMembers(
  d: PsScanDeps,
  members: readonly TreeMember[],
): Promise<Result<number[], string>> {
  const pids: number[] = [];
  for (const m of members) {
    const now = await startOf(d, m.pid);
    if (!now.ok) return now;
    if (now.value === m.start) pids.push(m.pid);
  }
  return ok(pids);
}

/**
 * The pids of this user's processes whose environment names the session, and the registered
 * members that are still the same process, in pid order.
 */
export async function sessionPids(
  d: PsScanDeps,
  sessionId: string,
): Promise<Result<number[], string>> {
  const found = await listProcesses(d);
  if (!found.ok) return found;
  const pids = found.value
    .filter((l) => lastToken(l.text, "DEVD_SESSION_ID") === sessionId)
    .map((l) => l.pid);
  const members = await registryPids(d, sessionId);
  if (!members.ok) return members;
  return ok([...new Set([...pids, ...members.value])].sort((a, b) => a - b));
}

/** The sessions with a process of this user, each once, by the last `DEVD_SESSION_ID` of a line. */
export async function machineSessions(
  d: PsScanDeps,
  strict = false,
): Promise<Result<MachineSession[], string>> {
  const found = await listProcesses(d, strict);
  if (!found.ok) return found;
  const byId = new Map<string, MachineSession>();
  for (const l of [...found.value].sort((a, b) => a.pid - b.pid)) {
    const id = lastToken(l.text, "DEVD_SESSION_ID");
    if (id === null) continue;
    byId.set(id, { sessionId: id, name: nameFromLine(l.text) ?? byId.get(id)?.name ?? null });
  }
  return ok([...byId.values()]);
}
