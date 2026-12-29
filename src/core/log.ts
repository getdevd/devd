import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Clock } from "./clock.ts";
import { type CompressOptions, compressLater } from "./compress-later.ts";

/** One structured log line. Every external process started by run() writes one. */
const ProcessLogRecord = z.strictObject({
  kind: z.literal("process"),
  executable: z.string(),
  purpose: z.string(),
  exit_code: z.number().int().nullable(),
  timed_out: z.boolean(),
  duration_ms: z.number().nonnegative(),
  truncated: z.boolean(),
  verb: z.string().nullable().optional(),
  session: z.string().nullable().optional(),
  step: z.string().nullable().optional(),
  spawn_error: z.string().optional(),
});

/** One `devd verify` call and how it ended. `error_code` is null when it passed. */
const VerifyLogRecord = z.strictObject({
  kind: z.literal("verify"),
  card: z.string(),
  attempt: z.number().int().positive(),
  outcome: z.enum(["passed", "failed", "inconclusive"]),
  duration_ms: z.number().nonnegative(),
  error_code: z.string().nullable(),
});

/**
 * One `devd hook` call: the hook, what it decided and how long it took. The tool input
 * (a command or a path) is never logged: a command can hold a token.
 */
const HookLogRecord = z.strictObject({
  kind: z.literal("hook"),
  hook: z.string(),
  decision: z.enum(["allow", "deny"]),
  session_id: z.string().nullable(),
  duration_ms: z.number().nonnegative(),
});

/** One change of the owner's `decisions.md` by `devd decision add` or `remove`. */
const DecisionLogRecord = z.strictObject({
  kind: z.literal("decision"),
  op: z.enum(["add", "remove"]),
  id: z.string(),
});

/** The wall time of one stage of one `devd poll`; the owner channel line also names its state. */
const PollStageLogRecord = z.strictObject({
  kind: z.literal("poll_stage"),
  stage: z.string(),
  duration_ms: z.number().nonnegative(),
  channel: z.enum(["ok", "off"]).optional(),
});

/**
 * One `devd poll` pass: its wall time, its outside calls by class, and for each worker the
 * store showed as running at pass start, the outcome of its first read.
 */
const PassCallsLogRecord = z.strictObject({
  kind: z.literal("pass_calls"),
  wall_ms: z.number().nonnegative(),
  snapshot_first: z.number().int().nonnegative(),
  snapshot_after_write: z.number().int().nonnegative(),
  live: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
  older_worker: z.number().int().nonnegative(),
  login: z.number().int().nonnegative(),
  small_ssh: z.number().int().nonnegative(),
  tracker: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
  workers: z.array(
    z.strictObject({
      machine: z.string(),
      first_read: z.enum(["snapshot", "no_answer", "older_worker"]),
    }),
  ),
});

/** The wall time of one phase of a tick pass; `project` is set for a phase inside a project pass. */
const TickPhaseLogRecord = z.strictObject({
  kind: z.literal("tick_phase"),
  phase: z.string(),
  project: z.string().optional(),
  duration_ms: z.number().nonnegative(),
});

/** One recovery sweep: the addresses it grouped and the number of sessions it visited. */
const RecoverySweepLogRecord = z.strictObject({
  kind: z.literal("recovery_sweep"),
  /** The devd version that ran the sweep, so a check reads only the ticks of one version. */
  version: z.string(),
  addresses: z.number().int().nonnegative(),
  visited: z.number().int().nonnegative(),
});

/** One batched triage call: the sessions it asked about, the state each got, and how it ended. */
const TriageCallLogRecord = z.strictObject({
  kind: z.literal("triage_call"),
  sessions: z.array(z.string()),
  /** Per session, in `sessions` order: its stored state, or `unsure-retry` when it is asked again. */
  states: z.array(z.string()),
  outcome: z.enum(["ok", "timeout", "failed", "invalid"]),
  duration_ms: z.number().nonnegative(),
});

/**
 * One machine's scan reads, made in one call: the sessions asked about and, per session in
 * `sessions` order, its status read as returned (`running`, another status, or the error kind).
 * A call that failed as a whole gives each session the error kind its status read gets.
 */
const ScanReadLogRecord = z.strictObject({
  kind: z.literal("scan_read"),
  machine: z.string(),
  sessions: z.array(z.string()),
  statuses: z.array(z.string()),
  duration_ms: z.number().nonnegative(),
});

