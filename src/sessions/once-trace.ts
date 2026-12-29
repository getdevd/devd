import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import type { SweepView } from "./command-cut.ts";

/**
 * A content-free record of a failed one-shot call: when its stream moved, what kind of event
 * each line was and how big, and what the runtime and its shell commands did at each sweep.
 * It never keeps a command line, an output, a message or an answer: one can hold a token.
 */

/** The last stream events, error events and samples one trace keeps. */
const EVENT_ROWS = 200;
const ERROR_ROWS = 20;
const SAMPLE_ROWS = 300;
/** The most bytes of one trace file, before its newline: older rows are dropped to fit. */
const MAX_BYTES = 24_576;
/** The traces one dir keeps, and their most age. */
const KEEP_FILES = 50;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** Linux reports CPU time in ticks of 1/100 s (`USER_HZ`). */
const MS_PER_TICK = 10;

/** The event types of `codex exec --json`. Any other value is not kept: it may be content. */
const EVENT_TYPES: ReadonlySet<string> = new Set([
  "thread.started",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "item.started",
  "item.updated",
  "item.completed",
  "error",
]);
/** The item types of `codex exec --json`. */
const ITEM_TYPES: ReadonlySet<string> = new Set([
  "agent_message",
  "reasoning",
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
  "todo_list",
  "error",
]);
const TRACE_NAME = /^(\d{8}T\d{6}Z)-(codex|claude)-\d+-\d+\.json$/;
/** The most names one write tries when a name of the same second exists. */
const NAME_TRIES = 100;

/** Every event type a trace can name: `text`, a head, or `head:item`. */
const TYPES: readonly [string, ...string[]] = [
  "text",
  ...[...EVENT_TYPES, "other"].flatMap((head) => [
    head,
    ...[...ITEM_TYPES, "other"].map((item) => `${head}:${item}`),
  ]),
];
const EventType = z.enum(TYPES);
/** A line longer than this (in UTF-8 bytes) is not parsed or kept; its event is `other`. */
const MAX_LINE = 1024 * 1024;
/** The most open command ids one call tracks. */
const MAX_OPEN = 1_000;
/**
 * The most bytes of a trace once every older row is dropped. The open commands are never
 * dropped: at most `MAX_OPEN` rows of 14 bytes and names of 41, which fit well within it.
 */
const MAX_BYTES_OPEN = 65_536;

const Count = z.number().int().nonnegative();
const Int = z.number().int();

const ErrorClass = z.enum(["rate-limit", "reconnect", "stream", "other"]);
type ErrorClass = z.infer<typeof ErrorClass>;

const Outcome = z.enum(["timeout", "spawn-failed", "exit-code", "no-answer", "error"]);

/** The trace file. Strict: a field that could carry content cannot be added by mistake. */
export const OnceTraceFile = z.strictObject({
  v: z.literal(1),
  runtime: z.enum(["codex", "claude"]),
  purpose: z.string().max(100),
  outcome: Outcome,
  started_at: z.string(),
  timeout_ms: Count,
  sweep_ms: Count,
  duration_ms: Count,
  stdout_bytes: Count,
  stderr_bytes: Count,
  last_event: EventType.nullable(),
  last_event_ms: Count.nullable(),
  silence_ms: Int.nullable(),
  /** The commands started and not ended by the stream; ids are never kept. */
  open_commands: z.strictObject({ count: Count, oldest_ms: Count.nullable() }),
  /** The distinct executable names (first word only) of the open commands. */
  open_exes: z.array(z.string().max(40)),
  /** `[index into open_exes, output bytes]` of each open command, in start order. */
  open_rows: z.array(z.tuple([Count, Count])),
  /** The length in characters of the last agent message; its text is never kept. */
  last_message_chars: Count.nullable(),
  events: z.strictObject({
    total: Count,
    dropped: Count,
    counts: z.partialRecord(EventType, Count),
    /** `[t, type, bytes]`; t is ms since the call started. */
    rows: z.array(z.tuple([Count, EventType, Count])),
  }),
  errors: z.strictObject({
    total: Count,
    rows: z.array(z.tuple([Count, ErrorClass, Count])),
  }),
  samples: z.strictObject({
    total: Count,
    dropped: Count,
    /** `[t, rt_cpu_ms, rt_read_bytes, rt_sockets, new_sockets, cmd_procs, cmd_cpu_ms]`. */
    rows: z.array(z.tuple([Count, Count, Count, Count, Count, Count, Count])),
  }),
});
export type OnceTraceFile = z.infer<typeof OnceTraceFile>;

