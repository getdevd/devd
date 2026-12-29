/**
 * The incremental transcript measure stores what it folded and reads only new bytes. At every
 * checkpoint its store holds the same usage, buckets and segment messages as a store fed by a
 * measure of the whole files. A measure that is discarded or loses a race writes nothing.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { bucketsOfMessages } from "../../../src/sessions/claude/buckets.ts";
import { timedMessages } from "../../../src/sessions/claude/segments.ts";
import { countedMessages, sessionFiles } from "../../../src/sessions/claude/transcript.ts";
import {
  measureTail,
  nodeTailIo,
  type TailIo,
  type TailResult,
} from "../../../src/sessions/claude/transcript-tail.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.parse("2027-01-15T12:00:00Z");
const SID = "s1";

type Opts = {
  input?: number;
  bash?: string;
  read?: boolean;
  at?: string | null;
  model?: string;
  sidechain?: unknown;
};

/** One assistant entry line, with a newline. */
function entry(id: string | undefined, o: Opts = {}): string {
  const content = [
    { type: "text", text: "x" },
    ...(o.bash === undefined
      ? []
      : [{ type: "tool_use", name: "Bash", input: { command: o.bash } }]),
    ...(o.read === true ? [{ type: "tool_use", name: "Read", input: { file_path: "/a" } }] : []),
  ];
  return `${JSON.stringify({
    type: "assistant",
    ...(o.at === null ? {} : { timestamp: o.at ?? "2027-01-15T10:00:00Z" }),
    ...(o.sidechain === undefined ? {} : { isSidechain: o.sidechain }),
    message: {
      ...(id === undefined ? {} : { id }),
      model: o.model ?? "m-a",
      content,
      usage: { input_tokens: o.input ?? 10, cache_read_input_tokens: 2, output_tokens: 3 },
    },
  })}\n`;
}

function openStore(path: string): { store: Store; db: Database } {
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: SID,
    name: "em",
    role: "em",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  return { store: opened.value, db: new Database(path, { strict: true }) };
}

const Snap = z.object({
  usage: z.unknown(),
  buckets: z.unknown(),
  messages: z.unknown(),
  segments: z.unknown(),
});

function snapshot(store: Store, db: Database): z.infer<typeof Snap> {
  const s = store.getSession(SID);
  return {
    usage: [s?.input_tokens, s?.cache_read_tokens, s?.cache_creation_tokens, s?.output_tokens],
    buckets: db
      .query("SELECT * FROM session_buckets WHERE session_id = $id ORDER BY bucket")
      .all({ id: SID }),
    messages: db
      .query(
        `SELECT message_id, segment_id, model, at, input_tokens, cache_read_tokens,
           cache_creation_tokens, output_tokens
         FROM segment_messages WHERE session_id = $id ORDER BY message_id`,
      )
      .all({ id: SID }),
    segments: db
      .query("SELECT segment_id, model_mismatch FROM session_segments ORDER BY segment_id")
      .all(),
  };
}

function rig() {
  const dir = tempDir();
  const projects = join(dir, "projects");
  mkdirSync(projects, { recursive: true });
  const main = join(projects, `${SID}.jsonl`);
  const subDir = join(projects, SID);
  const whole = openStore(join(dir, "whole.db"));
  const tail = openStore(join(dir, "tail.db"));
  const files = () => sessionFiles(main);

  /** The whole-file measure, written as the store wrote it before. A missing main file changes nothing. */
  const measureWhole = () => {
    if (!existsSync(main)) return;
    const read = files().map((path) => ({ path, text: readFileSync(path, "utf8") }));
    const counted = countedMessages(read);
    const usage = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    for (const { usage: u } of counted) {
      usage.input_tokens += u.input_tokens;
      usage.cache_read_tokens += u.cache_read_input_tokens;
      usage.cache_creation_tokens += u.cache_creation_input_tokens;
      usage.output_tokens += u.output_tokens;
    }
    whole.store.recordSessionUsage(SID, usage);
    whole.store.recordSessionBuckets(SID, bucketsOfMessages(counted).buckets);
    whole.store.recordSegmentMessages(SID, timedMessages(read));
  };

  /** Reads from the stored state; the commit is a separate step so a race can come between. */
  const read = (io: TailIo = nodeTailIo): TailResult | null => {
    if (!existsSync(main)) return null;
    return measureTail(files(), tail.store.transcriptState(SID), io);
  };
  const commit = (r: TailResult | null): boolean => {
    if (r === null || r.kind !== "read") return false;
    return tail.store.commitTranscript(SID, r.measure.stage, r.measure);
  };
  const measure = (io?: TailIo) => {
    const r = read(io);
    commit(r);
    return r;
  };
  /** Both measures, then the two stores must agree. Returns the bytes the tail read. */
  const check = (): number => {
    measureWhole();
    const r = measure();
    expect(snapshot(tail.store, tail.db)).toEqual(snapshot(whole.store, whole.db));
    return r?.kind === "read" ? r.measure.bytesRead : -1;
  };
  const sub = (name: string, text: string) => {
    mkdirSync(subDir, { recursive: true });
    appendFileSync(join(subDir, name), text);
  };
  const tailSnap = () => snapshot(tail.store, tail.db);
  const tailState = () => tail.store.transcriptState(SID);
  /** Removes the session's segments in both stores. */
  const dropSegments = () => {
    for (const s of [whole, tail]) s.db.run("DELETE FROM session_segments");
  };
  const addSegment = () => {
    for (const s of [whole, tail])
      s.db.run(
        `INSERT INTO session_segments (session_id, started_at, role, card_id, project, model,
           effort, devd_version) VALUES ('${SID}', 1, 'em', NULL, 'p', 'm-a', NULL, 'v')`,
      );
  };
  return {
    main,
    subDir,
    check,
    measure,
    read,
    commit,
    sub,
    tailSnap,
    tailState,
    tail,
    dropSegments,
    addSegment,
    measureWhole,
  };
}

