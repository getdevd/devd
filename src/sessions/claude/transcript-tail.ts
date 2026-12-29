import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { z } from "zod";
import type {
  SegmentMessage,
  SessionBuckets,
  SessionUsage,
  TranscriptEntry,
  TranscriptFileState,
  TranscriptStage,
  TranscriptState,
} from "../../core/store.ts";
import { BUCKET_NAMES, type BucketName, bucketTable, toolBucket } from "./buckets.ts";
import { entryOf } from "./segments.ts";
import { usageEntry } from "./transcript.ts";

/** The file calls the tail read makes, so a test can change a file between them. */
export type TailIo = {
  open(path: string): number;
  /** Identity and size of the open file. */
  fstat(fd: number): { readonly ino: number; readonly size: number };
  read(fd: number, buf: Buffer, at: number, length: number, position: number): number;
  /** Identity of the file the path names now; throws when the path is gone. */
  stat(path: string): { readonly ino: number };
  close(fd: number): void;
};

export const nodeTailIo: TailIo = {
  open: (path) => openSync(path, "r"),
  fstat: (fd) => {
    const st = fstatSync(fd);
    return { ino: st.ino, size: st.size };
  },
  read: (fd, buf, at, length, position) => readSync(fd, buf, at, length, position),
  stat: (path) => ({ ino: statSync(path).ino }),
  close: (fd) => closeSync(fd),
};

type TailMeasure = {
  readonly usage: SessionUsage;
  readonly buckets: SessionBuckets;
  readonly messages: SegmentMessage[];
  readonly stage: TranscriptStage;
  readonly bytesRead: number;
};

/** The read, or why it was discarded: a file changed while it was read. */
export type TailResult =
  | { readonly kind: "read"; readonly measure: TailMeasure }
  | { readonly kind: "changed"; readonly detail: string };

type Row = {
  path: string;
  key: string;
  named: boolean;
  usage: SessionUsage | null;
  bucket: BucketName | null;
  timed: TranscriptEntry["timed"];
};

const StoredBucket = z.enum(BUCKET_NAMES).nullable();

const rowKey = (named: boolean, key: string) => `${named ? "n" : "u"}:${key}`;

/** Gets the row of a key, making it when missing. */
type Touch = (named: boolean, key: string) => Row;

/**
 * Folds one transcript line into its file's rows. The usage fold keeps the last entry of an id
 * that the usage parser accepts and the bucket of the first of those entries with a tool call;
 * the timed fold keeps the last entry of an id that the timed parser accepts. An entry with no
 * id has its own row, keyed by its byte offset.
 */
function fold(text: string, offset: number, touch: Touch): void {
  if (text.trim() === "") return;
  const u = usageEntry(text);
  if (u !== null) {
    const row = u.id === undefined ? touch(false, String(offset)) : touch(true, u.id);
    row.usage = u.usage;
    if (row.bucket === null) row.bucket = toolBucket(u.blocks);
  }
  const t = entryOf(text);
  if (t !== null)
    touch(true, t.id).timed = {
      at: t.at,
      model: t.model,
      usage: t.usage,
      version: t.cli_version ?? null,
    };
}

type Read = {
  readonly ino: number;
  readonly reset: boolean;
  /** Each complete line and the byte offset where it starts. */
  readonly lines: readonly { readonly offset: number; readonly text: string }[];
  /** The offset just past the last newline read. */
  readonly end: number;
  /** A final line with no newline yet, and where it starts. */
  readonly last: { readonly offset: number; readonly text: string } | null;
  readonly bytes: number;
};

/** Reads `buf.length` bytes from `from`; returns how many it got before the file ended. */
function readAll(io: TailIo, fd: number, buf: Buffer, from: number): number {
  let got = 0;
  while (got < buf.length) {
    const n = io.read(fd, buf, got, buf.length - got, from + got);
    if (n === 0) break;
    got += n;
  }
  return got;
}

/** The complete lines of bytes read from `from`, the offset past the last newline, and the rest. */
function splitLines(buf: Buffer, from: number): Pick<Read, "lines" | "end" | "last"> {
  const nl = buf.lastIndexOf(0x0a);
  const lines: { offset: number; text: string }[] = [];
  let start = 0;
  for (let i = buf.indexOf(0x0a); i !== -1 && i <= nl; i = buf.indexOf(0x0a, i + 1)) {
    lines.push({ offset: from + start, text: buf.toString("utf8", start, i) });
    start = i + 1;
  }
  const rest = buf.toString("utf8", nl + 1);
  return {
    lines,
    end: from + nl + 1,
    last: rest.trim() === "" ? null : { offset: from + nl + 1, text: rest },
  };
}

function readFile(
  io: TailIo,
  path: string,
  stored: TranscriptFileState | undefined,
): Read | { readonly changed: string } {
  let fd: number;
  try {
    fd = io.open(path);
  } catch (e) {
    return { changed: `${path} could not be opened: ${e instanceof Error ? e.message : e}` };
  }
  try {
    const { ino, size } = io.fstat(fd);
    const reset = stored === undefined || stored.ino !== ino || size < stored.offset;
    const from = reset ? 0 : stored.offset;
    const length = size - from;
    const buf = Buffer.alloc(length);
    const got = readAll(io, fd, buf, from);
    if (got < length) return { changed: `${path} gave ${got} of ${length} bytes` };
    if (io.fstat(fd).size < size) return { changed: `${path} shrank during the read` };
    let now: { ino: number };
    try {
      now = io.stat(path);
    } catch {
      return { changed: `${path} is gone` };
    }
    if (now.ino !== ino) return { changed: `${path} was replaced` };
    const { lines, end, last } = splitLines(buf, from);
    return { ino, reset, lines, end, last, bytes: length };
  } finally {
    io.close(fd);
  }
}

