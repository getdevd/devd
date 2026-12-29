import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { commandCut, type Stat } from "../../../src/sessions/command-cut.ts";
import { type OnceEnd, OnceTraceFile, onceTrace } from "../../../src/sessions/once-trace.ts";
import { FakeProc } from "../../helpers/fake-proc.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** 2026-11-20T12:00:00Z. */
const T0 = Date.UTC(2026, 10, 20, 12);
const DAY = 24 * 60 * 60 * 1000;
const ev = (e: unknown) => `${JSON.stringify(e)}\n`;
const END: OnceEnd = { outcome: "timeout", pid: 4242, stdoutBytes: 10, stderrBytes: 0 };

function setup(dir: string | undefined, start = T0) {
  const clock = new FakeClock(start);
  const trace = onceTrace({
    clock,
    runtime: "codex",
    purpose: "session: one-shot Codex verification",
    // hygiene-allow real-deadline: the trace only records this limit; nothing waits on it.
    timeoutMs: 540_000,
    sweepMs: 2_000,
    dir,
  });
  /** Hands `text` to the trace at `t` ms after the start. */
  const at = (t: number, text: string) => {
    clock.advance(start + t - clock.now());
    trace.stdout(text);
  };
  /** Fails the call at `t` ms after the start and returns the one new file. */
  const fail = (t: number, end: OnceEnd = END) => {
    clock.advance(start + t - clock.now());
    trace.fail(end);
  };
  return { clock, trace, at, fail, dir };
}

function files(dir: string): string[] {
  return readdirSync(dir).sort();
}

function only(dir: string): OnceTraceFile {
  const names = files(dir);
  expect(names).toHaveLength(1);
  return OnceTraceFile.parse(JSON.parse(readFileSync(join(dir, names[0] ?? ""), "utf8")));
}

const started = (id: string) =>
  ev({ type: "item.started", item: { id, type: "command_execution", command: "x" } });
const done = (id: string) =>
  ev({ type: "item.completed", item: { id, type: "command_execution", exit_code: 0 } });

