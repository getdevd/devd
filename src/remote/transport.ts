import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { CALL_STEP_VARIABLE, currentCallContext, stepOfEnv, verbOf } from "../core/call-context.ts";
import type { Clock } from "../core/clock.ts";
import { HQ_MACHINE, type SshTarget } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import { type RunDeps, type RunError, type RunOutput, type RunRequest, run } from "../core/run.ts";
import { heldReason, noteFailed, noteStarted } from "./reach-record.ts";

/** Why a command could not be run on a machine, or ran into a failure of the path to it. */
export type TransportError =
  | { readonly kind: "unknown-machine"; readonly machine: string }
  | { readonly kind: "invalid-request"; readonly detail: string }
  /** The `ssh` or local program cannot start. */
  | { readonly kind: "spawn-failed"; readonly executable: string; readonly detail: string }
  | { readonly kind: "unreachable"; readonly detail: string }
  | { readonly kind: "key-rejected"; readonly detail: string }
  | { readonly kind: "host-key-changed"; readonly detail: string }
  | { readonly kind: "timeout"; readonly timeoutMs: number };

/**
 * Runs `devd <args>` on HQ as the caller of this session; `env` adds variables to that call
 * and `stdin` is the input of `devd`.
 */
export type HqCall = (
  args: readonly string[],
  opts: {
    readonly timeoutMs: number;
    readonly env?: Readonly<Record<string, string>>;
    readonly stdin?: string;
  },
) => Promise<Result<RunOutput, TransportError>>;

export type ExecOptions = {
  readonly timeoutMs: number;
  readonly maxOutputBytes?: number;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
};

/**
 * Runs one command on a machine. A command that ran and exited non-zero is an `ok` result
 * with its exit code; an error means the command did not run, or the path to it failed.
 */
export interface Transport {
  exec(
    machine: string,
    argv: readonly string[],
    opts: ExecOptions,
  ): Promise<Result<RunOutput, TransportError>>;
  /**
   * Why worker calls to the machine should not run now, or null. A recent call there could
   * not start its command and no later one could. Absent: never held.
   */
  held?(machine: string): string | null;
}

/** The machines devd knows, read on every call so an edit to the file shows at once. */
type MachineList = () => Readonly<Record<string, { readonly ssh?: SshTarget | undefined }>>;

export type TransportDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  /** The process runner. Default: run(). Tests pass a recording one. */
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** The environment of the process started. Default: this process's. */
  readonly env?: Readonly<Record<string, string>> | undefined;
};

export type SshDeps = TransportDeps & {
  readonly machines: MachineList;
  /** The devd home: `known_hosts` is kept there, apart from the user's own. */
  readonly home: string;
};

/** What the remote shell prints first, so ssh's own failures never depend on its wording. */
const START_MARKER = "devd-remote-started";

/** Each word in single quotes, joined by spaces: the remote shell expands nothing. */
function shellCommand(argv: readonly string[]): string {
  const words = argv.map((w) => `'${w.replaceAll("'", "'\\''")}'`).join(" ");
  const step = currentCallContext()?.step;
  const carried = step && stepOfEnv({ [CALL_STEP_VARIABLE]: step }) !== null;
  const prefix = carried ? `${CALL_STEP_VARIABLE}='${step}' ` : "";
  return `printf '${START_MARKER}\\n' >&2; ${prefix}${words}`;
}

/**
 * The variable that names a process's own set of shared connections. A service whose processes
 * the service manager kills together when it ends sets it, so that no other command shares a
 * connection that dies with the service: an ssh call in flight on a killed connection fails.
 */
export const SSH_SOCKET_SCOPE_VARIABLE = "DEVD_SSH_SOCKET_SCOPE";
const SCOPE = /^[a-z0-9-]{1,16}$/;

/** The scope the environment names; null when it names none, or one that is not a plain name. */
function socketScope(deps: TransportDeps): string | null {
  const scope = (deps.env ?? process.env)[SSH_SOCKET_SCOPE_VARIABLE];
  return scope !== undefined && SCOPE.test(scope) ? scope : null;
}

/** Where the shared connections' sockets live: under the devd home, apart from the user's own. */
function socketDir(home: string, scope: string | null): string {
  return scope === null ? join(home, "ssh") : join(home, "ssh", scope);
}

/**
 * Creates the socket directory as 0700 when it is missing: a socket there is an open, logged-in
 * connection to a worker, so other users must not reach it. An existing directory keeps its mode.
 * A directory that cannot be made is left to ssh: it then exits 255 naming the socket path, and
 * that is read as an ssh failure like any other.
 */
