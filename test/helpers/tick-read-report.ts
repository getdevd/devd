/**
 * The tracker reads of the last tick passes, per pass, from the store and the log.
 * The database is opened read-only; nothing is written and no tracker is read.
 */
import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { LogRecord } from "../../src/core/log.ts";

/**
 * Read-only audit of the tracker reads of tick passes. The `tick.beat` and `tick.deferred`
 * events come from the store; the timings come from the log's `tick_timing` records, each
 * keyed by the id of its pass's beat. The records hold no stage, tracker state or version:
 * those are reported as unknown.
 */

type AuditEvent = {
  readonly id: number;
  readonly kind: string;
  readonly data: Record<string, unknown>;
};

type PassAudit = {
  readonly beat: number;
  /** Reads of each card, for `tracker.card` timings only. */
  readonly reads: ReadonlyMap<string, number>;
  readonly repeated: readonly string[];
  readonly deferred: readonly string[];
  readonly readMs: number;
};

/** Per beat id: the `tracker.card` reads of each card, and their elapsed total summed in log order. */
type Reads = Map<number, { readonly cards: Map<string, number>; ms: number }>;

/** The last `limit` passes (all when `limit` is absent), oldest first. */
function auditPasses(events: readonly AuditEvent[], reads: Reads, limit = Infinity): PassAudit[] {
  const passes: { beat: number; deferred: string[] }[] = [];
  for (const e of events) {
    if (e.kind === "tick.beat") {
      passes.push({ beat: e.id, deferred: [] });
      continue;
    }
    const pass = passes.at(-1);
    if (pass === undefined) continue;
    if (e.kind === "tick.deferred" && Array.isArray(e.data.cards))
      pass.deferred = e.data.cards.filter((c): c is string => typeof c === "string");
  }
  return passes.slice(-limit).map((p) => {
    const r = reads.get(p.beat) ?? { cards: new Map<string, number>(), ms: 0 };
    return {
      beat: p.beat,
      reads: r.cards,
      repeated: [...r.cards].filter(([, n]) => n > 1).map(([c]) => c),
      deferred: p.deferred,
      readMs: r.ms,
    };
  });
}

/** One block of text per pass, after the header and the count of skipped log lines. */
function formatAudit(passes: readonly PassAudit[], skipped: number): string {
  const lines = [
    `passes found: ${passes.length}`,
    "stage, tracker state, version: unknown",
    "reads 0: no timed read, or a pass from before timings were logged",
    `log lines skipped (not JSON or not a log record): ${skipped}`,
  ];
  for (const p of passes) {
    const total = [...p.reads.values()].reduce((a, b) => a + b, 0);
    const byCard = [...p.reads].map(([c, n]) => `${c}x${n}`).join(" ") || "none";
    lines.push(
      `pass ${p.beat}: reads ${total}; read_ms ${p.readMs}`,
      `  by card: ${byCard}`,
      `  read more than once: ${p.repeated.join(" ") || "none"}`,
      `  deferred: ${p.deferred.join(" ") || "none"}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Calls `line` with each line of the file at `path`, read in chunks so memory stays flat. */
function eachLine(path: string, line: (text: string) => void): void {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      let chunk = Buffer.concat([rest, buf.subarray(0, n)]);
      let at = chunk.indexOf(0x0a);
      while (at !== -1) {
        line(chunk.toString("utf8", 0, at));
        chunk = chunk.subarray(at + 1);
        at = chunk.indexOf(0x0a);
      }
      rest = Buffer.from(chunk);
    }
    if (rest.length > 0) line(rest.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

const LogLine = z.looseObject({ at: z.number() });

/**
 * The `tracker.card` reads of the passes `beats` from the log at `path`, and the count of
 * lines that are not JSON or fail the log record schema. An empty line is not counted.
 */
function logReads(path: string, beats: ReadonlySet<number>): { reads: Reads; skipped: number } {
  const reads: Reads = new Map();
  let skipped = 0;
  eachLine(path, (text) => {
    if (text.trim() === "") return;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      skipped++;
      return;
    }
    const line = LogLine.safeParse(raw);
    if (!line.success) {
      skipped++;
      return;
    }
    const { at: _at, ...rest } = line.data;
    const record = LogRecord.safeParse(rest);
    if (!record.success) {
      skipped++;
      return;
    }
    const r = record.data;
    if (r.kind !== "tick_timing" || r.call !== "tracker.card" || r.beat === null) return;
    if (!beats.has(r.beat)) return;
    const pass = reads.get(r.beat) ?? { cards: new Map<string, number>(), ms: 0 };
    reads.set(r.beat, pass);
    pass.cards.set(r.card, (pass.cards.get(r.card) ?? 0) + 1);
    pass.ms += r.elapsed_ms;
  });
  return { reads, skipped };
}

const Row = z.object({ id: z.number(), kind: z.string(), data: z.string() });

/** The audit text of the last `limit` passes: beats from the database, opened read-only, and timings from the log. */
function auditDb(path: string, logPath: string, limit = 200): string {
  const db = new Database(path, { readonly: true });
  try {
    const rows = z
      .array(Row)
      .parse(
        db
          .query(
            "SELECT id, kind, data FROM events WHERE kind IN ('tick.beat','tick.deferred') ORDER BY id",
          )
          .all(),
      );
    const events = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      data: z.record(z.string(), z.unknown()).parse(JSON.parse(r.data)),
    }));
    const beats = new Set(
      events
        .filter((e) => e.kind === "tick.beat")
        .slice(-limit)
        .map((e) => e.id),
    );
    const { reads, skipped } = logReads(logPath, beats);
    return formatAudit(auditPasses(events, reads, limit), skipped);
  } finally {
    db.close();
  }
}

export type AuditRun = { readonly code: 0 | 2; readonly out: string; readonly err: string };

/** The script on its arguments: the audit text, or a usage or open error with code 2. */
export function readAudit(args: readonly string[]): AuditRun {
  const [path, logPath, count] = args;
  if (path === undefined || logPath === undefined)
    return {
      code: 2,
      out: "",
      err: "usage: <devd.db> <devd.log> [passes]\n",
    };
  try {
    return { code: 0, out: auditDb(path, logPath, Number(count ?? 200)), err: "" };
    // hygiene-allow swallowed-catch: the caller needs the error result, not a throw.
  } catch (e) {
    return {
      code: 2,
      out: "",
      err: `tick read report: ${e instanceof Error ? e.message : String(e)}\n`,
    };
  }
}
