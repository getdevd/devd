import { join } from "node:path";
import { z } from "zod";
import {
  describeConfigError,
  devdHome,
  loadConfig,
  tickUsageLimitPatterns,
} from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { type Attention, attentionOf, type ScanFacts } from "../sessions/attention.ts";
import type { LifecycleDeps } from "../sessions/lifecycle.ts";
import { runnerOf } from "../sessions/lifecycle.ts";
import { refOf, sessionAddress } from "../sessions/ref.ts";
import {
  describeSessionError,
  type ScanReads,
  type SessionError,
  scanReads,
} from "../sessions/runner.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { openSessionDeps } from "./sessions.ts";

const SCAN_USAGE = `usage: devd scan --tl <project> [--json]

Prints one row per Engineer of <project> that needs a look, with an attention word. Read-only.
`;

const PANE_LINES = 40;
const GONE_WINDOW_MS = 86_400_000;

type ScanRow = {
  readonly address: string;
  readonly card_id: string | null;
  readonly machine: string;
  readonly state: SessionRow["status"];
  readonly exit_reason: SessionRow["exit_reason"];
  readonly idle_s: number | null;
  readonly quiet_s: number | null;
  readonly tool_running: boolean | null;
  readonly blocked_reason: string | null;
  readonly unread_count: number;
  readonly unread_age_s: number | null;
  readonly attention: Attention;
  readonly error: string | null;
};

/** The gone sessions whose exit one batch reads. */
const EXIT_BATCH_ROWS = 100;

/** The slice of gone sessions one scan reads the exit of, and where the next pass starts. */
type Slice = {
  readonly exits: ReadonlyMap<string, number>;
  readonly ids: ReadonlySet<string>;
  readonly used: number;
  readonly next: string;
};

const goneCandidate = (row: SessionRow): boolean => {
  if (row.status !== "gone") return false;
  const reason = row.exit_reason;
  return reason === null || reason === "wall-time" || reason === "blocked";
};

/**
 * The newest row of each session name of `project`. A card's Engineer and its verifier have
 * their own names, so a newer verifier row never hides the Engineer row.
 */
function newestRows(store: Store, project: string): SessionRow[] {
  const newest = new Map<string, SessionRow>();
  for (const row of store.listSessions()) {
    if (row.role !== "engineer" || row.project !== project || row.card_id === null) continue;
    newest.set(row.name, row);
  }
  return [...newest.values()];
}

/**
 * The gone sessions after `after`, in session order, that this scan reads the exit of: at most
 * `batches` batches of `EXIT_BATCH_ROWS`. Each batch is one query on the exit index with a row limit. `next` is the
 * last session read, or "" when none is left, so the next pass starts again at the first.
 */
function sliceOf(
  store: Store,
  rows: readonly SessionRow[],
  after: string,
  batches: number,
  carry: readonly string[],
): Slice {
  const goneIds = rows.filter(goneCandidate).map((r) => r.session_id);
  const room = batches * EXIT_BATCH_ROWS;
  // The sessions the last pass left waiting come first, then the ones after the cursor.
  const waiting = goneIds
    .filter((id) => carry.includes(id))
    .sort()
    .slice(0, room);
  const gone = goneIds.filter((id) => id > after && !waiting.includes(id)).sort();
  const fresh = gone.slice(0, room - waiting.length);
  const taken = [...waiting, ...fresh];
  const next = fresh.length < gone.length ? (fresh.at(-1) ?? after) : "";
  const exits = new Map<string, number>();
  for (let i = 0; i < taken.length; i += EXIT_BATCH_ROWS)
    for (const [id, at] of store.latestExitTimes(taken.slice(i, i + EXIT_BATCH_ROWS)))
      exits.set(id, at);
  return { exits, ids: new Set(taken), used: Math.ceil(taken.length / EXIT_BATCH_ROWS), next };
}

/**
 * The rows a scan looks at: each session name's newest row, if live or recently gone. A gone
 * row is judged when it is in this pass's slice; the others wait for the pass whose slice holds
 * them.
 */
function included(rows: readonly SessionRow[], now: number, slice: Slice) {
  const keep = (row: SessionRow): boolean => {
    if (
      row.status === "running" ||
      row.status === "waiting-in-hook" ||
      row.status === "unreachable"
    )
      return true;
    if (!goneCandidate(row) || !slice.ids.has(row.session_id)) return false;
    const last = slice.exits.get(row.session_id);
    return last !== undefined && now - last <= GONE_WINDOW_MS;
  };
  return rows.filter(keep).sort((a, b) => ((a.card_id ?? "") < (b.card_id ?? "") ? -1 : 1));
}