/** One transcript measure: the files, the bytes read past their stored offsets, and the wall time. */
const TranscriptMeasureLogRecord = z.strictObject({
  kind: z.literal("transcript_measure"),
  session: z.string(),
  files: z.number().int().nonnegative(),
  bytes_read: z.number().int().nonnegative(),
  duration_ms: z.number().nonnegative(),
});

/**
 * The tracker reads of one TL wake's candidate list, the picks in order and the card chosen.
 * `excluded` says why a pick was passed over: a wake of it in the last 15 minutes, or the
 * project's groom wakes for the hour used up, or a groom pick while the project's ready-low
 * message holds (`groom_held`); null when it was not. `answered` lists the card
 * and kind pairs dropped because the current TL session acked such a wake, and
 * `chosen_without_answered` the pick the wake would name without that drop.
 */
const TlWakeReadLogRecord = z.strictObject({
  kind: z.literal("tl_wake_read"),
  project: z.string(),
  base_calls: z.number().int().nonnegative(),
  milestone_calls: z.number().int().nonnegative(),
  milestone_projects: z.array(z.string()),
  duration_ms: z.number().nonnegative(),
  picks: z.array(
    z.strictObject({
      card: z.string(),
      groom: z.boolean(),
      excluded: z.enum(["suppressed", "groom-limit", "groom-held"]).nullable(),
    }),
  ),
  chosen: z.string().nullable(),
  /** The ready-low hold at judgment: groom picks are excluded while it holds. */
  groom_held: z.boolean(),
  answered: z.array(z.strictObject({ card: z.string(), kind: z.string() })),
  chosen_without_answered: z.strictObject({ card: z.string(), kind: z.string() }).nullable(),
});

/** The calls to one store method during one `devd poll`, and their wall time. */
const StoreCallsLogRecord = z.strictObject({
  kind: z.literal("store_calls"),
  method: z.string(),
  calls: z.number().int().nonnegative(),
  total_ms: z.number().nonnegative(),
  max_ms: z.number().nonnegative(),
});

/** One card cache write of a tracker read: the fields that differed, cached against tracker. */
const CardWriteLogRecord = z.strictObject({
  kind: z.literal("card_write"),
  card: z.string(),
  changed: z
    .array(
      z.strictObject({
        /** The cached field that differed, or `stage` for the stored observation. */
        field: z.string().min(1),
        before: z.string().nullable(),
        after: z.string().nullable(),
      }),
    )
    .min(1),
});

/**
 * The requests one tracker method sent during one `devd poll`, each page counted, and their
 * wall time until each answer or failure arrived. Answers kept from an earlier read are not counted.
 */
const TrackerCallsLogRecord = z.strictObject({
  kind: z.literal("tracker_calls"),
  method: z.string(),
  calls: z.number().int().nonnegative(),
  total_ms: z.number().nonnegative(),
  max_ms: z.number().nonnegative(),
});

/**
 * The event rows the store reads fetched in one `devd poll`, in all and by read method, and
 * the rows that needed the zod parse because a hand check failed.
 */
const EventsReadLogRecord = z.strictObject({
  kind: z.literal("events_read"),
  total: z.number().int().nonnegative(),
  methods: z.record(z.string(), z.number().int().nonnegative()),
  zod_rows: z.number().int().nonnegative(),
});

/**
 * One timed tick call. `beat` is the id of the pass's `tick.beat` event, or null for a call
 * made before the beat was written.
 */
const TickTimingLogRecord = z.strictObject({
  kind: z.literal("tick_timing"),
  beat: z.number().int().nullable(),
  card: z.string(),
  call: z.string(),
  elapsed_ms: z.number().nonnegative(),
});

/**
 * One outside call of a tick pass (an ssh, gh, git or tracker call, a runner or worker call):
 * its label, its time, and the step of the pass that made it. It is a kind of its own: the
 * `tick_timing` records are the card reads the read audit counts, and stay as they are.
 */
const TickCallLogRecord = z.strictObject({
  kind: z.literal("tick_call"),
  beat: z.number().int().nullable(),
  step: z.string(),
  call: z.string(),
  elapsed_ms: z.number().nonnegative(),
});