describe("the trace of a failed one-shot call", () => {
  test("keeps each event's type, time and size, the silence and the error classes", () => {
    const t = setup(tempDir());
    const rate = ev({ type: "error", message: "Reconnecting... 1/5 (429 Too Many Requests)" });
    const reasoning = ev({ type: "item.completed", item: { id: "r", type: "reasoning" } });
    t.at(1_000, ev({ type: "thread.started", thread_id: "t" }) + started("a"));
    // One line split over two pieces: it gets the time of the piece that ends it.
    const b = started("b");
    t.at(2_000, b.slice(0, 10));
    t.at(2_500, b.slice(10) + done("a"));
    t.at(3_000, rate + ev({ type: "error", message: "Reconnecting... 2/5" }) + reasoning);
    t.fail(540_000);
    const f = only(t.dir ?? "");
    expect(f.outcome).toBe("timeout");
    expect(f.runtime).toBe("codex");
    expect(f.duration_ms).toBe(540_000);
    expect(f.last_event).toBe("item.completed:reasoning");
    expect(f.last_event_ms).toBe(3_000);
    expect(f.silence_ms).toBe(537_000);
    expect(f.open_commands).toEqual({ count: 1, oldest_ms: 2_500 });
    const size = (s: string) => Buffer.byteLength(s) - 1;
    expect(f.events.rows).toEqual([
      [1_000, "thread.started", size(ev({ type: "thread.started", thread_id: "t" }))],
      [1_000, "item.started:command_execution", size(started("a"))],
      [2_500, "item.started:command_execution", size(b)],
      [2_500, "item.completed:command_execution", size(done("a"))],
      [3_000, "error", size(rate)],
      [3_000, "error", size(ev({ type: "error", message: "Reconnecting... 2/5" }))],
      [3_000, "item.completed:reasoning", size(reasoning)],
    ]);
    expect(f.events.counts).toEqual({
      "thread.started": 1,
      "item.started:command_execution": 2,
      "item.completed:command_execution": 1,
      error: 2,
      "item.completed:reasoning": 1,
    });
    expect(f.errors.rows.map((r) => r[1])).toEqual(["rate-limit", "reconnect"]);
  });

  test("keeps the executable of each open command, its output size and the message length", () => {
    const t = setup(tempDir());
    t.at(
      1_000,
      ev({
        type: "item.started",
        item: { id: "a", type: "command_execution", command: "/usr/bin/curl -H 'token: s3cret'" },
      }) +
        ev({
          type: "item.started",
          item: { id: "b", type: "command_execution", command: "TOKEN=s3cret make" },
        }) +
        ev({
          type: "item.updated",
          item: { id: "a", type: "command_execution", aggregated_output: "abcdef" },
        }) +
        ev({
          type: "item.completed",
          item: { id: "c", type: "agent_message", text: "progress note: s3cret" },
        }),
    );
    t.fail(5_000);
    const f = only(t.dir ?? "");
    expect(f.open_exes).toEqual(["curl", "other"]);
    expect(f.open_rows).toEqual([
      [0, 6],
      [1, 0],
    ]);
    expect(f.open_commands.oldest_ms).toBe(1_000);
    expect(f.last_message_chars).toBe("progress note: s3cret".length);
    expect(JSON.stringify(f)).not.toContain("s3cret");
    expect(JSON.stringify(f)).not.toContain("progress");
  });

  test("keeps one row for each of the most open commands the call tracks", () => {
    const t = setup(tempDir());
    const many = Array.from({ length: 1_000 }, (_, i) =>
      ev({
        type: "item.started",
        item: {
          id: `c${i}`,
          type: "command_execution",
          command: `tool${i}${"x".repeat(30)} arg`,
          aggregated_output: "x".repeat(1_000),
        },
      }),
    ).join("");
    t.at(1_000, many);
    t.fail(5_000);
    const f = only(t.dir ?? "");
    expect(f.open_rows).toBeDefined();
    expect(f.open_rows).toHaveLength(1_000);
    expect(f.open_exes).toHaveLength(1_000);
    expect(f.open_exes.at(-1)).toBe(`tool999${"x".repeat(30)}`);
    expect(f.open_rows.every(([at, bytes], i) => at === i && bytes === 1_000)).toBe(true);
  });

  test("a last line with no newline keeps the time it last grew", () => {
    const t = setup(tempDir());
    const line = ev({ type: "item.completed", item: { type: "reasoning" } }).trim();
    t.at(2_000, line.slice(0, 12));
    t.at(3_000, line.slice(12));
    t.fail(540_000);
    const f = only(t.dir ?? "");
    expect(f.events.rows).toEqual([[3_000, "item.completed:reasoning", Buffer.byteLength(line)]]);
    expect(f.silence_ms).toBe(537_000);
  });

  test("keeps no content: no command, output, message or unknown type", () => {
    const t = setup(tempDir());
    t.at(
      1_000,
      ev({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "echo SECRET-1",
          aggregated_output: "SECRET-2",
        },
      }) +
        ev({ type: "item.completed", item: { type: "agent_message", text: "SECRET-3" } }) +
        ev({ type: "error", message: "SECRET-4 rate limit" }) +
        ev({ type: "SECRET-5 x" }) +
        ev({ type: "secret_token_7", item: { type: "secret_token_8" } }) +
        ev({ type: "item.started", item: { type: "secret_token_9" } }) +
        "SECRET-6\n" +
        "null\n" +
        "42\n" +
        '"SECRET-10"\n' +
        ev({ type: "error" }) +
        ev({ type: "turn.failed" }),
    );
    t.fail(2_000);
    const dir = t.dir ?? "";
    const text = readFileSync(join(dir, files(dir)[0] ?? ""), "utf8");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("secret_token");
    const f = only(dir);
    expect(f.events.rows.map((r) => r[1])).toEqual([
      "item.completed:command_execution",
      "item.completed:agent_message",
      "error",
      "other",
      "other:other",
      "item.started:other",
      "text",
      "text",
      "text",
      "text",
      "error",
      "turn.failed",
    ]);
    // An error event with no message still makes a row, of class `other`.
    expect(f.errors.rows.map((r) => r[1])).toEqual(["rate-limit", "other", "other"]);
  });

  test("a sample gives the growth since the last one, for the runtime's session only", () => {
    const t = setup(tempDir(), 0);
    const proc = new FakeProc();
    // The command-cut tree: runtime 100 and binary 101 in group 100, helper 102 in a group of
    // its own in the runtime's session, command 200 (child 201, setsid grandchild 202), and
    // an unrelated session 300.
    const tree = (ticks: Record<number, number>) => {
      // [pid, ppid, pgrp, session]
      const rows: [number, number, number, number][] = [
        [100, 1, 100, 100],
        [101, 100, 100, 100],
        [102, 101, 102, 100],
        [200, 101, 200, 200],
        [201, 200, 201, 200],
        [202, 201, 202, 202],
        [300, 1, 300, 300],
      ];
      for (const [pid, ppid, pgrp, session] of rows)
        proc.set(pid, { ppid, pgrp, session, utime: ticks[pid] ?? (pid === 300 ? 1_000 : 0) });
    };
    tree({ 100: 5, 102: 1, 200: 2 });
    proc.io(100, 1_000);
    proc.io(102, 50);
    proc.io(300, 999_999);
    proc.fds(102, [11, null]);
    proc.fds(300, [77]);
    const cut = commandCut({
      clock: t.clock,
      logger: new MemoryLogger(t.clock),
      // hygiene-allow real-deadline: the fake clock moves the call; nothing waits on it.
      timeoutMs: 540_000,
      procDir: proc.dir,
      kill: () => undefined,
      onSweep: t.trace.sample,
    });
    cut.onSpawn(100);
    tree({ 100: 6, 102: 1, 200: 9, 202: 1 });
    proc.io(100, 1_400);
    t.clock.advance(2_000);
    proc.io(102, 150);
    proc.fds(102, [11, 12, null]);
    tree({ 100: 8, 102: 4, 200: 9, 202: 1 });
    t.clock.advance(2_000);
    cut.stop();
    t.fail(4_000);
    expect(only(t.dir ?? "").samples.rows).toEqual([
      // [t, rt_cpu_ms, rt_read_bytes, rt_sockets, new_sockets, cmd_procs, cmd_cpu_ms]
      [0, 60, 1_050, 1, 1, 3, 20],
      [2_000, 10, 400, 1, 0, 3, 80],
      [4_000, 50, 100, 2, 1, 3, 0],
      // The stop sweep: nothing grew since the last one.
      [4_000, 0, 0, 2, 0, 3, 0],
    ]);
  });

  test("a process with no io or fd entry counts 0; an empty process table makes no row", () => {
    const t = setup(tempDir());
    const proc = new FakeProc();
    const procs = new Map<number, Stat>([
      [100, { name: "node", ppid: 1, pgrp: 100, session: 100, ticks: 0 }],
    ]);
    t.trace.sample({ at: 0, proc: proc.dir, procs, group: 100, known: new Set() });
    t.trace.sample({ at: 0, proc: proc.dir, procs: new Map(), group: 100, known: new Set() });
    t.fail(1_000);
    expect(only(t.dir ?? "").samples.rows).toEqual([[0, 0, 0, 0, 0, 0, 0]]);
  });

  test("the byte budget drops the oldest samples first and bounds the file", () => {
    const t = setup(tempDir(), T0);
    const proc = new FakeProc();
    const types = ["item.completed", "item.started", "item.updated"];
    const items = ["command_execution", "mcp_tool_call", "agent_message"];
    for (let i = 0; i < 10_000; i++)
      t.trace.stdout(ev({ type: types[i % 3], item: { type: items[i % 3] } }));
    for (let i = 0; i < 30; i++) t.trace.stdout(ev({ type: "error", message: "stream idle" }));
    for (let i = 0; i < 70; i++) t.trace.stdout(ev({ type: `kind_${i}` }));
    const step = 10 ** 14;
    for (let i = 1; i <= 1_000; i++) {
      t.clock.advance(7_199);
      proc.io(100, step * i);
      const procs = new Map<number, Stat>([
        [100, { name: "n", ppid: 1, pgrp: 100, session: 100, ticks: step * i }],
        [200, { name: "c", ppid: 100, pgrp: 200, session: 200, ticks: step * i }],
      ]);
      t.trace.sample({ at: 0, proc: proc.dir, procs, group: 100, known: new Set([200]) });
    }
    t.trace.fail(END);
    const dir = t.dir ?? "";
    const name = files(dir)[0] ?? "";
    expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(24_577);
    const f = only(dir);
    // The same trace with all 300 sample rows is over the budget.
    const full = {
      ...f,
      samples: { ...f.samples, rows: Array.from({ length: 300 }, () => f.samples.rows[0]) },
    };
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(24_576);
    expect(f.events.total).toBe(10_100);
    expect(f.events.rows).toHaveLength(200);
    expect(f.errors.rows).toHaveLength(20);
    expect(f.samples.rows.length).toBeLessThan(300);
    expect(f.samples.dropped).toBe(1_000 - f.samples.rows.length);
    expect(f.samples.rows.at(-1)?.[0]).toBe(7_199_000);
    expect(f.samples.rows.at(-1)?.slice(1, 3)).toEqual([step * 10, step]);
  });

  test("without the budget the caps alone keep 200 events and 300 samples", () => {
    const t = setup(tempDir());
    const line = ev({ type: "turn.started" });
    for (let i = 0; i < 10_000; i++) t.trace.stdout(line);
    const procs = new Map<number, Stat>([
      [100, { name: "n", ppid: 1, pgrp: 100, session: 100, ticks: 0 }],
    ]);
    for (let i = 0; i < 1_000; i++)
      t.trace.sample({ at: 0, proc: "/absent", procs, group: 100, known: new Set() });
    t.fail(1_000);
    const f = only(t.dir ?? "");
    expect(f.events.rows).toHaveLength(200);
    expect(f.events.dropped).toBe(9_800);
    expect(f.samples.rows).toHaveLength(300);
    expect(f.samples.dropped).toBe(700);
  });

  test("the line bound counts UTF-8 bytes, not characters", () => {
    const t = setup(tempDir());
    // 400 000 euro signs: 1 200 000 bytes in UTF-8, 400 000 characters.
    t.at(1_000, "\u20ac".repeat(200_000));
    t.at(1_100, "\u20ac".repeat(200_000));
    t.at(1_200, "\n");
    t.fail(2_000);
    expect(only(t.dir ?? "").events.rows).toEqual([[1_200, "other", 1_200_000]]);
  });

  test("a line over the bound is one other event, however its pieces come", () => {
    const line = ev({ type: "error", message: "x".repeat(1_200_000) });
    const bytes = Buffer.byteLength(line) - 1;
    const cuts = [
      [line],
      [line.slice(0, 900_000), line.slice(900_000)],
      [line.slice(0, 1_100_000), line.slice(1_100_000)],
    ];
    for (const pieces of cuts) {
      const t = setup(tempDir());
      for (const [i, p] of pieces.entries()) t.at(1_000 + i, p);
      t.fail(2_000);
      const f = only(t.dir ?? "");
      expect(f.events.rows).toEqual([[1_000 + pieces.length - 1, "other", bytes]]);
      expect(f.errors.rows).toEqual([]);
    }
    // A blank line over the bound is one other event too, in one piece or in two.
    const blank = `${" ".repeat(1_200_000)}\n`;
    for (const pieces of [[blank], [blank.slice(0, 1_100_000), blank.slice(1_100_000)]]) {
      const t = setup(tempDir());
      for (const [i, p] of pieces.entries()) t.at(1_000 + i, p);
      t.fail(2_000);
      expect(only(t.dir ?? "").events.rows).toEqual([
        [1_000 + pieces.length - 1, "other", 1_200_000],
      ]);
    }
  });

  test("helpers still count after the runtime's leader exits", () => {
    const t = setup(tempDir());
    const stat = (session: number, ticks: number): Stat => ({
      name: "n",
      ppid: 1,
      pgrp: 102,
      session,
      ticks,
    });
    const view = (procs: [number, Stat][]) => ({
      at: 0,
      proc: "/absent",
      procs: new Map(procs),
      group: 100,
      known: new Set<number>(),
    });
    t.trace.sample(
      view([
        [100, { ...stat(100, 1), pgrp: 100 }],
        [102, stat(100, 1)],
      ]),
    );
    // The leader 100 is gone; helper 102 of its session holds the pipe and still works.
    t.trace.sample(
      view([
        [102, stat(100, 6)],
        [300, stat(300, 9)],
      ]),
    );
    t.fail(1);
    expect(only(t.dir ?? "").samples.rows.map((r) => r[1])).toEqual([20, 50]);
  });

  test("an empty piece does not move the time of the pending line", () => {
    const t = setup(tempDir());
    t.at(2_000, '{"type":"turn.started"}');
    t.at(3_000, "");
    t.fail(9_000);
    expect(only(t.dir ?? "").events.rows).toEqual([[2_000, "turn.started", 23]]);
  });

  test("a command a helper starts in a session of its own counts nowhere (a limit)", () => {
    const t = setup(tempDir(), 0);
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100 });
    proc.set(102, { ppid: 100, pgrp: 102, session: 100 });
    proc.set(400, { ppid: 102, pgrp: 400, session: 400, utime: 500 });
    const cut = commandCut({
      clock: t.clock,
      logger: new MemoryLogger(t.clock),
      // hygiene-allow real-deadline: the fake clock moves the call; nothing waits on it.
      timeoutMs: 540_000,
      procDir: proc.dir,
      kill: () => undefined,
      onSweep: t.trace.sample,
    });
    cut.onSpawn(100);
    t.clock.advance(2_000);
    cut.stop();
    t.fail(2_000);
    for (const r of only(t.dir ?? "").samples.rows) {
      expect(r[1]).toBe(0);
      expect([r[5], r[6]]).toEqual([0, 0]);
    }
  });

  test("counters stop at the largest safe integer", () => {
    const big = setup(tempDir());
    big.trace.fail({ ...END, stdoutBytes: 2 ** 60, stderrBytes: 2 ** 60 });
    const b = only(big.dir ?? "");
    expect([b.stdout_bytes, b.stderr_bytes]).toEqual([
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ]);
    const t = setup(tempDir());
    const procs = (ticks: number) =>
      new Map<number, Stat>([[100, { name: "n", ppid: 1, pgrp: 100, session: 100, ticks }]]);
    t.trace.sample({ at: 0, proc: "/absent", procs: procs(2 ** 52), group: 100, known: new Set() });
    t.fail(1);
    expect(only(t.dir ?? "").samples.rows[0]?.[1]).toBe(Number.MAX_SAFE_INTEGER);
  });

  test("memory bounds: an endless line and many open commands", () => {
    const t = setup(tempDir());
    const chunk = "x".repeat(1024 * 1024);
    t.at(1_000, chunk);
    t.at(1_100, chunk);
    t.at(1_200, chunk);
    t.at(1_300, "tail\n");
    t.fail(9_000);
    expect(only(t.dir ?? "").events.rows).toEqual([[1_300, "other", 3 * 1024 * 1024 + 4]]);
    const u = setup(tempDir());
    for (let i = 0; i < 1_500; i++) u.trace.stdout(started(`c${i}`));
    expect(() => u.fail(9_000)).not.toThrow();
    expect(only(u.dir ?? "").open_commands.count).toBe(1_000);
  });
});