export type OnceEnd = {
  readonly outcome: z.infer<typeof Outcome>;
  readonly pid: number | null;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
};

type OnceTrace = {
  /** One piece of the runtime's stdout, as it arrives. */
  stdout(text: string): void;
  /** One sweep of the command cut. */
  sample(view: SweepView): void;
  /** Writes the trace of a failed call when a dir is set. Never throws. */
  fail(end: OnceEnd): void;
};

/** A JSON line as an object, else null (not JSON, or a JSON string, number, boolean or null). */
function object(line: string): object | null {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return null;
  }
  return typeof json === "object" && json !== null ? json : null;
}

/** A string field of an object, else undefined. */
function field(o: unknown, key: string): string | undefined {
  if (typeof o !== "object" || o === null || !(key in o)) return undefined;
  const v: unknown = Reflect.get(o, key);
  return typeof v === "string" ? v : undefined;
}

/** The item object of an event, else undefined. */
function itemOf(o: object): unknown {
  return "item" in o ? o.item : undefined;
}

/** The event type of one stdout line, from its `type` and `item.type` only. */
function eventType(line: string): string {
  const o = object(line);
  if (o === null) return "text";
  const type = field(o, "type");
  if (type === undefined) return "other";
  const head = EVENT_TYPES.has(type) ? type : "other";
  const sub = field(itemOf(o), "type");
  if (sub === undefined) return head;
  return `${head}:${ITEM_TYPES.has(sub) ? sub : "other"}`;
}

/** The class of an error message; the message itself is not kept. */
function errorClass(message: string): ErrorClass {
  if (/rate.?limit|429|too many requests|usage limit|quota/i.test(message)) return "rate-limit";
  if (/reconnect/i.test(message)) return "reconnect";
  if (/stream|disconnect|idle|timed? ?out/i.test(message)) return "stream";
  return "other";
}

/**
 * The message of an `error` or `turn.failed` event ("" when it has none, which is class
 * `other`), else undefined for any other event.
 */
function errorMessage(o: object): string | undefined {
  const type = field(o, "type");
  if (type === "error") return field(o, "message") ?? "";
  if (type !== "turn.failed") return undefined;
  return ("error" in o ? field(o.error, "message") : undefined) ?? "";
}

/** The basename of the first word of a command line when it is a plain name, else "other". */
function exeName(command: string | undefined): string {
  const word = (command ?? "").trim().split(/\s+/)[0] ?? "";
  const name = word.slice(word.lastIndexOf("/") + 1);
  return /^[A-Za-z0-9._+-]{1,40}$/.test(name) ? name : "other";
}

/** The id of a `command_execution` item event and whether it started, else null. */
function commandItem(o: object): {
  id: string;
  type: "item.started" | "item.updated" | "item.completed";
  exe: string;
  outputBytes: number;
} | null {
  const type = field(o, "type");
  if (type !== "item.started" && type !== "item.updated" && type !== "item.completed") return null;
  const item = itemOf(o);
  if (field(item, "type") !== "command_execution") return null;
  return {
    id: field(item, "id") ?? "",
    type,
    exe: exeName(field(item, "command")),
    outputBytes: Buffer.byteLength(field(item, "aggregated_output") ?? ""),
  };
}

function readOr(path: string, fallback: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return fallback;
  }
}

/** `rchar` of one process: the bytes it read from sockets, pipes and files. 0 when unreadable. */
function readBytes(proc: string, pid: number): number {
  const m = /^rchar:\s*(\d+)/m.exec(readOr(join(proc, String(pid), "io"), ""));
  return m?.[1] === undefined ? 0 : Number(m[1]);
}