/** A tick rule met a running verifier of a landed card and left it running. */
const TickKeepLogRecord = z.strictObject({
  kind: z.literal("tick_keep"),
  rule: z.enum(["release", "handoff", "gone-verifier"]),
  session: z.string(),
  card: z.string(),
});

/**
 * One attempt of the tick to send a card with a failed live check back to its Engineer: the
 * start time, the git calls that the update of this worktree made, and how the attempt ended.
 */
const SendBackLogRecord = z.strictObject({
  kind: z.literal("send_back"),
  /** The version of the devd that ran the tick. */
  version: z.string(),
  card: z.string(),
  session: z.string(),
  machine: z.string(),
  started_at: z.number(),
  git_calls: z.number().int().nonnegative(),
  outcome: z.enum(["resumed", "held"]),
  reason: z.string().nullable(),
});

/** One line at the start of each pass, before any step runs. */
const TickStartLogRecord = z.strictObject({
  kind: z.literal("tick_start"),
  beat: z.number().int().nullable(),
});

/** One line of a pass that did nothing because the store disk was under the critical line. */
const TickDiskPauseLogRecord = z.strictObject({
  kind: z.literal("tick_disk_pause"),
  free_bytes: z.number().int().nonnegative(),
  critical_bytes: z.number().int().positive(),
});

/** One line per pass: its wall time and the three steps that took the most of it. */
const TickPassLogRecord = z.strictObject({
  kind: z.literal("tick_pass"),
  beat: z.number().int().nullable(),
  total_ms: z.number().nonnegative(),
  top: z.array(z.strictObject({ step: z.string(), duration_ms: z.number().nonnegative() })),
  /** The store methods that took the most time in this pass, up to three. */
  store_top: z.array(
    z.strictObject({ method: z.string(), calls: z.number(), total_ms: z.number() }),
  ),
  /** The store queries of card events, sessions and blockers this pass made; a lookup its read answered is none. */
  store_queries: z.strictObject({
    cardEventsOfKind: z.number().int().nonnegative(),
    getSession: z.number().int().nonnegative(),
    listBlockers: z.number().int().nonnegative(),
    needBlockerStates: z.number().int().nonnegative(),
    listSessions: z.number().int().nonnegative(),
    endedCards: z.number().int().nonnegative(),
    engineerSessionsOfCard: z.number().int().nonnegative(),
    cardsWithOpenAsk: z.number().int().nonnegative(),
  }),
  /** For each kept read: the calls this pass made and the times its function ran. */
  kept_reads: z.record(
    z.string(),
    z.strictObject({
      calls: z.number().int().nonnegative(),
      runs: z.number().int().nonnegative(),
    }),
  ),
});

/** One machine that 2 or more resumes of a pass asked `ensure` for; the pass ran it once. */
const EnsureMemoLogRecord = z.strictObject({
  kind: z.literal("ensure_memo"),
  beat: z.number().int().nullable(),
  alias: z.string(),
  requests: z.number().int().min(2),
});

/** The evidence of one machine the sweep found busy; lists hold at most 20 entries. */
const MachineBusyLogRecord = z.strictObject({
  kind: z.literal("machine_busy"),
  machine: z.string(),
  hq_rows: z.array(z.string()),
  worker_sessions: z.array(z.string()),
  stale_rows: z.array(z.string()),
  spawns_in_flight: z.array(z.string()),
  foreign: z.number().int().nonnegative(),
  worker_error: z.string().nullable(),
  load_busy: z.strictObject({ load1: z.number(), cores: z.number() }).nullable(),
});

/** The stored telemetry events one poll's prune deleted, in committed batches. */
const TelemetryPruneLogRecord = z.strictObject({
  kind: z.literal("telemetry_prune"),
  deleted: z.number().int().nonnegative(),
});

/**
 * The calls of one stored fold in one `devd poll`: the event rows `step` applied, whether a
 * call started from `init()`, the size of the state text, and the time spent reading,
 * decoding, stepping and encoding.
 */
const FoldLogRecord = z.strictObject({
  kind: z.literal("fold"),
  name: z.string(),
  calls: z.number().int().nonnegative(),
  rows: z.number().int().nonnegative(),
  rebuilt: z.boolean(),
  state_bytes: z.number().int().nonnegative(),
  load_ms: z.number().nonnegative(),
  decode_ms: z.number().nonnegative(),
  step_ms: z.number().nonnegative(),
  encode_ms: z.number().nonnegative(),
});