async function ensureSocketDir(home: string, scope: string | null): Promise<void> {
  const dir = socketDir(home, scope);
  try {
    // mkdir applies the umask to the mode, so a directory it made is set to 0700 again.
    if ((await mkdir(dir, { recursive: true, mode: 0o700 })) !== undefined) await chmod(dir, 0o700);
  } catch {
    // ssh reports the unusable path itself; see above.
  }
}

/** The smallest Unix socket path limit (macOS 104 bytes; Linux allows 108), counting the NUL. */
const SOCKET_PATH_MAX = 104;
/** `%C` expands to 40 hex characters; ssh first binds a temporary name with 17 more. */
const SOCKET_NAME_BYTES = 40 + 17;

/**
 * The connection-sharing options. When the socket path under `home` cannot fit, sharing is
 * turned off outright, so a `ControlPath` in the operator's own ssh config cannot share one.
 */
function sharing(home: string, scope: string | null): string[] {
  const dir = socketDir(home, scope);
  if (Buffer.byteLength(dir) + 1 + SOCKET_NAME_BYTES + 1 > SOCKET_PATH_MAX) {
    return ["-o", "ControlPath=none"];
  }
  return [
    "-o",
    "ControlMaster=auto",
    "-o",
    `ControlPath=${join(dir, "%C")}`,
    "-o",
    "ControlPersist=60s",
  ];
}

/**
 * The ssh arguments for one machine and one command. The first call to a machine starts a
 * master connection that later calls share for 60 s after the last one ends, so only the first
 * pays for connect and login. `%C` is a 40-character hash of the connection. When the socket
 * path cannot fit the Unix socket limit, each call opens its own connection as before.
 */
function sshArgs(
  target: SshTarget,
  home: string,
  argv: readonly string[],
  share: readonly string[],
): string[] {
  return [
    "-i",
    target.key,
    ...(target.port === undefined ? [] : ["-p", String(target.port)]),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `UserKnownHostsFile=${join(home, "known_hosts")}`,
    "-o",
    "ConnectTimeout=10",
    ...share,
    `${target.user}@${target.host}`,
    "--",
    shellCommand(argv),
  ];
}

function invalid(argv: readonly string[], opts: ExecOptions): TransportError | null {
  if (argv.length === 0 || argv[0] === "")
    return { kind: "invalid-request", detail: "the command is empty" };
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0)
    return { kind: "invalid-request", detail: "timeoutMs must be a positive integer" };
  return null;
}

function fromRunError(error: RunError): TransportError {
  switch (error.kind) {
    case "no-timeout":
      return { kind: "invalid-request", detail: "no timeout" };
    case "invalid-request":
      return { kind: "invalid-request", detail: error.detail };
    case "spawn-failed":
      return { kind: "spawn-failed", executable: error.executable, detail: error.detail };
    default:
      return assertNever(error);
  }
}

/** Runs the request; null when the caller cancelled it before it began. */
async function runOnce(
  deps: TransportDeps,
  req: RunRequest,
  opts: ExecOptions,
): Promise<Result<RunOutput, RunError> | null> {
  if (opts.signal?.aborted) return null;
  return (deps.exec ?? run)(
    { ...req, ...(deps.env === undefined ? {} : { env: { ...deps.env } }) },
    { clock: deps.clock, logger: deps.logger, ...(opts.signal ? { signal: opts.signal } : {}) },
  );
}

/** The transport result of a run: a cancel or a timeout is `timeout`, whatever the output. */
function finish(
  res: Result<RunOutput, RunError> | null,
  opts: ExecOptions,
): Result<RunOutput, TransportError> {
  if (res === null || opts.signal?.aborted)
    return err({ kind: "timeout", timeoutMs: opts.timeoutMs });
  if (!res.ok) return err(fromRunError(res.error));
  if (res.value.timedOut) return err({ kind: "timeout", timeoutMs: opts.timeoutMs });
  return ok(res.value);
}

/** Runs the argv on this machine. */
export function localTransport(deps: TransportDeps): Transport {
  return {
    async exec(machine, argv, opts) {
      const bad = invalid(argv, opts);
      if (bad !== null) return err(bad);
      const [cmd = "", ...args] = argv;
      return runOnce(
        deps,
        {
          cmd,
          args,
          purpose: `transport: ${cmd} on ${machine}`,
          verb: verbOf(argv),
          timeoutMs: opts.timeoutMs,
          ...(opts.maxOutputBytes === undefined ? {} : { maxOutputBytes: opts.maxOutputBytes }),
          ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
        },
        opts,
      ).then((res) => finish(res, opts));
    },
  };
}