/** The socket inodes of one process's open fds. Empty when unreadable. */
function socketInodes(proc: string, pid: number): number[] {
  const dir = join(proc, String(pid), "fd");
  let fds: string[];
  try {
    fds = readdirSync(dir);
  } catch {
    return [];
  }
  const out: number[] = [];
  for (const fd of fds) {
    let link: string;
    try {
      link = readlinkSync(join(dir, fd));
    } catch {
      continue;
    }
    const m = /^socket:\[(\d+)\]$/.exec(link);
    if (m?.[1] !== undefined) out.push(Number(m[1]));
  }
  return out;
}

/** Keeps the last `cap` rows and counts the ones dropped. */
class Tail<T> {
  readonly rows: T[] = [];
  total = 0;
  readonly #cap: number;

  constructor(cap: number) {
    this.#cap = cap;
  }

  add(row: T): void {
    this.total = sat(this.total + 1);
    this.rows.push(row);
    if (this.rows.length > this.#cap) this.rows.shift();
  }

  /** Drops the oldest row; false when there is none. */
  shift(): boolean {
    return this.rows.shift() !== undefined;
  }

  get dropped(): number {
    return Math.max(0, this.total - this.rows.length);
  }
}

/** `n`, at most `Number.MAX_SAFE_INTEGER`: a counter stops there instead of losing its value. */
function sat(n: number): number {
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}

/** The growth of a per-process counter since the last sample; a new pid counts in full. */
function growth(last: Map<number, number>, now: Map<number, number>, scale = 1): number {
  let sum = 0;
  for (const [pid, value] of now) sum += Math.max(0, value - (last.get(pid) ?? 0));
  return sat(sum * scale);
}

function stamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

/** Removes traces older than `KEEP_MS`, then all but the newest `KEEP_FILES`. Other files stay. */
function prune(dir: string, now: number): void {
  const traces: { name: string; at: number }[] = [];
  for (const name of readdirSync(dir)) {
    const m = TRACE_NAME.exec(name);
    if (m?.[1] === undefined) continue;
    const t = m[1];
    const at = Date.parse(
      `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`,
    );
    traces.push({ name, at });
  }
  // Newest first: by the time in the name, then by the name.
  traces.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  traces.forEach((f, i) => {
    if (i >= KEEP_FILES || now - f.at > KEEP_MS) rmSync(join(dir, f.name), { force: true });
  });
}

/** Creates `path` with `text`, mode 0600; false when the name exists. Other errors throw. */
function writeNew(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "EEXIST") return false;
    throw e;
  }
  chmodSync(path, 0o600);
  return true;
}

/**
 * The events of a stream: one row per line with its type, time and size, the class of each
 * error, and the open command items. A line gets the time of the piece that ended it.
 */
class StreamLog {
  readonly events = new Tail<[number, string, number]>(EVENT_ROWS);
  readonly errors = new Tail<[number, ErrorClass, number]>(ERROR_ROWS);
  readonly counts: Record<string, number> = {};
  last: { type: string; t: number } | null = null;
  /** Start times of the open command items, by id; only their count and the oldest are kept. */
  readonly open = new Map<string, number>();
  /** The executable and the most output bytes seen, by id, of the open command items. */
  readonly openInfo = new Map<string, { exe: string; bytes: number }>();
  /** The length of the last agent message, in characters. */
  lastMessage: number | null = null;
  #rest = "";
  /** The UTF-8 bytes of `#rest`. */
  #restBytes = 0;
  /** When the pending line last grew. */
  #restAt = 0;
  /** The bytes of a pending line dropped for its size; null when none is. */
  #dropped: number | null = null;