/** A stored fold row that was not valid and was built again from the first event. */
const FoldInvalidLogRecord = z.strictObject({
  kind: z.literal("fold_invalid"),
  name: z.string(),
  reason: z.string(),
});

/** A fold write that did not get the write lock in time: the next call applies the rows again. */
const FoldWriteSkippedLogRecord = z.strictObject({
  kind: z.literal("fold_write_skipped"),
  name: z.string(),
  waited_ms: z.number().int().nonnegative(),
});

/**
 * One Linear request: the GraphQL operation name, its wall time, how it ended and the label of
 * the tick call scope it ran in (null outside one). It holds no query text, variable, id or key.
 */
const TrackerCallLogRecord = z.strictObject({
  kind: z.literal("tracker_call"),
  operation: z.string(),
  duration_ms: z.number().nonnegative(),
  outcome: z.enum(["ok", "not-found", "request-failed", "bad-response"]),
  scope: z.string().nullable(),
  /** Where the request's key came from, when the caller knew. */
  key_source: z.enum(["env", "poll", "key-file"]).optional(),
  /** The tick or poll step that made the call, when it ran inside one. */
  step: z.string().optional(),
  /** A card-list call: its set holds closed states. */
  closed_states: z.boolean().optional(),
  /** A card-list call: it asks only for cards changed since a time. */
  changed_since: z.boolean().optional(),
});

/**
 * One write to the poll env file by devd (`write`: the command, the session role and the key
 * name), or a read that saw the file change by a writer devd does not know (`changed`: the new
 * mtime). It never holds a key value.
 */
const PollEnvLogRecord = z.strictObject({
  kind: z.literal("poll_env"),
  op: z.enum(["write", "changed"]),
  key: z.string().optional(),
  command: z.string().optional(),
  role: z.string().optional(),
  mtime_ms: z.number().optional(),
});

/**
 * The processes of one shell command of a one-shot call, killed after the call's cut line or
 * at its end (`reason`): the command's session id and the distinct process names. It holds no
 * command line: one can hold a token.
 */
const CommandCutLogRecord = z.strictObject({
  kind: z.literal("command-cut"),
  session: z.number().int().positive(),
  names: z.array(z.string()),
  /** `line`: killed after the call's cut line; `end`: killed when the call ended. */
  reason: z.enum(["line", "end"]),
});

/** A review call that was skipped for the next reviewer of its list. */
const ReviewFallbackLogRecord = z.strictObject({
  kind: z.literal("review_fallback"),
  review: z.string(),
  skipped: z.string(),
  reason: z.enum(["rate-limited", "missing-tool"]),
  next: z.string(),
});

/** The reviewer that answered a review call after earlier ones were skipped. */
const ReviewAnsweredLogRecord = z.strictObject({
  kind: z.literal("review_answered"),
  review: z.string(),
  by: z.string(),
});

/** One shell read that a checkout-reading codex reviewer made: the program and its operands. */
const ReviewToolCallLogRecord = z.strictObject({
  kind: z.literal("review_tool_call"),
  tool: z.string(),
  program: z.string(),
  operands: z.array(z.string()),
});

/** Which source gave the Google token of a `vertex` review. Never holds a token. */
const ReviewTokenLogRecord = z.strictObject({
  kind: z.literal("review_token"),
  source: z.enum(["user_login", "metadata_server"]),
});

/**
 * One open of the store file: the process, the open flags, and the device and inode of the
 * database file, of `-wal` and of `-shm` (null when a file is absent). Two connections that
 * overlap in time must show the same `-shm` device and inode. It holds no row text and no secret.
 */
const StoreOpenLogRecord = z.strictObject({
  kind: z.literal("store_open"),
  pid: z.number().int().positive(),
  path: z.string(),
  mode: z.enum(["write", "read-only"]),
  flags: z.array(z.string()),
  files: z.strictObject({
    db: z.strictObject({ dev: z.number(), ino: z.number() }).nullable(),
    wal: z.strictObject({ dev: z.number(), ino: z.number() }).nullable(),
    shm: z.strictObject({ dev: z.number(), ino: z.number() }).nullable(),
  }),
});