type Facts = { -readonly [K in keyof ScanFacts]: ScanFacts[K] };

/** A runner result as a scan read. */
function readOf<T, U>(
  res: Result<T, SessionError>,
  value: (v: T) => U,
): { ok: true; value: U } | { ok: false; error: string } {
  return res.ok
    ? { ok: true, value: value(res.value) }
    : { ok: false, error: describeSessionError(res.error) };
}

/** A row's reads: the scan's reads of it, or the error of its machine's call as a whole. */
type RowReads = Result<ScanReads, SessionError>;

/** The error of a row its machine's scan did not read at all, or null when it was read. */
const notRead = (reads: RowReads | undefined): SessionError | null =>
  reads !== undefined && !reads.ok && reads.error.kind === "worker-too-old" ? reads.error : null;

/** The facts a row's reads give; a call that failed as a whole fails the row's status read. */
function factsOf(reads: RowReads, facts: Facts): void {
  // A row that was not read keeps no read at all: it is neither reached nor unreachable.
  if (notRead(reads) !== null) return;
  if (!reads.ok) {
    facts.status = { ok: false, error: describeSessionError(reads.error) };
    return;
  }
  const { status, activity, idle, pane } = reads.value;
  facts.status = readOf(status, (v) => (v === "no-pane" ? "stopped" : v));
  if (activity !== undefined) facts.activity = readOf(activity, (v) => v);
  if (idle !== undefined) facts.idle = readOf(idle, (v) => v);
  if (pane === undefined) return;
  facts.pane = pane.ok
    ? { ok: true, text: pane.value }
    : {
        ok: false,
        error: describeSessionError(pane.error),
        gone: pane.error.kind === "pane-failed" && pane.error.gone === true,
      };
}

/** What a `scan_read` record says of one session's status read: the status, or the error kind. */
const statusWord = (reads: RowReads): string =>
  !reads.ok
    ? reads.error.kind
    : reads.value.status.ok
      ? reads.value.status.value
      : reads.value.status.error.kind;

/**
 * Reads the live rows of one machine in one runner call and logs it. Each row gets the reads
 * the runner returned for its own session id.
 */
async function readMachine(
  machine: string,
  rows: readonly SessionRow[],
  deps: LifecycleDeps & { readonly logger: Logger },
  out: Map<string, RowReads>,
): Promise<void> {
  const first = rows[0];
  if (first === undefined) return;
  const started = deps.clock.now();
  const res = await scanReads(runnerOf(first, deps), rows.map(refOf), PANE_LINES, deps.clock);
  const byId = new Map(res.ok ? res.value.map((r) => [r.sessionId, r]) : []);
  const unread = err<SessionError>({
    kind: "status-failed",
    detail: `machine ${machine}: the reads hold no answer for the session`,
  });
  const reads = rows.map((row): RowReads => {
    if (!res.ok) return res;
    const own = byId.get(row.session_id);
    return own === undefined ? unread : ok(own);
  });
  rows.forEach((row, i) => {
    const read = reads[i];
    if (read !== undefined) out.set(row.session_id, read);
  });
  deps.logger.log({
    kind: "scan_read",
    machine,
    sessions: rows.map((r) => r.session_id),
    statuses: reads.map(statusWord),
    duration_ms: Math.max(0, deps.clock.now() - started),
  });
}

/**
 * The reads of every live row, by session id. The rows of one machine are read in one call,
 * so a worker costs one round trip per scan, not four per Engineer. The machines are read
 * side by side, so a slow machine, HQ's own sessions among them, delays no other machine's
 * reads or its scan_read record. Gone rows are not read.
 */
async function readLiveRows(
  rows: readonly SessionRow[],
  deps: LifecycleDeps & { readonly logger: Logger },
): Promise<Map<string, RowReads>> {
  const byMachine = new Map<string, SessionRow[]>();
  for (const row of rows) {
    if (row.status === "gone") continue;
    byMachine.set(row.machine, [...(byMachine.get(row.machine) ?? []), row]);
  }
  const out = new Map<string, RowReads>();
  await Promise.all(
    [...byMachine].map(([machine, group]) => readMachine(machine, group, deps, out)),
  );
  return out;
}