describe("the incremental measure equals the whole-file measure", () => {
  test("at every checkpoint while bytes are appended", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1", { bash: "git status" }) + entry("m1", { input: 11 }));
    r.sub("a.jsonl", entry("m1", { input: 40, read: true }));
    r.check();
    // An append to the main file after the subagent file has that id.
    appendFileSync(r.main, entry("m1", { input: 50, bash: "bun test" }));
    r.check();
    // A new subagent file that sorts before the existing one.
    r.sub("0.jsonl", entry("m2", { read: true }) + entry("m1", { input: 7 }));
    r.check();
    // An id split across two reads.
    appendFileSync(r.main, entry("m3", { bash: "bun test" }));
    r.check();
    appendFileSync(r.main, entry("m3", { input: 30, bash: "git log" }));
    r.check();
    // An entry with no id.
    appendFileSync(r.main, entry(undefined, { bash: "make build" }));
    r.check();
    // A valid final entry with no newline, then its newline.
    const m4 = entry("m4", { input: 4 });
    appendFileSync(r.main, m4.slice(0, -1));
    r.check();
    appendFileSync(r.main, "\n");
    r.check();
    // A torn final line, then its rest.
    const m5 = entry("m5", { input: 5, bash: "devd review" });
    appendFileSync(r.main, m5.slice(0, 40));
    r.check();
    appendFileSync(r.main, m5.slice(40));
    r.check();
    // An entry the timed parser accepts and the usage parser rejects.
    appendFileSync(r.main, entry("m6", { sidechain: "yes", at: "2027-01-15T10:05:00Z" }));
    r.check();
    // A changed time and model.
    r.sub("0.jsonl", entry("m2", { at: "2027-01-15T11:00:00Z", model: "m-b", input: 9 }));
    r.check();
  });

  test("files that end at their offsets read 0 bytes; a provisional line is read again", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1") + entry("m2"));
    r.sub("a.jsonl", entry("m3"));
    expect(r.check()).toBeGreaterThan(0);
    expect(r.check()).toBe(0);
    const last = entry("m4").slice(0, -1);
    appendFileSync(r.main, last);
    expect(r.check()).toBe(Buffer.byteLength(last));
    expect(r.check()).toBe(Buffer.byteLength(last));
  });

  test("a removed subagent file, a shorter file and a new inode give the whole-file result", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1") + entry("m2", { bash: "git diff" }));
    r.sub("a.jsonl", entry("m3"));
    r.sub("b.jsonl", entry("m1", { input: 99 }));
    r.check();
    rmSync(join(r.subDir, "b.jsonl"));
    r.check();
    writeFileSync(r.main, entry("m1", { input: 1 }));
    r.check();
    const next = `${r.main}.new`;
    writeFileSync(next, entry("m1", { input: 1 }) + entry("m7", { input: 70 }).slice(0, 0));
    // Same size, new inode: the content differs only in usage.
    writeFileSync(next, entry("m1", { input: 2 }));
    renameSync(next, r.main);
    r.check();
  });

  test("a main file that disappears changes nothing; its return gives the whole-file result", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1"));
    r.check();
    const before = r.tailSnap();
    const state = r.tailState();
    const saved = readFileSync(r.main, "utf8");
    rmSync(r.main);
    expect(r.read()).toBeNull();
    r.check();
    expect(r.tailSnap()).toEqual(before);
    expect(r.tailState()).toEqual(state);
    writeFileSync(r.main, saved + entry("m2"));
    r.check();
  });
});