  add(text: string, t: number): void {
    const lines = text.split("\n");
    const tail = lines.pop() ?? "";
    const first = lines.shift();
    if (first !== undefined) this.#endPending(first, t);
    for (const l of lines) this.#line(l, t);
    const bytes = Buffer.byteLength(tail);
    if (this.#dropped !== null) this.#dropped = sat(this.#dropped + bytes);
    else {
      this.#rest += tail;
      this.#restBytes += bytes;
    }
    if (this.#restBytes > MAX_LINE) {
      this.#dropped = this.#restBytes;
      this.#rest = "";
      this.#restBytes = 0;
    }
    // Only a piece that adds to the pending line moves its time; an empty piece does not.
    if (bytes > 0) this.#restAt = t;
  }

  /** Ends the pending line, at the end of the stream, at the time it last grew. */
  flush(): void {
    if (this.#rest !== "" || this.#dropped !== null) this.#endPending("", this.#restAt);
  }

  /** The open commands as a name table and one `[name index, output bytes]` row each. */
  openRows(): { exes: string[]; rows: [number, number][] } {
    const index = new Map<string, number>();
    const rows: [number, number][] = [];
    for (const { exe, bytes } of this.openInfo.values()) {
      let at = index.get(exe);
      if (at === undefined) {
        at = index.size;
        index.set(exe, at);
      }
      rows.push([at, bytes]);
    }
    return { exes: [...index.keys()], rows };
  }

  oldestOpen(): number | null {
    let oldest: number | null = null;
    for (const at of this.open.values()) oldest = oldest === null ? at : Math.min(oldest, at);
    return oldest;
  }

  /** The first newline ends the pending line, which may have been dropped for its size. */
  #endPending(more: string, t: number): void {
    if (this.#dropped !== null)
      this.#event("other", sat(this.#dropped + Buffer.byteLength(more)), t);
    else this.#line(this.#rest + more, t);
    this.#rest = "";
    this.#restBytes = 0;
    this.#dropped = null;
  }

  #event(type: string, bytes: number, t: number): void {
    this.counts[type] = sat((this.counts[type] ?? 0) + 1);
    this.events.add([t, type, bytes]);
    this.last = { type, t };
  }

  #line(text: string, t: number): void {
    const bytes = Buffer.byteLength(text);
    // A line over the bound is not parsed, however its pieces came; blank or not.
    if (bytes > MAX_LINE) {
      this.#event("other", bytes, t);
      return;
    }
    if (text.trim() === "") return;
    this.#event(eventType(text), bytes, t);
    const o = object(text);
    if (o === null) return;
    const message = errorMessage(o);
    if (message !== undefined) this.errors.add([t, errorClass(message), bytes]);
    if (field(o, "type") === "item.completed" && field(itemOf(o), "type") === "agent_message")
      this.lastMessage = [...(field(itemOf(o), "text") ?? "")].length;
    const command = commandItem(o);
    if (command === null) return;
    if (command.type === "item.completed") {
      this.open.delete(command.id);
      this.openInfo.delete(command.id);
    } else if (command.type === "item.updated") {
      // An update only grows the output size of a command already open; its start time stays.
      const info = this.openInfo.get(command.id);
      if (info !== undefined) info.bytes = Math.max(info.bytes, command.outputBytes);
    } else if (this.open.size < MAX_OPEN) {
      this.open.set(command.id, t);
      this.openInfo.set(command.id, { exe: command.exe, bytes: command.outputBytes });
    }
  }
}

/** The CPU ticks and `rchar` of a set of processes at one sample. */
type Counters = { readonly ticks: Map<number, number>; readonly reads: Map<number, number> };

/**
 * The samples of the runtime and its commands, one row per sweep: the growth of CPU time and
 * of bytes read since the last row, the socket inodes open and new, and the live command
 * processes. The runtime's processes are those in the session of its group.
 */
class Sampler {
  readonly rows = new Tail<[number, number, number, number, number, number, number]>(SAMPLE_ROWS);
  #rt: Counters = { ticks: new Map(), reads: new Map() };
  #cmd = new Map<number, number>();
  #sockets = new Set<number>();
  /** The runtime's session, kept after its leader exits while helpers still run. */
  #own: number | undefined;