describe("where a trace is kept", () => {
  const name = (ms: number, n = 0) =>
    `${new Date(ms)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d+Z$/, "Z")}-codex-1-${n}.json`;

  test("a trace made with a dir removes its old files at once", () => {
    const dir = tempDir();
    const old = name(T0 - 15 * DAY);
    const recent = name(T0 - DAY);
    writeFileSync(join(dir, old), "{}\n");
    writeFileSync(join(dir, recent), "{}\n");
    setup(dir);
    expect(files(dir)).toEqual([recent]);
  });

  test("50 newest are kept; files older than 14 days and other files are handled apart", () => {
    const dir = tempDir();
    const old = Array.from({ length: 6 }, (_, i) => name(T0 - 15 * DAY - i * 1_000));
    const recent = Array.from({ length: 54 }, (_, i) => name(T0 - DAY - i * 60_000));
    for (const f of [...old, ...recent, "notes.txt"]) writeFileSync(join(dir, f), "{}\n");
    setup(dir).fail(0);
    const kept = [name(T0).replace("-1-0", "-4242-0"), ...recent.slice(0, 49), "notes.txt"];
    expect(files(dir)).toEqual(kept.sort());
  });

  test("a file older than 14 days goes even when fewer than 50 are kept", () => {
    const dir = tempDir();
    const old = Array.from({ length: 6 }, (_, i) => name(T0 - 15 * DAY - i * 1_000));
    const recent = Array.from({ length: 4 }, (_, i) => name(T0 - DAY - i * 60_000));
    for (const f of [...old, ...recent]) writeFileSync(join(dir, f), "{}\n");
    setup(dir).fail(0);
    expect(files(dir)).toEqual([name(T0).replace("-1-0", "-4242-0"), ...recent].sort());
  });

  test("two failures of the same second never overwrite each other", () => {
    const dir = tempDir();
    const end: OnceEnd = { ...END, pid: null };
    setup(dir).fail(0, end);
    setup(dir).fail(0, end);
    const base = name(T0).replace("-1-0.json", "");
    expect(files(dir)).toEqual([`${base}-0-0.json`, `${base}-0-1.json`]);
  });

  test("no dir writes nothing; a dir that cannot be made does not throw", () => {
    const root = tempDir();
    const t = setup(undefined);
    t.at(1, ev({ type: "turn.started" }));
    expect(() => t.fail(2)).not.toThrow();
    expect(readdirSync(root)).toEqual([]);
    writeFileSync(join(root, "file"), "");
    const blocked = join(root, "file", "once-trace");
    expect(() => setup(blocked).fail(2)).not.toThrow();
    expect(existsSync(blocked)).toBe(false);
  });

  test("the file is private and the schema refuses an extra field or an unknown type", () => {
    const t = setup(tempDir());
    t.at(1, ev({ type: "turn.started" }));
    t.fail(2);
    const dir = t.dir ?? "";
    const path = join(dir, files(dir)[0] ?? "");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const good = JSON.parse(readFileSync(path, "utf8"));
    expect(OnceTraceFile.safeParse(good).success).toBe(true);
    const bad = [
      { ...good, command: "x" },
      { ...good, last_event: "secret_token" },
      { ...good, events: { ...good.events, counts: { secret_token: 1 } } },
      { ...good, events: { ...good.events, rows: [[0, "secret_token", 1]] } },
    ];
    for (const b of bad) expect(OnceTraceFile.safeParse(b).success).toBe(false);
  });
});
