import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Cancel, Clock } from "../core/clock.ts";
import type { Logger } from "../core/log.ts";

/** The answer time the pmv prompt gives: two thirds of the call. */
export function answerLineMs(timeoutMs: number): number {
  return Math.floor((timeoutMs * 2) / 3);
}

/** The most time kept for the answer after the cut: a judge writes its verdict in well under this. */
const ANSWER_RESERVE_MS = 90_000;

/**
 * The time after the start of a one-shot call when its still-running shell commands are
 * killed: 90 s before the end, or at two thirds of a call shorter than 270 s. It is never
 * before `answerLineMs`, so a command that keeps to the prompt's answer time is never killed.
 */
export function cutLineMs(timeoutMs: number): number {
  return timeoutMs - Math.min(ANSWER_RESERVE_MS, timeoutMs - answerLineMs(timeoutMs));
}

/** How often the processes of a long call are read. */
const SWEEP_MS = 2_000;
/** A short call is read more often: at least this many sweeps fit in its time. */
const SWEEPS_PER_CALL = 30;

/** The sweep interval of a call: 2 s, or a thirtieth of a shorter call's time. */
export function sweepMs(timeoutMs: number): number {
  return Math.max(1, Math.min(SWEEP_MS, Math.floor(timeoutMs / SWEEPS_PER_CALL)));
}
/** The most process names one `command-cut` log line keeps. */
const NAMES = 10;

/** What one sweep read: the process table, the runtime's group and the known command sessions. */
export type SweepView = {
  readonly at: number;
  /** The `/proc` directory the sweep read. */
  readonly proc: string;
  readonly procs: ReadonlyMap<number, Stat>;
  readonly group: number;
  readonly known: ReadonlySet<number>;
};

/** Test hooks: where processes are listed and how one is killed. */
export type CommandCutHooks = {
  /** Default: `/proc`. On a host without it nothing is found and nothing is killed. */
  readonly procDir?: string | undefined;
  /** Default: SIGKILL to the pid. */
  readonly kill?: ((pid: number) => void) | undefined;
};

export type Stat = {
  readonly name: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly session: number;
  /** CPU time in clock ticks, `utime + stime`; 0 when the line has no such fields. */
  readonly ticks: number;
};

/**
 * The name, `ppid`, `pgrp`, `session` and CPU ticks from a `/proc/<pid>/stat` text; the name
 * may hold spaces and `)`.
 */
export function parseStat(text: string): Stat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = text
    .slice(close + 1)
    .trim()
    .split(" ")
    .map(Number);
  const [, ppid, pgrp, session] = fields;
  if (ppid === undefined || pgrp === undefined || session === undefined) return null;
  if (![ppid, pgrp, session].every(Number.isInteger)) return null;
  // utime and stime: fields 14 and 15 of the line, the 12th and 13th after the name.
  const ticks = (fields[11] ?? 0) + (fields[12] ?? 0);
  return {
    name: text.slice(open + 1, close),
    ppid,
    pgrp,
    session,
    ticks: Number.isFinite(ticks) ? ticks : 0,
  };
}

/** Every process that can be read. A process that ends during the read is skipped. */
function table(proc: string): Map<number, Stat> {
  const out = new Map<number, Stat>();
  let entries: string[];
  try {
    entries = readdirSync(proc);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = parseStat(readFileSync(join(proc, entry, "stat"), "utf8"));
      if (stat !== null) out.set(Number(entry), stat);
    } catch {
      // The process ended.
    }
  }
  return out;
}

/**
 * Adds to `known` the sessions of the commands a runtime started: each session whose leader's
 * parent is in the runtime's process group, and the session of every process that descends
 * from a process in a known session. The runtime's own session is never added.
 */
function learnSessions(procs: ReadonlyMap<number, Stat>, group: number, known: Set<number>): void {
  const own = procs.get(group)?.session;
  for (const [pid, s] of procs) {
    if (pid !== group && s.session === pid && procs.get(s.ppid)?.pgrp === group) known.add(pid);
  }
  // A descendant may start a session of its own, as a test runner does for its workers.
  for (let grew = true; grew; ) {
    grew = false;
    for (const [, s] of procs) {
      const parent = procs.get(s.ppid);
      if (parent === undefined || !known.has(parent.session)) continue;
      if (known.has(s.session) || s.session === own) continue;
      known.add(s.session);
      grew = true;
    }
  }
}

const killPid = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process is gone.
  }
};

/**
 * Keeps the end of a one-shot call for its answer. From the start of the runtime it learns
 * the sessions of the shell commands the runtime runs. From `cutLineMs(timeoutMs)` on, every process of those sessions is killed at each sweep: the model sees a failed
 * command and can still answer. A command started after the line lives at most one sweep
 * interval. `stop` kills what is left, so no seen command outlives the call.
 */
export function commandCut(
  deps: {
    readonly clock: Clock;
    readonly logger: Logger;
    readonly timeoutMs: number;
    /** Called at every sweep, after the sessions are learned and before any kill. */
    readonly onSweep?: ((view: SweepView) => void) | undefined;
  } & CommandCutHooks,
): {
  onSpawn(pid: number): void;
  /**
   * Ends the cut and kills every process of the known command sessions. With `group`, it also
   * kills what is left of the runtime's own process group: an aborted runtime whose leader
   * exited can leave a member that holds its output.
   */
  stop(opts?: { readonly group?: boolean }): void;
} {
  const proc = deps.procDir ?? "/proc";
  const kill = deps.kill ?? killPid;
  const known = new Set<number>();
  const logged = new Set<number>();
  let group: number | null = null;
  let line = 0;
  let repeat: Cancel | null = null;
  let atLine: Cancel | null = null;
  let stopped = false;

  /** `cut`: null only learns; "line" kills after the line; "end" kills at the end of the call. */
  const sweep = (cut: "line" | "end" | null, withGroup = false) => {
    if (group === null) return;
    const procs = table(proc);
    learnSessions(procs, group, known);
    deps.onSweep?.({ at: deps.clock.now(), proc, procs, group, known });
    if (cut === null) return;
    const victims = [...procs].filter(
      ([, s]) => known.has(s.session) || (withGroup && s.pgrp === group),
    );
    // Kill first: a log write that fails must not leave a process alive.
    for (const [pid] of victims) kill(pid);
    // The process names only: a command line can hold a token.
    for (const session of new Set(victims.map(([, s]) => s.session))) {
      if (logged.has(session)) continue;
      logged.add(session);
      const names = victims.filter(([, s]) => s.session === session).map(([, s]) => s.name);
      deps.logger.log({
        kind: "command-cut",
        session,
        names: [...new Set(names)].slice(0, NAMES),
        reason: cut,
      });
    }
  };
  const tick = () => {
    if (stopped) return;
    sweep(deps.clock.now() >= line ? "line" : null);
    repeat = deps.clock.timer(sweepMs(deps.timeoutMs), tick);
  };
  return {
    onSpawn(pid) {
      group = pid;
      line = deps.clock.now() + cutLineMs(deps.timeoutMs);
      tick();
      // The first cut falls on the line itself, not up to one sweep interval after it.
      atLine = deps.clock.timer(cutLineMs(deps.timeoutMs), () => {
        if (!stopped) sweep("line");
      });
    },
    stop(opts) {
      if (stopped) return;
      stopped = true;
      repeat?.();
      atLine?.();
      sweep("end", opts?.group === true);
    },
  };
}
