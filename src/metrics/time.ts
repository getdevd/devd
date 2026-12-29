/**
 * Splits session time into working, idle, blocked and down, and finds the time in which
 * a machine had no live session. Pure: it reads rows and events, nothing else.
 */

import { median } from "./report.ts";

export interface TimeSession {
  readonly session_id: string;
  readonly role: string;
  readonly machine: string;
  readonly started_at: number;
}

export interface TimeEvent {
  readonly id: number;
  readonly at: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface Buckets {
  working: number;
  idle: number;
  blocked: number;
  down: number;
}

interface SessionTime extends Buckets {
  session_id: string;
  machine: string;
  role: string;
  idle_unknown: boolean;
}

interface MachineTime extends Buckets {
  machine: string;
  no_session: number;
}

interface BlockedWaits {
  count: number;
  median: number | null;
  longest: number | null;
}

export interface TimeReport {
  since: number;
  now: number;
  sessions: SessionTime[];
  machines: MachineTime[];
  blocked: BlockedWaits;
}

type State = "working" | "idle" | "blocked" | "down" | "ended";

const BUCKETS: readonly (keyof Buckets)[] = ["working", "idle", "blocked", "down"];

const byOrder = (a: TimeEvent, b: TimeEvent) => a.at - b.at || a.id - b.id;

/** Adds `[from, to)` clipped to the window to `acc`. */
function clipped(from: number, to: number, since: number, now: number): number {
  return Math.max(0, Math.min(to, now) - Math.max(from, since));
}

interface Walk {
  buckets: Buckets;
  alive: [number, number][];
  /** Blocked exits as [exit time, resume time or null]. */
  blocks: [number, number | null][];
}

/** One session's state, advanced one event at a time. */
class Timeline {
  readonly buckets: Buckets = { working: 0, idle: 0, blocked: 0, down: 0 };
  readonly alive: [number, number][] = [];
  readonly blocks: [number, number | null][] = [];
  #state: State = "working";
  #from: number;
  #aliveFrom: number | null;
  #outcome: string | null = null;

  readonly #since: number;
  readonly #now: number;

  constructor(start: number, since: number, now: number) {
    this.#since = since;
    this.#now = now;
    this.#from = start;
    this.#aliveFrom = start;
  }

  #enter(state: State, at: number): void {
    this.close(at);
    this.#state = state;
    this.#from = at;
  }