/** Lines of `text`, and whether one of them is exactly the start marker (that one is dropped). */
function takeMarker(stderr: string): { found: boolean; rest: string } {
  const lines = stderr.split("\n");
  const at = lines.indexOf(START_MARKER);
  if (at < 0) return { found: false, rest: stderr };
  lines.splice(at, 1);
  return { found: true, rest: lines.join("\n") };
}

/** ssh's own message; ssh can exit 255 and print nothing, and a blank one names no cause. */
function sshDetail(stderr: string): string {
  return stderr.trim() || "ssh exited 255 and printed no message";
}

function sshFailure(stderr: string): TransportError {
  const detail = sshDetail(stderr);
  if (stderr.includes("Permission denied (")) return { kind: "key-rejected", detail };
  if (stderr.includes("REMOTE HOST IDENTIFICATION HAS CHANGED"))
    return { kind: "host-key-changed", detail };
  return { kind: "unreachable", detail };
}

/** The ssh result read through the start marker, which is dropped from stderr. */
function fromSsh(res: Result<RunOutput, TransportError>): Result<RunOutput, TransportError> {
  if (!res.ok) return res;
  const marker = takeMarker(res.value.stderr);
  // Exit 255 is ssh's own failure code. Without the marker the remote command never ran.
  if (res.value.exitCode === 255 && !marker.found) return err(sshFailure(res.value.stderr));
  return ok({ ...res.value, stderr: marker.rest });
}

/** Runs the argv on a machine of the list over plain SSH. */
export function sshTransport(deps: SshDeps): Transport {
  return {
    async exec(machine, argv, opts) {
      const bad = invalid(argv, opts);
      if (bad !== null) return err(bad);
      const entry = Object.hasOwn(deps.machines(), machine) ? deps.machines()[machine] : undefined;
      if (entry === undefined) return err({ kind: "unknown-machine", machine });
      const target = entry.ssh;
      if (target === undefined)
        return err({ kind: "invalid-request", detail: `machine "${machine}" has no ssh` });
      const scope = socketScope(deps);
      await ensureSocketDir(deps.home, scope);
      const begin = deps.clock.now();
      const share = sharing(deps.home, scope);
      const connect = (options: readonly string[], timeoutMs: number) =>
        runOnce(
          deps,
          {
            cmd: "ssh",
            args: sshArgs(target, deps.home, argv, options),
            purpose: `transport: ${argv[0]} on ${machine}`,
            verb: verbOf(argv),
            timeoutMs,
            ...(opts.maxOutputBytes === undefined ? {} : { maxOutputBytes: opts.maxOutputBytes }),
            ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
          },
          { ...opts, timeoutMs },
        );
      let raw = await connect(share, opts.timeoutMs);
      const remaining = opts.timeoutMs - (deps.clock.now() - begin);
      // OpenSSH binds the local control socket before it starts the remote command.
      // A read-only session can connect directly without writing to the devd home.
      if (
        share.includes("ControlMaster=auto") &&
        raw?.ok === true &&
        raw.value.exitCode === 255 &&
        !raw.value.timedOut &&
        !takeMarker(raw.value.stderr).found &&
        /^unix_listener: cannot bind to path .+: (Read-only file system|Permission denied)$/m.test(
          raw.value.stderr,
        ) &&
        remaining > 0
      ) {
        raw = await connect(["-o", "ControlPath=none"], remaining);
      }
      if (raw?.ok === true) note(deps, machine, begin, raw.value, opts);
      return fromSsh(finish(raw, opts));
    },
    held: (machine) => heldReason(deps.home, machine, deps.clock.now()),
  };
}

/**
 * Records whether ssh started the command. The marker says it did, whatever the exit code or
 * timeout. Exit 255 or a timeout without the marker says it did not.
 */
function note(deps: SshDeps, machine: string, begin: number, out: RunOutput, opts: ExecOptions) {
  const end = deps.clock.now();
  if (takeMarker(out.stderr).found) noteStarted(deps.home, machine, end);
  else if (out.timedOut || opts.signal?.aborted)
    noteFailed(deps.home, machine, begin, end, `no answer within ${opts.timeoutMs} ms`);
  else if (out.exitCode === 255) noteFailed(deps.home, machine, begin, end, sshDetail(out.stderr));
}

/** `hq` runs on this machine; every other alias goes over SSH. */
export function machineTransport(deps: SshDeps): Transport {
  const local = localTransport(deps);
  const ssh = sshTransport(deps);
  return {
    exec: (machine, argv, opts) => (machine === HQ_MACHINE ? local : ssh).exec(machine, argv, opts),
    held: (machine) => (machine === HQ_MACHINE ? null : (ssh.held?.(machine) ?? null)),
  };
}
