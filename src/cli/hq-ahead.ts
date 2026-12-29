import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { type RunOutput, runToEnd } from "../core/run.ts";
import { LATEST_SCHEMA_VERSION } from "../core/store.ts";
import { HQ_PROTOCOL } from "../core/version.ts";

/**
 * The state of one devd process after HQ refused a call because HQ runs a newer protocol or
 * schema. A rollout installs HQ first, so a worker command can meet it before its own
 * machine updates. One object per process: copies of `CliDeps` share it.
 */
export type HqAhead = {
  /** HQ's protocol and schema and its refusal; null until a call meets a newer HQ. */
  ahead: { readonly protocol: number; readonly schema: number; readonly reply: RunOutput } | null;
  /** True when a refused call was any op other than `appendEvent`. */
  opRefused: boolean;
  /** The events HQ refused, in order: they are sent later through the updated binary. */
  readonly events: { readonly kind: string; readonly data: unknown }[];
  /** True when the command read stdin, which a re-run cannot give again. */
  stdinRead: boolean;
};

export function newHqAhead(): HqAhead {
  return { ahead: null, opRefused: false, events: [], stdinRead: false };
}

/** The exit code of a session command that met a newer HQ before any of its own code ran. */
export const EXIT_HQ_AHEAD_BEFORE_RUN = 9;

/** The longest one command, with all its re-runs, waits for the machine's devd to update. */
const HQ_AHEAD_WAIT_MS = 300_000;
/** How often the wait reads the link of the installed devd. */
const HQ_AHEAD_POLL_MS = 5_000;
/** The variable that carries the deadline to a re-run, in epoch ms. */
export const WAIT_UNTIL_VAR = "DEVD_SCHEMA_WAIT_UNTIL";
/** How long after the deadline a send child that did not end is killed. */
const FORWARD_GRACE_MS = 5_000;

/** The commands that may run again after a refused op in the middle of their run. */
const RERUN_MID_COMMAND: ReadonlySet<string> = new Set(["ship", "verify", "review"]);

/** HQ's protocol and schema from the text of its version refusal; null for any other text. */
export function hqSpeaks(stderr: string): { protocol: number; schema: number } | null {
  const m = /HQ speaks protocol (\d+) schema (\d+)/.exec(stderr);
  if (m === null) return null;
  return { protocol: Number(m[1]), schema: Number(m[2]) };
}

/** True when HQ runs a newer protocol, or the same protocol and a newer schema, than this binary. */
export function isAhead(hq: { protocol: number; schema: number }): boolean {
  if (hq.protocol !== HQ_PROTOCOL) return hq.protocol > HQ_PROTOCOL;
  return hq.schema > LATEST_SCHEMA_VERSION;
}

const EventInput = z.object({ kind: z.string(), data: z.unknown() });

/** The input of a refused `appendEvent` call, or null when the argv is another call. */
function refusedEvent(
  args: readonly string[],
): { readonly kind: string; readonly data: unknown } | null {
  if (args[0] !== "hq-store" || args[1] !== "appendEvent") return null;
  try {
    const input = EventInput.safeParse(JSON.parse(args[2] ?? ""));
    return input.success ? { kind: input.data.kind, data: input.data.data } : null;
  } catch {
    return null;
  }
}

/**
 * Notes one call HQ refused while it is ahead. A refused event is kept and answered as
 * recorded, so the command goes on: the wait sends it through the updated binary. Any other
 * call stays refused. Returns the reply the caller gets.
 */
export function noteRefusal(box: HqAhead, args: readonly string[], reply: RunOutput): RunOutput {
  const event = refusedEvent(args);
  if (event === null) {
    box.opRefused = true;
    return reply;
  }
  box.events.push(event);
  // id 0 is never a stored event: the event is kept, not stored yet.
  return { ...reply, exitCode: 0, stdout: '{"ok":true,"value":{"id":0}}\n', stderr: "" };
}

/** Runs one process to its end. `inherit` gives it this process's stdio; else output is discarded. */
type Spawn = (
  argv: readonly string[],
  opts: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly cwd: string;
    readonly inherit: boolean;
    /** The child is killed after this many ms; none: it runs to its end. */
    readonly timeoutMs?: number;
  },
) => Promise<number>;

export type AfterDeps = {
  readonly clock: Clock;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly err: (text: string) => void;
  /** This binary's path. */
  readonly execPath: string;
  /** The real path of a file, or null when it does not exist. */
  readonly realpath: (path: string) => string | null;
  /** True when the path is an executable file. */
  readonly executable: (path: string) => boolean;
  readonly spawn: Spawn;
};

/** True when the env names a session: the session's own, or the one a detached call hands off. */
export function inSession(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.DEVD_SESSION_ID ?? "") !== "" || (env.DEVD_HANDOFF_SESSION_ID ?? "") !== "";
}

/** The deadline from the env when it is a whole number of ms, else now plus the wait. */
function deadlineOf(deps: AfterDeps): number {
  const text = deps.env[WAIT_UNTIL_VAR] ?? "";
  return /^\d{1,15}$/.test(text) ? Number(text) : deps.clock.now() + HQ_AHEAD_WAIT_MS;
}

/** The installed devd when its link names another file than this binary; else null. */
function updated(deps: AfterDeps): string | null {
  const home = deps.env.HOME ?? "";
  if (home === "") return null;
  const target = deps.realpath(join(home, ".local", "bin", "devd"));
  if (target === null || !deps.executable(target)) return null;
  return target === (deps.realpath(deps.execPath) ?? deps.execPath) ? null : target;
}

