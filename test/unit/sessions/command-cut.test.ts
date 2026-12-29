import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LogRecord, MemoryLogger } from "../../../src/core/log.ts";
import {
  answerLineMs,
  commandCut,
  cutLineMs,
  parseStat,
  sweepMs,
} from "../../../src/sessions/command-cut.ts";
import { commandTree, FakeProc } from "../../helpers/fake-proc.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TIMEOUT_MS = 9_000;

function setup(timeoutMs = TIMEOUT_MS) {
  const clock = new FakeClock(0);
  const logger = new MemoryLogger(clock);
  const proc = new FakeProc();
  commandTree(proc);
  const killed: number[] = [];
  const cut = commandCut({
    clock,
    logger,
    timeoutMs,
    procDir: proc.dir,
    kill: (pid) => killed.push(pid),
  });
  const cuts = () => logger.lines.filter((l) => l.kind === "command-cut");
  return { clock, logger, proc, killed, cut, cuts, set: () => [...new Set(killed)].sort() };
}

describe("command cut of a one-shot call", () => {
  test("the line is two thirds of the call's time", () => {
    expect(answerLineMs(TIMEOUT_MS)).toBe(6_000);
    expect(answerLineMs(540_000)).toBe(360_000);
  });

  test("the cut keeps 90 s for the answer, or a third of a short call", () => {
    expect(cutLineMs(540_000)).toBe(450_000);
    expect(cutLineMs(270_000)).toBe(180_000);
    expect(cutLineMs(9_000)).toBe(6_000);
    // A 400 s suite started at once in a 9 min call ends before the cut: it is not killed.
    expect(cutLineMs(540_000)).toBeGreaterThan(400_000);
  });

  test("a 9 min call kills nothing before 450 s, then the command at 450 s", () => {
    const t = setup(540_000);
    t.cut.onSpawn(100);
    t.clock.advance(449_999);
    expect(t.killed).toEqual([]);
    t.clock.advance(1);
    expect(t.set()).toEqual([200, 201, 202]);
    t.cut.stop();
  });

  test("nothing is killed before the line; at the line the command's processes are", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.clock.advance(5_999);
    expect(t.killed).toEqual([]);
    t.clock.advance(1);
    expect(t.set()).toEqual([200, 201, 202]);
    const cuts = t.cuts();
    expect(cuts).toHaveLength(2);
    expect(cuts).toContainEqual(
      expect.objectContaining({
        session: 200,
        names: expect.arrayContaining(["bash", "make"]),
        reason: "line",
      }),
    );
    expect(cuts).toContainEqual(
      expect.objectContaining({ session: 202, names: ["python3"], reason: "line" }),
    );
    t.cut.stop();
  });

  test("a process keeps its place after its leader ends and it is reparented", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.proc.remove(200);
    t.proc.set(201, { ppid: 1, pgrp: 201, session: 200, name: "make" });
    t.proc.set(202, { ppid: 1, pgrp: 202, session: 202, name: "python3" });
    t.clock.advance(6_000);
    expect(t.set()).toEqual([201, 202]);
    t.cut.stop();
  });

  test("a command started after the line is killed at the next sweep, logged once", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.clock.advance(6_000);
    t.proc.set(210, { ppid: 101, pgrp: 210, session: 210, name: "bash" });
    t.killed.length = 0;
    const step = sweepMs(TIMEOUT_MS);
    expect(step).toBe(300);
    t.clock.advance(step - 1);
    expect(t.killed).not.toContain(210);
    t.clock.advance(1);
    expect(t.killed).toContain(210);
    const pids = t.cuts().map((l) => (l.kind === "command-cut" ? l.session : 0));
    expect(pids.sort()).toEqual([200, 202, 210]);
    t.cut.stop();
  });

  test("stop kills what is left, then no timer stays and nothing more is killed", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.clock.advance(1_000);
    expect(t.killed).toEqual([]);
    t.cut.stop();
    expect(t.set()).toEqual([200, 201, 202]);
    expect(t.cuts().map((l) => (l.kind === "command-cut" ? l.reason : ""))).toEqual(["end", "end"]);
    expect(t.clock.pendingTimers()).toBe(0);
    t.killed.length = 0;
    t.clock.advance(60_000);
    expect(t.killed).toEqual([]);
  });

  test("the runtime, its helpers and other sessions are never killed", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.clock.advance(20_000);
    t.cut.stop();
    for (const pid of [1, 100, 101, 102, 300, 301]) expect(t.killed).not.toContain(pid);
  });

  test("known limit: a new session whose parent was never seen is not killed", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.proc.set(220, { ppid: 1, pgrp: 220, session: 220, name: "daemon" });
    t.clock.advance(6_000);
    t.cut.stop();
    expect(t.killed).not.toContain(220);
  });

  test("known limit: a session whose leader was never seen is not killed", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.proc.set(231, { ppid: 1, pgrp: 231, session: 230, name: "orphan" });
    t.clock.advance(6_000);
    t.cut.stop();
    expect(t.killed).not.toContain(231);
  });

  test.each([
    { budget: 10_000, line: 6_666 },
    { budget: 1_500, line: 1_000 },
  ])("the first cut falls on the line, not on the next sweep: %j", ({ budget, line }) => {
    const t = setup(budget);
    t.cut.onSpawn(100);
    t.clock.advance(line - 1);
    expect(t.killed).toEqual([]);
    t.clock.advance(1);
    expect(t.set()).toEqual([200, 201, 202]);
    t.cut.stop();
  });

  test("a short call sweeps more often, so a command started after its line lives briefly", () => {
    expect(sweepMs(540_000)).toBe(2_000);
    expect(sweepMs(1_500)).toBe(50);
    expect(sweepMs(10)).toBe(1);
    const t = setup(1_500);
    t.cut.onSpawn(100);
    t.clock.advance(1_001);
    t.proc.set(210, { ppid: 101, pgrp: 210, session: 210, name: "bash" });
    t.clock.advance(49);
    expect(t.killed).toContain(210);
    t.cut.stop();
  });

  test("each command started after the line lives one sweep interval", () => {
    const t = setup();
    t.cut.onSpawn(100);
    t.clock.advance(6_000);
    for (const pid of [210, 211, 212]) {
      t.clock.advance(1);
      t.proc.set(pid, { ppid: 101, pgrp: pid, session: pid, name: "bash" });
      t.clock.advance(298);
      expect(t.killed).not.toContain(pid);
      t.clock.advance(1);
      expect(t.killed).toContain(pid);
    }
    const sessions = t.cuts().map((l) => (l.kind === "command-cut" ? l.session : 0));
    expect(sessions.sort()).toEqual([200, 202, 210, 211, 212]);
    t.cut.stop();
  });

  test("a call that ends with no command kills nothing and leaves no timer", () => {
    const clock = new FakeClock(0);
    const proc = new FakeProc();
    proc.set(100, { ppid: 1, pgrp: 100, session: 100 });
    const killed: number[] = [];
    const cut = commandCut({
      clock,
      logger: new MemoryLogger(clock),
      timeoutMs: TIMEOUT_MS,
      procDir: proc.dir,
      kill: (pid) => killed.push(pid),
    });
    cut.onSpawn(100);
    clock.advance(10_000);
    cut.stop();
    expect(killed).toEqual([]);
    expect(clock.pendingTimers()).toBe(0);
  });

  test("a host without a proc directory: no kill, no throw", () => {
    const clock = new FakeClock(0);
    const killed: number[] = [];
    const cut = commandCut({
      clock,
      logger: new MemoryLogger(clock),
      timeoutMs: TIMEOUT_MS,
      procDir: join(tempDir(), "absent"),
      kill: (pid) => killed.push(pid),
    });
    cut.onSpawn(100);
    clock.advance(10_000);
    cut.stop();
    expect(killed).toEqual([]);
  });

  test("a stat name with spaces and ')' is read from the last ')'", () => {
    expect(parseStat("42 (a) b (c)) S 7 8 9 0 -1")).toEqual({
      name: "a) b (c)",
      ppid: 7,
      pgrp: 8,
      session: 9,
      ticks: 0,
    });
    expect(parseStat("no paren")).toBeNull();
  });

  test("the CPU ticks are utime + stime, fields 14 and 15", () => {
    expect(parseStat("42 (x y) S 7 8 9 0 -1 0 0 0 0 0 3 4 0 0")?.ticks).toBe(7);
  });

  test("every sweep shows what it read, from the spawn to the stop sweep", () => {
    const clock = new FakeClock(0);
    const proc = new FakeProc();
    commandTree(proc);
    const views: { at: number; group: number; known: number[]; procs: number }[] = [];
    const cut = commandCut({
      clock,
      logger: new MemoryLogger(clock),
      timeoutMs: TIMEOUT_MS,
      procDir: proc.dir,
      kill: () => undefined,
      onSweep: (v) =>
        views.push({ at: v.at, group: v.group, known: [...v.known].sort(), procs: v.procs.size }),
    });
    clock.advance(1_000);
    expect(views).toEqual([]);
    cut.onSpawn(100);
    // 21 regular sweeps every 300 ms from the spawn; at 7 000 ms the last of them, the forced
    // sweep of the line (6 000 ms after the spawn) and the stop sweep.
    clock.advance(6_000);
    cut.stop();
    const at = views.map((v) => v.at);
    expect(at[0]).toBe(1_000);
    expect(at.filter((t) => t === 7_000)).toHaveLength(3);
    expect(at.length).toBe(23);
    expect(views.every((v) => v.group === 100 && v.procs === 8)).toBe(true);
    expect(views.every((v) => v.known.join() === "200,202")).toBe(true);
    clock.advance(10_000);
    expect(views.length).toBe(23);
  });

  test("the log record is valid", () => {
    const record: LogRecord = {
      kind: "command-cut",
      session: 200,
      names: ["bash", "make"],
      reason: "end",
    };
    expect(LogRecord.parse(record)).toEqual(record);
    expect(() => LogRecord.parse({ ...record, command: "make check" })).toThrow();
  });
});