export const LogRecord = z.discriminatedUnion("kind", [
  StoreOpenLogRecord,
  z.strictObject({
    kind: z.literal("spec_evidence"),
    environment: z.string(),
    operation: z.enum(["deployment", "configuration", "logs", "runbook"]),
    request_lookup: z.boolean(),
    status: z.enum(["ok", "denied", "missing", "unavailable", "invalid", "revoked"]),
  }),
  ReviewTokenLogRecord,
  ReviewFallbackLogRecord,
  ReviewAnsweredLogRecord,
  ReviewToolCallLogRecord,
  CommandCutLogRecord,
  TrackerCallLogRecord,
  PollEnvLogRecord,
  FoldLogRecord,
  FoldInvalidLogRecord,
  FoldWriteSkippedLogRecord,
  EventsReadLogRecord,
  TickTimingLogRecord,
  TickCallLogRecord,
  TickStartLogRecord,
  TickDiskPauseLogRecord,
  TickPassLogRecord,
  EnsureMemoLogRecord,
  MachineBusyLogRecord,
  TelemetryPruneLogRecord,
  TlWakeReadLogRecord,
  StoreCallsLogRecord,
  CardWriteLogRecord,
  TrackerCallsLogRecord,
  PollStageLogRecord,
  PassCallsLogRecord,
  TickPhaseLogRecord,
  RecoverySweepLogRecord,
  TickKeepLogRecord,
  SendBackLogRecord,
  TriageCallLogRecord,
  ScanReadLogRecord,
  TranscriptMeasureLogRecord,
  ProcessLogRecord,
  VerifyLogRecord,
  HookLogRecord,
  DecisionLogRecord,
  z.strictObject({
    kind: z.literal("message"),
    level: z.enum(["info", "warn", "error"]),
    text: z.string(),
  }),
]);
export type LogRecord = z.infer<typeof LogRecord>;

export type LogLine = LogRecord & { readonly at: number };

export interface Logger {
  log(record: LogRecord): void;
}

/** Keeps every line in memory. Used by tests. */
export class MemoryLogger implements Logger {
  readonly lines: LogLine[] = [];
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  log(record: LogRecord): void {
    this.lines.push({ ...record, at: this.#clock.now() });
  }
}

/** True once this process has warned of a failed log write. */
let warnedOfWrite = false;
let warnWrite = (text: string): void => {
  process.stderr.write(text);
};

/** Lets a test see the once-per-process warning again, written to `warn` (stderr by default). */
export function resetLogWriteWarning(
  warn: (text: string) => void = (text) => {
    process.stderr.write(text);
  },
): void {
  warnedOfWrite = false;
  warnWrite = warn;
}

/**
 * Appends one JSON object per line to a file. When the file does not end in a newline (an
 * earlier write stopped part way), a newline is written first, so the next record starts on
 * its own line. A failed write throws, unless `warnOnce` is set: then it never stops the
 * caller, the first failure in a process warns on stderr, and the record is lost.
 */
export class JsonlFileLogger implements Logger {
  readonly #path: string;
  readonly #clock: Clock;
  readonly #warnOnce: boolean;

  constructor(path: string, clock: Clock, opts: { readonly warnOnce?: boolean } = {}) {
    this.#path = path;
    this.#clock = clock;
    this.#warnOnce = opts.warnOnce === true;
  }

  log(record: LogRecord): void {
    const line = `${JSON.stringify({ at: this.#clock.now(), ...record })}\n`;
    try {
      appendLine(this.#path, line);
    } catch (e) {
      if (!this.#warnOnce) throw e;
      if (warnedOfWrite) return;
      warnedOfWrite = true;
      const text = e instanceof Error ? e.message : String(e);
      warnWrite(`devd: warning: could not write the log ${this.#path}: ${text}\n`);
    }
  }
}

/** The size cap of one log file, in bytes. `DEVD_LOG_MAX_BYTES` replaces it. */
const LOG_MAX_BYTES = 256 * 1024 * 1024;
/** How many rotated files stay after a rotation. */
const ROTATED_KEPT = 4;
/** A rotation lock older than this is taken over. */
const LOCK_STALE_MS = 10 * 60 * 1000;
/** A plain rotated file this old and still plain is compressed by the next rotation. */
const PLAIN_STALE_MS = 60 * 1000;

function logCap(): number {
  const n = Number(process.env.DEVD_LOG_MAX_BYTES);
  return Number.isInteger(n) && n > 0 ? n : LOG_MAX_BYTES;
}

/**
 * Renames a log over the cap to `<log>.<time>` under the lock folder `<log>.rotating`, keeps
 * the newest rotated files and compresses the new one. A process that cannot get the lock
 * returns and writes to the live file.
 */
function rotate(path: string, cap: number): void {
  const lock = `${path}.rotating`;
  try {
    mkdirSync(lock);
  } catch {
    let age = 0;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      return;
    }
    if (age < LOCK_STALE_MS) return;
    try {
      rmdirSync(lock);
      mkdirSync(lock);
    } catch {
      return;
    }
  }
  try {
    if (statSync(path).size < cap) return;
    let stamp = Date.now();
    let rotated = `${path}.${stamp}`;
    while (rotatedExists(rotated)) rotated = `${path}.${++stamp}`;
    renameSync(path, rotated);
    prune(path, rotated);
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // The lock is gone already.
    }
  }
}

function rotatedExists(path: string): boolean {
  for (const p of [path, `${path}.gz`]) {
    try {
      statSync(p);
      return true;
    } catch {
      // Not there.
    }
  }
  return false;
}

type Rotated = { readonly name: string; readonly stamp: number; readonly plain: boolean };

/** The rotated names of `path` in its folder, newest first. */
function listRotated(path: string): Rotated[] {
  const base = basename(path);
  const found: Rotated[] = [];
  for (const name of readdirSync(dirname(path))) {
    const m = name.startsWith(`${base}.`)
      ? /^(\d+)(\.gz)?$/.exec(name.slice(base.length + 1))
      : null;
    if (m) found.push({ name, stamp: Number(m[1]), plain: m[2] === undefined });
  }
  return found.sort((a, b) => b.stamp - a.stamp);
}

function removeQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Another process removed it.
  }
}