/** Sends each kept event through `bin`; returns the ones it could not send. */
async function sendEvents(
  box: HqAhead,
  bin: string,
  deadline: number,
  deps: AfterDeps,
): Promise<{ kind: string; data: unknown }[]> {
  const left: { kind: string; data: unknown }[] = [];
  for (const e of box.events) {
    // Each send is bounded by the deadline; after it, the rest is not sent.
    const remaining = deadline - deps.clock.now();
    const code =
      remaining <= 0
        ? null
        : await deps.spawn([bin, "hq-forward", "appendEvent", JSON.stringify(e)], {
            env: { ...deps.env, [WAIT_UNTIL_VAR]: String(deadline) },
            cwd: deps.cwd,
            inherit: false,
            // The child ends its own HQ calls by the deadline; this only stops a hung child.
            timeoutMs: remaining + FORWARD_GRACE_MS,
          });
    if (code !== 0) left.push(e);
  }
  return left;
}

/** The exit of a command whose HQ call was refused for the version: `EXIT_HQ_MISMATCH`. */
const MISMATCH = 8;

/** Waits until this machine's devd changes or the deadline passes: the new binary, or null. */
async function waitForUpdate(deadline: number, deps: AfterDeps): Promise<string | null> {
  for (;;) {
    // The deadline comes first: a link that changed after it is not used.
    const left = deadline - deps.clock.now();
    if (left <= 0) return null;
    const bin = updated(deps);
    if (bin !== null) return bin;
    await deps.clock.sleep(Math.min(HQ_AHEAD_POLL_MS, left));
  }
}

/**
 * Runs after the command, in the entry point. When the command met a newer HQ, it waits for
 * this machine's devd to update, sends the kept events through the new binary, and runs the
 * command again where that is safe. Returns the exit code of the process.
 */
export async function afterHqAhead(
  argv: readonly string[],
  code: number,
  box: HqAhead,
  deps: AfterDeps,
): Promise<number> {
  const hq = box.ahead;
  const name = argv[0] ?? "";
  if (hq === null || name === "hook") return code;
  const own = `this devd sends schema ${LATEST_SCHEMA_VERSION}`;
  // Outside a session a person runs the command (`devd doctor`, for example): no wait.
  if (!inSession(deps.env)) {
    printUnsent(box.events, deps);
    deps.err(`devd: HQ speaks schema ${hq.schema}, ${own}; update devd on this machine\n`);
    return MISMATCH;
  }
  const midRun = box.opRefused && RERUN_MID_COMMAND.has(name);
  const rerun = !box.stdinRead && (code === EXIT_HQ_AHEAD_BEFORE_RUN || midRun);
  // The command read stdin, or its refused op is its own failure: no re-run is possible.
  const ownCode = box.stdinRead ? MISMATCH : code;
  if (!rerun && box.events.length === 0) return ownCode;
  const deadline = deadlineOf(deps);
  const secs = Math.max(0, Math.ceil((deadline - deps.clock.now()) / 1000));
  deps.err(
    `devd: HQ speaks schema ${hq.schema}, ${own}; waiting up to ${secs} s for this machine's devd to update\n`,
  );
  const bin = await waitForUpdate(deadline, deps);
  if (bin === null) return timedOut(hq.schema, box.events, deps);
  const left = await sendEvents(box, bin, deadline, deps);
  if (left.length > 0) return timedOut(hq.schema, left, deps);
  if (!rerun) return ownCode;
  // The sends can use up the time: a run that starts after the deadline is not started.
  if (deps.clock.now() >= deadline) return timedOut(hq.schema, [], deps);
  return deps.spawn([bin, ...argv], {
    env: { ...deps.env, [WAIT_UNTIL_VAR]: String(deadline) },
    cwd: deps.cwd,
    inherit: true,
  });
}

function printUnsent(events: readonly { kind: string; data: unknown }[], deps: AfterDeps): void {
  for (const e of events) deps.err(`devd: not recorded on HQ: ${JSON.stringify(e)}\n`);
}

/** Prints each event that was not recorded and the reason, and gives the mismatch exit. */
function timedOut(
  schema: number,
  events: readonly { kind: string; data: unknown }[],
  deps: AfterDeps,
): number {
  printUnsent(events, deps);
  deps.err(
    `devd: HQ speaks schema ${schema}, this devd sends schema ${LATEST_SCHEMA_VERSION}, and this machine's devd did not change by the deadline; run devd machine sync on HQ\n`,
  );
  return MISMATCH;
}

/** The env without unset names, as a child process takes it. */
function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * Runs one command, then `afterHqAhead` when the command met a newer HQ. The entry point
 * calls this; `after` is built only when it is needed.
 */
export async function runWithHqWait(
  argv: readonly string[],
  box: HqAhead | undefined,
  run: () => Promise<number>,
  after: () => AfterDeps,
): Promise<number> {
  const code = await run();
  return box === undefined || box.ahead === null ? code : afterHqAhead(argv, code, box, after());
}

/** The real file and process deps of `afterHqAhead`. */
export function realAfterDeps(
  clock: Clock,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  err: (text: string) => void,
  execPath: string,
): AfterDeps {
  return {
    clock,
    env,
    cwd,
    err,
    execPath,
    realpath: (path) => {
      try {
        return realpathSync(path);
      } catch {
        return null;
      }
    },
    executable: (path) => {
      try {
        const s = statSync(path);
        return s.isFile() && (s.mode & 0o111) !== 0;
      } catch {
        return false;
      }
    },
    spawn: (argv, opts) =>
      runToEnd(argv, {
        env: definedEnv(opts.env),
        cwd: opts.cwd,
        attached: opts.inherit,
        ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      }),
  };
}