/**
 * Measures a session's transcript files (the main file first, then the others in the order
 * `sessionFiles` gives) from the rows a previous measure stored, reading only the bytes after
 * each file's stored offset. A file with a new inode or that got shorter is read from the
 * start. A final line with no newline counts in the result but is not stored, so the next
 * measure reads it again. The result equals a read of the whole files; the stage holds what to
 * store, for `Store.commitTranscript`.
 */
export function measureTail(
  paths: readonly string[],
  state: TranscriptState,
  io: TailIo = nodeTailIo,
): TailResult {
  const rows = new Map<string, Map<string, Row>>();
  for (const e of state.entries) {
    const of = rows.get(e.path) ?? new Map<string, Row>();
    of.set(rowKey(e.named, e.key), { ...e, bucket: StoredBucket.parse(e.bucket) });
    rows.set(e.path, of);
  }
  const stored = new Map(state.files.map((f) => [f.path, f]));
  const current = new Set(paths);
  const cleared = [...stored.keys()].filter((p) => !current.has(p));
  const files: TranscriptFileState[] = [];
  const upserts: Row[] = [];
  const last = new Map<string, { offset: number; text: string }>();
  let bytesRead = 0;
  for (const path of paths) {
    const read = readFile(io, path, stored.get(path));
    if ("changed" in read) return { kind: "changed", detail: read.changed };
    if (read.reset && stored.has(path)) cleared.push(path);
    const own = read.reset ? new Map<string, Row>() : (rows.get(path) ?? new Map<string, Row>());
    rows.set(path, own);
    const dirty = new Set<Row>();
    const touch: Touch = (named, key) => {
      const k = rowKey(named, key);
      let row = own.get(k);
      if (row === undefined) {
        row = { path, key, named, usage: null, bucket: null, timed: null };
        own.set(k, row);
      }
      dirty.add(row);
      return row;
    };
    for (const line of read.lines) fold(line.text, line.offset, touch);
    upserts.push(...dirty);
    files.push({ path, ino: read.ino, offset: read.end });
    if (read.last !== null) last.set(path, read.last);
    bytesRead += read.bytes;
  }
  const view = (path: string): Map<string, Row> => {
    const own = rows.get(path) ?? new Map<string, Row>();
    const line = last.get(path);
    if (line === undefined) return own;
    // The provisional line counts in this result only: it folds into copies of the rows.
    const copy = new Map(own);
    fold(line.text, line.offset, (named, key) => {
      const k = rowKey(named, key);
      const was = copy.get(k);
      const row: Row =
        was === undefined
          ? { path, key, named, usage: null, bucket: null, timed: null }
          : { ...was };
      copy.set(k, row);
      return row;
    });
    return copy;
  };
  return {
    kind: "read",
    measure: {
      ...publish(paths.map(view)),
      stage: { revision: state.revision, files, cleared, upserts },
      bytesRead,
    },
  };
}

/** Merges one id's row of a later file: usage and time from the last file, bucket from the first. */
function mergeNamed(
  row: Row,
  usageOf: Map<string, SessionUsage>,
  bucketOf: Map<string, BucketName>,
  timedOf: Map<string, NonNullable<Row["timed"]>>,
): void {
  if (row.usage !== null) usageOf.set(row.key, row.usage);
  if (row.bucket !== null && !bucketOf.has(row.key)) bucketOf.set(row.key, row.bucket);
  if (row.timed !== null) timedOf.set(row.key, row.timed);
}

/**
 * The usage, buckets and segment messages of the rows of every file, in file order. An id's
 * usage is from its last file that has a usage entry for it, its bucket from its first file
 * that has a tool call for it, and its time from its last file that has a timed entry for it.
 * An id with no usage entry counts in neither usage nor buckets. Each entry with no id counts.
 */
function publish(byFile: readonly Map<string, Row>[]) {
  const usageOf = new Map<string, SessionUsage>();
  const bucketOf = new Map<string, BucketName>();
  const timedOf = new Map<string, NonNullable<Row["timed"]>>();
  const unnamed: { bucket: BucketName; usage: SessionUsage }[] = [];
  for (const rows of byFile)
    for (const row of rows.values()) {
      if (row.named) mergeNamed(row, usageOf, bucketOf, timedOf);
      else if (row.usage !== null)
        unnamed.push({ bucket: row.bucket ?? "no-tool", usage: row.usage });
    }
  const turns = [
    ...[...usageOf].map(([id, usage]) => ({ bucket: bucketOf.get(id) ?? "no-tool", usage })),
    ...unnamed,
  ];
  const usage: SessionUsage = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
  for (const t of turns) {
    usage.input_tokens += t.usage.input_tokens;
    usage.cache_read_tokens += t.usage.cache_read_tokens;
    usage.cache_creation_tokens += t.usage.cache_creation_tokens;
    usage.output_tokens += t.usage.output_tokens;
  }
  return {
    usage,
    buckets: bucketTable(turns),
    messages: [...timedOf].map(([id, t]) => ({
      id,
      model: t.model,
      tool: "claude",
      cli_version: t.version ?? null,
      at: t.at,
      usage: t.usage,
    })),
  };
}
