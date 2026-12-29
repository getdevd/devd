import { basename } from "node:path";
import { z } from "zod";
import { currentCallContext } from "./call-context.ts";
import { currentCallScope } from "./call-scope.ts";
import type { Clock } from "./clock.ts";
import type { Logger } from "./log.ts";
import { assertNever, err, ok, type Result } from "./result.ts";

export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

/** Every external process goes through run(). The request is parsed, never trusted. */
export const RunRequest = z.strictObject({
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]),
  /** Why the process is started; goes to the log. */
  purpose: z.string().min(1),
  /** The git subcommand or devd verb of the call, for the log. */
  verb: z.string().optional(),
  /** The session or card the call serves, for the log. Default: the call context. */
  session: z.string().optional(),
  /** Required: a call without a timeout is refused and nothing starts. */
  timeoutMs: z.number().int().positive(),
  /** On cancellation, allow a supervisor to reap detached children before the forced kill. */
  abortGraceMs: z.number().int().positive().optional(),
  /**
   * On timeout, send SIGINT to the group first, and SIGKILL after this many ms if it still runs.
   * The same timer ends the output read, so a child that holds a pipe cannot hold run() longer.
   * Unset: SIGKILL at once, and the output read ends with it.
   */
  timeoutGraceMs: z.number().int().positive().optional(),
  cwd: z.string().optional(),
  /** The child's whole environment. Defaults to this process's environment. */
  env: z.record(z.string(), z.string()).optional(),
  /** Text written to the child's stdin, which is then closed. Default: stdin closed at once. */
  stdin: z.string().optional(),
  /**
   * With `stdin`: keep stdin open after the write until stdout holds a line with this text, then
   * end the child's group. For a server that answers only while its input stays open.
   */
  stdinOpenUntil: z.string().optional(),
  /** Cap for each of stdout and stderr. Output beyond it is read and dropped. */
  maxOutputBytes: z.number().int().positive().default(DEFAULT_MAX_OUTPUT_BYTES),
  /** Which part of an output above the cap is kept. Default: the start. */
  keepOutput: z.enum(["start", "end"]).default("start"),
});
export type RunRequest = z.input<typeof RunRequest>;

export type RunOutput = {
  readonly pid: number;
  /** Null when killed or output collection was interrupted; zero means a complete success. */
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** True when stdout or stderr went over the cap. */
  readonly truncated: boolean;
  readonly durationMs: number;
};

export type RunError =
  | { readonly kind: "no-timeout" }
  | { readonly kind: "invalid-request"; readonly detail: string }
  | { readonly kind: "spawn-failed"; readonly executable: string; readonly detail: string };

export type RunDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  /** Called with the child's pid (also its process group id) right after it starts. */
  readonly onSpawn?: (pid: number) => void;
  /** Aborting kills the child's process group while run() still owns the child; after run() returns it does nothing. */
  readonly signal?: AbortSignal;
  /** Called with each decoded piece of the child's stdout as it arrives, before the child ends. */
  readonly onStdout?: (text: string) => void;
  /** Called with each decoded piece of the child's stderr as it arrives, before the child ends. */
  readonly onStderr?: (text: string) => void;
  /** Runs the command in place of a child process (a test hook). Default: start the child. */
  readonly runOverride?: (req: RunRequest) => Promise<Result<RunOutput, RunError>>;
};

export function describeRunError(error: RunError): string {
  switch (error.kind) {
    case "no-timeout":
      return "run() refused a call without a timeout";
    case "invalid-request":
      return `run() refused an invalid request: ${error.detail}`;
    case "spawn-failed":
      return `could not start ${error.executable}: ${error.detail}`;
    default:
      return assertNever(error);
  }
}

type Captured = { readonly bytes: Uint8Array; readonly truncated: boolean };