  add(view: SweepView, t: number): void {
    // No process table (no /proc): no row.
    if (view.procs.size === 0) return;
    this.#own = view.procs.get(view.group)?.session ?? this.#own;
    const own = this.#own;
    const rt: Counters = { ticks: new Map(), reads: new Map() };
    const cmd = new Map<number, number>();
    const sockets = new Set<number>();
    for (const [pid, s] of view.procs) {
      if (view.known.has(s.session)) cmd.set(pid, s.ticks);
      else if (own !== undefined && s.session === own) {
        rt.ticks.set(pid, s.ticks);
        rt.reads.set(pid, readBytes(view.proc, pid));
        for (const inode of socketInodes(view.proc, pid)) sockets.add(inode);
      }
    }
    const fresh = [...sockets].filter((inode) => !this.#sockets.has(inode)).length;
    this.rows.add([
      t,
      growth(this.#rt.ticks, rt.ticks, MS_PER_TICK),
      growth(this.#rt.reads, rt.reads),
      sockets.size,
      fresh,
      cmd.size,
      growth(this.#cmd, cmd, MS_PER_TICK),
    ]);
    this.#rt = rt;
    this.#cmd = cmd;
    this.#sockets = sockets;
  }
}

/** The trace text within the byte budget: the oldest samples go first, then the oldest events. */
function fit(build: () => unknown, samples: Tail<unknown>, events: Tail<unknown>): string {
  let text = JSON.stringify(build());
  while (Buffer.byteLength(text) > MAX_BYTES && (samples.shift() || events.shift()))
    text = JSON.stringify(build());
  return text;
}

/** Writes `text` as a new trace file of `dir` and prunes the dir. */
function store(dir: string, base: string, text: string, now: number): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let n = 0; n < NAME_TRIES; n++) {
    if (!writeNew(join(dir, `${base}-${n}.json`), `${text}\n`)) continue;
    prune(dir, now);
    return;
  }
}

export function onceTrace(deps: {
  readonly clock: Clock;
  readonly runtime: "codex" | "claude";
  readonly purpose: string;
  readonly timeoutMs: number;
  readonly sweepMs: number;
  readonly dir: string | undefined;
}): OnceTrace {
  const start = deps.clock.now();
  const since = () => Math.max(0, deps.clock.now() - start);
  const stream = new StreamLog();
  const sampler = new Sampler();
  // Old traces go at the start of each traced call too, not only when a call fails.
  if (deps.dir !== undefined && existsSync(deps.dir)) {
    try {
      prune(deps.dir, start);
    } catch {
      // A prune that fails is tried again at the next call.
    }
  }

  const build = (end: OnceEnd, t: number) => {
    const last = stream.last;
    const open = stream.openRows();
    const { events, errors } = stream;
    const samples = sampler.rows;
    return {
      v: 1,
      runtime: deps.runtime,
      purpose: deps.purpose,
      outcome: end.outcome,
      started_at: new Date(start).toISOString(),
      timeout_ms: deps.timeoutMs,
      sweep_ms: deps.sweepMs,
      duration_ms: t,
      stdout_bytes: sat(end.stdoutBytes),
      stderr_bytes: sat(end.stderrBytes),
      last_event: last?.type ?? null,
      last_event_ms: last?.t ?? null,
      silence_ms: last === null ? null : t - last.t,
      open_commands: { count: stream.open.size, oldest_ms: stream.oldestOpen() },
      events: {
        total: events.total,
        dropped: events.dropped,
        counts: stream.counts,
        rows: events.rows,
      },
      errors: { total: errors.total, rows: errors.rows },
      open_exes: open.exes,
      open_rows: open.rows,
      last_message_chars: stream.lastMessage,
      samples: { total: samples.total, dropped: samples.dropped, rows: samples.rows },
    };
  };

  return {
    stdout: (text) => stream.add(text, since()),
    sample: (view) => sampler.add(view, since()),
    fail(end) {
      const dir = deps.dir;
      if (dir === undefined) return;
      try {
        const t = since();
        stream.flush();
        const text = fit(() => build(end, t), sampler.rows, stream.events);
        if (Buffer.byteLength(text) > MAX_BYTES_OPEN) return;
        if (!OnceTraceFile.safeParse(JSON.parse(text)).success) return;
        store(dir, `${stamp(start)}-${deps.runtime}-${end.pid ?? 0}`, text, deps.clock.now());
      } catch {
        // A trace is evidence, not a result: a trace that fails never changes the call.
      }
    },
  };
}