  /** Adds the time in the current state up to `to` to its bucket. */
  close(to: number): void {
    if (this.#state !== "ended") {
      this.buckets[this.#state] += clipped(this.#from, to, this.#since, this.#now);
    }
  }

  finish(): Walk {
    this.close(this.#now);
    if (this.#aliveFrom !== null) this.alive.push([this.#aliveFrom, this.#now]);
    return { buckets: this.buckets, alive: this.alive, blocks: this.blocks };
  }

  #isAlive(): boolean {
    return this.#state === "working" || this.#state === "idle";
  }

  #exit(e: TimeEvent): void {
    this.close(e.at);
    if (this.#aliveFrom !== null) this.alive.push([this.#aliveFrom, e.at]);
    this.#aliveFrom = null;
    const isBlocked = e.data.reason === "blocked" || this.#outcome === "card.blocked";
    if (isBlocked) this.blocks.push([e.at, null]);
    this.#state = isBlocked ? "blocked" : e.data.reason === null ? "down" : "ended";
    this.#from = e.at;
  }

  #resume(at: number, wasAlive: boolean): void {
    const last = this.blocks.at(-1);
    if (this.#state === "blocked" && last !== undefined && last[1] === null) last[1] = at;
    this.#enter("working", at);
    if (!wasAlive) this.#aliveFrom = at;
    this.#outcome = null;
  }

  apply(e: TimeEvent): void {
    const alive = this.#isAlive();
    if (e.kind === "card.blocked" || e.kind === "card.done") this.#outcome = e.kind;
    else if (e.kind === "session.idle" && this.#state === "working") this.#enter("idle", e.at);
    else if (e.kind === "session.active" && this.#state === "idle") this.#enter("working", e.at);
    else if (e.kind === "session.exit" && alive) this.#exit(e);
    else if (e.kind === "session.resume") this.#resume(e.at, alive);
  }
}

function walk(
  session: TimeSession,
  events: readonly TimeEvent[],
  since: number,
  now: number,
): Walk {
  const line = new Timeline(session.started_at, since, now);
  for (const e of events) {
    if (e.at >= now) break;
    line.apply(e);
  }
  return line.finish();
}

/** Window time not covered by any of the merged intervals. */
function uncovered(intervals: readonly [number, number][], since: number, now: number): number {
  const spans = intervals
    .map(([a, b]): [number, number] => [Math.max(a, since), Math.min(b, now)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let covered = 0;
  let end = since;
  for (const [a, b] of spans) {
    const start = Math.max(a, end);
    if (b > start) covered += b - start;
    end = Math.max(end, b);
  }
  return now - since - covered;
}

function groupBySession(ordered: readonly TimeEvent[]): Map<string, TimeEvent[]> {
  const perSession = new Map<string, TimeEvent[]>();
  for (const e of ordered) {
    const id = e.data.session;
    if (typeof id !== "string") continue;
    const own = perSession.get(id);
    if (own === undefined) perSession.set(id, [e]);
    else own.push(e);
  }
  return perSession;
}

function emptyMachine(machine: string): MachineTime {
  return { machine, working: 0, idle: 0, blocked: 0, down: 0, no_session: 0 };
}

/** The blocked exits inside the window, and the waits that ended in a resume inside it. */
function blockedFigures(blocks: readonly [number, number | null][], since: number, now: number) {
  const inWindow = (t: number) => t >= since && t < now;
  const waits: number[] = [];
  let count = 0;
  for (const [exitAt, resumeAt] of blocks) {
    if (inWindow(exitAt)) count++;
    if (resumeAt !== null && inWindow(resumeAt)) waits.push(resumeAt - exitAt);
  }
  return { count, waits };
}

export function buildTimeReport(
  sessions: readonly TimeSession[],
  events: readonly TimeEvent[],
  window: { since: number; now: number },
  role?: string,
): TimeReport {
  const { since, now } = window;
  const ordered = [...events].sort(byOrder);
  const firstIdle = ordered.find((e) => e.kind === "session.idle")?.at ?? null;
  const perSession = groupBySession(ordered);
  const machines = new Map<string, MachineTime>();
  const aliveByMachine = new Map<string, [number, number][]>();
  const out: SessionTime[] = [];
  const allBlocks: [number, number | null][] = [];
  for (const s of sessions) {
    const w = walk(s, perSession.get(s.session_id) ?? [], since, now);
    const m = machines.get(s.machine) ?? emptyMachine(s.machine);
    machines.set(s.machine, m);
    aliveByMachine.set(s.machine, [...(aliveByMachine.get(s.machine) ?? []), ...w.alive]);
    if (role !== undefined && s.role !== role) continue;
    for (const b of BUCKETS) m[b] += w.buckets[b];
    allBlocks.push(...w.blocks);
    out.push({
      session_id: s.session_id,
      machine: s.machine,
      role: s.role,
      ...w.buckets,
      idle_unknown: firstIdle === null || s.started_at < firstIdle,
    });
  }
  for (const m of machines.values()) {
    m.no_session = uncovered(aliveByMachine.get(m.machine) ?? [], since, now);
  }
  const { count, waits } = blockedFigures(allBlocks, since, now);
  return {
    since,
    now,
    sessions: out,
    machines: [...machines.values()].sort((a, b) => a.machine.localeCompare(b.machine)),
    blocked: {
      count,
      median: median(waits),
      longest: waits.length === 0 ? null : Math.max(...waits),
    },
  };
}