describe("a measure that cannot commit leaves the store as it was", () => {
  const settle = (r: ReturnType<typeof rig>) => r.check();

  test("a store write that throws keeps nothing", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1"));
    r.check();
    appendFileSync(r.main, entry("m2", { bash: "git log" }));
    const state = r.tailState();
    const snap = r.tailSnap();
    const res = r.read();
    const original = r.tail.store.recordSessionBuckets.bind(r.tail.store);
    r.tail.store.recordSessionBuckets = () => {
      throw new Error("disk full");
    };
    expect(() => r.commit(res)).toThrow("disk full");
    r.tail.store.recordSessionBuckets = original;
    expect(r.tailState()).toEqual(state);
    expect(r.tailSnap()).toEqual(snap);
    settle(r);
  });

  test("a file truncated during its read discards the measure", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1") + entry("m2"));
    r.check();
    appendFileSync(r.main, entry("m3"));
    const state = r.tailState();
    const io: TailIo = {
      ...nodeTailIo,
      read: (fd, buf, at, length, position) => {
        truncateSync(r.main, 10);
        return nodeTailIo.read(fd, buf, at, length, position);
      },
    };
    expect(r.measure(io)?.kind).toBe("changed");
    expect(r.tailState()).toEqual(state);
    writeFileSync(r.main, entry("m1", { input: 3 }));
    settle(r);
  });

  test("a path replaced by a new file after it was opened discards the measure", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1"));
    r.check();
    appendFileSync(r.main, entry("m2"));
    const state = r.tailState();
    const io: TailIo = {
      ...nodeTailIo,
      read: (fd, buf, at, length, position) => {
        const n = nodeTailIo.read(fd, buf, at, length, position);
        const next = `${r.main}.new`;
        writeFileSync(next, entry("m9"));
        renameSync(next, r.main);
        return n;
      },
    };
    expect(r.measure(io)?.kind).toBe("changed");
    expect(r.tailState()).toEqual(state);
    settle(r);
  });

  const races: [string, (r: ReturnType<typeof rig>) => void][] = [
    ["a file is removed", (r: ReturnType<typeof rig>) => rmSync(join(r.subDir, "a.jsonl"))],
    ["a new file appears", (r: ReturnType<typeof rig>) => r.sub("0.jsonl", entry("m8"))],
    [
      "the provisional last line changes",
      (r: ReturnType<typeof rig>) => appendFileSync(r.main, `${entry("m7").slice(20, -1)}\n`),
    ],
  ];
  for (const [name, change] of races)
    test(`of two overlapping measures, the later commit loses (${name})`, () => {
      const r = rig();
      writeFileSync(r.main, entry("m1") + entry("m6").slice(0, 20));
      r.sub("a.jsonl", entry("m2"));
      r.check();
      const slow = r.read();
      change(r);
      expect(r.commit(r.read())).toBe(true);
      const state = r.tailState();
      const snap = r.tailSnap();
      expect(r.commit(slow)).toBe(false);
      expect(r.tailState()).toEqual(state);
      expect(r.tailSnap()).toEqual(snap);
      settle(r);
    });
});

describe("segment messages", () => {
  test("a measure before the session has a segment still records its messages later", () => {
    const r = rig();
    r.dropSegments();
    writeFileSync(r.main, entry("m1") + entry("m2"));
    r.check();
    r.addSegment();
    r.check();
    expect(r.tailSnap().messages).toHaveLength(2);
  });

  test("an id whose first entry has no valid time and a later one does is recorded", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1", { at: null }));
    r.check();
    appendFileSync(r.main, entry("m1", { at: "2027-01-15T10:01:00Z" }));
    r.check();
    expect(r.tailSnap().messages).toHaveLength(1);
  });

  test("usage from the main file, time from a later usage-invalid subagent entry", () => {
    const r = rig();
    writeFileSync(r.main, entry("m1", { input: 20, bash: "git status" }));
    r.sub("a.jsonl", entry("m1", { sidechain: "no", at: "2027-01-15T10:02:00Z", input: 1 }));
    r.check();
    r.sub("a.jsonl", entry("m1", { sidechain: "no", at: "2027-01-15T10:03:00Z", input: 2 }));
    r.check();
  });

  test("a valid time is kept when later entries of the id have a missing or invalid time", () => {
    const one = rig();
    writeFileSync(
      one.main,
      entry("m1", { at: "2027-01-15T10:00:00Z" }) +
        entry("m1", { at: null, input: 5 }) +
        entry("m1", { at: "not a time", input: 6 }),
    );
    one.check();
    const two = rig();
    writeFileSync(two.main, entry("m1", { at: "2027-01-15T10:00:00Z" }));
    two.check();
    appendFileSync(two.main, entry("m1", { at: null, input: 5 }));
    two.check();
    appendFileSync(two.main, entry("m1", { at: "not a time", input: 6 }));
    two.check();
  });

  test("combined: no segment, then missing and invalid times, then a segment", () => {
    const r = rig();
    r.dropSegments();
    writeFileSync(r.main, entry("m1", { at: "2027-01-15T10:00:00Z", model: "m-b" }));
    r.check();
    appendFileSync(r.main, entry("m1", { at: null, model: "m-c", input: 5 }));
    r.check();
    appendFileSync(r.main, entry("m1", { at: "bad", model: "m-d", input: 6 }));
    r.check();
    r.addSegment();
    r.check();
    const { messages, segments } = r.tailSnap();
    expect(messages).toEqual([
      expect.objectContaining({
        message_id: "m1",
        model: "m-b",
        at: Date.parse("2027-01-15T10:00:00Z"),
      }),
    ]);
    expect(segments).toEqual([expect.objectContaining({ model_mismatch: 1 })]);
  });
});