/** True for a plain rotated file that nobody has written to for a while. */
function staleFile(file: string): boolean {
  try {
    return Date.now() - statSync(file).mtimeMs >= PLAIN_STALE_MS;
  } catch {
    return false;
  }
}

/** Removes the rotated names of `path` past the newest few, then compresses plain ones. */
function prune(path: string, justRotated: string): void {
  const dir = dirname(path);
  const found = listRotated(path);
  for (const f of found.slice(ROTATED_KEPT)) removeQuietly(join(dir, f.name));
  for (const f of found.slice(0, ROTATED_KEPT)) {
    const full = join(dir, f.name);
    if (f.plain && (full === justRotated || staleFile(full))) compressLog(full);
  }
}

/** The log job starts after 5 seconds and does not run `gzip -t`. */
const LOG_COMPRESS: CompressOptions = { delaySeconds: 5, verify: false };

function compressLog(file: string): void {
  compressLater(file, LOG_COMPRESS);
}

/** The logs whose plain rotated files this process has already looked at. */
const retried = new Set<string>();

/**
 * Once per process and log: compresses a plain rotated file that an earlier compressor left
 * behind (a stop or a kill took it). The job's flock keeps two processes from both compressing.
 */
function retryPlain(path: string): void {
  if (retried.has(path)) return;
  retried.add(path);
  try {
    const dir = dirname(path);
    for (const f of listRotated(path)) {
      const full = join(dir, f.name);
      if (f.plain && staleFile(full)) compressLog(full);
    }
  } catch {
    // The log is still written.
  }
}

/** Appends `line`, after a newline when the file's last byte is not one. Throws on a short write. */
function appendLine(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const cap = logCap();
  retryPlain(path);
  let fd = openSync(path, "a+");
  try {
    if (fstatSync(fd).size >= cap) {
      closeSync(fd);
      try {
        rotate(path, cap);
      } catch {
        // A failed rotation never stops the write.
      }
      fd = openSync(path, "a+");
    }
    const size = fstatSync(fd).size;
    let text = line;
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) text = `\n${line}`;
    }
    const bytes = Buffer.from(text);
    const written = writeSync(fd, bytes);
    if (written !== bytes.length)
      throw new Error(`short write: ${written} of ${bytes.length} bytes`);
  } finally {
    closeSync(fd);
  }
}