/** Closing a pipe on cancellation ends collection without signalling a reaped process. */
async function* outputChunks(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

type OutputLimit = { readonly cap: number; readonly keep: "start" | "end" };
type Kept = { readonly chunks: Uint8Array[]; bytes: number };

/** Adds one chunk under the limit: the start keeps what fits; the end drops whole chunks from the front. */
function keepChunk(k: Kept, chunk: Uint8Array, limit: OutputLimit): void {
  if (limit.keep === "start") {
    const room = limit.cap - k.bytes;
    if (room <= 0) return;
    const part = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
    k.chunks.push(part);
    k.bytes += part.byteLength;
    return;
  }
  k.chunks.push(chunk);
  k.bytes += chunk.byteLength;
  for (let first = k.chunks[0]; first !== undefined && k.bytes - first.byteLength >= limit.cap; ) {
    k.chunks.shift();
    k.bytes -= first.byteLength;
    first = k.chunks[0];
  }
}

async function readCapped(
  stream: ReadableStream<Uint8Array>,
  limit: OutputLimit,
  signal: AbortSignal,
  onText?: (text: string) => void,
): Promise<Captured> {
  const kept: Kept = { chunks: [], bytes: 0 };
  const streaming = onText === undefined ? null : new TextDecoder();
  let truncated = false;
  for await (const chunk of outputChunks(stream, signal)) {
    if (onText !== undefined && streaming !== null) {
      onText(streaming.decode(chunk, { stream: true }));
    }
    if (chunk.byteLength > limit.cap - kept.bytes) truncated = true;
    keepChunk(kept, chunk, limit);
  }
  const all = new Uint8Array(kept.bytes);
  let offset = 0;
  for (const c of kept.chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: kept.bytes > limit.cap ? all.subarray(kept.bytes - limit.cap) : all, truncated };
}

export function killGroup(pid: number, signal: "SIGKILL" | "SIGTERM" | "SIGINT" = "SIGKILL"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** Owns cancellation until the supervisor is reaped; its remaining group dies before return. */
function groupCancellation(pid: number, clock: Clock, graceMs: number | undefined) {
  let cancel: (() => void) | undefined;
  let aborting = false;
  return {
    abort: () => {
      if (aborting) return;
      aborting = true;
      if (graceMs === undefined) killGroup(pid);
      else {
        killGroup(pid, "SIGTERM");
        cancel = clock.timer(graceMs, () => killGroup(pid));
      }
    },
    finish: () => {
      cancel?.();
      if (aborting) killGroup(pid);
    },
  };
}

function parseRequest(input: unknown): Result<z.output<typeof RunRequest>, RunError> {
  const parsed = RunRequest.safeParse(input);
  if (parsed.success) return ok(parsed.data);
  const timeoutIssue = parsed.error.issues.some((i) => i.path[0] === "timeoutMs");
  if (timeoutIssue) return err({ kind: "no-timeout" });
  return err({ kind: "invalid-request", detail: z.prettifyError(parsed.error) });
}

const decoder = new TextDecoder();

/** Register reaping, not stdout/stderr consumption: descendants can retain a pipe. */
function trackExit(reaped: Promise<number>): void {
  const children = currentCallScope()?.children;
  if (!children) return;
  children.add(reaped);
  void reaped.finally(() => children.delete(reaped)).catch(() => undefined);
}

/** The variable that tells a git hook entry how many `GIT_CONFIG_*` entries were there before devd. */
export const GIT_HOOKS_FROM_VARIABLE = "DEVD_GIT_HOOKS_FROM";

/** A git request with this variable set asks for git as the repo has it; `run` takes it out. */
export const GIT_PLAIN_VARIABLE = "DEVD_GIT_PLAIN";

/** The folder of hook entries that each git request of this process gets; null: none. */
let gitHooksFolder: string | null = null;

/** Sets, or with null clears, the hooks folder that each later git request of this process gets. Gives the folder that was set before. */
export function useGitHooksFolder(folder: string | null): string | null {
  const before = gitHooksFolder;
  gitHooksFolder = folder;
  return before;
}

/** A copy of an environment without its unset names. */
function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * The environment of a git request with `core.hooksPath` set to the hook folder and
 * `core.fsmonitor` off, as two `GIT_CONFIG_*` entries after any that are there. A `-c`
 * option of the call still wins over them. `GIT_HOOKS_FROM_VARIABLE` holds the count that
 * was there before, so an entry can take these two out again.
 */
export function withGitHooksEnv(
  env: Readonly<Record<string, string | undefined>>,
  folder: string,
): Record<string, string> {
  const out = definedEnv(env);
  const count = Number.parseInt(out.GIT_CONFIG_COUNT ?? "", 10);
  const from = Number.isInteger(count) && count > 0 ? count : 0;
  out[GIT_HOOKS_FROM_VARIABLE] = String(from);
  out[`GIT_CONFIG_KEY_${from}`] = "core.hooksPath";
  out[`GIT_CONFIG_VALUE_${from}`] = folder;
  out[`GIT_CONFIG_KEY_${from + 1}`] = "core.fsmonitor";
  out[`GIT_CONFIG_VALUE_${from + 1}`] = "false";
  out.GIT_CONFIG_COUNT = String(from + 2);
  return out;
}

/** The request of a git command with the hooks folder in its environment, when there is one. */
function withHooks(req: z.output<typeof RunRequest>): z.output<typeof RunRequest> {
  if (basename(req.cmd) !== "git") return req;
  const env = req.env ?? process.env;
  if (env[GIT_PLAIN_VARIABLE] !== undefined) {
    const rest = definedEnv(env);
    delete rest[GIT_PLAIN_VARIABLE];
    return { ...req, env: rest };
  }
  return gitHooksFolder === null ? req : { ...req, env: withGitHooksEnv(env, gitHooksFolder) };
}

export async function run(input: RunRequest, deps: RunDeps): Promise<Result<RunOutput, RunError>> {
  const parsed = parseRequest(input);
  if (!parsed.ok) return parsed;
  const req = withHooks(parsed.value);
  return deps.runOverride === undefined ? runChild(req, deps) : deps.runOverride(req);
}

/** The verb, session and step of the record; null for what is not known. */
function callFields(req: {
  readonly verb?: string | undefined;
  readonly session?: string | undefined;
}) {
  const ctx = currentCallContext();
  return {
    verb: req.verb ?? null,
    session: req.session ?? ctx?.session ?? null,
    step: ctx?.step ?? null,
  };
}

/** Writes the stdin text and keeps the pipe open until a stdout line holds `stdinOpenUntil`. */
function holdStdin(
  proc: Bun.Subprocess<"ignore" | Blob | "pipe", "pipe", "pipe">,
  req: z.output<typeof RunRequest>,
  state: { exited: boolean },
  deps: RunDeps,
): RunDeps["onStdout"] {
  const sink = proc.stdin;
  const marker = req.stdinOpenUntil;
  if (typeof sink !== "object" || req.stdin === undefined || marker === undefined)
    return deps.onStdout;
  sink.write(req.stdin);
  sink.flush();
  let seen = "";
  return (text) => {
    deps.onStdout?.(text);
    seen += text;
    const lines = seen.split("\n");
    seen = lines.pop() ?? "";
    if (lines.some((line) => line.includes(marker)) && !state.exited) {
      sink.end();
      killGroup(proc.pid, "SIGTERM");
    }
  };
}

/** What the child reads: nothing, the text then end of input, or a pipe that `holdStdin` feeds. */
function childStdin(req: z.output<typeof RunRequest>): "ignore" | "pipe" | Blob {
  if (req.stdin === undefined) return "ignore";
  return req.stdinOpenUntil === undefined ? new Blob([req.stdin]) : "pipe";
}

async function runChild(
  req: z.output<typeof RunRequest>,
  deps: RunDeps,
): Promise<Result<RunOutput, RunError>> {
  const { clock, logger } = deps;
  const executable = basename(req.cmd);
  const started = clock.now();

  let proc: Bun.Subprocess<"ignore" | Blob | "pipe", "pipe", "pipe">;
  const held = req.stdin !== undefined && req.stdinOpenUntil !== undefined;
  try {
    proc = Bun.spawn([req.cmd, ...req.args], {
      ...(req.cwd === undefined ? {} : { cwd: req.cwd }),
      env: req.env ?? { ...process.env },
      stdin: childStdin(req),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    logger.log({
      kind: "process",
      executable,
      purpose: req.purpose,
      ...callFields(req),
      exit_code: null,
      timed_out: false,
      duration_ms: clock.now() - started,
      truncated: false,
      spawn_error: detail,
    });
    return err({ kind: "spawn-failed", executable, detail });
  }

  const pid = proc.pid;
  deps.onSpawn?.(pid);
  const state = { timedOut: false, exited: false };
  const onStdout = held ? holdStdin(proc, req, state, deps) : deps.onStdout;
  const output = new AbortController();
  let cancelGrace: (() => void) | undefined;
  const cancel = clock.timer(req.timeoutMs, () => {
    state.timedOut = true;
    const grace = req.timeoutGraceMs;
    if (grace === undefined) {
      if (!state.exited) killGroup(pid);
      output.abort();
      return;
    }
    // Interrupt first so a test runner prints its failures, then kill and stop reading.
    if (!state.exited) killGroup(pid, "SIGINT");
    cancelGrace = clock.timer(grace, () => {
      if (!state.exited) killGroup(pid);
      output.abort();
    });
  });
  const cancellation = groupCancellation(pid, clock, req.abortGraceMs);
  const onAbort = () => {
    if (!state.exited) cancellation.abort();
    else output.abort();
  };
  const signals = [deps.signal, currentCallScope()?.signal].filter((s) => s !== undefined);
  if (signals.some((s) => s.aborted)) onAbort();
  else for (const s of signals) s.addEventListener("abort", onAbort, { once: true });

  const reaped = proc.exited.then((code) => {
    state.exited = true;
    cancellation.finish();
    if (signals.some((signal) => signal.aborted)) output.abort();
    // The output deadline stays armed, but no later callback may signal this group.
    return code;
  });
  trackExit(reaped);

  const limit = { cap: req.maxOutputBytes, keep: req.keepOutput };
  const [out, errOut] = await Promise.all([
    readCapped(proc.stdout, limit, output.signal, onStdout),
    readCapped(proc.stderr, limit, output.signal, deps.onStderr),
    reaped,
  ]);
  cancel();
  cancelGrace?.();
  for (const s of signals) s.removeEventListener("abort", onAbort);
  const timedOut = state.timedOut;
  const exitCode = output.signal.aborted ? null : proc.exitCode;

  const durationMs = clock.now() - started;
  const truncated = out.truncated || errOut.truncated;
  logger.log({
    kind: "process",
    executable,
    purpose: req.purpose,
    ...callFields(req),
    exit_code: exitCode,
    timed_out: timedOut,
    duration_ms: durationMs,
    truncated,
  });
  return ok({
    pid,
    exitCode,
    signal: proc.signalCode === null ? null : String(proc.signalCode),
    timedOut,
    stdout: decoder.decode(out.bytes),
    stderr: decoder.decode(errOut.bytes),
    truncated,
    durationMs,
  });
}

/**
 * Starts a child in a session of its own (the child calls setsid) with no stdio, and lets
 * devd exit without it. The caller owns the child's lifetime; nothing waits for it.
 */
export function spawnDetached(
  cmd: readonly string[],
  options: { readonly env: Record<string, string>; readonly cwd: string },
): { readonly pid: number; unref(): void } {
  return Bun.spawn([...cmd], {
    env: options.env,
    cwd: options.cwd,
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
}

/**
 * Runs a short child to its end and blocks until it ends. It gives the exit code (null when a
 * signal or the limit ended it) and the stdout. The child has no stdin and no stderr.
 */
export function runSync(
  cmd: readonly string[],
  options: {
    readonly env?: Record<string, string>;
    readonly cwd?: string;
    readonly timeoutMs: number;
  },
): { readonly exitCode: number | null; readonly stdout: string } {
  const done = Bun.spawnSync([...cmd], {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    stdin: "ignore",
    stderr: "ignore",
    timeout: options.timeoutMs,
  });
  return { exitCode: done.exitCode, stdout: done.stdout.toString() };
}

/**
 * Runs a child to its end and gives its exit code. With `attached`, the child uses this
 * process's stdin, stdout and stderr, as when devd runs a command again with an updated
 * binary; else it has no stdio. With `timeoutMs`, a child still running then is killed.
 */
export async function runToEnd(
  cmd: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly cwd: string;
    readonly attached: boolean;
    /** The child is killed after this many ms, and the result is 124. */
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<number> {
  if (options.signal?.aborted) return 130;
  const stdio = options.attached ? "inherit" : "ignore";
  const child = Bun.spawn([...cmd], {
    env: options.env,
    cwd: options.cwd,
    stdin: stdio,
    stdout: stdio,
    stderr: stdio,
  });
  const abort = () => child.kill("SIGTERM");
  options.signal?.addEventListener("abort", abort, { once: true });
  let late = false;
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          late = true;
          child.kill("SIGKILL");
        }, options.timeoutMs);
  try {
    const code = await child.exited;
    return late ? 124 : code;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}