async function scanRow(
  row: SessionRow,
  reads: RowReads | undefined,
  deps: LifecycleDeps,
  store: Store,
  patterns: readonly string[],
): Promise<ScanRow> {
  const pending = store.pendingMessages([row.session_id, row.name]);
  const oldest = Math.min(...pending.map((m) => m.created_at));
  const facts: Facts = {
    // An unreachable row is live: the reads of this scan decide whether it still is.
    store_status: row.status === "unreachable" ? "running" : row.status,
    exit_reason: row.exit_reason,
    status: null,
    activity: null,
    idle: null,
    pane: null,
    unread_count: pending.length,
  };
  if (reads !== undefined) factsOf(reads, facts);
  const skipped = notRead(reads);
  const { attention, error }: { attention: Attention; error: string | null } =
    skipped === null
      ? attentionOf(facts, patterns)
      : { attention: "not-read", error: describeSessionError(skipped) };
  const activity = facts.activity?.ok === true ? facts.activity.value : null;
  return {
    address: sessionAddress(row),
    card_id: row.card_id,
    machine: row.machine,
    state: row.status,
    exit_reason: row.exit_reason,
    idle_s: facts.idle?.ok === true ? facts.idle.value : null,
    quiet_s: activity?.quiet_s ?? null,
    tool_running: activity?.tool_running ?? null,
    blocked_reason: store.blockedReason(row.session_id),
    unread_count: pending.length,
    unread_age_s: pending.length === 0 ? null : Math.floor((deps.clock.now() - oldest) / 1000),
    attention,
    error,
  };
}

function textLine(r: ScanRow): string {
  const tool = r.tool_running === null ? "-" : r.tool_running ? "yes" : "no";
  return [
    r.address,
    r.state,
    r.idle_s === null ? "idle -" : `idle ${r.idle_s}s`,
    `tool ${tool}`,
    `unread ${r.unread_count}`,
    r.attention,
  ].join("  ");
}

/** The tick passes a cursor and an allowance of batches; a plain scan reads every batch. */
function readSlice(
  store: Store,
  rows: readonly SessionRow[],
  flags: {
    "exit-after"?: string | undefined;
    "exit-batches"?: string | undefined;
    "exit-carry"?: string | undefined;
  },
) {
  const cursor = flags["exit-after"];
  if (cursor === undefined) return sliceOf(store, rows, "", Number.POSITIVE_INFINITY, []);
  const carry = (flags["exit-carry"] ?? "").split(",").filter((id) => id !== "");
  return sliceOf(store, rows, cursor, Number(flags["exit-batches"] ?? 1), carry);
}

/** The JSON of a scan: the rows, and with a cursor where the next pass carries on and what it used. */
function envelope(rows: readonly ScanRow[], cursor: string | undefined, slice: Slice) {
  return cursor === undefined
    ? { rows }
    : { rows, exit_next: slice.next, exit_batches: slice.used };
}

/** `devd scan --tl <project> [--json]`. Read-only. */
export async function scanCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      tl: { type: "string" },
      json: { type: "boolean" },
      "exit-after": { type: "string" },
      "exit-batches": { type: "string" },
      "exit-carry": { type: "string" },
    },
    z
      .strictObject({
        tl: z.string().optional(),
        json: z.boolean().optional(),
        "exit-after": z.string().optional(),
        "exit-batches": z.string().regex(/^\d+$/).optional(),
        "exit-carry": z.string().optional(),
      })
      .refine((f) => f.tl !== undefined && f.tl !== "", { message: "--tl <project> is required" }),
    z.array(z.string()),
  );
  const extra = parsed.ok ? parsed.value.positionals[0] : undefined;
  if (!parsed.ok || extra !== undefined) {
    const error = parsed.ok ? `unexpected argument: ${extra}` : parsed.error;
    deps.err(`devd scan: ${error}\n${SCAN_USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "scan");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened.value;
  try {
    const config = loadConfig(join(devdHome(deps.env), "config.json"));
    if (!config.ok) {
      deps.err(`${describeConfigError(config.error)}\n`);
      return EXIT_USAGE;
    }
    const patterns = tickUsageLimitPatterns(config.value);
    const rows: ScanRow[] = [];
    const cursor = parsed.value.flags["exit-after"];
    const project = parsed.value.flags.tl ?? "";
    const newest = newestRows(store, project);
    const slice = readSlice(store, newest, parsed.value.flags);
    const scanned = included(newest, deps.clock.now(), slice);
    const reads = await readLiveRows(scanned, opened.value);
    for (const row of scanned)
      rows.push(await scanRow(row, reads.get(row.session_id), opened.value, store, patterns));
    if (parsed.value.flags.json === true)
      deps.out(`${JSON.stringify(envelope(rows, cursor, slice))}\n`);
    else for (const r of rows) deps.out(`${textLine(r)}\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}
